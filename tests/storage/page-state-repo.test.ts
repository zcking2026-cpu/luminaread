import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDB, deleteDB } from 'idb';
import {
  ENABLED_TRANSLATION_STYLES,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type TranslationStyle,
} from '../../src/shared/types/settings';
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
  reconcileActiveProfileMetaLocked,
  savePageTranslationState,
} from '../../src/storage/page-state-repo';
import {
  loadPublicSettings,
  resetSettingsStoreForTest,
  setTranslationStyle,
} from '../../src/storage/settings-store';
import {
  makeCacheKey,
  makeLegacyCacheKey,
  makeModernCacheKey,
} from '../../src/storage/translation-cache-repo';
import {
  commitBatchCache,
  prepareBatchTranslation,
  putProviderScopedCacheEntries,
} from '../../src/background/batch-cache';
import {
  makeProviderFingerprint,
  makeResolvedCacheProfile,
  makeTranslationCacheProfile,
} from '../../src/shared/utils/url';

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

    expect(DB_VERSION).toBe(5);
    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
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
    expect(recovered.version).toBe(DB_VERSION);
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

    // Clearing an unvisited page (no existing state row) still rejects an in-flight first-visit batch
    const unvisitedUrl = 'https://docs.example.com/unvisited-clear';
    const unvisitedSnap = await getCacheEpochSnapshot(unvisitedUrl);
    expect(unvisitedSnap.startPageEpoch).toBeNull();
    await clearPageTranslationCache(unvisitedUrl, 800);
    const staleFirstCommit = await commitBatchTranslationsAtomic({
      pageUrl: unvisitedUrl,
      pageTitle: 'Unvisited',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale first', translation: '过期首次写入' }],
      bypassCache: false,
      startGlobalClearVersion: unvisitedSnap.startGlobalClearVersion,
      startNextEpoch: unvisitedSnap.startNextEpoch,
      startPageEpoch: unvisitedSnap.startPageEpoch,
      now: 900,
    });
    expect(staleFirstCommit.committed).toBe(false);
    expect(await getTranslationCacheCount()).toBe(0);

    // A fresh batch started AFTER clearing the unvisited page promotes the marker and commits cleanly
    const postClearSnap = await getCacheEpochSnapshot(unvisitedUrl);
    const postClearCommit = await commitBatchTranslationsAtomic({
      pageUrl: unvisitedUrl,
      pageTitle: 'Unvisited Fresh',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Fresh post-clear', translation: '清空后新写入' }],
      bypassCache: false,
      startGlobalClearVersion: postClearSnap.startGlobalClearVersion,
      startNextEpoch: postClearSnap.startNextEpoch,
      startPageEpoch: postClearSnap.startPageEpoch,
      now: 950,
    });
    expect(postClearCommit.committed).toBe(true);
    expect(postClearCommit.cachedKeysCount).toBe(1);
    const promotedState = await getPageTranslationState(unvisitedUrl, providerA);
    expect(promotedState?.matchesActiveProvider).toBe(true);
    expect(promotedState?.hasLiveCache).toBe(true);

    // Even if a clear marker is evicted via LRU before the stale batch completes, the stale batch is still rejected
    const evictedUrl = 'https://docs.example.com/evicted-marker';
    const beforeEvictSnap = await getCacheEpochSnapshot(evictedUrl);
    await clearPageTranslationCache(evictedUrl, 1000, 1);
    await savePageTranslationState({
      pageUrl: 'https://docs.example.com/churn-page',
      pageTitle: 'Churn',
      mode: 'bilingual',
      provider: providerA,
      now: 1100,
      maxPageStates: 1,
    });
    const staleAfterMarkerEvict = await commitBatchTranslationsAtomic({
      pageUrl: evictedUrl,
      pageTitle: 'Evicted',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale after eviction', translation: '淘汰后过期写入' }],
      bypassCache: false,
      startGlobalClearVersion: beforeEvictSnap.startGlobalClearVersion,
      startNextEpoch: beforeEvictSnap.startNextEpoch,
      startPageEpoch: beforeEvictSnap.startPageEpoch,
      maxPageStates: 1,
      now: 1200,
    });
    expect(staleAfterMarkerEvict.committed).toBe(false);

    // A fresh batch starting after the marker eviction can still create state and commit
    const afterEvictSnap = await getCacheEpochSnapshot(evictedUrl);
    const freshAfterMarkerEvict = await commitBatchTranslationsAtomic({
      pageUrl: evictedUrl,
      pageTitle: 'Evicted Fresh',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Fresh after eviction', translation: '淘汰后新写入' }],
      bypassCache: false,
      startGlobalClearVersion: afterEvictSnap.startGlobalClearVersion,
      startNextEpoch: afterEvictSnap.startNextEpoch,
      startPageEpoch: afterEvictSnap.startPageEpoch,
      maxPageStates: 1,
      now: 1300,
    });
    expect(freshAfterMarkerEvict.committed).toBe(true);

    // F-007 & F-012: per-URL clearedEpochsByUrl isolates unrelated page eviction AND survives promoted-row LRU eviction
    const urlIsolatedA = 'https://docs.example.com/isolated-a';
    const urlIsolatedB = 'https://docs.example.com/isolated-b';
    const snapIsolatedA = await getCacheEpochSnapshot(urlIsolatedA);
    const snapIsolatedB = await getCacheEpochSnapshot(urlIsolatedB);
    // Clear B, promote B with cachedKeys, then evict B via LRU — B's pre-clear batch is STILL rejected,
    // while unrelated A's concurrent first-visit batch SUCCEEDS!
    await clearPageTranslationCache(urlIsolatedB, 1400, 1);
    const snapBPostClear = await getCacheEpochSnapshot(urlIsolatedB);
    await commitBatchTranslationsAtomic({
      pageUrl: urlIsolatedB,
      pageTitle: 'B Promoted',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Promoted B', translation: '提升B' }],
      bypassCache: false,
      startGlobalClearVersion: snapBPostClear.startGlobalClearVersion,
      startNextEpoch: snapBPostClear.startNextEpoch,
      startPageEpoch: snapBPostClear.startPageEpoch,
      maxPageStates: 1,
      now: 1450,
    });
    // Evict promoted B via a churn page
    await savePageTranslationState({
      pageUrl: 'https://docs.example.com/churn-2',
      pageTitle: 'Churn 2',
      mode: 'bilingual',
      provider: providerA,
      now: 1500,
      maxPageStates: 1,
    });
    const staleBPreClear = await commitBatchTranslationsAtomic({
      pageUrl: urlIsolatedB,
      pageTitle: 'B Stale',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale B', translation: '过期B' }],
      bypassCache: false,
      startGlobalClearVersion: snapIsolatedB.startGlobalClearVersion,
      startNextEpoch: snapIsolatedB.startNextEpoch,
      startPageEpoch: snapIsolatedB.startPageEpoch,
      maxPageStates: 1,
      now: 1550,
    });
    expect(staleBPreClear.committed).toBe(false);

    const unrelatedACommit = await commitBatchTranslationsAtomic({
      pageUrl: urlIsolatedA,
      pageTitle: 'A Unrelated',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Unrelated A', translation: '无关A' }],
      bypassCache: false,
      startGlobalClearVersion: snapIsolatedA.startGlobalClearVersion,
      startNextEpoch: snapIsolatedA.startNextEpoch,
      startPageEpoch: snapIsolatedA.startPageEpoch,
      maxPageStates: 2,
      now: 1600,
    });
    expect(unrelatedACommit.committed).toBe(true);

    // F-006: Overflowing clearedEpochsByUrl preserves evictedClearedEpochWatermark so pre-clear batch is STILL rejected
    const urlOverflowTarget = 'https://docs.example.com/overflow-target';
    const snapOverflowTarget = await getCacheEpochSnapshot(urlOverflowTarget);
    await clearPageTranslationCache(urlOverflowTarget, 1700, 1, 1);
    await clearPageTranslationCache('https://docs.example.com/overflow-evictor', 1750, 1, 1);
    const staleAfterOverflow = await commitBatchTranslationsAtomic({
      pageUrl: urlOverflowTarget,
      pageTitle: 'Overflow Target',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale overflow', translation: '溢出过期' }],
      bypassCache: false,
      startGlobalClearVersion: snapOverflowTarget.startGlobalClearVersion,
      startNextEpoch: snapOverflowTarget.startNextEpoch,
      startPageEpoch: snapOverflowTarget.startPageEpoch,
      maxPageStates: 1,
      now: 1800,
    });
    expect(staleAfterOverflow.committed).toBe(false);

    // F-012: Switching provider on an already-active page allows concurrent sibling B batches
    // to migrate & merge keys cleanly, while rejecting a delayed A batch AND rejecting B2 after clear
    const urlMigrate = 'https://docs.example.com/provider-migrate';
    await savePageTranslationState({
      pageUrl: urlMigrate,
      pageTitle: 'Migrate Page',
      mode: 'bilingual',
      provider: providerA,
      now: 1900,
    });
    const snapBeforeSwitch = await getCacheEpochSnapshot(urlMigrate);
    const snapForProviderB1 = await getCacheEpochSnapshot(urlMigrate);
    const snapForProviderB2 = await getCacheEpochSnapshot(urlMigrate);
    const snapForProviderB3 = await getCacheEpochSnapshot(urlMigrate);

    const migrateCommitB1 = await commitBatchTranslationsAtomic({
      pageUrl: urlMigrate,
      pageTitle: 'Migrate Page',
      provider: providerB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Migrated B paragraph 1', translation: 'B模型译文1' }],
      bypassCache: false,
      startGlobalClearVersion: snapForProviderB1.startGlobalClearVersion,
      startNextEpoch: snapForProviderB1.startNextEpoch,
      startPageEpoch: snapForProviderB1.startPageEpoch,
      startProviderFingerprint: snapForProviderB1.existingProviderFingerprint,
      now: 1950,
    });
    expect(migrateCommitB1.committed).toBe(true);

    // Sibling batch B2 snapshotted the same pre-migration epoch -> MUST commit and merge keys!
    const migrateCommitB2 = await commitBatchTranslationsAtomic({
      pageUrl: urlMigrate,
      pageTitle: 'Migrate Page',
      provider: providerB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Migrated B paragraph 2', translation: 'B模型译文2' }],
      bypassCache: false,
      startGlobalClearVersion: snapForProviderB2.startGlobalClearVersion,
      startNextEpoch: snapForProviderB2.startNextEpoch,
      startPageEpoch: snapForProviderB2.startPageEpoch,
      startProviderFingerprint: snapForProviderB2.existingProviderFingerprint,
      now: 1960,
    });
    expect(migrateCommitB2.committed).toBe(true);

    const migratedState = await getPageTranslationState(urlMigrate, providerB);
    expect(migratedState?.matchesActiveProvider).toBe(true);
    expect(migratedState?.hasLiveCache).toBe(true);
    expect(migratedState?.liveCacheCount).toBe(2);

    // Delayed A batch that began before B migrated must be rejected
    const delayedACommit = await commitBatchTranslationsAtomic({
      pageUrl: urlMigrate,
      pageTitle: 'Migrate Page',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale A after B migrate', translation: '陈旧A译文' }],
      bypassCache: false,
      startGlobalClearVersion: snapBeforeSwitch.startGlobalClearVersion,
      startNextEpoch: snapBeforeSwitch.startNextEpoch,
      startPageEpoch: snapBeforeSwitch.startPageEpoch,
      startProviderFingerprint: snapBeforeSwitch.existingProviderFingerprint,
      now: 2000,
    });
    expect(delayedACommit.committed).toBe(false);

    // Clearing the page drops migratedFromEpoch so any lingering sibling B3 is rejected
    await clearPageTranslationCache(urlMigrate, 2050);
    const staleB3AfterClear = await commitBatchTranslationsAtomic({
      pageUrl: urlMigrate,
      pageTitle: 'Migrate Page',
      provider: providerB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale B3 after clear', translation: '清空后B3' }],
      bypassCache: false,
      startGlobalClearVersion: snapForProviderB3.startGlobalClearVersion,
      startNextEpoch: snapForProviderB3.startNextEpoch,
      startPageEpoch: snapForProviderB3.startPageEpoch,
      startProviderFingerprint: snapForProviderB3.existingProviderFingerprint,
      now: 2100,
    });
    expect(staleB3AfterClear.committed).toBe(false);

    // Concurrent savePageTranslationState(B) migrating from A still allows an already-started B batch to commit
    const urlSaveRace = 'https://docs.example.com/save-migrate-race';
    await savePageTranslationState({
      pageUrl: urlSaveRace,
      pageTitle: 'Save Race',
      mode: 'bilingual',
      provider: providerA,
      now: 2150,
    });
    const snapSaveRaceB = await getCacheEpochSnapshot(urlSaveRace);
    await savePageTranslationState({
      pageUrl: urlSaveRace,
      pageTitle: 'Save Race',
      mode: 'bilingual',
      provider: providerB,
      now: 2160,
    });
    const commitAfterSaveMigrate = await commitBatchTranslationsAtomic({
      pageUrl: urlSaveRace,
      pageTitle: 'Save Race',
      provider: providerB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Concurrent save race B', translation: '并发保存B' }],
      bypassCache: false,
      startGlobalClearVersion: snapSaveRaceB.startGlobalClearVersion,
      startNextEpoch: snapSaveRaceB.startNextEpoch,
      startPageEpoch: snapSaveRaceB.startPageEpoch,
      startProviderFingerprint: snapSaveRaceB.existingProviderFingerprint,
      now: 2170,
    });
    expect(commitAfterSaveMigrate.committed).toBe(true);

    // F-017: After global cache clear, two concurrent first-visit batches (both snapshotting null startPageEpoch)
    // BOTH commit and merge their cachedKeys cleanly when no intervening page/global clear occurs
    await clearAllTranslationCache();
    const urlConcurrentFirst = 'https://docs.example.com/concurrent-first-visit';
    const firstSnap1 = await getCacheEpochSnapshot(urlConcurrentFirst);
    const firstSnap2 = await getCacheEpochSnapshot(urlConcurrentFirst);
    expect(firstSnap1.startPageEpoch).toBeNull();
    expect(firstSnap2.startPageEpoch).toBeNull();

    const firstCommit1 = await commitBatchTranslationsAtomic({
      pageUrl: urlConcurrentFirst,
      pageTitle: 'Concurrent First',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'First sibling paragraph 1', translation: '首次并发1' }],
      bypassCache: false,
      startGlobalClearVersion: firstSnap1.startGlobalClearVersion,
      startNextEpoch: firstSnap1.startNextEpoch,
      startPageEpoch: firstSnap1.startPageEpoch,
      now: 2200,
    });
    expect(firstCommit1.committed).toBe(true);

    const firstCommit2 = await commitBatchTranslationsAtomic({
      pageUrl: urlConcurrentFirst,
      pageTitle: 'Concurrent First',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'First sibling paragraph 2', translation: '首次并发2' }],
      bypassCache: false,
      startGlobalClearVersion: firstSnap2.startGlobalClearVersion,
      startNextEpoch: firstSnap2.startNextEpoch,
      startPageEpoch: firstSnap2.startPageEpoch,
      now: 2210,
    });
    expect(firstCommit2.committed).toBe(true);

    const concurrentFirstState = await getPageTranslationState(urlConcurrentFirst, providerA);
    expect(concurrentFirstState?.liveCacheCount).toBe(2);
    expect(concurrentFirstState?.cachedKeys).toHaveLength(2);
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

  it('prevents cache profile collision across openai-compatible, anthropic, and gemini providers (F-002)', () => {
    for (const type of ['openai-compatible', 'anthropic', 'gemini'] as const) {
      const base = { type, baseUrl: 'https://api.example.com/v1', model: 'model-a' };
      const sneaky = {
        type,
        baseUrl: 'https://api.example.com/v1',
        model: 'model-a|style:concise',
      };
      const conciseProfile = makeTranslationCacheProfile(base, 'concise');
      const standardSneakyProfile = makeTranslationCacheProfile(sneaky, 'standard');

      expect(conciseProfile).toBe(`style:concise|${makeProviderFingerprint(base)}`);
      expect(standardSneakyProfile).toBe(makeProviderFingerprint(sneaky));
      expect(conciseProfile).not.toBe(standardSneakyProfile);
      // Standard profile keeps bare makeProviderFingerprint for lossless DB v3 upgrade
      expect(makeTranslationCacheProfile(base, 'standard')).toBe(makeProviderFingerprint(base));
    }
  });

  it('hydrates pre-feature DB v3 rows (cached entries + overrides without styleBuckets/markupFormat) consistently in both readers (F-001, F-008)', async () => {
    const db = await getDb();
    const pageUrl = 'https://legacy.example.com/article';
    const fpA = makeProviderFingerprint(providerA);
    const keyCached = makeCacheKey(fpA, 'Legacy cached paragraph');
    const keyOverride = makeCacheKey(fpA, 'Legacy overridden paragraph');

    await db.put('translationCache', {
      key: keyCached,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Legacy cached paragraph',
      translation: '旧缓存包含 [[hl]]原样保留[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy Page',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [keyCached, keyOverride],
      pageOverrides: { [keyOverride]: '旧覆盖包含 [[hl]]覆盖字面量[[/hl]]' },
      updatedAt: 100,
    });

    const snapshot = await getPageTranslationState(pageUrl, {
      ...providerA,
      translationStyle: 'standard',
    });
    expect(snapshot?.matchesActiveProvider).toBe(true);
    expect(snapshot?.hasLiveCache).toBe(true);
    expect(snapshot?.liveCacheCount).toBe(2);

    const lookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...providerA, translationStyle: 'standard' },
      texts: ['Legacy cached paragraph', 'Legacy overridden paragraph'],
      restrictToPageKeys: true,
    });
    expect(lookup.matchesActiveProvider).toBe(true);
    expect(lookup.translations).toEqual({
      0: '旧缓存包含 [[hl]]原样保留[[/hl]]',
      1: '旧覆盖包含 [[hl]]覆盖字面量[[/hl]]',
    });
    // Legacy entries & overrides carry undefined markupFormat so literal [[hl]] is preserved verbatim
    expect(lookup.markupFormats[0]).toBeUndefined();
    expect(lookup.markupFormats[1]).toBeUndefined();

    // Concise reader does not falsely adopt standard legacy entries
    const conciseSnap = await getPageTranslationState(pageUrl, {
      ...providerA,
      translationStyle: 'concise',
    });
    expect(conciseSnap?.hasLiveCache).toBe(false);
    expect(conciseSnap?.liveCacheCount).toBe(0);
  });

  it('retains per-style overrides and shared-key references across standard <-> concise, enforces LRU residency, and scopes clears + real provider migrations (F-002, F-005, F-016)', async () => {
    const urlA = 'https://docs.example.com/style-a';
    const urlB = 'https://docs.example.com/style-b';
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const conciseProvider = { ...providerA, translationStyle: 'concise' as const };

    // 1. Page A writes standard shared + unique
    const snapA1 = await getCacheEpochSnapshot(urlA, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: urlA,
      pageTitle: 'A',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Shared S', translation: '标准共享S' },
        { sourceText: 'Only A', translation: '标准仅A' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapA1.startGlobalClearVersion,
      startNextEpoch: snapA1.startNextEpoch,
      startPageEpoch: snapA1.startPageEpoch,
      startStyleEpoch: snapA1.startStyleEpoch,
      now: 100,
    });

    // 2. Page B hits Shared S and creates a page-local standard override + unique standard entry
    const snapB1 = await getCacheEpochSnapshot(urlB, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: urlB,
      pageTitle: 'B',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Shared S', translation: 'B专属标准覆盖S' },
        { sourceText: 'Only B', translation: '标准仅B' },
      ],
      bypassCache: true,
      startGlobalClearVersion: snapB1.startGlobalClearVersion,
      startNextEpoch: snapB1.startNextEpoch,
      startPageEpoch: snapB1.startPageEpoch,
      startStyleEpoch: snapB1.startStyleEpoch,
      now: 200,
    });

    // 3. Page B switches to concise and commits concise entries (must NOT drop standard override or references!)
    const snapBConcise = await getCacheEpochSnapshot(urlB, 'concise');
    await commitBatchTranslationsAtomic({
      pageUrl: urlB,
      pageTitle: 'B',
      provider: conciseProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Shared S', translation: '精简版S' }],
      bypassCache: false,
      startGlobalClearVersion: snapBConcise.startGlobalClearVersion,
      startNextEpoch: snapBConcise.startNextEpoch,
      startPageEpoch: snapBConcise.startPageEpoch,
      startStyleEpoch: snapBConcise.startStyleEpoch,
      now: 300,
    });

    // 4. While Page B is on concise, Page A clears its standard cache -> Shared S MUST survive because B's inactive standard bucket references it!
    await clearPageTranslationCache(urlA, {
      now: 350,
      targetBaseProviderFp: makeProviderFingerprint(providerA),
      translationStyle: 'standard',
    });
    const db = await getDb();
    const sharedStdKey = makeCacheKey(makeProviderFingerprint(providerA), 'Shared S');
    expect((await db.get('translationCache', sharedStdKey))?.translation).toBe('标准共享S');

    // 5. Page B clears concise ONLY -> standard bucket & override remain 100% intact!
    await clearPageTranslationCache(urlB, {
      now: 400,
      targetBaseProviderFp: makeProviderFingerprint(providerA),
      translationStyle: 'concise',
    });
    const bStdAfter = await getPageScopedCachedTranslations({
      pageUrl: urlB,
      provider: stdProvider,
      texts: ['Shared S', 'Only B'],
      restrictToPageKeys: true,
      now: 410,
    });
    expect(bStdAfter.translations).toEqual({
      0: 'B专属标准覆盖S',
      1: '标准仅B',
    });
    expect(bStdAfter.markupFormats[0]).toBe('v1-hl');

    // 6. Capacity pressure (maxCacheEntries: 2, F-016): writing 2 concise entries evicts inactive standard translationCache entries,
    //    while Page B's pageOverride still survives and liveCacheCount accurately reflects only surviving entries + overrides.
    const snapBCap = await getCacheEpochSnapshot(urlB, 'concise');
    await commitBatchTranslationsAtomic({
      pageUrl: urlB,
      pageTitle: 'B',
      provider: conciseProvider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Cap C1', translation: '精简C1' },
        { sourceText: 'Cap C2', translation: '精简C2' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapBCap.startGlobalClearVersion,
      startNextEpoch: snapBCap.startNextEpoch,
      startPageEpoch: snapBCap.startPageEpoch,
      startStyleEpoch: snapBCap.startStyleEpoch,
      maxCacheEntries: 2,
      now: 500,
    });
    const bStdUnderCap = await getPageTranslationState(urlB, stdProvider);
    // 'Only B' was evicted from translationCache by LRU, while 'Shared S' pageOverride survives -> liveCacheCount === 1
    expect(bStdUnderCap?.liveCacheCount).toBe(1);
    const bStdLookupUnderCap = await getPageScopedCachedTranslations({
      pageUrl: urlB,
      provider: stdProvider,
      texts: ['Shared S', 'Only B'],
      restrictToPageKeys: true,
    });
    expect(bStdLookupUnderCap.translations).toEqual({ 0: 'B专属标准覆盖S' });

    // 7. Clearing an absent concise bucket on urlA fences a pre-clear concise batch without disturbing standard
    const snapAConciseStale = await getCacheEpochSnapshot(urlA, 'concise');
    await clearPageTranslationCache(urlA, {
      now: 550,
      targetBaseProviderFp: makeProviderFingerprint(providerA),
      translationStyle: 'concise',
    });
    const staleConciseCommit = await commitBatchTranslationsAtomic({
      pageUrl: urlA,
      pageTitle: 'A',
      provider: conciseProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale Concise', translation: '过期精简' }],
      bypassCache: false,
      startGlobalClearVersion: snapAConciseStale.startGlobalClearVersion,
      startNextEpoch: snapAConciseStale.startNextEpoch,
      startPageEpoch: snapAConciseStale.startPageEpoch,
      startStyleEpoch: snapAConciseStale.startStyleEpoch,
      now: 560,
    });
    expect(staleConciseCommit.committed).toBe(false);

    // 8. Real provider switch (Provider A -> Provider B) resets styleBuckets in BOTH savePageTranslationState and commitBatchTranslationsAtomic
    const migratedBySave = await savePageTranslationState({
      pageUrl: urlB,
      pageTitle: 'B',
      mode: 'bilingual',
      provider: providerB,
      now: 600,
    });
    expect(migratedBySave.styleBuckets).toEqual({});
    expect(migratedBySave.cachedKeys).toEqual([]);
    expect(migratedBySave.pageOverrides).toEqual({});
  });

  it('restores pre-feature DB v3 multi-line global entries and pageOverrides without letting new single-line writes leak into multi-line lookups (F-001)', async () => {
    const computeIndependentLegacyKey = (scope: string, rawText: string): string => {
      const normScope = scope.trim();
      const legacyNorm = rawText.replace(/\s+/g, ' ').trim();
      let h1 = 0x811c9dc5;
      const input1 = `${normScope}\0${legacyNorm}`;
      for (let i = 0; i < input1.length; i++) {
        h1 ^= input1.charCodeAt(i);
        h1 = Math.imul(h1, 0x01000193);
      }
      let h2 = 5381;
      const input2 = `${legacyNorm}\0${normScope}`;
      for (let i = 0; i < input2.length; i++) {
        h2 = (Math.imul(h2, 33) ^ input2.charCodeAt(i)) >>> 0;
      }
      return `${normScope}:${legacyNorm.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    };

    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const fpB = makeProviderFingerprint(providerB);
    const pageUrl = 'https://legacy-multiline.example.com/post';
    const otherPageUrl = 'https://legacy-multiline.example.com/other';

    const globalMulti = 'Legacy global\nsecond line';
    const overrideMulti = 'Legacy override\nsecond line';
    const unreferencedMulti = 'Unreferenced global\nsecond line';
    const badProviderMulti = 'Wrong provider\nsecond line';
    const badSourceMulti = 'Wrong source\nsecond line';

    const keyGlobal = computeIndependentLegacyKey(fpA, globalMulti);
    const keyOverride = computeIndependentLegacyKey(fpA, overrideMulti);
    const keyUnreferenced = computeIndependentLegacyKey(fpA, unreferencedMulti);
    const keyBadProvider = computeIndependentLegacyKey(fpA, badProviderMulti);
    const keyBadSource = computeIndependentLegacyKey(fpA, badSourceMulti);

    // Seed pre-feature global entries (no markupFormat)
    await db.put('translationCache', {
      key: keyGlobal,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Legacy global second line',
      translation: '旧全局多行 [[hl]]legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    // Also seed a global entry under keyOverride to assert pageOverrides takes precedence
    await db.put('translationCache', {
      key: keyOverride,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Legacy override second line',
      translation: '不应返回的全局旧译文',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyUnreferenced,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Unreferenced global second line',
      translation: '未绑定此页的多行 [[hl]]legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyBadProvider,
      model: providerA.model,
      providerFingerprint: fpB,
      sourceText: 'Wrong provider second line',
      translation: '错误Provider',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyBadSource,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Completely different source text',
      translation: '错误原文',
      createdAt: 100,
      lastUsedAt: 100,
    });

    // Seed pre-feature pageTranslationStates row (no styleBuckets, no overrideMarkupFormats)
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy Multi-Line',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [keyGlobal, keyOverride, keyBadProvider, keyBadSource],
      pageOverrides: {
        [keyOverride]: '旧覆盖多行 [[hl]]legacy[[/hl]]',
      },
      updatedAt: 100,
    });

    // 1. restrictToPageKeys: true hits page's global + override (with override precedence),
    //    rejects unreferenced global key, and rejects mismatched provider/source.
    const restrictedLookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...providerA, translationStyle: 'standard' },
      texts: [globalMulti, overrideMulti, unreferencedMulti, badProviderMulti, badSourceMulti],
      restrictToPageKeys: true,
      now: 200,
    });
    expect(restrictedLookup.translations).toEqual({
      0: '旧全局多行 [[hl]]legacy[[/hl]]',
      1: '旧覆盖多行 [[hl]]legacy[[/hl]]',
    });
    expect(restrictedLookup.markupFormats[0]).toBeUndefined();
    expect(restrictedLookup.markupFormats[1]).toBeUndefined();
    expect(restrictedLookup.hitKeys).toEqual([keyGlobal, keyOverride]);
    expect((await db.get('translationCache', keyGlobal))?.markupFormat).toBeUndefined();
    expect((await db.get('translationCache', keyGlobal))?.lastUsedAt).toBe(200);

    // 2. restrictToPageKeys: false also hits unreferenced global legacy entry on another page
    const unrestrictedLookup = await getPageScopedCachedTranslations({
      pageUrl: otherPageUrl,
      provider: { ...providerA, translationStyle: 'standard' },
      texts: [globalMulti, unreferencedMulti, badProviderMulti, badSourceMulti],
      restrictToPageKeys: false,
      now: 250,
    });
    expect(unrestrictedLookup.translations).toEqual({
      0: '旧全局多行 [[hl]]legacy[[/hl]]',
      1: '未绑定此页的多行 [[hl]]legacy[[/hl]]',
    });
    expect(unrestrictedLookup.markupFormats[0]).toBeUndefined();
    expect(unrestrictedLookup.markupFormats[1]).toBeUndefined();

    // 3. concise style NEVER hits the standard legacy fallback
    const conciseLookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...providerA, translationStyle: 'concise' },
      texts: [globalMulti, overrideMulti, unreferencedMulti],
      restrictToPageKeys: false,
      now: 260,
    });
    expect(conciseLookup.translations).toEqual({});
    expect(conciseLookup.hitCount).toBe(0);

    // 4. Newly committed single-line entry AND single-line pageOverride (markupFormat: 'v1-hl')
    //    MUST NOT satisfy a distinct multi-line lookup through the legacy fallback.
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const singleUrl1 = 'https://new-single.example.com/p1';
    const singleUrl2 = 'https://new-single.example.com/p2';

    const snapS1 = await getCacheEpochSnapshot(singleUrl1, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: singleUrl1,
      pageTitle: 'Single 1',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Line A Line B', translation: '新单行全局译文' },
        { sourceText: 'Shared C D', translation: '共享单行译文' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapS1.startGlobalClearVersion,
      startNextEpoch: snapS1.startNextEpoch,
      startPageEpoch: snapS1.startPageEpoch,
      startStyleEpoch: snapS1.startStyleEpoch,
      now: 300,
    });

    // Force-retranslate 'Shared C D' on singleUrl2 so it creates a new single-line pageOverride ('v1-hl')
    const snapS2 = await getCacheEpochSnapshot(singleUrl2, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: singleUrl2,
      pageTitle: 'Single 2',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Shared C D', translation: '新单行覆盖译文' }],
      bypassCache: true,
      startGlobalClearVersion: snapS2.startGlobalClearVersion,
      startNextEpoch: snapS2.startNextEpoch,
      startPageEpoch: snapS2.startPageEpoch,
      startStyleEpoch: snapS2.startStyleEpoch,
      now: 400,
    });
    const sharedCdKey = makeCacheKey(fpA, 'Shared C D');
    const single2State = await db.get('pageTranslationStates', singleUrl2);
    expect(single2State?.styleBuckets?.standard?.pageOverrides?.[sharedCdKey]).toBe(
      '新单行覆盖译文',
    );
    expect(single2State?.styleBuckets?.standard?.overrideMarkupFormats?.[sharedCdKey]).toBe(
      'v1-hl',
    );

    // Even if a pre-feature global entry (markupFormat: undefined) sits underneath a page's new
    // single-line override (markupFormat: 'v1-hl'), multi-line lookup MUST skip the ineligible
    // modern override and fall through to the surviving global legacy record underneath.
    const hybridSingleUrl = 'https://new-single.example.com/hybrid';
    const legacySharedKey = computeIndependentLegacyKey(fpA, 'Shared Legacy\nSingle');
    await db.put('translationCache', {
      key: legacySharedKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'Shared Legacy Single',
      translation: '底层旧全局译文',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: otherPageUrl,
      pageTitle: 'Other Holder',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [legacySharedKey],
      pageOverrides: {},
      updatedAt: 100,
    });
    const snapHybrid = await getCacheEpochSnapshot(hybridSingleUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: hybridSingleUrl,
      pageTitle: 'Hybrid',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Shared Legacy Single', translation: '页面单行新覆盖' }],
      bypassCache: true,
      startGlobalClearVersion: snapHybrid.startGlobalClearVersion,
      startNextEpoch: snapHybrid.startNextEpoch,
      startPageEpoch: snapHybrid.startPageEpoch,
      startStyleEpoch: snapHybrid.startStyleEpoch,
      now: 450,
    });
    const hybridFalseMulti = await getPageScopedCachedTranslations({
      pageUrl: hybridSingleUrl,
      provider: stdProvider,
      texts: ['Shared Legacy\nSingle'],
      restrictToPageKeys: false,
    });
    expect(hybridFalseMulti.translations).toEqual({ 0: '底层旧全局译文' });
    expect(hybridFalseMulti.markupFormats[0]).toBeUndefined();

    // Multi-line lookups on singleUrl2 (both restricted and unrestricted) must cleanly MISS
    const falseMultiLookupRestricted = await getPageScopedCachedTranslations({
      pageUrl: singleUrl2,
      provider: stdProvider,
      texts: ['Line A\nLine B', 'Shared C\nD'],
      restrictToPageKeys: true,
    });
    expect(falseMultiLookupRestricted.translations).toEqual({});

    const falseMultiLookupUnrestricted = await getPageScopedCachedTranslations({
      pageUrl: singleUrl2,
      provider: stdProvider,
      texts: ['Line A\nLine B', 'Shared C\nD'],
      restrictToPageKeys: false,
    });
    expect(falseMultiLookupUnrestricted.translations).toEqual({});

    // Exact single-line lookups still hit with 'v1-hl'
    const exactSingleLookup = await getPageScopedCachedTranslations({
      pageUrl: singleUrl2,
      provider: stdProvider,
      texts: ['Line A Line B', 'Shared C D'],
      restrictToPageKeys: false,
    });
    expect(exactSingleLookup.translations).toEqual({
      0: '新单行全局译文',
      1: '新单行覆盖译文',
    });
    expect(exactSingleLookup.markupFormats[0]).toBe('v1-hl');
    expect(exactSingleLookup.markupFormats[1]).toBe('v1-hl');

    // 5. When legacyTexts[i] is supplied (e.g. HTML <br> paragraph), it is the SOLE legacy candidate:
    //    never falls back to the space-collapsed key even when distinct entries/overrides exist under both.
    const pairUrl = 'https://legacy-br-pair.example.com/article';
    const spaceKey = computeIndependentLegacyKey(fpA, 'One. Two.');
    const brKey = computeIndependentLegacyKey(fpA, 'One.Two.');
    const spaceOnlyKey = computeIndependentLegacyKey(fpA, 'Three. Four.');

    await db.put('translationCache', {
      key: spaceKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'One. Two.',
      translation: '空格键译文',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: brKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: 'One.Two.',
      translation: '精确BR键译文',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: pairUrl,
      pageTitle: 'Pair Test',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [spaceKey, brKey, spaceOnlyKey],
      pageOverrides: {
        [spaceOnlyKey]: '仅有空格覆盖译文',
      },
      updatedAt: 100,
    });

    const soleCandidateLookup = await getPageScopedCachedTranslations({
      pageUrl: pairUrl,
      provider: stdProvider,
      texts: ['One. Two.', 'One.\nTwo.', 'Three.\nFour.'],
      legacyTexts: [undefined, 'One.Two.', 'Three.Four.'],
      restrictToPageKeys: true,
      now: 500,
    });
    expect(soleCandidateLookup.translations).toEqual({
      0: '空格键译文',
      1: '精确BR键译文',
    });
    expect(soleCandidateLookup.translations[2]).toBeUndefined();
    expect(soleCandidateLookup.markupFormats[0]).toBeUndefined();
    expect(soleCandidateLookup.markupFormats[1]).toBeUndefined();
  });

  it('skips ineligible modern pageOverride at legacy fallback key and restores surviving global legacy record (F-001)', async () => {
    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const holderUrl = 'https://f001-holder.example.com/doc';
    const targetUrl = 'https://f001-target.example.com/doc';

    const boldedLegacySource = '**Important** warning about firewall configuration.';
    const unboldedModernSource = 'Important warning about firewall configuration.';
    const legacyFallbackKey = makeCacheKey(fpA, boldedLegacySource);

    // Seed surviving pre-feature global legacy record (markupFormat: undefined) at fallback key
    await db.put('translationCache', {
      key: legacyFallbackKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: boldedLegacySource,
      translation: '全局旧版加粗译文 [[hl]]legacy-bold[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: holderUrl,
      pageTitle: 'Holder',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [legacyFallbackKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    // Target page gets a modern ('v1-hl') pageOverride at the exact legacyFallbackKey
    // (as well as legacyFallbackKey in its cachedKeys)
    const snap = await getCacheEpochSnapshot(targetUrl, 'standard');
    const commit = await commitBatchTranslationsAtomic({
      pageUrl: targetUrl,
      pageTitle: 'Target F001',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: boldedLegacySource,
          translation: '页面现代覆盖译文 [[hl]]modern-override[[/hl]]',
        },
      ],
      bypassCache: true,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
      startStyleEpoch: snap.startStyleEpoch,
      now: 200,
    });
    expect(commit.committed).toBe(true);

    const targetState = await db.get('pageTranslationStates', targetUrl);
    expect(targetState?.styleBuckets?.standard?.pageOverrides?.[legacyFallbackKey]).toBe(
      '页面现代覆盖译文 [[hl]]modern-override[[/hl]]',
    );
    expect(targetState?.styleBuckets?.standard?.overrideMarkupFormats?.[legacyFallbackKey]).toBe(
      'v1-hl',
    );
    expect(targetState?.styleBuckets?.standard?.cachedKeys).toContain(legacyFallbackKey);

    // Bold-and-break lookup MUST skip the ineligible modern override at legacyFallbackKey
    // and restore the surviving global legacy record (markupFormat: undefined) in BOTH modes
    for (const restrictToPageKeys of [false, true]) {
      const lookup = await getPageScopedCachedTranslations({
        pageUrl: targetUrl,
        provider: stdProvider,
        texts: [unboldedModernSource],
        legacyTexts: [boldedLegacySource],
        restrictToPageKeys,
        now: 300,
      });
      expect(lookup.translations).toEqual({
        0: '全局旧版加粗译文 [[hl]]legacy-bold[[/hl]]',
      });
      expect(lookup.markupFormats[0]).toBeUndefined();
      expect(lookup.hitCount).toBe(1);
    }
  });

  it('fences pre-clear provider B batches against style-scoped clear during direct and concurrent A->B migrations (F-002)', async () => {
    const fpA = makeProviderFingerprint(providerA);
    const fpB = makeProviderFingerprint(providerB);
    const conciseB = { ...providerB, translationStyle: 'concise' as const };
    const stdB = { ...providerB, translationStyle: 'standard' as const };

    // Case 1: Direct migration (row remains owned by A while B batch is in flight and B clears concise)
    const directUrl = 'https://docs.example.com/f002-direct-migrate';
    await savePageTranslationState({
      pageUrl: directUrl,
      pageTitle: 'Direct F002',
      mode: 'bilingual',
      provider: providerA,
      now: 100,
    });

    const preClearDirectSnap = await getCacheEpochSnapshot(directUrl, 'concise');
    expect(preClearDirectSnap.startPageEpoch).toBeGreaterThan(0);
    expect(preClearDirectSnap.startStyleEpoch).toBeNull();
    expect(preClearDirectSnap.existingProviderFingerprint).toBe(fpA);

    const directClearRes = await clearPageTranslationCache(directUrl, {
      now: 200,
      targetBaseProviderFp: fpB,
      translationStyle: 'concise',
    });
    expect(directClearRes.newEpoch).toBeGreaterThan(preClearDirectSnap.startNextEpoch);

    // Paused pre-clear B batch attempts direct A->B migration -> MUST be rejected!
    const staleDirectCommit = await commitBatchTranslationsAtomic({
      pageUrl: directUrl,
      pageTitle: 'Direct F002',
      provider: conciseB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale direct migrate B', translation: '过期直接迁移B' }],
      bypassCache: false,
      startGlobalClearVersion: preClearDirectSnap.startGlobalClearVersion,
      startNextEpoch: preClearDirectSnap.startNextEpoch,
      startPageEpoch: preClearDirectSnap.startPageEpoch,
      startStyleEpoch: preClearDirectSnap.startStyleEpoch,
      startProviderFingerprint: preClearDirectSnap.existingProviderFingerprint,
      now: 300,
    });
    expect(staleDirectCommit).toEqual({ committed: false, cachedKeysCount: 0 });
    expect(await getTranslationCacheCount()).toBe(0);
    const stateStillA = await getPageTranslationState(directUrl, providerA);
    expect(stateStillA?.matchesActiveProvider).toBe(true);
    expect(stateStillA?.providerFingerprint).toBe(fpA);

    // Fresh post-clear Provider B batch commits cleanly
    const postClearDirectSnap = await getCacheEpochSnapshot(directUrl, 'concise');
    const freshDirectCommit = await commitBatchTranslationsAtomic({
      pageUrl: directUrl,
      pageTitle: 'Direct F002',
      provider: conciseB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Fresh direct migrate B', translation: '新直接迁移B' }],
      bypassCache: false,
      startGlobalClearVersion: postClearDirectSnap.startGlobalClearVersion,
      startNextEpoch: postClearDirectSnap.startNextEpoch,
      startPageEpoch: postClearDirectSnap.startPageEpoch,
      startStyleEpoch: postClearDirectSnap.startStyleEpoch,
      startProviderFingerprint: postClearDirectSnap.existingProviderFingerprint,
      now: 400,
    });
    expect(freshDirectCommit).toEqual({ committed: true, cachedKeysCount: 1 });
    const migratedDirectLookup = await getPageScopedCachedTranslations({
      pageUrl: directUrl,
      provider: conciseB,
      texts: ['Fresh direct migrate B', 'Stale direct migrate B'],
      restrictToPageKeys: true,
    });
    expect(migratedDirectLookup.translations).toEqual({ 0: '新直接迁移B' });

    // Case 2: Concurrent migration (B snapshots while A owns row -> B clears -> savePageTranslationState migrates A->B -> paused B batch arrives)
    const concurrentUrl = 'https://docs.example.com/f002-concurrent-migrate';
    await savePageTranslationState({
      pageUrl: concurrentUrl,
      pageTitle: 'Concurrent F002',
      mode: 'bilingual',
      provider: providerA,
      now: 500,
    });

    const preClearConcSnap = await getCacheEpochSnapshot(concurrentUrl, 'concise');
    expect(preClearConcSnap.startStyleEpoch).toBeNull();
    expect(preClearConcSnap.existingProviderFingerprint).toBe(fpA);

    await clearPageTranslationCache(concurrentUrl, {
      now: 600,
      targetBaseProviderFp: fpB,
      translationStyle: 'concise',
    });

    // Another flow migrates pageState A -> B (sets migratedFromEpoch = A.cacheEpoch)
    await savePageTranslationState({
      pageUrl: concurrentUrl,
      pageTitle: 'Concurrent F002',
      mode: 'bilingual',
      provider: providerB,
      now: 650,
    });

    // Paused pre-clear B batch hits epochMatchesConcurrentMigration -> MUST still be rejected!
    const staleConcurrentCommit = await commitBatchTranslationsAtomic({
      pageUrl: concurrentUrl,
      pageTitle: 'Concurrent F002',
      provider: conciseB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale concurrent migrate B', translation: '过期并发迁移B' }],
      bypassCache: false,
      startGlobalClearVersion: preClearConcSnap.startGlobalClearVersion,
      startNextEpoch: preClearConcSnap.startNextEpoch,
      startPageEpoch: preClearConcSnap.startPageEpoch,
      startStyleEpoch: preClearConcSnap.startStyleEpoch,
      startProviderFingerprint: preClearConcSnap.existingProviderFingerprint,
      now: 700,
    });
    expect(staleConcurrentCommit).toEqual({ committed: false, cachedKeysCount: 0 });
    const postStaleLookup = await getPageScopedCachedTranslations({
      pageUrl: concurrentUrl,
      provider: conciseB,
      texts: ['Stale concurrent migrate B'],
      restrictToPageKeys: false,
    });
    expect(postStaleLookup.translations).toEqual({});

    // Fresh post-clear B batch commits cleanly
    const postClearConcSnap = await getCacheEpochSnapshot(concurrentUrl, 'concise');
    const freshConcurrentCommit = await commitBatchTranslationsAtomic({
      pageUrl: concurrentUrl,
      pageTitle: 'Concurrent F002',
      provider: conciseB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Fresh concurrent migrate B', translation: '新并发迁移B' }],
      bypassCache: false,
      startGlobalClearVersion: postClearConcSnap.startGlobalClearVersion,
      startNextEpoch: postClearConcSnap.startNextEpoch,
      startPageEpoch: postClearConcSnap.startPageEpoch,
      startStyleEpoch: postClearConcSnap.startStyleEpoch,
      startProviderFingerprint: postClearConcSnap.existingProviderFingerprint,
      now: 800,
    });
    expect(freshConcurrentCommit).toEqual({ committed: true, cachedKeysCount: 1 });

    // Case 3: Standard-style concurrent sibling B batches passing startStyleEpoch (no clear) BOTH commit cleanly,
    //         while a pre-clear standard B batch is rejected after a standard-scoped clear.
    const stdRaceUrl = 'https://docs.example.com/f002-std-sibling-race';
    await savePageTranslationState({
      pageUrl: stdRaceUrl,
      pageTitle: 'Std Race',
      mode: 'bilingual',
      provider: providerA,
      now: 900,
    });
    const stdSnap1 = await getCacheEpochSnapshot(stdRaceUrl, 'standard');
    const stdSnap2 = await getCacheEpochSnapshot(stdRaceUrl, 'standard');
    expect(stdSnap1.startStyleEpoch).toBe(stdSnap1.startPageEpoch);

    const stdCommit1 = await commitBatchTranslationsAtomic({
      pageUrl: stdRaceUrl,
      pageTitle: 'Std Race',
      provider: stdB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Std sibling 1', translation: '标准并发1' }],
      bypassCache: false,
      startGlobalClearVersion: stdSnap1.startGlobalClearVersion,
      startNextEpoch: stdSnap1.startNextEpoch,
      startPageEpoch: stdSnap1.startPageEpoch,
      startStyleEpoch: stdSnap1.startStyleEpoch,
      startProviderFingerprint: stdSnap1.existingProviderFingerprint,
      now: 950,
    });
    expect(stdCommit1.committed).toBe(true);

    const stdCommit2 = await commitBatchTranslationsAtomic({
      pageUrl: stdRaceUrl,
      pageTitle: 'Std Race',
      provider: stdB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Std sibling 2', translation: '标准并发2' }],
      bypassCache: false,
      startGlobalClearVersion: stdSnap2.startGlobalClearVersion,
      startNextEpoch: stdSnap2.startNextEpoch,
      startPageEpoch: stdSnap2.startPageEpoch,
      startStyleEpoch: stdSnap2.startStyleEpoch,
      startProviderFingerprint: stdSnap2.existingProviderFingerprint,
      now: 960,
    });
    expect(stdCommit2.committed).toBe(true);
    const mergedStdState = await getPageTranslationState(stdRaceUrl, stdB);
    expect(mergedStdState?.liveCacheCount).toBe(2);

    // Case 4: Standard-style pre-clear B batch (with startStyleEpoch === A.cacheEpoch) is ALSO fenced
    //         by a standard-scoped clear during both direct and concurrent A->B migrations.
    const stdClearDirectUrl = 'https://docs.example.com/f002-std-clear-direct';
    await savePageTranslationState({
      pageUrl: stdClearDirectUrl,
      pageTitle: 'Std Clear Direct',
      mode: 'bilingual',
      provider: providerA,
      now: 1000,
    });
    const preClearStdSnap = await getCacheEpochSnapshot(stdClearDirectUrl, 'standard');
    await clearPageTranslationCache(stdClearDirectUrl, {
      now: 1050,
      targetBaseProviderFp: fpB,
      translationStyle: 'standard',
    });
    const staleStdDirect = await commitBatchTranslationsAtomic({
      pageUrl: stdClearDirectUrl,
      pageTitle: 'Std Clear Direct',
      provider: stdB,
      hitKeys: [],
      newEntries: [{ sourceText: 'Stale std direct', translation: '过期标准直接' }],
      bypassCache: false,
      startGlobalClearVersion: preClearStdSnap.startGlobalClearVersion,
      startNextEpoch: preClearStdSnap.startNextEpoch,
      startPageEpoch: preClearStdSnap.startPageEpoch,
      startStyleEpoch: preClearStdSnap.startStyleEpoch,
      startProviderFingerprint: preClearStdSnap.existingProviderFingerprint,
      now: 1100,
    });
    expect(staleStdDirect).toEqual({ committed: false, cachedKeysCount: 0 });
  });

  it('resolves exact bold-and-break legacy identity over competing unbolded entries/overrides and misses cleanly when absent (F-001)', async () => {
    const computeIndependentLegacyKey = (scope: string, rawText: string): string => {
      const normScope = scope.trim();
      const legacyNorm = rawText.replace(/\s+/g, ' ').trim();
      let h1 = 0x811c9dc5;
      const input1 = `${normScope}\0${legacyNorm}`;
      for (let i = 0; i < input1.length; i++) {
        h1 ^= input1.charCodeAt(i);
        h1 = Math.imul(h1, 0x01000193);
      }
      let h2 = 5381;
      const input2 = `${legacyNorm}\0${normScope}`;
      for (let i = 0; i < input2.length; i++) {
        h2 = (Math.imul(h2, 33) ^ input2.charCodeAt(i)) >>> 0;
      }
      return `${normScope}:${legacyNorm.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    };

    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const unboldedSource = 'Important warning about firewall configuration.';
    const boldedLegacySource = '**Important** warning about firewall configuration.';
    const unboldedKey = computeIndependentLegacyKey(fpA, unboldedSource);
    const boldedKey = computeIndependentLegacyKey(fpA, boldedLegacySource);

    // 1. Both unbolded and bolded global legacy entries exist -> must select bolded legacy entry (not unbolded)
    const globalPageUrl = 'https://f001-global.example.com/article';
    await db.put('translationCache', {
      key: unboldedKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: unboldedSource,
      translation: '全局无加粗旧译文 [[hl]]plain[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: boldedKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: boldedLegacySource,
      translation: '全局加粗旧译文 [[hl]]bold[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: globalPageUrl,
      pageTitle: 'F-001 Global',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [unboldedKey, boldedKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    for (const restrictToPageKeys of [true, false]) {
      const globalLookup = await getPageScopedCachedTranslations({
        pageUrl: globalPageUrl,
        provider: stdProvider,
        texts: [unboldedSource],
        legacyTexts: [boldedLegacySource],
        restrictToPageKeys,
        now: 200,
      });
      expect(globalLookup.translations).toEqual({ 0: '全局加粗旧译文 [[hl]]bold[[/hl]]' });
      expect(globalLookup.markupFormats[0]).toBeUndefined();
      expect(globalLookup.hitKeys).toEqual([boldedKey]);
    }

    // 2. Both unbolded and bolded legacy pageOverrides exist -> must select bolded override (not unbolded)
    const overridePageUrl = 'https://f001-override.example.com/article';
    await db.put('pageTranslationStates', {
      pageUrl: overridePageUrl,
      pageTitle: 'F-001 Override',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [unboldedKey, boldedKey],
      pageOverrides: {
        [unboldedKey]: '覆盖无加粗旧译文 [[hl]]plain-ov[[/hl]]',
        [boldedKey]: '覆盖加粗旧译文 [[hl]]bold-ov[[/hl]]',
      },
      updatedAt: 100,
    });

    for (const restrictToPageKeys of [true, false]) {
      const overrideLookup = await getPageScopedCachedTranslations({
        pageUrl: overridePageUrl,
        provider: stdProvider,
        texts: [unboldedSource],
        legacyTexts: [boldedLegacySource],
        restrictToPageKeys,
        now: 250,
      });
      expect(overrideLookup.translations).toEqual({ 0: '覆盖加粗旧译文 [[hl]]bold-ov[[/hl]]' });
      expect(overrideLookup.markupFormats[0]).toBeUndefined();
      expect(overrideLookup.hitKeys).toEqual([boldedKey]);
    }

    // 3. Bolded legacy key ABSENT while unbolded legacy entry AND unbolded legacy pageOverride exist -> cleanly MISSES
    await db.delete('translationCache', boldedKey);
    const unboldedOnlyOverrideUrl = 'https://f001-unbolded-override.example.com/article';
    await db.put('pageTranslationStates', {
      pageUrl: unboldedOnlyOverrideUrl,
      pageTitle: 'F-001 Unbolded Only Override',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [unboldedKey],
      pageOverrides: {
        [unboldedKey]: '仅无加粗覆盖译文 [[hl]]plain-only[[/hl]]',
      },
      updatedAt: 100,
    });

    for (const url of [globalPageUrl, unboldedOnlyOverrideUrl]) {
      for (const restrictToPageKeys of [true, false]) {
        const missLookup = await getPageScopedCachedTranslations({
          pageUrl: url,
          provider: stdProvider,
          texts: [unboldedSource],
          legacyTexts: [boldedLegacySource],
          restrictToPageKeys,
          now: 300,
        });
        expect(missLookup.translations).toEqual({});
        expect(missLookup.hitKeys).toEqual([]);
        expect(missLookup.hitCount).toBe(0);
      }
    }

    // Meanwhile, querying the original unbolded paragraph still hits its own legacy record/override
    const plainGlobalHit = await getPageScopedCachedTranslations({
      pageUrl: globalPageUrl,
      provider: stdProvider,
      texts: [unboldedSource],
      restrictToPageKeys: true,
    });
    expect(plainGlobalHit.translations).toEqual({ 0: '全局无加粗旧译文 [[hl]]plain[[/hl]]' });
    expect(plainGlobalHit.markupFormats[0]).toBeUndefined();

    const plainOverrideHit = await getPageScopedCachedTranslations({
      pageUrl: unboldedOnlyOverrideUrl,
      provider: stdProvider,
      texts: [unboldedSource],
      restrictToPageKeys: true,
    });
    expect(plainOverrideHit.translations).toEqual({ 0: '仅无加粗覆盖译文 [[hl]]plain-only[[/hl]]' });
    expect(plainOverrideHit.markupFormats[0]).toBeUndefined();
  });

  it('isolates live-miss and fallback writes for bold-and-break paragraphs without overwriting surviving pre-feature rows (F-006)', async () => {
    const computeIndependentLegacyKey = (scope: string, rawText: string): string => {
      const normScope = scope.trim();
      const legacyNorm = rawText.replace(/\s+/g, ' ').trim();
      let h1 = 0x811c9dc5;
      const input1 = `${normScope}\0${legacyNorm}`;
      for (let i = 0; i < input1.length; i++) {
        h1 ^= input1.charCodeAt(i);
        h1 = Math.imul(h1, 0x01000193);
      }
      let h2 = 5381;
      const input2 = `${legacyNorm}\0${normScope}`;
      for (let i = 0; i < input2.length; i++) {
        h2 = (Math.imul(h2, 33) ^ input2.charCodeAt(i)) >>> 0;
      }
      return `${normScope}:${legacyNorm.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    };

    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const pageA = 'https://f006-page-a.example.com/doc';
    const pageB = 'https://f006-page-b.example.com/doc';

    const unboldedSource = 'Important warning about firewall configuration.';
    const boldedLegacySource = '**Important** warning about firewall configuration.';
    const stdKey = computeIndependentLegacyKey(fpA, unboldedSource);

    // 1. Page A references pre-feature DB v3 row at unbolded stdKey (markupFormat: undefined)
    await db.put('translationCache', {
      key: stdKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: unboldedSource,
      translation: '旧无加粗译文 [[hl]]old-unbolded[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl: pageA,
      pageTitle: 'Page A Legacy',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [stdKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    // 2. Page B looks up bold-and-break paragraph -> misses -> commits live translation (bypassCache: false)
    const missLookup = await getPageScopedCachedTranslations({
      pageUrl: pageB,
      provider: stdProvider,
      texts: [unboldedSource],
      legacyTexts: [boldedLegacySource],
      restrictToPageKeys: false,
      now: 200,
    });
    expect(missLookup.translations).toEqual({});

    const snapB = await getCacheEpochSnapshot(pageB, 'standard');
    const commitB = await commitBatchTranslationsAtomic({
      pageUrl: pageB,
      pageTitle: 'Page B Modern',
      provider: stdProvider,
      hitKeys: missLookup.hitKeys,
      newEntries: [
        {
          sourceText: unboldedSource,
          translation: '加粗换行新译文 [[hl]]重点[[/hl]]',
          legacyText: boldedLegacySource,
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapB.startGlobalClearVersion,
      startNextEpoch: snapB.startNextEpoch,
      startPageEpoch: snapB.startPageEpoch,
      startStyleEpoch: snapB.startStyleEpoch,
      now: 300,
    });
    expect(commitB.committed).toBe(true);

    // Page B hits its new modern translation with 'v1-hl' in both restricted and unrestricted modes
    for (const restrictToPageKeys of [true, false]) {
      const lookupB = await getPageScopedCachedTranslations({
        pageUrl: pageB,
        provider: stdProvider,
        texts: [unboldedSource],
        legacyTexts: [boldedLegacySource],
        restrictToPageKeys,
        now: 400,
      });
      expect(lookupB.translations).toEqual({ 0: '加粗换行新译文 [[hl]]重点[[/hl]]' });
      expect(lookupB.markupFormats[0]).toBe('v1-hl');
    }

    // Page A's surviving pre-feature row at stdKey is completely untouched
    const rawStdEntry = await db.get('translationCache', stdKey);
    expect(rawStdEntry?.translation).toBe('旧无加粗译文 [[hl]]old-unbolded[[/hl]]');
    expect(rawStdEntry?.markupFormat).toBeUndefined();

    for (const restrictToPageKeys of [true, false]) {
      const lookupA = await getPageScopedCachedTranslations({
        pageUrl: pageA,
        provider: stdProvider,
        texts: [unboldedSource],
        restrictToPageKeys,
        now: 450,
      });
      expect(lookupA.translations).toEqual({ 0: '旧无加粗译文 [[hl]]old-unbolded[[/hl]]' });
      expect(lookupA.markupFormats[0]).toBeUndefined();
    }

    // 2b. Page C hits Page B's modernKey; then Page B runs bypassCache: true (with legacyText) ->
    //     isolates override at modernKey without mutating Page C's modern entry or Page A's legacy stdKey
    const pageC = 'https://f006-page-c.example.com/doc';
    const hitByC = await getPageScopedCachedTranslations({
      pageUrl: pageC,
      provider: stdProvider,
      texts: [unboldedSource],
      legacyTexts: [boldedLegacySource],
      restrictToPageKeys: false,
      now: 460,
    });
    expect(hitByC.translations).toEqual({ 0: '加粗换行新译文 [[hl]]重点[[/hl]]' });
    const snapC = await getCacheEpochSnapshot(pageC, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: pageC,
      pageTitle: 'Page C Modern',
      provider: stdProvider,
      hitKeys: hitByC.hitKeys,
      newEntries: [],
      bypassCache: false,
      startGlobalClearVersion: snapC.startGlobalClearVersion,
      startNextEpoch: snapC.startNextEpoch,
      startPageEpoch: snapC.startPageEpoch,
      startStyleEpoch: snapC.startStyleEpoch,
      now: 470,
    });

    const snapBForced = await getCacheEpochSnapshot(pageB, 'standard');
    const forcedB = await commitBatchTranslationsAtomic({
      pageUrl: pageB,
      pageTitle: 'Page B Modern',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: unboldedSource,
          translation: 'Page B 强制重译加粗段落 [[hl]]新重点[[/hl]]',
          legacyText: boldedLegacySource,
        },
      ],
      bypassCache: true,
      startGlobalClearVersion: snapBForced.startGlobalClearVersion,
      startNextEpoch: snapBForced.startNextEpoch,
      startPageEpoch: snapBForced.startPageEpoch,
      startStyleEpoch: snapBForced.startStyleEpoch,
      now: 480,
    });
    expect(forcedB.committed).toBe(true);

    const reopenBForced = await getPageScopedCachedTranslations({
      pageUrl: pageB,
      provider: stdProvider,
      texts: [unboldedSource],
      legacyTexts: [boldedLegacySource],
      restrictToPageKeys: true,
      now: 490,
    });
    expect(reopenBForced.translations).toEqual({
      0: 'Page B 强制重译加粗段落 [[hl]]新重点[[/hl]]',
    });
    expect(reopenBForced.markupFormats[0]).toBe('v1-hl');

    const reopenC = await getPageScopedCachedTranslations({
      pageUrl: pageC,
      provider: stdProvider,
      texts: [unboldedSource],
      legacyTexts: [boldedLegacySource],
      restrictToPageKeys: true,
      now: 495,
    });
    expect(reopenC.translations).toEqual({ 0: '加粗换行新译文 [[hl]]重点[[/hl]]' });
    expect(reopenC.markupFormats[0]).toBe('v1-hl');

    expect((await db.get('translationCache', stdKey))?.translation).toBe(
      '旧无加粗译文 [[hl]]old-unbolded[[/hl]]',
    );
    expect((await db.get('translationCache', stdKey))?.markupFormat).toBeUndefined();

    // 3. Fallback writer putProviderScopedCacheEntries also protects surviving legacy rows
    const fallbackUnbolded = 'Standalone unbolded warning.';
    const fallbackBoldedLegacy = '**Standalone** unbolded warning.';
    const fallbackStdKey = computeIndependentLegacyKey(fpA, fallbackUnbolded);
    await db.put('translationCache', {
      key: fallbackStdKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: fallbackUnbolded,
      translation: '独立旧版译文 [[hl]]fallback-legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });

    const meta = await db.get('cacheMeta', 'singleton');
    const wroteFallback = await putProviderScopedCacheEntries(
      stdProvider,
      [
        {
          sourceText: fallbackUnbolded,
          translation: '独立加粗新译文 [[hl]]fallback-modern[[/hl]]',
          legacyText: fallbackBoldedLegacy,
        },
      ],
      meta?.globalClearVersion ?? 0,
      500,
      {
        startProfileGeneration: meta?.activeProfileGeneration,
        markupFormat: 'v1-hl',
      },
    );
    expect(wroteFallback).toBe(true);

    const untouchedFallbackStd = await db.get('translationCache', fallbackStdKey);
    expect(untouchedFallbackStd?.translation).toBe('独立旧版译文 [[hl]]fallback-legacy[[/hl]]');
    expect(untouchedFallbackStd?.markupFormat).toBeUndefined();

    const fallbackModernLookup = await getPageScopedCachedTranslations({
      pageUrl: 'https://f006-other.example.com/doc',
      provider: stdProvider,
      texts: [fallbackUnbolded],
      legacyTexts: [fallbackBoldedLegacy],
      restrictToPageKeys: false,
    });
    expect(fallbackModernLookup.translations).toEqual({
      0: '独立加粗新译文 [[hl]]fallback-modern[[/hl]]',
    });
    expect(fallbackModernLookup.markupFormats[0]).toBe('v1-hl');

    const fallbackLegacyLookup = await getPageScopedCachedTranslations({
      pageUrl: 'https://f006-other.example.com/doc',
      provider: stdProvider,
      texts: [fallbackUnbolded],
      restrictToPageKeys: false,
    });
    expect(fallbackLegacyLookup.translations).toEqual({
      0: '独立旧版译文 [[hl]]fallback-legacy[[/hl]]',
    });
    expect(fallbackLegacyLookup.markupFormats[0]).toBeUndefined();
  });

  it('derives bypassCache write keys deterministically regardless of batch item order (F-006)', async () => {
    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const source = 'Important warning about firewall configuration.';
    const legacyBolded = '**Important** warning about firewall configuration.';
    const stdKey = makeCacheKey(fpA, source);
    const modernKey = makeModernCacheKey(fpA, source);
    expect(modernKey).not.toBe(stdKey);

    // Order 1: bold-and-break item first, ordinary unbolded item second
    const pageOrder1 = 'https://f006-order1.example.com/doc';
    const snap1 = await getCacheEpochSnapshot(pageOrder1, 'standard');
    const commit1 = await commitBatchTranslationsAtomic({
      pageUrl: pageOrder1,
      pageTitle: 'Order 1',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: source,
          legacyText: legacyBolded,
          translation: '加粗强制译文',
        },
        {
          sourceText: source,
          translation: '无加粗强制译文',
        },
      ],
      bypassCache: true,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
      startStyleEpoch: snap1.startStyleEpoch,
      now: 100,
    });
    expect(commit1.committed).toBe(true);
    expect((await db.get('translationCache', modernKey))?.translation).toBe('加粗强制译文');
    expect((await db.get('translationCache', stdKey))?.translation).toBe('无加粗强制译文');

    for (const restrictToPageKeys of [true, false]) {
      const boldLookup1 = await getPageScopedCachedTranslations({
        pageUrl: pageOrder1,
        provider: stdProvider,
        texts: [source],
        legacyTexts: [legacyBolded],
        restrictToPageKeys,
        now: 150,
      });
      expect(boldLookup1.translations).toEqual({ 0: '加粗强制译文' });
      expect(boldLookup1.markupFormats[0]).toBe('v1-hl');

      const plainLookup1 = await getPageScopedCachedTranslations({
        pageUrl: pageOrder1,
        provider: stdProvider,
        texts: [source],
        restrictToPageKeys,
        now: 160,
      });
      expect(plainLookup1.translations).toEqual({ 0: '无加粗强制译文' });
      expect(plainLookup1.markupFormats[0]).toBe('v1-hl');
    }

    // Order 2 (reversed): ordinary unbolded item first, bold-and-break item second
    // Both on a second page (exercising pageOverrides isolation) and on a clean DB (exercising translationCache)
    const pageOrder2Override = 'https://f006-order2-override.example.com/doc';
    const snap2Override = await getCacheEpochSnapshot(pageOrder2Override, 'standard');
    const commit2Override = await commitBatchTranslationsAtomic({
      pageUrl: pageOrder2Override,
      pageTitle: 'Order 2 Override',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: source,
          translation: '无加粗强制译文2',
        },
        {
          sourceText: source,
          legacyText: legacyBolded,
          translation: '加粗强制译文2',
        },
      ],
      bypassCache: true,
      startGlobalClearVersion: snap2Override.startGlobalClearVersion,
      startNextEpoch: snap2Override.startNextEpoch,
      startPageEpoch: snap2Override.startPageEpoch,
      startStyleEpoch: snap2Override.startStyleEpoch,
      now: 200,
    });
    expect(commit2Override.committed).toBe(true);

    const state2Override = await db.get('pageTranslationStates', pageOrder2Override);
    expect(state2Override?.styleBuckets?.standard?.pageOverrides?.[modernKey]).toBe('加粗强制译文2');
    expect(state2Override?.styleBuckets?.standard?.pageOverrides?.[stdKey]).toBe('无加粗强制译文2');

    for (const restrictToPageKeys of [true, false]) {
      const boldLookup2 = await getPageScopedCachedTranslations({
        pageUrl: pageOrder2Override,
        provider: stdProvider,
        texts: [source],
        legacyTexts: [legacyBolded],
        restrictToPageKeys,
        now: 250,
      });
      expect(boldLookup2.translations).toEqual({ 0: '加粗强制译文2' });
      expect(boldLookup2.markupFormats[0]).toBe('v1-hl');

      const plainLookup2 = await getPageScopedCachedTranslations({
        pageUrl: pageOrder2Override,
        provider: stdProvider,
        texts: [source],
        restrictToPageKeys,
        now: 260,
      });
      expect(plainLookup2.translations).toEqual({ 0: '无加粗强制译文2' });
      expect(plainLookup2.markupFormats[0]).toBe('v1-hl');
    }

    await clearAllTranslationCache();
    const pageOrder2Global = 'https://f006-order2-global.example.com/doc';
    const snap2Global = await getCacheEpochSnapshot(pageOrder2Global, 'standard');
    const commit2Global = await commitBatchTranslationsAtomic({
      pageUrl: pageOrder2Global,
      pageTitle: 'Order 2 Global',
      provider: stdProvider,
      hitKeys: [],
      newEntries: [
        {
          sourceText: source,
          translation: '无加粗强制译文2',
        },
        {
          sourceText: source,
          legacyText: legacyBolded,
          translation: '加粗强制译文2',
        },
      ],
      bypassCache: true,
      startGlobalClearVersion: snap2Global.startGlobalClearVersion,
      startNextEpoch: snap2Global.startNextEpoch,
      startPageEpoch: snap2Global.startPageEpoch,
      startStyleEpoch: snap2Global.startStyleEpoch,
      now: 300,
    });
    expect(commit2Global.committed).toBe(true);
    expect((await db.get('translationCache', modernKey))?.translation).toBe('加粗强制译文2');
    expect((await db.get('translationCache', stdKey))?.translation).toBe('无加粗强制译文2');

    for (const restrictToPageKeys of [true, false]) {
      const boldLookup2Global = await getPageScopedCachedTranslations({
        pageUrl: pageOrder2Global,
        provider: stdProvider,
        texts: [source],
        legacyTexts: [legacyBolded],
        restrictToPageKeys,
        now: 350,
      });
      expect(boldLookup2Global.translations).toEqual({ 0: '加粗强制译文2' });
      expect(boldLookup2Global.markupFormats[0]).toBe('v1-hl');

      const plainLookup2Global = await getPageScopedCachedTranslations({
        pageUrl: pageOrder2Global,
        provider: stdProvider,
        texts: [source],
        restrictToPageKeys,
        now: 360,
      });
      expect(plainLookup2Global.translations).toEqual({ 0: '无加粗强制译文2' });
      expect(plainLookup2Global.markupFormats[0]).toBe('v1-hl');
    }
  });

  it('prevents an ordinary paragraph modern v1-hl entry at stdKey from shadowing a distinct paragraph exact legacy entry (F-007)', async () => {
    const db = await getDb();
    const fpA = makeProviderFingerprint(providerA);
    const stdProvider = { ...providerA, translationStyle: 'standard' as const };
    const source = 'Important warning about firewall configuration.';
    const legacyBolded = '**Important** warning about firewall configuration.';
    const stdKey = makeCacheKey(fpA, source);
    const legacyKey = makeLegacyCacheKey(fpA, legacyBolded);

    // Competing modern ('v1-hl') row written at stdKey for the ordinary unbolded paragraph
    await db.put('translationCache', {
      key: stdKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: source,
      translation: '普通段落新版译文 [[hl]]普通[[/hl]]',
      markupFormat: 'v1-hl',
      createdAt: 200,
      lastUsedAt: 200,
    });
    // Surviving pre-feature legacy row for the distinct bold-and-break paragraph
    await db.put('translationCache', {
      key: legacyKey,
      model: providerA.model,
      providerFingerprint: fpA,
      sourceText: legacyBolded,
      translation: '加粗旧版译文 [[hl]]legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });

    const pageUrl = 'https://f007-cold-lookup.example.com/article';
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'F-007 Cold Lookup',
      mode: 'bilingual',
      providerFingerprint: fpA,
      model: providerA.model,
      cacheEpoch: 1,
      cachedKeys: [stdKey, legacyKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    for (const restrictToPageKeys of [true, false]) {
      const boldLookup = await getPageScopedCachedTranslations({
        pageUrl,
        provider: stdProvider,
        texts: [source],
        legacyTexts: [legacyBolded],
        restrictToPageKeys,
        now: 300,
      });
      expect(boldLookup.translations).toEqual({ 0: '加粗旧版译文 [[hl]]legacy[[/hl]]' });
      expect(boldLookup.markupFormats[0]).toBeUndefined();
      expect(boldLookup.hitKeys).toEqual([legacyKey]);

      const plainLookup = await getPageScopedCachedTranslations({
        pageUrl,
        provider: stdProvider,
        texts: [source],
        restrictToPageKeys,
        now: 310,
      });
      expect(plainLookup.translations).toEqual({ 0: '普通段落新版译文 [[hl]]普通[[/hl]]' });
      expect(plainLookup.markupFormats[0]).toBe('v1-hl');
      expect(plainLookup.hitKeys).toEqual([stdKey]);
    }
  });

  it('stores mixed-identity entries in resolved key without polluting concise key, restores per-slot identities, and fences/cleans on clear (F-007, INV-4, INV-5)', async () => {
    const db = await getDb();
    const fastProvider = {
      type: 'openai-compatible' as const,
      baseUrl: 'https://fast-endpoint.example/v1',
      model: 'fast-mini',
    };
    const primaryProvider = {
      type: 'openai-compatible' as const,
      baseUrl: 'https://primary-endpoint.example/v1',
      model: 'primary-flagship',
    };
    const fastConcise = { ...fastProvider, translationStyle: 'concise' as const };
    const fastFp = makeProviderFingerprint(fastProvider);
    const primaryFp = makeProviderFingerprint(primaryProvider);
    const fastConciseProfile = makeTranslationCacheProfile(fastProvider, 'concise');
    const primaryStandardProfile = makeResolvedCacheProfile({
      effectiveStyle: 'standard',
      providerFingerprint: primaryFp,
      glossarySig: '',
    });

    const pageUrl = 'https://docs.example.com/mixed-identity';
    const otherPageUrl = 'https://docs.example.com/mixed-identity-other';

    const textConcise = 'Short concise paragraph.';
    const textEscalated = 'Complex paragraph escalated after concise fallback.';

    const requestedConciseKey0 = makeCacheKey(fastConciseProfile, textConcise);
    const pollutedConciseKey1 = makeCacheKey(fastConciseProfile, textEscalated);
    const resolvedPrimaryStdKey1 = makeCacheKey(primaryStandardProfile, textEscalated);

    const snap1 = await getCacheEpochSnapshot(pageUrl, 'concise');
    const commit1 = await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Mixed Identity Page',
      provider: fastConcise,
      hitKeys: [],
      newEntries: [
        { sourceText: textConcise, translation: '简短精简译文。' },
        {
          sourceText: textEscalated,
          translation: '复杂段落回退升级后的标准主模型译文。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: primaryFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
      startStyleEpoch: snap1.startStyleEpoch,
      now: 100,
    });
    expect(commit1.committed).toBe(true);
    expect(commit1.cachedKeysCount).toBe(2);

    // 1. Item 1 is stored under primary+standard's cache key (NOT polluting fast+concise key!)
    expect(await db.get('translationCache', pollutedConciseKey1)).toBeUndefined();
    const storedUniform0 = await db.get('translationCache', requestedConciseKey0);
    expect(storedUniform0?.translation).toBe('简短精简译文。');
    expect(storedUniform0?.effectiveStyle).toBe('concise');
    expect(storedUniform0?.baseProviderFingerprint).toBe(fastFp);
    expect(storedUniform0?.glossarySig).toBe('');

    const storedEscalated1 = await db.get('translationCache', resolvedPrimaryStdKey1);
    expect(storedEscalated1?.translation).toBe('复杂段落回退升级后的标准主模型译文。');
    expect(storedEscalated1?.providerFingerprint).toBe(primaryStandardProfile);
    expect(storedEscalated1?.effectiveStyle).toBe('standard');
    expect(storedEscalated1?.baseProviderFingerprint).toBe(primaryFp);
    expect(storedEscalated1?.glossarySig).toBe('');
    expect(storedEscalated1?.model).toBe(primaryProvider.model);

    // Page state snapshot counts BOTH uniform and mixed-identity live cache entries
    const stateSnap = await getPageTranslationState(pageUrl, fastConcise);
    expect(stateSnap?.hasLiveCache).toBe(true);
    expect(stateSnap?.liveCacheCount).toBe(2);

    // 2. restrictToPageKeys: true on concise restores BOTH item 0 and item 1 with accurate per-slot identities
    const restored = await getPageScopedCachedTranslations({
      pageUrl,
      provider: fastConcise,
      texts: [textConcise, textEscalated],
      restrictToPageKeys: true,
      now: 200,
    });
    expect(restored.matchesActiveProvider).toBe(true);
    expect(restored.hitCount).toBe(2);
    expect(restored.translations).toEqual({
      0: '简短精简译文。',
      1: '复杂段落回退升级后的标准主模型译文。',
    });
    expect(restored.markupFormats).toEqual({
      0: 'v1-hl',
      1: 'v1-hl',
    });
    expect(restored.legacyFlags).toEqual({
      0: false,
      1: false,
    });
    expect(restored.effectiveStyles).toEqual({
      0: 'concise',
      1: 'standard',
    });
    expect(restored.resolvedIdentities).toEqual({
      0: {
        effectiveStyle: 'concise',
        providerFingerprint: fastFp,
        glossarySig: '',
      },
      1: {
        effectiveStyle: 'standard',
        providerFingerprint: primaryFp,
        glossarySig: '',
      },
    });
    expect(restored.hitKeys).toEqual([requestedConciseKey0, resolvedPrimaryStdKey1]);

    // 3. Another page referencing the same mixed-identity key preserves it when page 1 clears,
    //    and once unreferenced, clearing concise cleans up the mixed-identity key and fences delayed pre-clear commits (INV-4)
    const snapOther = await getCacheEpochSnapshot(otherPageUrl, 'concise');
    await commitBatchTranslationsAtomic({
      pageUrl: otherPageUrl,
      pageTitle: 'Other Mixed Page',
      provider: fastConcise,
      hitKeys: [],
      newEntries: [
        {
          sourceText: textEscalated,
          translation: '复杂段落回退升级后的标准主模型译文。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: primaryFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: snapOther.startGlobalClearVersion,
      startNextEpoch: snapOther.startNextEpoch,
      startPageEpoch: snapOther.startPageEpoch,
      startStyleEpoch: snapOther.startStyleEpoch,
      now: 250,
    });

    const preClearSnap = await getCacheEpochSnapshot(pageUrl, 'concise');
    const clear1 = await clearPageTranslationCache(pageUrl, {
      now: 300,
      targetBaseProviderFp: fastFp,
      translationStyle: 'concise',
    });
    // requestedConciseKey0 was unique to pageUrl -> deleted; resolvedPrimaryStdKey1 still referenced by otherPageUrl -> preserved!
    expect(clear1.clearedCount).toBe(1);
    expect(await db.get('translationCache', requestedConciseKey0)).toBeUndefined();
    expect((await db.get('translationCache', resolvedPrimaryStdKey1))?.translation).toBe(
      '复杂段落回退升级后的标准主模型译文。',
    );

    // Delayed pre-clear commit captured before clear1 MUST be rejected (INV-4)
    const staleMixedCommit = await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Mixed Identity Page',
      provider: fastConcise,
      hitKeys: [],
      newEntries: [
        {
          sourceText: textEscalated,
          translation: '过期延迟写入。',
          resolvedIdentity: {
            effectiveStyle: 'standard',
            providerFingerprint: primaryFp,
            glossarySig: '',
          },
        },
      ],
      bypassCache: false,
      startGlobalClearVersion: preClearSnap.startGlobalClearVersion,
      startNextEpoch: preClearSnap.startNextEpoch,
      startPageEpoch: preClearSnap.startPageEpoch,
      startStyleEpoch: preClearSnap.startStyleEpoch,
      now: 350,
    });
    expect(staleMixedCommit).toEqual({ committed: false, cachedKeysCount: 0 });
    expect((await db.get('translationCache', resolvedPrimaryStdKey1))?.translation).toBe(
      '复杂段落回退升级后的标准主模型译文。',
    );

    // Now clear otherPageUrl (now unreferenced by any page) -> deletes the mixed-identity key from translationCache!
    const clearOther = await clearPageTranslationCache(otherPageUrl, {
      now: 400,
      targetBaseProviderFp: fastFp,
      translationStyle: 'concise',
    });
    expect(clearOther.clearedCount).toBe(1);
    expect(await db.get('translationCache', resolvedPrimaryStdKey1)).toBeUndefined();

    // Verify batch-cache wrappers (putProviderScopedCacheEntries + prepareBatchTranslation + commitBatchCache)
    // preserve resolvedIdentity and forward effectiveStyles / legacyFlags / resolvedIdentities cleanly.
    const glossaryId = {
      effectiveStyle: 'standard' as const,
      providerFingerprint: primaryFp,
      glossarySig: 'gloss-abc',
    };
    const glossaryProfile = makeResolvedCacheProfile(glossaryId);
    const glossaryText = 'Term-aware paragraph.';
    const glossaryKey = makeCacheKey(glossaryProfile, glossaryText);
    const meta = await db.get('cacheMeta', 'singleton');
    const wroteUnattributed = await putProviderScopedCacheEntries(
      fastConcise,
      [
        {
          sourceText: glossaryText,
          translation: '术语感知译文。',
          resolvedIdentity: glossaryId,
        },
      ],
      meta?.globalClearVersion ?? 0,
      500,
      { startProfileGeneration: meta?.activeProfileGeneration },
    );
    expect(wroteUnattributed).toBe(true);
    expect((await db.get('translationCache', glossaryKey))?.providerFingerprint).toBe(glossaryProfile);
    expect((await db.get('translationCache', glossaryKey))?.glossarySig).toBe('gloss-abc');

    const prepEmpty = await prepareBatchTranslation({
      texts: [textConcise],
      pageUrl: 'https://docs.example.com/prep-bypass',
      provider: { ...fastProvider, id: 'fast', name: 'Fast', apiKey: '', stripOriginHeader: false },
      translationStyle: 'concise',
      bypassCache: true,
    });
    expect(prepEmpty?.effectiveStyles).toEqual({});
    expect(prepEmpty?.legacyFlags).toEqual({});
    expect(prepEmpty?.resolvedIdentities).toEqual({});
    expect(commitBatchCache).toBeTypeOf('function');
  });

  it('Batch 1.4 / 2.3 (F-006): isolates cache profiles, independent styleBuckets, scoped clears, and profile reconciliation across all 5 styles (standard, concise, faithful, plain, professional)', async () => {
    // 1. Collision-free cache profiles across all 5 enabled styles and all 3 provider types
    for (const type of ['openai-compatible', 'anthropic', 'gemini'] as const) {
      const base = { type, baseUrl: 'https://api.example.com/v1', model: 'model-a' };
      const baseFp = makeProviderFingerprint(base);
      const profiles = ENABLED_TRANSLATION_STYLES.map((style) =>
        makeTranslationCacheProfile(base, style),
      );
      expect(new Set(profiles).size).toBe(6);
      expect(makeTranslationCacheProfile(base, 'standard')).toBe(baseFp);
      expect(makeTranslationCacheProfile(base, 'concise')).toBe(`style:concise|${baseFp}`);
      expect(makeTranslationCacheProfile(base, 'faithful')).toBe(`style:faithful|${baseFp}`);
      expect(makeTranslationCacheProfile(base, 'plain')).toBe(`style:plain|${baseFp}`);
      expect(makeTranslationCacheProfile(base, 'professional')).toBe(`style:professional|${baseFp}`);
      expect(makeTranslationCacheProfile(base, 'learning')).toBe(`style:learning|${baseFp}`);

      for (const nonStd of ['concise', 'faithful', 'plain', 'professional', 'learning'] as const) {
        const sneaky = {
          type,
          baseUrl: 'https://api.example.com/v1',
          model: `model-a|style:${nonStd}`,
        };
        expect(makeTranslationCacheProfile(base, nonStd)).not.toBe(
          makeTranslationCacheProfile(sneaky, 'standard'),
        );
      }
    }

    // 2. Commit all 5 styles independently on the same page and verify zero cross-style leakage
    const db = await getDb();
    const pageUrl = 'https://docs.example.com/four-styles';
    const otherPageUrl = 'https://docs.example.com/four-styles-other';
    const fpA = makeProviderFingerprint(providerA);
    const sharedText = 'The scheduler retries transient failures up to 3 times unless aborted.';
    const uniqueFaithfulText = 'Only idempotent mutations may be replayed on timeout.';

    const expectedByStyle: Record<TranslationStyle, string> = {
      standard: '标准版：调度器会在未中止的情况下对瞬时故障最多重试 3 次。',
      concise: '精简版：没中止时，临时出错最多重试 3 次。',
      faithful: '忠实严谨版：除非被中止，否则调度器对瞬时故障最多重试 3 次。',
      plain: '通俗易懂版：只要没有手动取消，系统遇到临时出错时会自动重新尝试，最多试 3 次。',
      professional: '专业领域版：调度器会在未中止的情况下对瞬时故障最多重试 3 次。',
      learning: '语言学习版：调度器会在未中止的情况下对瞬时故障最多重试 3 次〔注：transient = 瞬时的〕。',
    };

    let ts = 100;
    for (const style of ENABLED_TRANSLATION_STYLES) {
      const snap = await getCacheEpochSnapshot(pageUrl, style);
      const entries =
        style === 'faithful'
          ? [
              { sourceText: sharedText, translation: expectedByStyle[style] },
              { sourceText: uniqueFaithfulText, translation: '忠实严谨版：仅幂等变更可在超时后重放。' },
            ]
          : [{ sourceText: sharedText, translation: expectedByStyle[style] }];
      const res = await commitBatchTranslationsAtomic({
        pageUrl,
        pageTitle: 'Four Styles Doc',
        provider: { ...providerA, translationStyle: style },
        hitKeys: [],
        newEntries: entries,
        bypassCache: false,
        startGlobalClearVersion: snap.startGlobalClearVersion,
        startNextEpoch: snap.startNextEpoch,
        startPageEpoch: snap.startPageEpoch,
        startStyleEpoch: snap.startStyleEpoch,
        now: ts,
      });
      expect(res.committed).toBe(true);
      ts += 50;
    }

    // Stored row must retain ALL 4 independent styleBuckets (hydrateStyleBuckets never drops faithful/plain)
    const storedRow = await db.get('pageTranslationStates', pageUrl);
    for (const style of ENABLED_TRANSLATION_STYLES) {
      expect(storedRow?.styleBuckets?.[style]?.cachedKeys.length).toBeGreaterThan(0);
    }

    // Each style reader hits ONLY its own translation with accurate effectiveStyle
    for (const style of ENABLED_TRANSLATION_STYLES) {
      const providerWithStyle = { ...providerA, translationStyle: style };
      const stateSnap = await getPageTranslationState(pageUrl, providerWithStyle);
      expect(stateSnap?.matchesActiveProvider).toBe(true);
      expect(stateSnap?.hasLiveCache).toBe(true);
      expect(stateSnap?.liveCacheCount).toBe(style === 'faithful' ? 2 : 1);

      const lookup = await getPageScopedCachedTranslations({
        pageUrl,
        provider: providerWithStyle,
        texts: [sharedText],
        restrictToPageKeys: true,
        now: ts,
      });
      expect(lookup.translations).toEqual({ 0: expectedByStyle[style] });
      expect(lookup.effectiveStyles).toEqual({ 0: style });
      expect(lookup.resolvedIdentities[0]).toEqual({
        effectiveStyle: style,
        providerFingerprint: fpA,
        glossarySig: '',
      });
      ts += 10;
    }

    // Another page also references sharedText under 'faithful' to verify shared-key survival across style-scoped clears
    const snapOther = await getCacheEpochSnapshot(otherPageUrl, 'faithful');
    await commitBatchTranslationsAtomic({
      pageUrl: otherPageUrl,
      pageTitle: 'Other Faithful Page',
      provider: { ...providerA, translationStyle: 'faithful' },
      hitKeys: [makeCacheKey(makeTranslationCacheProfile(providerA, 'faithful'), sharedText)],
      newEntries: [],
      bypassCache: false,
      startGlobalClearVersion: snapOther.startGlobalClearVersion,
      startNextEpoch: snapOther.startNextEpoch,
      startPageEpoch: snapOther.startPageEpoch,
      startStyleEpoch: snapOther.startStyleEpoch,
      now: ts,
    });
    ts += 10;

    // 3. Clearing ONLY 'faithful' on pageUrl removes its unique faithful entry, preserves shared faithful key for otherPageUrl,
    //    fences pre-clear faithful commits, and leaves 'standard', 'concise', and 'plain' 100% intact!
    const preClearFaithfulSnap = await getCacheEpochSnapshot(pageUrl, 'faithful');
    const clearFaithful = await clearPageTranslationCache(pageUrl, {
      now: ts,
      targetBaseProviderFp: fpA,
      translationStyle: 'faithful',
    });
    ts += 10;
    expect(clearFaithful.clearedCount).toBe(1);

    const faithfulStateAfter = await getPageTranslationState(pageUrl, {
      ...providerA,
      translationStyle: 'faithful',
    });
    expect(faithfulStateAfter?.hasLiveCache).toBe(false);
    expect(faithfulStateAfter?.liveCacheCount).toBe(0);

    const staleFaithfulCommit = await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Four Styles Doc',
      provider: { ...providerA, translationStyle: 'faithful' },
      hitKeys: [],
      newEntries: [{ sourceText: uniqueFaithfulText, translation: '过期忠实译文' }],
      bypassCache: false,
      startGlobalClearVersion: preClearFaithfulSnap.startGlobalClearVersion,
      startNextEpoch: preClearFaithfulSnap.startNextEpoch,
      startPageEpoch: preClearFaithfulSnap.startPageEpoch,
      startStyleEpoch: preClearFaithfulSnap.startStyleEpoch,
      now: ts,
    });
    expect(staleFaithfulCommit.committed).toBe(false);

    // Other page's shared 'faithful' entry survived
    const otherFaithfulLookup = await getPageScopedCachedTranslations({
      pageUrl: otherPageUrl,
      provider: { ...providerA, translationStyle: 'faithful' },
      texts: [sharedText],
      restrictToPageKeys: true,
    });
    expect(otherFaithfulLookup.translations).toEqual({ 0: expectedByStyle.faithful });

    // Remaining styles ('standard', 'concise', 'plain', 'professional') on pageUrl remain 100% intact
    for (const survivingStyle of ['standard', 'concise', 'plain', 'professional'] as const) {
      const survivingSnap = await getPageTranslationState(pageUrl, {
        ...providerA,
        translationStyle: survivingStyle,
      });
      expect(survivingSnap?.hasLiveCache).toBe(true);
      expect(survivingSnap?.liveCacheCount).toBe(1);

      const survivingLookup = await getPageScopedCachedTranslations({
        pageUrl,
        provider: { ...providerA, translationStyle: survivingStyle },
        texts: [sharedText],
        restrictToPageKeys: true,
      });
      expect(survivingLookup.translations).toEqual({ 0: expectedByStyle[survivingStyle] });
      expect(survivingLookup.effectiveStyles).toEqual({ 0: survivingStyle });
    }

    // 4. Unattributed fallback cache writer (putProviderScopedCacheEntries) isolates 'faithful' and 'plain' keys
    const meta = await db.get('cacheMeta', 'singleton');
    const unattributedText = 'Fallback unattributed paragraph for style isolation.';
    for (const style of ['faithful', 'plain'] as const) {
      const wrote = await putProviderScopedCacheEntries(
        { ...providerA, translationStyle: style },
        [{ sourceText: unattributedText, translation: `${style}-fallback-zh` }],
        meta?.globalClearVersion ?? 0,
        ts,
        { startProfileGeneration: meta?.activeProfileGeneration },
      );
      expect(wrote).toBe(true);
      const expectedProfile = makeTranslationCacheProfile(providerA, style);
      const expectedKey = makeCacheKey(expectedProfile, unattributedText);
      const stored = await db.get('translationCache', expectedKey);
      expect(stored?.translation).toBe(`${style}-fallback-zh`);
      expect(stored?.effectiveStyle).toBe(style);
      expect(stored?.providerFingerprint).toBe(expectedProfile);
      ts += 10;
    }

    // 5. settings-store setTranslationStyle + reconcileActiveProfileMetaLocked handle faithful <-> plain cleanly
    //    without bumping providerConfigGeneration on style-only out-of-band transitions
    const storageMap: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
        },
      },
    });
    try {
      await resetSettingsStoreForTest();
      const faithfulSettings = await setTranslationStyle('faithful');
      expect(faithfulSettings.translationStyle).toBe('faithful');
      expect(faithfulSettings.preferenceGeneration).toBe(1);
      expect(faithfulSettings.providerConfigGeneration).toBe(0);

      const recFaithful = await reconcileActiveProfileMetaLocked();
      expect(recFaithful.activeStyle).toBe('faithful');
      expect(recFaithful.activeProfileFp.startsWith('style:faithful|')).toBe(true);

      // Mutate chrome.storage.local out-of-band from 'faithful' -> 'plain' (same provider, same profileGeneration)
      const currentStored = storageMap[PUBLIC_SETTINGS_STORAGE_KEY] as Record<string, unknown>;
      storageMap[PUBLIC_SETTINGS_STORAGE_KEY] = {
        ...currentStored,
        translationStyle: 'plain',
      };
      const loadedPlain = await loadPublicSettings();
      expect(loadedPlain.translationStyle).toBe('plain');

      const recPlain = await reconcileActiveProfileMetaLocked();
      expect(recPlain.activeStyle).toBe('plain');
      expect(recPlain.activeProfileFp.startsWith('style:plain|')).toBe(true);
      expect(recPlain.activePreferenceGeneration).toBe(recFaithful.activePreferenceGeneration + 1);
      expect(recPlain.activeProviderConfigGeneration).toBe(
        recFaithful.activeProviderConfigGeneration,
      );
    } finally {
      vi.unstubAllGlobals();
      await resetSettingsStoreForTest();
    }
  });
});
