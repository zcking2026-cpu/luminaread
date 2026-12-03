import type { ProviderConfig } from '../shared/types/settings';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface RawUsage {
  promptTokens?: number;
  completionTokens?: number;
  thinkingTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  totalTokens?: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  source: 'api' | 'estimated';
  unknownOutcome?: boolean;
}

export type LlmErrorCode =
  | 'MISSING_CONFIG'
  | 'INVALID_URL'
  | 'PERMISSION_DENIED'
  | 'RESPONSE_TOO_LARGE'
  | 'AUTH_ERROR'
  | 'FORBIDDEN_ORIGIN'
  | 'RATE_LIMIT'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'PROVIDER_ERROR';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly status?: number;
  readonly partialUsage?: TokenUsage;

  constructor(
    code: LlmErrorCode,
    message: string,
    status?: number,
    partialUsage?: TokenUsage,
  ) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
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

export interface ModelInfo {
  id: string;
  label?: string;
}

export interface LlmAdapter {
  streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string>;
  listModels?(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]>;
}
