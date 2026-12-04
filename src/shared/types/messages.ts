import type {
  ArticleExcerptManifestItem,
  ArticleSummaryResult,
  GlossaryDomain,
  GlossaryScope,
  InferredTermSnapshot,
  RebindTranslationRevisionInput,
  TranslationErrorCategory,
  TranslationErrorReportInput,
  TranslationRevisionInput,
  UserGlossaryEntryInput,
} from './context';
export type { ArticleExcerptManifestItem };
import type {
  ImitationRecord,
  LearningItemKind,
  UpsertConceptCardInput,
} from './learning';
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
  ApiKeyAction,
  ContentPublicSettings,
  PreferenceScope,
  PreferredPageTranslationMode,
  ProviderConfig,
  PublicProviderPatch,
  PublicSettingsPatch,
  Settings,
  TranslationMarkupFormat,
  TranslationStyle,
} from './settings';
import type { PuzzleType, SentencePuzzle } from './puzzle';
import type {
  AcceptanceTier,
  QualityIssue,
  TranslationQualityStatus,
} from './quality';
import type { UsageLogEntry } from './usage';

export type SelectionKind = 'word' | 'phrase' | 'sentence' | 'paragraph' | 'concept';
export type StudyTabHash = 'puzzle' | 'notebook' | 'settings' | 'glossary' | 'reports';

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

export interface FollowUpMeta {
  keyTakeaway?: string;
  relatedTerms?: string[];
}

export type ImitationVerdict = 'natural' | 'mostly_natural' | 'needs_revision';

export interface ImitationFeedbackMeta {
  verdict?: ImitationVerdict;
  naturalRewrite?: string;
  highlights?: string[];
  tips?: string[];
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

export interface ScanVocabularyEntry {
  lemma: string;
  inflections: string[];
}

export interface TabWordView {
  wordId: string;
  senseId: string;
  displayWord: string;
  phonetic?: string;
  partOfSpeech?: string;
  contextMeaning: string;
  nuanceNote: string;
  distractors: Distractor[];
  masteryLevel: number;
  isSavedOnCurrentOrigin: boolean;
  encounterToken: string;
}

export interface TabWordSaveReceipt {
  wordId: string;
  senseId: string;
  displayWord: string;
  contextMeaning: string;
  masteryLevel: number;
  deduplicated: boolean;
  undoToken?: string;
  followUpWriteToken?: string;
}

export interface TabSentenceSaveReceipt {
  sentenceId: string;
  deduplicated: boolean;
  undoToken?: string;
  followUpWriteToken?: string;
}

export interface PermissionStateSnapshot {
  hasActiveTabSitePermission: boolean;
  activeTabOrigin?: string;
  allSitesGranted: boolean;
  allSitesEnabled: boolean;
  enabledSiteOrigins: string[];
  primaryProviderOrigin: string | null;
  primaryProviderGranted: boolean;
  fastProviderOrigin: string | null;
  fastProviderGranted: boolean;
  hasStoredPageCache: boolean;
}

export interface ImportNotebookResult {
  wordsAdded: number;
  wordsMerged: number;
  sentencesAdded: number;
  sanitizedUrlsCount: number;
  conceptsAdded?: number;
  glossaryMerged?: number;
  revisionsMerged?: number;
  detectedVersion?: 1 | 2 | 3;
}

export type RuntimeRequest =
  | { type: 'GET_SETTINGS' }
  | { type: 'GET_PUBLIC_SETTINGS' }
  | { type: 'GET_ADMIN_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; patch: Partial<Settings> | PublicSettingsPatch }
  | { type: 'GET_DUE_WORDS' }
  | { type: 'GET_WORD_BY_LEMMA'; lemma: string }
  | { type: 'GET_SCAN_VOCABULARY' }
  | { type: 'GET_WORD_FOR_TAB'; lemma: string }
  | { type: 'LIST_WORDS' }
  | { type: 'LIST_SENTENCES' }
  | { type: 'GET_DUE_SENTENCES' }
  | { type: 'GET_STATS' }
  | { type: 'UPSERT_WORD_SENSE'; input: UpsertWordSenseInput }
  | { type: 'REMOVE_WORD_SENSE'; wordId: string; senseId: string }
  | { type: 'DELETE_WORD'; wordId: string }
  | { type: 'SET_WORD_MUTED'; wordId: string; muted: boolean }
  | {
      type: 'SET_SENSE_STATE';
      wordId: string;
      senseId: string;
      patch: { muted?: boolean; masteryLevel?: number; userNote?: string };
    }
  | { type: 'UPSERT_SENTENCE'; input: UpsertSentenceInput }
  | { type: 'DELETE_SENTENCE'; id: string }
  | {
      type: 'SET_SENTENCE_STATE';
      id: string;
      patch: { muted?: boolean; masteryLevel?: number; userNote?: string };
    }
  | { type: 'UNDO_TAB_SAVE'; undoToken: string }
  | { type: 'IMPORT_NOTEBOOK_BUNDLE'; rawJson: string }
  | { type: 'EXPORT_NOTEBOOK_BUNDLE'; formatVersion?: 2 | 3 }
  | { type: 'UPSERT_CONCEPT_CARD'; input: UpsertConceptCardInput }
  | { type: 'DELETE_CONCEPT_CARD'; id: string }
  | { type: 'LIST_LEARNING_ITEMS'; kind?: LearningItemKind }
  | { type: 'GET_DUE_LEARNING_ITEMS'; kind?: LearningItemKind }
  | {
      type: 'RECORD_WORD_ENCOUNTER';
      wordId: string;
      senseId: string;
      solved: boolean;
      puzzleType?: string;
      hintsUsed?: number;
      encounterToken?: string;
      clientOpId?: string;
    }
  | { type: 'APPEND_WORD_FOLLOWUP'; wordId: string; senseId: string; messages: FollowUpMessage[] }
  | { type: 'APPEND_SENTENCE_FOLLOWUP'; sentenceId: string; messages: FollowUpMessage[] }
  | {
      type: 'RECORD_SENTENCE_REVIEW';
      sentenceId: string;
      solved: boolean;
      puzzleType: string;
      hintsUsed: number;
      reflection?: string;
      clientOpId?: string;
    }
  | { type: 'SAVE_SENTENCE_IMITATION'; sentenceId: string; draft: string; feedback: string }
  | {
      type: 'TEST_CONNECTION';
      provider: ProviderConfig | PublicProviderPatch;
      slot?: 'primary' | 'fast';
      apiKeyAction?: ApiKeyAction;
    }
  | {
      type: 'LIST_MODELS';
      provider: ProviderConfig | PublicProviderPatch;
      slot?: 'primary' | 'fast';
      apiKeyAction?: ApiKeyAction;
    }
  | {
      type: 'TRANSLATE_BATCH';
      texts: string[];
      pageTitle: string;
      pageUrl?: string;
      expectedPageUrl?: string;
      contextBefore?: string;
      bypassCache?: boolean;
      translationStyle?: TranslationStyle;
    }
  | { type: 'OPEN_STUDY_TAB'; hash?: StudyTabHash }
  | {
      type: 'GET_PAGE_TRANSLATION_STATE';
      pageUrl: string;
      translationStyle?: TranslationStyle;
      targetTabId?: number;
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
      targetTabId?: number;
    }
  | {
      type: 'CLEAR_PAGE_TRANSLATION_CACHE';
      pageUrl: string;
      expectedPageUrl?: string;
      translationStyle?: TranslationStyle;
      expectedProviderFingerprint?: string;
      expectedProfileGeneration?: number;
      targetTabId?: number;
    }
  | { type: 'CLEAR_ALL_TRANSLATION_CACHE' }
  | { type: 'GET_TRANSLATION_CACHE_STATS' }
  | { type: 'GET_PAGE_USAGE'; pageUrl: string; targetTabId?: number }
  | { type: 'GET_USAGE_SUMMARY'; limit?: number }
  | { type: 'CLEAR_USAGE_LOGS' }
  | { type: 'GET_BUDGET_STATUS'; pageUrl?: string; targetTabId?: number }
  | { type: 'RESET_BUDGET_COUNTER'; scope?: 'all' | 'day' | 'page'; pageUrl?: string }
  | { type: 'SET_DOCK_DOMAIN_HIDDEN'; domain: string; hidden: boolean; targetTabId?: number }
  | { type: 'SET_FLOATING_DOCK_TOP_RATIO'; ratio: number }
  | { type: 'SET_SHOW_FLOATING_DOCK'; show: boolean }
  | { type: 'SET_TRANSLATION_STYLE'; style: TranslationStyle }
  | { type: 'SET_HIGHLIGHT_KEY_POINTS'; enabled: boolean }
  | { type: 'SET_PREFERRED_TRANSLATION_MODE'; mode: PreferredPageTranslationMode }
  | {
      type: 'SET_SCOPED_PREFERENCE';
      scope: PreferenceScope;
      scopeKey?: string;
      translationStyle?: TranslationStyle;
      preferredTranslationMode?: PreferredPageTranslationMode;
      clear?: boolean;
    }
  | { type: 'SET_SITE_AUTO_ATTACH'; allSites?: boolean; origin?: string; enabled?: boolean }
  | { type: 'GET_PERMISSION_STATE'; targetTabId?: number }
  | { type: 'LIST_GLOSSARY_ENTRIES'; scope?: GlossaryScope; domain?: GlossaryDomain; pageUrl?: string }
  | { type: 'UPSERT_GLOSSARY_ENTRY'; input: UserGlossaryEntryInput }
  | { type: 'DELETE_GLOSSARY_ENTRY'; id: string }
  | { type: 'GET_GLOSSARY_SNAPSHOT'; pageUrl?: string }
  | {
      type: 'SYNC_INFERRED_REVISION';
      pageUrl: string;
      navigationGeneration: number;
      inferredRevision: number;
    }
  | { type: 'LIST_PAGE_REVISIONS'; pageUrl: string; style?: TranslationStyle; targetTabId?: number }
  | { type: 'UPSERT_TRANSLATION_REVISION'; input: TranslationRevisionInput }
  | { type: 'REBIND_TRANSLATION_REVISION'; input: RebindTranslationRevisionInput }
  | { type: 'DELETE_TRANSLATION_REVISION'; id: string }
  | { type: 'CREATE_ERROR_REPORT'; input: TranslationErrorReportInput }
  | {
      type: 'LIST_ERROR_REPORTS';
      pageUrl?: string;
      category?: TranslationErrorCategory;
      limit?: number;
    }
  | { type: 'DELETE_ERROR_REPORT'; id: string }
  | { type: 'EXPORT_ERROR_REPORTS'; sanitized?: boolean };

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export type PageTranslationMode = 'off' | 'bilingual' | 'chinese' | 'annotated';

export interface ContentPageTranslationStateView {
  mode: PageTranslationMode;
  hasLiveCache: boolean;
  liveCacheCount: number;
  matchesActiveProvider: boolean;
  updatedAt: number;
}

export type ContentCommand =
  | { type: 'OPEN_DIALOG_BUBBLE'; expectedUrl?: string; documentToken?: string }
  | { type: 'TOGGLE_BILINGUAL'; expectedUrl?: string; documentToken?: string }
  | {
      type: 'SET_TRANSLATION_MODE';
      mode: PageTranslationMode;
      expectedUrl?: string;
      documentToken?: string;
    }
  | { type: 'GET_PAGE_STATE' }
  | { type: 'REFRESH_WORD_SCAN' }
  | { type: 'SET_BILINGUAL_STYLE'; style: Settings['bilingualStyle'] }
  | {
      type: 'CONTINUE_LIVE_TRANSLATION';
      expectedPageUrl: string;
      expectedUrl?: string;
      documentToken?: string;
    }
  | { type: 'PUBLIC_SETTINGS_UPDATED'; settings: ContentPublicSettings }
  | { type: 'GLOSSARY_UPDATED'; glossaryRevision: number; affectedTerms: string[] }
  | { type: 'PING_CONTENT_READY'; expectedUrl?: string; documentToken?: string }
  | { type: 'TEARDOWN_CONTENT_INSTANCE'; reason: 'permission_revoked' | 'disabled' };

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
      selectionKind?: SelectionKind;
      forceDeepExplain?: boolean;
    }
  | {
      kind: 'SENTENCE_DISSECT';
      sentence: string;
      paragraph: string;
      sourceUrl: string;
      sourceTitle: string;
      autoSave?: boolean;
      selectionKind?: SelectionKind;
      forceDeepExplain?: boolean;
    }
  | {
      kind: 'FOLLOW_UP';
      mode: 'word' | 'sentence' | 'free';
      targetText: string;
      paragraph: string;
      sourceTitle: string;
      sourceUrl?: string;
      expectedPageUrl?: string;
      articleNavigationGeneration?: number;
      excerptManifest?: ArticleExcerptManifestItem[];
      outlineHeadings?: string[];
      selectionKind?: SelectionKind;
      history: FollowUpMessage[];
      question: string;
      savedWordId?: string;
      savedSenseId?: string;
      savedSentenceId?: string;
      followUpWriteToken?: string;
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
      glossaryRevision?: number;
      inferredTermSnapshot?: InferredTermSnapshot;
      articleDomain?: GlossaryDomain;
      navigationGeneration?: number;
    }
  | {
      kind: 'SUMMARIZE_ARTICLE';
      pageTitle: string;
      sourceUrl?: string;
      expectedPageUrl?: string;
      articleNavigationGeneration?: number;
      domain?: GlossaryDomain;
      outlineHeadings: string[];
      excerpts: ArticleExcerptManifestItem[];
      coveredBlockCount: number;
      totalEligibleBlockCount: number;
      coverageMode: 'full' | 'sampled_partial';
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
  puzzlePersisted?: boolean;
  followUpMeta?: FollowUpMeta;
  articleSummary?: ArticleSummaryResult;
  imitationMeta?: ImitationFeedbackMeta;
  imitationPersisted?: boolean;
  persistedImitation?: ImitationRecord;
  translations?: string[];
  translationMarkupFormats?: Array<TranslationMarkupFormat | undefined>;
  translationAcceptanceTiers?: Array<AcceptanceTier | undefined>;
  translationQualityStatuses?: Array<TranslationQualityStatus | undefined>;
  translationEffectiveStyles?: Array<TranslationStyle | undefined>;
  translationProviderFingerprints?: Array<string | undefined>;
  translationIssues?: Array<QualityIssue[] | undefined>;
  localGlossaryMatch?: boolean;
  savedWord?: WordEntry;
  savedSense?: WordSense;
  savedSentence?: SentenceEntry;
  tabWordReceipt?: TabWordSaveReceipt;
  tabSentenceReceipt?: TabSentenceSaveReceipt;
  followUpWriteToken?: string;
  deduplicated?: boolean;
  reviewLog?: ReviewLog;
  usage?: UsageLogEntry;
  usagePersisted?: boolean;
}

export interface BatchProgressEventMeta {
  provisional?: boolean;
  acceptanceTier?: AcceptanceTier;
  qualityStatus?: TranslationQualityStatus;
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
  conciseFallback?: boolean;
}

export type StreamEvent =
  | { type: 'DELTA'; prose: string }
  | ({
      type: 'BATCH_PROGRESS';
      index: number;
      text: string;
      done: boolean;
      markupFormat?: TranslationMarkupFormat;
    } & BatchProgressEventMeta)
  | { type: 'DONE'; payload: StreamDonePayload }
  | {
      type: 'ERROR';
      error: string;
      code: string;
      usage?: UsageLogEntry;
      usagePersisted?: boolean;
    };
