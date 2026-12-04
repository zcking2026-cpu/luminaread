import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  commitBatchCache,
  prepareBatchTranslation,
  resetInferredRevisionRegistryForTest,
} from '../../src/background/batch-cache';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { resetRouterStateForTest, handleRuntimeMessage } from '../../src/background/router';
import { attachStreamPort } from '../../src/background/stream-handler';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import { TranslationMemoryCache } from '../../src/content/translator/memory-cache';
import type { StreamEvent } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { makeProviderFingerprint, makeResolvedCacheProfile } from '../../src/shared/utils/url';
import { resetDbForTest, getDb } from '../../src/storage/db';
import { upsertUserGlossaryEntry } from '../../src/storage/glossary-repo';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
} from '../../src/storage/page-state-repo';
import {
  resetSettingsStoreForTest,
  saveSettings,
} from '../../src/storage/settings-store';
import { makeCacheKey } from '../../src/storage/translation-cache-repo';

const EXT_ID = 'test-id';

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html`,
  tab: {
    id: 100,
    url: `chrome-extension://${EXT_ID}/study.html`,
  } as chrome.tabs.Tab,
};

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

function makeSseResponse(
  chunks: string[],
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } = {
    prompt_tokens: 40,
    completion_tokens: 25,
    total_tokens: 65,
  },
): Response {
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
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
        ),
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('Phase 2 (F-008) pre-lookup glossary resolution & dual-layer cache invalidation', () => {
  const storageMap: Record<string, unknown> = {};

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    resetInferredRevisionRegistryForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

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
    });
  });

  it('reuses term-free paragraphs across pages (glossarySig === "") while isolating glossary-matched paragraphs by effectiveGlossarySig', async () => {
    const pageA = 'https://docs.example.com/article-a';
    const pageB = 'https://docs.example.com/article-b';
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);

    await upsertUserGlossaryEntry({
      sourceTerm: 'Zero-Day',
      targetTranslation: '文章A零日漏洞',
      scope: 'article',
      scopeKey: pageA,
      domain: 'cybersecurity',
      confirmed: true,
    });

    const plainText = 'Plain sentences without domain terms are safe to reuse across pages.';
    const termText = 'Patch the zero-day flaw immediately before production rollout.';

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          '<<<P1>>>\n不含术语的普通句子可以安全跨页复用。\n<<<P2>>>\n在正式上线前立即修补文章A零日漏洞缺陷。',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          '<<<P1>>>\n在正式上线前立即修补通用零日问题。',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    // 1. Page A translates both P1 (plain) and P2 (article-scoped Zero-Day)
    const portA = createMockPort();
    attachStreamPort(portA.port);
    portA.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [plainText, termText],
      pageTitle: 'Article A',
      pageUrl: pageA,
      translationStyle: 'standard',
    });

    await vi.waitFor(() => {
      expect(portA.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Verify prepared metadata & resolvedIdentities on Page A
    const prepCheckA = await prepareBatchTranslation({
      texts: [plainText, termText],
      pageUrl: pageA,
      pageTitle: 'Article A',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
    });
    expect(prepCheckA?.glossarySigs[0]).toBe('');
    expect(prepCheckA?.glossarySigs[1]).not.toBe('');
    expect(prepCheckA?.resolvedIdentities[0]).toEqual({
      effectiveStyle: 'standard',
      providerFingerprint: baseFp,
      glossarySig: '',
    });
    expect(prepCheckA?.resolvedIdentities[1]).toEqual({
      effectiveStyle: 'standard',
      providerFingerprint: baseFp,
      glossarySig: prepCheckA?.glossarySigs[1],
    });

    // 2. Page B translates [plainText, termText]:
    //    - plainText (glossarySig === '') reuses Page A's IDB cache!
    //    - termText (glossarySig === '' on Page B vs non-empty on Page A) misses Page A's article-scoped translation!
    const portB = createMockPort();
    attachStreamPort(portB.port);
    portB.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [plainText, termText],
      pageTitle: 'Article B',
      pageUrl: pageB,
      translationStyle: 'standard',
    });

    await vi.waitFor(() => {
      expect(portB.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Verify second LLM call sent ONLY termText inside <untrusted_source> (plainText hit IDB cache and stayed read-only in <untrusted_context>)!
    const reqBodyB = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    const userPromptB: string = reqBodyB.messages[1].content;
    const sourceMatchB = userPromptB.match(/<untrusted_source>([\s\S]*?)<\/untrusted_source>/);
    const sourcePayloadB = sourceMatchB?.[1] ?? '';
    expect(sourcePayloadB).toContain(termText);
    expect(sourcePayloadB).not.toContain(plainText);
    expect(userPromptB).toContain('[Prev ZH] 不含术语的普通句子可以安全跨页复用。');

    const doneB = portB.posted.find((e) => e.type === 'DONE') as Extract<StreamEvent, { type: 'DONE' }>;
    expect(doneB.payload.translations).toEqual([
      '不含术语的普通句子可以安全跨页复用。',
      '在正式上线前立即修补通用零日问题。',
    ]);
  });

  it('incrementing glossaryRevision enforces active revision across memoryCache reads/writes, misses old IDB cache, and fences pre-edit in-flight commits', async () => {
    const canaryText = 'Canary rollouts limit blast radius during deployment.';
    const unrelatedText = 'Database backups run every midnight without downtime.';

    // 1. Memory cache active glossaryRevision enforcement + in-flight fencing (A1 F-005)
    const memCache = new TranslationMemoryCache();
    expect(memCache.getGlossaryRevision()).toBe(0);

    memCache.set(
      canaryText,
      undefined,
      'standard',
      { text: '金丝雀旧译文。' },
      memCache.getGeneration(),
      { glossarySig: '', glossaryRevision: 0 },
    );
    memCache.set(
      unrelatedText,
      undefined,
      'standard',
      { text: '数据库备份每晚零点执行。' },
      memCache.getGeneration(),
      { glossarySig: '', glossaryRevision: 0 },
    );

    memCache.handleGlossaryUpdated(1, ['Canary']);
    expect(memCache.getGlossaryRevision()).toBe(1);
    expect(memCache.get(canaryText, undefined, 'standard')).toBeUndefined();
    // Strict active revision fence: prior rev 0 entries miss and are evicted on get(...) once rev advances to 1
    expect(memCache.get(unrelatedText, undefined, 'standard')).toBeUndefined();

    // Delayed pre-edit writes at captured glossaryRevision = 0 MUST be rejected!
    expect(
      memCache.set(
        canaryText,
        undefined,
        'standard',
        { text: '过期的金丝雀译文。', capturedGlossaryRevision: 0 },
        memCache.getGeneration(),
      ),
    ).toBe(false);
    expect(
      memCache.set(
        unrelatedText,
        undefined,
        'standard',
        { text: '过期的无关段译文。' },
        memCache.getGeneration(),
        { glossarySig: '', glossaryRevision: 0 },
      ),
    ).toBe(false);
    expect(memCache.get(canaryText, undefined, 'standard')).toBeUndefined();
    expect(memCache.get(unrelatedText, undefined, 'standard')).toBeUndefined();

    // Writes captured at the NEW active glossaryRevision (1) succeed cleanly!
    const otherUnrelated = 'Health checks verify worker readiness every 5 seconds.';
    expect(
      memCache.set(
        otherUnrelated,
        undefined,
        'standard',
        { text: '健康检查每 5 秒验证一次工作进程状态。', capturedGlossaryRevision: 1 },
        memCache.getGeneration(),
        { glossarySig: '', glossaryRevision: 1 },
      ),
    ).toBe(true);
    expect(memCache.get(otherUnrelated, undefined, 'standard')?.text).toBe(
      '健康检查每 5 秒验证一次工作进程状态。',
    );

    // 2. IDB prepare + mid-flight glossary update + commit fencing
    const pageUrl = 'https://docs.example.com/canary-fence';
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);

    const prepared = await prepareBatchTranslation({
      texts: [canaryText, unrelatedText],
      pageUrl,
      pageTitle: 'Canary Guide',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
    });
    expect(prepared).not.toBeNull();
    expect(prepared!.glossaryRevision).toBe(0);
    expect(prepared!.glossarySigs).toEqual({ 0: '', 1: '' });

    // User updates glossary mid-flight while LLM request is executing (rev 0 -> 1)
    const upsertRes = await upsertUserGlossaryEntry({
      sourceTerm: 'Canary',
      targetTranslation: '金丝雀发布',
      scope: 'global',
      confirmed: true,
    });
    expect(upsertRes.glossaryRevision).toBe(1);

    // Pre-edit translation batch completes and attempts to commit both entries with startGlossaryRevision = 0
    await commitBatchCache({
      pageUrl,
      pageTitle: 'Canary Guide',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: canaryText,
          translation: '过期测试译文（不应写入IDB）。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prepared!.glossarySigs[0],
          },
        },
        {
          sourceText: unrelatedText,
          translation: '数据库备份每晚零点无停机运行。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prepared!.glossarySigs[1],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepared!.epochSnap,
      startGlossaryRevision: prepared!.glossaryRevision,
      articleDomain: prepared!.articleDomain,
    });

    // Verify Canary entry NEVER polluted IDB (neither under '' nor under new sig),
    // while unrelatedText committed cleanly and hits cache!
    const db = await getDb();
    const staleBareCanaryKey = makeCacheKey(baseFp, canaryText);
    expect(await db.get('translationCache', staleBareCanaryKey)).toBeUndefined();

    const afterPrep = await prepareBatchTranslation({
      texts: [canaryText, unrelatedText],
      pageUrl,
      pageTitle: 'Canary Guide',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
    });
    expect(afterPrep?.glossaryRevision).toBe(1);
    expect(afterPrep?.glossarySigs[0]).not.toBe('');
    expect(afterPrep?.cachedMap[0]).toBeUndefined();
    expect(afterPrep?.cachedMap[1]).toBe('数据库备份每晚零点无停机运行。');

    // Direct commitBatchTranslationsAtomic without reconciliation fails closed on stale startGlossaryRevision
    const snap = await getCacheEpochSnapshot(pageUrl, 'standard');
    const staleAtomic = await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Canary Guide',
      provider: { ...provider, translationStyle: 'standard' },
      hitKeys: [],
      newEntries: [{ sourceText: 'Another canary line.', translation: '另一条过期译文' }],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
      startStyleEpoch: snap.startStyleEpoch,
      startProfileGeneration: snap.startProfileGeneration,
      startProviderFingerprint: snap.existingProviderFingerprint,
      startGlossaryRevision: 0,
    });
    expect(staleAtomic).toEqual({ committed: false, cachedKeysCount: 0 });
  });

  it('prevents cross-article contamination of inferredTermSnapshot in IDB translationCache', async () => {
    const sharedSentence = 'The pipeline processes incoming telemetry events cleanly.';
    const pageA = 'https://blog.example.com/data-eng';
    const pageB = 'https://blog.example.com/devops';
    const pageC = 'https://blog.example.com/plain';

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeSseResponse(['<<<P1>>>\n该管道系统清晰地处理传入遥测事件。']))
      .mockResolvedValueOnce(makeSseResponse(['<<<P1>>>\n该流水线清晰地处理传入遥测事件。']))
      .mockResolvedValueOnce(makeSseResponse(['<<<P1>>>\n该处理流程清晰地处理传入遥测事件。']));
    vi.stubGlobal('fetch', fetchMock);

    // Article A uses inferred term Pipeline => 管道系统
    const portA = createMockPort();
    attachStreamPort(portA.port);
    portA.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sharedSentence],
      pageTitle: 'Data Engineering',
      pageUrl: pageA,
      translationStyle: 'standard',
      inferredTermSnapshot: {
        navigationGeneration: 1,
        inferredRevision: 1,
        terms: [{ en: 'Pipeline', zh: '管道系统' }],
      },
    });
    await vi.waitFor(() => expect(portA.posted.some((e) => e.type === 'DONE')).toBe(true));

    // Article B uses a DIFFERENT inferred term Pipeline => 流水线 -> MUST miss Article A's IDB cache!
    const portB = createMockPort();
    attachStreamPort(portB.port);
    portB.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sharedSentence],
      pageTitle: 'DevOps Pipelines',
      pageUrl: pageB,
      translationStyle: 'standard',
      inferredTermSnapshot: {
        navigationGeneration: 1,
        inferredRevision: 1,
        terms: [{ en: 'Pipeline', zh: '流水线' }],
      },
    });
    await vi.waitFor(() => expect(portB.posted.some((e) => e.type === 'DONE')).toBe(true));

    // Article C has NO inferred terms -> MUST also miss A and B!
    const portC = createMockPort();
    attachStreamPort(portC.port);
    portC.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [sharedSentence],
      pageTitle: 'General Post',
      pageUrl: pageC,
      translationStyle: 'standard',
    });
    await vi.waitFor(() => expect(portC.posted.some((e) => e.type === 'DONE')).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(3);

    const doneA = portA.posted.find((e) => e.type === 'DONE') as Extract<StreamEvent, { type: 'DONE' }>;
    const doneB = portB.posted.find((e) => e.type === 'DONE') as Extract<StreamEvent, { type: 'DONE' }>;
    const doneC = portC.posted.find((e) => e.type === 'DONE') as Extract<StreamEvent, { type: 'DONE' }>;
    expect(doneA.payload.translations).toEqual(['该管道系统清晰地处理传入遥测事件。']);
    expect(doneB.payload.translations).toEqual(['该流水线清晰地处理传入遥测事件。']);
    expect(doneC.payload.translations).toEqual(['该处理流程清晰地处理传入遥测事件。']);
  });

  it('enforces builtin domain + user-confirmed terminology in professional mode (TERMINOLOGY_VIOLATION triggers recovery & cacheOnly preserves 0-call INV-5)', async () => {
    const pageUrl = 'https://sec.example.com/advisory';
    await saveSettings({ translationStyle: 'professional' });
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);

    await upsertUserGlossaryEntry({
      sourceTerm: 'Canary',
      targetTranslation: '金丝雀探针',
      scope: 'global',
      domain: 'cybersecurity',
      confirmed: true,
    });

    const source0 = 'Canary checks verify host isolation.';
    const source1 = 'Privilege escalation exploits spawn a reverse shell cleanly.';

    // Initial stream translates P1 well, but P2 violates builtin cybersecurity term "privilege escalation" ("权限扩大" instead of "权限提升"/"提权")
    // Bounded recovery then fixes P2 to use "权限提升" and "反弹 Shell"!
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          '<<<P1>>>\n金丝雀探针检查用于验证主机隔离。\n<<<P2>>>\n权限扩大漏洞可干净地派生反弹 Shell。',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          '<<<P1>>>\n权限提升漏洞可干净地派生反弹 Shell。',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);

    const livePort = createMockPort();
    attachStreamPort(livePort.port);
    livePort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [source0, source1],
      pageTitle: 'Zero-Day Privilege Escalation Advisory',
      pageUrl,
      translationStyle: 'professional',
    });

    await vi.waitFor(() => expect(livePort.posted.some((e) => e.type === 'DONE')).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Check first LLM prompt received [Page] domain + [Terms]
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(firstBody.messages[1].content).toContain('[Page] 领域: cybersecurity');
    expect(firstBody.messages[1].content).toContain('Canary => 金丝雀探针');
    expect(firstBody.messages[1].content).toContain('privilege escalation => 权限提升');
    expect(firstBody.messages[1].content).toContain('reverse shell => 反弹 Shell');

    const liveDone = livePort.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(liveDone.payload.translations).toEqual([
      '金丝雀探针检查用于验证主机隔离。',
      '权限提升漏洞可干净地派生反弹 Shell。',
    ]);
    expect(liveDone.payload.translationAcceptanceTiers).toEqual(['accepted', 'accepted']);

    // Re-open in cacheOnly professional mode: 0 network calls (INV-5), resolves both hits cleanly!
    fetchMock.mockClear();
    const cacheOnlyPort = createMockPort();
    attachStreamPort(cacheOnlyPort.port);
    cacheOnlyPort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [source0, source1],
      pageTitle: 'Zero-Day Privilege Escalation Advisory',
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
      '金丝雀探针检查用于验证主机隔离。',
      '权限提升漏洞可干净地派生反弹 Shell。',
    ]);
    expect(cacheDone.payload.translationAcceptanceTiers).toEqual(['accepted', 'accepted']);

    // Verify stored translationCache entry used resolved professional+glossary profile
    const prep = await prepareBatchTranslation({
      texts: [source0, source1],
      pageUrl,
      pageTitle: 'Zero-Day Privilege Escalation Advisory',
      provider,
      translationStyle: 'professional',
      bypassCache: false,
    });
    const resolvedProf = makeResolvedCacheProfile({
      effectiveStyle: 'professional',
      providerFingerprint: baseFp,
      glossarySig: prep!.glossarySigs[1],
    });
    const db = await getDb();
    const cachedRow = await db.get('translationCache', makeCacheKey(resolvedProf, source1));
    expect(cachedRow?.glossarySig).toBe(prep!.glossarySigs[1]);
    expect(cachedRow?.effectiveStyle).toBe('professional');

    // Verify getPageScopedCachedTranslations directly also resolves glossarySigs cleanly
    const directLookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...provider, translationStyle: 'professional' },
      texts: [source0, source1],
      glossarySigs: prep!.glossarySigs,
      restrictToPageKeys: true,
    });
    expect(directLookup.hitCount).toBe(2);
    expect(directLookup.resolvedIdentities[1].glossarySig).toBe(prep!.glossarySigs[1]);
  });

  it('enforces inferredRevision and glossarySig across TranslationMemoryCache get/set and resets inferredRevision on clear (A1 F-005)', () => {
    const cache = new TranslationMemoryCache();
    expect(cache.getGlossaryRevision()).toBe(0);
    expect(cache.getInferredRevision()).toBe(0);

    const p1 = 'First sentence written before term discovery.';
    expect(
      cache.set(
        p1,
        undefined,
        'standard',
        { text: '术语发现前的第一句译文。', capturedGlossaryRevision: 0, capturedInferredRevision: 0 },
        cache.getGeneration(),
        { glossarySig: 'sig-v0', glossaryRevision: 0, inferredRevision: 0 },
      ),
    ).toBe(true);

    expect(
      cache.get(p1, undefined, 'standard', { glossarySig: 'sig-v0' })?.text,
    ).toBe('术语发现前的第一句译文。');

    // Recording an inferred term increments inferredRevision 0 -> 1; duplicate recording is a no-op!
    cache.recordGlossaryTerms('本文定义流水线（Pipeline）机制。');
    expect(cache.getInferredRevision()).toBe(1);
    cache.recordGlossaryTerms('再次出现流水线（Pipeline）机制。');
    expect(cache.getInferredRevision()).toBe(1);

    // Entry stored under inferredRevision 0 MUST miss & be evicted once inferredRevision === 1
    expect(
      cache.get(p1, undefined, 'standard', { glossarySig: 'sig-v0' }),
    ).toBeUndefined();

    // Stale capturedInferredRevision write MUST be rejected (return false)
    expect(
      cache.set(
        p1,
        undefined,
        'standard',
        { text: '陈旧 inferredRevision=0 写入。', capturedGlossaryRevision: 0, capturedInferredRevision: 0 },
        cache.getGeneration(),
      ),
    ).toBe(false);

    // Write captured at current revisions (0, 1) with glossarySig 'sig-v1' succeeds,
    // while mismatched glossarySig query misses & evicts
    const p2 = 'Second sentence referencing the pipeline cleanly.';
    expect(
      cache.set(
        p2,
        undefined,
        'standard',
        { text: '第二句准确引用流水线。', capturedGlossaryRevision: 0, capturedInferredRevision: 1 },
        cache.getGeneration(),
        { glossarySig: 'sig-v1', glossaryRevision: 0, inferredRevision: 1 },
      ),
    ).toBe(true);
    expect(cache.get(p2, undefined, 'standard', { glossarySig: 'sig-v1' })?.text).toBe(
      '第二句准确引用流水线。',
    );
    expect(cache.get(p2, undefined, 'standard', { glossarySig: 'sig-wrong' })).toBeUndefined();

    // clear() resets inferredRevision to 0 and increments generation
    const prevGen = cache.getGeneration();
    const nextGen = cache.clear();
    expect(nextGen).toBe(prevGen + 1);
    expect(cache.getInferredRevision()).toBe(0);
    expect(cache.getGlossaryRevision()).toBe(0);
  });

  it('fences stale inferredRevision commits in batch-cache while isolating separate tabs on the same URL by senderDocKey (A1 F-005)', async () => {
    const sharedUrl = 'https://docs.example.com/shared-same-url';
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const tab1DocKey = '101:doc-tab-one';
    const tab2DocKey = '202:doc-tab-two';

    // 1. Tab 1 prepares Batch A with inferredRevision = 0
    const textA = 'Batch A started before pipeline term inference.';
    const textB = 'Batch B started after pipeline term inference.';
    const prepTab1Old = await prepareBatchTranslation({
      texts: [textA],
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(prepTab1Old?.rejectedCode).toBeUndefined();

    // 2. Tab 1 starts Batch B with newer inferredRevision = 1 on same (tab1DocKey, sharedUrl, navGen=1)
    const prepTab1New = await prepareBatchTranslation({
      texts: [textB],
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: {
        navigationGeneration: 1,
        inferredRevision: 1,
        terms: [{ en: 'Pipeline', zh: '流水线' }],
      },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(prepTab1New?.rejectedCode).toBeUndefined();

    // 3. Stale Batch A (inferredRevision = 0) finishes late and tries to commit -> MUST be rejected (false)!
    const staleCommit = await commitBatchCache({
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: textA,
          translation: '不应写入的过期 inferredRevision=0 译文。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prepTab1Old!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepTab1Old!.epochSnap,
      startGlossaryRevision: prepTab1Old!.glossaryRevision,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(staleCommit).toBe(false);

    // Also an even later prepare+commit arriving with inferredRevision = 0 fails closed!
    const delayedPrep = await prepareBatchTranslation({
      texts: [textA],
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(delayedPrep?.epochSnap?.staleRevisionObserved).toBe(true);
    const delayedCommit = await commitBatchCache({
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: textA,
          translation: '延迟到达的旧修订不应入库。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: delayedPrep!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: delayedPrep!.epochSnap,
      startGlossaryRevision: delayedPrep!.glossaryRevision,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(delayedCommit).toBe(false);

    // 4. Newer Batch B (inferredRevision = 1) on Tab 1 commits cleanly!
    const newCommit = await commitBatchCache({
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: textB,
          translation: '新修订 inferredRevision=1 译文成功入库。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prepTab1New!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepTab1New!.epochSnap,
      startGlossaryRevision: prepTab1New!.glossaryRevision,
      inferredTermSnapshot: {
        navigationGeneration: 1,
        inferredRevision: 1,
        terms: [{ en: 'Pipeline', zh: '流水线' }],
      },
      navigationGeneration: 1,
      senderDocKey: tab1DocKey,
    });
    expect(newCommit).toBe(true);

    // 5. Tab 2 (different senderDocKey) on the EXACT SAME URL & navigationGeneration=1
    //    with its own local inferredRevision=0 MUST NOT be blocked by Tab 1's revision=1!
    const tab2Text = 'Independent second tab text at local inferredRevision=0.';
    const prepTab2 = await prepareBatchTranslation({
      texts: [tab2Text],
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab2DocKey,
    });
    expect(prepTab2?.epochSnap?.staleRevisionObserved).toBeUndefined();
    const tab2Commit = await commitBatchCache({
      pageUrl: sharedUrl,
      pageTitle: 'Shared Article',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: tab2Text,
          translation: '第二标签页独立修订正常入库。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prepTab2!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prepTab2!.epochSnap,
      startGlossaryRevision: prepTab2!.glossaryRevision,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey: tab2DocKey,
    });
    expect(tab2Commit).toBe(true);
  });

  it('propagates accepted inferredRevision advances via SYNC_INFERRED_REVISION, blocks concurrent rev=0 IDB commit, and skips IDB lookup for stale rev=0 prepare (A1 F-005)', async () => {
    const pageUrl = 'https://docs.example.com/concurrent-inferred-sync';
    const docId = 'doc-concurrent-1';
    const tabId = 303;
    const senderDocKey = `${tabId}:${docId}`;
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    await saveSettings({ primaryProvider: provider, translationStyle: 'standard' });

    await recordActiveDocument(tabId, {
      documentId: docId,
      url: pageUrl,
    });

    const contentSender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      frameId: 0,
      url: pageUrl,
      documentId: docId,
      tab: { id: tabId, url: pageUrl } as chrome.tabs.Tab,
    };

    const existingChrome = chrome;
    const sendMessageSpy = vi.fn(async (req: unknown) =>
      handleRuntimeMessage(req, contentSender),
    );
    vi.stubGlobal('chrome', {
      ...existingChrome,
      runtime: {
        ...existingChrome.runtime,
        sendMessage: sendMessageSpy,
      },
    });

    // Two concurrent batches both prepare at inferredRevision = 0
    const text1 = 'Pipeline stages process incoming blocks sequentially.';
    const text2 = 'Each worker honors inferred glossary terminology.';
    const prep1 = await prepareBatchTranslation({
      texts: [text1],
      pageUrl,
      pageTitle: 'Concurrent Doc',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey,
    });
    const prep2 = await prepareBatchTranslation({
      texts: [text2],
      pageUrl,
      pageTitle: 'Concurrent Doc',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey,
    });
    expect(prep1?.epochSnap?.staleRevisionObserved).toBeUndefined();
    expect(prep2?.epochSnap?.staleRevisionObserved).toBeUndefined();

    // Batch 1 commits cleanly at inferredRevision = 0 so text1 now lives in IDB
    const commit1 = await commitBatchCache({
      pageUrl,
      pageTitle: 'Concurrent Doc',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: text1,
          translation: '流水线（Pipeline）阶段会顺序处理传入块。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prep1!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prep1!.epochSnap,
      startGlossaryRevision: prep1!.glossaryRevision,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey,
    });
    expect(commit1).toBe(true);

    // Batch 1 finalizes in content and records an accepted inferred term (0 -> 1),
    // propagating SYNC_INFERRED_REVISION to the worker with NO intervening prepareBatchTranslation!
    const memCache = new TranslationMemoryCache();
    memCache.setDocumentContext(pageUrl, 1);
    memCache.recordGlossaryTerms('流水线（Pipeline）阶段会顺序处理传入块。');
    expect(memCache.getInferredRevision()).toBe(1);
    await memCache.waitForInferredSync();

    expect(sendMessageSpy).toHaveBeenCalledWith({
      type: 'SYNC_INFERRED_REVISION',
      pageUrl,
      navigationGeneration: 1,
      inferredRevision: 1,
    });

    // 1. Concurrent Batch 2 (at inferredRevision = 0) CANNOT commit to IDB
    const commit2 = await commitBatchCache({
      pageUrl,
      pageTitle: 'Concurrent Doc',
      provider,
      translationStyle: 'standard',
      hitKeys: [],
      newEntries: [
        {
          sourceText: text2,
          translation: '陈旧 rev=0 译文不应写入 IDB。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: baseFp,
            glossarySig: prep2!.glossarySigs[0],
          },
        },
      ],
      bypassCache: false,
      epochSnap: prep2!.epochSnap,
      startGlossaryRevision: prep2!.glossaryRevision,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey,
    });
    expect(commit2).toBe(false);

    const directCheck2 = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...provider, translationStyle: 'standard' },
      texts: [text2],
      glossarySigs: prep2!.glossarySigs,
      restrictToPageKeys: true,
    });
    expect(directCheck2.hitCount).toBe(0);

    // Confirm text1 IS stored in IDB, yet a stale rev=0 prepareBatchTranslation SKIPS IDB lookup and returns 0 hits
    const directCheck1 = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...provider, translationStyle: 'standard' },
      texts: [text1],
      glossarySigs: prep1!.glossarySigs,
      restrictToPageKeys: true,
    });
    expect(directCheck1.hitCount).toBe(1);

    const db = await getDb();
    const txSpy = vi.spyOn(db, 'transaction');
    const staleLookupPrep = await prepareBatchTranslation({
      texts: [text1],
      pageUrl,
      pageTitle: 'Concurrent Doc',
      provider,
      translationStyle: 'standard',
      bypassCache: false,
      inferredTermSnapshot: { navigationGeneration: 1, inferredRevision: 0, terms: [] },
      navigationGeneration: 1,
      senderDocKey,
    });
    const touchedTranslationCache = txSpy.mock.calls.some(([storeNames]) =>
      Array.isArray(storeNames)
        ? storeNames.includes('translationCache')
        : storeNames === 'translationCache',
    );
    txSpy.mockRestore();
    expect(touchedTranslationCache).toBe(false);
    expect(staleLookupPrep?.epochSnap?.staleRevisionObserved).toBe(true);
    expect(staleLookupPrep?.hitCount).toBe(0);
    expect(staleLookupPrep?.cachedMap).toEqual({});

    // Security check: non-content sender & mismatched pageUrl are rejected by SYNC_INFERRED_REVISION
    const nonContentRes = await handleRuntimeMessage(
      {
        type: 'SYNC_INFERRED_REVISION',
        pageUrl,
        navigationGeneration: 1,
        inferredRevision: 9,
      },
      studySender,
    );
    expect(nonContentRes.ok).toBe(false);

    const spoofPageRes = await handleRuntimeMessage(
      {
        type: 'SYNC_INFERRED_REVISION',
        pageUrl: 'https://evil.example.com/spoof',
        navigationGeneration: 1,
        inferredRevision: 9,
      },
      contentSender,
    );
    expect(spoofPageRes.ok).toBe(false);
  });
});
