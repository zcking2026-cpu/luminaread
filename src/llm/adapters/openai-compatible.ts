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
  classifyLlmError,
  createHttpStatusError,
  dispatchPaidFetch,
  LlmError,
  markPreRetryRejectionError,
  normalizeLlmUsage,
  type ClassifiedLlmError,
  type LlmAdapterChatResult,
  type LlmErrorCode,
  type LlmFinishReason,
  type LlmMessage,
  type LlmModelCapabilities,
  type LlmProviderAdapter,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
  type TokenUsage,
} from '../types';

const endpointsWithoutStreamOptions = new Set<string>();

export function resetStreamOptionsDowngradeCacheForTest(): void {
  endpointsWithoutStreamOptions.clear();
}

const STREAM_OPTIONS_DETAIL_REJECTION_RE =
  /\b(?:extra_forbidden|value_error|unsupported|unknown|unrecognized|extra|invalid|not[-_\s]?allowed|unexpected|forbidden|disallowed|schema|additional\s+properties|not\s+permitted|not\s+supported|does\s+not\s+support|does\s+not\s+exist|cannot\s+use)\b/i;
const STREAM_OPTIONS_CLAUSE_BEFORE_RE =
  /\b(?:unknown|unrecognized|unsupported|invalid|unexpected|extra|disallowed|forbidden|not\s+(?:allowed|permitted|supported)|does\s+not\s+support)(?:\s+(?:request|body|json))?(?:\s+(?:parameter|field|property|option|key|argument|input|setting)s?)?(?:\s+supplied)?(?:\s+(?:named|called))?(?:\s*[:=]\s*|\s+)['"`]?(?:stream_options\.include_usage|stream_options|include_usage)['"`]?(?=$|[\s,;:!?)\]}"']|\.(?=$|\s|[)\]}"']))/i;
const STREAM_OPTIONS_CLAUSE_AFTER_RE =
  /(?:^|[\s([{"'`])(?:stream_options\.include_usage|stream_options|include_usage)['"`]?\s*(?:is\s+(?:not\s+(?:supported|allowed|permitted|recognized|valid)|(?:an?\s+)?(?:unknown|unrecognized|unsupported|invalid|unexpected|extra|disallowed|forbidden)(?:\s+(?:parameter|field|property|option|key|argument|input|setting))?)|(?:parameter|field|property|option|key|argument|input|setting)\s+(?:is\s+)?(?:not\s+(?:supported|allowed|permitted|recognized|valid)|unknown|unrecognized|unsupported|invalid|unexpected|extra|disallowed|forbidden)|[:=]\s*(?:extra\s+(?:fields?|inputs?)\s+(?:(?:is|are)\s+)?not\s+permitted|unknown|unrecognized|unsupported|invalid|unexpected|extra|disallowed|forbidden|not\s+(?:supported|allowed|permitted))|(?:not\s+(?:supported|allowed|permitted)|unsupported|unknown|unrecognized|unexpected|forbidden|disallowed))(?=$|[\s,;:!?)\]}"']|\.(?=$|\s|[)\]}"']))/i;
const UNRELATED_400_ERROR_RE =
  /context_length|maximum context|token limit|model_not_found|model .* not found|insufficient_quota|billing|content_policy|content_filter|safety|invalid_api_key|authentication|unauthorized|rate_limit/i;

function isStreamOptionsParamName(param: unknown): boolean {
  if (typeof param !== 'string') return false;
  const normalized = param.trim().toLowerCase();
  return (
    normalized === 'stream_options' ||
    normalized === 'stream_options.include_usage' ||
    normalized === 'include_usage'
  );
}

const SUPPORTED_FASTAPI_STREAM_OPTIONS_LOCS: readonly (readonly string[])[] = [
  ['stream_options'],
  ['body', 'stream_options'],
  ['stream_options', 'include_usage'],
  ['body', 'stream_options', 'include_usage'],
  ['include_usage'],
  ['body', 'include_usage'],
];

function isSupportedStreamOptionsLoc(loc: unknown[]): boolean {
  if (loc.length === 0) return false;
  const normalized: string[] = [];
  for (const segment of loc) {
    if (typeof segment !== 'string') return false;
    const lowered = segment.trim().toLowerCase();
    if (!lowered) return false;
    normalized.push(lowered);
  }
  return SUPPORTED_FASTAPI_STREAM_OPTIONS_LOCS.some(
    (supported) =>
      supported.length === normalized.length &&
      supported.every((part, idx) => part === normalized[idx]),
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function collectRecognizedDiagnosticStrings(
  record: Record<string, unknown>,
  errObj: Record<string, unknown> | null,
): string[] {
  const candidates: unknown[] = [
    errObj?.message,
    errObj?.detail,
    errObj?.msg,
    errObj?.reason,
    record.message,
    record.detail,
    record.error,
    record.msg,
    record.reason,
  ];
  const out: string[] = [];
  for (const value of candidates) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function hasDirectStreamOptionsRejectionClause(text: string): boolean {
  if (!text || UNRELATED_400_ERROR_RE.test(text)) {
    return false;
  }
  return (
    STREAM_OPTIONS_CLAUSE_BEFORE_RE.test(text) ||
    STREAM_OPTIONS_CLAUSE_AFTER_RE.test(text)
  );
}

function isStreamOptionsUnsupported400(errBody: string): boolean {
  const trimmed = errBody.trim();
  if (!trimmed) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Non-JSON error body falls through to direct clause text checks
    return hasDirectStreamOptionsRejectionClause(trimmed);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }

  const record = parsed as Record<string, unknown>;
  const errObj =
    record.error && typeof record.error === 'object' && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : null;

  const structuredCodeText = [record.code, record.type, errObj?.code, errObj?.type]
    .filter(isNonEmptyString)
    .join(' ');
  if (structuredCodeText && UNRELATED_400_ERROR_RE.test(structuredCodeText)) {
    return false;
  }

  const diagnosticStrings = collectRecognizedDiagnosticStrings(record, errObj);

  const structuredParam = isNonEmptyString(errObj?.param)
    ? errObj.param
    : isNonEmptyString(record.param)
      ? record.param
      : undefined;
  if (structuredParam !== undefined) {
    if (!isStreamOptionsParamName(structuredParam)) {
      return false;
    }
    return !diagnosticStrings.some((s) => UNRELATED_400_ERROR_RE.test(s));
  }

  if (Array.isArray(record.detail)) {
    let hasAnyLoc = false;
    let hasStreamOptionsRejection = false;
    for (const item of record.detail) {
      if (!item || typeof item !== 'object') continue;
      const detailItem = item as { loc?: unknown; type?: unknown; msg?: unknown };
      const loc = Array.isArray(detailItem.loc) ? detailItem.loc : [];
      if (loc.length === 0) continue;
      hasAnyLoc = true;
      if (isSupportedStreamOptionsLoc(loc)) {
        const detailType = typeof detailItem.type === 'string' ? detailItem.type : '';
        const detailMsg = typeof detailItem.msg === 'string' ? detailItem.msg : '';
        const detailText = `${detailType} ${detailMsg}`;
        if (
          STREAM_OPTIONS_DETAIL_REJECTION_RE.test(detailText) &&
          !UNRELATED_400_ERROR_RE.test(detailText)
        ) {
          hasStreamOptionsRejection = true;
        }
      }
    }
    if (hasAnyLoc) {
      return hasStreamOptionsRejection;
    }
  }

  if (diagnosticStrings.some((s) => UNRELATED_400_ERROR_RE.test(s))) {
    return false;
  }
  return diagnosticStrings.some((s) => hasDirectStreamOptionsRejectionClause(s));
}

function canConsumeFallbackAttempt(options: StreamOptions): boolean {
  if (typeof options.consumeFallbackAttempt === 'function') {
    return options.consumeFallbackAttempt();
  }
  if (typeof options.maxRetries === 'number' && !Number.isNaN(options.maxRetries)) {
    return options.maxRetries > 0;
  }
  return true;
}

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
  if (typeof rawReason !== 'string') return undefined;
  const trimmed = rawReason.trim();
  if (!trimmed) return undefined;
  switch (trimmed) {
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
  }
  if (
    typeof options.maxTokens === 'number' &&
    Number.isFinite(options.maxTokens) &&
    Math.floor(options.maxTokens) > 0
  ) {
    const maxTokensKey = capabilities.maxTokensParam ?? 'max_tokens';
    body[maxTokensKey] = Math.floor(options.maxTokens);
  }
  if (stream && withStreamOptions) {
    body.stream_options = { include_usage: true };
  }
  return JSON.stringify(body);
}

async function throwHttpStatusError(
  res: Response,
  onProviderTerminalConfirmed?: () => void,
): Promise<never> {
  if ((res.status >= 400 && res.status < 500) || res.status === 503) {
    onProviderTerminalConfirmed?.();
  }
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

function parseJsonResponseText<T>(rawText: string, code: LlmErrorCode, message: string): T {
  try {
    return JSON.parse(rawText) as T;
  } catch (err) {
    throw new LlmError(code, message, undefined, undefined, { cause: err });
  }
}

async function parseJsonChatResponse(
  res: Response,
  options: Pick<
    StreamOptions,
    'onDelta' | 'onThinking' | 'onUsage' | 'onFinish' | 'onProviderTerminalConfirmed'
  >,
  supportsThinking: boolean,
): Promise<LlmAdapterChatResult> {
  const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
  const data = parseJsonResponseText<OpenAiResponsePayload | null>(
    jsonText,
    'NETWORK_ERROR',
    'OpenAI 兼容接口返回了无效的 JSON 响应。',
  );
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new LlmError('NETWORK_ERROR', 'OpenAI 兼容接口返回了无效的 JSON 响应。');
  }
  options.onProviderTerminalConfirmed?.();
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
    if (supportsThinking) {
      const thinkParser = new ThinkTagStreamParser(emitText, emitThinking);
      thinkParser.push(contentText);
      thinkParser.finish();
    } else {
      emitText(contentText);
    }
  }

  const usage = parseOpenAiUsage(data.usage);
  if (usage) {
    options.onUsage?.(usage);
  }

  const mappedFinish = mapFinishReason(choice?.finish_reason);
  const resolvedFinish: LlmFinishReason = mappedFinish ?? 'stop';
  options.onFinish?.(resolvedFinish);

  return {
    text: fullText,
    ...(fullThinking ? { thinking: fullThinking } : {}),
    finishReason: resolvedFinish,
    ...(usage ? { usage } : {}),
  };
}

async function consumeOpenAiSseResponse(
  res: Response,
  options: Pick<
    StreamOptions,
    | 'signal'
    | 'idleTimeoutMs'
    | 'onDelta'
    | 'onThinking'
    | 'onUsage'
    | 'onFinish'
    | 'onProviderTerminalConfirmed'
  >,
  supportsThinking: boolean,
): Promise<LlmAdapterChatResult> {
  let fullText = '';
  let fullThinking = '';
  let lastUsage: RawUsage | undefined;
  let seenDone = false;
  let seenExplicitFinish = false;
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

  const thinkParser = supportsThinking
    ? new ThinkTagStreamParser(emitText, emitThinking)
    : null;

  const onFrame = (frame: SseFrame): void => {
    const data = frame.data.trim();
    if (!data) return;
    if (data === '[DONE]') {
      seenDone = true;
      options.onProviderTerminalConfirmed?.();
      return;
    }

    let parsed: OpenAiResponsePayload;
    try {
      parsed = JSON.parse(data) as OpenAiResponsePayload;
    } catch {
      if (frame.event === 'error') {
        options.onProviderTerminalConfirmed?.();
        throw new LlmError('PROVIDER_ERROR', data || 'Provider stream error');
      }
      // Ignore non-JSON keepalive lines
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      if (frame.event === 'error') {
        options.onProviderTerminalConfirmed?.();
        throw new LlmError('PROVIDER_ERROR', data || 'Provider stream error');
      }
      return;
    }

    if (parsed.error !== undefined && parsed.error !== null) {
      options.onProviderTerminalConfirmed?.();
      throw createProviderPayloadError(parsed.error);
    }
    if (frame.event === 'error') {
      options.onProviderTerminalConfirmed?.();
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
        if (thinkParser) {
          thinkParser.push(contentText);
        } else {
          emitText(contentText);
        }
      }

      const mapped = mapFinishReason(choice.finish_reason);
      if (mapped !== undefined) {
        seenExplicitFinish = true;
        seenFinishReason = mapped;
        options.onProviderTerminalConfirmed?.();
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

  thinkParser?.finish();
  const resolvedFinish: LlmFinishReason | undefined = seenExplicitFinish
    ? (seenFinishReason ?? 'unknown')
    : seenDone
      ? 'stop'
      : undefined;
  if (resolvedFinish !== undefined) {
    options.onFinish?.(resolvedFinish);
  }

  return {
    text: fullText,
    ...(fullThinking ? { thinking: fullThinking } : {}),
    finishReason: resolvedFinish ?? 'unknown',
    ...(lastUsage ? { usage: lastUsage } : {}),
  };
}

export const openAiCompatibleAdapter = {
  id: 'openai-compatible' as const,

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

    let res = await dispatchPaidFetch(
      endpoint,
      {
        method: 'POST',
        headers,
        signal: options.signal,
        redirect: 'error',
        body: buildBody(includeStreamOptions),
      },
      options,
    );

    if (includeStreamOptions && (res.status === 400 || res.status === 422)) {
      options.onProviderTerminalConfirmed?.();
      const errBody = await readBoundedErrorBody(res);
      if (!isStreamOptionsUnsupported400(errBody) || !canConsumeFallbackAttempt(options)) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        throw createHttpStatusError(
          errBody || `HTTP ${res.status}`,
          res.status,
          retryAfterMs ?? undefined,
        );
      }
      if (options.attemptLifecycle) {
        const retryIndex = options.getRetryIndex?.() ?? 1;
        try {
          await options.attemptLifecycle.beforeRetrySend({
            priorAttemptId: options.attemptLifecycle.getActiveAttemptId(),
            reason: 'stream_options_fallback',
            retryIndex,
          });
        } catch (preRetryErr) {
          markPreRetryRejectionError(preRetryErr);
          throw preRetryErr;
        }
      }
      options.onStreamOptionsDowngraded?.();
      res = await dispatchPaidFetch(
        endpoint,
        {
          method: 'POST',
          headers,
          signal: options.signal,
          redirect: 'error',
          body: buildBody(false),
        },
        options,
      );
      if (res.ok && cacheKey) {
        endpointsWithoutStreamOptions.add(cacheKey);
      }
    }

    if (!res.ok) {
      await throwHttpStatusError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    // Graceful fallback if local gateway ignores stream=true and returns plain JSON
    if (contentType.includes('application/json')) {
      const result = await parseJsonChatResponse(res, options, capabilities.supportsThinking);
      return result.text;
    }

    const result = await consumeOpenAiSseResponse(res, options, capabilities.supportsThinking);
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

    const res = await dispatchPaidFetch(
      endpoint,
      {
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
      },
      options,
    );

    if (!res.ok) {
      await throwHttpStatusError(res, options.onProviderTerminalConfirmed);
    }

    options.onResponseAccepted?.();

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return consumeOpenAiSseResponse(res, options, capabilities.supportsThinking);
    }

    return parseJsonChatResponse(res, options, capabilities.supportsThinking);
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
    const json = parseJsonResponseText<{
      error?: OpenAiErrorPayload | string | null;
      data?: Array<{ id?: string }>;
    } | null>(
      jsonText,
      'PROVIDER_ERROR',
      'OpenAI 兼容接口模型列表响应不是有效的 JSON。',
    );
    if (!json || typeof json !== 'object' || Array.isArray(json)) return [];
    if (json.error !== undefined && json.error !== null) {
      throw createProviderPayloadError(json.error);
    }
    if (!Array.isArray(json.data)) return [];
    return json.data
      .filter((m): m is { id: string } => typeof m?.id === 'string' && m.id.length > 0)
      .map((m) => ({ id: m.id }));
  },
} satisfies LlmProviderAdapter;
