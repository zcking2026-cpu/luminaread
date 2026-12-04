import { unwrap } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConcurrencySnapshot, resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import {
  clearRouterTabState,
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
import type { RuntimeResponse, StreamEvent } from '../../src/shared/types/messages';
import type { AdminSettingsView } from '../../src/shared/types/settings';
import { resetDbForTest } from '../../src/storage/db';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';

const EXT_ID = 'luminaread-sw-lifecycle-ext';

type StartupListener = () => void;
type InstalledListener = (details: chrome.runtime.InstalledDetails) => void;
type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;
type ConnectListener = (port: chrome.runtime.Port) => void;
type TabRemovedListener = (tabId: number, removeInfo: chrome.tabs.TabRemoveInfo) => void;
type TabUpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.TabChangeInfo,
  tab: chrome.tabs.Tab,
) => void;
type PermissionsListener = (permissions: chrome.permissions.Permissions) => void;
type CommandListener = (command: string, tab?: chrome.tabs.Tab) => void;

interface PersistentChromeBacking {
  localStorageMap: Record<string, unknown>;
  sessionStorageMap: Record<string, unknown>;
  dynamicRules: chrome.declarativeNetRequest.Rule[];
  registeredScripts: chrome.scripting.RegisteredContentScript[];
  grantedOrigins: Set<string>;
}

interface ChromeListenerRegistry {
  onStartup: StartupListener[];
  onInstalled: InstalledListener[];
  onMessage: RuntimeMessageListener[];
  onConnect: ConnectListener[];
  tabsOnRemoved: TabRemovedListener[];
  tabsOnUpdated: TabUpdatedListener[];
  permissionsOnAdded: PermissionsListener[];
  permissionsOnRemoved: PermissionsListener[];
  commandsOnCommand: CommandListener[];
}

interface StatefulChromeEnv {
  backing: PersistentChromeBacking;
  localStorageMap: Record<string, unknown>;
  sessionStorageMap: Record<string, unknown>;
  listeners: ChromeListenerRegistry;
  getRules: () => chrome.declarativeNetRequest.Rule[];
  setRules: (next: chrome.declarativeNetRequest.Rule[]) => void;
  getRegisteredScripts: () => chrome.scripting.RegisteredContentScript[];
  setRegisteredScripts: (next: chrome.scripting.RegisteredContentScript[]) => void;
  updateDynamicRules: ReturnType<typeof vi.fn>;
  getDynamicRules: ReturnType<typeof vi.fn>;
  permissionsContains: ReturnType<typeof vi.fn>;
  permissionsGetAll: ReturnType<typeof vi.fn>;
  localSetAccessLevel: ReturnType<typeof vi.fn>;
  sessionSetAccessLevel: ReturnType<typeof vi.fn>;
  getRegisteredContentScripts: ReturnType<typeof vi.fn>;
  registerContentScripts: ReturnType<typeof vi.fn>;
  updateContentScripts: ReturnType<typeof vi.fn>;
  unregisterContentScripts: ReturnType<typeof vi.fn>;
  emitStartup: () => void;
  emitInstalled: (details: chrome.runtime.InstalledDetails) => void;
  emitConnect: (port: chrome.runtime.Port) => void;
  emitTabRemoved: (tabId: number) => void;
  emitTabUpdated: (
    tabId: number,
    changeInfo: chrome.tabs.TabChangeInfo,
    tab?: chrome.tabs.Tab,
  ) => void;
  dispatchRuntimeMessage: (
    message: unknown,
    sender?: chrome.runtime.MessageSender,
  ) => Promise<RuntimeResponse>;
  mountFreshWorkerChrome: () => StatefulChromeEnv;
}

interface MockStreamPortHandle {
  port: chrome.runtime.Port;
  postedEvents: StreamEvent[];
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  emitMessage: (msg: unknown) => void;
  emitDisconnect: () => void;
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

function createContentSender(
  tabId: number,
  url: string,
  documentId: string,
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

function createMockStreamPort(
  name: string,
  sender?: chrome.runtime.MessageSender,
): MockStreamPortHandle {
  const messageListeners: Array<(msg: unknown, port: chrome.runtime.Port) => void> = [];
  const disconnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
  const postedEvents: StreamEvent[] = [];

  const postMessage = vi.fn((msg: unknown) => {
    postedEvents.push(msg as StreamEvent);
  });
  const disconnect = vi.fn();

  const port = {
    name,
    sender,
    postMessage,
    disconnect,
    onMessage: {
      addListener: vi.fn((listener: (msg: unknown, p: chrome.runtime.Port) => void) => {
        messageListeners.push(listener);
      }),
      removeListener: vi.fn(),
      hasListener: vi.fn(),
    },
    onDisconnect: {
      addListener: vi.fn((listener: (p: chrome.runtime.Port) => void) => {
        disconnectListeners.push(listener);
      }),
      removeListener: vi.fn(),
      hasListener: vi.fn(),
    },
  } as unknown as chrome.runtime.Port;

  return {
    port,
    postedEvents,
    postMessage,
    disconnect,
    emitMessage: (msg: unknown) => {
      for (const listener of [...messageListeners]) {
        listener(msg, port);
      }
    },
    emitDisconnect: () => {
      for (const listener of [...disconnectListeners]) {
        listener(port);
      }
    },
  };
}

function readStorageArea(
  store: Record<string, unknown>,
  key?: string | string[] | Record<string, unknown> | null,
): Record<string, unknown> {
  if (typeof key === 'string') {
    return Object.prototype.hasOwnProperty.call(store, key)
      ? { [key]: structuredClone(store[key]) }
      : {};
  }
  if (Array.isArray(key)) {
    const out: Record<string, unknown> = {};
    for (const k of key) {
      if (Object.prototype.hasOwnProperty.call(store, k)) {
        out[k] = structuredClone(store[k]);
      }
    }
    return out;
  }
  return structuredClone(store);
}

function createPersistentChromeBacking(grantedOrigins: string[]): PersistentChromeBacking {
  return {
    localStorageMap: {},
    sessionStorageMap: {},
    dynamicRules: [],
    registeredScripts: [],
    grantedOrigins: new Set(grantedOrigins),
  };
}

function installStatefulChromeEnv(
  grantedOriginsOrBacking: string[] | PersistentChromeBacking,
): StatefulChromeEnv {
  const backing = Array.isArray(grantedOriginsOrBacking)
    ? createPersistentChromeBacking(grantedOriginsOrBacking)
    : grantedOriginsOrBacking;

  const listeners: ChromeListenerRegistry = {
    onStartup: [],
    onInstalled: [],
    onMessage: [],
    onConnect: [],
    tabsOnRemoved: [],
    tabsOnUpdated: [],
    permissionsOnAdded: [],
    permissionsOnRemoved: [],
    commandsOnCommand: [],
  };

  const getDynamicRules = vi.fn(async () =>
    backing.dynamicRules.map((rule) => structuredClone(rule)),
  );
  const updateDynamicRules = vi.fn(
    async (opts: {
      removeRuleIds?: number[];
      addRules?: chrome.declarativeNetRequest.Rule[];
    }) => {
      const removeSet = new Set(opts.removeRuleIds ?? []);
      backing.dynamicRules = backing.dynamicRules.filter((rule) => !removeSet.has(rule.id));
      if (opts.addRules) {
        backing.dynamicRules.push(...opts.addRules.map((rule) => structuredClone(rule)));
      }
    },
  );

  const permissionsContains = vi.fn(async (query: { origins?: string[] }) => {
    const origins = query.origins ?? [];
    return origins.every((origin) => backing.grantedOrigins.has(origin));
  });
  const permissionsGetAll = vi.fn(async () => ({
    origins: Array.from(backing.grantedOrigins),
    permissions: ['storage', 'declarativeNetRequest', 'scripting'],
  }));

  const localSetAccessLevel = vi.fn(async () => undefined);
  const sessionSetAccessLevel = vi.fn(async () => undefined);

  const getRegisteredContentScripts = vi.fn(
    async (filter?: chrome.scripting.ContentScriptFilter) => {
      const ids = filter?.ids ? new Set(filter.ids) : null;
      return backing.registeredScripts
        .filter((s) => !ids || ids.has(s.id))
        .map((s) => structuredClone(s));
    },
  );
  const registerContentScripts = vi.fn(
    async (scripts: chrome.scripting.RegisteredContentScript[]) => {
      for (const script of scripts) {
        backing.registeredScripts = backing.registeredScripts.filter((s) => s.id !== script.id);
        backing.registeredScripts.push(structuredClone(script));
      }
    },
  );
  const updateContentScripts = vi.fn(
    async (scripts: chrome.scripting.RegisteredContentScript[]) => {
      for (const script of scripts) {
        backing.registeredScripts = backing.registeredScripts.filter((s) => s.id !== script.id);
        backing.registeredScripts.push(structuredClone(script));
      }
    },
  );
  const unregisterContentScripts = vi.fn(
    async (filter?: chrome.scripting.ContentScriptFilter) => {
      if (!filter?.ids) {
        backing.registeredScripts = [];
        return;
      }
      const removeIds = new Set(filter.ids);
      backing.registeredScripts = backing.registeredScripts.filter((s) => !removeIds.has(s.id));
    },
  );

  vi.stubGlobal('chrome', {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      onInstalled: {
        addListener: vi.fn((fn: InstalledListener) => {
          listeners.onInstalled.push(fn);
        }),
      },
      onStartup: {
        addListener: vi.fn((fn: StartupListener) => {
          listeners.onStartup.push(fn);
        }),
      },
      onMessage: {
        addListener: vi.fn((fn: RuntimeMessageListener) => {
          listeners.onMessage.push(fn);
        }),
      },
      onConnect: {
        addListener: vi.fn((fn: ConnectListener) => {
          listeners.onConnect.push(fn);
        }),
      },
    },
    storage: {
      local: {
        get: vi.fn(async (key?: string | string[] | Record<string, unknown> | null) =>
          readStorageArea(backing.localStorageMap, key),
        ),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            backing.localStorageMap[k] = structuredClone(v);
          }
        }),
        remove: vi.fn(async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) {
            delete backing.localStorageMap[k];
          }
        }),
        setAccessLevel: localSetAccessLevel,
      },
      session: {
        get: vi.fn(async (key?: string | string[] | Record<string, unknown> | null) =>
          readStorageArea(backing.sessionStorageMap, key),
        ),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            backing.sessionStorageMap[k] = structuredClone(v);
          }
        }),
        remove: vi.fn(async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) {
            delete backing.sessionStorageMap[k];
          }
        }),
        setAccessLevel: sessionSetAccessLevel,
      },
    },
    permissions: {
      contains: permissionsContains,
      getAll: permissionsGetAll,
      onAdded: {
        addListener: vi.fn((fn: PermissionsListener) => {
          listeners.permissionsOnAdded.push(fn);
        }),
      },
      onRemoved: {
        addListener: vi.fn((fn: PermissionsListener) => {
          listeners.permissionsOnRemoved.push(fn);
        }),
      },
    },
    declarativeNetRequest: {
      getDynamicRules,
      updateDynamicRules,
      RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
      HeaderOperation: { REMOVE: 'remove' },
      ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
    },
    scripting: {
      getRegisteredContentScripts,
      registerContentScripts,
      updateContentScripts,
      unregisterContentScripts,
    },
    tabs: {
      query: vi.fn(async () => []),
      reload: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => undefined),
      get: vi.fn(async (tabId: number) => makeTab('https://example.com/', tabId)),
      onUpdated: {
        addListener: vi.fn((fn: TabUpdatedListener) => {
          listeners.tabsOnUpdated.push(fn);
        }),
      },
      onRemoved: {
        addListener: vi.fn((fn: TabRemovedListener) => {
          listeners.tabsOnRemoved.push(fn);
        }),
      },
    },
    commands: {
      onCommand: {
        addListener: vi.fn((fn: CommandListener) => {
          listeners.commandsOnCommand.push(fn);
        }),
      },
    },
  });

  const env: StatefulChromeEnv = {
    backing,
    localStorageMap: backing.localStorageMap,
    sessionStorageMap: backing.sessionStorageMap,
    listeners,
    getRules: () => backing.dynamicRules,
    setRules: (next) => {
      backing.dynamicRules = next.map((rule) => structuredClone(rule));
    },
    getRegisteredScripts: () => backing.registeredScripts,
    setRegisteredScripts: (next) => {
      backing.registeredScripts = next.map((script) => structuredClone(script));
    },
    updateDynamicRules,
    getDynamicRules,
    permissionsContains,
    permissionsGetAll,
    localSetAccessLevel,
    sessionSetAccessLevel,
    getRegisteredContentScripts,
    registerContentScripts,
    updateContentScripts,
    unregisterContentScripts,
    emitStartup: () => {
      for (const listener of [...listeners.onStartup]) {
        listener();
      }
    },
    emitInstalled: (details: chrome.runtime.InstalledDetails) => {
      for (const listener of [...listeners.onInstalled]) {
        listener(details);
      }
    },
    emitConnect: (port: chrome.runtime.Port) => {
      for (const listener of [...listeners.onConnect]) {
        listener(port);
      }
    },
    emitTabRemoved: (tabId: number) => {
      const removeInfo: chrome.tabs.TabRemoveInfo = {
        windowId: 1,
        isWindowClosing: false,
      };
      for (const listener of [...listeners.tabsOnRemoved]) {
        listener(tabId, removeInfo);
      }
    },
    emitTabUpdated: (
      tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab = makeTab('https://example.com/', tabId),
    ) => {
      for (const listener of [...listeners.tabsOnUpdated]) {
        listener(tabId, changeInfo, tab);
      }
    },
    dispatchRuntimeMessage: (
      message: unknown,
      sender: chrome.runtime.MessageSender = createStudySender(),
    ) =>
      new Promise<RuntimeResponse>((resolve, reject) => {
        if (listeners.onMessage.length === 0) {
          reject(new Error('No chrome.runtime.onMessage listener registered'));
          return;
        }
        let settled = false;
        const sendResponse = (response?: unknown) => {
          if (settled) return;
          settled = true;
          resolve(response as RuntimeResponse);
        };
        for (const listener of [...listeners.onMessage]) {
          listener(message, sender, sendResponse);
        }
      }),
    mountFreshWorkerChrome: () => installStatefulChromeEnv(backing),
  };

  return env;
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

  it('recovers DNR rules, monotonic settingsSyncVersion, and IndexedDB word/sentence/review history across genuine SW cold restart with fresh IDB connection', async () => {
    vi.resetModules();
    const preRestartEnv = installStatefulChromeEnv([
      'http://127.0.0.1:3425/*',
      'https://example.com/*',
    ]);

    let dbHandleBefore: Awaited<ReturnType<typeof import('../../src/storage/db')['getDb']>> | null =
      null;
    let dbHandleAfter: Awaited<ReturnType<typeof import('../../src/storage/db')['getDb']>> | null =
      null;

    try {
      // === Worker Instance #1 ===
      const [dbMod1, wordRepo1, sentenceRepo1, reviewRepo1, learningRepo1, settingsStore1, router1, dnr1] =
        await Promise.all([
          import('../../src/storage/db'),
          import('../../src/storage/word-repo'),
          import('../../src/storage/sentence-repo'),
          import('../../src/storage/review-repo'),
          import('../../src/storage/learning-repo'),
          import('../../src/storage/settings-store'),
          import('../../src/background/router'),
          import('../../src/background/dnr'),
        ]);

      // Pre-restart: save settings via router with stripOriginHeader = true and increment settingsSyncVersion
      const firstSave = await router1.handleRuntimeMessage(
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

      const secondSave = await settingsStore1.savePublicSettings({
        theme: 'dark',
        siteAutoAttach: {
          allSites: false,
          origins: ['https://example.com/*'],
        },
      });
      const preRestartVersion = secondSave.settingsSyncVersion;
      expect(preRestartVersion).toBeGreaterThanOrEqual(2);
      expect(secondSave.primaryProvider.stripOriginHeader).toBe(true);

      // Persist word + sentence + review event into IndexedDB in Worker Instance #1
      const savedWordResult = await wordRepo1.upsertWordSense({
        lemma: 'resilience',
        displayWord: 'resilience',
        wordForm: 'resilience',
        inflections: ['resilience', 'resilient'],
        contextMeaning: '韧性；恢复力',
        nuanceNote: 'Emphasizes recovering cleanly after interruption.',
        otherSenses: [],
        distractors: [{ meaning: '脆弱', distinctionNote: '语义相反' }],
        originalSentence: 'Service worker resilience requires idempotent startup.',
        surroundingParagraph: 'Service worker resilience requires idempotent startup.',
        sourceUrl: 'https://example.com/sw-guide',
        sourceTitle: 'SW Guide',
      });
      const savedSentenceResult = await sentenceRepo1.upsertSentence({
        sentence: 'Service worker resilience requires idempotent startup reconciliation.',
        translation: '服务工作线程的韧性需要幂等的启动对账机制。',
        surroundingParagraph:
          'Service worker resilience requires idempotent startup reconciliation.',
        sourceUrl: 'https://example.com/sw-guide',
        sourceTitle: 'SW Guide',
        dissection: {
          coreTrunk: 'Service worker resilience requires reconciliation',
          clauses: [],
          grammarPoints: ['nominal subject + transitive verb'],
        },
        extensions: {
          patterns: [],
          examples: [],
        },
      });
      const reviewTime = 1_700_000_001_000;
      const savedReviewResult = await reviewRepo1.recordWordEncounterAtomic({
        wordId: savedWordResult.word.id,
        senseId: savedWordResult.sense.senseId,
        solved: true,
        puzzleType: 'in-page-meaning',
        hintsUsed: 0,
        clientOpId: 'sw-cold-restart-op-1',
        now: reviewTime,
      });

      // Verify all three records exist before restart
      expect((await wordRepo1.getWordByLemma('resilience'))?.id).toBe(savedWordResult.word.id);
      expect((await sentenceRepo1.getSentenceById(savedSentenceResult.entry.id))?.sentence).toBe(
        'Service worker resilience requires idempotent startup reconciliation.',
      );
      expect(await learningRepo1.listLearningEvents()).toHaveLength(1);
      expect(savedReviewResult.deduplicated).toBe(false);

      // Capture the first worker's active IDBDatabase handle
      dbHandleBefore = await dbMod1.getDb();
      const rawDbBefore = unwrap(dbHandleBefore);

      // Simulate a crashed pre-restart diagnostic run leaving behind temp rule 1004,
      // an unrelated user/extension rule 77, and a missing committed rule 1000
      const unrelatedRule: chrome.declarativeNetRequest.Rule = {
        id: 77,
        priority: 1,
        action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType },
        condition: { urlFilter: '|https://unrelated.example.com/*' },
      };
      const leftoverTempRule: chrome.declarativeNetRequest.Rule = {
        id: dnr1.DNR_TEMP_ID_BASE,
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
      preRestartEnv.setRules([unrelatedRule, leftoverTempRule]);

      // === Simulate Genuine MV3 Service Worker Termination & Cold Restart ===
      // 1) Close the old IDB connection handle cleanly WITHOUT deleting luminaread-db
      dbHandleBefore.close();
      expect(() => dbHandleBefore!.transaction('learningItems', 'readonly')).toThrow();

      // 2) Wipe ALL module-level singletons (dbPromise, dnr, trust, router, task-manager, settings-store, background/index)
      vi.resetModules();

      // 3) Spin up a fresh Worker Chrome global attached to the same persistent Chrome storage/DNR backing
      const postRestartEnv = preRestartEnv.mountFreshWorkerChrome();

      // === Worker Instance #2 (Boot via REAL production src/background/index.ts) ===
      await import('../../src/background/index');

      const [dbMod2, wordRepo2, sentenceRepo2, learningRepo2, settingsStore2, dnr2] =
        await Promise.all([
          import('../../src/storage/db'),
          import('../../src/storage/word-repo'),
          import('../../src/storage/sentence-repo'),
          import('../../src/storage/learning-repo'),
          import('../../src/storage/settings-store'),
          import('../../src/background/dnr'),
        ]);

      // Wait for real production startup reconciliation triggered by src/background/index.ts
      await vi.waitFor(() => {
        const rules = postRestartEnv.getRules();
        expect(rules.some((r) => r.id === 1004)).toBe(false);
        expect(rules.map((r) => r.id)).toEqual([77, dnr2.DNR_COMMITTED_ID_BASE]);
        expect(postRestartEnv.sessionSetAccessLevel).toHaveBeenCalledWith({
          accessLevel: 'TRUSTED_CONTEXTS',
        });
        expect(postRestartEnv.localSetAccessLevel).toHaveBeenCalledWith({
          accessLevel: 'TRUSTED_CONTEXTS',
        });
        expect(postRestartEnv.getRegisteredScripts().map((s) => s.id)).toContain(
          'luminaread-site-content',
        );
      });

      expect(dnr2.DNR_COMMITTED_ID_BASE).toBe(1000);
      const committedRule = postRestartEnv
        .getRules()
        .find((r) => r.id === dnr2.DNR_COMMITTED_ID_BASE);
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

      // Verify a brand-new IndexedDB connection opened after dbPromise was wiped by vi.resetModules()
      dbHandleAfter = await dbMod2.getDb();
      expect(dbHandleAfter).not.toBe(dbHandleBefore);
      expect(unwrap(dbHandleAfter)).not.toBe(rawDbBefore);

      // Verify exact persisted word, sentence, and review history survived genuine cold restart
      const persistedWord = await wordRepo2.getWordByLemma('resilience');
      expect(persistedWord?.id).toBe(savedWordResult.word.id);
      expect(persistedWord?.lemma).toBe('resilience');
      expect(persistedWord?.senses).toHaveLength(1);
      expect(persistedWord?.senses[0].senseId).toBe(savedWordResult.sense.senseId);
      expect(persistedWord?.senses[0].encounterCount).toBe(1);
      expect(persistedWord?.senses[0].masteryLevel).toBeGreaterThanOrEqual(1);

      const persistedSentence = await sentenceRepo2.getSentenceById(savedSentenceResult.entry.id);
      expect(persistedSentence?.id).toBe(savedSentenceResult.entry.id);
      expect(persistedSentence?.sentence).toBe(
        'Service worker resilience requires idempotent startup reconciliation.',
      );
      expect(persistedSentence?.translation).toBe('服务工作线程的韧性需要幂等的启动对账机制。');

      const persistedEvents = await learningRepo2.listLearningEvents();
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]).toMatchObject({
        targetType: 'word',
        targetId: savedWordResult.word.id,
        senseId: savedWordResult.sense.senseId,
        puzzleType: 'in-page-meaning',
        solved: true,
        hintsUsed: 0,
        reviewedAt: reviewTime,
      });

      // Persisted settings and monotonic settingsSyncVersion survive restart
      const pub = await settingsStore2.loadPublicSettings();
      expect(pub.primaryProvider.stripOriginHeader).toBe(true);
      expect(pub.theme).toBe('dark');
      expect(pub.settingsSyncVersion).toBe(preRestartVersion);

      // Subsequent post-restart save through the REAL registered chrome.runtime.onMessage listener
      // strictly increments settingsSyncVersion above pre-restart value
      const postRestartRes = await postRestartEnv.dispatchRuntimeMessage(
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
    } finally {
      try {
        dbHandleAfter?.close();
      } catch {
        // ignore close error on already-closed handle
      }
      try {
        dbHandleBefore?.close();
      } catch {
        // ignore close error on already-closed handle
      }
    }
  });

  it('registers production src/background/index.ts listeners, reconciles on chrome.runtime.onStartup, and aborts active onConnect streams and tab state on chrome.tabs.onRemoved / onUpdated', async () => {
    vi.resetModules();
    const env = installStatefulChromeEnv(['http://127.0.0.1:3425/*', 'https://example.com/*']);

    let activeFetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? undefined;
          activeFetchSignal = signal;
          if (signal?.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    let freshDbHandle: Awaited<ReturnType<typeof import('../../src/storage/db')['getDb']>> | null =
      null;
    let freshTaskManager:
      | (typeof import('../../src/background/tasks/task-manager'))['defaultTaskManager']
      | null = null;

    try {
      // Import the REAL production Service Worker entry point
      await import('../../src/background/index');

      const [dbMod, concurrencyMod, taskManagerMod, trustMod, streamHandlerMod, dnrMod, permsMod] =
        await Promise.all([
          import('../../src/storage/db'),
          import('../../src/background/concurrency'),
          import('../../src/background/tasks/task-manager'),
          import('../../src/background/trust'),
          import('../../src/background/stream-handler'),
          import('../../src/background/dnr'),
          import('../../src/background/permissions'),
        ]);
      freshTaskManager = taskManagerMod.defaultTaskManager;

      // 1) Verify src/background/index.ts registered all real Chrome API lifecycle listeners
      expect(env.listeners.onStartup).toHaveLength(1);
      expect(env.listeners.onInstalled).toHaveLength(1);
      expect(env.listeners.onMessage).toHaveLength(1);
      expect(env.listeners.onConnect).toHaveLength(1);
      expect(env.listeners.tabsOnRemoved).toHaveLength(1);
      expect(env.listeners.tabsOnUpdated).toHaveLength(1);
      expect(env.listeners.permissionsOnAdded).toHaveLength(1);
      expect(env.listeners.permissionsOnRemoved).toHaveLength(1);
      expect(env.listeners.commandsOnCommand).toHaveLength(1);

      // Wait for initial module-load reconciliation to settle
      await vi.waitFor(() => {
        expect(env.sessionSetAccessLevel).toHaveBeenCalledWith({
          accessLevel: 'TRUSTED_CONTEXTS',
        });
        expect(env.localSetAccessLevel).toHaveBeenCalledWith({
          accessLevel: 'TRUSTED_CONTEXTS',
        });
        expect(env.getRegisteredContentScripts).toHaveBeenCalled();
      });

      // Configure provider + site auto-attach via the real chrome.runtime.onMessage listener
      const saveRes = await env.dispatchRuntimeMessage(
        {
          type: 'SAVE_SETTINGS',
          patch: {
            primaryProvider: {
              id: 'local-sw-test',
              name: 'Local SW Test',
              type: 'openai-compatible',
              baseUrl: 'http://127.0.0.1:3425/v1',
              apiKey: '',
              model: 'gpt-4o-mini',
              stripOriginHeader: true,
            },
            siteAutoAttach: {
              allSites: false,
              origins: ['https://example.com/*'],
            },
          },
        },
        createStudySender(),
      );
      expect(saveRes.ok).toBe(true);

      // 2) Inject drift (orphaned temp rule 1005, dropped committed rule 1000, cleared content scripts)
      //    then trigger the REAL registered chrome.runtime.onStartup listener
      const orphanedTempRule: chrome.declarativeNetRequest.Rule = {
        id: dnrMod.DNR_TEMP_ID_BASE + 1,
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
          urlFilter: '|http://127.0.0.1:9998/v1/*',
          initiatorDomains: [EXT_ID],
        },
      };
      env.setRules([orphanedTempRule]);
      env.setRegisteredScripts([]);

      const dnrUpdateCallsBeforeStartup = env.updateDynamicRules.mock.calls.length;
      const scriptQueryCallsBeforeStartup = env.getRegisteredContentScripts.mock.calls.length;
      const scriptRegisterCallsBeforeStartup = env.registerContentScripts.mock.calls.length;

      env.emitStartup();

      await vi.waitFor(() => {
        expect(env.updateDynamicRules.mock.calls.length).toBeGreaterThan(
          dnrUpdateCallsBeforeStartup,
        );
        expect(env.getRegisteredContentScripts.mock.calls.length).toBeGreaterThan(
          scriptQueryCallsBeforeStartup,
        );
        expect(env.registerContentScripts.mock.calls.length).toBeGreaterThan(
          scriptRegisterCallsBeforeStartup,
        );
        const rules = env.getRules();
        expect(rules.some((r) => r.id === orphanedTempRule.id)).toBe(false);
        expect(rules.map((r) => r.id)).toEqual([dnrMod.DNR_COMMITTED_ID_BASE]);
        expect(env.getRegisteredScripts()).toEqual([
          expect.objectContaining({
            id: permsMod.SITE_CONTENT_SCRIPT_ID,
            matches: ['https://example.com/*'],
          }),
        ]);
      });

      // 3) Verify unknown port name on real chrome.runtime.onConnect disconnects immediately
      const unknownPort = createMockStreamPort('unknown-port', createStudySender());
      env.emitConnect(unknownPort.port);
      expect(unknownPort.disconnect).toHaveBeenCalledTimes(1);

      // 4) Start a REAL active stream via chrome.runtime.onConnect on tab 42, plus an unrelated task on tab 99
      await trustMod.recordActiveDocument(42, {
        documentId: 'doc-live-42',
        url: 'https://example.com/live-article',
      });
      const tab42TokenParams = {
        tabId: 42,
        documentId: 'doc-live-42',
        wordId: 'word-live-42',
        senseId: 'sense-live-42',
      };
      const tab42Token = await trustMod.issueEncounterToken(tab42TokenParams);

      await trustMod.recordActiveDocument(99, {
        documentId: 'doc-other-99',
        url: 'https://example.com/other-article',
      });
      const tab99TokenParams = {
        tabId: 99,
        documentId: 'doc-other-99',
        wordId: 'word-other-99',
        senseId: 'sense-other-99',
      };
      const tab99Token = await trustMod.issueEncounterToken(tab99TokenParams);

      const unrelatedTabTask = taskManagerMod.defaultTaskManager.acquireTask({
        kind: 'stream',
        tabId: 99,
        origin: 'http://127.0.0.1:3425',
      });
      expect(unrelatedTabTask.ok).toBe(true);
      if (!unrelatedTabTask.ok) {
        throw new Error('Expected unrelated tab 99 task acquisition to succeed');
      }

      const streamPort = createMockStreamPort(
        streamHandlerMod.STREAM_PORT_NAME,
        createContentSender(42, 'https://example.com/live-article', 'doc-live-42'),
      );
      env.emitConnect(streamPort.port);

      streamPort.emitMessage({
        kind: 'QUICK_TRANSLATE',
        text: 'resilience',
        paragraph: 'Service worker resilience keeps user streams clean.',
        sourceUrl: 'https://example.com/live-article',
        sourceTitle: 'Live Article',
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(activeFetchSignal).toBeDefined();
        expect(activeFetchSignal?.aborted).toBe(false);
        expect(concurrencyMod.getConcurrencySnapshot().byTab[42]).toBe(1);
        expect(concurrencyMod.getConcurrencySnapshot().globalActive).toBe(2);
      });

      // Trigger the REAL registered chrome.tabs.onRemoved listener for tab 42
      env.emitTabRemoved(42);

      // Assert observable abort + slot release + port error + document/token revocation
      await vi.waitFor(async () => {
        expect(activeFetchSignal?.aborted).toBe(true);
        expect(concurrencyMod.getConcurrencySnapshot().byTab[42]).toBeUndefined();
        expect(concurrencyMod.getConcurrencySnapshot().byTab[99]).toBe(1);
        expect(concurrencyMod.getConcurrencySnapshot().globalActive).toBe(1);
        expect(
          streamPort.postedEvents.some(
            (evt) => evt.type === 'ERROR' && evt.code === 'TASK_CANCELLED',
          ),
        ).toBe(true);
        expect(await trustMod.getTrackedActiveDocumentForTab(42)).toBeUndefined();
        expect(await trustMod.verifyEncounterToken(tab42Token, tab42TokenParams)).toBe(false);
      });

      // Unrelated tab 99 must remain completely unaffected by tab 42 removal
      expect(unrelatedTabTask.task.signal.aborted).toBe(false);
      expect(await trustMod.isDocumentCurrentForTab(99, 'doc-other-99')).toBe(true);
      expect(await trustMod.verifyEncounterToken(tab99Token, tab99TokenParams)).toBe(true);

      // 5) Trigger the REAL registered chrome.tabs.onUpdated (status: 'loading') listener for tab 99
      env.emitTabUpdated(
        99,
        { status: 'loading' },
        makeTab('https://example.com/next-article', 99),
      );

      await vi.waitFor(async () => {
        expect(unrelatedTabTask.task.signal.aborted).toBe(true);
        expect(concurrencyMod.getConcurrencySnapshot().globalActive).toBe(0);
        expect(await trustMod.isDocumentCurrentForTab(99, 'doc-other-99')).toBe(false);
        expect(await trustMod.verifyEncounterToken(tab99Token, tab99TokenParams)).toBe(false);
      });

      freshDbHandle = await dbMod.getDb();
    } finally {
      freshTaskManager?.resetForTest();
      try {
        freshDbHandle?.close();
      } catch {
        // ignore close error on already-closed handle
      }
    }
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
