import { openDB, deleteDB, unwrap, type DBSchema, type IDBPDatabase } from 'idb';
import { deriveGentleRating, initializeFsrsFromLegacy } from '../shared/srs/fsrs';
import {
  makeEventId,
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type LearningEvent,
  type LearningItem,
  type LearningSource,
} from '../shared/types/learning';
import type {
  TranslationErrorReportRecord,
  TranslationRevisionRecord,
  UserGlossaryEntry,
} from '../shared/types/context';
import type { PageTranslationMode } from '../shared/types/messages';
import type { ReviewLog, SentenceEntry, WordEntry } from '../shared/types/models';
import type {
  ResolvedTranslationIdentity,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../shared/types/settings';
import type { PricingStatus } from '../shared/types/pricing';
import type { UsageKindTotals, UsageLogEntry, UsageRequestKind } from '../shared/types/usage';
import { normalizePageUrl } from '../shared/utils/url';

export type { UsageLogEntry, UsageRequestKind };

export const DB_NAME = 'luminaread-db';
export const DB_VERSION = 5;
export const DB_UPGRADE_BLOCKED_CODE = 'DB_UPGRADE_BLOCKED';
export const DEFAULT_DB_OPEN_TIMEOUT_MS = 5000;

export interface TranslationCacheEntry {
  key: string;
  model: string;
  providerFingerprint?: string;
  effectiveStyle?: TranslationStyle;
  baseProviderFingerprint?: string;
  glossarySig?: string;
  sourceText: string;
  translation: string;
  markupFormat?: TranslationMarkupFormat;
  createdAt: number;
  lastUsedAt: number;
}

export interface ResolvedBucketEntry extends ResolvedTranslationIdentity {
  key: string;
  markupFormat?: TranslationMarkupFormat;
}

export interface CacheMetaRecord {
  id: string;
  nextEpoch: number;
  globalClearVersion: number;
  clearedEpochsByUrl?: Record<string, number>;
  evictedClearedEpochWatermark?: number;
  clearedEpochsByUrlAndStyle?: Record<string, number>;
  evictedClearedStyleEpochWatermark?: number;
  activeProfileFingerprint?: string;
  activeProfileGeneration?: number;
  activeProviderConfigGeneration?: number;
  activePreferenceGeneration?: number;
  glossaryRevision?: number;
}

export interface StyleCacheBucket {
  cacheEpoch: number;
  cachedKeys: string[];
  pageOverrides: Record<string, string>;
  overrideMarkupFormats?: Record<string, TranslationMarkupFormat>;
  resolvedEntries?: Record<string, ResolvedBucketEntry>;
  updatedAt: number;
}

export interface PageTranslationState {
  pageUrl: string;
  pageTitle: string;
  mode: PageTranslationMode;
  providerFingerprint: string;
  model: string;
  cacheEpoch: number;
  migratedFromEpoch?: number;
  cachedKeys: string[];
  pageOverrides: Record<string, string>;
  styleBuckets?: Partial<Record<TranslationStyle, StyleCacheBucket>>;
  updatedAt: number;
}

export interface UsageRollupRecord {
  key: string;
  scope: 'global' | 'page' | 'budget_day' | 'budget_page' | 'budget_attempt' | 'budget_meta';
  pageUrl: string;
  pageTitle: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  pricedRequestCount: number;
  localFreeRequestCount: number;
  unpricedRequestCount: number;
  apiUsageRequestCount: number;
  estimatedUsageRequestCount: number;
  unknownOutcomeCount: number;
  requestCount: number;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  failedRequestCount?: number;
  failedEstimatedCostUsd?: number;
  retryRequestCount?: number;
  retryEstimatedCostUsd?: number;
  byKindTotals?: Partial<Record<UsageRequestKind, UsageKindTotals>>;
  budgetDayKey?: string;
  budgetResetEpoch?: number;
  budgetAttemptId?: string;
  budgetKind?: UsageRequestKind;
  budgetReservedTokens?: number;
  budgetReservedUsd?: number;
  budgetCreatedAt?: number;
  budgetExpiresAt?: number;
  budgetSettled?: boolean;
  budgetPricingStatus?: PricingStatus;
  budgetPageUrl?: string;
  lastModel: string;
  lastUpdatedAt: number;
}

export interface LuminaSchema extends DBSchema {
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
  translationCache: {
    key: string;
    value: TranslationCacheEntry;
    indexes: {
      'by-lastUsedAt': number;
    };
  };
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
  learningItems: {
    key: string;
    value: LearningItem;
    indexes: {
      'by-kind': string;
      'by-lemma': string;
      'by-sourceId': string;
      'by-dueAt': number;
      'by-updatedAt': number;
      'by-wordId': string;
      'by-dedupeKey': string;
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
  userGlossary: {
    key: string;
    value: UserGlossaryEntry;
    indexes: {
      'by-sourceTerm': string;
      'by-scopeKey': string;
      'by-domain': string;
      'by-updatedAt': number;
    };
  };
  translationRevisions: {
    key: string;
    value: TranslationRevisionRecord;
    indexes: {
      'by-pageUrl': string;
      'by-updatedAt': number;
    };
  };
  translationErrorReports: {
    key: string;
    value: TranslationErrorReportRecord;
    indexes: {
      'by-pageUrl': string;
      'by-category': string;
      'by-createdAt': number;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<LuminaSchema>> | null = null;

function resolveSourceId(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return UNKNOWN_LEARNING_SOURCE_ID;
  const normalized = normalizePageUrl(trimmed);
  return normalized || UNKNOWN_LEARNING_SOURCE_ID;
}

function recordSourceAccumulator(
  map: Map<string, LearningSource>,
  rawUrl: string,
  title: string,
  createdAt: number,
  updatedAt: number,
): string {
  const sourceId = resolveSourceId(rawUrl);
  const existing = map.get(sourceId);
  if (existing) {
    existing.itemCount += 1;
    if (!existing.title && title) {
      existing.title = title;
    }
    existing.createdAt = Math.min(existing.createdAt, createdAt);
    existing.updatedAt = Math.max(existing.updatedAt, updatedAt);
    return sourceId;
  }
  map.set(sourceId, {
    id: sourceId,
    normalizedUrl: sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '' : sourceId,
    title: title || (sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '未记录来源' : sourceId),
    itemCount: 1,
    createdAt,
    updatedAt,
  });
  return sourceId;
}

/**
 * Pure native IDBRequest backfill executed inside the single `versionchange` transaction.
 * Zero non-IDB awaits or Promises so the transaction can never auto-commit prematurely.
 * Leaves legacy `words`/`sentences`/`reviewLogs` intact as read-only snapshots and NEVER
 * touches `translationCache`/`cacheMeta`/`pageTranslationStates`/`usageRollups`/`usageLogs`.
 */
function backfillV3ToV4Native(
  rawTx: IDBTransaction,
  onAbortError?: (err: Error) => void,
): void {
  const names = rawTx.objectStoreNames;
  const hasWords = names.contains('words');
  const hasSentences = names.contains('sentences');
  const hasReviewLogs = names.contains('reviewLogs');

  const itemStore = rawTx.objectStore('learningItems');
  const sourceStore = rawTx.objectStore('learningSources');
  const eventStore = rawTx.objectStore('learningEvents');

  const sourceMap = new Map<string, LearningSource>();
  let wordsData: WordEntry[] = [];
  let sentencesData: SentenceEntry[] = [];
  let logsData: ReviewLog[] = [];

  const abortMigration = (message: string): void => {
    onAbortError?.(new Error(message));
    try {
      rawTx.abort();
    } catch {
      // Ignore if transaction is already aborting or inactive
    }
  };

  const flushMigratedData = (): void => {
    const seenItemIds = new Set<string>();
    const seenSourceIds = new Set<string>();
    const seenEventIds = new Set<string>();

    for (const word of wordsData) {
      if (!word || !word.id || !Array.isArray(word.senses)) continue;
      for (let senseIdx = 0; senseIdx < word.senses.length; senseIdx += 1) {
        const sense = word.senses[senseIdx];
        if (!sense || !sense.senseId) continue;
        const itemId = makeWordSenseItemId(word.id, sense.senseId);
        if (seenItemIds.has(itemId)) {
          abortMigration(`IDB v4 migration aborted: duplicate learningItems primary key "${itemId}".`);
          return;
        }
        seenItemIds.add(itemId);

        const createdAt = Number.isFinite(sense.createdAt) ? sense.createdAt : word.createdAt || 0;
        const updatedAt = Number.isFinite(sense.updatedAt) ? sense.updatedAt : word.updatedAt || createdAt;
        const wordCreatedAt = Number.isFinite(word.createdAt) ? word.createdAt : createdAt;
        const wordUpdatedAt = Number.isFinite(word.updatedAt) ? word.updatedAt : updatedAt;
        const rawSourceUrl = typeof sense.sourceUrl === 'string' ? sense.sourceUrl : '';
        const sourceTitle = typeof sense.sourceTitle === 'string' ? sense.sourceTitle : '';
        const sourceId = recordSourceAccumulator(
          sourceMap,
          rawSourceUrl,
          sourceTitle,
          createdAt,
          updatedAt,
        );
        const fsrs = initializeFsrsFromLegacy({
          masteryLevel: sense.masteryLevel,
          reviewCount: sense.encounterCount,
          lastReviewedAt: sense.lastEncounteredAt,
          nextEligibleAt: sense.nextEligibleAt,
          createdAt,
          now: updatedAt,
        });

        const item: LearningItem = {
          id: itemId,
          kind: 'word_sense',
          wordId: word.id,
          senseId: sense.senseId,
          senseOrder: senseIdx,
          lemma: word.lemma,
          displayWord: word.displayWord,
          inflections: Array.isArray(word.inflections) ? [...word.inflections] : [word.lemma],
          wordMuted: Boolean(word.muted),
          wordCreatedAt,
          wordUpdatedAt,
          sourceId,
          rawSourceUrl,
          sourceTitle,
          dedupeKey: makeWordSenseDedupeKey(word.lemma, rawSourceUrl, sense.originalSentence ?? ''),
          payload: {
            kind: 'word_sense',
            wordForm: sense.wordForm ?? word.displayWord,
            ...(sense.phonetic !== undefined ? { phonetic: sense.phonetic } : {}),
            ...(sense.partOfSpeech !== undefined ? { partOfSpeech: sense.partOfSpeech } : {}),
            contextMeaning: sense.contextMeaning ?? '',
            nuanceNote: sense.nuanceNote ?? '',
            otherSenses: Array.isArray(sense.otherSenses) ? [...sense.otherSenses] : [],
            distractors: Array.isArray(sense.distractors) ? [...sense.distractors] : [],
            originalSentence: sense.originalSentence ?? '',
            surroundingParagraph: sense.surroundingParagraph ?? '',
            followUpHistory: Array.isArray(sense.followUpHistory) ? [...sense.followUpHistory] : [],
            ...(sense.userNote !== undefined ? { userNote: sense.userNote } : {}),
          },
          fsrs,
          masteryLevel: Math.max(0, Math.min(4, Math.floor(sense.masteryLevel || 0))),
          dueAt: fsrs.dueAt,
          muted: Boolean(sense.muted),
          reviewCount: Math.max(0, Math.floor(sense.encounterCount || 0)),
          ...(sense.lastEncounteredAt !== undefined ? { lastReviewedAt: sense.lastEncounteredAt } : {}),
          createdAt,
          updatedAt,
        };
        itemStore.put(item);
      }
    }

    for (const sentence of sentencesData) {
      if (!sentence || !sentence.id) continue;
      const itemId = makeSentenceItemId(sentence.id);
      if (seenItemIds.has(itemId)) {
        abortMigration(`IDB v4 migration aborted: duplicate learningItems primary key "${itemId}".`);
        return;
      }
      seenItemIds.add(itemId);

      const createdAt = Number.isFinite(sentence.createdAt) ? sentence.createdAt : 0;
      const updatedAt = Number.isFinite(sentence.updatedAt) ? sentence.updatedAt : createdAt;
      const rawSourceUrl = typeof sentence.sourceUrl === 'string' ? sentence.sourceUrl : '';
      const sourceTitle = typeof sentence.sourceTitle === 'string' ? sentence.sourceTitle : '';
      const sourceId = recordSourceAccumulator(
        sourceMap,
        rawSourceUrl,
        sourceTitle,
        createdAt,
        updatedAt,
      );
      const fsrs = initializeFsrsFromLegacy({
        masteryLevel: sentence.masteryLevel,
        reviewCount: sentence.reviewCount,
        lastReviewedAt: sentence.lastReviewedAt,
        nextEligibleAt: sentence.nextEligibleAt,
        createdAt,
        now: updatedAt,
      });

      const item: LearningItem = {
        id: itemId,
        kind: 'sentence',
        sentenceId: sentence.id,
        sourceId,
        rawSourceUrl,
        sourceTitle,
        dedupeKey: makeSentenceDedupeKey(rawSourceUrl, sentence.sentence ?? ''),
        payload: {
          kind: 'sentence',
          sentence: sentence.sentence ?? '',
          translation: sentence.translation ?? '',
          surroundingParagraph: sentence.surroundingParagraph ?? '',
          dissection: sentence.dissection ?? { coreTrunk: '', clauses: [], grammarPoints: [] },
          extensions: sentence.extensions ?? { patterns: [], examples: [] },
          followUpHistory: Array.isArray(sentence.followUpHistory)
            ? [...sentence.followUpHistory]
            : [],
          ...(sentence.userNote !== undefined ? { userNote: sentence.userNote } : {}),
        },
        fsrs,
        masteryLevel: Math.max(0, Math.min(4, Math.floor(sentence.masteryLevel || 0))),
        dueAt: fsrs.dueAt,
        muted: Boolean(sentence.muted),
        reviewCount: Math.max(0, Math.floor(sentence.reviewCount || 0)),
        ...(sentence.lastReviewedAt !== undefined ? { lastReviewedAt: sentence.lastReviewedAt } : {}),
        ...(sentence.cachedPuzzles !== undefined ? { cachedPuzzles: sentence.cachedPuzzles } : {}),
        ...(sentence.imitations !== undefined ? { imitations: sentence.imitations } : {}),
        createdAt,
        updatedAt,
      };
      itemStore.put(item);
    }

    for (const source of sourceMap.values()) {
      if (seenSourceIds.has(source.id)) {
        abortMigration(
          `IDB v4 migration aborted: duplicate learningSources primary key "${source.id}".`,
        );
        return;
      }
      seenSourceIds.add(source.id);
      sourceStore.put(source);
    }

    for (const log of logsData) {
      if (!log || !log.id) continue;
      const evtId = makeEventId(log.id);
      if (seenEventIds.has(evtId)) {
        abortMigration(
          `IDB v4 migration aborted: duplicate learningEvents primary key "${evtId}".`,
        );
        return;
      }
      seenEventIds.add(evtId);

      const senseId = typeof log.senseId === 'string' && log.senseId.length > 0 ? log.senseId : null;
      const itemId =
        log.targetType === 'sentence'
          ? makeSentenceItemId(log.targetId)
          : senseId !== null
            ? makeWordSenseItemId(log.targetId, senseId)
            : null;
      const evt: LearningEvent = {
        id: evtId,
        itemId,
        targetType: log.targetType,
        targetId: log.targetId,
        senseId,
        puzzleType: log.puzzleType,
        hintsUsed: Math.max(0, Math.floor(log.hintsUsed || 0)),
        solved: Boolean(log.solved),
        rating: deriveGentleRating(Boolean(log.solved), log.hintsUsed || 0),
        ...(log.reflection !== undefined ? { reflection: log.reflection } : {}),
        reviewedAt: Number.isFinite(log.reviewedAt) ? log.reviewedAt : 0,
      };
      eventStore.put(evt);
    }
  };

  const readLogs = (): void => {
    if (!hasReviewLogs) {
      flushMigratedData();
      return;
    }
    const req = rawTx.objectStore('reviewLogs').getAll();
    req.onsuccess = () => {
      logsData = Array.isArray(req.result) ? (req.result as ReviewLog[]) : [];
      flushMigratedData();
    };
  };

  const readSentences = (): void => {
    if (!hasSentences) {
      readLogs();
      return;
    }
    const req = rawTx.objectStore('sentences').getAll();
    req.onsuccess = () => {
      sentencesData = Array.isArray(req.result) ? (req.result as SentenceEntry[]) : [];
      readLogs();
    };
  };

  if (hasWords) {
    const req = rawTx.objectStore('words').getAll();
    req.onsuccess = () => {
      wordsData = Array.isArray(req.result) ? (req.result as WordEntry[]) : [];
      readSentences();
    };
  } else {
    readSentences();
  }
}

function applySchemaUpgrade(
  db: IDBPDatabase<LuminaSchema>,
  oldVersion: number,
  rawTx: IDBTransaction,
  onAbortError?: (err: Error) => void,
): void {
  if (!db.objectStoreNames.contains('words')) {
    const wordStore = db.createObjectStore('words', { keyPath: 'id' });
    wordStore.createIndex('by-lemma', 'lemma', { unique: true });
    wordStore.createIndex('by-updatedAt', 'updatedAt');
  }
  if (!db.objectStoreNames.contains('sentences')) {
    const sentenceStore = db.createObjectStore('sentences', { keyPath: 'id' });
    sentenceStore.createIndex('by-updatedAt', 'updatedAt');
  }
  if (!db.objectStoreNames.contains('reviewLogs')) {
    const logStore = db.createObjectStore('reviewLogs', { keyPath: 'id' });
    logStore.createIndex('by-reviewedAt', 'reviewedAt');
  }
  if (!db.objectStoreNames.contains('translationCache')) {
    const cacheStore = db.createObjectStore('translationCache', { keyPath: 'key' });
    cacheStore.createIndex('by-lastUsedAt', 'lastUsedAt');
  }
  if (!db.objectStoreNames.contains('cacheMeta')) {
    db.createObjectStore('cacheMeta', { keyPath: 'id' });
  }
  if (!db.objectStoreNames.contains('pageTranslationStates')) {
    const pageStore = db.createObjectStore('pageTranslationStates', { keyPath: 'pageUrl' });
    pageStore.createIndex('by-updatedAt', 'updatedAt');
  }
  if (!db.objectStoreNames.contains('usageRollups')) {
    const rollupStore = db.createObjectStore('usageRollups', { keyPath: 'key' });
    rollupStore.createIndex('by-lastUpdatedAt', 'lastUpdatedAt');
  }
  if (!db.objectStoreNames.contains('usageLogs')) {
    const usageLogStore = db.createObjectStore('usageLogs', { keyPath: 'id' });
    usageLogStore.createIndex('by-pageUrl', 'pageUrl');
    usageLogStore.createIndex('by-createdAt', 'createdAt');
  }

  if (oldVersion < 4) {
    if (!db.objectStoreNames.contains('learningItems')) {
      const itemStore = db.createObjectStore('learningItems', { keyPath: 'id' });
      itemStore.createIndex('by-kind', 'kind', { unique: false });
      itemStore.createIndex('by-lemma', 'lemma', { unique: false });
      itemStore.createIndex('by-sourceId', 'sourceId', { unique: false });
      itemStore.createIndex('by-dueAt', 'dueAt', { unique: false });
      itemStore.createIndex('by-updatedAt', 'updatedAt', { unique: false });
    }
    if (!db.objectStoreNames.contains('learningSources')) {
      const sourceStore = db.createObjectStore('learningSources', { keyPath: 'id' });
      sourceStore.createIndex('by-updatedAt', 'updatedAt', { unique: false });
    }
    if (!db.objectStoreNames.contains('learningEvents')) {
      const eventStore = db.createObjectStore('learningEvents', { keyPath: 'id' });
      eventStore.createIndex('by-itemId', 'itemId', { unique: false });
      eventStore.createIndex('by-reviewedAt', 'reviewedAt', { unique: false });
      eventStore.createIndex('by-targetId', 'targetId', { unique: false });
    }

    if (oldVersion > 0) {
      backfillV3ToV4Native(rawTx, onAbortError);
    }
  }

  if (oldVersion < 5) {
    if (!db.objectStoreNames.contains('userGlossary')) {
      const glossaryStore = db.createObjectStore('userGlossary', { keyPath: 'id' });
      glossaryStore.createIndex('by-sourceTerm', 'normalizedSourceTerm', { unique: false });
      glossaryStore.createIndex('by-scopeKey', 'scopeKey', { unique: false });
      glossaryStore.createIndex('by-domain', 'domain', { unique: false });
      glossaryStore.createIndex('by-updatedAt', 'updatedAt', { unique: false });
    }
    if (!db.objectStoreNames.contains('translationRevisions')) {
      const revisionStore = db.createObjectStore('translationRevisions', { keyPath: 'id' });
      revisionStore.createIndex('by-pageUrl', 'pageUrl', { unique: false });
      revisionStore.createIndex('by-updatedAt', 'updatedAt', { unique: false });
    }
    if (!db.objectStoreNames.contains('translationErrorReports')) {
      const reportStore = db.createObjectStore('translationErrorReports', { keyPath: 'id' });
      reportStore.createIndex('by-pageUrl', 'pageUrl', { unique: false });
      reportStore.createIndex('by-category', 'category', { unique: false });
      reportStore.createIndex('by-createdAt', 'createdAt', { unique: false });
    }
    if (db.objectStoreNames.contains('learningItems')) {
      const itemStore = rawTx.objectStore('learningItems');
      if (!itemStore.indexNames.contains('by-wordId')) {
        itemStore.createIndex('by-wordId', 'wordId', { unique: false });
      }
      if (!itemStore.indexNames.contains('by-dedupeKey')) {
        itemStore.createIndex('by-dedupeKey', 'dedupeKey', { unique: false });
      }
    }
  }
}

export function getDb(options?: { openTimeoutMs?: number }): Promise<IDBPDatabase<LuminaSchema>> {
  if (dbPromise) {
    return dbPromise;
  }

  const timeoutMs = Math.max(0, options?.openTimeoutMs ?? DEFAULT_DB_OPEN_TIMEOUT_MS);
  let resolvedDb: IDBPDatabase<LuminaSchema> | null = null;
  let settled = false;
  let blockedTimer: ReturnType<typeof setTimeout> | null = null;
  let upgradeAbortError: Error | null = null;

  const currentPromise: Promise<IDBPDatabase<LuminaSchema>> = new Promise((resolve, reject) => {
    const clearBlockedTimer = () => {
      if (blockedTimer !== null) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
    };

    const startBlockedTimer = () => {
      if (settled || blockedTimer !== null) return;
      blockedTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
        const err = new Error(
          '数据库正在升级，请关闭或刷新已打开的安静书房标签页后重试。',
        ) as Error & { code?: string };
        err.code = DB_UPGRADE_BLOCKED_CODE;
        reject(err);
      }, timeoutMs);
    };

    const rawOpenPromise = openDB<LuminaSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        // Prevent idb's eagerly-created tx.done promise from emitting an unhandled rejection if versionchange aborts
        tx.done.catch(() => {});
        // Once versionchange actually begins, clear the blocked timer so large migrations never time out
        clearBlockedTimer();
        applySchemaUpgrade(db, oldVersion, unwrap(tx), (abortErr) => {
          upgradeAbortError = abortErr;
        });
      },
      blocking(_currentVersion, _blockedVersion, event) {
        if (resolvedDb) {
          try {
            resolvedDb.close();
          } catch {
            // ignore close error on already closing handle
          }
          resolvedDb = null;
        } else if (event.target && typeof (event.target as IDBDatabase).close === 'function') {
          try {
            (event.target as IDBDatabase).close();
          } catch {
            // ignore
          }
        }
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
      },
      blocked() {
        // Start bounded timeout ONLY when blocked by another open connection
        startBlockedTimer();
      },
      terminated() {
        resolvedDb = null;
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
      },
    });

    // Always attach settlement handlers so a late-resolving open after timeout closes its stale handle and never leaks
    rawOpenPromise.then(
      (db) => {
        clearBlockedTimer();
        if (settled) {
          try {
            db.close();
          } catch {
            // ignore
          }
          return;
        }
        settled = true;
        resolvedDb = db;
        resolve(db);
      },
      (err) => {
        clearBlockedTimer();
        if (settled) return;
        settled = true;
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
        reject(upgradeAbortError ?? err);
      },
    );
  });

  dbPromise = currentPromise;
  return currentPromise;
}

export async function resetDbForTest(): Promise<void> {
  if (dbPromise) {
    const pending = dbPromise;
    dbPromise = null;
    try {
      const db = await pending;
      db.close();
    } catch {
      // Ignore failed or timed-out pending open during test reset
    }
  }
  await deleteDB(DB_NAME);
}
