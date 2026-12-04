import type { PuzzleType, SentencePuzzle } from './puzzle';

export type FsrsState = 'new' | 'learning' | 'review' | 'relearning';
export type FsrsRating = 1 | 2 | 3 | 4; // 1=Again, 2=Hard, 3=Good, 4=Easy

export interface FsrsCardState {
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  state: FsrsState;
  lastReviewAt: number | null;
  dueAt: number | null;
}

export interface PersistedPuzzle {
  puzzle: SentencePuzzle;
  generatedAt: number;
  lastAttemptedAt?: number;
}

export interface ImitationRecord {
  id: string;
  draft: string;
  feedback: string;
  createdAt: number;
}

export type CachedSentencePuzzles = Partial<Record<PuzzleType, PersistedPuzzle>>;
