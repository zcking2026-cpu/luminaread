import { AppError } from '../shared/errors';
import type {
  LlmAttemptLifecycle,
  LlmAttemptMeta,
  LlmChatResult,
  LlmErrorCode,
  LlmFinishReason,
  LlmMessage,
  LlmModelCapabilities,
  LlmStreamEvent,
  ModelInfo,
  RawUsage,
  TokenUsage,
  TokenUsageBreakdown,
} from '../shared/types/llm';
import type { ProviderConfig } from '../shared/types/settings';
import {
  estimateMessagesTokens,
  estimateTextTokens,
  isLocalOrLanBaseUrl,
} from '../shared/utils/pricing';

export type {
  LlmAttemptLifecycle,
  LlmAttemptMeta,
  LlmChatResult,
  LlmErrorCode,
  LlmFinishReason,
  LlmMessage,
  LlmModelCapabilities,
  LlmStreamEvent,
  ModelInfo,
  RawUsage,
  TokenUsage,
  TokenUsageBreakdown,
};

const RETRYABLE_LLM_ERROR_CODES = new Set<LlmErrorCode>([
  'RATE_LIMIT',
  'NETWORK_ERROR',
  'TIMEOUT',
]);

export interface LlmErrorMeta {
  retryAfterMs?: number;
  unknownOutcome?: boolean;
  usageBreakdown?: TokenUsageBreakdown;
  preSend?: boolean;
  cause?: unknown;
}

export class LlmError extends AppError {
  declare readonly code: LlmErrorCode;
  readonly partialUsage?: TokenUsage;
  readonly usageBreakdown?: TokenUsageBreakdown;
  readonly retryAfterMs?: number;
  readonly unknownOutcome?: boolean;
  readonly preSend?: boolean;

  constructor(
    code: LlmErrorCode,
    message: string,
    status?: number,
    partialUsage?: TokenUsage,
    meta?: LlmErrorMeta,
  ) {
    super(code, message, {
      status,
      retryable: RETRYABLE_LLM_ERROR_CODES.has(code),
      cause: meta?.cause,
    });
    this.name = 'LlmError';
    this.partialUsage = partialUsage;
    this.usageBreakdown = meta?.usageBreakdown;
    this.retryAfterMs = meta?.retryAfterMs;
    this.unknownOutcome = meta?.unknownOutcome ?? partialUsage?.unknownOutcome;
    this.preSend = meta?.preSend;
  }
}

export interface HttpStatusError extends Error {
  status?: number;
  retryAfterMs?: number;
  preSend?: boolean;
}

export function createHttpStatusError(
  message: string,
  status: number,
  retryAfterMs?: number,
): HttpStatusError {
  const err = new Error(message) as HttpStatusError;
  err.status = status;
  if (retryAfterMs !== undefined) {
    err.retryAfterMs = retryAfterMs;
  }
  return err;
}

export interface StreamOptions {
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxRetries?: number;
  retryBudgetMs?: number;
  idempotencyKey?: string;
  capabilities?: LlmModelCapabilities;
  attemptLifecycle?: LlmAttemptLifecycle;
  getRetryIndex?: () => number;
  consumeFallbackAttempt?: () => boolean;
  onStreamOptionsDowngraded?: () => void;
  onDelta?: (delta: string) => void;
  onThinking?: (thinking: string) => void;
  onUsage?: (usage: RawUsage) => void;
  onFinish?: (reason: LlmFinishReason) => void;
  onEvent?: (event: LlmStreamEvent) => void;
  onRequestDispatched?: () => void;
  onResponseAccepted?: () => void;
  onProviderTerminalConfirmed?: () => void;
}

/**
 * Checks abort state before invoking `onRequestDispatched` and issuing a paid `fetch`,
 * ensuring pre-aborted signals remain confirmed pre-send unexecuted.
 */
export async function dispatchPaidFetch(
  url: string,
  init: RequestInit,
  options: Pick<StreamOptions, 'signal' | 'onRequestDispatched'>,
): Promise<Response> {
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error ? reason : new LlmError('ABORTED', '请求已取消。');
  }
  options.onRequestDispatched?.();
  return fetch(url, init);
}

export interface LlmAdapterChatResult {
  text: string;
  thinking?: string;
  finishReason: LlmFinishReason;
  usage?: RawUsage;
}

export type ClassifiedLlmError = LlmError;

export interface LlmProviderAdapter {
  readonly id: ProviderConfig['type'];
  capabilities(config: ProviderConfig): LlmModelCapabilities;
  chat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'>,
  ): Promise<LlmAdapterChatResult>;
  streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string>;
  listModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
  classifyError(
    err: unknown,
    config: ProviderConfig,
    timedOut?: boolean,
  ): ClassifiedLlmError;
  normalizeUsage(
    raw: RawUsage | null | undefined,
    messages: LlmMessage[],
    outputText: string,
  ): TokenUsage;
}

/** Backward-compatible alias for existing imports. */
export type LlmAdapter = LlmProviderAdapter;

const transportDisconnectErrors = new WeakSet<object>();
const preRetryRejectionErrors = new WeakSet<object>();

export function markTransportDisconnectError(err: unknown): void {
  if (typeof err === 'object' && err !== null) {
    transportDisconnectErrors.add(err);
  }
}

export function isTransportDisconnectError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && transportDisconnectErrors.has(err);
}

export function markPreRetryRejectionError(err: unknown): void {
  if (typeof err === 'object' && err !== null) {
    preRetryRejectionErrors.add(err);
  }
}

export function isPreRetryRejectionError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && preRetryRejectionErrors.has(err);
}

const NETWORK_ERROR_MESSAGE_RE =
  /fetch|network|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EPIPE|socket|stream (?:dropped|reset|closed|aborted|interrupted|ended)|connection (?:lost|reset|closed)/i;

export function classifyLlmError(
  err: unknown,
  config: ProviderConfig,
  didTimeout = false,
): ClassifiedLlmError {
  if (err instanceof LlmError) return err;

  if (didTimeout) {
    return new LlmError('TIMEOUT', '模型请求超时，请检查网络或稍后重试。', undefined, undefined, {
      cause: err,
    });
  }

  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return new LlmError('ABORTED', '请求已取消。', undefined, undefined, { cause: err });
  }

  const status = (err as { status?: number } | undefined)?.status;
  const retryAfterMs = (err as { retryAfterMs?: number } | undefined)?.retryAfterMs;
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (status === 401) {
    return new LlmError('AUTH_ERROR', '接口鉴权失败（401），请检查 API Key 是否正确。', 401, undefined, {
      cause: err,
    });
  }
  if (status === 403) {
    if (isLocalOrLanBaseUrl(config.baseUrl)) {
      return new LlmError(
        'FORBIDDEN_ORIGIN',
        '本地模型接口返回 403，通常是 Origin 请求头被拦截；请在设置中开启“自动剥离 Origin 请求头”并保存后重试。',
        403,
        undefined,
        { cause: err },
      );
    }
    return new LlmError('AUTH_ERROR', '接口拒绝访问（403），请检查密钥权限或模型名称。', 403, undefined, {
      cause: err,
    });
  }
  if (status === 429) {
    return new LlmError('RATE_LIMIT', '请求频率受限（429），稍等片刻再试。', 429, undefined, {
      retryAfterMs,
      cause: err,
    });
  }
  if (status && status >= 400) {
    return new LlmError(
      'PROVIDER_ERROR',
      `模型服务返回错误（HTTP ${status}）：${rawMessage.slice(0, 180)}`,
      status,
      undefined,
      { retryAfterMs, cause: err },
    );
  }

  if (
    isTransportDisconnectError(err) ||
    err instanceof TypeError ||
    NETWORK_ERROR_MESSAGE_RE.test(rawMessage)
  ) {
    const hint = isLocalOrLanBaseUrl(config.baseUrl)
      ? '无法连接本地模型服务，请确认 Magpie / 本地接口已启动且端口地址正确。'
      : '网络连接失败，请检查接口地址与网络代理设置。';
    return new LlmError('NETWORK_ERROR', hint, undefined, undefined, { cause: err });
  }

  return new LlmError('PROVIDER_ERROR', rawMessage || '模型调用发生未知错误。', undefined, undefined, {
    cause: err,
  });
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    return undefined;
  }
  return value === 0 ? 0 : value;
}

export function normalizeLlmUsage(
  raw: RawUsage | null | undefined,
  messages: LlmMessage[],
  outputText: string,
): TokenUsage {
  const estPrompt = estimateMessagesTokens(messages);
  const estCompletion = estimateTextTokens(outputText);

  const basePrompt = toNonNegativeInt(raw?.promptTokens);
  // Anthropic reports cache_creation / cache_read separately from input_tokens (additive).
  // OpenAI & Gemini report cachedInputTokens as an inclusive subset of promptTokens (non-additive).
  const cacheCreation = toNonNegativeInt(raw?.cacheCreationInputTokens) ?? 0;
  const cacheRead = toNonNegativeInt(raw?.cacheReadInputTokens) ?? 0;
  const rawPrompt =
    basePrompt !== undefined ? basePrompt + cacheCreation + cacheRead : undefined;

  const baseCompletion = toNonNegativeInt(raw?.completionTokens);
  // Gemini reports thoughtsTokenCount separately from candidatesTokenCount (additive).
  // OpenAI reports reasoningTokens as an inclusive subset of completionTokens (non-additive).
  const thinking = toNonNegativeInt(raw?.thinkingTokens) ?? 0;
  const rawCompletion =
    baseCompletion !== undefined ? baseCompletion + thinking : undefined;

  const rawTotal = toNonNegativeInt(raw?.totalTokens);

  const hasPrompt = typeof rawPrompt === 'number' && rawPrompt > 0;
  const hasCompletion =
    typeof rawCompletion === 'number' &&
    (outputText.length === 0 ? rawCompletion >= 0 : rawCompletion > 0);

  if (hasPrompt && hasCompletion) {
    const sum = rawPrompt + rawCompletion;
    if (rawTotal === undefined || rawTotal === sum) {
      return {
        promptTokens: rawPrompt,
        completionTokens: rawCompletion,
        totalTokens: sum,
        source: 'api',
      };
    }
    return {
      promptTokens: rawPrompt,
      completionTokens: rawCompletion,
      totalTokens: Math.max(rawTotal, sum),
      source: 'estimated',
    };
  }

  const promptTokens = hasPrompt ? rawPrompt : estPrompt;
  const completionTokens = hasCompletion
    ? rawCompletion
    : (outputText.length > 0 ? estCompletion : 0) + thinking;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    source: 'estimated',
  };
}
