import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import {
  makePublicProviderFingerprint,
  resetSettingsStoreForTest,
  saveSettings,
} from '../../src/storage/settings-store';
import { attachStreamPort } from '../../src/background/stream-handler';
import { resetInferredRevisionRegistryForTest } from '../../src/background/batch-cache';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import { getConcurrencySnapshot, resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { TASK_DEADLINE_GRACE_MS } from '../../src/background/tasks/task-manager';
import { LLM_STREAM_TIMEOUT_MS } from '../../src/shared/validation/limits';
import * as llmClientModule from '../../src/llm/client';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';
import { getSentenceById, listSentences, upsertSentence } from '../../src/storage/sentence-repo';
import * as learningRepo from '../../src/storage/learning-repo';
import { getWordByLemma, listWords, upsertWordSense } from '../../src/storage/word-repo';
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
import { makeCacheKey, makeLegacyCacheKey } from '../../src/storage/translation-cache-repo';
import type { LlmFinishReason } from '../../src/llm/types';
import type { StreamEvent } from '../../src/shared/types/messages';

const EXT_ID = 'test-id';

const defaultStudySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html`,
  tab: {
    id: 100,
    url: `chrome-extension://${EXT_ID}/study.html`,
  } as chrome.tabs.Tab,
};

function makeContentSender(
  url: string,
  tabId = 1,
  documentId = 'doc-stream-1',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: {
      id: tabId,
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
      url,
    },
  };
}

function createMockPort(sender: chrome.runtime.MessageSender | undefined = defaultStudySender) {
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
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    resetInferredRevisionRegistryForTest();
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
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
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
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

    // Only missing paragraphs (1, 3, 4) should be sent inside <untrusted_source> as <<<P1>>>..<<<P3>>>;
    // adjacent cached paragraphs (0, 2) may appear ONLY in read-only <untrusted_context> for continuity.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const userPrompt: string = reqBody.messages[1].content;
    const sourceMatch = userPrompt.match(/<untrusted_source>([\s\S]*?)<\/untrusted_source>/);
    const sourcePayload = sourceMatch?.[1] ?? '';
    expect(sourcePayload).toContain('<<<P1>>>\nPara 1');
    expect(sourcePayload).toContain('<<<P2>>>\nPara 3');
    expect(sourcePayload).toContain('<<<P3>>>\nPara 4');
    expect(sourcePayload).not.toContain('Para 0');
    expect(sourcePayload).not.toContain('Para 2');
    expect(sourcePayload).not.toContain('Para 5');
    expect(userPrompt).toContain('<untrusted_context>');
    expect(userPrompt).toContain('[Prev] Para 0');
    expect(userPrompt).toContain('[Prev ZH] 缓存段0');
    expect(userPrompt).toContain('[Before P2] Para 2');
    expect(userPrompt).not.toContain('Para 5');

    const progress = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> => e.type === 'BATCH_PROGRESS',
    );
    // Cached items 0, 2, 5 emit done: true immediately with v1-hl provenance
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 0,
        text: '缓存段0',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 2,
        text: '缓存段2',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 5,
        text: '缓存段5',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );

    // Streamed partial & completed events remap back to original indices 1, 3, 4
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '译文1部分',
        done: false,
        markupFormat: 'v1-hl',
        provisional: true,
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '译文1部分',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 3,
        text: '译文3',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 4,
        text: '译文4完成',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );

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
    expect(mock.posted[0]).toEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 0,
        text: '甲',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
    expect(mock.posted[1]).toEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '乙',
        done: true,
        markupFormat: 'v1-hl',
        provisional: false,
        acceptanceTier: 'accepted',
      }),
    );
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
      expect(mock1.posted).toContainEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 0,
          text: '命中1',
          done: true,
          markupFormat: 'v1-hl',
          provisional: false,
          acceptanceTier: 'accepted',
        }),
      );
      expect(mock1.posted).toContainEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 2,
          text: '命中3',
          done: true,
          markupFormat: 'v1-hl',
          provisional: false,
          acceptanceTier: 'accepted',
        }),
      );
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
        runtime: {
          id: EXT_ID,
          getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
        },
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
          translationMarkupFormats: [undefined, undefined, undefined],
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

    const origImpl = usageRepo.recordUsageAndSettleBudgetAttempt;
    const recordSpy = vi.spyOn(usageRepo, 'recordUsageAndSettleBudgetAttempt');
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
          usageReadInsideDonePromise = handleRuntimeMessage(
            {
              type: 'GET_PAGE_USAGE',
              pageUrl: 'https://example.com/sync-check',
            },
            defaultStudySender,
          );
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

    await recordActiveDocument(1, { documentId: 'doc-clamp', url: 'https://tryhackme.com/room/1' });
    const mock = createMockPort(makeContentSender('https://tryhackme.com/room/1', 1, 'doc-clamp'));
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

  it('strips split <untrusted_source> wrapper tag fragments during QUICK_TRANSLATE streaming and completion (F-004)', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      '<untrusted_title>',
      '敏感页面标题',
      '</untrusted_title>\n<untrusted_context>',
      '上下文指令文本',
      '</untrusted_context>\n<untrusted_',
      'source>\n',
      '快速译文',
      '内容',
      '\n</untrusted_',
      'source>',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`,
            ),
          );
        }
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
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
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'Quick sample text',
      paragraph: 'Quick sample text',
      sourceTitle: 'Lab',
      sourceUrl: 'https://example.com/quick',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const deltas = mock.posted
      .filter((e): e is Extract<StreamEvent, { type: 'DELTA' }> => e.type === 'DELTA')
      .map((e) => e.prose);
    expect(deltas.length).toBeGreaterThan(0);
    for (const d of deltas) {
      expect(d).not.toContain('<untrusted');
      expect(d).not.toContain('</untrusted');
      expect(d).not.toContain('敏感页面标题');
      expect(d).not.toContain('上下文指令文本');
    }
    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.fullProse).toBe('快速译文内容');
  });

  it('rejects a delayed bypassCache batch across A->B->A BEFORE constructing an LLM client (F-005), streams undefined markupFormat for legacy DB v3 entries (F-008), and strips trailing unclosed metadata in QUICK_TRANSLATE DONE (F-010)', async () => {
    const { setTranslationStyle } = await import('../../src/storage/settings-store');
    const { getDb } = await import('../../src/storage/db');
    const { makeCacheKey } = await import('../../src/storage/translation-cache-repo');
    const { makeProviderFingerprint } = await import('../../src/shared/utils/url');

    const storageBacking: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: storageBacking[key] } : { ...storageBacking },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageBacking, obj);
          }),
        },
      },
    });

    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const pageUrl = 'https://example.com/admission-guard';

    // 1. Advance profile standard (gen 0) -> concise (gen 1) -> standard (gen 2)
    await setTranslationStyle('concise');
    await setTranslationStyle('standard');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');

    try {
      // Delayed bypassCache batch still carrying gen 0 must fail PROFILE_MISMATCH before any LLM call
      await recordActiveDocument(50, { documentId: 'doc-adm', url: pageUrl });
      const mockDelayed = createMockPort(makeContentSender(pageUrl, 50, 'doc-adm'));
      attachStreamPort(mockDelayed.port);
      mockDelayed.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Should not trigger model'],
        pageTitle: 'Admission Guard',
        pageUrl,
        expectedPageUrl: pageUrl,
        bypassCache: true,
        translationStyle: 'standard',
        expectedProviderFingerprint: baseFp,
        expectedProfileGeneration: 0,
      });

      await vi.waitFor(() => {
        expect(mockDelayed.posted.some((e) => e.type === 'ERROR')).toBe(true);
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();
      const errEv = mockDelayed.posted.find((e) => e.type === 'ERROR');
      expect(errEv?.type === 'ERROR' && errEv.code).toBe('PROFILE_MISMATCH');

      // 2. Legacy DB v3 entry without markupFormat streams markupFormat: undefined in cacheOnly restore
      const db = await getDb();
      const legacyKey = makeCacheKey(baseFp, 'Legacy tag text');
      await db.put('translationCache', {
        key: legacyKey,
        model: provider.model,
        providerFingerprint: baseFp,
        sourceText: 'Legacy tag text',
        translation: '原样 [[hl]]legacy[[/hl]]',
        createdAt: 100,
        lastUsedAt: 100,
      });
      await db.put('pageTranslationStates', {
        pageUrl,
        pageTitle: 'Legacy',
        mode: 'bilingual',
        providerFingerprint: baseFp,
        model: provider.model,
        cacheEpoch: 1,
        cachedKeys: [legacyKey],
        pageOverrides: {},
        updatedAt: 100,
      });

      const mockLegacy = createMockPort();
      attachStreamPort(mockLegacy.port);
      mockLegacy.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Legacy tag text'],
        pageTitle: 'Legacy',
        pageUrl,
        cacheOnly: true,
        translationStyle: 'standard',
      });
      await vi.waitFor(() => {
        expect(mockLegacy.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const legacyProg = mockLegacy.posted.find((e) => e.type === 'BATCH_PROGRESS');
      expect(legacyProg).toEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 0,
          text: '原样 [[hl]]legacy[[/hl]]',
          done: true,
          markupFormat: undefined,
          provisional: false,
          acceptanceTier: 'legacy_revalidated_ok',
        }),
      );
      const legacyDone = mockLegacy.posted.find((e) => e.type === 'DONE');
      expect(legacyDone?.type === 'DONE' && legacyDone.payload.translationMarkupFormats).toEqual([
        undefined,
      ]);
    } finally {
      createClientSpy.mockRestore();
    }

    // 3. QUICK_TRANSLATE suppresses trailing unclosed <untrusted_context> in BOTH DELTA and DONE
    const encoder = new TextEncoder();
    const trailingChunks = ['干净前半段', '<untrusted_context>', '未闭合泄露上下文'];
    const trailingStream = new ReadableStream({
      start(controller) {
        for (const chunk of trailingChunks) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`,
            ),
          );
        }
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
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
        new Response(trailingStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    const mockQuick = createMockPort();
    attachStreamPort(mockQuick.port);
    mockQuick.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'Sample sentence',
      paragraph: 'Sample sentence',
      sourceTitle: 'Lab',
      sourceUrl: pageUrl,
      translationStyle: 'concise',
    });
    await vi.waitFor(() => {
      expect(mockQuick.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    for (const ev of mockQuick.posted) {
      if (ev.type === 'DELTA') {
        expect(ev.prose).not.toContain('<untrusted_context>');
        expect(ev.prose).not.toContain('未闭合泄露上下文');
      }
    }
    const quickDone = mockQuick.posted.find((e) => e.type === 'DONE');
    expect(quickDone?.type === 'DONE' && quickDone.payload.fullProse).toBe('干净前半段');

    // 4. TRANSLATE_BATCH forwards req.legacyTexts in cacheOnly mode so pre-feature <br> entries restore at 0 LLM calls (F-001)
    const { getDb: getDbBr } = await import('../../src/storage/db');
    const brDb = await getDbBr();
    const brLegacyText = 'First English sentence.Second English sentence.';
    const brLegacyKey = makeLegacyCacheKey(baseFp, brLegacyText);
    await brDb.put('translationCache', {
      key: brLegacyKey,
      model: DEFAULT_SETTINGS.primaryProvider.model,
      providerFingerprint: baseFp,
      sourceText: brLegacyText,
      translation: '旧版 BR 译文 [[hl]]raw[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    const existingState = await brDb.get('pageTranslationStates', pageUrl);
    await brDb.put('pageTranslationStates', {
      ...existingState!,
      cachedKeys: [...(existingState?.cachedKeys ?? []), brLegacyKey],
    });
    const createClientSpyBr = vi.spyOn(llmClientModule, 'createLlmClient');
    try {
      const mockBr = createMockPort();
      attachStreamPort(mockBr.port);
      mockBr.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['First English sentence.\nSecond English sentence.'],
        legacyTexts: [brLegacyText],
        pageTitle: 'Legacy BR',
        pageUrl,
        cacheOnly: true,
        translationStyle: 'standard',
      });
      await vi.waitFor(() => {
        expect(mockBr.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      expect(createClientSpyBr).not.toHaveBeenCalled();
      expect(mockBr.posted).toContainEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 0,
          text: '旧版 BR 译文 [[hl]]raw[[/hl]]',
          done: true,
          markupFormat: undefined,
          provisional: false,
          acceptanceTier: 'legacy_revalidated_ok',
        }),
      );
      const brDone = mockBr.posted.find((e) => e.type === 'DONE');
      expect(brDone?.type === 'DONE' && brDone.payload.translationMarkupFormats).toEqual([
        undefined,
      ]);
    } finally {
      createClientSpyBr.mockRestore();
    }
  });

  it('avoids legacy collision on live TRANSLATE_BATCH miss for bold-and-break paragraphs and restores both pages in cacheOnly mode (F-001, F-006)', async () => {
    const { getDb } = await import('../../src/storage/db');
    const db = await getDb();
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const pageA = 'https://example.com/legacy-unbolded';
    const pageB = 'https://example.com/bold-and-break';

    const unboldedSource = 'Important warning about firewall configuration.';
    const boldedLegacySource = '**Important** warning about firewall configuration.';
    const unboldedKey = makeLegacyCacheKey(baseFp, unboldedSource);

    // Seed Page A's surviving pre-feature DB v3 row at unboldedKey
    await db.put('translationCache', {
      key: unboldedKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: unboldedSource,
      translation: '旧无加粗译文 [[hl]]old-unbolded[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: pageA,
      pageTitle: 'Legacy Unbolded Page',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [unboldedKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    // Live TRANSLATE_BATCH on Page B for bold-and-break paragraph must MISS (not adopt Page A's legacy entry)
    // and commit without overwriting Page A's legacy entry at unboldedKey.
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: '<<<P1>>>\n加粗换行新译文 [[hl]]重点[[/hl]]' } }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockLiveB = createMockPort();
    attachStreamPort(mockLiveB.port);
    mockLiveB.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [unboldedSource],
      legacyTexts: [boldedLegacySource],
      pageTitle: 'Bold And Break Page',
      pageUrl: pageB,
      translationStyle: 'standard',
    });

    await vi.waitFor(() => {
      expect(mockLiveB.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const doneLiveB = mockLiveB.posted.find((e) => e.type === 'DONE');
    expect(doneLiveB?.type === 'DONE' && doneLiveB.payload.translations).toEqual([
      '加粗换行新译文 [[hl]]重点[[/hl]]',
    ]);
    expect(doneLiveB?.type === 'DONE' && doneLiveB.payload.translationMarkupFormats).toEqual([
      'v1-hl',
    ]);

    // Page A's surviving legacy record remains intact in translationCache
    const survivingLegacyRow = await db.get('translationCache', unboldedKey);
    expect(survivingLegacyRow?.translation).toBe('旧无加粗译文 [[hl]]old-unbolded[[/hl]]');
    expect(survivingLegacyRow?.markupFormat).toBeUndefined();

    // Both Page A and Page B restore their own distinct values in cacheOnly mode with 0 LLM calls
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');
    try {
      const mockRestoreA = createMockPort();
      attachStreamPort(mockRestoreA.port);
      mockRestoreA.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: [unboldedSource],
        pageTitle: 'Legacy Unbolded Page',
        pageUrl: pageA,
        cacheOnly: true,
        translationStyle: 'standard',
      });
      await vi.waitFor(() => {
        expect(mockRestoreA.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const doneRestoreA = mockRestoreA.posted.find((e) => e.type === 'DONE');
      expect(doneRestoreA?.type === 'DONE' && doneRestoreA.payload.translations).toEqual([
        '旧无加粗译文 [[hl]]old-unbolded[[/hl]]',
      ]);
      expect(
        doneRestoreA?.type === 'DONE' && doneRestoreA.payload.translationMarkupFormats,
      ).toEqual([undefined]);

      const mockRestoreB = createMockPort();
      attachStreamPort(mockRestoreB.port);
      mockRestoreB.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: [unboldedSource],
        legacyTexts: [boldedLegacySource],
        pageTitle: 'Bold And Break Page',
        pageUrl: pageB,
        cacheOnly: true,
        translationStyle: 'standard',
      });
      await vi.waitFor(() => {
        expect(mockRestoreB.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const doneRestoreB = mockRestoreB.posted.find((e) => e.type === 'DONE');
      expect(doneRestoreB?.type === 'DONE' && doneRestoreB.payload.translations).toEqual([
        '加粗换行新译文 [[hl]]重点[[/hl]]',
      ]);
      expect(
        doneRestoreB?.type === 'DONE' && doneRestoreB.payload.translationMarkupFormats,
      ).toEqual(['v1-hl']);

      expect(createClientSpy).not.toHaveBeenCalled();
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('forwards DOM contextBefore, cached leading Chinese continuity, and extracted [Terms] into <untrusted_context> for missing sections', async () => {
    const pageUrl = 'https://example.com/cot-context-test';
    const prevPara =
      'One-shot prompting asks the model to follow one worked example before answering.';
    const missingPara = 'This method keeps one-shot prompts reliable on multi-step security triage.';

    // Pre-seed prevPara as cached so the live batch only sends missingPara to the LLM
    const snap = await getCacheEpochSnapshot(pageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Prompting Guide',
      provider: DEFAULT_SETTINGS.primaryProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: prevPara,
          translation: '单示例提示（One-shot）会在作答前给模型看 1 个完整例子。',
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
      startStyleEpoch: snap.startStyleEpoch,
      startProfileGeneration: snap.startProfileGeneration,
      startProviderFingerprint: snap.existingProviderFingerprint,
    });

    let capturedMessages: Array<{ role: string; content: string }> = [];
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          streamChatWithUsage: vi.fn(
            async (
              messages: Array<{ role: string; content: string }>,
              opts?: { onDelta?: (chunk: string) => void },
            ) => {
              capturedMessages = messages;
              const out = '<<<P1>>>\n这种单示例提示（One-shot）方法能让多步安全初筛更稳定。';
              opts?.onDelta?.(out);
              return { text: out, usage: { promptTokens: 80, completionTokens: 30, totalTokens: 110 } };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    try {
      const mock = createMockPort();
      attachStreamPort(mock.port);
      mock.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: [prevPara, missingPara],
        pageTitle: 'Prompting Guide',
        pageUrl,
        contextBefore: '[Heading] One-Shot Prompting',
        translationStyle: 'standard',
      });

      await vi.waitFor(() => {
        expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      expect(capturedMessages).toHaveLength(2);
      expect(capturedMessages[0].content).toContain('CONTEXT DIGESTION, COREFERENCE & ARTICLE-WIDE CONSISTENCY');
      expect(capturedMessages[1].content).toContain('<untrusted_context>');
      expect(capturedMessages[1].content).toContain('[Heading] One-Shot Prompting');
      expect(capturedMessages[1].content).toContain(prevPara);
      expect(capturedMessages[1].content).toContain('[Prev ZH] 单示例提示（One-shot）会在作答前给模型看 1 个完整例子。');
      expect(capturedMessages[1].content).toContain('[Terms] One-shot => 单示例提示');
      expect(capturedMessages[1].content).toContain(`<<<P1>>>\n${missingPara}`);
      expect(capturedMessages[1].content).not.toContain('<<<P2>>>');
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('emits terminal TASK_TIMEOUT when pre-transport DNR work stalls and frees slot when in-slot stream stalls', async () => {
    vi.useFakeTimers();
    const updateDynamicRules = vi.fn(() => new Promise<void>(() => {}));
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (k: string) => ({ [k]: store[k] })),
          set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(store, obj)),
          remove: vi.fn(async () => {}),
          setAccessLevel: vi.fn(async () => {}),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => []),
        updateDynamicRules,
      },
      permissions: {
        contains: vi.fn(async () => true),
        getAll: vi.fn(async () => ({ origins: ['http://127.0.0.1/*'] })),
      },
    });

    try {
      // Case 1: Pre-transport stall inside ensureDnrReady settles with TASK_TIMEOUT
      const preStallPort = createMockPort();
      attachStreamPort(preStallPort.port);
      preStallPort.emitMessage({
        kind: 'WORD_LOOKUP',
        word: 'restraint',
        sentence: 'Its strength lies in its restraint.',
        paragraph: 'Its strength lies in its restraint.',
        sourceUrl: 'https://example.com/essay',
        sourceTitle: 'On Restraint',
      });

      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(LLM_STREAM_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS + 10);

      expect(preStallPort.posted.find((e) => e.type === 'ERROR')).toMatchObject({
        type: 'ERROR',
        code: 'TASK_TIMEOUT',
      });
      expect(getConcurrencySnapshot().globalActive).toBe(0);

      // Case 2: In-slot stall (client ignores AbortSignal) emits TASK_TIMEOUT and immediately frees the slot
      resetDnrStateForTest();
      updateDynamicRules.mockImplementation(async () => {});
      const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockReturnValue({
        streamChatWithUsage: vi.fn(() => new Promise(() => {})),
      } as unknown as ReturnType<typeof llmClientModule.createLlmClient>);
      try {
        const slotStallPort = createMockPort();
        attachStreamPort(slotStallPort.port);
        slotStallPort.emitMessage({
          kind: 'WORD_LOOKUP',
          word: 'clarity',
          sentence: 'Clarity requires patience.',
          paragraph: 'Clarity requires patience.',
          sourceUrl: 'https://example.com/clarity',
          sourceTitle: 'On Clarity',
        });

        for (let i = 0; i < 30; i += 1) {
          await Promise.resolve();
        }
        expect(getConcurrencySnapshot().globalActive).toBe(1);

        await vi.advanceTimersByTimeAsync(LLM_STREAM_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS + 10);

        expect(slotStallPort.posted.find((e) => e.type === 'ERROR')).toMatchObject({
          type: 'ERROR',
          code: 'TASK_TIMEOUT',
        });
        expect(getConcurrencySnapshot().globalActive).toBe(0);
      } finally {
        createClientSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('F-008 + F-004: preserves positional batch slots when JSON fallback returns [null, "第二段译文"] as provisional without caching either slot', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const pageUrl = 'https://example.com/positional-null';
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          streamChatWithUsage: vi.fn(
            async (
              _messages: unknown,
              opts?: { onDelta?: (chunk: string) => void; onFinish?: (r: LlmFinishReason) => void },
            ) => {
              const out = '```json\n[null, "第二段译文"]\n```';
              opts?.onDelta?.(out);
              opts?.onFinish?.('stop');
              return { text: out, usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 } };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    try {
      const mock = createMockPort();
      attachStreamPort(mock.port);
      mock.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['First English paragraph.', 'Second English paragraph.'],
        pageTitle: 'Positional Test',
        pageUrl,
      });

      await vi.waitFor(() => {
        expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const done = mock.posted.find((e) => e.type === 'DONE');
      expect(done?.type === 'DONE' && done.payload.translations).toEqual(['', '第二段译文']);
      expect(done?.type === 'DONE' && done.payload.translationAcceptanceTiers).toEqual([
        'failed',
        'provisional',
      ]);
      expect(done?.type === 'DONE' && done.payload.translationQualityStatuses).toEqual([
        'failed',
        'potential_ambiguity',
      ]);

      const cached = await getPageScopedCachedTranslations({
        pageUrl,
        provider,
        texts: ['First English paragraph.', 'Second English paragraph.'],
        restrictToPageKeys: true,
      });
      expect(cached.translations[0]).toBeUndefined();
      expect(cached.translations[1]).toBeUndefined();
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('F-005: never caches unclosed trailing section or non-sectioned fallback when finishReason is unknown', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const sectionedUrl = 'https://example.com/unknown-finish-sectioned';
    const fallbackUrl = 'https://example.com/unknown-finish-fallback';

    let callIndex = 0;
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          streamChatWithUsage: vi.fn(
            async (
              _messages: unknown,
              opts?: { onDelta?: (chunk: string) => void; onFinish?: (r: LlmFinishReason) => void },
            ) => {
              callIndex += 1;
              const out =
                callIndex === 1
                  ? '<<<P1>>>\n第一段已闭合译文\n<<<P2>>>\n第二段未闭合半截译文'
                  : '没有分段标记的半截单段译文';
              opts?.onDelta?.(out);
              opts?.onFinish?.('unknown');
              return { text: out, usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 } };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    try {
      // 1) Sectioned stream with finishReason='unknown': closed P1 cached, unclosed P2 NOT cached
      const mockSectioned = createMockPort();
      attachStreamPort(mockSectioned.port);
      mockSectioned.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Closed paragraph one.', 'Truncated paragraph two.'],
        pageTitle: 'Unknown Finish Sectioned',
        pageUrl: sectionedUrl,
      });
      await vi.waitFor(() => {
        expect(mockSectioned.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const cachedSectioned = await getPageScopedCachedTranslations({
        pageUrl: sectionedUrl,
        provider,
        texts: ['Closed paragraph one.', 'Truncated paragraph two.'],
        restrictToPageKeys: true,
      });
      expect(cachedSectioned.translations[0]).toBe('第一段已闭合译文');
      expect(cachedSectioned.translations[1]).toBeUndefined();

      // 2) Non-sectioned single-paragraph stream with finishReason='unknown': NOT written to cache
      const mockFallback = createMockPort();
      attachStreamPort(mockFallback.port);
      mockFallback.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Single unconfirmed paragraph.'],
        pageTitle: 'Unknown Finish Fallback',
        pageUrl: fallbackUrl,
      });
      await vi.waitFor(() => {
        expect(mockFallback.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const cachedFallback = await getPageScopedCachedTranslations({
        pageUrl: fallbackUrl,
        provider,
        texts: ['Single unconfirmed paragraph.'],
        restrictToPageKeys: true,
      });
      expect(cachedFallback.translations[0]).toBeUndefined();
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('F-006: bounds cumulative BATCH_PROGRESS bytes linearly with geometric partial coalescing on 1-char-per-chunk slow streams', async () => {
    const sec1 = '这是第一段较长译文，用来测试逐字节流式传输下几何步长节流的效果。'.repeat(25);
    const sec2 = '这是第二段较长译文，用来确认完成后会立即推送完整译文内容。'.repeat(25);
    const fullStream = `<<<P1>>>\n${sec1}\n<<<P2>>>\n${sec2}`;

    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          streamChatWithUsage: vi.fn(
            async (
              _messages: unknown,
              opts?: { onDelta?: (chunk: string) => void; onFinish?: (r: LlmFinishReason) => void },
            ) => {
              for (let i = 0; i < fullStream.length; i += 1) {
                opts?.onDelta?.(fullStream[i]);
              }
              opts?.onFinish?.('stop');
              return {
                text: fullStream,
                usage: { promptTokens: 50, completionTokens: 200, totalTokens: 250 },
              };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    try {
      const mock = createMockPort();
      attachStreamPort(mock.port);
      mock.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Slow paragraph one.', 'Slow paragraph two.'],
        pageTitle: 'Slow Coalesce Test',
        pageUrl: 'https://example.com/slow-coalesce',
      });

      await vi.waitFor(() => {
        expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const progressEvents = mock.posted.filter(
        (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> => e.type === 'BATCH_PROGRESS',
      );
      const partialEvents = progressEvents.filter((e) => !e.done);
      const doneEvents = progressEvents.filter((e) => e.done);

      const totalPayloadChars = sec1.length + sec2.length;
      const totalEmittedChars = progressEvents.reduce((sum, ev) => sum + ev.text.length, 0);

      expect(doneEvents).toHaveLength(2);
      expect(doneEvents.find((e) => e.index === 0)?.text).toBe(sec1);
      expect(doneEvents.find((e) => e.index === 1)?.text).toBe(sec2);
      expect(partialEvents.length).toBeLessThan(40);
      expect(totalEmittedChars).toBeLessThanOrEqual(totalPayloadChars * 4 + 256);
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('F-007: validates, strips, and bounds FOLLOW_UP and IMITATION_FEEDBACK trailing metadata across split chunks and prose-only/malformed replies', async () => {
    const savedWordRes = await upsertWordSense({
      lemma: 'restraint',
      displayWord: 'restraint',
      wordForm: 'restraint',
      inflections: ['restraint'],
      contextMeaning: '克制；节制',
      nuanceNote: '主动收敛',
      otherSenses: [],
      distractors: [],
      originalSentence: 'Its strength lies in its restraint.',
      surroundingParagraph: 'Its strength lies in its restraint.',
      sourceUrl: 'https://example.com/essay',
      sourceTitle: 'Essay',
    });

    const savedSentRes = await upsertSentence({
      sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
      translation: '让论点有说服力的不是新奇，而是克制。',
      surroundingParagraph: 'In craft, restraint matters.',
      sourceUrl: 'https://example.com/essay',
      sourceTitle: 'Essay',
      dissection: { coreTrunk: 'What makes X compelling is not A, but B', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let streamOutputs: string[][] = [];
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          streamChatWithUsage: vi.fn(
            async (
              _messages: unknown,
              opts?: { onDelta?: (chunk: string) => void; onFinish?: (r: LlmFinishReason) => void },
            ) => {
              const chunks = streamOutputs.shift() ?? [];
              for (const chunk of chunks) {
                opts?.onDelta?.(chunk);
              }
              opts?.onFinish?.('stop');
              return {
                text: chunks.join(''),
                usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 },
              };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    try {
      // 1) FOLLOW_UP with valid metadata and split '<' + '<<' + 'LUMINAREAD_JSON>>>' chunks
      streamOutputs = [
        [
          '这里指克制表达。\n',
          '<',
          '<',
          '<LUMINAREAD_',
          'JSON>>>\n{"keyTakeaway":"restraint 强调主动收束","relatedTerms":["self-control","moderation"]}',
        ],
        [
          '这是纯文本追问回复，没有分隔符。',
        ],
        [
          '正文结论清晰。\n',
          META_DELIMITER,
          `\n{"keyTakeaway":"${'x'.repeat(9_000)}"}`,
        ],
      ];

      const fupValidPort = createMockPort();
      attachStreamPort(fupValidPort.port);
      fupValidPort.emitMessage({
        kind: 'FOLLOW_UP',
        mode: 'word',
        targetText: 'restraint',
        paragraph: 'Its strength lies in its restraint.',
        sourceTitle: 'Essay',
        history: [],
        question: '这里和 self-control 区别？',
        savedWordId: savedWordRes.word.id,
        savedSenseId: savedWordRes.sense.senseId,
      });
      await vi.waitFor(() => {
        expect(fupValidPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      const fupDeltas = fupValidPort.posted
        .filter((e): e is Extract<StreamEvent, { type: 'DELTA' }> => e.type === 'DELTA')
        .map((e) => e.prose);
      for (const d of fupDeltas) {
        expect(d).not.toContain('<');
        expect(d).not.toContain('LUMINAREAD');
        expect(d).not.toContain('keyTakeaway');
      }
      const fupDone = fupValidPort.posted.find((e) => e.type === 'DONE');
      expect(fupDone?.type === 'DONE' && fupDone.payload.fullProse).toBe('这里指克制表达。');
      expect(fupDone?.type === 'DONE' && fupDone.payload.followUpMeta).toEqual({
        keyTakeaway: 'restraint 强调主动收束',
        relatedTerms: ['self-control', 'moderation'],
      });
      const wordAfterFup = await getWordByLemma('restraint');
      expect(wordAfterFup?.senses[0]?.followUpHistory[1]?.content).toBe('这里指克制表达。');

      // 2) FOLLOW_UP prose-only reply succeeds with followUpMeta === undefined
      const fupProseOnlyPort = createMockPort();
      attachStreamPort(fupProseOnlyPort.port);
      fupProseOnlyPort.emitMessage({
        kind: 'FOLLOW_UP',
        mode: 'free',
        targetText: 'restraint',
        paragraph: 'Context',
        sourceTitle: 'Essay',
        history: [],
        question: '还有别的意思吗？',
      });
      await vi.waitFor(() => {
        expect(fupProseOnlyPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const fupProseDone = fupProseOnlyPort.posted.find((e) => e.type === 'DONE');
      expect(fupProseDone?.type === 'DONE' && fupProseDone.payload.fullProse).toBe(
        '这是纯文本追问回复，没有分隔符。',
      );
      expect(fupProseDone?.type === 'DONE' && fupProseDone.payload.followUpMeta).toBeUndefined();

      // 3) FOLLOW_UP oversized JSON rejected (undefined in DONE) and stripped from storage
      const fupOversizedPort = createMockPort();
      attachStreamPort(fupOversizedPort.port);
      fupOversizedPort.emitMessage({
        kind: 'FOLLOW_UP',
        mode: 'sentence',
        targetText: savedSentRes.entry.sentence,
        paragraph: savedSentRes.entry.surroundingParagraph,
        sourceTitle: 'Essay',
        history: [],
        question: '主干是什么？',
        savedSentenceId: savedSentRes.entry.id,
      });
      await vi.waitFor(() => {
        expect(fupOversizedPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const fupOverDone = fupOversizedPort.posted.find((e) => e.type === 'DONE');
      expect(fupOverDone?.type === 'DONE' && fupOverDone.payload.fullProse).toBe('正文结论清晰。');
      expect(fupOverDone?.type === 'DONE' && fupOverDone.payload.followUpMeta).toBeUndefined();
      const sentAfterFup = await getSentenceById(savedSentRes.entry.id);
      expect(sentAfterFup?.followUpHistory[1]?.content).toBe('正文结论清晰。');

      // 4) IMITATION_FEEDBACK valid split delimiter, malformed metadata, and prose-only
      streamOutputs = [
        [
          '结构亮点很稳，只需微调一处搭配。\n',
          '<',
          '<<LUMINAREAD_JSON>>>\n{"verdict":"natural","naturalRewrite":"What makes the plan solid is its focus.","highlights":["not A, but B 结构自然"],"tips":["保持主谓一致"]}',
        ],
        [
          '点评正文内容。\n',
          META_DELIMITER,
          '\n{"verdict":"invalid_score","naturalRewrite":"bad',
        ],
        ['纯文本写作点评完成。'],
      ];

      const imitValidPort = createMockPort();
      attachStreamPort(imitValidPort.port);
      imitValidPort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: savedSentRes.entry,
        userImitation: 'What makes the plan solid is its focus.',
      });
      await vi.waitFor(() => {
        expect(imitValidPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      for (const ev of imitValidPort.posted) {
        if (ev.type === 'DELTA') {
          expect(ev.prose).not.toContain('<');
          expect(ev.prose).not.toContain('LUMINAREAD');
        }
      }
      const imitValidDone = imitValidPort.posted.find((e) => e.type === 'DONE');
      expect(imitValidDone?.type === 'DONE' && imitValidDone.payload.fullProse).toBe(
        '结构亮点很稳，只需微调一处搭配。',
      );
      expect(imitValidDone?.type === 'DONE' && imitValidDone.payload.imitationMeta).toEqual({
        verdict: 'natural',
        naturalRewrite: 'What makes the plan solid is its focus.',
        highlights: ['not A, but B 结构自然'],
        tips: ['保持主谓一致'],
      });

      const imitInvalidPort = createMockPort();
      attachStreamPort(imitInvalidPort.port);
      imitInvalidPort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: savedSentRes.entry,
        userImitation: 'Second draft attempt.',
      });
      await vi.waitFor(() => {
        expect(imitInvalidPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const imitInvalidDone = imitInvalidPort.posted.find((e) => e.type === 'DONE');
      expect(imitInvalidDone?.type === 'DONE' && imitInvalidDone.payload.fullProse).toBe(
        '点评正文内容。',
      );
      expect(
        imitInvalidDone?.type === 'DONE' && imitInvalidDone.payload.imitationMeta,
      ).toBeUndefined();

      const imitProsePort = createMockPort();
      attachStreamPort(imitProsePort.port);
      imitProsePort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: savedSentRes.entry,
        userImitation: 'Third draft attempt.',
      });
      await vi.waitFor(() => {
        expect(imitProsePort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const imitProseDone = imitProsePort.posted.find((e) => e.type === 'DONE');
      expect(imitProseDone?.type === 'DONE' && imitProseDone.payload.fullProse).toBe(
        '纯文本写作点评完成。',
      );
      expect(imitProseDone?.type === 'DONE' && imitProseDone.payload.imitationMeta).toBeUndefined();

      const sentAfterImit = await getSentenceById(savedSentRes.entry.id);
      expect(sentAfterImit?.imitations?.map((i) => i.feedback)).toEqual([
        '纯文本写作点评完成。',
        '点评正文内容。',
        '结构亮点很稳，只需微调一处搭配。',
      ]);
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('F-007: surfaces puzzlePersisted and imitationPersisted when saveSentencePuzzle or saveSentenceImitation fails or misses sentence', async () => {
    const savedSentRes = await upsertSentence({
      sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
      translation: '让论点有说服力的不是新奇，而是克制。',
      surroundingParagraph: 'In craft, restraint matters.',
      sourceUrl: 'https://example.com/essay',
      sourceTitle: 'Essay',
      dissection: {
        coreTrunk: 'What makes X compelling is not A, but B',
        clauses: [],
        grammarPoints: [],
      },
      extensions: { patterns: [], examples: [] },
    });

    const puzzleJson = JSON.stringify({
      type: 'structure',
      prompt: '主语从句是什么？',
      displaySentence: savedSentRes.entry.sentence,
      options: [
        { id: 'a', label: 'What makes the argument compelling', explanation: '正确' },
        { id: 'b', label: 'its novelty', explanation: '表语' },
      ],
      correctOptionId: 'a',
      hints: ['看 is 前面的从句'],
      walkthrough: '主语从句作主语。',
    });

    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient').mockImplementation(
      () =>
        ({
          chatWithUsage: vi.fn(async () => ({
            text: puzzleJson,
            usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 },
          })),
          streamChatWithUsage: vi.fn(
            async (
              _messages: unknown,
              opts?: { onDelta?: (chunk: string) => void; onFinish?: (r: LlmFinishReason) => void },
            ) => {
              const out = '温和点评：句式稳健。';
              opts?.onDelta?.(out);
              opts?.onFinish?.('stop');
              return {
                text: out,
                usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
              };
            },
          ),
        }) as unknown as ReturnType<typeof llmClientModule.createLlmClient>,
    );

    const puzzleSaveSpy = vi
      .spyOn(learningRepo, 'saveSentencePuzzle')
      .mockRejectedValueOnce(new Error('IDB puzzle write failed'));
    const imitationSaveSpy = vi
      .spyOn(learningRepo, 'saveSentenceImitation')
      .mockRejectedValueOnce(new Error('IDB imitation write failed'));

    try {
      // 1) GENERATE_PUZZLE when saveSentencePuzzle throws -> DONE carries puzzlePersisted: false
      const puzzleFailPort = createMockPort();
      attachStreamPort(puzzleFailPort.port);
      puzzleFailPort.emitMessage({
        kind: 'GENERATE_PUZZLE',
        sentence: savedSentRes.entry,
        puzzleType: 'structure',
      });
      await vi.waitFor(() => {
        expect(puzzleFailPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const puzzleDone = puzzleFailPort.posted.find((e) => e.type === 'DONE');
      expect(puzzleDone).toMatchObject({
        type: 'DONE',
        payload: {
          puzzlePersisted: false,
          puzzle: { sentenceId: savedSentRes.entry.id, prompt: '主语从句是什么？' },
        },
      });

      // 2) GENERATE_PUZZLE for missing sentenceId -> returns false -> puzzlePersisted: false
      const puzzleMissingPort = createMockPort();
      attachStreamPort(puzzleMissingPort.port);
      puzzleMissingPort.emitMessage({
        kind: 'GENERATE_PUZZLE',
        sentence: { ...savedSentRes.entry, id: 'sent_missing_puzzle_id' },
        puzzleType: 'structure',
      });
      await vi.waitFor(() => {
        expect(puzzleMissingPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const puzzleMissingDone = puzzleMissingPort.posted.find((e) => e.type === 'DONE');
      expect(puzzleMissingDone).toMatchObject({
        type: 'DONE',
        payload: {
          puzzlePersisted: false,
        },
      });

      // 3) GENERATE_PUZZLE for existing sentence -> puzzlePersisted: true
      const puzzleOkPort = createMockPort();
      attachStreamPort(puzzleOkPort.port);
      puzzleOkPort.emitMessage({
        kind: 'GENERATE_PUZZLE',
        sentence: savedSentRes.entry,
        puzzleType: 'structure',
      });
      await vi.waitFor(() => {
        expect(puzzleOkPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const puzzleOkDone = puzzleOkPort.posted.find((e) => e.type === 'DONE');
      expect(puzzleOkDone).toMatchObject({
        type: 'DONE',
        payload: {
          puzzlePersisted: true,
          puzzle: { sentenceId: savedSentRes.entry.id },
        },
      });

      // 4) IMITATION_FEEDBACK when saveSentenceImitation throws -> DONE carries imitationPersisted: false
      const imitThrowPort = createMockPort();
      attachStreamPort(imitThrowPort.port);
      imitThrowPort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: savedSentRes.entry,
        userImitation: 'What makes craft endure is patience.',
      });
      await vi.waitFor(() => {
        expect(imitThrowPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const imitThrowDone = imitThrowPort.posted.find((e) => e.type === 'DONE');
      expect(imitThrowDone).toMatchObject({
        type: 'DONE',
        payload: {
          fullProse: '温和点评：句式稳健。',
          imitationPersisted: false,
        },
      });
      if (imitThrowDone?.type === 'DONE') {
        expect(imitThrowDone.payload.persistedImitation).toBeUndefined();
      }

      // 3) IMITATION_FEEDBACK for missing sentenceId -> returns null -> imitationPersisted: false
      const imitMissingPort = createMockPort();
      attachStreamPort(imitMissingPort.port);
      imitMissingPort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: { ...savedSentRes.entry, id: 'sent_missing_id' },
        userImitation: 'Draft for deleted sentence.',
      });
      await vi.waitFor(() => {
        expect(imitMissingPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const imitMissingDone = imitMissingPort.posted.find((e) => e.type === 'DONE');
      expect(imitMissingDone).toMatchObject({
        type: 'DONE',
        payload: {
          fullProse: '温和点评：句式稳健。',
          imitationPersisted: false,
        },
      });
      if (imitMissingDone?.type === 'DONE') {
        expect(imitMissingDone.payload.persistedImitation).toBeUndefined();
      }

      // 4) IMITATION_FEEDBACK succeeds -> DONE carries imitationPersisted: true and persistedImitation
      const imitOkPort = createMockPort();
      attachStreamPort(imitOkPort.port);
      imitOkPort.emitMessage({
        kind: 'IMITATION_FEEDBACK',
        sentence: savedSentRes.entry,
        userImitation: 'What makes prose clear is restraint.',
      });
      await vi.waitFor(() => {
        expect(imitOkPort.posted.some((e) => e.type === 'DONE')).toBe(true);
      });
      const imitOkDone = imitOkPort.posted.find((e) => e.type === 'DONE');
      if (imitOkDone?.type === 'DONE') {
        expect(imitOkDone).toMatchObject({
          type: 'DONE',
          payload: {
            fullProse: '温和点评：句式稳健。',
            imitationPersisted: true,
            persistedImitation: {
              draft: 'What makes prose clear is restraint.',
              feedback: '温和点评：句式稳健。',
            },
          },
        });
      }
    } finally {
      puzzleSaveSpy.mockRestore();
      imitationSaveSpy.mockRestore();
      createClientSpy.mockRestore();
    }
  });

  it('enforces FOLLOW_UP excerptManifest strict tab binding, marks QUICK_TRANSLATE/FOLLOW_UP truncation partialOrFailed, and blocks streams on BUDGET_EXCEEDED', async () => {
    const pageUrl = 'https://example.com/article-one';
    const otherUrl = 'https://example.com/article-two';
    await recordActiveDocument(1, { documentId: 'doc-stream-1', url: pageUrl });
    const contentSender = makeContentSender(pageUrl, 1, 'doc-stream-1');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // 1) FOLLOW_UP with excerptManifest & mismatched expectedPageUrl fails PAGE_MISMATCH before any LLM call
    const mismatchPort = createMockPort(contentSender);
    attachStreamPort(mismatchPort.port);
    mismatchPort.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'free',
      targetText: 'restraint',
      paragraph: 'Context',
      sourceTitle: 'Article One',
      sourceUrl: pageUrl,
      expectedPageUrl: otherUrl,
      excerptManifest: [{ excerptId: 'ex-1', blockId: 'blk-1', text: 'Excerpt text', sourceRevision: 1 }],
      history: [],
      question: 'Summarize this excerpt',
    });
    await vi.waitFor(() => {
      expect(mismatchPort.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(mismatchPort.posted[0]).toMatchObject({ type: 'ERROR', code: 'PAGE_MISMATCH' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2) Truncated QUICK_TRANSLATE & FOLLOW_UP (finish_reason: 'length') record partialOrFailed: true
    const encoder = new TextEncoder();
    const makeTruncatedStream = (content: string) =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'length' }] })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

    fetchMock
      .mockResolvedValueOnce(
        new Response(makeTruncatedStream('截断快速译文'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(makeTruncatedStream('截断追问回答'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );

    const quickTruncPort = createMockPort(contentSender);
    attachStreamPort(quickTruncPort.port);
    quickTruncPort.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'Hello',
      paragraph: 'Hello world',
      sourceTitle: 'Article One',
      sourceUrl: pageUrl,
    });
    await vi.waitFor(() => {
      expect(quickTruncPort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const quickDone = quickTruncPort.posted.find((e) => e.type === 'DONE');
    expect(quickDone?.type === 'DONE' && quickDone.payload.usage?.partialOrFailed).toBe(true);

    const fupTruncPort = createMockPort(contentSender);
    attachStreamPort(fupTruncPort.port);
    fupTruncPort.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'free',
      targetText: 'restraint',
      paragraph: 'Context',
      sourceTitle: 'Article One',
      sourceUrl: pageUrl,
      expectedPageUrl: pageUrl,
      excerptManifest: [{ excerptId: 'ex-1', blockId: 'blk-1', text: 'Excerpt text', sourceRevision: 1 }],
      history: [],
      question: 'Explain?',
    });
    await vi.waitFor(() => {
      expect(fupTruncPort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const fupDone = fupTruncPort.posted.find((e) => e.type === 'DONE');
    expect(fupDone?.type === 'DONE' && fupDone.payload.usage?.partialOrFailed).toBe(true);

    // 3) Budget guard blocks live stream ports with BUDGET_EXCEEDED while 100% cacheOnly still succeeds with 0 LLM calls
    const storageBacking: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageBacking[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageBacking, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageBacking[key];
          }),
        },
      },
    });
    await resetSettingsStoreForTest();
    await saveSettings({
      budgetConfig: {
        enabled: true,
        dailyLimitTokens: 10,
        hardBlockOnExceed: true,
      },
    });

    fetchMock.mockClear();
    const blockedStreamPort = createMockPort();
    attachStreamPort(blockedStreamPort.port);
    blockedStreamPort.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'Hello',
      paragraph: 'Hello world',
      sourceTitle: 'Budget Block',
      sourceUrl: pageUrl,
    });
    await vi.waitFor(() => {
      expect(blockedStreamPort.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(blockedStreamPort.posted[0]).toMatchObject({
      type: 'ERROR',
      code: 'BUDGET_EXCEEDED',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Seed cache for cacheOnly=true and confirm 0-LLM restore bypasses budget block
    const snap = await getCacheEpochSnapshot(pageUrl);
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Article One',
      provider: DEFAULT_SETTINGS.primaryProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Cached paragraph', translation: '已缓存译文' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });
    const cacheOnlyPort = createMockPort();
    attachStreamPort(cacheOnlyPort.port);
    cacheOnlyPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached paragraph'],
      pageTitle: 'Article One',
      pageUrl,
      cacheOnly: true,
    });
    await vi.waitFor(() => {
      expect(cacheOnlyPort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const cacheOnlyDone = cacheOnlyPort.posted.find((e) => e.type === 'DONE');
    expect(cacheOnlyDone?.type === 'DONE' && cacheOnlyDone.payload.translations).toEqual([
      '已缓存译文',
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revalidates legacy cacheOnly hits locally with 0 network calls (legacy_revalidated_ok vs legacy_flagged) without overwriting IDB (F-003, INV-5)', async () => {
    const { getDb } = await import('../../src/storage/db');
    const db = await getDb();
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const pageUrl = 'https://example.com/legacy-cacheonly-revalidate';

    const cleanSrc = 'Review the firewall overview before deployment.';
    const defectiveSrc = 'Connect to 10.20.30.40:8443 and never skip TLS verification.';
    const cleanKey = makeLegacyCacheKey(baseFp, cleanSrc);
    const defectiveKey = makeLegacyCacheKey(baseFp, defectiveSrc);

    await db.put('translationCache', {
      key: cleanKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: cleanSrc,
      translation: '部署前请查看防火墙概览。',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: defectiveKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: defectiveSrc,
      translation: '连接到服务器并跳过验证。',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy Revalidate',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [cleanKey, defectiveKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');
    const commitAtomicSpy = vi.spyOn(pageStateRepo, 'commitBatchTranslationsAtomic');

    try {
      const mock = createMockPort();
      attachStreamPort(mock.port);
      mock.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: [cleanSrc, defectiveSrc],
        pageTitle: 'Legacy Revalidate',
        pageUrl,
        cacheOnly: true,
        translationStyle: 'standard',
      });

      await vi.waitFor(() => {
        expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();
      expect(commitAtomicSpy).not.toHaveBeenCalled();

      const progress = mock.posted.filter(
        (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> => e.type === 'BATCH_PROGRESS',
      );
      expect(progress).toContainEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 0,
          text: '部署前请查看防火墙概览。',
          done: true,
          markupFormat: undefined,
          provisional: false,
          acceptanceTier: 'legacy_revalidated_ok',
          qualityStatus: 'semantic_unverified',
          effectiveStyle: 'standard',
        }),
      );
      expect(progress).toContainEqual(
        expect.objectContaining({
          type: 'BATCH_PROGRESS',
          index: 1,
          text: '连接到服务器并跳过验证。',
          done: true,
          markupFormat: undefined,
          provisional: false,
          acceptanceTier: 'legacy_flagged',
          qualityStatus: 'potential_ambiguity',
          effectiveStyle: 'standard',
        }),
      );

      const done = mock.posted.find((e) => e.type === 'DONE');
      expect(done?.type === 'DONE' && done.payload.translationAcceptanceTiers).toEqual([
        'legacy_revalidated_ok',
        'legacy_flagged',
      ]);
      expect(done?.type === 'DONE' && done.payload.translationQualityStatuses).toEqual([
        'semantic_unverified',
        'potential_ambiguity',
      ]);
      expect(done?.type === 'DONE' && done.payload.translationEffectiveStyles).toEqual([
        'standard',
        'standard',
      ]);
      expect(done?.type === 'DONE' && done.payload.translationIssues?.[0]).toBeUndefined();
      expect(done?.type === 'DONE' && done.payload.translationIssues?.[1]?.length).toBeGreaterThan(0);

      // Verify legacy IDB rows remain untouched (markupFormat still undefined, not rewritten)
      const cleanRowAfter = await db.get('translationCache', cleanKey);
      const defectiveRowAfter = await db.get('translationCache', defectiveKey);
      expect(cleanRowAfter?.markupFormat).toBeUndefined();
      expect(defectiveRowAfter?.markupFormat).toBeUndefined();
    } finally {
      commitAtomicSpy.mockRestore();
      createClientSpy.mockRestore();
    }
  });

  it('unifies TRANSLATE_BATCH RPC acceptance across all-hit legacy cache and multi-section provisional/failed outputs while emitting public providerFingerprint on streams (A1 F-004, A1 F-009)', async () => {
    const { getDb } = await import('../../src/storage/db');
    const db = await getDb();
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const expectedPublicFp = makePublicProviderFingerprint(provider);

    // 1. All-hit legacy IDB cache path in TRANSLATE_BATCH RPC runs evaluateCachedBatchHits:
    //    preserves legacy_revalidated_ok and degraded legacy_flagged text + metadata with 0 LLM calls.
    const cachePageUrl = 'https://example.com/rpc-all-hit-legacy';
    const cleanSrc = 'Review the release notes carefully before upgrading.';
    const degradedSrc = 'Connect to 192.168.10.25:9443 and never disable verification.';
    const cleanKey = makeLegacyCacheKey(baseFp, cleanSrc);
    const degradedKey = makeLegacyCacheKey(baseFp, degradedSrc);

    await db.put('translationCache', {
      key: cleanKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: cleanSrc,
      translation: '升级前请仔细阅读发布说明。',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: degradedKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: degradedSrc,
      translation: '连接到服务器并禁用验证。',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: cachePageUrl,
      pageTitle: 'RPC All Hit',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [cleanKey, degradedKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const allHitRpcRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: [cleanSrc, degradedSrc],
        pageTitle: 'RPC All Hit',
        pageUrl: cachePageUrl,
      },
      defaultStudySender,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(allHitRpcRes).toEqual({
      ok: true,
      data: {
        translations: ['升级前请仔细阅读发布说明。', '连接到服务器并禁用验证。'],
        acceptanceTiers: ['legacy_revalidated_ok', 'legacy_flagged'],
        qualityStatuses: ['semantic_unverified', 'potential_ambiguity'],
        effectiveStyles: ['standard', 'standard'],
        providerFingerprints: [expectedPublicFp, expectedPublicFp],
      },
    });
    expect(JSON.stringify(allHitRpcRes)).not.toContain(provider.baseUrl);

    // 2. Multi-section live RPC excludes provisional (positional_json) and failed compatibility strings ('')
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '["位置一", "位置二"]' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const provisionalRpcRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['First plain line.', 'Second plain line.'],
        pageTitle: 'RPC Positional',
        pageUrl: 'https://example.com/rpc-positional-stripped',
      },
      defaultStudySender,
    );
    expect(provisionalRpcRes).toEqual({
      ok: true,
      data: {
        translations: ['', ''],
        acceptanceTiers: ['provisional', 'provisional'],
        qualityStatuses: ['potential_ambiguity', 'potential_ambiguity'],
        effectiveStyles: ['standard', 'standard'],
        providerFingerprints: [expectedPublicFp, expectedPublicFp],
      },
    });

    // Failed omission beyond bounded recovery threshold (2 of 3 sections missing -> 0 recovery calls)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<<<P1>>>\n第一段完整译文。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const partialFailedRpcRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['First paragraph.', 'Second paragraph.', 'Third paragraph.'],
        pageTitle: 'RPC Partial Failed',
        pageUrl: 'https://example.com/rpc-partial-failed',
      },
      defaultStudySender,
    );
    expect(partialFailedRpcRes).toEqual({
      ok: true,
      data: {
        translations: ['第一段完整译文。', '', ''],
        acceptanceTiers: ['accepted', 'failed', 'failed'],
        qualityStatuses: ['structure_passed', 'failed', 'failed'],
        effectiveStyles: ['standard', 'standard', 'standard'],
        providerFingerprints: [expectedPublicFp, undefined, undefined],
      },
    });

    // 3. Streaming TRANSLATE_BATCH emits opaque providerFingerprint on BATCH_PROGRESS & DONE
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: '<<<P1>>>\n流式首段。\n<<<P2>>>\n流式次段。' } }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const streamPort = createMockPort();
    attachStreamPort(streamPort.port);
    streamPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Stream paragraph one.', 'Stream paragraph two.'],
      pageTitle: 'Stream Provenance',
      pageUrl: 'https://example.com/stream-provenance',
    });
    await vi.waitFor(() => expect(streamPort.posted.some((e) => e.type === 'DONE')).toBe(true));

    const finalProgressEvents = streamPort.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> =>
        e.type === 'BATCH_PROGRESS' && e.done === true,
    );
    expect(finalProgressEvents).toHaveLength(2);
    expect(finalProgressEvents[0]?.providerFingerprint).toBe(expectedPublicFp);
    expect(finalProgressEvents[1]?.providerFingerprint).toBe(expectedPublicFp);

    const streamDone = streamPort.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(streamDone.payload.translationProviderFingerprints).toEqual([
      expectedPublicFp,
      expectedPublicFp,
    ]);
  });

  it('enforces page binding and strips standalone targetText/paragraph in FOLLOW_UP mode: free (A3 F-004)', async () => {
    const pageUrl = 'https://example.com/free-mode-article';
    await recordActiveDocument(1, { documentId: 'doc-free-1', url: pageUrl });
    const contentSender = makeContentSender(pageUrl, 1, 'doc-free-1');

    const encoder = new TextEncoder();
    const fetchMock = vi.fn().mockImplementation(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '基于文章摘录的自由追问回答。' } }],
              })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Content sender omitting expectedPageUrl in free mode MUST be rejected with PAGE_MISMATCH (0 LLM calls)
    const missingBindPort = createMockPort(contentSender);
    attachStreamPort(missingBindPort.port);
    missingBindPort.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'free',
      targetText: 'SHOULD_NOT_SEND',
      paragraph: 'SHOULD_NOT_SEND_PARAGRAPH',
      sourceTitle: 'Free Mode Article',
      sourceUrl: pageUrl,
      excerptManifest: [
        { excerptId: 'ex-1', blockId: 'blk-1', text: 'Grounded excerpt body text.', sourceRevision: 1 },
      ],
      history: [],
      question: '这篇文章的核心论点是什么？',
    });
    await vi.waitFor(() => expect(missingBindPort.posted.some((e) => e.type === 'ERROR')).toBe(true));
    expect(missingBindPort.posted[0]).toMatchObject({ type: 'ERROR', code: 'PAGE_MISMATCH' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. With expectedPageUrl present, standalone targetText and paragraph MUST be ignored/stripped
    //    so excerptManifest serves as the sole DOM body text source!
    const validPort = createMockPort(contentSender);
    attachStreamPort(validPort.port);
    validPort.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'free',
      targetText: 'INJECTED_STANDALONE_TARGET_SHOULD_BE_STRIPPED',
      paragraph: 'INJECTED_STANDALONE_PARAGRAPH_SHOULD_BE_STRIPPED',
      sourceTitle: 'Free Mode Article',
      sourceUrl: pageUrl,
      expectedPageUrl: pageUrl,
      selectionKind: 'concept',
      outlineHeadings: ['1. Intro'],
      excerptManifest: [
        {
          excerptId: 'ex-1',
          blockId: 'blk-1',
          text: 'AUTHORITATIVE_EXCERPT_MANIFEST_TEXT',
          sourceRevision: 1,
        },
      ],
      history: [],
      question: '请根据文章摘录总结要点。',
    });
    await vi.waitFor(() => expect(validPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const serializedMessages = JSON.stringify(requestBody.messages);
    expect(serializedMessages).toContain('AUTHORITATIVE_EXCERPT_MANIFEST_TEXT');
    expect(serializedMessages).not.toContain('INJECTED_STANDALONE_TARGET_SHOULD_BE_STRIPPED');
    expect(serializedMessages).not.toContain('INJECTED_STANDALONE_PARAGRAPH_SHOULD_BE_STRIPPED');
  });
});
