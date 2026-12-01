import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { attachStreamPort } from '../../src/background/stream-handler';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';
import { listSentences } from '../../src/storage/sentence-repo';
import { listWords } from '../../src/storage/word-repo';
import type { StreamEvent } from '../../src/shared/types/messages';

function createMockPort() {
  const messageListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const posted: StreamEvent[] = [];

  const port = {
    name: 'luminaread-stream',
    postMessage: vi.fn((msg: StreamEvent) => posted.push(msg)),
    onMessage: { addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
    disconnect: vi.fn(),
  };

  return {
    port: port as unknown as chrome.runtime.Port,
    posted,
    emitMessage: (msg: unknown) => messageListeners.forEach((fn) => fn(msg)),
    emitDisconnect: () => disconnectListeners.forEach((fn) => fn()),
  };
}

describe('background stream-handler', () => {
  beforeEach(async () => {
    await resetDbForTest();
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });
  });

  it('streams prose deltas, auto-saves structured word sense, and emits DONE', async () => {
    const encoder = new TextEncoder();
    const payload = `### 语境释义\n温和的克制。\n${META_DELIMITER}\n{"lemma":"restraint","displayWord":"restraint","inflections":["restraint"],"contextMeaning":"克制；节制","nuanceNote":"强调主动收束","otherSenses":["约束"],"distractors":[{"meaning":"压抑","distinctionNote":"偏消极"},{"meaning":"怯懦","distinctionNote":"语义偏差"},{"meaning":"犹豫","distinctionNote":"侧重不决"}]}`;

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'restraint',
      sentence: 'Its strength lies in its restraint.',
      paragraph: 'Its strength lies in its restraint.',
      sourceUrl: 'https://example.com/essay',
      sourceTitle: 'Essay',
      autoSave: true,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const doneEvent = mock.posted.find((e) => e.type === 'DONE');
    expect(doneEvent?.type).toBe('DONE');
    if (doneEvent?.type === 'DONE') {
      expect(doneEvent.payload.fullProse).toContain('温和的克制');
      expect(doneEvent.payload.savedWord?.lemma).toBe('restraint');
    }
    expect(await listWords()).toHaveLength(1);
  });

  it('aborts in-flight LLM fetch immediately when port disconnects mid-stream', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      }),
    );

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'restraint',
      sentence: 'Its strength lies in its restraint.',
      paragraph: 'Its strength lies in its restraint.',
      sourceUrl: 'https://example.com/essay',
      sourceTitle: 'Essay',
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    mock.emitDisconnect();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('supports abortable TRANSLATE_BATCH over stream port', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      }),
    );

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Hello world'],
      pageTitle: 'Page',
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    mock.emitDisconnect();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('streams QUICK_TRANSLATE via fastTranslationProvider without saving to words or sentences even when autoSaveLookups is true', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({
            luminaread_settings_v1: {
              autoSaveLookups: true,
              fastTranslationProvider: {
                id: 'fast',
                name: 'Fast',
                type: 'openai-compatible',
                baseUrl: 'http://127.0.0.1:7777/v1',
                apiKey: '',
                model: 'fast-model',
                stripOriginHeader: true,
              },
            },
          }),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '微妙的' } }] })}\n\n`),
        );
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '克制' } }] })}\n\n`),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'subtle restraint',
      paragraph: 'Its strength lies in its subtle restraint.',
      sourceTitle: 'Essay',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:7777/v1/chat/completions');
    const deltas = mock.posted.filter((e) => e.type === 'DELTA');
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas[deltas.length - 1]).toEqual({ type: 'DELTA', prose: '微妙的克制' });

    const doneEvent = mock.posted.find((e) => e.type === 'DONE');
    expect(doneEvent).toEqual({
      type: 'DONE',
      payload: { fullProse: '微妙的克制' },
    });

    expect(await listWords()).toHaveLength(0);
    expect(await listSentences()).toHaveLength(0);
  });

  it('falls back to primaryProvider for QUICK_TRANSLATE when fastTranslationProvider is null', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '克制' } }] })}\n\n`),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'restraint',
      paragraph: 'Its strength lies in its restraint.',
      sourceTitle: 'Essay',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:3425/v1/chat/completions');
    expect(await listWords()).toHaveLength(0);
    expect(await listSentences()).toHaveLength(0);
  });
});
