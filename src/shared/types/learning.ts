import type {
  GlossaryDomain,
  TranslationRevisionRecord,
  UserGlossaryEntry,
} from './context';
import type {
  Distractor,
  ExportBundle,
  FollowUpMessage,
  SentenceDissection,
  SentenceEntry,
  SentenceExtensions,
  WordEntry,
} from './models';
import type {
  CachedSentencePuzzles,
  FsrsCardState,
  FsrsRating,
  FsrsState,
  ImitationRecord,
  PersistedPuzzle,
} from './srs';

export type {
  CachedSentencePuzzles,
  FsrsCardState,
  FsrsRating,
  FsrsState,
  ImitationRecord,
  PersistedPuzzle,
};

export type LearningItemKind = 'word_sense' | 'sentence' | 'concept';
export type LegacyLearningItemKind = 'word_sense' | 'sentence';

export interface LearningSource {
  id: string; // normalizePageUrl(rawUrl) or 'source:unknown'
  normalizedUrl: string;
  title: string;
  itemCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface WordSenseLearningPayload {
  kind: 'word_sense';
  wordForm: string;
  phonetic?: string;
  partOfSpeech?: string;
  contextMeaning: string;
  nuanceNote: string;
  otherSenses: string[];
  distractors: Distractor[];
  originalSentence: string;
  surroundingParagraph: string;
  followUpHistory: FollowUpMessage[];
  userNote?: string;
}

export interface SentenceLearningPayload {
  kind: 'sentence';
  sentence: string;
  translation: string;
  surroundingParagraph: string;
  dissection: SentenceDissection;
  extensions: SentenceExtensions;
  followUpHistory: FollowUpMessage[];
  userNote?: string;
}

export interface ConceptLearningPayload {
  kind: 'concept';
  conceptName: string;
  normalizedName: string;
  domain: GlossaryDomain;
  definition: string;
  plainExplanation: string;
  practicalRole: string;
  examples: string[];
  misconceptions: string[];
  relatedConcepts: string[];
  surroundingParagraph: string;
  followUpHistory: FollowUpMessage[];
  userNote?: string;
}

export interface UpsertConceptCardInput {
  id?: string;
  conceptName: string;
  domain?: GlossaryDomain;
  definition: string;
  plainExplanation: string;
  practicalRole: string;
  examples?: string[];
  misconceptions?: string[];
  relatedConcepts?: string[];
  surroundingParagraph?: string;
  sourceUrl: string;
  sourceTitle: string;
  userNote?: string;
}

export type LearningItemPayload =
  | WordSenseLearningPayload
  | SentenceLearningPayload
  | ConceptLearningPayload;

export type LegacyLearningItemPayload = WordSenseLearningPayload | SentenceLearningPayload;

export interface LearningItem {
  /**
   * Deterministic primary key:
   * - Word sense: `word_sense:${escapeLearningKeyComponent(word.id)}:${escapeLearningKeyComponent(sense.senseId)}`
   * - Sentence: `sentence:${sentence.id}`
   */
  id: string;
  kind: LearningItemKind;
  wordId?: string;
  senseId?: string;
  senseOrder?: number;
  sentenceId?: string;
  lemma?: string;
  displayWord?: string;
  inflections?: string[];
  wordMuted?: boolean;
  wordCreatedAt?: number;
  wordUpdatedAt?: number;
  /** Normalized source article ID for aggregation (`normalizePageUrl(rawSourceUrl)`). */
  sourceId: string;
  /** Original raw source URL preserved verbatim so dedup never conflates distinct #hash/?id= entries. */
  rawSourceUrl: string;
  sourceTitle: string;
  /** Original dedup identity: `(lemma, rawSourceUrl, originalSentence)` or `(rawSourceUrl, sentence)`. */
  dedupeKey: string;
  payload: LearningItemPayload;
  fsrs: FsrsCardState;
  masteryLevel: number; // 0..4 derived for UI compatibility
  dueAt: number | null;
  muted: boolean;
  reviewCount: number;
  lastReviewedAt?: number;
  cachedPuzzles?: CachedSentencePuzzles;
  imitations?: ImitationRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface LearningEvent {
  id: string;
  itemId: string | null;
  targetType: 'word' | 'sentence';
  targetId: string;
  senseId: string | null;
  puzzleType: string;
  hintsUsed: number;
  solved: boolean;
  rating: FsrsRating;
  reflection?: string;
  reviewedAt: number;
}

export interface ExportBundleV2 {
  version: 2;
  exportedAt: number;
  words: WordEntry[];
  sentences: SentenceEntry[];
  /** Strictly closed to 'word_sense' | 'sentence' for 100% V2 importer compatibility (F-012 / INV-8). */
  learningItems: Array<LearningItem & { kind: LegacyLearningItemKind; payload: LegacyLearningItemPayload }>;
  learningSources: LearningSource[];
  learningEvents: LearningEvent[];
}

export interface ExportBundleV3 {
  version: 3;
  exportedAt: number;
  words: WordEntry[];
  sentences: SentenceEntry[];
  learningItems: LearningItem[];
  learningSources: LearningSource[];
  learningEvents: LearningEvent[];
  userGlossary: UserGlossaryEntry[];
  translationRevisions: TranslationRevisionRecord[];
}

export type AnyExportBundle = ExportBundle | ExportBundleV2 | ExportBundleV3;

export const UNKNOWN_LEARNING_SOURCE_ID = 'source:unknown';

export function escapeLearningKeyComponent(value: string): string {
  return value.replace(/%/g, '%25').replace(/:/g, '%3A');
}

export function unescapeLearningKeyComponent(value: string): string {
  return value.replace(/%3A/gi, ':').replace(/%25/g, '%');
}

export function makeWordSenseItemId(wordId: string, senseId: string): string {
  return `word_sense:${escapeLearningKeyComponent(wordId)}:${escapeLearningKeyComponent(senseId)}`;
}

export function makeSentenceItemId(sentenceId: string): string {
  return `sentence:${sentenceId}`;
}

export function makeConceptItemId(conceptId: string): string {
  return `concept:${escapeLearningKeyComponent(conceptId)}`;
}

export function makeEventId(logId: string): string {
  return `event:${logId}`;
}

export function makeWordSenseDedupeKey(
  lemma: string,
  rawSourceUrl: string,
  originalSentence: string,
): string {
  return `word_sense\u0000${lemma}\u0000${rawSourceUrl}\u0000${originalSentence.trim()}`;
}

export function makeSentenceDedupeKey(rawSourceUrl: string, sentence: string): string {
  return `sentence\u0000${rawSourceUrl}\u0000${sentence.trim()}`;
}

export function makeConceptDedupeKey(normalizedName: string, rawSourceUrl: string): string {
  return `concept\u0000${normalizedName.trim().toLowerCase()}\u0000${rawSourceUrl}`;
}
