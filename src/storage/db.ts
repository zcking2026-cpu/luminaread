import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { PageTranslationMode } from '../shared/types/messages';
import type { ReviewLog, SentenceEntry, WordEntry } from '../shared/types/models';
import type { TranslationMarkupFormat, TranslationStyle } from '../shared/types/settings';
import type { PricingStatus } from '../shared/utils/pricing';

export const DB_NAME = 'luminaread-db';
export const DB_VERSION = 3;
export const DB_UPGRADE_BLOCKED_CODE = 'DB_UPGRADE_BLOCKED';
export const DEFAULT_DB_OPEN_TIMEOUT_MS = 5000;

export interface TranslationCacheEntry {
  key: string;
  model: string;
  providerFingerprint?: string;
  sourceText: string;
  translation: string;
  markupFormat?: TranslationMarkupFormat;
  createdAt: number;
  lastUsedAt: number;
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
}

export interface StyleCacheBucket {
  cacheEpoch: number;
  cachedKeys: string[];
  pageOverrides: Record<string, string>;
  overrideMarkupFormats?: Record<string, TranslationMarkupFormat>;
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
  scope: 'global' | 'page';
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
  lastModel: string;
  lastUpdatedAt: number;
}

export type UsageRequestKind =
  | 'TRANSLATE_BATCH'
  | 'QUICK_TRANSLATE'
  | 'WORD_LOOKUP'
  | 'SENTENCE_DISSECT'
  | 'FOLLOW_UP'
  | 'GENERATE_PUZZLE'
  | 'IMITATION_FEEDBACK'
  | 'TEST_CONNECTION';

export interface UsageLogEntry {
  id: string;
  pageUrl: string;
  pageTitle: string;
  model: string;
  kind: UsageRequestKind;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageSource: 'api' | 'estimated';
  estimatedCostUsd: number;
  pricingStatus: PricingStatus;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  partialOrFailed?: boolean;
  unknownOutcome?: boolean;
  createdAt: number;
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
}

let dbPromise: Promise<IDBPDatabase<LuminaSchema>> | null = null;

function applySchemaUpgrade(db: IDBPDatabase<LuminaSchema>): void {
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
}

export function getDb(options?: { openTimeoutMs?: number }): Promise<IDBPDatabase<LuminaSchema>> {
  if (dbPromise) {
    return dbPromise;
  }

  const timeoutMs = Math.max(0, options?.openTimeoutMs ?? DEFAULT_DB_OPEN_TIMEOUT_MS);
  let resolvedDb: IDBPDatabase<LuminaSchema> | null = null;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const currentPromise: Promise<IDBPDatabase<LuminaSchema>> = new Promise((resolve, reject) => {
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const rawOpenPromise = openDB<LuminaSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        applySchemaUpgrade(db);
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
        // Handled by bounded openTimeoutMs timer below
      },
      terminated() {
        resolvedDb = null;
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
      },
    });

    timer = setTimeout(() => {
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

    // Always attach settlement handlers so a late-resolving open after timeout closes its stale handle and never leaks
    rawOpenPromise.then(
      (db) => {
        clearTimer();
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
        clearTimer();
        if (settled) return;
        settled = true;
        if (dbPromise === currentPromise) {
          dbPromise = null;
        }
        reject(err);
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
