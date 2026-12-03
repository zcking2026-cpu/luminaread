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
  splitLongBlockText,
} from './dom-eligibility';
import type { DomRenderer } from './dom-renderer';
import type { TranslationMemoryCache } from './memory-cache';
import {
  clearTrackedSource,
  MISSING_TRANSLATION_MESSAGE,
  setRenderedSource,
  setTrackedSource,
  type BatchProgressCallback,
  type BatchTranslateOptions,
  type BatchUsageCallbackPayload,
  type ForcedRetranslateIntent,
  type TranslatorBatchConfig,
  type TranslatorRuntimeState,
} from './types';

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
  readonly contextBefore: string | undefined;
  readonly requestOptions: BatchTranslateOptions;
  hadError: boolean;
}

interface SplitBlockState {
  origIdx: number;
  chunks: string[];
  results: string[];
  done: boolean[];
  formats: Array<TranslationMarkupFormat | undefined>;
  doneCount: number;
  isSplit: boolean;
}

interface WorkChunkItem {
  origIdx: number;
  chunkIdx: number;
  text: string;
  legacyText?: string;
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
    doneCount: 0,
    isSplit,
  };
}

/**
 * Executes single, cacheOnly structured-split, and live split translation batches
 * while upholding session/cache epoch fencing, strict size limits, and post-batch recovery.
 */
export class BatchExecutor {
  private readonly deps: BatchExecutorDeps;

  constructor(deps: BatchExecutorDeps) {
    this.deps = deps;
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
    callOptions: BatchTranslateOptions,
  ): Promise<{
    translations: string[];
    markupFormats?: Array<TranslationMarkupFormat | undefined>;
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
    return Array.isArray(rawResult)
      ? { translations: rawResult, markupFormats: undefined }
      : { translations: rawResult.translations, markupFormats: rawResult.markupFormats };
  }

  private finalizeBlock(
    ctx: BatchRunContext,
    idx: number,
    rawText: string,
    resolvedFormat: TranslationMarkupFormat | undefined,
    opts?: { cacheable?: boolean; treatEmptyAsCacheMiss?: boolean },
  ): boolean {
    const { state, memoryCache, renderer } = this.deps;
    const el = ctx.batch[idx];
    if (!el || ctx.completedIndices.has(idx)) return false;
    ctx.completedIndices.add(idx);
    state.inFlightSet.delete(el);

    if (!isEligibleReadableElement(el)) {
      renderer.removeBlockAndResetSource(el);
      clearTrackedSource(state, el);
      return false;
    }

    const liveRevision = getElementSourceSnapshot(el, state.sessionTranslationStyle).revision;
    const trimmed = rawText.trim();
    const enableHighlights = resolvedFormat === 'v1-hl';

    if (trimmed) {
      if (opts?.cacheable !== false) {
        memoryCache.set(
          ctx.texts[idx],
          ctx.legacyIdentities[idx],
          state.sessionTranslationStyle,
          { text: trimmed, markupFormat: resolvedFormat },
          ctx.batchCacheGen,
        );
      }
      if (
        state.sourceRevisionByElement.get(el) !== ctx.batchRevisions[idx] ||
        liveRevision !== ctx.batchRevisions[idx]
      ) {
        return false;
      }
      const restoreChanged = state.uncachedRestoredSet.delete(el);
      setRenderedSource(state, el, ctx.texts[idx], ctx.batchRevisions[idx]);
      renderer.renderTranslation(
        el,
        trimmed,
        { loading: false, streaming: false, isError: false, enableHighlights },
        state.mode,
      );
      return restoreChanged;
    }

    if (opts?.treatEmptyAsCacheMiss ?? ctx.isCacheOnly) {
      if (!state.uncachedRestoredSet.has(el)) {
        state.uncachedRestoredSet.add(el);
        return true;
      }
      return false;
    }

    if (
      state.sourceRevisionByElement.get(el) === ctx.batchRevisions[idx] &&
      liveRevision === ctx.batchRevisions[idx]
    ) {
      renderer.renderTranslation(
        el,
        MISSING_TRANSLATION_MESSAGE,
        { loading: false, streaming: false, isError: true, enableHighlights: false },
        state.mode,
      );
    }
    return false;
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
      const subOptions: BatchTranslateOptions = {
        cacheOnly: true,
        pageUrl: ctx.capturedPageUrl,
        ...(ctx.resolvedExpectedPageUrl !== undefined
          ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
          : {}),
        translationStyle: ctx.effectiveStyle,
        ...(hasSubLegacy ? { legacyTexts: subLegacy } : {}),
      };

      try {
        const { translations, markupFormats: subMarkupFormats } = await this.invokeProvider(
          ctx,
          subTexts,
          (...progressArgs) => {
            const [subIdx, text, done, progressMarkupFormat] = progressArgs;
            if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
            const origIdx = subIndices[subIdx];
            if (origIdx === undefined || !done) return;
            if (text.trim().length === 0 && !opts.acceptEmptyWhen(origIdx)) return;
            const resolvedFormat = resolveProgressMarkupFormat(
              progressArgs.length,
              progressMarkupFormat,
            );
            if (
              this.finalizeBlock(ctx, origIdx, text, resolvedFormat, {
                treatEmptyAsCacheMiss: opts.treatEmptyAsCacheMiss,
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
          if (ctx.completedIndices.has(origIdx)) return;
          const translated = translations[subIdx] ?? '';
          if (translated.trim().length === 0 && !opts.acceptEmptyWhen(origIdx)) return;
          const resolvedFormat = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
          if (
            this.finalizeBlock(ctx, origIdx, translated, resolvedFormat, {
              treatEmptyAsCacheMiss: opts.treatEmptyAsCacheMiss,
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

  private async runDirectBatch(ctx: BatchRunContext): Promise<void> {
    const { emitRestoreState } = this.deps;
    const { translations, markupFormats: batchMarkupFormats } = await this.invokeProvider(
      ctx,
      ctx.texts,
      (
        ...progressArgs: [
          index: number,
          text: string,
          done: boolean,
          markupFormat?: TranslationMarkupFormat,
        ]
      ) => {
        const [idx, text, done, progressMarkupFormat] = progressArgs;
        if (!this.isSessionActive(ctx.gen, ctx.signal) || !ctx.batch[idx]) return;

        const resolvedFormat = resolveProgressMarkupFormat(
          progressArgs.length,
          progressMarkupFormat,
        );
        if (done) {
          if (this.finalizeBlock(ctx, idx, text, resolvedFormat)) {
            emitRestoreState();
          }
          return;
        }
        this.renderStreamingBlock(ctx, idx, text, resolvedFormat === 'v1-hl');
      },
      ctx.requestOptions,
    );

    if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

    let restoreStateChanged = false;
    ctx.batch.forEach((_el, idx) => {
      if (ctx.completedIndices.has(idx)) return;
      const resolvedFormat = resolveArrayMarkupFormat(batchMarkupFormats, idx);
      if (this.finalizeBlock(ctx, idx, translations[idx] ?? '', resolvedFormat)) {
        restoreStateChanged = true;
      }
    });
    if (restoreStateChanged) {
      emitRestoreState();
    }
  }

  private finalizeCacheSplitState(ctx: BatchRunContext, state: SplitBlockState): boolean {
    if (ctx.completedIndices.has(state.origIdx) || state.doneCount < state.chunks.length) {
      return false;
    }
    const allNonEmpty =
      state.results.length === state.chunks.length &&
      state.results.every((part) => Boolean(part && part.trim().length > 0));
    if (!allNonEmpty) {
      return this.finalizeBlock(ctx, state.origIdx, '', undefined, {
        cacheable: false,
        treatEmptyAsCacheMiss: true,
      });
    }
    const assembled = state.results.map((part) => part.trim()).join('\n');
    const allV1Hl =
      state.formats.length === state.chunks.length &&
      state.formats.every((fmt) => fmt === 'v1-hl');
    return this.finalizeBlock(ctx, state.origIdx, assembled, allV1Hl ? 'v1-hl' : undefined, {
      cacheable: true,
      treatEmptyAsCacheMiss: true,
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
      const subOptions: BatchTranslateOptions = {
        cacheOnly: true,
        pageUrl: ctx.capturedPageUrl,
        ...(ctx.resolvedExpectedPageUrl !== undefined
          ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
          : {}),
        translationStyle: ctx.effectiveStyle,
      };

      const { translations, markupFormats: subMarkupFormats } = await this.invokeProvider(
        ctx,
        subTexts,
        (...progressArgs) => {
          const [subIdx, text, done, progressMarkupFormat] = progressArgs;
          if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
          const item = subBatch[subIdx];
          if (!item || !done) return;
          const splitState = cacheSplitStates.get(item.origIdx);
          if (!splitState || splitState.done[item.chunkIdx]) return;
          splitState.results[item.chunkIdx] = text.trim();
          splitState.formats[item.chunkIdx] = resolveProgressMarkupFormat(
            progressArgs.length,
            progressMarkupFormat,
          );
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
        if (!splitState || splitState.done[item.chunkIdx]) return;
        splitState.results[item.chunkIdx] = (translations[subIdx] ?? '').trim();
        splitState.formats[item.chunkIdx] = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
        splitState.done[item.chunkIdx] = true;
        splitState.doneCount += 1;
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

  private applyLiveSplitBlockState(ctx: BatchRunContext, blockState: SplitBlockState): boolean {
    if (ctx.completedIndices.has(blockState.origIdx)) return false;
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
      const allNonEmpty =
        blockState.results.length === blockState.chunks.length &&
        blockState.results.every((part) => Boolean(part && part.trim().length > 0));
      if (!allNonEmpty) {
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
        { cacheable: true, treatEmptyAsCacheMiss: false },
      );
    }

    if (assembled.length > 0) {
      this.renderStreamingBlock(ctx, blockState.origIdx, assembled, enableHighlights);
    }
    return false;
  }

  private async runLiveSplitBatch(ctx: BatchRunContext): Promise<void> {
    const { emitRestoreState } = this.deps;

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

    for (let origIdx = 0; origIdx < ctx.batch.length; origIdx += 1) {
      if (ctx.completedIndices.has(origIdx)) continue;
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

    const subBatches = packBoundedSubBatches(workItems);
    for (let subBatchIdx = 0; subBatchIdx < subBatches.length; subBatchIdx += 1) {
      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
      const subBatch = subBatches[subBatchIdx];
      const subTexts = subBatch.map((w) => w.text);
      const subLegacyTexts = subBatch.map((w) => w.legacyText);
      const hasSubLegacy = subLegacyTexts.some((t) => t !== undefined);
      const subOptions: BatchTranslateOptions = {
        ...(ctx.isBypass ? { bypassCache: true } : {}),
        pageUrl: ctx.capturedPageUrl,
        ...(ctx.resolvedExpectedPageUrl !== undefined
          ? { expectedPageUrl: ctx.resolvedExpectedPageUrl }
          : {}),
        ...(subBatchIdx === 0 && ctx.contextBefore ? { contextBefore: ctx.contextBefore } : {}),
        translationStyle: ctx.effectiveStyle,
        ...(hasSubLegacy ? { legacyTexts: subLegacyTexts } : {}),
        ...(ctx.forcedIntent?.expectedProviderFingerprint !== undefined
          ? { expectedProviderFingerprint: ctx.forcedIntent.expectedProviderFingerprint }
          : {}),
        ...(ctx.forcedIntent?.expectedProfileGeneration !== undefined
          ? { expectedProfileGeneration: ctx.forcedIntent.expectedProfileGeneration }
          : {}),
      };

      const { translations, markupFormats: subMarkupFormats } = await this.invokeProvider(
        ctx,
        subTexts,
        (...progressArgs) => {
          const [subIdx, text, done, progressMarkupFormat] = progressArgs;
          if (!this.isSessionActive(ctx.gen, ctx.signal)) return;
          const item = subBatch[subIdx];
          if (!item) return;
          const blockState = blockStates.get(item.origIdx);
          if (!blockState) return;

          const resolvedFormat = resolveProgressMarkupFormat(
            progressArgs.length,
            progressMarkupFormat,
          );

          if (!blockState.isSplit) {
            if (done) {
              blockState.results[0] = text.trim();
              blockState.formats[0] = resolvedFormat;
              if (!blockState.done[0]) {
                blockState.done[0] = true;
                blockState.doneCount = 1;
              }
              if (this.finalizeBlock(ctx, item.origIdx, text, resolvedFormat)) {
                emitRestoreState();
              }
            } else {
              this.renderStreamingBlock(ctx, item.origIdx, text, resolvedFormat === 'v1-hl');
            }
            return;
          }

          blockState.results[item.chunkIdx] = done ? text.trim() : text;
          blockState.formats[item.chunkIdx] = resolvedFormat;
          if (done && !blockState.done[item.chunkIdx]) {
            blockState.done[item.chunkIdx] = true;
            blockState.doneCount += 1;
          }
          if (this.applyLiveSplitBlockState(ctx, blockState)) {
            emitRestoreState();
          }
        },
        subOptions,
      );

      if (!this.isSessionActive(ctx.gen, ctx.signal)) return;

      const touchedSplitStates = new Set<SplitBlockState>();
      let subRestoreChanged = false;

      subBatch.forEach((item, subIdx) => {
        const blockState = blockStates.get(item.origIdx);
        if (!blockState || blockState.done[item.chunkIdx]) return;
        const resolvedFormat = resolveArrayMarkupFormat(subMarkupFormats, subIdx);
        const translated = translations[subIdx] ?? '';
        blockState.results[item.chunkIdx] = translated.trim();
        blockState.formats[item.chunkIdx] = resolvedFormat;
        blockState.done[item.chunkIdx] = true;
        blockState.doneCount += 1;

        if (!blockState.isSplit) {
          if (this.finalizeBlock(ctx, item.origIdx, translated, resolvedFormat)) {
            subRestoreChanged = true;
          }
        } else {
          touchedSplitStates.add(blockState);
        }
      });

      for (const blockState of touchedSplitStates) {
        if (this.applyLiveSplitBlockState(ctx, blockState)) {
          subRestoreChanged = true;
        }
      }
      if (subRestoreChanged) {
        emitRestoreState();
      }
    }
  }

  private recheckAfterBatch(ctx: BatchRunContext): void {
    const { state, memoryCache, renderer, emitRestoreState, onObserveElement, onUnobserveElement } =
      this.deps;
    let cacheOnlyStateChanged = false;

    for (let i = 0; i < ctx.batch.length; i += 1) {
      const el = ctx.batch[i];
      if (state.inFlightSet.has(el) || state.pendingSet.has(el)) continue;
      if (!isEligibleReadableElement(el)) {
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

      const cachedLatest = memoryCache.get(
        latestText,
        latestLegacy,
        state.sessionTranslationStyle,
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
          {
            loading: false,
            streaming: false,
            isError: false,
            enableHighlights: cachedLatest.markupFormat === 'v1-hl',
          },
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

  async runBatch(
    batch: HTMLElement[],
    batchOpts: { cacheOnly?: boolean; bypassCache?: boolean },
  ): Promise<void> {
    const { state, config, memoryCache, renderer, emitRestoreState } = this.deps;
    if (!this.isEnabled() || !state.controller) return;
    const liveUrl = normalizePageUrl(config.getPageUrl());
    if (state.sessionPageUrl && liveUrl && liveUrl !== state.sessionPageUrl) {
      this.deps.onNavigationMismatch();
      return;
    }

    const gen = state.sessionGeneration;
    const batchCacheGen = memoryCache.getGeneration();
    const signal = state.controller.signal;
    const capturedPageUrl = state.sessionPageUrl || liveUrl;
    const capturedTitle = (document.title || '').slice(0, MAX_PAGE_TITLE_CHARS);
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

    const isCacheOnly = Boolean(batchOpts.cacheOnly);
    const isBypass = Boolean(batchOpts.bypassCache);
    const forcedIntent = isBypass ? state.forcedRetranslateIntent : null;
    const effectiveStyle = forcedIntent?.translationStyle ?? state.sessionTranslationStyle;
    const resolvedExpectedPageUrl =
      forcedIntent?.expectedPageUrl ?? (capturedPageUrl ? capturedPageUrl : undefined);
    const legacyTexts = buildLegacyLookupTexts(texts, legacyIdentities, effectiveStyle);

    let contextBefore: string | undefined;
    if (!isCacheOnly) {
      contextBefore = buildPrecedingDomContext(
        batch,
        state.orderedReadableBlocks,
        texts,
        renderer.getRenderedBlocks(),
        memoryCache.getGlossary(),
      );
      if (
        contextBefore === undefined &&
        document.body &&
        !batch.some((el) => state.orderedReadableBlocks.includes(el))
      ) {
        state.orderedReadableBlocks = collectReadableBlocks(document.body);
        contextBefore = buildPrecedingDomContext(
          batch,
          state.orderedReadableBlocks,
          texts,
          renderer.getRenderedBlocks(),
          memoryCache.getGlossary(),
        );
      }
    }

    const requestOptions: BatchTranslateOptions = {
      ...(isCacheOnly ? { cacheOnly: true } : {}),
      ...(isBypass ? { bypassCache: true } : {}),
      pageUrl: capturedPageUrl,
      ...(resolvedExpectedPageUrl !== undefined
        ? { expectedPageUrl: resolvedExpectedPageUrl }
        : {}),
      ...(contextBefore ? { contextBefore } : {}),
      translationStyle: effectiveStyle,
      ...(legacyTexts ? { legacyTexts } : {}),
      ...(forcedIntent?.expectedProviderFingerprint !== undefined
        ? { expectedProviderFingerprint: forcedIntent.expectedProviderFingerprint }
        : {}),
      ...(forcedIntent?.expectedProfileGeneration !== undefined
        ? { expectedProfileGeneration: forcedIntent.expectedProfileGeneration }
        : {}),
    };

    const ctx: BatchRunContext = {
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
      contextBefore,
      requestOptions,
      hadError: false,
    };

    state.activeBatches += 1;

    try {
      const totalBatchChars = texts.reduce((sum, t) => sum + t.length, 0);
      const splitTarget = Math.min(LONG_BLOCK_SPLIT_TARGET, MAX_BATCH_ITEM_CHARS);
      const hasLongBlock = texts.some(
        (t) => t.length > splitTarget || t.length > MAX_BATCH_ITEM_CHARS,
      );
      const hasOversizedCacheBlock = texts.some((t) => t.length > MAX_CACHE_LOOKUP_ITEM_CHARS);
      const exceedsLiveLimits =
        !isCacheOnly &&
        (hasLongBlock || texts.length > MAX_BATCH_TEXTS || totalBatchChars > MAX_BATCH_TOTAL_CHARS);
      const needsStructuredCacheLookup =
        isCacheOnly && (hasLongBlock || hasOversizedCacheBlock || texts.length > MAX_BATCH_TEXTS);

      if (!exceedsLiveLimits && !needsStructuredCacheLookup) {
        await this.runDirectBatch(ctx);
      } else if (needsStructuredCacheLookup) {
        await this.runStructuredCacheLookup(ctx, splitTarget);
      } else {
        await this.runLiveSplitBatch(ctx);
      }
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
            { loading: false, streaming: false, isError: true, enableHighlights: false },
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
}
