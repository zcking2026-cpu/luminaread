import type { ProviderConfig } from '../shared/types/settings';
import {
  estimateMessagesTokens,
  estimateTextTokens,
  isLocalOrLanBaseUrl,
} from '../shared/utils/pricing';
import { openAiCompatibleAdapter } from './adapters/openai-compatible';
import { geminiAdapter } from './adapters/gemini';
import { anthropicAdapter } from './adapters/anthropic';
import {
  LlmError,
  type LlmAdapter,
  type LlmMessage,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
  type TokenUsage,
} from './types';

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

export function normalizeUsage(
  raw: RawUsage | null,
  messages: LlmMessage[],
  text: string,
): TokenUsage {
  const estPrompt = estimateMessagesTokens(messages);
  const estCompletion = estimateTextTokens(text);

  const basePrompt = toNonNegativeInt(raw?.promptTokens);
  const cacheCreation = toNonNegativeInt(raw?.cacheCreationInputTokens) ?? 0;
  const cacheRead = toNonNegativeInt(raw?.cacheReadInputTokens) ?? 0;
  const rawPrompt =
    basePrompt !== undefined ? basePrompt + cacheCreation + cacheRead : undefined;

  const baseCompletion = toNonNegativeInt(raw?.completionTokens);
  const thinking = toNonNegativeInt(raw?.thinkingTokens) ?? 0;
  const rawCompletion =
    baseCompletion !== undefined ? baseCompletion + thinking : undefined;

  const rawTotal = toNonNegativeInt(raw?.totalTokens);

  const hasPrompt = typeof rawPrompt === 'number' && rawPrompt > 0;
  const hasCompletion =
    typeof rawCompletion === 'number' &&
    (text.length === 0 ? rawCompletion >= 0 : rawCompletion > 0);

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
    : (text.length > 0 ? estCompletion : 0) + thinking;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    source: 'estimated',
  };
}

function getAdapter(config: ProviderConfig): LlmAdapter {
  switch (config.type) {
    case 'gemini':
      return geminiAdapter;
    case 'anthropic':
      return anthropicAdapter;
    default:
      return openAiCompatibleAdapter;
  }
}

function validateConfig(config: ProviderConfig): void {
  if (!config.baseUrl?.trim() || !config.model?.trim()) {
    throw new LlmError(
      'MISSING_CONFIG',
      '请先在“安静书房 → 模型设置”中填写完整的接口地址（Base URL）和模型名称。',
    );
  }
  if (config.type !== 'openai-compatible' && !config.apiKey?.trim()) {
    throw new LlmError('MISSING_CONFIG', '该原生接口需要填写 API Key 后才能调用。');
  }
}

function classifyError(err: unknown, config: ProviderConfig): LlmError {
  if (err instanceof LlmError) return err;

  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return new LlmError('ABORTED', '请求已取消。');
  }

  const status = (err as { status?: number } | undefined)?.status;
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (status === 401) {
    return new LlmError('AUTH_ERROR', '接口鉴权失败（401），请检查 API Key 是否正确。', 401);
  }
  if (status === 403) {
    if (isLocalOrLanBaseUrl(config.baseUrl)) {
      return new LlmError(
        'FORBIDDEN_ORIGIN',
        '本地模型接口返回 403，通常是 Origin 请求头被拦截；请在设置中开启“自动剥离 Origin 请求头”并保存后重试。',
        403,
      );
    }
    return new LlmError('AUTH_ERROR', '接口拒绝访问（403），请检查密钥权限或模型名称。', 403);
  }
  if (status === 429) {
    return new LlmError('RATE_LIMIT', '请求频率受限（429），稍等片刻再试。', 429);
  }
  if (status && status >= 400) {
    return new LlmError('PROVIDER_ERROR', `模型服务返回错误（HTTP ${status}）：${rawMessage.slice(0, 180)}`, status);
  }

  if (err instanceof TypeError || /fetch|network|ECONNREFUSED/i.test(rawMessage)) {
    const hint = isLocalOrLanBaseUrl(config.baseUrl)
      ? '无法连接本地模型服务，请确认 Magpie / 本地接口已启动且端口地址正确。'
      : '网络连接失败，请检查接口地址与网络代理设置。';
    return new LlmError('NETWORK_ERROR', hint);
  }

  return new LlmError('PROVIDER_ERROR', rawMessage || '模型调用发生未知错误。');
}

export function createLlmClient(config: ProviderConfig) {
  const adapter = getAdapter(config);

  async function streamChatWithUsage(
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<{ text: string; usage: TokenUsage }> {
    validateConfig(config);
    let responseAccepted = false;
    let accumulatedText = '';
    let capturedRawUsage: RawUsage | null = null;

    try {
      const text = await adapter.streamChat(config, messages, {
        ...options,
        onResponseAccepted: () => {
          responseAccepted = true;
          options.onResponseAccepted?.();
        },
        onDelta: (delta) => {
          accumulatedText += delta;
          options.onDelta?.(delta);
        },
        onUsage: (usage) => {
          capturedRawUsage = usage;
          options.onUsage?.(usage);
        },
      });
      return {
        text,
        usage: normalizeUsage(capturedRawUsage, messages, text || accumulatedText),
      };
    } catch (err) {
      const classified = classifyError(err, config);
      if (responseAccepted) {
        let partialUsage: TokenUsage;
        if (accumulatedText.length > 0 || capturedRawUsage !== null) {
          partialUsage = normalizeUsage(capturedRawUsage, messages, accumulatedText);
        } else {
          const estPrompt = estimateMessagesTokens(messages);
          partialUsage = {
            promptTokens: estPrompt,
            completionTokens: 0,
            totalTokens: estPrompt,
            source: 'estimated',
            unknownOutcome: true,
          };
        }
        throw new LlmError(classified.code, classified.message, classified.status, partialUsage);
      }
      throw classified;
    }
  }

  async function chatWithUsage(
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<{ text: string; usage: TokenUsage }> {
    return streamChatWithUsage(messages, options);
  }

  async function streamChat(messages: LlmMessage[], options: StreamOptions = {}): Promise<string> {
    const { text } = await streamChatWithUsage(messages, options);
    return text;
  }

  async function chat(messages: LlmMessage[], options: Omit<StreamOptions, 'onDelta'> = {}): Promise<string> {
    return streamChat(messages, options);
  }

  async function testConnection(
    signal?: AbortSignal,
  ): Promise<{ ok: true; latencyMs: number; usage: TokenUsage }> {
    validateConfig(config);
    const start = Date.now();
    const { usage } = await streamChatWithUsage([{ role: 'user', content: 'Reply with OK.' }], {
      signal,
      temperature: 0,
    });
    return { ok: true, latencyMs: Date.now() - start, usage };
  }

  async function listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (!config.baseUrl?.trim()) {
      throw new LlmError('MISSING_CONFIG', '请先填写接口地址（Base URL）。');
    }
    if (!adapter.listModels) {
      return [];
    }
    try {
      return await adapter.listModels(config, signal);
    } catch (err) {
      throw classifyError(err, config);
    }
  }

  return { streamChat, chat, streamChatWithUsage, chatWithUsage, testConnection, listModels };
}
