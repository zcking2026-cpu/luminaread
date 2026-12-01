import { describe, it, expect, beforeEach } from 'vitest';
import { openDB, deleteDB } from 'idb';
import { DB_NAME, DB_VERSION, getDb, resetDbForTest } from '../../src/storage/db';
import {
  MAX_CACHE_ENTRIES,
  getCachedTranslations,
  makeCacheKey,
  putCachedTranslations,
} from '../../src/storage/translation-cache-repo';

describe('translation-cache-repo (IndexedDB v2 LRU cache)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('upgrades DB from v1 to v2 preserving existing stores and adding translationCache', async () => {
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

    expect(DB_VERSION).toBe(2);
    const db = await getDb();
    expect(db.version).toBe(2);
    expect(db.objectStoreNames.contains('words')).toBe(true);
    expect(db.objectStoreNames.contains('sentences')).toBe(true);
    expect(db.objectStoreNames.contains('reviewLogs')).toBe(true);
    expect(db.objectStoreNames.contains('translationCache')).toBe(true);

    const existingWord = await db.get('words', 'w1');
    expect(existingWord?.lemma).toBe('restraint');
  });

  it('produces deterministic keys with whitespace normalization and isolates by model', async () => {
    expect(MAX_CACHE_ENTRIES).toBe(2000);
    expect(makeCacheKey('model-a', 'Hello   world\n\t!')).toBe(
      makeCacheKey(' model-a ', '  Hello world ! '),
    );
    expect(makeCacheKey('model-a', 'Hello world')).not.toBe(
      makeCacheKey('model-b', 'Hello world'),
    );

    expect(await getCachedTranslations('model-a', [])).toEqual({});

    await putCachedTranslations('model-a', [
      { sourceText: '  First   paragraph.\nLine two.  ', translation: '第一段。第二行。' },
      { sourceText: '   ', translation: '不应写入' },
      { sourceText: 'Valid source', translation: '   ' },
    ]);

    const hitA = await getCachedTranslations('model-a', [
      'First paragraph. Line two.',
      'Valid source',
      'Missing',
    ]);
    expect(hitA).toEqual({ 0: '第一段。第二行。' });

    const hitB = await getCachedTranslations('model-b', ['First paragraph. Line two.']);
    expect(hitB).toEqual({});
  });

  it('refreshes lastUsedAt on cache hit and evicts least-recently-used entries beyond maxEntries', async () => {
    await putCachedTranslations(
      'model-a',
      [
        { sourceText: 'Paragraph A', translation: '甲' },
        { sourceText: 'Paragraph B', translation: '乙' },
        { sourceText: 'Paragraph C', translation: '丙' },
      ],
      3,
      1000,
    );

    // Wait/advance clock: touch Paragraph A at t=2000 so B becomes least-recently-used
    const hit = await getCachedTranslations('model-a', ['Paragraph A'], 2000);
    expect(hit).toEqual({ 0: '甲' });

    // Make sure B has an earlier lastUsedAt than C if all 3 shared t=1000:
    // Re-touch C at t=2500 so strict LRU order is B (1000) < A (2000) < C (2500)
    await getCachedTranslations('model-a', ['Paragraph C'], 2500);

    // Insert 4th item with maxEntries=3 -> B should be evicted, A and C survive
    await putCachedTranslations(
      'model-a',
      [{ sourceText: 'Paragraph D', translation: '丁' }],
      3,
      3000,
    );

    const after = await getCachedTranslations(
      'model-a',
      ['Paragraph A', 'Paragraph B', 'Paragraph C', 'Paragraph D'],
      4000,
    );
    expect(after).toEqual({
      0: '甲',
      2: '丙',
      3: '丁',
    });
  });
});
