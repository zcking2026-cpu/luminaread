import { describe, it, expect, beforeEach } from 'vitest';
import { openDB, deleteDB } from 'idb';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { DB_NAME, DB_VERSION, getDb, resetDbForTest } from '../../src/storage/db';
import {
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
  type ProviderKeyInfo,
} from '../../src/storage/page-state-repo';
import {
  MAX_CACHE_ENTRIES,
  makeCacheKey,
} from '../../src/storage/translation-cache-repo';

const providerA: ProviderKeyInfo = {
  type: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  model: 'model-a',
  translationStyle: 'standard',
};

const providerB: ProviderKeyInfo = {
  type: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  model: 'model-b',
  translationStyle: 'standard',
};

describe('translation-cache-repo (IndexedDB LRU cache)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('upgrades DB from v1 to v3 preserving existing stores and adding translationCache', async () => {
    // Seed a v1 database first
    await deleteDB(DB_NAME);
    const v1 = await openDB(DB_NAME, 1, {
      upgrade(db) {
        const wordStore = db.createObjectStore('words', { keyPath: 'id' });
        wordStore.createIndex('by-lemma', 'lemma', { unique: true });
        wordStore.createIndex('by-updatedAt', 'updatedAt');
        const sentenceStore = db.createObjectStore('sentences', { keyPath: 'id' });
        sentenceStore.createIndex('by-updatedAt', 'updatedAt');
        const logStore = db.createObjectStore('reviewLogs', { keyPath: 'id' });
        logStore.createIndex('by-reviewedAt', 'reviewedAt');
      },
    });
    await v1.put('words', {
      id: 'w1',
      lemma: 'restraint',
      displayWord: 'restraint',
      inflections: ['restraint'],
      senses: [],
      muted: false,
      createdAt: 100,
      updatedAt: 100,
    });
    v1.close();

    expect(DB_VERSION).toBe(5);
    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(db.objectStoreNames.contains('words')).toBe(true);
    expect(db.objectStoreNames.contains('sentences')).toBe(true);
    expect(db.objectStoreNames.contains('reviewLogs')).toBe(true);
    expect(db.objectStoreNames.contains('translationCache')).toBe(true);

    const existingWord = await db.get('words', 'w1');
    expect(existingWord?.lemma).toBe('restraint');
  });

  it('produces deterministic keys with whitespace normalization, preserves line-break distinction, and isolates by model', async () => {
    expect(MAX_CACHE_ENTRIES).toBe(2000);
    expect(makeCacheKey('model-a', 'Hello   world\t!')).toBe(
      makeCacheKey(' model-a ', '  Hello world ! '),
    );
    // F-012: Multi-line pre-wrap text must NOT collide with a previously cached flattened single-line entry
    expect(makeCacheKey('model-a', 'First paragraph.\nLine two.')).not.toBe(
      makeCacheKey('model-a', 'First paragraph. Line two.'),
    );
    expect(makeCacheKey('model-a', 'Hello world')).not.toBe(
      makeCacheKey('model-b', 'Hello world'),
    );

    const pageUrl = 'https://docs.example.com/cache-basic';
    const emptyLookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerA,
      texts: [],
      restrictToPageKeys: false,
    });
    expect(emptyLookup.translations).toEqual({});

    const snap = await getCacheEpochSnapshot(pageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Cache Basic',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: '  First   paragraph.\nLine two.  ', translation: '第一段。\n第二行。' },
        { sourceText: '   ', translation: '不应写入' },
        { sourceText: 'Valid source', translation: '   ' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap.startGlobalClearVersion,
      startNextEpoch: snap.startNextEpoch,
      startPageEpoch: snap.startPageEpoch,
      startStyleEpoch: snap.startStyleEpoch,
      startProfileGeneration: snap.startProfileGeneration,
      startProviderFingerprint: snap.existingProviderFingerprint,
    });

    const hitA = await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerA,
      texts: [
        'First paragraph.\nLine two.',
        'First paragraph. Line two.',
        'Valid source',
        'Missing',
      ],
      restrictToPageKeys: false,
    });
    expect(hitA.translations).toEqual({ 0: '第一段。\n第二行。' });

    const hitB = await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerB,
      texts: ['First paragraph.\nLine two.'],
      restrictToPageKeys: false,
    });
    expect(hitB.translations).toEqual({});
  });

  it('refreshes lastUsedAt on cache hit and evicts least-recently-used entries beyond maxEntries', async () => {
    const pageUrl = 'https://docs.example.com/cache-lru';
    const snap1 = await getCacheEpochSnapshot(pageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Cache LRU',
      provider: providerA,
      hitKeys: [],
      newEntries: [
        { sourceText: 'Paragraph A', translation: '甲' },
        { sourceText: 'Paragraph B', translation: '乙' },
        { sourceText: 'Paragraph C', translation: '丙' },
      ],
      bypassCache: false,
      startGlobalClearVersion: snap1.startGlobalClearVersion,
      startNextEpoch: snap1.startNextEpoch,
      startPageEpoch: snap1.startPageEpoch,
      startStyleEpoch: snap1.startStyleEpoch,
      startProfileGeneration: snap1.startProfileGeneration,
      startProviderFingerprint: snap1.existingProviderFingerprint,
      maxCacheEntries: 3,
      now: 1000,
    });

    // Advance clock: touch Paragraph A at t=2000 so B becomes least-recently-used
    const hit = await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerA,
      texts: ['Paragraph A'],
      restrictToPageKeys: false,
      now: 2000,
    });
    expect(hit.translations).toEqual({ 0: '甲' });

    // Re-touch C at t=2500 so strict LRU order is B (1000) < A (2000) < C (2500)
    await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerA,
      texts: ['Paragraph C'],
      restrictToPageKeys: false,
      now: 2500,
    });

    // Insert 4th item with maxCacheEntries=3 -> B should be evicted, A and C survive
    const snap2 = await getCacheEpochSnapshot(pageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl,
      pageTitle: 'Cache LRU',
      provider: providerA,
      hitKeys: [],
      newEntries: [{ sourceText: 'Paragraph D', translation: '丁' }],
      bypassCache: false,
      startGlobalClearVersion: snap2.startGlobalClearVersion,
      startNextEpoch: snap2.startNextEpoch,
      startPageEpoch: snap2.startPageEpoch,
      startStyleEpoch: snap2.startStyleEpoch,
      startProfileGeneration: snap2.startProfileGeneration,
      startProviderFingerprint: snap2.existingProviderFingerprint,
      maxCacheEntries: 3,
      now: 3000,
    });

    const after = await getPageScopedCachedTranslations({
      pageUrl,
      provider: providerA,
      texts: ['Paragraph A', 'Paragraph B', 'Paragraph C', 'Paragraph D'],
      restrictToPageKeys: false,
      now: 4000,
    });
    expect(after.translations).toEqual({
      0: '甲',
      2: '丙',
      3: '丁',
    });
  });

  it('hits pre-feature DB v3 multi-line entries via legacy space-collapsed keys without adopting new single-line writes (F-001)', async () => {
    const computeIndependentLegacyKey = (profileFp: string, rawText: string): string => {
      const normProfile = profileFp.trim();
      const legacyNorm = rawText.replace(/\s+/g, ' ').trim();
      let h1 = 0x811c9dc5;
      const input1 = `${normProfile}\0${legacyNorm}`;
      for (let i = 0; i < input1.length; i++) {
        h1 ^= input1.charCodeAt(i);
        h1 = Math.imul(h1, 0x01000193);
      }
      let h2 = 5381;
      const input2 = `${legacyNorm}\0${normProfile}`;
      for (let i = 0; i < input2.length; i++) {
        h2 = (Math.imul(h2, 33) ^ input2.charCodeAt(i)) >>> 0;
      }
      return `${normProfile}:${legacyNorm.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    };

    const legacyProvider: ProviderKeyInfo = {
      type: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      model: 'model-legacy',
      translationStyle: 'standard',
    };
    const newProvider: ProviderKeyInfo = {
      type: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      model: 'model-new',
      translationStyle: 'standard',
    };

    const db = await getDb();
    const legacyMultiLine = 'Alpha line\nBeta line';
    const legacyCollapsed = 'Alpha line Beta line';
    const legacyFp = makeProviderFingerprint(legacyProvider);
    const legacyKey = computeIndependentLegacyKey(legacyFp, legacyMultiLine);

    // Seed pre-feature DB v3 record directly (space-collapsed sourceText, markupFormat omitted)
    await db.put('translationCache', {
      key: legacyKey,
      model: 'model-legacy',
      providerFingerprint: legacyFp,
      sourceText: legacyCollapsed,
      translation: '旧多行缓存译文',
      createdAt: 100,
      lastUsedAt: 100,
    });

    const legacyHit = await getPageScopedCachedTranslations({
      pageUrl: 'https://docs.example.com/legacy-v3',
      provider: legacyProvider,
      texts: [legacyMultiLine],
      restrictToPageKeys: false,
      now: 500,
    });
    expect(legacyHit.translations).toEqual({ 0: '旧多行缓存译文' });
    const touchedLegacy = await db.get('translationCache', legacyKey);
    expect(touchedLegacy?.lastUsedAt).toBe(500);
    expect(touchedLegacy?.markupFormat).toBeUndefined();

    // A NEW single-line entry written via commitBatchTranslationsAtomic carries markupFormat='v1-hl'
    // and MUST NOT satisfy a lookup for a distinct multi-line string.
    const newPageUrl = 'https://docs.example.com/new-modern';
    const snapNew = await getCacheEpochSnapshot(newPageUrl, 'standard');
    await commitBatchTranslationsAtomic({
      pageUrl: newPageUrl,
      pageTitle: 'New Modern',
      provider: newProvider,
      hitKeys: [],
      newEntries: [{ sourceText: 'Alpha line Beta line', translation: '新单行译文' }],
      bypassCache: false,
      startGlobalClearVersion: snapNew.startGlobalClearVersion,
      startNextEpoch: snapNew.startNextEpoch,
      startPageEpoch: snapNew.startPageEpoch,
      startStyleEpoch: snapNew.startStyleEpoch,
      startProfileGeneration: snapNew.startProfileGeneration,
      startProviderFingerprint: snapNew.existingProviderFingerprint,
      now: 600,
    });

    const falseMultiLineLookup = await getPageScopedCachedTranslations({
      pageUrl: newPageUrl,
      provider: newProvider,
      texts: ['Alpha line\nBeta line'],
      restrictToPageKeys: false,
      now: 700,
    });
    expect(falseMultiLineLookup.translations).toEqual({});

    const exactSingleLineLookup = await getPageScopedCachedTranslations({
      pageUrl: newPageUrl,
      provider: newProvider,
      texts: ['Alpha line Beta line'],
      restrictToPageKeys: false,
      now: 800,
    });
    expect(exactSingleLineLookup.translations).toEqual({ 0: '新单行译文' });
  });
});
