import type { BilingualStyle } from '../shared/types/settings';
import { isEnglishText } from '../shared/utils/text';

export interface BilingualTranslatorOptions {
  translateBatch: (texts: string[], pageTitle: string, signal: AbortSignal) => Promise<string[]>;
  style: BilingualStyle;
  batchSize?: number;
}

const CANDIDATE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, dd';
const EXCLUDED_ANCESTORS =
  'nav, header, footer, aside, pre, code, script, style, noscript, svg, button, form, #luminaread-root, .lr-bilingual-block';

function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  const accepted: HTMLElement[] = [];

  for (const el of all) {
    if (el.closest(EXCLUDED_ANCESTORS)) continue;
    // Skip container elements that wrap other block paragraphs to avoid duplicate translations
    if (el.querySelector('p, blockquote, h1, h2, h3, h4')) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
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
  private readonly translateBatch: BilingualTranslatorOptions['translateBatch'];
  private readonly cache = new Map<string, string>();
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private readonly pendingSet = new Set<HTMLElement>();
  private readonly inFlightSet = new Set<HTMLElement>();
  private observer: IntersectionObserver | null = null;
  private controller: AbortController | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BilingualTranslatorOptions) {
    this.translateBatch = options.translateBatch;
    this.style = options.style;
    this.batchSize = options.batchSize ?? 4;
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
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    const cached = this.cache.get(text);
    if (cached) {
      this.renderTranslation(el, cached, false);
      return;
    }
    this.pendingSet.add(el);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushQueue();
    }, 30);
  }

  private async flushQueue(): Promise<void> {
    if (!this.enabled || !this.controller || this.pendingSet.size === 0) return;

    const batch = Array.from(this.pendingSet).slice(0, this.batchSize);
    for (const el of batch) {
      this.pendingSet.delete(el);
      this.inFlightSet.add(el);
      this.renderTranslation(el, '翻译中…', true);
    }

    if (this.pendingSet.size > 0) {
      this.scheduleFlush();
    }

    const texts = batch.map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
    const signal = this.controller.signal;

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
      sourceEl.insertAdjacentElement('afterend', block);
      this.injectedBySource.set(sourceEl, block);
    }
    block.dataset.lrLoading = loading ? 'true' : 'false';
    block.dataset.lrError = isError ? 'true' : 'false';
    block.textContent = text;
  }
}
