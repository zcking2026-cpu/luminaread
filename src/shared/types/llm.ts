export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type LlmFinishReason =
  | 'stop'
  | 'length'
  | 'content_filter'
  | 'error'
  | 'aborted'
  | 'unknown';

export interface TokenUsageBreakdown {
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
}

export interface RawUsage {
  promptTokens?: number;
  completionTokens?: number;
  thinkingTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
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
  | 'INVALID_REQUEST'
  | 'AUTH_ERROR'
  | 'FORBIDDEN_ORIGIN'
  | 'RATE_LIMIT'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'PROVIDER_ERROR';

export interface LlmModelCapabilities {
  supportsTemperature: boolean;
  supportsStreaming: boolean;
  supportsStreamUsageOptions: boolean;
  supportsThinking: boolean;
  maxOutputTokens: number;
  maxTokensParam: 'max_tokens' | 'max_completion_tokens';
  supportsSystemRole: boolean;
  supportsListModels: boolean;
}

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'usage'; usage: RawUsage }
  | { type: 'done'; reason: LlmFinishReason }
  | { type: 'error'; code: LlmErrorCode; message: string; status?: number };

export interface LlmChatResult {
  text: string;
  thinking?: string;
  usage: TokenUsage;
  usageBreakdown?: TokenUsageBreakdown;
  finishReason: LlmFinishReason;
}

export interface ModelInfo {
  id: string;
  label?: string;
}

export interface LlmAttemptMeta {
  attemptId: string | null;
  parentOperationId: string;
  retryAttemptIndex: number;
}

export interface LlmAttemptLifecycle {
  getActiveAttemptId(): string;
  getActiveAttemptMeta(): LlmAttemptMeta;
  beforeRetrySend(info: {
    priorAttemptId: string;
    reason: string;
    retryIndex: number;
  }): Promise<{ nextAttemptId: string }>;
}
