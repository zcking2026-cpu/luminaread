import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  it('F-013 forward-fix hotfix drill: keeps DB_VERSION = 5 with zero downgrade failure and preserves all v1-v5 records across hotfix reopen', async () => {
    const db = await getDb();
    expect(db.version).toBe(5);

    const w = makeWord('w-hotfix', 'durable');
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
      pageUrl: 'https://docs.example.com/hotfix',
      style: 'standard',
      occurrenceKey: 'occ-hf',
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
      pageUrl: 'https://docs.example.com/hotfix',
      pageTitle: 'Hotfix',
      style: 'standard',
      category: 'omission_or_truncation',
      sourceText: 'Retry safely',
      translatedText: '重试',
      model: 'gpt-4o-mini',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      createdAt: 1_700_000_000_000,
    };
    const meta: CacheMetaRecord = {
      id: 'singleton',
      nextEpoch: 3,
      globalClearVersion: 0,
      glossaryRevision: 7,
    };

    await db.put('words', w);
    await db.put('cacheMeta', meta);
    await db.put('userGlossary', glossaryEntry);
    await db.put('translationRevisions', revision);
    await db.put('translationErrorReports', errorReport);
    db.close();

    // Simulate a forward-fix hotfix build reopening the same database at DB_VERSION = 5
    // without touching or downgrading the schema version.
    const hotfixDb = await openDB<LuminaSchema>(DB_NAME, DB_VERSION, {
      upgrade() {
        throw new Error('Forward-fix hotfix at same DB_VERSION must not trigger downgrade or upgrade');
      },
    });
    try {
      expect(hotfixDb.version).toBe(5);
      expect(await hotfixDb.get('words', w.id)).toEqual(w);
      expect(await hotfixDb.get('cacheMeta', 'singleton')).toEqual(meta);
      expect(await hotfixDb.get('userGlossary', glossaryEntry.id)).toEqual(glossaryEntry);
      expect(await hotfixDb.get('translationRevisions', revision.id)).toEqual(revision);
      expect(await hotfixDb.get('translationErrorReports', errorReport.id)).toEqual(errorReport);
    } finally {
      hotfixDb.close();
    }
  });
});
