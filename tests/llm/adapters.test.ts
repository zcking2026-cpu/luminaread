import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  openAiCompatibleAdapter,
  resetStreamOptionsDowngradeCacheForTest,
} from '../../src/llm/adapters/openai-compatible';
import { geminiAdapter } from '../../src/llm/adapters/gemini';
import { anthropicAdapter } from '../../src/llm/adapters/anthropic';
import type { RawUsage } from '../../src/llm/types';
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
      // Call 1: 400 -> 400
      .mockResolvedValueOnce(new Response('bad 1', { status: 400 }))
      .mockResolvedValueOnce(new Response('bad 2', { status: 400 }))
      // Call 2: still sends stream_options -> 400 -> 429
      .mockResolvedValueOnce(new Response('bad 3', { status: 400 }))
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
});
