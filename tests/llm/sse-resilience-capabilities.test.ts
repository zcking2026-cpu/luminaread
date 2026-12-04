import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { resolveModelCapabilities } from '../../src/llm/capabilities';
import { createLlmClient } from '../../src/llm/client';
import {
  openAiCompatibleAdapter,
  resetStreamOptionsDowngradeCacheForTest,
} from '../../src/llm/adapters/openai-compatible';
import { readSseStream, type SseFrame } from '../../src/llm/sse-reader';
import {
  classifyAttemptFailure,
  canSafelyAutoRetry,
  isResilientFailure,
  MAX_RETRY_ATTEMPTS,
  MAX_RETRY_BUDGET_MS,
  parseRetryAfterMs,
  runWithResilience,
  type AttemptOutcomeClass,
} from '../../src/llm/resilience';
import {
  createHttpStatusError,
  LlmError,
  type LlmAttemptLifecycle,
} from '../../src/llm/types';
import { AppError } from '../../src/shared/errors';
import type { ProviderConfig } from '../../src/shared/types/settings';
import { BUILTIN_MODEL_PRICING, calculateUsageCostUsd } from '../../src/shared/utils/pricing';
import type { ModelPrice } from '../../src/shared/types/pricing';

function makeChunkedSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('resolveModelCapabilities', () => {
  it('identifies OpenAI reasoning models with temperature disabled, thinking enabled, decoupled maxTokensParam, and o1-mini system-role restriction', () => {
    const openAiReasoningModels = [
      'o1',
      'o3-mini',
      'o4-mini',
      'gpt-5',
      'gpt-5-2025-08-07',
      'gpt-5-mini-2025-08-07',
      'gpt-5-nano-2025-08-07',
      'gpt-5-pro-2025-10-06',
      'gpt-5-codex',
      'gpt-5.1',
      'gpt-5.2',
      'openai/gpt-5-2025-08-07',
    ];

    for (const model of openAiReasoningModels) {
      const caps = resolveModelCapabilities({
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model,
      });
      expect(caps.supportsTemperature, model).toBe(false);
      expect(caps.supportsThinking, model).toBe(true);
      expect(caps.supportsSystemRole, model).toBe(true);
      expect(caps.supportsStreamUsageOptions, model).toBe(true);
      expect(caps.supportsListModels, model).toBe(true);
      expect(caps.maxOutputTokens, model).toBe(8192);
      expect(caps.maxTokensParam, model).toBe('max_completion_tokens');
    }

    for (const model of ['deepseek-reasoner', 'deepseek-r1']) {
      const caps = resolveModelCapabilities({
        type: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model,
      });
      expect(caps.supportsTemperature, model).toBe(false);
      expect(caps.supportsThinking, model).toBe(true);
      expect(caps.maxTokensParam, model).toBe('max_tokens');
    }

    for (const chatModel of [
      'gpt-5-chat',
      'gpt-5-chat-latest',
      'gpt-5-chat-2025-08-07',
      'gpt-5.1-chat-latest',
    ]) {
      const gpt5ChatCaps = resolveModelCapabilities({
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model: chatModel,
      });
      expect(gpt5ChatCaps.supportsTemperature, chatModel).toBe(true);
      expect(gpt5ChatCaps.supportsThinking, chatModel).toBe(false);
      expect(gpt5ChatCaps.maxTokensParam, chatModel).toBe('max_completion_tokens');
    }

    const o1MiniCaps = resolveModelCapabilities({
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'o1-mini',
    });
    expect(o1MiniCaps.supportsTemperature).toBe(false);
    expect(o1MiniCaps.supportsThinking).toBe(true);
    expect(o1MiniCaps.supportsSystemRole).toBe(false);
    expect(o1MiniCaps.maxTokensParam).toBe('max_completion_tokens');
  });

  it('identifies standard OpenAI models with temperature and stream usage options enabled', () => {
    for (const model of ['gpt-4o-mini', 'gpt-4.1']) {
      const caps = resolveModelCapabilities({
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model,
      });
      expect(caps).toEqual({
        supportsTemperature: true,
        supportsStreaming: true,
        supportsStreamUsageOptions: true,
        supportsThinking: false,
        maxOutputTokens: 8192,
        maxTokensParam: 'max_tokens',
        supportsSystemRole: true,
        supportsListModels: true,
      });
    }
  });

  it('resolves Anthropic capabilities across Claude 3 Haiku, 3.5, 3.7, and Sonnet 4', () => {
    const claude35 = resolveModelCapabilities({
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-5-sonnet-20241022',
    });
    expect(claude35.maxOutputTokens).toBe(8192);
    expect(claude35.maxTokensParam).toBe('max_tokens');
    expect(claude35.supportsListModels).toBe(true);
    expect(claude35.supportsThinking).toBe(false);
    expect(claude35.supportsStreamUsageOptions).toBe(false);

    for (const thinkingModel of ['claude-3-7-sonnet-20250219', 'claude-sonnet-4-20250514']) {
      const caps = resolveModelCapabilities({
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        model: thinkingModel,
      });
      expect(caps.maxOutputTokens, thinkingModel).toBe(8192);
      expect(caps.maxTokensParam, thinkingModel).toBe('max_tokens');
      expect(caps.supportsListModels, thinkingModel).toBe(true);
      expect(caps.supportsThinking, thinkingModel).toBe(true);
      expect(caps.supportsTemperature, thinkingModel).toBe(true);
    }

    const claude3Haiku = resolveModelCapabilities({
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-haiku-20240307',
    });
    expect(claude3Haiku.maxOutputTokens).toBe(4096);
    expect(claude3Haiku.maxTokensParam).toBe('max_tokens');
    expect(claude3Haiku.supportsListModels).toBe(true);
    expect(claude3Haiku.supportsThinking).toBe(false);
  });

  it('resolves Gemini 2.5 Flash and Pro capabilities', () => {
    for (const model of ['gemini-2.5-flash', 'models/gemini-2.5-pro']) {
      const caps = resolveModelCapabilities({
        type: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model,
      });
      expect(caps).toEqual({
        supportsTemperature: true,
        supportsStreaming: true,
        supportsStreamUsageOptions: false,
        supportsThinking: true,
        maxOutputTokens: 8192,
        maxTokensParam: 'max_tokens',
        supportsSystemRole: true,
        supportsListModels: true,
      });
    }
  });
});

describe('readSseStream', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('strips UTF-8 BOM and handles LF, CRLF, bare CR, and split CR+LF across chunks', async () => {
    const frames: SseFrame[] = [];
    const response = makeChunkedSseResponse([
      '\uFEFFdata: one\r',
      '\n\rdata: two\r',
      '\n\rdata: three\n\n',
      'data: four\r\r',
      'data: five\r\n\r\n',
    ]);

    await readSseStream(response, {
      onFrame: (frame) => frames.push(frame),
    });

    expect(frames.map((f) => f.data)).toEqual([
      'one',
      'two',
      'three',
      'four',
      'five',
    ]);
  });

  it('strips at most one leading UTF-8 BOM in a single layer and handles split-byte BOM chunks (F-008)', async () => {
    // 1) Payload starting with TWO BOMs only strips ONE BOM (second BOM stays on line 1, so line 1 is not a valid data: field)
    const doubleBomFrames: SseFrame[] = [];
    await readSseStream(
      makeChunkedSseResponse(['\uFEFF\uFEFFdata: first\n\n', 'data: second\n\n']),
      { onFrame: (frame) => doubleBomFrames.push(frame) },
    );
    expect(doubleBomFrames.map((f) => f.data)).toEqual(['second']);

    // 2) Split UTF-8 BOM bytes across chunks ([0xEF], [0xBB, 0xBF], 'data: split\n\n') strips the single BOM cleanly
    const encoder = new TextEncoder();
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xef]));
        controller.enqueue(new Uint8Array([0xbb, 0xbf]));
        controller.enqueue(encoder.encode('data: split\n\n'));
        controller.close();
      },
    });
    const splitFrames: SseFrame[] = [];
    await readSseStream(new Response(splitStream, { status: 200 }), {
      onFrame: (frame) => splitFrames.push(frame),
    });
    expect(splitFrames.map((f) => f.data)).toEqual(['split']);
  });

  it('joins multi-line data fields, preserves event/id/retry, ignores comments, and discards unterminated trailing EOF frames without a blank line', async () => {
    const frames: SseFrame[] = [];
    const response = makeChunkedSseResponse([
      ': keep-alive comment\n',
      'event: content_block_delta\n',
      'id: evt-1\n',
      'retry: 2500\n',
      'data: line 1\n',
      'data: line 2\n',
      '\n',
      ': another comment\n',
      'data: trailing-with-single-newline\n',
      'data: trailing-no-newline',
    ]);

    await readSseStream(response, {
      onFrame: (frame) => frames.push(frame),
    });

    expect(frames).toEqual([
      {
        event: 'content_block_delta',
        data: 'line 1\nline 2',
        id: 'evt-1',
        retry: 2500,
      },
    ]);
  });

  it('discards buffered data lines at EOF when a terminating blank line never arrives', async () => {
    const frames: SseFrame[] = [];
    const response = makeChunkedSseResponse([
      'data: complete\n\n',
      'event: message\n',
      'data: truncated-before-blank-line\n',
    ]);

    await readSseStream(response, {
      onFrame: (frame) => frames.push(frame),
    });

    expect(frames).toEqual([{ event: 'message', data: 'complete' }]);
  });

  it('rejects with LlmError(RESPONSE_TOO_LARGE) when stream exceeds maxBytes', async () => {
    const frames: SseFrame[] = [];
    const response = makeChunkedSseResponse([
      'data: 1234567890\n\n',
      'data: 1234567890\n\n',
    ]);

    await expect(
      readSseStream(response, {
        maxBytes: 20,
        onFrame: (frame) => frames.push(frame),
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'RESPONSE_TOO_LARGE',
    });
  });

  it('enforces idleTimeoutMs on stalled streams and resets the idle timer when chunks arrive', async () => {
    vi.useFakeTimers();

    // Case 1: Stream stalls between chunk 1 and chunk 2 -> LlmError('TIMEOUT')
    let stalledController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        stalledController = controller;
        controller.enqueue(encoder.encode('data: first\n\n'));
      },
    });
    const stalledFrames: SseFrame[] = [];
    const stalledPromise = readSseStream(new Response(stalledStream), {
      idleTimeoutMs: 1_000,
      onFrame: (frame) => stalledFrames.push(frame),
    });
    const stalledAssertion = expect(stalledPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof LlmError && err.code === 'TIMEOUT',
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(stalledFrames.map((f) => f.data)).toEqual(['first']);

    await vi.advanceTimersByTimeAsync(1);
    await stalledAssertion;
    expect(stalledController).not.toBeNull();

    // Case 2: Chunks arrive at 700ms intervals (< 1000ms idle) across > 1000ms total -> succeeds
    const activeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: part-1\n\n'));
        setTimeout(() => {
          controller.enqueue(encoder.encode('data: part-2\n\n'));
        }, 700);
        setTimeout(() => {
          controller.enqueue(encoder.encode('data: part-3\n\n'));
          controller.close();
        }, 1_400);
      },
    });
    const activeFrames: SseFrame[] = [];
    const activePromise = readSseStream(new Response(activeStream), {
      idleTimeoutMs: 1_000,
      onFrame: (frame) => activeFrames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(1_400);
    await activePromise;
    expect(activeFrames.map((f) => f.data)).toEqual(['part-1', 'part-2', 'part-3']);
  });
});

describe('resilience (F-011 paid-safe retry boundary)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('parseRetryAfterMs parses delta-seconds and HTTP-date strings accurately', () => {
    const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfterMs('2', nowMs)).toBe(2_000);
    expect(parseRetryAfterMs('0', nowMs)).toBe(0);
    expect(parseRetryAfterMs('1.5', nowMs)).toBe(1_500);

    const futureDate = new Date(nowMs + 5_000).toUTCString();
    expect(parseRetryAfterMs(futureDate, nowMs)).toBe(5_000);

    const pastDate = new Date(nowMs - 5_000).toUTCString();
    expect(parseRetryAfterMs(pastDate, nowMs)).toBe(0);

    expect(parseRetryAfterMs(null, nowMs)).toBeNull();
    expect(parseRetryAfterMs('   ', nowMs)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', nowMs)).toBeNull();
  });

  it('retries HTTP 429 honoring Retry-After and HTTP 503 up to maxRetries=2 within retryBudgetMs=8000', async () => {
    vi.useFakeTimers();

    const failures: Array<{ attempt: number; outcome: AttemptOutcomeClass; willRetry: boolean }> = [];
    let calls = 0;

    const promise = runWithResilience({
      totalTimeoutMs: 20_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      baseBackoffMs: 400,
      isIdempotentMethod: false,
      onAttemptFailure: (info) => {
        failures.push({
          attempt: info.attempt,
          outcome: info.outcome,
          willRetry: info.willRetry,
        });
      },
      execute: async ({ attempt }) => {
        calls += 1;
        if (attempt === 0) {
          throw createHttpStatusError('Too Many Requests', 429, 1_500);
        }
        if (attempt === 1) {
          throw createHttpStatusError('Service Unavailable', 503);
        }
        return 'ok-on-attempt-3';
      },
    });

    // Attempt 0 fails immediately with retryAfterMs = 1500
    await vi.advanceTimersByTimeAsync(1_499);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    // Attempt 1 fails with 503 -> exponential backoff: baseBackoffMs * 2^1 = 800ms
    await vi.advanceTimersByTimeAsync(799);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    await expect(promise).resolves.toBe('ok-on-attempt-3');
    expect(failures).toEqual([
      { attempt: 0, outcome: 'confirmed_unexecuted', willRetry: true },
      { attempt: 1, outcome: 'confirmed_unexecuted', willRetry: true },
    ]);
  });

  it('fails fast without sleeping when Retry-After exceeds remaining retryBudgetMs', async () => {
    vi.useFakeTimers();
    let calls = 0;

    const promise = runWithResilience({
      totalTimeoutMs: 120_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      isIdempotentMethod: false,
      execute: async () => {
        calls += 1;
        throw createHttpStatusError('Too Many Requests', 429, 60_000);
      },
    });

    await expect(promise).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.outcome === 'confirmed_unexecuted' &&
        err.responseAccepted === false,
    );
    expect(calls).toBe(1);
  });

  it('never auto-retries non-idempotent paid POST on 502, 504, connect TIMEOUT, post-send TypeError, or responseAccepted=true', async () => {
    vi.useFakeTimers();

    // 1. HTTP 502 -> unknown_outcome, 1 attempt
    let calls502 = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async () => {
          calls502 += 1;
          throw createHttpStatusError('Bad Gateway', 502);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) && err.attempts === 1 && err.outcome === 'unknown_outcome',
    );
    expect(calls502).toBe(1);

    // 2. HTTP 504 -> unknown_outcome, 1 attempt
    let calls504 = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async () => {
          calls504 += 1;
          throw createHttpStatusError('Gateway Timeout', 504);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) && err.attempts === 1 && err.outcome === 'unknown_outcome',
    );
    expect(calls504).toBe(1);

    // 3. Connect TIMEOUT -> unknown_outcome, timedOut=true, 1 attempt
    let callsTimeout = 0;
    const timeoutPromise = runWithResilience({
      totalTimeoutMs: 10_000,
      connectTimeoutMs: 500,
      maxRetries: 2,
      isIdempotentMethod: false,
      execute: ({ signal }) => {
        callsTimeout += 1;
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    });
    const timeoutAssertion = expect(timeoutPromise).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.timedOut === true &&
        err.outcome === 'unknown_outcome',
    );
    await vi.advanceTimersByTimeAsync(500);
    await timeoutAssertion;
    expect(callsTimeout).toBe(1);

    // 4. Post-send generic TypeError('Failed to fetch') -> unknown_outcome, 1 attempt
    let callsFetchErr = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async () => {
          callsFetchErr += 1;
          throw new TypeError('Failed to fetch');
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) && err.attempts === 1 && err.outcome === 'unknown_outcome',
    );
    expect(callsFetchErr).toBe(1);

    // 5. responseAccepted === true -> confirmed_accepted, 1 attempt even on 503
    let callsAccepted = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async (ctx) => {
          callsAccepted += 1;
          ctx.markResponseAccepted();
          throw createHttpStatusError('Stream interrupted after acceptance', 503);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.responseAccepted === true &&
        err.outcome === 'confirmed_accepted',
    );
    expect(callsAccepted).toBe(1);
  });

  it('auto-retries idempotent GET on 502/504/TypeError and confirmed pre-send ECONNREFUSED on non-idempotent POST', async () => {
    vi.useFakeTimers();

    // Idempotent GET (e.g., listModels) retries 502 -> 504 -> TypeError('Failed to fetch')?
    // With maxRetries = 2, attempts 0 (502) and 1 (504) retry, attempt 2 succeeds; also verify TypeError retries.
    let getCalls = 0;
    const getPromise = runWithResilience({
      totalTimeoutMs: 15_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      baseBackoffMs: 100,
      isIdempotentMethod: true,
      execute: async ({ attempt }) => {
        getCalls += 1;
        if (attempt === 0) throw createHttpStatusError('Bad Gateway', 502);
        if (attempt === 1) throw createHttpStatusError('Gateway Timeout', 504);
        return ['model-a'];
      },
    });
    await vi.advanceTimersByTimeAsync(100 + 200);
    await expect(getPromise).resolves.toEqual(['model-a']);
    expect(getCalls).toBe(3);

    let getNetCalls = 0;
    const getNetPromise = runWithResilience({
      totalTimeoutMs: 15_000,
      maxRetries: 1,
      retryBudgetMs: 8_000,
      baseBackoffMs: 100,
      isIdempotentMethod: true,
      execute: async ({ attempt }) => {
        getNetCalls += 1;
        if (attempt === 0) throw new TypeError('Failed to fetch');
        return ['model-b'];
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(getNetPromise).resolves.toEqual(['model-b']);
    expect(getNetCalls).toBe(2);

    // Non-idempotent POST DOES auto-retry confirmed pre-send ECONNREFUSED errors
    let postPreSendCalls = 0;
    const postPromise = runWithResilience({
      totalTimeoutMs: 15_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      baseBackoffMs: 100,
      isIdempotentMethod: false,
      execute: async ({ attempt }) => {
        postPreSendCalls += 1;
        if (attempt === 0) {
          throw new LlmError('NETWORK_ERROR', 'connect ECONNREFUSED 127.0.0.1:8000', undefined, undefined, {
            preSend: true,
          });
        }
        if (attempt === 1) {
          throw new Error('fetch failed: ECONNREFUSED');
        }
        return 'post-ok';
      },
    });
    await vi.advanceTimersByTimeAsync(100 + 200);
    await expect(postPromise).resolves.toBe('post-ok');
    expect(postPreSendCalls).toBe(3);
  });

  it('aborts cleanly with LlmError(ABORTED) when caller AbortSignal fires during retry backoff sleep', async () => {
    vi.useFakeTimers();
    const externalController = new AbortController();
    let calls = 0;

    const promise = runWithResilience({
      externalSignal: externalController.signal,
      totalTimeoutMs: 20_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      isIdempotentMethod: false,
      execute: async () => {
        calls += 1;
        throw createHttpStatusError('Too Many Requests', 429, 2_000);
      },
    });

    const assertion = expect(promise).rejects.toSatisfy(
      (err: unknown) => err instanceof LlmError && err.code === 'ABORTED',
    );

    // Advance partway into the 2000ms backoff sleep, then abort
    await vi.advanceTimersByTimeAsync(500);
    externalController.abort();
    await assertion;
    expect(calls).toBe(1);
  });

  it('clamps maxRetries to [0, MAX_RETRY_ATTEMPTS] and retryBudgetMs to [0, MAX_RETRY_BUDGET_MS] and enforces remaining budget on Retry-After (F-002)', async () => {
    vi.useFakeTimers();
    expect(MAX_RETRY_ATTEMPTS).toBe(2);
    expect(MAX_RETRY_BUDGET_MS).toBe(8_000);

    // 1) Oversized maxRetries (10 -> 2): at most 3 calls total
    let cappedCalls = 0;
    const cappedPromise = runWithResilience({
      totalTimeoutMs: 30_000,
      maxRetries: 10,
      retryBudgetMs: 60_000,
      baseBackoffMs: 100,
      isIdempotentMethod: false,
      execute: async () => {
        cappedCalls += 1;
        throw createHttpStatusError('Service Unavailable', 503);
      },
    });
    const cappedAssertion = expect(cappedPromise).rejects.toSatisfy(
      (err: unknown) => isResilientFailure(err) && err.attempts === 3,
    );
    await vi.advanceTimersByTimeAsync(100 + 200);
    await cappedAssertion;
    expect(cappedCalls).toBe(3);

    // 2) Negative maxRetries (-3 -> 0): strictly 1 call
    let negativeCalls = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: -3,
        isIdempotentMethod: false,
        execute: async () => {
          negativeCalls += 1;
          throw createHttpStatusError('Service Unavailable', 503);
        },
      }),
    ).rejects.toSatisfy((err: unknown) => isResilientFailure(err) && err.attempts === 1);
    expect(negativeCalls).toBe(1);

    // 3) Oversized retryBudgetMs (99_999 -> 8_000) fails fast when Retry-After = 9_000 > 8_000
    let overBudgetCalls = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 120_000,
        maxRetries: 2,
        retryBudgetMs: 99_999,
        isIdempotentMethod: false,
        execute: async () => {
          overBudgetCalls += 1;
          throw createHttpStatusError('Too Many Requests', 429, 9_000);
        },
      }),
    ).rejects.toSatisfy((err: unknown) => isResilientFailure(err) && err.attempts === 1);
    expect(overBudgetCalls).toBe(1);

    // 4) Negative retryBudgetMs (-500 -> 0) prevents retry when backoff > 0
    let negBudgetCalls = 0;
    await expect(
      runWithResilience({
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        retryBudgetMs: -500,
        baseBackoffMs: 100,
        isIdempotentMethod: false,
        execute: async () => {
          negBudgetCalls += 1;
          throw createHttpStatusError('Service Unavailable', 503);
        },
      }),
    ).rejects.toSatisfy((err: unknown) => isResilientFailure(err) && err.attempts === 1);
    expect(negBudgetCalls).toBe(1);

    // 5) Retry-After fitting remaining budget retries once, then second Retry-After exceeding remaining fails immediately
    let budgetStepCalls = 0;
    const budgetStepPromise = runWithResilience({
      totalTimeoutMs: 60_000,
      maxRetries: 2,
      retryBudgetMs: 8_000,
      isIdempotentMethod: false,
      execute: async ({ attempt }) => {
        budgetStepCalls += 1;
        if (attempt === 0) {
          throw createHttpStatusError('Too Many Requests', 429, 5_000);
        }
        throw createHttpStatusError('Too Many Requests', 429, 4_000);
      },
    });
    const budgetStepAssertion = expect(budgetStepPromise).rejects.toSatisfy(
      (err: unknown) => isResilientFailure(err) && err.attempts === 2,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await budgetStepAssertion;
    expect(budgetStepCalls).toBe(2);

    // 6) Non-idempotent helper classification never treats 502/504/timeout/TypeError as confirmed_unexecuted
    for (const params of [
      {
        error: createHttpStatusError('Bad Gateway', 502),
        status: 502,
        responseAccepted: false,
        isIdempotentMethod: false,
        timedOut: false,
        abortedByCaller: false,
      },
      {
        error: new TypeError('Failed to fetch'),
        responseAccepted: false,
        isIdempotentMethod: false,
        timedOut: false,
        abortedByCaller: false,
      },
    ]) {
      const outcome = classifyAttemptFailure(params);
      expect(outcome).toBe('unknown_outcome');
      expect(
        canSafelyAutoRetry({
          outcome,
          error: params.error,
          status: params.status,
          isIdempotentMethod: false,
          timedOut: params.timedOut,
          abortedByCaller: false,
        }),
      ).toBe(false);
    }

    // 7) Caller abort before vs after markRequestDispatched (F-002)
    const preSendAbortCtrl = new AbortController();
    preSendAbortCtrl.abort();
    await expect(
      runWithResilience({
        externalSignal: preSendAbortCtrl.signal,
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async ({ signal }) => {
          throw Object.assign(new Error(signal.aborted ? 'aborted' : 'other'), {
            name: 'AbortError',
          });
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.requestDispatched === false &&
        err.outcome === 'confirmed_unexecuted',
    );

    const postDispatchAbortCtrl = new AbortController();
    await expect(
      runWithResilience({
        externalSignal: postDispatchAbortCtrl.signal,
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async (ctx) => {
          ctx.markRequestDispatched();
          postDispatchAbortCtrl.abort();
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.requestDispatched === true &&
        err.outcome === 'unknown_outcome',
    );

    const terminalConfirmedAbortCtrl = new AbortController();
    await expect(
      runWithResilience({
        externalSignal: terminalConfirmedAbortCtrl.signal,
        totalTimeoutMs: 10_000,
        maxRetries: 2,
        isIdempotentMethod: false,
        execute: async (ctx) => {
          ctx.markRequestDispatched();
          ctx.markProviderTerminalConfirmed();
          terminalConfirmedAbortCtrl.abort();
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isResilientFailure(err) &&
        err.attempts === 1 &&
        err.requestDispatched === true &&
        err.providerConfirmedTerminal === true &&
        err.outcome === 'confirmed_unexecuted',
    );
  });
});

describe('calculateUsageCostUsd with TokenUsageBreakdown', () => {
  it('computes Anthropic cache read (0.1x), cache creation (1.25x), uncached input, and output pricing', () => {
    const price = BUILTIN_MODEL_PRICING['claude-3-5-sonnet'];
    // price: input=3.0, cachedInput=0.3 (0.1x), cacheCreation=3.75 (1.25x), output=15.0 per 1M
    const cost = calculateUsageCostUsd(10_000, 2_000, price, {
      cachedInputTokens: 4_000,
      cacheCreationInputTokens: 2_000,
    });

    // uncachedInput = 10000 - 4000 - 2000 = 4000
    // (4000*3.0 + 4000*0.3 + 2000*3.75 + 2000*15.0) / 1_000_000
    // = (12000 + 1200 + 7500 + 30000) / 1_000_000 = 0.0507
    expect(cost).toBeCloseTo(0.0507, 10);
  });

  it('computes OpenAI/Gemini cached input discount and custom reasoningPerMillionUsd pricing', () => {
    const geminiPro = BUILTIN_MODEL_PRICING['gemini-2.5-pro'];
    // input=1.25, cachedInput=0.3125, output=10.0, reasoning=10.0
    const geminiCost = calculateUsageCostUsd(1_000_000, 500_000, geminiPro, {
      cachedInputTokens: 600_000,
      reasoningTokens: 200_000,
    });
    // uncached=400_000*1.25 = 0.50; cached=600_000*0.3125 = 0.1875; regularOut=300_000*10 = 3.0; reasoning=200_000*10 = 2.0
    expect(geminiCost).toBeCloseTo(5.6875, 10);

    const customPrice: ModelPrice = {
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 8.0,
      cachedInputPerMillionUsd: 0.5,
      reasoningPerMillionUsd: 12.0,
    };
    const customCost = calculateUsageCostUsd(1_000, 1_000, customPrice, {
      cachedInputTokens: 400,
      reasoningTokens: 250,
    });
    // (600*2.0 + 400*0.5 + 750*8.0 + 250*12.0) / 1_000_000 = (1200 + 200 + 6000 + 3000) / 1_000_000 = 0.0104
    expect(customCost).toBeCloseTo(0.0104, 10);
  });

  it('clamps oversized or invalid breakdown values so costs never go negative and preserves legacy calculation when omitted', () => {
    const price: ModelPrice = {
      inputPerMillionUsd: 3.0,
      outputPerMillionUsd: 15.0,
      cachedInputPerMillionUsd: 0.3,
      cacheCreationPerMillionUsd: 3.75,
      reasoningPerMillionUsd: 20.0,
    };

    // Breakdown exceeds promptTokens and completionTokens
    const clampedCost = calculateUsageCostUsd(1_000, 500, price, {
      cachedInputTokens: 800,
      cacheCreationInputTokens: 500, // clamped to remaining 200
      reasoningTokens: 900, // clamped to 500
    });
    // (0*3.0 + 800*0.3 + 200*3.75 + 0*15.0 + 500*20.0) / 1_000_000 = (240 + 750 + 10000) / 1_000_000 = 0.01099
    expect(clampedCost).toBeCloseTo(0.01099, 10);
    expect(clampedCost).toBeGreaterThanOrEqual(0);

    // Negative / NaN breakdown values are clamped to 0
    const sanitizedCost = calculateUsageCostUsd(1_000, 500, price, {
      cachedInputTokens: -100,
      cacheCreationInputTokens: Number.NaN,
      reasoningTokens: Number.POSITIVE_INFINITY,
    });
    expect(sanitizedCost).toBeCloseTo(calculateUsageCostUsd(1_000, 500, price), 10);

    // Omitting breakdown preserves exact legacy calculation
    const legacyCost = calculateUsageCostUsd(2_000, 1_000, price);
    expect(legacyCost).toBeCloseTo((2_000 * 3.0 + 1_000 * 15.0) / 1_000_000, 10);
  });
});

describe('per-send attemptLifecycle integration across resilience and OpenAI stream_options fallback (A1 F-002 / A2 F-002)', () => {
  const openAiProvider: ProviderConfig = {
    id: 'openai',
    name: 'OpenAI',
    type: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    stripOriginHeader: false,
  };

  beforeEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('awaits attemptLifecycle.beforeRetrySend before each 429/503 retry and never calls it on unknown_outcome (INV-6)', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    let activeId = 'attempt-0';
    let counter = 0;

    const lifecycle: LlmAttemptLifecycle = {
      getActiveAttemptId: () => activeId,
      getActiveAttemptMeta: () => ({
        attemptId: activeId,
        parentOperationId: 'attempt-0',
        retryAttemptIndex: counter,
      }),
      beforeRetrySend: vi.fn(async ({ priorAttemptId, reason, retryIndex }) => {
        events.push(`beforeRetry:${priorAttemptId}:${reason}:${retryIndex}`);
        counter += 1;
        activeId = `attempt-${counter}`;
        return { nextAttemptId: activeId };
      }),
    };

    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => {
        events.push(`fetch:${activeId}`);
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
      })
      .mockImplementationOnce(async () => {
        events.push(`fetch:${activeId}`);
        return new Response('overloaded', { status: 503 });
      })
      .mockImplementationOnce(async () => {
        events.push(`fetch:${activeId}`);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });
    vi.stubGlobal('fetch', fetchMock);

    const promise = createLlmClient(openAiProvider).chatWithUsage(
      [{ role: 'user', content: 'Hi' }],
      { attemptLifecycle: lifecycle },
    );

    // Advance past 503 exponential backoff (baseBackoffMs * 2^1 = 800ms)
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await promise;
    expect(res.text).toBe('OK');
    expect(lifecycle.getActiveAttemptId()).toBe('attempt-2');
    expect(events).toEqual([
      'fetch:attempt-0',
      'beforeRetry:attempt-0:rate_limit_429:1',
      'fetch:attempt-1',
      'beforeRetry:attempt-1:service_unavailable_503:2',
      'fetch:attempt-2',
    ]);

    // INV-6: 504 unknown_outcome never retries and never invokes beforeRetrySend
    const beforeRetrySpy = vi.fn();
    const unkLifecycle: LlmAttemptLifecycle = {
      getActiveAttemptId: () => 'unk-0',
      getActiveAttemptMeta: () => ({
        attemptId: 'unk-0',
        parentOperationId: 'unk-0',
        retryAttemptIndex: 0,
      }),
      beforeRetrySend: beforeRetrySpy,
    };
    fetchMock.mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }));
    await expect(
      createLlmClient(openAiProvider).chatWithUsage([{ role: 'user', content: 'Hi' }], {
        attemptLifecycle: unkLifecycle,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', unknownOutcome: true });
    expect(beforeRetrySpy).not.toHaveBeenCalled();
  });

  it('awaits attemptLifecycle.beforeRetrySend before OpenAI 400/422 stream_options fallback and aborts without second POST on pre-retry error', async () => {
    const events: string[] = [];
    let activeId = 'so-0';
    let retryAttemptIndex = 0;
    const lifecycle: LlmAttemptLifecycle = {
      getActiveAttemptId: () => activeId,
      getActiveAttemptMeta: () => ({
        attemptId: activeId,
        parentOperationId: 'so-0',
        retryAttemptIndex,
      }),
      beforeRetrySend: vi.fn(async ({ priorAttemptId, reason, retryIndex }) => {
        events.push(`beforeRetry:${priorAttemptId}:${reason}:${retryIndex}`);
        retryAttemptIndex += 1;
        activeId = 'so-1';
        return { nextAttemptId: activeId };
      }),
    };

    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => {
        events.push(`fetch:${activeId}`);
        return new Response('unknown parameter: stream_options', { status: 400 });
      })
      .mockImplementationOnce(async () => {
        events.push(`fetch:${activeId}`);
        return makeChunkedSseResponse([
          'data: {"choices":[{"delta":{"content":"Fallback OK"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      });
    vi.stubGlobal('fetch', fetchMock);

    const streamRes = await createLlmClient(openAiProvider).streamChatWithUsage(
      [{ role: 'user', content: 'Hello' }],
      { attemptLifecycle: lifecycle },
    );
    expect(streamRes.text).toBe('Fallback OK');
    expect(lifecycle.getActiveAttemptId()).toBe('so-1');
    expect(events).toEqual([
      'fetch:so-0',
      'beforeRetry:so-0:stream_options_fallback:1',
      'fetch:so-1',
    ]);

    // If beforeRetrySend throws BUDGET_EXCEEDED on 422 fallback, second POST must NOT run and code is preserved
    resetStreamOptionsDowngradeCacheForTest();
    const budgetRejectLifecycle: LlmAttemptLifecycle = {
      getActiveAttemptId: () => 'so-reject-0',
      getActiveAttemptMeta: () => ({
        attemptId: 'so-reject-0',
        parentOperationId: 'so-reject-0',
        retryAttemptIndex: 0,
      }),
      beforeRetrySend: vi.fn(async () => {
        throw new AppError('BUDGET_EXCEEDED', '预算不足');
      }),
    };
    const fetchRejectMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unsupported parameter: stream_options', { status: 422 }));
    vi.stubGlobal('fetch', fetchRejectMock);

    await expect(
      createLlmClient(openAiProvider).streamChatWithUsage([{ role: 'user', content: 'Hello' }], {
        attemptLifecycle: budgetRejectLifecycle,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.code === 'BUDGET_EXCEEDED',
    );
    expect(fetchRejectMock).toHaveBeenCalledTimes(1);

    // Direct adapter invocation also invokes beforeRetrySend with reason 'stream_options_fallback'
    resetStreamOptionsDowngradeCacheForTest();
    const directLifecycle: LlmAttemptLifecycle = {
      getActiveAttemptId: () => 'direct-0',
      getActiveAttemptMeta: () => ({
        attemptId: 'direct-0',
        parentOperationId: 'direct-0',
        retryAttemptIndex: 0,
      }),
      beforeRetrySend: vi.fn(async () => ({ nextAttemptId: 'direct-1' })),
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('unknown parameter: stream_options', { status: 400 }))
        .mockResolvedValueOnce(
          makeChunkedSseResponse([
            'data: {"choices":[{"delta":{"content":"Direct OK"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        ),
    );
    const directText = await openAiCompatibleAdapter.streamChat(
      openAiProvider,
      [{ role: 'user', content: 'Hi' }],
      { attemptLifecycle: directLifecycle },
    );
    expect(directText).toBe('Direct OK');
    expect(directLifecycle.beforeRetrySend).toHaveBeenCalledWith({
      priorAttemptId: 'direct-0',
      reason: 'stream_options_fallback',
      retryIndex: 1,
    });
  });
});
