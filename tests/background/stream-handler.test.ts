import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { attachStreamPort } from '../../src/background/stream-handler';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';
import { listSentences } from '../../src/storage/sentence-repo';
import { listWords } from '../../src/storage/word-repo';
import {
  getCachedTranslations,
  putCachedTranslations,
} from '../../src/storage/translation-cache-repo';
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

  it('remaps partial-hit IndexedDB cache indices accurately and streams only missing paragraphs', async () => {
    // Pre-cache indices 0, 2, 5 for default model (codex/gpt-6.2-sol)
    await putCachedTranslations('codex/gpt-6.2-sol', [
      { sourceText: 'Para 0', translation: '缓存段0' },
      { sourceText: 'Para 2', translation: '缓存段2' },
      { sourceText: 'Para 5', translation: '缓存段5' },
    ]);

    const encoder = new TextEncoder();
    const sseChunks = [
      '<<<P1>>>\n译文1部分',
      '\n<<<P2>>>\n译文3',
      '\n<<<P3>>>\n译文4完成',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`),
          );
        }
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
      kind: 'TRANSLATE_BATCH',
      texts: ['Para 0', 'Para 1', 'Para 2', 'Para 3', 'Para 4', 'Para 5'],
      pageTitle: 'Test Page',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    // Only missing paragraphs (1, 3, 4) should be sent as <<<P1>>>..<<<P3>>>
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const userPrompt: string = reqBody.messages[1].content;
    expect(userPrompt).toContain('<<<P1>>>\nPara 1');
    expect(userPrompt).toContain('<<<P2>>>\nPara 3');
    expect(userPrompt).toContain('<<<P3>>>\nPara 4');
    expect(userPrompt).not.toContain('Para 0');
    expect(userPrompt).not.toContain('Para 2');
    expect(userPrompt).not.toContain('Para 5');

    const progress = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> => e.type === 'BATCH_PROGRESS',
    );
    // Cached items 0, 2, 5 emit done: true immediately
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 0, text: '缓存段0', done: true });
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 2, text: '缓存段2', done: true });
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 5, text: '缓存段5', done: true });

    // Streamed partial & completed events remap back to original indices 1, 3, 4
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 1, text: '译文1部分', done: false });
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 1, text: '译文1部分', done: true });
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 3, text: '译文3', done: true });
    expect(progress).toContainEqual({ type: 'BATCH_PROGRESS', index: 4, text: '译文4完成', done: true });

    const doneEvent = mock.posted.find((e) => e.type === 'DONE');
    expect(doneEvent?.type).toBe('DONE');
    if (doneEvent?.type === 'DONE') {
      expect(doneEvent.payload.translations).toEqual([
        '缓存段0',
        '译文1部分',
        '缓存段2',
        '译文3',
        '译文4完成',
        '缓存段5',
      ]);
    }

    // Newly translated 1, 3, 4 are persisted to IndexedDB cache
    const cachedAfter = await getCachedTranslations('codex/gpt-6.2-sol', [
      'Para 1',
      'Para 3',
      'Para 4',
    ]);
    expect(cachedAfter).toEqual({
      0: '译文1部分',
      1: '译文3',
      2: '译文4完成',
    });
  });

  it('serves 100%-cached TRANSLATE_BATCH immediately with zero LLM calls', async () => {
    await putCachedTranslations('codex/gpt-6.2-sol', [
      { sourceText: 'Cached A', translation: '甲' },
      { sourceText: 'Cached B', translation: '乙' },
    ]);

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached A', 'Cached B'],
      pageTitle: 'Cached Page',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.posted).toEqual([
      { type: 'BATCH_PROGRESS', index: 0, text: '甲', done: true },
      { type: 'BATCH_PROGRESS', index: 1, text: '乙', done: true },
      { type: 'DONE', payload: { fullProse: '', translations: ['甲', '乙'] } },
    ]);
  });

  it('aborts TRANSLATE_BATCH mid-stream without emitting post-disconnect error', async () => {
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
      texts: ['Uncached paragraph'],
      pageTitle: 'Page',
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });

    mock.emitDisconnect();
    await new Promise((r) => setTimeout(r, 20));
    expect(capturedSignal?.aborted).toBe(true);
    expect(mock.posted.some((e) => e.type === 'ERROR')).toBe(false);
  });
});
