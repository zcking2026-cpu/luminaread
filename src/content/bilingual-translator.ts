import type {
  BlockOccurrenceDescriptor,
  GlossarySnapshot,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../shared/types/context';
import type { PageTranslationMode } from '../shared/types/messages';
import {
  normalizeTranslationStyle,
  type BilingualStyle,
  type PreferredPageTranslationMode,
  type TranslationStyle,
} from '../shared/types/settings';
import { BatchExecutor } from './translator/batch-executor';
import {
  collectReadableBlocks,
  getElementSourceSnapshot,
  LONG_BLOCK_SPLIT_TARGET,
  splitLongBlockText,
} from './translator/dom-eligibility';
import { DomRenderer } from './translator/dom-renderer';
import { TranslationMemoryCache } from './translator/memory-cache';
import {
  RevisionManager,
  type CommittedRebindResult,
  type ManualRebindCandidate,
} from './translator/revision-manager';
import {
  clearRenderedSource,
  clearTrackedSource,
  createTranslatorBatchConfig,
  createTranslatorRuntimeState,
  type BatchProgressCallback,
  type BatchTranslateOptions,
  type BatchTranslateReturn,
  type BatchUsageCallbackPayload,
  type BilingualTranslatorOptions,
  type ForcedRetranslateIntent,
  type RestoreState,
  type TranslatorBatchConfig,
  type TranslatorRuntimeState,
} from './translator/types';
import { ViewportScheduler } from './translator/viewport-scheduler';

export { LONG_BLOCK_SPLIT_TARGET, splitLongBlockText };
export type {
  BatchProgressCallback,
  BatchTranslateOptions,
  BatchTranslateReturn,
  BatchUsageCallbackPayload,
  BilingualTranslatorOptions,
  CommittedRebindResult,
  ForcedRetranslateIntent,
  ManualRebindCandidate,
};

/**
 * Facade orchestrating viewport observation, DOM eligibility, inline rendering,
 * epoch-fenced in-memory caching, and bounded batch translation for the active page.
 */
export class BilingualTranslator {
  private readonly config: TranslatorBatchConfig;
  private readonly state: TranslatorRuntimeState;
  private readonly memoryCache = new TranslationMemoryCache();
  private readonly renderer: DomRenderer;
  private readonly revisionManager: RevisionManager;
  private readonly batchExecutor: BatchExecutor;
  private readonly scheduler: ViewportScheduler;
  private readonly onRestoreStateChangeCallback?: BilingualTranslatorOptions['onRestoreStateChange'];

  constructor(options: BilingualTranslatorOptions) {
    if (!options.translateBatchStream && !options.translateBatch) {
      throw new Error('BilingualTranslator requires translateBatchStream or translateBatch');
    }

    this.config = createTranslatorBatchConfig(options);
    this.state = createTranslatorRuntimeState(options);
    this.onRestoreStateChangeCallback = options.onRestoreStateChange;

    this.renderer = new DomRenderer({
      style: this.state.style,
      highlightKeyPoints: this.state.highlightKeyPoints,
      requireTrustedRetryEvents: options.requireTrustedRetryEvents,
      onFinalizedRender: (text) => {
        this.memoryCache.recordGlossaryTerms(text);
      },
      onRenderedTranslation: (sourceEl, text, renderState) => {
        this.revisionManager.handleElementRendered(sourceEl, text, renderState);
      },
      onProvenanceUpdated: (sourceEl, effectiveStyle, providerFingerprint) => {
        this.revisionManager.updateOriginalProvenance(sourceEl, effectiveStyle, providerFingerprint);
      },
      onRequestBlockRevision: (sourceEl) => {
        this.revisionManager.requestBlockRevision(sourceEl);
      },
      onRequestBlockErrorReport: (sourceEl) => {
        this.revisionManager.requestBlockErrorReport(sourceEl);
      },
      onBlockRemoved: (sourceEl) => {
        clearRenderedSource(this.state, sourceEl);
      },
      runWithOwnDomMutation: (fn) =>
        this.scheduler ? this.scheduler.runWithOwnDomMutation(fn) : fn(),
    });

    this.revisionManager = new RevisionManager({
      state: this.state,
      renderer: this.renderer,
      onRequestBlockRevision: options.onRequestBlockRevision,
      onRequestBlockErrorReport: options.onRequestBlockErrorReport,
      onUnappliedRevisionsChange: options.onUnappliedRevisionsChange,
    });

    this.batchExecutor = new BatchExecutor({
      state: this.state,
      config: this.config,
      memoryCache: this.memoryCache,
      renderer: this.renderer,
      emitRestoreState: () => this.emitRestoreState(),
      onBatchSettled: options.onBatchSettled,
      onNavigationMismatch: () => this.resetForNavigation(),
      onObserveElement: (el) => this.scheduler.observeElement(el),
      onUnobserveElement: (el) => this.scheduler.unobserveElement(el),
      onDrainQueue: () => this.scheduler.drainQueue(),
      onTeardownIneligible: (el) => this.scheduler.teardownIneligibleElement(el),
      onRescheduleChanged: (el) => this.scheduler.cancelScheduledTextUpdate(el),
    });

    this.scheduler = new ViewportScheduler({
      state: this.state,
      config: this.config,
      memoryCache: this.memoryCache,
      renderer: this.renderer,
      batchExecutor: this.batchExecutor,
      emitRestoreState: () => this.emitRestoreState(),
      onNavigationMismatch: () => this.resetForNavigation(),
      onDomMutated: () => this.revisionManager.handleDomMutated(),
    });
  }

  getMode(): PageTranslationMode {
    return this.state.mode;
  }

  isEnabled(): boolean {
    return this.state.mode !== 'off';
  }

  getRestoreState(): RestoreState {
    return {
      isCacheOnlyRestored: this.state.restoreCacheOnly,
      uncachedCount: this.state.uncachedRestoredSet.size,
    };
  }

  private emitRestoreState(): void {
    this.onRestoreStateChangeCallback?.(this.getRestoreState());
  }

  setStyle(style: BilingualStyle): void {
    this.state.style = style;
    this.renderer.setStyle(style);
  }

  setHighlightKeyPoints(enabled: boolean): void {
    this.state.highlightKeyPoints = Boolean(enabled);
    this.renderer.setHighlightKeyPoints(this.state.highlightKeyPoints);
  }

  setTranslationStyle(
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ): void {
    const normalized: TranslationStyle = normalizeTranslationStyle(style);
    const allowLiveFromCacheOnly = Boolean(options?.allowLiveFromCacheOnly);
    if (
      this.state.translationStyle === normalized &&
      !(allowLiveFromCacheOnly && this.state.restoreCacheOnly && this.state.mode !== 'off')
    ) {
      return;
    }

    this.state.translationStyle = normalized;
    this.clearMemoryCache();
    this.revisionManager.handleStyleChanged();

    if (this.state.mode === 'off') {
      return;
    }

    const prevMode = this.state.mode;
    if (this.state.restoreCacheOnly && !allowLiveFromCacheOnly) {
      // Passive external style broadcast on a cache-only restored tab MUST stay cache-only (0 LLM calls)
      this.restoreCachedMode(prevMode);
      return;
    }

    this.cleanupActiveTranslation();
    this.state.restoreCacheOnly = false;
    this.state.uncachedRestoredSet.clear();
    this.state.sessionGeneration += 1;
    this.state.mode = prevMode;
    this.emitRestoreState();
    this.scheduler.startObservers();
  }

  setMode(mode: PageTranslationMode): void {
    if (mode === this.state.mode && !(this.state.restoreCacheOnly && mode !== 'off')) {
      return;
    }

    if (mode === 'off') {
      this.cleanupActiveTranslation();
      this.state.restoreCacheOnly = false;
      this.state.uncachedRestoredSet.clear();
      this.emitRestoreState();
      return;
    }

    if (this.state.restoreCacheOnly) {
      this.state.mode = mode;
      this.renderer.applyModeToAll(mode);
      this.continueLiveTranslation();
      return;
    }

    const wasOff = this.state.mode === 'off';
    this.state.mode = mode;

    if (wasOff) {
      this.state.sessionGeneration += 1;
      this.scheduler.startObservers();
      return;
    }

    // Switching 'bilingual' <-> 'chinese' <-> 'annotated' updates already-rendered blocks in place with 0 LLM calls
    this.renderer.applyModeToAll(mode);
  }

  restoreCachedMode(mode: PreferredPageTranslationMode): void {
    this.cleanupActiveTranslation();
    this.state.sessionGeneration += 1;
    this.state.mode = mode;
    this.state.restoreCacheOnly = true;
    this.state.uncachedRestoredSet.clear();
    this.emitRestoreState();
    this.scheduler.startObservers();
  }

  continueLiveTranslation(): void {
    if (this.state.mode === 'off' || !this.state.restoreCacheOnly) return;

    this.state.sessionGeneration += 1;
    this.state.controller?.abort();
    this.state.controller = new AbortController();
    this.state.activeBatches = 0;
    this.scheduler.clearFlushTimer();
    this.state.restoreCacheOnly = false;

    for (const [sourceEl, block] of this.renderer.getEntries()) {
      const currentSnapshot = sourceEl.isConnected
        ? getElementSourceSnapshot(sourceEl, this.state.sessionTranslationStyle)
        : { formattedText: '', legacyIdentity: undefined, revision: '' };
      const renderedRevision = this.state.renderedRevisionByElement.get(sourceEl);
      const isFinalized =
        block.isConnected &&
        block.dataset.lrLoading === 'false' &&
        block.dataset.lrStreaming === 'false' &&
        block.dataset.lrError === 'false' &&
        block.dataset.lrProvisional !== 'true' &&
        block.dataset.lrAcceptanceTier !== 'provisional' &&
        block.dataset.lrAcceptanceTier !== 'legacy_flagged' &&
        block.dataset.lrAcceptanceTier !== 'failed' &&
        Boolean(currentSnapshot.formattedText) &&
        currentSnapshot.revision === renderedRevision;
      if (!isFinalized) {
        this.renderer.removeBlockAndResetSource(sourceEl);
        clearTrackedSource(this.state, sourceEl);
      }
    }

    this.scheduler.unobserveAll();
    this.state.pendingSet.clear();
    this.state.inFlightSet.clear();
    this.state.uncachedRestoredSet.clear();
    this.emitRestoreState();

    this.scheduler.ensureObserversAttached();
    this.scheduler.observeReadableBlocks();
  }

  retranslateCurrentPage(
    targetMode: PreferredPageTranslationMode,
    intent?: ForcedRetranslateIntent,
  ): void {
    if (intent?.translationStyle) {
      this.state.translationStyle = normalizeTranslationStyle(intent.translationStyle);
    }
    this.memoryCache.clear();
    this.state.restoreCacheOnly = false;
    this.state.uncachedRestoredSet.clear();
    this.cleanupActiveTranslation();
    this.state.forcedRetranslateIntent = intent ?? null;

    if (document.body) {
      for (const el of collectReadableBlocks(document.body)) {
        this.state.bypassElements.add(el);
      }
    }

    this.state.sessionGeneration += 1;
    this.state.mode = targetMode;
    this.emitRestoreState();
    this.scheduler.startObservers();
  }

  clearMemoryCache(): void {
    this.memoryCache.clear();
  }

  applyGlossarySnapshot(snapshot: GlossarySnapshot): void {
    this.memoryCache.applyGlossarySnapshot(snapshot);
  }

  handleGlossaryUpdated(glossaryRevision: number, affectedTerms: string[]): void {
    this.memoryCache.handleGlossaryUpdated(glossaryRevision, affectedTerms);
  }

  applyPageRevisions(revisions: TranslationRevisionRecord[]): UnappliedRevisionEntry[] {
    return this.revisionManager.applyPageRevisions(revisions);
  }

  applyRevisionUpdate(revision: TranslationRevisionRecord): boolean {
    return this.revisionManager.applyRevisionUpdate(revision);
  }

  removeRevisionById(revisionId: string): boolean {
    return this.revisionManager.removeRevisionById(revisionId);
  }

  rebindUnappliedRevision(
    revisionId: string,
    targetOccurrenceKey: string,
  ): TranslationRevisionRecord | null {
    return this.revisionManager.rebindUnappliedRevision(revisionId, targetOccurrenceKey);
  }

  applyCommittedRebind(
    sourceRevisionId: string,
    committed: TranslationRevisionRecord,
    targetElement?: Element | null,
  ): CommittedRebindResult {
    return this.revisionManager.applyCommittedRebind(sourceRevisionId, committed, targetElement);
  }

  getUnappliedRevisions(): UnappliedRevisionEntry[] {
    return this.revisionManager.getUnappliedRevisions();
  }

  getLiveBlockDescriptors(): BlockOccurrenceDescriptor[] {
    return this.revisionManager.getLiveBlockDescriptors();
  }

  getManualRebindCandidates(): ManualRebindCandidate[] {
    return this.revisionManager.getManualRebindCandidates();
  }

  retryElement(el: HTMLElement): void {
    this.batchExecutor.retryBlock(el);
  }

  resetForNavigation(): void {
    this.memoryCache.clear();
    this.state.sessionPageUrl = '';
    this.cleanupActiveTranslation();
    this.revisionManager.resetForNavigation();
    this.state.restoreCacheOnly = false;
    this.state.uncachedRestoredSet.clear();
    this.emitRestoreState();
  }

  toggle(preferred: PreferredPageTranslationMode = 'bilingual'): PageTranslationMode {
    if (this.state.mode === 'off') {
      this.setMode(preferred);
    } else {
      this.setMode('off');
    }
    return this.state.mode;
  }

  enable(): void {
    this.setMode('bilingual');
  }

  disable(): void {
    this.setMode('off');
  }

  destroy(): void {
    this.resetForNavigation();
  }

  private cleanupActiveTranslation(): void {
    this.state.sessionGeneration += 1;
    this.state.mode = 'off';
    this.state.forcedRetranslateIntent = null;
    this.state.controller?.abort();
    this.state.controller = null;
    this.scheduler.cleanupTimersAndObservers();
    this.state.pendingSet.clear();
    this.state.inFlightSet.clear();
    this.state.observedSet.clear();
    this.state.orderedReadableBlocks = [];
    this.state.sourceTextByElement.clear();
    this.state.renderedSourceTextByElement.clear();
    this.state.sourceRevisionByElement = new WeakMap<HTMLElement, string>();
    this.state.renderedRevisionByElement = new WeakMap<HTMLElement, string>();
    this.state.bypassElements = new WeakSet<HTMLElement>();
    this.state.activeBatches = 0;
    this.batchExecutor.resetRepairState();
    this.renderer.cleanupAll();
  }
}
