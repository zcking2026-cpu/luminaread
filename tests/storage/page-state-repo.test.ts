import { describe, it, expect, beforeEach } from 'vitest';
import { openDB, deleteDB } from 'idb';
import {
  DB_NAME,
  DB_UPGRADE_BLOCKED_CODE,
  DB_VERSION,
  getDb,
  resetDbForTest,
} from '../../src/storage/db';
import {
  clearAllTranslationCache,
  clearPageTranslationCache,
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
  getPageTranslationState,
  getTranslationCacheCount,
  savePageTranslationState,
} from '../../src/storage/page-state-repo';
import { makeCacheKey } from '../../src/storage/translation-cache-repo';
import { makeProviderFingerprint } from '../../src/shared/utils/url';

const providerA = {
  type: 'openai-compatible' as const,
  baseUrl: 'https://endpoint-a.example/v1',
  model: 'gpt-4o-mini',
};

const providerB = {
  type: 'openai-compatible' as const,
  baseUrl: 'https://endpoint-b.example/v1',
  model: 'gpt-4o-mini',
};

describe('IndexedDB v3 upgrade, blocked recovery, and page-state-repo', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('upgrades populated v2 database losslessly to v3 and rejects legacy v2 entries without providerFingerprint', async () => {
    await deleteDB(DB_NAME);
    const v2 = await openDB(DB_NAME, 2, {
      upgrade(db) {
        const wordStore = db.createObjectStore('words', { keyPath: 'id' });
        wordStore.createIndex('by-lemma', 'lemma', { unique: true });
        wordStore.createIndex('by-updatedAt', 'updatedAt');
        const sentenceStore = db.createObjectStore('sentences', { keyPath: 'id' });
        sentenceStore.createIndex('by-updatedAt', 'updatedAt');
        const logStore = db.createObjectStore('reviewLogs', { keyPath: 'id' });
        logStore.createIndex('by-reviewedAt', 'reviewedAt');
        const cacheStore = db.createObjectStore('translationCache', { keyPath: 'key' });
        cacheStore.createIndex('by-lastUsedAt', 'lastUsedAt');
      },
    });

    await v2.put('words', {
      id: 'w1',
      lemma: 'candor',
      displayWord: 'candor',
      inflections: ['candor'],
      senses: [],
      muted: false,
      createdAt: 10,
      updatedAt: 10,
    });
    await v2.put('sentences', {
      id: 's1',
      sentence: 'Clarity matters.',
      translation: '清晰很重要。',
      surroundingParagraph: 'Clarity matters.',
      sourceUrl: 'https://example.com',
      sourceTitle: 'Example',
      dissection: { coreTrunk: 'Clarity matters.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
      followUpHistory: [],
      masteryLevel: 0,
      reviewCount: 0,
      muted: false,
      createdAt: 10,
      updatedAt: 10,
    });
    await v2.put('reviewLogs', {
      id: 'r1',
      targetType: 'word',
      targetId: 'w1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reviewedAt: 20,
    });
    const legacyKey = makeCacheKey(providerA.model, 'Legacy paragraph');
    await v2.put('translationCache', {
      key: legacyKey,
      model: providerA.model,
      sourceText: 'Legacy paragraph',
      translation: '旧版译文',
      createdAt: 10,
      lastUsedAt: 10,
    });
    v2.close();

    expect(DB_VERSION).toBe(3);
    const db = await getDb();
    expect(db.version).toBe(3);
    expect(db.objectStoreNames.contains('cacheMeta')).toBe(true);
    expect(db.objectStoreNames.contains('pageTranslationStates')).toBe(true);
    expect(db.objectStoreNames.contains('usageRollups')).toBe(true);
    expect(db.objectStoreNames.contains('usageLogs')).toBe(true);

    expect((await db.get('words', 'w1'))?.lemma).toBe('candor');
    expect((await db.get('sentences', 's1'))?.sentence).toBe('Clarity matters.');
    expect((await db.get('reviewLogs', 'r1'))?.solved).toBe(true);
    expect((await db.get('translationCache', legacyKey))?.translation).toBe('旧版译文');

    // Legacy v2 cache entry (missing providerFingerprint) is NOT adopted under v3 lookup
    const v3Lookup = await getPageScopedCachedTranslations({
      pageUrl: 'https://example.com/article',
      provider: providerA,
      texts: ['Legacy paragraph'],
      restrictToPageKeys: false,
    });
    expect(v3Lookup.translations).toEqual({});
    expect(v3Lookup.hitKeys).toEqual([]);
  });

  it('rejects with DB_UPGRADE_BLOCKED on blocked upgrade timeout, closes late stale connection cleanly, and recovers on retry', async () => {
    await deleteDB(DB_NAME);
    const openV2 = await openDB(DB_NAME, 2, {
      upgrade(db) {
        const wordStore = db.createObjectStore('words', { keyPath: 'id' });
        wordStore.createIndex('by-lemma', 'lemma', { unique: true });
        wordStore.createIndex('by-updatedAt', 'updatedAt');
        db.createObjectStore('sentences', { keyPath: 'id' }).createIndex('by-updatedAt', 'updatedAt');
        db.createObjectStore('reviewLogs', { keyPath: 'id' }).createIndex('by-reviewedAt', 'reviewedAt');
        db.createObjectStore('translationCache', { keyPath: 'key' }).createIndex(
          'by-lastUsedAt',
          'lastUsedAt',
        );
      },
    });

    await expect(getDb({ openTimeoutMs: 50 })).rejects.toMatchObject({
      code: DB_UPGRADE_BLOCKED_CODE,
    });

    // Release old lock -> stale timed-out request must close itself cleanly without leaking
    openV2.close();
    await new Promise((r) => setTimeout(r, 20));

    const recovered = await getDb();
    expect(recovered.version).toBe(3);
    expect(recovered.objectStoreNames.contains('pageTranslationStates')).toBe(true);
  });

  it('preserves shared keys across clearPageTranslationCache and isolates forced retranslate overrides per page', async () => {
    const urlA = 'https://docs.example.com/a?utm_source=test';
    const urlB = 'https://docs.example.com/b';
    const fpA = makeProviderFingerprint(providerA);
    const keyX = makeCacheKey(fpA, 'Shared paragraph X');
    const keyY = makeCacheKey(fpA, 'Unique paragraph Y');

    const snapA1 = await getCacheEpochSnapshot(urlA);
    await commitBatchTranslationsAtomic({
      pageUrl: urlA,
      pageTitle: 'Page A',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Shared paragraph X', translation: '共享译文X-旧' },
        { sourceText: 'Unique paragraph Y', translation: '独有译文Y' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapA1.startGlobalClearVersion,
      startNextEpoch: snapA1.startNextEpoch,
      startPageEpoch: snapA1.startPageEpoch,
      now: 1000,
    });

    // Page B hits X and translates Z -> mixed-batch hitKeys association registers X & Z on B
    const lookupB = await getPageScopedCachedTranslations({
      pageUrl: urlB,
      provider: providerA,
      texts: ['Shared paragraph X', 'Unique paragraph Z'],
      restrictToPageKeys: false,
      now: 1100,
    });
    expect(lookupB.translations).toEqual({ 0: '共享译文X-旧' });
    expect(lookupB.hitKeys).toEqual([keyX]);

    const snapB = await getCacheEpochSnapshot(urlB);
    await commitBatchTranslationsAtomic({
      pageUrl: urlB,
      pageTitle: 'Page B',
      provider: providerA,
      hitKeys: lookupB.hitKeys,
      newEntries: [{ sourceText: 'Unique paragraph Z', translation: '独有译文Z' }],
      bypassCache: false,
      startGlobalClearVersion: snapB.startGlobalClearVersion,
      startNextEpoch: snapB.startNextEpoch,
      startPageEpoch: snapB.startPageEpoch,
      now: 1200,
    });

    const stateB = await getPageTranslationState(urlB, providerA);
    expect(stateB?.cachedKeys).toContain(keyX);
    expect(stateB?.cachedKeys).toContain(makeCacheKey(fpA, 'Unique paragraph Z'));

    // Clear A: deletes Y from translationCache, keeps X because B still references X
    const cleared = await clearPageTranslationCache(urlA, 1300);
    expect(cleared.clearedCount).toBe(1);
    const db = await getDb();
    expect(await db.get('translationCache', keyY)).toBeUndefined();
    expect((await db.get('translationCache', keyX))?.translation).toBe('共享译文X-旧');

    // Forced retranslation on A with bypassCache=true stores A's new X in pageOverrides without touching B's shared entry
    const snapA2 = await getCacheEpochSnapshot(urlA);
    expect(snapA2.startPageEpoch).toBe(cleared.newEpoch);
    const commitA2 = await commitBatchTranslationsAtomic({
      pageUrl: urlA,
      pageTitle: 'Page A',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Shared paragraph X', translation: 'A专属新译文X' },
        { sourceText: 'Unique paragraph Y', translation: 'A新译文Y' },
      ],
      bypassCache: true,
      startGlobalClearVersion: snapA2.startGlobalClearVersion,
      startNextEpoch: snapA2.startNextEpoch,
      startPageEpoch: snapA2.startPageEpoch,
      now: 1400,
    });
    expect(commitA2.committed).toBe(true);
    expect((await db.get('translationCache', keyX))?.translation).toBe('共享译文X-旧');

    // Reopening A returns A's new override X; reopening B returns B's old X
    const reopenA = await getPageScopedCachedTranslations({
      pageUrl: urlA,
      provider: providerA,
      texts: ['Shared paragraph X', 'Unique paragraph Y'],
      restrictToPageKeys: true,
      now: 1500,
    });
    expect(reopenA.translations).toEqual({
      0: 'A专属新译文X',
      1: 'A新译文Y',
    });

    const reopenB = await getPageScopedCachedTranslations({
      pageUrl: urlB,
      provider: providerA,
      texts: ['Shared paragraph X', 'Unique paragraph Z'],
      restrictToPageKeys: true,
      now: 1600,
    });
    expect(reopenB.translations).toEqual({
      0: '共享译文X-旧',
      1: '独有译文Z',
    });

    // Different baseUrl with identical model does NOT match A's state or adopt A's cache
    const stateWrongProvider = await getPageTranslationState(urlA, providerB);
    expect(stateWrongProvider?.matchesActiveProvider).toBe(false);
    const restoreWrongProvider = await getPageScopedCachedTranslations({
      pageUrl: urlA,
      provider: providerB,
      texts: ['Shared paragraph X'],
      restrictToPageKeys: true,
    });
    expect(restoreWrongProvider.matchesActiveProvider).toBe(false);
    expect(restoreWrongProvider.translations).toEqual({});
  });

  it('guards atomic commits against stale page clear, clearAll, and concurrent first-row create+clear', async () => {
    const url = 'https://docs.example.com/race';
    await savePageTranslationState({
      pageUrl: url,
      pageTitle: 'Race',
      mode: 'bilingual',
      provider: providerA,
      now: 100,
    });
    const snap1 = await getCacheEpochSnapshot(url);

    // Clear page while batch is in-flight
    await clearPageTranslationCache(url, 200);
    const staleCommit1 = await commitBatchTranslationsAtomic({
      pageUrl: url,
      pageTitle: 'Race',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale sentence', translation: '过期译文' }],
      bypassCache: false,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
      now: 300,
    });
    expect(staleCommit1.committed).toBe(false);
    expect(await getTranslationCacheCount()).toBe(0);

    // Concurrent first-row create + clear while initial snapshot had startPageEpoch === null
    const freshUrl = 'https://docs.example.com/fresh-race';
    const nullSnap = await getCacheEpochSnapshot(freshUrl);
    expect(nullSnap.startPageEpoch).toBeNull();

    await savePageTranslationState({
      pageUrl: freshUrl,
      pageTitle: 'Fresh',
      mode: 'bilingual',
      provider: providerA,
      now: 400,
    });
    await clearPageTranslationCache(freshUrl, 500);

    const staleNullCommit = await commitBatchTranslationsAtomic({
      pageUrl: freshUrl,
      pageTitle: 'Fresh',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Concurrent stale', translation: '并发陈旧' }],
      bypassCache: false,
      startGlobalClearVersion: nullSnap.startGlobalClearVersion,
      startNextEpoch: nullSnap.startNextEpoch,
      startPageEpoch: nullSnap.startPageEpoch,
      now: 600,
    });
    expect(staleNullCommit.committed).toBe(false);
    expect(await getTranslationCacheCount()).toBe(0);

    // clearAllTranslationCache invalidates in-flight batch via globalClearVersion
    const urlC = 'https://docs.example.com/c';
    const snapC = await getCacheEpochSnapshot(urlC);
    await clearAllTranslationCache();
    const staleAfterClearAll = await commitBatchTranslationsAtomic({
      pageUrl: urlC,
      pageTitle: 'Page C',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'After clearAll', translation: '清空后陈旧写入' }],
      bypassCache: false,
      startGlobalClearVersion: snapC.startGlobalClearVersion,
      startNextEpoch: snapC.startNextEpoch,
      startPageEpoch: snapC.startPageEpoch,
      now: 700,
    });
    expect(staleAfterClearAll.committed).toBe(false);
    expect(await getTranslationCacheCount()).toBe(0);
  });

  it('tracks liveCacheCount across LRU evictions vs pageOverrides and enforces MAX_PAGE_STATES cap', async () => {
    const p1 = 'https://docs.example.com/p1';
    const p2 = 'https://docs.example.com/p2';
    const p3 = 'https://docs.example.com/p3';

    const state1 = await savePageTranslationState({
      pageUrl: p1,
      pageTitle: 'P1',
      mode: 'chinese',
      provider: providerA,
      now: 100,
      maxPageStates: 2,
    });
    const snap1 = await getCacheEpochSnapshot(p1);
    await commitBatchTranslationsAtomic({
      pageUrl: p1,
      pageTitle: 'P1',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Alpha', translation: '阿尔法' },
        { sourceText: 'Beta', translation: '贝塔' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
      maxCacheEntries: 2,
      maxPageStates: 2,
      now: 150,
    });

    // Save mode change under same provider -> preserves cachedKeys & cacheEpoch & mode
    const state1Updated = await savePageTranslationState({
      pageUrl: p1,
      pageTitle: 'P1 Updated',
      mode: 'bilingual',
      provider: providerA,
      now: 200,
      maxPageStates: 2,
    });
    expect(state1Updated.cacheEpoch).toBe(state1.cacheEpoch);
    expect(state1Updated.cachedKeys).toHaveLength(2);

    // Save P2 & force-retranslate Alpha so P2 holds a pageOverride for Alpha
    await savePageTranslationState({
      pageUrl: p2,
      pageTitle: 'P2',
      mode: 'bilingual',
      provider: providerA,
      now: 300,
      maxPageStates: 2,
    });
    const snap2 = await getCacheEpochSnapshot(p2);
    await commitBatchTranslationsAtomic({
      pageUrl: p2,
      pageTitle: 'P2',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Alpha', translation: 'P2阿尔法覆盖' },
        { sourceText: 'Gamma', translation: '伽马' },
      ],
      bypassCache: true,
      startGlobalClearVersion: snap2.startGlobalClearVersion,
      startNextEpoch: snap2.startNextEpoch,
      startPageEpoch: snap2.startPageEpoch,
      maxCacheEntries: 2,
      maxPageStates: 2,
      now: 350,
    });

    // Because maxCacheEntries=2, translationCache only has Beta & Gamma (or Alpha evicted).
    // P2 still has Alpha via pageOverrides + Gamma in translationCache -> liveCacheCount === 2!
    const p2State = await getPageTranslationState(p2, providerA);
    expect(p2State?.liveCacheCount).toBe(2);
    expect(p2State?.hasLiveCache).toBe(true);

    // Switching provider resets cachedKeys and increments cacheEpoch
    const p2Switched = await savePageTranslationState({
      pageUrl: p2,
      pageTitle: 'P2',
      mode: 'bilingual',
      provider: providerB,
      now: 400,
      maxPageStates: 2,
    });
    expect(p2Switched.cacheEpoch).toBeGreaterThan(p2State!.cacheEpoch);
    expect(p2Switched.cachedKeys).toEqual([]);

    // Adding P3 with maxPageStates=2 evicts oldest P1 while keeping P2 & P3
    await savePageTranslationState({
      pageUrl: p3,
      pageTitle: 'P3',
      mode: 'bilingual',
      provider: providerA,
      now: 500,
      maxPageStates: 2,
    });
    expect(await getPageTranslationState(p1, providerA)).toBeNull();
    expect(await getPageTranslationState(p3, providerA)).not.toBeNull();
  });
});
