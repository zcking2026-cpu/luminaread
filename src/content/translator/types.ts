import type {
  BlockFeedbackTarget,
  GlossaryDomain,
  InferredTermSnapshot,
  UnappliedRevisionEntry,
} from '../../shared/types/context';
import type {
  BatchProgressEventMeta,
  PageTranslationMode,
} from '../../shared/types/messages';
import type {
  AcceptanceTier,
  TranslationQualityStatus,
} from '../../shared/types/quality';
import type {
  BilingualStyle,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../../shared/types/settings';
import {
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOTAL_CHARS,
} from '../../shared/validation/limits';

export type BatchProgressCallback = (
  index: number,
  text: string,
  done: boolean,
  markupFormat?: TranslationMarkupFormat,
  meta?: BatchProgressEventMeta,
) => void;

export interface ForcedRetranslateIntent {
  expectedPageUrl?: string;
  expectedProviderFingerprint?: string;
  translationStyle?: TranslationStyle;
  expectedProfileGeneration?: number;
}

export interface BatchTranslateOptions {
  cacheOnly?: boolean;
  bypassCache?: boolean;
  pageUrl?: string;
  contextBefore?: string;
  expectedPageUrl?: string;
  translationStyle?: TranslationStyle;
  expectedProviderFingerprint?: string;
  expectedProfileGeneration?: number;
  legacyTexts?: Array<string | undefined>;
  glossaryRevision?: number;
  inferredTermSnapshot?: InferredTermSnapshot;
  articleDomain?: GlossaryDomain;
}

export type BatchTranslateReturn =
  | string[]
  | {
      translations: string[];
      markupFormats?: Array<TranslationMarkupFormat | undefined>;
      acceptanceTiers?: Array<AcceptanceTier | undefined>;
      qualityStatuses?: Array<TranslationQualityStatus | undefined>;
      effectiveStyles?: Array<TranslationStyle | undefined>;
    };

export interface BatchUsageCallbackPayload {
  usagePersisted?: boolean;
  hadError?: boolean;
}

export interface BilingualTranslatorOptions {
  translateBatch?: (
    texts: string[],
    pageTitle: string,
    signal: AbortSignal,
    options?: BatchTranslateOptions,
  ) => Promise<BatchTranslateReturn>;
  translateBatchStream?: (
    texts: string[],
    pageTitle: string,
    signal: AbortSignal,
    onProgress: BatchProgressCallback,
    options?: BatchTranslateOptions,
  ) => Promise<BatchTranslateReturn>;
  style: BilingualStyle;
  translationStyle?: TranslationStyle;
  highlightKeyPoints?: boolean;
  batchSize?: number;
  maxBatchChars?: number;
  maxConcurrent?: number;
  onRestoreStateChange?: (state: { isCacheOnlyRestored: boolean; uncachedCount: number }) => void;
  onBatchSettled?: (info: BatchUsageCallbackPayload) => void;
  onRequestBlockRevision?: (target: BlockFeedbackTarget) => void;
  onRequestBlockErrorReport?: (target: BlockFeedbackTarget) => void;
  onUnappliedRevisionsChange?: (entries: UnappliedRevisionEntry[]) => void;
  getPageUrl?: () => string;
  requireTrustedRetryEvents?: boolean;
}

export interface RestoreState {
  isCacheOnlyRestored: boolean;
  uncachedCount: number;
}

export interface RenderTranslationState {
  loading: boolean;
  streaming: boolean;
  isError: boolean;
  enableHighlights?: boolean;
  provisional?: boolean;
  acceptanceTier?: AcceptanceTier;
  qualityStatus?: TranslationQualityStatus;
  conciseFallback?: boolean;
  retryable?: boolean;
  onRetry?: (ev: MouseEvent) => void;
}

export interface CachedTranslationEntry {
  text: string;
  markupFormat?: TranslationMarkupFormat;
  acceptanceTier?: AcceptanceTier;
  qualityStatus?: TranslationQualityStatus;
  conciseFallback?: boolean;
  glossaryRevision?: number;
  inferredRevision?: number;
  glossarySig?: string;
  sourceText?: string;
}

export interface NestingPlacement {
  nest: boolean;
  styledCard: boolean;
  phrasingNest: boolean;
}

export interface SourceSnapshot {
  formattedText: string;
  legacyIdentity: string | undefined;
  revision: string;
}

export interface TranslatorBatchConfig {
  readonly batchSize: number;
  readonly maxBatchChars: number;
  readonly maxConcurrent: number;
  readonly translateBatch?: BilingualTranslatorOptions['translateBatch'];
  readonly translateBatchStream?: BilingualTranslatorOptions['translateBatchStream'];
  readonly getPageUrl: () => string;
}

export interface TranslatorRuntimeState {
  mode: PageTranslationMode;
  style: BilingualStyle;
  translationStyle: TranslationStyle;
  sessionTranslationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  forcedRetranslateIntent: ForcedRetranslateIntent | null;
  sessionGeneration: number;
  sessionPageUrl: string;
  restoreCacheOnly: boolean;
  activeBatches: number;
  controller: AbortController | null;
  orderedReadableBlocks: HTMLElement[];
  readonly observedSet: Set<HTMLElement>;
  readonly pendingSet: Set<HTMLElement>;
  readonly inFlightSet: Set<HTMLElement>;
  readonly uncachedRestoredSet: Set<HTMLElement>;
  readonly sourceTextByElement: Map<HTMLElement, string>;
  readonly renderedSourceTextByElement: Map<HTMLElement, string>;
  sourceRevisionByElement: WeakMap<HTMLElement, string>;
  renderedRevisionByElement: WeakMap<HTMLElement, string>;
  bypassElements: WeakSet<HTMLElement>;
}

export const DEFAULT_BATCH_SIZE = 18;
export const DEFAULT_MAX_BATCH_CHARS = 3500;
export const DEFAULT_MAX_CONCURRENT = 2;
export const FLUSH_DEBOUNCE_MS = 60;
export const MUTATION_DEBOUNCE_MS = 180;
export const TEXT_UPDATE_DEBOUNCE_MS = 450;
export const MAX_PAGE_GLOSSARY_TERMS = 24;
export const TRANSLATING_PLACEHOLDER = '翻译中…';
export const MISSING_TRANSLATION_MESSAGE = '（该段译文暂缺，可重试）';

/**
 * Normalizes translator batching and URL provider configuration from public options.
 */
export function createTranslatorBatchConfig(
  options: BilingualTranslatorOptions,
): TranslatorBatchConfig {
  return {
    batchSize: Math.min(MAX_BATCH_TEXTS, Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)),
    maxBatchChars: Math.min(
      MAX_BATCH_TOTAL_CHARS,
      Math.max(1, options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS),
    ),
    maxConcurrent: options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    translateBatch: options.translateBatch,
    translateBatchStream: options.translateBatchStream,
    getPageUrl:
      options.getPageUrl ??
      (() => (typeof window !== 'undefined' ? window.location.href : '')),
  };
}

/**
 * Allocates the initial mutable session and tracking state shared across translator submodules.
 */
export function createTranslatorRuntimeState(
  options: BilingualTranslatorOptions,
): TranslatorRuntimeState {
  const initialStyle = options.translationStyle ?? 'standard';
  return {
    mode: 'off',
    style: options.style,
    translationStyle: initialStyle,
    sessionTranslationStyle: initialStyle,
    highlightKeyPoints: options.highlightKeyPoints ?? true,
    forcedRetranslateIntent: null,
    sessionGeneration: 0,
    sessionPageUrl: '',
    restoreCacheOnly: false,
    activeBatches: 0,
    controller: null,
    orderedReadableBlocks: [],
    observedSet: new Set<HTMLElement>(),
    pendingSet: new Set<HTMLElement>(),
    inFlightSet: new Set<HTMLElement>(),
    uncachedRestoredSet: new Set<HTMLElement>(),
    sourceTextByElement: new Map<HTMLElement, string>(),
    renderedSourceTextByElement: new Map<HTMLElement, string>(),
    sourceRevisionByElement: new WeakMap<HTMLElement, string>(),
    renderedRevisionByElement: new WeakMap<HTMLElement, string>(),
    bypassElements: new WeakSet<HTMLElement>(),
  };
}

/**
 * Records the latest extracted formatted text and revision for a tracked source element.
 */
export function setTrackedSource(
  state: TranslatorRuntimeState,
  el: HTMLElement,
  formattedText: string,
  revision: string,
): void {
  state.sourceTextByElement.set(el, formattedText);
  state.sourceRevisionByElement.set(el, revision);
}

/**
 * Removes tracked source text and revision entries for a source element.
 */
export function clearTrackedSource(state: TranslatorRuntimeState, el: HTMLElement): void {
  state.sourceTextByElement.delete(el);
  state.sourceRevisionByElement.delete(el);
}

/**
 * Records the source text and revision that corresponds to the currently rendered block.
 */
export function setRenderedSource(
  state: TranslatorRuntimeState,
  el: HTMLElement,
  formattedText: string,
  revision: string,
): void {
  state.renderedSourceTextByElement.set(el, formattedText);
  state.renderedRevisionByElement.set(el, revision);
}

/**
 * Clears rendered source text and revision entries for a source element.
 */
export function clearRenderedSource(state: TranslatorRuntimeState, el: HTMLElement): void {
  state.renderedSourceTextByElement.delete(el);
  state.renderedRevisionByElement.delete(el);
}
