import { AppError } from '../shared/errors';
import type {
  LlmErrorCode,
  LlmMessage,
  ModelInfo,
  RawUsage,
  TokenUsage,
} from '../shared/types/llm';
import type { ProviderConfig } from '../shared/types/settings';

export type { LlmErrorCode, LlmMessage, ModelInfo, RawUsage, TokenUsage };

const RETRYABLE_LLM_ERROR_CODES = new Set<LlmErrorCode>([
  'RATE_LIMIT',
  'NETWORK_ERROR',
  'TIMEOUT',
]);

export class LlmError extends AppError {
  declare readonly code: LlmErrorCode;
  readonly partialUsage?: TokenUsage;

  constructor(
    code: LlmErrorCode,
    message: string,
    status?: number,
    partialUsage?: TokenUsage,
  ) {
    super(code, message, {
      status,
      retryable: RETRYABLE_LLM_ERROR_CODES.has(code),
    });
    this.name = 'LlmError';
    this.partialUsage = partialUsage;
  }
}

export interface StreamOptions {
  signal?: AbortSignal;
  temperature?: number;
  timeoutMs?: number;
  onDelta?: (delta: string) => void;
  onUsage?: (usage: RawUsage) => void;
  onResponseAccepted?: () => void;
}

export interface LlmAdapter {
  streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string>;
  listModels?(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
}
