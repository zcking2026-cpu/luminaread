import { AppError } from '../shared/errors';
import type { ProviderConfig } from '../shared/types/settings';
import { estimateMessagesTokens } from '../shared/utils/pricing';
import {
  LLM_DIAGNOSTIC_TIMEOUT_MS,
  LLM_STREAM_TIMEOUT_MS,
} from '../shared/validation/limits';
import { validateLlmBaseUrl } from '../shared/validation/url-security';
import { anthropicAdapter } from './adapters/anthropic';
import { geminiAdapter } from './adapters/gemini';
import { openAiCompatibleAdapter } from './adapters/openai-compatible';
import {
  DEFAULT_LLM_CONNECT_TIMEOUT_MS,
  DEFAULT_LLM_IDLE_TIMEOUT_MS,
  isResilientFailure,
  runWithResilience,
} from './resilience';
import {
  LlmError,
  normalizeLlmUsage,
  type LlmAttemptLifecycle,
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
  raw: RawUsage | null | undefined,
  messages: LlmMessage[],
  text: string,
): TokenUsage {
  return normalizeLlmUsage(raw, messages, text);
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

export function createLlmClient(config: ProviderConfig) {
  const adapter = getAdapter(config);
  const capabilities: LlmModelCapabilities = adapter.capabilities(config);

  async function executeRequest(
    mode: 'stream' | 'complete',
    messages: LlmMessage[],
    options: StreamOptions = {},
  ): Promise<LlmChatResult> {
    const urlCheck = validateConfig(config);
    await assertHostPermission(urlCheck.originPattern);

    const baseCapabilities = options.capabilities ?? capabilities;
    let requestCapabilities: LlmModelCapabilities = { ...baseCapabilities };
    const totalTimeoutMs = options.timeoutMs ?? LLM_STREAM_TIMEOUT_MS;
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_LLM_CONNECT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_LLM_IDLE_TIMEOUT_MS;

    let accumulatedText = '';
    let accumulatedThinking = '';
    let capturedRawUsage: RawUsage | null = null;
    let emittedDone = false;

    const emitDoneOnce = (reason: LlmFinishReason) => {
      if (emittedDone) return;
      emittedDone = true;
      options.onFinish?.(reason);
      options.onEvent?.({ type: 'done', reason });
    };

    const releaseEndpointUse = await acquireRegisteredEndpointUse(
      urlCheck.normalizedBaseUrl,
      Boolean(config.stripOriginHeader),
    );

    try {
      const result = await runWithResilience<{
        text: string;
        thinking: string;
        finishReason: LlmFinishReason;
        providerConfirmedTerminal: boolean;
      }>({
        externalSignal: options.signal,
        totalTimeoutMs,
        connectTimeoutMs,
        maxRetries: options.maxRetries,
        retryBudgetMs: options.retryBudgetMs,
        isIdempotentMethod: false,
        attemptLifecycle: options.attemptLifecycle,
        execute: async (attemptCtx) => {
          accumulatedText = '';
          accumulatedThinking = '';
          capturedRawUsage = null;
          let adapterFinishReason: LlmFinishReason | undefined;
          let providerConfirmedTerminal = false;

          const handleUsage = (usage: RawUsage) => {
            capturedRawUsage = usage;
            options.onUsage?.(usage);
            options.onEvent?.({ type: 'usage', usage });
          };
          const handleThinking = (chunk: string) => {
            if (!chunk) return;
            accumulatedThinking += chunk;
            options.onThinking?.(chunk);
            options.onEvent?.({ type: 'thinking_delta', text: chunk });
          };
          const handleFinish = (reason: LlmFinishReason) => {
            if (adapterFinishReason !== undefined) return;
            adapterFinishReason = reason;
          };
          const handleRequestDispatched = () => {
            attemptCtx.markRequestDispatched();
            providerConfirmedTerminal = false;
            options.onRequestDispatched?.();
          };
          const handleResponseAccepted = () => {
            attemptCtx.markResponseAccepted();
            options.onResponseAccepted?.();
          };
          const handleProviderTerminalConfirmed = () => {
            providerConfirmedTerminal = true;
            attemptCtx.markProviderTerminalConfirmed();
            options.onProviderTerminalConfirmed?.();
          };
          const handleStreamOptionsDowngraded = () => {
            requestCapabilities = {
              ...requestCapabilities,
              supportsStreamUsageOptions: false,
            };
            options.onStreamOptionsDowngraded?.();
          };

          if (mode === 'complete') {
            const chatRes = await adapter.chat(config, messages, {
              ...options,
              signal: attemptCtx.signal,
              idleTimeoutMs,
              capabilities: requestCapabilities,
              consumeFallbackAttempt: attemptCtx.consumeRetryAttempt,
              getRetryIndex: attemptCtx.getRetriesUsed,
              onStreamOptionsDowngraded: handleStreamOptionsDowngraded,
              onRequestDispatched: handleRequestDispatched,
              onResponseAccepted: handleResponseAccepted,
              onProviderTerminalConfirmed: handleProviderTerminalConfirmed,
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
            const resolvedFinish: LlmFinishReason =
              chatRes.finishReason !== 'unknown'
                ? chatRes.finishReason
                : (adapterFinishReason ?? 'unknown');
            return {
              text: chatRes.text,
              thinking: accumulatedThinking || chatRes.thinking || '',
              finishReason: resolvedFinish,
              providerConfirmedTerminal,
            };
          }

          const text = await adapter.streamChat(config, messages, {
            ...options,
            signal: attemptCtx.signal,
            idleTimeoutMs,
            capabilities: requestCapabilities,
            consumeFallbackAttempt: attemptCtx.consumeRetryAttempt,
            getRetryIndex: attemptCtx.getRetriesUsed,
            onStreamOptionsDowngraded: handleStreamOptionsDowngraded,
            onRequestDispatched: handleRequestDispatched,
            onResponseAccepted: handleResponseAccepted,
            onProviderTerminalConfirmed: handleProviderTerminalConfirmed,
            onDelta: (delta) => {
              accumulatedText += delta;
              options.onDelta?.(delta);
              options.onEvent?.({ type: 'text_delta', text: delta });
            },
            onThinking: handleThinking,
            onUsage: handleUsage,
            onFinish: handleFinish,
          });
          const resolvedFinish: LlmFinishReason = adapterFinishReason ?? 'unknown';
          return {
            text,
            thinking: accumulatedThinking,
            finishReason: resolvedFinish,
            providerConfirmedTerminal,
          };
        },
      });

      emitDoneOnce(result.finishReason);

      const finalText = result.text || accumulatedText;
      const usage = adapter.normalizeUsage(capturedRawUsage, messages, finalText);
      const finalUsage: TokenUsage =
        !result.providerConfirmedTerminal
          ? { ...usage, unknownOutcome: true }
          : usage;
      const usageBreakdown = extractUsageBreakdown(capturedRawUsage);
      return {
        text: finalText,
        ...(result.thinking ? { thinking: result.thinking } : {}),
        usage: finalUsage,
        ...(usageBreakdown ? { usageBreakdown } : {}),
        finishReason: result.finishReason,
      };
    } catch (err) {
      const resilient = isResilientFailure(err) ? err : null;
      const rawErr = resilient ? resilient.error : err;
      const timedOut = resilient ? resilient.timedOut : false;
      const requestDispatched = resilient ? resilient.requestDispatched : false;
      const responseAccepted = resilient ? resilient.responseAccepted : false;
      const providerConfirmedTerminal = resilient ? resilient.providerConfirmedTerminal : false;
      const outcome = resilient ? resilient.outcome : 'confirmed_unexecuted';

      if (
        rawErr instanceof AppError &&
        !(rawErr instanceof LlmError) &&
        outcome === 'confirmed_unexecuted' &&
        !responseAccepted
      ) {
        throw rawErr;
      }

      const classified = adapter.classifyError(rawErr, config, timedOut);

      const emitErrorEvent = (message: string) => {
        options.onEvent?.({
          type: 'error',
          code: classified.code,
          message,
          ...(classified.status !== undefined ? { status: classified.status } : {}),
        });
      };

      const buildPartialUsage = (markUnknownOutcome: boolean): TokenUsage => {
        if (
          accumulatedText.length > 0 ||
          accumulatedThinking.length > 0 ||
          capturedRawUsage !== null
        ) {
          const normalized = adapter.normalizeUsage(
            capturedRawUsage,
            messages,
            accumulatedText,
          );
          return markUnknownOutcome ? { ...normalized, unknownOutcome: true } : normalized;
        }
        const estPrompt = estimateMessagesTokens(messages);
        return {
          promptTokens: estPrompt,
          completionTokens: 0,
          totalTokens: estPrompt,
          source: 'estimated',
          ...(markUnknownOutcome ? { unknownOutcome: true } : {}),
        };
      };

      if (classified.code === 'ABORTED') {
        if (outcome === 'confirmed_unexecuted' && !responseAccepted) {
          emitErrorEvent(classified.message);
          throw classified;
        }
        if (requestDispatched || responseAccepted) {
          const isUnknownOutcome = !providerConfirmedTerminal;
          const partialUsage = buildPartialUsage(isUnknownOutcome);
          const partialBreakdown = extractUsageBreakdown(capturedRawUsage);
          emitErrorEvent(classified.message);
          throw new LlmError(
            classified.code,
            classified.message,
            classified.status,
            partialUsage,
            {
              ...(isUnknownOutcome ? { unknownOutcome: true } : {}),
              ...(partialBreakdown ? { usageBreakdown: partialBreakdown } : {}),
              cause: rawErr,
            },
          );
        }
        emitErrorEvent(classified.message);
        throw classified;
      }

      if (responseAccepted) {
        const hasPartialData =
          accumulatedText.length > 0 ||
          accumulatedThinking.length > 0 ||
          capturedRawUsage !== null;
        const isLocalReadInterruption =
          timedOut ||
          classified.code === 'TIMEOUT' ||
          classified.code === 'NETWORK_ERROR' ||
          classified.code === 'RESPONSE_TOO_LARGE';
        const isExplicitProviderTerminal = !isLocalReadInterruption;

        if (isExplicitProviderTerminal && !hasPartialData) {
          emitErrorEvent(classified.message);
          throw new LlmError(classified.code, classified.message, classified.status, undefined, {
            cause: rawErr,
          });
        }

        const isUnknownOutcome = isLocalReadInterruption && !providerConfirmedTerminal;
        const partialUsage = buildPartialUsage(isUnknownOutcome);
        const partialBreakdown = extractUsageBreakdown(capturedRawUsage);

        emitErrorEvent(classified.message);
        throw new LlmError(
          classified.code,
          classified.message,
          classified.status,
          partialUsage,
          {
            ...(isUnknownOutcome ? { unknownOutcome: true } : {}),
            ...(partialBreakdown ? { usageBreakdown: partialBreakdown } : {}),
            cause: rawErr,
          },
        );
      }

      if (outcome === 'unknown_outcome') {
        const partialUsage = buildPartialUsage(true);
        const partialBreakdown = extractUsageBreakdown(capturedRawUsage);
        const hint = classified.message.includes('未自动重发')
          ? classified.message
          : `${classified.message}（上游执行状态未知，已避免自动重发以防重复计费，请手动重试）`;
        emitErrorEvent(hint);
        throw new LlmError(classified.code, hint, classified.status, partialUsage, {
          unknownOutcome: true,
          ...(partialBreakdown ? { usageBreakdown: partialBreakdown } : {}),
          cause: rawErr,
        });
      }

      emitErrorEvent(classified.message);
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
    options?: { attemptLifecycle?: LlmAttemptLifecycle },
  ): Promise<{
    ok: true;
    latencyMs: number;
    usage: TokenUsage;
    usageBreakdown?: TokenUsageBreakdown;
  }> {
    validateConfig(config);
    const start = Date.now();
    const { usage, usageBreakdown } = await complete([{ role: 'user', content: 'Reply with OK.' }], {
      signal,
      temperature: 0,
      maxTokens: 16,
      timeoutMs: LLM_DIAGNOSTIC_TIMEOUT_MS,
      maxRetries: 0,
      ...(options?.attemptLifecycle ? { attemptLifecycle: options.attemptLifecycle } : {}),
    });
    return {
      ok: true,
      latencyMs: Date.now() - start,
      usage,
      ...(usageBreakdown ? { usageBreakdown } : {}),
    };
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
        execute: async (attemptCtx) => adapter.listModels(config, attemptCtx.signal),
      });
    } catch (err) {
      const resilient = isResilientFailure(err) ? err : null;
      throw adapter.classifyError(
        resilient ? resilient.error : err,
        config,
        resilient?.timedOut ?? false,
      );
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
