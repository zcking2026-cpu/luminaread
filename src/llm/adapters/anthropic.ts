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

interface AnthropicUsagePayload {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

interface AnthropicErrorPayload {
  type?: string;
  message?: string;
}

interface AnthropicContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
}

interface AnthropicDeltaPayload {
  type?: string;
  text?: string;
  thinking?: string;
  stop_reason?: string | null;
}

interface AnthropicSsePayload {
  type?: string;
  delta?: AnthropicDeltaPayload;
  message?: {
    usage?: AnthropicUsagePayload | null;
  };
  usage?: AnthropicUsagePayload | null;
  error?: AnthropicErrorPayload;
}

interface AnthropicMessageResponse {
  type?: string;
  content?: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: AnthropicUsagePayload | null;
  error?: AnthropicErrorPayload;
}

interface AnthropicChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

function mergeAnthropicUsage(
  target: RawUsage,
  usage: AnthropicUsagePayload | null | undefined,
): boolean {
  if (!usage || typeof usage !== 'object') return false;
  let updated = false;
  if (typeof usage.input_tokens === 'number') {
    target.promptTokens = usage.input_tokens;
    updated = true;
  }
  if (typeof usage.cache_creation_input_tokens === 'number') {
    target.cacheCreationInputTokens = usage.cache_creation_input_tokens;
    updated = true;
  }
  if (typeof usage.cache_read_input_tokens === 'number') {
    target.cacheReadInputTokens = usage.cache_read_input_tokens;
    updated = true;
  }
  if (typeof usage.output_tokens === 'number') {
    target.completionTokens = usage.output_tokens;
    updated = true;
  }
  return updated;
}

function mapAnthropicStopReason(
  stopReason: string | null | undefined,
): LlmFinishReason | undefined {
  if (typeof stopReason !== 'string') return undefined;
  const trimmed = stopReason.trim();
  if (!trimmed) return undefined;
  switch (trimmed) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function createAnthropicPayloadError(error?: AnthropicErrorPayload): LlmError {
  const errorType = error?.type;
  const message = error?.message || errorType || 'Anthropic stream error';
  switch (errorType) {
    case 'overloaded_error':
      return new LlmError('PROVIDER_ERROR', message, 529);
    case 'rate_limit_error':
      return new LlmError('RATE_LIMIT', message, 429);
    case 'authentication_error':
      return new LlmError('AUTH_ERROR', message, 401);
    case 'permission_error':
      return new LlmError('AUTH_ERROR', message, 403);
    default:
      return new LlmError('PROVIDER_ERROR', message);
  }
}

function buildAnthropicHeaders(
  config: ProviderConfig,
  includeContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (includeContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const apiKey = config.apiKey?.trim();
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  }
  return headers;
}

function normalizeAnthropicMessages(messages: LlmMessage[]): {
  systemMsg: string;
  chatMessages: AnthropicChatMessage[];
} {
  const systemParts: string[] = [];
  const chatMessages: AnthropicChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }
    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    const prev = chatMessages[chatMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      chatMessages.push({ role, content: msg.content });
    }
  }

  if (chatMessages.length > 0 && chatMessages[0].role === 'assistant') {
    chatMessages.unshift({ role: 'user', content: 'Continue.' });
  }

  return {
    systemMsg: systemParts.join('\n\n'),
    chatMessages,
  };
}

function buildAnthropicRequestBody(
  config: ProviderConfig,
  messages: LlmMessage[],
  options: Omit<StreamOptions, 'onDelta'>,
  stream: boolean,
): string {
  const capabilities = options.capabilities ?? resolveModelCapabilities(config);
  const maxTokens =
    typeof options.maxTokens === 'number' &&
    Number.isFinite(options.maxTokens) &&
    options.maxTokens > 0
      ? Math.floor(options.maxTokens)
      : capabilities.maxOutputTokens;
  const { systemMsg, chatMessages } = normalizeAnthropicMessages(messages);

  const payload: Record<string, unknown> = {
    model: config.model.trim(),
    max_tokens: maxTokens,
    stream,
    messages: chatMessages,
  };
  if (capabilities.supportsTemperature) {
    payload.temperature = options.temperature ?? 0.3;
  }
  if (systemMsg) {
    payload.system = systemMsg;
  }
  return JSON.stringify(payload);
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

async function parseAnthropicSseResponse(
  res: Response,
  options: Omit<StreamOptions, 'onDelta'>,
  onDelta?: StreamOptions['onDelta'],
): Promise<LlmAdapterChatResult> {
  let full = '';
  let thinking = '';
  const runningUsage: RawUsage = {};
  let hasUsage = false;
  let seenMessageStop = false;
  let sawExplicitStopReason = false;
  let seenStopReason: LlmFinishReason | undefined;

  await readSseStream(res, {
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs,
    maxBytes: MAX_STREAM_RESPONSE_BYTES,
    onFrame: (frame) => {
      const payload = frame.data.trim();
      if (!payload) return;
      let parsed: AnthropicSsePayload;
      try {
        parsed = JSON.parse(payload) as AnthropicSsePayload;
      } catch {
        // Ignore keepalive / non-JSON frames
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;

      if (parsed.type === 'error' || (frame.event === 'error' && parsed.error)) {
        options.onProviderTerminalConfirmed?.();
        throw createAnthropicPayloadError(parsed.error);
      }

      if (parsed.type === 'message_start') {
        if (mergeAnthropicUsage(runningUsage, parsed.message?.usage)) {
          hasUsage = true;
          options.onUsage?.({ ...runningUsage });
        }
        return;
      }

      if (parsed.type === 'content_block_delta') {
        const delta = parsed.delta;
        if (!delta) return;
        if (delta.type === 'thinking_delta') {
          if (typeof delta.thinking === 'string' && delta.thinking.length > 0) {
            thinking += delta.thinking;
            options.onThinking?.(delta.thinking);
          }
          return;
        }
        if (
          (delta.type === undefined || delta.type === 'text_delta') &&
          typeof delta.text === 'string' &&
          delta.text.length > 0
        ) {
          full += delta.text;
          onDelta?.(delta.text);
        }
        return;
      }

      if (parsed.type === 'message_delta') {
        if (mergeAnthropicUsage(runningUsage, parsed.usage)) {
          hasUsage = true;
          options.onUsage?.({ ...runningUsage });
        }
        const mapped = mapAnthropicStopReason(parsed.delta?.stop_reason);
        if (mapped !== undefined) {
          sawExplicitStopReason = true;
          seenStopReason = mapped;
          options.onProviderTerminalConfirmed?.();
        }
        return;
      }

      if (parsed.type === 'message_stop') {
        seenMessageStop = true;
        options.onProviderTerminalConfirmed?.();
      }
    },
  });

  const resolvedFinish: LlmFinishReason | undefined = sawExplicitStopReason
    ? seenStopReason
    : seenMessageStop
      ? 'stop'
      : undefined;
  if (resolvedFinish !== undefined) {
    options.onFinish?.(resolvedFinish);
  }

  return {
    text: full,
    ...(thinking ? { thinking } : {}),
    finishReason: resolvedFinish ?? 'unknown',
    ...(hasUsage ? { usage: { ...runningUsage } } : {}),
  };
}

async function parseAnthropicJsonResponse(
  res: Response,
  options: Omit<StreamOptions, 'onDelta'>,
  onDelta?: StreamOptions['onDelta'],
): Promise<LlmAdapterChatResult> {
  const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
  let data: AnthropicMessageResponse;
  try {
    data = JSON.parse(jsonText) as AnthropicMessageResponse;
  } catch {
    throw new LlmError('PROVIDER_ERROR', 'Anthropic 返回了无效的 JSON 响应。');
  }
  if (!data || typeof data !== 'object') {
    throw new LlmError('PROVIDER_ERROR', 'Anthropic 返回了无效的 JSON 响应。');
  }
  options.onProviderTerminalConfirmed?.();
  if (data.type === 'error') {
    throw createAnthropicPayloadError(data.error);
  }

  let text = '';
  let thinking = '';
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string') {
        thinking += block.thinking;
      } else if (block.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      }
    }
  }

  if (thinking) {
    options.onThinking?.(thinking);
  }
  if (text && onDelta) {
    onDelta(text);
  }

  const usage: RawUsage = {};
  const hasUsage = mergeAnthropicUsage(usage, data.usage);
  if (hasUsage) {
    options.onUsage?.({ ...usage });
  }

  const mappedFinish = mapAnthropicStopReason(data.stop_reason);
  const resolvedFinish: LlmFinishReason = mappedFinish ?? 'stop';
  options.onFinish?.(resolvedFinish);

  return {
    text,
    ...(thinking ? { thinking } : {}),
    finishReason: resolvedFinish,
    ...(hasUsage ? { usage } : {}),
  };
}

export const anthropicAdapter = {
  id: 'anthropic' as const,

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
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/messages');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await dispatchPaidFetch(
      resolved.endpointUrl,
      {
        method: 'POST',
        headers: buildAnthropicHeaders(config, true),
        signal: options.signal,
        redirect: 'error',
        body: buildAnthropicRequestBody(config, messages, options, true),
      },
      options,
    );

    if (!res.ok) {
      throw await buildHttpError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/json')) {
      const result = await parseAnthropicJsonResponse(res, options, options.onDelta);
      return result.text;
    }

    const result = await parseAnthropicSseResponse(res, options, options.onDelta);
    return result.text;
  },

  async chat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<LlmAdapterChatResult> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/messages');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await dispatchPaidFetch(
      resolved.endpointUrl,
      {
        method: 'POST',
        headers: buildAnthropicHeaders(config, true),
        signal: options.signal,
        redirect: 'error',
        body: buildAnthropicRequestBody(config, messages, options, false),
      },
      options,
    );

    if (!res.ok) {
      throw await buildHttpError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return parseAnthropicSseResponse(res, options);
    }
    return parseAnthropicJsonResponse(res, options);
  },

  async listModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/models');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }

    const res = await fetch(resolved.endpointUrl, {
      method: 'GET',
      headers: buildAnthropicHeaders(config, false),
      signal,
      redirect: 'error',
    });

    if (!res.ok) {
      throw await buildHttpError(res);
    }

    const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
    let json: { data?: Array<{ id?: unknown; display_name?: unknown }> };
    try {
      json = JSON.parse(jsonText) as {
        data?: Array<{ id?: unknown; display_name?: unknown }>;
      };
    } catch {
      throw new LlmError('PROVIDER_ERROR', 'Anthropic 模型列表响应不是有效的 JSON。');
    }

    if (!Array.isArray(json?.data)) return [];
    const models: ModelInfo[] = [];
    for (const item of json.data) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      const label = typeof item.display_name === 'string' ? item.display_name.trim() : '';
      models.push(label ? { id, label } : { id });
    }
    return models;
  },
} satisfies LlmProviderAdapter;
