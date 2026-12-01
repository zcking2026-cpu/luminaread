import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { ReviewLog, SentenceEntry, WordEntry } from '../shared/types/models';

export const DB_NAME = 'luminaread-db';
export const DB_VERSION = 2;

export interface TranslationCacheEntry {
  key: string;
  model: string;
  sourceText: string;
  translation: string;
  createdAt: number;
  lastUsedAt: number;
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
}

let dbPromise: Promise<IDBPDatabase<LuminaSchema>> | null = null;

export function getDb(): Promise<IDBPDatabase<LuminaSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<LuminaSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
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
      },
    });
  }
  return dbPromise;
}

export async function resetDbForTest(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
  await deleteDB(DB_NAME);
}
