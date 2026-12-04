import type { TranslationStyle } from '../../shared/types/settings';
import { normalizePageUrl } from '../../shared/utils/url';
import {
  syncImmediatePrecedingBlockFreshness,
  teardownTrackedElement,
  type BatchExecutor,
} from './batch-executor';
import { DocumentMutationHub } from './document-mutation-hub';
import {
  closestComposed,
  collectReadableBlocks,
  extractFormattedSourceText,
  getElementSourceSnapshot,
  isComposedDescendant,
  isElementHidden,
  isEligibleReadableElement,
  isNearViewport,
  isOwnedShadowStyle,
  isTranslatableElementText,
  resolveBatchArticleDomain,
} from './dom-eligibility';
import type { DomRenderer } from './dom-renderer';
import type { TranslationMemoryCache } from './memory-cache';
import {
  clearTrackedSource,
  FLUSH_DEBOUNCE_MS,
  MUTATION_DEBOUNCE_MS,
  setRenderedSource,
  setTrackedSource,
  TEXT_UPDATE_DEBOUNCE_MS,
  TRANSLATING_PLACEHOLDER,
  type CachedTranslationEntry,
  type RenderTranslationState,
  type TranslatorBatchConfig,
  type TranslatorRuntimeState,
} from './types';

type CachedEntryWithProvenance = CachedTranslationEntry & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
};

function buildCachedRenderState(cached: CachedEntryWithProvenance): RenderTranslationState & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
} {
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

export interface ViewportSchedulerDeps {
  readonly state: TranslatorRuntimeState;
  readonly config: TranslatorBatchConfig;
  readonly memoryCache: TranslationMemoryCache;
  readonly renderer: DomRenderer;
  readonly batchExecutor: BatchExecutor;
  readonly emitRestoreState: () => void;
  readonly onNavigationMismatch: () => void;
  readonly onDomMutated?: () => void;
}

const OWN_UI_SELECTOR = '#luminaread-root, .lr-bilingual-block, .lr-encounter-mark';

/**
 * Coordinates IntersectionObserver viewport detection, DocumentMutationHub SPA & Shadow DOM tracking,
 * control attribute invalidation, offscreen deferral, and bounded batch queue draining.
 */
export class ViewportScheduler {
  private readonly deps: ViewportSchedulerDeps;
  private observer: IntersectionObserver | null = null;
  private mutationHub: DocumentMutationHub | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly textUpdateTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  private ownDomMutationDepth = 0;

  constructor(deps: ViewportSchedulerDeps) {
    this.deps = deps;
  }

  /**
   * Executes synchronous LuminaRead DOM writes while preserving any pending prior host mutations
   * and discarding self-generated `MutationRecord`s so mode switches and hover pairing never
   * trigger O(N^2) MutationObserver revalidation storms.
   */
  runWithOwnDomMutation<T>(fn: () => T): T {
    if (!this.mutationHub || this.ownDomMutationDepth > 0) {
      return fn();
    }
    const prior = this.mutationHub.takeRecords();
    this.ownDomMutationDepth += 1;
    try {
      return fn();
    } finally {
      this.mutationHub.takeRecords();
      this.ownDomMutationDepth -= 1;
      if (prior.contentMutations.length > 0) {
        this.handleMutations(prior.contentMutations);
      }
      if (prior.sawRootStyleChange) {
        this.revalidateTrackedButtonTableCells();
      }
    }
  }

  observeElement(el: HTMLElement): void {
    this.deps.state.observedSet.add(el);
    this.observer?.observe(el);
  }

  unobserveElement(el: HTMLElement): void {
    this.deps.state.observedSet.delete(el);
    this.observer?.unobserve(el);
  }

  unobserveAll(): void {
    for (const el of this.deps.state.observedSet) {
      this.observer?.unobserve(el);
    }
    this.deps.state.observedSet.clear();
  }

  clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  cancelScheduledTextUpdate(el: HTMLElement): void {
    const pendingTimer = this.textUpdateTimers.get(el);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.textUpdateTimers.delete(el);
    }
  }

  cleanupTimersAndObservers(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.mutationHub?.disconnect();
    this.mutationHub = null;
    this.clearFlushTimer();
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    for (const timer of this.textUpdateTimers.values()) {
      clearTimeout(timer);
    }
    this.textUpdateTimers.clear();
  }

  startObservers(): void {
    const { state, config } = this.deps;
    state.sessionPageUrl = normalizePageUrl(config.getPageUrl());
    state.sessionTranslationStyle = state.translationStyle;
    state.controller = new AbortController();
    this.observer = this.createIntersectionObserver();

    this.observeReadableBlocks();

    if (typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationHub = this.createMutationHub();
      this.mutationHub.start(document.body);
    }
  }

  ensureObserversAttached(): void {
    if (!this.observer) {
      this.observer = this.createIntersectionObserver();
    }
    if (!this.mutationHub && typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationHub = this.createMutationHub();
      this.mutationHub.start(document.body);
    }
  }

  observeReadableBlocks(): void {
    const { state } = this.deps;
    if (state.mode === 'off' || !this.observer) return;
    this.pruneDisconnectedBlocks();
    const blocks = collectReadableBlocks(document.body);
    state.orderedReadableBlocks = blocks;
    for (const el of blocks) {
      if (
        state.observedSet.has(el) ||
        this.deps.renderer.hasBlock(el) ||
        state.inFlightSet.has(el) ||
        state.pendingSet.has(el)
      ) {
        continue;
      }
      state.observedSet.add(el);
      this.observer.observe(el);
    }
  }

  pruneDisconnectedBlocks(): void {
    const { state, emitRestoreState } = this.deps;
    let restoreStateChanged = false;
    let didPrune = false;

    for (const sourceEl of this.collectTrackedCandidates()) {
      if (sourceEl.isConnected && isEligibleReadableElement(sourceEl)) continue;
      didPrune = true;
      if (this.teardownIneligibleElement(sourceEl)) {
        restoreStateChanged = true;
      }
    }

    if (didPrune) {
      state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
        (el) => el.isConnected && isEligibleReadableElement(el),
      );
      this.deps.onDomMutated?.();
    }

    if (restoreStateChanged && state.restoreCacheOnly) {
      emitRestoreState();
    }
  }

  scheduleFlush(): void {
    const { state, config } = this.deps;
    if (this.flushTimer || state.activeBatches >= config.maxConcurrent) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.drainQueue();
    }, FLUSH_DEBOUNCE_MS);
  }

  drainQueue(): void {
    const { state, config, renderer, batchExecutor, onNavigationMismatch } = this.deps;
    while (
      state.mode !== 'off' &&
      state.activeBatches < config.maxConcurrent &&
      state.pendingSet.size > 0
    ) {
      const liveUrl = normalizePageUrl(config.getPageUrl());
      if (state.sessionPageUrl && liveUrl && liveUrl !== state.sessionPageUrl) {
        onNavigationMismatch();
        return;
      }

      let prunedPendingRestore = false;
      for (const el of Array.from(state.pendingSet)) {
        if (!isEligibleReadableElement(el)) {
          if (this.teardownIneligibleElement(el)) {
            prunedPendingRestore = true;
          }
        }
      }
      if (prunedPendingRestore && state.restoreCacheOnly) {
        this.deps.emitRestoreState();
      }
      if (state.pendingSet.size === 0) break;

      const batch: HTMLElement[] = [];
      let batchChars = 0;

      if (state.restoreCacheOnly) {
        this.fulfillPendingFromMemoryCache(false);
        if (state.pendingSet.size === 0) break;
        for (const el of state.pendingSet) {
          const textLen = extractFormattedSourceText(el).length;
          if (
            batch.length > 0 &&
            (batch.length >= config.batchSize || batchChars + textLen > config.maxBatchChars)
          ) {
            break;
          }
          batch.push(el);
          batchChars += textLen;
        }
        if (batch.length === 0) break;

        for (const el of batch) {
          state.pendingSet.delete(el);
          state.inFlightSet.add(el);
        }
        void batchExecutor.runBatch(batch, { cacheOnly: true });
        continue;
      }

      for (const el of Array.from(state.pendingSet)) {
        if (!isNearViewport(el, renderer.getBlock(el))) {
          state.pendingSet.delete(el);
          // Preserve state.bypassElements membership when deferring an offscreen forced-retranslation block
          renderer.removeBlockAndResetSource(el);
          clearTrackedSource(state, el);
          this.observeElement(el);
        }
      }
      if (state.pendingSet.size === 0) break;

      this.fulfillPendingFromMemoryCache(true);
      if (state.pendingSet.size === 0) break;

      let hasBypassCandidate = false;
      for (const el of state.pendingSet) {
        if (state.bypassElements.has(el)) {
          hasBypassCandidate = true;
          break;
        }
      }

      for (const el of state.pendingSet) {
        if (hasBypassCandidate && !state.bypassElements.has(el)) continue;
        const textLen = extractFormattedSourceText(el).length;
        if (
          batch.length > 0 &&
          (batch.length >= config.batchSize || batchChars + textLen > config.maxBatchChars)
        ) {
          break;
        }
        batch.push(el);
        batchChars += textLen;
      }

      if (batch.length === 0) break;

      for (const el of batch) {
        state.pendingSet.delete(el);
        state.bypassElements.delete(el);
        state.inFlightSet.add(el);
        renderer.renderTranslation(
          el,
          TRANSLATING_PLACEHOLDER,
          { loading: true, streaming: false, isError: false },
          state.mode,
        );
      }
      this.syncImmediatePrecedingBlockFreshness(batch);
      void batchExecutor.runBatch(batch, hasBypassCandidate ? { bypassCache: true } : {});
    }
  }

  private createIntersectionObserver(): IntersectionObserver {
    return new IntersectionObserver(
      (entries) => {
        if (this.deps.state.mode === 'off') return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer?.unobserve(el);
          this.handleVisibleBlock(el);
        }
      },
      { rootMargin: '240px 0px' },
    );
  }

  private createMutationHub(): DocumentMutationHub {
    return new DocumentMutationHub({
      onMutations: (mutations) => {
        this.handleMutations(mutations);
      },
      onShadowRootRemoved: (shadowRoot) => {
        this.handleShadowRootRemoved(shadowRoot);
      },
      onSlotChange: (slot, shadowRoot) => {
        this.handleSlotChange(slot, shadowRoot);
      },
      onDocumentRootStyleChange: () => {
        this.revalidateTrackedButtonTableCells();
      },
    });
  }

  private hasHostButtonDescendant(el: HTMLElement): boolean {
    if (el.firstElementChild === null || el.querySelector('button') === null) {
      return false;
    }
    for (const btn of Array.from(el.querySelectorAll('button'))) {
      if (btn.closest('.lr-bilingual-block') === null) {
        return true;
      }
    }
    return false;
  }

  private revalidateTrackedButtonTableCells(): void {
    const { state, emitRestoreState } = this.deps;
    if (state.mode === 'off') return;

    let didTeardown = false;
    let restoreStateChanged = false;
    for (const candidate of this.collectTrackedCandidates()) {
      if (!this.hasHostButtonDescendant(candidate)) {
        continue;
      }
      if (!candidate.isConnected || !isEligibleReadableElement(candidate)) {
        didTeardown = true;
        if (this.teardownIneligibleElement(candidate)) {
          restoreStateChanged = true;
        }
      }
    }

    if (didTeardown) {
      state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
        (el) => el.isConnected && isEligibleReadableElement(el),
      );
      if (restoreStateChanged && state.restoreCacheOnly) {
        emitRestoreState();
      }
      this.deps.onDomMutated?.();
    }
  }

  private handleShadowRootRemoved(shadowRoot: ShadowRoot): void {
    const { state, renderer, emitRestoreState } = this.deps;
    if (state.mode === 'off') {
      renderer.cleanupShadowRoot(shadowRoot);
      return;
    }

    let restoreStateChanged = false;
    for (const candidate of this.collectTrackedCandidates()) {
      if (
        candidate.getRootNode() === shadowRoot ||
        renderer.getBlock(candidate)?.getRootNode() === shadowRoot ||
        isComposedDescendant(shadowRoot.host, candidate)
      ) {
        if (
          candidate.getRootNode() === shadowRoot ||
          !candidate.isConnected ||
          !isEligibleReadableElement(candidate)
        ) {
          if (this.teardownIneligibleElement(candidate)) {
            restoreStateChanged = true;
          }
        }
      }
    }

    state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
      (el) =>
        el.getRootNode() !== shadowRoot &&
        el.isConnected &&
        isEligibleReadableElement(el),
    );
    renderer.cleanupShadowRoot(shadowRoot);
    if (restoreStateChanged && state.restoreCacheOnly) {
      emitRestoreState();
    }
  }

  private handleSlotChange(slot: HTMLSlotElement, shadowRoot: ShadowRoot): void {
    const { state, renderer } = this.deps;
    if (state.mode === 'off') return;

    this.pruneDisconnectedBlocks();

    for (const sourceEl of Array.from(renderer.getRenderedBlocks().keys())) {
      if (
        sourceEl.getRootNode() === shadowRoot ||
        sourceEl.parentElement === shadowRoot.host ||
        isComposedDescendant(shadowRoot.host, sourceEl)
      ) {
        renderer.syncMirroredSlotAttribute(sourceEl);
      }
    }

    for (const sourceEl of Array.from(state.sourceTextByElement.keys())) {
      if (sourceEl.getRootNode() === shadowRoot && sourceEl.contains(slot)) {
        this.recheckSingleSourceBlock(sourceEl);
      }
    }

    this.observeReadableBlocks();
  }

  teardownIneligibleElement(el: HTMLElement): boolean {
    return teardownTrackedElement(
      this.deps.state,
      this.deps.renderer,
      el,
      (target) => this.unobserveElement(target),
      this.textUpdateTimers,
    );
  }

  private collectTrackedCandidates(): Set<HTMLElement> {
    const { state, renderer } = this.deps;
    const candidates = new Set<HTMLElement>();
    for (const el of state.sourceTextByElement.keys()) candidates.add(el);
    for (const el of state.observedSet) candidates.add(el);
    for (const el of state.pendingSet) candidates.add(el);
    for (const el of state.inFlightSet) candidates.add(el);
    for (const el of renderer.getRenderedBlocks().keys()) candidates.add(el);
    for (const el of state.uncachedRestoredSet) candidates.add(el);
    for (const el of this.textUpdateTimers.keys()) candidates.add(el);
    return candidates;
  }

  private clearBlockStaleFlag(sourceEl: HTMLElement): void {
    const block = this.deps.renderer.getBlock(sourceEl);
    if (block && block.dataset.lrStale !== undefined) {
      delete block.dataset.lrStale;
    }
  }

  private syncImmediatePrecedingBlockFreshness(batch: HTMLElement[]): void {
    syncImmediatePrecedingBlockFreshness(
      batch,
      this.deps.state,
      this.deps.renderer,
      this.deps.emitRestoreState,
      (el) => this.teardownIneligibleElement(el),
    );
  }

  private lookupCachedEntry(formattedText: string, legacyIdentity: string | undefined) {
    const { state, config, memoryCache } = this.deps;
    const pageUrl = state.sessionPageUrl || normalizePageUrl(config.getPageUrl());
    const domain = resolveBatchArticleDomain(state.orderedReadableBlocks, [formattedText]);
    const glossarySig = memoryCache.resolveGlossarySig(
      formattedText,
      pageUrl,
      state.sessionTranslationStyle,
      domain,
    );
    return memoryCache.get(formattedText, legacyIdentity, state.sessionTranslationStyle, {
      glossarySig,
    });
  }

  private handleVisibleBlock(el: HTMLElement): void {
    const { state, renderer } = this.deps;
    if (state.mode === 'off' || !el.isConnected) return;
    if (!isEligibleReadableElement(el)) {
      if (this.teardownIneligibleElement(el) && state.restoreCacheOnly) {
        this.deps.emitRestoreState();
      }
      return;
    }
    const existingBlock = renderer.getBlock(el);
    if ((existingBlock && existingBlock.isConnected) || state.inFlightSet.has(el)) return;
    const { formattedText: text, legacyIdentity, revision } = getElementSourceSnapshot(
      el,
      state.sessionTranslationStyle,
    );
    if (!text) return;
    setTrackedSource(state, el, text, revision);
    if (!state.bypassElements.has(el)) {
      const cached = this.lookupCachedEntry(text, legacyIdentity);
      if (cached) {
        setRenderedSource(state, el, text, revision);
        renderer.renderTranslation(
          el,
          cached.text,
          buildCachedRenderState(cached),
          state.mode,
        );
        this.clearBlockStaleFlag(el);
        return;
      }
    }
    state.pendingSet.add(el);
    this.scheduleFlush();
  }

  private fulfillPendingFromMemoryCache(skipBypass: boolean): void {
    const { state, renderer, emitRestoreState } = this.deps;
    let restoreStateChanged = false;
    for (const el of Array.from(state.pendingSet)) {
      if (skipBypass && state.bypassElements.has(el)) continue;
      const { formattedText, legacyIdentity, revision } = getElementSourceSnapshot(
        el,
        state.sessionTranslationStyle,
      );
      if (!formattedText) continue;
      const cached = this.lookupCachedEntry(formattedText, legacyIdentity);
      if (!cached) continue;
      state.pendingSet.delete(el);
      setTrackedSource(state, el, formattedText, revision);
      setRenderedSource(state, el, formattedText, revision);
      if (state.uncachedRestoredSet.delete(el) && state.restoreCacheOnly) {
        restoreStateChanged = true;
      }
      renderer.renderTranslation(
        el,
        cached.text,
        buildCachedRenderState(cached),
        state.mode,
      );
      this.clearBlockStaleFlag(el);
    }
    if (restoreStateChanged) {
      emitRestoreState();
    }
  }

  private isOwnUiNode(node: Node | null): boolean {
    if (!node) return false;
    const el = node instanceof Element ? node : node.parentElement;
    if (!el) return false;
    return isOwnedShadowStyle(el) || closestComposed(el, OWN_UI_SELECTOR) !== null;
  }

  private isOwnUiRootOrMarker(node: Node | null): boolean {
    return node instanceof Element && (isOwnedShadowStyle(node) || node.matches(OWN_UI_SELECTOR));
  }

  private hasAnyTrackedCandidate(): boolean {
    const { state, renderer } = this.deps;
    return (
      state.sourceTextByElement.size > 0 ||
      state.observedSet.size > 0 ||
      state.pendingSet.size > 0 ||
      state.inFlightSet.size > 0 ||
      renderer.getRenderedBlocks().size > 0 ||
      state.uncachedRestoredSet.size > 0 ||
      this.textUpdateTimers.size > 0
    );
  }

  private isTrackedCandidate(el: HTMLElement): boolean {
    const { state, renderer } = this.deps;
    return (
      state.sourceTextByElement.has(el) ||
      state.observedSet.has(el) ||
      state.pendingSet.has(el) ||
      state.inFlightSet.has(el) ||
      renderer.hasBlock(el) ||
      state.uncachedRestoredSet.has(el) ||
      this.textUpdateTimers.has(el)
    );
  }

  private containsTrackedCandidate(
    node: Element,
    getTrackedCandidates: () => Set<HTMLElement>,
  ): boolean {
    if (!this.hasAnyTrackedCandidate() || (node.firstElementChild === null && !node.shadowRoot)) {
      return false;
    }
    for (const candidate of getTrackedCandidates()) {
      if (isComposedDescendant(node, candidate)) {
        return true;
      }
    }
    return false;
  }

  private findTrackedSourceForNode(node: Node | null): HTMLElement | null {
    const { state } = this.deps;
    let cur: Node | null = node;
    while (cur) {
      if (cur instanceof HTMLElement && state.sourceTextByElement.has(cur)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  private recheckSingleSourceBlock(sourceEl: HTMLElement): void {
    const { state, renderer, emitRestoreState } = this.deps;
    if (state.mode === 'off' || !state.sourceTextByElement.has(sourceEl)) return;
    if (!isEligibleReadableElement(sourceEl)) {
      if (this.teardownIneligibleElement(sourceEl) && state.restoreCacheOnly) {
        emitRestoreState();
      }
      return;
    }
    if (state.inFlightSet.has(sourceEl) || state.pendingSet.has(sourceEl)) {
      return;
    }

    const prevRevision = state.sourceRevisionByElement.get(sourceEl) ?? '';
    const existingBlock = renderer.getBlock(sourceEl);
    const blockDetached = Boolean(existingBlock && !existingBlock.isConnected);
    const {
      formattedText: nextText,
      legacyIdentity: nextLegacy,
      revision: nextRevision,
    } = getElementSourceSnapshot(sourceEl, state.sessionTranslationStyle);

    if (!nextText || !isTranslatableElementText(sourceEl, nextText)) {
      if (existingBlock) {
        renderer.removeBlockAndResetSource(sourceEl);
      }
      clearTrackedSource(state, sourceEl);
      this.unobserveElement(sourceEl);
      return;
    }

    if (nextRevision === prevRevision && !blockDetached) {
      if (existingBlock && existingBlock.isConnected) {
        if (nextRevision === state.renderedRevisionByElement.get(sourceEl)) {
          this.clearBlockStaleFlag(sourceEl);
        }
        // Reapply visibility even when prose text is unchanged (e.g., icon-only button added/removed)
        renderer.applyModeToBlock(sourceEl, existingBlock, state.mode);
      }
      return;
    }

    const cached = this.lookupCachedEntry(nextText, nextLegacy);
    if (state.restoreCacheOnly) {
      if (cached) {
        setTrackedSource(state, sourceEl, nextText, nextRevision);
        setRenderedSource(state, sourceEl, nextText, nextRevision);
        if (state.uncachedRestoredSet.delete(sourceEl)) {
          emitRestoreState();
        }
        renderer.renderTranslation(
          sourceEl,
          cached.text,
          buildCachedRenderState(cached),
          state.mode,
        );
        this.clearBlockStaleFlag(sourceEl);
      } else {
        // Keep 0-token invariant: unhide updated source and mark as uncached for optional continuation
        renderer.removeBlockAndResetSource(sourceEl);
        setTrackedSource(state, sourceEl, nextText, nextRevision);
        if (!state.uncachedRestoredSet.has(sourceEl)) {
          state.uncachedRestoredSet.add(sourceEl);
          emitRestoreState();
        }
      }
      return;
    }

    if (cached) {
      setTrackedSource(state, sourceEl, nextText, nextRevision);
      setRenderedSource(state, sourceEl, nextText, nextRevision);
      renderer.renderTranslation(
        sourceEl,
        cached.text,
        buildCachedRenderState(cached),
        state.mode,
      );
      this.clearBlockStaleFlag(sourceEl);
      return;
    }

    if (!isNearViewport(sourceEl, existingBlock)) {
      // Defer offscreen re-translation until the element intersects the viewport again
      renderer.removeBlockAndResetSource(sourceEl);
      clearTrackedSource(state, sourceEl);
      this.observeElement(sourceEl);
      return;
    }

    setTrackedSource(state, sourceEl, nextText, nextRevision);
    state.pendingSet.add(sourceEl);
    this.scheduleFlush();
  }

  private scheduleTextUpdateFor(sourceEl: HTMLElement): void {
    const existing = this.textUpdateTimers.get(sourceEl);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.textUpdateTimers.delete(sourceEl);
      this.recheckSingleSourceBlock(sourceEl);
    }, TEXT_UPDATE_DEBOUNCE_MS);
    this.textUpdateTimers.set(sourceEl, timer);
  }

  private handleMutations(mutations: MutationRecord[]): void {
    const { state, renderer, emitRestoreState } = this.deps;
    if (state.mode === 'off' || typeof Element === 'undefined') return;
    let hasExternalAddition = false;
    let hasExternalRemoval = false;
    let shouldSyncShadowRoots = false;
    const updatedTrackedSources = new Set<HTMLElement>();
    let trackedCandidates: Set<HTMLElement> | null = null;
    const getTrackedCandidates = (): Set<HTMLElement> => {
      if (!trackedCandidates) {
        trackedCandidates = this.collectTrackedCandidates();
      }
      return trackedCandidates;
    };

    for (const mutation of mutations) {
      if (this.isOwnUiNode(mutation.target)) continue;

      if (mutation.type === 'attributes') {
        if (mutation.target instanceof Element) {
          shouldSyncShadowRoots = true;
          const target = mutation.target;
          const attrName = mutation.attributeName ?? '';
          const isHiddenAttr = attrName === 'hidden' || attrName === 'aria-hidden';
          const isDetailsOpenAttr = attrName === 'open';
          const isAriaExpandedAttr = attrName === 'aria-expanded';
          const isStyleOrClassAttr = attrName === 'style' || attrName === 'class';
          const isSlotAttr = attrName === 'slot';

          // 1. Ancestor-to-descendant invalidation (plus aria-expanded sibling CSS invalidation)
          let didInvalidate = false;
          let restoreStateChanged = false;
          for (const candidate of this.collectTrackedCandidates()) {
            if (isAriaExpandedAttr || isComposedDescendant(target, candidate)) {
              if (!isEligibleReadableElement(candidate)) {
                didInvalidate = true;
                if (this.teardownIneligibleElement(candidate)) {
                  restoreStateChanged = true;
                }
              }
            }
          }
          if (didInvalidate) {
            trackedCandidates = null;
            state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
              (el) => el.isConnected && isEligibleReadableElement(el),
            );
            if (restoreStateChanged && state.restoreCacheOnly) {
              emitRestoreState();
            }
            this.deps.onDomMutated?.();
          }

          if (isSlotAttr && target instanceof HTMLElement && renderer.hasBlock(target)) {
            renderer.syncMirroredSlotAttribute(target);
          }

          // 2. Route descendant control or inline hidden/visibility attribute mutations to tracked ancestor
          const trackedAncestor = this.findTrackedSourceForNode(target);
          if (trackedAncestor) {
            if (isHiddenAttr) {
              const ancestorBlock = renderer.getBlock(trackedAncestor);
              if (ancestorBlock) {
                ancestorBlock.dataset.lrStale = 'true';
              }
              updatedTrackedSources.add(trackedAncestor);
            } else if (isDetailsOpenAttr || isAriaExpandedAttr || isStyleOrClassAttr) {
              const prevRev = state.sourceRevisionByElement.get(trackedAncestor);
              const liveRev = getElementSourceSnapshot(
                trackedAncestor,
                state.sessionTranslationStyle,
              ).revision;
              if (
                (prevRev !== undefined && liveRev !== prevRev) ||
                (isStyleOrClassAttr && !isEligibleReadableElement(trackedAncestor))
              ) {
                const ancestorBlock = renderer.getBlock(trackedAncestor);
                if (ancestorBlock) {
                  ancestorBlock.dataset.lrStale = 'true';
                }
                updatedTrackedSources.add(trackedAncestor);
              }
            } else {
              updatedTrackedSources.add(trackedAncestor);
            }
          }

          // 3. Rediscover blocks that transitioned from ineligible -> eligible (e.g., unhidden or details opened)
          if (isHiddenAttr) {
            if (closestComposed(target, '[hidden], [aria-hidden="true"]') === null) {
              hasExternalAddition = true;
            }
          } else if (isDetailsOpenAttr) {
            if (target.tagName.toUpperCase() !== 'DETAILS' || target.hasAttribute('open')) {
              hasExternalAddition = true;
            }
          } else if (isAriaExpandedAttr) {
            if (target.getAttribute('aria-expanded')?.trim().toLowerCase() !== 'false') {
              hasExternalAddition = true;
            }
          } else if (isStyleOrClassAttr) {
            if (
              !trackedAncestor &&
              !(target instanceof HTMLElement && this.isTrackedCandidate(target)) &&
              !isElementHidden(target)
            ) {
              hasExternalAddition = true;
            }
          } else {
            hasExternalAddition = true;
          }
        }
        continue;
      }

      if (mutation.type === 'characterData') {
        const tracked = this.findTrackedSourceForNode(mutation.target);
        if (tracked) {
          updatedTrackedSources.add(tracked);
        } else {
          hasExternalAddition = true;
        }
        continue;
      }

      if (mutation.type !== 'childList') continue;

      const trackedTarget = this.findTrackedSourceForNode(mutation.target);
      if (trackedTarget) {
        const hasExternalChildChange =
          Array.from(mutation.addedNodes).some((n) => !this.isOwnUiNode(n)) ||
          Array.from(mutation.removedNodes).some((n) => !this.isOwnUiRootOrMarker(n));
        if (hasExternalChildChange) {
          updatedTrackedSources.add(trackedTarget);
        }
      }

      if (mutation.addedNodes.length > 0) {
        for (const added of Array.from(mutation.addedNodes)) {
          if (this.isOwnUiNode(added)) continue;
          shouldSyncShadowRoots = true;
          if (
            added instanceof Element ||
            (added.nodeType === Node.TEXT_NODE && (added.textContent?.trim().length ?? 0) > 0)
          ) {
            hasExternalAddition = true;
            break;
          }
        }
      }

      if (mutation.removedNodes.length > 0) {
        for (const removed of Array.from(mutation.removedNodes)) {
          if (!(removed instanceof Element)) continue;
          if (!this.isOwnUiNode(removed)) {
            shouldSyncShadowRoots = true;
          }
          // Check tracked sources/subtrees before current-ancestry UI filtering so sources
          // reparented into #luminaread-root or .lr-bilingual-block decoys are still pruned.
          if (
            (removed instanceof HTMLElement && this.isTrackedCandidate(removed)) ||
            !this.isOwnUiNode(removed) ||
            this.containsTrackedCandidate(removed, getTrackedCandidates)
          ) {
            hasExternalRemoval = true;
            break;
          }
        }
      }
    }

    if (shouldSyncShadowRoots && document.body) {
      this.mutationHub?.syncShadowRoots(document.body);
    }

    if (hasExternalRemoval) {
      this.pruneDisconnectedBlocks();
      this.deps.onDomMutated?.();
    }

    let didTeardownUpdated = false;
    let restoreStateChangedOnUpdate = false;
    for (const sourceEl of updatedTrackedSources) {
      if (!sourceEl.isConnected || !isEligibleReadableElement(sourceEl)) {
        didTeardownUpdated = true;
        if (this.teardownIneligibleElement(sourceEl)) {
          restoreStateChangedOnUpdate = true;
        }
        continue;
      }
      this.scheduleTextUpdateFor(sourceEl);
    }
    if (didTeardownUpdated) {
      state.orderedReadableBlocks = state.orderedReadableBlocks.filter(
        (el) => el.isConnected && isEligibleReadableElement(el),
      );
      if (restoreStateChangedOnUpdate && state.restoreCacheOnly) {
        emitRestoreState();
      }
      this.deps.onDomMutated?.();
    }

    if (!hasExternalAddition) return;
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
    }
    this.mutationTimer = setTimeout(() => {
      this.mutationTimer = null;
      if (document.body) {
        this.mutationHub?.syncShadowRoots(document.body);
      }
      this.observeReadableBlocks();
      this.deps.onDomMutated?.();
    }, MUTATION_DEBOUNCE_MS);
  }
}
