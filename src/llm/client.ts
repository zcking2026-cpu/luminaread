import type { ProviderConfig } from '../shared/types/settings';
import {
  estimateMessagesTokens,
  estimateTextTokens,
  isLocalOrLanBaseUrl,
} from '../shared/utils/pricing';
import {
  LLM_DIAGNOSTIC_TIMEOUT_MS,
  LLM_STREAM_TIMEOUT_MS,
} from '../shared/validation/limits';
import { validateLlmBaseUrl } from '../shared/validation/url-security';
import { anthropicAdapter } from './adapters/anthropic';
import { geminiAdapter } from './adapters/gemini';
import { openAiCompatibleAdapter } from './adapters/openai-compatible';
import { resolveModelCapabilities } from './capabilities';
import {
  DEFAULT_LLM_CONNECT_TIMEOUT_MS,
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  isResilientFailure,
  runWithResilience,
} from './resilience';
import {
  LlmError,
  type LlmChatResult,
  type LlmFinishReason,
  type LlmMessage,
  type LlmModelCapabilities,
  type LlmProviderAdapter,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
  type TokenUsage,
  type TokenUsageBreakdown,
} from './types';

export type EndpointUseGuard = (
  baseUrl: string,
  stripOriginHeader: boolean,
) => Promise<() => void>;

const NOOP_RELEASE = (): void => {};

let registeredEndpointUseGuard: EndpointUseGuard | null = null;

export function setLlmEndpointUseGuard(guard: EndpointUseGuard | null): void {
  registeredEndpointUseGuard = guard;
}

async function acquireRegisteredEndpointUse(
  baseUrl: string,
  stripOriginHeader: boolean,
  override?: EndpointUseGuard,
): Promise<() => void> {
  const guard = override ?? registeredEndpointUseGuard;
  if (!guard) return NOOP_RELEASE;
  return guard(baseUrl, stripOriginHeader);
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

export function extractUsageBreakdown(raw: RawUsage | null): TokenUsageBreakdown | undefined {
  if (!raw) return undefined;
  const cachedInputTokens =
    toNonNegativeInt(raw.cachedInputTokens) ?? toNonNegativeInt(raw.cacheReadInputTokens);
  const cacheCreationInputTokens = toNonNegativeInt(raw.cacheCreationInputTokens);
  const reasoningTokens =
    toNonNegativeInt(raw.reasoningTokens) ?? toNonNegativeInt(raw.thinkingTokens);

  if (
    cachedInputTokens === undefined &&
    cacheCreationInputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export function normalizeUsage(
  raw: RawUsage | null,
  messages: LlmMessage[],
  text: string,
): TokenUsage {
  const estPrompt = estimateMessagesTokens(messages);
  const estCompletion = estimateTextTokens(text);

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

function getAdapter(config: ProviderConfig): LlmProviderAdapter {
  switch (config.type) {
    case 'gemini':
      return geminiAdapter;
    case 'anthropic':
      return anthropicAdapter;
    default:
      return openAiCompatibleAdapter;
  }
}

function validateConfig(config: ProviderConfig) {
  if (!config.baseUrl?.trim() || !config.model?.trim()) {
    throw new LlmError(
      'MISSING_CONFIG',
      '请先在“安静书房 → 模型设置”中填写完整的接口地址（Base URL）和模型名称。',
    );
  }
  const urlCheck = validateLlmBaseUrl(config.baseUrl);
  if (!urlCheck.ok) {
    throw new LlmError('INVALID_URL', urlCheck.error);
  }
  if (config.type !== 'openai-compatible' && !config.apiKey?.trim()) {
    throw new LlmError('MISSING_CONFIG', '该原生接口需要填写 API Key 后才能调用。');
  }
  return urlCheck;
}

async function assertHostPermission(originPattern: string): Promise<void> {
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
    return;
  }
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: [originPattern] });
  } catch {
    granted = false;
  }
  if (!granted) {
    throw new LlmError(
      'PERMISSION_DENIED',
      '尚未授予该模型 API 域名的网络访问权限，请在设置页点击授权后重试。',
    );
  }
}

function classifyError(err: unknown, config: ProviderConfig, didTimeout = false): LlmError {
  if (err instanceof LlmError) return err;

  if (didTimeout) {
    return new LlmError('TIMEOUT', '模型请求超时，请检查网络或稍后重试。');
  }

  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return new LlmError('ABORTED', '请求已取消。');
  }

  const status = (err as { status?: number } | undefined)?.status;
  const retryAfterMs = (err as { retryAfterMs?: number } | undefined)?.retryAfterMs;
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
    return new LlmError('RATE_LIMIT', '请求频率受限（429），稍等片刻再试。', 429, undefined, {
      retryAfterMs,
    });
  }
  if (status && status >= 400) {
    return new LlmError(
      'PROVIDER_ERROR',
      `模型服务返回错误（HTTP ${status}）：${rawMessage.slice(0, 180)}`,
      status,
      undefined,
      { retryAfterMs },
    );
  }

  if (err instanceof TypeError || /fetch|network|ECONNREFUSED|ENOTFOUND/i.test(rawMessage)) {
    const hint = isLocalOrLanBaseUrl(config.baseUrl)
      ? '无法连接本地模型服务，请确认 Magpie / 本地接口已启动且端口地址正确。'
      : '网络连接失败，请检查接口地址与网络代理设置。';
    return new LlmError('NETWORK_ERROR', hint);
  }

  return new LlmError('PROVIDER_ERROR', rawMessage || '模型调用发生未知错误。');
}

export function createLlmClient(config: ProviderConfig) {
  const adapter = getAdapter(config);
  const capabilities: LlmModelCapabilities = resolveModelCapabilities(config);

  async function executeRequest(
    mode: 'stream' | 'complete',
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<LlmChatResult> {
    const urlCheck = validateConfig(config);
    await assertHostPermission(urlCheck.originPattern);

    const effectiveCaps = options.capabilities ?? capabilities;
    const totalTimeoutMs = options.timeoutMs ?? LLM_STREAM_TIMEOUT_MS;
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_LLM_CONNECT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_LLM_IDLE_TIMEOUT_MS;

    let accumulatedText = '';
    let accumulatedThinking = '';
    let capturedRawUsage: RawUsage | null = null;
    let finishReason: LlmFinishReason = 'unknown';

    const releaseEndpointUse = await acquireRegisteredEndpointUse(
      urlCheck.normalizedBaseUrl,
      Boolean(config.stripOriginHeader),
    );

    try {
      const result = await runWithResilience<{ text: string; thinking: string; finishReason: LlmFinishReason }>({
        externalSignal: options.signal,
        totalTimeoutMs,
        connectTimeoutMs,
        maxRetries: options.maxRetries,
        retryBudgetMs: options.retryBudgetMs,
        isIdempotentMethod: false,
        hasIdempotencyKey: Boolean(options.idempotencyKey?.trim()),
        execute: async (attemptCtx) => {
          accumulatedText = '';
          accumulatedThinking = '';
          capturedRawUsage = null;
          finishReason = 'unknown';

          const handleUsage = (usage: RawUsage) => {
            capturedRawUsage = usage;
            options.onUsage?.(usage);
            options.onEvent?.({ type: 'usage', usage });
          };
          const handleThinking = (chunk: string) => {
            if (!chunk) return;
            accumulatedThinking += chunk;
            options.onThinking?.(chunk);
            options.onEvent?.({ type: 'thinking', text: chunk });
          };
          const handleFinish = (reason: LlmFinishReason) => {
            finishReason = reason;
            options.onFinish?.(reason);
            options.onEvent?.({ type: 'finish', reason });
          };
          const handleResponseAccepted = () => {
            attemptCtx.markResponseAccepted();
            options.onResponseAccepted?.();
          };

          if (mode === 'complete' && adapter.chat) {
            const chatRes = await adapter.chat(config, messages, {
              ...options,
              signal: attemptCtx.signal,
              idleTimeoutMs,
              capabilities: effectiveCaps,
              onResponseAccepted: handleResponseAccepted,
              onUsage: handleUsage,
              onThinking: handleThinking,
              onFinish: handleFinish,
            });
            if (chatRes.usage && !capturedRawUsage) {
              handleUsage(chatRes.usage);
            }
            if (chatRes.thinking && !accumulatedThinking) {
              handleThinking(chatRes.thinking);
            }
            const resolvedFinish =
              chatRes.finishReason !== 'unknown'
                ? chatRes.finishReason
                : finishReason !== 'unknown'
                  ? finishReason
                  : 'stop';
            if (finishReason === 'unknown') {
              handleFinish(resolvedFinish);
            }
            return {
              text: chatRes.text,
              thinking: accumulatedThinking || chatRes.thinking || '',
              finishReason: resolvedFinish,
            };
          }

          const text = await adapter.streamChat(config, messages, {
            ...options,
            signal: attemptCtx.signal,
            idleTimeoutMs,
            capabilities: effectiveCaps,
            onResponseAccepted: handleResponseAccepted,
            onDelta: (delta) => {
              accumulatedText += delta;
              options.onDelta?.(delta);
              options.onEvent?.({ type: 'delta', text: delta });
            },
            onThinking: handleThinking,
            onUsage: handleUsage,
            onFinish: handleFinish,
          });
          const resolvedFinish = finishReason !== 'unknown' ? finishReason : 'stop';
          if (finishReason === 'unknown') {
            handleFinish(resolvedFinish);
          }
          return {
            text,
            thinking: accumulatedThinking,
            finishReason: resolvedFinish,
          };
        },
      });

      const finalText = result.text || accumulatedText;
      const usage = normalizeUsage(capturedRawUsage, messages, finalText);
      const usageBreakdown = extractUsageBreakdown(capturedRawUsage);
      return {
        text: finalText,
        ...(result.thinking ? { thinking: result.thinking } : {}),
        usage,
        ...(usageBreakdown ? { usageBreakdown } : {}),
        finishReason: result.finishReason,
      };
    } catch (err) {
      const resilient = isResilientFailure(err) ? err : null;
      const rawErr = resilient ? resilient.error : err;
      const timedOut = resilient ? resilient.timedOut : false;
      const responseAccepted = resilient ? resilient.responseAccepted : false;
      const outcome = resilient ? resilient.outcome : 'confirmed_unexecuted';

      const classified = classifyError(rawErr, config, timedOut);
      options.onEvent?.({
        type: 'error',
        code: classified.code,
        message: classified.message,
        ...(classified.status !== undefined ? { status: classified.status } : {}),
      });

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
        throw new LlmError(classified.code, classified.message, classified.status, partialUsage, {
          unknownOutcome: partialUsage.unknownOutcome,
          cause: rawErr,
        });
      }

      if (outcome === 'unknown_outcome') {
        const estPrompt = estimateMessagesTokens(messages);
        const partialUsage: TokenUsage = {
          promptTokens: estPrompt,
          completionTokens: 0,
          totalTokens: estPrompt,
          source: 'estimated',
          unknownOutcome: true,
        };
        const hint = classified.message.includes('未自动重发')
          ? classified.message
          : `${classified.message}（上游执行状态未知，已避免自动重发以防重复计费，请手动重试）`;
        throw new LlmError(classified.code, hint, classified.status, partialUsage, {
          unknownOutcome: true,
          cause: rawErr,
        });
      }

      throw classified;
    } finally {
      releaseEndpointUse();
    }
  }

  async function stream(messages: LlmMessage[], options: StreamOptions = {}): Promise<LlmChatResult> {
    return executeRequest('stream', messages, options);
  }

  async function complete(
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<LlmChatResult> {
    return executeRequest('complete', messages, options);
  }

  async function streamChatWithUsage(
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<{ text: string; usage: TokenUsage }> {
    const { text, usage } = await stream(messages, options);
    return { text, usage };
  }

  async function chatWithUsage(
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<{ text: string; usage: TokenUsage }> {
    const { text, usage } = await complete(messages, options);
    return { text, usage };
  }

  async function streamChat(messages: LlmMessage[], options: StreamOptions = {}): Promise<string> {
    const { text } = await stream(messages, options);
    return text;
  }

  async function chat(
    messages: LlmMessage[],
    options: Omit<StreamOptions, 'onDelta'> = {},
  ): Promise<string> {
    const { text } = await complete(messages, options);
    return text;
  }

  async function testConnection(
    signal?: AbortSignal,
  ): Promise<{ ok: true; latencyMs: number; usage: TokenUsage }> {
    validateConfig(config);
    const start = Date.now();
    const { usage } = await complete([{ role: 'user', content: 'Reply with OK.' }], {
      signal,
      temperature: 0,
      maxTokens: 16,
      timeoutMs: LLM_DIAGNOSTIC_TIMEOUT_MS,
      maxRetries: 0,
    });
    return { ok: true, latencyMs: Date.now() - start, usage };
  }

  async function listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (!config.baseUrl?.trim()) {
      throw new LlmError('MISSING_CONFIG', '请先填写接口地址（Base URL）。');
    }
    const urlCheck = validateLlmBaseUrl(config.baseUrl);
    if (!urlCheck.ok) {
      throw new LlmError('INVALID_URL', urlCheck.error);
    }
    await assertHostPermission(urlCheck.originPattern);
    if (!adapter.listModels) {
      return [];
    }

    const releaseEndpointUse = await acquireRegisteredEndpointUse(
      urlCheck.normalizedBaseUrl,
      Boolean(config.stripOriginHeader),
    );
    try {
      return await runWithResilience<ModelInfo[]>({
        externalSignal: signal,
        totalTimeoutMs: LLM_DIAGNOSTIC_TIMEOUT_MS,
        connectTimeoutMs: DEFAULT_LLM_CONNECT_TIMEOUT_MS,
        isIdempotentMethod: true,
        execute: async (attemptCtx) => adapter.listModels!(config, attemptCtx.signal),
      });
    } catch (err) {
      const resilient = isResilientFailure(err) ? err : null;
      throw classifyError(resilient ? resilient.error : err, config, resilient?.timedOut ?? false);
    } finally {
      releaseEndpointUse();
    }
  }

  return {
    capabilities,
    stream,
    complete,
    streamChat,
    chat,
    streamChatWithUsage,
    chatWithUsage,
    testConnection,
    listModels,
  };
}
