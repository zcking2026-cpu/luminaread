import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLlmClient } from '../../src/llm/client';
import { resetStreamOptionsDowngradeCacheForTest } from '../../src/llm/adapters/openai-compatible';
import { LlmError, type LlmFinishReason, type LlmStreamEvent } from '../../src/llm/types';
import { estimateMessagesTokens, estimateTextTokens } from '../../src/shared/utils/pricing';
import { MAX_STREAM_RESPONSE_BYTES } from '../../src/shared/validation/limits';
import type { ProviderConfig } from '../../src/shared/types/settings';

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeFailingSseResponse(
  chunks: string[],
  error: Error,
  status = 200,
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
      } else {
        controller.error(error);
      }
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const localMagpie: ProviderConfig = {
  id: 'local-magpie',
  name: 'Magpie',
  type: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:8000/v1',
  apiKey: '',
  model: 'sol6.2',
  stripOriginHeader: true,
};

const geminiConfig: ProviderConfig = {
  id: 'gemini',
  name: 'Gemini',
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiKey: 'g-key',
  model: 'gemini-2.5-flash',
  stripOriginHeader: false,
};

const anthropicConfig: ProviderConfig = {
  id: 'anthropic',
  name: 'Claude',
  type: 'anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  apiKey: 'sk-ant',
  model: 'claude-3-5-sonnet-latest',
  stripOriginHeader: false,
};

describe('LLM client error classification and validation', () => {
  beforeEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.restoreAllMocks();
  });

  it('allows blank apiKey for openai-compatible but rejects missing baseUrl or model', async () => {
    const client = createLlmClient({ ...localMagpie, model: '' });
    await expect(client.chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'MISSING_CONFIG',
    });
  });

  it('classifies HTTP 401, localhost 403 Origin block, 429, network failure, and abort', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 })));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'AUTH_ERROR',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('forbidden origin', { status: 403 })));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'FORBIDDEN_ORIGIN',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(new Response('too many', { status: 429 }))),
    );
    await expect(
      createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }], { maxRetries: 0 }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    );
    await expect(
      createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }], { signal: controller.signal }),
    ).rejects.toBeInstanceOf(LlmError);
  });

  it('classifies RFC1918 172.16.x.x 403 as FORBIDDEN_ORIGIN via isLocalOrLanBaseUrl', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('forbidden', { status: 403 })));
    await expect(
      createLlmClient({ ...localMagpie, baseUrl: 'http://172.16.0.10:8000/v1' }).chat([
        { role: 'user', content: 'hi' },
      ]),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN_ORIGIN',
    });
  });
});

describe('LLM client usage normalization and partialUsage', () => {
  beforeEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.restoreAllMocks();
  });

  it('streamChatWithUsage and chatWithUsage return source: api on exact OpenAI-compatible match', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":15,"total_tokens":55}}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"World"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}\n\n',
            'data: [DONE]\n\n',
          ]),
        ),
    );

    const client = createLlmClient(localMagpie);
    const res1 = await client.streamChatWithUsage([{ role: 'user', content: 'Say hello' }]);
    expect(res1).toEqual({
      text: 'Hello',
      usage: {
        promptTokens: 40,
        completionTokens: 15,
        totalTokens: 55,
        source: 'api',
      },
    });

    const res2 = await client.chatWithUsage([{ role: 'user', content: 'Say world' }]);
    expect(res2).toEqual({
      text: 'World',
      usage: {
        promptTokens: 12,
        completionTokens: 4,
        totalTokens: 16,
        source: 'api',
      },
    });
  });

  it('includes Gemini thoughtsTokenCount in completionTokens with source: api', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Clear"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":20,"thoughtsTokenCount":30,"totalTokenCount":150}}\n\n',
        ]),
      ),
    );

    const res = await createLlmClient(geminiConfig).streamChatWithUsage([
      { role: 'user', content: 'Explain' },
    ]);
    expect(res).toEqual({
      text: 'Clear',
      usage: {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        source: 'api',
      },
    });
  });

  it('preserves reported Gemini thoughtsTokenCount when candidatesTokenCount is absent (F-008)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        makeSseResponse([
          'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"thoughtsTokenCount":30}}\n\n',
        ]),
      ),
    );

    const res = await createLlmClient(geminiConfig).streamChatWithUsage([
      { role: 'user', content: 'Think quietly' },
    ]);
    expect(res).toEqual({
      text: '',
      usage: {
        promptTokens: 100,
        completionTokens: 30,
        totalTokens: 130,
        source: 'estimated',
      },
    });
  });

  it('includes Anthropic cache_creation and cache_read input tokens in promptTokens with source: api', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_creation_input_tokens":200,"cache_read_input_tokens":300,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Done"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );

    const res = await createLlmClient(anthropicConfig).streamChatWithUsage([
      { role: 'user', content: 'Summarize' },
    ]);
    expect(res).toEqual({
      text: 'Done',
      usage: {
        promptTokens: 550,
        completionTokens: 25,
        totalTokens: 575,
        source: 'api',
      },
    });
  });

  it('keeps completionTokens honest and marks source: estimated when reportedTotal !== sum', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":160}}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Yo"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":80}}\n\n',
            'data: [DONE]\n\n',
          ]),
        ),
    );

    const client = createLlmClient(localMagpie);
    const higherTotal = await client.streamChatWithUsage([{ role: 'user', content: 'test' }]);
    expect(higherTotal.usage).toEqual({
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 160,
      source: 'estimated',
    });

    const lowerTotal = await client.streamChatWithUsage([{ role: 'user', content: 'test' }]);
    expect(lowerTotal.usage).toEqual({
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      source: 'estimated',
    });
  });

  it('falls back to local estimates when usage is missing or partial', async () => {
    const messages = [{ role: 'user' as const, content: 'Translate this sentence cleanly.' }];
    const outputText = '清晰地翻译这句话。';

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            `data: ${JSON.stringify({ choices: [{ delta: { content: outputText } }] })}\n\n`,
            'data: [DONE]\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            `data: ${JSON.stringify({ choices: [{ delta: { content: outputText } }] })}\n\n`,
            'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":0,"total_tokens":80}}\n\n',
            'data: [DONE]\n\n',
          ]),
        ),
    );

    const client = createLlmClient(localMagpie);
    const missing = await client.streamChatWithUsage(messages);
    const expPrompt = estimateMessagesTokens(messages);
    const expCompletion = estimateTextTokens(outputText);
    expect(missing.usage).toEqual({
      promptTokens: expPrompt,
      completionTokens: expCompletion,
      totalTokens: expPrompt + expCompletion,
      source: 'estimated',
    });

    const partial = await client.streamChatWithUsage(messages);
    expect(partial.usage).toEqual({
      promptTokens: 80,
      completionTokens: expCompletion,
      totalTokens: 80 + expCompletion,
      source: 'estimated',
    });
  });

  it('attaches partialUsage with unknownOutcome: true on post-res.ok disconnect before first delta/usage, and omits partialUsage on pre-res.ok errors', async () => {
    const messages = [{ role: 'user' as const, content: 'Analyze this paragraph.' }];
    const expPrompt = estimateMessagesTokens(messages);

    // 1) Post-res.ok abort before any delta or usage
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          [],
          Object.assign(new Error('aborted mid-stream'), { name: 'AbortError' }),
        ),
      ),
    );

    let caughtEarlyAbort: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages);
    } catch (err) {
      caughtEarlyAbort = err;
    }
    expect(caughtEarlyAbort).toBeInstanceOf(LlmError);
    expect((caughtEarlyAbort as LlmError).code).toBe('ABORTED');
    expect((caughtEarlyAbort as LlmError).partialUsage).toEqual({
      promptTokens: expPrompt,
      completionTokens: 0,
      totalTokens: expPrompt,
      source: 'estimated',
      unknownOutcome: true,
    });

    // 2) Post-res.ok disconnect AFTER partial delta (and eager usage)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          [
            'data: {"candidates":[{"content":{"parts":[{"text":"Partial output"}]}}],"usageMetadata":{"promptTokenCount":55,"candidatesTokenCount":4,"totalTokenCount":59}}\n\n',
          ],
          new TypeError('network reset'),
        ),
      ),
    );

    let caughtAfterUsage: unknown;
    try {
      await createLlmClient(geminiConfig).streamChatWithUsage(messages);
    } catch (err) {
      caughtAfterUsage = err;
    }
    expect(caughtAfterUsage).toBeInstanceOf(LlmError);
    expect((caughtAfterUsage as LlmError).code).toBe('NETWORK_ERROR');
    expect((caughtAfterUsage as LlmError).unknownOutcome).toBe(true);
    expect((caughtAfterUsage as LlmError).partialUsage).toEqual({
      promptTokens: 55,
      completionTokens: 4,
      totalTokens: 59,
      source: 'api',
      unknownOutcome: true,
    });

    // 3) Pre-res.ok HTTP 401 and 429 must NOT attach partialUsage
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(new Response('unauthorized', { status: 401 })),
    );
    let caught401: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages);
    } catch (err) {
      caught401 = err;
    }
    expect(caught401).toBeInstanceOf(LlmError);
    expect((caught401 as LlmError).code).toBe('AUTH_ERROR');
    expect((caught401 as LlmError).partialUsage).toBeUndefined();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() => Promise.resolve(new Response('rate limited', { status: 429 }))),
    );
    let caught429: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages, { maxRetries: 0 });
    } catch (err) {
      caught429 = err;
    }
    expect(caught429).toBeInstanceOf(LlmError);
    expect((caught429 as LlmError).code).toBe('RATE_LIMIT');
    expect((caught429 as LlmError).partialUsage).toBeUndefined();
  });

  it('testConnection returns { ok: true, latencyMs, usage }', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":1,"total_tokens":12}}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    );

    const res = await createLlmClient(localMagpie).testConnection();
    expect(res.ok).toBe(true);
    expect(typeof res.latencyMs).toBe('number');
    expect(res.usage).toEqual({
      promptTokens: 11,
      completionTokens: 1,
      totalTokens: 12,
      source: 'api',
    });
  });

  it('ignores local idempotencyKey for paid POST retries and enforces clamped maxRetries/retryBudgetMs (F-002)', async () => {
    // 1) Paid POST with idempotencyKey MUST NOT retry on 502, 504, or post-send TypeError
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    const client = createLlmClient(localMagpie);
    await expect(
      client.complete([{ role: 'user', content: 'paid 502' }], { idempotencyKey: 'local-key-1' }),
    ).rejects.toMatchObject({ status: 502, unknownOutcome: true });
    await expect(
      client.complete([{ role: 'user', content: 'paid 504' }], { idempotencyKey: 'local-key-2' }),
    ).rejects.toMatchObject({ status: 504, unknownOutcome: true });
    await expect(
      client.complete([{ role: 'user', content: 'paid net' }], { idempotencyKey: 'local-key-3' }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', unknownOutcome: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 2) Oversized retryBudgetMs (60_000 -> 8_000) still rejects Retry-After > 8_000 immediately
    const fetchRateLimit = vi
      .fn()
      .mockResolvedValueOnce(new Response('slow', { status: 429, headers: { 'Retry-After': '9' } }));
    vi.stubGlobal('fetch', fetchRateLimit);

    await expect(
      client.complete([{ role: 'user', content: 'cap test' }], {
        maxRetries: 10,
        retryBudgetMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMIT', status: 429 });
    expect(fetchRateLimit).toHaveBeenCalledTimes(1);
  });

  it('preserves unknownOutcome on partial-output mid-stream TIMEOUT/disconnect, and avoids false unknownOutcome on explicit provider error or partial ABORTED (F-003)', async () => {
    const messages = [{ role: 'user' as const, content: 'Translate carefully.' }];

    // 1) Mid-stream TIMEOUT after partial text -> partialUsage retains counts AND unknownOutcome: true on both
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          ['data: {"choices":[{"delta":{"content":"Partial translated"}}]}\n\n'],
          new LlmError('TIMEOUT', 'idle timeout'),
        ),
      ),
    );

    let caughtTimeout: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages);
    } catch (err) {
      caughtTimeout = err;
    }
    expect(caughtTimeout).toBeInstanceOf(LlmError);
    expect((caughtTimeout as LlmError).code).toBe('TIMEOUT');
    expect((caughtTimeout as LlmError).unknownOutcome).toBe(true);
    expect((caughtTimeout as LlmError).partialUsage).toEqual({
      promptTokens: estimateMessagesTokens(messages),
      completionTokens: estimateTextTokens('Partial translated'),
      totalTokens: estimateMessagesTokens(messages) + estimateTextTokens('Partial translated'),
      source: 'estimated',
      unknownOutcome: true,
    });

    // 2) Explicit provider terminal error mid-stream (Anthropic event: error after message_start + delta)
    //    Retains partial usage WITHOUT falsely setting unknownOutcome: true
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Half"}}\n\n',
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        ]),
      ),
    );

    let caughtProviderMid: unknown;
    try {
      await createLlmClient(anthropicConfig).streamChatWithUsage(messages);
    } catch (err) {
      caughtProviderMid = err;
    }
    expect(caughtProviderMid).toBeInstanceOf(LlmError);
    expect((caughtProviderMid as LlmError).code).toBe('PROVIDER_ERROR');
    expect((caughtProviderMid as LlmError).unknownOutcome).toBeUndefined();
    expect((caughtProviderMid as LlmError).partialUsage).toEqual({
      promptTokens: 50,
      completionTokens: 1,
      totalTokens: 51,
      source: 'api',
    });

    // 3) Explicit provider terminal error before any output (HTTP 200 { error }) -> no partialUsage, no unknownOutcome
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { type: 'rate_limit_error', message: 'Quota hit' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    let caughtProviderZero: unknown;
    try {
      await createLlmClient(localMagpie).complete(messages, { maxRetries: 0 });
    } catch (err) {
      caughtProviderZero = err;
    }
    expect(caughtProviderZero).toBeInstanceOf(LlmError);
    expect((caughtProviderZero as LlmError).code).toBe('RATE_LIMIT');
    expect((caughtProviderZero as LlmError).unknownOutcome).toBeUndefined();
    expect((caughtProviderZero as LlmError).partialUsage).toBeUndefined();

    // 4) Post-dispatch mid-stream ABORTED AFTER partial text before provider terminal confirmation -> retains partialUsage AND marks unknownOutcome: true (F-002)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          ['data: {"choices":[{"delta":{"content":"Stopped early"}}]}\n\n'],
          Object.assign(new Error('user aborted'), { name: 'AbortError' }),
        ),
      ),
    );

    let caughtPartialAbort: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages);
    } catch (err) {
      caughtPartialAbort = err;
    }
    expect(caughtPartialAbort).toBeInstanceOf(LlmError);
    expect((caughtPartialAbort as LlmError).code).toBe('ABORTED');
    expect((caughtPartialAbort as LlmError).unknownOutcome).toBe(true);
    expect((caughtPartialAbort as LlmError).partialUsage?.unknownOutcome).toBe(true);
    expect((caughtPartialAbort as LlmError).partialUsage?.completionTokens).toBe(
      estimateTextTokens('Stopped early'),
    );
  });

  it('emits typed LlmStreamEvent with single terminal done event and preserves unknown finishReason on unconfirmed streaming EOF (F-001, F-005)', async () => {
    // 1) Unconfirmed EOF (no [DONE] and no finish_reason) preserves finishReason='unknown' and emits ONE done event
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"Truncated stream"}}]}\n\n']),
      ),
    );

    const eventsUnknown: LlmStreamEvent[] = [];
    const finishReasonsUnknown: LlmFinishReason[] = [];
    const unknownRes = await createLlmClient(localMagpie).stream(
      [{ role: 'user', content: 'hi' }],
      {
        onEvent: (ev) => eventsUnknown.push(ev),
        onFinish: (r) => finishReasonsUnknown.push(r),
      },
    );

    expect(unknownRes.text).toBe('Truncated stream');
    expect(unknownRes.finishReason).toBe('unknown');
    expect(unknownRes.usage.unknownOutcome).toBe(true);
    expect(finishReasonsUnknown).toEqual(['unknown']);
    expect(eventsUnknown).toEqual([
      { type: 'text_delta', text: 'Truncated stream' },
      { type: 'done', reason: 'unknown' },
    ]);

    // 2) Confirmed stream with finish_reason + [DONE] emits strictly ONE done event
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    );

    const eventsDone: LlmStreamEvent[] = [];
    const finishReasonsDone: LlmFinishReason[] = [];
    const doneRes = await createLlmClient(localMagpie).stream(
      [{ role: 'user', content: 'hi' }],
      {
        onEvent: (ev) => eventsDone.push(ev),
        onFinish: (r) => finishReasonsDone.push(r),
      },
    );

    expect(doneRes.finishReason).toBe('stop');
    expect(doneRes.usage.unknownOutcome).toBeUndefined();
    expect(finishReasonsDone).toEqual(['stop']);
    expect(eventsDone.filter((e) => e.type === 'done')).toEqual([{ type: 'done', reason: 'stop' }]);

    // 3) Non-streaming chat() retains valid JSON finishReason
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'JSON reply' }, finish_reason: 'length' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const jsonRes = await createLlmClient(localMagpie).complete([{ role: 'user', content: 'hi' }]);
    expect(jsonRes.text).toBe('JSON reply');
    expect(jsonRes.finishReason).toBe('length');
    expect(jsonRes.usage.unknownOutcome).toBeUndefined();
  });

  it('marks usage.unknownOutcome: true on unconfirmed paid-stream EOF across OpenAI, Anthropic, and Gemini while preserving partial text, token counts, and breakdown without resending (F-003)', async () => {
    const messages = [{ role: 'user' as const, content: 'Translate this paragraph.' }];
    const expPrompt = estimateMessagesTokens(messages);

    // 1) OpenAI-compatible SSE EOF without [DONE] and without finish_reason
    const openAiFetch = vi.fn().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"OpenAI partial"}}]}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', openAiFetch);

    const openAiRes = await createLlmClient(localMagpie).stream(messages);
    expect(openAiFetch).toHaveBeenCalledTimes(1);
    expect(openAiRes.text).toBe('OpenAI partial');
    expect(openAiRes.finishReason).toBe('unknown');
    expect(openAiRes.usage).toEqual({
      promptTokens: expPrompt,
      completionTokens: estimateTextTokens('OpenAI partial'),
      totalTokens: expPrompt + estimateTextTokens('OpenAI partial'),
      source: 'estimated',
      unknownOutcome: true,
    });

    // streamChatWithUsage also forwards unknownOutcome: true for usage accounting
    const openAiUsageFetch = vi.fn().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"OpenAI usage EOF"}}]}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', openAiUsageFetch);
    const openAiWithUsage = await createLlmClient(localMagpie).streamChatWithUsage(messages);
    expect(openAiUsageFetch).toHaveBeenCalledTimes(1);
    expect(openAiWithUsage.text).toBe('OpenAI usage EOF');
    expect(openAiWithUsage.usage.unknownOutcome).toBe(true);

    // 2) Anthropic SSE EOF without message_stop and without stop_reason
    const anthropicFetch = vi.fn().mockResolvedValueOnce(
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":40,"cache_read_input_tokens":100,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic partial"}}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', anthropicFetch);

    const anthropicRes = await createLlmClient(anthropicConfig).stream(messages);
    expect(anthropicFetch).toHaveBeenCalledTimes(1);
    expect(anthropicRes.text).toBe('Anthropic partial');
    expect(anthropicRes.finishReason).toBe('unknown');
    expect(anthropicRes.usage).toEqual({
      promptTokens: 140,
      completionTokens: 1,
      totalTokens: 141,
      source: 'api',
      unknownOutcome: true,
    });
    expect(anthropicRes.usageBreakdown).toEqual({ cachedInputTokens: 100 });

    // 3) Gemini SSE EOF without finishReason
    const geminiFetch = vi.fn().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini partial"}]}}],"usageMetadata":{"promptTokenCount":60,"candidatesTokenCount":8,"thoughtsTokenCount":12,"totalTokenCount":80}}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', geminiFetch);

    const geminiRes = await createLlmClient(geminiConfig).stream(messages);
    expect(geminiFetch).toHaveBeenCalledTimes(1);
    expect(geminiRes.text).toBe('Gemini partial');
    expect(geminiRes.finishReason).toBe('unknown');
    expect(geminiRes.usage).toEqual({
      promptTokens: 60,
      completionTokens: 20,
      totalTokens: 80,
      source: 'api',
      unknownOutcome: true,
    });
    expect(geminiRes.usageBreakdown).toEqual({ reasoningTokens: 12 });
  });

  it('tracks pre-send vs post-dispatch abort uncertainty across pre-headers, partial stream, and stream_options fallback (F-002)', async () => {
    const messages = [{ role: 'user' as const, content: 'Cancel safely.' }];
    const expPrompt = estimateMessagesTokens(messages);

    // 1) Pre-send abort BEFORE fetch -> confirmed_unexecuted (fetch never invoked, no partialUsage, no unknownOutcome)
    const preSendController = new AbortController();
    preSendController.abort();
    const preSendFetch = vi.fn();
    vi.stubGlobal('fetch', preSendFetch);

    let caughtPreSend: unknown;
    try {
      await createLlmClient(localMagpie).stream(messages, { signal: preSendController.signal });
    } catch (err) {
      caughtPreSend = err;
    }
    expect(preSendFetch).not.toHaveBeenCalled();
    expect(caughtPreSend).toBeInstanceOf(LlmError);
    expect((caughtPreSend as LlmError).code).toBe('ABORTED');
    expect((caughtPreSend as LlmError).unknownOutcome).toBeUndefined();
    expect((caughtPreSend as LlmError).partialUsage).toBeUndefined();

    // 2) Post-dispatch abort WHILE fetch is pending (before response headers) -> unknownOutcome: true + estimated prompt usage
    const inFlightController = new AbortController();
    const inFlightFetch = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', inFlightFetch);

    const inFlightPromise = createLlmClient(localMagpie).stream(messages, {
      signal: inFlightController.signal,
    });
    await vi.waitFor(() => {
      expect(inFlightFetch).toHaveBeenCalledTimes(1);
    });
    inFlightController.abort();

    let caughtInFlight: unknown;
    try {
      await inFlightPromise;
    } catch (err) {
      caughtInFlight = err;
    }
    expect(inFlightFetch).toHaveBeenCalledTimes(1);
    expect(caughtInFlight).toBeInstanceOf(LlmError);
    expect((caughtInFlight as LlmError).code).toBe('ABORTED');
    expect((caughtInFlight as LlmError).unknownOutcome).toBe(true);
    expect((caughtInFlight as LlmError).partialUsage).toEqual({
      promptTokens: expPrompt,
      completionTokens: 0,
      totalTokens: expPrompt,
      source: 'estimated',
      unknownOutcome: true,
    });

    // 3) OpenAI 400 (stream_options unsupported) -> abort before 2nd fetch -> confirmed_unexecuted (2nd fetch never called)
    const betweenFallbackController = new AbortController();
    const betweenFallbackFetch = vi.fn().mockImplementationOnce(async () => {
      const res = new Response(JSON.stringify({ error: { param: 'stream_options', message: 'unsupported' } }), {
        status: 400,
      });
      betweenFallbackController.abort();
      return res;
    });
    vi.stubGlobal('fetch', betweenFallbackFetch);

    let caughtBetweenFallback: unknown;
    try {
      await createLlmClient(localMagpie).stream(messages, {
        signal: betweenFallbackController.signal,
      });
    } catch (err) {
      caughtBetweenFallback = err;
    }
    expect(betweenFallbackFetch).toHaveBeenCalledTimes(1);
    expect(caughtBetweenFallback).toBeInstanceOf(LlmError);
    expect((caughtBetweenFallback as LlmError).code).toBe('ABORTED');
    expect((caughtBetweenFallback as LlmError).unknownOutcome).toBeUndefined();
    expect((caughtBetweenFallback as LlmError).partialUsage).toBeUndefined();

    // 4) OpenAI 400 (stream_options unsupported) -> abort DURING 2nd fallback fetch -> unknownOutcome: true
    resetStreamOptionsDowngradeCacheForTest();
    const secondFetchController = new AbortController();
    const secondFetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { param: 'stream_options', message: 'unsupported' } }), {
          status: 400,
        }),
      )
      .mockImplementationOnce((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      });
    vi.stubGlobal('fetch', secondFetchMock);

    const secondPromise = createLlmClient(localMagpie).stream(messages, {
      signal: secondFetchController.signal,
    });
    await vi.waitFor(() => {
      expect(secondFetchMock).toHaveBeenCalledTimes(2);
    });
    secondFetchController.abort();

    let caughtSecond: unknown;
    try {
      await secondPromise;
    } catch (err) {
      caughtSecond = err;
    }
    expect(caughtSecond).toBeInstanceOf(LlmError);
    expect((caughtSecond as LlmError).code).toBe('ABORTED');
    expect((caughtSecond as LlmError).unknownOutcome).toBe(true);
    expect((caughtSecond as LlmError).partialUsage?.unknownOutcome).toBe(true);
  });

  it('forwards usageBreakdown on interrupted partial LlmError across transport errors and mid-stream aborts (F-006)', async () => {
    const messages = [{ role: 'user' as const, content: 'Explain carefully.' }];

    // 1) Anthropic mid-stream network error after message_start cache usage
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_creation_input_tokens":120,"cache_read_input_tokens":300,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Half"}}\n\n',
          ],
          new TypeError('socket hang up'),
        ),
      ),
    );

    let caughtAnthropic: unknown;
    try {
      await createLlmClient(anthropicConfig).stream(messages);
    } catch (err) {
      caughtAnthropic = err;
    }
    expect(caughtAnthropic).toBeInstanceOf(LlmError);
    expect((caughtAnthropic as LlmError).code).toBe('NETWORK_ERROR');
    expect((caughtAnthropic as LlmError).unknownOutcome).toBe(true);
    expect((caughtAnthropic as LlmError).partialUsage).toEqual({
      promptTokens: 470,
      completionTokens: 1,
      totalTokens: 471,
      source: 'api',
      unknownOutcome: true,
    });
    expect((caughtAnthropic as LlmError).usageBreakdown).toEqual({
      cachedInputTokens: 300,
      cacheCreationInputTokens: 120,
    });

    // 2) Gemini mid-stream abort after usageMetadata with cachedContentTokenCount & thoughtsTokenCount
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeFailingSseResponse(
          [
            'data: {"candidates":[{"content":{"parts":[{"text":"Step"}]}}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":60,"candidatesTokenCount":5,"thoughtsTokenCount":15,"totalTokenCount":120}}\n\n',
          ],
          Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        ),
      ),
    );

    let caughtGemini: unknown;
    try {
      await createLlmClient(geminiConfig).stream(messages);
    } catch (err) {
      caughtGemini = err;
    }
    expect(caughtGemini).toBeInstanceOf(LlmError);
    expect((caughtGemini as LlmError).code).toBe('ABORTED');
    expect((caughtGemini as LlmError).unknownOutcome).toBe(true);
    expect((caughtGemini as LlmError).partialUsage).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      source: 'api',
      unknownOutcome: true,
    });
    expect((caughtGemini as LlmError).usageBreakdown).toEqual({
      cachedInputTokens: 60,
      reasoningTokens: 15,
    });
  });

  it('keeps finishReason unknown without false unknownOutcome when provider confirms abnormal termination (F-004)', async () => {
    // 1) Anthropic pause_turn + message_stop
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":5}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Paused reply"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":5}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );
    const antRes = await createLlmClient(anthropicConfig).stream([{ role: 'user', content: 'hi' }]);
    expect(antRes.text).toBe('Paused reply');
    expect(antRes.finishReason).toBe('unknown');
    expect(antRes.usage.unknownOutcome).toBeUndefined();

    // 2) Gemini OTHER in SSE
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Other stop"}]},"finishReason":"OTHER"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3,"totalTokenCount":13}}\n\n',
        ]),
      ),
    );
    const gemRes = await createLlmClient(geminiConfig).stream([{ role: 'user', content: 'hi' }]);
    expect(gemRes.text).toBe('Other stop');
    expect(gemRes.finishReason).toBe('unknown');
    expect(gemRes.usage.unknownOutcome).toBeUndefined();
  });

  it('preserves partialUsage, usageBreakdown, and accurate unknownOutcome when RESPONSE_TOO_LARGE aborts a paid stream (F-009)', async () => {
    const messages = [{ role: 'user' as const, content: 'Translate this long passage.' }];
    const expPrompt = estimateMessagesTokens(messages);
    const makeOversizedSse = (prefixFrames: string[]): Response => {
      const encoder = new TextEncoder();
      const chunkSize = 256 * 1024;
      const overflowingChunks = Math.ceil(MAX_STREAM_RESPONSE_BYTES / chunkSize) + 2;
      const filler = new Uint8Array(chunkSize).fill(65); // 'A'
      let prefixSent = false;
      let sentChunks = 0;

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!prefixSent) {
            prefixSent = true;
            for (const frame of prefixFrames) {
              controller.enqueue(encoder.encode(frame));
            }
            return;
          }
          if (sentChunks < overflowingChunks) {
            sentChunks += 1;
            controller.enqueue(filler);
          } else {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    // 1) Byte cap hit AFTER emitting delta & eager usage (unconfirmed terminal) -> preserves usage + breakdown + unknownOutcome: true
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeOversizedSse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Partial gemini"}]}}],"usageMetadata":{"promptTokenCount":90,"cachedContentTokenCount":45,"candidatesTokenCount":6,"thoughtsTokenCount":14,"totalTokenCount":110}}\n\n',
        ]),
      ),
    );

    let caughtUnconfirmedMid: unknown;
    try {
      await createLlmClient(geminiConfig).streamChatWithUsage(messages);
    } catch (err) {
      caughtUnconfirmedMid = err;
    }
    expect(caughtUnconfirmedMid).toBeInstanceOf(LlmError);
    expect((caughtUnconfirmedMid as LlmError).code).toBe('RESPONSE_TOO_LARGE');
    expect((caughtUnconfirmedMid as LlmError).unknownOutcome).toBe(true);
    expect((caughtUnconfirmedMid as LlmError).partialUsage).toEqual({
      promptTokens: 90,
      completionTokens: 20,
      totalTokens: 110,
      source: 'api',
      unknownOutcome: true,
    });
    expect((caughtUnconfirmedMid as LlmError).usageBreakdown).toEqual({
      cachedInputTokens: 45,
      reasoningTokens: 14,
    });

    // 2) Byte cap hit AFTER provider already confirmed terminal -> preserves usage + breakdown WITHOUT unknownOutcome
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeOversizedSse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Confirmed gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":70,"cachedContentTokenCount":30,"candidatesTokenCount":8,"thoughtsTokenCount":12,"totalTokenCount":90}}\n\n',
        ]),
      ),
    );

    let caughtConfirmedMid: unknown;
    try {
      await createLlmClient(geminiConfig).streamChatWithUsage(messages);
    } catch (err) {
      caughtConfirmedMid = err;
    }
    expect(caughtConfirmedMid).toBeInstanceOf(LlmError);
    expect((caughtConfirmedMid as LlmError).code).toBe('RESPONSE_TOO_LARGE');
    expect((caughtConfirmedMid as LlmError).unknownOutcome).toBeUndefined();
    expect((caughtConfirmedMid as LlmError).partialUsage).toEqual({
      promptTokens: 70,
      completionTokens: 20,
      totalTokens: 90,
      source: 'api',
    });
    expect((caughtConfirmedMid as LlmError).usageBreakdown).toEqual({
      cachedInputTokens: 30,
      reasoningTokens: 12,
    });

    // 3) Byte cap hit BEFORE any complete SSE frame yields text or usage -> attaches prompt-only partialUsage + unknownOutcome: true
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeOversizedSse(['data: {"choices":[{"delta":{"content":"no-frame-delimiter-yet']),
      ),
    );

    let caughtBeforeFrame: unknown;
    try {
      await createLlmClient(localMagpie).streamChatWithUsage(messages);
    } catch (err) {
      caughtBeforeFrame = err;
    }
    expect(caughtBeforeFrame).toBeInstanceOf(LlmError);
    expect((caughtBeforeFrame as LlmError).code).toBe('RESPONSE_TOO_LARGE');
    expect((caughtBeforeFrame as LlmError).unknownOutcome).toBe(true);
    expect((caughtBeforeFrame as LlmError).usageBreakdown).toBeUndefined();
    expect((caughtBeforeFrame as LlmError).partialUsage).toEqual({
      promptTokens: expPrompt,
      completionTokens: 0,
      totalTokens: expPrompt,
      source: 'estimated',
      unknownOutcome: true,
    });
  });
});
