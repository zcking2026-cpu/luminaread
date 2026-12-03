import type {
  FollowUpMessage,
  ReviewLog,
  SentenceDissection,
  SentenceEntry,
  SentenceExtensions,
  WordEntry,
  WordSense,
  Distractor,
} from './models';
import type {
  ProviderConfig,
  Settings,
  TranslationMarkupFormat,
  TranslationStyle,
} from './settings';
import type { PuzzleType, SentencePuzzle } from './puzzle';
import type { UsageLogEntry } from '../../storage/db';

export interface ParsedWordPayload {
  lemma: string;
  displayWord: string;
  inflections: string[];
  phonetic?: string;
  partOfSpeech?: string;
  contextMeaning: string;
  nuanceNote: string;
  otherSenses: string[];
  distractors: Distractor[];
}

export interface ParsedSentencePayload {
  translation: string;
  dissection: SentenceDissection;
  extensions: SentenceExtensions;
}

export interface UpsertWordSenseInput {
  lemma: string;
  displayWord: string;
  wordForm: string;
  inflections: string[];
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
  followUpHistory?: FollowUpMessage[];
}

export interface UpsertSentenceInput {
  sentence: string;
  translation: string;
  surroundingParagraph: string;
  sourceUrl: string;
  sourceTitle: string;
  dissection: SentenceDissection;
  extensions: SentenceExtensions;
  followUpHistory?: FollowUpMessage[];
}

export type RuntimeRequest =
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; patch: Partial<Settings> }
  | { type: 'GET_DUE_WORDS' }
  | { type: 'GET_WORD_BY_LEMMA'; lemma: string }
  | { type: 'LIST_WORDS' }
  | { type: 'LIST_SENTENCES' }
  | { type: 'GET_DUE_SENTENCES' }
  | { type: 'GET_STATS' }
  | { type: 'UPSERT_WORD_SENSE'; input: UpsertWordSenseInput }
  | { type: 'REMOVE_WORD_SENSE'; wordId: string; senseId: string }
  | { type: 'UPSERT_SENTENCE'; input: UpsertSentenceInput }
  | { type: 'DELETE_SENTENCE'; id: string }
  | { type: 'RECORD_WORD_ENCOUNTER'; wordId: string; senseId: string; solved: boolean; puzzleType?: string }
  | { type: 'APPEND_WORD_FOLLOWUP'; wordId: string; senseId: string; messages: FollowUpMessage[] }
  | { type: 'APPEND_SENTENCE_FOLLOWUP'; sentenceId: string; messages: FollowUpMessage[] }
  | { type: 'RECORD_SENTENCE_REVIEW'; sentenceId: string; solved: boolean; puzzleType: string; hintsUsed: number; reflection?: string }
  | { type: 'TEST_CONNECTION'; provider: ProviderConfig }
  | { type: 'LIST_MODELS'; provider: ProviderConfig }
  | {
      type: 'TRANSLATE_BATCH';
      texts: string[];
      pageTitle: string;
      pageUrl?: string;
      contextBefore?: string;
      bypassCache?: boolean;
      translationStyle?: TranslationStyle;
    }
  | { type: 'OPEN_STUDY_TAB'; hash?: 'puzzle' | 'notebook' | 'settings' }
  | {
      type: 'GET_PAGE_TRANSLATION_STATE';
      pageUrl: string;
      translationStyle?: TranslationStyle;
    }
  | {
      type: 'SAVE_PAGE_TRANSLATION_STATE';
      pageUrl: string;
      expectedPageUrl?: string;
      pageTitle: string;
      mode: PageTranslationMode;
      translationStyle?: TranslationStyle;
      expectedProviderFingerprint?: string;
      expectedProfileGeneration?: number;
    }
  | {
      type: 'CLEAR_PAGE_TRANSLATION_CACHE';
      pageUrl: string;
      expectedPageUrl?: string;
      translationStyle?: TranslationStyle;
      expectedProviderFingerprint?: string;
      expectedProfileGeneration?: number;
    }
  | { type: 'CLEAR_ALL_TRANSLATION_CACHE' }
  | { type: 'GET_TRANSLATION_CACHE_STATS' }
  | { type: 'GET_PAGE_USAGE'; pageUrl: string }
  | { type: 'GET_USAGE_SUMMARY'; limit?: number }
  | { type: 'CLEAR_USAGE_LOGS' }
  | { type: 'SET_DOCK_DOMAIN_HIDDEN'; domain: string; hidden: boolean }
  | { type: 'SET_FLOATING_DOCK_TOP_RATIO'; ratio: number }
  | { type: 'SET_SHOW_FLOATING_DOCK'; show: boolean }
  | { type: 'SET_TRANSLATION_STYLE'; style: TranslationStyle }
  | { type: 'SET_HIGHLIGHT_KEY_POINTS'; enabled: boolean };

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export type PageTranslationMode = 'off' | 'bilingual' | 'chinese';

export type ContentCommand =
  | { type: 'OPEN_DIALOG_BUBBLE' }
  | { type: 'TOGGLE_BILINGUAL' }
  | { type: 'SET_TRANSLATION_MODE'; mode: PageTranslationMode }
  | { type: 'GET_PAGE_STATE' }
  | { type: 'REFRESH_WORD_SCAN' }
  | { type: 'SET_BILINGUAL_STYLE'; style: Settings['bilingualStyle'] }
  | { type: 'CONTINUE_LIVE_TRANSLATION'; expectedPageUrl: string };

export interface PageStateResponse {
  bilingualEnabled: boolean;
  translationMode: PageTranslationMode;
  scannedCount: number;
  domain: string;
  pageUrl: string;
  isCacheOnlyRestored: boolean;
  uncachedRestoredCount: number;
}

export type StreamRequest =
  | {
      kind: 'WORD_LOOKUP';
      word: string;
      sentence: string;
      paragraph: string;
      sourceUrl: string;
      sourceTitle: string;
      autoSave?: boolean;
    }
  | {
      kind: 'SENTENCE_DISSECT';
      sentence: string;
      paragraph: string;
      sourceUrl: string;
      sourceTitle: string;
      autoSave?: boolean;
    }
  | {
      kind: 'FOLLOW_UP';
      mode: 'word' | 'sentence' | 'free';
      targetText: string;
      paragraph: string;
      sourceTitle: string;
      sourceUrl?: string;
      history: FollowUpMessage[];
      question: string;
      savedWordId?: string;
      savedSenseId?: string;
      savedSentenceId?: string;
    }
  | {
      kind: 'GENERATE_PUZZLE';
      sentence: SentenceEntry;
      puzzleType: PuzzleType;
    }
  | {
      kind: 'IMITATION_FEEDBACK';
      sentence: SentenceEntry;
      userImitation: string;
    }
  | {
      kind: 'TRANSLATE_BATCH';
      texts: string[];
      legacyTexts?: Array<string | undefined>;
      pageTitle: string;
      pageUrl?: string;
      contextBefore?: string;
      expectedPageUrl?: string;
      cacheOnly?: boolean;
      bypassCache?: boolean;
      translationStyle?: TranslationStyle;
      expectedProviderFingerprint?: string;
      expectedProfileGeneration?: number;
    }
  | {
      kind: 'QUICK_TRANSLATE';
      text: string;
      paragraph: string;
      sourceTitle: string;
      sourceUrl?: string;
      translationStyle?: TranslationStyle;
    };

export interface StreamDonePayload {
  fullProse: string;
  structuredWord?: ParsedWordPayload | null;
  structuredSentence?: ParsedSentencePayload | null;
  puzzle?: SentencePuzzle | null;
  translations?: string[];
  translationMarkupFormats?: Array<TranslationMarkupFormat | undefined>;
  savedWord?: WordEntry;
  savedSense?: WordSense;
  savedSentence?: SentenceEntry;
  deduplicated?: boolean;
  reviewLog?: ReviewLog;
  usage?: UsageLogEntry;
  usagePersisted?: boolean;
}

export type StreamEvent =
  | { type: 'DELTA'; prose: string }
  | {
      type: 'BATCH_PROGRESS';
      index: number;
      text: string;
      done: boolean;
      markupFormat?: TranslationMarkupFormat;
    }
  | { type: 'DONE'; payload: StreamDonePayload }
  | {
      type: 'ERROR';
      error: string;
      code: string;
      usage?: UsageLogEntry;
      usagePersisted?: boolean;
    };
