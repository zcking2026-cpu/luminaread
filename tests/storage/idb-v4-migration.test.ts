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
  projectReviewLog,
  recordLearningReviewAtomic,
  saveSentenceImitation,
  saveSentencePuzzle,
} from '../../src/storage/learning-repo';
import { importBundleFromJson } from '../../src/storage/notebook-import-repo';
import {
  recordSentenceReviewAtomic,
  recordWordEncounterAtomic,
} from '../../src/storage/review-repo';
import { deleteSentence, listSentences, upsertSentence } from '../../src/storage/sentence-repo';
import {
  appendWordFollowUp,
  deleteWord,
  listWords,
  removeWordSense,
  setSenseState,
  setWordMuted,
  upsertWordSense,
} from '../../src/storage/word-repo';
import { createInitialFsrsCard } from '../../src/shared/srs/fsrs';
import {
  escapeLearningKeyComponent,
  makeEventId,
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  unescapeLearningKeyComponent,
  UNKNOWN_LEARNING_SOURCE_ID,
  type ExportBundleV2,
  type LearningEvent,
  type LearningItem,
  type SentenceLearningPayload,
  type WordSenseLearningPayload,
} from '../../src/shared/types/learning';
import { parseSentencePuzzle } from '../../src/shared/utils/stream-parser';
import { validateExportBundleJson } from '../../src/shared/validation/runtime-schemas';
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
    expect(DB_VERSION).toBe(5);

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
    expect(db.version).toBe(DB_VERSION);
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
    expect(db.version).toBe(DB_VERSION);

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
    expect(recovered.version).toBe(DB_VERSION);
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

      expect(db.version).toBe(DB_VERSION);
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
      expect(unblockedDb.version).toBe(DB_VERSION);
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
    expect(recovered.version).toBe(DB_VERSION);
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

    expect(db.version).toBe(DB_VERSION);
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
      learningItems: bundleV2.learningItems.map((li): ExportBundleV2['learningItems'][number] => ({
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

  it('Drill 8 (F-001): escapes ":" and "%" losslessly in word_sense keys, migrates colon-ambiguous v3 records + reviewLogs distinctly, and aborts cleanly on duplicate derived primary keys', async () => {
    for (const raw of ['a:b', 'b:c', 'a%3Ab', '%25:%3A', 'plain_id']) {
      expect(unescapeLearningKeyComponent(escapeLearningKeyComponent(raw))).toBe(raw);
    }
    expect(makeWordSenseItemId('a:b', 'c')).toBe('word_sense:a%3Ab:c');
    expect(makeWordSenseItemId('a', 'b:c')).toBe('word_sense:a:b%3Ac');
    expect(makeWordSenseItemId('a:b', 'c')).not.toBe(makeWordSenseItemId('a', 'b:c'));

    // Part A: Two distinct legacy words with colon-ambiguous (wordId, senseId) pairs migrate distinctly
    const v3 = await openRawV3Db();
    await v3.put(
      'words',
      makeWord({
        id: 'a:b',
        lemma: 'alpha',
        displayWord: 'alpha',
        senses: [
          makeSense({
            senseId: 'c',
            wordForm: 'alpha',
            contextMeaning: '甲义项',
            originalSentence: 'Alpha colon case.',
            sourceUrl: 'https://colon.example.com/1',
          }),
        ],
      }),
    );
    await v3.put(
      'words',
      makeWord({
        id: 'a',
        lemma: 'beta',
        displayWord: 'beta',
        senses: [
          makeSense({
            senseId: 'b:c',
            wordForm: 'beta',
            contextMeaning: '乙义项',
            originalSentence: 'Beta colon case.',
            sourceUrl: 'https://colon.example.com/2',
          }),
        ],
      }),
    );
    await v3.put('reviewLogs', {
      id: 'log-colon-1',
      targetType: 'word',
      targetId: 'a:b',
      senseId: 'c',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reviewedAt: 1_700_000_000_001,
    });
    await v3.put('reviewLogs', {
      id: 'log-colon-2',
      targetType: 'word',
      targetId: 'a',
      senseId: 'b:c',
      puzzleType: 'in-page-meaning',
      hintsUsed: 1,
      solved: true,
      reviewedAt: 1_700_000_000_002,
    });
    v3.close();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    const itemA = await db.get('learningItems', makeWordSenseItemId('a:b', 'c'));
    const itemB = await db.get('learningItems', makeWordSenseItemId('a', 'b:c'));
    expect(itemA?.lemma).toBe('alpha');
    expect(itemB?.lemma).toBe('beta');
    expect(await db.count('learningItems')).toBe(2);

    const evtA = await db.get('learningEvents', makeEventId('log-colon-1'));
    const evtB = await db.get('learningEvents', makeEventId('log-colon-2'));
    expect(evtA?.itemId).toBe(makeWordSenseItemId('a:b', 'c'));
    expect(evtB?.itemId).toBe(makeWordSenseItemId('a', 'b:c'));

    // Part B: Corrupted legacy word with duplicate senseId aborts migration cleanly at v3 instead of overwriting
    await resetDbForTest();
    const corruptV3 = await openRawV3Db();
    await corruptV3.put(
      'words',
      makeWord({
        id: 'corrupt-word',
        lemma: 'corrupt',
        displayWord: 'corrupt',
        senses: [
          makeSense({
            senseId: 'dup-sense',
            contextMeaning: 'first',
            originalSentence: 'First sentence.',
          }),
          makeSense({
            senseId: 'dup-sense',
            contextMeaning: 'second',
            originalSentence: 'Second sentence.',
          }),
        ],
      }),
    );
    corruptV3.close();

    await expect(getDb()).rejects.toThrow(/duplicate learningItems primary key/i);

    const probeV3 = await openDB(DB_NAME);
    try {
      expect(probeV3.version).toBe(3);
      expect(probeV3.objectStoreNames.contains('learningItems')).toBe(false);
    } finally {
      probeV3.close();
    }
  });

  it('Drill 9 (F-004): v1 import with 2,048-char ":"/"%" wordId, senseId, sentenceId -> review -> export v2 -> restore v2 cleanly in fresh DB', async () => {
    const wordId2048 = `w:${'%'.repeat(1022)}${':'.repeat(1024)}`;
    const senseId2048 = `s%${':'.repeat(1023)}${'x'.repeat(1023)}`;
    const sentId2048 = `sent:${'%'.repeat(1021)}${'y'.repeat(1022)}`;
    expect(wordId2048).toHaveLength(2048);
    expect(senseId2048).toHaveLength(2048);
    expect(sentId2048).toHaveLength(2048);

    const v1Bundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [
        makeWord({
          id: wordId2048,
          lemma: 'boundary',
          displayWord: 'boundary',
          senses: [
            makeSense({
              senseId: senseId2048,
              wordForm: 'boundary',
              originalSentence: 'Boundary IDs containing colons and percents expand on escape.',
              sourceUrl: 'https://boundary.example.com/1',
            }),
          ],
        }),
      ],
      sentences: [
        makeSentence({
          id: sentId2048,
          sentence: 'Long sentence IDs survive v2 export and restore.',
          sourceUrl: 'https://boundary.example.com/1',
        }),
      ],
    };

    await importBundleFromJson(JSON.stringify(v1Bundle));

    const expectedDerivedItemId = makeWordSenseItemId(wordId2048, senseId2048);
    expect(expectedDerivedItemId.length).toBeGreaterThan(2048);
    expect(expectedDerivedItemId.length).toBeLessThanOrEqual(12300);

    await recordWordEncounterAtomic({
      wordId: wordId2048,
      senseId: senseId2048,
      solved: true,
      clientOpId: 'op-boundary-word',
      now: 1_700_000_100_000,
    });
    await recordSentenceReviewAtomic({
      sentenceId: sentId2048,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 0,
      clientOpId: 'op-boundary-sent',
      now: 1_700_000_200_000,
    });

    const exportedV2 = await exportLearningBundleV2(1_700_000_300_000);
    const v2Json = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(v2Json).ok).toBe(true);

    await resetDbForTest();
    const restoreRes = await importBundleFromJson(v2Json);
    expect(restoreRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    const restoredItems = await listLearningItems();
    expect(restoredItems).toHaveLength(2);
    expect(restoredItems.find((it) => it.id === expectedDerivedItemId)).toBeDefined();
    expect(restoredItems.find((it) => it.id === makeSentenceItemId(sentId2048))).toBeDefined();

    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(2);
    expect(restoredEvents.find((e) => e.id === 'op:op-boundary-word')?.itemId).toBe(
      expectedDerivedItemId,
    );
    expect(restoredEvents.find((e) => e.id === 'op:op-boundary-sent')?.itemId).toBe(
      makeSentenceItemId(sentId2048),
    );
  });

  it('Drill 10 (F-003): v2 merge remaps linked learningEvents & embedded cachedPuzzles sentenceId, preserves non-colliding detached events, and isolates colliding detached events', async () => {
    const t0 = 1_700_000_000_000;
    // 1. Seed existing local word ("address") and existing local sentence
    const localWordRes = await upsertWordSense(
      {
        lemma: 'address',
        displayWord: 'address',
        wordForm: 'address',
        inflections: ['address'],
        contextMeaning: '处理',
        nuanceNote: '本地已有义项',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Local address sentence.',
        surroundingParagraph: 'Local address paragraph.',
        sourceUrl: 'https://merge.example.com/local',
        sourceTitle: 'Local Doc',
      },
      t0,
    );
    const localBeaconRes = await upsertWordSense(
      {
        lemma: 'beacon',
        displayWord: 'beacon',
        wordForm: 'beacon',
        inflections: ['beacon'],
        contextMeaning: '灯塔；信标',
        nuanceNote: '用于验证独立游离事件隔离',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Local beacon sentence.',
        surroundingParagraph: 'Local beacon paragraph.',
        sourceUrl: 'https://merge.example.com/beacon',
        sourceTitle: 'Local Beacon Doc',
      },
      t0,
    );
    const localSentRes = await upsertSentence(
      {
        sentence: 'Shared sentence across backups.',
        translation: '跨备份共享的句子。',
        surroundingParagraph: 'Shared sentence context.',
        sourceUrl: 'https://merge.example.com/shared-sent',
        sourceTitle: 'Shared Doc',
        dissection: { coreTrunk: 'Shared sentence', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
      t0,
    );
    const localWordId = localWordRes.word.id;
    const localSenseId = localWordRes.sense.senseId;
    const localBeaconWordId = localBeaconRes.word.id;
    const localSentenceId = localSentRes.entry.id;

    // 2. Build an incoming v2 bundle with:
    //    - word merging into existing lemma "address" (different remote wordId + colliding senseId + deduped sense)
    //    - fresh word ("candid") whose wordId collides with localWordId
    //    - sentence deduplicating onto localSentenceId (with cachedPuzzles.nuance bound to remoteSentId)
    //    - fresh sentence whose id collides with localSentenceId (with cachedPuzzles.structure bound to localSentenceId)
    //    - linked learningEvents + detached historical learningEvents (including null-itemId detached event colliding with localBeaconWordId)
    const remoteAddressWordId = 'w_remote_address';
    const remoteNewSenseId = localSenseId; // intentionally collides with localSenseId
    const remoteDedupSenseId = 's_remote_dedup';
    const remoteCandidSenseId = 's_candid_1';
    const remoteDupSentId = 'sent_remote_dup';
    const remoteNewSentOriginalId = localSentenceId; // intentionally collides with localSentenceId

    const v2RemoteWords: WordEntry[] = [
      makeWord({
        id: remoteAddressWordId,
        lemma: 'address',
        displayWord: 'address',
        senses: [
          makeSense({
            senseId: remoteNewSenseId,
            contextMeaning: '发表演说',
            originalSentence: 'Incoming new sense for address.',
            sourceUrl: 'https://merge.example.com/remote-sense',
            createdAt: t0 + 100,
            updatedAt: t0 + 100,
          }),
          makeSense({
            senseId: remoteDedupSenseId,
            contextMeaning: '处理（重复）',
            originalSentence: 'Local address sentence.',
            sourceUrl: 'https://merge.example.com/local',
            createdAt: t0 + 200,
            updatedAt: t0 + 200,
          }),
        ],
        createdAt: t0 + 100,
        updatedAt: t0 + 200,
      }),
      makeWord({
        id: localWordId, // collides with existing local "address" wordId
        lemma: 'candid',
        displayWord: 'candid',
        inflections: ['candid'],
        senses: [
          makeSense({
            senseId: remoteCandidSenseId,
            wordForm: 'candid',
            contextMeaning: '坦诚的',
            originalSentence: 'Candid feedback prevents silent bugs.',
            sourceUrl: 'https://merge.example.com/candid',
            createdAt: t0 + 300,
            updatedAt: t0 + 300,
          }),
        ],
        createdAt: t0 + 300,
        updatedAt: t0 + 300,
      }),
    ];
    const v2RemoteSentences: SentenceEntry[] = [
      makeSentence({
        id: remoteDupSentId,
        sentence: 'Shared sentence across backups.',
        sourceUrl: 'https://merge.example.com/shared-sent',
        cachedPuzzles: {
          nuance: {
            puzzle: {
              ...makeSamplePuzzle(remoteDupSentId),
              puzzleId: 'puz-nuance-remote',
              type: 'nuance',
              sentenceId: remoteDupSentId,
            },
            generatedAt: t0 + 400,
          },
        },
        imitations: [
          {
            id: 'imit-remote-1',
            draft: 'Merged imitation draft.',
            feedback: 'Good structure.',
            createdAt: t0 + 450,
          },
        ],
        createdAt: t0 + 400,
        updatedAt: t0 + 450,
      }),
      makeSentence({
        id: remoteNewSentOriginalId,
        sentence: 'Distinct incoming sentence with colliding ID.',
        sourceUrl: 'https://merge.example.com/distinct-sent',
        cachedPuzzles: {
          structure: {
            puzzle: makeSamplePuzzle(remoteNewSentOriginalId),
            generatedAt: t0 + 500,
          },
        },
        createdAt: t0 + 500,
        updatedAt: t0 + 500,
      }),
    ];

    const v2CanonicalLearningItems: ExportBundleV2['learningItems'] = [
      ...v2RemoteWords.flatMap((w) =>
        w.senses.map((s, idx): ExportBundleV2['learningItems'][number] => ({
          id: makeWordSenseItemId(w.id, s.senseId),
          kind: 'word_sense',
          wordId: w.id,
          senseId: s.senseId,
          senseOrder: idx,
          lemma: w.lemma,
          displayWord: w.displayWord,
          inflections: w.inflections,
          wordMuted: w.muted,
          wordCreatedAt: w.createdAt,
          wordUpdatedAt: w.updatedAt,
          sourceId: normalizePageUrl(s.sourceUrl),
          rawSourceUrl: s.sourceUrl,
          sourceTitle: s.sourceTitle,
          dedupeKey: makeWordSenseDedupeKey(w.lemma, s.sourceUrl, s.originalSentence),
          payload: {
            kind: 'word_sense',
            wordForm: s.wordForm,
            ...(s.phonetic !== undefined ? { phonetic: s.phonetic } : {}),
            ...(s.partOfSpeech !== undefined ? { partOfSpeech: s.partOfSpeech } : {}),
            contextMeaning: s.contextMeaning,
            nuanceNote: s.nuanceNote,
            otherSenses: s.otherSenses,
            distractors: s.distractors,
            originalSentence: s.originalSentence,
            surroundingParagraph: s.surroundingParagraph,
            followUpHistory: s.followUpHistory,
            ...(s.userNote !== undefined ? { userNote: s.userNote } : {}),
          },
          fsrs: createInitialFsrsCard(s.createdAt),
          masteryLevel: s.masteryLevel,
          dueAt: s.nextEligibleAt ?? null,
          muted: s.muted,
          reviewCount: s.encounterCount,
          ...(s.lastEncounteredAt !== undefined ? { lastReviewedAt: s.lastEncounteredAt } : {}),
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
      ),
      ...v2RemoteSentences.map((sent): ExportBundleV2['learningItems'][number] => ({
        id: makeSentenceItemId(sent.id),
        kind: 'sentence',
        sentenceId: sent.id,
        sourceId: normalizePageUrl(sent.sourceUrl),
        rawSourceUrl: sent.sourceUrl,
        sourceTitle: sent.sourceTitle,
        dedupeKey: makeSentenceDedupeKey(sent.sourceUrl, sent.sentence),
        payload: {
          kind: 'sentence',
          sentence: sent.sentence,
          translation: sent.translation,
          surroundingParagraph: sent.surroundingParagraph,
          dissection: sent.dissection,
          extensions: sent.extensions,
          followUpHistory: sent.followUpHistory,
          ...(sent.userNote !== undefined ? { userNote: sent.userNote } : {}),
        },
        fsrs: createInitialFsrsCard(sent.createdAt),
        masteryLevel: sent.masteryLevel,
        dueAt: sent.nextEligibleAt ?? null,
        muted: sent.muted,
        reviewCount: sent.reviewCount,
        ...(sent.lastReviewedAt !== undefined ? { lastReviewedAt: sent.lastReviewedAt } : {}),
        ...(sent.cachedPuzzles !== undefined ? { cachedPuzzles: sent.cachedPuzzles } : {}),
        ...(sent.imitations !== undefined ? { imitations: sent.imitations } : {}),
        createdAt: sent.createdAt,
        updatedAt: sent.updatedAt,
      })),
    ];

    const v2MergeBundle: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 10_000,
      words: v2RemoteWords,
      sentences: v2RemoteSentences,
      learningItems: v2CanonicalLearningItems,
      learningSources: [],
      learningEvents: [
        {
          id: 'event:evt-address-new',
          itemId: makeWordSenseItemId(remoteAddressWordId, remoteNewSenseId),
          targetType: 'word',
          targetId: remoteAddressWordId,
          senseId: remoteNewSenseId,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_000,
        },
        {
          id: 'event:evt-address-dedup',
          itemId: makeWordSenseItemId(remoteAddressWordId, remoteDedupSenseId),
          targetType: 'word',
          targetId: remoteAddressWordId,
          senseId: remoteDedupSenseId,
          puzzleType: 'in-page-meaning',
          hintsUsed: 1,
          solved: true,
          rating: 3,
          reviewedAt: t0 + 1_100,
        },
        {
          id: 'event:evt-candid-new',
          itemId: makeWordSenseItemId(localWordId, remoteCandidSenseId),
          targetType: 'word',
          targetId: localWordId,
          senseId: remoteCandidSenseId,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_200,
        },
        {
          id: 'event:evt-sent-dedup',
          itemId: makeSentenceItemId(remoteDupSentId),
          targetType: 'sentence',
          targetId: remoteDupSentId,
          senseId: null,
          puzzleType: 'nuance',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_300,
        },
        {
          id: 'event:evt-sent-new',
          itemId: makeSentenceItemId(remoteNewSentOriginalId),
          targetType: 'sentence',
          targetId: remoteNewSentOriginalId,
          senseId: null,
          puzzleType: 'structure',
          hintsUsed: 2,
          solved: true,
          rating: 2,
          reviewedAt: t0 + 1_400,
        },
        // Detached historical events: non-colliding stays untouched; colliding targetId gets isolated
        {
          id: 'event:evt-detached-deleted',
          itemId: makeWordSenseItemId('deleted_word_99', 'deleted_sense_99'),
          targetType: 'word',
          targetId: 'deleted_word_99',
          senseId: 'deleted_sense_99',
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: false,
          rating: 1,
          reviewedAt: t0 + 1_500,
        },
        {
          id: 'event:evt-detached-shared-targetid',
          itemId: makeWordSenseItemId(localWordId, 'deleted_old_sense'),
          targetType: 'word',
          targetId: localWordId,
          senseId: 'deleted_old_sense',
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_600,
        },
        {
          id: 'event:evt-detached-null-itemid',
          itemId: null,
          targetType: 'word',
          targetId: localBeaconWordId,
          senseId: null,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_700,
        },
      ],
    };

    const mergeRes = await importBundleFromJson(JSON.stringify(v2MergeBundle));
    expect(mergeRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 1,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    const words = await listWords();
    expect(words).toHaveLength(3);
    const mergedAddress = words.find((w) => w.lemma === 'address')!;
    const addedCandid = words.find((w) => w.lemma === 'candid')!;
    expect(mergedAddress.id).toBe(localWordId);
    expect(mergedAddress.senses).toHaveLength(2);
    const newAddressSense = mergedAddress.senses.find(
      (s) => s.originalSentence === 'Incoming new sense for address.',
    )!;
    expect(newAddressSense.senseId).not.toBe(localSenseId);
    expect(addedCandid.id).not.toBe(localWordId);

    const sentences = await listSentences();
    expect(sentences).toHaveLength(2);
    const dedupedSent = sentences.find((s) => s.id === localSentenceId)!;
    const addedSent = sentences.find((s) => s.id !== localSentenceId)!;
    expect(dedupedSent.cachedPuzzles?.nuance?.puzzle.sentenceId).toBe(localSentenceId);
    expect(dedupedSent.imitations?.map((im) => im.id)).toContain('imit-remote-1');
    expect(addedSent.cachedPuzzles?.structure?.puzzle.sentenceId).toBe(addedSent.id);

    const events = await listLearningEvents();
    expect(events).toHaveLength(8);

    expect(events.find((e) => e.id === 'event:evt-address-new')).toMatchObject({
      itemId: makeWordSenseItemId(localWordId, newAddressSense.senseId),
      targetId: localWordId,
      senseId: newAddressSense.senseId,
    });
    expect(events.find((e) => e.id === 'event:evt-address-dedup')).toMatchObject({
      itemId: makeWordSenseItemId(localWordId, localSenseId),
      targetId: localWordId,
      senseId: localSenseId,
    });
    expect(events.find((e) => e.id === 'event:evt-candid-new')).toMatchObject({
      itemId: makeWordSenseItemId(addedCandid.id, remoteCandidSenseId),
      targetId: addedCandid.id,
      senseId: remoteCandidSenseId,
    });
    expect(events.find((e) => e.id === 'event:evt-sent-dedup')).toMatchObject({
      itemId: makeSentenceItemId(localSentenceId),
      targetId: localSentenceId,
      senseId: null,
    });
    expect(events.find((e) => e.id === 'event:evt-sent-new')).toMatchObject({
      itemId: makeSentenceItemId(addedSent.id),
      targetId: addedSent.id,
      senseId: null,
    });

    // Non-colliding detached historical event remains completely untouched
    expect(events.find((e) => e.id === 'event:evt-detached-deleted')).toMatchObject({
      itemId: makeWordSenseItemId('deleted_word_99', 'deleted_sense_99'),
      targetId: 'deleted_word_99',
      senseId: 'deleted_sense_99',
    });

    // Colliding detached historical events are isolated away from Destination's live localWordId ("address")
    const sharedTargetDetached = events.find((e) => e.id === 'event:evt-detached-shared-targetid')!;
    expect(sharedTargetDetached).toBeDefined();
    expect(sharedTargetDetached.targetId).not.toBe(localWordId);
    expect(sharedTargetDetached.targetId.startsWith('detached_target:')).toBe(true);
    expect(sharedTargetDetached.senseId).toBe('deleted_old_sense');
    expect(sharedTargetDetached.itemId).toBe(
      makeWordSenseItemId(sharedTargetDetached.targetId, 'deleted_old_sense'),
    );
    expect(sharedTargetDetached.rating).toBe(4);
    expect(sharedTargetDetached.reviewedAt).toBe(t0 + 1_600);

    const nullItemDetached = events.find((e) => e.id === 'event:evt-detached-null-itemid')!;
    expect(nullItemDetached).toBeDefined();
    expect(nullItemDetached.itemId).toBeNull();
    expect(nullItemDetached.senseId).toBeNull();
    expect(nullItemDetached.targetId).not.toBe(localBeaconWordId);
    expect(nullItemDetached.targetId).not.toBe(localWordId);
    expect(nullItemDetached.targetId.startsWith('detached_target:')).toBe(true);
    expect(nullItemDetached.rating).toBe(4);
    expect(nullItemDetached.reviewedAt).toBe(t0 + 1_700);
  });

  it('Drill 11 (Phase 4 F-003 regression): isolates deleted source sentence detached event when merging into destination with unrelated live sentence sharing the same ID', async () => {
    const t0 = 1_700_000_000_000;
    const sharedSentenceId = 'S-shared';

    // 1. Source DB: seed sentence S-shared, record a review, delete S-shared (leaving detached event), export v2
    const sourceSeedBundle: ExportBundle = {
      version: 1,
      exportedAt: t0,
      words: [],
      sentences: [
        makeSentence({
          id: sharedSentenceId,
          sentence: 'Source original sentence.',
          translation: '源库原始句子。',
          sourceUrl: 'https://source.example.com/original',
          sourceTitle: 'Source Doc',
          masteryLevel: 0,
          reviewCount: 0,
          lastReviewedAt: undefined,
          nextEligibleAt: t0,
          createdAt: t0,
          updatedAt: t0,
        }),
      ],
    };
    await importBundleFromJson(JSON.stringify(sourceSeedBundle));
    await recordSentenceReviewAtomic({
      sentenceId: sharedSentenceId,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 1,
      reflection: '源库复习记录',
      clientOpId: 'op-source-s-shared',
      now: t0 + 1_000,
    });
    await deleteSentence(sharedSentenceId);
    expect(await getSentenceEntryById(sharedSentenceId)).toBeUndefined();

    const sourceV2Bundle = await exportLearningBundleV2(t0 + 2_000);
    expect(sourceV2Bundle.sentences).toHaveLength(0);
    expect(sourceV2Bundle.learningEvents).toHaveLength(1);
    expect(sourceV2Bundle.learningEvents[0]).toMatchObject({
      itemId: makeSentenceItemId(sharedSentenceId),
      targetType: 'sentence',
      targetId: sharedSentenceId,
      senseId: null,
    });

    // 2. Destination DB: seed a DIFFERENT live sentence with id = 'S-shared', then merge Source's v2 bundle
    await resetDbForTest();
    const destSeedBundle: ExportBundle = {
      version: 1,
      exportedAt: t0,
      words: [],
      sentences: [
        makeSentence({
          id: sharedSentenceId,
          sentence: 'Completely unrelated live destination sentence.',
          translation: '目标库完全无关的在线句子。',
          sourceUrl: 'https://dest.example.com/unrelated',
          sourceTitle: 'Destination Doc',
          masteryLevel: 0,
          reviewCount: 0,
          lastReviewedAt: undefined,
          nextEligibleAt: t0,
          createdAt: t0,
          updatedAt: t0,
        }),
      ],
    };
    await importBundleFromJson(JSON.stringify(destSeedBundle));
    expect(await listLearningEvents()).toHaveLength(0);

    await importBundleFromJson(JSON.stringify(sourceV2Bundle));

    // 3. Assert live sentence S-shared is intact & uncorrupted, while detached event is preserved & isolated
    const liveDestSentence = await getSentenceEntryById(sharedSentenceId);
    expect(liveDestSentence).toBeDefined();
    expect(liveDestSentence?.sentence).toBe('Completely unrelated live destination sentence.');
    expect(liveDestSentence?.reviewCount).toBe(0);

    const destEvents = await listLearningEvents();
    expect(destEvents).toHaveLength(1);
    const preservedDetached = destEvents[0];
    expect(preservedDetached.id).toBe('op:op-source-s-shared');
    expect(preservedDetached.targetType).toBe('sentence');
    expect(preservedDetached.senseId).toBeNull();
    expect(preservedDetached.solved).toBe(true);
    expect(preservedDetached.rating).toBe(3);
    expect(preservedDetached.reviewedAt).toBe(t0 + 1_000);
    expect(preservedDetached.reflection).toBe('源库复习记录');
    expect(preservedDetached.itemId).not.toBe(makeSentenceItemId(sharedSentenceId));
    expect(preservedDetached.targetId).not.toBe(sharedSentenceId);
    expect(preservedDetached.itemId).toBe(makeSentenceItemId(preservedDetached.targetId));
    expect(projectReviewLog(preservedDetached).targetId).not.toBe(sharedSentenceId);

    // 4. Re-export v2 from Destination and restore cleanly into a fresh DB
    const reExportedV2 = await exportLearningBundleV2(t0 + 3_000);
    const reExportJson = JSON.stringify(reExportedV2);
    expect(validateExportBundleJson(reExportJson).ok).toBe(true);

    await resetDbForTest();
    const restoreRes = await importBundleFromJson(reExportJson);
    expect(restoreRes.sentencesAdded).toBe(1);

    const restoredSentence = await getSentenceEntryById(sharedSentenceId);
    expect(restoredSentence?.sentence).toBe('Completely unrelated live destination sentence.');
    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(1);
    expect(restoredEvents[0]).toEqual(preservedDetached);
  });

  it('Drill 12 (Phase 4 F-008 regression): rebinds generated & truncated puzzle sentenceId to 400-char parent sentence ID and round-trips v2 backup', async () => {
    const t0 = 1_700_000_000_000;
    const longSentenceId = `long_sent_${'x'.repeat(390)}`;
    expect(longSentenceId).toHaveLength(400);

    const seedBundle: ExportBundle = {
      version: 1,
      exportedAt: t0,
      words: [],
      sentences: [
        makeSentence({
          id: longSentenceId,
          sentence: 'Long IDs must remain bound inside cached sentence puzzles across backups.',
          sourceUrl: 'https://longid.example.com/article',
          createdAt: t0,
          updatedAt: t0,
        }),
      ],
    };
    await importBundleFromJson(JSON.stringify(seedBundle));

    const rawPuzzle = JSON.stringify({
      type: 'structure',
      prompt: 'Identify the main clause structure.',
      displaySentence: 'Long IDs must remain bound inside cached sentence puzzles across backups.',
      options: [
        { id: 'a', label: 'Long IDs must remain bound', explanation: 'Core subject + modal predicate' },
        { id: 'b', label: 'across backups', explanation: 'Prepositional modifier' },
      ],
      correctOptionId: 'a',
      hints: ['Find the modal verb.', 'Check the main subject.', 'Option a captures the trunk.'],
      walkthrough: 'Long IDs must remain bound forms the core clause.',
    });
    const parsedPuzzle = parseSentencePuzzle(rawPuzzle, longSentenceId);
    expect(parsedPuzzle).not.toBeNull();
    expect(parsedPuzzle!.sentenceId).toBe(longSentenceId);

    // Pass a puzzle whose sentenceId was truncated to 256 chars into saveSentencePuzzle to verify repo rebinding
    const truncatedPuzzle: SentencePuzzle = {
      ...parsedPuzzle!,
      sentenceId: longSentenceId.slice(0, 256),
    };
    expect(truncatedPuzzle.sentenceId).toHaveLength(256);

    await saveSentencePuzzle(longSentenceId, truncatedPuzzle, t0 + 500);
    const savedBeforeExport = await getSentenceEntryById(longSentenceId);
    expect(savedBeforeExport?.cachedPuzzles?.structure?.puzzle.sentenceId).toBe(longSentenceId);

    const exportedV2 = await exportLearningBundleV2(t0 + 1_000);
    const exportedJson = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(exportedJson).ok).toBe(true);

    await resetDbForTest();
    const restoreRes = await importBundleFromJson(exportedJson);
    expect(restoreRes.sentencesAdded).toBe(1);

    const restored = await getSentenceEntryById(longSentenceId);
    expect(restored?.cachedPuzzles?.structure?.puzzle.sentenceId).toBe(longSentenceId);
  });

  it('Drill 13 (Phase 5 F-007 regression): handles prior unescaped v4 word_sense keys across review, mute, follow-up, v2 export/restore, and removal without false split matches', async () => {
    const t0 = 1_700_000_000_000;
    const wordId = 'ns:word';
    const senseId = 's:1';
    const legacyStorageKey = `word_sense:${wordId}:${senseId}`;
    expect(legacyStorageKey).toBe('word_sense:ns:word:s:1');
    expect(legacyStorageKey).not.toBe(makeWordSenseItemId(wordId, senseId));

    const db = await getDb();
    const fsrs = createInitialFsrsCard(t0);
    const legacyItem: LearningItem = {
      id: legacyStorageKey,
      kind: 'word_sense',
      wordId,
      senseId,
      senseOrder: 0,
      lemma: 'colonword',
      displayWord: 'colonword',
      inflections: ['colonword'],
      wordMuted: false,
      sourceId: 'https://legacykey.example.com/post',
      rawSourceUrl: 'https://legacykey.example.com/post',
      sourceTitle: 'Legacy Key Post',
      dedupeKey: makeWordSenseDedupeKey('colonword', 'https://legacykey.example.com/post', 'Legacy colon key test.'),
      payload: {
        kind: 'word_sense',
        wordForm: 'colonword',
        contextMeaning: '冒号兼容义项',
        nuanceNote: '测试未转义旧键兼容读取',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Legacy colon key test.',
        surroundingParagraph: 'Legacy colon key test paragraph.',
        followUpHistory: [],
      },
      fsrs,
      masteryLevel: 0,
      dueAt: t0,
      muted: false,
      reviewCount: 0,
      createdAt: t0,
      updatedAt: t0,
    };
    const legacyEvent: LearningEvent = {
      id: 'event:evt-legacy-unescaped',
      itemId: legacyStorageKey,
      targetType: 'word',
      targetId: wordId,
      senseId,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      rating: 4,
      reviewedAt: t0 + 100,
    };
    await db.put('learningItems', legacyItem);
    await db.put('learningEvents', legacyEvent);
    await db.put('learningSources', {
      id: 'https://legacykey.example.com/post',
      normalizedUrl: 'https://legacykey.example.com/post',
      title: 'Legacy Key Post',
      itemCount: 1,
      createdAt: t0,
      updatedAt: t0,
    });

    // 1. Ambiguous split ('ns', 'word:s:1') must NOT falsely match legacyStorageKey ('word_sense:ns:word:s:1')
    await expect(
      recordWordEncounterAtomic({
        wordId: 'ns',
        senseId: 'word:s:1',
        solved: true,
        clientOpId: 'op-wrong-colon-split',
        now: t0 + 200,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const reviewRes = await recordWordEncounterAtomic({
      wordId,
      senseId,
      solved: true,
      clientOpId: 'op-legacy-compat-review',
      now: t0 + 300,
    });
    expect(reviewRes.deduplicated).toBe(false);
    expect(reviewRes.sense.encounterCount).toBe(1);
    expect(reviewRes.sense.masteryLevel).toBe(1);

    // Idempotent replay also finds legacy-keyed record cleanly
    const replayRes = await recordWordEncounterAtomic({
      wordId,
      senseId,
      solved: true,
      clientOpId: 'op-legacy-compat-review',
      now: t0 + 400,
    });
    expect(replayRes.deduplicated).toBe(true);
    expect(replayRes.sense.encounterCount).toBe(1);

    // 2. Mute/state update and follow-up update find and update legacy-keyed record cleanly
    await setSenseState('ns', 'word:s:1', { muted: true, userNote: 'must-not-apply' });
    await setSenseState(wordId, senseId, { muted: true, userNote: '已兼容更新笔记' });
    const afterFollowUp = await appendWordFollowUp(wordId, senseId, [
      { role: 'user', content: '兼容旧键追问测试？', createdAt: t0 + 500 },
      { role: 'assistant', content: '可以正常追加追问。', createdAt: t0 + 501 },
    ]);
    expect(afterFollowUp.id).toBe(wordId);
    expect(afterFollowUp.senses[0]).toMatchObject({
      senseId,
      muted: true,
      userNote: '已兼容更新笔记',
    });
    expect(afterFollowUp.senses[0].followUpHistory).toHaveLength(2);

    // 3. Export v2 produces a canonical valid v2 bundle
    const exportedV2 = await exportLearningBundleV2(t0 + 600);
    const canonicalItemId = makeWordSenseItemId(wordId, senseId);
    expect(exportedV2.learningItems).toHaveLength(1);
    expect(exportedV2.learningItems[0].id).toBe(canonicalItemId);
    expect(exportedV2.learningEvents).toHaveLength(2);
    for (const evt of exportedV2.learningEvents) {
      expect(evt.itemId).toBe(canonicalItemId);
    }
    const exportedJson = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(exportedJson).ok).toBe(true);

    // 4. removeWordSense('ns', 'word:s:1') does nothing; removeWordSense('ns:word', 's:1') removes legacy record cleanly
    await removeWordSense('ns', 'word:s:1');
    expect(await listLearningItems()).toHaveLength(1);
    await removeWordSense(wordId, senseId);
    expect(await listLearningItems()).toHaveLength(0);
    expect(await listWords()).toHaveLength(0);

    // 5. Round-trip v2 restore into fresh DB preserves item, state, and both events
    await resetDbForTest();
    const restoreRes = await importBundleFromJson(exportedJson);
    expect(restoreRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 0,
      sanitizedUrlsCount: 0,
    });
    const restoredWords = await listWords();
    expect(restoredWords).toHaveLength(1);
    expect(restoredWords[0].id).toBe(wordId);
    expect(restoredWords[0].senses[0]).toMatchObject({
      senseId,
      muted: true,
      userNote: '已兼容更新笔记',
      encounterCount: 1,
      masteryLevel: 1,
    });
    expect(restoredWords[0].senses[0].followUpHistory).toHaveLength(2);
    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(2);
    expect(restoredEvents.every((e) => e.itemId === canonicalItemId)).toBe(true);
  });

  it('Drill 14 (Phase 4 F-009 regression): exportLearningBundleV2 canonicalizes legacy word events strictly from their own (targetId, senseId) tuple without cross-tuple remapping', async () => {
    const t0 = 1_700_000_000_000;
    const db = await getDb();
    const fsrs = createInitialFsrsCard(t0);

    // Live item (wordId: 'a:b', senseId: 'c') stored under legacy unescaped key 'word_sense:a:b:c'
    const sharedLegacyKey = 'word_sense:a:b:c';
    const liveLegacyItem: LearningItem = {
      id: sharedLegacyKey,
      kind: 'word_sense',
      wordId: 'a:b',
      senseId: 'c',
      senseOrder: 0,
      lemma: 'alphacolon',
      displayWord: 'alphacolon',
      inflections: ['alphacolon'],
      wordMuted: false,
      sourceId: 'https://f009.example.com/1',
      rawSourceUrl: 'https://f009.example.com/1',
      sourceTitle: 'F009 Live',
      dedupeKey: makeWordSenseDedupeKey('alphacolon', 'https://f009.example.com/1', 'Live colon tuple.'),
      payload: {
        kind: 'word_sense',
        wordForm: 'alphacolon',
        contextMeaning: '冒号实时义项',
        nuanceNote: '测试按自身元组规范化事件',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Live colon tuple.',
        surroundingParagraph: 'Live colon tuple paragraph.',
        followUpHistory: [],
      },
      fsrs,
      masteryLevel: 0,
      dueAt: t0,
      muted: false,
      reviewCount: 1,
      lastReviewedAt: t0 + 50,
      createdAt: t0,
      updatedAt: t0 + 50,
    };

    // Also include a legacy + canonical duplicate pair for ('x', 'y:z') to verify deterministic deduplication
    const dupCanonicalItem: LearningItem = {
      ...liveLegacyItem,
      id: makeWordSenseItemId('x', 'y:z'),
      wordId: 'x',
      senseId: 'y:z',
      lemma: 'dupword',
      displayWord: 'dupword',
      inflections: ['dupword'],
      dedupeKey: makeWordSenseDedupeKey('dupword', 'https://f009.example.com/dup', 'Dup canonical.'),
      payload: {
        kind: 'word_sense',
        wordForm: 'dupword',
        contextMeaning: '规范主键较新记录',
        nuanceNote: '',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Dup canonical.',
        surroundingParagraph: 'Dup canonical paragraph.',
        followUpHistory: [],
      },
      updatedAt: t0 + 200,
    };
    const dupLegacyItem: LearningItem = {
      ...dupCanonicalItem,
      id: 'word_sense:x:y:z',
      payload: {
        ...(dupCanonicalItem.payload as WordSenseLearningPayload),
        contextMeaning: '旧主键较旧记录',
      },
      updatedAt: t0 + 100,
    };

    const liveItemEvent: LearningEvent = {
      id: 'event:evt-f009-live',
      itemId: sharedLegacyKey,
      targetType: 'word',
      targetId: 'a:b',
      senseId: 'c',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      rating: 4,
      reviewedAt: t0 + 50,
    };
    // Detached event for deleted item (targetId: 'a', senseId: 'b:c') ALSO referencing 'word_sense:a:b:c'
    const detachedCollidingEvent: LearningEvent = {
      id: 'event:evt-f009-detached',
      itemId: sharedLegacyKey,
      targetType: 'word',
      targetId: 'a',
      senseId: 'b:c',
      puzzleType: 'in-page-meaning',
      hintsUsed: 1,
      solved: false,
      rating: 1,
      reviewedAt: t0 + 60,
    };

    await db.put('learningItems', liveLegacyItem);
    await db.put('learningItems', dupCanonicalItem);
    await db.put('learningItems', dupLegacyItem);
    await db.put('learningEvents', liveItemEvent);
    await db.put('learningEvents', detachedCollidingEvent);
    await db.put('learningSources', {
      id: 'https://f009.example.com/1',
      normalizedUrl: 'https://f009.example.com/1',
      title: 'F009 Live',
      itemCount: 1,
      createdAt: t0,
      updatedAt: t0,
    });

    const exported = await exportLearningBundleV2(t0 + 500);
    expect(exported.learningItems).toHaveLength(2);
    const exportedLive = exported.learningItems.find((it) => it.wordId === 'a:b');
    expect(exportedLive?.id).toBe('word_sense:a%3Ab:c');
    const exportedDup = exported.learningItems.find((it) => it.wordId === 'x');
    expect(exportedDup?.id).toBe('word_sense:x:y%3Az');
    expect((exportedDup?.payload as WordSenseLearningPayload).contextMeaning).toBe(
      '规范主键较新记录',
    );

    const exportedLiveEvt = exported.learningEvents.find((e) => e.id === 'event:evt-f009-live');
    const exportedDetachedEvt = exported.learningEvents.find(
      (e) => e.id === 'event:evt-f009-detached',
    );
    expect(exportedLiveEvt?.itemId).toBe('word_sense:a%3Ab:c');
    // Detached event MUST remap strictly from its own ('a', 'b:c') tuple, NOT ('a:b', 'c')
    expect(exportedDetachedEvt?.itemId).toBe('word_sense:a:b%3Ac');

    const exportedJson = JSON.stringify(exported);
    expect(validateExportBundleJson(exportedJson).ok).toBe(true);

    // Restore cleanly into a fresh DB
    await resetDbForTest();
    const restoreRes = await importBundleFromJson(exportedJson);
    expect(restoreRes.wordsAdded).toBe(2);

    const restoredItems = await listLearningItems();
    expect(restoredItems.find((it) => it.id === 'word_sense:a%3Ab:c')).toBeDefined();
    expect(restoredItems.find((it) => it.id === 'word_sense:x:y%3Az')).toBeDefined();

    const restoredEvents = await listLearningEvents();
    expect(restoredEvents.find((e) => e.id === 'event:evt-f009-live')?.itemId).toBe(
      'word_sense:a%3Ab:c',
    );
    expect(restoredEvents.find((e) => e.id === 'event:evt-f009-detached')).toMatchObject({
      itemId: 'word_sense:a:b%3Ac',
      targetId: 'a',
      senseId: 'b:c',
    });
  });

  it('Drill 15 (Phase 5 F-007 merge collision): atomically normalizes pre-existing legacy v4 keys and events before canonical merge writes so colliding canonical keys never overwrite unrelated records', async () => {
    const t0 = 1_700_000_000_000;
    const db = await getDb();
    const fsrs = createInitialFsrsCard(t0);

    // Part A: Existing legacy ('a', 'b%3Ac') sits at unescaped key 'word_sense:a:b%3Ac',
    // which literally equals the canonical key of incoming ('a', 'b:c')!
    const collidingKey = makeWordSenseItemId('a', 'b:c');
    expect(collidingKey).toBe('word_sense:a:b%3Ac');
    const canonicalKeyForLegacy = makeWordSenseItemId('a', 'b%3Ac');
    expect(canonicalKeyForLegacy).toBe('word_sense:a:b%253Ac');

    const legacyItem: LearningItem = {
      id: collidingKey, // unescaped `word_sense:a:b%3Ac`
      kind: 'word_sense',
      wordId: 'a',
      senseId: 'b%3Ac',
      senseOrder: 0,
      lemma: 'escapecollide',
      displayWord: 'escapecollide',
      inflections: ['escapecollide'],
      wordMuted: false,
      sourceId: 'https://f007.example.com/legacy',
      rawSourceUrl: 'https://f007.example.com/legacy',
      sourceTitle: 'Legacy Escaped Sense',
      dedupeKey: makeWordSenseDedupeKey(
        'escapecollide',
        'https://f007.example.com/legacy',
        'Legacy sense with percent-3A.',
      ),
      payload: {
        kind: 'word_sense',
        wordForm: 'escapecollide',
        contextMeaning: '旧版含%3A义项（绝不可被覆盖）',
        nuanceNote: '旧键恰好等于另一义项的新规范键',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Legacy sense with percent-3A.',
        surroundingParagraph: 'Legacy paragraph.',
        followUpHistory: [],
      },
      fsrs,
      masteryLevel: 1,
      dueAt: t0 + 5_000,
      muted: false,
      reviewCount: 2,
      lastReviewedAt: t0 + 100,
      createdAt: t0,
      updatedAt: t0 + 100,
    };
    const legacyEvt: LearningEvent = {
      id: 'event:evt-f007-legacy',
      itemId: collidingKey,
      targetType: 'word',
      targetId: 'a',
      senseId: 'b%3Ac',
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      rating: 4,
      reviewedAt: t0 + 100,
    };
    await db.put('learningItems', legacyItem);
    await db.put('learningEvents', legacyEvt);
    await db.put('learningSources', {
      id: 'https://f007.example.com/legacy',
      normalizedUrl: 'https://f007.example.com/legacy',
      title: 'Legacy Escaped Sense',
      itemCount: 1,
      createdAt: t0,
      updatedAt: t0 + 100,
    });

    // Incoming v2 backup contains ('a', 'b:c') with canonical id 'word_sense:a:b%3Ac'
    const incomingSenseItem: ExportBundleV2['learningItems'][number] = {
      id: collidingKey,
      kind: 'word_sense',
      wordId: 'a',
      senseId: 'b:c',
      senseOrder: 0,
      lemma: 'escapecollide',
      displayWord: 'escapecollide',
      inflections: ['escapecollide'],
      wordMuted: false,
      sourceId: 'https://f007.example.com/incoming',
      rawSourceUrl: 'https://f007.example.com/incoming',
      sourceTitle: 'Incoming Colon Sense',
      dedupeKey: makeWordSenseDedupeKey(
        'escapecollide',
        'https://f007.example.com/incoming',
        'Incoming sense with literal colon.',
      ),
      payload: {
        kind: 'word_sense',
        wordForm: 'escapecollide',
        contextMeaning: '新导入含冒号义项',
        nuanceNote: '',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Incoming sense with literal colon.',
        surroundingParagraph: 'Incoming paragraph.',
        followUpHistory: [],
      },
      fsrs,
      masteryLevel: 0,
      dueAt: t0 + 200,
      muted: false,
      reviewCount: 1,
      lastReviewedAt: t0 + 200,
      createdAt: t0 + 200,
      updatedAt: t0 + 200,
    };
    const incomingBundleV2: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 300,
      words: [
        makeWord({
          id: 'a',
          lemma: 'escapecollide',
          displayWord: 'escapecollide',
          inflections: ['escapecollide'],
          senses: [
            makeSense({
              senseId: 'b:c',
              wordForm: 'escapecollide',
              contextMeaning: '新导入含冒号义项',
              nuanceNote: '',
              otherSenses: [],
              distractors: [],
              originalSentence: 'Incoming sense with literal colon.',
              surroundingParagraph: 'Incoming paragraph.',
              sourceUrl: 'https://f007.example.com/incoming',
              sourceTitle: 'Incoming Colon Sense',
              masteryLevel: 0,
              encounterCount: 1,
              lastEncounteredAt: t0 + 200,
              nextEligibleAt: t0 + 200,
              createdAt: t0 + 200,
              updatedAt: t0 + 200,
            }),
          ],
          createdAt: t0 + 200,
          updatedAt: t0 + 200,
        }),
      ],
      sentences: [],
      learningItems: [incomingSenseItem],
      learningSources: [
        {
          id: 'https://f007.example.com/incoming',
          normalizedUrl: 'https://f007.example.com/incoming',
          title: 'Incoming Colon Sense',
          itemCount: 1,
          createdAt: t0 + 200,
          updatedAt: t0 + 200,
        },
      ],
      learningEvents: [
        {
          id: 'event:evt-f007-incoming',
          itemId: collidingKey,
          targetType: 'word',
          targetId: 'a',
          senseId: 'b:c',
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 200,
        },
      ],
    };
    const incomingJson = JSON.stringify(incomingBundleV2);
    expect(validateExportBundleJson(incomingJson).ok).toBe(true);

    const mergeRes = await importBundleFromJson(incomingJson);
    expect(mergeRes.wordsMerged).toBe(1);

    const itemsAfter = await listLearningItems();
    expect(itemsAfter).toHaveLength(2);
    const preservedLegacy = await db.get('learningItems', canonicalKeyForLegacy);
    const importedColon = await db.get('learningItems', collidingKey);
    expect(preservedLegacy).toMatchObject({
      id: canonicalKeyForLegacy,
      wordId: 'a',
      senseId: 'b%3Ac',
      reviewCount: 2,
    });
    expect((preservedLegacy?.payload as WordSenseLearningPayload).contextMeaning).toBe(
      '旧版含%3A义项（绝不可被覆盖）',
    );
    expect(importedColon).toMatchObject({
      id: collidingKey,
      wordId: 'a',
      senseId: 'b:c',
      reviewCount: 1,
    });
    expect((importedColon?.payload as WordSenseLearningPayload).contextMeaning).toBe(
      '新导入含冒号义项',
    );

    const eventsAfter = await listLearningEvents();
    expect(eventsAfter).toHaveLength(2);
    expect(eventsAfter.find((e) => e.id === 'event:evt-f007-legacy')).toMatchObject({
      itemId: canonicalKeyForLegacy,
      targetId: 'a',
      senseId: 'b%3Ac',
    });
    expect(eventsAfter.find((e) => e.id === 'event:evt-f007-incoming')).toMatchObject({
      itemId: collidingKey,
      targetId: 'a',
      senseId: 'b:c',
    });

    // Part B: Two colliding legacy records in the same DB ('word_sense:x:y%3Az' and 'word_sense:x:y:z')
    // normalize cleanly in-place without clobbering each other when merging a distinct-lemma bundle
    await resetDbForTest();
    const db2 = await getDb();
    await db2.put('learningItems', {
      ...legacyItem,
      id: 'word_sense:x:y%3Az',
      wordId: 'x',
      senseId: 'y%3Az',
      lemma: 'wordx',
      displayWord: 'wordx',
      inflections: ['wordx'],
      dedupeKey: makeWordSenseDedupeKey('wordx', 'https://f007.example.com/x1', 'X1.'),
      payload: {
        ...(legacyItem.payload as WordSenseLearningPayload),
        wordForm: 'wordx',
        contextMeaning: 'X-percent',
        originalSentence: 'X1.',
      },
    });
    await db2.put('learningItems', {
      ...legacyItem,
      id: 'word_sense:x:y:z',
      wordId: 'x',
      senseId: 'y:z',
      senseOrder: 1,
      lemma: 'wordx',
      displayWord: 'wordx',
      inflections: ['wordx'],
      dedupeKey: makeWordSenseDedupeKey('wordx', 'https://f007.example.com/x2', 'X2.'),
      payload: {
        ...(legacyItem.payload as WordSenseLearningPayload),
        wordForm: 'wordx',
        contextMeaning: 'X-colon',
        originalSentence: 'X2.',
      },
    });
    await db2.put('learningEvents', {
      ...legacyEvt,
      id: 'event:evt-x-percent',
      itemId: 'word_sense:x:y%3Az',
      targetId: 'x',
      senseId: 'y%3Az',
    });
    await db2.put('learningEvents', {
      ...legacyEvt,
      id: 'event:evt-x-colon',
      itemId: 'word_sense:x:y:z',
      targetId: 'x',
      senseId: 'y:z',
    });

    const distinctLemmaBundle: ExportBundleV2 = {
      ...incomingBundleV2,
      words: [
        makeWord({
          id: 'x',
          lemma: 'differentword',
          displayWord: 'differentword',
          inflections: ['differentword'],
          senses: [
            makeSense({
              senseId: 'y:z',
              wordForm: 'differentword',
              contextMeaning: '不同词条碰撞ID',
              originalSentence: 'Distinct word.',
              sourceUrl: 'https://f007.example.com/other',
            }),
          ],
        }),
      ],
      learningItems: [
        {
          ...incomingSenseItem,
          id: makeWordSenseItemId('x', 'y:z'),
          wordId: 'x',
          senseId: 'y:z',
          lemma: 'differentword',
          displayWord: 'differentword',
          inflections: ['differentword'],
          dedupeKey: makeWordSenseDedupeKey(
            'differentword',
            'https://f007.example.com/other',
            'Distinct word.',
          ),
          payload: {
            ...(incomingSenseItem.payload as WordSenseLearningPayload),
            wordForm: 'differentword',
            contextMeaning: '不同词条碰撞ID',
            originalSentence: 'Distinct word.',
          },
        },
      ],
      learningEvents: [
        {
          id: 'event:evt-other',
          itemId: makeWordSenseItemId('x', 'y:z'),
          targetType: 'word',
          targetId: 'x',
          senseId: 'y:z',
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 300,
        },
      ],
    };

    const distinctMerge = await importBundleFromJson(JSON.stringify(distinctLemmaBundle));
    expect(distinctMerge.wordsAdded).toBe(1);

    expect(await db2.get('learningItems', 'word_sense:x:y:z')).toBeUndefined();
    const xPercent = await db2.get('learningItems', makeWordSenseItemId('x', 'y%3Az'));
    const xColon = await db2.get('learningItems', makeWordSenseItemId('x', 'y:z'));
    expect((xPercent?.payload as WordSenseLearningPayload).contextMeaning).toBe('X-percent');
    expect((xColon?.payload as WordSenseLearningPayload).contextMeaning).toBe('X-colon');

    const allWordsPartB = await listWords();
    expect(allWordsPartB).toHaveLength(2);
    const otherWord = allWordsPartB.find((w) => w.lemma === 'differentword')!;
    expect(otherWord.id).not.toBe('x');

    const allEventsPartB = await listLearningEvents();
    expect(allEventsPartB).toHaveLength(3);
    expect(allEventsPartB.find((e) => e.id === 'event:evt-x-percent')?.itemId).toBe(
      makeWordSenseItemId('x', 'y%3Az'),
    );
    expect(allEventsPartB.find((e) => e.id === 'event:evt-x-colon')?.itemId).toBe(
      makeWordSenseItemId('x', 'y:z'),
    );
    expect(allEventsPartB.find((e) => e.id === 'event:evt-other')).toMatchObject({
      itemId: makeWordSenseItemId(otherWord.id, 'y:z'),
      targetId: otherWord.id,
      senseId: 'y:z',
    });
  });

  it('Drill 16 (Phase 4 F-003 bidirectional merge order): keeps detached history separated from unrelated live records in BOTH B->A and A->B merge orders', async () => {
    const t0 = 1_700_000_000_000;
    const sharedSentenceId = 'S-shared';
    const sharedWordId = 'W-shared';
    const detachedSenseId = 's-a-deleted';
    const liveSenseId = 's-b-live';

    // 1. Build Backup A: detached historical events for deleted S-shared and W-shared (no live items)
    await importBundleFromJson(
      JSON.stringify({
        version: 1,
        exportedAt: t0,
        words: [
          makeWord({
            id: sharedWordId,
            lemma: 'obsolete',
            displayWord: 'obsolete',
            inflections: ['obsolete'],
            senses: [
              makeSense({
                senseId: detachedSenseId,
                wordForm: 'obsolete',
                contextMeaning: '已删除词义',
                originalSentence: 'Deleted A word sentence.',
                sourceUrl: 'https://backup-a.example.com/word',
                masteryLevel: 0,
                encounterCount: 0,
                lastEncounteredAt: undefined,
                nextEligibleAt: t0,
                createdAt: t0,
                updatedAt: t0,
              }),
            ],
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
        sentences: [
          makeSentence({
            id: sharedSentenceId,
            sentence: 'Deleted A sentence.',
            translation: 'A库已删除句子。',
            sourceUrl: 'https://backup-a.example.com/sent',
            masteryLevel: 0,
            reviewCount: 0,
            lastReviewedAt: undefined,
            nextEligibleAt: t0,
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
      } satisfies ExportBundle),
    );
    await recordWordEncounterAtomic({
      wordId: sharedWordId,
      senseId: detachedSenseId,
      solved: false,
      clientOpId: 'op-backup-a-word',
      now: t0 + 100,
    });
    await recordSentenceReviewAtomic({
      sentenceId: sharedSentenceId,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 1,
      reflection: 'Backup A detached sentence review',
      clientOpId: 'op-backup-a-sent',
      now: t0 + 200,
    });
    await deleteWord(sharedWordId);
    await deleteSentence(sharedSentenceId);
    const backupA = await exportLearningBundleV2(t0 + 300);
    expect(backupA.words).toHaveLength(0);
    expect(backupA.sentences).toHaveLength(0);
    expect(backupA.learningEvents).toHaveLength(2);
    const backupAJson = JSON.stringify(backupA);
    expect(validateExportBundleJson(backupAJson).ok).toBe(true);

    // 2. Build Backup B: unrelated live word W-shared and live sentence S-shared (with cached puzzle & linked events)
    await resetDbForTest();
    await importBundleFromJson(
      JSON.stringify({
        version: 1,
        exportedAt: t0,
        words: [
          makeWord({
            id: sharedWordId,
            lemma: 'resilient',
            displayWord: 'resilient',
            inflections: ['resilient'],
            senses: [
              makeSense({
                senseId: liveSenseId,
                wordForm: 'resilient',
                contextMeaning: '有韧性的',
                originalSentence: 'Live B word stays resilient.',
                sourceUrl: 'https://backup-b.example.com/word',
                masteryLevel: 0,
                encounterCount: 0,
                lastEncounteredAt: undefined,
                nextEligibleAt: t0,
                createdAt: t0,
                updatedAt: t0,
              }),
            ],
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
        sentences: [
          makeSentence({
            id: sharedSentenceId,
            sentence: 'Live B sentence must keep its own puzzle and events.',
            translation: 'B库在线句子必须保留自己的谜题与事件。',
            sourceUrl: 'https://backup-b.example.com/sent',
            masteryLevel: 0,
            reviewCount: 0,
            lastReviewedAt: undefined,
            nextEligibleAt: t0,
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
      } satisfies ExportBundle),
    );
    await saveSentencePuzzle(sharedSentenceId, makeSamplePuzzle(sharedSentenceId), t0 + 400);
    await recordWordEncounterAtomic({
      wordId: sharedWordId,
      senseId: liveSenseId,
      solved: true,
      clientOpId: 'op-backup-b-word',
      now: t0 + 500,
    });
    await recordSentenceReviewAtomic({
      sentenceId: sharedSentenceId,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 0,
      reflection: 'Backup B live sentence review',
      clientOpId: 'op-backup-b-sent',
      now: t0 + 600,
    });
    const backupB = await exportLearningBundleV2(t0 + 700);
    expect(backupB.words).toHaveLength(1);
    expect(backupB.sentences).toHaveLength(1);
    expect(backupB.learningEvents).toHaveLength(2);
    const backupBJson = JSON.stringify(backupB);
    expect(validateExportBundleJson(backupBJson).ok).toBe(true);

    // Order 1 (B then A): B imported first, then A merged -> A's detached events isolated from B's live records
    await resetDbForTest();
    await importBundleFromJson(backupBJson);
    await importBundleFromJson(backupAJson);

    const order1Words = await listWords();
    const order1Sentences = await listSentences();
    const order1Events = await listLearningEvents();
    expect(order1Words).toHaveLength(1);
    expect(order1Sentences).toHaveLength(1);
    expect(order1Events).toHaveLength(4);
    expect(order1Words[0].id).toBe(sharedWordId);
    expect(order1Sentences[0].id).toBe(sharedSentenceId);
    expect(order1Sentences[0].cachedPuzzles?.structure?.puzzle.sentenceId).toBe(sharedSentenceId);

    const o1LiveWordEvt = order1Events.find((e) => e.id === 'op:op-backup-b-word')!;
    const o1LiveSentEvt = order1Events.find((e) => e.id === 'op:op-backup-b-sent')!;
    const o1DetachedWordEvt = order1Events.find((e) => e.id === 'op:op-backup-a-word')!;
    const o1DetachedSentEvt = order1Events.find((e) => e.id === 'op:op-backup-a-sent')!;
    expect(o1LiveWordEvt.targetId).toBe(sharedWordId);
    expect(o1LiveWordEvt.itemId).toBe(makeWordSenseItemId(sharedWordId, liveSenseId));
    expect(o1LiveSentEvt.targetId).toBe(sharedSentenceId);
    expect(o1LiveSentEvt.itemId).toBe(makeSentenceItemId(sharedSentenceId));
    expect(o1DetachedWordEvt.targetId).not.toBe(order1Words[0].id);
    expect(o1DetachedWordEvt.itemId).not.toBe(
      makeWordSenseItemId(order1Words[0].id, order1Words[0].senses[0].senseId),
    );
    expect(o1DetachedSentEvt.targetId).not.toBe(order1Sentences[0].id);
    expect(o1DetachedSentEvt.itemId).not.toBe(makeSentenceItemId(order1Sentences[0].id));

    const o1ReExportJson = JSON.stringify(await exportLearningBundleV2(t0 + 800));
    expect(validateExportBundleJson(o1ReExportJson).ok).toBe(true);
    await resetDbForTest();
    await importBundleFromJson(o1ReExportJson);
    expect(await listLearningEvents()).toHaveLength(4);

    // Order 2 (A then B): A imported first, then B merged -> A's detached events stay intact and B allocates fresh IDs
    await resetDbForTest();
    await importBundleFromJson(backupAJson);
    await importBundleFromJson(backupBJson);

    const order2Words = await listWords();
    const order2Sentences = await listSentences();
    const order2Events = await listLearningEvents();
    expect(order2Words).toHaveLength(1);
    expect(order2Sentences).toHaveLength(1);
    expect(order2Events).toHaveLength(4);

    const o2LiveWord = order2Words[0];
    const o2LiveSent = order2Sentences[0];
    expect(o2LiveWord.lemma).toBe('resilient');
    expect(o2LiveWord.id).not.toBe(sharedWordId);
    expect(o2LiveSent.sentence).toBe('Live B sentence must keep its own puzzle and events.');
    expect(o2LiveSent.id).not.toBe(sharedSentenceId);
    expect(o2LiveSent.cachedPuzzles?.structure?.puzzle.sentenceId).toBe(o2LiveSent.id);

    const o2LiveWordEvt = order2Events.find((e) => e.id === 'op:op-backup-b-word')!;
    const o2LiveSentEvt = order2Events.find((e) => e.id === 'op:op-backup-b-sent')!;
    const o2DetachedWordEvt = order2Events.find((e) => e.id === 'op:op-backup-a-word')!;
    const o2DetachedSentEvt = order2Events.find((e) => e.id === 'op:op-backup-a-sent')!;

    expect(o2LiveWordEvt.targetId).toBe(o2LiveWord.id);
    expect(o2LiveWordEvt.itemId).toBe(makeWordSenseItemId(o2LiveWord.id, liveSenseId));
    expect(o2LiveSentEvt.targetId).toBe(o2LiveSent.id);
    expect(o2LiveSentEvt.itemId).toBe(makeSentenceItemId(o2LiveSent.id));

    expect(o2DetachedWordEvt.targetId).toBe(sharedWordId);
    expect(o2DetachedWordEvt.itemId).toBe(makeWordSenseItemId(sharedWordId, detachedSenseId));
    expect(o2DetachedWordEvt.targetId).not.toBe(o2LiveWord.id);
    expect(o2DetachedWordEvt.itemId).not.toBe(
      makeWordSenseItemId(o2LiveWord.id, o2LiveWord.senses[0].senseId),
    );
    expect(o2DetachedSentEvt.targetId).toBe(sharedSentenceId);
    expect(o2DetachedSentEvt.itemId).toBe(makeSentenceItemId(sharedSentenceId));
    expect(o2DetachedSentEvt.targetId).not.toBe(o2LiveSent.id);
    expect(o2DetachedSentEvt.itemId).not.toBe(makeSentenceItemId(o2LiveSent.id));

    const o2ReExportJson = JSON.stringify(await exportLearningBundleV2(t0 + 900));
    expect(validateExportBundleJson(o2ReExportJson).ok).toBe(true);
    await resetDbForTest();
    await importBundleFromJson(o2ReExportJson);
    const o2RestoredWords = await listWords();
    const o2RestoredSentences = await listSentences();
    const o2RestoredEvents = await listLearningEvents();
    expect(o2RestoredWords[0].id).toBe(o2LiveWord.id);
    expect(o2RestoredSentences[0].id).toBe(o2LiveSent.id);
    expect(o2RestoredSentences[0].cachedPuzzles?.structure?.puzzle.sentenceId).toBe(o2LiveSent.id);
    expect(o2RestoredEvents).toHaveLength(4);
    expect(
      o2RestoredEvents.find((e) => e.id === 'op:op-backup-a-sent')?.targetId,
    ).toBe(sharedSentenceId);
    expect(
      o2RestoredEvents.find((e) => e.id === 'op:op-backup-b-sent')?.targetId,
    ).toBe(o2LiveSent.id);

    // Order 2 extra guard: merging a new sense onto a live word whose wordId also has a detached deleted-sense event
    // must allocate a fresh senseId rather than reusing the deleted sense's exact senseId
    const dbExtra = await getDb();
    const deletedSenseIdOnLiveWord = 's-deleted-on-resilient';
    await dbExtra.put('learningEvents', {
      id: 'event:evt-deleted-sense-on-live',
      itemId: makeWordSenseItemId(o2LiveWord.id, deletedSenseIdOnLiveWord),
      targetType: 'word',
      targetId: o2LiveWord.id,
      senseId: deletedSenseIdOnLiveWord,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: false,
      rating: 1,
      reviewedAt: t0 + 950,
    });

    const mergeSameLemmaSenseCollision: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 1_000,
      words: [
        makeWord({
          id: 'w_remote_resilient',
          lemma: 'resilient',
          displayWord: 'resilient',
          inflections: ['resilient'],
          senses: [
            makeSense({
              senseId: deletedSenseIdOnLiveWord,
              wordForm: 'resilient',
              contextMeaning: '快速恢复的',
              originalSentence: 'A resilient queue recovers quickly.',
              sourceUrl: 'https://backup-c.example.com/resilient-2',
            }),
          ],
        }),
      ],
      sentences: [],
      learningItems: [
        {
          id: makeWordSenseItemId('w_remote_resilient', deletedSenseIdOnLiveWord),
          kind: 'word_sense',
          wordId: 'w_remote_resilient',
          senseId: deletedSenseIdOnLiveWord,
          senseOrder: 0,
          lemma: 'resilient',
          displayWord: 'resilient',
          inflections: ['resilient'],
          wordMuted: false,
          wordCreatedAt: 1_699_990_000_000,
          wordUpdatedAt: 1_700_000_000_000,
          sourceId: 'https://backup-c.example.com/resilient-2',
          rawSourceUrl: 'https://backup-c.example.com/resilient-2',
          sourceTitle: 'Engineering Guide',
          dedupeKey: makeWordSenseDedupeKey(
            'resilient',
            'https://backup-c.example.com/resilient-2',
            'A resilient queue recovers quickly.',
          ),
          payload: {
            kind: 'word_sense',
            wordForm: 'resilient',
            phonetic: '/əˈdres/',
            partOfSpeech: 'verb',
            contextMeaning: '快速恢复的',
            nuanceNote: '常见于正式讨论与工程语境',
            otherSenses: ['演说', '地址'],
            distractors: [{ meaning: '回避', distinctionNote: '含义相反' }],
            originalSentence: 'A resilient queue recovers quickly.',
            surroundingParagraph: 'We must address this bottleneck before launch to preserve latency.',
            followUpHistory: [],
          },
          fsrs: createInitialFsrsCard(1_699_990_000_000),
          masteryLevel: 1,
          dueAt: 1_700_043_200_000,
          muted: false,
          reviewCount: 2,
          lastReviewedAt: 1_700_000_000_000,
          createdAt: 1_699_990_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
      learningSources: [],
      learningEvents: [
        {
          id: 'event:evt-new-sense-c',
          itemId: makeWordSenseItemId('w_remote_resilient', deletedSenseIdOnLiveWord),
          targetType: 'word',
          targetId: 'w_remote_resilient',
          senseId: deletedSenseIdOnLiveWord,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 1_000,
        },
      ],
    };

    const mergeExtraRes = await importBundleFromJson(JSON.stringify(mergeSameLemmaSenseCollision));
    expect(mergeExtraRes.wordsMerged).toBe(1);
    const updatedResilient = (await listWords()).find((w) => w.lemma === 'resilient')!;
    expect(updatedResilient.senses).toHaveLength(2);
    const addedSenseC = updatedResilient.senses.find(
      (s) => s.originalSentence === 'A resilient queue recovers quickly.',
    )!;
    expect(addedSenseC.senseId).not.toBe(deletedSenseIdOnLiveWord);
    const eventsExtra = await listLearningEvents();
    expect(eventsExtra.find((e) => e.id === 'event:evt-deleted-sense-on-live')).toMatchObject({
      targetId: o2LiveWord.id,
      senseId: deletedSenseIdOnLiveWord,
      itemId: makeWordSenseItemId(o2LiveWord.id, deletedSenseIdOnLiveWord),
    });
    expect(eventsExtra.find((e) => e.id === 'event:evt-new-sense-c')).toMatchObject({
      targetId: o2LiveWord.id,
      senseId: addedSenseC.senseId,
      itemId: makeWordSenseItemId(o2LiveWord.id, addedSenseC.senseId),
    });
  });

  it('Drill 17 (Phase 4 F-001 regression): drives V2 restore directly from canonical learningItems & merges learningSources even when words/sentences projections are empty or stale', async () => {
    const t0 = 1_700_000_000_000;
    const sourceUrlWord = 'https://f001.example.com/article#part-1';
    const sourceUrlSent = 'https://f001.example.com/article#part-2';
    const canonicalSourceId = normalizePageUrl(sourceUrlWord);

    const canonicalFsrsWord = {
      ...createInitialFsrsCard(t0),
      stability: 7.5,
      difficulty: 4.2,
      reps: 3,
      state: 'review' as const,
      lastReviewAt: t0 + 5_000,
      dueAt: t0 + 50_000,
    };
    const canonicalFsrsSent = {
      ...createInitialFsrsCard(t0),
      stability: 12.25,
      difficulty: 3.8,
      reps: 4,
      state: 'review' as const,
      lastReviewAt: t0 + 6_000,
      dueAt: t0 + 80_000,
    };

    const canonicalWordItem: ExportBundleV2['learningItems'][number] = {
      id: makeWordSenseItemId('w-canon-1', 's-canon-2'),
      kind: 'word_sense',
      wordId: 'w-canon-1',
      senseId: 's-canon-2',
      senseOrder: 2,
      lemma: 'canonical',
      displayWord: 'canonical',
      inflections: ['canonical', 'canonicals'],
      wordMuted: true,
      wordCreatedAt: 1_000,
      wordUpdatedAt: 9_500,
      sourceId: canonicalSourceId,
      rawSourceUrl: sourceUrlWord,
      sourceTitle: 'Item Raw Title',
      dedupeKey: makeWordSenseDedupeKey('canonical', sourceUrlWord, 'Canonical data drives restore.'),
      payload: {
        kind: 'word_sense',
        wordForm: 'canonical',
        phonetic: '/kəˈnɒnɪkl/',
        partOfSpeech: 'adj.',
        contextMeaning: '规范的；权威的',
        nuanceNote: '来自 canonical learningItems',
        otherSenses: ['正典的'],
        distractors: [{ meaning: '临时的', distinctionNote: '语义相反' }],
        originalSentence: 'Canonical data drives restore.',
        surroundingParagraph: 'Canonical data drives restore cleanly without projection drift.',
        followUpHistory: [
          { role: 'user', content: 'canonical 常见搭配？', createdAt: t0 + 100 },
          { role: 'assistant', content: 'canonical representation / canonical form。', createdAt: t0 + 200 },
        ],
        userNote: 'canonical note preserved',
      },
      fsrs: canonicalFsrsWord,
      masteryLevel: 3,
      dueAt: canonicalFsrsWord.dueAt,
      muted: false,
      reviewCount: 3,
      lastReviewedAt: t0 + 5_000,
      createdAt: t0 + 100,
      updatedAt: t0 + 5_000,
    };

    const canonicalPuzzle = makeSamplePuzzle('sent-canon-1');
    const canonicalSentItem: ExportBundleV2['learningItems'][number] = {
      id: makeSentenceItemId('sent-canon-1'),
      kind: 'sentence',
      sentenceId: 'sent-canon-1',
      sourceId: canonicalSourceId,
      rawSourceUrl: sourceUrlSent,
      sourceTitle: 'Item Raw Title',
      dedupeKey: makeSentenceDedupeKey(
        sourceUrlSent,
        'Only canonical items preserve every FSRS field across backups.',
      ),
      payload: {
        kind: 'sentence',
        sentence: 'Only canonical items preserve every FSRS field across backups.',
        translation: '唯有规范条目能在备份间完整保留每个 FSRS 字段。',
        surroundingParagraph: 'Surrounding paragraph for canonical restore.',
        dissection: {
          coreTrunk: 'canonical items preserve every FSRS field',
          clauses: [
            {
              text: 'Only canonical items preserve every FSRS field',
              role: '主句',
              explanation: '主句结构',
            },
          ],
          grammarPoints: ['Only + 主语'],
        },
        extensions: {
          patterns: [{ template: 'Only X preserve Y.', explanation: '唯一条件强调' }],
          examples: [{ en: 'Only pure functions stay predictable.', zh: '唯有纯函数保持可预测。' }],
          nuanceNote: '强调唯一依赖',
        },
        followUpHistory: [
          { role: 'user', content: 'Only 在句首何时倒装？', createdAt: t0 + 300 },
          { role: 'assistant', content: '修饰状语放句首才倒装，修饰主语不倒装。', createdAt: t0 + 400 },
        ],
        userNote: 'canonical sentence note',
      },
      fsrs: canonicalFsrsSent,
      masteryLevel: 3,
      dueAt: canonicalFsrsSent.dueAt,
      muted: true,
      reviewCount: 4,
      lastReviewedAt: t0 + 6_000,
      cachedPuzzles: {
        structure: {
          puzzle: canonicalPuzzle,
          generatedAt: t0 + 4_000,
          lastAttemptedAt: t0 + 6_000,
        },
      },
      imitations: [
        {
          id: 'imit-canon-1',
          draft: 'Only explicit schemas prevent silent drift.',
          feedback: '准确使用 Only 修饰主语不倒装结构。',
          createdAt: t0 + 5_500,
        },
      ],
      createdAt: t0 + 200,
      updatedAt: t0 + 6_000,
    };

    // Compatibility projections intentionally empty/stale/disagreeing!
    const v2StaleProjectionsBundle: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 10_000,
      words: [
        makeWord({
          id: 'w-stale-ignored',
          lemma: 'staleignored',
          displayWord: 'staleignored',
          senses: [
            makeSense({
              senseId: 's-stale-ignored',
              wordForm: 'staleignored',
              contextMeaning: '旧投影应被忽略',
              originalSentence: 'Stale projection should be ignored.',
              sourceUrl: 'https://stale.example.com/ignored',
            }),
          ],
        }),
      ],
      sentences: [],
      learningItems: [canonicalWordItem, canonicalSentItem],
      learningSources: [
        {
          id: canonicalSourceId,
          normalizedUrl: canonicalSourceId,
          title: 'Curated Canonical Guide Title',
          itemCount: 99, // Intentionally drifted in JSON; import must recompute exact count = 2
          createdAt: 500,
          updatedAt: t0 + 20_000,
        },
      ],
      learningEvents: [],
    };

    const json = JSON.stringify(v2StaleProjectionsBundle);
    expect(validateExportBundleJson(json).ok).toBe(true);
    const importRes = await importBundleFromJson(json);
    expect(importRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    // Stale projection word MUST NOT appear
    const restoredWords = await listWords();
    expect(restoredWords).toHaveLength(1);
    expect(restoredWords[0].id).toBe('w-canon-1');
    expect(restoredWords[0].lemma).toBe('canonical');
    expect(restoredWords[0].muted).toBe(true);
    expect(restoredWords[0].createdAt).toBe(1_000);
    expect(restoredWords[0].updatedAt).toBe(9_500);
    expect(restoredWords[0].senses[0].fsrs).toEqual(canonicalFsrsWord);
    expect(restoredWords[0].senses[0].followUpHistory).toHaveLength(2);
    expect(restoredWords[0].senses[0].userNote).toBe('canonical note preserved');

    const db = await getDb();
    const storedWordItem = await db.get(
      'learningItems',
      makeWordSenseItemId('w-canon-1', 's-canon-2'),
    );
    expect(storedWordItem?.senseOrder).toBe(2);
    expect(storedWordItem?.wordCreatedAt).toBe(1_000);
    expect(storedWordItem?.wordUpdatedAt).toBe(9_500);

    const restoredSentence = await getSentenceEntryById('sent-canon-1');
    expect(restoredSentence).toBeDefined();
    expect(restoredSentence?.fsrs).toEqual(canonicalFsrsSent);
    expect(restoredSentence?.muted).toBe(true);
    expect(restoredSentence?.cachedPuzzles?.structure?.puzzle).toEqual(canonicalPuzzle);
    expect(restoredSentence?.imitations).toEqual(canonicalSentItem.imitations);
    expect(restoredSentence?.followUpHistory).toHaveLength(2);

    // Source metadata recovered from learningSources with exact recomputed itemCount = 2
    const sources = await listLearningSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]).toEqual({
      id: canonicalSourceId,
      normalizedUrl: canonicalSourceId,
      title: 'Curated Canonical Guide Title',
      itemCount: 2,
      createdAt: 500,
      updatedAt: t0 + 20_000,
    });

    // Also verify empty words/sentences projections + deterministic newer-title merge on existing source
    const mergeNewerSourceBundle: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 30_000,
      words: [],
      sentences: [],
      learningItems: [
        {
          ...canonicalWordItem,
          id: makeWordSenseItemId('w-canon-2', 's-canon-3'),
          wordId: 'w-canon-2',
          senseId: 's-canon-3',
          lemma: 'secondcanon',
          displayWord: 'secondcanon',
          inflections: ['secondcanon'],
          wordMuted: false,
          dedupeKey: makeWordSenseDedupeKey(
            'secondcanon',
            sourceUrlWord,
            'Second canonical item on same source.',
          ),
          payload: {
            ...(canonicalWordItem.payload as WordSenseLearningPayload),
            wordForm: 'secondcanon',
            contextMeaning: '第二规范词',
            originalSentence: 'Second canonical item on same source.',
          },
        },
      ],
      learningSources: [
        {
          id: canonicalSourceId,
          normalizedUrl: canonicalSourceId,
          title: 'Updated Canonical Title',
          itemCount: 500,
          createdAt: 250,
          updatedAt: t0 + 25_000,
        },
      ],
      learningEvents: [],
    };
    const mergeSourceRes = await importBundleFromJson(JSON.stringify(mergeNewerSourceBundle));
    expect(mergeSourceRes.wordsAdded).toBe(1);
    const sourcesAfterMerge = await listLearningSources();
    expect(sourcesAfterMerge).toHaveLength(1);
    expect(sourcesAfterMerge[0]).toEqual({
      id: canonicalSourceId,
      normalizedUrl: canonicalSourceId,
      title: 'Updated Canonical Title',
      itemCount: 3,
      createdAt: 250,
      updatedAt: t0 + 25_000,
    });
  });

  it('Drill 18 (Phase 4 F-003 cross-type ID isolation): live sentence shared-id-42 does NOT mask detached word-level event, forcing incoming word to allocate fresh wordId', async () => {
    const t0 = 1_700_000_000_000;
    const sharedId = 'shared-id-42';

    // Seed destination DB with a live sentence id='shared-id-42' AND a detached word-level event (itemId: null, targetType: 'word', targetId: 'shared-id-42')
    await importBundleFromJson(
      JSON.stringify({
        version: 1,
        exportedAt: t0,
        words: [],
        sentences: [
          makeSentence({
            id: sharedId,
            sentence: 'Destination live sentence owns shared-id-42.',
            sourceUrl: 'https://dest.example.com/sent-42',
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
      } satisfies ExportBundle),
    );
    const db = await getDb();
    await db.put('learningEvents', {
      id: 'event:detached-word-legacy-42',
      itemId: null,
      targetType: 'word',
      targetId: sharedId,
      senseId: null,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: false,
      rating: 1,
      reflection: 'legacy detached word-level event',
      reviewedAt: t0 + 100,
    });

    // Merge incoming word whose wordId is ALSO 'shared-id-42'
    const incomingWordBundle: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 500,
      words: [],
      sentences: [],
      learningItems: [
        {
          id: makeWordSenseItemId(sharedId, 's-in-42'),
          kind: 'word_sense',
          wordId: sharedId,
          senseId: 's-in-42',
          senseOrder: 0,
          lemma: 'crosstype',
          displayWord: 'crosstype',
          inflections: ['crosstype'],
          wordMuted: false,
          wordCreatedAt: t0 + 200,
          wordUpdatedAt: t0 + 200,
          sourceId: 'https://incoming.example.com/word-42',
          rawSourceUrl: 'https://incoming.example.com/word-42',
          sourceTitle: 'Incoming Word',
          dedupeKey: makeWordSenseDedupeKey(
            'crosstype',
            'https://incoming.example.com/word-42',
            'Incoming word must not attach to detached word event.',
          ),
          payload: {
            kind: 'word_sense',
            wordForm: 'crosstype',
            contextMeaning: '跨类型隔离',
            nuanceNote: '',
            otherSenses: [],
            distractors: [],
            originalSentence: 'Incoming word must not attach to detached word event.',
            surroundingParagraph: 'Paragraph.',
            followUpHistory: [],
          },
          fsrs: createInitialFsrsCard(t0 + 200),
          masteryLevel: 0,
          dueAt: t0 + 200,
          muted: false,
          reviewCount: 0,
          createdAt: t0 + 200,
          updatedAt: t0 + 200,
        },
      ],
      learningSources: [],
      learningEvents: [
        {
          id: 'event:incoming-word-42',
          itemId: makeWordSenseItemId(sharedId, 's-in-42'),
          targetType: 'word',
          targetId: sharedId,
          senseId: 's-in-42',
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: true,
          rating: 4,
          reviewedAt: t0 + 300,
        },
      ],
    };

    const res = await importBundleFromJson(JSON.stringify(incomingWordBundle));
    expect(res.wordsAdded).toBe(1);

    const words = await listWords();
    expect(words).toHaveLength(1);
    expect(words[0].id).not.toBe(sharedId);

    const liveSent = await getSentenceEntryById(sharedId);
    expect(liveSent?.sentence).toBe('Destination live sentence owns shared-id-42.');

    const events = await listLearningEvents();
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.id === 'event:detached-word-legacy-42')).toMatchObject({
      itemId: null,
      targetType: 'word',
      targetId: sharedId,
      senseId: null,
    });
    expect(events.find((e) => e.id === 'event:incoming-word-42')).toMatchObject({
      itemId: makeWordSenseItemId(words[0].id, 's-in-42'),
      targetType: 'word',
      targetId: words[0].id,
      senseId: 's-in-42',
    });
  });

  it('Drill 19 (Phase 4 F-004 round-trip): commits sentence review with hintsUsed: 25 via recordLearningReviewAtomic, exports V2, and restores cleanly', async () => {
    const t0 = 1_700_000_000_000;
    const { entry: sent } = await upsertSentence(
      {
        sentence: 'Consistent hint bounds prevent backup rejection after valid review commits.',
        translation: '一致的提示上限可防止合法复习记录在恢复时被拒。',
        surroundingParagraph: 'Consistent hint bounds context.',
        sourceUrl: 'https://f004.example.com/hints',
        sourceTitle: 'Hints Bounds',
        dissection: { coreTrunk: 'Consistent hint bounds prevent rejection.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
      t0,
    );

    const reviewRes = await recordLearningReviewAtomic({
      targetType: 'sentence',
      targetId: sent.id,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 25,
      clientOpId: 'op-f004-hints-25',
      now: t0 + 1_000,
    });
    expect(reviewRes.event.hintsUsed).toBe(25);

    const exportedV2 = await exportLearningBundleV2(t0 + 2_000);
    const exportedJson = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(exportedJson).ok).toBe(true);

    await resetDbForTest();
    const restoreRes = await importBundleFromJson(exportedJson);
    expect(restoreRes.sentencesAdded).toBe(1);

    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(1);
    expect(restoredEvents[0].hintsUsed).toBe(25);
  });

  it('Drill 20 (Phase 4 F-008 regression): preserves independent word.createdAt=1000 and word.updatedAt=9000 across v3->v4 migration, listWords, V2 export/restore, and word mutations', async () => {
    const v3 = await openRawV3Db();
    await v3.put(
      'words',
      makeWord({
        id: 'w-f008-ts',
        lemma: 'chronos',
        displayWord: 'chronos',
        inflections: ['chronos'],
        createdAt: 1_000,
        updatedAt: 9_000,
        senses: [
          makeSense({
            senseId: 's-f008-1',
            wordForm: 'chronos',
            contextMeaning: '时间；年代',
            originalSentence: 'Word timestamps remain independent of sense timestamps.',
            sourceUrl: 'https://f008.example.com/time#1',
            createdAt: 2_000,
            updatedAt: 3_000,
          }),
          makeSense({
            senseId: 's-f008-2',
            wordForm: 'chronos',
            contextMeaning: '时序',
            originalSentence: 'Second sense with narrower timestamps.',
            sourceUrl: 'https://f008.example.com/time#2',
            createdAt: 2_500,
            updatedAt: 4_000,
          }),
        ],
      }),
    );
    v3.close();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    const rawItem1 = await db.get('learningItems', makeWordSenseItemId('w-f008-ts', 's-f008-1'));
    expect(rawItem1?.wordCreatedAt).toBe(1_000);
    expect(rawItem1?.wordUpdatedAt).toBe(9_000);
    expect(rawItem1?.createdAt).toBe(2_000);
    expect(rawItem1?.updatedAt).toBe(3_000);

    const migratedWords = await listWords();
    expect(migratedWords).toHaveLength(1);
    expect(migratedWords[0].createdAt).toBe(1_000);
    expect(migratedWords[0].updatedAt).toBe(9_000);
    expect(migratedWords[0].senses[0].createdAt).toBe(2_000);
    expect(migratedWords[0].senses[0].updatedAt).toBe(3_000);

    // V2 export -> reset -> V2 restore preserves exact wordCreatedAt=1000 & wordUpdatedAt=9000
    const exportedV2 = await exportLearningBundleV2(10_000);
    expect(exportedV2.words[0].createdAt).toBe(1_000);
    expect(exportedV2.words[0].updatedAt).toBe(9_000);
    const v2Json = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(v2Json).ok).toBe(true);

    await resetDbForTest();
    await importBundleFromJson(v2Json);

    const restoredWords = await listWords();
    expect(restoredWords).toHaveLength(1);
    expect(restoredWords[0].createdAt).toBe(1_000);
    expect(restoredWords[0].updatedAt).toBe(9_000);
    expect(restoredWords[0].senses[0].createdAt).toBe(2_000);
    expect(restoredWords[0].senses[0].updatedAt).toBe(3_000);

    // Word-level mute & sense removal bump wordUpdatedAt monotonically while preserving wordCreatedAt=1000
    await setWordMuted('w-f008-ts', true);
    const afterMute = await listWords();
    expect(afterMute[0].createdAt).toBe(1_000);
    expect(afterMute[0].updatedAt).toBeGreaterThanOrEqual(9_000);
    expect(afterMute[0].senses[0].updatedAt).toBe(3_000);

    await removeWordSense('w-f008-ts', 's-f008-1');
    const afterRemove = await listWords();
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0].createdAt).toBe(1_000);
    expect(afterRemove[0].updatedAt).toBeGreaterThanOrEqual(afterMute[0].updatedAt);
    expect(afterRemove[0].senses).toHaveLength(1);
    expect(afterRemove[0].senses[0].createdAt).toBe(2_500);
    expect(afterRemove[0].senses[0].updatedAt).toBe(4_000);
  });

  it('Drill 21 (Phase 4 F-001 empty canonical regression): restoring V2 backup with learningItems: [] alongside stale words/sentences projections restores ZERO live items while V1 backups still restore', async () => {
    const t0 = 1_700_000_000_000;
    const staleWord = makeWord({
      id: 'w-stale-v2-empty',
      lemma: 'ephemeral',
      displayWord: 'ephemeral',
      inflections: ['ephemeral'],
      senses: [
        makeSense({
          senseId: 's-stale-1',
          wordForm: 'ephemeral',
          contextMeaning: '短暂的',
          originalSentence: 'Stale projections must never resurrect empty V2 canonical stores.',
          sourceUrl: 'https://f001-empty.example.com/word',
        }),
      ],
    });
    const staleSentence = makeSentence({
      id: 'sent-stale-v2-empty',
      sentence: 'Empty V2 learningItems means zero live items regardless of compatibility projections.',
      sourceUrl: 'https://f001-empty.example.com/sent',
    });

    const emptyCanonicalV2: ExportBundleV2 = {
      version: 2,
      exportedAt: t0,
      words: [staleWord],
      sentences: [staleSentence],
      learningItems: [],
      learningSources: [
        {
          id: 'https://f001-empty.example.com/word',
          normalizedUrl: 'https://f001-empty.example.com/word',
          title: 'Stale Source',
          itemCount: 5,
          createdAt: t0,
          updatedAt: t0,
        },
      ],
      learningEvents: [],
    };

    const jsonV2 = JSON.stringify(emptyCanonicalV2);
    expect(validateExportBundleJson(jsonV2).ok).toBe(true);
    const v2Res = await importBundleFromJson(jsonV2);
    expect(v2Res).toEqual({
      wordsAdded: 0,
      wordsMerged: 0,
      sentencesAdded: 0,
      sanitizedUrlsCount: 0,
    });
    expect(await listWords()).toHaveLength(0);
    expect(await listSentences()).toHaveLength(0);
    expect(await listLearningItems()).toHaveLength(0);
    expect(await listLearningSources()).toHaveLength(0);

    // Confirm V1 projection-based restore still works cleanly
    const v1Bundle: ExportBundle = {
      version: 1,
      exportedAt: t0 + 1_000,
      words: [staleWord],
      sentences: [staleSentence],
    };
    const v1Res = await importBundleFromJson(JSON.stringify(v1Bundle));
    expect(v1Res).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });
    expect(await listWords()).toHaveLength(1);
    expect(await listSentences()).toHaveLength(1);
  });

  it('Drill 22 (Phase 4 F-012 word-level itemId:null events): preserves targetId on clean V2 restore of migrated v3->v4 word logs and remaps targetId on ID-changing merge & collision without false detachment', async () => {
    const t0 = 1_700_000_000_000;
    const v3WordId = 'w-v3-wordlevel-1';
    const v3SenseId = 's-v3-wordlevel-1';

    // Part A: v3 -> v4 migration with word-level ReviewLog (senseId omitted -> itemId: null, targetId: v3WordId)
    const v3 = await openRawV3Db();
    await v3.put(
      'words',
      makeWord({
        id: v3WordId,
        lemma: 'anchor',
        displayWord: 'anchor',
        inflections: ['anchor', 'anchors'],
        createdAt: t0,
        updatedAt: t0,
        senses: [
          makeSense({
            senseId: v3SenseId,
            wordForm: 'anchor',
            contextMeaning: '锚；支柱',
            originalSentence: 'Word-level history anchors across clean restores.',
            sourceUrl: 'https://f012.example.com/anchor',
            createdAt: t0,
            updatedAt: t0,
          }),
        ],
      }),
    );
    await v3.put('reviewLogs', {
      id: 'log-v3-word-only',
      targetType: 'word',
      targetId: v3WordId,
      puzzleType: 'in-page-meaning',
      hintsUsed: 0,
      solved: true,
      reflection: 'word-level v3 review log',
      reviewedAt: t0 + 100,
    });
    v3.close();

    const migratedDb = await getDb();
    expect(migratedDb.version).toBe(DB_VERSION);
    const migratedEvents = await listLearningEvents();
    expect(migratedEvents).toHaveLength(1);
    expect(migratedEvents[0]).toMatchObject({
      id: 'event:log-v3-word-only',
      itemId: null,
      targetType: 'word',
      targetId: v3WordId,
      senseId: null,
    });

    // Export V2 -> reset DB -> clean restore into empty DB
    const exportedV2 = await exportLearningBundleV2(t0 + 200);
    const exportedV2Json = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(exportedV2Json).ok).toBe(true);

    await resetDbForTest();
    const cleanRestoreRes = await importBundleFromJson(exportedV2Json);
    expect(cleanRestoreRes.wordsAdded).toBe(1);

    const restoredWords = await listWords();
    expect(restoredWords).toHaveLength(1);
    expect(restoredWords[0].id).toBe(v3WordId);

    const restoredEvents = await listLearningEvents();
    expect(restoredEvents).toHaveLength(1);
    expect(restoredEvents[0]).toMatchObject({
      id: 'event:log-v3-word-only',
      itemId: null,
      targetType: 'word',
      targetId: restoredWords[0].id,
      senseId: null,
      reflection: 'word-level v3 review log',
    });
    expect(restoredEvents[0].targetId.startsWith('detached_target:')).toBe(false);

    // Part B: ID-changing merge (by lemma) AND ID-changing fresh insert collision
    await resetDbForTest();
    const localAnchor = await upsertWordSense(
      {
        lemma: 'anchor',
        displayWord: 'anchor',
        wordForm: 'anchor',
        inflections: ['anchor'],
        contextMeaning: '固定',
        nuanceNote: '本地已有不同 wordId 的同名词条',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Local anchor sentence with distinct wordId.',
        surroundingParagraph: 'Local anchor context.',
        sourceUrl: 'https://f012.example.com/local-anchor',
        sourceTitle: 'Local Anchor',
      },
      t0 + 500,
    );
    const localBeacon = await upsertWordSense(
      {
        lemma: 'beacon',
        displayWord: 'beacon',
        wordForm: 'beacon',
        inflections: ['beacon'],
        contextMeaning: '灯塔',
        nuanceNote: '用于触发 fresh wordId 碰撞重分配',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Local beacon sentence.',
        surroundingParagraph: 'Local beacon context.',
        sourceUrl: 'https://f012.example.com/local-beacon',
        sourceTitle: 'Local Beacon',
      },
      t0 + 500,
    );
    const localHarbor = await upsertWordSense(
      {
        lemma: 'harbor',
        displayWord: 'harbor',
        wordForm: 'harbor',
        inflections: ['harbor'],
        contextMeaning: '港口',
        nuanceNote: '用于验证真正游离的 itemId:null 历史仍被隔离',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Local harbor sentence.',
        surroundingParagraph: 'Local harbor context.',
        sourceUrl: 'https://f012.example.com/local-harbor',
        sourceTitle: 'Local Harbor',
      },
      t0 + 500,
    );
    expect(localAnchor.word.id).not.toBe(v3WordId);

    const collidingIncomingWordId = localBeacon.word.id;
    const candleItem: ExportBundleV2['learningItems'][number] = {
      id: makeWordSenseItemId(collidingIncomingWordId, 's-candle-1'),
      kind: 'word_sense',
      wordId: collidingIncomingWordId,
      senseId: 's-candle-1',
      senseOrder: 0,
      lemma: 'candle',
      displayWord: 'candle',
      inflections: ['candle'],
      wordMuted: false,
      wordCreatedAt: t0 + 600,
      wordUpdatedAt: t0 + 600,
      sourceId: 'https://f012.example.com/candle',
      rawSourceUrl: 'https://f012.example.com/candle',
      sourceTitle: 'Candle Doc',
      dedupeKey: makeWordSenseDedupeKey(
        'candle',
        'https://f012.example.com/candle',
        'A colliding wordId allocates a fresh targetWordId.',
      ),
      payload: {
        kind: 'word_sense',
        wordForm: 'candle',
        contextMeaning: '蜡烛',
        nuanceNote: '',
        otherSenses: [],
        distractors: [],
        originalSentence: 'A colliding wordId allocates a fresh targetWordId.',
        surroundingParagraph: 'Context.',
        followUpHistory: [],
      },
      fsrs: createInitialFsrsCard(t0 + 600),
      masteryLevel: 0,
      dueAt: t0 + 600,
      muted: false,
      reviewCount: 0,
      createdAt: t0 + 600,
      updatedAt: t0 + 600,
    };

    const mergeBundle: ExportBundleV2 = {
      version: 2,
      exportedAt: t0 + 1_000,
      words: exportedV2.words,
      sentences: [],
      learningItems: [...exportedV2.learningItems, candleItem],
      learningSources: exportedV2.learningSources,
      learningEvents: [
        ...exportedV2.learningEvents,
        {
          id: 'event:log-candle-word-only',
          itemId: null,
          targetType: 'word',
          targetId: collidingIncomingWordId,
          senseId: null,
          puzzleType: 'in-page-meaning',
          hintsUsed: 1,
          solved: true,
          rating: 3,
          reviewedAt: t0 + 700,
        },
        {
          id: 'event:log-truly-detached-colliding',
          itemId: null,
          targetType: 'word',
          targetId: localHarbor.word.id,
          senseId: null,
          puzzleType: 'in-page-meaning',
          hintsUsed: 0,
          solved: false,
          rating: 1,
          reviewedAt: t0 + 800,
        },
      ],
    };

    const mergeRes = await importBundleFromJson(JSON.stringify(mergeBundle));
    expect(mergeRes).toEqual({
      wordsAdded: 1,
      wordsMerged: 1,
      sentencesAdded: 0,
      sanitizedUrlsCount: 0,
    });

    const wordsAfterMerge = await listWords();
    const addedCandle = wordsAfterMerge.find((w) => w.lemma === 'candle')!;
    expect(addedCandle.id).not.toBe(collidingIncomingWordId);

    const eventsAfterMerge = await listLearningEvents();
    expect(eventsAfterMerge).toHaveLength(3);
    expect(eventsAfterMerge.find((e) => e.id === 'event:log-v3-word-only')).toMatchObject({
      itemId: null,
      targetType: 'word',
      targetId: localAnchor.word.id,
      senseId: null,
    });
    expect(eventsAfterMerge.find((e) => e.id === 'event:log-candle-word-only')).toMatchObject({
      itemId: null,
      targetType: 'word',
      targetId: addedCandle.id,
      senseId: null,
    });
    const detachedHarborEvt = eventsAfterMerge.find(
      (e) => e.id === 'event:log-truly-detached-colliding',
    )!;
    expect(detachedHarborEvt.itemId).toBeNull();
    expect(detachedHarborEvt.senseId).toBeNull();
    expect(detachedHarborEvt.targetId).not.toBe(localHarbor.word.id);
    expect(detachedHarborEvt.targetId.startsWith('detached_target:')).toBe(true);
  });

  it('Drill 23 (Phase 4 F-013 Unicode URL round-trip): saves sentences with <=2,048-char CJK URLs whose normalized sourceId exceeds 2,048 chars, exports V2, validates, and restores cleanly', async () => {
    const t0 = 1_700_000_000_000;
    const unicodeUrl300 = `https://unicode.example.com/articles/${'文'.repeat(300)}`;
    const unicodeUrl2000 = `https://unicode.example.com/long/${'字'.repeat(2000)}`;
    expect(unicodeUrl300.length).toBeLessThanOrEqual(2048);
    expect(unicodeUrl2000.length).toBeLessThanOrEqual(2048);

    const expectedSourceId300 = normalizePageUrl(unicodeUrl300);
    const expectedSourceId2000 = normalizePageUrl(unicodeUrl2000);
    expect(expectedSourceId300.length).toBeGreaterThan(2048);
    expect(expectedSourceId2000.length).toBeGreaterThan(18_000);

    await upsertSentence(
      {
        sentence: 'Unicode paths expand ninefold under UTF-8 percent-encoding.',
        translation: 'Unicode 路径在 UTF-8 百分号编码下会扩展至 9 倍。',
        surroundingParagraph: 'Unicode URL test paragraph.',
        sourceUrl: unicodeUrl300,
        sourceTitle: '中文路径测试 300',
        dissection: { coreTrunk: 'Unicode paths expand.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
      t0,
    );
    await upsertSentence(
      {
        sentence: 'Maximum length CJK URLs still export and restore cleanly.',
        translation: '极限长度的中文 URL 仍可正常导出与恢复。',
        surroundingParagraph: 'Near-2048 Unicode URL paragraph.',
        sourceUrl: unicodeUrl2000,
        sourceTitle: '中文路径测试 2000',
        dissection: { coreTrunk: 'CJK URLs restore cleanly.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
      t0 + 100,
    );

    const exportedV2 = await exportLearningBundleV2(t0 + 200);
    const v2Json = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(v2Json).ok).toBe(true);

    await resetDbForTest();
    const restoreRes = await importBundleFromJson(v2Json);
    expect(restoreRes).toEqual({
      wordsAdded: 0,
      wordsMerged: 0,
      sentencesAdded: 2,
      sanitizedUrlsCount: 0,
    });

    const restoredSentences = await listSentences();
    expect(restoredSentences).toHaveLength(2);
    expect(restoredSentences.map((s) => s.sourceUrl).sort()).toEqual(
      [unicodeUrl300, unicodeUrl2000].sort(),
    );

    const restoredItems = await listLearningItems();
    expect(restoredItems.map((it) => it.sourceId).sort()).toEqual(
      [expectedSourceId300, expectedSourceId2000].sort(),
    );

    const restoredSources = await listLearningSources();
    expect(restoredSources).toHaveLength(2);
    expect(restoredSources.find((s) => s.id === expectedSourceId300)).toMatchObject({
      id: expectedSourceId300,
      normalizedUrl: expectedSourceId300,
      title: '中文路径测试 300',
      itemCount: 1,
    });
    expect(restoredSources.find((s) => s.id === expectedSourceId2000)).toMatchObject({
      id: expectedSourceId2000,
      normalizedUrl: expectedSourceId2000,
      title: '中文路径测试 2000',
      itemCount: 1,
    });
  });
});
