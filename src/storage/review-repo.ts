import { AppError } from '../shared/errors';
import type { ReviewLog, SentenceEntry, WordSense } from '../shared/types/models';
import { advanceMastery, GENTLE_MISS_COOLDOWN_MS } from '../shared/utils/mastery';
import { getDb } from './db';

const IDEMPOTENT_LOG_PREFIX = 'op:';

function makeRandomLogId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `log_${crypto.randomUUID()}`;
  }
  return `log_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function makeLogId(clientOpId?: string): string {
  const trimmed = clientOpId?.trim();
  if (trimmed) {
    return `${IDEMPOTENT_LOG_PREFIX}${trimmed}`;
  }
  return makeRandomLogId();
}

export interface RecordWordEncounterAtomicParams {
  wordId: string;
  senseId: string;
  solved: boolean;
  puzzleType?: string;
  clientOpId?: string;
  now?: number;
}

export interface RecordWordEncounterAtomicResult {
  sense: WordSense;
  log: ReviewLog;
  deduplicated: boolean;
}

export async function recordWordEncounterAtomic(
  params: RecordWordEncounterAtomicParams,
): Promise<RecordWordEncounterAtomicResult> {
  const now = params.now ?? Date.now();
  const db = await getDb();
  const tx = db.transaction(['words', 'reviewLogs'], 'readwrite');
  const wordStore = tx.objectStore('words');
  const reviewLogStore = tx.objectStore('reviewLogs');

  try {
    const trimmedOpId = params.clientOpId?.trim();
    const logId = makeLogId(trimmedOpId);

    if (trimmedOpId) {
      const existingLog = await reviewLogStore.get(logId);
      if (existingLog) {
        if (
          existingLog.targetType !== 'word' ||
          existingLog.targetId !== params.wordId ||
          existingLog.senseId !== params.senseId
        ) {
          throw new AppError('INVALID_PAYLOAD', '幂等操作标识已用于其他复习记录。');
        }
        const existingWord = await wordStore.get(params.wordId);
        const existingSense = existingWord?.senses.find((s) => s.senseId === params.senseId);
        if (!existingWord || !existingSense) {
          throw new AppError('NOT_FOUND', `WordSense not found: ${params.senseId}`);
        }
        await tx.done;
        return { sense: existingSense, log: existingLog, deduplicated: true };
      }
    }

    const word = await wordStore.get(params.wordId);
    if (!word) {
      throw new AppError('NOT_FOUND', `WordEntry not found: ${params.wordId}`);
    }
    const sense = word.senses.find((s) => s.senseId === params.senseId);
    if (!sense) {
      throw new AppError('NOT_FOUND', `WordSense not found: ${params.senseId}`);
    }

    sense.encounterCount += 1;
    sense.lastEncounteredAt = now;

    if (params.solved) {
      const next = advanceMastery(sense.masteryLevel, now);
      sense.masteryLevel = next.masteryLevel;
      sense.nextEligibleAt = next.nextEligibleAt;
    } else {
      sense.nextEligibleAt = now + GENTLE_MISS_COOLDOWN_MS;
    }

    sense.updatedAt = now;
    word.updatedAt = now;

    const log: ReviewLog = {
      id: logId,
      targetType: 'word',
      targetId: params.wordId,
      senseId: params.senseId,
      puzzleType: params.puzzleType ?? 'in-page-meaning',
      hintsUsed: 0,
      solved: params.solved,
      reviewedAt: now,
    };

    await wordStore.put(word);
    await reviewLogStore.put(log);
    await tx.done;

    return { sense, log, deduplicated: false };
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }
}

export interface RecordSentenceReviewAtomicParams {
  sentenceId: string;
  solved: boolean;
  puzzleType: string;
  hintsUsed: number;
  reflection?: string;
  clientOpId?: string;
  now?: number;
}

export interface RecordSentenceReviewAtomicResult {
  entry: SentenceEntry;
  log: ReviewLog;
  deduplicated: boolean;
}

export async function recordSentenceReviewAtomic(
  params: RecordSentenceReviewAtomicParams,
): Promise<RecordSentenceReviewAtomicResult> {
  const now = params.now ?? Date.now();
  const db = await getDb();
  const tx = db.transaction(['sentences', 'reviewLogs'], 'readwrite');
  const sentenceStore = tx.objectStore('sentences');
  const reviewLogStore = tx.objectStore('reviewLogs');

  try {
    const trimmedOpId = params.clientOpId?.trim();
    const logId = makeLogId(trimmedOpId);

    if (trimmedOpId) {
      const existingLog = await reviewLogStore.get(logId);
      if (existingLog) {
        if (
          existingLog.targetType !== 'sentence' ||
          existingLog.targetId !== params.sentenceId
        ) {
          throw new AppError('INVALID_PAYLOAD', '幂等操作标识已用于其他复习记录。');
        }
        const existingEntry = await sentenceStore.get(params.sentenceId);
        if (!existingEntry) {
          throw new AppError('NOT_FOUND', `SentenceEntry not found: ${params.sentenceId}`);
        }
        await tx.done;
        return { entry: existingEntry, log: existingLog, deduplicated: true };
      }
    }

    const entry = await sentenceStore.get(params.sentenceId);
    if (!entry) {
      throw new AppError('NOT_FOUND', `SentenceEntry not found: ${params.sentenceId}`);
    }

    entry.reviewCount += 1;
    entry.lastReviewedAt = now;

    if (params.solved) {
      const next = advanceMastery(entry.masteryLevel, now);
      entry.masteryLevel = next.masteryLevel;
      entry.nextEligibleAt = next.nextEligibleAt;
    } else {
      entry.nextEligibleAt = now + GENTLE_MISS_COOLDOWN_MS;
    }

    entry.updatedAt = now;

    const log: ReviewLog = {
      id: logId,
      targetType: 'sentence',
      targetId: params.sentenceId,
      puzzleType: params.puzzleType,
      hintsUsed: params.hintsUsed,
      solved: params.solved,
      ...(params.reflection !== undefined ? { reflection: params.reflection } : {}),
      reviewedAt: now,
    };

    await sentenceStore.put(entry);
    await reviewLogStore.put(log);
    await tx.done;

    return { entry, log, deduplicated: false };
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }
}
