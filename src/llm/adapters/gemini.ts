import type { ProviderConfig } from '../../shared/types/settings';
import { resolveAndValidateLlmEndpoint } from '../../shared/validation/url-security';
import { resolveModelCapabilities } from '../capabilities';
import {
  MAX_JSON_RESPONSE_BYTES,
  MAX_STREAM_RESPONSE_BYTES,
  readBoundedErrorBody,
  readBoundedText,
} from '../http-safety';
import { parseRetryAfterMs } from '../resilience';
import { readSseStream } from '../sse-reader';
import {
  classifyLlmError,
  createHttpStatusError,
  dispatchPaidFetch,
  LlmError,
  normalizeLlmUsage,
  type ClassifiedLlmError,
  type LlmAdapterChatResult,
  type LlmFinishReason,
  type LlmMessage,
  type LlmModelCapabilities,
  type LlmProviderAdapter,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
  type TokenUsage,
} from '../types';

const GEMINI_PROMPT_BLOCK_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'OTHER',
]);

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

interface GeminiErrorPayload {
  code?: number;
  message?: string;
  status?: string;
}

interface GeminiPartPayload {
  text?: string;
  thought?: boolean;
}

interface GeminiCandidatePayload {
  content?: {
    parts?: GeminiPartPayload[];
  };
  finishReason?: string | null;
}

interface GeminiResponsePayload {
  candidates?: GeminiCandidatePayload[];
  promptFeedback?: {
    blockReason?: string | null;
  };
  usageMetadata?: GeminiUsageMetadata | null;
  error?: GeminiErrorPayload | string;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

function normalizeGeminiModelId(rawModel: string): string {
  return rawModel.trim().replace(/^models\//i, '');
}

function extractGeminiUsage(usage: GeminiUsageMetadata | null | undefined): RawUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const raw: RawUsage = {};
  let hasAny = false;
  if (typeof usage.promptTokenCount === 'number') {
    raw.promptTokens = usage.promptTokenCount;
    hasAny = true;
  }
  if (typeof usage.candidatesTokenCount === 'number') {
    raw.completionTokens = usage.candidatesTokenCount;
    hasAny = true;
  }
  if (typeof usage.thoughtsTokenCount === 'number') {
    raw.thinkingTokens = usage.thoughtsTokenCount;
    hasAny = true;
  }
  if (typeof usage.cachedContentTokenCount === 'number') {
    raw.cachedInputTokens = usage.cachedContentTokenCount;
    hasAny = true;
  }
  if (typeof usage.totalTokenCount === 'number') {
    raw.totalTokens = usage.totalTokenCount;
    hasAny = true;
  }
  return hasAny ? raw : null;
}

type MappedGeminiFinish =
  | { finishReason: LlmFinishReason; confirmed: true }
  | { finishReason: 'unknown'; confirmed: false };

function mapGeminiFinishReason(
  reason: string | null | undefined,
): MappedGeminiFinish | undefined {
  if (typeof reason !== 'string') return undefined;
  const trimmed = reason.trim();
  if (!trimmed) return undefined;
  switch (trimmed) {
    case 'FINISH_REASON_UNSPECIFIED':
      return { finishReason: 'unknown', confirmed: false };
    case 'STOP':
      return { finishReason: 'stop', confirmed: true };
    case 'MAX_TOKENS':
      return { finishReason: 'length', confirmed: true };
    case 'SAFETY':
    case 'RECITATION':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return { finishReason: 'content_filter', confirmed: true };
    case 'OTHER':
    default:
      return { finishReason: 'unknown', confirmed: true };
  }
}

function buildGeminiHeaders(
  config: ProviderConfig,
  includeContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const apiKey = config.apiKey?.trim();
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
  }
  return headers;
}

function normalizeGeminiMessages(messages: LlmMessage[]): {
  systemMsg: string;
  contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }
    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text: msg.content });
    } else {
      contents.push({
        role,
        parts: [{ text: msg.content }],
      });
    }
  }

  return {
    systemMsg: systemParts.join('\n\n'),
    contents,
  };
}

function buildGeminiRequestBody(
  config: ProviderConfig,
  messages: LlmMessage[],
  options: Omit<StreamOptions, 'onDelta'>,
): string {
  const capabilities = options.capabilities ?? resolveModelCapabilities(config);
  const { systemMsg, contents } = normalizeGeminiMessages(messages);

  const generationConfig: Record<string, unknown> = {};
  if (capabilities.supportsTemperature) {
    generationConfig.temperature = options.temperature ?? 0.3;
  }
  if (
    typeof options.maxTokens === 'number' &&
    Number.isFinite(options.maxTokens) &&
    options.maxTokens > 0
  ) {
    generationConfig.maxOutputTokens = Math.floor(options.maxTokens);
  }

  const body: Record<string, unknown> = {
    contents,
  };
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }
  if (systemMsg) {
    body.systemInstruction = { parts: [{ text: systemMsg }] };
  }
  return JSON.stringify(body);
}

async function buildHttpError(
  res: Response,
  onProviderTerminalConfirmed?: () => void,
): Promise<Error> {
  if ((res.status >= 400 && res.status < 500) || res.status === 503) {
    onProviderTerminalConfirmed?.();
  }
  const errBody = await readBoundedErrorBody(res);
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? undefined;
  return createHttpStatusError(errBody || `HTTP ${res.status}`, res.status, retryAfterMs);
}

function createGeminiPayloadProcessor(
  options: Omit<StreamOptions, 'onDelta'>,
  onDelta?: StreamOptions['onDelta'],
) {
  let full = '';
  let thinking = '';
  let latestUsage: RawUsage | undefined;
  let finishReason: LlmFinishReason = 'unknown';
  let seenExplicitFinish = false;
  let seenUnspecifiedFinish = false;

  const processPayload = (parsed: GeminiResponsePayload): void => {
    if (!parsed || typeof parsed !== 'object') return;

    if (parsed.error) {
      options.onProviderTerminalConfirmed?.();
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error.message || parsed.error.status || 'Gemini API error';
      const errStatus =
        typeof parsed.error === 'object' && typeof parsed.error.code === 'number'
          ? parsed.error.code
          : undefined;
      throw new LlmError('PROVIDER_ERROR', errMsg, errStatus);
    }

    const rawBlockReason = parsed.promptFeedback?.blockReason;
    const blockReason = typeof rawBlockReason === 'string' ? rawBlockReason.trim() : '';
    if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
      seenExplicitFinish = true;
      options.onProviderTerminalConfirmed?.();
      if (GEMINI_PROMPT_BLOCK_REASONS.has(blockReason)) {
        const usageOnBlock = extractGeminiUsage(parsed.usageMetadata);
        if (usageOnBlock) {
          latestUsage = usageOnBlock;
          options.onUsage?.(usageOnBlock);
        }
        finishReason = 'content_filter';
        throw new LlmError('PROVIDER_ERROR', '请求内容触发 Gemini 安全过滤，未能生成结果。');
      }
    }

    const candidate = parsed.candidates?.[0];
    const parts = candidate?.content?.parts;
    if (Array.isArray(parts)) {
      let visibleChunk = '';
      let thinkingChunk = '';
      for (const part of parts) {
        if (!part || typeof part !== 'object' || typeof part.text !== 'string') {
          continue;
        }
        if (part.thought === true) {
          thinkingChunk += part.text;
        } else {
          visibleChunk += part.text;
        }
      }
      if (thinkingChunk) {
        thinking += thinkingChunk;
        options.onThinking?.(thinkingChunk);
      }
      if (visibleChunk) {
        full += visibleChunk;
        onDelta?.(visibleChunk);
      }
    }

    const usage = extractGeminiUsage(parsed.usageMetadata);
    if (usage) {
      latestUsage = usage;
      options.onUsage?.(usage);
    }

    const mappedFinish = mapGeminiFinishReason(candidate?.finishReason);
    if (mappedFinish !== undefined) {
      if (mappedFinish.confirmed) {
        finishReason = mappedFinish.finishReason;
        seenExplicitFinish = true;
        options.onProviderTerminalConfirmed?.();
      } else {
        seenUnspecifiedFinish = true;
      }
    }
  };

  const finalize = (defaultIfOmitted?: LlmFinishReason): LlmAdapterChatResult => {
    if (finishReason === 'content_filter' && full.length === 0) {
      options.onProviderTerminalConfirmed?.();
      throw new LlmError('PROVIDER_ERROR', '输出触发 Gemini 安全过滤，未能返回内容。');
    }
    const resolvedFinish: LlmFinishReason = seenExplicitFinish
      ? finishReason
      : seenUnspecifiedFinish
        ? 'unknown'
        : (defaultIfOmitted ?? 'unknown');
    if (seenExplicitFinish || defaultIfOmitted !== undefined) {
      options.onFinish?.(resolvedFinish);
    }
    return {
      text: full,
      ...(thinking ? { thinking } : {}),
      finishReason: resolvedFinish,
      ...(latestUsage ? { usage: latestUsage } : {}),
    };
  };

  return { processPayload, finalize };
}

async function parseGeminiSseResponse(
  res: Response,
  options: Omit<StreamOptions, 'onDelta'>,
  onDelta?: StreamOptions['onDelta'],
): Promise<LlmAdapterChatResult> {
  const processor = createGeminiPayloadProcessor(options, onDelta);

  await readSseStream(res, {
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs,
    maxBytes: MAX_STREAM_RESPONSE_BYTES,
    onFrame: (frame) => {
      const payload = frame.data.trim();
      if (!payload) return;
      let parsed: GeminiResponsePayload;
      try {
        parsed = JSON.parse(payload) as GeminiResponsePayload;
      } catch {
        // Ignore partial / non-JSON frames
        return;
      }
      processor.processPayload(parsed);
    },
  });

  return processor.finalize();
}

async function parseGeminiJsonResponse(
  res: Response,
  options: Omit<StreamOptions, 'onDelta'>,
  onDelta?: StreamOptions['onDelta'],
): Promise<LlmAdapterChatResult> {
  const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    throw new LlmError('PROVIDER_ERROR', 'Gemini 返回了无效的 JSON 响应。');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new LlmError('PROVIDER_ERROR', 'Gemini 返回了无效的 JSON 响应。');
  }

  const processor = createGeminiPayloadProcessor(options, onDelta);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        processor.processPayload(item as GeminiResponsePayload);
      }
    }
  } else {
    processor.processPayload(parsed as GeminiResponsePayload);
  }
  options.onProviderTerminalConfirmed?.();
  return processor.finalize('stop');
}

export const geminiAdapter = {
  id: 'gemini' as const,

  capabilities(config: ProviderConfig): LlmModelCapabilities {
    return resolveModelCapabilities(config);
  },

  classifyError(
    err: unknown,
    config: ProviderConfig,
    timedOut = false,
  ): ClassifiedLlmError {
    return classifyLlmError(err, config, timedOut);
  },

  normalizeUsage(
    raw: RawUsage | null | undefined,
    messages: LlmMessage[],
    outputText: string,
  ): TokenUsage {
    return normalizeLlmUsage(raw, messages, outputText);
  },

  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<string> {
    const normalizedModel = normalizeGeminiModelId(config.model);
    if (!normalizedModel) {
      throw new LlmError('MISSING_CONFIG', 'Gemini 模型名称不能为空。');
    }
    const encodedModel = encodeURIComponent(normalizedModel);
    const resolved = resolveAndValidateLlmEndpoint(
      config.baseUrl,
      `/models/${encodedModel}:streamGenerateContent?alt=sse`,
    );
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await dispatchPaidFetch(
      resolved.endpointUrl,
      {
        method: 'POST',
        headers: buildGeminiHeaders(config, true),
        signal: options.signal,
        redirect: 'error',
        body: buildGeminiRequestBody(config, messages, options),
      },
      options,
    );

    if (!res.ok) {
      throw await buildHttpError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/json')) {
      const result = await parseGeminiJsonResponse(res, options, options.onDelta);
      return result.text;
    }

    const result = await parseGeminiSseResponse(res, options, options.onDelta);
    return result.text;
  },

  async chat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<LlmAdapterChatResult> {
    const normalizedModel = normalizeGeminiModelId(config.model);
    if (!normalizedModel) {
      throw new LlmError('MISSING_CONFIG', 'Gemini 模型名称不能为空。');
    }
    const encodedModel = encodeURIComponent(normalizedModel);
    const resolved = resolveAndValidateLlmEndpoint(
      config.baseUrl,
      `/models/${encodedModel}:generateContent`,
    );
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await dispatchPaidFetch(
      resolved.endpointUrl,
      {
        method: 'POST',
        headers: buildGeminiHeaders(config, true),
        signal: options.signal,
        redirect: 'error',
        body: buildGeminiRequestBody(config, messages, options),
      },
      options,
    );

    if (!res.ok) {
      throw await buildHttpError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return parseGeminiSseResponse(res, options);
    }
    return parseGeminiJsonResponse(res, options);
  },

  async listModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/models');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await fetch(resolved.endpointUrl, {
      method: 'GET',
      headers: buildGeminiHeaders(config, false),
      signal,
      redirect: 'error',
    });

    if (!res.ok) {
      throw await buildHttpError(res);
    }

    const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
    let json: {
      models?: Array<{
        name?: unknown;
        displayName?: unknown;
        supportedGenerationMethods?: unknown;
      }>;
    };
    try {
      json = JSON.parse(jsonText) as {
        models?: Array<{
          name?: unknown;
          displayName?: unknown;
          supportedGenerationMethods?: unknown;
        }>;
      };
    } catch {
      throw new LlmError('PROVIDER_ERROR', 'Gemini 模型列表响应不是有效的 JSON。');
    }

    if (!Array.isArray(json?.models)) return [];

    const models: ModelInfo[] = [];
    for (const item of json.models) {
      if (!item || typeof item !== 'object') continue;
      const methods = item.supportedGenerationMethods;
      if (
        Array.isArray(methods) &&
        !methods.some((m) => typeof m === 'string' && m === 'generateContent')
      ) {
        continue;
      }
      const rawName = typeof item.name === 'string' ? item.name.trim() : '';
      const id = normalizeGeminiModelId(rawName);
      if (!id) continue;
      const label = typeof item.displayName === 'string' ? item.displayName.trim() : '';
      models.push(label ? { id, label } : { id });
    }
    return models;
  },
} satisfies LlmProviderAdapter;
