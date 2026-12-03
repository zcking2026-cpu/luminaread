import type { ProviderConfig } from '../../shared/types/settings';
import { normalizeBaseUrl } from '../../shared/utils/url';
import { resolveAndValidateLlmEndpoint } from '../../shared/validation/url-security';
import { resolveModelCapabilities } from '../capabilities';
import {
  MAX_JSON_RESPONSE_BYTES,
  MAX_STREAM_RESPONSE_BYTES,
  readBoundedErrorBody,
  readBoundedText,
} from '../http-safety';
import { parseRetryAfterMs } from '../resilience';
import { readSseStream, type SseFrame } from '../sse-reader';
import {
  createHttpStatusError,
  LlmError,
  type LlmAdapterChatResult,
  type LlmFinishReason,
  type LlmMessage,
  type LlmModelCapabilities,
  type LlmProviderAdapter,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
} from '../types';

const endpointsWithoutStreamOptions = new Set<string>();

export function resetStreamOptionsDowngradeCacheForTest(): void {
  endpointsWithoutStreamOptions.clear();
}

const STREAM_OPTIONS_HINT_RE = /stream_options|include_usage/i;
const UNRELATED_400_ERROR_RE =
  /context_length|maximum context|token limit|model_not_found|model .* not found|does not exist|insufficient_quota|billing|content_policy|content_filter|safety/i;

const THINK_OPEN_TAG = '<think>';
const THINK_CLOSE_TAG = '</think>';

interface OpenAiUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  } | null;
  completion_tokens_details?: {
    reasoning_tokens?: number;
  } | null;
}

interface OpenAiErrorPayload {
  message?: string;
  type?: string;
  code?: string | number;
}

interface OpenAiContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  reasoning?: string;
}

interface OpenAiMessageLike {
  content?: unknown;
  reasoning_content?: string | null;
  reasoning?: string | null;
}

interface OpenAiChoiceLike {
  delta?: OpenAiMessageLike | null;
  message?: OpenAiMessageLike | null;
  finish_reason?: string | null;
}

interface OpenAiResponsePayload {
  error?: OpenAiErrorPayload | string | null;
  choices?: OpenAiChoiceLike[] | null;
  usage?: OpenAiUsagePayload | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseOpenAiUsage(usage: OpenAiUsagePayload | null | undefined): RawUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const raw: RawUsage = {};
  let hasAny = false;

  if (isFiniteNumber(usage.prompt_tokens)) {
    raw.promptTokens = usage.prompt_tokens;
    hasAny = true;
  }
  if (isFiniteNumber(usage.completion_tokens)) {
    raw.completionTokens = usage.completion_tokens;
    hasAny = true;
  }
  if (isFiniteNumber(usage.total_tokens)) {
    raw.totalTokens = usage.total_tokens;
    hasAny = true;
  }

  const cachedTokens = isFiniteNumber(usage.prompt_tokens_details?.cached_tokens)
    ? usage.prompt_tokens_details.cached_tokens
    : isFiniteNumber(usage.prompt_cache_hit_tokens)
      ? usage.prompt_cache_hit_tokens
      : undefined;
  if (cachedTokens !== undefined) {
    raw.cachedInputTokens = cachedTokens;
    hasAny = true;
  }

  if (isFiniteNumber(usage.completion_tokens_details?.reasoning_tokens)) {
    raw.reasoningTokens = usage.completion_tokens_details.reasoning_tokens;
    hasAny = true;
  }

  return hasAny ? raw : undefined;
}

function mapFinishReason(rawReason: unknown): LlmFinishReason | undefined {
  if (typeof rawReason !== 'string' || !rawReason) return undefined;
  switch (rawReason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function createProviderPayloadError(error: OpenAiErrorPayload | string): LlmError {
  if (typeof error === 'string') {
    return new LlmError('PROVIDER_ERROR', error.trim() || 'Provider returned an error');
  }
  const type = typeof error.type === 'string' ? error.type.trim().toLowerCase() : '';
  const codeVal =
    typeof error.code === 'string'
      ? error.code.trim().toLowerCase()
      : typeof error.code === 'number'
        ? String(error.code)
        : '';
  const msg =
    (typeof error.message === 'string' && error.message.trim()) ||
    (typeof error.type === 'string' && error.type.trim()) ||
    (error.code !== undefined ? String(error.code) : '') ||
    'Provider returned an error';

  if (type === 'rate_limit_error' || codeVal === 'rate_limit_error' || codeVal === 'rate_limit_exceeded') {
    return new LlmError('RATE_LIMIT', msg);
  }
  if (
    type === 'authentication_error' ||
    codeVal === 'authentication_error' ||
    codeVal === 'invalid_api_key'
  ) {
    return new LlmError('AUTH_ERROR', msg);
  }
  return new LlmError('PROVIDER_ERROR', msg);
}

function extractReasoningText(source?: OpenAiMessageLike | null): string {
  if (!source) return '';
  if (typeof source.reasoning_content === 'string' && source.reasoning_content.length > 0) {
    return source.reasoning_content;
  }
  if (typeof source.reasoning === 'string' && source.reasoning.length > 0) {
    return source.reasoning;
  }
  return '';
}

function extractContentParts(content: unknown): { text: string; thinking: string } {
  if (typeof content === 'string') {
    return { text: content, thinking: '' };
  }
  if (!Array.isArray(content)) {
    return { text: '', thinking: '' };
  }
  let text = '';
  let thinking = '';
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const record = part as OpenAiContentPart;
    const partType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    if (partType === 'thinking' || partType === 'reasoning') {
      const chunk =
        typeof record.text === 'string'
          ? record.text
          : typeof record.thinking === 'string'
            ? record.thinking
            : typeof record.reasoning === 'string'
              ? record.reasoning
              : '';
      if (chunk) thinking += chunk;
      continue;
    }
    if (typeof record.text === 'string') {
      text += record.text;
    }
  }
  return { text, thinking };
}

function asciiLowerCharCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function indexOfAsciiCaseInsensitive(text: string, lowerNeedle: string, fromIndex: number): number {
  const needleLen = lowerNeedle.length;
  const limit = text.length - needleLen;
  for (let i = fromIndex; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < needleLen; j += 1) {
      if (asciiLowerCharCode(text.charCodeAt(i + j)) !== lowerNeedle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function endsWithAsciiCaseInsensitive(text: string, lowerPrefix: string): boolean {
  const len = lowerPrefix.length;
  const offset = text.length - len;
  if (offset < 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (asciiLowerCharCode(text.charCodeAt(offset + i)) !== lowerPrefix.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function longestTagPrefixAtEnd(text: string, startIndex: number, lowerTag: string): number {
  const remainingLen = text.length - startIndex;
  const maxCheck = Math.min(lowerTag.length - 1, remainingLen);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (endsWithAsciiCaseInsensitive(text, lowerTag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

class ThinkTagStreamParser {
  private inThink = false;
  private pending = '';

  constructor(
    private readonly onText: (chunk: string) => void,
    private readonly onThinking: (chunk: string) => void,
  ) {}

  push(chunk: string): void {
    if (!chunk) return;
    const buffer = this.pending + chunk;
    this.pending = '';
    let pos = 0;

    while (pos < buffer.length) {
      const targetTag = this.inThink ? THINK_CLOSE_TAG : THINK_OPEN_TAG;
      const emit = this.inThink ? this.onThinking : this.onText;
      const idx = indexOfAsciiCaseInsensitive(buffer, targetTag, pos);

      if (idx !== -1) {
        if (idx > pos) {
          emit(buffer.slice(pos, idx));
        }
        pos = idx + targetTag.length;
        this.inThink = !this.inThink;
        continue;
      }

      const holdLen = longestTagPrefixAtEnd(buffer, pos, targetTag);
      const safeEnd = buffer.length - holdLen;
      if (safeEnd > pos) {
        emit(buffer.slice(pos, safeEnd));
      }
      if (holdLen > 0) {
        this.pending = buffer.slice(safeEnd);
      }
      break;
    }
  }

  finish(): void {
    if (!this.pending) return;
    const leftover = this.pending;
    this.pending = '';
    if (this.inThink) {
      this.onThinking(leftover);
    } else {
      this.onText(leftover);
    }
  }
}

function normalizeMessagesForCapabilities(
  messages: LlmMessage[],
  capabilities: LlmModelCapabilities,
): LlmMessage[] {
  if (capabilities.supportsSystemRole) {
    return messages;
  }
  return messages.map((m) => (m.role === 'system' ? { role: 'user', content: m.content } : m));
}

function buildRequestHeaders(config: ProviderConfig, includeJsonContentType: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const apiKey = config.apiKey?.trim();
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

function buildChatRequestBody(params: {
  config: ProviderConfig;
  messages: LlmMessage[];
  capabilities: LlmModelCapabilities;
  options: Pick<StreamOptions, 'temperature' | 'maxTokens'>;
  stream: boolean;
  withStreamOptions: boolean;
}): string {
  const { config, messages, capabilities, options, stream, withStreamOptions } = params;
  const body: Record<string, unknown> = {
    model: config.model.trim(),
    messages: normalizeMessagesForCapabilities(messages, capabilities),
    stream,
  };
  if (capabilities.supportsTemperature) {
    body.temperature = options.temperature ?? 0.3;
    if (
      typeof options.maxTokens === 'number' &&
      Number.isFinite(options.maxTokens) &&
      Math.floor(options.maxTokens) > 0
    ) {
      body.max_tokens = Math.floor(options.maxTokens);
    }
  }
  if (stream && withStreamOptions) {
    body.stream_options = { include_usage: true };
  }
  return JSON.stringify(body);
}

async function throwHttpStatusError(res: Response): Promise<never> {
  const errBody = await readBoundedErrorBody(res);
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  throw createHttpStatusError(
    errBody || `HTTP ${res.status}`,
    res.status,
    retryAfterMs ?? undefined,
  );
}

function buildStreamOptionsCacheKey(baseUrl: string, model: string): string {
  const normBase = normalizeBaseUrl(baseUrl);
  if (!normBase) return '';
  return `${normBase}::${model.trim().toLowerCase()}`;
}

async function parseJsonChatResponse(
  res: Response,
  options: Pick<StreamOptions, 'onDelta' | 'onThinking' | 'onUsage' | 'onFinish'>,
): Promise<LlmAdapterChatResult> {
  const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
  const data = JSON.parse(jsonText) as OpenAiResponsePayload | null;
  if (!data || typeof data !== 'object') {
    return { text: '', finishReason: 'unknown' };
  }
  if (data.error !== undefined && data.error !== null) {
    throw createProviderPayloadError(data.error);
  }

  let fullText = '';
  let fullThinking = '';

  const emitText = (chunk: string) => {
    if (!chunk) return;
    fullText += chunk;
    options.onDelta?.(chunk);
  };
  const emitThinking = (chunk: string) => {
    if (!chunk) return;
    fullThinking += chunk;
    options.onThinking?.(chunk);
  };

  const choice = data.choices?.[0];
  const messageLike = choice?.message ?? choice?.delta;
  const directReasoning = extractReasoningText(messageLike);
  if (directReasoning) {
    emitThinking(directReasoning);
  }

  const { text: contentText, thinking: contentThinking } = extractContentParts(messageLike?.content);
  if (contentThinking) {
    emitThinking(contentThinking);
  }
  if (contentText) {
    const thinkParser = new ThinkTagStreamParser(emitText, emitThinking);
    thinkParser.push(contentText);
    thinkParser.finish();
  }

  const usage = parseOpenAiUsage(data.usage);
  if (usage) {
    options.onUsage?.(usage);
  }

  const mappedFinish = mapFinishReason(choice?.finish_reason);
  if (mappedFinish !== undefined) {
    options.onFinish?.(mappedFinish);
  }

  return {
    text: fullText,
    ...(fullThinking ? { thinking: fullThinking } : {}),
    finishReason: mappedFinish ?? 'unknown',
    ...(usage ? { usage } : {}),
  };
}

async function consumeOpenAiSseResponse(
  res: Response,
  options: Pick<
    StreamOptions,
    'signal' | 'idleTimeoutMs' | 'onDelta' | 'onThinking' | 'onUsage' | 'onFinish'
  >,
): Promise<LlmAdapterChatResult> {
  let fullText = '';
  let fullThinking = '';
  let lastUsage: RawUsage | undefined;
  let seenFinishReason: LlmFinishReason | undefined;

  const emitText = (chunk: string) => {
    if (!chunk) return;
    fullText += chunk;
    options.onDelta?.(chunk);
  };
  const emitThinking = (chunk: string) => {
    if (!chunk) return;
    fullThinking += chunk;
    options.onThinking?.(chunk);
  };

  const thinkParser = new ThinkTagStreamParser(emitText, emitThinking);

  const onFrame = (frame: SseFrame): void => {
    const data = frame.data.trim();
    if (!data || data === '[DONE]') return;

    let parsed: OpenAiResponsePayload;
    try {
      parsed = JSON.parse(data) as OpenAiResponsePayload;
    } catch {
      if (frame.event === 'error') {
        throw new LlmError('PROVIDER_ERROR', data || 'Provider stream error');
      }
      // Ignore non-JSON keepalive lines
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      if (frame.event === 'error') {
        throw new LlmError('PROVIDER_ERROR', data || 'Provider stream error');
      }
      return;
    }

    if (parsed.error !== undefined && parsed.error !== null) {
      throw createProviderPayloadError(parsed.error);
    }
    if (frame.event === 'error') {
      throw createProviderPayloadError(parsed as OpenAiErrorPayload);
    }

    const choice = parsed.choices?.[0];
    if (choice) {
      const reasoningChunk =
        extractReasoningText(choice.delta) || extractReasoningText(choice.message);
      if (reasoningChunk) {
        emitThinking(reasoningChunk);
      }

      const rawContent =
        choice.delta?.content !== undefined && choice.delta?.content !== null
          ? choice.delta.content
          : choice.message?.content;
      const { text: contentText, thinking: contentThinking } = extractContentParts(rawContent);
      if (contentThinking) {
        emitThinking(contentThinking);
      }
      if (contentText) {
        thinkParser.push(contentText);
      }

      const mappedFinish = mapFinishReason(choice.finish_reason);
      if (mappedFinish !== undefined) {
        seenFinishReason = mappedFinish;
      }
    }

    const usage = parseOpenAiUsage(parsed.usage);
    if (usage) {
      lastUsage = usage;
      options.onUsage?.(usage);
    }
  };

  await readSseStream(res, {
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs,
    maxBytes: MAX_STREAM_RESPONSE_BYTES,
    onFrame,
  });

  thinkParser.finish();
  if (seenFinishReason !== undefined) {
    options.onFinish?.(seenFinishReason);
  }

  return {
    text: fullText,
    ...(fullThinking ? { thinking: fullThinking } : {}),
    finishReason: seenFinishReason ?? 'unknown',
    ...(lastUsage ? { usage: lastUsage } : {}),
  };
}

export const openAiCompatibleAdapter = {
  id: 'openai-compatible' as const,

  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<string> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/chat/completions');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;
    const capabilities = options.capabilities ?? resolveModelCapabilities(config);
    const cacheKey = buildStreamOptionsCacheKey(config.baseUrl, config.model);
    const includeStreamOptions =
      capabilities.supportsStreamUsageOptions &&
      (!cacheKey || !endpointsWithoutStreamOptions.has(cacheKey));
    const headers = buildRequestHeaders(config, true);

    const buildBody = (withStreamOptions: boolean): string =>
      buildChatRequestBody({
        config,
        messages,
        capabilities,
        options,
        stream: true,
        withStreamOptions,
      });

    let res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: options.signal,
      redirect: 'error',
      body: buildBody(includeStreamOptions),
    });

    if (includeStreamOptions && res.status === 400) {
      const errBody = await readBoundedErrorBody(res);
      if (!STREAM_OPTIONS_HINT_RE.test(errBody) && UNRELATED_400_ERROR_RE.test(errBody)) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        throw createHttpStatusError(errBody || 'HTTP 400', 400, retryAfterMs ?? undefined);
      }
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: options.signal,
        redirect: 'error',
        body: buildBody(false),
      });
      if (res.ok && cacheKey) {
        endpointsWithoutStreamOptions.add(cacheKey);
      }
    }

    if (!res.ok) {
      await throwHttpStatusError(res);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    // Graceful fallback if local gateway ignores stream=true and returns plain JSON
    if (contentType.includes('application/json')) {
      const result = await parseJsonChatResponse(res, options);
      return result.text;
    }

    const result = await consumeOpenAiSseResponse(res, options);
    return result.text;
  },

  async chat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<LlmAdapterChatResult> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/chat/completions');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;
    const capabilities = options.capabilities ?? resolveModelCapabilities(config);
    const headers = buildRequestHeaders(config, true);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: options.signal,
      redirect: 'error',
      body: buildChatRequestBody({
        config,
        messages,
        capabilities,
        options,
        stream: false,
        withStreamOptions: false,
      }),
    });

    if (!res.ok) {
      await throwHttpStatusError(res);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return consumeOpenAiSseResponse(res, options);
    }

    return parseJsonChatResponse(res, options);
  },

  async listModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/models');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;
    const headers = buildRequestHeaders(config, false);
    const res = await fetch(endpoint, { method: 'GET', headers, signal, redirect: 'error' });
    if (!res.ok) {
      await throwHttpStatusError(res);
    }
    const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
    const json = JSON.parse(jsonText) as {
      error?: OpenAiErrorPayload | string | null;
      data?: Array<{ id?: string }>;
    } | null;
    if (!json || typeof json !== 'object') return [];
    if (json.error !== undefined && json.error !== null) {
      throw createProviderPayloadError(json.error);
    }
    if (!Array.isArray(json.data)) return [];
    return json.data
      .filter((m): m is { id: string } => typeof m?.id === 'string' && m.id.length > 0)
      .map((m) => ({ id: m.id }));
  },
} satisfies LlmProviderAdapter;
