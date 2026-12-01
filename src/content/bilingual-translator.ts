import type { PageTranslationMode } from '../shared/types/messages';
import type { BilingualStyle } from '../shared/types/settings';
import { isEnglishText } from '../shared/utils/text';

export type BatchProgressCallback = (index: number, text: string, done: boolean) => void;

export interface BilingualTranslatorOptions {
  translateBatch?: (texts: string[], pageTitle: string, signal: AbortSignal) => Promise<string[]>;
  translateBatchStream?: (
    texts: string[],
    pageTitle: string,
    signal: AbortSignal,
    onProgress: BatchProgressCallback,
  ) => Promise<string[]>;
  style: BilingualStyle;
  batchSize?: number;
  maxBatchChars?: number;
  maxConcurrent?: number;
}

interface RenderTranslationState {
  loading: boolean;
  streaming: boolean;
  isError: boolean;
}

const CANDIDATE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, dd, div';
const EXCLUDED_ANCESTORS =
  'nav, header, footer, aside, pre, code, script, style, noscript, svg, button, form, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block';
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const NEST_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DD']);
const LEAF_DIV_FORBIDDEN_CHILDREN =
  'p, div, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, table, pre, section, article, nav, header, footer, aside';
const FORM_CONTROL_CHILDREN =
  'form, input, textarea, select, button[type="submit"], button[type="reset"], [contenteditable]:not([contenteditable="false"])';
const NESTED_CONTAINER_CHILDREN = 'pre, ul, ol, table';
const EMBEDDED_MEDIA_SELECTOR = 'img, picture, video, audio, figure, iframe, canvas';
const IGNORED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);

const DEFAULT_BATCH_SIZE = 18;
const DEFAULT_MAX_BATCH_CHARS = 3500;
const DEFAULT_MAX_CONCURRENT = 2;
const FLUSH_DEBOUNCE_MS = 60;
const MUTATION_DEBOUNCE_MS = 180;
const MIN_NON_BUTTON_TEXT_CHARS = 8;

function hasEmbeddedMedia(el: HTMLElement): boolean {
  return Boolean(el.querySelector(EMBEDDED_MEDIA_SELECTOR));
}

function isValidNonZeroCssValue(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return !/^0+(?:\.0+)?(?:[a-z%]+)?$/i.test(trimmed);
}

function clearTypographyVars(el: HTMLElement): void {
  el.style.removeProperty('--lr-source-font-size');
  el.style.removeProperty('--lr-source-line-height');
  el.style.removeProperty('--lr-source-font-weight');
}

function clearHiddenNested(el: HTMLElement): void {
  delete el.dataset.lrHiddenNested;
  clearTypographyVars(el);
}

function shouldNestInside(sourceEl: HTMLElement): boolean {
  if (NEST_INSIDE_TAGS.has(sourceEl.tagName)) return true;
  const parent = sourceEl.parentElement;
  if (!parent) return false;
  const pcs = window.getComputedStyle(parent);
  if (pcs.display === 'grid' || pcs.display === 'inline-grid') return true;
  if (
    (pcs.display === 'flex' || pcs.display === 'inline-flex') &&
    (!pcs.flexDirection || pcs.flexDirection.startsWith('row'))
  ) {
    return true;
  }
  return false;
}

function collectTextFromChildren(root: Node, excludeButtons: boolean): string {
  let text = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        IGNORED_TEXT_TAGS.has(tag) ||
        (excludeButtons && tag === 'BUTTON')
      ) {
        continue;
      }
      text += collectTextFromChildren(node, excludeButtons);
    } else if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? '';
    }
  }
  return text;
}

function extractSourceText(el: HTMLElement): string {
  // Exclude any previously injected bilingual block nested inside LI/TD/TH/DD or flex/grid containers
  return collectTextFromChildren(el, false).replace(/\s+/g, ' ').trim();
}

function extractTextExcludingButtons(el: HTMLElement): string {
  return collectTextFromChildren(el, true).replace(/\s+/g, ' ').trim();
}

function collectFormattedChildren(root: Node, plainLength: number, inBold: boolean): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (node.classList.contains('lr-bilingual-block') || IGNORED_TEXT_TAGS.has(tag)) {
        continue;
      }
      if (!inBold && (tag === 'STRONG' || tag === 'B')) {
        const raw = collectTextFromChildren(node, false);
        const inner = raw.replace(/\s+/g, ' ').trim();
        if (inner.length >= 2 && inner.length <= 80 && inner.length < plainLength * 0.85) {
          const lead = /^\s/.test(raw) ? ' ' : '';
          const trail = /\s$/.test(raw) ? ' ' : '';
          out += `${lead}**${inner}**${trail}`;
          continue;
        }
        out += collectFormattedChildren(node, plainLength, true);
        continue;
      }
      out += collectFormattedChildren(node, plainLength, inBold);
    } else if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

function extractFormattedSourceText(el: HTMLElement): string {
  const plain = extractSourceText(el);
  if (!plain) return '';
  return collectFormattedChildren(el, plain.length, false).replace(/\s+/g, ' ').trim();
}

function renderSafeFormattedText(container: HTMLElement, text: string): void {
  container.replaceChildren();
  const pattern = /\*\*([^*\n]+?)\*\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const strong = document.createElement('strong');
    strong.textContent = match[1];
    container.appendChild(strong);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function isTranslatableHeadingText(text: string): boolean {
  const latinMatches = text.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 3) return false;
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  return latinMatches.length / letterTotal >= 0.5;
}

function collectReadableBlocksIn(root: ParentNode): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  const rawAccepted: HTMLElement[] = [];

  for (const el of all) {
    if (el.closest(EXCLUDED_ANCESTORS)) continue;
    if (el.querySelector(FORM_CONTROL_CHILDREN)) continue;
    if (el.querySelector('button')) {
      if (el.tagName === 'DIV') continue;
      if (extractTextExcludingButtons(el).length < MIN_NON_BUTTON_TEXT_CHARS) continue;
    }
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

function findTopLevelMainElements(root: ParentNode): HTMLElement[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('main, [role="main"]'));
  return candidates.filter((el) => {
    if (el.closest(EXCLUDED_ANCESTORS)) return false;
    const ancestorMain = el.parentElement?.closest('main, [role="main"]');
    return !ancestorMain || !root.contains(ancestorMain);
  });
}

function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  const allBlocks = collectReadableBlocksIn(root);
  if (allBlocks.length === 0) return allBlocks;

  const isBodyRoot =
    root === document.body || (root instanceof Element && root.tagName.toUpperCase() === 'BODY');
  if (!isBodyRoot) return allBlocks;

  const mains = findTopLevelMainElements(root);
  if (mains.length !== 1) return allBlocks;

  const mainEl = mains[0];
  const mainBlocks = allBlocks.filter((el) => mainEl.contains(el));
  if (mainBlocks.length < 2) return allBlocks;

  const allChars = allBlocks.reduce((sum, el) => sum + extractSourceText(el).length, 0);
  const mainChars = mainBlocks.reduce((sum, el) => sum + extractSourceText(el).length, 0);
  if (allChars > 0 && mainChars / allChars >= 0.5) {
    return mainBlocks;
  }

  return allBlocks;
}

export class BilingualTranslator {
  private mode: PageTranslationMode = 'off';
  private style: BilingualStyle;
  private readonly batchSize: number;
  private readonly maxBatchChars: number;
  private readonly maxConcurrent: number;
  private readonly translateBatch?: BilingualTranslatorOptions['translateBatch'];
  private readonly translateBatchStream?: BilingualTranslatorOptions['translateBatchStream'];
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
    if (!options.translateBatchStream && !options.translateBatch) {
      throw new Error('BilingualTranslator requires translateBatchStream or translateBatch');
    }
    this.translateBatch = options.translateBatch;
    this.translateBatchStream = options.translateBatchStream;
    this.style = options.style;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.maxBatchChars = options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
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
    if (this.mode === 'off' || typeof Element === 'undefined') return;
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
    const text = extractFormattedSourceText(el);
    if (!text) return;
    const cached = this.cache.get(text);
    if (cached) {
      this.renderTranslation(el, cached, { loading: false, streaming: false, isError: false });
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
    }, FLUSH_DEBOUNCE_MS);
  }

  private drainQueue(): void {
    while (this.mode !== 'off' && this.activeBatches < this.maxConcurrent && this.pendingSet.size > 0) {
      const batch: HTMLElement[] = [];
      let batchChars = 0;

      for (const el of this.pendingSet) {
        const textLen = extractFormattedSourceText(el).length;
        if (
          batch.length > 0 &&
          (batch.length >= this.batchSize || batchChars + textLen > this.maxBatchChars)
        ) {
          break;
        }
        batch.push(el);
        batchChars += textLen;
      }

      if (batch.length === 0) break;

      for (const el of batch) {
        this.pendingSet.delete(el);
        this.inFlightSet.add(el);
        this.renderTranslation(el, '翻译中…', { loading: true, streaming: false, isError: false });
      }
      void this.runBatch(batch);
    }
  }

  private async runBatch(batch: HTMLElement[]): Promise<void> {
    if (this.mode === 'off' || !this.controller) return;
    const signal = this.controller.signal;
    const texts = batch.map((el) => extractFormattedSourceText(el));
    const completedIndices = new Set<number>();
    this.activeBatches += 1;

    try {
      const translations = this.translateBatchStream
        ? await this.translateBatchStream(texts, document.title || '', signal, (idx, text, done) => {
            if (signal.aborted || !this.isEnabled()) return;
            const el = batch[idx];
            if (!el) return;

            if (done) {
              completedIndices.add(idx);
              this.inFlightSet.delete(el);
              if (!el.isConnected) return;
              const trimmed = text.trim();
              if (trimmed) {
                this.cache.set(texts[idx], trimmed);
                this.renderTranslation(el, trimmed, {
                  loading: false,
                  streaming: false,
                  isError: false,
                });
              } else {
                this.renderTranslation(el, '（该段译文暂缺，可重试）', {
                  loading: false,
                  streaming: false,
                  isError: true,
                });
              }
              return;
            }

            if (!el.isConnected) return;
            if (!completedIndices.has(idx) && text.trim().length > 0) {
              this.renderTranslation(el, text, {
                loading: false,
                streaming: true,
                isError: false,
              });
            }
          })
        : await this.translateBatch!(texts, document.title || '', signal);

      if (signal.aborted || !this.isEnabled()) return;

      batch.forEach((el, idx) => {
        if (completedIndices.has(idx)) return;
        this.inFlightSet.delete(el);
        const translated = translations[idx]?.trim();
        if (translated) {
          this.cache.set(texts[idx], translated);
          if (el.isConnected) {
            this.renderTranslation(el, translated, {
              loading: false,
              streaming: false,
              isError: false,
            });
          }
        } else if (el.isConnected) {
          this.renderTranslation(el, '（该段译文暂缺，可重试）', {
            loading: false,
            streaming: false,
            isError: true,
          });
        }
      });
    } catch (err) {
      if (signal.aborted || !this.isEnabled()) return;
      const msg = err instanceof Error ? err.message : '翻译请求失败';
      batch.forEach((el, idx) => {
        if (completedIndices.has(idx) || !this.inFlightSet.has(el)) return;
        this.inFlightSet.delete(el);
        if (el.isConnected) {
          this.renderTranslation(el, `翻译暂不可用：${msg}`, {
            loading: false,
            streaming: false,
            isError: true,
          });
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
    const isStreaming = block.dataset.lrStreaming === 'true';
    const isError = block.dataset.lrError === 'true';
    const effectiveMode: 'bilingual' | 'chinese' =
      this.mode === 'chinese' && !isLoading && !isStreaming && !isError && !hasEmbeddedMedia(sourceEl)
        ? 'chinese'
        : 'bilingual';

    block.dataset.lrMode = effectiveMode;
    block.dataset.lrTag = sourceEl.tagName.toLowerCase();

    const isNested = block.parentElement === sourceEl;

    if (effectiveMode === 'chinese') {
      if (
        sourceEl.dataset.lrHiddenSource !== 'true' &&
        sourceEl.dataset.lrHiddenNested !== 'true'
      ) {
        const cs = window.getComputedStyle(sourceEl);
        if (isValidNonZeroCssValue(cs.fontSize)) {
          block.style.setProperty('--lr-source-font-size', cs.fontSize);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-font-size', cs.fontSize);
          }
        }
        if (isValidNonZeroCssValue(cs.lineHeight)) {
          block.style.setProperty('--lr-source-line-height', cs.lineHeight);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-line-height', cs.lineHeight);
          }
        }
        const fontWeight = cs.fontWeight?.trim();
        if (fontWeight) {
          block.style.setProperty('--lr-source-font-weight', fontWeight);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-font-weight', fontWeight);
          }
        }
      }

      if (isNested) {
        delete sourceEl.dataset.lrHiddenSource;
        sourceEl.dataset.lrHiddenNested = 'true';
      } else {
        clearHiddenNested(sourceEl);
        sourceEl.dataset.lrHiddenSource = 'true';
      }
    } else {
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
      clearTypographyVars(block);
    }
  }

  private renderTranslation(
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationState,
  ): void {
    let block = this.injectedBySource.get(sourceEl);
    if (!block) {
      block = document.createElement('div');
      block.className = 'lr-bilingual-block';
      block.dataset.lrStyle = this.style;
      block.setAttribute('lang', 'zh-CN');
      if (shouldNestInside(sourceEl)) {
        sourceEl.appendChild(block);
      } else {
        sourceEl.insertAdjacentElement('afterend', block);
      }
      this.injectedBySource.set(sourceEl, block);
    }
    block.dataset.lrLoading = state.loading ? 'true' : 'false';
    block.dataset.lrStreaming = state.streaming ? 'true' : 'false';
    block.dataset.lrError = state.isError ? 'true' : 'false';
    renderSafeFormattedText(block, text);
    this.applyModeToBlock(sourceEl, block);
  }
}
