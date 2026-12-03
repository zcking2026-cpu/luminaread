import { AppError } from '../shared/errors';
import type {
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

export type {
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
  preSend?: boolean;
  cause?: unknown;
}

export class LlmError extends AppError {
  declare readonly code: LlmErrorCode;
  readonly partialUsage?: TokenUsage;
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
  onDelta?: (delta: string) => void;
  onThinking?: (thinking: string) => void;
  onUsage?: (usage: RawUsage) => void;
  onFinish?: (reason: LlmFinishReason) => void;
  onEvent?: (event: LlmStreamEvent) => void;
  onResponseAccepted?: () => void;
}

export interface LlmAdapterChatResult {
  text: string;
  thinking?: string;
  finishReason: LlmFinishReason;
  usage?: RawUsage;
}

export interface LlmProviderAdapter {
  readonly id?: ProviderConfig['type'];
  streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string>;
  chat?(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'>,
  ): Promise<LlmAdapterChatResult>;
  listModels?(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
}

/** Backward-compatible alias for existing imports. */
export type LlmAdapter = LlmProviderAdapter;
