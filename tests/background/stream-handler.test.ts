import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { attachStreamPort } from '../../src/background/stream-handler';
import { handleRuntimeMessage } from '../../src/background/router';
import * as llmClientModule from '../../src/llm/client';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';
import { listSentences } from '../../src/storage/sentence-repo';
import { listWords } from '../../src/storage/word-repo';
import * as wordRepo from '../../src/storage/word-repo';
import * as pageStateRepo from '../../src/storage/page-state-repo';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
  getPageTranslationState,
  getTranslationCacheCount,
} from '../../src/storage/page-state-repo';
import * as usageRepo from '../../src/storage/usage-repo';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { makeCacheKey } from '../../src/storage/translation-cache-repo';
import type { StreamEvent } from '../../src/shared/types/messages';

function createMockPort(sender?: chrome.runtime.MessageSender) {
  const messageListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const posted: StreamEvent[] = [];

  const port = {
    name: 'luminaread-stream',
    sender,
    postMessage: vi.fn((msg: StreamEvent) => {
      posted.push(msg);
    }),
    onMessage: { addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
    disconnect: vi.fn(),
  };

  return {
    port: port as unknown as chrome.runtime.Port,
    rawPostMessage: port.postMessage,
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
    expect(doneEvent).toMatchObject({
      type: 'DONE',
      payload: {
        fullProse: '微妙的克制',
        usagePersisted: true,
      },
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
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const snap = await getCacheEpochSnapshot('https://example.com/partial');
    await commitBatchTranslationsAtomic({
      pageUrl: 'https://example.com/partial',
      pageTitle: 'Test Page',
      provider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Para 0', translation: '缓存段0' },
        { sourceText: 'Para 2', translation: '缓存段2' },
        { sourceText: 'Para 5', translation: '缓存段5' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });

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
      pageUrl: 'https://example.com/partial',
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
      expect(doneEvent.payload.usagePersisted).toBe(true);
    }

    // Newly translated 1, 3, 4 are persisted to IndexedDB cache under active provider
    const cachedAfter = await getPageScopedCachedTranslations({
      pageUrl: 'https://example.com/partial',
      provider,
      texts: ['Para 1', 'Para 3', 'Para 4'],
      restrictToPageKeys: true,
    });
    expect(cachedAfter.translations).toEqual({
      0: '译文1部分',
      1: '译文3',
      2: '译文4完成',
    });
  });

  it('serves 100%-cached TRANSLATE_BATCH immediately with zero LLM calls', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const snap = await getCacheEpochSnapshot('https://example.com/cached');
    await commitBatchTranslationsAtomic({
      pageUrl: 'https://example.com/cached',
      pageTitle: 'Cached Page',
      provider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Cached A', translation: '甲' },
        { sourceText: 'Cached B', translation: '乙' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached A', 'Cached B'],
      pageTitle: 'Cached Page',
      pageUrl: 'https://example.com/cached',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.posted[0]).toEqual({ type: 'BATCH_PROGRESS', index: 0, text: '甲', done: true });
    expect(mock.posted[1]).toEqual({ type: 'BATCH_PROGRESS', index: 1, text: '乙', done: true });
    expect(mock.posted[2]).toMatchObject({
      type: 'DONE',
      payload: {
        fullProse: '',
        translations: ['甲', '乙'],
        usagePersisted: true,
        usage: { totalTokens: 0, cacheHitCount: 2 },
      },
    });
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

  it('enforces 0 LLM calls on cacheOnly: true for mixed-hit page and returns empty on providerFingerprint mismatch', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const pageUrl = 'https://example.com/mixed-restore';
    const snap = await getCacheEpochSnapshot(pageUrl);
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Mixed Page',
      provider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Cached 1', translation: '命中1' },
        { sourceText: 'Cached 3', translation: '命中3' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');

    try {
      // Empty batch must return immediately without loading settings or constructing LLM client
      const mockEmpty = createMockPort();
      attachStreamPort(mockEmpty.port);
      mockEmpty.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: [],
        pageTitle: 'Empty Page',
      });
      await vi.waitFor(() => {
        expect(mockEmpty.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      expect(createClientSpy).not.toHaveBeenCalled();

      const mock1 = createMockPort();
      attachStreamPort(mock1.port);

      mock1.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Cached 1', 'Uncached 2', 'Cached 3'],
        pageTitle: 'Mixed Page',
        pageUrl,
        cacheOnly: true,
      });

      await vi.waitFor(() => {
        expect(mock1.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();
      expect(mock1.posted).toContainEqual({
        type: 'BATCH_PROGRESS',
        index: 0,
        text: '命中1',
        done: true,
      });
      expect(mock1.posted).toContainEqual({
        type: 'BATCH_PROGRESS',
        index: 2,
        text: '命中3',
        done: true,
      });
      expect(mock1.posted.some((e) => e.type === 'BATCH_PROGRESS' && e.index === 1)).toBe(false);

      const done1 = mock1.posted.find((e) => e.type === 'DONE');
      expect(done1).toMatchObject({
        type: 'DONE',
        payload: {
          fullProse: '',
          translations: ['命中1', '', '命中3'],
          usagePersisted: true,
          usage: {
            totalTokens: 0,
            cacheHitCount: 2,
          },
        },
      });
      if (done1?.type === 'DONE') {
        expect(done1.payload.usage?.savedEstimatedTokens).toBeGreaterThan(0);
      }

      // Same model ID on different baseUrl -> providerFingerprint mismatch -> returns empty with 0 client/fetch calls
      vi.stubGlobal('chrome', {
        storage: {
          local: {
            get: vi.fn().mockResolvedValue({
              luminaread_settings_v1: {
                primaryProvider: {
                  ...provider,
                  baseUrl: 'http://127.0.0.1:9999/v1',
                },
              },
            }),
            set: vi.fn().mockResolvedValue(undefined),
          },
        },
      });

      const mock2 = createMockPort();
      attachStreamPort(mock2.port);
      mock2.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Cached 1', 'Uncached 2', 'Cached 3'],
        pageTitle: 'Mixed Page',
        pageUrl,
        cacheOnly: true,
      });

      await vi.waitFor(() => {
        expect(mock2.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();
      const done2 = mock2.posted.find((e) => e.type === 'DONE');
      expect(done2).toEqual({
        type: 'DONE',
        payload: {
          fullProse: '',
          translations: ['', '', ''],
        },
      });
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('commits both hitKeys and newEntries atomically on mixed batch and isolates bypassCache overrides', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const fp = makeProviderFingerprint(provider);
    const pageA = 'https://example.com/page-a';
    const pageB = 'https://example.com/page-b';

    const snapA = await getCacheEpochSnapshot(pageA);
    await commitBatchTranslationsAtomic({
      pageUrl: pageA,
      pageTitle: 'Page A',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Shared block', translation: '共享旧译文' }],
      bypassCache: false,
      startGlobalClearVersion: snapA.startGlobalClearVersion,
      startNextEpoch: snapA.startNextEpoch,
      startPageEpoch: snapA.startPageEpoch,
    });

    const encoder = new TextEncoder();
    const makeStream = (chunks: string[]) =>
      new ReadableStream({
        start(controller) {
          for (const c of chunks) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`,
              ),
            );
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(makeStream(['<<<P1>>>\nB专属新段落']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(makeStream(['<<<P1>>>\nB强制重译共享\n<<<P2>>>\nB强制重译新段']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    // Mixed batch on Page B: hits 'Shared block' from A, translates 'Unique B'
    const mockB1 = createMockPort();
    attachStreamPort(mockB1.port);
    mockB1.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Shared block', 'Unique B'],
      pageTitle: 'Page B',
      pageUrl: pageB,
    });

    await vi.waitFor(() => {
      expect(mockB1.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const stateB1 = await getPageTranslationState(pageB, provider);
    expect(stateB1?.cachedKeys).toContain(makeCacheKey(fp, 'Shared block'));
    expect(stateB1?.cachedKeys).toContain(makeCacheKey(fp, 'Unique B'));

    // Forced retranslation on Page B writes shared override without mutating Page A
    const mockB2 = createMockPort();
    attachStreamPort(mockB2.port);
    mockB2.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Shared block', 'Unique B'],
      pageTitle: 'Page B',
      pageUrl: pageB,
      bypassCache: true,
    });

    await vi.waitFor(() => {
      expect(mockB2.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const reopenA = await getPageScopedCachedTranslations({
      pageUrl: pageA,
      provider,
      texts: ['Shared block'],
      restrictToPageKeys: true,
    });
    expect(reopenA.translations).toEqual({ 0: '共享旧译文' });

    const reopenB = await getPageScopedCachedTranslations({
      pageUrl: pageB,
      provider,
      texts: ['Shared block', 'Unique B'],
      restrictToPageKeys: true,
    });
    expect(reopenB.translations).toEqual({
      0: 'B强制重译共享',
      1: 'B强制重译新段',
    });
  });

  it('awaits persistUsage BEFORE emitting DONE and emits usagePersisted: false on write failure', async () => {
    const encoder = new TextEncoder();
    const makeStream = () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: '快速译文' } }] })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((resolve) =>
            resolve(
              new Response(makeStream(), {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
              }),
            ),
          ),
      ),
    );

    const origImpl = usageRepo.recordUsageEvent;
    const recordSpy = vi.spyOn(usageRepo, 'recordUsageEvent');
    let recordResolvedBeforeDone = false;
    try {
      recordSpy.mockImplementation(async (...args) => {
        const res = await origImpl(...args);
        recordResolvedBeforeDone = true;
        return res;
      });

      const mock = createMockPort();
      let seenPersistedInDoneCallback = false;
      let usageReadInsideDonePromise: ReturnType<typeof handleRuntimeMessage> | null = null;
      mock.rawPostMessage.mockImplementation((ev: StreamEvent) => {
        mock.posted.push(ev);
        if (ev.type === 'DONE') {
          seenPersistedInDoneCallback = recordResolvedBeforeDone;
          usageReadInsideDonePromise = handleRuntimeMessage({
            type: 'GET_PAGE_USAGE',
            pageUrl: 'https://example.com/sync-check',
          });
        }
      });

      attachStreamPort(mock.port);
      mock.emitMessage({
        kind: 'QUICK_TRANSLATE',
        text: 'hello',
        paragraph: 'hello world',
        sourceTitle: 'Sync Check',
        sourceUrl: 'https://example.com/sync-check',
      });

      await vi.waitFor(() => {
        expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      expect(seenPersistedInDoneCallback).toBe(true);
      const onDoneUsageRes = await usageReadInsideDonePromise!;
      expect(onDoneUsageRes.ok).toBe(true);
      if (onDoneUsageRes.ok) {
        expect((onDoneUsageRes.data as { totalTokens: number }).totalTokens).toBe(35);
      }

      // Simulated storage failure -> emits DONE with usagePersisted: false and zero console spam
      recordSpy.mockRejectedValueOnce(new Error('IndexedDB write failed'));
      const warnSpy = vi.spyOn(console, 'warn');
      const errorSpy = vi.spyOn(console, 'error');

      const mockFail = createMockPort();
      attachStreamPort(mockFail.port);
      mockFail.emitMessage({
        kind: 'QUICK_TRANSLATE',
        text: 'hello',
        paragraph: 'hello world',
        sourceTitle: 'Fail Check',
        sourceUrl: 'https://example.com/fail-check',
      });

      await vi.waitFor(() => {
        expect(mockFail.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const doneFail = mockFail.posted.find((e) => e.type === 'DONE');
      expect(doneFail).toMatchObject({
        type: 'DONE',
        payload: {
          fullProse: '快速译文',
          usagePersisted: false,
          usage: { totalTokens: 35 },
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('records usage before emitting ERROR on GENERATE_PUZZLE PARSE_ERROR', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'not valid json puzzle' } }] })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      ),
    );

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'GENERATE_PUZZLE',
      sentence: {
        id: 's1',
        sentence: 'Clarity matters.',
        translation: '清晰很重要。',
        surroundingParagraph: 'Clarity matters.',
        sourceUrl: 'https://example.com/old',
        sourceTitle: 'Old Page',
        dissection: { coreTrunk: 'Clarity matters.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
        followUpHistory: [],
        masteryLevel: 0,
        reviewCount: 0,
        muted: false,
        createdAt: 1,
        updatedAt: 1,
      },
      puzzleType: 'structure',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });

    const errEvent = mock.posted.find((e) => e.type === 'ERROR');
    expect(errEvent).toMatchObject({
      type: 'ERROR',
      code: 'PARSE_ERROR',
      usagePersisted: true,
      usage: {
        pageUrl: '',
        kind: 'GENERATE_PUZZLE',
        promptTokens: 40,
        completionTokens: 20,
        totalTokens: 60,
        partialOrFailed: true,
      },
    });

    const globalSummary = await usageRepo.getGlobalUsageSummary(10);
    expect(globalSummary.totals.totalTokens).toBe(60);
    // Quiet Study puzzle generation must NOT pollute original sourceUrl page rollup
    const oldPageUsage = await usageRepo.getPageUsageSummary('https://example.com/old');
    expect(oldPageUsage.totalTokens).toBe(0);
  });

  it('records partialUsage on post-res.ok abort/disconnect (including unknownOutcome before first delta) and mid-stream error', async () => {
    const encoder = new TextEncoder();

    // Case 1: Disconnect after res.ok BEFORE any delta -> unknownOutcome: true
    let cancelPreDelta: (() => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const stream = new ReadableStream({
          start(controller) {
            cancelPreDelta = () => {
              controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            };
            init?.signal?.addEventListener('abort', () => cancelPreDelta?.());
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockPreDelta = createMockPort();
    attachStreamPort(mockPreDelta.port);
    mockPreDelta.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'restraint',
      paragraph: 'Its strength lies in its restraint.',
      sourceTitle: 'Essay',
      sourceUrl: 'https://example.com/abort-pre-delta',
    });

    await vi.waitFor(() => {
      expect(cancelPreDelta).not.toBeNull();
    });
    mockPreDelta.emitDisconnect();

    await vi.waitFor(async () => {
      const s = await usageRepo.getPageUsageSummary('https://example.com/abort-pre-delta');
      expect(s.unknownOutcomeCount).toBe(1);
    });
    const preDeltaSummary = await usageRepo.getPageUsageSummary('https://example.com/abort-pre-delta');
    expect(preDeltaSummary.promptTokens).toBeGreaterThan(0);
    expect(preDeltaSummary.completionTokens).toBe(0);
    expect(mockPreDelta.posted.some((e) => e.type === 'ERROR')).toBe(false);

    // Case 2: Mid-stream non-abort failure after 1 delta while port stays connected -> emits ERROR with partialUsage
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        let sentDelta = false;
        const stream = new ReadableStream({
          pull(controller) {
            if (!sentDelta) {
              sentDelta = true;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: '半截译文' } }] })}\n\n`,
                ),
              );
            } else {
              controller.error(new TypeError('network connection lost'));
            }
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockMidErr = createMockPort();
    attachStreamPort(mockMidErr.port);
    mockMidErr.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'restraint',
      paragraph: 'Its strength lies in its restraint.',
      sourceTitle: 'Essay',
      sourceUrl: 'https://example.com/mid-error',
    });

    await vi.waitFor(() => {
      expect(mockMidErr.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    const midErrEvent = mockMidErr.posted.find((e) => e.type === 'ERROR');
    expect(midErrEvent).toMatchObject({
      type: 'ERROR',
      usagePersisted: true,
      usage: {
        pageUrl: 'https://example.com/mid-error',
        partialOrFailed: true,
      },
    });
    if (midErrEvent?.type === 'ERROR') {
      expect(midErrEvent.usage?.completionTokens).toBeGreaterThan(0);
    }
  });

  it('clamps cross-origin spoofed sourceUrl on stream requests to sender.tab.url', async () => {
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-id',
        getURL: (p: string) => `chrome-extension://test-id/${p}`,
      },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });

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
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      ),
    );

    const mock = createMockPort({
      id: 'test-id',
      url: 'https://tryhackme.com/room/1',
      tab: {
        id: 1,
        index: 0,
        pinned: false,
        highlighted: true,
        windowId: 1,
        active: true,
        incognito: false,
        selected: true,
        discarded: false,
        autoDiscardable: true,
        frozen: false,
        groupId: -1,
        url: 'https://tryhackme.com/room/1',
      },
    });
    attachStreamPort(mock.port);

    mock.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'restraint',
      paragraph: 'restraint',
      sourceTitle: 'Room',
      sourceUrl: 'https://evil.example/hijack',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect((await usageRepo.getPageUsageSummary('https://evil.example/hijack')).totalTokens).toBe(0);
    expect((await usageRepo.getPageUsageSummary('https://tryhackme.com/room/1')).totalTokens).toBeGreaterThan(0);
  });

  it('persists WORD_LOOKUP usage even if notebook autosave rejects, preserves original sourceUrl fragment on autosave, and refuses unguarded cache writes when snapshot fails', async () => {
    const encoder = new TextEncoder();
    const payload = `### 语境释义\n克制。\n${META_DELIMITER}\n{"lemma":"restraint","displayWord":"restraint","inflections":["restraint"],"contextMeaning":"克制","nuanceNote":"语气","otherSenses":["约束"],"distractors":[{"meaning":"压抑","distinctionNote":"偏消极"},{"meaning":"怯懦","distinctionNote":"偏差"},{"meaning":"犹豫","distinctionNote":"不决"}]}`;

    const makeLookupStream = () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(makeLookupStream(), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        ),
      ),
    );

    // 1) Preserves original fragment in saved WordSense.sourceUrl while normalizing usage ledger pageUrl
    const mockOk = createMockPort();
    attachStreamPort(mockOk.port);
    mockOk.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'restraint',
      sentence: 'Its strength lies in its restraint.',
      paragraph: 'Its strength lies in its restraint.',
      sourceUrl: 'https://example.com/essay#part-2',
      sourceTitle: 'Essay',
      autoSave: true,
    });
    await vi.waitFor(() => {
      expect(mockOk.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const savedWords = await listWords();
    expect(savedWords[0]?.senses[0]?.sourceUrl).toBe('https://example.com/essay#part-2');
    expect((await usageRepo.getPageUsageSummary('https://example.com/essay')).totalTokens).toBe(45);

    // 2) Notebook autosave failure after inference still persists usage & forwards usage on ERROR
    const upsertSpy = vi
      .spyOn(wordRepo, 'upsertWordSense')
      .mockRejectedValueOnce(new Error('Notebook store failed'));
    try {
      const mockFail = createMockPort();
      attachStreamPort(mockFail.port);
      mockFail.emitMessage({
        kind: 'WORD_LOOKUP',
        word: 'restraint',
        sentence: 'Another sentence.',
        paragraph: 'Another sentence.',
        sourceUrl: 'https://example.com/essay',
        sourceTitle: 'Essay',
        autoSave: true,
      });
      await vi.waitFor(() => {
        expect(mockFail.posted.some((e) => e.type === 'ERROR')).toBe(true);
      });
      const errEv = mockFail.posted.find((e) => e.type === 'ERROR');
      expect(errEv).toMatchObject({
        type: 'ERROR',
        usagePersisted: true,
        usage: { totalTokens: 45 },
      });
      expect((await usageRepo.getPageUsageSummary('https://example.com/essay')).totalTokens).toBe(
        90,
      );
    } finally {
      upsertSpy.mockRestore();
    }

    // 3) Snapshot failure on page-attributed TRANSLATE_BATCH must NOT fall through to unguarded translationCache write
    const snapSpy = vi
      .spyOn(pageStateRepo, 'getCacheEpochSnapshot')
      .mockRejectedValueOnce(new Error('Snapshot unavailable'));
    try {
      const batchStream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '<<<P1>>>\n译文' } }],
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(batchStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        ),
      );

      const mockSnapFail = createMockPort();
      attachStreamPort(mockSnapFail.port);
      mockSnapFail.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Should not bypass guard'],
        pageTitle: 'Guard Page',
        pageUrl: 'https://example.com/guard-page',
      });
      await vi.waitFor(() => {
        expect(mockSnapFail.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      expect(await getTranslationCacheCount()).toBe(0);
    } finally {
      snapSpy.mockRestore();
    }
  });

  it('counts duplicate cached paragraphs by served count and persists served cache hits on pre-acceptance 401 failure (F-007)', async () => {
    const pageUrl = 'https://example.com/dup-hits';
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const snap = await pageStateRepo.getCacheEpochSnapshot(pageUrl);
    await pageStateRepo.commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Dup Hits',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Repeated cached paragraph.', translation: '重复缓存译文。' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });

    // 1) Duplicate cached paragraphs served in one all-hit batch -> cacheHitCount === 2 (not 1 unique key)
    const mockDup = createMockPort();
    attachStreamPort(mockDup.port);
    mockDup.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Repeated cached paragraph.', 'Repeated cached paragraph.'],
      pageTitle: 'Dup Hits',
      pageUrl,
    });
    await vi.waitFor(() => {
      expect(mockDup.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const dupDone = mockDup.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(dupDone.payload.usage?.cacheHitCount).toBe(2);

    // 2) Mixed batch whose live fetch fails with HTTP 401 before acceptance STILL records the 1 served cache hit
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 })),
    );
    const mockFail = createMockPort();
    attachStreamPort(mockFail.port);
    mockFail.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Repeated cached paragraph.', 'Uncached paragraph causing 401.'],
      pageTitle: 'Dup Hits',
      pageUrl,
    });
    await vi.waitFor(() => {
      expect(mockFail.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    const summary = await usageRepo.getPageUsageSummary(pageUrl);
    expect(summary.cacheHitCount).toBe(3);
  });
});
