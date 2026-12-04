import type {
  GlossaryDomain,
  InferredTermSnapshot,
} from '../../shared/types/context';
import type { BatchProgressEventMeta } from '../../shared/types/messages';
import type {
  AcceptanceTier,
  TranslationQualityStatus,
} from '../../shared/types/quality';
import type { TranslationMarkupFormat, TranslationStyle } from '../../shared/types/settings';
import { normalizePageUrl } from '../../shared/utils/url';
import {
  MAX_BATCH_ITEM_CHARS,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOTAL_CHARS,
  MAX_CACHE_LOOKUP_ITEM_CHARS,
  MAX_PAGE_TITLE_CHARS,
} from '../../shared/validation/limits';
import {
  evaluateSectionAcceptance,
  getAcceptancePermissions,
} from '../../shared/validation/translation-quality';
import {
  buildPrecedingDomContext,
  collectReadableBlocks,
  extractFormattedSourceText,
  getElementSourceSnapshot,
  getLegacySourceIdentity,
  isEligibleReadableElement,
  isNearViewport,
  isTranslatableElementText,
  LONG_BLOCK_SPLIT_TARGET,
  makeSourceRevisionKey,
  resolveBatchArticleDomain,
  splitLongBlockText,
} from './dom-eligibility';
import type { DomRenderer } from './dom-renderer';
import type { TranslationMemoryCache } from './memory-cache';
import {
  clearRenderedSource,
  clearTrackedSource,
  MISSING_TRANSLATION_MESSAGE,
  setRenderedSource,
  setTrackedSource,
  TRANSLATING_PLACEHOLDER,
  type BatchProgressCallback,
  type BatchTranslateOptions,
  type BatchTranslateReturn,
  type BatchUsageCallbackPayload,
  type CachedTranslationEntry,
  type ForcedRetranslateIntent,
  type RenderTranslationState,
  type SourceSnapshot,
  type TranslatorBatchConfig,
  type TranslatorRuntimeState,
} from './types';

type BatchTranslateOptionsWithNav = BatchTranslateOptions & {
  navigationGeneration?: number;
};

type BatchTranslateResultWithProvenance = Exclude<BatchTranslateReturn, string[]> & {
  providerFingerprints?: Array<string | undefined>;
};

type RenderTranslationStateWithProvenance = RenderTranslationState & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
};

type CachedEntryWithProvenance = CachedTranslationEntry & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
};

function buildCachedRenderState(
  cached: CachedEntryWithProvenance,
): RenderTranslationStateWithProvenance {
  return {
    loading: false,
    streaming: false,
    isError: false,
    enableHighlights: cached.markupFormat === 'v1-hl',
    acceptanceTier: cached.acceptanceTier,
    qualityStatus: cached.qualityStatus,
    conciseFallback: cached.conciseFallback,
    ...(cached.effectiveStyle ? { effectiveStyle: cached.effectiveStyle } : {}),
    ...(cached.providerFingerprint ? { providerFingerprint: cached.providerFingerprint } : {}),
  };
}

export interface BatchExecutorDeps {
  readonly state: TranslatorRuntimeState;
  readonly config: TranslatorBatchConfig;
  readonly memoryCache: TranslationMemoryCache;
  readonly renderer: DomRenderer;
  readonly emitRestoreState: () => void;
  readonly onBatchSettled?: (info: BatchUsageCallbackPayload) => void;
  readonly onNavigationMismatch: () => void;
  readonly onObserveElement: (el: HTMLElement) => void;
  readonly onUnobserveElement: (el: HTMLElement) => void;
  readonly onDrainQueue: () => void;
  readonly onTeardownIneligible?: (el: HTMLElement) => boolean;
  readonly onRescheduleChanged?: (el: HTMLElement) => void;
}

/**
 * Tears down all rendered, observed, queued, and tracked state for an ineligible source element.
 */
export function teardownTrackedElement(
  state: TranslatorRuntimeState,
  renderer: DomRenderer,
  el: HTMLElement,
  onUnobserveElement: (el: HTMLElement) => void,
  textUpdateTimers?: Map<HTMLElement, ReturnType<typeof setTimeout>>,
): boolean {
  renderer.removeBlockAndResetSource(el);
  clearTrackedSource(state, el);
  onUnobserveElement(el);
  state.pendingSet.delete(el);
  state.inFlightSet.delete(el);
  state.bypassElements.delete(el);
  if (textUpdateTimers) {
    const pendingTimer = textUpdateTimers.get(el);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      textUpdateTimers.delete(el);
    }
  }
  return state.uncachedRestoredSet.delete(el);
}

/**
 * Synchronizes immediate preceding block staleness (`data-lr-stale`) and tears down
 * any ineligible preceding tracked blocks right before `buildPrecedingDomContext` runs.
 */
export function syncImmediatePrecedingBlockFreshness(
  batch: HTMLElement[],
  state: TranslatorRuntimeState,
  renderer: DomRenderer,
  emitRestoreState: () => void,
  teardownIneligible: (el: HTMLElement) => boolean,
): void {
  if (batch.length === 0) return;

  const batchSet = new Set(batch);
  let firstIdx = -1;
  for (let i = 0; i < state.orderedReadableBlocks.length; i += 1) {
    if (batchSet.has(state.orderedReadableBlocks[i])) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0 && document.body) {
    state.orderedReadableBlocks = collectReadableBlocks(document.body);
    for (let i = 0; i < state.orderedReadableBlocks.length; i += 1) {
      if (batchSet.has(state.orderedReadableBlocks[i])) {
        firstIdx = i;
        break;
      }
    }
  }
  if (firstIdx <= 0) return;

  const firstTag = state.orderedReadableBlocks[firstIdx].tagName;
  if (firstTag === 'H1' || firstTag === 'H2') return;

  let restoreStateChanged = false;
  let prunedIneligible = false;
  for (let i = firstIdx - 1; i >= 0; i -= 1) {
    const el = state.orderedReadableBlocks[i];
    if (batchSet.has(el)) continue;
    if (!el.isConnected || !isEligibleReadableElement(el)) {
      prunedIneligible = true;
      if (
        (renderer.hasBlock(el) ||
          state.observedSet.has(el) ||
          state.pendingSet.has(el) ||
          state.inFlightSet.has(el) ||
          state.sourceTextByElement.has(el)) &&
        teardownIneligible(el)
      ) {
        restoreStateChanged = true;
      }
      continue;
    }
    const tag = el.tagName;
    if (tag === 'H1' || tag === 'H2') break;
    if (tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') continue;

    const { formattedText: liveText, revision: liveRev } = getElementSourceSnapshot(
      el,
      state.sessionTranslationStyle,
    );
    if (!liveText) continue;

    const prevBlock = renderer.getBlock(el);
    if (prevBlock && prevBlock.isConnected) {
      const renderedRev = state.renderedRevisionByElement.get(el);
      if (renderedRev !== undefined && liveRev !== renderedRev) {
        prevBlock.dataset.lrStale = 'true';
      } else if (prevBlock.dataset.lrStale !== undefined) {
        delete prevBlock.dataset.lrStale;
      }
    }
    break;
  }

  if (prunedIneligible) {
    state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
      (el) => el.isConnected && isEligibleReadableElement(el),
    );
  }
  if (restoreStateChanged && state.restoreCacheOnly) {
    emitRestoreState();
  }
}

interface BatchRunContext {
  readonly batch: HTMLElement[];
  readonly texts: string[];
  readonly legacyIdentities: Array<string | undefined>;
  readonly batchRevisions: string[];
  readonly legacyTexts: Array<string | undefined> | undefined;
  readonly completedIndices: Set<number>;
  readonly gen: number;
  readonly batchCacheGen: number;
  readonly signal: AbortSignal;
  readonly capturedPageUrl: string;
  readonly capturedTitle: string;
  readonly isCacheOnly: boolean;
  readonly isBypass: boolean;
  readonly forcedIntent: ForcedRetranslateIntent | null;
  readonly effectiveStyle: TranslationStyle;
  readonly resolvedExpectedPageUrl: string | undefined;
  readonly capturedGlossaryRevision: number;
  readonly capturedInferredRevision: number;
  ownInferredAdvances: number;
  readonly requeuedIndices: Set<number>;
  readonly inferredTermSnapshot: InferredTermSnapshot;
  readonly articleDomain: GlossaryDomain;
  readonly itemGlossarySigs: string[];
  readonly requestOptions: BatchTranslateOptionsWithNav;
  hadError: boolean;
}

interface SplitBlockState {
  origIdx: number;
  chunks: string[];
  results: string[];
  done: boolean[];
  formats: Array<TranslationMarkupFormat | undefined>;
  metas: Array<BatchProgressEventMeta | undefined>;
  accepted: boolean[];
  doneCount: number;
  isSplit: boolean;
}

interface SplitRepairState {
  revision: string;
  chunks: string[];
  acceptedResults: Array<string | null>;
  acceptedFormats: Array<TranslationMarkupFormat | undefined>;
}

interface WorkChunkItem {
  origIdx: number;
  chunkIdx: number;
  text: string;
  legacyText?: string;
}

interface ResolvedAcceptance {
  tier: AcceptanceTier;
  status: TranslationQualityStatus;
  provisional: boolean;
  conciseFallback: boolean;
  canWriteMemoryCache: boolean;
  canSeedContext: boolean;
}

function buildDoneMeta(
  tier: AcceptanceTier | undefined,
  status: TranslationQualityStatus | undefined,
  effectiveStyle: TranslationStyle | undefined,
  requestedStyle: TranslationStyle,
  providerFingerprint?: string,
): BatchProgressEventMeta | undefined {
  if (
    tier === undefined &&
    status === undefined &&
    effectiveStyle === undefined &&
    providerFingerprint === undefined
  ) {
    return undefined;
  }
  const conciseFallback = effectiveStyle === 'standard' && requestedStyle === 'concise';
  return {
    ...(tier !== undefined ? { acceptanceTier: tier } : {}),
    ...(tier === 'provisional' ? { provisional: true } : {}),
    ...(status !== undefined ? { qualityStatus: status } : {}),
    ...(effectiveStyle !== undefined ? { effectiveStyle } : {}),
    ...(providerFingerprint !== undefined ? { providerFingerprint } : {}),
    ...(conciseFallback ? { conciseFallback: true } : {}),
  };
}

function resolveAggregateProvenance(
  metas: ReadonlyArray<BatchProgressEventMeta | undefined>,
): { effectiveStyle?: TranslationStyle; providerFingerprint?: string } {
  const styles = new Set<TranslationStyle>();
  const fps = new Set<string>();
  for (const meta of metas) {
    if (meta?.effectiveStyle) styles.add(meta.effectiveStyle);
    const fp = meta?.providerFingerprint?.trim();
    if (fp) fps.add(fp);
  }
  return {
    ...(styles.size === 1
      ? { effectiveStyle: Array.from(styles)[0] }
      : styles.has('standard')
        ? { effectiveStyle: 'standard' as const }
        : {}),
    ...(fps.size === 1 ? { providerFingerprint: Array.from(fps)[0] } : {}),
  };
}

function isDemotionMeta(meta?: BatchProgressEventMeta): boolean {
  return Boolean(
    meta?.provisional === true ||
      meta?.acceptanceTier === 'provisional' ||
      meta?.acceptanceTier === 'failed' ||
      meta?.acceptanceTier === 'legacy_flagged' ||
      meta?.qualityStatus === 'potential_ambiguity' ||
      meta?.qualityStatus === 'failed',
  );
}

function resolveAcceptanceDecision(params: {
  sourceText: string;
  trimmedText: string;
  resolvedFormat: TranslationMarkupFormat | undefined;
  effectiveStyle: TranslationStyle;
  isCacheOnlyLookup: boolean;
  meta?: BatchProgressEventMeta;
}): ResolvedAcceptance {
  const { sourceText, trimmedText, resolvedFormat, effectiveStyle, isCacheOnlyLookup, meta } =
    params;

  const conciseFallback = Boolean(
    meta?.conciseFallback ||
      (meta?.effectiveStyle === 'standard' && effectiveStyle === 'concise'),
  );

  if (meta?.provisional === true || meta?.acceptanceTier === 'provisional') {
    const perms = getAcceptancePermissions('provisional');
    return {
      tier: 'provisional',
      status: meta?.qualityStatus ?? 'potential_ambiguity',
      provisional: true,
      conciseFallback,
      canWriteMemoryCache: perms.canWriteMemoryCache,
      canSeedContext: perms.canSeedContext,
    };
  }

  if (meta?.acceptanceTier !== undefined) {
    const tier = meta.acceptanceTier;
    const perms = getAcceptancePermissions(tier);
    const defaultStatus: TranslationQualityStatus =
      tier === 'failed'
        ? 'failed'
        : tier === 'legacy_flagged'
          ? 'potential_ambiguity'
          : 'semantic_unverified';
    return {
      tier,
      status: meta.qualityStatus ?? defaultStatus,
      provisional: false,
      conciseFallback,
      canWriteMemoryCache: perms.canWriteMemoryCache,
      canSeedContext: perms.canSeedContext,
    };
  }

  if (meta?.qualityStatus === 'failed') {
    const perms = getAcceptancePermissions('failed');
    return {
      tier: 'failed',
      status: 'failed',
      provisional: false,
      conciseFallback,
      canWriteMemoryCache: perms.canWriteMemoryCache,
      canSeedContext: perms.canSeedContext,
    };
  }

  if (meta?.qualityStatus === 'potential_ambiguity') {
    const perms = getAcceptancePermissions('provisional');
    return {
      tier: 'provisional',
      status: 'potential_ambiguity',
      provisional: true,
      conciseFallback,
      canWriteMemoryCache: perms.canWriteMemoryCache,
      canSeedContext: perms.canSeedContext,
    };
  }

  if (isCacheOnlyLookup && resolvedFormat === undefined && trimmedText.length > 0) {
    const localResult = evaluateSectionAcceptance({
      sourceText,
      translationText: trimmedText,
      expectedCount: 1,
      style: effectiveStyle,
      alignmentSource: 'legacy_cache',
      isLegacyCacheRead: true,
    });
    return {
      tier: localResult.tier,
      status: localResult.status,
      provisional: false,
      conciseFallback,
      canWriteMemoryCache: localResult.permissions.canWriteMemoryCache,
      canSeedContext: localResult.permissions.canSeedContext,
    };
  }

  const perms = getAcceptancePermissions('accepted');
  return {
    tier: 'accepted',
    status: meta?.qualityStatus ?? 'semantic_unverified',
    provisional: false,
    conciseFallback,
    canWriteMemoryCache: perms.canWriteMemoryCache,
    canSeedContext: perms.canSeedContext,
  };
}

function resolveProgressMarkupFormat(
  argsLength: number,
  progressMarkupFormat: TranslationMarkupFormat | undefined,
): TranslationMarkupFormat | undefined {
  // Preserve explicit legacy `undefined` when progress callback passed a 4th argument;
  // default to 'v1-hl' only for legacy 3-argument test mocks.
  return argsLength >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';
}

function resolveArrayMarkupFormat(
  markupFormats: Array<TranslationMarkupFormat | undefined> | undefined,
  idx: number,
): TranslationMarkupFormat | undefined {
  return markupFormats ? (markupFormats[idx] ?? undefined) : 'v1-hl';
}

function buildLegacyLookupTexts(
  texts: string[],
  legacyIdentities: Array<string | undefined>,
  effectiveStyle: TranslationStyle,
): Array<string | undefined> | undefined {
  if (effectiveStyle !== 'standard') return undefined;
  const legacyTexts = texts.map((text, idx) => {
    const legacy = legacyIdentities[idx];
    if (legacy === undefined || legacy.length > MAX_CACHE_LOOKUP_ITEM_CHARS) {
      return undefined;
    }
    const collapsedNew = text.replace(/\s+/g, ' ').trim();
    return legacy !== collapsedNew ? legacy : undefined;
  });
  return legacyTexts.some((t) => t !== undefined) ? legacyTexts : undefined;
}

function packBoundedSubBatches<T extends { text: string }>(items: T[]): T[][] {
  const subBatches: T[][] = [];
  let currentSub: T[] = [];
  let currentChars = 0;
  for (const item of items) {
    if (
      currentSub.length > 0 &&
      (currentSub.length >= MAX_BATCH_TEXTS ||
        currentChars + item.text.length > MAX_BATCH_TOTAL_CHARS)
    ) {
      subBatches.push(currentSub);
      currentSub = [];
      currentChars = 0;
    }
    currentSub.push(item);
    currentChars += item.text.length;
  }
  if (currentSub.length > 0) {
    subBatches.push(currentSub);
  }
  return subBatches;
}

function createSplitBlockState(origIdx: number, chunks: string[], isSplit: boolean): SplitBlockState {
  return {
    origIdx,
    chunks,
    results: new Array<string>(chunks.length).fill(''),
    done: new Array<boolean>(chunks.length).fill(false),
    formats: new Array<TranslationMarkupFormat | undefined>(chunks.length).fill(undefined),
    metas: new Array<BatchProgressEventMeta | undefined>(chunks.length).fill(undefined),
    accepted: new Array<boolean>(chunks.length).fill(false),
    doneCount: 0,
    isSplit,
  };
}

const MAX_REVISION_REQUEUES = 2;

/**
 * Executes single, cacheOnly structured-split, live split translation batches, and fragment repair
 * while upholding session/cache epoch fencing, 5-tier acceptance gating, and post-batch recovery.
 */
export class BatchExecutor {
  private readonly deps: BatchExecutorDeps;
  private splitRepairStateByElement = new WeakMap<HTMLElement, SplitRepairState>();
  private revisionRequeueByElement = new WeakMap<
    HTMLElement,
    { revision: string; count: number }
  >();

  constructor(deps: BatchExecutorDeps) {
    this.deps = deps;
  }

  resetRepairState(): void {
    this.splitRepairStateByElement = new WeakMap<HTMLElement, SplitRepairState>();
    this.revisionRequeueByElement = new WeakMap<
      HTMLElement,
      { revision: string; count: number }
    >();
  }

  private isContextRevisionStale(ctx: BatchRunContext, includeOwnAdvances = true): boolean {
    const { memoryCache } = this.deps;
    if (memoryCache.getGlossaryRevision() !== ctx.capturedGlossaryRevision) {
      return true;
    }
    const allowedInferredRevision =
      ctx.capturedInferredRevision + (includeOwnAdvances ? ctx.ownInferredAdvances : 0);
    return memoryCache.getInferredRevision() !== allowedInferredRevision;
  }

  private requeueElementForRevisionAdvance(
    ctx: BatchRunContext,
    idx: number,
    el: HTMLElement,
  ): boolean {
    const { state, memoryCache, renderer, onObserveElement, onRescheduleChanged } = this.deps;
    if (ctx.requeuedIndices.has(idx)) {
      return false;
    }
    ctx.requeuedIndices.add(idx);
    ctx.completedIndices.add(idx);
    state.inFlightSet.delete(el);
    this.splitRepairStateByElement.delete(el);
    clearRenderedSource(state, el);

    if (ctx.batchCacheGen === memoryCache.getGeneration()) {
      memoryCache.delete(
        ctx.texts[idx],
        ctx.legacyIdentities[idx],
        state.sessionTranslationStyle,
        { glossarySig: ctx.itemGlossarySigs[idx] },
      );
    }

    if (!el.isConnected || !isEligibleReadableElement(el)) {
      this.revisionRequeueByElement.delete(el);
      this.teardownIneligibleSource(ctx, idx, el);
      return false;
    }

    const liveSnap = getElementSourceSnapshot(el, state.sessionTranslationStyle);
    if (!liveSnap.formattedText || !isTranslatableElementText(el, liveSnap.formattedText)) {
      this.revisionRequeueByElement.delete(el);
      this.teardownIneligibleSource(ctx, idx, el);
      return false;
    }

    if (liveSnap.revision !== ctx.batchRevisions[idx]) {
      this.revisionRequeueByElement.delete(el);
      this.rescheduleChangedSource(ctx, idx, el, liveSnap);
      return false;
    }

    onRescheduleChanged?.(el);

    const prevCounter = this.revisionRequeueByElement.get(el);
    const prevCount =
      prevCounter && prevCounter.revision === liveSnap.revision ? prevCounter.count : 0;
    const nextCount = prevCount + 1;
    if (nextCount > MAX_REVISION_REQUEUES) {
      if (state.restoreCacheOnly) {
        renderer.removeBlockAndResetSource(el);
        if (!state.uncachedRestoredSet.has(el)) {
          state.uncachedRestoredSet.add(el);
          return true;
        }
        return false;
      }
      ctx.hadError = true;
      renderer.renderTranslation(
        el,
        MISSING_TRANSLATION_MESSAGE,
        {
          loading: false,
          streaming: false,
          isError: true,
          enableHighlights: false,
          acceptanceTier: 'failed',
          qualityStatus: 'failed',
          retryable: true,
          onRetry: () => this.retryBlock(el),
        },
        state.mode,
      );
      return false;
    }

    this.revisionRequeueByElement.set(el, { revision: liveSnap.revision, count: nextCount });
    const restoreChanged = state.uncachedRestoredSet.delete(el);

    if (state.restoreCacheOnly) {
      renderer.removeBlockAndResetSource(el);
      setTrackedSource(state, el, liveSnap.formattedText, liveSnap.revision);
      state.pendingSet.add(el);
      return restoreChanged;
    }

    if (isNearViewport(el, renderer.getBlock(el))) {
      setTrackedSource(state, el, liveSnap.formattedText, liveSnap.revision);
      if (ctx.isBypass) {
        state.bypassElements.add(el);
      }
      renderer.renderTranslation(
        el,
        TRANSLATING_PLACEHOLDER,
        { loading: true, streaming: false, isError: false },
        state.mode,
      );
      state.pendingSet.add(el);
      return restoreChanged;
    }

    renderer.removeBlockAndResetSource(el);
    clearTrackedSource(state, el);
    onObserveElement(el);
    return restoreChanged;
  }

  private isEnabled(): boolean {
    return this.deps.state.mode !== 'off';
  }

  private isSessionActive(gen: number, signal: AbortSignal): boolean {
    return gen === this.deps.state.sessionGeneration && !signal.aborted && this.isEnabled();
  }

  private async invokeProvider(
    ctx: BatchRunContext,
    callTexts: string[],
    onProgress: BatchProgressCallback,
    callOptions: BatchTranslateOptionsWithNav,
  ): Promise<{
    translations: string[];
    markupFormats?: Array<TranslationMarkupFormat | undefined>;
    acceptanceTiers?: Array<AcceptanceTier | undefined>;
    qualityStatuses?: Array<TranslationQualityStatus | undefined>;
    effectiveStyles?: Array<TranslationStyle | undefined>;
    providerFingerprints?: Array<string | undefined>;
  }> {
    const { config } = this.deps;
    const rawResult = config.translateBatchStream
      ? await config.translateBatchStream(
          callTexts,
          ctx.capturedTitle,
          ctx.signal,
          onProgress,
          callOptions,
        )
      : await config.translateBatch!(callTexts, ctx.capturedTitle, ctx.signal, callOptions);
    if (Array.isArray(rawResult)) {
      return { translations: rawResult, markupFormats: undefined };
    }
    const typedResult = rawResult as BatchTranslateResultWithProvenance;
    return {
      translations: typedResult.translations,
      markupFormats: typedResult.markupFormats,
      acceptanceTiers: typedResult.acceptanceTiers,
      qualityStatuses: typedResult.qualityStatuses,
      effectiveStyles: typedResult.effectiveStyles,
      providerFingerprints: typedResult.providerFingerprints,
    };
  }

  private syncCompletedBlockProvenance(
    ctx: BatchRunContext,
    idx: number,
    meta?: BatchProgressEventMeta,
  ): void {
    if (ctx.requeuedIndices.has(idx) || this.isContextRevisionStale(ctx, true)) return;
    const effectiveStyle = meta?.effectiveStyle;
    const providerFingerprint = meta?.providerFingerprint?.trim() || undefined;
    if (!effectiveStyle && !providerFingerprint) return;

    const { memoryCache, state } = this.deps;
    const el = ctx.batch[idx];
    if (!el || !el.isConnected || state.pendingSet.has(el) || state.inFlightSet.has(el)) return;
    this.deps.renderer.updateBlockProvenance(el, effectiveStyle, providerFingerprint);

    if (ctx.batchCacheGen !== memoryCache.getGeneration()) return;
    const existing = memoryCache.get(
      ctx.texts[idx],
      ctx.legacyIdentities[idx],
      state.sessionTranslationStyle,
      { glossarySig: ctx.itemGlossarySigs[idx] },
    ) as CachedEntryWithProvenance | undefined;
    if (!existing) return;

    const nextStyle = effectiveStyle ?? existing.effectiveStyle;
    const nextFp = providerFingerprint ?? existing.providerFingerprint;
    if (nextStyle === existing.effectiveStyle && nextFp === existing.providerFingerprint) return;

    memoryCache.set(
      ctx.texts[idx],
      ctx.legacyIdentities[idx],
      state.sessionTranslationStyle,
      {
        ...existing,
        ...(nextStyle ? { effectiveStyle: nextStyle } : {}),
        ...(nextFp ? { providerFingerprint: nextFp } : {}),
      } as CachedEntryWithProvenance,
      ctx.batchCacheGen,
      {
        glossarySig: ctx.itemGlossarySigs[idx],
        glossaryRevision: ctx.capturedGlossaryRevision,
        inferredRevision: ctx.capturedInferredRevision,
      },
    );
  }

  private finalizeBlock(
    ctx: BatchRunContext,
    idx: number,
    rawText: string,
    resolvedFormat: TranslationMarkupFormat | undefined,
    opts?: {
      cacheable?: boolean;
      treatEmptyAsCacheMiss?: boolean;
      isCacheOnlyLookup?: boolean;
      meta?: BatchProgressEventMeta;
      fromDone?: boolean;
    },
  ): boolean {
    const { state, memoryCache, renderer } = this.deps;
    const el = ctx.batch[idx];
    const demotion = isDemotionMeta(opts?.meta);
    if (!el || ctx.requeuedIndices.has(idx) || (ctx.completedIndices.has(idx) && !demotion)) {
      return false;
    }

    const wasPreviouslyCompleted = ctx.completedIndices.has(idx);

    if (!isEligibleReadableElement(el)) {
      ctx.completedIndices.add(idx);
      state.inFlightSet.delete(el);
      this.splitRepairStateByElement.delete(el);
      this.revisionRequeueByElement.delete(el);
      renderer.removeBlockAndResetSource(el);
      clearTrackedSource(state, el);
      return false;
    }

    const liveRevision = getElementSourceSnapshot(el, state.sessionTranslationStyle).revision;
    const trimmed = rawText.trim();
    const treatEmptyAsCacheMiss = opts?.treatEmptyAsCacheMiss ?? ctx.isCacheOnly;
    const isCacheOnlyLookup = opts?.isCacheOnlyLookup ?? ctx.isCacheOnly;

    if ((trimmed.length > 0 || !treatEmptyAsCacheMiss) && this.isContextRevisionStale(ctx, true)) {
      if (demotion && wasPreviouslyCompleted && ctx.batchCacheGen === memoryCache.getGeneration()) {
        memoryCache.delete(
          ctx.texts[idx],
          ctx.legacyIdentities[idx],
          state.sessionTranslationStyle,
          { glossarySig: ctx.itemGlossarySigs[idx] },
        );
      }
      return this.requeueElementForRevisionAdvance(ctx, idx, el);
    }

    if (!trimmed) {
      if (demotion && wasPreviouslyCompleted && ctx.batchCacheGen === memoryCache.getGeneration()) {
        memoryCache.delete(
          ctx.texts[idx],
          ctx.legacyIdentities[idx],
          state.sessionTranslationStyle,
          { glossarySig: ctx.itemGlossarySigs[idx] },
        );
      }
      ctx.completedIndices.add(idx);
      state.inFlightSet.delete(el);
      clearRenderedSource(state, el);

      if (treatEmptyAsCacheMiss) {
        if (!state.uncachedRestoredSet.has(el)) {
          state.uncachedRestoredSet.add(el);
          return true;
        }
        return false;
      }

      ctx.hadError = true;
      if (
        state.sourceRevisionByElement.get(el) === ctx.batchRevisions[idx] &&
        liveRevision === ctx.batchRevisions[idx]
      ) {
        renderer.renderTranslation(
          el,
          MISSING_TRANSLATION_MESSAGE,
          {
            loading: false,
            streaming: false,
            isError: true,
            enableHighlights: false,
            acceptanceTier: 'failed',
            qualityStatus: 'failed',
            retryable: true,
            onRetry: () => this.retryBlock(el),
          },
          state.mode,
        );
      }
      return false;
    }

    const decision = resolveAcceptanceDecision({
      sourceText: ctx.texts[idx],
      trimmedText: trimmed,
      resolvedFormat,
      effectiveStyle: ctx.effectiveStyle,
      isCacheOnlyLookup,
      meta: opts?.meta,
    });

    if (
      (decision.provisional || decision.tier === 'failed' || decision.tier === 'legacy_flagged') &&
      ctx.batchCacheGen === memoryCache.getGeneration()
    ) {
      memoryCache.delete(
        ctx.texts[idx],
        ctx.legacyIdentities[idx],
        state.sessionTranslationStyle,
        { glossarySig: ctx.itemGlossarySigs[idx] },
      );
    }

    if (decision.tier === 'failed') {
      if (isCacheOnlyLookup) {
        if (treatEmptyAsCacheMiss) {
          ctx.completedIndices.add(idx);
          state.inFlightSet.delete(el);
          clearRenderedSource(state, el);
          if (!state.uncachedRestoredSet.has(el)) {
            state.uncachedRestoredSet.add(el);
            return true;
          }
        }
        return false;
      }

      ctx.completedIndices.add(idx);
      state.inFlightSet.delete(el);
      clearRenderedSource(state, el);
      ctx.hadError = true;
      if (
        state.sourceRevisionByElement.get(el) === ctx.batchRevisions[idx] &&
        liveRevision === ctx.batchRevisions[idx]
      ) {
        renderer.renderTranslation(
          el,
          MISSING_TRANSLATION_MESSAGE,
          {
            loading: false,
            streaming: false,
            isError: true,
            enableHighlights: false,
            acceptanceTier: 'failed',
            qualityStatus: decision.status,
            conciseFallback: decision.conciseFallback,
            retryable: true,
            onRetry: () => this.retryBlock(el),
          },
          state.mode,
        );
      }
      return false;
    }

    const resolvedEffectiveStyle =
      opts?.meta?.effectiveStyle ?? (decision.conciseFallback ? 'standard' : undefined);
    const resolvedProviderFingerprint = opts?.meta?.providerFingerprint?.trim() || undefined;

    if (decision.provisional) {
      ctx.completedIndices.delete(idx);
      if (opts?.fromDone) {
        state.inFlightSet.delete(el);
      }
      clearRenderedSource(state, el);

      if (
        state.sourceRevisionByElement.get(el) !== ctx.batchRevisions[idx] ||
        liveRevision !== ctx.batchRevisions[idx]
      ) {
        return false;
      }
      renderer.renderTranslation(
        el,
        trimmed,
        {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: resolvedFormat === 'v1-hl',
          provisional: true,
          acceptanceTier: 'provisional',
          qualityStatus: decision.status,
          conciseFallback: decision.conciseFallback,
          ...(resolvedEffectiveStyle ? { effectiveStyle: resolvedEffectiveStyle } : {}),
          ...(resolvedProviderFingerprint ? { providerFingerprint: resolvedProviderFingerprint } : {}),
          retryable: true,
          onRetry: () => this.retryBlock(el),
        } as RenderTranslationStateWithProvenance,
        state.mode,
      );
      return false;
    }

    ctx.completedIndices.add(idx);
    state.inFlightSet.delete(el);
    const enableHighlights = resolvedFormat === 'v1-hl';

    if (opts?.cacheable !== false && decision.canWriteMemoryCache) {
      memoryCache.set(
        ctx.texts[idx],
        ctx.legacyIdentities[idx],
        state.sessionTranslationStyle,
        {
          text: trimmed,
          markupFormat: resolvedFormat,
          acceptanceTier: decision.tier,
          qualityStatus: decision.status,
          conciseFallback: decision.conciseFallback,
          ...(resolvedEffectiveStyle ? { effectiveStyle: resolvedEffectiveStyle } : {}),
          ...(resolvedProviderFingerprint ? { providerFingerprint: resolvedProviderFingerprint } : {}),
        } as CachedEntryWithProvenance,
        ctx.batchCacheGen,
        {
          glossarySig: ctx.itemGlossarySigs[idx],
          glossaryRevision: ctx.capturedGlossaryRevision,
          inferredRevision: ctx.capturedInferredRevision,
        },
      );
    }

    if (
      state.sourceRevisionByElement.get(el) !== ctx.batchRevisions[idx] ||
      liveRevision !== ctx.batchRevisions[idx]
    ) {
      return false;
    }

    const restoreChanged = state.uncachedRestoredSet.delete(el);
    if (decision.canSeedContext) {
      setRenderedSource(state, el, ctx.texts[idx], ctx.batchRevisions[idx]);
    } else {
      clearRenderedSource(state, el);
    }

    const needsRetry =
      decision.tier === 'legacy_flagged' || decision.status === 'potential_ambiguity';

    this.revisionRequeueByElement.delete(el);
    const inferredRevBeforeRender = memoryCache.getInferredRevision();
    memoryCache.setDocumentContext(ctx.capturedPageUrl, ctx.gen);
    renderer.renderTranslation(
      el,
      trimmed,
      {
        loading: false,
        streaming: false,
        isError: false,
        enableHighlights,
        provisional: false,
        acceptanceTier: decision.tier,
        qualityStatus: decision.status,
        conciseFallback: decision.conciseFallback,
        ...(resolvedEffectiveStyle ? { effectiveStyle: resolvedEffectiveStyle } : {}),
        ...(resolvedProviderFingerprint ? { providerFingerprint: resolvedProviderFingerprint } : {}),
        retryable: needsRetry,
        ...(needsRetry ? { onRetry: () => this.retryBlock(el) } : {}),
      } as RenderTranslationStateWithProvenance,
      state.mode,
    );
    const inferredRevAfterRender = memoryCache.getInferredRevision();
    if (inferredRevAfterRender > inferredRevBeforeRender) {
      ctx.ownInferredAdvances += inferredRevAfterRender - inferredRevBeforeRender;
    }
    return restoreChanged;
  }

  private renderStreamingBlock(
    ctx: BatchRunContext,
    idx: number,
    text: string,
    enableHighlights: boolean,
  ): void {
    const { state, renderer } = this.deps;
    const el = ctx.batch[idx];
    if (!el || !isEligibleReadableElement(el) || ctx.isCacheOnly) return;
    if (ctx.requeuedIndices.has(idx) || this.isContextRevisionStale(ctx, true)) return;
    const liveRevision = getElementSourceSnapshot(el, state.sessionTranslationStyle).revision;
    if (
      state.sourceRevisionByElement.get(el) !== ctx.batchRevisions[idx] ||
      liveRevision !== ctx.batchRevisions[idx]
    ) {
      return;
    }
    if (!ctx.completedIndices.has(idx) && text.trim().length > 0) {
      renderer.renderTranslation(
        el,
        text,
        { loading: false, streaming: true, isError: false, enableHighlights },
        state.mode,
      );
    }
  }

  private async runWholeBlockCacheLookup(
    ctx: BatchRunContext,
    indices: number[],
    opts: {
      acceptEmptyWhen: (origIdx: number) => boolean;
      treatEmptyAsCacheMiss: boolean;
      swallowNonFatalError: boolean;
    },
  ): Promise<void> {
    const { state, emitRestoreState } = this.deps;
    for (let start = 0; start < indices.length; start += MAX_BATCH_TEXTS) {
      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
      const subIndices = indices.slice(start, start + MAX_BATCH_TEXTS);
      const subTexts = subIndices.map((idx) => ctx.texts[idx]);
      const subLegacy = ctx.legacyTexts
        ? subIndices.map((idx) => ctx.legacyTexts![idx])
        : undefined;
      const hasSubLegacy = Boolean(subLegacy && subLegacy.some((t) => t !== undefined));
      const subOptions: BatchTranslateOptionsWithNav = {
        cacheOnly: true,
        pageUrl: ctx.capturedPageUrl,
        ...(ctx.resolvedExpectedPageUrl !== undefined
          ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
          : {}),
        translationStyle: ctx.effectiveStyle,
        ...(hasSubLegacy ? { legacyTexts: subLegacy } : {}),
        glossaryRevision: ctx.capturedGlossaryRevision,
        inferredTermSnapshot: ctx.inferredTermSnapshot,
        articleDomain: ctx.articleDomain,
        navigationGeneration: ctx.gen,
      };

      try {
        const {
          translations,
          markupFormats: subMarkupFormats,
          acceptanceTiers: subAcceptanceTiers,
          qualityStatuses: subQualityStatuses,
          effectiveStyles: subEffectiveStyles,
          providerFingerprints: subProviderFingerprints,
        } = await this.invokeProvider(
          ctx,
          subTexts,
          (...progressArgs) => {
            const [subIdx, text, done, progressMarkupFormat, progressMeta] = progressArgs;
            if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
            const origIdx = subIndices[subIdx];
            if (origIdx === undefined || !done || ctx.requeuedIndices.has(origIdx)) return;
            if (text.trim().length === 0 && !opts.acceptEmptyWhen(origIdx)) return;
            const resolvedFormat = resolveProgressMarkupFormat(
              progressArgs.length,
              progressMarkupFormat,
            );
            if (
              this.finalizeBlock(ctx, origIdx, text, resolvedFormat, {
                treatEmptyAsCacheMiss: opts.treatEmptyAsCacheMiss,
                isCacheOnlyLookup: true,
                meta: progressMeta,
              })
            ) {
              emitRestoreState();
            }
          },
          subOptions,
        );

        if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

        let subRestoreChanged = false;
        subIndices.forEach((origIdx, subIdx) => {
          if (ctx.requeuedIndices.has(origIdx)) return;
          const doneMeta = buildDoneMeta(
            subAcceptanceTiers?.[subIdx],
            subQualityStatuses?.[subIdx],
            subEffectiveStyles?.[subIdx],
            ctx.effectiveStyle,
            subProviderFingerprints?.[subIdx],
          );
          if (ctx.completedIndices.has(origIdx) && !isDemotionMeta(doneMeta)) {
            this.syncCompletedBlockProvenance(ctx, origIdx, doneMeta);
            return;
          }
          const translated = translations[subIdx] ?? '';
          if (translated.trim().length === 0 && !opts.acceptEmptyWhen(origIdx) && !isDemotionMeta(doneMeta)) {
            return;
          }
          const resolvedFormat = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
          if (
            this.finalizeBlock(ctx, origIdx, translated, resolvedFormat, {
              treatEmptyAsCacheMiss: opts.treatEmptyAsCacheMiss,
              isCacheOnlyLookup: true,
              meta: doneMeta,
              fromDone: true,
            })
          ) {
            subRestoreChanged = true;
          }
        });
        if (subRestoreChanged) {
          emitRestoreState();
        }
      } catch (lookupErr) {
        if (!opts.swallowNonFatalError || ctx.signal.aborted || ctx.gen !== state.sessionGeneration) {
          throw lookupErr;
        }
        // Non-fatal whole-block cache pre-lookup failure falls back to split live translation
      }
    }
  }

  private teardownIneligibleSource(
    ctx: BatchRunContext,
    origIdx: number,
    el: HTMLElement,
  ): void {
    const { state, renderer, emitRestoreState, onUnobserveElement, onTeardownIneligible } =
      this.deps;
    ctx.completedIndices.add(origIdx);
    this.splitRepairStateByElement.delete(el);
    const restoreChanged = onTeardownIneligible
      ? onTeardownIneligible(el)
      : teardownTrackedElement(state, renderer, el, onUnobserveElement);
    if (restoreChanged && state.restoreCacheOnly) {
      emitRestoreState();
    }
  }

  private rescheduleChangedSource(
    ctx: BatchRunContext,
    origIdx: number,
    el: HTMLElement,
    liveSnap: SourceSnapshot,
  ): void {
    const {
      state,
      memoryCache,
      renderer,
      emitRestoreState,
      onObserveElement,
      onRescheduleChanged,
    } = this.deps;
    ctx.completedIndices.add(origIdx);
    state.inFlightSet.delete(el);

    if (onRescheduleChanged) {
      onRescheduleChanged(el);
    }

    if (!ctx.isBypass) {
      const glossarySig = memoryCache.resolveGlossarySig(
        liveSnap.formattedText,
        ctx.capturedPageUrl,
        state.sessionTranslationStyle,
        ctx.articleDomain,
      );
      const cached = memoryCache.get(
        liveSnap.formattedText,
        liveSnap.legacyIdentity,
        state.sessionTranslationStyle,
        { glossarySig },
      );
      if (cached) {
        setTrackedSource(state, el, liveSnap.formattedText, liveSnap.revision);
        setRenderedSource(state, el, liveSnap.formattedText, liveSnap.revision);
        const restoreChanged = state.uncachedRestoredSet.delete(el);
        renderer.renderTranslation(
          el,
          cached.text,
          buildCachedRenderState(cached),
          state.mode,
        );
        const renderedBlock = renderer.getBlock(el);
        if (renderedBlock && renderedBlock.dataset.lrStale !== undefined) {
          delete renderedBlock.dataset.lrStale;
        }
        if (restoreChanged && state.restoreCacheOnly) {
          emitRestoreState();
        }
        return;
      }
    }

    if (isNearViewport(el, renderer.getBlock(el))) {
      setTrackedSource(state, el, liveSnap.formattedText, liveSnap.revision);
      if (ctx.isBypass) {
        state.bypassElements.add(el);
      }
      renderer.renderTranslation(
        el,
        TRANSLATING_PLACEHOLDER,
        { loading: true, streaming: false, isError: false },
        state.mode,
      );
      state.pendingSet.add(el);
      return;
    }

    renderer.removeBlockAndResetSource(el);
    clearTrackedSource(state, el);
    onObserveElement(el);
  }

  private revalidateLiveItem(
    ctx: BatchRunContext,
    origIdx: number,
  ): 'valid' | 'torn_down' | 'rescheduled' {
    if (ctx.completedIndices.has(origIdx)) return 'torn_down';
    const el = ctx.batch[origIdx];
    if (!el) {
      ctx.completedIndices.add(origIdx);
      return 'torn_down';
    }
    if (!el.isConnected || !isEligibleReadableElement(el)) {
      this.teardownIneligibleSource(ctx, origIdx, el);
      return 'torn_down';
    }
    const liveSnap = getElementSourceSnapshot(el, this.deps.state.sessionTranslationStyle);
    if (!liveSnap.formattedText || !isTranslatableElementText(el, liveSnap.formattedText)) {
      this.teardownIneligibleSource(ctx, origIdx, el);
      return 'torn_down';
    }
    if (liveSnap.revision !== ctx.batchRevisions[origIdx]) {
      this.rescheduleChangedSource(ctx, origIdx, el, liveSnap);
      return 'rescheduled';
    }
    return 'valid';
  }

  private buildLiveContextBefore(
    survivingElements: HTMLElement[],
    survivingTexts: string[],
  ): string | undefined {
    const { state, memoryCache, renderer, emitRestoreState, onUnobserveElement, onTeardownIneligible } =
      this.deps;
    if (survivingElements.length === 0) return undefined;

    const teardownFn =
      onTeardownIneligible ??
      ((el: HTMLElement) => teardownTrackedElement(state, renderer, el, onUnobserveElement));

    syncImmediatePrecedingBlockFreshness(
      survivingElements,
      state,
      renderer,
      emitRestoreState,
      teardownFn,
    );

    let contextBefore = buildPrecedingDomContext(
      survivingElements,
      state.orderedReadableBlocks,
      survivingTexts,
      renderer.getRenderedBlocks(),
      memoryCache.getGlossary(),
      state.renderedSourceTextByElement,
    );
    if (
      contextBefore === undefined &&
      document.body &&
      !survivingElements.some((el) => state.orderedReadableBlocks.includes(el))
    ) {
      state.orderedReadableBlocks = collectReadableBlocks(document.body);
      syncImmediatePrecedingBlockFreshness(
        survivingElements,
        state,
        renderer,
        emitRestoreState,
        teardownFn,
      );
      contextBefore = buildPrecedingDomContext(
        survivingElements,
        state.orderedReadableBlocks,
        survivingTexts,
        renderer.getRenderedBlocks(),
        memoryCache.getGlossary(),
        state.renderedSourceTextByElement,
      );
    }
    return contextBefore;
  }

  private buildLiveCallOptions(
    ctx: BatchRunContext,
    contextBefore: string | undefined,
    legacyTexts: Array<string | undefined> | undefined,
  ): BatchTranslateOptionsWithNav {
    const hasLegacy = Boolean(legacyTexts && legacyTexts.some((t) => t !== undefined));
    return {
      ...(ctx.isBypass ? { bypassCache: true } : {}),
      pageUrl: ctx.capturedPageUrl,
      ...(ctx.resolvedExpectedPageUrl !== undefined
        ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
        : {}),
      ...(contextBefore ? { contextBefore } : {}),
      translationStyle: ctx.effectiveStyle,
      ...(hasLegacy ? { legacyTexts } : {}),
      ...(ctx.forcedIntent?.expectedProviderFingerprint !== undefined
        ? { expectedProviderFingerprint: ctx.forcedIntent.expectedProviderFingerprint }
        : {}),
      ...(ctx.forcedIntent?.expectedProfileGeneration !== undefined
        ? { expectedProfileGeneration: ctx.forcedIntent.expectedProfileGeneration }
        : {}),
      glossaryRevision: ctx.capturedGlossaryRevision,
      inferredTermSnapshot: ctx.inferredTermSnapshot,
      articleDomain: ctx.articleDomain,
      navigationGeneration: ctx.gen,
    };
  }

  private async runDirectBatch(ctx: BatchRunContext): Promise<void> {
    const { state, emitRestoreState } = this.deps;

    let survivingIndices: number[];
    let callTexts: string[];
    let callOptions: BatchTranslateOptionsWithNav;

    if (ctx.isCacheOnly) {
      survivingIndices = ctx.batch.map((_el, idx) => idx);
      callTexts = ctx.texts;
      callOptions = ctx.requestOptions;
    } else {
      survivingIndices = [];
      callTexts = [];
      const survivingElements: HTMLElement[] = [];
      const survivingLegacyTexts: Array<string | undefined> = [];
      for (let idx = 0; idx < ctx.batch.length; idx += 1) {
        if (this.revalidateLiveItem(ctx, idx) !== 'valid') continue;
        survivingIndices.push(idx);
        callTexts.push(ctx.texts[idx]);
        survivingElements.push(ctx.batch[idx]);
        survivingLegacyTexts.push(ctx.legacyTexts?.[idx]);
      }
      if (survivingIndices.length === 0) {
        return;
      }
      if (this.isContextRevisionStale(ctx, false)) {
        let staleRestoreChanged = false;
        for (const idx of survivingIndices) {
          const el = ctx.batch[idx];
          if (el && this.requeueElementForRevisionAdvance(ctx, idx, el)) {
            staleRestoreChanged = true;
          }
        }
        if (staleRestoreChanged) {
          emitRestoreState();
        }
        return;
      }
      const freshContextBefore = this.buildLiveContextBefore(survivingElements, callTexts);
      callOptions = this.buildLiveCallOptions(
        ctx,
        freshContextBefore,
        ctx.legacyTexts ? survivingLegacyTexts : undefined,
      );
    }

    const {
      translations,
      markupFormats: batchMarkupFormats,
      acceptanceTiers: batchAcceptanceTiers,
      qualityStatuses: batchQualityStatuses,
      effectiveStyles: batchEffectiveStyles,
      providerFingerprints: batchProviderFingerprints,
    } = await this.invokeProvider(
      ctx,
      callTexts,
      (...progressArgs: Parameters<BatchProgressCallback>) => {
        const [subIdx, text, done, progressMarkupFormat, progressMeta] = progressArgs;
        const origIdx = survivingIndices[subIdx];
        if (origIdx === undefined || !this.isSessionActive(ctx.gen, ctx.signal) || !ctx.batch[origIdx]) {
          return;
        }

        const resolvedFormat = resolveProgressMarkupFormat(
          progressArgs.length,
          progressMarkupFormat,
        );
        if (done) {
          if (
            this.finalizeBlock(ctx, origIdx, text, resolvedFormat, {
              meta: progressMeta,
              isCacheOnlyLookup: ctx.isCacheOnly,
            })
          ) {
            emitRestoreState();
          }
          return;
        }
        this.renderStreamingBlock(ctx, origIdx, text, resolvedFormat === 'v1-hl');
      },
      callOptions,
    );

    if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

    let restoreStateChanged = false;
    survivingIndices.forEach((origIdx, subIdx) => {
      const doneMeta = buildDoneMeta(
        batchAcceptanceTiers?.[subIdx],
        batchQualityStatuses?.[subIdx],
        batchEffectiveStyles?.[subIdx],
        ctx.effectiveStyle,
        batchProviderFingerprints?.[subIdx],
      );
      if (ctx.requeuedIndices.has(origIdx)) {
        return;
      }
      if (ctx.completedIndices.has(origIdx) && !isDemotionMeta(doneMeta)) {
        this.syncCompletedBlockProvenance(ctx, origIdx, doneMeta);
        return;
      }
      const resolvedFormat = resolveArrayMarkupFormat(batchMarkupFormats, subIdx);
      if (
        this.finalizeBlock(ctx, origIdx, translations[subIdx] ?? '', resolvedFormat, {
          meta: doneMeta,
          isCacheOnlyLookup: ctx.isCacheOnly,
          fromDone: true,
        })
      ) {
        restoreStateChanged = true;
      }
      const el = ctx.batch[origIdx];
      if (el && !ctx.requeuedIndices.has(origIdx)) {
        state.inFlightSet.delete(el);
      }
    });
    if (restoreStateChanged) {
      emitRestoreState();
    }
  }

  private finalizeCacheSplitState(ctx: BatchRunContext, splitState: SplitBlockState): boolean {
    if (ctx.completedIndices.has(splitState.origIdx) || splitState.doneCount < splitState.chunks.length) {
      return false;
    }
    const allNonEmpty =
      splitState.results.length === splitState.chunks.length &&
      splitState.results.every((part) => Boolean(part && part.trim().length > 0));
    if (!allNonEmpty) {
      return this.finalizeBlock(ctx, splitState.origIdx, '', undefined, {
        cacheable: false,
        treatEmptyAsCacheMiss: true,
        isCacheOnlyLookup: true,
      });
    }

    const chunkDecisions = splitState.chunks.map((chunkSource, i) =>
      resolveAcceptanceDecision({
        sourceText: chunkSource,
        trimmedText: splitState.results[i].trim(),
        resolvedFormat: splitState.formats[i],
        effectiveStyle: ctx.effectiveStyle,
        isCacheOnlyLookup: true,
        meta: splitState.metas[i],
      }),
    );

    if (chunkDecisions.some((d) => d.tier === 'failed')) {
      return this.finalizeBlock(ctx, splitState.origIdx, '', undefined, {
        cacheable: false,
        treatEmptyAsCacheMiss: true,
        isCacheOnlyLookup: true,
      });
    }

    const splitProvenance = resolveAggregateProvenance(splitState.metas);
    let aggregateMeta: BatchProgressEventMeta;
    if (chunkDecisions.some((d) => d.provisional)) {
      aggregateMeta = {
        provisional: true,
        acceptanceTier: 'provisional',
        qualityStatus: 'potential_ambiguity',
        ...splitProvenance,
      };
    } else if (chunkDecisions.some((d) => d.tier === 'legacy_flagged')) {
      aggregateMeta = {
        acceptanceTier: 'legacy_flagged',
        qualityStatus: 'potential_ambiguity',
        ...splitProvenance,
      };
    } else if (chunkDecisions.some((d) => d.tier === 'legacy_revalidated_ok')) {
      aggregateMeta = {
        acceptanceTier: 'legacy_revalidated_ok',
        qualityStatus: chunkDecisions.some((d) => d.status === 'potential_ambiguity')
          ? 'potential_ambiguity'
          : 'semantic_unverified',
        ...splitProvenance,
      };
    } else {
      aggregateMeta = {
        acceptanceTier: 'accepted',
        qualityStatus: chunkDecisions.some((d) => d.status === 'potential_ambiguity')
          ? 'potential_ambiguity'
          : 'semantic_unverified',
        ...splitProvenance,
      };
    }

    const assembled = splitState.results.map((part) => part.trim()).join('\n');
    const allV1Hl =
      splitState.formats.length === splitState.chunks.length &&
      splitState.formats.every((fmt) => fmt === 'v1-hl');
    return this.finalizeBlock(ctx, splitState.origIdx, assembled, allV1Hl ? 'v1-hl' : undefined, {
      cacheable: true,
      treatEmptyAsCacheMiss: true,
      isCacheOnlyLookup: true,
      meta: aggregateMeta,
      fromDone: true,
    });
  }

  private async runStructuredCacheLookup(
    ctx: BatchRunContext,
    splitTarget: number,
  ): Promise<void> {
    const { emitRestoreState } = this.deps;
    const wholeLookupIndices: number[] = [];
    for (let i = 0; i < ctx.batch.length; i += 1) {
      if (ctx.texts[i].length <= MAX_CACHE_LOOKUP_ITEM_CHARS) {
        wholeLookupIndices.push(i);
      }
    }

    await this.runWholeBlockCacheLookup(ctx, wholeLookupIndices, {
      acceptEmptyWhen: (origIdx) => ctx.texts[origIdx].length <= splitTarget,
      treatEmptyAsCacheMiss: true,
      swallowNonFatalError: false,
    });
    if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

    const cacheSplitStates = new Map<number, SplitBlockState>();
    const chunkWorkItems: WorkChunkItem[] = [];
    let emptySplitRestoreChanged = false;

    for (let origIdx = 0; origIdx < ctx.batch.length; origIdx += 1) {
      if (ctx.completedIndices.has(origIdx)) continue;
      const chunks = splitLongBlockText(ctx.texts[origIdx], splitTarget);
      if (chunks.length === 0) {
        if (this.finalizeBlock(ctx, origIdx, '', undefined, { treatEmptyAsCacheMiss: true })) {
          emptySplitRestoreChanged = true;
        }
        continue;
      }
      cacheSplitStates.set(origIdx, createSplitBlockState(origIdx, chunks, true));
      chunks.forEach((chunk, chunkIdx) => {
        chunkWorkItems.push({ origIdx, chunkIdx, text: chunk });
      });
    }
    if (emptySplitRestoreChanged) {
      emitRestoreState();
    }

    const chunkSubBatches = packBoundedSubBatches(chunkWorkItems);
    for (const subBatch of chunkSubBatches) {
      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
      const subTexts = subBatch.map((w) => w.text);
      const subOptions: BatchTranslateOptionsWithNav = {
        cacheOnly: true,
        pageUrl: ctx.capturedPageUrl,
        ...(ctx.resolvedExpectedPageUrl !== undefined
          ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
          : {}),
        translationStyle: ctx.effectiveStyle,
        glossaryRevision: ctx.capturedGlossaryRevision,
        inferredTermSnapshot: ctx.inferredTermSnapshot,
        articleDomain: ctx.articleDomain,
        navigationGeneration: ctx.gen,
      };

      const {
        translations,
        markupFormats: subMarkupFormats,
        acceptanceTiers: subAcceptanceTiers,
        qualityStatuses: subQualityStatuses,
        effectiveStyles: subEffectiveStyles,
        providerFingerprints: subProviderFingerprints,
      } = await this.invokeProvider(
        ctx,
        subTexts,
        (...progressArgs) => {
          const [subIdx, text, done, progressMarkupFormat, progressMeta] = progressArgs;
          if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
          const item = subBatch[subIdx];
          if (!item || !done || ctx.requeuedIndices.has(item.origIdx)) return;
          const splitState = cacheSplitStates.get(item.origIdx);
          if (!splitState || splitState.done[item.chunkIdx]) return;
          splitState.results[item.chunkIdx] = text.trim();
          splitState.formats[item.chunkIdx] = resolveProgressMarkupFormat(
            progressArgs.length,
            progressMarkupFormat,
          );
          splitState.metas[item.chunkIdx] = progressMeta;
          splitState.done[item.chunkIdx] = true;
          splitState.doneCount += 1;
          if (this.finalizeCacheSplitState(ctx, splitState)) {
            emitRestoreState();
          }
        },
        subOptions,
      );

      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

      const touchedStates = new Set<SplitBlockState>();
      let subRestoreChanged = false;
      subBatch.forEach((item, subIdx) => {
        const splitState = cacheSplitStates.get(item.origIdx);
        if (!splitState || ctx.requeuedIndices.has(item.origIdx)) return;
        const doneMeta = buildDoneMeta(
          subAcceptanceTiers?.[subIdx],
          subQualityStatuses?.[subIdx],
          subEffectiveStyles?.[subIdx],
          ctx.effectiveStyle,
          subProviderFingerprints?.[subIdx],
        );
        if (splitState.done[item.chunkIdx] && !isDemotionMeta(doneMeta)) return;
        splitState.results[item.chunkIdx] = (translations[subIdx] ?? '').trim();
        splitState.formats[item.chunkIdx] = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
        splitState.metas[item.chunkIdx] = doneMeta;
        if (!splitState.done[item.chunkIdx]) {
          splitState.done[item.chunkIdx] = true;
          splitState.doneCount += 1;
        }
        touchedStates.add(splitState);
      });
      for (const splitState of touchedStates) {
        if (this.finalizeCacheSplitState(ctx, splitState)) {
          subRestoreChanged = true;
        }
      }
      if (subRestoreChanged) {
        emitRestoreState();
      }
    }
  }

  private saveSplitRepairState(ctx: BatchRunContext, blockState: SplitBlockState): void {
    const { state } = this.deps;
    const el = ctx.batch[blockState.origIdx];
    if (!el || !blockState.isSplit) return;
    if (state.sourceRevisionByElement.get(el) !== ctx.batchRevisions[blockState.origIdx]) return;
    const hasAccepted = blockState.accepted.some(Boolean);
    const hasUnaccepted = blockState.accepted.some((ok) => !ok);
    if (!hasAccepted || !hasUnaccepted) {
      this.splitRepairStateByElement.delete(el);
      return;
    }
    this.splitRepairStateByElement.set(el, {
      revision: ctx.batchRevisions[blockState.origIdx],
      chunks: [...blockState.chunks],
      acceptedResults: blockState.chunks.map((_, i) =>
        blockState.accepted[i] ? blockState.results[i].trim() : null,
      ),
      acceptedFormats: blockState.chunks.map((_, i) =>
        blockState.accepted[i] ? blockState.formats[i] : undefined,
      ),
    });
  }

  private applyLiveSplitBlockState(
    ctx: BatchRunContext,
    blockState: SplitBlockState,
    allowDemotion = false,
  ): boolean {
    if (
      ctx.requeuedIndices.has(blockState.origIdx) ||
      (ctx.completedIndices.has(blockState.origIdx) && !allowDemotion)
    ) {
      return false;
    }
    const assembled = blockState.results
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join('\n');
    const populatedFormats = blockState.formats.filter(
      (_fmt, i) => blockState.done[i] || blockState.results[i].trim().length > 0,
    );
    const enableHighlights =
      populatedFormats.length > 0 && populatedFormats.every((fmt) => fmt === 'v1-hl');

    if (blockState.doneCount >= blockState.chunks.length) {
      if (allowDemotion) {
        ctx.completedIndices.delete(blockState.origIdx);
        if (ctx.batchCacheGen === this.deps.memoryCache.getGeneration()) {
          this.deps.memoryCache.delete(
            ctx.texts[blockState.origIdx],
            ctx.legacyIdentities[blockState.origIdx],
            this.deps.state.sessionTranslationStyle,
            { glossarySig: ctx.itemGlossarySigs[blockState.origIdx] },
          );
        }
      }
      const splitEl = ctx.batch[blockState.origIdx];
      if (splitEl && this.isContextRevisionStale(ctx, true)) {
        this.splitRepairStateByElement.delete(splitEl);
        return this.requeueElementForRevisionAdvance(ctx, blockState.origIdx, splitEl);
      }
      const allAccepted =
        blockState.results.length === blockState.chunks.length &&
        blockState.chunks.every(
          (_, i) => blockState.accepted[i] && blockState.results[i].trim().length > 0,
        );
      const splitProvenance = resolveAggregateProvenance(blockState.metas);
      if (!allAccepted) {
        this.saveSplitRepairState(ctx, blockState);
        const hasHardFailure = blockState.chunks.some(
          (_, i) =>
            !blockState.accepted[i] &&
            (blockState.results[i].trim().length === 0 ||
              blockState.metas[i]?.acceptanceTier === 'failed'),
        );
        if (hasHardFailure) {
          ctx.hadError = true;
          return this.finalizeBlock(ctx, blockState.origIdx, '', undefined, {
            cacheable: false,
            treatEmptyAsCacheMiss: false,
          });
        }
        return this.finalizeBlock(
          ctx,
          blockState.origIdx,
          assembled,
          enableHighlights ? 'v1-hl' : undefined,
          {
            cacheable: false,
            treatEmptyAsCacheMiss: false,
            meta: {
              provisional: true,
              acceptanceTier: 'provisional',
              qualityStatus: 'potential_ambiguity',
              ...splitProvenance,
            },
            fromDone: true,
          },
        );
      }

      const el = ctx.batch[blockState.origIdx];
      if (el) {
        this.splitRepairStateByElement.delete(el);
      }
      const anyConciseFallback = blockState.metas.some((m) =>
        Boolean(
          m?.conciseFallback ||
            (m?.effectiveStyle === 'standard' && ctx.effectiveStyle === 'concise'),
        ),
      );
      return this.finalizeBlock(
        ctx,
        blockState.origIdx,
        assembled,
        enableHighlights ? 'v1-hl' : undefined,
        {
          cacheable: true,
          treatEmptyAsCacheMiss: false,
          meta: {
            acceptanceTier: 'accepted',
            qualityStatus: 'semantic_unverified',
            ...splitProvenance,
            ...(anyConciseFallback ? { conciseFallback: true } : {}),
          },
          fromDone: true,
        },
      );
    }

    if (assembled.length > 0) {
      this.renderStreamingBlock(ctx, blockState.origIdx, assembled, enableHighlights);
    }
    return false;
  }

  private async executeLiveChunkSubBatches(
    ctx: BatchRunContext,
    blockStates: Map<number, SplitBlockState>,
    workItems: WorkChunkItem[],
    initialDidReschedule = false,
  ): Promise<void> {
    const { state, config, emitRestoreState, onDrainQueue } = this.deps;
    let didRescheduleAfterAwait = initialDidReschedule;
    const subBatches = packBoundedSubBatches(workItems);

    const persistPartialSplitRepairStates = (): void => {
      if (this.isContextRevisionStale(ctx, true)) return;
      for (const blockState of blockStates.values()) {
        if (
          blockState.isSplit &&
          !ctx.completedIndices.has(blockState.origIdx) &&
          !ctx.requeuedIndices.has(blockState.origIdx)
        ) {
          this.saveSplitRepairState(ctx, blockState);
        }
      }
    };

    for (let subBatchIdx = 0; subBatchIdx < subBatches.length; subBatchIdx += 1) {
      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
      const subBatch = subBatches[subBatchIdx];
      const verdictByOrigIdx = new Map<number, boolean>();
      const survivingSubBatch: WorkChunkItem[] = [];
      const survivingElements: HTMLElement[] = [];
      const seenElements = new Set<number>();

      for (const item of subBatch) {
        let valid = verdictByOrigIdx.get(item.origIdx);
        if (valid === undefined) {
          const verdict = this.revalidateLiveItem(ctx, item.origIdx);
          valid = verdict === 'valid';
          if (verdict === 'rescheduled') {
            didRescheduleAfterAwait = true;
          }
          if (!valid) {
            blockStates.delete(item.origIdx);
            const invalidEl = ctx.batch[item.origIdx];
            if (invalidEl) {
              this.splitRepairStateByElement.delete(invalidEl);
            }
          }
          verdictByOrigIdx.set(item.origIdx, valid);
        }
        if (valid) {
          survivingSubBatch.push(item);
          if (!seenElements.has(item.origIdx)) {
            seenElements.add(item.origIdx);
            survivingElements.push(ctx.batch[item.origIdx]);
          }
        }
      }

      if (survivingSubBatch.length === 0) {
        continue;
      }

      if (
        didRescheduleAfterAwait &&
        state.pendingSet.size > 0 &&
        state.activeBatches < config.maxConcurrent
      ) {
        didRescheduleAfterAwait = false;
        onDrainQueue();
        if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
      }

      if (this.isContextRevisionStale(ctx, false)) {
        let staleRestoreChanged = false;
        const staleOrigIndices = new Set<number>();
        for (let remIdx = subBatchIdx; remIdx < subBatches.length; remIdx += 1) {
          for (const remItem of subBatches[remIdx]) {
            staleOrigIndices.add(remItem.origIdx);
          }
        }
        for (const origIdx of staleOrigIndices) {
          if (ctx.requeuedIndices.has(origIdx) || ctx.completedIndices.has(origIdx)) continue;
          const staleEl = ctx.batch[origIdx];
          if (staleEl) {
            this.splitRepairStateByElement.delete(staleEl);
            if (this.requeueElementForRevisionAdvance(ctx, origIdx, staleEl)) {
              staleRestoreChanged = true;
            }
          }
        }
        if (staleRestoreChanged) {
          emitRestoreState();
        }
        return;
      }

      const subTexts = survivingSubBatch.map((w) => w.text);
      const subLegacyTexts = survivingSubBatch.map((w) => w.legacyText);
      const freshContextBefore = this.buildLiveContextBefore(survivingElements, subTexts);
      const subOptions = this.buildLiveCallOptions(ctx, freshContextBefore, subLegacyTexts);

      let providerResult: Awaited<ReturnType<BatchExecutor['invokeProvider']>>;
      try {
        providerResult = await this.invokeProvider(
          ctx,
          subTexts,
          (...progressArgs) => {
            const [subIdx, text, done, progressMarkupFormat, progressMeta] = progressArgs;
            if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
            const item = survivingSubBatch[subIdx];
            if (!item) return;
            const blockState = blockStates.get(item.origIdx);
            if (!blockState || ctx.requeuedIndices.has(item.origIdx)) return;

            const resolvedFormat = resolveProgressMarkupFormat(
              progressArgs.length,
              progressMarkupFormat,
            );

            if (!blockState.isSplit) {
              if (done) {
                const isProvisional = Boolean(
                  progressMeta?.provisional || progressMeta?.acceptanceTier === 'provisional',
                );
                blockState.results[0] = text.trim();
                blockState.formats[0] = resolvedFormat;
                blockState.metas[0] = progressMeta;
                if (!isProvisional && !blockState.done[0]) {
                  blockState.done[0] = true;
                  blockState.doneCount = 1;
                }
                if (
                  this.finalizeBlock(ctx, item.origIdx, text, resolvedFormat, {
                    meta: progressMeta,
                  })
                ) {
                  emitRestoreState();
                }
              } else {
                this.renderStreamingBlock(ctx, item.origIdx, text, resolvedFormat === 'v1-hl');
              }
              return;
            }

            if (!done) {
              blockState.results[item.chunkIdx] = text;
              blockState.formats[item.chunkIdx] = resolvedFormat;
              if (this.applyLiveSplitBlockState(ctx, blockState)) {
                emitRestoreState();
              }
              return;
            }

            const isProvisional = Boolean(
              progressMeta?.provisional || progressMeta?.acceptanceTier === 'provisional',
            );
            const trimmed = text.trim();
            blockState.results[item.chunkIdx] = trimmed;
            blockState.formats[item.chunkIdx] = resolvedFormat;
            blockState.metas[item.chunkIdx] = progressMeta;
            if (!isProvisional) {
              const chunkDecision =
                trimmed.length > 0
                  ? resolveAcceptanceDecision({
                      sourceText: blockState.chunks[item.chunkIdx],
                      trimmedText: trimmed,
                      resolvedFormat,
                      effectiveStyle: ctx.effectiveStyle,
                      isCacheOnlyLookup: false,
                      meta: progressMeta,
                    })
                  : null;
              blockState.accepted[item.chunkIdx] = Boolean(
                chunkDecision && chunkDecision.tier === 'accepted',
              );
              if (!blockState.done[item.chunkIdx]) {
                blockState.done[item.chunkIdx] = true;
                blockState.doneCount += 1;
              }
            } else {
              blockState.accepted[item.chunkIdx] = false;
            }
            if (this.applyLiveSplitBlockState(ctx, blockState, isDemotionMeta(progressMeta))) {
              emitRestoreState();
            }
          },
          subOptions,
        );
      } catch (err) {
        persistPartialSplitRepairStates();
        throw err;
      }

      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

      const {
        translations,
        markupFormats: subMarkupFormats,
        acceptanceTiers: subAcceptanceTiers,
        qualityStatuses: subQualityStatuses,
        effectiveStyles: subEffectiveStyles,
        providerFingerprints: subProviderFingerprints,
      } = providerResult;

      const touchedSplitStates = new Set<SplitBlockState>();
      const demotedSplitStates = new Set<SplitBlockState>();
      let subRestoreChanged = false;

      survivingSubBatch.forEach((item, subIdx) => {
        const blockState = blockStates.get(item.origIdx);
        const doneMeta = buildDoneMeta(
          subAcceptanceTiers?.[subIdx],
          subQualityStatuses?.[subIdx],
          subEffectiveStyles?.[subIdx],
          ctx.effectiveStyle,
          subProviderFingerprints?.[subIdx],
        );
        const demoteDone = isDemotionMeta(doneMeta);
        if (!blockState || ctx.requeuedIndices.has(item.origIdx)) return;
        if (blockState.done[item.chunkIdx] && !demoteDone) {
          if (blockState.isSplit) {
            const prevMeta = blockState.metas[item.chunkIdx];
            if (doneMeta && (doneMeta.effectiveStyle || doneMeta.providerFingerprint)) {
              blockState.metas[item.chunkIdx] = {
                ...(prevMeta ?? {}),
                ...(doneMeta.effectiveStyle ? { effectiveStyle: doneMeta.effectiveStyle } : {}),
                ...(doneMeta.providerFingerprint
                  ? { providerFingerprint: doneMeta.providerFingerprint }
                  : {}),
              };
            }
            if (blockState.doneCount >= blockState.chunks.length) {
              this.syncCompletedBlockProvenance(
                ctx,
                item.origIdx,
                resolveAggregateProvenance(blockState.metas),
              );
            }
          } else {
            this.syncCompletedBlockProvenance(ctx, item.origIdx, doneMeta);
          }
          return;
        }
        const resolvedFormat = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
        const translated = (translations[subIdx] ?? '').trim();
        blockState.results[item.chunkIdx] = translated;
        blockState.formats[item.chunkIdx] = resolvedFormat;
        blockState.metas[item.chunkIdx] = doneMeta;
        if (!blockState.done[item.chunkIdx]) {
          blockState.done[item.chunkIdx] = true;
          blockState.doneCount += 1;
        }

        if (!blockState.isSplit) {
          if (
            this.finalizeBlock(ctx, item.origIdx, translated, resolvedFormat, {
              meta: doneMeta,
              fromDone: true,
            })
          ) {
            subRestoreChanged = true;
          }
          const el = ctx.batch[item.origIdx];
          if (el && !ctx.requeuedIndices.has(item.origIdx)) {
            state.inFlightSet.delete(el);
          }
        } else {
          const chunkDecision =
            translated.length > 0
              ? resolveAcceptanceDecision({
                  sourceText: blockState.chunks[item.chunkIdx],
                  trimmedText: translated,
                  resolvedFormat,
                  effectiveStyle: ctx.effectiveStyle,
                  isCacheOnlyLookup: false,
                  meta: doneMeta,
                })
              : null;
          blockState.accepted[item.chunkIdx] = Boolean(
            chunkDecision && chunkDecision.tier === 'accepted',
          );
          if (demoteDone) {
            demotedSplitStates.add(blockState);
          }
          touchedSplitStates.add(blockState);
        }
      });

      for (const blockState of touchedSplitStates) {
        if (
          this.applyLiveSplitBlockState(
            ctx,
            blockState,
            demotedSplitStates.has(blockState),
          )
        ) {
          subRestoreChanged = true;
        }
      }
      if (subRestoreChanged) {
        emitRestoreState();
      }
    }
  }

  private async runLiveSplitBatch(ctx: BatchRunContext): Promise<void> {
    if (!ctx.isBypass) {
      const longCacheIndices: number[] = [];
      for (let i = 0; i < ctx.batch.length; i += 1) {
        if (
          ctx.texts[i].length > LONG_BLOCK_SPLIT_TARGET &&
          ctx.texts[i].length <= MAX_CACHE_LOOKUP_ITEM_CHARS
        ) {
          longCacheIndices.push(i);
        }
      }
      await this.runWholeBlockCacheLookup(ctx, longCacheIndices, {
        acceptEmptyWhen: () => false,
        treatEmptyAsCacheMiss: false,
        swallowNonFatalError: true,
      });
      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
    }

    const blockStates = new Map<number, SplitBlockState>();
    const workItems: WorkChunkItem[] = [];

    let didRescheduleAfterAwait = false;
    for (let origIdx = 0; origIdx < ctx.batch.length; origIdx += 1) {
      if (ctx.completedIndices.has(origIdx)) continue;
      const verdict = this.revalidateLiveItem(ctx, origIdx);
      if (verdict !== 'valid') {
        if (verdict === 'rescheduled') {
          didRescheduleAfterAwait = true;
        }
        continue;
      }
      const src = ctx.texts[origIdx];
      if (src.length <= LONG_BLOCK_SPLIT_TARGET && src.length <= MAX_BATCH_ITEM_CHARS) {
        blockStates.set(origIdx, createSplitBlockState(origIdx, [src], false));
        workItems.push({
          origIdx,
          chunkIdx: 0,
          text: src,
          legacyText: ctx.legacyTexts?.[origIdx],
        });
      } else {
        const chunks = splitLongBlockText(
          src,
          Math.min(LONG_BLOCK_SPLIT_TARGET, MAX_BATCH_ITEM_CHARS),
        );
        if (chunks.length === 0) {
          this.finalizeBlock(ctx, origIdx, '', undefined, { treatEmptyAsCacheMiss: false });
          continue;
        }
        blockStates.set(origIdx, createSplitBlockState(origIdx, chunks, true));
        chunks.forEach((chunk, chunkIdx) => {
          workItems.push({ origIdx, chunkIdx, text: chunk });
        });
      }
    }

    await this.executeLiveChunkSubBatches(ctx, blockStates, workItems, didRescheduleAfterAwait);
  }

  private async runSplitFragmentRepair(
    el: HTMLElement,
    liveSnap: SourceSnapshot,
    repairState: SplitRepairState,
  ): Promise<void> {
    const ctx = this.createBatchRunContext(
      [el],
      [liveSnap.formattedText],
      [liveSnap.legacyIdentity],
      [liveSnap.revision],
      { bypassCache: true },
    );

    const blockState: SplitBlockState = {
      origIdx: 0,
      chunks: [...repairState.chunks],
      results: repairState.chunks.map((_, i) => repairState.acceptedResults[i] ?? ''),
      done: repairState.acceptedResults.map((r) => r !== null),
      formats: [...repairState.acceptedFormats],
      metas: repairState.acceptedResults.map((r) =>
        r !== null ? ({ acceptanceTier: 'accepted' } satisfies BatchProgressEventMeta) : undefined,
      ),
      accepted: repairState.acceptedResults.map((r) => r !== null),
      doneCount: repairState.acceptedResults.filter((r) => r !== null).length,
      isSplit: true,
    };

    const workItems: WorkChunkItem[] = [];
    for (let chunkIdx = 0; chunkIdx < repairState.chunks.length; chunkIdx += 1) {
      if (repairState.acceptedResults[chunkIdx] === null) {
        workItems.push({ origIdx: 0, chunkIdx, text: repairState.chunks[chunkIdx] });
      }
    }

    await this.runManagedBatchContext(ctx, async () => {
      await this.executeLiveChunkSubBatches(ctx, new Map([[0, blockState]]), workItems);
    });
  }

  retryBlock(el: HTMLElement): void {
    const { state, config, memoryCache, renderer } = this.deps;
    if (!this.isEnabled() || !state.controller || !el.isConnected) return;
    this.revisionRequeueByElement.delete(el);

    if (!isEligibleReadableElement(el)) {
      const restoreChanged = this.deps.onTeardownIneligible
        ? this.deps.onTeardownIneligible(el)
        : teardownTrackedElement(state, renderer, el, this.deps.onUnobserveElement);
      this.splitRepairStateByElement.delete(el);
      if (restoreChanged && state.restoreCacheOnly) {
        this.deps.emitRestoreState();
      }
      return;
    }

    const liveUrl = normalizePageUrl(config.getPageUrl());
    if (state.sessionPageUrl && liveUrl && liveUrl !== state.sessionPageUrl) {
      this.deps.onNavigationMismatch();
      return;
    }

    if (state.inFlightSet.has(el)) return;

    const liveSnap = getElementSourceSnapshot(el, state.sessionTranslationStyle);
    if (!liveSnap.formattedText || !isTranslatableElementText(el, liveSnap.formattedText)) {
      const restoreChanged = this.deps.onTeardownIneligible
        ? this.deps.onTeardownIneligible(el)
        : teardownTrackedElement(state, renderer, el, this.deps.onUnobserveElement);
      this.splitRepairStateByElement.delete(el);
      if (restoreChanged && state.restoreCacheOnly) {
        this.deps.emitRestoreState();
      }
      return;
    }

    this.deps.onRescheduleChanged?.(el);
    state.pendingSet.delete(el);
    setTrackedSource(state, el, liveSnap.formattedText, liveSnap.revision);
    const retryPageUrl = state.sessionPageUrl || liveUrl;
    const retryDomain = resolveBatchArticleDomain(state.orderedReadableBlocks, [
      liveSnap.formattedText,
    ]);
    const retryGlossarySig = memoryCache.resolveGlossarySig(
      liveSnap.formattedText,
      retryPageUrl,
      state.sessionTranslationStyle,
      retryDomain,
    );
    memoryCache.delete(
      liveSnap.formattedText,
      liveSnap.legacyIdentity,
      state.sessionTranslationStyle,
      { glossarySig: retryGlossarySig },
    );

    const repairState = this.splitRepairStateByElement.get(el);
    if (
      repairState &&
      repairState.revision === liveSnap.revision &&
      repairState.acceptedResults.some((r) => r !== null) &&
      repairState.acceptedResults.some((r) => r === null)
    ) {
      state.inFlightSet.add(el);
      renderer.renderTranslation(
        el,
        TRANSLATING_PLACEHOLDER,
        { loading: true, streaming: false, isError: false },
        state.mode,
      );
      void this.runSplitFragmentRepair(el, liveSnap, repairState);
      return;
    }

    this.splitRepairStateByElement.delete(el);
    renderer.renderTranslation(
      el,
      TRANSLATING_PLACEHOLDER,
      { loading: true, streaming: false, isError: false },
      state.mode,
    );

    if (state.restoreCacheOnly || state.activeBatches < config.maxConcurrent) {
      state.bypassElements.delete(el);
      state.inFlightSet.add(el);
      void this.runBatch([el], { bypassCache: true });
      return;
    }

    state.bypassElements.add(el);
    state.pendingSet.add(el);
    this.deps.onDrainQueue();
  }

  private recheckAfterBatch(ctx: BatchRunContext): void {
    const { state, memoryCache, renderer, emitRestoreState, onObserveElement, onUnobserveElement } =
      this.deps;
    let cacheOnlyStateChanged = false;

    for (let i = 0; i < ctx.batch.length; i += 1) {
      const el = ctx.batch[i];
      if (state.inFlightSet.has(el) || state.pendingSet.has(el)) continue;
      if (!isEligibleReadableElement(el)) {
        this.splitRepairStateByElement.delete(el);
        renderer.removeBlockAndResetSource(el);
        clearTrackedSource(state, el);
        onUnobserveElement(el);
        if (state.uncachedRestoredSet.delete(el)) {
          cacheOnlyStateChanged = true;
        }
        continue;
      }

      const {
        formattedText: latestText,
        legacyIdentity: latestLegacy,
        revision: latestRevision,
      } = getElementSourceSnapshot(el, state.sessionTranslationStyle);
      if (!latestText || !isTranslatableElementText(el, latestText)) {
        // Remove stuck loading placeholder and clear tracking + observedSet so identical text can recover (A -> empty -> A)
        this.splitRepairStateByElement.delete(el);
        renderer.removeBlockAndResetSource(el);
        clearTrackedSource(state, el);
        onUnobserveElement(el);
        if (state.uncachedRestoredSet.delete(el)) {
          cacheOnlyStateChanged = true;
        }
        continue;
      }

      if (latestRevision === state.renderedRevisionByElement.get(el)) continue;
      if (latestRevision === ctx.batchRevisions[i]) continue;

      this.splitRepairStateByElement.delete(el);
      const latestGlossarySig = memoryCache.resolveGlossarySig(
        latestText,
        ctx.capturedPageUrl,
        state.sessionTranslationStyle,
        ctx.articleDomain,
      );
      const cachedLatest = memoryCache.get(
        latestText,
        latestLegacy,
        state.sessionTranslationStyle,
        { glossarySig: latestGlossarySig },
      );
      if (cachedLatest) {
        setTrackedSource(state, el, latestText, latestRevision);
        setRenderedSource(state, el, latestText, latestRevision);
        if (state.uncachedRestoredSet.delete(el)) {
          cacheOnlyStateChanged = true;
        }
        renderer.renderTranslation(
          el,
          cachedLatest.text,
          buildCachedRenderState(cachedLatest),
          state.mode,
        );
      } else if (state.restoreCacheOnly) {
        // Source mutated while cache-only batch was in flight; never hide newer source
        renderer.removeBlockAndResetSource(el);
        setTrackedSource(state, el, latestText, latestRevision);
        if (!state.uncachedRestoredSet.has(el)) {
          state.uncachedRestoredSet.add(el);
          cacheOnlyStateChanged = true;
        }
      } else if (isNearViewport(el, renderer.getBlock(el))) {
        setTrackedSource(state, el, latestText, latestRevision);
        state.pendingSet.add(el);
      } else {
        renderer.removeBlockAndResetSource(el);
        clearTrackedSource(state, el);
        onObserveElement(el);
      }
    }

    if (cacheOnlyStateChanged && state.restoreCacheOnly) {
      emitRestoreState();
    }
  }

  private createBatchRunContext(
    batch: HTMLElement[],
    texts: string[],
    legacyIdentities: Array<string | undefined>,
    batchRevisions: string[],
    batchOpts: { cacheOnly?: boolean; bypassCache?: boolean },
  ): BatchRunContext {
    const { state, config, memoryCache } = this.deps;
    const liveUrl = normalizePageUrl(config.getPageUrl());
    const gen = state.sessionGeneration;
    const batchCacheGen = memoryCache.getGeneration();
    const signal = state.controller!.signal;
    const capturedPageUrl = state.sessionPageUrl || liveUrl;
    const capturedTitle = (document.title || '').slice(0, MAX_PAGE_TITLE_CHARS);
    const isCacheOnly = Boolean(batchOpts.cacheOnly);
    const isBypass = Boolean(batchOpts.bypassCache);
    const forcedIntent = isBypass ? state.forcedRetranslateIntent : null;
    const effectiveStyle = forcedIntent?.translationStyle ?? state.sessionTranslationStyle;
    const resolvedExpectedPageUrl =
      forcedIntent?.expectedPageUrl ?? (capturedPageUrl ? capturedPageUrl : undefined);
    const legacyTexts = buildLegacyLookupTexts(texts, legacyIdentities, effectiveStyle);
    const capturedGlossaryRevision = memoryCache.getGlossaryRevision();
    const capturedInferredRevision = memoryCache.getInferredRevision();
    memoryCache.setDocumentContext(capturedPageUrl, gen);
    const inferredTermSnapshot = memoryCache.getInferredTermSnapshot(gen);
    const articleDomain = resolveBatchArticleDomain(state.orderedReadableBlocks, texts);
    const itemGlossarySigs = texts.map((t) =>
      memoryCache.resolveGlossarySig(t, capturedPageUrl, effectiveStyle, articleDomain),
    );

    const requestOptions: BatchTranslateOptionsWithNav = {
      ...(isCacheOnly ? { cacheOnly: true } : {}),
      ...(isBypass ? { bypassCache: true } : {}),
      pageUrl: capturedPageUrl,
      ...(resolvedExpectedPageUrl !== undefined
        ? { expectedPageUrl: resolvedExpectedPageUrl }
        : {}),
      translationStyle: effectiveStyle,
      ...(legacyTexts ? { legacyTexts } : {}),
      ...(forcedIntent?.expectedProviderFingerprint !== undefined
        ? { expectedProviderFingerprint: forcedIntent.expectedProviderFingerprint }
        : {}),
      ...(forcedIntent?.expectedProfileGeneration !== undefined
        ? { expectedProfileGeneration: forcedIntent.expectedProfileGeneration }
        : {}),
      glossaryRevision: capturedGlossaryRevision,
      inferredTermSnapshot,
      articleDomain,
      navigationGeneration: gen,
    };

    return {
      batch,
      texts,
      legacyIdentities,
      batchRevisions,
      legacyTexts,
      completedIndices: new Set<number>(),
      gen,
      batchCacheGen,
      signal,
      capturedPageUrl,
      capturedTitle,
      isCacheOnly,
      isBypass,
      forcedIntent,
      effectiveStyle,
      resolvedExpectedPageUrl,
      capturedGlossaryRevision,
      capturedInferredRevision,
      ownInferredAdvances: 0,
      requeuedIndices: new Set<number>(),
      inferredTermSnapshot,
      articleDomain,
      itemGlossarySigs,
      requestOptions,
      hadError: false,
    };
  }

  private async runManagedBatchContext(
    ctx: BatchRunContext,
    executeFn: () => Promise<void>,
  ): Promise<void> {
    const { state, renderer, emitRestoreState } = this.deps;
    const { gen, signal, batch, batchRevisions, isCacheOnly } = ctx;

    state.activeBatches += 1;

    try {
      await executeFn();
    } catch (err) {
      if (!this.isSessionActive(gen, signal)) return;
      ctx.hadError = true;
      const msg = err instanceof Error ? err.message : '翻译请求失败';
      let restoreStateChanged = false;
      batch.forEach((el, idx) => {
        if (ctx.completedIndices.has(idx) || !state.inFlightSet.has(el)) return;
        state.inFlightSet.delete(el);
        if (isCacheOnly) {
          if (el.isConnected && !state.uncachedRestoredSet.has(el)) {
            state.uncachedRestoredSet.add(el);
            restoreStateChanged = true;
          }
        } else if (el.isConnected && state.sourceRevisionByElement.get(el) === batchRevisions[idx]) {
          renderer.renderTranslation(
            el,
            `翻译暂不可用：${msg}`,
            {
              loading: false,
              streaming: false,
              isError: true,
              enableHighlights: false,
              acceptanceTier: 'failed',
              qualityStatus: 'failed',
              retryable: true,
              onRetry: () => this.retryBlock(el),
            },
            state.mode,
          );
        }
      });
      if (restoreStateChanged) {
        emitRestoreState();
      }
    } finally {
      if (gen === state.sessionGeneration && !signal.aborted) {
        state.activeBatches = Math.max(0, state.activeBatches - 1);
        this.deps.onBatchSettled?.({ hadError: ctx.hadError });
        if (this.isEnabled()) {
          this.recheckAfterBatch(ctx);
        }
        if (this.isEnabled() && state.pendingSet.size > 0) {
          this.deps.onDrainQueue();
        }
      }
    }
  }

  async runBatch(
    batch: HTMLElement[],
    batchOpts: { cacheOnly?: boolean; bypassCache?: boolean },
  ): Promise<void> {
    const { state, config } = this.deps;
    if (!this.isEnabled() || !state.controller) return;
    const liveUrl = normalizePageUrl(config.getPageUrl());
    if (state.sessionPageUrl && liveUrl && liveUrl !== state.sessionPageUrl) {
      this.deps.onNavigationMismatch();
      return;
    }

    const texts = batch.map((el) => extractFormattedSourceText(el));
    const legacyIdentities = batch.map((el, i) =>
      getLegacySourceIdentity(el, texts[i], state.sessionTranslationStyle),
    );
    const batchRevisions = batch.map((_, i) =>
      makeSourceRevisionKey(texts[i], legacyIdentities[i]),
    );
    batch.forEach((el, i) => {
      setTrackedSource(state, el, texts[i], batchRevisions[i]);
    });

    const ctx = this.createBatchRunContext(
      batch,
      texts,
      legacyIdentities,
      batchRevisions,
      batchOpts,
    );

    await this.runManagedBatchContext(ctx, async () => {
      const totalBatchChars = texts.reduce((sum, t) => sum + t.length, 0);
      const splitTarget = Math.min(LONG_BLOCK_SPLIT_TARGET, MAX_BATCH_ITEM_CHARS);
      const hasLongBlock = texts.some(
        (t) => t.length > splitTarget || t.length > MAX_BATCH_ITEM_CHARS,
      );
      const hasOversizedCacheBlock = texts.some((t) => t.length > MAX_CACHE_LOOKUP_ITEM_CHARS);
      const exceedsLiveLimits =
        !ctx.isCacheOnly &&
        (hasLongBlock || texts.length > MAX_BATCH_TEXTS || totalBatchChars > MAX_BATCH_TOTAL_CHARS);
      const needsStructuredCacheLookup =
        ctx.isCacheOnly &&
        (hasLongBlock || hasOversizedCacheBlock || texts.length > MAX_BATCH_TEXTS);

      if (!exceedsLiveLimits && !needsStructuredCacheLookup) {
        await this.runDirectBatch(ctx);
      } else if (needsStructuredCacheLookup) {
        await this.runStructuredCacheLookup(ctx, splitTarget);
      } else {
        await this.runLiveSplitBatch(ctx);
      }
    });
  }
}
