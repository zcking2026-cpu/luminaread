import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DB_NAME,
  DB_UPGRADE_BLOCKED_CODE,
  DB_VERSION,
  getDb,
  resetDbForTest,
  type CacheMetaRecord,
  type PageTranslationState,
  type TranslationCacheEntry,
  type UsageLogEntry,
  type UsageRollupRecord,
} from '../../src/storage/db';
import {
  exportLearningBundleV2,
  getSentenceEntryById,
  listLearningEvents,
  listLearningItems,
  listLearningSources,
  saveSentenceImitation,
  saveSentencePuzzle,
} from '../../src/storage/learning-repo';
import { importBundleFromJson } from '../../src/storage/notebook-import-repo';
import {
  recordSentenceReviewAtomic,
  recordWordEncounterAtomic,
} from '../../src/storage/review-repo';
import { listSentences, upsertSentence } from '../../src/storage/sentence-repo';
import { listWords, upsertWordSense } from '../../src/storage/word-repo';
import {
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type ExportBundleV2,
  type LearningEvent,
  type LearningItem,
  type SentenceLearningPayload,
  type WordSenseLearningPayload,
} from '../../src/shared/types/learning';
import type {
  ExportBundle,
  ReviewLog,
  SentenceEntry,
  WordEntry,
  WordSense,
} from '../../src/shared/types/models';
import type { SentencePuzzle } from '../../src/shared/types/puzzle';
import { normalizePageUrl } from '../../src/shared/utils/url';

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

async function openRawV1Db(): Promise<IDBPDatabase<LegacyV1Schema>> {
  await deleteDB(DB_NAME);
  return openDB<LegacyV1Schema>(DB_NAME, 1, {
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
}

async function openRawV2Db(): Promise<IDBPDatabase<LegacyV2Schema>> {
  await deleteDB(DB_NAME);
  return openDB<LegacyV2Schema>(DB_NAME, 2, {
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
}

async function openRawV3Db(options?: {
  onBlocking?: () => void;
}): Promise<IDBPDatabase<LegacyV3Schema>> {
  await deleteDB(DB_NAME);
  return openDB<LegacyV3Schema>(DB_NAME, 3, {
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

      db.createObjectStore('cacheMeta', { keyPath: 'id' });

      const pageStore = db.createObjectStore('pageTranslationStates', { keyPath: 'pageUrl' });
      pageStore.createIndex('by-updatedAt', 'updatedAt');

      const rollupStore = db.createObjectStore('usageRollups', { keyPath: 'key' });
      rollupStore.createIndex('by-lastUpdatedAt', 'lastUpdatedAt');

      const usageLogStore = db.createObjectStore('usageLogs', { keyPath: 'id' });
      usageLogStore.createIndex('by-pageUrl', 'pageUrl');
      usageLogStore.createIndex('by-createdAt', 'createdAt');
    },
    blocking() {
      options?.onBlocking?.();
    },
  });
}

function makeSense(overrides: Partial<WordSense> = {}): WordSense {
  return {
    senseId: 'sense-1',
    wordForm: 'address',
    phonetic: '/əˈdres/',
    partOfSpeech: 'verb',
    contextMeaning: '处理；着手解决',
    nuanceNote: '常见于正式讨论与工程语境',
    otherSenses: ['演说', '地址'],
    distractors: [{ meaning: '回避', distinctionNote: '含义相反' }],
    originalSentence: 'We must address this bottleneck before launch.',
    surroundingParagraph: 'We must address this bottleneck before launch to preserve latency.',
    sourceUrl: 'https://docs.example.com/guide#sec-1',
    sourceTitle: 'Engineering Guide',
    followUpHistory: [],
    masteryLevel: 1,
    encounterCount: 2,
    lastEncounteredAt: 1_700_000_000_000,
    nextEligibleAt: 1_700_043_200_000,
    muted: false,
    createdAt: 1_699_990_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeWord(overrides: Partial<WordEntry> = {}): WordEntry {
  return {
    id: 'word-1',
    lemma: 'address',
    displayWord: 'address',
    inflections: ['address', 'addressed', 'addressing'],
    senses: [makeSense()],
    muted: false,
    createdAt: 1_699_990_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSentence(overrides: Partial<SentenceEntry> = {}): SentenceEntry {
  return {
    id: 'sent-1',
    sentence: 'Not only did the upgrade preserve old records, but it also stayed atomic.',
    translation: '此次升级不仅保留了旧记录，而且保持了原子性。',
    surroundingParagraph:
      'Not only did the upgrade preserve old records, but it also stayed atomic across retries.',
    sourceUrl: 'https://docs.example.com/migration?id=42&utm_source=feed',
    sourceTitle: 'Migration Architecture',
    dissection: {
      coreTrunk: 'the upgrade preserved old records and stayed atomic',
      clauses: [
        {
          text: 'Not only did the upgrade preserve old records',
          role: '部分倒装分句',
          explanation: 'Not only 置于句首引发助动词 did 提前',
        },
      ],
      grammarPoints: ['Not only... but also... 部分倒装'],
    },
    extensions: {
      patterns: [
        {
          template: 'Not only + aux + S + V, but S also + V',
          explanation: '用于强调递进关系',
        },
      ],
      examples: [
        {
          en: 'Not only did she finish early, but she also wrote tests.',
          zh: '她不仅提前完成，还补齐了测试。',
        },
      ],
      nuanceNote: '书面语强调效果明显',
    },
    followUpHistory: [
      { role: 'user', content: '为什么 did 要提前？', createdAt: 1_700_001_000_000 },
      {
        role: 'assistant',
        content: '因为否定副词短语 Not only 位于句首触发部分倒装。',
        createdAt: 1_700_001_500_000,
      },
    ],
    userNote: '重点掌握倒装结构',
    masteryLevel: 2,
    reviewCount: 3,
    lastReviewedAt: 1_700_010_000_000,
    nextEligibleAt: 1_700_269_200_000,
    muted: false,
    createdAt: 1_699_995_000_000,
    updatedAt: 1_700_010_000_000,
    ...overrides,
  };
}

function makeSamplePuzzle(sentenceId: string): SentencePuzzle {
  return {
    puzzleId: 'puz-structure-1',
    sentenceId,
    type: 'structure',
    prompt: '找出句中触发部分倒装的关键结构。',
    displaySentence: 'Not only did the upgrade preserve old records, but it also stayed atomic.',
    options: [
      { id: 'opt-a', label: 'Not only did ...', explanation: '否定短语前置引发倒装' },
      { id: 'opt-b', label: 'but it also ...', explanation: '正常语序分句' },
    ],
    correctOptionId: 'opt-a',
    hints: ['看句首的引导词', '注意助动词 did 的位置', 'Not only 开头需要部分倒装'],
    walkthrough: '句首 Not only 引发助动词 did 提前至主语 the upgrade 之前。',
  };
}

function spinSyncMs(ms: number): void {
  const start = performance.now();
  while (performance.now() - start < ms) {
    // Intentional synchronous busy-wait to simulate a slow upgrade transaction
  }
}

describe('Phase 4 IndexedDB v1/v2/v3 -> v4 migration drills & ExportBundle v2 round-trip', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  afterEach(async () => {
    await resetDbForTest();
  });

  it('Drill 1 (v1 -> v4): migrates raw v1 words/sentences/reviewLogs losslessly and creates all v2/v3/v4 stores cleanly', async () => {
    const v1 = await openRawV1Db();
    const seededWord = makeWord({
      id: 'w-v1-1',
      lemma: 'candor',
      displayWord: 'candor',
      inflections: ['candor'],
      senses: [
        makeSense({
          senseId: 's-v1-1',
          wordForm: 'candor',
          contextMeaning: '坦率；直言不讳',
          originalSentence: 'Her candor won the room immediately.',
          sourceUrl: 'https://blog.example.com/v1-essay?utm_medium=social',
          sourceTitle: 'V1 Essay',
          masteryLevel: 2,
          encounterCount: 3,
          lastEncounteredAt: 1_700_005_000_000,
          nextEligibleAt: 1_700_264_200_000,
        }),
      ],
    });
    const seededSentence = makeSentence({
      id: 'sent-v1-1',
      sourceUrl: 'https://blog.example.com/v1-essay#para-2',
      sourceTitle: 'V1 Essay',
      masteryLevel: 1,
      reviewCount: 1,
      nextEligibleAt: 1_700_050_000_000,
    });
    const seededWordLog: ReviewLog = {
      id: 'log-v1-word',
      targetType: 'word',
      targetId: 'w-v1-1',
      senseId: 's-v1-1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reviewedAt: 1_700_005_000_000,
    };
    const seededSentLog: ReviewLog = {
      id: 'log-v1-sent',
      targetType: 'sentence',
      targetId: 'sent-v1-1',
      puzzleType: 'structure',
      hintsUsed: 1,
      solved: true,
      reflection: '倒装很清晰',
      reviewedAt: 1_700_006_000_000,
    };

    await v1.put('words', seededWord);
    await v1.put('sentences', seededSentence);
    await v1.put('reviewLogs', seededWordLog);
    await v1.put('reviewLogs', seededSentLog);
    v1.close();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(DB_VERSION).toBe(4);

    // Every v1/v2/v3/v4 store exists cleanly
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
    ] as const) {
      expect(db.objectStoreNames.contains(storeName)).toBe(true);
    }

    // Verify v4 store indexes exist
    const inspectTx = db.transaction(
      ['learningItems', 'learningSources', 'learningEvents', 'translationCache', 'usageLogs'],
      'readonly',
    );
    const itemIndexes = Array.from(inspectTx.objectStore('learningItems').indexNames);
    expect(itemIndexes).toEqual(
      expect.arrayContaining(['by-kind', 'by-lemma', 'by-sourceId', 'by-dueAt', 'by-updatedAt']),
    );
    expect(Array.from(inspectTx.objectStore('learningSources').indexNames)).toContain('by-updatedAt');
    expect(Array.from(inspectTx.objectStore('learningEvents').indexNames)).toEqual(
      expect.arrayContaining(['by-itemId', 'by-reviewedAt', 'by-targetId']),
    );
    expect(Array.from(inspectTx.objectStore('translationCache').indexNames)).toContain('by-lastUsedAt');
    expect(Array.from(inspectTx.objectStore('usageLogs').indexNames)).toEqual(
      expect.arrayContaining(['by-pageUrl', 'by-createdAt']),
    );
    await inspectTx.done;

    // Verify lossless migration into learningItems, learningSources, learningEvents
    const wordItem = await db.get('learningItems', makeWordSenseItemId('w-v1-1', 's-v1-1'));
    expect(wordItem).toBeDefined();
    expect(wordItem?.kind).toBe('word_sense');
    expect(wordItem?.lemma).toBe('candor');
    expect(wordItem?.masteryLevel).toBe(2);
    expect(wordItem?.dueAt).toBe(1_700_264_200_000);
    expect(wordItem?.fsrs.stability).toBe(3);
    expect(wordItem?.fsrs.dueAt).toBe(1_700_264_200_000);
    expect(wordItem?.rawSourceUrl).toBe('https://blog.example.com/v1-essay?utm_medium=social');

    const sentItem = await db.get('learningItems', makeSentenceItemId('sent-v1-1'));
    expect(sentItem).toBeDefined();
    expect(sentItem?.kind).toBe('sentence');
    expect(sentItem?.masteryLevel).toBe(1);
    expect(sentItem?.dueAt).toBe(1_700_050_000_000);
    expect(sentItem?.fsrs.stability).toBe(0.5);

    const normalizedUrl = normalizePageUrl('https://blog.example.com/v1-essay');
    const source = await db.get('learningSources', normalizedUrl);
    expect(source).toBeDefined();
    expect(source?.itemCount).toBe(2);
    expect(source?.normalizedUrl).toBe(normalizedUrl);

    const migratedWordEvt = await db.get('learningEvents', 'event:log-v1-word');
    expect(migratedWordEvt).toMatchObject({
      id: 'event:log-v1-word',
      itemId: makeWordSenseItemId('w-v1-1', 's-v1-1'),
      targetType: 'word',
      targetId: 'w-v1-1',
      senseId: 's-v1-1',
      rating: 4,
      solved: true,
    });

    const migratedSentEvt = await db.get('learningEvents', 'event:log-v1-sent');
    expect(migratedSentEvt).toMatchObject({
      id: 'event:log-v1-sent',
      itemId: makeSentenceItemId('sent-v1-1'),
      targetType: 'sentence',
      targetId: 'sent-v1-1',
      senseId: null,
      rating: 3,
      reflection: '倒装很清晰',
    });

    // Legacy v1 stores remain untouched as read-only snapshots
    expect(await db.get('words', 'w-v1-1')).toEqual(seededWord);
    expect(await db.get('sentences', 'sent-v1-1')).toEqual(seededSentence);
    expect(await db.get('reviewLogs', 'log-v1-word')).toEqual(seededWordLog);
    expect(await db.get('reviewLogs', 'log-v1-sent')).toEqual(seededSentLog);
  });

  it('Drill 2 (v2 -> v4): migrates raw v2 DB preserving translationCache and all learning records losslessly', async () => {
    const v2 = await openRawV2Db();
    const seededWord = makeWord({
      id: 'w-v2-1',
      lemma: 'ephemeral',
      displayWord: 'ephemeral',
      inflections: ['ephemeral'],
      senses: [
        makeSense({
          senseId: 's-v2-1',
          wordForm: 'ephemeral',
          contextMeaning: '短暂的；转瞬即逝的',
          originalSentence: 'Ephemeral caches should never lose user notes.',
          sourceUrl: 'https://news.example.com/v2',
          sourceTitle: 'V2 News',
          masteryLevel: 3,
          encounterCount: 4,
          nextEligibleAt: 1_700_800_000_000,
        }),
      ],
    });
    const seededSentence = makeSentence({
      id: 'sent-v2-1',
      sourceUrl: 'https://news.example.com/v2',
      sourceTitle: 'V2 News',
      masteryLevel: 4,
      reviewCount: 6,
      nextEligibleAt: null,
    });
    const seededLog: ReviewLog = {
      id: 'log-v2-1',
      targetType: 'word',
      targetId: 'w-v2-1',
      senseId: 's-v2-1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 2,
      solved: true,
      reviewedAt: 1_700_020_000_000,
    };
    const seededCache: TranslationCacheEntry = {
      key: 'gpt-4o-mini::legacy-v2-hash',
      model: 'gpt-4o-mini',
      sourceText: 'Legacy v2 paragraph text.',
      translation: '旧版 v2 段落译文。',
      createdAt: 1_699_900_000_000,
      lastUsedAt: 1_699_950_000_000,
    };

    await v2.put('words', seededWord);
    await v2.put('sentences', seededSentence);
    await v2.put('reviewLogs', seededLog);
    await v2.put('translationCache', seededCache);
    v2.close();

    const db = await getDb();
    expect(db.version).toBe(4);
    expect(db.objectStoreNames.contains('cacheMeta')).toBe(true);
    expect(db.objectStoreNames.contains('pageTranslationStates')).toBe(true);
    expect(db.objectStoreNames.contains('usageRollups')).toBe(true);
    expect(db.objectStoreNames.contains('usageLogs')).toBe(true);

    // v2 translationCache entry is completely intact
    expect(await db.get('translationCache', seededCache.key)).toEqual(seededCache);

    // Migrated learning items & mastery 4 -> dueAt: null
    const wordItem = await db.get('learningItems', makeWordSenseItemId('w-v2-1', 's-v2-1'));
    expect(wordItem?.fsrs.stability).toBe(10);
    expect(wordItem?.dueAt).toBe(1_700_800_000_000);

    const sentItem = await db.get('learningItems', makeSentenceItemId('sent-v2-1'));
    expect(sentItem?.masteryLevel).toBe(4);
    expect(sentItem?.fsrs.stability).toBe(30);
    expect(sentItem?.fsrs.dueAt).toBeNull();
    expect(sentItem?.dueAt).toBeNull();

    const evt = await db.get('learningEvents', 'event:log-v2-1');
    expect(evt?.rating).toBe(2); // 2 hints -> Hard (2)
    expect(evt?.itemId).toBe(makeWordSenseItemId('w-v2-1', 's-v2-1'));

    const source = await db.get('learningSources', 'https://news.example.com/v2');
    expect(source?.itemCount).toBe(2);

    // Legacy stores remain untouched
    expect(await db.get('words', 'w-v2-1')).toEqual(seededWord);
    expect(await db.get('sentences', 'sent-v2-1')).toEqual(seededSentence);
    expect(await db.get('reviewLogs', 'log-v2-1')).toEqual(seededLog);
  });

  it('Drill 3 (Full loaded v3 -> v4): preserves all v3 stores untouched, keeps multi-sense #sec-1/#sec-2 distinct while aggregating LearningSource, and handles senseId/null reviewLogs', async () => {
    const v3 = await openRawV3Db();

    // 1. Multi-sense word (`address`) on SAME normalized URL differing by #sec-1 and #sec-2
    const senseSec1 = makeSense({
      senseId: 'sense-sec-1',
      wordForm: 'address',
      contextMeaning: '处理；解决（问题）',
      originalSentence: 'We must address the latency issue first.',
      sourceUrl: 'https://docs.example.com/deep-dive?utm_source=newsletter#sec-1',
      sourceTitle: 'Deep Dive Article',
      userNote: '动词义项：处理问题',
      followUpHistory: [
        { role: 'user', content: '和 tackle 有什么区别？', createdAt: 1_700_000_100_000 },
      ],
      masteryLevel: 1,
      encounterCount: 1,
      lastEncounteredAt: 1_700_000_000_000,
      nextEligibleAt: 1_700_043_200_000,
      createdAt: 1_699_990_000_000,
      updatedAt: 1_700_000_000_000,
    });
    const senseSec2 = makeSense({
      senseId: 'sense-sec-2',
      wordForm: 'addressed',
      contextMeaning: '向……发表演说',
      // Intentionally identical originalSentence to prove #sec-1 vs #sec-2 keeps distinct dedupeKey & LearningItem
      originalSentence: 'We must address the latency issue first.',
      sourceUrl: 'https://docs.example.com/deep-dive?utm_campaign=spring#sec-2',
      sourceTitle: 'Deep Dive Article',
      userNote: '动词义项：发表讲话',
      masteryLevel: 3,
      encounterCount: 4,
      lastEncounteredAt: 1_700_010_000_000,
      nextEligibleAt: 1_700_874_000_000,
      createdAt: 1_699_992_000_000,
      updatedAt: 1_700_010_000_000,
    });
    const multiSenseWord = makeWord({
      id: 'w-address',
      lemma: 'address',
      displayWord: 'address',
      inflections: ['address', 'addressed', 'addressing'],
      senses: [senseSec1, senseSec2],
      createdAt: 1_699_990_000_000,
      updatedAt: 1_700_010_000_000,
    });

    // 2. Sentences with userNote, followUpHistory, masteryLevel, nextEligibleAt
    const activeSentence = makeSentence({
      id: 's-active',
      sourceUrl: 'https://docs.example.com/deep-dive#sec-3',
      sourceTitle: 'Deep Dive Article',
      userNote: '保留完整笔记与追问历史',
      masteryLevel: 2,
      reviewCount: 3,
      lastReviewedAt: 1_700_015_000_000,
      nextEligibleAt: 1_700_274_200_000,
    });
    const masteredSentence = makeSentence({
      id: 's-mastered',
      sentence: 'Resilient systems isolate schema transitions inside a single atomic transaction.',
      translation: '有韧性的系统将模式迁移隔离在单个原子事务内。',
      sourceUrl: 'https://specs.example.com/idb?id=7',
      sourceTitle: 'IDB Spec Notes',
      userNote: '已完全掌握的例句',
      followUpHistory: [
        { role: 'user', content: 'isolate 在这里什么语气？', createdAt: 1_700_002_000_000 },
        { role: 'assistant', content: '强调边界隔离与故障不外溢。', createdAt: 1_700_002_500_000 },
      ],
      masteryLevel: 4,
      reviewCount: 5,
      lastReviewedAt: 1_700_020_000_000,
      nextEligibleAt: null,
    });

    // 3. Legacy reviewLogs WITH senseId AND WITHOUT senseId + sentence log
    const logWithSense: ReviewLog = {
      id: 'rev-word-sense',
      targetType: 'word',
      targetId: 'w-address',
      senseId: 'sense-sec-1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 1,
      solved: true,
      reviewedAt: 1_700_000_000_000,
    };
    const logWithoutSense: ReviewLog = {
      id: 'rev-word-legacy-no-sense',
      targetType: 'word',
      targetId: 'w-address',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: false,
      reflection: 'legacy word-level log without senseId',
      reviewedAt: 1_700_005_000_000,
    };
    const logSentence: ReviewLog = {
      id: 'rev-sent-1',
      targetType: 'sentence',
      targetId: 's-active',
      puzzleType: 'structure',
      hintsUsed: 0,
      solved: true,
      reflection: '主干清楚',
      reviewedAt: 1_700_015_000_000,
    };

    // 4. Full v3 auxiliary stores: translationCache (legacy without markupFormat + modern v1-hl),
    // cacheMeta, pageTranslationStates, usageRollups, usageLogs
    const legacyCacheEntry: TranslationCacheEntry = {
      key: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini::legacy-no-markup',
      model: 'gpt-4o-mini',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      sourceText: 'Legacy plain paragraph without markupFormat.',
      translation: '不含 markupFormat 的旧版缓存译文。',
      createdAt: 1_699_980_000_000,
      lastUsedAt: 1_700_000_000_000,
    };
    const modernCacheEntry: TranslationCacheEntry = {
      key: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini::modern-v1-hl',
      model: 'gpt-4o-mini',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      sourceText: 'Modern paragraph with <hl>inline highlight</hl>.',
      translation: '带 <hl>行内高亮</hl> 的新版译文。',
      markupFormat: 'v1-hl',
      createdAt: 1_699_985_000_000,
      lastUsedAt: 1_700_001_000_000,
    };
    const cacheMetaRecord: CacheMetaRecord = {
      id: 'singleton',
      nextEpoch: 7,
      globalClearVersion: 2,
      clearedEpochsByUrl: { 'https://old.example.com/page': 4 },
      evictedClearedEpochWatermark: 1,
      activeProfileFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      activeProfileGeneration: 3,
    };
    const pageStateRecord: PageTranslationState = {
      pageUrl: 'https://docs.example.com/deep-dive',
      pageTitle: 'Deep Dive Article',
      mode: 'bilingual',
      providerFingerprint: 'openai-compatible|https://api.example.com/v1|gpt-4o-mini',
      model: 'gpt-4o-mini',
      cacheEpoch: 6,
      cachedKeys: [legacyCacheEntry.key, modernCacheEntry.key],
      pageOverrides: { [modernCacheEntry.key]: '覆盖译文' },
      styleBuckets: {
        standard: {
          cacheEpoch: 6,
          cachedKeys: [legacyCacheEntry.key, modernCacheEntry.key],
          pageOverrides: { [modernCacheEntry.key]: '覆盖译文' },
          overrideMarkupFormats: { [modernCacheEntry.key]: 'v1-hl' },
          updatedAt: 1_700_002_000_000,
        },
      },
      updatedAt: 1_700_002_000_000,
    };
    const usageRollupRecord: UsageRollupRecord = {
      key: 'global',
      scope: 'global',
      pageUrl: '',
      pageTitle: '',
      promptTokens: 1200,
      completionTokens: 450,
      totalTokens: 1650,
      estimatedCostUsd: 0.0012,
      pricedRequestCount: 3,
      localFreeRequestCount: 0,
      unpricedRequestCount: 0,
      apiUsageRequestCount: 3,
      estimatedUsageRequestCount: 0,
      unknownOutcomeCount: 0,
      requestCount: 3,
      cacheHitCount: 5,
      savedEstimatedTokens: 900,
      lastModel: 'gpt-4o-mini',
      lastUpdatedAt: 1_700_003_000_000,
    };
    const usageLogRecord: UsageLogEntry = {
      id: 'usage-log-v3-1',
      pageUrl: 'https://docs.example.com/deep-dive',
      pageTitle: 'Deep Dive Article',
      model: 'gpt-4o-mini',
      kind: 'TRANSLATE_BATCH',
      promptTokens: 400,
      completionTokens: 150,
      totalTokens: 550,
      usageSource: 'api',
      estimatedCostUsd: 0.0004,
      pricingStatus: 'priced',
      cacheHitCount: 2,
      savedEstimatedTokens: 300,
      createdAt: 1_700_003_000_000,
    };

    await v3.put('words', multiSenseWord);
    await v3.put('sentences', activeSentence);
    await v3.put('sentences', masteredSentence);
    await v3.put('reviewLogs', logWithSense);
    await v3.put('reviewLogs', logWithoutSense);
    await v3.put('reviewLogs', logSentence);
    await v3.put('translationCache', legacyCacheEntry);
    await v3.put('translationCache', modernCacheEntry);
    await v3.put('cacheMeta', cacheMetaRecord);
    await v3.put('pageTranslationStates', pageStateRecord);
    await v3.put('usageRollups', usageRollupRecord);
    await v3.put('usageLogs', usageLogRecord);
    v3.close();

    // Upgrade to v4
    const db = await getDb();
    expect(db.version).toBe(4);

    // Verify exact primary keys for multi-sense word items (BOTH kept distinct!)
    const itemSec1Key = `word_sense:${multiSenseWord.id}:${senseSec1.senseId}`;
    const itemSec2Key = `word_sense:${multiSenseWord.id}:${senseSec2.senseId}`;
    const itemSec1 = await db.get('learningItems', itemSec1Key);
    const itemSec2 = await db.get('learningItems', itemSec2Key);
    expect(itemSec1).toBeDefined();
    expect(itemSec2).toBeDefined();
    expect(itemSec1?.id).toBe(itemSec1Key);
    expect(itemSec2?.id).toBe(itemSec2Key);
    expect(itemSec1?.rawSourceUrl).toBe(senseSec1.sourceUrl);
    expect(itemSec2?.rawSourceUrl).toBe(senseSec2.sourceUrl);
    expect(itemSec1?.dedupeKey).toBe(
      makeWordSenseDedupeKey('address', senseSec1.sourceUrl, senseSec1.originalSentence),
    );
    expect(itemSec2?.dedupeKey).toBe(
      makeWordSenseDedupeKey('address', senseSec2.sourceUrl, senseSec2.originalSentence),
    );
    expect(itemSec1?.dedupeKey).not.toBe(itemSec2?.dedupeKey);
    expect((itemSec1?.payload as WordSenseLearningPayload).userNote).toBe('动词义项：处理问题');
    expect((itemSec2?.payload as WordSenseLearningPayload).userNote).toBe('动词义项：发表讲话');
    expect(itemSec1?.dueAt).toBe(senseSec1.nextEligibleAt);
    expect(itemSec2?.dueAt).toBe(senseSec2.nextEligibleAt);

    // Verify LearningSource aggregates BOTH #sec-1 and #sec-2 (plus #sec-3 sentence) into 1 normalized source!
    const expectedDeepDiveSourceId = normalizePageUrl('https://docs.example.com/deep-dive');
    expect(itemSec1?.sourceId).toBe(expectedDeepDiveSourceId);
    expect(itemSec2?.sourceId).toBe(expectedDeepDiveSourceId);
    const deepDiveSource = await db.get('learningSources', expectedDeepDiveSourceId);
    expect(deepDiveSource).toBeDefined();
    expect(deepDiveSource?.normalizedUrl).toBe(expectedDeepDiveSourceId);
    expect(deepDiveSource?.itemCount).toBe(3); // 2 address senses + 1 activeSentence on same normalized URL
    expect(deepDiveSource!.itemCount).toBeGreaterThanOrEqual(2);

    // Projection via listWords preserves both senses under single WordEntry
    const projectedWords = await listWords();
    expect(projectedWords).toHaveLength(1);
    expect(projectedWords[0].senses.map((s) => s.senseId)).toEqual(['sense-sec-1', 'sense-sec-2']);
    expect(projectedWords[0].senses[0].sourceUrl).toBe(senseSec1.sourceUrl);
    expect(projectedWords[0].senses[1].sourceUrl).toBe(senseSec2.sourceUrl);

    // Verify exact sentence keys and preserved userNote, followUpHistory, masteryLevel, nextEligibleAt
    const activeSentKey = `sentence:${activeSentence.id}`;
    const masteredSentKey = `sentence:${masteredSentence.id}`;
    const activeSentItem = await db.get('learningItems', activeSentKey);
    const masteredSentItem = await db.get('learningItems', masteredSentKey);
    expect(activeSentItem).toBeDefined();
    expect(activeSentItem?.masteryLevel).toBe(2);
    expect(activeSentItem?.dueAt).toBe(activeSentence.nextEligibleAt);
    expect(activeSentItem?.fsrs.dueAt).toBe(activeSentence.nextEligibleAt);
    expect(activeSentItem?.dedupeKey).toBe(
      makeSentenceDedupeKey(activeSentence.sourceUrl, activeSentence.sentence),
    );
    const activeSentPayload = activeSentItem?.payload as SentenceLearningPayload;
    expect(activeSentPayload.userNote).toBe(activeSentence.userNote);
    expect(activeSentPayload.followUpHistory).toEqual(activeSentence.followUpHistory);

    expect(masteredSentItem).toBeDefined();
    expect(masteredSentItem?.masteryLevel).toBe(4);
    expect(masteredSentItem?.dueAt).toBeNull();
    expect(masteredSentItem?.fsrs.dueAt).toBeNull();
    expect((masteredSentItem?.payload as SentenceLearningPayload).userNote).toBe('已完全掌握的例句');
    expect((masteredSentItem?.payload as SentenceLearningPayload).followUpHistory).toEqual(
      masteredSentence.followUpHistory,
    );

    // Verify exact LearningEvent keys & senseId/itemId null handling
    const evtWithSense = await db.get('learningEvents', `event:${logWithSense.id}`);
    expect(evtWithSense).toEqual<LearningEvent>({
      id: `event:${logWithSense.id}`,
      itemId: itemSec1Key,
      targetType: 'word',
      targetId: 'w-address',
      senseId: 'sense-sec-1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 1,
      solved: true,
      rating: 3,
      reviewedAt: logWithSense.reviewedAt,
    });

    const evtWithoutSense = await db.get('learningEvents', `event:${logWithoutSense.id}`);
    expect(evtWithoutSense).toEqual<LearningEvent>({
      id: `event:${logWithoutSense.id}`,
      itemId: null,
      targetType: 'word',
      targetId: 'w-address',
      senseId: null,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: false,
      rating: 1,
      reflection: 'legacy word-level log without senseId',
      reviewedAt: logWithoutSense.reviewedAt,
    });

    const evtSentence = await db.get('learningEvents', `event:${logSentence.id}`);
    expect(evtSentence).toEqual<LearningEvent>({
      id: `event:${logSentence.id}`,
      itemId: activeSentKey,
      targetType: 'sentence',
      targetId: 's-active',
      senseId: null,
      puzzleType: 'structure',
      hintsUsed: 0,
      solved: true,
      rating: 4,
      reflection: '主干清楚',
      reviewedAt: logSentence.reviewedAt,
    });

    // Verify EVERY untouched v3 operational store is 100% unchanged
    expect(await db.get('translationCache', legacyCacheEntry.key)).toEqual(legacyCacheEntry);
    expect((await db.get('translationCache', legacyCacheEntry.key))?.markupFormat).toBeUndefined();
    expect(await db.get('translationCache', modernCacheEntry.key)).toEqual(modernCacheEntry);
    expect((await db.get('translationCache', modernCacheEntry.key))?.markupFormat).toBe('v1-hl');
    expect(await db.get('cacheMeta', 'singleton')).toEqual(cacheMetaRecord);
    expect(await db.get('pageTranslationStates', pageStateRecord.pageUrl)).toEqual(pageStateRecord);
    expect(await db.get('usageRollups', 'global')).toEqual(usageRollupRecord);
    expect(await db.get('usageLogs', usageLogRecord.id)).toEqual(usageLogRecord);

    // Verify legacy read-only snapshot stores remain 100% untouched
    expect(await db.get('words', multiSenseWord.id)).toEqual(multiSenseWord);
    expect(await db.get('sentences', activeSentence.id)).toEqual(activeSentence);
    expect(await db.get('sentences', masteredSentence.id)).toEqual(masteredSentence);
    expect(await db.get('reviewLogs', logWithSense.id)).toEqual(logWithSense);
    expect(await db.get('reviewLogs', logWithoutSense.id)).toEqual(logWithoutSense);
    expect(await db.get('reviewLogs', logSentence.id)).toEqual(logSentence);
  });

  it('Drill 4 (Mid-migration failure self-healing): aborts atomically on 2nd learningItems.put failure leaving DB at v3, then cleanly upgrades to v4 on retry', async () => {
    const v3 = await openRawV3Db();
    const word1 = makeWord({
      id: 'w-heal-1',
      lemma: 'atomic',
      displayWord: 'atomic',
      inflections: ['atomic'],
      senses: [
        makeSense({
          senseId: 's-heal-1',
          wordForm: 'atomic',
          originalSentence: 'Atomic commits never leave partial state.',
          sourceUrl: 'https://heal.example.com/a',
          sourceTitle: 'Heal A',
        }),
        makeSense({
          senseId: 's-heal-2',
          wordForm: 'atomic',
          originalSentence: 'Atomic operations roll back completely on error.',
          sourceUrl: 'https://heal.example.com/a#part-2',
          sourceTitle: 'Heal A',
        }),
      ],
    });
    const word2 = makeWord({
      id: 'w-heal-2',
      lemma: 'durable',
      displayWord: 'durable',
      inflections: ['durable'],
      senses: [
        makeSense({
          senseId: 's-heal-3',
          wordForm: 'durable',
          originalSentence: 'Durable writes survive crashes.',
          sourceUrl: 'https://heal.example.com/b',
          sourceTitle: 'Heal B',
        }),
      ],
    });
    const sent1 = makeSentence({
      id: 'sent-heal-1',
      sourceUrl: 'https://heal.example.com/b',
      sourceTitle: 'Heal B',
    });
    const log1: ReviewLog = {
      id: 'log-heal-1',
      targetType: 'word',
      targetId: 'w-heal-1',
      senseId: 's-heal-1',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reviewedAt: 1_700_050_000_000,
    };

    await v3.put('words', word1);
    await v3.put('words', word2);
    await v3.put('sentences', sent1);
    await v3.put('reviewLogs', log1);
    v3.close();

    // Inject failure on 2nd write to 'learningItems'
    const originalPut = IDBObjectStore.prototype.put;
    let learningItemsPutCount = 0;
    IDBObjectStore.prototype.put = function injectedMigrationPut(
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'learningItems') {
        learningItemsPutCount += 1;
        if (learningItemsPutCount === 2) {
          throw new DOMException('Simulated mid-migration learningItems put failure', 'AbortError');
        }
      }
      return originalPut.call(this, value, key);
    };

    try {
      await expect(getDb()).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    expect(learningItemsPutCount).toBe(2);

    // Probe raw DB without specifying version -> MUST remain cleanly rolled back at v3
    const probeV3 = await openDB(DB_NAME);
    try {
      expect(probeV3.version).toBe(3);
      expect(probeV3.objectStoreNames.contains('learningItems')).toBe(false);
      expect(probeV3.objectStoreNames.contains('learningSources')).toBe(false);
      expect(probeV3.objectStoreNames.contains('learningEvents')).toBe(false);
      expect(await probeV3.count('words')).toBe(2);
      expect(await probeV3.count('sentences')).toBe(1);
      expect(await probeV3.count('reviewLogs')).toBe(1);
    } finally {
      probeV3.close();
    }

    // Retry getDb() after restoring put -> self-heals cleanly to v4 with 100% of records present
    const recovered = await getDb();
    expect(recovered.version).toBe(4);
    expect(await recovered.count('learningItems')).toBe(4); // 3 senses + 1 sentence
    expect(await recovered.count('learningSources')).toBe(2); // heal.example.com/a + /b
    expect(await recovered.count('learningEvents')).toBe(1);
    expect(await recovered.get('learningItems', makeWordSenseItemId('w-heal-1', 's-heal-1'))).toBeDefined();
    expect(await recovered.get('learningItems', makeWordSenseItemId('w-heal-1', 's-heal-2'))).toBeDefined();
    expect(await recovered.get('learningItems', makeWordSenseItemId('w-heal-2', 's-heal-3'))).toBeDefined();
    expect(await recovered.get('learningItems', makeSentenceItemId('sent-heal-1'))).toBeDefined();
    expect(await recovered.get('learningEvents', 'event:log-heal-1')).toBeDefined();
  });

  it('Drill 5 (blocked() timer fix): does not spuriously fail long active upgrades, clears timer when upgrade starts, and fails/recovers cleanly when genuinely blocked', async () => {
    // Part A: Active upgrade taking longer than openTimeoutMs (20ms) with 250-item v3->v4 backfill succeeds
    const v3Slow = await openRawV3Db();
    {
      const tx = v3Slow.transaction(['words', 'sentences'], 'readwrite');
      const wordStore = tx.objectStore('words');
      const sentStore = tx.objectStore('sentences');
      for (let i = 0; i < 100; i += 1) {
        void wordStore.put(
          makeWord({
            id: `w-slow-${i}`,
            lemma: `slowword${i}`,
            displayWord: `slowword${i}`,
            inflections: [`slowword${i}`],
            senses: [
              makeSense({
                senseId: `s-${i}-a`,
                wordForm: `slowword${i}`,
                originalSentence: `Slow sentence A ${i}`,
                sourceUrl: `https://slow.example.com/page-${i % 10}#a`,
                sourceTitle: `Slow Page ${i % 10}`,
              }),
              makeSense({
                senseId: `s-${i}-b`,
                wordForm: `slowword${i}`,
                originalSentence: `Slow sentence B ${i}`,
                sourceUrl: `https://slow.example.com/page-${i % 10}#b`,
                sourceTitle: `Slow Page ${i % 10}`,
              }),
            ],
          }),
        );
      }
      for (let i = 0; i < 50; i += 1) {
        void sentStore.put(
          makeSentence({
            id: `sent-slow-${i}`,
            sentence: `Long migration backfill sentence number ${i}.`,
            sourceUrl: `https://slow.example.com/page-${i % 10}`,
            sourceTitle: `Slow Page ${i % 10}`,
          }),
        );
      }
      await tx.done;
    }
    v3Slow.close();

    // Ensure the active upgrade measurably exceeds openTimeoutMs (20ms) even on fast CPUs
    const originalPut = IDBObjectStore.prototype.put;
    let delayedOnce = false;
    IDBObjectStore.prototype.put = function slowMigrationPut(
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'learningItems' && !delayedOnce) {
        delayedOnce = true;
        spinSyncMs(45);
      }
      return originalPut.call(this, value, key);
    };

    let elapsedMs = 0;
    try {
      const start = performance.now();
      const db = await getDb({ openTimeoutMs: 20 });
      elapsedMs = performance.now() - start;

      expect(db.version).toBe(4);
      expect(elapsedMs).toBeGreaterThanOrEqual(35);
      expect(await db.count('learningItems')).toBe(250);
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Part B: Transiently blocked connection fires blocked(), closes before timeout, upgrade() clears timer,
    // and slow upgrade (> openTimeoutMs) still succeeds without spurious DB_UPGRADE_BLOCKED!
    await resetDbForTest();
    let transientBlocker: IDBPDatabase<LegacyV3Schema> | null = null;
    let blockingNotified = false;
    transientBlocker = await openRawV3Db({
      onBlocking() {
        blockingNotified = true;
        // Delay closing asynchronously so blocked() fires first, then unblock before openTimeoutMs (120ms)
        setTimeout(() => {
          transientBlocker?.close();
          transientBlocker = null;
        }, 15);
      },
    });
    await transientBlocker.put(
      'words',
      makeWord({ id: 'w-transient', lemma: 'transient', displayWord: 'transient' }),
    );

    let transientDelayed = false;
    IDBObjectStore.prototype.put = function slowAfterUnblockPut(
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'learningItems' && !transientDelayed) {
        transientDelayed = true;
        spinSyncMs(140); // Longer than openTimeoutMs=80, proving clearBlockedTimer() ran in upgrade()
      }
      return originalPut.call(this, value, key);
    };
    try {
      const unblockedDb = await getDb({ openTimeoutMs: 80 });
      expect(blockingNotified).toBe(true);
      expect(unblockedDb.version).toBe(4);
      expect(await unblockedDb.count('learningItems')).toBe(1);
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      transientBlocker?.close();
    }

    // Part C: Genuinely blocked v3 connection (never closes on versionchange) rejects with DB_UPGRADE_BLOCKED
    // and recovers cleanly after closing the blocker
    await resetDbForTest();
    const stubbornV3 = await openRawV3Db();
    try {
      await stubbornV3.put(
        'words',
        makeWord({
          id: 'w-blocked',
          lemma: 'stubborn',
          displayWord: 'stubborn',
          inflections: ['stubborn'],
          senses: [
            makeSense({
              senseId: 's-blocked',
              wordForm: 'stubborn',
              originalSentence: 'A stubborn open tab blocks upgrade until closed.',
            }),
          ],
        }),
      );

      await expect(getDb({ openTimeoutMs: 40 })).rejects.toMatchObject({
        code: DB_UPGRADE_BLOCKED_CODE,
      });
    } finally {
      stubbornV3.close();
    }

    // Wait briefly so any late-resolving stale handle from the timed-out attempt closes cleanly
    await new Promise((resolve) => setTimeout(resolve, 25));

    const recovered = await getDb();
    expect(recovered.version).toBe(4);
    expect(await recovered.count('learningItems')).toBe(1);
    expect(
      await recovered.get('learningItems', makeWordSenseItemId('w-blocked', 's-blocked')),
    ).toBeDefined();
  });

  it('Drill 6 (Large-DB migration benchmark): migrates 400 words x 2 senses + 200 sentences + 400 reviewLogs accurately in < 5,000 ms', async () => {
    const v3 = await openRawV3Db();
    const baseTime = 1_700_000_000_000;

    const tx = v3.transaction(['words', 'sentences', 'reviewLogs'], 'readwrite');
    const wordStore = tx.objectStore('words');
    const sentStore = tx.objectStore('sentences');
    const logStore = tx.objectStore('reviewLogs');

    for (let i = 0; i < 400; i += 1) {
      const wordId = `w-bench-${i}`;
      const lemma = `benchword${i}`;
      const pageUrl = `https://bench.example.com/article-${i % 25}`;
      void wordStore.put(
        makeWord({
          id: wordId,
          lemma,
          displayWord: lemma,
          inflections: [lemma, `${lemma}s`],
          senses: [
            makeSense({
              senseId: `sense-${i}-1`,
              wordForm: lemma,
              contextMeaning: `义项一-${i}`,
              originalSentence: `Benchmark word ${i} context one.`,
              sourceUrl: `${pageUrl}#s1`,
              sourceTitle: `Bench Article ${i % 25}`,
              masteryLevel: i % 5,
              encounterCount: i % 6,
              lastEncounteredAt: baseTime + i * 1000,
              nextEligibleAt: i % 5 === 4 ? null : baseTime + (i + 10) * 1000,
              createdAt: baseTime + i,
              updatedAt: baseTime + i * 1000,
            }),
            makeSense({
              senseId: `sense-${i}-2`,
              wordForm: `${lemma}s`,
              contextMeaning: `义项二-${i}`,
              originalSentence: `Benchmark word ${i} context two.`,
              sourceUrl: `${pageUrl}#s2`,
              sourceTitle: `Bench Article ${i % 25}`,
              masteryLevel: (i + 1) % 5,
              encounterCount: (i + 2) % 6,
              lastEncounteredAt: baseTime + i * 1000 + 500,
              nextEligibleAt: (i + 1) % 5 === 4 ? null : baseTime + (i + 20) * 1000,
              createdAt: baseTime + i + 1,
              updatedAt: baseTime + i * 1000 + 500,
            }),
          ],
          createdAt: baseTime + i,
          updatedAt: baseTime + i * 1000 + 500,
        }),
      );

      // 400 reviewLogs (alternating word-with-sense, word-without-sense, and sentence)
      if (i % 3 === 0) {
        void logStore.put({
          id: `log-bench-${i}`,
          targetType: 'word',
          targetId: wordId,
          senseId: `sense-${i}-1`,
          puzzleType: 'in-page-meaning',
          hintsUsed: i % 3,
          solved: true,
          reviewedAt: baseTime + i * 2000,
        });
      } else if (i % 3 === 1) {
        void logStore.put({
          id: `log-bench-${i}`,
          targetType: 'word',
          targetId: wordId,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: false,
          reviewedAt: baseTime + i * 2000,
        });
      } else {
        void logStore.put({
          id: `log-bench-${i}`,
          targetType: 'sentence',
          targetId: `sent-bench-${i % 200}`,
          puzzleType: 'structure',
          hintsUsed: 1,
          solved: true,
          reviewedAt: baseTime + i * 2000,
        });
      }
    }

    for (let i = 0; i < 200; i += 1) {
      void sentStore.put(
        makeSentence({
          id: `sent-bench-${i}`,
          sentence: `Benchmark sentence ${i} validates bulk migration throughput.`,
          sourceUrl: `https://bench.example.com/article-${i % 25}?utm_source=bench`,
          sourceTitle: `Bench Article ${i % 25}`,
          masteryLevel: i % 5,
          reviewCount: i % 4,
          lastReviewedAt: baseTime + i * 1500,
          nextEligibleAt: i % 5 === 4 ? null : baseTime + (i + 30) * 1500,
          createdAt: baseTime + i,
          updatedAt: baseTime + i * 1500,
        }),
      );
    }
    await tx.done;
    v3.close();

    const start = performance.now();
    const db = await getDb();
    const elapsedMs = performance.now() - start;

    expect(db.version).toBe(4);
    expect(elapsedMs).toBeLessThan(5_000);

    const allWordItems = await db.getAllFromIndex('learningItems', 'by-kind', 'word_sense');
    const allSentenceItems = await db.getAllFromIndex('learningItems', 'by-kind', 'sentence');
    const allEvents = await db.getAll('learningEvents');
    const allSources = await db.getAll('learningSources');

    expect(allWordItems).toHaveLength(800);
    expect(allSentenceItems).toHaveLength(200);
    expect(await db.count('learningItems')).toBe(1_000);
    expect(allEvents).toHaveLength(400);
    expect(allSources).toHaveLength(25);
    expect(allSources.reduce((sum, s) => sum + s.itemCount, 0)).toBe(1_000);

    // Spot-check boundary items & events
    const firstWordSense = await db.get(
      'learningItems',
      makeWordSenseItemId('w-bench-0', 'sense-0-1'),
    );
    const lastWordSense = await db.get(
      'learningItems',
      makeWordSenseItemId('w-bench-399', 'sense-399-2'),
    );
    const lastSentence = await db.get('learningItems', makeSentenceItemId('sent-bench-199'));
    expect(firstWordSense?.lemma).toBe('benchword0');
    expect(lastWordSense?.lemma).toBe('benchword399');
    expect(lastSentence?.masteryLevel).toBe(4);
    expect(lastSentence?.dueAt).toBeNull();

    const firstEvt = await db.get('learningEvents', 'event:log-bench-0');
    const wordLevelEvt = await db.get('learningEvents', 'event:log-bench-1');
    const sentEvt = await db.get('learningEvents', 'event:log-bench-2');
    expect(firstEvt?.itemId).toBe(makeWordSenseItemId('w-bench-0', 'sense-0-1'));
    expect(wordLevelEvt?.itemId).toBeNull();
    expect(wordLevelEvt?.senseId).toBeNull();
    expect(sentEvt?.itemId).toBe(makeSentenceItemId('sent-bench-2'));
  });

  it('Drill 7 (ExportBundle v2 & v1 round-trip): round-trips FSRS state, cachedPuzzles, imitations, learningSources, learningEvents, sanitizes javascript: URLs, and imports v1 backups', async () => {
    const tCreate = 1_700_000_000_000;
    const tPuzzle = 1_700_000_100_000;
    const tImit = 1_700_000_200_000;
    const tReview = 1_700_000_300_000;
    const tExport = 1_700_000_400_000;

    // 1. Seed rich v4 data: word, sentence, cachedPuzzle, imitation, and atomic FSRS reviews
    const { word, sense } = await upsertWordSense(
      {
        lemma: 'lucid',
        displayWord: 'lucid',
        wordForm: 'lucid',
        inflections: ['lucid', 'lucidly'],
        phonetic: '/ˈluːsɪd/',
        partOfSpeech: 'adj.',
        contextMeaning: '清晰易懂的；条理分明的',
        nuanceNote: '常用于形容表达与写作清晰透彻',
        otherSenses: ['神志清醒的'],
        distractors: [{ meaning: '晦涩的', distinctionNote: '反义词' }],
        originalSentence: 'Her lucid explanation clarified the entire migration design.',
        surroundingParagraph: 'Her lucid explanation clarified the entire migration design quickly.',
        sourceUrl: 'https://handbook.example.com/fsrs?id=9&utm_source=x#intro',
        sourceTitle: 'FSRS Handbook',
      },
      tCreate,
    );

    const { entry: sentence } = await upsertSentence(
      {
        sentence: 'Not only did the upgrade preserve old records, but it also stayed atomic.',
        translation: '此次升级不仅保留了旧记录，而且保持了原子性。',
        surroundingParagraph:
          'Not only did the upgrade preserve old records, but it also stayed atomic.',
        sourceUrl: 'https://handbook.example.com/fsrs?id=9#section-2',
        sourceTitle: 'FSRS Handbook',
        dissection: {
          coreTrunk: 'the upgrade preserved old records and stayed atomic',
          clauses: [
            {
              text: 'Not only did the upgrade preserve old records',
              role: '倒装分句',
              explanation: 'Not only 置首引发部分倒装',
            },
          ],
          grammarPoints: ['Not only... but also...'],
        },
        extensions: {
          patterns: [{ template: 'Not only + aux + S + V, but S also + V', explanation: '递进强调' }],
          examples: [
            {
              en: 'Not only did it compile, but it also passed every invariant.',
              zh: '它不仅编译通过，还满足了每条不变量。',
            },
          ],
        },
      },
      tCreate,
    );

    const samplePuzzle = makeSamplePuzzle(sentence.id);
    await saveSentencePuzzle(sentence.id, samplePuzzle, tPuzzle);
    const savedImitation = await saveSentenceImitation(
      sentence.id,
      'Not only did the backup export FSRS state, but it also restored cached puzzles.',
      '倒装语序准确，动词时态一致，表达自然。',
      tImit,
    );
    expect(savedImitation).not.toBeNull();

    const wordReview = await recordWordEncounterAtomic({
      wordId: word.id,
      senseId: sense.senseId,
      solved: true,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      clientOpId: 'op-v2-word-review',
      now: tReview,
    });
    const sentReview = await recordSentenceReviewAtomic({
      sentenceId: sentence.id,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 1,
      reflection: '一次提示完成倒装拆解',
      clientOpId: 'op-v2-sent-review',
      now: tReview + 1_000,
    });

    // 2. Export v2 bundle and capture expected pre-wipe state
    const bundleV2 = await exportLearningBundleV2(tExport);
    expect(bundleV2.version).toBe(2);
    expect(bundleV2.exportedAt).toBe(tExport);
    expect(bundleV2.words).toHaveLength(1);
    expect(bundleV2.sentences).toHaveLength(1);
    expect(bundleV2.learningItems).toHaveLength(2);
    expect(bundleV2.learningSources).toHaveLength(1);
    expect(bundleV2.learningSources[0].itemCount).toBe(2);
    expect(bundleV2.learningEvents).toHaveLength(2);

    const serializedV2 = JSON.stringify(bundleV2);

    // 3. Wipe DB and import v2 bundle back from JSON
    await resetDbForTest();
    expect(await listLearningItems()).toHaveLength(0);

    const v2ImportRes = await importBundleFromJson(serializedV2);
    expect(v2ImportRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    // 4. Verify FSRS card state, cachedPuzzles, imitations, learningSources, and learningEvents restored cleanly
    const restoredSentence = await getSentenceEntryById(sentence.id);
    expect(restoredSentence).toBeDefined();
    expect(restoredSentence?.fsrs).toEqual(sentReview.entry.fsrs);
    expect(restoredSentence?.masteryLevel).toBe(sentReview.entry.masteryLevel);
    expect(restoredSentence?.reviewCount).toBe(1);
    expect(restoredSentence?.cachedPuzzles).toEqual({
      structure: {
        puzzle: samplePuzzle,
        generatedAt: tPuzzle,
        lastAttemptedAt: tReview + 1_000,
      },
    });
    expect(restoredSentence?.imitations).toEqual([savedImitation]);

    const restoredWords = await listWords();
    expect(restoredWords).toHaveLength(1);
    expect(restoredWords[0].senses[0].fsrs).toEqual(wordReview.sense.fsrs);
    expect(restoredWords[0].senses[0].sourceUrl).toBe(
      'https://handbook.example.com/fsrs?id=9&utm_source=x#intro',
    );

    const restoredSources = await listLearningSources();
    expect(restoredSources).toHaveLength(1);
    expect(restoredSources[0].id).toBe('https://handbook.example.com/fsrs?id=9');
    expect(restoredSources[0].itemCount).toBe(2);

    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(2);
    const restoredSentEvt = restoredEvents.find((e) => e.id === 'op:op-v2-sent-review');
    expect(restoredSentEvt).toMatchObject({
      itemId: makeSentenceItemId(sentence.id),
      targetType: 'sentence',
      targetId: sentence.id,
      senseId: null,
      hintsUsed: 1,
      solved: true,
      rating: 3,
      reflection: '一次提示完成倒装拆解',
    });
    const restoredWordEvt = restoredEvents.find((e) => e.id === 'op:op-v2-word-review');
    expect(restoredWordEvt).toMatchObject({
      itemId: makeWordSenseItemId(word.id, sense.senseId),
      targetType: 'word',
      targetId: word.id,
      senseId: sense.senseId,
      rating: 4,
    });

    // 5. Unsafe javascript: URLs in a v2 bundle are sanitized cleanly
    await resetDbForTest();
    const unsafeBundleV2: ExportBundleV2 = {
      ...bundleV2,
      words: bundleV2.words.map((w) => ({
        ...w,
        senses: w.senses.map((s) => ({ ...s, sourceUrl: 'javascript:alert(1)' })),
      })),
      sentences: bundleV2.sentences.map((s) => ({
        ...s,
        sourceUrl: 'javascript:void(document.cookie)',
      })),
      learningItems: bundleV2.learningItems.map((li): LearningItem => ({
        ...li,
        rawSourceUrl: 'javascript:alert(2)',
      })),
      learningSources: bundleV2.learningSources.map((src) => ({
        ...src,
        normalizedUrl: 'javascript:alert(3)',
      })),
    };

    const unsafeImportRes = await importBundleFromJson(JSON.stringify(unsafeBundleV2));
    expect(unsafeImportRes.wordsAdded).toBe(1);
    expect(unsafeImportRes.sentencesAdded).toBe(1);
    expect(unsafeImportRes.sanitizedUrlsCount).toBeGreaterThanOrEqual(4);

    const sanitizedItems = await listLearningItems();
    expect(sanitizedItems).toHaveLength(2);
    for (const item of sanitizedItems) {
      expect(item.rawSourceUrl).toBe('');
      expect(item.sourceId).toBe(UNKNOWN_LEARNING_SOURCE_ID);
    }
    const sanitizedSources = await listLearningSources();
    expect(sanitizedSources).toHaveLength(1);
    expect(sanitizedSources[0].id).toBe(UNKNOWN_LEARNING_SOURCE_ID);
    expect(sanitizedSources[0].normalizedUrl).toBe('');
    expect(sanitizedSources[0].itemCount).toBe(2);

    // 6. Legacy ExportBundle v1 (no learningItems/learningSources/learningEvents/fsrs) still imports cleanly
    await resetDbForTest();
    const legacyV1Bundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_005_000_000,
      words: [
        makeWord({
          id: 'w-legacy-v1-import',
          lemma: 'pragmatic',
          displayWord: 'pragmatic',
          inflections: ['pragmatic'],
          senses: [
            makeSense({
              senseId: 's-v1-safe',
              wordForm: 'pragmatic',
              contextMeaning: '务实的',
              originalSentence: 'A pragmatic fallback preserves backward compatibility.',
              sourceUrl: 'https://legacy.example.com/v1-backup',
              sourceTitle: 'Legacy Backup',
              masteryLevel: 2,
              encounterCount: 3,
              lastEncounteredAt: 1_700_001_000_000,
              nextEligibleAt: 1_700_260_200_000,
            }),
            makeSense({
              senseId: 's-v1-unsafe',
              wordForm: 'pragmatic',
              contextMeaning: '实用主义的',
              originalSentence: 'Unsafe links must be stripped during restore.',
              sourceUrl: 'javascript:alert("xss")',
              sourceTitle: 'Untrusted Page',
              masteryLevel: 0,
              encounterCount: 0,
              nextEligibleAt: 1_700_001_000_000,
            }),
          ],
        }),
      ],
      sentences: [
        makeSentence({
          id: 'sent-legacy-v1-import',
          sourceUrl: 'https://legacy.example.com/v1-backup#para-1',
          sourceTitle: 'Legacy Backup',
          masteryLevel: 3,
          reviewCount: 4,
          lastReviewedAt: 1_700_002_000_000,
          nextEligibleAt: 1_700_866_000_000,
        }),
      ],
    };

    const v1ImportRes = await importBundleFromJson(JSON.stringify(legacyV1Bundle));
    expect(v1ImportRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 1,
    });

    const v1Words = await listWords();
    expect(v1Words).toHaveLength(1);
    expect(v1Words[0].senses).toHaveLength(2);
    const safeSense = v1Words[0].senses.find((s) => s.senseId === 's-v1-safe');
    const unsafeSense = v1Words[0].senses.find((s) => s.senseId === 's-v1-unsafe');
    expect(safeSense?.sourceUrl).toBe('https://legacy.example.com/v1-backup');
    expect(safeSense?.fsrs?.stability).toBe(3);
    expect(safeSense?.nextEligibleAt).toBe(1_700_260_200_000);
    expect(unsafeSense?.sourceUrl).toBe('');

    const v1Sentences = await listSentences();
    expect(v1Sentences).toHaveLength(1);
    expect(v1Sentences[0].masteryLevel).toBe(3);
    expect(v1Sentences[0].fsrs?.stability).toBe(10);
    expect(v1Sentences[0].nextEligibleAt).toBe(1_700_866_000_000);

    const v1Sources = await listLearningSources();
    const legacySource = v1Sources.find((s) => s.id === 'https://legacy.example.com/v1-backup');
    const unknownSource = v1Sources.find((s) => s.id === UNKNOWN_LEARNING_SOURCE_ID);
    expect(legacySource?.itemCount).toBe(2); // 1 safe sense + 1 sentence
    expect(unknownSource?.itemCount).toBe(1); // 1 sanitized unsafe sense
  });
});
