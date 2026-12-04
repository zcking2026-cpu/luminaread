import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDB, openDB, unwrap, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  TranslationErrorReportRecord,
  TranslationRevisionRecord,
  UserGlossaryEntry,
} from '../../src/shared/types/context';
import {
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  type LearningEvent,
  type LearningItem,
  type LearningSource,
} from '../../src/shared/types/learning';
import type { ReviewLog, SentenceEntry, WordEntry } from '../../src/shared/types/models';
import { createInitialFsrsCard } from '../../src/shared/srs/fsrs';
import {
  DB_NAME,
  DB_VERSION,
  getDb,
  resetDbForTest,
  type CacheMetaRecord,
  type LuminaSchema,
  type PageTranslationState,
  type TranslationCacheEntry,
  type UsageLogEntry,
  type UsageRollupRecord,
} from '../../src/storage/db';

interface LegacyV1Schema extends DBSchema {
  words: {
    key: string;
    value: WordEntry;
    indexes: {
      'by-lemma': string;
      'by-updatedAt': number;
    };
  };
  sentences: {
    key: string;
    value: SentenceEntry;
    indexes: {
      'by-updatedAt': number;
    };
  };
  reviewLogs: {
    key: string;
    value: ReviewLog;
    indexes: {
      'by-reviewedAt': number;
    };
  };
}

interface LegacyV2Schema extends LegacyV1Schema {
  translationCache: {
    key: string;
    value: TranslationCacheEntry;
    indexes: {
      'by-lastUsedAt': number;
    };
  };
}

interface LegacyV3Schema extends LegacyV2Schema {
  cacheMeta: {
    key: string;
    value: CacheMetaRecord;
  };
  pageTranslationStates: {
    key: string;
    value: PageTranslationState;
    indexes: {
      'by-updatedAt': number;
    };
  };
  usageRollups: {
    key: string;
    value: UsageRollupRecord;
    indexes: {
      'by-lastUpdatedAt': number;
    };
  };
  usageLogs: {
    key: string;
    value: UsageLogEntry;
    indexes: {
      'by-pageUrl': string;
      'by-createdAt': number;
    };
  };
}

interface LegacyV4Schema extends LegacyV3Schema {
  learningItems: {
    key: string;
    value: LearningItem;
    indexes: {
      'by-kind': string;
      'by-lemma': string;
      'by-sourceId': string;
      'by-dueAt': number;
      'by-updatedAt': number;
    };
  };
  learningSources: {
    key: string;
    value: LearningSource;
    indexes: {
      'by-updatedAt': number;
    };
  };
  learningEvents: {
    key: string;
    value: LearningEvent;
    indexes: {
      'by-itemId': string;
      'by-reviewedAt': number;
      'by-targetId': string;
    };
  };
}

function makeWord(id: string, lemma: string): WordEntry {
  return {
    id,
    lemma,
    displayWord: lemma,
    inflections: [lemma],
    senses: [
      {
        senseId: `sense-${id}`,
        wordForm: lemma,
        contextMeaning: '上下文释义',
        nuanceNote: '语义细微差别',
        otherSenses: [],
        distractors: [{ meaning: '干扰项', distinctionNote: '区别说明' }],
        originalSentence: `We inspected the ${lemma} behavior carefully.`,
        surroundingParagraph: `We inspected the ${lemma} behavior carefully during migration.`,
        sourceUrl: 'https://docs.example.com/v5-drill',
        sourceTitle: 'Migration Drill',
        followUpHistory: [],
        masteryLevel: 1,
        encounterCount: 2,
        lastEncounteredAt: 1_700_000_000_000,
        nextEligibleAt: 1_700_086_400_000,
        muted: false,
        createdAt: 1_699_990_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    muted: false,
    createdAt: 1_699_990_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeSentence(id: string): SentenceEntry {
  return {
    id,
    sentence: 'Incremental schema upgrades preserve every prior store.',
    translation: '增量模式升级会完整保留每一个既有存储。',
    surroundingParagraph: 'Incremental schema upgrades preserve every prior store safely.',
    sourceUrl: 'https://docs.example.com/v5-drill',
    sourceTitle: 'Migration Drill',
    dissection: {
      coreTrunk: 'upgrades preserve store',
      clauses: [],
      grammarPoints: ['SVO'],
    },
    extensions: {
      patterns: [],
      examples: [],
    },
    followUpHistory: [],
    masteryLevel: 2,
    reviewCount: 1,
    lastReviewedAt: 1_700_000_000_000,
    nextEligibleAt: 1_700_172_800_000,
    muted: false,
    createdAt: 1_699_995_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeRollup(
  key: string,
  scope: UsageRollupRecord['scope'],
  extra: Partial<UsageRollupRecord> = {},
): UsageRollupRecord {
  return {
    key,
    scope,
    pageUrl: '',
    pageTitle: '',
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    estimatedCostUsd: 0.002,
    pricedRequestCount: 1,
    localFreeRequestCount: 0,
    unpricedRequestCount: 0,
    apiUsageRequestCount: 1,
    estimatedUsageRequestCount: 0,
    unknownOutcomeCount: 0,
    requestCount: 1,
    cacheHitCount: 0,
    savedEstimatedTokens: 0,
    lastModel: 'gpt-4o-mini',
    lastUpdatedAt: 1_700_000_000_000,
    ...extra,
  };
}

function createLegacyStores(rawDb: IDBDatabase, version: 1 | 2 | 3 | 4): void {
  const wordStore = rawDb.createObjectStore('words', { keyPath: 'id' });
  wordStore.createIndex('by-lemma', 'lemma', { unique: true });
  wordStore.createIndex('by-updatedAt', 'updatedAt');
  rawDb.createObjectStore('sentences', { keyPath: 'id' }).createIndex('by-updatedAt', 'updatedAt');
  rawDb
    .createObjectStore('reviewLogs', { keyPath: 'id' })
    .createIndex('by-reviewedAt', 'reviewedAt');

  if (version >= 2) {
    rawDb
      .createObjectStore('translationCache', { keyPath: 'key' })
      .createIndex('by-lastUsedAt', 'lastUsedAt');
  }

  if (version >= 3) {
    rawDb.createObjectStore('cacheMeta', { keyPath: 'id' });
    rawDb
      .createObjectStore('pageTranslationStates', { keyPath: 'pageUrl' })
      .createIndex('by-updatedAt', 'updatedAt');
    rawDb
      .createObjectStore('usageRollups', { keyPath: 'key' })
      .createIndex('by-lastUpdatedAt', 'lastUpdatedAt');
    const usageLogStore = rawDb.createObjectStore('usageLogs', { keyPath: 'id' });
    usageLogStore.createIndex('by-pageUrl', 'pageUrl');
    usageLogStore.createIndex('by-createdAt', 'createdAt');
  }

  if (version >= 4) {
    const itemStore = rawDb.createObjectStore('learningItems', { keyPath: 'id' });
    itemStore.createIndex('by-kind', 'kind', { unique: false });
    itemStore.createIndex('by-lemma', 'lemma', { unique: false });
    itemStore.createIndex('by-sourceId', 'sourceId', { unique: false });
    itemStore.createIndex('by-dueAt', 'dueAt', { unique: false });
    itemStore.createIndex('by-updatedAt', 'updatedAt', { unique: false });
    rawDb
      .createObjectStore('learningSources', { keyPath: 'id' })
      .createIndex('by-updatedAt', 'updatedAt', { unique: false });
    const eventStore = rawDb.createObjectStore('learningEvents', { keyPath: 'id' });
    eventStore.createIndex('by-itemId', 'itemId', { unique: false });
    eventStore.createIndex('by-reviewedAt', 'reviewedAt', { unique: false });
    eventStore.createIndex('by-targetId', 'targetId', { unique: false });
  }
}

async function assertV5StoresAndIndexesWork(db: IDBPDatabase<LuminaSchema>): Promise<void> {
  expect(db.version).toBe(5);
  expect(DB_VERSION).toBe(5);

  for (const storeName of [
    'words',
    'sentences',
    'reviewLogs',
    'translationCache',
    'cacheMeta',
    'pageTranslationStates',
    'usageRollups',
    'usageLogs',
    'learningItems',
    'learningSources',
    'learningEvents',
    'userGlossary',
    'translationRevisions',
    'translationErrorReports',
  ] as const) {
    expect(db.objectStoreNames.contains(storeName)).toBe(true);
  }

  const glossaryEntry: UserGlossaryEntry = {
    id: 'g-v5-check',
    sourceTerm: 'Zero-Day',
    normalizedSourceTerm: 'zero-day',
    targetTranslation: '零日漏洞',
    alternatives: ['零日'],
    domain: 'cybersecurity',
    scope: 'site',
    scopeKey: 'https://docs.example.com',
    source: 'user',
    confirmed: true,
    createdAt: 1_700_000_001_000,
    updatedAt: 1_700_000_002_000,
  };
  await db.put('userGlossary', glossaryEntry);

  const revision: TranslationRevisionRecord = {
    id: 'rev-v5-check',
    pageUrl: 'https://docs.example.com/v5-drill',
    style: 'professional',
    occurrenceKey: 'occ-1',
    sectionPathHash: 'sec-hash-1',
    tagName: 'p',
    sourceHash: 'src-hash-1',
    duplicateOccurrenceIndex: 0,
    duplicateGroupSize: 1,
    sourceRevision: 1,
    anchorContextHash: 'ctx-hash-1',
    sourceText: 'Zero-day vulnerabilities require swift patching.',
    originalTranslation: '零日漏洞需要快速修补。',
    revisedTranslation: '零日漏洞需要尽快完成修补。',
    createdAt: 1_700_000_001_000,
    updatedAt: 1_700_000_003_000,
  };
  await db.put('translationRevisions', revision);

  const report: TranslationErrorReportRecord = {
    id: 'err-v5-check',
    pageUrl: 'https://docs.example.com/v5-drill',
    pageTitle: 'Migration Drill',
    style: 'standard',
    category: 'terminology_inconsistency',
    sourceText: 'Privilege escalation path',
    translatedText: '特权升级路径',
    expectedCorrection: '权限提升路径',
    model: 'gpt-4o-mini',
    providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
    createdAt: 1_700_000_004_000,
  };
  await db.put('translationErrorReports', report);

  expect(await db.getAllFromIndex('userGlossary', 'by-sourceTerm', 'zero-day')).toEqual([
    glossaryEntry,
  ]);
  expect(
    await db.getAllFromIndex('userGlossary', 'by-scopeKey', 'https://docs.example.com'),
  ).toEqual([glossaryEntry]);
  expect(await db.getAllFromIndex('userGlossary', 'by-domain', 'cybersecurity')).toEqual([
    glossaryEntry,
  ]);
  expect(
    await db.getAllFromIndex('userGlossary', 'by-updatedAt', 1_700_000_002_000),
  ).toEqual([glossaryEntry]);

  expect(
    await db.getAllFromIndex(
      'translationRevisions',
      'by-pageUrl',
      'https://docs.example.com/v5-drill',
    ),
  ).toEqual([revision]);
  expect(
    await db.getAllFromIndex('translationRevisions', 'by-updatedAt', 1_700_000_003_000),
  ).toEqual([revision]);

  expect(
    await db.getAllFromIndex(
      'translationErrorReports',
      'by-pageUrl',
      'https://docs.example.com/v5-drill',
    ),
  ).toEqual([report]);
  expect(
    await db.getAllFromIndex(
      'translationErrorReports',
      'by-category',
      'terminology_inconsistency',
    ),
  ).toEqual([report]);
  expect(
    await db.getAllFromIndex('translationErrorReports', 'by-createdAt', 1_700_000_004_000),
  ).toEqual([report]);
}

describe('IndexedDB v1/v2/v3/v4 -> v5 pure incremental upgrade & F-013 forward-fix drills', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  afterEach(async () => {
    await resetDbForTest();
  });

  it('upgrades v1 -> v5 preserving legacy data, backfilling learningItems, and creating v5 stores and indexes', async () => {
    await deleteDB(DB_NAME);
    const v1 = await openDB<LegacyV1Schema>(DB_NAME, 1, {
      upgrade(db) {
        createLegacyStores(unwrap(db), 1);
      },
    });
    const w = makeWord('w-v1', 'ephemeral');
    const s = makeSentence('s-v1');
    const log: ReviewLog = {
      id: 'r-v1',
      targetType: 'word',
      targetId: w.id,
      senseId: w.senses[0].senseId,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reviewedAt: 1_700_000_000_000,
    };
    await v1.put('words', w);
    await v1.put('sentences', s);
    await v1.put('reviewLogs', log);
    v1.close();

    const db = await getDb();
    await assertV5StoresAndIndexesWork(db);

    expect(await db.get('words', w.id)).toEqual(w);
    expect(await db.get('sentences', s.id)).toEqual(s);
    expect(await db.get('reviewLogs', log.id)).toEqual(log);

    const byWordId = await db.getAllFromIndex('learningItems', 'by-wordId', w.id);
    expect(byWordId).toHaveLength(1);
    expect(byWordId[0].id).toBe(makeWordSenseItemId(w.id, w.senses[0].senseId));

    const expectedDedupe = makeWordSenseDedupeKey(
      w.lemma,
      w.senses[0].sourceUrl,
      w.senses[0].originalSentence,
    );
    const byDedupe = await db.getAllFromIndex('learningItems', 'by-dedupeKey', expectedDedupe);
    expect(byDedupe).toHaveLength(1);
  });

  it('upgrades v2 -> v5 preserving translationCache and prior learning records', async () => {
    await deleteDB(DB_NAME);
    const v2 = await openDB<LegacyV2Schema>(DB_NAME, 2, {
      upgrade(db) {
        createLegacyStores(unwrap(db), 2);
      },
    });
    const w = makeWord('w-v2', 'resilient');
    const cache: TranslationCacheEntry = {
      key: 'model::v2-key',
      model: 'gpt-4o-mini',
      sourceText: 'Resilient schema upgrade.',
      translation: '有韧性的模式升级。',
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_010_000,
    };
    await v2.put('words', w);
    await v2.put('translationCache', cache);
    v2.close();

    const db = await getDb();
    await assertV5StoresAndIndexesWork(db);
    expect(await db.get('translationCache', cache.key)).toEqual(cache);
    expect(await db.getAllFromIndex('learningItems', 'by-wordId', w.id)).toHaveLength(1);
  });

  it('upgrades v3 -> v5 preserving cacheMeta, pageTranslationStates, usageRollups (including budget_*), and usageLogs', async () => {
    await deleteDB(DB_NAME);
    const v3 = await openDB<LegacyV3Schema>(DB_NAME, 3, {
      upgrade(db) {
        createLegacyStores(unwrap(db), 3);
      },
    });
    const w = makeWord('w-v3', 'idempotent');
    const meta: CacheMetaRecord = {
      id: 'singleton',
      nextEpoch: 5,
      globalClearVersion: 2,
      activeProfileFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      activeProfileGeneration: 4,
    };
    const pageState: PageTranslationState = {
      pageUrl: 'https://docs.example.com/v5-drill',
      pageTitle: 'Migration Drill',
      mode: 'bilingual',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      model: 'gpt-4o-mini',
      cacheEpoch: 4,
      cachedKeys: ['k1'],
      pageOverrides: {},
      updatedAt: 1_700_000_020_000,
    };
    const budgetDay = makeRollup('budgetDay:2026-12-04:0', 'budget_day', {
      budgetDayKey: '2026-12-04',
      budgetResetEpoch: 0,
    });
    const budgetPage = makeRollup('budgetPage:https://docs.example.com/v5-drill:0', 'budget_page', {
      pageUrl: 'https://docs.example.com/v5-drill',
      budgetResetEpoch: 0,
    });
    const budgetMeta = makeRollup('budgetMeta', 'budget_meta', { budgetResetEpoch: 1 });
    const usageLog: UsageLogEntry = {
      id: 'ulog-v3',
      pageUrl: 'https://docs.example.com/v5-drill',
      pageTitle: 'Migration Drill',
      model: 'gpt-4o-mini',
      kind: 'TRANSLATE_BATCH',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'api',
      estimatedCostUsd: 0.002,
      pricingStatus: 'priced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      createdAt: 1_700_000_000_000,
    };

    await v3.put('words', w);
    await v3.put('cacheMeta', meta);
    await v3.put('pageTranslationStates', pageState);
    await v3.put('usageRollups', budgetDay);
    await v3.put('usageRollups', budgetPage);
    await v3.put('usageRollups', budgetMeta);
    await v3.put('usageLogs', usageLog);
    v3.close();

    const db = await getDb();
    await assertV5StoresAndIndexesWork(db);

    expect(await db.get('cacheMeta', 'singleton')).toEqual(meta);
    expect(await db.get('pageTranslationStates', pageState.pageUrl)).toEqual(pageState);
    expect(await db.get('usageRollups', budgetDay.key)).toEqual(budgetDay);
    expect(await db.get('usageRollups', budgetPage.key)).toEqual(budgetPage);
    expect(await db.get('usageRollups', budgetMeta.key)).toEqual(budgetMeta);
    expect(await db.get('usageLogs', usageLog.id)).toEqual(usageLog);
    expect(await db.getAllFromIndex('learningItems', 'by-wordId', w.id)).toHaveLength(1);
  });

  it('upgrades v4 -> v5 incrementally, preserving all v4 stores/records and indexing existing learningItems via by-wordId & by-dedupeKey', async () => {
    await deleteDB(DB_NAME);
    const v4 = await openDB<LegacyV4Schema>(DB_NAME, 4, {
      upgrade(db) {
        createLegacyStores(unwrap(db), 4);
      },
    });

    const w = makeWord('w-v4', 'immutable');
    const s = makeSentence('s-v4');
    const cacheEntry: TranslationCacheEntry = {
      key: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini:9:1234',
      model: 'gpt-4o-mini',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      sourceText: 'Immutable',
      translation: '不可变的',
      markupFormat: 'v1-hl',
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_000_000,
    };
    const meta: CacheMetaRecord = {
      id: 'singleton',
      nextEpoch: 9,
      globalClearVersion: 1,
      activeProfileFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      activeProfileGeneration: 2,
    };
    const budgetDay = makeRollup('budgetDay:2026-12-04:0', 'budget_day', {
      budgetDayKey: '2026-12-04',
      budgetResetEpoch: 0,
    });
    const budgetAttempt = makeRollup('budgetAttempt:att-1', 'budget_attempt', {
      budgetAttemptId: 'att-1',
      budgetReservedTokens: 500,
      budgetReservedUsd: 0.01,
      budgetSettled: true,
    });

    const wordDedupe = makeWordSenseDedupeKey(
      w.lemma,
      w.senses[0].sourceUrl,
      w.senses[0].originalSentence,
    );
    const wordItem: LearningItem = {
      id: makeWordSenseItemId(w.id, w.senses[0].senseId),
      kind: 'word_sense',
      wordId: w.id,
      senseId: w.senses[0].senseId,
      senseOrder: 0,
      lemma: w.lemma,
      displayWord: w.displayWord,
      inflections: w.inflections,
      wordMuted: false,
      wordCreatedAt: w.createdAt,
      wordUpdatedAt: w.updatedAt,
      sourceId: 'https://docs.example.com/v5-drill',
      rawSourceUrl: w.senses[0].sourceUrl,
      sourceTitle: w.senses[0].sourceTitle,
      dedupeKey: wordDedupe,
      payload: {
        kind: 'word_sense',
        wordForm: w.senses[0].wordForm,
        contextMeaning: w.senses[0].contextMeaning,
        nuanceNote: w.senses[0].nuanceNote,
        otherSenses: [],
        distractors: w.senses[0].distractors,
        originalSentence: w.senses[0].originalSentence,
        surroundingParagraph: w.senses[0].surroundingParagraph,
        followUpHistory: [],
      },
      fsrs: createInitialFsrsCard(1_700_000_000_000),
      masteryLevel: 1,
      dueAt: 1_700_086_400_000,
      muted: false,
      reviewCount: 2,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    };

    const sentDedupe = makeSentenceDedupeKey(s.sourceUrl, s.sentence);
    const sentItem: LearningItem = {
      id: makeSentenceItemId(s.id),
      kind: 'sentence',
      sentenceId: s.id,
      sourceId: 'https://docs.example.com/v5-drill',
      rawSourceUrl: s.sourceUrl,
      sourceTitle: s.sourceTitle,
      dedupeKey: sentDedupe,
      payload: {
        kind: 'sentence',
        sentence: s.sentence,
        translation: s.translation,
        surroundingParagraph: s.surroundingParagraph,
        dissection: s.dissection,
        extensions: s.extensions,
        followUpHistory: [],
      },
      fsrs: createInitialFsrsCard(1_700_000_000_000),
      masteryLevel: 2,
      dueAt: 1_700_172_800_000,
      muted: false,
      reviewCount: 1,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };

    await v4.put('words', w);
    await v4.put('sentences', s);
    await v4.put('translationCache', cacheEntry);
    await v4.put('cacheMeta', meta);
    await v4.put('usageRollups', budgetDay);
    await v4.put('usageRollups', budgetAttempt);
    await v4.put('learningItems', wordItem);
    await v4.put('learningItems', sentItem);
    v4.close();

    const db = await getDb();
    await assertV5StoresAndIndexesWork(db);

    expect(await db.get('cacheMeta', 'singleton')).toEqual(meta);
    expect(await db.get('translationCache', cacheEntry.key)).toEqual(cacheEntry);
    expect(await db.get('usageRollups', budgetDay.key)).toEqual(budgetDay);
    expect(await db.get('usageRollups', budgetAttempt.key)).toEqual(budgetAttempt);

    // Existing v4 learningItems are indexed by the newly created v5 indexes
    const indexedByWordId = await db.getAllFromIndex('learningItems', 'by-wordId', w.id);
    expect(indexedByWordId).toEqual([wordItem]);
    const indexedWordByDedupe = await db.getAllFromIndex(
      'learningItems',
      'by-dedupeKey',
      wordDedupe,
    );
    expect(indexedWordByDedupe).toEqual([wordItem]);
    const indexedSentByDedupe = await db.getAllFromIndex(
      'learningItems',
      'by-dedupeKey',
      sentDedupe,
    );
    expect(indexedSentByDedupe).toEqual([sentItem]);
  });

  it('F-013 / A2 F-007 production forward-fix drill: upgrades populated v4 -> v5 via getDb(), writes v5 records, reopens via fresh production getDb() with v5 features disabled, and preserves legacy CRUD + v5 readability', async () => {
    await deleteDB(DB_NAME);
    const v4 = await openDB<LegacyV4Schema>(DB_NAME, 4, {
      upgrade(db) {
        createLegacyStores(unwrap(db), 4);
      },
    });

    const drillUrl = 'https://docs.example.com/forward-fix-drill';
    const legacyWord = makeWord('w-drill-v4', 'durable');
    const legacySentence = makeSentence('s-drill-v4');
    const legacyCacheEntry: TranslationCacheEntry = {
      key: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini:17:deadbeef',
      model: 'gpt-4o-mini',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      sourceText: 'Durable v4 cache.',
      translation: '持久化的 v4 缓存。',
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_010_000,
    };
    const legacyMeta: CacheMetaRecord = {
      id: 'singleton',
      nextEpoch: 4,
      globalClearVersion: 1,
      activeProfileFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      activeProfileGeneration: 2,
    };
    const legacyWordItem: LearningItem = {
      id: makeWordSenseItemId(legacyWord.id, legacyWord.senses[0].senseId),
      kind: 'word_sense',
      wordId: legacyWord.id,
      senseId: legacyWord.senses[0].senseId,
      senseOrder: 0,
      lemma: legacyWord.lemma,
      displayWord: legacyWord.displayWord,
      inflections: legacyWord.inflections,
      wordMuted: false,
      wordCreatedAt: legacyWord.createdAt,
      wordUpdatedAt: legacyWord.updatedAt,
      sourceId: legacyWord.senses[0].sourceUrl,
      rawSourceUrl: legacyWord.senses[0].sourceUrl,
      sourceTitle: legacyWord.senses[0].sourceTitle,
      dedupeKey: makeWordSenseDedupeKey(
        legacyWord.lemma,
        legacyWord.senses[0].sourceUrl,
        legacyWord.senses[0].originalSentence,
      ),
      payload: {
        kind: 'word_sense',
        wordForm: legacyWord.senses[0].wordForm,
        contextMeaning: legacyWord.senses[0].contextMeaning,
        nuanceNote: legacyWord.senses[0].nuanceNote,
        otherSenses: [],
        distractors: legacyWord.senses[0].distractors,
        originalSentence: legacyWord.senses[0].originalSentence,
        surroundingParagraph: legacyWord.senses[0].surroundingParagraph,
        followUpHistory: [],
      },
      fsrs: createInitialFsrsCard(1_700_000_000_000),
      masteryLevel: 1,
      dueAt: 1_700_086_400_000,
      muted: false,
      reviewCount: 2,
      createdAt: legacyWord.createdAt,
      updatedAt: legacyWord.updatedAt,
    };
    const legacySentItem: LearningItem = {
      id: makeSentenceItemId(legacySentence.id),
      kind: 'sentence',
      sentenceId: legacySentence.id,
      sourceId: legacySentence.sourceUrl,
      rawSourceUrl: legacySentence.sourceUrl,
      sourceTitle: legacySentence.sourceTitle,
      dedupeKey: makeSentenceDedupeKey(legacySentence.sourceUrl, legacySentence.sentence),
      payload: {
        kind: 'sentence',
        sentence: legacySentence.sentence,
        translation: legacySentence.translation,
        surroundingParagraph: legacySentence.surroundingParagraph,
        dissection: legacySentence.dissection,
        extensions: legacySentence.extensions,
        followUpHistory: [],
      },
      fsrs: createInitialFsrsCard(1_700_000_000_000),
      masteryLevel: 2,
      dueAt: 1_700_172_800_000,
      muted: false,
      reviewCount: 1,
      createdAt: legacySentence.createdAt,
      updatedAt: legacySentence.updatedAt,
    };
    const legacySource: LearningSource = {
      id: legacyWord.senses[0].sourceUrl,
      normalizedUrl: legacyWord.senses[0].sourceUrl,
      title: 'Migration Drill',
      itemCount: 2,
      createdAt: legacyWord.createdAt,
      updatedAt: legacyWord.updatedAt,
    };

    await v4.put('words', legacyWord);
    await v4.put('sentences', legacySentence);
    await v4.put('learningItems', legacyWordItem);
    await v4.put('learningItems', legacySentItem);
    await v4.put('learningSources', legacySource);
    await v4.put('translationCache', legacyCacheEntry);
    await v4.put('cacheMeta', legacyMeta);
    v4.close();

    // Step 2: Upgrade populated v4 database to v5 via production getDb()
    const upgradedDb = await getDb();
    expect(upgradedDb.version).toBe(5);
    expect(await upgradedDb.get('words', legacyWord.id)).toEqual(legacyWord);
    expect(await upgradedDb.get('sentences', legacySentence.id)).toEqual(legacySentence);
    expect(await upgradedDb.get('translationCache', legacyCacheEntry.key)).toEqual(legacyCacheEntry);

    // Step 3: Write v5 records (userGlossary, translationRevisions, translationErrorReports)
    const glossaryEntry: UserGlossaryEntry = {
      id: 'g-hotfix-1',
      sourceTerm: 'Idempotency',
      normalizedSourceTerm: 'idempotency',
      targetTranslation: '幂等性',
      alternatives: ['幂等'],
      domain: 'systems_engineering',
      scope: 'global',
      scopeKey: '',
      source: 'user',
      confirmed: true,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    const revision: TranslationRevisionRecord = {
      id: 'rev-hotfix-1',
      pageUrl: drillUrl,
      style: 'standard',
      occurrenceKey: 'sec-hf:p:src-hf:0',
      sectionPathHash: 'sec-hf',
      tagName: 'p',
      sourceHash: 'src-hf',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 1,
      anchorContextHash: 'ctx-hf',
      sourceText: 'Idempotency guarantees safe retries.',
      originalTranslation: '幂等保证安全重试。',
      revisedTranslation: '幂等性保证安全重试。',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    const errorReport: TranslationErrorReportRecord = {
      id: 'err-hotfix-1',
      pageUrl: drillUrl,
      pageTitle: 'Hotfix Drill',
      style: 'standard',
      category: 'omission_or_truncation',
      sourceText: 'Retry safely',
      translatedText: '重试',
      model: 'gpt-4o-mini',
      providerFingerprint: 'fp:0123456789abcdef0123456789abcdef',
      createdAt: 1_700_000_000_000,
    };
    await upgradedDb.put('userGlossary', glossaryEntry);
    await upgradedDb.put('translationRevisions', revision);
    await upgradedDb.put('translationErrorReports', errorReport);

    // Step 4: Close & reopen the SAME upgraded database via fresh production getDb()
    // under a v5 feature-disabled runtime configuration
    upgradedDb.close();
    vi.resetModules();

    const storageMap: Record<string, unknown> = {};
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
        id: 'forward-fix-drill-ext',
        getURL: (p: string) => `chrome-extension://forward-fix-drill-ext/${p}`,
      },
    });

    let freshDbMod: typeof import('../../src/storage/db') | null = null;
    try {
      freshDbMod = await import('../../src/storage/db');
      const settingsMod = await import('../../src/storage/settings-store');
      const wordRepoMod = await import('../../src/storage/word-repo');
      const sentenceRepoMod = await import('../../src/storage/sentence-repo');
      const pageStateRepoMod = await import('../../src/storage/page-state-repo');
      const glossaryRepoMod = await import('../../src/storage/glossary-repo');
      const revisionRepoMod = await import('../../src/storage/revision-repo');

      await settingsMod.saveSettings({
        persistScopedPreferences: false,
        proactiveAssistEnabled: false,
        budgetConfig: { enabled: false },
      });
      const disabledRuntimeSettings = await settingsMod.loadPublicSettings();
      expect(disabledRuntimeSettings.persistScopedPreferences).toBe(false);
      expect(disabledRuntimeSettings.proactiveAssistEnabled).toBe(false);
      expect(disabledRuntimeSettings.budgetConfig.enabled).toBe(false);

      // Confirm scoped preference persistence stays disabled under forward-fix config
      const afterScopedAttempt = await settingsMod.setScopedPreference({
        scope: 'article',
        scopeKey: drillUrl,
        translationStyle: 'concise',
      });
      expect(afterScopedAttempt.articlePreferences).toEqual({});

      const reopenedDb = await freshDbMod.getDb();
      expect(reopenedDb.version).toBe(5);

      // Step 5a: Legacy word CRUD works cleanly on reopened DB
      const wordsBefore = await wordRepoMod.listWords();
      expect(wordsBefore.some((w) => w.lemma === 'durable')).toBe(true);
      const addedWord = await wordRepoMod.upsertWordSense({
        lemma: 'resilient',
        displayWord: 'resilient',
        wordForm: 'resilient',
        inflections: ['resilient'],
        contextMeaning: '有韧性的',
        nuanceNote: '故障后快速恢复',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Resilient systems survive hotfixes.',
        surroundingParagraph: 'Resilient systems survive hotfixes cleanly.',
        sourceUrl: drillUrl,
        sourceTitle: 'Hotfix Drill',
      });
      expect((await wordRepoMod.getWordByLemma('resilient'))?.id).toBe(addedWord.word.id);
      await wordRepoMod.setWordMuted(addedWord.word.id, true);
      expect((await wordRepoMod.getWordByLemma('resilient'))?.muted).toBe(true);
      await wordRepoMod.deleteWord(addedWord.word.id);
      expect(await wordRepoMod.getWordByLemma('resilient')).toBeUndefined();

      // Step 5b: Legacy sentence CRUD works cleanly on reopened DB
      const sentencesBefore = await sentenceRepoMod.listSentences();
      expect(sentencesBefore.some((s) => s.id === legacySentence.id)).toBe(true);
      const addedSent = await sentenceRepoMod.upsertSentence({
        sentence: 'Forward-fix deployments avoid schema downgrades.',
        translation: '前向修复部署避免了模式降级。',
        surroundingParagraph: 'Forward-fix deployments avoid schema downgrades safely.',
        sourceUrl: drillUrl,
        sourceTitle: 'Hotfix Drill',
        dissection: { coreTrunk: 'deployments avoid downgrades', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      });
      expect((await sentenceRepoMod.getSentenceById(addedSent.entry.id))?.sentence).toBe(
        'Forward-fix deployments avoid schema downgrades.',
      );
      await sentenceRepoMod.setSentenceState(addedSent.entry.id, { userNote: 'hotfix-verified' });
      expect((await sentenceRepoMod.getSentenceById(addedSent.entry.id))?.userNote).toBe(
        'hotfix-verified',
      );
      await sentenceRepoMod.deleteSentence(addedSent.entry.id);
      expect(await sentenceRepoMod.getSentenceById(addedSent.entry.id)).toBeUndefined();

      // Step 5c: Legacy translation cache & page state CRUD works cleanly on reopened DB
      expect(await reopenedDb.get('translationCache', legacyCacheEntry.key)).toEqual(
        legacyCacheEntry,
      );
      const newCacheEntry: TranslationCacheEntry = {
        key: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini:21:cafebabe',
        model: 'gpt-4o-mini',
        providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
        sourceText: 'Forward-fix cache ok.',
        translation: '前向修复缓存正常。',
        createdAt: 1_700_000_020_000,
        lastUsedAt: 1_700_000_020_000,
      };
      await reopenedDb.put('translationCache', newCacheEntry);
      expect(await reopenedDb.get('translationCache', newCacheEntry.key)).toEqual(newCacheEntry);
      await reopenedDb.delete('translationCache', newCacheEntry.key);
      expect(await reopenedDb.get('translationCache', newCacheEntry.key)).toBeUndefined();

      await pageStateRepoMod.savePageTranslationState({
        pageUrl: drillUrl,
        pageTitle: 'Hotfix Drill',
        mode: 'bilingual',
        provider: {
          type: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          model: 'gpt-4o-mini',
          translationStyle: 'standard',
        },
      });
      const savedPageState = await pageStateRepoMod.getPageTranslationState(drillUrl, {
        type: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        translationStyle: 'standard',
      });
      expect(savedPageState?.mode).toBe('bilingual');

      // Step 5d: All v5 records remain safely readable without error
      expect(await glossaryRepoMod.listUserGlossaryEntries()).toEqual([glossaryEntry]);
      expect(await revisionRepoMod.listAllRevisions()).toEqual([revision]);
      expect(await revisionRepoMod.listErrorReports()).toEqual([errorReport]);
    } finally {
      if (freshDbMod) {
        await freshDbMod.resetDbForTest();
      }
      vi.unstubAllGlobals();
    }
  });
});
