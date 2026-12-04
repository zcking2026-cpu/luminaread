import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitBatchCache,
  prepareBatchTranslation,
  resetInferredRevisionRegistryForTest,
} from '../../src/background/batch-cache';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import {
  resolveTranslationTaskKind,
  routeModelForTask,
} from '../../src/background/model-router';
import { resetRouterStateForTest } from '../../src/background/router';
import { handleDiagnosticsMessage } from '../../src/background/services/diagnostics-service';
import type { ServiceContext } from '../../src/background/services/page-scope';
import { handleSettingsMessage } from '../../src/background/services/settings-service';
import { handleTranslationMessage } from '../../src/background/services/translation-service';
import { attachStreamPort } from '../../src/background/stream-handler';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import * as capabilitiesModule from '../../src/llm/capabilities';
import type { StreamEvent } from '../../src/shared/types/messages';
import type {
  ContentPublicSettings,
  ProviderConfig,
  ScopedTranslationPreference,
} from '../../src/shared/types/settings';
import {
  BUILTIN_MODEL_PRICING,
  resolveDetailedModelPrice,
} from '../../src/shared/utils/pricing';
import {
  createSectionedTranslationParser,
  finalizeSectionedTranslationDetailed,
  finalizeSectionedTranslationStream,
} from '../../src/shared/utils/stream-parser';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { resetDbForTest } from '../../src/storage/db';
import { upsertUserGlossaryEntry } from '../../src/storage/glossary-repo';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
} from '../../src/storage/page-state-repo';
import { getGlobalUsageSummary } from '../../src/storage/usage-repo';
import {
  loadPublicSettings,
  makePublicProviderFingerprint,
  normalizeSitePreferenceKey,
  projectContentSettings,
  resetSettingsStoreForTest,
  resolveScopedReadingPreference,
  savePublicSettings,
  saveSettings,
  setHighlightKeyPoints,
  setPreferredTranslationMode,
  setScopedPreference,
  toContentPublicSettings,
} from '../../src/storage/settings-store';

const EXT_ID = 'p5-part-a-ext';

const primaryProvider: ProviderConfig = {
  id: 'primary',
  name: 'Primary Reasoning',
  type: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:4100/v1',
  apiKey: '',
  model: 'gpt-5',
  stripOriginHeader: true,
};

const fastProvider: ProviderConfig = {
  id: 'fast',
  name: 'Fast Translator',
  type: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:4200/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  stripOriginHeader: true,
};

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html`,
  tab: {
    id: 200,
    url: `chrome-extension://${EXT_ID}/study.html`,
  } as chrome.tabs.Tab,
};

function makeTrustedScope(): ServiceContext {
  return {
    ctx: { kind: 'study', tabId: 200 },
    sender: studySender,
    isTrusted: true,
  };
}

function makeContentScope(tabId: number, tabUrl: string, documentId = 'doc-1'): ServiceContext {
  const origin = new URL(tabUrl).origin;
  return {
    ctx: {
      kind: 'content',
      tabId,
      origin,
      tabUrl,
      documentId,
    },
    sender: {
      id: EXT_ID,
      frameId: 0,
      url: tabUrl,
      documentId,
      tab: { id: tabId, url: tabUrl } as chrome.tabs.Tab,
    },
    isTrusted: false,
  };
}

function createMockPort(sender: chrome.runtime.MessageSender = studySender) {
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
    posted,
    emitMessage: (msg: unknown) => messageListeners.forEach((fn) => fn(msg)),
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`),
        );
      }
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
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
}

describe('Phase 5 Wave 1 Part A — Multi-Tier Model Router', () => {
  it('routes ordinary translation to fast (when configured) and high-accuracy / complex / summary tasks to primary', () => {
    for (const style of ['standard', 'concise', 'plain', 'learning'] as const) {
      expect(resolveTranslationTaskKind({ style })).toBe('ordinary_translation');
    }
    expect(resolveTranslationTaskKind({ style: 'professional' })).toBe('high_accuracy_translation');
    expect(resolveTranslationTaskKind({ style: 'faithful' })).toBe('high_accuracy_translation');
    expect(resolveTranslationTaskKind({ style: 'standard', isRecovery: true })).toBe(
      'high_accuracy_translation',
    );
    expect(resolveTranslationTaskKind({ style: 'concise', isConciseFallback: true })).toBe(
      'high_accuracy_translation',
    );

    const withFast = { primaryProvider, fastTranslationProvider: fastProvider };
    const withoutFast = { primaryProvider, fastTranslationProvider: null };
    const incompleteFast = {
      primaryProvider,
      fastTranslationProvider: { ...fastProvider, model: '   ' },
    };

    // ordinary_translation -> fast when configured, primary otherwise
    const ordWithFast = routeModelForTask(withFast, 'ordinary_translation');
    expect(ordWithFast.slot).toBe('fast');
    expect(ordWithFast.provider).toBe(fastProvider);
    expect(ordWithFast.localFirst).toBe(false);
    expect(ordWithFast.shouldStream).toBe(true);
    expect(ordWithFast.supportsThinking).toBe(false);
    expect(ordWithFast.supportsListModels).toBe(true);
    expect(ordWithFast.capabilities.maxOutputTokens).toBe(8192);

    expect(routeModelForTask(withoutFast, 'ordinary_translation').slot).toBe('primary');
    expect(routeModelForTask(incompleteFast, 'ordinary_translation').slot).toBe('primary');

    // high_accuracy_translation, complex_understanding, article_summary -> ALWAYS primary even with fast configured
    const highAcc = routeModelForTask(withFast, 'high_accuracy_translation');
    expect(highAcc.slot).toBe('primary');
    expect(highAcc.provider).toBe(primaryProvider);
    expect(highAcc.reason).toBe('high_accuracy_requires_primary');
    expect(highAcc.supportsThinking).toBe(true);
    expect(highAcc.capabilities.maxTokensParam).toBe('max_completion_tokens');
    expect(highAcc.localFirst).toBe(false);

    const complex = routeModelForTask(withFast, 'complex_understanding');
    expect(complex.slot).toBe('primary');
    expect(complex.provider).toBe(primaryProvider);
    expect(complex.localFirst).toBe(false);

    const summary = routeModelForTask(withFast, 'article_summary');
    expect(summary.slot).toBe('primary');
    expect(summary.provider).toBe(primaryProvider);
    expect(summary.localFirst).toBe(false);

    // terminology_lookup -> localFirst: true, fallback fast ?? primary
    const termWithFast = routeModelForTask(withFast, 'terminology_lookup');
    expect(termWithFast.localFirst).toBe(true);
    expect(termWithFast.slot).toBe('fast');
    expect(termWithFast.provider).toBe(fastProvider);

    const termWithoutFast = routeModelForTask(withoutFast, 'terminology_lookup');
    expect(termWithoutFast.localFirst).toBe(true);
    expect(termWithoutFast.slot).toBe('primary');
    expect(termWithoutFast.provider).toBe(primaryProvider);
  });

  it('consumes resolveModelCapabilities across Anthropic, Gemini, and OpenAI reasoning providers', () => {
    const claudeDecision = routeModelForTask(
      {
        primaryProvider: {
          ...primaryProvider,
          type: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'claude-sonnet-4-20250514',
        },
        fastTranslationProvider: null,
      },
      'complex_understanding',
    );
    expect(claudeDecision.supportsThinking).toBe(true);
    expect(claudeDecision.shouldStream).toBe(true);
    expect(claudeDecision.supportsListModels).toBe(true);
    expect(claudeDecision.capabilities.maxOutputTokens).toBe(8192);

    const geminiDecision = routeModelForTask(
      {
        primaryProvider: {
          ...primaryProvider,
          type: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
        },
        fastTranslationProvider: null,
      },
      'article_summary',
    );
    expect(geminiDecision.supportsThinking).toBe(true);
    expect(geminiDecision.shouldStream).toBe(true);
    expect(geminiDecision.capabilities.maxOutputTokens).toBe(8192);
  });
});

describe('Phase 5 Wave 1 Part A — Service Routing, Coexisting styleBuckets, and Diagnostics Capabilities', () => {
  const storageMap: Record<string, unknown> = {};
  const sentTabMessages: Array<{ tabId: number; message: unknown }> = [];
  let openTabs: chrome.tabs.Tab[] = [];

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    resetInferredRevisionRegistryForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];
    sentTabMessages.length = 0;
    openTabs = [];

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
        },
      },
      tabs: {
        query: vi.fn(async () => openTabs),
        sendMessage: vi.fn(async (tabId: number, message: unknown) => {
          sentTabMessages.push({ tabId, message });
        }),
      },
      permissions: {
        contains: vi.fn(async () => true),
        getAll: vi.fn(async () => ({ origins: ['http://127.0.0.1/*'] })),
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => []),
        updateDynamicRules: vi.fn(async () => {}),
      },
    });
  });

  it('routes standard to fast and professional/faithful to primary while coexisting cleanly in styleBuckets (F-007)', async () => {
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'standard',
    });

    const pageUrl = 'https://docs.example.com/multi-tier-article';
    const sourceText = 'Zero-trust networks verify every request before granting access.';

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeSseResponse(['<<<P1>>>\n零信任网络在授权前会验证每次请求。']))
      .mockResolvedValueOnce(makeSseResponse(['<<<P1>>>\n零信任网络在授予访问权限前对每个请求实施验证。']));
    vi.stubGlobal('fetch', fetchMock);

    // 1. Standard style -> routes to fastProvider (:4200)
    const stdPort = createMockPort();
    attachStreamPort(stdPort.port);
    stdPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sourceText],
      pageTitle: 'Security Architecture',
      pageUrl,
      translationStyle: 'standard',
    });
    await vi.waitFor(() => expect(stdPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:4200/v1/chat/completions');

    // 2. Switch to professional style -> routes to primaryProvider (:4100)
    await savePublicSettings({ translationStyle: 'professional' });
    const proPort = createMockPort();
    attachStreamPort(proPort.port);
    proPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sourceText],
      pageTitle: 'Security Architecture',
      pageUrl,
      translationStyle: 'professional',
    });
    await vi.waitFor(() => expect(proPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');

    // 3. Both standard (fast) and professional (primary) entries coexist in styleBuckets with accurate ResolvedTranslationIdentity!
    const fastLookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...fastProvider, translationStyle: 'standard' },
      texts: [sourceText],
      restrictToPageKeys: true,
    });
    expect(fastLookup.translations[0]).toBe('零信任网络在授权前会验证每次请求。');
    expect(fastLookup.resolvedIdentities[0].providerFingerprint).toBe(
      makeProviderFingerprint(fastProvider),
    );

    // 4. cacheOnly restore for professional hits primary's entry with 0 network calls!
    fetchMock.mockClear();
    const cacheOnlyPort = createMockPort();
    attachStreamPort(cacheOnlyPort.port);
    cacheOnlyPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sourceText],
      pageTitle: 'Security Architecture',
      pageUrl,
      cacheOnly: true,
      translationStyle: 'professional',
    });
    await vi.waitFor(() => expect(cacheOnlyPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(fetchMock).not.toHaveBeenCalled();
    const cacheDone = cacheOnlyPort.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(cacheDone.payload.translations).toEqual([
      '零信任网络在授予访问权限前对每个请求实施验证。',
    ]);
  });

  it('checks supportsListModels capability in handleDiagnosticsMessage for LIST_MODELS', async () => {
    await saveSettings({ primaryProvider });
    const spy = vi.spyOn(capabilitiesModule, 'resolveModelCapabilities').mockReturnValueOnce({
      supportsTemperature: true,
      supportsStreaming: true,
      supportsStreamUsageOptions: true,
      supportsThinking: false,
      maxOutputTokens: 8192,
      maxTokensParam: 'max_tokens',
      supportsSystemRole: true,
      supportsListModels: false,
    });
    try {
      const res = await handleDiagnosticsMessage(
        {
          type: 'LIST_MODELS',
          provider: primaryProvider,
        },
        makeTrustedScope(),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('UNSUPPORTED_CAPABILITY');
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces 3-level preference precedence (article > site > global), independent preferenceGeneration (F-007), opt-out clearing, and content-tab origin isolation', async () => {
    const tab1Url = 'https://docs.example.com/guide/intro';
    const tab2Url = 'https://docs.example.com/guide/advanced';
    const otherSiteUrl = 'https://news.other.org/story';
    openTabs = [
      { id: 11, url: tab1Url } as chrome.tabs.Tab,
      { id: 12, url: tab2Url } as chrome.tabs.Tab,
      { id: 13, url: otherSiteUrl } as chrome.tabs.Tab,
    ];
    await recordActiveDocument(11, { documentId: 'doc-11', url: tab1Url });

    const initial = await loadPublicSettings();
    expect(initial.persistScopedPreferences).toBe(true);
    expect(initial.proactiveAssistEnabled).toBe(false);
    expect(initial.preferenceGeneration).toBe(0);
    expect(initial.providerConfigGeneration).toBe(0);
    expect(initial.profileGeneration).toBe(0);

    // 1. Set site preference for docs.example.com -> increments ONLY preferenceGeneration!
    const afterSite = await setScopedPreference({
      scope: 'site',
      scopeKey: 'Docs.Example.com',
      translationStyle: 'professional',
      preferredTranslationMode: 'chinese',
    });
    expect(afterSite.preferenceGeneration).toBe(1);
    expect(afterSite.providerConfigGeneration).toBe(0);
    expect(afterSite.profileGeneration).toBe(0);
    expect(afterSite.sitePreferences?.['docs.example.com']).toMatchObject({
      translationStyle: 'professional',
      preferredTranslationMode: 'chinese',
    });

    // 2. Set article preference for tab1Url (style only -> inherits mode from site!) -> increments ONLY preferenceGeneration!
    const afterArticle = await setScopedPreference({
      scope: 'article',
      scopeKey: `${tab1Url}?utm_source=test#top`,
      translationStyle: 'faithful',
    });
    expect(afterArticle.preferenceGeneration).toBe(2);
    expect(afterArticle.providerConfigGeneration).toBe(0);
    expect(afterArticle.profileGeneration).toBe(0);

    // Precedence check: article > site > global
    expect(resolveScopedReadingPreference(afterArticle, tab1Url)).toEqual({
      translationStyle: 'faithful',
      preferredTranslationMode: 'chinese',
      scope: 'article',
    });
    expect(resolveScopedReadingPreference(afterArticle, tab2Url)).toEqual({
      translationStyle: 'professional',
      preferredTranslationMode: 'chinese',
      scope: 'site',
    });
    expect(resolveScopedReadingPreference(afterArticle, otherSiteUrl)).toEqual({
      translationStyle: 'standard',
      preferredTranslationMode: 'bilingual',
      scope: 'global',
    });

    // projectContentSettings / toContentPublicSettings projects scoped values without leaking maps
    const projectedTab1 = toContentPublicSettings(afterArticle, tab1Url);
    expect(projectedTab1.translationStyle).toBe('faithful');
    expect(projectedTab1.preferredTranslationMode).toBe('chinese');
    expect(projectedTab1.effectivePreferenceScope).toBe('article');
    expect(projectedTab1.persistScopedPreferences).toBe(true);
    expect(projectedTab1.proactiveAssistEnabled).toBe(false);
    expect(JSON.stringify(projectContentSettings(afterArticle, otherSiteUrl))).not.toContain(
      'docs.example.com',
    );

    // SET_PREFERRED_TRANSLATION_MODE and SET_HIGHLIGHT_KEY_POINTS increment ONLY preferenceGeneration!
    const afterMode = await setPreferredTranslationMode('annotated');
    expect(afterMode.preferenceGeneration).toBe(3);
    expect(afterMode.providerConfigGeneration).toBe(0);
    expect(afterMode.profileGeneration).toBe(0);

    const afterHl = await setHighlightKeyPoints(false);
    expect(afterHl.preferenceGeneration).toBe(4);
    expect(afterHl.providerConfigGeneration).toBe(0);
    expect(afterHl.profileGeneration).toBe(0);

    // 3. Content tab CANNOT set a foreign site or foreign article scopeKey -> FORBIDDEN!
    const contentScope11 = makeContentScope(11, tab1Url, 'doc-11');
    const foreignSiteRes = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: 'news.other.org',
        translationStyle: 'concise',
      },
      contentScope11,
    );
    expect(foreignSiteRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const foreignArticleRes = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'article',
        scopeKey: tab2Url,
        translationStyle: 'concise',
      },
      contentScope11,
    );
    expect(foreignArticleRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Content tab CAN update its own article & broadcasts per-tab projected settings
    sentTabMessages.length = 0;
    const ownArticleRes = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'article',
        scopeKey: `${tab1Url}?utm_medium=social#section`,
        translationStyle: 'plain',
      },
      contentScope11,
    );
    expect(ownArticleRes.ok).toBe(true);
    if (ownArticleRes.ok) {
      const view = ownArticleRes.data as ContentPublicSettings;
      expect(view.translationStyle).toBe('plain');
      expect(view.effectivePreferenceScope).toBe('article');
      expect(view.preferenceGeneration).toBe(5);
      expect(view.providerConfigGeneration).toBe(0);
      expect(view.profileGeneration).toBe(0);
    }

    // Verify per-tab scoped broadcast sent different styles to tab 11 (article=plain), tab 12 (site=professional), tab 13 (global=standard)
    const broadcastByTab = new Map<number, ContentPublicSettings>();
    for (const item of sentTabMessages) {
      const msg = item.message as { type: string; settings: ContentPublicSettings };
      if (msg.type === 'PUBLIC_SETTINGS_UPDATED') {
        broadcastByTab.set(item.tabId, msg.settings);
      }
    }
    expect(broadcastByTab.get(11)?.translationStyle).toBe('plain');
    expect(broadcastByTab.get(11)?.effectivePreferenceScope).toBe('article');
    expect(broadcastByTab.get(12)?.translationStyle).toBe('professional');
    expect(broadcastByTab.get(12)?.effectivePreferenceScope).toBe('site');
    expect(broadcastByTab.get(13)?.translationStyle).toBe('standard');
    expect(broadcastByTab.get(13)?.effectivePreferenceScope).toBe('global');

    // 4. Disabling persistScopedPreferences clears stored maps & blocks new scoped writes
    const disabled = await savePublicSettings({ persistScopedPreferences: false });
    expect(disabled.persistScopedPreferences).toBe(false);
    expect(disabled.sitePreferences).toEqual({});
    expect(disabled.articlePreferences).toEqual({});
    expect(resolveScopedReadingPreference(disabled, tab1Url)).toEqual({
      translationStyle: 'standard',
      preferredTranslationMode: 'annotated',
      scope: 'global',
    });

    const genBeforeBlockedWrite = disabled.preferenceGeneration ?? 0;
    const afterBlockedWrite = await setScopedPreference({
      scope: 'site',
      scopeKey: 'docs.example.com',
      translationStyle: 'concise',
    });
    expect(afterBlockedWrite.sitePreferences).toEqual({});
    expect(afterBlockedWrite.preferenceGeneration).toBe(genBeforeBlockedWrite);

    // Clear when disabled remains safe
    const afterSafeClear = await setScopedPreference({
      scope: 'site',
      scopeKey: 'docs.example.com',
      clear: true,
    });
    expect(afterSafeClear.sitePreferences).toEqual({});
  });

  it('supports clearing scoped preferences, enforces 200 site / 300 article LRU caps, and routes RPC/study calls accurately', async () => {
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'standard',
      persistScopedPreferences: true,
    });

    // 1. Clear article override falls back to site override without bumping providerConfigGeneration or profileGeneration
    const url = 'https://docs.example.com/lru-test';
    await setScopedPreference({
      scope: 'site',
      scopeKey: 'docs.example.com',
      translationStyle: 'plain',
    });
    const withArticle = await setScopedPreference({
      scope: 'article',
      scopeKey: url,
      translationStyle: 'faithful',
    });
    const genBeforeClear = withArticle.preferenceGeneration ?? 0;
    const provGenBeforeClear = withArticle.providerConfigGeneration ?? 0;
    const profGenBeforeClear = withArticle.profileGeneration;
    const afterClear = await setScopedPreference({
      scope: 'article',
      scopeKey: url,
      clear: true,
    });
    expect(afterClear.preferenceGeneration).toBe(genBeforeClear + 1);
    expect(afterClear.providerConfigGeneration).toBe(provGenBeforeClear);
    expect(afterClear.profileGeneration).toBe(profGenBeforeClear);
    expect(resolveScopedReadingPreference(afterClear, url)).toEqual({
      translationStyle: 'plain',
      preferredTranslationMode: 'bilingual',
      scope: 'site',
    });

    // 2. LRU cap: >200 sites keeps newest 200; >300 articles keeps newest 300
    const manySites: Record<string, ScopedTranslationPreference> = {};
    for (let i = 0; i < 210; i += 1) {
      manySites[`site-${i}.example.com`] = { translationStyle: 'concise', updatedAt: i + 1 };
    }
    const manyArticles: Record<string, ScopedTranslationPreference> = {};
    for (let i = 0; i < 315; i += 1) {
      manyArticles[`https://docs.example.com/article-${i}`] = {
        translationStyle: 'faithful',
        updatedAt: i + 1,
      };
    }
    const capped = await savePublicSettings({
      sitePreferences: manySites,
      articlePreferences: manyArticles,
    });
    expect(Object.keys(capped.sitePreferences ?? {})).toHaveLength(200);
    expect(capped.sitePreferences?.['site-0.example.com']).toBeUndefined();
    expect(capped.sitePreferences?.['site-209.example.com']).toBeDefined();
    expect(Object.keys(capped.articlePreferences ?? {})).toHaveLength(300);
    expect(capped.articlePreferences?.['https://docs.example.com/article-0']).toBeUndefined();
    expect(capped.articlePreferences?.['https://docs.example.com/article-314']).toBeDefined();

    // 3. TRANSLATE_BATCH RPC routes faithful -> primary (:4100) and standard -> fast (:4200),
    //    and WORD_LOOKUP routes -> primary (:4100) even when fast is configured
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '<<<P1>>>\n忠实严格译文。' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          '语境释义：克制。\n<<<LUMINAREAD_JSON>>>\n{"lemma":"restraint","displayWord":"restraint","inflections":[],"contextMeaning":"克制","nuanceNote":"语气冷静","otherSenses":[],"distractors":[]}',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    const rpcRes = await handleTranslationMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Strict technical claim.'],
        pageTitle: 'Spec',
        pageUrl: 'https://docs.example.com/rpc-faithful',
        translationStyle: 'faithful',
      },
      makeTrustedScope(),
    );
    expect(rpcRes.ok).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');

    const studyPort = createMockPort();
    attachStreamPort(studyPort.port);
    studyPort.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'restraint',
      sentence: 'Its strength lies in restraint.',
      paragraph: 'Its strength lies in restraint.',
      sourceUrl: 'https://docs.example.com/essay',
      sourceTitle: 'Essay',
      autoSave: false,
    });
    await vi.waitFor(() => expect(studyPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');
  });

  it('commits site/article-scoped styles independently of global and foreign-site preference changes while still fencing same-page and provider A->B->A races (A1 F-003, A2 F-001)', async () => {
    const siteAUrl = 'https://site-a.example/article-1';
    const baseFp = makeProviderFingerprint(primaryProvider);

    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'standard',
      persistScopedPreferences: true,
    });
    await setScopedPreference({
      scope: 'site',
      scopeKey: 'site-a.example',
      translationStyle: 'professional',
    });

    // 1. Live stream batch on site-a with site-scoped 'professional' routes to primary (:4100) while global style is 'standard',
    //    and survives mid-flight edits to another site AND global translationStyle!
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const streamPort = createMockPort();
    attachStreamPort(streamPort.port);
    streamPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Zero-trust policy enforcement runs at the edge.'],
      pageTitle: 'Site A Article',
      pageUrl: siteAUrl,
      translationStyle: 'professional',
      expectedPageUrl: siteAUrl,
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');

    // Mutate unrelated site-b AND global style while site-a request is in flight!
    await setScopedPreference({
      scope: 'site',
      scopeKey: 'site-b.example',
      translationStyle: 'concise',
    });
    await savePublicSettings({ translationStyle: 'plain' });

    resolveFetch(makeSseResponse(['<<<P1>>>\n零信任策略在边缘节点强制执行。']));
    await vi.waitFor(() => expect(streamPort.posted.some((e) => e.type === 'DONE')).toBe(true));

    const cachedAfterUnrelatedEdits = await getPageScopedCachedTranslations({
      pageUrl: siteAUrl,
      provider: { ...fastProvider, translationStyle: 'professional' },
      texts: ['Zero-trust policy enforcement runs at the edge.'],
      restrictToPageKeys: true,
    });
    expect(cachedAfterUnrelatedEdits.translations[0]).toBe('零信任策略在边缘节点强制执行。');
    expect(cachedAfterUnrelatedEdits.resolvedIdentities[0].providerFingerprint).toBe(
      makeProviderFingerprint(primaryProvider),
    );

    // 2. SAVE_PAGE_TRANSLATION_STATE & CLEAR_PAGE_TRANSLATION_CACHE accept site-scoped 'professional' style cleanly!
    const publicAnchorFp = makePublicProviderFingerprint(fastProvider);
    const saveStateRes = await handleTranslationMessage(
      {
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: siteAUrl,
        expectedPageUrl: siteAUrl,
        pageTitle: 'Site A Article',
        mode: 'bilingual',
        translationStyle: 'professional',
        expectedProviderFingerprint: publicAnchorFp,
      },
      makeTrustedScope(),
    );
    expect(saveStateRes.ok).toBe(true);

    const clearCacheRes = await handleTranslationMessage(
      {
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl: siteAUrl,
        expectedPageUrl: siteAUrl,
        translationStyle: 'professional',
        expectedProviderFingerprint: publicAnchorFp,
      },
      makeTrustedScope(),
    );
    expect(clearCacheRes.ok).toBe(true);

    // 3. Direct commitBatchCache fencing:
    //    (a) foreign-site change still allows commit;
    //    (b) same-site A->B->A toggle rejects stale commit;
    //    (c) provider A->B->A toggle rejects stale commit.
    const anchorProvider = fastProvider;
    const prepOk = await prepareBatchTranslation({
      texts: ['Scoped paragraph ok.'],
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      bypassCache: false,
    });
    expect(prepOk?.rejectedCode).toBeUndefined();

    await setScopedPreference({
      scope: 'site',
      scopeKey: 'site-c.example',
      translationStyle: 'faithful',
    });
    const commitAfterSiteC = await commitBatchCache({
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Scoped paragraph ok.',
          translation: '站点 C 变更后仍成功提交。',
          resolvedIdentity: {
            effectiveStyle: 'professional',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepOk!.epochSnap,
      startGlossaryRevision: prepOk!.glossaryRevision,
    });
    expect(commitAfterSiteC).toBe(true);

    // Toggle site-a itself: professional -> concise -> professional (A -> B -> A)
    const prepStaleSiteAba = await prepareBatchTranslation({
      texts: ['Stale site A->B->A paragraph.'],
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      bypassCache: false,
    });
    await setScopedPreference({
      scope: 'site',
      scopeKey: 'site-a.example',
      translationStyle: 'concise',
    });
    await setScopedPreference({
      scope: 'site',
      scopeKey: 'site-a.example',
      translationStyle: 'professional',
    });
    const commitAfterSameSiteAba = await commitBatchCache({
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Stale site A->B->A paragraph.',
          translation: '不应写入的站点陈旧提交。',
          resolvedIdentity: {
            effectiveStyle: 'professional',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepStaleSiteAba!.epochSnap,
      startGlossaryRevision: prepStaleSiteAba!.glossaryRevision,
    });
    expect(commitAfterSameSiteAba).toBe(false);

    // Toggle primaryProvider config: model gpt-5 -> gpt-4o -> gpt-5 (A -> B -> A)
    const prepStaleProviderAba = await prepareBatchTranslation({
      texts: ['Stale provider A->B->A paragraph.'],
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      bypassCache: false,
    });
    await savePublicSettings({
      primaryProvider: { ...primaryProvider, model: 'gpt-4o' },
    });
    await savePublicSettings({
      primaryProvider,
    });
    const commitAfterProviderAba = await commitBatchCache({
      pageUrl: siteAUrl,
      pageTitle: 'Site A Article',
      provider: anchorProvider,
      translationStyle: 'professional',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Stale provider A->B->A paragraph.',
          translation: '不应写入的模型切换陈旧提交。',
          resolvedIdentity: {
            effectiveStyle: 'professional',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepStaleProviderAba!.epochSnap,
      startGlossaryRevision: prepStaleProviderAba!.glossaryRevision,
    });
    expect(commitAfterProviderAba).toBe(false);
  });

  it('serves confirmed concept WORD_LOOKUP locally with 0 LLM calls / 0 budget spend, and falls back to primary on forceDeepExplain or miss (A1 F-008)', async () => {
    const pageUrl = 'https://docs.example.com/security/zero-trust';
    // Configure tight budget (dailyLimitTokens: 1) so ONLY true 0-spend local hits can succeed before budget block
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      budgetConfig: {
        enabled: true,
        dailyLimitTokens: 1,
        dailyLimitUsd: null,
        perPageLimitTokens: null,
        perPageLimitUsd: null,
      },
    });

    await upsertUserGlossaryEntry({
      sourceTerm: 'Zero Trust',
      targetTranslation: '零信任（全局）',
      alternatives: ['永不信任架构'],
      domain: 'cybersecurity',
      scope: 'global',
      confirmed: true,
    });
    await upsertUserGlossaryEntry({
      sourceTerm: 'Zero Trust',
      targetTranslation: '零信任安全模型（文章级）',
      alternatives: ['持续验证架构'],
      notes: '强调每次访问都须显式鉴权。',
      domain: 'cybersecurity',
      scope: 'article',
      scopeKey: pageUrl,
      confirmed: true,
    });
    await upsertUserGlossaryEntry({
      sourceTerm: 'Unconfirmed Term',
      targetTranslation: '未确认术语',
      domain: 'systems_engineering',
      scope: 'global',
      confirmed: false,
    });

    const fetchMock = vi.fn().mockImplementation(async () =>
      makeSseResponse([
        '语境释义：深度解析结果。\n<<<LUMINAREAD_JSON>>>\n{"lemma":"zero trust","displayWord":"Zero Trust","inflections":["Zero Trust"],"contextMeaning":"深度零信任释义","nuanceNote":"模型展开解释","otherSenses":[],"distractors":[]}',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 1. Exact confirmed concept hit -> 0 LLM calls, 0 budget spend, prefers article scope, returns structuredWord + localGlossaryMatch: true
    const localPort = createMockPort();
    attachStreamPort(localPort.port);
    localPort.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'zero trust',
      sentence: 'Zero trust eliminates implicit network perimeter trust.',
      paragraph: 'Zero trust eliminates implicit network perimeter trust.',
      sourceUrl: pageUrl,
      sourceTitle: 'Zero Trust Spec',
      selectionKind: 'concept',
      autoSave: false,
    });
    await vi.waitFor(() => expect(localPort.posted.some((e) => e.type === 'DONE')).toBe(true));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localPort.posted.some((e) => e.type === 'DELTA')).toBe(true);
    const localDone = localPort.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(localDone.payload.localGlossaryMatch).toBe(true);
    expect(localDone.payload.structuredWord).toMatchObject({
      displayWord: 'Zero Trust',
      contextMeaning: '零信任安全模型（文章级）',
      otherSenses: ['持续验证架构'],
    });
    const usageAfterLocal = await getGlobalUsageSummary();
    expect(usageAfterLocal.totals.requestCount).toBe(0);
    expect(usageAfterLocal.totals.totalTokens).toBe(0);

    // 2. Relax budget and verify forceDeepExplain: true bypasses local glossary and routes to primaryProvider (:4100)
    await savePublicSettings({
      budgetConfig: {
        enabled: false,
        dailyLimitTokens: null,
        dailyLimitUsd: null,
        perPageLimitTokens: null,
        perPageLimitUsd: null,
      },
    });

    const deepPort = createMockPort();
    attachStreamPort(deepPort.port);
    deepPort.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'Zero Trust',
      sentence: 'Zero trust eliminates implicit network perimeter trust.',
      paragraph: 'Zero trust eliminates implicit network perimeter trust.',
      sourceUrl: pageUrl,
      sourceTitle: 'Zero Trust Spec',
      selectionKind: 'concept',
      forceDeepExplain: true,
      autoSave: false,
    });
    await vi.waitFor(() => expect(deepPort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');
    const deepDone = deepPort.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(deepDone.payload.localGlossaryMatch).toBeUndefined();

    // 3. Unconfirmed term & missing term fall back to primaryProvider (:4100)
    const unconfirmedPort = createMockPort();
    attachStreamPort(unconfirmedPort.port);
    unconfirmedPort.emitMessage({
      kind: 'WORD_LOOKUP',
      word: 'Unconfirmed Term',
      sentence: 'An unconfirmed term is treated as a glossary miss.',
      paragraph: 'An unconfirmed term is treated as a glossary miss.',
      sourceUrl: pageUrl,
      sourceTitle: 'Zero Trust Spec',
      selectionKind: 'concept',
      autoSave: false,
    });
    await vi.waitFor(() =>
      expect(unconfirmedPort.posted.some((e) => e.type === 'DONE')).toBe(true),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:4100/v1/chat/completions');
  });

  it('isolates site preferences by exact origin across ports and fences content SET_SCOPED_PREFERENCE to ctx.origin (A2 F-001)', async () => {
    expect(normalizeSitePreferenceKey('http://127.0.0.1:3001/doc')).toBe('http://127.0.0.1:3001');
    expect(normalizeSitePreferenceKey('http://127.0.0.1:3002/doc')).toBe('http://127.0.0.1:3002');
    expect(normalizeSitePreferenceKey('HTTPS://Docs.Example.COM:443/path')).toBe(
      'https://docs.example.com',
    );
    expect(normalizeSitePreferenceKey('docs.example.com')).toBe('docs.example.com');
    expect(normalizeSitePreferenceKey('127.0.0.1:3001')).toBe('');

    const url3001 = 'http://127.0.0.1:3001/doc';
    const url3002 = 'http://127.0.0.1:3002/doc';
    const baseFp = makeProviderFingerprint(fastProvider);

    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'standard',
    });

    await recordActiveDocument(31, {
      documentId: 'doc-3001',
      url: url3001,
    });
    await recordActiveDocument(32, {
      documentId: 'doc-3002',
      url: url3002,
    });

    const scope3001 = makeContentScope(31, url3001, 'doc-3001');
    const scope3002 = makeContentScope(32, url3002, 'doc-3002');

    // Cross-port spoofing from :3001 attempting to overwrite :3002 MUST fail closed
    const spoofUrlRes = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: 'http://127.0.0.1:3002',
        translationStyle: 'concise',
      },
      scope3001,
    );
    expect(spoofUrlRes.ok).toBe(false);

    const spoofHostPortRes = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: '127.0.0.1:3002',
        translationStyle: 'concise',
      },
      scope3001,
    );
    expect(spoofHostPortRes.ok).toBe(false);

    // Content calls passing bare hostname still bind strictly to ctx.origin
    const set3001Res = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: '127.0.0.1',
        translationStyle: 'professional',
      },
      scope3001,
    );
    expect(set3001Res.ok).toBe(true);

    const set3002Res = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: '127.0.0.1',
        translationStyle: 'concise',
      },
      scope3002,
    );
    expect(set3002Res.ok).toBe(true);

    const pubAfterSets = await loadPublicSettings();
    expect(pubAfterSets.sitePreferences?.['http://127.0.0.1:3001']?.translationStyle).toBe(
      'professional',
    );
    expect(pubAfterSets.sitePreferences?.['http://127.0.0.1:3002']?.translationStyle).toBe(
      'concise',
    );
    expect(resolveScopedReadingPreference(pubAfterSets, url3001).translationStyle).toBe(
      'professional',
    );
    expect(resolveScopedReadingPreference(pubAfterSets, url3002).translationStyle).toBe('concise');

    // In-flight commit for :3002 MUST NOT be blocked or mutated when :3001 changes
    const gen3002Before = pubAfterSets.sitePreferenceGenerations?.['http://127.0.0.1:3002'] ?? 0;
    const providerGenBefore = pubAfterSets.providerConfigGeneration ?? 0;

    const prep3002 = await prepareBatchTranslation({
      texts: ['Origin 3002 document paragraph stays concise.'],
      pageUrl: url3002,
      pageTitle: 'Port 3002 Doc',
      provider: fastProvider,
      translationStyle: 'concise',
      bypassCache: false,
    });
    expect(prep3002?.rejectedCode).toBeUndefined();

    // Mutate :3001 while :3002 is in flight
    const mutate3001Res = await handleSettingsMessage(
      {
        type: 'SET_SCOPED_PREFERENCE',
        scope: 'site',
        scopeKey: 'http://127.0.0.1:3001',
        translationStyle: 'faithful',
      },
      scope3001,
    );
    expect(mutate3001Res.ok).toBe(true);

    const commit3002Ok = await commitBatchCache({
      pageUrl: url3002,
      pageTitle: 'Port 3002 Doc',
      provider: fastProvider,
      translationStyle: 'concise',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Origin 3002 document paragraph stays concise.',
          translation: '端口 3002 文档在 3001 变更后仍成功写入缓存。',
          resolvedIdentity: {
            effectiveStyle: 'concise',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prep3002!.epochSnap,
      startGlossaryRevision: prep3002!.glossaryRevision,
    });
    expect(commit3002Ok).toBe(true);

    const pubAfter3001Mutate = await loadPublicSettings();
    expect(pubAfter3001Mutate.sitePreferenceGenerations?.['http://127.0.0.1:3002']).toBe(
      gen3002Before,
    );
    expect(pubAfter3001Mutate.providerConfigGeneration).toBe(providerGenBefore);
    expect(resolveScopedReadingPreference(pubAfter3001Mutate, url3002).translationStyle).toBe(
      'concise',
    );
    expect(resolveScopedReadingPreference(pubAfter3001Mutate, url3001).translationStyle).toBe(
      'faithful',
    );
  });

  it('increments persisted scoped preference generations on delete + recreate without bumping providerConfigGeneration and rejects stale commits inside IDB transaction (A2 F-001)', async () => {
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'standard',
    });

    const baseFp = makeProviderFingerprint(fastProvider);
    const siteOrigin = 'http://127.0.0.1:3001';
    const sitePageUrl = `${siteOrigin}/shared-doc`;
    const articlePageUrl = `${siteOrigin}/article-only`;

    const initialPub = await loadPublicSettings();
    const initialProviderConfigGen = initialPub.providerConfigGeneration ?? 0;

    // 1. Site scope: set -> prepare -> delete -> recreate identical value -> commitBatchCache & IDB atomic reject!
    await setScopedPreference({
      scope: 'site',
      scopeKey: siteOrigin,
      translationStyle: 'concise',
    });
    const pubSiteSet = await loadPublicSettings();
    const siteGen1 = pubSiteSet.sitePreferenceGenerations?.[siteOrigin] ?? 0;
    expect(siteGen1).toBeGreaterThanOrEqual(1);
    expect(pubSiteSet.providerConfigGeneration).toBe(initialProviderConfigGen);

    const prepSiteBeforeDelete = await prepareBatchTranslation({
      texts: ['Site paragraph before delete+recreate.'],
      pageUrl: sitePageUrl,
      pageTitle: 'Site Doc',
      provider: fastProvider,
      translationStyle: 'concise',
      bypassCache: false,
    });
    const rawSnapSite = await getCacheEpochSnapshot(sitePageUrl, 'concise');

    await setScopedPreference({
      scope: 'site',
      scopeKey: siteOrigin,
      clear: true,
    });
    const pubSiteDeleted = await loadPublicSettings();
    const siteGenDeleted = pubSiteDeleted.sitePreferenceGenerations?.[siteOrigin] ?? 0;
    expect(siteGenDeleted).toBeGreaterThan(siteGen1);
    expect(pubSiteDeleted.providerConfigGeneration).toBe(initialProviderConfigGen);

    await setScopedPreference({
      scope: 'site',
      scopeKey: siteOrigin,
      translationStyle: 'concise',
    });
    const pubSiteRecreated = await loadPublicSettings();
    const siteGenRecreated = pubSiteRecreated.sitePreferenceGenerations?.[siteOrigin] ?? 0;
    expect(siteGenRecreated).toBeGreaterThan(siteGenDeleted);
    expect(pubSiteRecreated.providerConfigGeneration).toBe(initialProviderConfigGen);

    // Reload after resetting in-memory store to confirm generations persisted in storage.local
    await resetSettingsStoreForTest();
    const reloadedPub = await loadPublicSettings();
    expect(reloadedPub.sitePreferenceGenerations?.[siteOrigin]).toBe(siteGenRecreated);

    const staleSiteCommit = await commitBatchCache({
      pageUrl: sitePageUrl,
      pageTitle: 'Site Doc',
      provider: fastProvider,
      translationStyle: 'concise',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Site paragraph before delete+recreate.',
          translation: '删除重建前的陈旧站点译文不应入库。',
          resolvedIdentity: {
            effectiveStyle: 'concise',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepSiteBeforeDelete!.epochSnap,
      startGlossaryRevision: prepSiteBeforeDelete!.glossaryRevision,
    });
    expect(staleSiteCommit).toBe(false);

    const atomicSiteRes = await commitBatchTranslationsAtomic({
      pageUrl: sitePageUrl,
      pageTitle: 'Site Doc',
      provider: { ...fastProvider, translationStyle: 'concise' },
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Site paragraph before delete+recreate.',
          translation: '底层 IDB 事务也必须拦截删除重建前的站点提交。',
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: rawSnapSite.startGlobalClearVersion,
      startNextEpoch: rawSnapSite.startNextEpoch,
      startPageEpoch: rawSnapSite.startPageEpoch,
      startStyleEpoch: rawSnapSite.startStyleEpoch,
      expectedSitePreferenceKey: rawSnapSite.startSitePreferenceKey,
      expectedSitePreferenceGeneration: rawSnapSite.startSitePreferenceGeneration,
    });
    expect(atomicSiteRes.committed).toBe(false);

    // 2. Article scope: set -> prepare -> delete -> recreate identical value -> reject!
    await setScopedPreference({
      scope: 'article',
      scopeKey: articlePageUrl,
      translationStyle: 'faithful',
    });
    const pubArtSet = await loadPublicSettings();
    const artGen1 = pubArtSet.articlePreferenceGenerations?.[articlePageUrl] ?? 0;
    expect(artGen1).toBeGreaterThanOrEqual(1);
    expect(pubArtSet.providerConfigGeneration).toBe(initialProviderConfigGen);

    const prepArtBeforeDelete = await prepareBatchTranslation({
      texts: ['Article paragraph before delete+recreate.'],
      pageUrl: articlePageUrl,
      pageTitle: 'Article Doc',
      provider: fastProvider,
      translationStyle: 'faithful',
      bypassCache: false,
    });

    await setScopedPreference({
      scope: 'article',
      scopeKey: articlePageUrl,
      clear: true,
    });
    const pubArtDeleted = await loadPublicSettings();
    const artGenDeleted = pubArtDeleted.articlePreferenceGenerations?.[articlePageUrl] ?? 0;
    expect(artGenDeleted).toBeGreaterThan(artGen1);

    await setScopedPreference({
      scope: 'article',
      scopeKey: articlePageUrl,
      translationStyle: 'faithful',
    });
    const pubArtRecreated = await loadPublicSettings();
    const artGenRecreated = pubArtRecreated.articlePreferenceGenerations?.[articlePageUrl] ?? 0;
    expect(artGenRecreated).toBeGreaterThan(artGenDeleted);
    expect(pubArtRecreated.providerConfigGeneration).toBe(initialProviderConfigGen);

    const staleArtCommit = await commitBatchCache({
      pageUrl: articlePageUrl,
      pageTitle: 'Article Doc',
      provider: fastProvider,
      translationStyle: 'faithful',
      hitKeys: [],
      newEntries: [
        {
          sourceText: 'Article paragraph before delete+recreate.',
          translation: '删除重建前的陈旧文章译文不应入库。',
          resolvedIdentity: {
            effectiveStyle: 'faithful',
            providerFingerprint: baseFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepArtBeforeDelete!.epochSnap,
      startGlossaryRevision: prepArtBeforeDelete!.glossaryRevision,
    });
    expect(staleArtCommit).toBe(false);
  });
});

describe('Phase 5 Wave 1 Part A — Expanded Pricing & Bare \\r Stream-Parser Normalization', () => {
  it('includes all 17 existing pricing keys plus expanded GPT-5 / o-series / Claude 3.7+4 / Gemini Flash-Lite entries with dot-notation aliases', () => {
    const existing17 = [
      'gpt-4o-mini',
      'gpt-4o',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
      'gpt-4.1',
      'deepseek-chat',
      'deepseek-v3',
      'deepseek-reasoner',
      'deepseek-r1',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'claude-3-5-sonnet',
      'claude-sonnet-4',
      'claude-3-5-haiku',
      'claude-haiku-4',
      'moonshot-v1-8k',
      'qwen2.5-72b-instruct',
    ];
    for (const key of existing17) {
      expect(BUILTIN_MODEL_PRICING[key]).toBeDefined();
    }

    const cases: Array<[string, number, number]> = [
      ['gpt-5', 1.25, 10.0],
      ['openai/gpt-5-mini-2025-08-07', 0.25, 2.0],
      ['gpt-5-nano', 0.05, 0.4],
      ['o1', 15.0, 60.0],
      ['o3', 2.0, 8.0],
      ['o3-mini', 1.1, 4.4],
      ['o4-mini', 1.1, 4.4],
      ['claude-3-7-sonnet-20250219', 3.0, 15.0],
      ['anthropic/claude-3.7-sonnet', 3.0, 15.0],
      ['anthropic/claude-3.5-sonnet', 3.0, 15.0],
      ['claude-3.5-haiku', 0.8, 4.0],
      ['claude-opus-4-20250514', 15.0, 75.0],
      ['claude-opus-4-1-20250805', 15.0, 75.0],
      ['models/gemini-2.5-flash-lite', 0.1, 0.4],
    ];

    for (const [model, expectedIn, expectedOut] of cases) {
      const resolved = resolveDetailedModelPrice({
        type: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model,
      });
      expect(resolved.pricingStatus, `model=${model}`).toBe('priced');
      expect(resolved.inputPerMillionUsd, `model=${model}`).toBe(expectedIn);
      expect(resolved.outputPerMillionUsd, `model=${model}`).toBe(expectedOut);
    }
  });

  it('normalizes bare \\r and split \\r+\\n chunk boundaries before <<<Pn>>> markers in SectionedTranslationStreamParser (F-005)', () => {
    // 1. Bare \r between markers in a single chunk
    const bareCrPayload = '<<<P1>>>\r第一段译文\r<<<P2>>>\r第二段译文';
    const parser1 = createSectionedTranslationParser(2);
    const step1 = parser1.push(bareCrPayload);
    expect(step1.newlyCompleted).toEqual([{ index: 0, text: '第一段译文' }]);
    expect(step1.partial).toEqual({ index: 1, text: '第二段译文' });
    expect(parser1.finalize()).toEqual({ 0: '第一段译文', 1: '第二段译文' });

    // 2. Bare \r streamed 1 character per chunk (including leading code fence with bare \r)
    const fencedBareCr = '```text\r<<<P1>>>\r第一行\r第二行\r<<<P2>>>\r末尾段\r```';
    const parser2 = createSectionedTranslationParser(2);
    for (let i = 0; i < fencedBareCr.length; i += 1) {
      parser2.push(fencedBareCr[i]);
    }
    expect(parser2.finalize()).toEqual({
      0: '第一行\n第二行',
      1: '末尾段',
    });

    // 3. CRLF (\r\n) split across chunk boundary must NOT double newlines
    const splitCrlfParser = createSectionedTranslationParser(2);
    splitCrlfParser.push('<<<P1>>>\r');
    splitCrlfParser.push('\n行一\r');
    splitCrlfParser.push('\n行二\r');
    const splitStep = splitCrlfParser.push('\n<<<P2>>>\r\n第二段');
    expect(splitStep.newlyCompleted).toEqual([{ index: 0, text: '行一\n行二' }]);
    expect(splitCrlfParser.finalize()).toEqual({
      0: '行一\n行二',
      1: '第二段',
    });

    // 4. Batch finalizers also normalize bare \r cleanly
    expect(finalizeSectionedTranslationStream(bareCrPayload, 2)).toEqual({
      0: '第一段译文',
      1: '第二段译文',
    });
    expect(finalizeSectionedTranslationDetailed(bareCrPayload, 2)).toEqual({
      0: { text: '第一段译文', alignmentSource: 'section_marker' },
      1: { text: '第二段译文', alignmentSource: 'section_marker' },
    });
  });
});
