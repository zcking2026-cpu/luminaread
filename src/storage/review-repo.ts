import type { ReviewLog, SentenceEntry, WordSense } from '../shared/types/models';
import {
  projectReviewLog,
  projectSentenceEntry,
  projectWordSense,
  recordLearningReviewAtomic,
} from './learning-repo';

export interface RecordWordEncounterAtomicParams {
  wordId: string;
  senseId: string;
  solved: boolean;
  puzzleType?: string;
  hintsUsed?: number;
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
  const { item, event, deduplicated } = await recordLearningReviewAtomic({
    targetType: 'word',
    targetId: params.wordId,
    senseId: params.senseId,
    solved: params.solved,
    puzzleType: params.puzzleType ?? 'in-page-meaning',
    hintsUsed: params.hintsUsed ?? 0,
    clientOpId: params.clientOpId,
    now: params.now,
  });

  return {
    sense: projectWordSense(item),
    log: projectReviewLog(event),
    deduplicated,
  };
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
  const { item, event, deduplicated } = await recordLearningReviewAtomic({
    targetType: 'sentence',
    targetId: params.sentenceId,
    solved: params.solved,
    puzzleType: params.puzzleType,
    hintsUsed: params.hintsUsed,
    reflection: params.reflection,
    clientOpId: params.clientOpId,
    now: params.now,
  });

  return {
    entry: projectSentenceEntry(item),
    log: projectReviewLog(event),
    deduplicated,
  };
}
