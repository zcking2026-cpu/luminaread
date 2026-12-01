import type { ProviderConfig } from '../shared/types/settings';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type LlmErrorCode =
  | 'MISSING_CONFIG'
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

  constructor(code: LlmErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
  }
}

export interface StreamOptions {
  signal?: AbortSignal;
  temperature?: number;
  onDelta?: (delta: string) => void;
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
