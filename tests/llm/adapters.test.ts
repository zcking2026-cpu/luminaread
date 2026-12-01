import { describe, it, expect, vi, afterEach } from 'vitest';
import { openAiCompatibleAdapter } from '../../src/llm/adapters/openai-compatible';
import { geminiAdapter } from '../../src/llm/adapters/gemini';
import { anthropicAdapter } from '../../src/llm/adapters/anthropic';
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

describe('LLM adapters', () => {
  afterEach(() => {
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
    expect(fetchMock.mock.calls[0][0]).toContain('gemini-2.5-flash:streamGenerateContent?alt=sse');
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
});
