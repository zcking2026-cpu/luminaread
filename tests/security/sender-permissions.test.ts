import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLlmSlot,
  cancelOriginTasks,
  getConcurrencySnapshot,
  resetConcurrencyForTest,
} from '../../src/background/concurrency';
import {
  DNR_COMMITTED_ID_BASE,
  DNR_COMMITTED_ID_MAX,
  DNR_TEMP_ID_BASE,
  DNR_TEMP_ID_MAX,
  resetDnrStateForTest,
} from '../../src/background/dnr';
import {
  ensureAndDispatchTabCommand,
  reconcilePermissionsChange,
  SITE_CONTENT_SCRIPT_ID,
} from '../../src/background/permissions';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { attachStreamPort, STREAM_PORT_NAME } from '../../src/background/stream-handler';
import {
  clearActiveDocumentForTab,
  getTrackedActiveDocumentForTab,
  isDocumentCurrentForTab,
  issueEncounterToken,
  markTabNavigated,
  recordActiveDocument,
  resetTrustStateForTest,
  simulateWorkerRestartForTest,
  verifyEncounterToken,
} from '../../src/background/trust';
import type {
  PermissionStateSnapshot,
  ScanVocabularyEntry,
  StreamEvent,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../src/shared/types/messages';
import type { SentenceEntry } from '../../src/shared/types/models';
import {
  DEFAULT_PUBLIC_SETTINGS,
  type AdminSettingsView,
  type ContentPublicSettings,
} from '../../src/shared/types/settings';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';
import { resetDbForTest } from '../../src/storage/db';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
} from '../../src/storage/page-state-repo';
import { listSentences, setSentenceState, upsertSentence } from '../../src/storage/sentence-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';
import { getWordByLemma, listWords, setSenseState, upsertWordSense } from '../../src/storage/word-repo';

const EXT_ID = 'luminaread-sec-ext-id';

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

const popupSender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/popup.html`,
};

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#settings`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 90),
};

function makeContentSender(
  url: string,
  tabId = 10,
  documentId = 'doc-main-1',
  frameId = 0,
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

function createMockPort(sender?: chrome.runtime.MessageSender) {
  const messageListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const posted: StreamEvent[] = [];

  const port = {
    name: STREAM_PORT_NAME,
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
    disconnectSpy: port.disconnect,
    posted,
    emitMessage: (msg: unknown) => messageListeners.forEach((fn) => fn(msg)),
    emitDisconnect: () => disconnectListeners.forEach((fn) => fn()),
  };
}

function makeSampleSentenceEntry(): SentenceEntry {
  const now = Date.now();
  return {
    id: 'sent_sample_1',
    sentence: 'Clarity matters more than ornament.',
    translation: '清晰比华丽更重要。',
    surroundingParagraph: 'Clarity matters more than ornament.',
    sourceUrl: 'https://private.example.com/essay',
    sourceTitle: 'Private Essay',
    dissection: { coreTrunk: 'Clarity matters.', clauses: [], grammarPoints: [] },
    extensions: { patterns: [], examples: [] },
    followUpHistory: [],
    masteryLevel: 0,
    reviewCount: 0,
    nextEligibleAt: now,
    muted: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeSseStream(chunks: string[], usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`),
        );
      }
      if (usage) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [], usage })}\n\n`),
        );
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

describe('background sender boundaries, capability tokens, DNR isolation, concurrency, and Option A manifest', () => {
  let storageMap: Record<string, unknown>;
  let sessionStorageMap: Record<string, unknown>;
  let dynamicRules: chrome.declarativeNetRequest.Rule[];
  let grantedOrigins: string[];
  let registeredScripts: chrome.scripting.RegisteredContentScript[];
  let openTabs: chrome.tabs.Tab[];
  let tabsSendMessage: ReturnType<typeof vi.fn>;
  let tabsCreate: ReturnType<typeof vi.fn>;
  let tabsUpdate: ReturnType<typeof vi.fn>;
  let updateDynamicRulesSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();

    storageMap = {};
    sessionStorageMap = {};
    dynamicRules = [];
    grantedOrigins = ['http://127.0.0.1:3425/*', 'http://127.0.0.1:11434/*'];
    registeredScripts = [];
    openTabs = [makeTab('https://reader.example.com/article', 10)];

    tabsSendMessage = vi.fn().mockResolvedValue(undefined);
    tabsCreate = vi.fn().mockResolvedValue({ id: 200 });
    tabsUpdate = vi.fn().mockResolvedValue({});

    updateDynamicRulesSpy = vi.fn(
      async (opts: {
        removeRuleIds?: number[];
        addRules?: chrome.declarativeNetRequest.Rule[];
      }) => {
        const removeSet = new Set(opts.removeRuleIds ?? []);
        dynamicRules = dynamicRules.filter((r) => !removeSet.has(r.id));
        if (opts.addRules) {
          dynamicRules.push(...opts.addRules);
        }
      },
    );

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: storageMap[key] } : { ...storageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
        session: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: sessionStorageMap[key] } : { ...sessionStorageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(sessionStorageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete sessionStorageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
      },
      permissions: {
        getAll: vi.fn(async () => ({ origins: [...grantedOrigins] })),
        contains: vi.fn(async ({ origins }: { origins?: string[] }) =>
          Boolean(
            origins?.every(
              (o) =>
                grantedOrigins.includes(o) ||
                grantedOrigins.includes('<all_urls>') ||
                grantedOrigins.includes('*://*/*') ||
                (o.startsWith('http://') && grantedOrigins.includes('http://*/*')) ||
                (o.startsWith('https://') && grantedOrigins.includes('https://*/*')),
            ),
          ),
        ),
      },
      scripting: {
        getRegisteredContentScripts: vi.fn(async () => [...registeredScripts]),
        registerContentScripts: vi.fn(async (defs: chrome.scripting.RegisteredContentScript[]) => {
          registeredScripts = [...defs];
        }),
        updateContentScripts: vi.fn(async (defs: chrome.scripting.RegisteredContentScript[]) => {
          registeredScripts = [...defs];
        }),
        unregisterContentScripts: vi.fn(async ({ ids }: { ids?: string[] }) => {
          const remove = new Set(ids ?? []);
          registeredScripts = registeredScripts.filter((s) => !remove.has(s.id));
        }),
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => [...dynamicRules]),
        updateDynamicRules: updateDynamicRulesSpy,
      },
      tabs: {
        get: vi.fn(async (tabId: number) => {
          const found = openTabs.find((t) => t.id === tabId);
          if (!found) throw new Error('Tab not found');
          return found;
        }),
        query: vi.fn(async (queryInfo?: chrome.tabs.QueryInfo) => {
          if (queryInfo?.url) {
            const prefix = String(queryInfo.url).replace(/\*$/, '');
            return openTabs.filter((t) => t.url?.startsWith(prefix));
          }
          if (queryInfo?.active) {
            return openTabs.slice(0, 1);
          }
          return [...openTabs];
        }),
        create: tabsCreate,
        update: tabsUpdate,
        sendMessage: tabsSendMessage,
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    await resetSettingsStoreForTest();
    await resetDbForTest();
  });

  it('1. enforces fail-closed sender classification & full privilege matrix across runtime RPC and stream ports', async () => {
    const untrustedSenders: Array<chrome.runtime.MessageSender | undefined> = [
      undefined,
      { id: 'foreign-ext-id', url: `chrome-extension://${EXT_ID}/popup.html` },
      makeContentSender('https://ads.example.com/frame', 10, 'doc-sub', 1), // subframe
      makeContentSender('chrome://settings', 11, 'doc-chrome', 0), // restricted URL
    ];

    for (const badSender of untrustedSenders) {
      const rpcRes = await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, badSender);
      expect(rpcRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });

      const badPort = createMockPort(badSender);
      attachStreamPort(badPort.port);
      expect(badPort.disconnectSpy).toHaveBeenCalledTimes(1);
      expect(badPort.posted).toContainEqual(
        expect.objectContaining({ type: 'ERROR', code: 'FORBIDDEN' }),
      );
    }

    // Content main frame MUST be rejected with FORBIDDEN on ALL trusted-only admin/global/notebook/diagnostic/import routes
    const content = makeContentSender('https://news.example.com/post', 10, 'doc-1');
    const trustedOnlyRequests: unknown[] = [
      { type: 'GET_ADMIN_SETTINGS' },
      { type: 'SAVE_SETTINGS', patch: { theme: 'dark' } },
      { type: 'SET_SHOW_FLOATING_DOCK', show: false },
      { type: 'SET_SITE_AUTO_ATTACH', allSites: true },
      { type: 'GET_PERMISSION_STATE' },
      { type: 'TEST_CONNECTION', provider: { baseUrl: 'http://127.0.0.1:3425/v1', model: 'm' } },
      { type: 'LIST_MODELS', provider: { baseUrl: 'http://127.0.0.1:3425/v1' } },
      { type: 'LIST_WORDS' },
      { type: 'LIST_SENTENCES' },
      { type: 'GET_DUE_SENTENCES' },
      { type: 'GET_DUE_WORDS' },
      { type: 'GET_WORD_BY_LEMMA', lemma: 'nuance' },
      { type: 'GET_STATS' },
      { type: 'CLEAR_ALL_TRANSLATION_CACHE' },
      { type: 'GET_TRANSLATION_CACHE_STATS' },
      { type: 'GET_USAGE_SUMMARY', limit: 10 },
      { type: 'CLEAR_USAGE_LOGS' },
      { type: 'DELETE_SENTENCE', id: 's1' },
      { type: 'REMOVE_WORD_SENSE', wordId: 'w1', senseId: 's1' },
      {
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: 's1',
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 0,
      },
      {
        type: 'APPEND_WORD_FOLLOWUP',
        wordId: 'w1',
        senseId: 's1',
        messages: [{ role: 'user', content: 'hi', createdAt: 1 }],
      },
      {
        type: 'APPEND_SENTENCE_FOLLOWUP',
        sentenceId: 's1',
        messages: [{ role: 'user', content: 'hi', createdAt: 1 }],
      },
      {
        type: 'IMPORT_NOTEBOOK_BUNDLE',
        rawJson: JSON.stringify({ version: 1, exportedAt: 1, words: [], sentences: [] }),
      },
    ];

    for (const req of trustedOnlyRequests) {
      const res = await handleRuntimeMessage(req, content);
      expect(res, `content should be FORBIDDEN on ${JSON.stringify(req)}`).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      });
    }

    // Content main frame MUST be rejected with FORBIDDEN on GENERATE_PUZZLE and IMITATION_FEEDBACK streams
    const contentPort = createMockPort(content);
    attachStreamPort(contentPort.port);
    contentPort.emitMessage({
      kind: 'GENERATE_PUZZLE',
      sentence: makeSampleSentenceEntry(),
      puzzleType: 'structure',
    });
    await vi.waitFor(() => {
      expect(contentPort.posted.length).toBe(1);
    });
    expect(contentPort.posted[0]).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });

    contentPort.emitMessage({
      kind: 'IMITATION_FEEDBACK',
      sentence: makeSampleSentenceEntry(),
      userImitation: 'Simplicity beats noise.',
    });
    await vi.waitFor(() => {
      expect(contentPort.posted.length).toBe(2);
    });
    expect(contentPort.posted[1]).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });

    // Popup and study pages ARE allowed on admin routes (including IMPORT_NOTEBOOK_BUNDLE)
    for (const trusted of [popupSender, studySender]) {
      expect((await handleRuntimeMessage({ type: 'GET_ADMIN_SETTINGS' }, trusted)).ok).toBe(true);
      expect((await handleRuntimeMessage({ type: 'GET_STATS' }, trusted)).ok).toBe(true);
      expect((await handleRuntimeMessage({ type: 'GET_PERMISSION_STATE' }, trusted)).ok).toBe(true);
      const importRes = await handleRuntimeMessage(
        {
          type: 'IMPORT_NOTEBOOK_BUNDLE',
          rawJson: JSON.stringify({ version: 1, exportedAt: 1, words: [], sentences: [] }),
        },
        trusted,
      );
      expect(importRes).toEqual({
        ok: true,
        data: { wordsAdded: 0, wordsMerged: 0, sentencesAdded: 0, sanitizedUrlsCount: 0 },
      });
    }
  });

  it('2. leaks ZERO plaintext apiKey across all settings RPCs and strips baseUrl/mutedDomains/hiddenDockDomains for content scripts', async () => {
    const secretPrimary = 'sk-primary-super-secret-987654321';
    const secretFast = 'sk-fast-ultra-secret-123456789';

    const saveRes = await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
          primaryProvider: {
            id: 'openai',
            name: 'OpenAI',
            type: 'openai-compatible',
            baseUrl: 'https://internal-gateway.corp.local/v1',
            model: 'gpt-4o-mini',
            stripOriginHeader: false,
          },
          primaryApiKeyAction: { mode: 'replace', apiKey: secretPrimary },
          fastTranslationProvider: {
            id: 'fast',
            name: 'Fast',
            type: 'openai-compatible',
            baseUrl: 'http://192.168.1.99:8000/v1',
            model: 'qwen-fast',
            stripOriginHeader: true,
          },
          fastApiKeyAction: { mode: 'replace', apiKey: secretFast },
          mutedDomains: ['bank.secret.internal', 'reader.example.com'],
          hiddenDockDomains: ['hr.secret.internal'],
        },
      },
      studySender,
    );
    expect(saveRes.ok).toBe(true);
    const saveJson = JSON.stringify(saveRes);
    expect(saveJson).not.toContain(secretPrimary);
    expect(saveJson).not.toContain(secretFast);

    if (saveRes.ok) {
      const admin = saveRes.data as AdminSettingsView;
      expect(admin.primaryProvider.hasApiKey).toBe(true);
      expect(admin.primaryProvider.apiKeyHint).not.toBe('');
      expect(admin.primaryProvider.apiKeyHint).not.toBe(secretPrimary);
      expect('apiKey' in admin.primaryProvider).toBe(false);
      expect(admin.fastTranslationProvider?.hasApiKey).toBe(true);
      expect(admin.activeProviderFingerprint).toMatch(/^fp:[0-9a-f]{32}$/);
    }

    // Trusted GET_SETTINGS & GET_ADMIN_SETTINGS never leak plaintext keys
    for (const req of [{ type: 'GET_SETTINGS' as const }, { type: 'GET_ADMIN_SETTINGS' as const }]) {
      const res = await handleRuntimeMessage(req, popupSender);
      expect(res.ok).toBe(true);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(secretPrimary);
      expect(serialized).not.toContain(secretFast);
    }

    // Content GET_SETTINGS and GET_PUBLIC_SETTINGS project strictly to ContentPublicSettings
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-settings-1') {
          return { ok: true, ready: true };
        }
        return undefined;
      },
    );
    const content = makeContentSender('https://reader.example.com/article', 10, 'doc-settings-1');
    for (const req of [{ type: 'GET_SETTINGS' as const }, { type: 'GET_PUBLIC_SETTINGS' as const }]) {
      const res = await handleRuntimeMessage(req, content);
      expect(res.ok).toBe(true);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(secretPrimary);
      expect(serialized).not.toContain(secretFast);
      expect(serialized).not.toContain('internal-gateway.corp.local');
      expect(serialized).not.toContain('192.168.1.99');
      expect(serialized).not.toContain('bank.secret.internal');
      expect(serialized).not.toContain('hr.secret.internal');
      if (res.ok) {
        const projected = res.data as ContentPublicSettings;
        expect(projected.isCurrentDomainMuted).toBe(true);
        expect(projected.isDockHiddenOnCurrentDomain).toBe(false);
        expect(projected.activeProviderFingerprint).toMatch(/^fp:[0-9a-f]{32}$/);
        expect('mutedDomains' in projected).toBe(false);
        expect('hiddenDockDomains' in projected).toBe(false);
        expect('primaryProvider' in projected).toBe(false);
      }
    }
  });

  it('3. projects GET_SCAN_VOCABULARY and GET_WORD_FOR_TAB without cross-origin leaks and enforces scoped encounterToken on RECORD_WORD_ENCOUNTER', async () => {
    const seeded = await upsertWordSense({
      lemma: 'nuance',
      displayWord: 'nuance',
      wordForm: 'nuances',
      inflections: ['nuance', 'nuances'],
      phonetic: '/ˈnjuːɑːns/',
      partOfSpeech: 'n.',
      contextMeaning: '细微差别',
      nuanceNote: '强调微妙层次',
      otherSenses: ['微差'],
      distractors: [{ meaning: '巨变', distinctionNote: '语义相反' }],
      originalSentence: 'Secret medical record nuance sentence.',
      surroundingParagraph: 'Private paragraph from another origin.',
      sourceUrl: 'https://private-health.example.com/patient/42',
      sourceTitle: 'Private Health Portal',
      followUpHistory: [
        { role: 'user', content: 'Private follow-up question', createdAt: 100 },
        { role: 'assistant', content: 'Private follow-up answer', createdAt: 101 },
      ],
    });
    await setSenseState(seeded.word.id, seeded.sense.senseId, {
      userNote: 'My personal private note',
    });

    const tab10 = makeContentSender('https://public-blog.example.com/post', 10, 'doc-tab10');
    const tab20 = makeContentSender('https://other-site.example.com/post', 20, 'doc-tab20');
    await recordActiveDocument(10, {
      documentId: 'doc-tab10',
      url: 'https://public-blog.example.com/post',
    });
    await recordActiveDocument(20, {
      documentId: 'doc-tab20',
      url: 'https://other-site.example.com/post',
    });

    // GET_SCAN_VOCABULARY returns ONLY lemma + inflections
    const scanRes = await handleRuntimeMessage({ type: 'GET_SCAN_VOCABULARY' }, tab10);
    expect(scanRes.ok).toBe(true);
    const scanStr = JSON.stringify(scanRes);
    expect(scanStr).not.toContain('private-health.example.com');
    expect(scanStr).not.toContain('personal private note');
    expect(scanStr).not.toContain('Secret medical record');
    if (scanRes.ok) {
      expect(scanRes.data as ScanVocabularyEntry[]).toEqual([
        { lemma: 'nuance', inflections: expect.arrayContaining(['nuance', 'nuances']) },
      ]);
    }

    // GET_WORD_FOR_TAB returns TabWordView ONLY (no sourceUrl/originalSentence/userNote/followUpHistory)
    const tabWordRes = await handleRuntimeMessage(
      { type: 'GET_WORD_FOR_TAB', lemma: 'nuances' },
      tab10,
    );
    expect(tabWordRes.ok).toBe(true);
    const tabWordStr = JSON.stringify(tabWordRes);
    expect(tabWordStr).not.toContain('private-health.example.com');
    expect(tabWordStr).not.toContain('Secret medical record');
    expect(tabWordStr).not.toContain('Private paragraph');
    expect(tabWordStr).not.toContain('personal private note');
    expect(tabWordStr).not.toContain('Private follow-up');

    expect(tabWordRes.ok && tabWordRes.data).toBeTruthy();
    const view = (tabWordRes as { ok: true; data: TabWordView }).data;
    expect(view.wordId).toBe(seeded.word.id);
    expect(view.senseId).toBe(seeded.sense.senseId);
    expect(view.isSavedOnCurrentOrigin).toBe(false);
    expect(view.encounterToken).toMatch(/^enc_/);

    // Same-origin tab reports isSavedOnCurrentOrigin === true
    const sameOriginTab = makeContentSender(
      'https://private-health.example.com/other-page',
      11,
      'doc-same',
    );
    await recordActiveDocument(11, {
      documentId: 'doc-same',
      url: 'https://private-health.example.com/other-page',
    });
    const sameOriginWord = await handleRuntimeMessage(
      { type: 'GET_WORD_FOR_TAB', lemma: 'nuance' },
      sameOriginTab,
    );
    expect(sameOriginWord.ok).toBe(true);
    if (sameOriginWord.ok) {
      expect((sameOriginWord.data as TabWordView).isSavedOnCurrentOrigin).toBe(true);
    }

    // RECORD_WORD_ENCOUNTER rejects missing token
    expect(
      await handleRuntimeMessage(
        {
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: view.wordId,
          senseId: view.senseId,
          solved: true,
        },
        tab10,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Rejects wrong tab
    expect(
      await handleRuntimeMessage(
        {
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: view.wordId,
          senseId: view.senseId,
          solved: true,
          encounterToken: view.encounterToken,
        },
        tab20,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Rejects wrong senseId
    expect(
      await handleRuntimeMessage(
        {
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: view.wordId,
          senseId: 'forged-sense-id',
          solved: true,
          encounterToken: view.encounterToken,
        },
        tab10,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Succeeds with valid token and returns sanitized receipt (zero cross-origin fields)
    const encOk = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: view.wordId,
        senseId: view.senseId,
        solved: true,
        encounterToken: view.encounterToken,
      },
      tab10,
    );
    expect(encOk.ok).toBe(true);
    const encStr = JSON.stringify(encOk);
    expect(encStr).not.toContain('private-health.example.com');
    expect(encStr).not.toContain('personal private note');
    expect(encStr).not.toContain('Private follow-up');
    if (encOk.ok) {
      expect(encOk.data).toMatchObject({
        senseId: view.senseId,
        masteryLevel: 1,
        encounterCount: 1,
      });
      expect(Object.keys(encOk.data as Record<string, unknown>).sort()).toEqual([
        'encounterCount',
        'masteryLevel',
        'nextEligibleAt',
        'senseId',
      ]);
    }

    // Rejects after tab navigates to a newer document (stale document)
    await recordActiveDocument(10, {
      documentId: 'doc-tab10-newer',
      url: 'https://public-blog.example.com/post-2',
    });
    expect(
      await handleRuntimeMessage(
        {
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: view.wordId,
          senseId: view.senseId,
          solved: true,
          encounterToken: view.encounterToken,
        },
        tab10,
      ),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
  });

  it('4. returns scoped save receipts from content UPSERT + stream autosave, issues undoToken ONLY on non-deduplicated saves, and enforces one-time tab-bound UNDO_TAB_SAVE', async () => {
    const tabA = makeContentSender('https://blog.example.com/a', 10, 'doc-a');
    const tabB = makeContentSender('https://blog.example.com/b', 20, 'doc-b');
    await recordActiveDocument(10, { documentId: 'doc-a', url: 'https://blog.example.com/a' });
    await recordActiveDocument(20, { documentId: 'doc-b', url: 'https://blog.example.com/b' });

    const wordInput = {
      lemma: 'candid',
      displayWord: 'candid',
      wordForm: 'candid',
      inflections: ['candid'],
      contextMeaning: '坦率的',
      nuanceNote: '真诚直言',
      otherSenses: [],
      distractors: [{ meaning: '隐晦的', distinctionNote: '反义' }],
      originalSentence: 'She gave a candid answer.',
      surroundingParagraph: 'She gave a candid answer in the interview.',
      sourceUrl: 'javascript:alert(1)', // must be sanitized/clamped to tabA URL
      sourceTitle: 'Blog A',
    };

    // First save from tabA -> deduplicated: false -> undoToken & followUpWriteToken issued
    const firstWordRes = await handleRuntimeMessage(
      { type: 'UPSERT_WORD_SENSE', input: wordInput },
      tabA,
    );
    expect(firstWordRes.ok).toBe(true);
    const firstReceipt = (firstWordRes as { ok: true; data: TabWordSaveReceipt }).data;
    expect(firstReceipt.deduplicated).toBe(false);
    expect(firstReceipt.undoToken).toMatch(/^undo_/);
    expect(firstReceipt.followUpWriteToken).toMatch(/^fup_/);
    expect('word' in firstReceipt).toBe(false);
    expect('sense' in firstReceipt).toBe(false);

    // Stored sourceUrl was clamped/sanitized to tabA's HTTP(S) URL
    const storedWord = await getWordByLemma('candid');
    expect(storedWord?.senses[0]?.sourceUrl).toBe('https://blog.example.com/a');

    // Duplicate save on same sentence/origin -> deduplicated: true -> NO undoToken!
    const dupWordRes = await handleRuntimeMessage(
      { type: 'UPSERT_WORD_SENSE', input: wordInput },
      tabA,
    );
    expect(dupWordRes.ok).toBe(true);
    const dupReceipt = (dupWordRes as { ok: true; data: TabWordSaveReceipt }).data;
    expect(dupReceipt.deduplicated).toBe(true);
    expect(dupReceipt.undoToken).toBeUndefined();
    expect(dupReceipt.followUpWriteToken).toMatch(/^fup_/);

    // Wrong tab CANNOT consume tabA's undoToken
    expect(
      await handleRuntimeMessage({ type: 'UNDO_TAB_SAVE', undoToken: firstReceipt.undoToken! }, tabB),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(await listWords()).toHaveLength(1);

    // Rightful tabA consumes undoToken once -> removes the sense
    expect(
      await handleRuntimeMessage({ type: 'UNDO_TAB_SAVE', undoToken: firstReceipt.undoToken! }, tabA),
    ).toEqual({ ok: true, data: true });
    expect(await listWords()).toHaveLength(0);

    // Replay of consumed undoToken fails with FORBIDDEN
    expect(
      await handleRuntimeMessage({ type: 'UNDO_TAB_SAVE', undoToken: firstReceipt.undoToken! }, tabA),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Sentence save + deduplicated check + undo
    const sentenceInput = {
      sentence: 'Rarely does haste produce clarity.',
      translation: '急躁很少能带来清晰。',
      surroundingParagraph: 'Rarely does haste produce clarity.',
      sourceUrl: 'https://blog.example.com/a',
      sourceTitle: 'Blog A',
      dissection: { coreTrunk: 'Haste rarely produces clarity.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    };
    const firstSentRes = await handleRuntimeMessage(
      { type: 'UPSERT_SENTENCE', input: sentenceInput },
      tabA,
    );
    expect(firstSentRes.ok).toBe(true);
    const sentReceipt = (firstSentRes as { ok: true; data: TabSentenceSaveReceipt }).data;
    expect(sentReceipt.deduplicated).toBe(false);
    expect(sentReceipt.undoToken).toMatch(/^undo_/);

    const dupSentRes = await handleRuntimeMessage(
      { type: 'UPSERT_SENTENCE', input: sentenceInput },
      tabA,
    );
    expect((dupSentRes as { ok: true; data: TabSentenceSaveReceipt }).data.deduplicated).toBe(true);
    expect((dupSentRes as { ok: true; data: TabSentenceSaveReceipt }).data.undoToken).toBeUndefined();

    expect(
      await handleRuntimeMessage({ type: 'UNDO_TAB_SAVE', undoToken: sentReceipt.undoToken! }, tabA),
    ).toEqual({ ok: true, data: true });
    expect(await listSentences()).toHaveLength(0);

    // Stream WORD_LOOKUP autosave from content emits tabWordReceipt + followUpWriteToken WITHOUT savedWord/savedSense
    const lookupPayload = `### 语境释义\n克制。\n${META_DELIMITER}\n{"lemma":"poise","displayWord":"poise","inflections":["poise"],"contextMeaning":"沉着","nuanceNote":"从容不迫","otherSenses":[],"distractors":[{"meaning":"慌乱","distinctionNote":"反义"}]}`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(makeSseStream([lookupPayload]), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    const port = createMockPort(tabA);
    attachStreamPort(port.port);
    port.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'poise',
      sentence: 'He answered with quiet poise.',
      paragraph: 'He answered with quiet poise.',
      sourceUrl: 'https://blog.example.com/a',
      sourceTitle: 'Blog A',
      autoSave: true,
    });
    await vi.waitFor(() => {
      expect(port.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const doneEv = port.posted.find((e) => e.type === 'DONE');
    expect(doneEv?.type).toBe('DONE');
    if (doneEv?.type === 'DONE') {
      expect(doneEv.payload.savedWord).toBeUndefined();
      expect(doneEv.payload.savedSense).toBeUndefined();
      expect(doneEv.payload.tabWordReceipt?.undoToken).toMatch(/^undo_/);
      expect(doneEv.payload.followUpWriteToken).toMatch(/^fup_/);
    }

    // Stream SENTENCE_DISSECT autosave from content emits tabSentenceReceipt + followUpWriteToken WITHOUT savedSentence
    const dissectPayload = `### 句子拆解\n结构清晰。\n${META_DELIMITER}\n{"translation":"他以沉着回应。","dissection":{"coreTrunk":"He answered.","clauses":[],"grammarPoints":[]},"extensions":{"patterns":[],"examples":[]}}`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(makeSseStream([dissectPayload]), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    const dissectPort = createMockPort(tabA);
    attachStreamPort(dissectPort.port);
    dissectPort.emitMessage({
      kind: 'SENTENCE_DISSECT',
      sentence: 'He answered with quiet poise.',
      paragraph: 'He answered with quiet poise.',
      sourceUrl: 'https://blog.example.com/a',
      sourceTitle: 'Blog A',
      autoSave: true,
    });
    await vi.waitFor(() => {
      expect(dissectPort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const dissectDone = dissectPort.posted.find((e) => e.type === 'DONE');
    expect(dissectDone?.type).toBe('DONE');
    if (dissectDone?.type === 'DONE') {
      expect(dissectDone.payload.savedSentence).toBeUndefined();
      expect(dissectDone.payload.tabSentenceReceipt?.undoToken).toMatch(/^undo_/);
      expect(dissectDone.payload.followUpWriteToken).toMatch(/^fup_/);
    }
  });

  it('5. enforces record-bound followUpWriteToken on content FOLLOW_UP streams before any LLM call', async () => {
    const tabA = makeContentSender('https://blog.example.com/a', 10, 'doc-fup-1');
    const tabB = makeContentSender('https://blog.example.com/b', 20, 'doc-fup-2');
    await recordActiveDocument(10, { documentId: 'doc-fup-1', url: 'https://blog.example.com/a' });
    await recordActiveDocument(20, { documentId: 'doc-fup-2', url: 'https://blog.example.com/b' });

    // Seed a cross-origin sentence directly in DB (no token issued to tabA)
    const foreignSentence = await upsertSentence({
      sentence: 'Foreign private sentence.',
      translation: '外部私密句子。',
      surroundingParagraph: 'Foreign private sentence.',
      sourceUrl: 'https://private.example.com/secret',
      sourceTitle: 'Private',
      dissection: { coreTrunk: 'Foreign sentence.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    // Save a word from tabA to get a legitimate followUpWriteToken for that word
    const saveWordRes = await handleRuntimeMessage(
      {
        type: 'UPSERT_WORD_SENSE',
        input: {
          lemma: 'lucid',
          displayWord: 'lucid',
          wordForm: 'lucid',
          inflections: ['lucid'],
          contextMeaning: '清晰易懂的',
          nuanceNote: '',
          otherSenses: [],
          distractors: [],
          originalSentence: 'A lucid explanation.',
          surroundingParagraph: 'A lucid explanation.',
          sourceUrl: 'https://blog.example.com/a',
          sourceTitle: 'Blog A',
        },
      },
      tabA,
    );
    const wordReceipt = (saveWordRes as { ok: true; data: TabWordSaveReceipt }).data;

    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(makeSseStream(['清晰的进一步解释']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 1. Missing token rejected BEFORE LLM call
    const portA = createMockPort(tabA);
    attachStreamPort(portA.port);
    portA.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'sentence',
      targetText: 'Foreign private sentence.',
      paragraph: 'Foreign private sentence.',
      sourceTitle: 'Blog A',
      history: [],
      question: 'Inject note?',
      savedSentenceId: foreignSentence.entry.id,
    });
    await vi.waitFor(() => {
      expect(portA.posted.length).toBe(1);
    });
    expect(portA.posted[0]).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Token issued for word CANNOT write to foreign sentence (mismatched record kind/id)
    portA.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'sentence',
      targetText: 'Foreign private sentence.',
      paragraph: 'Foreign private sentence.',
      sourceTitle: 'Blog A',
      history: [],
      question: 'Cross-record forge?',
      savedSentenceId: foreignSentence.entry.id,
      followUpWriteToken: wordReceipt.followUpWriteToken,
    });
    await vi.waitFor(() => {
      expect(portA.posted.length).toBe(2);
    });
    expect(portA.posted[1]).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Token issued for tabA CANNOT be used from tabB
    const portB = createMockPort(tabB);
    attachStreamPort(portB.port);
    portB.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'word',
      targetText: 'lucid',
      paragraph: 'A lucid explanation.',
      sourceTitle: 'Blog B',
      history: [],
      question: 'Wrong tab?',
      savedWordId: wordReceipt.wordId,
      savedSenseId: wordReceipt.senseId,
      followUpWriteToken: wordReceipt.followUpWriteToken,
    });
    await vi.waitFor(() => {
      expect(portB.posted.length).toBe(1);
    });
    expect(portB.posted[0]).toMatchObject({ type: 'ERROR', code: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 4. Matching (tab, document, wordId, senseId, token) succeeds and persists followUpHistory
    portA.emitMessage({
      kind: 'FOLLOW_UP',
      mode: 'word',
      targetText: 'lucid',
      paragraph: 'A lucid explanation.',
      sourceTitle: 'Blog A',
      history: [],
      question: 'Can it describe prose?',
      savedWordId: wordReceipt.wordId,
      savedSenseId: wordReceipt.senseId,
      followUpWriteToken: wordReceipt.followUpWriteToken,
    });
    await vi.waitFor(() => {
      expect(portA.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const updatedWord = await getWordByLemma('lucid');
    expect(updatedWord?.senses[0]?.followUpHistory).toHaveLength(2);
    expect(updatedWord?.senses[0]?.followUpHistory[0]?.content).toBe('Can it describe prose?');
    expect(updatedWord?.senses[0]?.followUpHistory[1]?.content).toBe('清晰的进一步解释');
  });

  it('6. restricts SET_DOCK_DOMAIN_HIDDEN from content to own hostname and supports popup targetTabId', async () => {
    const content = makeContentSender('https://docs.example.com/guide', 10, 'doc-dock');
    await recordActiveDocument(10, { documentId: 'doc-dock', url: 'https://docs.example.com/guide' });

    // Foreign domain from content -> FORBIDDEN
    const foreignRes = await handleRuntimeMessage(
      { type: 'SET_DOCK_DOMAIN_HIDDEN', domain: 'evil.other.com', hidden: true },
      content,
    );
    expect(foreignRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Own hostname from content -> allowed & returns projected ContentPublicSettings
    const ownRes = await handleRuntimeMessage(
      { type: 'SET_DOCK_DOMAIN_HIDDEN', domain: 'DOCS.EXAMPLE.COM', hidden: true },
      content,
    );
    expect(ownRes.ok).toBe(true);
    if (ownRes.ok) {
      const projected = ownRes.data as ContentPublicSettings;
      expect(projected.isDockHiddenOnCurrentDomain).toBe(true);
      expect('hiddenDockDomains' in projected).toBe(false);
    }

    // Popup targeting targetTabId resolves that tab's hostname
    openTabs = [makeTab('https://target-tab.example.org/news', 42)];
    const popupRes = await handleRuntimeMessage(
      { type: 'SET_DOCK_DOMAIN_HIDDEN', domain: 'fallback.com', hidden: true, targetTabId: 42 },
      popupSender,
    );
    expect(popupRes.ok).toBe(true);
    if (popupRes.ok) {
      expect((popupRes.data as { hiddenDockDomains: string[] }).hiddenDockDomains).toContain(
        'target-tab.example.org',
      );
    }
  });

  it('7. rate-limits OPEN_STUDY_TAB from content scripts per tab with RATE_LIMITED', async () => {
    const tab10 = makeContentSender('https://reader.example.com/1', 10, 'doc-rate-1');
    const tab20 = makeContentSender('https://reader.example.com/2', 20, 'doc-rate-2');
    await recordActiveDocument(10, { documentId: 'doc-rate-1', url: 'https://reader.example.com/1' });
    await recordActiveDocument(20, { documentId: 'doc-rate-2', url: 'https://reader.example.com/2' });

    const first = await handleRuntimeMessage({ type: 'OPEN_STUDY_TAB', hash: 'notebook' }, tab10);
    expect(first).toEqual({ ok: true, data: true });

    const secondImmediate = await handleRuntimeMessage(
      { type: 'OPEN_STUDY_TAB', hash: 'settings' },
      tab10,
    );
    expect(secondImmediate).toMatchObject({ ok: false, code: 'RATE_LIMITED' });

    // Different tab is not blocked by tab 10's throttle
    const otherTab = await handleRuntimeMessage({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' }, tab20);
    expect(otherTab).toEqual({ ok: true, data: true });
  });

  it('8. enforces STALE_DOCUMENT and PAGE_MISMATCH across page-scoped RPCs & TRANSLATE_BATCH streams and accepts opaque activeProviderFingerprint', async () => {
    const urlA = 'https://docs.example.com/a';
    const urlB = 'https://docs.example.com/b';
    openTabs = [makeTab(urlA, 10)];

    const staleSender = makeContentSender(urlA, 10, 'doc-old');
    const currentSender = makeContentSender(urlA, 10, 'doc-new');
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-new') {
          return { ok: true, ready: true };
        }
        return undefined;
      },
    );

    // Bootstrap active document to doc-new -> doc-old becomes stale
    const pubRes = await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, currentSender);
    expect(pubRes.ok).toBe(true);
    const opaqueFp = (pubRes as { ok: true; data: ContentPublicSettings }).data
      .activeProviderFingerprint;
    expect(opaqueFp).toMatch(/^fp:[0-9a-f]{32}$/);

    // Opaque public fingerprint is accepted by SAVE_PAGE_TRANSLATION_STATE & CLEAR_PAGE_TRANSLATION_CACHE
    const saveWithOpaque = await handleRuntimeMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: urlA,
        expectedPageUrl: urlA,
        pageTitle: 'Doc A',
        mode: 'bilingual',
        expectedProviderFingerprint: opaqueFp,
      },
      currentSender,
    );
    expect(saveWithOpaque.ok).toBe(true);

    const clearWithOpaque = await handleRuntimeMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: urlA,
        expectedPageUrl: urlA,
        expectedProviderFingerprint: opaqueFp,
      },
      currentSender,
    );
    expect(clearWithOpaque.ok).toBe(true);

    // STALE_DOCUMENT rejected on all page-scoped RPCs
    expect(
      await handleRuntimeMessage(
        { type: 'SAVE_PAGE_TRANSLATION_STATE', pageUrl: urlA, pageTitle: 'A', mode: 'bilingual' },
        staleSender,
      ),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
    expect(
      await handleRuntimeMessage({ type: 'CLEAR_PAGE_TRANSLATION_CACHE', pageUrl: urlA }, staleSender),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlA }, staleSender),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_USAGE', pageUrl: urlA }, staleSender),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

    // PAGE_MISMATCH rejected on all page-scoped RPCs
    expect(
      await handleRuntimeMessage(
        { type: 'SAVE_PAGE_TRANSLATION_STATE', pageUrl: urlB, pageTitle: 'B', mode: 'bilingual' },
        currentSender,
      ),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });
    expect(
      await handleRuntimeMessage(
        { type: 'CLEAR_PAGE_TRANSLATION_CACHE', pageUrl: urlB },
        currentSender,
      ),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlB }, currentSender),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_USAGE', pageUrl: urlB }, currentSender),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    // TRANSLATE_BATCH stream: STALE_DOCUMENT and PAGE_MISMATCH rejected across cacheOnly, live, and bypassCache (zero fetch calls!)
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const streamCases: Array<{
      name: string;
      sender: chrome.runtime.MessageSender;
      msg: Record<string, unknown>;
      expectedCode: 'STALE_DOCUMENT' | 'PAGE_MISMATCH';
    }> = [
      {
        name: 'stale cacheOnly',
        sender: staleSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'A', pageUrl: urlA, cacheOnly: true },
        expectedCode: 'STALE_DOCUMENT',
      },
      {
        name: 'stale live',
        sender: staleSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'A', pageUrl: urlA },
        expectedCode: 'STALE_DOCUMENT',
      },
      {
        name: 'stale bypassCache',
        sender: staleSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'A', pageUrl: urlA, bypassCache: true },
        expectedCode: 'STALE_DOCUMENT',
      },
      {
        name: 'mismatch cacheOnly',
        sender: currentSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'B', pageUrl: urlB, cacheOnly: true },
        expectedCode: 'PAGE_MISMATCH',
      },
      {
        name: 'mismatch live',
        sender: currentSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'B', pageUrl: urlB },
        expectedCode: 'PAGE_MISMATCH',
      },
      {
        name: 'mismatch bypassCache',
        sender: currentSender,
        msg: { kind: 'TRANSLATE_BATCH', texts: ['Hi'], pageTitle: 'B', pageUrl: urlB, bypassCache: true },
        expectedCode: 'PAGE_MISMATCH',
      },
    ];

    for (const tc of streamCases) {
      const p = createMockPort(tc.sender);
      attachStreamPort(p.port);
      p.emitMessage(tc.msg);
      await vi.waitFor(() => {
        expect(p.posted.some((e) => e.type === 'ERROR')).toBe(true);
      });
      expect(p.posted[0], tc.name).toMatchObject({ type: 'ERROR', code: tc.expectedCode });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Opaque activeProviderFingerprint is ALSO accepted by live TRANSLATE_BATCH stream
    const snap = await getCacheEpochSnapshot(urlA, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: urlA,
      pageTitle: 'Doc A',
      provider: DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Cached sentence', translation: '已缓存译文' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
    });
    const okPort = createMockPort(currentSender);
    attachStreamPort(okPort.port);
    okPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached sentence'],
      pageTitle: 'Doc A',
      pageUrl: urlA,
      expectedPageUrl: urlA,
      expectedProviderFingerprint: opaqueFp,
    });
    await vi.waitFor(() => {
      expect(okPort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('9. isolates TEST_CONNECTION / LIST_MODELS temporary DNR rules to 1004-1007 without touching committed 1000-1003 and caps diagnostics at <= 1', async () => {
    // Save committed primary provider (127.0.0.1:3425 with stripOriginHeader: true)
    await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
          primaryProvider: {
            id: 'local-magpie',
            name: 'Magpie',
            type: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:3425/v1',
            model: 'codex/gpt-6.2-sol',
            stripOriginHeader: true,
          },
        },
      },
      studySender,
    );

    const committedBefore = dynamicRules.filter(
      (r) => r.id >= DNR_COMMITTED_ID_BASE && r.id < DNR_COMMITTED_ID_MAX,
    );
    expect(committedBefore).toHaveLength(1);
    expect(committedBefore[0].condition.urlFilter).toBe('|http://127.0.0.1:3425/v1/*');

    let resolveDiagFetch!: (res: Response) => void;
    let observedTempRulesMidFlight: chrome.declarativeNetRequest.Rule[] = [];
    let observedCommittedMidFlight: chrome.declarativeNetRequest.Rule[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        observedTempRulesMidFlight = dynamicRules.filter(
          (r) => r.id >= DNR_TEMP_ID_BASE && r.id < DNR_TEMP_ID_MAX,
        );
        observedCommittedMidFlight = dynamicRules.filter(
          (r) => r.id >= DNR_COMMITTED_ID_BASE && r.id < DNR_COMMITTED_ID_MAX,
        );
        return new Promise<Response>((resolve) => {
          resolveDiagFetch = resolve;
        });
      }),
    );

    // Start diagnostic TEST_CONNECTION for an unsaved Ollama draft provider (11434)
    const diag1Promise = handleRuntimeMessage(
      {
        type: 'TEST_CONNECTION',
        provider: {
          id: 'ollama',
          name: 'Ollama',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          stripOriginHeader: true,
        },
        apiKeyAction: { mode: 'clear' },
      },
      studySender,
    );

    await vi.waitFor(() => {
      expect(typeof resolveDiagFetch).toBe('function');
    });

    // Mid-flight: temp rule sits in 1004-1007 AND committed rule 1000 is untouched
    expect(observedTempRulesMidFlight).toHaveLength(1);
    expect(observedTempRulesMidFlight[0].id).toBeGreaterThanOrEqual(DNR_TEMP_ID_BASE);
    expect(observedTempRulesMidFlight[0].id).toBeLessThan(DNR_TEMP_ID_MAX);
    expect(observedTempRulesMidFlight[0].condition.urlFilter).toBe('|http://127.0.0.1:11434/v1/*');
    expect(observedCommittedMidFlight).toEqual(committedBefore);

    // Second concurrent diagnostic (LIST_MODELS) is rejected with CONCURRENCY_LIMIT (diagnostic cap <= 1)
    const diag2Res = await handleRuntimeMessage(
      {
        type: 'LIST_MODELS',
        provider: {
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:11434/v1',
          stripOriginHeader: true,
        },
        apiKeyAction: { mode: 'clear' },
      },
      studySender,
    );
    expect(diag2Res).toMatchObject({ ok: false, code: 'CONCURRENCY_LIMIT' });

    // Resolve first diagnostic -> temp rule removed, committed rule intact, diagnostic slot released
    resolveDiagFetch(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const diag1Res = await diag1Promise;
    expect(diag1Res.ok).toBe(true);
    expect(
      dynamicRules.filter((r) => r.id >= DNR_TEMP_ID_BASE && r.id < DNR_TEMP_ID_MAX),
    ).toHaveLength(0);
    expect(
      dynamicRules.filter((r) => r.id >= DNR_COMMITTED_ID_BASE && r.id < DNR_COMMITTED_ID_MAX),
    ).toEqual(committedBefore);
    expect(getConcurrencySnapshot().diagnosticActive).toBe(0);
  });

  it('10. enforces stream concurrency limits (per-tab <= 3, global <= 6) and releases slots on completion, error, and disconnect', async () => {
    const pendingControllers: Array<{
      resolve: (res: Response) => void;
      reject: (err: unknown) => void;
    }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((resolve, reject) => {
          pendingControllers.push({ resolve, reject });
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      }),
    );

    const openQuickStream = (tabId: number, idx: number) => {
      const p = createMockPort(
        makeContentSender(`https://site-${tabId}.example.com/p`, tabId, `doc-${tabId}`),
      );
      attachStreamPort(p.port);
      p.emitMessage({
        kind: 'QUICK_TRANSLATE',
        text: `text ${tabId}-${idx}`,
        paragraph: `para ${tabId}-${idx}`,
        sourceTitle: `Title ${tabId}`,
        sourceUrl: `https://site-${tabId}.example.com/p`,
      });
      return p;
    };

    // Tab 1: 3 streams succeed in acquiring slots
    await recordActiveDocument(1, { documentId: 'doc-1', url: 'https://site-1.example.com/p' });
    await recordActiveDocument(2, { documentId: 'doc-2', url: 'https://site-2.example.com/p' });
    await recordActiveDocument(3, { documentId: 'doc-3', url: 'https://site-3.example.com/p' });
    const t1Ports = [openQuickStream(1, 1), openQuickStream(1, 2), openQuickStream(1, 3)];
    await vi.waitFor(() => {
      expect(getConcurrencySnapshot().byTab[1]).toBe(3);
    });

    // Tab 1: 4th concurrent stream rejected with CONCURRENCY_LIMIT
    const t1Fourth = openQuickStream(1, 4);
    await vi.waitFor(() => {
      expect(t1Fourth.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(t1Fourth.posted[0]).toMatchObject({ type: 'ERROR', code: 'CONCURRENCY_LIMIT' });

    // Tab 2: 3 more streams reach global cap = 6
    const t2Ports = [openQuickStream(2, 1), openQuickStream(2, 2), openQuickStream(2, 3)];
    await vi.waitFor(() => {
      expect(getConcurrencySnapshot().globalActive).toBe(6);
    });

    // Tab 3: 7th global stream rejected with CONCURRENCY_LIMIT
    const t3First = openQuickStream(3, 1);
    await vi.waitFor(() => {
      expect(t3First.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(t3First.posted[0]).toMatchObject({ type: 'ERROR', code: 'CONCURRENCY_LIMIT' });

    // 1. Release on disconnect (t1Ports[0])
    t1Ports[0].emitDisconnect();
    expect(getConcurrencySnapshot().globalActive).toBe(5);
    expect(getConcurrencySnapshot().byTab[1]).toBe(2);

    // 2. Release on completion (t1Ports[1])
    pendingControllers[1].resolve(
      new Response(makeSseStream(['译文']), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    await vi.waitFor(() => {
      expect(t1Ports[1].posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(getConcurrencySnapshot().globalActive).toBe(4);

    // 3. Release on error (t1Ports[2])
    pendingControllers[2].reject(new TypeError('network down'));
    await vi.waitFor(() => {
      expect(t1Ports[2].posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(getConcurrencySnapshot().globalActive).toBe(3);
    expect(getConcurrencySnapshot().byTab[1]).toBeUndefined();

    // Clean up remaining Tab 2 ports via disconnect
    for (const p of t2Ports) p.emitDisconnect();
    expect(getConcurrencySnapshot().globalActive).toBe(0);
  });

  it('11. complies with MV3 Option A manifest (zero static host_permissions/content_scripts) and wires GET_PERMISSION_STATE + SET_SITE_AUTO_ATTACH teardown', async () => {
    const manifestPath = path.resolve(process.cwd(), 'public/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      manifest_version: number;
      minimum_chrome_version?: string;
      permissions?: string[];
      optional_host_permissions?: string[];
      host_permissions?: string[];
      content_scripts?: unknown[];
    };

    expect(manifest.manifest_version).toBe(3);
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(106);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifest.permissions).toEqual(
      expect.arrayContaining([
        'storage',
        'activeTab',
        'scripting',
        'declarativeNetRequestWithHostAccess',
      ]),
    );
    expect(manifest.optional_host_permissions).toEqual(
      expect.arrayContaining(['http://*/*', 'https://*/*']),
    );

    // GET_PERMISSION_STATE reflects granted site & provider origins + stored page cache
    grantedOrigins = ['https://reader.example.com/*', 'http://127.0.0.1:3425/*'];
    openTabs = [makeTab('https://reader.example.com/article', 10)];

    const permRes = await handleRuntimeMessage(
      { type: 'GET_PERMISSION_STATE', targetTabId: 10 },
      popupSender,
    );
    expect(permRes.ok).toBe(true);
    if (permRes.ok) {
      const snap = permRes.data as PermissionStateSnapshot;
      expect(snap.activeTabOrigin).toBe('https://reader.example.com/*');
      expect(snap.hasActiveTabSitePermission).toBe(true);
      expect(snap.allSitesGranted).toBe(false);
      expect(snap.primaryProviderOrigin).toBe('http://127.0.0.1:3425/*');
      expect(snap.primaryProviderGranted).toBe(true);
      expect(snap.fastProviderOrigin).toBeNull();
      expect(snap.hasStoredPageCache).toBe(false);
    }

    // SET_SITE_AUTO_ATTACH enables site script, then disabling sends TEARDOWN_CONTENT_INSTANCE
    const enableRes = await handleRuntimeMessage(
      { type: 'SET_SITE_AUTO_ATTACH', origin: 'https://reader.example.com/article', enabled: true },
      popupSender,
    );
    expect(enableRes.ok).toBe(true);
    expect(registeredScripts).toHaveLength(1);
    expect(registeredScripts[0].id).toBe(SITE_CONTENT_SCRIPT_ID);
    expect(registeredScripts[0].matches).toEqual(['https://reader.example.com/*']);

    tabsSendMessage.mockClear();
    const disableRes = await handleRuntimeMessage(
      { type: 'SET_SITE_AUTO_ATTACH', origin: 'https://reader.example.com/*', enabled: false },
      popupSender,
    );
    expect(disableRes.ok).toBe(true);
    expect(registeredScripts).toHaveLength(0);
    expect(tabsSendMessage).toHaveBeenCalledWith(
      10,
      { type: 'TEARDOWN_CONTENT_INSTANCE', reason: 'permission_revoked' },
      { frameId: 0 },
    );
  });

  it('13. B2-F-001: projects GET_PAGE_TRANSLATION_STATE and SAVE_PAGE_TRANSLATION_STATE for content without leaking providerFingerprint, baseUrl, cachedKeys, or styleBuckets', async () => {
    const internalBaseUrl = 'https://secret-llm.corp.internal/v1';
    await handleRuntimeMessage(
      {
        type: 'SAVE_SETTINGS',
        patch: {
          primaryProvider: {
            id: 'corp',
            name: 'Corp Gateway',
            type: 'openai-compatible',
            baseUrl: internalBaseUrl,
            model: 'corp-model',
            stripOriginHeader: false,
          },
          primaryApiKeyAction: { mode: 'replace', apiKey: 'sk-corp-secret-000' },
        },
      },
      studySender,
    );

    const pageUrl = 'https://reader.example.com/article';
    openTabs = [makeTab(pageUrl, 10)];
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-b2-f001') {
          return { ok: true, ready: true };
        }
        return undefined;
      },
    );
    const content = makeContentSender(pageUrl, 10, 'doc-b2-f001');

    const pubSettingsRes = await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, content);
    expect(pubSettingsRes.ok).toBe(true);
    const activePub = await handleRuntimeMessage({ type: 'GET_ADMIN_SETTINGS' }, studySender);
    expect(activePub.ok).toBe(true);

    const saveFromContent = await handleRuntimeMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl,
        expectedPageUrl: pageUrl,
        pageTitle: 'Article',
        mode: 'bilingual',
      },
      content,
    );
    expect(saveFromContent.ok).toBe(true);
    const saveContentJson = JSON.stringify(saveFromContent);
    expect(saveContentJson).not.toContain('secret-llm.corp.internal');
    expect(saveContentJson).not.toContain('providerFingerprint');
    expect(saveContentJson).not.toContain('cachedKeys');
    expect(saveContentJson).not.toContain('pageOverrides');
    expect(saveContentJson).not.toContain('styleBuckets');
    if (saveFromContent.ok) {
      expect(Object.keys(saveFromContent.data as Record<string, unknown>).sort()).toEqual([
        'mode',
        'updatedAt',
      ]);
    }

    // Seed a cached translation entry on this page
    const snap = await getCacheEpochSnapshot(pageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Article',
      provider: {
        type: 'openai-compatible',
        baseUrl: internalBaseUrl,
        model: 'corp-model',
      },
      hitKeys: [],
      newEntries: [{ sourceText: 'Secret source', translation: '译文' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
      startStyleEpoch: snap.startStyleEpoch,
      startProfileGeneration: snap.startProfileGeneration,
      startProviderFingerprint: snap.existingProviderFingerprint,
    });

    const getFromContent = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl },
      content,
    );
    expect(getFromContent.ok).toBe(true);
    const getContentJson = JSON.stringify(getFromContent);
    expect(getContentJson).not.toContain('secret-llm.corp.internal');
    expect(getContentJson).not.toContain('providerFingerprint');
    expect(getContentJson).not.toContain('cachedKeys');
    expect(getContentJson).not.toContain('pageOverrides');
    expect(getContentJson).not.toContain('styleBuckets');
    if (getFromContent.ok) {
      expect(getFromContent.data).toMatchObject({
        mode: 'bilingual',
        hasLiveCache: true,
        liveCacheCount: 1,
        matchesActiveProvider: true,
      });
      expect(Object.keys(getFromContent.data as Record<string, unknown>).sort()).toEqual([
        'hasLiveCache',
        'liveCacheCount',
        'matchesActiveProvider',
        'mode',
        'updatedAt',
      ]);
    }

    // Trusted popup/study surface still receives the full snapshot
    const getFromPopup = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl },
      popupSender,
    );
    expect(getFromPopup.ok).toBe(true);
    if (getFromPopup.ok) {
      expect(getFromPopup.data).toMatchObject({
        pageUrl,
        mode: 'bilingual',
        hasLiveCache: true,
        liveCacheCount: 1,
      });
      expect((getFromPopup.data as { providerFingerprint?: string }).providerFingerprint).toContain(
        'secret-llm.corp.internal',
      );
    }
  });

  it('14. B2-F-002: prevents delayed GET_PUBLIC_SETTINGS/GET_SETTINGS from stale docA overwriting live docB and preserves tracked documentId on PING_CONTENT_READY', async () => {
    const urlB = 'https://reader.example.com/page-b';
    const urlA = 'https://reader.example.com/page-a';
    openTabs = [makeTab(urlB, 10)];

    let liveDocId = 'docB';
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY') {
          if (opts?.documentId === undefined || opts.documentId === liveDocId) {
            return { ok: true, ready: true };
          }
          throw new Error('Receiving end does not exist');
        }
        return { ok: true };
      },
    );

    const senderB = makeContentSender(urlB, 10, 'docB');
    const senderA = makeContentSender(urlB, 10, 'docA');
    const senderAOldUrl = makeContentSender(urlA, 10, 'docA');

    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderB)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(true);

    // Delayed GET_PUBLIC_SETTINGS & GET_SETTINGS from stale docA (same or old URL) MUST fail STALE_DOCUMENT
    expect(await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderA)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await handleRuntimeMessage({ type: 'GET_SETTINGS' }, senderAOldUrl)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(false);

    // Legitimate navigation to docC (docB stops responding, docC responds ok: true) succeeds and supersedes docB
    liveDocId = 'docC';
    const urlC = 'https://reader.example.com/page-c';
    openTabs = [makeTab(urlC, 10)];
    const senderC = makeContentSender(urlC, 10, 'docC');
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderC)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docC')).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(false);

    // ensureAndDispatchTabCommand preserves tracked documentId when PING_CONTENT_READY omits documentId
    const dispatchRes = await ensureAndDispatchTabCommand(10, { type: 'TOGGLE_BILINGUAL' });
    expect(dispatchRes).toEqual({ delivered: true, injected: false });
    expect(tabsSendMessage).toHaveBeenLastCalledWith(
      10,
      { type: 'TOGGLE_BILINGUAL', expectedUrl: urlC },
      { frameId: 0, documentId: 'docC' },
    );
    expect(await isDocumentCurrentForTab(10, 'docC')).toBe(true);
  });

  it('15. B2-F-003 & B3-F-007: reconciles permission revocation via hydrated session tracked docs even when tab.url is redacted to undefined and scripting fails', async () => {
    const revokedUrl = 'https://revoked-host.example.com/doc';
    await recordActiveDocument(77, { documentId: 'doc-revoked-77', url: revokedUrl });
    const encToken = await issueEncounterToken({
      tabId: 77,
      documentId: 'doc-revoked-77',
      wordId: 'w1',
      senseId: 's1',
    });
    const controller = new AbortController();
    acquireLlmSlot({
      kind: 'stream',
      tabId: 77,
      origin: 'http://127.0.0.1:3425',
      controller,
    });

    // Simulate MV3 SW restart before permissions.onRemoved fires
    simulateWorkerRestartForTest();

    // Chrome redacts tab.url to undefined after permission removal, and scripting throws transiently
    openTabs = [{ ...makeTab(revokedUrl, 77), url: undefined }];
    const unregisterMock = chrome.scripting.unregisterContentScripts as ReturnType<typeof vi.fn>;
    unregisterMock.mockRejectedValueOnce(new Error('scripting service unavailable'));
    (chrome.scripting.getRegisteredContentScripts as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      [{ id: SITE_CONTENT_SCRIPT_ID }],
    );

    const res = await reconcilePermissionsChange({
      pubSettings: {
        ...DEFAULT_PUBLIC_SETTINGS,
        siteAutoAttach: { allSites: false, origins: ['https://revoked-host.example.com/*'] },
      },
      removedOrigins: ['https://revoked-host.example.com/*'],
    });

    expect(res.torndownTabs).toBe(1);
    expect(controller.signal.aborted).toBe(true);
    expect(
      await verifyEncounterToken(encToken, {
        tabId: 77,
        documentId: 'doc-revoked-77',
        wordId: 'w1',
        senseId: 's1',
      }),
    ).toBe(false);
    expect(tabsSendMessage).toHaveBeenCalledWith(
      77,
      { type: 'TEARDOWN_CONTENT_INSTANCE', reason: 'permission_revoked' },
      { frameId: 0, documentId: 'doc-revoked-77' },
    );
  });

  it('16. B2-F-004: emits terminal TASK_CANCELLED when stream is aborted externally while keeping disconnect and caller-replaced streams silent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      }),
    );

    const content = makeContentSender('https://reader.example.com/article', 10, 'doc-cancel-1');
    await recordActiveDocument(10, {
      documentId: 'doc-cancel-1',
      url: 'https://reader.example.com/article',
    });
    const port1 = createMockPort(content);
    attachStreamPort(port1.port);
    port1.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'resilience',
      paragraph: 'System resilience matters.',
      sourceTitle: 'Article',
      sourceUrl: 'https://reader.example.com/article',
    });

    await vi.waitFor(() => {
      expect(getConcurrencySnapshot().globalActive).toBe(1);
    });

    // External cancellation (e.g. origin permission revoked) -> MUST emit terminal TASK_CANCELLED and release slot
    expect(cancelOriginTasks('http://127.0.0.1:3425')).toBe(1);
    await vi.waitFor(() => {
      expect(port1.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(port1.posted.filter((e) => e.type === 'ERROR')).toHaveLength(1);
    expect(port1.posted.find((e) => e.type === 'ERROR')).toMatchObject({
      type: 'ERROR',
      code: 'TASK_CANCELLED',
    });
    expect(getConcurrencySnapshot().globalActive).toBe(0);

    // Caller-replaced message on same port keeps aborted prior request silent
    const port2 = createMockPort(content);
    attachStreamPort(port2.port);
    port2.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'first',
      paragraph: 'First paragraph.',
      sourceTitle: 'Article',
      sourceUrl: 'https://reader.example.com/article',
    });
    await vi.waitFor(() => {
      expect(getConcurrencySnapshot().globalActive).toBe(1);
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(makeSseStream(['第二段译文']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    port2.emitMessage({
      kind: 'QUICK_TRANSLATE',
      text: 'second',
      paragraph: 'Second paragraph.',
      sourceTitle: 'Article',
      sourceUrl: 'https://reader.example.com/article',
    });
    await vi.waitFor(() => {
      expect(port2.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(port2.posted.some((e) => e.type === 'ERROR')).toBe(false);
    expect(getConcurrencySnapshot().globalActive).toBe(0);
  });

  it('17. B2-F-005 & B2-F-006: counts diagnostic slots toward per-tab cap and enforces PROFILE_MISMATCH on cacheOnly without touching vault or network', async () => {
    // 1. B2-F-005: 1 diagnostic + 2 batches on study tab 90 = 3 -> 4th slot rejected
    const d1 = acquireLlmSlot({ kind: 'diagnostic', tabId: 90, origin: 'http://127.0.0.1:3425' });
    const b1 = acquireLlmSlot({ kind: 'batch', tabId: 90, origin: 'http://127.0.0.1:3425' });
    const b2 = acquireLlmSlot({ kind: 'batch', tabId: 90, origin: 'http://127.0.0.1:3425' });
    expect(d1.ok && b1.ok && b2.ok).toBe(true);
    expect(getConcurrencySnapshot().byTab[90]).toBe(3);
    expect(acquireLlmSlot({ kind: 'stream', tabId: 90 })).toMatchObject({
      ok: false,
      code: 'CONCURRENCY_LIMIT',
    });
    if (d1.ok) d1.release();
    if (b1.ok) b1.release();
    if (b2.ok) b2.release();

    // 2. B2-F-006: cacheOnly profile expectation check independent of vault and network permission
    const pageUrl = 'https://reader.example.com/article';
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-cache-only-f006') {
          return { ok: true, ready: true };
        }
        return undefined;
      },
    );
    const content = makeContentSender(pageUrl, 10, 'doc-cache-only-f006');
    const styleRes = await handleRuntimeMessage(
      { type: 'SET_TRANSLATION_STYLE', style: 'concise' },
      studySender,
    );
    expect(styleRes.ok).toBe(true);

    const pubRes = await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, content);
    expect(pubRes.ok).toBe(true);
    const currentPub = (pubRes as { ok: true; data: ContentPublicSettings }).data;
    expect(currentPub.profileGeneration).toBe(1);

    // Revoke ALL network permissions and ensure fetch is never called
    grantedOrigins = [];
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const permContainsSpy = chrome.permissions.contains as ReturnType<typeof vi.fn>;
    permContainsSpy.mockClear();

    // Stale expectedProfileGeneration -> PROFILE_MISMATCH
    const portStaleGen = createMockPort(content);
    attachStreamPort(portStaleGen.port);
    portStaleGen.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached paragraph'],
      pageTitle: 'Article',
      pageUrl,
      expectedPageUrl: pageUrl,
      cacheOnly: true,
      expectedProviderFingerprint: currentPub.activeProviderFingerprint,
      expectedProfileGeneration: 0,
    });
    await vi.waitFor(() => {
      expect(portStaleGen.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(portStaleGen.posted[0]).toMatchObject({ type: 'ERROR', code: 'PROFILE_MISMATCH' });

    // Stale expectedProviderFingerprint -> PROFILE_MISMATCH
    const portStaleFp = createMockPort(content);
    attachStreamPort(portStaleFp.port);
    portStaleFp.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached paragraph'],
      pageTitle: 'Article',
      pageUrl,
      expectedPageUrl: pageUrl,
      cacheOnly: true,
      expectedProviderFingerprint: 'fp:00000000000000000000000000000000',
      expectedProfileGeneration: 1,
    });
    await vi.waitFor(() => {
      expect(portStaleFp.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(portStaleFp.posted[0]).toMatchObject({ type: 'ERROR', code: 'PROFILE_MISMATCH' });

    // Matching opaque activeProviderFingerprint + profileGeneration succeeds even with ZERO network permissions
    const portMatch = createMockPort(content);
    attachStreamPort(portMatch.port);
    portMatch.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Cached paragraph'],
      pageTitle: 'Article',
      pageUrl,
      expectedPageUrl: pageUrl,
      cacheOnly: true,
      expectedProviderFingerprint: currentPub.activeProviderFingerprint,
      expectedProfileGeneration: 1,
    });
    await vi.waitFor(() => {
      expect(portMatch.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(permContainsSpy).not.toHaveBeenCalled();
  });

  it('12. wires background/index.ts lifecycle listeners (permissions onAdded/onRemoved, tabs.onRemoved cleanup, unknown port disconnect, and on-demand commands)', async () => {
    vi.resetModules();

    const onAddedListeners: Array<() => void> = [];
    const onRemovedPermListeners: Array<(perms: chrome.permissions.Permissions) => void> = [];
    const onRemovedTabListeners: Array<(tabId: number) => void> = [];
    const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
    const onCommandListeners: Array<(cmd: string) => void> = [];

    const executeScript = vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'doc-cmd-1' }]);
    const cmdSendMessage = vi
      .fn()
      // First PING rejects (content not injected yet), second sends OPEN_DIALOG_BUBBLE
      .mockRejectedValueOnce(new Error('Receiving end does not exist'))
      .mockResolvedValueOnce({ ok: true });

    openTabs = [makeTab('https://reader.example.com/article', 10)];

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
        onConnect: {
          addListener: (fn: (port: chrome.runtime.Port) => void) => onConnectListeners.push(fn),
        },
      },
      storage: {
        local: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: storageMap[key] } : { ...storageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
      },
      permissions: {
        getAll: vi.fn(async () => ({ origins: [...grantedOrigins] })),
        contains: vi.fn(async () => true),
        onAdded: { addListener: (fn: () => void) => onAddedListeners.push(fn) },
        onRemoved: {
          addListener: (fn: (perms: chrome.permissions.Permissions) => void) =>
            onRemovedPermListeners.push(fn),
        },
      },
      scripting: {
        executeScript,
        getRegisteredContentScripts: vi.fn(async () => []),
        registerContentScripts: vi.fn(async () => undefined),
        unregisterContentScripts: vi.fn(async () => undefined),
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => [...dynamicRules]),
        updateDynamicRules: updateDynamicRulesSpy,
      },
      tabs: {
        get: vi.fn(async () => openTabs[0]),
        query: vi.fn(async () => openTabs),
        sendMessage: cmdSendMessage,
        onRemoved: {
          addListener: (fn: (tabId: number) => void) => onRemovedTabListeners.push(fn),
        },
      },
      commands: {
        onCommand: {
          addListener: (fn: (cmd: string) => void) => onCommandListeners.push(fn),
        },
      },
    });

    await import('../../src/background/index');

    expect(onAddedListeners).toHaveLength(1);
    expect(onRemovedPermListeners).toHaveLength(1);
    expect(onRemovedTabListeners).toHaveLength(1);
    expect(onConnectListeners).toHaveLength(1);
    expect(onCommandListeners).toHaveLength(1);

    // Unknown port name is immediately disconnected
    const unknownPort = {
      name: 'unknown-malicious-port',
      disconnect: vi.fn(),
      postMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    } as unknown as chrome.runtime.Port;
    onConnectListeners[0](unknownPort);
    expect(unknownPort.disconnect).toHaveBeenCalledTimes(1);

    // Keyboard command Alt+Q injects content.js on demand via ensureAndDispatchTabCommand
    onCommandListeners[0]('open-dialog-bubble');
    await vi.waitFor(() => {
      expect(executeScript).toHaveBeenCalledWith({
        target: { tabId: 10, frameIds: [0] },
        files: ['content.js'],
      });
      expect(cmdSendMessage).toHaveBeenLastCalledWith(
        10,
        { type: 'OPEN_DIALOG_BUBBLE', expectedUrl: 'https://reader.example.com/article' },
        { frameId: 0, documentId: 'doc-cmd-1' },
      );
    });
  });

  it('18. B2-F-005 & B2-F-002: background/index.ts cancels study-tab diagnostics on tabs.onRemoved and distinguishes reload vs SPA navigation on tabs.onUpdated', async () => {
    vi.resetModules();

    const onRemovedTabListeners: Array<(tabId: number) => void> = [];
    const onUpdatedTabListeners: Array<
      (tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => void
    > = [];
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (res: unknown) => void,
      ) => boolean
    > = [];

    let abortDiagnosticFetch!: () => void;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        abortDiagnosticFetch = () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        init?.signal?.addEventListener('abort', abortDiagnosticFetch);
        // Second call resolves immediately
        if (fetchMock.mock.calls.length > 1) {
          resolve(
            new Response(
              JSON.stringify({
                choices: [{ message: { content: 'OK' } }],
                usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pageUrl = 'https://reader.example.com/article';
    openTabs = [makeTab(pageUrl, 10), makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 90)];

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
        onInstalled: { addListener: vi.fn() },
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
      storage: {
        local: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: storageMap[key] } : { ...storageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
        session: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: sessionStorageMap[key] } : { ...sessionStorageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(sessionStorageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete sessionStorageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
      },
      permissions: {
        getAll: vi.fn(async () => ({ origins: [...grantedOrigins] })),
        contains: vi.fn(async () => true),
      },
      scripting: {
        getRegisteredContentScripts: vi.fn(async () => []),
        registerContentScripts: vi.fn(async () => undefined),
        unregisterContentScripts: vi.fn(async () => undefined),
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => [...dynamicRules]),
        updateDynamicRules: updateDynamicRulesSpy,
      },
      tabs: {
        get: vi.fn(async (tabId: number) => {
          const found = openTabs.find((t) => t.id === tabId);
          if (!found) throw new Error('Tab not found');
          return found;
        }),
        query: vi.fn(async () => openTabs),
        sendMessage: vi.fn().mockResolvedValue({ ok: true, ready: true }),
        onRemoved: {
          addListener: (fn: (tabId: number) => void) => onRemovedTabListeners.push(fn),
        },
        onUpdated: {
          addListener: (fn: (tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => void) =>
            onUpdatedTabListeners.push(fn),
        },
      },
      commands: { onCommand: { addListener: vi.fn() } },
    });

    await import('../../src/background/index');
    expect(onRemovedTabListeners).toHaveLength(1);
    expect(onUpdatedTabListeners).toHaveLength(1);
    expect(onMessageListeners).toHaveLength(1);

    const dispatchViaIndex = (msg: unknown, sender: chrome.runtime.MessageSender) =>
      new Promise<Record<string, unknown>>((resolve) => {
        onMessageListeners[0](msg, sender, (res) => resolve(res as Record<string, unknown>));
      });

    // 1. Start TEST_CONNECTION on study tab 90
    const diagPromise = dispatchViaIndex(
      {
        type: 'TEST_CONNECTION',
        provider: {
          id: 'local-magpie',
          name: 'Magpie',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:3425/v1',
          model: 'codex/gpt-6.2-sol',
          stripOriginHeader: true,
        },
      },
      studySender,
    );
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Close study tab 90 -> cancels in-flight diagnostic & frees diagnostic slot immediately
    onRemovedTabListeners[0](90);
    const cancelledDiag = await diagPromise;
    expect(cancelledDiag).toMatchObject({ ok: false, code: 'ABORTED' });

    const studySender2: chrome.runtime.MessageSender = {
      ...studySender,
      tab: makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 91),
    };
    const nextDiag = await dispatchViaIndex(
      {
        type: 'TEST_CONNECTION',
        provider: {
          id: 'local-magpie',
          name: 'Magpie',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:3425/v1',
          model: 'codex/gpt-6.2-sol',
          stripOriginHeader: true,
        },
      },
      studySender2,
    );
    expect(nextDiag).toMatchObject({ ok: true });

    // 2. Enroll doc-10 on tab 10, issue token, then fire SPA pushState (status undefined) -> still valid!
    const tab10Sender = makeContentSender(pageUrl, 10, 'doc-10-spa');
    expect((await dispatchViaIndex({ type: 'GET_PUBLIC_SETTINGS' }, tab10Sender)).ok).toBe(true);

    onUpdatedTabListeners[0](10, { url: `${pageUrl}#section-2` });
    expect((await dispatchViaIndex({ type: 'GET_SCAN_VOCABULARY' }, tab10Sender)).ok).toBe(true);

    // 3. Fire full document load (status === 'loading') -> marks doc-10-spa stale immediately!
    onUpdatedTabListeners[0](10, { status: 'loading' });
    await vi.waitFor(async () => {
      const scanAfterReload = await dispatchViaIndex({ type: 'GET_SCAN_VOCABULARY' }, tab10Sender);
      expect(scanAfterReload).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
    });
  });

  it('19. B2-F-002: fails closed with STALE_DOCUMENT when active-document record is missing (before enrollment or after cleanup)', async () => {
    const pageUrl = 'https://reader.example.com/untracked';
    openTabs = [makeTab(pageUrl, 10)];
    const untracked = makeContentSender(pageUrl, 10, 'doc-untracked');

    expect(await isDocumentCurrentForTab(10, 'doc-untracked')).toBe(false);

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const assertAllRoutesRejected = async () => {
      expect(
        await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl }, untracked),
      ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

      expect(
        await handleRuntimeMessage(
          {
            type: 'SAVE_PAGE_TRANSLATION_STATE',
            pageUrl,
            expectedPageUrl: pageUrl,
            pageTitle: 'Untracked',
            mode: 'bilingual',
          },
          untracked,
        ),
      ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

      expect(
        await handleRuntimeMessage(
          { type: 'CLEAR_PAGE_TRANSLATION_CACHE', pageUrl, expectedPageUrl: pageUrl },
          untracked,
        ),
      ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

      expect(
        await handleRuntimeMessage({ type: 'GET_PAGE_USAGE', pageUrl }, untracked),
      ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

      const port = createMockPort(untracked);
      attachStreamPort(port.port);
      port.emitMessage({
        kind: 'TRANSLATE_BATCH',
        texts: ['Untracked text'],
        pageTitle: 'Untracked',
        pageUrl,
        expectedPageUrl: pageUrl,
      });
      await vi.waitFor(() => {
        expect(port.posted.some((e) => e.type === 'ERROR')).toBe(true);
      });
      expect(port.posted[0]).toMatchObject({ type: 'ERROR', code: 'STALE_DOCUMENT' });
    };

    // 1) Before any enrollment
    await assertAllRoutesRejected();

    // 2) After legitimate enrollment followed by tab cleanup (clearActiveDocumentForTab)
    await recordActiveDocument(10, { documentId: 'doc-untracked', url: pageUrl });
    expect(await isDocumentCurrentForTab(10, 'doc-untracked')).toBe(true);
    await clearActiveDocumentForTab(10);
    expect(await isDocumentCurrentForTab(10, 'doc-untracked')).toBe(false);

    await assertAllRoutesRejected();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('20. B2-F-002: requires browser-backed tabs.get + documentId-targeted PING_CONTENT_READY confirmation for initial GET_PUBLIC_SETTINGS enrollment', async () => {
    const pageUrl = 'https://reader.example.com/enroll-check';
    const sender = makeContentSender(pageUrl, 10, 'doc-init-1');

    // 1) chrome.tabs.get rejects (e.g. closed tab) -> STALE_DOCUMENT
    openTabs = [];
    tabsSendMessage.mockResolvedValue({ ok: true, ready: true });
    expect(await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, sender)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await isDocumentCurrentForTab(10, 'doc-init-1')).toBe(false);

    // 2) chrome.tabs.get omits tab.url -> STALE_DOCUMENT
    openTabs = [{ ...makeTab(pageUrl, 10), url: undefined }];
    expect(await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, sender)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await isDocumentCurrentForTab(10, 'doc-init-1')).toBe(false);

    // 3) chrome.tabs.get returns a different URL -> STALE_DOCUMENT
    openTabs = [makeTab('https://reader.example.com/other-page', 10)];
    expect(await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, sender)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await isDocumentCurrentForTab(10, 'doc-init-1')).toBe(false);

    // 4) chrome.tabs.get matches, but PING_CONTENT_READY fails for ctx.documentId -> STALE_DOCUMENT
    openTabs = [makeTab(pageUrl, 10)];
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-init-1') {
          throw new Error('Receiving end does not exist');
        }
        return { ok: true, ready: true };
      },
    );
    expect(await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, sender)).toMatchObject({
      ok: false,
      code: 'STALE_DOCUMENT',
    });
    expect(await isDocumentCurrentForTab(10, 'doc-init-1')).toBe(false);

    // 5) Both chrome.tabs.get and documentId-targeted PING_CONTENT_READY confirm -> enrolls!
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY' && opts?.documentId === 'doc-init-1') {
          return { ok: true, ready: true };
        }
        throw new Error('Receiving end does not exist');
      },
    );
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, sender)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'doc-init-1')).toBe(true);
  });

  it('21. B2-F-002: preserves needsRevalidation on ID-less ensureAndDispatchTabCommand readiness replies across same-URL reloads', async () => {
    const urlA = 'https://reader.example.com/same-url';
    openTabs = [makeTab(urlA, 10)];

    let liveDocId = 'docA';
    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY') {
          if (opts?.documentId === undefined || opts.documentId === liveDocId) {
            return { ok: true, ready: true };
          }
          throw new Error('Receiving end does not exist');
        }
        return { ok: true };
      },
    );

    const senderA = makeContentSender(urlA, 10, 'docA');
    const senderB = makeContentSender(urlA, 10, 'docB');

    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderA)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(true);

    // Same-URL reload begins (tabs.onUpdated status: 'loading' -> markTabNavigated)
    await markTabNavigated(10);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(false);

    // ID-less PING_CONTENT_READY via ensureAndDispatchTabCommand MUST NOT clear needsRevalidation or re-authorize docA
    const dispatchRes = await ensureAndDispatchTabCommand(10, { type: 'TOGGLE_BILINGUAL' });
    expect(dispatchRes).toEqual({ delivered: true, injected: false });

    const trackedMidReload = await getTrackedActiveDocumentForTab(10);
    expect(trackedMidReload?.needsRevalidation).toBe(true);
    expect(trackedMidReload?.documentId).toBe('docA');
    expect(trackedMidReload?.supersededDocumentIds).toContain('docA');
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(false);
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlA }, senderA),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

    // New document docB at the same URL completes live handshake -> enrolls, while docA remains STALE_DOCUMENT
    liveDocId = 'docB';
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderB)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(false);
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlA }, senderB),
    ).toMatchObject({ ok: true });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlA }, senderA),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
  });

  it('22. B2-F-002: allows BFCache-restored document docA to re-enroll via GET_PUBLIC_SETTINGS while rejecting inactive docB as STALE_DOCUMENT', async () => {
    const urlA = 'https://reader.example.com/bfcache-a';
    const urlB = 'https://reader.example.com/bfcache-b';
    let liveDocId = 'docA';

    tabsSendMessage.mockImplementation(
      async (_tabId: number, cmd: { type: string }, opts?: { documentId?: string }) => {
        if (cmd.type === 'PING_CONTENT_READY') {
          if (opts?.documentId === undefined || opts.documentId === liveDocId) {
            return { ok: true, ready: true };
          }
          throw new Error('Receiving end does not exist');
        }
        return { ok: true };
      },
    );

    const senderA = makeContentSender(urlA, 10, 'docA');
    const senderB = makeContentSender(urlB, 10, 'docB');

    // 1) Enroll docA on urlA
    openTabs = [makeTab(urlA, 10)];
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderA)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(true);

    // 2) Navigate to urlB -> docB becomes live and docA is superseded
    await markTabNavigated(10);
    liveDocId = 'docB';
    openTabs = [makeTab(urlB, 10)];
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderB)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(false);

    // 3) Browser Back restores docA from BFCache (docA live again, docB inactive/frozen)
    liveDocId = 'docA';
    openTabs = [makeTab(urlA, 10)];

    // Before re-enrollment, docA is still rejected; after GET_PUBLIC_SETTINGS re-enrollment, docA regains access and docB is STALE_DOCUMENT
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlA }, senderA),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderA)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docA')).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'docB')).toBe(false);

    expect(
      await handleRuntimeMessage(
        {
          type: 'SAVE_PAGE_TRANSLATION_STATE',
          pageUrl: urlA,
          expectedPageUrl: urlA,
          pageTitle: 'BFCache A',
          mode: 'bilingual',
        },
        senderA,
      ),
    ).toMatchObject({ ok: true });
    expect(
      await handleRuntimeMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlB }, senderB),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
  });

  it('23. merges submitted followUpHistory when manually saving onto existing word and sentence entries without duplicating retries (Batch 3 F-009)', async () => {
    const pageUrl = 'https://reader.example.com/dedup-followup';
    const contentSender = makeContentSender(pageUrl, 12, 'doc-dedup');
    await recordActiveDocument(12, { documentId: 'doc-dedup', url: pageUrl });

    const oldReply = `old-answer-${'x'.repeat(3400)}`;
    const newReply = `new-answer-${'y'.repeat(4500)}`;

    // 1) Initial word save with prior follow-up turns
    const wordInputBase = {
      lemma: 'tenacious',
      displayWord: 'tenacious',
      wordForm: 'tenacious',
      inflections: ['tenacious'],
      contextMeaning: '执着的；顽强的',
      nuanceNote: '强调持续坚持',
      otherSenses: ['粘附的'],
      distractors: [{ meaning: '脆弱的', distinctionNote: '语义相反' }],
      originalSentence: 'A tenacious engineer checks every boundary.',
      surroundingParagraph: 'A tenacious engineer checks every boundary.',
      sourceUrl: pageUrl,
      sourceTitle: 'Dedup FollowUp Article',
    };

    const firstWordSave = await handleRuntimeMessage(
      {
        type: 'UPSERT_WORD_SENSE',
        input: {
          ...wordInputBase,
          followUpHistory: [
            { role: 'user', content: '第一个追问', createdAt: 1000 },
            { role: 'assistant', content: oldReply, createdAt: 1001 },
          ],
        },
      },
      contentSender,
    );
    expect(firstWordSave.ok).toBe(true);

    // 2) Second manual save on the existing word entry with a new 4,500-char reply
    const secondWordPayload = {
      ...wordInputBase,
      followUpHistory: [
        { role: 'user' as const, content: '第二个追问', createdAt: 2000 },
        { role: 'assistant' as const, content: newReply, createdAt: 2001 },
      ],
    };
    const secondWordSave = await handleRuntimeMessage(
      { type: 'UPSERT_WORD_SENSE', input: secondWordPayload },
      contentSender,
    );
    expect(secondWordSave.ok).toBe(true);
    if (secondWordSave.ok) {
      expect((secondWordSave.data as { deduplicated: boolean }).deduplicated).toBe(true);
    }

    // 3) Retry identical second save -> must NOT duplicate turns
    const retryWordSave = await handleRuntimeMessage(
      { type: 'UPSERT_WORD_SENSE', input: secondWordPayload },
      contentSender,
    );
    expect(retryWordSave.ok).toBe(true);

    const listedWords = await handleRuntimeMessage({ type: 'LIST_WORDS' }, studySender);
    expect(listedWords.ok).toBe(true);
    if (listedWords.ok) {
      const words = listedWords.data as Array<{
        lemma: string;
        senses: Array<{ followUpHistory: Array<{ role: string; content: string; createdAt: number }> }>;
      }>;
      const word = words.find((w) => w.lemma === 'tenacious');
      expect(word?.senses[0].followUpHistory).toEqual([
        { role: 'user', content: '第一个追问', createdAt: 1000 },
        { role: 'assistant', content: oldReply, createdAt: 1001 },
        { role: 'user', content: '第二个追问', createdAt: 2000 },
        { role: 'assistant', content: newReply, createdAt: 2001 },
      ]);
    }

    // 4) Same full merge + idempotent retry verification for existing sentence entries
    const sentInputBase = {
      sentence: 'What appears redundant at first often protects production under stress.',
      translation: '起初看似冗余的设计，往往在高压下守护着生产环境。',
      surroundingParagraph: 'What appears redundant at first often protects production under stress.',
      sourceUrl: pageUrl,
      sourceTitle: 'Dedup FollowUp Article',
      dissection: {
        coreTrunk: 'What appears redundant protects production.',
        clauses: [],
        grammarPoints: ['主语从句'],
      },
      extensions: { patterns: [], examples: [] },
    };

    expect(
      (
        await handleRuntimeMessage(
          {
            type: 'UPSERT_SENTENCE',
            input: {
              ...sentInputBase,
              followUpHistory: [
                { role: 'user', content: '长难句旧问', createdAt: 3000 },
                { role: 'assistant', content: oldReply, createdAt: 3001 },
              ],
            },
          },
          contentSender,
        )
      ).ok,
    ).toBe(true);

    const secondSentPayload = {
      ...sentInputBase,
      followUpHistory: [
        { role: 'user' as const, content: '长难句新问', createdAt: 4000 },
        { role: 'assistant' as const, content: newReply, createdAt: 4001 },
      ],
    };
    const secondSentSave = await handleRuntimeMessage(
      { type: 'UPSERT_SENTENCE', input: secondSentPayload },
      contentSender,
    );
    expect(secondSentSave.ok).toBe(true);
    if (secondSentSave.ok) {
      expect((secondSentSave.data as { deduplicated: boolean }).deduplicated).toBe(true);
    }

    // Retry identical second sentence save -> zero duplicates
    expect(
      (await handleRuntimeMessage({ type: 'UPSERT_SENTENCE', input: secondSentPayload }, contentSender))
        .ok,
    ).toBe(true);

    const listedSentences = await handleRuntimeMessage({ type: 'LIST_SENTENCES' }, studySender);
    expect(listedSentences.ok).toBe(true);
    if (listedSentences.ok) {
      const sentences = listedSentences.data as Array<{
        id: string;
        sentence: string;
        followUpHistory: Array<{ role: string; content: string; createdAt: number }>;
      }>;
      expect(sentences).toHaveLength(1);
      expect(sentences[0].followUpHistory).toEqual([
        { role: 'user', content: '长难句旧问', createdAt: 3000 },
        { role: 'assistant', content: oldReply, createdAt: 3001 },
        { role: 'user', content: '长难句新问', createdAt: 4000 },
        { role: 'assistant', content: newReply, createdAt: 4001 },
      ]);

      // 5) Overlapping concurrent saves + follow-up appends preserve EVERY turn atomically (F-001)
      const wordRes = await handleRuntimeMessage({ type: 'LIST_WORDS' }, studySender);
      const savedWord = (wordRes.ok
        ? (wordRes.data as Array<{ id: string; lemma: string; senses: Array<{ senseId: string }> }>).find(
            (w) => w.lemma === 'tenacious',
          )
        : undefined)!;

      const concurrentWordResults = await Promise.all([
        handleRuntimeMessage(
          {
            type: 'UPSERT_WORD_SENSE',
            input: {
              ...wordInputBase,
              followUpHistory: [{ role: 'user', content: '并发词追问 A', createdAt: 5001 }],
            },
          },
          contentSender,
        ),
        handleRuntimeMessage(
          {
            type: 'UPSERT_WORD_SENSE',
            input: {
              ...wordInputBase,
              followUpHistory: [{ role: 'user', content: '并发词追问 B', createdAt: 5002 }],
            },
          },
          contentSender,
        ),
        handleRuntimeMessage(
          {
            type: 'APPEND_WORD_FOLLOWUP',
            wordId: savedWord.id,
            senseId: savedWord.senses[0].senseId,
            messages: [{ role: 'assistant', content: '并发词追加 C', createdAt: 5003 }],
          },
          studySender,
        ),
      ]);
      expect(concurrentWordResults.every((r) => r.ok)).toBe(true);

      const concurrentSentResults = await Promise.all([
        handleRuntimeMessage(
          {
            type: 'UPSERT_SENTENCE',
            input: {
              ...sentInputBase,
              followUpHistory: [{ role: 'user', content: '并发句追问 A', createdAt: 6001 }],
            },
          },
          contentSender,
        ),
        handleRuntimeMessage(
          {
            type: 'UPSERT_SENTENCE',
            input: {
              ...sentInputBase,
              followUpHistory: [{ role: 'user', content: '并发句追问 B', createdAt: 6002 }],
            },
          },
          contentSender,
        ),
        handleRuntimeMessage(
          {
            type: 'APPEND_SENTENCE_FOLLOWUP',
            sentenceId: sentences[0].id,
            messages: [{ role: 'assistant', content: '并发句追加 C', createdAt: 6003 }],
          },
          studySender,
        ),
      ]);
      expect(concurrentSentResults.every((r) => r.ok)).toBe(true);

      const finalWords = await handleRuntimeMessage({ type: 'LIST_WORDS' }, studySender);
      expect(finalWords.ok).toBe(true);
      if (finalWords.ok) {
        const w = (finalWords.data as Array<{ lemma: string; senses: Array<{ followUpHistory: Array<{ content: string }> }> }>).find(
          (item) => item.lemma === 'tenacious',
        );
        const contents = w?.senses[0].followUpHistory.map((m) => m.content) ?? [];
        expect(contents).toContain('并发词追问 A');
        expect(contents).toContain('并发词追问 B');
        expect(contents).toContain('并发词追加 C');
        expect(contents).toHaveLength(7);
      }

      const finalSents = await handleRuntimeMessage({ type: 'LIST_SENTENCES' }, studySender);
      expect(finalSents.ok).toBe(true);
      if (finalSents.ok) {
        const s = (finalSents.data as Array<{ followUpHistory: Array<{ content: string }> }>)[0];
        const contents = s.followUpHistory.map((m) => m.content);
        expect(contents).toContain('并发句追问 A');
        expect(contents).toContain('并发句追问 B');
        expect(contents).toContain('并发句追加 C');
        expect(contents).toHaveLength(7);
      }

      // 6) Overlapping note edits and review updates preserve concurrent follow-up saves (F-003)
      await Promise.all([
        handleRuntimeMessage(
          {
            type: 'UPSERT_WORD_SENSE',
            input: {
              ...wordInputBase,
              followUpHistory: [{ role: 'user', content: '并发备注期词追问 D', createdAt: 7001 }],
            },
          },
          contentSender,
        ),
        setSenseState(savedWord.id, savedWord.senses[0].senseId, { userNote: '重要词汇备注' }),
        handleRuntimeMessage(
          {
            type: 'RECORD_WORD_ENCOUNTER',
            wordId: savedWord.id,
            senseId: savedWord.senses[0].senseId,
            solved: true,
          },
          studySender,
        ),
        handleRuntimeMessage(
          {
            type: 'UPSERT_SENTENCE',
            input: {
              ...sentInputBase,
              followUpHistory: [{ role: 'user', content: '并发复习期句追问 D', createdAt: 8001 }],
            },
          },
          contentSender,
        ),
        setSentenceState(sentences[0].id, { userNote: '重要长难句备注' }),
        handleRuntimeMessage(
          {
            type: 'RECORD_SENTENCE_REVIEW',
            sentenceId: sentences[0].id,
            solved: true,
            puzzleType: 'clause-role',
            hintsUsed: 0,
          },
          studySender,
        ),
      ]);

      const afterNoteWord = await getWordByLemma('tenacious');
      expect(afterNoteWord?.senses[0].userNote).toBe('重要词汇备注');
      expect(afterNoteWord?.senses[0].encounterCount).toBe(1);
      expect(afterNoteWord?.senses[0].followUpHistory.map((m) => m.content)).toContain(
        '并发备注期词追问 D',
      );
      expect(afterNoteWord?.senses[0].followUpHistory).toHaveLength(8);

      const afterNoteSents = await listSentences();
      expect(afterNoteSents[0].userNote).toBe('重要长难句备注');
      expect(afterNoteSents[0].reviewCount).toBe(1);
      expect(afterNoteSents[0].followUpHistory.map((m) => m.content)).toContain(
        '并发复习期句追问 D',
      );
      expect(afterNoteSents[0].followUpHistory).toHaveLength(8);
    }
  });

  it('27. revalidates same-document SPA history.pushState (status=loading with url) via live PING_CONTENT_READY while rejecting BFCache/cross-document/reload STALE_DOCUMENT', async () => {
    const urlA = 'https://spa.example.com/article-0';
    const urlB = 'https://spa.example.com/article-1';
    const urlC = 'https://spa.example.com/article-2';
    openTabs = [makeTab(urlA, 10)];

    let liveDocId = 'doc-spa-live';
    let liveUrl = urlA;
    tabsSendMessage.mockImplementation(
      async (
        _tabId: number,
        cmd: { type: string; expectedUrl?: string },
        opts?: { documentId?: string },
      ) => {
        if (cmd.type === 'PING_CONTENT_READY') {
          if (opts?.documentId === liveDocId && (!cmd.expectedUrl || cmd.expectedUrl === liveUrl)) {
            return { ok: true, ready: true };
          }
          return { ok: false, ready: false };
        }
        return { ok: true };
      },
    );

    // 1. Initial enrollment at urlA
    const senderA = makeContentSender(urlA, 10, 'doc-spa-live');
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderA)).ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'doc-spa-live')).toBe(true);

    // 2. Chromium emits status:'loading' + nextUrl on same-document history.pushState('/article-1')
    liveUrl = urlB;
    openTabs = [makeTab(urlB, 10)];
    await markTabNavigated(10, { nextUrl: urlB });
    expect(await isDocumentCurrentForTab(10, 'doc-spa-live')).toBe(false);

    // Same documentId at live urlB revalidates cleanly on page-scoped RPC and TRANSLATE_BATCH stream
    const senderB = makeContentSender(urlB, 10, 'doc-spa-live');
    const stateB = await handleRuntimeMessage(
      { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlB },
      senderB,
    );
    expect(stateB.ok).toBe(true);
    expect(await isDocumentCurrentForTab(10, 'doc-spa-live')).toBe(true);

    const trackedB = await getTrackedActiveDocumentForTab(10);
    expect(trackedB?.url).toBe(urlB);
    expect(trackedB?.needsRevalidation).toBeUndefined();

    // 3. SPA pushState urlB -> urlC (no RPC) -> back to urlB still revalidates via pendingSpaUrl
    liveUrl = urlC;
    openTabs = [makeTab(urlC, 10)];
    await markTabNavigated(10, { nextUrl: urlC });
    liveUrl = urlB;
    openTabs = [makeTab(urlB, 10)];
    await markTabNavigated(10, { nextUrl: urlB });

    const portB = createMockPort(senderB);
    attachStreamPort(portB.port);
    portB.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [],
      pageTitle: 'SPA B',
      pageUrl: urlB,
      expectedPageUrl: urlB,
    });
    await vi.waitFor(() => {
      expect(portB.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    // 4. Cross-document navigation to urlC (new doc-next-2, old doc-spa-live frozen/unresponsive) -> STALE_DOCUMENT
    liveDocId = 'doc-next-2';
    liveUrl = urlC;
    openTabs = [makeTab(urlC, 10)];
    await markTabNavigated(10, { nextUrl: urlC });

    const spoofedOldDocAtUrlC = makeContentSender(urlC, 10, 'doc-spa-live');
    expect(
      await handleRuntimeMessage(
        { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlC },
        spoofedOldDocAtUrlC,
      ),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

    // 5. Full reload without URL change (markTabNavigated(10) without nextUrl) -> STALE_DOCUMENT even if ping would reply
    liveDocId = 'doc-next-2';
    const senderC = makeContentSender(urlC, 10, 'doc-next-2');
    expect((await handleRuntimeMessage({ type: 'GET_PUBLIC_SETTINGS' }, senderC)).ok).toBe(true);
    await markTabNavigated(10);
    expect(
      await handleRuntimeMessage(
        { type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: urlC },
        senderC,
      ),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });
  });
});
