import type { PageTranslationMode } from '../shared/types/messages';
import type { BilingualStyle } from '../shared/types/settings';
import { isEnglishText } from '../shared/utils/text';

export interface BilingualTranslatorOptions {
  translateBatch: (texts: string[], pageTitle: string, signal: AbortSignal) => Promise<string[]>;
  style: BilingualStyle;
  batchSize?: number;
  maxConcurrent?: number;
}

const CANDIDATE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, dd, div';
const EXCLUDED_ANCESTORS =
  'nav, header, footer, aside, pre, code, script, style, noscript, svg, button, form, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block';
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const NEST_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DD']);
const LEAF_DIV_FORBIDDEN_CHILDREN =
  'p, div, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, table, pre, section, article, nav, header, footer, aside';
const INTERACTIVE_CHILDREN =
  'button, form, input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const NESTED_CONTAINER_CHILDREN = 'pre, ul, ol, table';
const EMBEDDED_MEDIA_SELECTOR = 'img, picture, video, audio, figure, iframe, canvas';
const IGNORED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);
const MUTATION_DEBOUNCE_MS = 180;

function hasEmbeddedMedia(el: HTMLElement): boolean {
  return Boolean(el.querySelector(EMBEDDED_MEDIA_SELECTOR));
}

function isValidNonZeroCssValue(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return !/^0+(?:\.0+)?(?:[a-z%]+)?$/i.test(trimmed);
}

function clearHiddenNested(el: HTMLElement): void {
  delete el.dataset.lrHiddenNested;
  el.style.removeProperty('--lr-source-font-size');
  el.style.removeProperty('--lr-source-line-height');
}

function extractSourceText(el: HTMLElement): string {
  // Exclude any previously injected bilingual block nested inside LI/TD/TH/DD or non-prose tags
  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (
      node instanceof Element &&
      (node.classList.contains('lr-bilingual-block') ||
        IGNORED_TEXT_TAGS.has(node.tagName.toUpperCase()))
    ) {
      continue;
    }
    text += node.textContent ?? '';
  }
  return text.replace(/\s+/g, ' ').trim();
}

function isTranslatableHeadingText(text: string): boolean {
  const latinMatches = text.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 3) return false;
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  return latinMatches.length / letterTotal >= 0.5;
}

function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  const rawAccepted: HTMLElement[] = [];

  for (const el of all) {
    if (el.closest(EXCLUDED_ANCESTORS)) continue;
    if (el.querySelector(INTERACTIVE_CHILDREN)) continue;
    if (el.querySelector(NESTED_CONTAINER_CHILDREN)) continue;

    if (el.tagName === 'DIV') {
      if (el.querySelector(LEAF_DIV_FORBIDDEN_CHILDREN)) continue;
      const text = extractSourceText(el);
      if (text.length < 25 || !isEnglishText(text)) continue;
      rawAccepted.push(el);
      continue;
    }

    if (HEADING_TAGS.has(el.tagName)) {
      if (el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
      const text = extractSourceText(el);
      if (!isTranslatableHeadingText(text)) continue;
      rawAccepted.push(el);
      continue;
    }

    // Skip container elements that wrap other block paragraphs to avoid duplicate translations
    if (el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
    const text = extractSourceText(el);
    if (text.length < 15) continue;
    if (!isEnglishText(text)) continue;
    rawAccepted.push(el);
  }

  // Deduplicate ancestors if a nested candidate (e.g. leaf div inside li/td) was already accepted
  const acceptedSet = new Set(rawAccepted);
  const ancestorsToDrop = new Set<HTMLElement>();
  for (const el of rawAccepted) {
    let parent = el.parentElement;
    while (parent) {
      if (acceptedSet.has(parent)) {
        ancestorsToDrop.add(parent);
      }
      parent = parent.parentElement;
    }
  }
  return rawAccepted.filter((el) => !ancestorsToDrop.has(el));
}

export class BilingualTranslator {
  private mode: PageTranslationMode = 'off';
  private style: BilingualStyle;
  private readonly batchSize: number;
  private readonly maxConcurrent: number;
  private readonly translateBatch: BilingualTranslatorOptions['translateBatch'];
  private readonly cache = new Map<string, string>();
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private readonly observedSet = new Set<HTMLElement>();
  private readonly pendingSet = new Set<HTMLElement>();
  private readonly inFlightSet = new Set<HTMLElement>();
  private activeBatches = 0;
  private observer: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private controller: AbortController | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BilingualTranslatorOptions) {
    this.translateBatch = options.translateBatch;
    this.style = options.style;
    this.batchSize = options.batchSize ?? 4;
    this.maxConcurrent = options.maxConcurrent ?? 2;
  }

  getMode(): PageTranslationMode {
    return this.mode;
  }

  isEnabled(): boolean {
    return this.mode !== 'off';
  }

  setStyle(style: BilingualStyle): void {
    this.style = style;
    for (const block of this.injectedBySource.values()) {
      block.dataset.lrStyle = style;
    }
  }

  setMode(mode: PageTranslationMode): void {
    if (mode === this.mode) return;

    if (mode === 'off') {
      this.cleanupActiveTranslation();
      return;
    }

    const wasOff = this.mode === 'off';
    this.mode = mode;

    if (wasOff) {
      this.startObservers();
      return;
    }

    // Switching 'bilingual' <-> 'chinese' updates already-rendered blocks in place with 0 LLM calls
    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      this.applyModeToBlock(sourceEl, block);
    }
  }

  toggle(preferred: 'bilingual' | 'chinese' = 'bilingual'): PageTranslationMode {
    if (this.mode === 'off') {
      this.setMode(preferred);
    } else {
      this.setMode('off');
    }
    return this.mode;
  }

  enable(): void {
    this.setMode('bilingual');
  }

  disable(): void {
    this.setMode('off');
  }

  destroy(): void {
    this.setMode('off');
    this.cache.clear();
  }

  private startObservers(): void {
    this.controller = new AbortController();
    this.observer = new IntersectionObserver(
      (entries) => {
        if (this.mode === 'off') return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer?.unobserve(el);
          this.handleVisibleBlock(el);
        }
      },
      { rootMargin: '240px 0px' },
    );

    this.observeReadableBlocks();

    if (typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationObserver = new MutationObserver((mutations) => {
        this.handleMutations(mutations);
      });
      this.mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
      });
    }
  }

  private cleanupActiveTranslation(): void {
    this.mode = 'off';
    this.controller?.abort();
    this.controller = null;
    this.observer?.disconnect();
    this.observer = null;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    this.pendingSet.clear();
    this.inFlightSet.clear();
    this.observedSet.clear();
    this.activeBatches = 0;

    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      block.remove();
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
    }
    this.injectedBySource.clear();

    for (const leftover of document.querySelectorAll<HTMLElement>(
      '[data-lr-hidden-source], [data-lr-hidden-nested]',
    )) {
      delete leftover.dataset.lrHiddenSource;
      clearHiddenNested(leftover);
    }
  }

  private pruneDisconnectedBlocks(): void {
    for (const [sourceEl, block] of Array.from(this.injectedBySource.entries())) {
      if (sourceEl.isConnected) continue;
      block.remove();
      this.injectedBySource.delete(sourceEl);
      this.observedSet.delete(sourceEl);
      this.pendingSet.delete(sourceEl);
      this.inFlightSet.delete(sourceEl);
      this.observer?.unobserve(sourceEl);
    }

    for (const sourceEl of Array.from(this.observedSet)) {
      if (sourceEl.isConnected) continue;
      this.observedSet.delete(sourceEl);
      this.pendingSet.delete(sourceEl);
      this.inFlightSet.delete(sourceEl);
      this.observer?.unobserve(sourceEl);
    }
  }

  private observeReadableBlocks(): void {
    if (this.mode === 'off' || !this.observer) return;
    this.pruneDisconnectedBlocks();
    const blocks = collectReadableBlocks(document.body);
    for (const el of blocks) {
      if (
        this.observedSet.has(el) ||
        this.injectedBySource.has(el) ||
        this.inFlightSet.has(el) ||
        this.pendingSet.has(el)
      ) {
        continue;
      }
      this.observedSet.add(el);
      this.observer.observe(el);
    }
  }

  private isOwnUiNode(node: Node | null): boolean {
    if (!node) return false;
    const el = node instanceof Element ? node : node.parentElement;
    return el ? el.closest('#luminaread-root, .lr-bilingual-block') !== null : false;
  }

  private handleMutations(mutations: MutationRecord[]): void {
    if (this.mode === 'off') return;
    let hasExternalAddition = false;
    let hasExternalRemoval = false;

    for (const mutation of mutations) {
      if (mutation.type !== 'childList') continue;
      if (this.isOwnUiNode(mutation.target)) continue;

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

      if (hasExternalAddition && hasExternalRemoval) break;
    }

    if (hasExternalRemoval) {
      this.pruneDisconnectedBlocks();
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

  private handleVisibleBlock(el: HTMLElement): void {
    if (this.mode === 'off' || !el.isConnected) return;
    if (this.injectedBySource.has(el) || this.inFlightSet.has(el)) return;
    const text = extractSourceText(el);
    const cached = this.cache.get(text);
    if (cached) {
      this.renderTranslation(el, cached, false);
      return;
    }
    this.pendingSet.add(el);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.activeBatches >= this.maxConcurrent) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.drainQueue();
    }, 30);
  }

  private drainQueue(): void {
    while (this.mode !== 'off' && this.activeBatches < this.maxConcurrent && this.pendingSet.size > 0) {
      const batch = Array.from(this.pendingSet).slice(0, this.batchSize);
      for (const el of batch) {
        this.pendingSet.delete(el);
        this.inFlightSet.add(el);
        this.renderTranslation(el, '翻译中…', true);
      }
      void this.runBatch(batch);
    }
  }

  private async runBatch(batch: HTMLElement[]): Promise<void> {
    if (this.mode === 'off' || !this.controller) return;
    const signal = this.controller.signal;
    const texts = batch.map((el) => extractSourceText(el));
    this.activeBatches += 1;

    try {
      const translations = await this.translateBatch(texts, document.title || '', signal);
      if (signal.aborted || !this.isEnabled()) return;

      batch.forEach((el, idx) => {
        this.inFlightSet.delete(el);
        const translated = translations[idx]?.trim();
        if (translated) {
          this.cache.set(texts[idx], translated);
          if (el.isConnected) {
            this.renderTranslation(el, translated, false);
          }
        } else if (el.isConnected) {
          this.renderTranslation(el, '（该段译文暂缺，可重试）', false, true);
        }
      });
    } catch (err) {
      if (signal.aborted || !this.isEnabled()) return;
      const msg = err instanceof Error ? err.message : '翻译请求失败';
      batch.forEach((el) => {
        this.inFlightSet.delete(el);
        if (el.isConnected) {
          this.renderTranslation(el, `翻译暂不可用：${msg}`, false, true);
        }
      });
    } finally {
      this.activeBatches = Math.max(0, this.activeBatches - 1);
      if (!signal.aborted && this.isEnabled() && this.pendingSet.size > 0) {
        this.drainQueue();
      }
    }
  }

  private applyModeToBlock(sourceEl: HTMLElement, block: HTMLElement): void {
    const isLoading = block.dataset.lrLoading === 'true';
    const isError = block.dataset.lrError === 'true';
    const effectiveMode: 'bilingual' | 'chinese' =
      this.mode === 'chinese' && !isLoading && !isError && !hasEmbeddedMedia(sourceEl)
        ? 'chinese'
        : 'bilingual';

    block.dataset.lrMode = effectiveMode;
    block.dataset.lrTag = sourceEl.tagName.toLowerCase();

    if (effectiveMode === 'chinese') {
      if (NEST_INSIDE_TAGS.has(sourceEl.tagName)) {
        delete sourceEl.dataset.lrHiddenSource;
        if (sourceEl.dataset.lrHiddenNested !== 'true') {
          const cs = window.getComputedStyle(sourceEl);
          if (isValidNonZeroCssValue(cs.fontSize)) {
            sourceEl.style.setProperty('--lr-source-font-size', cs.fontSize);
          }
          if (isValidNonZeroCssValue(cs.lineHeight)) {
            sourceEl.style.setProperty('--lr-source-line-height', cs.lineHeight);
          }
          sourceEl.dataset.lrHiddenNested = 'true';
        }
      } else {
        clearHiddenNested(sourceEl);
        sourceEl.dataset.lrHiddenSource = 'true';
      }
    } else {
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
    }
  }

  private renderTranslation(
    sourceEl: HTMLElement,
    text: string,
    loading: boolean,
    isError = false,
  ): void {
    let block = this.injectedBySource.get(sourceEl);
    if (!block) {
      block = document.createElement('div');
      block.className = 'lr-bilingual-block';
      block.dataset.lrStyle = this.style;
      block.setAttribute('lang', 'zh-CN');
      if (NEST_INSIDE_TAGS.has(sourceEl.tagName)) {
        sourceEl.appendChild(block);
      } else {
        sourceEl.insertAdjacentElement('afterend', block);
      }
      this.injectedBySource.set(sourceEl, block);
    }
    block.dataset.lrLoading = loading ? 'true' : 'false';
    block.dataset.lrError = isError ? 'true' : 'false';
    block.textContent = text;
    this.applyModeToBlock(sourceEl, block);
  }
}
