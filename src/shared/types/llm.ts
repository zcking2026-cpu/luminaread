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

export interface ModelInfo {
  id: string;
  label?: string;
}
