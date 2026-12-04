import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import {
  markTabNavigated,
  recordActiveDocument,
  resetTrustStateForTest,
} from '../../src/background/trust';
import type { GlossarySnapshot, UserGlossaryEntry } from '../../src/shared/types/context';
import {
  BUILTIN_DOMAIN_GLOSSARIES,
  detectArticleDomain,
  getBuiltinDomainGlossaryEntries,
} from '../../src/shared/utils/domain-glossary';
import {
  computeGlossarySignature,
  matchGlossaryTermInText,
  normalizeGlossaryTerm,
  resolveEffectiveGlossaryForText,
} from '../../src/shared/utils/glossary';
import { getDb, resetDbForTest } from '../../src/storage/db';
import {
  deleteUserGlossaryEntry,
  getGlossaryRevision,
  getGlossarySnapshotForPage,
  listUserGlossaryEntries,
  upsertUserGlossaryEntry,
} from '../../src/storage/glossary-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';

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

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#settings`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#settings`, 12),
};

const popupSender: chrome.runtime.MessageSender = {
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

describe('persistent glossary repo, domain glossaries, word-boundary resolution & RPC security', () => {
  const storageMap: Record<string, unknown> = {};
  let tabsSendMessage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

    tabsSendMessage = vi.fn().mockResolvedValue({ ok: true });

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
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      tabs: {
        get: vi.fn(async (tabId: number) => makeTab('https://example.com/article?id=1', tabId)),
        sendMessage: tabsSendMessage,
      },
    });
  });

  afterEach(async () => {
    await resetDbForTest();
  });

  it('supports glossary CRUD, deduplication, cacheMeta preservation, monotonic glossaryRevision, and maxEntries cap', async () => {
    expect(await getGlossaryRevision()).toBe(0);

    // Seed existing cacheMeta fields so glossary updates never clobber epoch metadata
    const db = await getDb();
    await db.put('cacheMeta', {
      id: 'singleton',
      nextEpoch: 42,
      globalClearVersion: 3,
      activeProfileFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
    });

    const g1 = await upsertUserGlossaryEntry(
      {
        sourceTerm: '  Backpressure  ',
        targetTranslation: '背压',
        alternatives: ['反向压力', '背压', ''],
        domain: 'systems_engineering',
        scope: 'global',
        notes: '流控核心术语',
      },
      1000,
    );
    expect(g1.glossaryRevision).toBe(1);
    expect(g1.affectedTerms).toEqual(['Backpressure']);
    expect(g1.entry.normalizedSourceTerm).toBe('backpressure');
    expect(g1.entry.alternatives).toEqual(['反向压力']);
    expect(g1.entry.confirmed).toBe(true);

    const preservedMeta = await db.get('cacheMeta', 'singleton');
    expect(preservedMeta?.nextEpoch).toBe(42);
    expect(preservedMeta?.globalClearVersion).toBe(3);
    expect(preservedMeta?.glossaryRevision).toBe(1);

    // Upserting same (scope, scopeKey, normalizedSourceTerm) without id deduplicates and bumps revision
    const g1Updated = await upsertUserGlossaryEntry(
      {
        sourceTerm: 'backpressure',
        targetTranslation: '背压控制',
        domain: 'systems_engineering',
        scope: 'global',
      },
      2000,
    );
    expect(g1Updated.entry.id).toBe(g1.entry.id);
    expect(g1Updated.entry.createdAt).toBe(1000);
    expect(g1Updated.entry.updatedAt).toBe(2000);
    expect(g1Updated.glossaryRevision).toBe(2);
    expect(g1Updated.affectedTerms).toEqual(['Backpressure', 'backpressure']);

    // Site and article scoped entries normalize scopeKey cleanly
    const s1 = await upsertUserGlossaryEntry(
      {
        sourceTerm: 'Agent',
        targetTranslation: '智能体',
        domain: 'ai_ml',
        scope: 'site',
        scopeKey: 'HTTPS://Docs.Example.COM/path/ignored',
      },
      3000,
    );
    expect(s1.entry.scopeKey).toBe('https://docs.example.com');
    expect(s1.glossaryRevision).toBe(3);

    const a1 = await upsertUserGlossaryEntry(
      {
        sourceTerm: 'Token',
        targetTranslation: '令牌',
        domain: 'cybersecurity',
        scope: 'article',
        scopeKey: 'https://docs.example.com/room?id=7&utm_source=feed#sec',
      },
      4000,
    );
    expect(a1.entry.scopeKey).toBe('https://docs.example.com/room?id=7');
    expect(a1.glossaryRevision).toBe(4);

    // Article entry on a different page must NOT show up in snapshot for /room?id=7
    await upsertUserGlossaryEntry(
      {
        sourceTerm: 'Payload',
        targetTranslation: '有效载荷',
        scope: 'article',
        scopeKey: 'https://docs.example.com/other',
      },
      4500,
    );

    const snap = await getGlossarySnapshotForPage('https://docs.example.com/room?id=7&fbclid=xyz');
    expect(snap.glossaryRevision).toBe(5);
    expect(snap.entries.map((e) => e.normalizedSourceTerm)).toEqual([
      'token',
      'agent',
      'backpressure',
    ]);

    expect(await listUserGlossaryEntries({ domain: 'ai_ml' })).toHaveLength(1);
    expect(await listUserGlossaryEntries({ scope: 'global' })).toHaveLength(1);

    // Rename by id returns both old and new sourceTerm in affectedTerms
    const renamed = await upsertUserGlossaryEntry(
      {
        id: g1.entry.id,
        sourceTerm: 'Back-pressure',
        targetTranslation: '背压控制',
        domain: 'systems_engineering',
        scope: 'global',
      },
      5000,
    );
    expect(renamed.affectedTerms).toEqual(['backpressure', 'Back-pressure']);
    expect(renamed.glossaryRevision).toBe(6);

    // Enforce maxEntries cap for net-new entries
    await expect(
      upsertUserGlossaryEntry(
        { sourceTerm: 'OverflowTerm', targetTranslation: '溢出' },
        5500,
        4,
      ),
    ).rejects.toThrow(/上限/);

    // Deleting missing id leaves glossaryRevision unchanged
    const missDel = await deleteUserGlossaryEntry('missing-id');
    expect(missDel).toEqual({ deleted: false, glossaryRevision: 6, affectedTerms: [] });

    // Deleting existing id increments glossaryRevision monotonically
    const hitDel = await deleteUserGlossaryEntry(a1.entry.id);
    expect(hitDel).toEqual({
      deleted: true,
      glossaryRevision: 7,
      affectedTerms: ['Token'],
    });
    expect(await getGlossaryRevision()).toBe(7);
  });

  it('enforces strict word-boundary matching so "cache" never matches "cached" or "re-cache"', () => {
    expect(normalizeGlossaryTerm('  Zero-Day \t Attack ')).toBe('zero-day attack');

    expect(matchGlossaryTermInText('cache', 'Write to cache now.')).toBe(true);
    expect(matchGlossaryTermInText('cache', 'Inspect the cache.')).toBe(true);
    expect(matchGlossaryTermInText('cache', 'CACHE hit ratio')).toBe(true);
    expect(matchGlossaryTermInText('cache', "The cache's eviction policy")).toBe(true);

    expect(matchGlossaryTermInText('cache', 'The response was cached.')).toBe(false);
    expect(matchGlossaryTermInText('cache', 'Please re-cache the page.')).toBe(false);
    expect(matchGlossaryTermInText('cache', 'Multiple caches exist.')).toBe(false);
    expect(matchGlossaryTermInText('cache', 'cache_v2 failed')).toBe(false);

    expect(matchGlossaryTermInText('zero-day', 'A zero-day exploit was found.')).toBe(true);
    expect(matchGlossaryTermInText('zero-day', 'Multiple zero-days appeared.')).toBe(false);
  });

  it('resolves deterministic precedence, protects confirmed user terms, records conflicts, and produces order-independent glossarySig', () => {
    const baseEntries: UserGlossaryEntry[] = [
      {
        id: 'u-global-1',
        sourceTerm: 'Token',
        normalizedSourceTerm: 'token',
        targetTranslation: '全局词元',
        alternatives: [],
        domain: 'general',
        scope: 'global',
        scopeKey: '',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'u-site-1',
        sourceTerm: 'Token',
        normalizedSourceTerm: 'token',
        targetTranslation: '站点令牌',
        alternatives: [],
        domain: 'general',
        scope: 'site',
        scopeKey: 'https://sec.example.com',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: 'u-article-1',
        sourceTerm: 'Token',
        normalizedSourceTerm: 'token',
        targetTranslation: '文章凭证',
        alternatives: ['凭证'],
        domain: 'cybersecurity',
        scope: 'article',
        scopeKey: 'https://sec.example.com/lab?id=1',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 300,
      },
      {
        id: 'u-global-zd',
        sourceTerm: 'Zero-Day',
        normalizedSourceTerm: 'zero-day',
        targetTranslation: '零日缺陷',
        alternatives: [],
        domain: 'cybersecurity',
        scope: 'global',
        scopeKey: '',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 400,
      },
      {
        id: 'u-unconfirmed',
        sourceTerm: 'DraftTerm',
        normalizedSourceTerm: 'draftterm',
        targetTranslation: '草稿译文',
        alternatives: [],
        domain: 'general',
        scope: 'global',
        scopeKey: '',
        source: 'user',
        confirmed: false,
        createdAt: 100,
        updatedAt: 400,
      },
      {
        id: 'u-tie-a',
        sourceTerm: 'Anchor',
        normalizedSourceTerm: 'anchor',
        targetTranslation: '锚点A',
        alternatives: [],
        domain: 'general',
        scope: 'global',
        scopeKey: '',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 500,
      },
      {
        id: 'u-tie-b',
        sourceTerm: 'Anchor',
        normalizedSourceTerm: 'anchor',
        targetTranslation: '锚点B',
        alternatives: [],
        domain: 'general',
        scope: 'global',
        scopeKey: '',
        source: 'user',
        confirmed: true,
        createdAt: 100,
        updatedAt: 500,
      },
    ];

    const text =
      'Verify the Token, Zero-Day, Reverse Shell, DraftTerm, Anchor, and Pipeline behavior.';
    const inferredTerms = [
      { en: 'Token', zh: '推断代币' },
      { en: 'Zero-Day', zh: '零日漏洞' },
      { en: 'Pipeline', zh: '流水线' },
    ];

    const resolved1 = resolveEffectiveGlossaryForText({
      text,
      userEntries: baseEntries,
      inferredTerms,
      pageUrl: 'https://sec.example.com/lab?id=1&utm_source=x',
      domain: 'cybersecurity',
      includeBuiltinDomain: true,
    });

    // Reverse input orders must yield identical matchedTerms and glossarySig
    const resolved2 = resolveEffectiveGlossaryForText({
      text,
      userEntries: [...baseEntries].reverse(),
      inferredTerms: [...inferredTerms].reverse(),
      pageUrl: 'https://sec.example.com/lab?id=1',
      domain: 'cybersecurity',
      includeBuiltinDomain: true,
    });

    expect(resolved1.glossarySig).not.toBe('');
    expect(resolved1.glossarySig).toBe(resolved2.glossarySig);
    expect(resolved1.matchedTerms).toEqual(resolved2.matchedTerms);

    // Winner checks:
    // - Anchor: tie broken by updatedAt desc then id asc ('u-tie-a' < 'u-tie-b')
    // - DraftTerm: unconfirmed user term
    // - Pipeline: article_inferred
    // - Reverse Shell: builtin_domain
    // - Token: user_article beats user_site, user_global, article_inferred
    // - Zero-Day: user_global beats builtin_domain & article_inferred
    expect(resolved1.matchedTerms).toEqual([
      { en: 'Anchor', zh: '锚点A' },
      { en: 'DraftTerm', zh: '草稿译文' },
      { en: 'Pipeline', zh: '流水线' },
      { en: 'reverse shell', zh: '反弹 Shell' },
      { en: 'Token', zh: '文章凭证' },
      { en: 'Zero-Day', zh: '零日缺陷' },
    ]);

    // confirmedExpectations EXCLUDES article_inferred (Pipeline) and confirmed:false (DraftTerm)
    expect(resolved1.confirmedExpectations).toEqual([
      { sourceTerm: 'Anchor', targetTranslation: '锚点A' },
      {
        sourceTerm: 'reverse shell',
        targetTranslation: '反弹 Shell',
        alternatives: ['反弹Shell', '反向 Shell', '反向Shell'],
      },
      { sourceTerm: 'Token', targetTranslation: '文章凭证', alternatives: ['凭证'] },
      { sourceTerm: 'Zero-Day', targetTranslation: '零日缺陷' },
    ]);

    // Conflicts record every overridden differing translation
    expect(resolved1.conflicts).toEqual(
      expect.arrayContaining([
        {
          sourceTerm: 'Token',
          winnerTranslation: '文章凭证',
          winnerSource: 'user_article',
          conflictingTranslation: '站点令牌',
          conflictingSource: 'user_site',
        },
        {
          sourceTerm: 'Token',
          winnerTranslation: '文章凭证',
          winnerSource: 'user_article',
          conflictingTranslation: '全局词元',
          conflictingSource: 'user_global',
        },
        {
          sourceTerm: 'Token',
          winnerTranslation: '文章凭证',
          winnerSource: 'user_article',
          conflictingTranslation: '推断代币',
          conflictingSource: 'article_inferred',
        },
        {
          sourceTerm: 'Zero-Day',
          winnerTranslation: '零日缺陷',
          winnerSource: 'user_global',
          conflictingTranslation: '零日漏洞',
          conflictingSource: 'builtin_domain',
        },
      ]),
    );

    // When NO term matches text, glossarySig MUST be ''
    const emptyMatch = resolveEffectiveGlossaryForText({
      text: 'This cached sentence mentions no glossary entry.',
      userEntries: [
        ...baseEntries,
        {
          id: 'u-cache',
          sourceTerm: 'cache',
          normalizedSourceTerm: 'cache',
          targetTranslation: '缓存',
          alternatives: [],
          domain: 'general',
          scope: 'global',
          scopeKey: '',
          source: 'user',
          confirmed: true,
          createdAt: 100,
          updatedAt: 100,
        },
      ],
      domain: 'cybersecurity',
      includeBuiltinDomain: true,
    });
    expect(emptyMatch.matchedTerms).toEqual([]);
    expect(emptyMatch.confirmedExpectations).toEqual([]);
    expect(emptyMatch.glossarySig).toBe('');
    expect(computeGlossarySignature([])).toBe('');
  });

  it('detects specialized article domains accurately and returns general for neutral prose', () => {
    expect(Object.keys(BUILTIN_DOMAIN_GLOSSARIES).sort()).toEqual([
      'academic',
      'ai_ml',
      'cybersecurity',
      'general',
      'legal_policy',
      'systems_engineering',
    ]);
    expect(getBuiltinDomainGlossaryEntries('general')).toEqual([]);
    expect(getBuiltinDomainGlossaryEntries('cybersecurity').length).toBeGreaterThanOrEqual(11);

    expect(
      detectArticleDomain(
        'Privilege Escalation via Zero-Day',
        'Use a reverse shell after bypassing least privilege.',
      ),
    ).toBe('cybersecurity');
    expect(
      detectArticleDomain(
        'Attention Mechanism and Fine-Tuning',
        'Reduce hallucination across a long context window with retrieval-augmented generation.',
      ),
    ).toBe('ai_ml');
    expect(
      detectArticleDomain(
        'Distributed Consensus and Backpressure',
        'Apply idempotency and a circuit breaker to avoid race condition failures.',
      ),
    ).toBe('systems_engineering');
    expect(
      detectArticleDomain(
        'Ablation Study on Empirical Baselines',
        'We report p-value, confidence interval, and null hypothesis tests.',
      ),
    ).toBe('academic');
    expect(
      detectArticleDomain(
        'Data Controller Obligations and Indemnification',
        'Under force majeure and severability clauses, jurisdiction remains fixed.',
      ),
    ).toBe('legal_policy');
    expect(
      detectArticleDomain(
        'Weekend Bakery Guide',
        'Fresh sourdough bread and espresso are served every morning.',
      ),
    ).toBe('general');
  });

  it('enforces router/service security boundaries and broadcasts GLOSSARY_UPDATED to tracked tabs', async () => {
    const pageUrl = 'https://example.com/article?id=1';
    const otherPageUrl = 'https://example.com/article?id=2';
    const evilUrl = 'https://evil.example/room';
    const contentSender = makeContentSender(`${pageUrl}&utm_source=feed`, 5, 'doc-1');

    // Enroll tab 5 + tab 9 as tracked active documents (tab 9 will reject sendMessage to prove best-effort)
    await recordActiveDocument(5, { documentId: 'doc-1', url: pageUrl });
    await recordActiveDocument(9, { documentId: 'doc-9', url: 'https://another.example/p' });
    tabsSendMessage.mockImplementation(async (tabId: number) => {
      if (tabId === 9) throw new Error('Tab closed');
      return { ok: true };
    });

    // Untrusted sender rejected
    const untrustedRes = await handleRuntimeMessage(
      { type: 'GET_GLOSSARY_SNAPSHOT' },
      { id: 'foreign-ext', url: pageUrl },
    );
    expect(untrustedRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Content sender rejected on LIST_GLOSSARY_ENTRIES and DELETE_GLOSSARY_ENTRY
    expect(
      await handleRuntimeMessage({ type: 'LIST_GLOSSARY_ENTRIES' }, contentSender),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(
      await handleRuntimeMessage({ type: 'DELETE_GLOSSARY_ENTRY', id: 'x' }, contentSender),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Trusted sender creates global entry -> broadcasts GLOSSARY_UPDATED
    const globalCreate = await handleRuntimeMessage(
      {
        type: 'UPSERT_GLOSSARY_ENTRY',
        input: {
          sourceTerm: 'Canary',
          targetTranslation: '金丝雀发布',
          scope: 'global',
        },
      },
      studySender,
    );
    expect(globalCreate.ok).toBe(true);
    const globalId = globalCreate.ok
      ? (globalCreate.data as { entry: UserGlossaryEntry }).entry.id
      : '';
    expect(tabsSendMessage).toHaveBeenCalledWith(
      5,
      { type: 'GLOSSARY_UPDATED', glossaryRevision: 1, affectedTerms: ['Canary'] },
      { frameId: 0 },
    );
    expect(tabsSendMessage).toHaveBeenCalledWith(
      9,
      { type: 'GLOSSARY_UPDATED', glossaryRevision: 1, affectedTerms: ['Canary'] },
      { frameId: 0 },
    );

    // Content sender CANNOT write global scope, cross-origin scopeKey, cross-page article scopeKey, or overwrite global ID
    expect(
      await handleRuntimeMessage(
        {
          type: 'UPSERT_GLOSSARY_ENTRY',
          input: { sourceTerm: 'SpoofGlobal', targetTranslation: '伪造', scope: 'global' },
        },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await handleRuntimeMessage(
        {
          type: 'UPSERT_GLOSSARY_ENTRY',
          input: {
            sourceTerm: 'SpoofSite',
            targetTranslation: '伪造站点',
            scope: 'site',
            scopeKey: evilUrl,
          },
        },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await handleRuntimeMessage(
        {
          type: 'UPSERT_GLOSSARY_ENTRY',
          input: {
            sourceTerm: 'SpoofArticle',
            targetTranslation: '伪造文章',
            scope: 'article',
            scopeKey: otherPageUrl,
          },
        },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await handleRuntimeMessage(
        {
          type: 'UPSERT_GLOSSARY_ENTRY',
          input: {
            id: globalId,
            sourceTerm: 'HijackGlobal',
            targetTranslation: '劫持',
            scope: 'article',
            scopeKey: pageUrl,
          },
        },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Content sender CAN upsert own article & own site entries
    tabsSendMessage.mockClear();
    const ownArticleRes = await handleRuntimeMessage(
      {
        type: 'UPSERT_GLOSSARY_ENTRY',
        input: {
          sourceTerm: 'Sidecar',
          targetTranslation: '边车代理',
          scope: 'article',
          scopeKey: `${pageUrl}&utm_medium=email`,
        },
      },
      contentSender,
    );
    expect(ownArticleRes.ok).toBe(true);
    expect(tabsSendMessage).toHaveBeenCalledWith(
      5,
      { type: 'GLOSSARY_UPDATED', glossaryRevision: 2, affectedTerms: ['Sidecar'] },
      { frameId: 0 },
    );

    const ownSiteRes = await handleRuntimeMessage(
      {
        type: 'UPSERT_GLOSSARY_ENTRY',
        input: {
          sourceTerm: 'Mesh',
          targetTranslation: '服务网格',
          scope: 'site',
        },
      },
      contentSender,
    );
    expect(ownSiteRes.ok).toBe(true);
    if (ownSiteRes.ok) {
      expect((ownSiteRes.data as { entry: UserGlossaryEntry }).entry.scopeKey).toBe(
        'https://example.com',
      );
    }

    // GET_GLOSSARY_SNAPSHOT scopes content senders strictly to their own page
    expect(
      await handleRuntimeMessage(
        { type: 'GET_GLOSSARY_SNAPSHOT', pageUrl: evilUrl },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    const ownSnapshot = await handleRuntimeMessage(
      { type: 'GET_GLOSSARY_SNAPSHOT' },
      contentSender,
    );
    expect(ownSnapshot.ok).toBe(true);
    if (ownSnapshot.ok) {
      const snap = ownSnapshot.data as GlossarySnapshot;
      expect(snap.glossaryRevision).toBe(3);
      expect(snap.entries).toHaveLength(3);
    }

    // Stale document rejected on content sender
    await markTabNavigated(5);
    expect(
      await handleRuntimeMessage({ type: 'GET_GLOSSARY_SNAPSHOT' }, contentSender),
    ).toMatchObject({ ok: false, code: 'STALE_DOCUMENT' });

    // Trusted sender lists & deletes entry -> broadcasts GLOSSARY_UPDATED
    const listRes = await handleRuntimeMessage(
      { type: 'LIST_GLOSSARY_ENTRIES', scope: 'global' },
      popupSender,
    );
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect(listRes.data as UserGlossaryEntry[]).toHaveLength(1);
    }

    tabsSendMessage.mockClear();
    const delRes = await handleRuntimeMessage(
      { type: 'DELETE_GLOSSARY_ENTRY', id: globalId },
      popupSender,
    );
    expect(delRes).toEqual({
      ok: true,
      data: { deleted: true, glossaryRevision: 4, affectedTerms: ['Canary'] },
    });
    expect(tabsSendMessage).toHaveBeenCalledWith(
      5,
      { type: 'GLOSSARY_UPDATED', glossaryRevision: 4, affectedTerms: ['Canary'] },
      { frameId: 0 },
    );
  });
});
