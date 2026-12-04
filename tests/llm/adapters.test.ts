import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  openAiCompatibleAdapter,
  resetStreamOptionsDowngradeCacheForTest,
} from '../../src/llm/adapters/openai-compatible';
import { geminiAdapter } from '../../src/llm/adapters/gemini';
import { anthropicAdapter } from '../../src/llm/adapters/anthropic';
import { createLlmClient } from '../../src/llm/client';
import { LlmError, type LlmFinishReason, type RawUsage } from '../../src/llm/types';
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

const baseOpenAiConfig: ProviderConfig = {
  id: 'local-magpie',
  name: 'Magpie',
  type: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:8000/v1/',
  apiKey: '',
  model: 'sol6.2',
  stripOriginHeader: true,
};

describe('LLM adapters', () => {
  beforeEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.restoreAllMocks();
  });

  it('OpenAI-compatible adapter omits Authorization header when apiKey is blank (local Magpie sol6.2) and streams SSE', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Magpie"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const config: ProviderConfig = {
      id: 'local-magpie',
      name: 'Magpie',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8000/v1/',
      apiKey: '',
      model: 'sol6.2',
      stripOriginHeader: true,
    };

    const deltas: string[] = [];
    const full = await openAiCompatibleAdapter.streamChat(
      config,
      [{ role: 'user', content: 'hi' }],
      { onDelta: (d) => deltas.push(d) },
    );

    expect(full).toBe('Hello Magpie');
    expect(deltas).toEqual(['Hello ', 'Magpie']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8000/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect(JSON.parse(init.body)).toMatchObject({ model: 'sol6.2', stream: true });
  });

  it('OpenAI-compatible adapter lists models from /models', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: 'sol6.2' }, { id: 'qwen2.5' }] }), { status: 200 }),
      ),
    );
    const models = await openAiCompatibleAdapter.listModels({
      id: 'local-magpie',
      name: 'Magpie',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      model: 'sol6.2',
      stripOriginHeader: true,
    });
    expect(models.map((m) => m.id)).toEqual(['sol6.2', 'qwen2.5']);
  });

  it('Gemini adapter streams text chunks from streamGenerateContent?alt=sse', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Calm "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"reading"}]}}]}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const full = await geminiAdapter.streamChat(
      {
        id: 'gemini',
        name: 'Gemini',
        type: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'g-key',
        model: 'gemini-2.5-flash',
        stripOriginHeader: false,
      },
      [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Explain nuance' },
      ],
      {},
    );
    expect(full).toBe('Calm reading');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(url).not.toContain('key=');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('g-key');
    expect(init.redirect).toBe('error');
  });

  it('Anthropic adapter parses content_block_delta SSE events', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeSseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Quiet "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"study"}}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const full = await anthropicAdapter.streamChat(
      {
        id: 'anthropic',
        name: 'Claude',
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant',
        model: 'claude-3-5-sonnet-latest',
        stripOriginHeader: false,
      },
      [{ role: 'user', content: 'Explain' }],
      {},
    );
    expect(full).toBe('Quiet study');
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant');
  });

  it('OpenAI-compatible adapter sends stream_options and captures SSE usage-only frame and plain JSON usage', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Hi"}}],"usage":null}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":6,"total_tokens":20}}\n\n',
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Plain OK' } }],
            usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const sseUsages: RawUsage[] = [];
    const onAcceptedSse = vi.fn();
    const sseText = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {
        onResponseAccepted: onAcceptedSse,
        onUsage: (u) => sseUsages.push(u),
      },
    );

    expect(sseText).toBe('Hi');
    expect(onAcceptedSse).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(sseUsages).toEqual([{ promptTokens: 14, completionTokens: 6, totalTokens: 20 }]);

    const jsonUsages: RawUsage[] = [];
    const onAcceptedJson = vi.fn();
    const jsonText = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {
        onResponseAccepted: onAcceptedJson,
        onUsage: (u) => jsonUsages.push(u),
      },
    );

    expect(jsonText).toBe('Plain OK');
    expect(onAcceptedJson).toHaveBeenCalledTimes(1);
    expect(jsonUsages).toEqual([{ promptTokens: 9, completionTokens: 2, totalTokens: 11 }]);
  });

  it('OpenAI-compatible 400->200 retry succeeds, calls onResponseAccepted, and caches downgrade per normalized baseUrl', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unsupported stream_options', { status: 400 }))
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Second"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    const onAccepted1 = vi.fn();
    const text1 = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      { onResponseAccepted: onAccepted1 },
    );

    expect(text1).toBe('Recovered');
    expect(onAccepted1).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).stream_options).toBeUndefined();

    // Second call with normalized equivalent baseUrl (no trailing slash) skips stream_options immediately
    const onAccepted2 = vi.fn();
    const text2 = await openAiCompatibleAdapter.streamChat(
      { ...baseOpenAiConfig, baseUrl: 'http://127.0.0.1:8000/v1' },
      [{ role: 'user', content: 'hi again' }],
      { onResponseAccepted: onAccepted2 },
    );

    expect(text2).toBe('Second');
    expect(onAccepted2).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).stream_options).toBeUndefined();
  });

  it('OpenAI-compatible 400->400 and 400->429 do NOT cache stream_options downgrade', async () => {
    const fetchMock = vi
      .fn()
      // Call 1: affirmative stream_options 400 -> 400
      .mockResolvedValueOnce(new Response('unsupported parameter: stream_options', { status: 400 }))
      .mockResolvedValueOnce(new Response('bad 2', { status: 400 }))
      // Call 2: still sends stream_options -> affirmative 400 -> 429
      .mockResolvedValueOnce(new Response('unknown field include_usage', { status: 400 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      // Call 3: still sends stream_options -> 200
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    const onAcceptedFail1 = vi.fn();
    await expect(
      openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        { onResponseAccepted: onAcceptedFail1 },
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(onAcceptedFail1).not.toHaveBeenCalled();

    const onAcceptedFail2 = vi.fn();
    await expect(
      openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        { onResponseAccepted: onAcceptedFail2 },
      ),
    ).rejects.toMatchObject({ status: 429 });
    expect(onAcceptedFail2).not.toHaveBeenCalled();

    const text3 = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {},
    );
    expect(text3).toBe('OK');

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).stream_options).toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).stream_options).toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[4][1].body).stream_options).toEqual({
      include_usage: true,
    });
  });

  it('Gemini adapter calls onResponseAccepted and eagerly emits usageMetadata with thoughtsTokenCount before EOF', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeFailingSseResponse(
        [
          'data: {"candidates":[{"content":{"parts":[{"text":"Step 1"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3,"thoughtsTokenCount":5,"totalTokenCount":20}}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":" Step 2"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":7,"thoughtsTokenCount":9,"totalTokenCount":28}}\n\n',
        ],
        new TypeError('stream dropped'),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const onUsage = vi.fn();
    const onAccepted = vi.fn();

    await expect(
      geminiAdapter.streamChat(
        {
          id: 'gemini',
          name: 'Gemini',
          type: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'g-key',
          model: 'gemini-2.5-flash',
          stripOriginHeader: false,
        },
        [{ role: 'user', content: 'Think' }],
        { onResponseAccepted: onAccepted, onUsage },
      ),
    ).rejects.toThrow('stream dropped');

    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenNthCalledWith(1, {
      promptTokens: 12,
      completionTokens: 3,
      thinkingTokens: 5,
      totalTokens: 20,
    });
    expect(onUsage).toHaveBeenNthCalledWith(2, {
      promptTokens: 12,
      completionTokens: 7,
      thinkingTokens: 9,
      totalTokens: 28,
    });
  });

  it('Anthropic adapter calls onResponseAccepted and eagerly emits message_start cache tokens and message_delta output_tokens', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_creation_input_tokens":120,"cache_read_input_tokens":300,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Answer"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":18}}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const onUsage = vi.fn();
    const onAccepted = vi.fn();

    const text = await anthropicAdapter.streamChat(
      {
        id: 'anthropic',
        name: 'Claude',
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant',
        model: 'claude-3-5-sonnet-latest',
        stripOriginHeader: false,
      },
      [{ role: 'user', content: 'Explain' }],
      { onResponseAccepted: onAccepted, onUsage },
    );

    expect(text).toBe('Answer');
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenNthCalledWith(1, {
      promptTokens: 50,
      cacheCreationInputTokens: 120,
      cacheReadInputTokens: 300,
      completionTokens: 1,
    });
    expect(onUsage).toHaveBeenNthCalledWith(2, {
      promptTokens: 50,
      cacheCreationInputTokens: 120,
      cacheReadInputTokens: 300,
      completionTokens: 18,
    });
  });

  it('Anthropic adapter rejects on in-stream type=error SSE event inside HTTP 200 while preserving eager message_start usage (F-016)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Partial"}}\n\n',
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const onUsage = vi.fn();
    const onAccepted = vi.fn();

    await expect(
      anthropicAdapter.streamChat(
        {
          id: 'anthropic',
          name: 'Claude',
          type: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKey: 'sk-ant',
          model: 'claude-3-5-sonnet-latest',
          stripOriginHeader: false,
        },
        [{ role: 'user', content: 'Translate' }],
        { onResponseAccepted: onAccepted, onUsage },
      ),
    ).rejects.toThrow('Overloaded');

    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({
      promptTokens: 80,
      completionTokens: 1,
    });
  });

  it('OpenAI-compatible refuses stream_options fallback on generic 400s and enforces shared send budget on affirmative 400s (F-004)', async () => {
    // 1) Generic 400s ('Bad Request', '', invalid model) MUST NOT resend or cache downgrade
    const genericFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('Bad Request', { status: 400 }))
      .mockResolvedValueOnce(new Response('', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'invalid model', param: 'model' } }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"Still has options"}}]}\n\n', 'data: [DONE]\n\n']),
      );
    vi.stubGlobal('fetch', genericFetch);

    for (let i = 0; i < 3; i += 1) {
      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {}),
      ).rejects.toMatchObject({ status: 400 });
    }
    const afterGeneric = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {},
    );
    expect(afterGeneric).toBe('Still has options');
    expect(genericFetch).toHaveBeenCalledTimes(4);
    expect(JSON.parse(genericFetch.mock.calls[3][1].body).stream_options).toEqual({
      include_usage: true,
    });

    // 2) Affirmative structured JSON param 400 counts against shared send budget in createLlmClient:
    //    400(stream_options) -> fallback(no stream_options) -> 429 -> retry keeps downgraded shape -> 200 (3 total sends)
    resetStreamOptionsDowngradeCacheForTest();
    const sharedBudgetFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Extra inputs are not permitted', param: 'stream_options.include_usage' },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
      )
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"Budget OK"}}]}\n\n', 'data: [DONE]\n\n']),
      );
    vi.stubGlobal('fetch', sharedBudgetFetch);

    const res = await createLlmClient(baseOpenAiConfig).streamChat(
      [{ role: 'user', content: 'hi' }],
    );
    expect(res).toBe('Budget OK');
    expect(sharedBudgetFetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(sharedBudgetFetch.mock.calls[0][1].body).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.parse(sharedBudgetFetch.mock.calls[1][1].body).stream_options).toBeUndefined();
    expect(JSON.parse(sharedBudgetFetch.mock.calls[2][1].body).stream_options).toBeUndefined();

    // 3) Budget exhaustion: 429 -> 429 -> affirmative 400 does NOT exceed 3 total sends, and maxRetries=0 does not resend
    resetStreamOptionsDowngradeCacheForTest();
    const exhaustedFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('rl 1', { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response('rl 2', { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response('unsupported stream_options', { status: 400 }));
    vi.stubGlobal('fetch', exhaustedFetch);

    await expect(
      createLlmClient(baseOpenAiConfig).streamChat([{ role: 'user', content: 'hi' }]),
    ).rejects.toMatchObject({ status: 400 });
    expect(exhaustedFetch).toHaveBeenCalledTimes(3);

    const zeroRetryFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('unsupported stream_options', { status: 400 }));
    vi.stubGlobal('fetch', zeroRetryFetch);
    await expect(
      createLlmClient(baseOpenAiConfig).streamChat([{ role: 'user', content: 'hi' }], {
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(zeroRetryFetch).toHaveBeenCalledTimes(1);
  });

  it('tracks provider completion strictly across OpenAI, Anthropic, and Gemini without coercing unconfirmed EOF to stop (F-005)', async () => {
    // OpenAI:
    //  1) [DONE] without explicit finish_reason -> onFinish('stop')
    //  2) finish_reason: 'length' + [DONE] -> onFinish('length')
    //  3) EOF with neither [DONE] nor finish_reason -> onFinish NOT called
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse(['data: {"choices":[{"delta":{"content":"A"}}]}\n\n', 'data: [DONE]\n\n']),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"B"},"finish_reason":"length"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"C"},"finish_reason":null}]}\n\n',
          ]),
        ),
    );

    const oaiFinish1: LlmFinishReason[] = [];
    await openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: '1' }], {
      onFinish: (r) => oaiFinish1.push(r),
    });
    expect(oaiFinish1).toEqual(['stop']);

    const oaiFinish2: LlmFinishReason[] = [];
    await openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: '2' }], {
      onFinish: (r) => oaiFinish2.push(r),
    });
    expect(oaiFinish2).toEqual(['length']);

    const oaiFinish3: LlmFinishReason[] = [];
    await openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: '3' }], {
      onFinish: (r) => oaiFinish3.push(r),
    });
    expect(oaiFinish3).toEqual([]);

    // Anthropic:
    //  1) message_stop without stop_reason -> onFinish('stop')
    //  2) message_delta(max_tokens) + message_stop -> onFinish('length')
    //  3) EOF without message_stop and without terminal stop_reason -> onFinish NOT called
    const antCfg: ProviderConfig = {
      id: 'anthropic',
      name: 'Claude',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant',
      model: 'claude-3-5-sonnet-latest',
      stripOriginHeader: false,
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"A"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"B"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"C"}}\n\n',
          ]),
        ),
    );

    const antFinish1: LlmFinishReason[] = [];
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '1' }], {
      onFinish: (r) => antFinish1.push(r),
    });
    expect(antFinish1).toEqual(['stop']);

    const antFinish2: LlmFinishReason[] = [];
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '2' }], {
      onFinish: (r) => antFinish2.push(r),
    });
    expect(antFinish2).toEqual(['length']);

    const antFinish3: LlmFinishReason[] = [];
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '3' }], {
      onFinish: (r) => antFinish3.push(r),
    });
    expect(antFinish3).toEqual([]);

    // Gemini:
    //  1) explicit MAX_TOKENS -> onFinish('length')
    //  2) EOF with FINISH_REASON_UNSPECIFIED / missing finishReason -> onFinish NOT called
    const gemCfg: ProviderConfig = {
      id: 'gemini',
      name: 'Gemini',
      type: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'g-key',
      model: 'gemini-2.5-flash',
      stripOriginHeader: false,
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Cut off"}]},"finishReason":"MAX_TOKENS"}]}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Partial"}]},"finishReason":"FINISH_REASON_UNSPECIFIED"}]}\n\n',
          ]),
        ),
    );

    const gemFinish1: LlmFinishReason[] = [];
    await geminiAdapter.streamChat(gemCfg, [{ role: 'user', content: '1' }], {
      onFinish: (r) => gemFinish1.push(r),
    });
    expect(gemFinish1).toEqual(['length']);

    const gemFinish2: LlmFinishReason[] = [];
    await geminiAdapter.streamChat(gemCfg, [{ role: 'user', content: '2' }], {
      onFinish: (r) => gemFinish2.push(r),
    });
    expect(gemFinish2).toEqual([]);
  });

  it('enforces strict field attribution in isStreamOptionsUnsupported400 and refuses unrelated/cross-clause 400 resends (F-004)', async () => {
    // 1) Non-stream_options structured param, FastAPI loc, cross-clause free text, and split JSON key/message MUST NOT resend
    const noResendBodies = [
      JSON.stringify({
        error: {
          param: 'temperature',
          message: 'unsupported parameter; note stream_options is ok',
        },
      }),
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'messages'],
            type: 'value_error',
            msg: 'invalid; stream_options ignored',
          },
        ],
      }),
      'Invalid API schema for messages. Docs mention stream_options.',
      JSON.stringify({
        error: {
          code: 'invalid',
          message: 'Docs mention stream_options.',
        },
      }),
    ];

    const noResendFetch = vi.fn();
    for (const body of noResendBodies) {
      noResendFetch.mockResolvedValueOnce(new Response(body, { status: 400 }));
    }
    noResendFetch.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Still includes stream_options"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal('fetch', noResendFetch);

    for (let i = 0; i < noResendBodies.length; i += 1) {
      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {}),
      ).rejects.toMatchObject({ status: 400 });
    }
    const probeAfter = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {},
    );
    expect(probeAfter).toBe('Still includes stream_options');
    expect(noResendFetch).toHaveBeenCalledTimes(noResendBodies.length + 1);
    expect(
      JSON.parse(String(noResendFetch.mock.calls[noResendBodies.length][1].body)).stream_options,
    ).toEqual({ include_usage: true });

    // 2) Genuine rejections (plain-text clause, OpenAI error.param, FastAPI detail[].loc) DO downgrade and succeed
    const genuineBodies = [
      'Unrecognized request argument supplied: stream_options',
      JSON.stringify({ error: { param: 'stream_options', message: 'Unsupported parameter' } }),
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'stream_options'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
    ];

    for (const [idx, body] of genuineBodies.entries()) {
      resetStreamOptionsDowngradeCacheForTest();
      const genuineFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            `data: {"choices":[{"delta":{"content":"Downgraded ${idx}"}}]}\n\n`,
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', genuineFetch);

      const text = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(text).toBe(`Downgraded ${idx}`);
      expect(genuineFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(genuineFetch.mock.calls[0][1].body)).stream_options).toEqual({
        include_usage: true,
      });
      expect(
        JSON.parse(String(genuineFetch.mock.calls[1][1].body)).stream_options,
      ).toBeUndefined();
    }
  });

  it('refuses same-clause unrelated 400s mentioning stream_options/include_usage without resending or poisoning endpoint cache, while matching genuine direct rejections (F-004)', async () => {
    const sameClauseFalsePositives = [
      'Invalid temperature when stream_options is enabled',
      'Unsupported value for max_tokens with stream_options',
      'Unexpected model error while processing include_usage',
    ];

    for (const errText of sameClauseFalsePositives) {
      resetStreamOptionsDowngradeCacheForTest();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(errText, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Still enabled"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {}),
      ).rejects.toMatchObject({ status: 400 });
      // Strictly 1 fetch: NO fallback resend!
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Subsequent request to the exact same (baseUrl, model) preserves stream_options
      const ok = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(ok).toBe('Still enabled');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).stream_options).toEqual({
        include_usage: true,
      });
    }

    // Genuine direct attribution phrases continue to trigger fallback cleanly
    const genuineDirectPhrases = [
      "Unknown parameter: 'stream_options'",
      'Unsupported parameter: stream_options.include_usage',
      'stream_options is not supported by this model',
      'include_usage parameter is unsupported',
    ];
    for (const phrase of genuineDirectPhrases) {
      resetStreamOptionsDowngradeCacheForTest();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(phrase, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', fetchMock);

      const text = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(text).toBe('Recovered');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).stream_options).toBeUndefined();
    }
  });

  it('omits temperature and uses max_completion_tokens for dated gpt-5-2025-08-07 while keeping temperature for gpt-5-chat-latest (F-010)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Reasoning OK"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Chat OK"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    const reasoningRes = await openAiCompatibleAdapter.streamChat(
      { ...baseOpenAiConfig, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-2025-08-07' },
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.3, maxTokens: 512 },
    );
    expect(reasoningRes).toBe('Reasoning OK');
    const reasoningBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(reasoningBody.temperature).toBeUndefined();
    expect(reasoningBody.max_completion_tokens).toBe(512);
    expect(reasoningBody.max_tokens).toBeUndefined();

    const chatRes = await openAiCompatibleAdapter.streamChat(
      { ...baseOpenAiConfig, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-chat-latest' },
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.3, maxTokens: 512 },
    );
    expect(chatRes).toBe('Chat OK');
    const chatBody = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(chatBody.temperature).toBe(0.3);
    expect(chatBody.max_completion_tokens).toBe(512);
    expect(chatBody.max_tokens).toBeUndefined();
  });

  it('enforces exact supported FastAPI detail[].loc paths, param names, and recognized diagnostic fields only (F-003)', async () => {
    const nonMatchingBodies = [
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'metadata', 'include_usage'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'messages', 0, 'stream_options'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({
        error: {
          param: 'stream_options.foo',
          message: 'Unsupported parameter',
        },
      }),
      JSON.stringify({
        error: { message: 'Bad request' },
        echoed_request: 'unsupported parameter: stream_options',
      }),
      JSON.stringify({
        error: { message: 'Bad request' },
        input: { note: 'unknown parameter: include_usage' },
      }),
    ];

    const noResendFetch = vi.fn();
    for (const body of nonMatchingBodies) {
      noResendFetch.mockResolvedValueOnce(new Response(body, { status: 400 }));
    }
    noResendFetch.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Still includes stream_options"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal('fetch', noResendFetch);

    for (let i = 0; i < nonMatchingBodies.length; i += 1) {
      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {}),
      ).rejects.toMatchObject({ status: 400 });
    }
    const probe = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {},
    );
    expect(probe).toBe('Still includes stream_options');
    expect(noResendFetch).toHaveBeenCalledTimes(nonMatchingBodies.length + 1);
    expect(
      JSON.parse(String(noResendFetch.mock.calls[nonMatchingBodies.length][1].body)).stream_options,
    ).toEqual({ include_usage: true });

    const exactSupportedBodies = [
      JSON.stringify({
        detail: [
          {
            loc: ['stream_options'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'stream_options', 'include_usage'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({
        detail: [
          {
            loc: ['include_usage'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({
        detail: [
          {
            loc: ['body', 'include_usage'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
      JSON.stringify({ error: { param: 'INCLUDE_USAGE', message: 'Unsupported' } }),
      JSON.stringify({ error: { detail: 'unsupported parameter: stream_options' } }),
      JSON.stringify({ reason: 'unknown field include_usage' }),
    ];

    for (const [idx, body] of exactSupportedBodies.entries()) {
      resetStreamOptionsDowngradeCacheForTest();
      const okFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            `data: {"choices":[{"delta":{"content":"Supported ${idx}"}}]}\n\n`,
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', okFetch);
      const out = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(out).toBe(`Supported ${idx}`);
      expect(okFetch).toHaveBeenCalledTimes(2);
    }
  });

  it('preserves explicit abnormal/unfamiliar finish reasons across Anthropic, Gemini, and OpenAI in SSE and JSON (F-004)', async () => {
    const antCfg: ProviderConfig = {
      id: 'anthropic',
      name: 'Claude',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant',
      model: 'claude-sonnet-4-20250514',
      stripOriginHeader: false,
    };
    const gemCfg: ProviderConfig = {
      id: 'gemini',
      name: 'Gemini',
      type: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'g-key',
      model: 'gemini-2.5-flash',
      stripOriginHeader: false,
    };

    // 1) Anthropic SSE: model_context_window_exceeded, refusal, pause_turn + message_stop
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Ctx"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Ref"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Paused"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Paused JSON' }],
              stop_reason: 'pause_turn',
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Omitted stop JSON' }],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const antCtxFinish: LlmFinishReason[] = [];
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '1' }], {
      onFinish: (r) => antCtxFinish.push(r),
    });
    expect(antCtxFinish).toEqual(['length']);

    const antRefFinish: LlmFinishReason[] = [];
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '2' }], {
      onFinish: (r) => antRefFinish.push(r),
    });
    expect(antRefFinish).toEqual(['content_filter']);

    const antPauseFinish: LlmFinishReason[] = [];
    const antPauseTerminal = vi.fn();
    await anthropicAdapter.streamChat(antCfg, [{ role: 'user', content: '3' }], {
      onFinish: (r) => antPauseFinish.push(r),
      onProviderTerminalConfirmed: antPauseTerminal,
    });
    expect(antPauseFinish).toEqual(['unknown']);
    expect(antPauseTerminal).toHaveBeenCalled();

    const antPauseJsonFinish: LlmFinishReason[] = [];
    const antPauseJsonTerminal = vi.fn();
    const antPauseJson = await anthropicAdapter.chat(antCfg, [{ role: 'user', content: '4' }], {
      onFinish: (r) => antPauseJsonFinish.push(r),
      onProviderTerminalConfirmed: antPauseJsonTerminal,
    });
    expect(antPauseJson.finishReason).toBe('unknown');
    expect(antPauseJsonFinish).toEqual(['unknown']);
    expect(antPauseJsonTerminal).toHaveBeenCalledTimes(1);

    const antOmittedJson = await anthropicAdapter.chat(antCfg, [{ role: 'user', content: '5' }], {});
    expect(antOmittedJson.finishReason).toBe('stop');

    // 2) Gemini SSE & JSON: OTHER stays 'unknown' (not rewritten to 'stop') while omitted defaults to 'stop' in JSON
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Other SSE"}]},"finishReason":"OTHER"}]}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Other JSON' }] }, finishReason: 'OTHER' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Omitted JSON' }] } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const gemOtherSseFinish: LlmFinishReason[] = [];
    const gemOtherSseTerminal = vi.fn();
    await geminiAdapter.streamChat(gemCfg, [{ role: 'user', content: '1' }], {
      onFinish: (r) => gemOtherSseFinish.push(r),
      onProviderTerminalConfirmed: gemOtherSseTerminal,
    });
    expect(gemOtherSseFinish).toEqual(['unknown']);
    expect(gemOtherSseTerminal).toHaveBeenCalledTimes(1);

    const gemOtherJsonFinish: LlmFinishReason[] = [];
    const gemOtherJsonTerminal = vi.fn();
    const gemOtherJson = await geminiAdapter.chat(gemCfg, [{ role: 'user', content: '2' }], {
      onFinish: (r) => gemOtherJsonFinish.push(r),
      onProviderTerminalConfirmed: gemOtherJsonTerminal,
    });
    expect(gemOtherJson.finishReason).toBe('unknown');
    expect(gemOtherJsonFinish).toEqual(['unknown']);
    expect(gemOtherJsonTerminal).toHaveBeenCalled();

    const gemOmittedJson = await geminiAdapter.chat(gemCfg, [{ role: 'user', content: '3' }], {});
    expect(gemOmittedJson.finishReason).toBe('stop');

    // 3) OpenAI SSE & JSON: tool_calls + [DONE] preserves 'unknown'
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Tool"},"finish_reason":"tool_calls"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Tool JSON' }, finish_reason: 'tool_calls' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const oaiToolSseFinish: LlmFinishReason[] = [];
    const oaiToolSseTerminal = vi.fn();
    await openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: '1' }], {
      onFinish: (r) => oaiToolSseFinish.push(r),
      onProviderTerminalConfirmed: oaiToolSseTerminal,
    });
    expect(oaiToolSseFinish).toEqual(['unknown']);
    expect(oaiToolSseTerminal).toHaveBeenCalled();

    const oaiToolJson = await openAiCompatibleAdapter.chat(
      baseOpenAiConfig,
      [{ role: 'user', content: '2' }],
      {},
    );
    expect(oaiToolJson.finishReason).toBe('unknown');
  });

  it('never falls through to raw text on valid JSON arrays/primitives and rejects dotted/prefixed stream_options names while preserving punctuated clauses (F-003)', async () => {
    const noResendCases = [
      // Valid JSON array and primitives must never fall through to raw text matching
      '[{"input":"unsupported parameter: stream_options"}]',
      '"unsupported parameter: stream_options"',
      'null',
      '123',
      // Dotted unsupported subfields and prefixed identifiers must never match
      JSON.stringify({ error: { message: 'Unsupported parameter: stream_options.foo' } }),
      'Unsupported parameter: stream_options.foo',
      'Unsupported parameter: stream_options.include_usage.foo',
      JSON.stringify({ error: { message: "Unsupported parameter: 'stream_options.foo'" } }),
      JSON.stringify({ error: { message: 'Unsupported parameter: other.stream_options' } }),
      'other.include_usage is not supported',
    ];

    for (const body of noResendCases) {
      resetStreamOptionsDowngradeCacheForTest();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Still includes"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', fetchMock);
      const onDowngraded = vi.fn();

      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {
          onStreamOptionsDowngraded: onDowngraded,
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onDowngraded).not.toHaveBeenCalled();

      const nextText = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi again' }],
        {},
      );
      expect(nextText).toBe('Still includes');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).stream_options).toEqual({
        include_usage: true,
      });
    }

    // Legitimate sentence-ending punctuation continues to trigger fallback cleanly
    const validPunctuatedCases = [
      'Unsupported parameter: stream_options. Please omit it.',
      'Unsupported parameter: stream_options',
      JSON.stringify({ error: { message: 'Unsupported parameter: stream_options. Please omit it.' } }),
      JSON.stringify({ error: { message: 'Unsupported parameter: stream_options.include_usage.' } }),
    ];

    for (const [idx, body] of validPunctuatedCases.entries()) {
      resetStreamOptionsDowngradeCacheForTest();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 400 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            `data: {"choices":[{"delta":{"content":"Punctuated ${idx}"}}]}\n\n`,
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', fetchMock);
      const onDowngraded = vi.fn();

      const out = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        { onStreamOptionsDowngraded: onDowngraded },
      );
      expect(out).toBe(`Punctuated ${idx}`);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onDowngraded).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body)).stream_options).toBeUndefined();
    }
  });

  it('distinguishes explicit Gemini FINISH_REASON_UNSPECIFIED from omitted finishReason in buffered JSON and SSE (F-004)', async () => {
    const gemCfg: ProviderConfig = {
      id: 'gemini',
      name: 'Gemini',
      type: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'g-key',
      model: 'gemini-2.5-flash',
      stripOriginHeader: false,
    };

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: 'Unspecified chat JSON' }] },
                  finishReason: 'FINISH_REASON_UNSPECIFIED',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: 'Unspecified stream JSON' }] },
                  finishReason: 'FINISH_REASON_UNSPECIFIED',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Omitted stream JSON' }] } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"SSE unspecified"}]},"finishReason":"FINISH_REASON_UNSPECIFIED"}]}\n\n',
          ]),
        ),
    );

    const chatUnspecifiedFinish: LlmFinishReason[] = [];
    const chatRes = await geminiAdapter.chat(gemCfg, [{ role: 'user', content: '1' }], {
      onFinish: (r) => chatUnspecifiedFinish.push(r),
    });
    expect(chatRes.text).toBe('Unspecified chat JSON');
    expect(chatRes.finishReason).toBe('unknown');
    expect(chatUnspecifiedFinish).toEqual(['unknown']);

    const streamJsonUnspecifiedFinish: LlmFinishReason[] = [];
    const streamJsonRes = await geminiAdapter.streamChat(gemCfg, [{ role: 'user', content: '2' }], {
      onFinish: (r) => streamJsonUnspecifiedFinish.push(r),
    });
    expect(streamJsonRes).toBe('Unspecified stream JSON');
    expect(streamJsonUnspecifiedFinish).toEqual(['unknown']);

    const streamJsonOmittedFinish: LlmFinishReason[] = [];
    const streamJsonOmittedRes = await geminiAdapter.streamChat(
      gemCfg,
      [{ role: 'user', content: '3' }],
      { onFinish: (r) => streamJsonOmittedFinish.push(r) },
    );
    expect(streamJsonOmittedRes).toBe('Omitted stream JSON');
    expect(streamJsonOmittedFinish).toEqual(['stop']);

    const sseFinish: LlmFinishReason[] = [];
    const sseTerminal = vi.fn();
    const sseText = await geminiAdapter.streamChat(gemCfg, [{ role: 'user', content: '4' }], {
      onFinish: (r) => sseFinish.push(r),
      onProviderTerminalConfirmed: sseTerminal,
    });
    expect(sseText).toBe('SSE unspecified');
    expect(sseFinish).toEqual([]);
    expect(sseTerminal).not.toHaveBeenCalled();
  });

  it('handles HTTP 422 stream_options fallback strictly: downgrades and caches on FastAPI detail[].loc while refusing unrelated 422s and arrays (P0-5a)', async () => {
    // 1) Genuine FastAPI HTTP 422 extra_forbidden on ["body", "stream_options"] -> retries without stream_options -> caches after 2xx
    const fastApi422 = JSON.stringify({
      detail: [
        {
          type: 'extra_forbidden',
          loc: ['body', 'stream_options'],
          msg: 'Extra inputs are not permitted',
          input: { include_usage: true },
        },
      ],
    });
    const fetch422Ok = vi
      .fn()
      .mockResolvedValueOnce(new Response(fastApi422, { status: 422 }))
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Recovered 422"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Cached 422"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fetch422Ok);

    const onDowngraded = vi.fn();
    const onAccepted = vi.fn();
    const first = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      { onStreamOptionsDowngraded: onDowngraded, onResponseAccepted: onAccepted },
    );
    expect(first).toBe('Recovered 422');
    expect(onDowngraded).toHaveBeenCalledTimes(1);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(fetch422Ok).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch422Ok.mock.calls[0][1].body)).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.parse(String(fetch422Ok.mock.calls[1][1].body)).stream_options).toBeUndefined();

    // Subsequent call reuses cached downgrade without sending stream_options
    const second = await openAiCompatibleAdapter.streamChat(
      { ...baseOpenAiConfig, baseUrl: 'http://127.0.0.1:8000/v1' },
      [{ role: 'user', content: 'hi again' }],
      {},
    );
    expect(second).toBe('Cached 422');
    expect(fetch422Ok).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetch422Ok.mock.calls[2][1].body)).stream_options).toBeUndefined();

    // 2) Unrelated HTTP 422 (temperature, non-object JSON array, dotted subfield) MUST NOT resend or poison cache
    const noResend422Bodies = [
      JSON.stringify({
        detail: [
          {
            type: 'value_error',
            loc: ['body', 'temperature'],
            msg: 'Input should be less than or equal to 2',
          },
        ],
      }),
      JSON.stringify([
        {
          loc: ['body', 'stream_options'],
          type: 'extra_forbidden',
          msg: 'Extra inputs are not permitted',
        },
      ]),
      JSON.stringify({
        error: {
          param: 'stream_options.foo',
          message: 'Unsupported parameter',
        },
      }),
      JSON.stringify({
        error: {
          message: 'Unsupported parameter: other.stream_options',
        },
      }),
    ];

    for (const body of noResend422Bodies) {
      resetStreamOptionsDowngradeCacheForTest();
      const noResendFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 422 }))
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Still has options"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        );
      vi.stubGlobal('fetch', noResendFetch);
      const downgradedSpy = vi.fn();

      await expect(
        openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {
          onStreamOptionsDowngraded: downgradedSpy,
        }),
      ).rejects.toMatchObject({ status: 422 });
      expect(noResendFetch).toHaveBeenCalledTimes(1);
      expect(downgradedSpy).not.toHaveBeenCalled();

      const next = await openAiCompatibleAdapter.streamChat(
        baseOpenAiConfig,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(next).toBe('Still has options');
      expect(noResendFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(noResendFetch.mock.calls[1][1].body)).stream_options).toEqual({
        include_usage: true,
      });
    }

    // 3) HTTP 422 -> 422 fallback failure does NOT cache downgrade, and budget exhaustion / maxRetries: 0 stops cleanly
    resetStreamOptionsDowngradeCacheForTest();
    const fail422Fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(fastApi422, { status: 422 }))
      .mockResolvedValueOnce(new Response('still invalid', { status: 422 }))
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Uncached"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fail422Fetch);

    await expect(
      openAiCompatibleAdapter.streamChat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {}),
    ).rejects.toMatchObject({ status: 422 });
    const afterFailed422 = await openAiCompatibleAdapter.streamChat(
      baseOpenAiConfig,
      [{ role: 'user', content: 'hi' }],
      {},
    );
    expect(afterFailed422).toBe('Uncached');
    expect(fail422Fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fail422Fetch.mock.calls[2][1].body)).stream_options).toEqual({
      include_usage: true,
    });

    resetStreamOptionsDowngradeCacheForTest();
    const zeroRetry422Fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(fastApi422, { status: 422 }));
    vi.stubGlobal('fetch', zeroRetry422Fetch);

    await expect(
      createLlmClient(baseOpenAiConfig).streamChat([{ role: 'user', content: 'hi' }], {
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(zeroRetry422Fetch).toHaveBeenCalledTimes(1);
  });

  it('throws structured LlmError without raw SyntaxError on malformed/truncated HTTP 200 JSON in parseJsonChatResponse and listModels (P0-5a)', async () => {
    const malformedBodies = [
      '{"choices":[{"message":{"content":"truncated',
      '<html><body>502 Bad Gateway</body></html>',
      '[{"choices":[]}]',
    ];

    for (const body of malformedBodies) {
      // 1) chat() JSON response -> LlmError('NETWORK_ERROR'), never SyntaxError
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
        ),
      );
      let caughtChat: unknown;
      try {
        await openAiCompatibleAdapter.chat(baseOpenAiConfig, [{ role: 'user', content: 'hi' }], {});
      } catch (err) {
        caughtChat = err;
      }
      expect(caughtChat).toBeInstanceOf(LlmError);
      expect(caughtChat).not.toBeInstanceOf(SyntaxError);
      expect((caughtChat as LlmError).code).toBe('NETWORK_ERROR');

      // 2) streamChat() application/json fallback -> LlmError('NETWORK_ERROR'), never SyntaxError
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
        ),
      );
      let caughtStreamJson: unknown;
      try {
        await openAiCompatibleAdapter.streamChat(
          baseOpenAiConfig,
          [{ role: 'user', content: 'hi' }],
          {},
        );
      } catch (err) {
        caughtStreamJson = err;
      }
      expect(caughtStreamJson).toBeInstanceOf(LlmError);
      expect(caughtStreamJson).not.toBeInstanceOf(SyntaxError);
      expect((caughtStreamJson as LlmError).code).toBe('NETWORK_ERROR');
    }

    // 3) createLlmClient().complete() preserves partialUsage & unknownOutcome: true without auto-retrying
    const clientFetch = vi.fn().mockResolvedValueOnce(
      new Response('{"choices":[{"message":{"content":"cut off', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', clientFetch);

    let caughtClient: unknown;
    try {
      await createLlmClient(baseOpenAiConfig).complete([{ role: 'user', content: 'Translate this.' }]);
    } catch (err) {
      caughtClient = err;
    }
    expect(clientFetch).toHaveBeenCalledTimes(1);
    expect(caughtClient).toBeInstanceOf(LlmError);
    expect((caughtClient as LlmError).code).toBe('NETWORK_ERROR');
    expect((caughtClient as LlmError).unknownOutcome).toBe(true);
    expect((caughtClient as LlmError).partialUsage?.unknownOutcome).toBe(true);
    expect((caughtClient as LlmError).partialUsage?.promptTokens).toBeGreaterThan(0);

    // 4) listModels() with malformed/HTML 200 JSON throws structured LlmError cleanly without SyntaxError
    for (const badModelsBody of ['{"data":[{"id":"sol6.2"', '<html>login</html>']) {
      const listFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(badModelsBody, { status: 200 }))
        .mockResolvedValueOnce(new Response(badModelsBody, { status: 200 }));
      vi.stubGlobal('fetch', listFetch);

      let caughtAdapterList: unknown;
      try {
        await openAiCompatibleAdapter.listModels(baseOpenAiConfig);
      } catch (err) {
        caughtAdapterList = err;
      }
      expect(caughtAdapterList).toBeInstanceOf(LlmError);
      expect(caughtAdapterList).not.toBeInstanceOf(SyntaxError);
      expect((caughtAdapterList as LlmError).code).toBe('PROVIDER_ERROR');

      let caughtClientList: unknown;
      try {
        await createLlmClient(baseOpenAiConfig).listModels();
      } catch (err) {
        caughtClientList = err;
      }
      expect(caughtClientList).toBeInstanceOf(LlmError);
      expect(caughtClientList).not.toBeInstanceOf(SyntaxError);
      expect((caughtClientList as LlmError).code).toBe('PROVIDER_ERROR');
      expect(listFetch).toHaveBeenCalledTimes(2);
    }
  });

  it('preserves literal <think> tags for non-thinking models (gpt-4o-mini) while routing <think> into onThinking for reasoning models (deepseek-r1, qwq) (P0-5a)', async () => {
    const gpt4oMiniCfg: ProviderConfig = {
      ...baseOpenAiConfig,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      stripOriginHeader: false,
    };
    const deepseekR1Cfg: ProviderConfig = {
      ...baseOpenAiConfig,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-r1',
      stripOriginHeader: false,
    };
    const qwqCfg: ProviderConfig = {
      ...baseOpenAiConfig,
      baseUrl: 'https://api.example.com/v1',
      model: 'qwq-32b',
      stripOriginHeader: false,
    };

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        // 1) gpt-4o-mini streaming SSE with split <think> tags
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Use <thi"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"nk>example</thi"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"nk> tags."},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        // 2) gpt-4o-mini JSON chat() with <think> tags
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Literal <think>example</think> prose.' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 3) gpt-4o-mini streamChat() receiving application/json fallback
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Fallback <think>example</think>.' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 4) deepseek-r1 streaming SSE with split <think> tags
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"nk>hidden step</thi"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"nk>Visible reply"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        )
        // 5) qwq-32b JSON chat() with <think> tags
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '<think>qwq thought</think>QwQ answer' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const nonThinkingDeltas: string[] = [];
    const nonThinkingSpy = vi.fn();
    const sseRes = await openAiCompatibleAdapter.streamChat(
      gpt4oMiniCfg,
      [{ role: 'user', content: 'translate' }],
      {
        onDelta: (d) => nonThinkingDeltas.push(d),
        onThinking: nonThinkingSpy,
      },
    );
    expect(sseRes).toBe('Use <think>example</think> tags.');
    expect(nonThinkingDeltas.join('')).toBe('Use <think>example</think> tags.');
    expect(nonThinkingSpy).not.toHaveBeenCalled();

    const jsonThinkingSpy = vi.fn();
    const jsonRes = await openAiCompatibleAdapter.chat(
      gpt4oMiniCfg,
      [{ role: 'user', content: 'translate' }],
      { onThinking: jsonThinkingSpy },
    );
    expect(jsonRes.text).toBe('Literal <think>example</think> prose.');
    expect(jsonRes.thinking).toBeUndefined();
    expect(jsonThinkingSpy).not.toHaveBeenCalled();

    const jsonFallbackThinkingSpy = vi.fn();
    const jsonFallbackText = await openAiCompatibleAdapter.streamChat(
      gpt4oMiniCfg,
      [{ role: 'user', content: 'translate' }],
      { onThinking: jsonFallbackThinkingSpy },
    );
    expect(jsonFallbackText).toBe('Fallback <think>example</think>.');
    expect(jsonFallbackThinkingSpy).not.toHaveBeenCalled();

    const r1ThinkingChunks: string[] = [];
    const r1Deltas: string[] = [];
    const r1Text = await openAiCompatibleAdapter.streamChat(
      deepseekR1Cfg,
      [{ role: 'user', content: 'reason' }],
      {
        onDelta: (d) => r1Deltas.push(d),
        onThinking: (t) => r1ThinkingChunks.push(t),
      },
    );
    expect(r1Text).toBe('Visible reply');
    expect(r1Deltas.join('')).toBe('Visible reply');
    expect(r1ThinkingChunks.join('')).toBe('hidden step');

    const qwqThinkingChunks: string[] = [];
    const qwqRes = await openAiCompatibleAdapter.chat(
      qwqCfg,
      [{ role: 'user', content: 'reason' }],
      { onThinking: (t) => qwqThinkingChunks.push(t) },
    );
    expect(qwqRes.text).toBe('QwQ answer');
    expect(qwqRes.thinking).toBe('qwq thought');
    expect(qwqThinkingChunks.join('')).toBe('qwq thought');
  });
});
