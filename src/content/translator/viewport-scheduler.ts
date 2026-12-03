import { normalizePageUrl } from '../../shared/utils/url';
import type { BatchExecutor } from './batch-executor';
import {
  collectReadableBlocks,
  extractFormattedSourceText,
  getElementSourceSnapshot,
  isEligibleReadableElement,
  isNearViewport,
  isTranslatableElementText,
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
  type TranslatorBatchConfig,
  type TranslatorRuntimeState,
} from './types';

export interface ViewportSchedulerDeps {
  readonly state: TranslatorRuntimeState;
  readonly config: TranslatorBatchConfig;
  readonly memoryCache: TranslationMemoryCache;
  readonly renderer: DomRenderer;
  readonly batchExecutor: BatchExecutor;
  readonly emitRestoreState: () => void;
  readonly onNavigationMismatch: () => void;
}

/**
 * Coordinates IntersectionObserver viewport detection, MutationObserver SPA tracking,
 * control attribute invalidation, offscreen deferral, and bounded batch queue draining.
 */
export class ViewportScheduler {
  private readonly deps: ViewportSchedulerDeps;
  private observer: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly textUpdateTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  constructor(deps: ViewportSchedulerDeps) {
    this.deps = deps;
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

  cleanupTimersAndObservers(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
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
      this.mutationObserver = this.createMutationObserver();
    }
  }

  ensureObserversAttached(): void {
    if (!this.observer) {
      this.observer = this.createIntersectionObserver();
    }
    if (!this.mutationObserver && typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationObserver = this.createMutationObserver();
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
    const { state, renderer, emitRestoreState } = this.deps;
    let restoreStateChanged = false;

    for (const [sourceEl] of renderer.getEntries()) {
      if (sourceEl.isConnected) continue;
      renderer.removeBlockAndResetSource(sourceEl);
      clearTrackedSource(state, sourceEl);
      const pendingTimer = this.textUpdateTimers.get(sourceEl);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.textUpdateTimers.delete(sourceEl);
      }
      this.unobserveElement(sourceEl);
      state.pendingSet.delete(sourceEl);
      state.inFlightSet.delete(sourceEl);
      if (state.uncachedRestoredSet.delete(sourceEl)) {
        restoreStateChanged = true;
      }
    }

    for (const sourceEl of Array.from(state.observedSet)) {
      if (sourceEl.isConnected) continue;
      this.unobserveElement(sourceEl);
      state.pendingSet.delete(sourceEl);
      state.inFlightSet.delete(sourceEl);
      clearTrackedSource(state, sourceEl);
      if (state.uncachedRestoredSet.delete(sourceEl)) {
        restoreStateChanged = true;
      }
    }

    for (const sourceEl of Array.from(state.uncachedRestoredSet)) {
      if (sourceEl.isConnected) continue;
      state.uncachedRestoredSet.delete(sourceEl);
      restoreStateChanged = true;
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

      for (const el of Array.from(state.pendingSet)) {
        if (!isEligibleReadableElement(el)) {
          state.pendingSet.delete(el);
          state.bypassElements.delete(el);
          renderer.removeBlockAndResetSource(el);
          clearTrackedSource(state, el);
        }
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

  private createMutationObserver(): MutationObserver {
    const mo = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });
    if (document.body) {
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['contenteditable', 'type', 'form'],
      });
    }
    return mo;
  }

  private handleVisibleBlock(el: HTMLElement): void {
    const { state, memoryCache, renderer } = this.deps;
    if (state.mode === 'off' || !el.isConnected) return;
    const existingBlock = renderer.getBlock(el);
    if ((existingBlock && existingBlock.isConnected) || state.inFlightSet.has(el)) return;
    const { formattedText: text, legacyIdentity, revision } = getElementSourceSnapshot(
      el,
      state.sessionTranslationStyle,
    );
    if (!text) return;
    setTrackedSource(state, el, text, revision);
    if (!state.bypassElements.has(el)) {
      const cached = memoryCache.get(text, legacyIdentity, state.sessionTranslationStyle);
      if (cached) {
        setRenderedSource(state, el, text, revision);
        renderer.renderTranslation(
          el,
          cached.text,
          {
            loading: false,
            streaming: false,
            isError: false,
            enableHighlights: cached.markupFormat === 'v1-hl',
          },
          state.mode,
        );
        return;
      }
    }
    state.pendingSet.add(el);
    this.scheduleFlush();
  }

  private fulfillPendingFromMemoryCache(skipBypass: boolean): void {
    const { state, memoryCache, renderer, emitRestoreState } = this.deps;
    let restoreStateChanged = false;
    for (const el of Array.from(state.pendingSet)) {
      if (skipBypass && state.bypassElements.has(el)) continue;
      const { formattedText, legacyIdentity, revision } = getElementSourceSnapshot(
        el,
        state.sessionTranslationStyle,
      );
      if (!formattedText) continue;
      const cached = memoryCache.get(formattedText, legacyIdentity, state.sessionTranslationStyle);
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
        {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: cached.markupFormat === 'v1-hl',
        },
        state.mode,
      );
    }
    if (restoreStateChanged) {
      emitRestoreState();
    }
  }

  private isOwnUiNode(node: Node | null): boolean {
    if (!node) return false;
    const el = node instanceof Element ? node : node.parentElement;
    return el
      ? el.closest('#luminaread-root, .lr-bilingual-block, .lr-encounter-mark') !== null
      : false;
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
    const { state, memoryCache, renderer, emitRestoreState } = this.deps;
    if (state.mode === 'off') return;
    if (!isEligibleReadableElement(sourceEl)) {
      renderer.removeBlockAndResetSource(sourceEl);
      clearTrackedSource(state, sourceEl);
      this.unobserveElement(sourceEl);
      state.pendingSet.delete(sourceEl);
      if (state.uncachedRestoredSet.delete(sourceEl) && state.restoreCacheOnly) {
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
        // Reapply visibility even when prose text is unchanged (e.g., icon-only button added/removed)
        renderer.applyModeToBlock(sourceEl, existingBlock, state.mode);
      }
      return;
    }

    const cached = memoryCache.get(nextText, nextLegacy, state.sessionTranslationStyle);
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
          {
            loading: false,
            streaming: false,
            isError: false,
            enableHighlights: cached.markupFormat === 'v1-hl',
          },
          state.mode,
        );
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
        {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: cached.markupFormat === 'v1-hl',
        },
        state.mode,
      );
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
    const updatedTrackedSources = new Set<HTMLElement>();

    for (const mutation of mutations) {
      if (this.isOwnUiNode(mutation.target)) continue;

      if (mutation.type === 'attributes') {
        if (mutation.target instanceof HTMLElement) {
          // 1. Ancestor-to-descendant invalidation (e.g., ancestor contenteditable toggled to true)
          for (const tracked of Array.from(state.sourceTextByElement.keys())) {
            if (tracked === mutation.target || mutation.target.contains(tracked)) {
              if (!isEligibleReadableElement(tracked)) {
                renderer.removeBlockAndResetSource(tracked);
                clearTrackedSource(state, tracked);
                this.unobserveElement(tracked);
                state.pendingSet.delete(tracked);
                if (state.uncachedRestoredSet.delete(tracked) && state.restoreCacheOnly) {
                  emitRestoreState();
                }
                const pendingTimer = this.textUpdateTimers.get(tracked);
                if (pendingTimer) {
                  clearTimeout(pendingTimer);
                  this.textUpdateTimers.delete(tracked);
                }
              }
            }
          }
          // 2. Route descendant control attribute mutations (e.g., <button type="submit"> / [form]) to tracked ancestor
          const trackedAncestor = this.findTrackedSourceForNode(mutation.target);
          if (trackedAncestor) {
            updatedTrackedSources.add(trackedAncestor);
          }
          // 3. Rediscover blocks that transitioned from ineligible -> eligible
          hasExternalAddition = true;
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
        const hasExternalChildChange = [
          ...Array.from(mutation.addedNodes),
          ...Array.from(mutation.removedNodes),
        ].some((n) => !this.isOwnUiNode(n));
        if (hasExternalChildChange) {
          updatedTrackedSources.add(trackedTarget);
        }
      }

      if (!hasExternalAddition && mutation.addedNodes.length > 0) {
        for (const added of Array.from(mutation.addedNodes)) {
          if (this.isOwnUiNode(added)) continue;
          if (
            added instanceof Element ||
            (added.nodeType === Node.TEXT_NODE && (added.textContent?.trim().length ?? 0) > 0)
          ) {
            hasExternalAddition = true;
            break;
          }
        }
      }

      if (!hasExternalRemoval && mutation.removedNodes.length > 0) {
        for (const removed of Array.from(mutation.removedNodes)) {
          if (this.isOwnUiNode(removed)) continue;
          if (removed instanceof Element) {
            hasExternalRemoval = true;
            break;
          }
        }
      }
    }

    if (hasExternalRemoval) {
      this.pruneDisconnectedBlocks();
    }

    for (const sourceEl of updatedTrackedSources) {
      this.scheduleTextUpdateFor(sourceEl);
    }

    if (!hasExternalAddition) return;
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
    }
    this.mutationTimer = setTimeout(() => {
      this.mutationTimer = null;
      this.observeReadableBlocks();
    }, MUTATION_DEBOUNCE_MS);
  }
}
