import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import {
  markTabNavigated,
  recordActiveDocument,
  resetTrustStateForTest,
} from '../../src/background/trust';
import * as llmClientModule from '../../src/llm/client';
import * as pageStateRepo from '../../src/storage/page-state-repo';
import { getConcurrencySnapshot, resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { TASK_DEADLINE_GRACE_MS } from '../../src/background/tasks/task-manager';
import { LLM_DIAGNOSTIC_TIMEOUT_MS } from '../../src/shared/validation/limits';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageTranslationState,
  getTranslationCacheCount,
  savePageTranslationState,
} from '../../src/storage/page-state-repo';
import {
  getGlobalUsageSummary,
  getPageUsageSummary,
  recordUsageEvent,
} from '../../src/storage/usage-repo';
import {
  DEFAULT_SETTINGS,
  type AdminSettingsView,
  type PublicSettings,
} from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { makeCacheKey } from '../../src/storage/translation-cache-repo';

const EXT_ID = 'test-id';

function makeTab(url: string, id = 1): chrome.tabs.Tab {
  return {
    id,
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
  };
}

const defaultStudySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#settings`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 12),
};

const defaultPopupSender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/popup.html`,
};

function makeContentSender(
  url: string,
  tabId = 5,
  documentId = 'doc-1',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

describe('background router RPC', () => {
  const storageMap: Record<string, unknown> = {};
  let updateDynamicRules: ReturnType<typeof vi.fn>;
  let tabsQuery: ReturnType<typeof vi.fn>;
  let tabsCreate: ReturnType<typeof vi.fn>;
  let tabsUpdate: ReturnType<typeof vi.fn>;
  let tabsReload: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

    updateDynamicRules = vi.fn().mockResolvedValue(undefined);
    tabsQuery = vi.fn().mockResolvedValue([]);
    tabsCreate = vi.fn().mockResolvedValue({ id: 99 });
    tabsUpdate = vi.fn().mockResolvedValue({});
    tabsReload = vi.fn().mockResolvedValue(undefined);

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn().mockResolvedValue([]),
        updateDynamicRules,
        RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
        HeaderOperation: { REMOVE: 'remove' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      },
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      tabs: {
        query: tabsQuery,
        create: tabsCreate,
        update: tabsUpdate,
        reload: tabsReload,
      },
    });
  });

  it('saves settings (syncing DNR) and proxies word/sentence CRUD and stats', async () => {
    const saved = await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
          primaryProvider: {
            id: 'local-magpie',
            name: 'Magpie',
            type: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:9000/v1',
            apiKey: '',
            model: 'sol6.2',
            stripOriginHeader: true,
          },
        },
      },
      defaultStudySender,
    );
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      const admin = saved.data as AdminSettingsView;
      expect(admin.primaryProvider.baseUrl).toBe('http://127.0.0.1:9000/v1');
      expect('apiKey' in admin.primaryProvider).toBe(false);
    }
    expect(updateDynamicRules).toHaveBeenCalledTimes(1);

    const upserted = await handleRuntimeMessage(
      {
        type: 'UPSERT_WORD_SENSE',
        input: {
          lemma: 'subtle',
          displayWord: 'subtle',
          wordForm: 'subtle',
          inflections: ['subtle'],
          contextMeaning: '微妙的；克制的',
          nuanceNote: '',
          otherSenses: [],
          distractors: [{ meaning: '明显的', distinctionNote: '相反' }],
          originalSentence: 'A subtle shift in tone.',
          surroundingParagraph: 'A subtle shift in tone.',
          sourceUrl: 'https://example.com/1',
          sourceTitle: 'Tone',
        },
      },
      defaultStudySender,
    );
    expect(upserted.ok).toBe(true);

    const stats = await handleRuntimeMessage({ type: 'GET_STATS' }, defaultStudySender);
    expect(stats.ok).toBe(true);
    if (stats.ok) {
      expect(stats.data).toMatchObject({ wordCount: 1, sentenceCount: 0 });
    }
  });

  it('opens Quiet Study tab or focuses existing one with hash', async () => {
    const res1 = await handleRuntimeMessage(
      { type: 'OPEN_STUDY_TAB', hash: 'settings' },
      defaultPopupSender,
    );
    expect(res1.ok).toBe(true);
    expect(tabsCreate).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/study.html#settings',
    });

    tabsQuery.mockResolvedValue([{ id: 7, url: 'chrome-extension://test-id/study.html#puzzle' }]);
    const res2 = await handleRuntimeMessage(
      { type: 'OPEN_STUDY_TAB', hash: 'notebook' },
      defaultPopupSender,
    );
    expect(res2.ok).toBe(true);
    expect(tabsUpdate).toHaveBeenCalledWith(7, {
      active: true,
      url: 'chrome-extension://test-id/study.html#notebook',
    });
  });

  it('uses fastTranslationProvider when configured for TRANSLATE_BATCH', async () => {
    await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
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
      },
      defaultStudySender,
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: '["你好世界"]' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Hello world'],
        pageTitle: 'Test',
      },
      defaultStudySender,
    );
    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:7777/v1/chat/completions');
    if (res.ok) {
      expect(res.data).toMatchObject({
        translations: ['你好世界'],
        acceptanceTiers: ['accepted'],
      });
    }

    // Second call with same text & provider model should hit IndexedDB cache without fetching
    fetchMock.mockClear();
    const resCached = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Hello world'],
        pageTitle: 'Test',
      },
      defaultStudySender,
    );
    expect(resCached.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    if (resCached.ok) {
      expect(resCached.data).toMatchObject({
        translations: ['你好世界'],
        acceptanceTiers: ['accepted'],
      });
    }
  });

  it('allows study.html (with sender.tab) and popup.html (without sender.tab) on global usage and cache routes', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const snap = await getCacheEpochSnapshot('https://example.com/a');
    await commitBatchTranslationsAtomic({
      pageUrl: 'https://example.com/a',
      pageTitle: 'Page A',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Hello', translation: '你好' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });
    await recordUsageEvent({
      pageUrl: 'https://example.com/a',
      pageTitle: 'Page A',
      model: provider.model,
      kind: 'TRANSLATE_BATCH',
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      usageSource: 'api',
      estimatedCostUsd: 0,
      pricingStatus: 'local-free',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
    });

    const studySender: chrome.runtime.MessageSender = {
      id: 'test-id',
      url: 'chrome-extension://test-id/study.html#settings',
      tab: makeTab('chrome-extension://test-id/study.html#settings', 12),
    };
    const popupSender: chrome.runtime.MessageSender = {
      id: 'test-id',
      url: 'chrome-extension://test-id/popup.html',
    };

    const seedStateAndUsage = async () => {
      const s = await getCacheEpochSnapshot('https://example.com/a');
      await commitBatchTranslationsAtomic({
        pageUrl: 'https://example.com/a',
        pageTitle: 'Page A',
        provider,
        hitKeys: [],
        newEntries: [{ sourceText: 'Hello', translation: '你好' }],
        bypassCache: false,
        startGlobalClearVersion: s.startGlobalClearVersion,
        startNextEpoch: s.startNextEpoch,
        startPageEpoch: s.startPageEpoch,
      });
      await recordUsageEvent({
        pageUrl: 'https://example.com/a',
        pageTitle: 'Page A',
        model: provider.model,
        kind: 'TRANSLATE_BATCH',
        promptTokens: 10,
        completionTokens: 20,
        totalTokens: 30,
        usageSource: 'api',
        estimatedCostUsd: 0,
        pricingStatus: 'local-free',
        cacheHitCount: 0,
        savedEstimatedTokens: 0,
      });
    };

    for (const trustedSender of [studySender, popupSender]) {
      const summaryRes = await handleRuntimeMessage(
        { type: 'GET_USAGE_SUMMARY', limit: 10 },
        trustedSender,
      );
      expect(summaryRes.ok).toBe(true);
      if (summaryRes.ok) {
        expect((summaryRes.data as { totals: { totalTokens: number } }).totals.totalTokens).toBe(30);
      }

      const statsRes = await handleRuntimeMessage(
        { type: 'GET_TRANSLATION_CACHE_STATS' },
        trustedSender,
      );
      expect(statsRes.ok).toBe(true);
      if (statsRes.ok) {
        expect(statsRes.data).toEqual({ count: 1 });
      }

      const clearCacheRes = await handleRuntimeMessage(
        { type: 'CLEAR_ALL_TRANSLATION_CACHE' },
        trustedSender,
      );
      expect(clearCacheRes.ok).toBe(true);
      expect(await getTranslationCacheCount()).toBe(0);

      const clearUsageRes = await handleRuntimeMessage({ type: 'CLEAR_USAGE_LOGS' }, trustedSender);
      expect(clearUsageRes.ok).toBe(true);
      expect((await getGlobalUsageSummary(10)).totals.totalTokens).toBe(0);

      await seedStateAndUsage();
    }
  });

  it('rejects host content scripts with FORBIDDEN on all global routes without mutating data', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const snap = await getCacheEpochSnapshot('https://tryhackme.com/room/1');
    await commitBatchTranslationsAtomic({
      pageUrl: 'https://tryhackme.com/room/1',
      pageTitle: 'Room 1',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Keep me', translation: '保留我' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });
    await recordUsageEvent({
      pageUrl: 'https://tryhackme.com/room/1',
      pageTitle: 'Room 1',
      model: provider.model,
      kind: 'WORD_LOOKUP',
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
      usageSource: 'api',
      estimatedCostUsd: 0,
      pricingStatus: 'local-free',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
    });

    const contentSender = makeContentSender('https://tryhackme.com/room/1', 5, 'doc-global');

    for (const req of [
      { type: 'GET_USAGE_SUMMARY' as const },
      { type: 'CLEAR_USAGE_LOGS' as const },
      { type: 'CLEAR_ALL_TRANSLATION_CACHE' as const },
      { type: 'GET_TRANSLATION_CACHE_STATS' as const },
    ]) {
      const res = await handleRuntimeMessage(req, contentSender);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    expect(await getTranslationCacheCount()).toBe(1);
    expect((await getGlobalUsageSummary(10)).totals.totalTokens).toBe(20);
  });

  it('binds SAVE_PAGE_TRANSLATION_STATE and CLEAR_PAGE_TRANSLATION_CACHE strictly to sender.tab.url', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const fp = makeProviderFingerprint(provider);
    const room1 = 'https://tryhackme.com/room/1';
    const room2 = 'https://tryhackme.com/room/2';

    await savePageTranslationState({
      pageUrl: room1,
      pageTitle: 'Room 1',
      mode: 'bilingual',
      provider,
    });
    const snap1 = await getCacheEpochSnapshot(room1);
    await commitBatchTranslationsAtomic({
      pageUrl: room1,
      pageTitle: 'Room 1',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Room1 text', translation: '房间1' }],
      bypassCache: false,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
    });

    await savePageTranslationState({
      pageUrl: room2,
      pageTitle: 'Room 2',
      mode: 'bilingual',
      provider,
    });
    const snap2 = await getCacheEpochSnapshot(room2);
    await commitBatchTranslationsAtomic({
      pageUrl: room2,
      pageTitle: 'Room 2',
      provider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Room2 text', translation: '房间2' }],
      bypassCache: false,
      startGlobalClearVersion: snap2.startGlobalClearVersion,
      startNextEpoch: snap2.startNextEpoch,
      startPageEpoch: snap2.startPageEpoch,
    });

    const contentSender = makeContentSender(room1, 5, 'doc-room1');
    await recordActiveDocument(5, { documentId: 'doc-room1', url: room1 });

    // Spoofed same-origin write to room2 from tab at room1 is rejected fail-closed (PAGE_MISMATCH)
    const spoofSaveRes = await handleRuntimeMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: room2,
        pageTitle: 'Spoofed Room 2',
        mode: 'chinese',
      },
      contentSender,
    );
    expect(spoofSaveRes).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });
    expect((await getPageTranslationState(room1, provider))?.mode).toBe('bilingual');
    expect((await getPageTranslationState(room2, provider))?.mode).toBe('bilingual');

    // Valid write to own URL room1 succeeds without affecting room2
    const saveRes = await handleRuntimeMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: room1,
        pageTitle: 'Room 1',
        mode: 'chinese',
      },
      contentSender,
    );
    expect(saveRes.ok).toBe(true);
    if (saveRes.ok) {
      expect(Object.keys(saveRes.data as Record<string, unknown>).sort()).toEqual([
        'mode',
        'updatedAt',
      ]);
    }
    expect((await getPageTranslationState(room1, provider))?.mode).toBe('chinese');
    expect((await getPageTranslationState(room2, provider))?.mode).toBe('bilingual');

    // Spoofed same-origin clear of room2 from tab at room1 is rejected fail-closed (PAGE_MISMATCH)
    const spoofClearRes = await handleRuntimeMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: room2,
      },
      contentSender,
    );
    expect(spoofClearRes).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    // Valid clear of own URL room1 clears room1 without touching room2
    const clearRes = await handleRuntimeMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: room1,
      },
      contentSender,
    );
    expect(clearRes.ok).toBe(true);
    expect((await getPageTranslationState(room1, provider))?.cachedKeys).toEqual([]);
    const state2 = await getPageTranslationState(room2, provider);
    expect(state2?.cachedKeys).toContain(makeCacheKey(fp, 'Room2 text'));
    expect(state2?.hasLiveCache).toBe(true);

    // Own URL read succeeds and returns projected ContentPageTranslationStateView (zero providerFingerprint/cachedKeys/styleBuckets);
    // mismatched same-origin, cross-origin, and blob: spoofs are rejected fail-closed
    const readOwn = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: room1 },
      contentSender,
    );
    expect(readOwn.ok).toBe(true);
    if (readOwn.ok) {
      expect(readOwn.data).toMatchObject({
        mode: 'chinese',
        hasLiveCache: false,
        liveCacheCount: 0,
        matchesActiveProvider: true,
      });
      expect(Object.keys(readOwn.data as Record<string, unknown>).sort()).toEqual([
        'hasLiveCache',
        'liveCacheCount',
        'matchesActiveProvider',
        'mode',
        'updatedAt',
      ]);
    }

    const readOtherPage = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: room2 },
      contentSender,
    );
    expect(readOtherPage).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    const readCrossOrigin = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: 'https://evil.example/other' },
      contentSender,
    );
    expect(readCrossOrigin).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    // blob: URL carrying matching web origin must NOT bypass origin check
    const readBlobSpoof = await handleRuntimeMessage(
      {
        type: 'GET_PAGE_TRANSLATION_STATE',
        pageUrl: 'blob:https://tryhackme.com/https://evil.example/room/2',
      },
      contentSender,
    );
    expect(readBlobSpoof).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });
  });

  it('records usage on TEST_CONNECTION and atomically updates page cache + usage on router TRANSLATE_BATCH', async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const userPrompt: string = body.messages?.[body.messages.length - 1]?.content ?? '';
      if (userPrompt === 'Reply with OK.') {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' } }],
            usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '<<<P1>>>\n新译文1' } }],
              })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 45, completion_tokens: 15, total_tokens: 60 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      expect(url).toContain('/chat/completions');
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const testRes = await handleRuntimeMessage(
      {
        type: 'TEST_CONNECTION',
        provider: DEFAULT_SETTINGS.primaryProvider,
      },
      defaultStudySender,
    );
    expect(testRes.ok).toBe(true);
    if (testRes.ok) {
      expect(testRes.data).toMatchObject({
        ok: true,
        usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10, source: 'api' },
      });
    }

    const rawUrl = 'https://docs.example.com/guide?utm_source=abc#section';
    const batchRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Guide paragraph'],
        pageTitle: 'Guide',
        pageUrl: rawUrl,
      },
      defaultStudySender,
    );
    expect(batchRes.ok).toBe(true);
    if (batchRes.ok) {
      expect(batchRes.data).toMatchObject({
        translations: ['新译文1'],
        acceptanceTiers: ['accepted'],
      });
    }

    const pageState = await getPageTranslationState(
      'https://docs.example.com/guide',
      DEFAULT_SETTINGS.primaryProvider,
    );
    expect(pageState?.hasLiveCache).toBe(true);
    expect(pageState?.liveCacheCount).toBe(1);

    const pageUsage = await getPageUsageSummary('https://docs.example.com/guide');
    expect(pageUsage.totalTokens).toBe(60);
    expect(pageUsage.requestCount).toBe(1);

    const globalSummary = await getGlobalUsageSummary(10);
    expect(globalSummary.totals.totalTokens).toBe(70);
    expect(globalSummary.totals.requestCount).toBe(2);

    // bypassCache forces LLM refetch instead of reusing cached entry
    fetchMock.mockClear();
    const bypassRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Guide paragraph'],
        pageTitle: 'Guide',
        pageUrl: rawUrl,
        bypassCache: true,
      },
      defaultStudySender,
    );
    expect(bypassRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('updates dock preferences via SET_DOCK_DOMAIN_HIDDEN, SET_FLOATING_DOCK_TOP_RATIO, and SET_SHOW_FLOATING_DOCK', async () => {
    const r1 = await handleRuntimeMessage(
      {
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain: 'Example.COM',
        hidden: true,
      },
      defaultPopupSender,
    );
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect((r1.data as PublicSettings).hiddenDockDomains).toEqual(['example.com']);
    }

    const r2 = await handleRuntimeMessage(
      {
        type: 'SET_FLOATING_DOCK_TOP_RATIO',
        ratio: 0.45,
      },
      defaultPopupSender,
    );
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect((r2.data as PublicSettings).floatingDockTopRatio).toBe(0.45);
    }

    const r3 = await handleRuntimeMessage(
      {
        type: 'SET_SHOW_FLOATING_DOCK',
        show: false,
      },
      defaultPopupSender,
    );
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect((r3.data as PublicSettings).showFloatingDock).toBe(false);
    }
  });

  it('background entrypoint forwards sender to handleRuntimeMessage and reloads open study.html tabs on update', async () => {
    vi.resetModules();
    const onInstalledListeners: Array<(details: { reason: string }) => void> = [];
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (res: unknown) => void,
      ) => boolean
    > = [];
    tabsQuery.mockResolvedValue([
      makeTab('chrome-extension://test-id/study.html#settings', 21),
      makeTab('chrome-extension://test-id/study.html#puzzle', 22),
    ]);

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn().mockResolvedValue([]),
        updateDynamicRules,
        RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
        HeaderOperation: { REMOVE: 'remove' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      },
      runtime: {
        id: 'test-id',
        getURL: (p: string) => `chrome-extension://test-id/${p}`,
        onInstalled: {
          addListener: (fn: (details: { reason: string }) => void) =>
            onInstalledListeners.push(fn),
        },
        onStartup: { addListener: vi.fn() },
        onMessage: {
          addListener: (
            fn: (
              msg: unknown,
              sender: chrome.runtime.MessageSender,
              sendResponse: (res: unknown) => void,
            ) => boolean,
          ) => onMessageListeners.push(fn),
        },
        onConnect: { addListener: vi.fn() },
      },
      tabs: {
        query: tabsQuery,
        create: tabsCreate,
        update: tabsUpdate,
        reload: tabsReload,
      },
      commands: {
        onCommand: { addListener: vi.fn() },
      },
    });

    await import('../../src/background/index');

    expect(onInstalledListeners).toHaveLength(1);
    onInstalledListeners[0]({ reason: 'update' });

    await vi.waitFor(() => {
      expect(tabsQuery).toHaveBeenCalledWith({
        url: 'chrome-extension://test-id/study.html*',
      });
      expect(tabsReload).toHaveBeenCalledWith(21);
      expect(tabsReload).toHaveBeenCalledWith(22);
    });

    const response = await new Promise<unknown>((resolve) => {
      onMessageListeners[0](
        { type: 'GET_USAGE_SUMMARY' },
        {
          id: 'test-id',
          frameId: 0,
          url: 'https://tryhackme.com/room/1',
          tab: makeTab('https://tryhackme.com/room/1', 5),
        },
        resolve,
      );
    });
    expect(response).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('rejects unattributed TRANSLATE_BATCH cache write if clearAllTranslationCache ran mid-flight (F-005)', async () => {
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const batchPromise = handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Unattributed paragraph before clearAll'],
        pageTitle: 'No URL',
      },
      defaultStudySender,
    );

    await vi.waitFor(() => {
      expect(typeof resolveFetch).toBe('function');
    });

    await handleRuntimeMessage({ type: 'CLEAR_ALL_TRANSLATION_CACHE' }, defaultStudySender);

    resolveFetch(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<<<P1>>>\n清空前旧译文' } }],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await batchPromise;
    expect(res.ok).toBe(true);
    expect(await getTranslationCacheCount()).toBe(0);
  });

  it('prevents a stale pre-switch provider-A TRANSLATE_BATCH from migrating a page row back after settings switched to provider B (F-012)', async () => {
    const pageUrl = 'https://docs.example.com/switch-race';
    const providerA = DEFAULT_SETTINGS.primaryProvider;
    const providerB = {
      ...DEFAULT_SETTINGS.primaryProvider,
      id: 'provider-b',
      name: 'Provider B',
      baseUrl: 'http://127.0.0.1:4567/v1',
      model: 'model-b',
    };

    // Start on Provider A with an existing page row on A
    await savePageTranslationState({
      pageUrl,
      pageTitle: 'Switch Race',
      mode: 'bilingual',
      provider: providerA,
      now: 100,
    });

    let resolveFetchA!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('127.0.0.1:3425')) {
          return new Promise<Response>((resolve) => {
            resolveFetchA = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '<<<P1>>>\nB译文' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }),
    );

    // Pre-switch request A starts before provider switch
    const batchAPromise = handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Old A paragraph'],
        pageTitle: 'Switch Race',
        pageUrl,
      },
      defaultStudySender,
    );

    await vi.waitFor(() => {
      expect(typeof resolveFetchA).toBe('function');
    });

    // User switches settings to Provider B and translates under B (migrating page row to B)
    await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: { primaryProvider: providerB },
      },
      defaultStudySender,
    );
    const batchBRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Fresh B paragraph'],
        pageTitle: 'Switch Race',
        pageUrl,
      },
      defaultStudySender,
    );
    expect(batchBRes.ok).toBe(true);

    // Now the stale Provider A fetch finally resolves -> must NOT migrate page row back to A or pollute cache
    resolveFetchA(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<<<P1>>>\n陈旧A译文' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const batchARes = await batchAPromise;
    expect(batchARes.ok).toBe(true);

    const finalStateB = await getPageTranslationState(pageUrl, providerB);
    expect(finalStateB?.matchesActiveProvider).toBe(true);
    expect(finalStateB?.providerFingerprint).toBe(makeProviderFingerprint(providerB));
    expect(finalStateB?.liveCacheCount).toBe(1);
    expect(await getTranslationCacheCount()).toBe(1);
  });

  it('fails closed in commitBatchCache when loadSettings throws before commit (F-012)', async () => {
    const { commitBatchCache } = await import('../../src/background/batch-cache');
    const pageUrl = 'https://docs.example.com/fail-closed';
    const providerA = DEFAULT_SETTINGS.primaryProvider;
    const providerB = {
      ...DEFAULT_SETTINGS.primaryProvider,
      id: 'provider-b',
      name: 'Provider B',
      baseUrl: 'http://127.0.0.1:4567/v1',
      model: 'model-b',
    };

    await savePageTranslationState({
      pageUrl,
      pageTitle: 'Fail Closed',
      mode: 'bilingual',
      provider: providerB,
      now: 100,
    });
    const snap = await getCacheEpochSnapshot(pageUrl);

    // Simulate storage read error during provider verification
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('storage unavailable'),
    );

    await commitBatchCache({
      pageUrl,
      pageTitle: 'Fail Closed',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Should not migrate', translation: '不应回迁' }],
      bypassCache: false,
      epochSnap: snap,
    });

    const state = await getPageTranslationState(pageUrl, providerB);
    expect(state?.matchesActiveProvider).toBe(true);
    expect(state?.providerFingerprint).toBe(makeProviderFingerprint(providerB));
    expect(await getTranslationCacheCount()).toBe(0);
  });

  it('supports atomic SET_TRANSLATION_STYLE / SET_HIGHLIGHT_KEY_POINTS, increments profileGeneration, and fences delayed A->B->A clears & commits (F-003, F-004, F-005)', async () => {
    const { commitBatchCache, prepareBatchTranslation } = await import(
      '../../src/background/batch-cache'
    );
    const { getDb } = await import('../../src/storage/db');

    const pageX = 'https://docs.example.com/page-x';
    const pageY = 'https://docs.example.com/page-y';
    const providerA = DEFAULT_SETTINGS.primaryProvider;
    const baseFpA = makeProviderFingerprint(providerA);

    // Toggle highlightKeyPoints does NOT bump profileGeneration
    const hlRes = await handleRuntimeMessage(
      {
        type: 'SET_HIGHLIGHT_KEY_POINTS',
        enabled: false,
      },
      defaultStudySender,
    );
    expect(hlRes.ok).toBe(true);
    if (hlRes.ok) {
      const s = hlRes.data as PublicSettings;
      expect(s.highlightKeyPoints).toBe(false);
      expect(s.profileGeneration).toBe(0);
    }

    // Prepare batch at standard gen 0
    const prepGen0 = await prepareBatchTranslation({
      texts: ['Old generation paragraph'],
      pageUrl: pageX,
      provider: providerA,
      translationStyle: 'standard',
      bypassCache: false,
    });
    expect(prepGen0?.epochSnap?.startProfileGeneration).toBe(0);

    // Switch standard (gen 0) -> concise (gen 1) -> standard (gen 2), simulating interrupted mirror on gen 1
    const toConcise = await handleRuntimeMessage(
      {
        type: 'SET_TRANSLATION_STYLE',
        style: 'concise',
      },
      defaultStudySender,
    );
    expect(toConcise.ok).toBe(true);
    if (toConcise.ok) {
      expect((toConcise.data as PublicSettings).profileGeneration).toBe(1);
    }

    // Corrupt cacheMeta back to stale gen 0 to simulate crash before mirror update on B
    const db = await getDb();
    const meta = await db.get('cacheMeta', 'singleton');
    if (meta) {
      await db.put('cacheMeta', {
        ...meta,
        activeProfileGeneration: 0,
        activeProfileFingerprint: baseFpA,
      });
    }

    // Switch back concise -> standard (gen 2)
    const backToStd = await handleRuntimeMessage(
      {
        type: 'SET_TRANSLATION_STYLE',
        style: 'standard',
      },
      defaultStudySender,
    );
    expect(backToStd.ok).toBe(true);
    if (backToStd.ok) {
      expect((backToStd.data as PublicSettings).profileGeneration).toBe(2);
    }

    // Obsolete gen 0 standard commit MUST be rejected even though style returned to standard (F-004 A->B->A)
    await commitBatchCache({
      pageUrl: pageX,
      pageTitle: 'Page X',
      provider: providerA,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [{ sourceText: 'Old generation paragraph', translation: '过期代次译文' }],
      bypassCache: false,
      epochSnap: prepGen0!.epochSnap,
    });
    expect(await getTranslationCacheCount()).toBe(0);

    // Delayed clear carrying old gen 0 MUST fail PROFILE_MISMATCH (F-005)
    await recordActiveDocument(5, { documentId: 'doc-x', url: pageX });
    const staleClear = await handleRuntimeMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: pageX,
        expectedPageUrl: pageX,
        expectedProviderFingerprint: baseFpA,
        translationStyle: 'standard',
        expectedProfileGeneration: 0,
      },
      makeContentSender(pageX, 5, 'doc-x'),
    );
    expect(staleClear.ok).toBe(false);
    if (!staleClear.ok) {
      expect(staleClear.code).toBe('PROFILE_MISMATCH');
    }

    // Delayed scoped clear from pageX arriving after tab navigated to pageY MUST fail PAGE_MISMATCH
    await recordActiveDocument(5, { documentId: 'doc-y', url: pageY });
    const wrongPageClear = await handleRuntimeMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: pageX,
        expectedPageUrl: pageX,
        expectedProviderFingerprint: baseFpA,
        translationStyle: 'standard',
        expectedProfileGeneration: 2,
      },
      makeContentSender(pageY, 5, 'doc-y'),
    );
    expect(wrongPageClear.ok).toBe(false);
    if (!wrongPageClear.ok) {
      expect(wrongPageClear.code).toBe('PAGE_MISMATCH');
    }

    // Stale SAVE_PAGE_TRANSLATION_STATE carrying old gen 0 is also rejected
    await recordActiveDocument(5, { documentId: 'doc-x', url: pageX });
    const staleSave = await handleRuntimeMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: pageX,
        expectedPageUrl: pageX,
        pageTitle: 'Page X',
        mode: 'bilingual',
        expectedProviderFingerprint: baseFpA,
        translationStyle: 'standard',
        expectedProfileGeneration: 0,
      },
      makeContentSender(pageX, 5, 'doc-x'),
    );
    expect(staleSave.ok).toBe(false);
    if (!staleSave.ok) {
      expect(staleSave.code).toBe('PROFILE_MISMATCH');
    }
  });

  it('rejects TRANSLATE_BATCH RPC with STALE_DOCUMENT without calling LLM or committing cache if tab navigates mid-flight during async preparation (B2-F-003)', async () => {
    const pageUrl = 'https://docs.example.com/mid-flight-nav';
    const provider = DEFAULT_SETTINGS.primaryProvider;

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');

    try {
      // Case 1: Live LLM path — tab navigates while ensureDnrReady (updateDynamicRules) is pending
      let resolveDnrUpdate!: () => void;
      updateDynamicRules.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveDnrUpdate = resolve;
          }),
      );

      await recordActiveDocument(5, { documentId: 'doc-nav-live', url: pageUrl });
      const livePromise = handleRuntimeMessage(
        {
          type: 'TRANSLATE_BATCH',
          texts: ['Uncached paragraph needing LLM'],
          pageTitle: 'Mid-flight Nav Live',
          pageUrl,
          expectedPageUrl: pageUrl,
        },
        makeContentSender(pageUrl, 5, 'doc-nav-live'),
      );

      await vi.waitFor(() => {
        expect(updateDynamicRules).toHaveBeenCalledTimes(1);
      });

      await markTabNavigated(5);
      resolveDnrUpdate();

      const liveRes = await livePromise;
      expect(liveRes).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();

      // Case 2: Cache-hit-only path — tab navigates while prepareBatchTranslation is pending
      const snap = await getCacheEpochSnapshot(pageUrl);
      await commitBatchTranslationsAtomic({
        pageUrl,
        pageTitle: 'Mid-flight Nav Cache',
        provider,
        hitKeys: [],
        newEntries: [{ sourceText: 'Cached paragraph', translation: '已缓存译文' }],
        bypassCache: false,
        startGlobalClearVersion: snap.startGlobalClearVersion,
        startNextEpoch: snap.startNextEpoch,
        startPageEpoch: snap.startPageEpoch,
      });

      await recordActiveDocument(5, { documentId: 'doc-nav-cache', url: pageUrl });
      const origGetEpoch = pageStateRepo.getCacheEpochSnapshot;
      const epochSpy = vi
        .spyOn(pageStateRepo, 'getCacheEpochSnapshot')
        .mockImplementationOnce(async (...args) => {
          const snapshot = await origGetEpoch(...args);
          await markTabNavigated(5);
          return snapshot;
        });
      const commitSpy = vi.spyOn(pageStateRepo, 'commitBatchTranslationsAtomic');

      try {
        const cacheRes = await handleRuntimeMessage(
          {
            type: 'TRANSLATE_BATCH',
            texts: ['Cached paragraph'],
            pageTitle: 'Mid-flight Nav Cache',
            pageUrl,
            expectedPageUrl: pageUrl,
          },
          makeContentSender(pageUrl, 5, 'doc-nav-cache'),
        );
        expect(epochSpy).toHaveBeenCalledTimes(1);
        expect(cacheRes).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
        expect(commitSpy).not.toHaveBeenCalled();
      } finally {
        commitSpy.mockRestore();
        epochSpy.mockRestore();
      }

      expect(fetchMock).not.toHaveBeenCalled();
      expect(createClientSpy).not.toHaveBeenCalled();
      expect((await getPageUsageSummary(pageUrl)).requestCount).toBe(0);
    } finally {
      createClientSpy.mockRestore();
    }
  });

  it('settles TEST_CONNECTION with TASK_TIMEOUT and releases its slot when pre-transport DNR work stalls', async () => {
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
      const resPromise = handleRuntimeMessage(
        {
          type: 'TEST_CONNECTION',
          provider: {
            id: 'local-magpie',
            name: 'Local',
            type: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:3425/v1',
            model: 'codex/gpt-6.2-sol',
            stripOriginHeader: true,
          },
          slot: 'primary',
          apiKeyAction: { mode: 'keep' },
        },
        defaultStudySender,
      );

      // Flush microtasks until diagnostic slot is acquired and stalled inside ensureDnrReady
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
      expect(getConcurrencySnapshot().diagnosticActive).toBe(1);
      expect(getConcurrencySnapshot().globalActive).toBe(1);

      await vi.advanceTimersByTimeAsync(LLM_DIAGNOSTIC_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS + 10);

      const res = await resPromise;
      expect(res).toMatchObject({ ok: false, code: 'TASK_TIMEOUT' });
      expect(getConcurrencySnapshot().diagnosticActive).toBe(0);
      expect(getConcurrencySnapshot().globalActive).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
