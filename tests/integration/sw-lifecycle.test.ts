import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConcurrencySnapshot, resetConcurrencyForTest } from '../../src/background/concurrency';
import {
  DNR_COMMITTED_ID_BASE,
  DNR_TEMP_ID_BASE,
  ensureDnrReady,
  resetDnrStateForTest,
  syncOriginStripRules,
} from '../../src/background/dnr';
import {
  clearRouterTabState,
  handleRuntimeMessage,
  resetRouterStateForTest,
} from '../../src/background/router';
import { defaultTaskManager } from '../../src/background/tasks/task-manager';
import {
  clearActiveDocumentForTab,
  ensureTrustStateLoaded,
  getTrackedActiveDocumentForTab,
  isDocumentCurrentForTab,
  issueEncounterToken,
  markTabNavigated,
  recordActiveDocument,
  resetTrustStateForTest,
  revokeTabTokens,
  simulateWorkerRestartForTest,
  verifyEncounterToken,
} from '../../src/background/trust';
import { openBgStream, sendBgMessage } from '../../src/shared/messaging';
import type { AdminSettingsView } from '../../src/shared/types/settings';
import { resetDbForTest } from '../../src/storage/db';
import {
  ensureSettingsInitialized,
  loadPublicSettings,
  resetSettingsStoreForTest,
  savePublicSettings,
} from '../../src/storage/settings-store';
import { getWordByLemma, upsertWordSense } from '../../src/storage/word-repo';

const EXT_ID = 'luminaread-sw-lifecycle-ext';

interface StatefulChromeEnv {
  localStorageMap: Record<string, unknown>;
  sessionStorageMap: Record<string, unknown>;
  getRules: () => chrome.declarativeNetRequest.Rule[];
  setRules: (next: chrome.declarativeNetRequest.Rule[]) => void;
  updateDynamicRules: ReturnType<typeof vi.fn>;
  getDynamicRules: ReturnType<typeof vi.fn>;
  permissionsContains: ReturnType<typeof vi.fn>;
}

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

function createStudySender(): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    url: `chrome-extension://${EXT_ID}/study.html#settings`,
    tab: makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 10),
  };
}

function installStatefulChromeEnv(grantedOrigins: string[]): StatefulChromeEnv {
  const localStorageMap: Record<string, unknown> = {};
  const sessionStorageMap: Record<string, unknown> = {};
  let dynamicRules: chrome.declarativeNetRequest.Rule[] = [];

  const getDynamicRules = vi.fn(async () => dynamicRules.map((rule) => structuredClone(rule)));
  const updateDynamicRules = vi.fn(
    async (opts: {
      removeRuleIds?: number[];
      addRules?: chrome.declarativeNetRequest.Rule[];
    }) => {
      const removeSet = new Set(opts.removeRuleIds ?? []);
      dynamicRules = dynamicRules.filter((rule) => !removeSet.has(rule.id));
      if (opts.addRules) {
        dynamicRules.push(...opts.addRules.map((rule) => structuredClone(rule)));
      }
    },
  );

  const grantedSet = new Set(grantedOrigins);
  const permissionsContains = vi.fn(async (query: { origins?: string[] }) => {
    const origins = query.origins ?? [];
    return origins.every((origin) => grantedSet.has(origin));
  });

  vi.stubGlobal('chrome', {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
    },
    storage: {
      local: {
        get: vi.fn(async (key?: string | string[] | null) => {
          if (typeof key === 'string') {
            return { [key]: structuredClone(localStorageMap[key]) };
          }
          return structuredClone(localStorageMap);
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            localStorageMap[k] = structuredClone(v);
          }
        }),
        remove: vi.fn(async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) {
            delete localStorageMap[k];
          }
        }),
        setAccessLevel: vi.fn(async () => undefined),
      },
      session: {
        get: vi.fn(async (key?: string | string[] | null) => {
          if (typeof key === 'string') {
            return { [key]: structuredClone(sessionStorageMap[key]) };
          }
          return structuredClone(sessionStorageMap);
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            sessionStorageMap[k] = structuredClone(v);
          }
        }),
        remove: vi.fn(async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) {
            delete sessionStorageMap[k];
          }
        }),
        setAccessLevel: vi.fn(async () => undefined),
      },
    },
    permissions: {
      contains: permissionsContains,
    },
    declarativeNetRequest: {
      getDynamicRules,
      updateDynamicRules,
      RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
      HeaderOperation: { REMOVE: 'remove' },
      ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
    },
  });

  return {
    localStorageMap,
    sessionStorageMap,
    getRules: () => dynamicRules,
    setRules: (next) => {
      dynamicRules = next.map((rule) => structuredClone(rule));
    },
    updateDynamicRules,
    getDynamicRules,
    permissionsContains,
  };
}

describe('MV3 Service Worker lifecycle, cold restart recovery, tab cleanup, and context invalidation', () => {
  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
  });

  afterEach(async () => {
    resetDnrStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    await resetTrustStateForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('recovers DNR rules and monotonic settingsSyncVersion after SW cold restart while sweeping residual temp rule 1004', async () => {
    const env = installStatefulChromeEnv(['http://127.0.0.1:3425/*']);

    // Pre-restart: save settings via router with stripOriginHeader = true and increment settingsSyncVersion
    const firstSave = await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
          primaryProvider: {
            id: 'local-magpie',
            name: 'Local Magpie',
            type: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:3425/v1',
            apiKey: '',
            model: 'codex/gpt-6.2-sol',
            stripOriginHeader: true,
          },
        },
      },
      createStudySender(),
    );
    expect(firstSave.ok).toBe(true);

    const secondSave = await savePublicSettings({ theme: 'dark' });
    const preRestartVersion = secondSave.settingsSyncVersion;
    expect(preRestartVersion).toBeGreaterThanOrEqual(2);
    expect(secondSave.primaryProvider.stripOriginHeader).toBe(true);

    // Persist an IndexedDB notebook entry to verify IDB remains intact across cold restart
    await upsertWordSense({
      lemma: 'resilience',
      displayWord: 'resilience',
      wordForm: 'resilience',
      inflections: ['resilience'],
      contextMeaning: '韧性；恢复力',
      nuanceNote: 'Emphasizes recovering cleanly after interruption.',
      otherSenses: [],
      distractors: [{ meaning: '脆弱', distinctionNote: '语义相反' }],
      originalSentence: 'Service worker resilience requires idempotent startup.',
      surroundingParagraph: 'Service worker resilience requires idempotent startup.',
      sourceUrl: 'https://example.com/sw-guide',
      sourceTitle: 'SW Guide',
    });

    // Simulate a crashed pre-restart diagnostic run leaving behind temp rule 1004,
    // an unrelated user/extension rule 77, and a missing committed rule 1000
    const unrelatedRule: chrome.declarativeNetRequest.Rule = {
      id: 77,
      priority: 1,
      action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType },
      condition: { urlFilter: '|https://unrelated.example.com/*' },
    };
    const leftoverTempRule: chrome.declarativeNetRequest.Rule = {
      id: DNR_TEMP_ID_BASE,
      priority: 1,
      action: {
        type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [
          {
            header: 'Origin',
            operation: 'remove' as chrome.declarativeNetRequest.HeaderOperation,
          },
        ],
      },
      condition: {
        urlFilter: '|http://127.0.0.1:9999/v1/*',
        initiatorDomains: [EXT_ID],
      },
    };
    expect(leftoverTempRule.id).toBe(1004);
    env.setRules([unrelatedRule, leftoverTempRule]);

    // Simulate MV3 Service Worker cold restart: clear all in-memory module states while
    // preserving chrome.storage.local, DNR rule store, and main IndexedDB (luminaread-db)
    resetDnrStateForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();

    // Run SW startup reconciliation sequence
    await ensureSettingsInitialized();
    await ensureDnrReady(loadPublicSettings);
    const pub = await loadPublicSettings();
    await syncOriginStripRules(pub);

    // Residual diagnostic rule 1004 must be swept; unrelated rule 77 kept;
    // committed rule 1000 reconstructed with initiatorDomains: [EXT_ID]
    const rulesAfterStartup = env.getRules();
    expect(rulesAfterStartup.some((r) => r.id === 1004)).toBe(false);
    expect(rulesAfterStartup.map((r) => r.id)).toEqual([77, DNR_COMMITTED_ID_BASE]);
    expect(DNR_COMMITTED_ID_BASE).toBe(1000);

    const committedRule = rulesAfterStartup.find((r) => r.id === DNR_COMMITTED_ID_BASE);
    expect(committedRule).toMatchObject({
      id: 1000,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Origin', operation: 'remove' }],
      },
      condition: {
        urlFilter: '|http://127.0.0.1:3425/v1/*',
        isUrlFilterCaseSensitive: true,
        initiatorDomains: [EXT_ID],
      },
    });

    // Persisted settings and monotonic settingsSyncVersion survive restart
    expect(pub.primaryProvider.stripOriginHeader).toBe(true);
    expect(pub.theme).toBe('dark');
    expect(pub.settingsSyncVersion).toBe(preRestartVersion);

    // Subsequent post-restart save strictly increments settingsSyncVersion above pre-restart value
    const postRestartRes = await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: { showFloatingDock: false },
      },
      createStudySender(),
    );
    expect(postRestartRes.ok).toBe(true);
    if (postRestartRes.ok) {
      const admin = postRestartRes.data as AdminSettingsView;
      expect(admin.settingsSyncVersion).toBeGreaterThan(preRestartVersion);
      expect(admin.settingsSyncVersion).toBe(preRestartVersion + 1);
      expect(admin.showFloatingDock).toBe(false);
    }

    // Main IndexedDB data persisted before restart remains intact
    const savedWord = await getWordByLemma('resilience');
    expect(savedWord?.lemma).toBe('resilience');
    expect(savedWord?.senses).toHaveLength(1);
  });

  it('rehydrates active document and capability tokens from chrome.storage.session across SW hibernation', async () => {
    installStatefulChromeEnv(['http://127.0.0.1:3425/*']);

    await recordActiveDocument(42, {
      documentId: 'doc-hibernate-42',
      url: 'https://example.com/essay',
    });
    const token = await issueEncounterToken({
      tabId: 42,
      documentId: 'doc-hibernate-42',
      wordId: 'word-1',
      senseId: 'sense-1',
    });

    // Simulate SW hibernation (in-memory maps cleared, chrome.storage.session intact)
    simulateWorkerRestartForTest();
    await ensureTrustStateLoaded();

    expect(await isDocumentCurrentForTab(42, 'doc-hibernate-42')).toBe(true);
    expect(
      await verifyEncounterToken(token, {
        tabId: 42,
        documentId: 'doc-hibernate-42',
        wordId: 'word-1',
        senseId: 'sense-1',
      }),
    ).toBe(true);
  });

  it('cancels active tab tasks, drops concurrency to 0, and revokes tokens/documents on tab close and navigation', async () => {
    installStatefulChromeEnv([]);

    const taskA = defaultTaskManager.acquireTask({
      kind: 'stream',
      tabId: 42,
      origin: 'https://example.com',
    });
    const taskB = defaultTaskManager.acquireTask({
      kind: 'batch',
      tabId: 42,
      origin: 'https://example.com',
    });
    expect(taskA.ok).toBe(true);
    expect(taskB.ok).toBe(true);
    if (!taskA.ok || !taskB.ok) {
      throw new Error('Expected task acquisition for tab 42 to succeed');
    }

    const abortEvents: number[] = [];
    taskA.task.signal.addEventListener('abort', () => abortEvents.push(taskA.task.id));
    taskB.task.signal.addEventListener('abort', () => abortEvents.push(taskB.task.id));

    await recordActiveDocument(42, {
      documentId: 'doc-42-v1',
      url: 'https://example.com/article',
    });
    const tokenParams = {
      tabId: 42,
      documentId: 'doc-42-v1',
      wordId: 'word-42',
      senseId: 'sense-42',
    };
    const encounterToken = await issueEncounterToken(tokenParams);

    expect(getConcurrencySnapshot()).toEqual({
      globalActive: 2,
      diagnosticActive: 0,
      byTab: { 42: 2 },
      byOrigin: { 'https://example.com': 2 },
    });
    expect(await verifyEncounterToken(encounterToken, tokenParams)).toBe(true);

    // Simulate tab close cleanup (mirrors chrome.tabs.onRemoved in src/background/index.ts)
    const cancelledCount = defaultTaskManager.cancelTabTasks(42);
    await revokeTabTokens(42);
    await clearActiveDocumentForTab(42);
    clearRouterTabState(42);

    expect(cancelledCount).toBe(2);
    expect(taskA.task.signal.aborted).toBe(true);
    expect(taskB.task.signal.aborted).toBe(true);
    expect(abortEvents).toEqual([taskA.task.id, taskB.task.id]);
    expect(getConcurrencySnapshot()).toEqual({
      globalActive: 0,
      diagnosticActive: 0,
      byTab: {},
      byOrigin: {},
    });
    expect(await getTrackedActiveDocumentForTab(42)).toBeUndefined();
    expect(await isDocumentCurrentForTab(42, 'doc-42-v1')).toBe(false);
    expect(await verifyEncounterToken(encounterToken, tokenParams)).toBe(false);

    // Also verify tab navigation cleanup (mirrors chrome.tabs.onUpdated status === 'loading')
    // while leaving unrelated tab 99 untouched
    const navTask = defaultTaskManager.acquireTask({
      kind: 'stream',
      tabId: 42,
      origin: 'https://example.com',
    });
    const otherTabTask = defaultTaskManager.acquireTask({
      kind: 'stream',
      tabId: 99,
      origin: 'https://other.example.com',
    });
    expect(navTask.ok && otherTabTask.ok).toBe(true);
    if (!navTask.ok || !otherTabTask.ok) {
      throw new Error('Expected navigation test task acquisitions to succeed');
    }

    await recordActiveDocument(42, {
      documentId: 'doc-42-v2',
      url: 'https://example.com/article-2',
    });
    const navToken = await issueEncounterToken({
      tabId: 42,
      documentId: 'doc-42-v2',
      wordId: 'word-42',
      senseId: 'sense-nav',
    });

    expect(defaultTaskManager.cancelTabTasks(42)).toBe(1);
    await markTabNavigated(42);

    expect(navTask.task.signal.aborted).toBe(true);
    expect(otherTabTask.task.signal.aborted).toBe(false);
    expect(getConcurrencySnapshot().byTab[42]).toBeUndefined();
    expect(getConcurrencySnapshot().byTab[99]).toBe(1);
    expect(await isDocumentCurrentForTab(42, 'doc-42-v2')).toBe(false);
    expect(
      await verifyEncounterToken(navToken, {
        tabId: 42,
        documentId: 'doc-42-v2',
        wordId: 'word-42',
        senseId: 'sense-nav',
      }),
    ).toBe(false);

    otherTabTask.task.release();
    expect(getConcurrencySnapshot().globalActive).toBe(0);
  });

  it('handles "Extension context invalidated." gracefully in sendBgMessage and openBgStream without synchronous crashes', async () => {
    // 1) chrome.runtime.sendMessage throws synchronously -> sendBgMessage rejects cleanly with Error
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(() => {
          throw new Error('Extension context invalidated.');
        }),
        connect: vi.fn(() => {
          throw new Error('Extension context invalidated.');
        }),
      },
    });

    let sendPromise: Promise<unknown> | undefined;
    expect(() => {
      sendPromise = sendBgMessage({ type: 'GET_PUBLIC_SETTINGS' });
    }).not.toThrow();
    await expect(sendPromise).rejects.toBeInstanceOf(Error);
    await expect(sendPromise).rejects.toThrow(/Extension context invalidated/i);

    // 2) chrome.runtime.connect throws synchronously -> openBgStream calls onError cleanly without throwing
    const onDelta = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();
    let streamHandle: { abort: () => void } | undefined;

    expect(() => {
      streamHandle = openBgStream(
        {
          kind: 'WORD_LOOKUP',
          word: 'resilience',
          sentence: 'Resilience matters.',
          paragraph: 'Resilience matters.',
          sourceUrl: 'https://example.com',
          sourceTitle: 'Example',
        },
        { onDelta, onDone, onError },
      );
    }).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    const errPayload = onError.mock.calls[0][0] as { message: string; code: string };
    expect(errPayload.message).toContain('Extension context invalidated');
    expect(typeof errPayload.code).toBe('string');
    expect(errPayload.code.length).toBeGreaterThan(0);
    expect(['CONTEXT_INVALIDATED', 'NETWORK_ERROR']).toContain(errPayload.code);
    expect(onDelta).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(() => streamHandle?.abort()).not.toThrow();

    // 3) chrome.runtime.sendMessage rejecting asynchronously or returning undefined -> clean user-friendly rejection
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi
          .fn()
          .mockRejectedValueOnce(new Error('Extension context invalidated.'))
          .mockResolvedValueOnce(undefined),
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(() => {
            throw new Error('Extension context invalidated.');
          }),
          disconnect: vi.fn(),
        })),
      },
    });

    await expect(sendBgMessage({ type: 'GET_PUBLIC_SETTINGS' })).rejects.toThrow(
      /Extension context invalidated/i,
    );
    await expect(sendBgMessage({ type: 'GET_PUBLIC_SETTINGS' })).rejects.toThrow(
      '插件后台暂未响应，请刷新页面后重试。',
    );

    const onPostError = vi.fn();
    expect(() => {
      openBgStream(
        {
          kind: 'QUICK_TRANSLATE',
          text: 'Hello',
          paragraph: 'Hello world.',
          sourceUrl: 'https://example.com',
          sourceTitle: 'Example',
        },
        { onDelta: vi.fn(), onDone: vi.fn(), onError: onPostError },
      );
    }).not.toThrow();
    expect(onPostError).toHaveBeenCalledTimes(1);
    expect((onPostError.mock.calls[0][0] as { message: string }).message).toContain(
      'Extension context invalidated',
    );
  });
});
