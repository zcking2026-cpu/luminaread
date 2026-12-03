import type { CachedSentencePuzzles, FsrsCardState, ImitationRecord } from './srs';

export interface FollowUpMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
}

export interface Distractor {
  meaning: string;
  distinctionNote: string;
}

export interface WordSense {
  senseId: string;
  wordForm: string;
  phonetic?: string;
  partOfSpeech?: string;
  contextMeaning: string;
  nuanceNote: string;
  otherSenses: string[];
  distractors: Distractor[];
  originalSentence: string;
  surroundingParagraph: string;
  sourceUrl: string;
  sourceTitle: string;
  followUpHistory: FollowUpMessage[];
  userNote?: string;
  masteryLevel: number; // 0..4
  encounterCount: number;
  lastEncounteredAt?: number;
  nextEligibleAt?: number | null;
  fsrs?: FsrsCardState;
  muted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WordEntry {
  id: string;
  lemma: string; // unique normalized lowercase base form
  displayWord: string;
  inflections: string[];
  senses: WordSense[];
  muted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ClauseNode {
  text: string;
  role: string;
  explanation: string;
}

export interface SentenceDissection {
  coreTrunk: string;
  clauses: ClauseNode[];
  grammarPoints: string[];
}

export interface SentencePattern {
  template: string;
  explanation: string;
}

export interface SentenceExample {
  en: string;
  zh: string;
}

export interface SentenceExtensions {
  patterns: SentencePattern[];
  examples: SentenceExample[];
  nuanceNote?: string;
}

export interface SentenceEntry {
  id: string;
  sentence: string;
  translation: string;
  surroundingParagraph: string;
  sourceUrl: string;
  sourceTitle: string;
  dissection: SentenceDissection;
  extensions: SentenceExtensions;
  followUpHistory: FollowUpMessage[];
  userNote?: string;
  masteryLevel: number; // 0..4
  reviewCount: number;
  lastReviewedAt?: number;
  nextEligibleAt?: number | null;
  fsrs?: FsrsCardState;
  cachedPuzzles?: CachedSentencePuzzles;
  imitations?: ImitationRecord[];
  muted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ReviewLog {
  id: string;
  targetType: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
  puzzleType: string;
  hintsUsed: number;
  solved: boolean;
  reflection?: string;
  reviewedAt: number;
}

export interface ExportBundle {
  version: 1;
  exportedAt: number;
  words: WordEntry[];
  sentences: SentenceEntry[];
}
