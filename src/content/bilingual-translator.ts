import type { BilingualStyle } from '../shared/types/settings';
import { isEnglishText } from '../shared/utils/text';

export interface BilingualTranslatorOptions {
  translateBatch: (texts: string[], pageTitle: string, signal: AbortSignal) => Promise<string[]>;
  style: BilingualStyle;
  batchSize?: number;
  maxConcurrent?: number;
}

const CANDIDATE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, dd';
const EXCLUDED_ANCESTORS =
  'nav, header, footer, aside, pre, code, script, style, noscript, svg, button, form, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block';
const NEST_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DD']);

function extractSourceText(el: HTMLElement): string {
  // Exclude any previously injected bilingual block nested inside LI/TD/TH/DD
  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (node instanceof HTMLElement && node.classList.contains('lr-bilingual-block')) {
      continue;
    }
    text += node.textContent ?? '';
  }
  return text.replace(/\s+/g, ' ').trim();
}

function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  const accepted: HTMLElement[] = [];

  for (const el of all) {
    if (el.closest(EXCLUDED_ANCESTORS)) continue;
    // Skip container elements that wrap other block paragraphs to avoid duplicate translations
    if (el.querySelector('p, blockquote, h1, h2, h3, h4')) continue;
    const text = extractSourceText(el);
    if (text.length < 15) continue;
    if (!isEnglishText(text)) continue;
    accepted.push(el);
  }

  return accepted;
}

export class BilingualTranslator {
  private enabled = false;
  private style: BilingualStyle;
  private readonly batchSize: number;
  private readonly maxConcurrent: number;
  private readonly translateBatch: BilingualTranslatorOptions['translateBatch'];
  private readonly cache = new Map<string, string>();
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private readonly pendingSet = new Set<HTMLElement>();
  private readonly inFlightSet = new Set<HTMLElement>();
  private activeBatches = 0;
  private observer: IntersectionObserver | null = null;
  private controller: AbortController | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BilingualTranslatorOptions) {
    this.translateBatch = options.translateBatch;
    this.style = options.style;
    this.batchSize = options.batchSize ?? 4;
    this.maxConcurrent = options.maxConcurrent ?? 2;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setStyle(style: BilingualStyle): void {
    this.style = style;
    for (const block of this.injectedBySource.values()) {
      block.dataset.lrStyle = style;
    }
  }

  toggle(): boolean {
    if (this.enabled) {
      this.disable();
    } else {
      this.enable();
    }
    return this.enabled;
  }

  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.controller = new AbortController();

    const blocks = collectReadableBlocks(document.body);
    this.observer = new IntersectionObserver(
      (entries) => {
        if (!this.enabled) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer?.unobserve(el);
          this.handleVisibleBlock(el);
        }
      },
      { rootMargin: '240px 0px' },
    );

    for (const el of blocks) {
      this.observer.observe(el);
    }
  }

  disable(): void {
    this.enabled = false;
    this.controller?.abort();
    this.controller = null;
    this.observer?.disconnect();
    this.observer = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingSet.clear();
    this.inFlightSet.clear();
    this.activeBatches = 0;

    for (const block of this.injectedBySource.values()) {
      block.remove();
    }
    this.injectedBySource.clear();
  }

  destroy(): void {
    this.disable();
    this.cache.clear();
  }

  private handleVisibleBlock(el: HTMLElement): void {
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
    while (this.enabled && this.activeBatches < this.maxConcurrent && this.pendingSet.size > 0) {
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
    if (!this.enabled || !this.controller) return;
    const signal = this.controller.signal;
    const texts = batch.map((el) => extractSourceText(el));
    this.activeBatches += 1;

    try {
      const translations = await this.translateBatch(texts, document.title || '', signal);
      if (!this.enabled || signal.aborted) return;

      batch.forEach((el, idx) => {
        this.inFlightSet.delete(el);
        const translated = translations[idx]?.trim();
        if (translated) {
          this.cache.set(texts[idx], translated);
          this.renderTranslation(el, translated, false);
        } else {
          this.renderTranslation(el, '（该段译文暂缺，可重试）', false, true);
        }
      });
    } catch (err) {
      if (!this.enabled || signal.aborted) return;
      const msg = err instanceof Error ? err.message : '翻译请求失败';
      batch.forEach((el) => {
        this.inFlightSet.delete(el);
        this.renderTranslation(el, `翻译暂不可用：${msg}`, false, true);
      });
    } finally {
      this.activeBatches = Math.max(0, this.activeBatches - 1);
      if (this.enabled && !signal.aborted && this.pendingSet.size > 0) {
        this.drainQueue();
      }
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
  }
}
