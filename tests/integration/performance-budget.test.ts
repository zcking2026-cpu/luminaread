import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilingualTranslator,
  type BatchProgressCallback,
} from '../../src/content/bilingual-translator';
import { TranslationMemoryCache } from '../../src/content/translator/memory-cache';
import { DEFAULT_BATCH_SIZE } from '../../src/content/translator/types';
import { MAX_MARKS_PER_PAGE, WordScanner } from '../../src/content/word-scanner';
import type { WordEntry } from '../../src/shared/types/models';
import { createSectionedTranslationParser } from '../../src/shared/utils/stream-parser';

interface MockIoRecord {
  callback: IntersectionObserverCallback;
  elements: Element[];
  disconnected: boolean;
}

function makeDomRect(top: number, height = 60): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 900,
    bottom: top + height,
    width: 900,
    height,
    toJSON() {
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 900,
        bottom: top + height,
        width: 900,
        height,
      };
    },
  };
}

function makeIoEntry(target: Element, isIntersecting: boolean): IntersectionObserverEntry {
  const rect = target.getBoundingClientRect();
  return {
    boundingClientRect: rect,
    intersectionRatio: isIntersecting ? 1 : 0,
    intersectionRect: isIntersecting ? rect : makeDomRect(0, 0),
    isIntersecting,
    rootBounds: makeDomRect(0, 800),
    target,
    time: performance.now(),
  };
}

function makeDueWordEntry(lemma: string, inflections: string[]): WordEntry {
  return {
    id: `w_${lemma.replace(/\s+/g, '_')}`,
    lemma,
    displayWord: lemma,
    inflections: [lemma, ...inflections],
    muted: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    senses: [
      {
        senseId: `s_${lemma.replace(/\s+/g, '_')}`,
        wordForm: lemma,
        contextMeaning: '测试释义',
        nuanceNote: '',
        otherSenses: [],
        distractors: [{ meaning: '干扰项', distinctionNote: '' }],
        originalSentence: 'Example sentence for benchmark vocabulary.',
        surroundingParagraph: 'Example paragraph for benchmark vocabulary.',
        sourceUrl: 'https://example.com/benchmark',
        sourceTitle: 'Benchmark Article',
        followUpHistory: [],
        masteryLevel: 0,
        encounterCount: 0,
        muted: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      },
    ],
  };
}

const ENGLISH_FILLER_POOL = [
  'modern',
  'browser',
  'runtime',
  'architecture',
  'balances',
  'careful',
  'memory',
  'layout',
  'against',
  'smooth',
  'scrolling',
  'reading',
  'sessions',
  'across',
  'complex',
  'technical',
  'articles',
  'without',
  'blocking',
  'rendering',
  'frames',
  'during',
  'incremental',
  'streaming',
  'updates',
  'while',
  'keeping',
  'latency',
  'steady',
  'under',
  'heavy',
  'document',
  'graphs',
  'serving',
  'readers',
  'who',
  'explore',
  'detailed',
  'engineering',
  'essays',
  'network',
  'protocols',
  'storage',
  'engines',
  'security',
  'models',
  'caching',
  'layers',
  'parser',
  'pipelines',
] as const;

function buildTenThousandWordArticle(): {
  container: HTMLElement;
  paragraphs: HTMLParagraphElement[];
  totalWordCount: number;
} {
  const main = document.createElement('main');
  const article = document.createElement('article');
  const paragraphs: HTMLParagraphElement[] = [];
  let totalWordCount = 0;

  // 200 paragraphs x 50 English words = 10,000 words total.
  // Embed 20 distinct due targets in the last 4 paragraphs (196..199) so WordScanner must
  // traverse nearly the entire 10,000-word article before hitting MAX_MARKS_PER_PAGE (15).
  for (let p = 0; p < 200; p += 1) {
    const words: string[] = [];
    if (p < 196) {
      for (let w = 0; w < 50; w += 1) {
        words.push(ENGLISH_FILLER_POOL[(p * 7 + w) % ENGLISH_FILLER_POOL.length]);
      }
    } else {
      const groupIdx = p - 196;
      // 3 inflected single-word hits (3 words) + 2 two-word phrase hits (4 words) = 7 words + 43 filler words = 50 words
      for (let w = 0; w < 43; w += 1) {
        words.push(ENGLISH_FILLER_POOL[(p * 5 + w) % ENGLISH_FILLER_POOL.length]);
      }
      for (let s = 0; s < 3; s += 1) {
        const vocabIndex = 4_100 + groupIdx * 3 + s;
        words.push(`lexterm${vocabIndex}ed`);
      }
      for (let ph = 0; ph < 2; ph += 1) {
        const phraseIndex = 700 + groupIdx * 2 + ph;
        words.push(`phrasestart${phraseIndex}ed`, `phraseend${phraseIndex}`);
      }
    }

    expect(words).toHaveLength(50);
    totalWordCount += words.length;

    const el = document.createElement('p');
    el.id = `art-p-${p}`;
    el.textContent = `${words.join(' ')}.`;
    article.appendChild(el);
    paragraphs.push(el);
  }

  main.appendChild(article);
  return { container: main, paragraphs, totalWordCount };
}

function buildFiveThousandDueVocabulary(): WordEntry[] {
  const vocab: WordEntry[] = [];
  for (let i = 0; i < 4_200; i += 1) {
    vocab.push(makeDueWordEntry(`lexterm${i}`, [`lexterm${i}ed`, `lexterm${i}ing`]));
  }
  for (let i = 0; i < 800; i += 1) {
    vocab.push(
      makeDueWordEntry(`phrasestart${i} phraseend${i}`, [
        `phrasestart${i}ed phraseend${i}`,
        `phrasestart${i}ing phraseend${i}`,
      ]),
    );
  }
  return vocab;
}

describe('Phase 5 integration: performance & scalability budgets', () => {
  let ioRecords: MockIoRecord[] = [];
  let activeScanners: WordScanner[] = [];
  let activeTranslators: BilingualTranslator[] = [];
  const originalInnerHeight = window.innerHeight;

  beforeEach(() => {
    ioRecords = [];
    activeScanners = [];
    activeTranslators = [];
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerHeight', {
      value: 800,
      configurable: true,
      writable: true,
    });

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '240px 0px';
      readonly thresholds = [0];
      private readonly record: MockIoRecord;

      constructor(cb: IntersectionObserverCallback) {
        this.record = { callback: cb, elements: [], disconnected: false };
        ioRecords.push(this.record);
      }

      observe(el: Element): void {
        this.record.elements.push(el);
      }

      unobserve(el: Element): void {
        this.record.elements = this.record.elements.filter((item) => item !== el);
      }

      disconnect(): void {
        this.record.elements = [];
        this.record.disconnected = true;
      }

      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  });

  afterEach(() => {
    while (activeTranslators.length > 0) {
      activeTranslators.pop()?.destroy();
    }
    while (activeScanners.length > 0) {
      activeScanners.pop()?.clear();
    }
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerHeight', {
      value: originalInnerHeight,
      configurable: true,
      writable: true,
    });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('benchmarks WordScanner.scan on a 10,000-word (200x50) article against 5,000 due vocabulary entries within budget and enforces MAX_MARKS_PER_PAGE (15)', () => {
    const { container, paragraphs, totalWordCount } = buildTenThousandWordArticle();
    const vocab = buildFiveThousandDueVocabulary();

    expect(paragraphs).toHaveLength(200);
    expect(totalWordCount).toBe(10_000);
    expect(vocab).toHaveLength(5_000);

    document.body.appendChild(container);

    const scanner = new WordScanner();
    activeScanners.push(scanner);

    const startMs = performance.now();
    const markedCount = scanner.scan(vocab, container);
    const elapsedMs = performance.now() - startMs;

    expect(markedCount).toBe(MAX_MARKS_PER_PAGE);
    expect(MAX_MARKS_PER_PAGE).toBe(15);

    const marks = Array.from(container.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(marks).toHaveLength(MAX_MARKS_PER_PAGE);
    // Must include both inflected single words and multi-word phrases
    expect(marks.some((m) => (m.dataset.lrLemma ?? '').includes(' '))).toBe(true);
    expect(marks.some((m) => !(m.dataset.lrLemma ?? '').includes(' '))).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);
  });

  it('benchmarks BilingualTranslator eligibility discovery and viewport-lazy batch scheduling on a 200-paragraph (10,000-word) article without eagerly dispatching offscreen blocks', async () => {
    const { container, paragraphs, totalWordCount } = buildTenThousandWordArticle();
    expect(paragraphs).toHaveLength(200);
    expect(totalWordCount).toBe(10_000);

    const visibleCount = 8;
    paragraphs.forEach((p, idx) => {
      const rect =
        idx < visibleCount ? makeDomRect(idx * 90, 60) : makeDomRect(2_400 + idx * 90, 60);
      vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(rect);
    });

    document.body.appendChild(container);

    const dispatchedBatches: string[][] = [];
    const translateBatch = vi.fn(async (texts: string[]) => {
      dispatchedBatches.push(texts);
      return texts.map((_t, i) => `视口译文 ${i + 1}`);
    });

    const translator = new BilingualTranslator({
      translateBatch,
      style: 'subtle',
    });
    activeTranslators.push(translator);

    const startMs = performance.now();
    translator.enable();
    const discoveryMs = performance.now() - startMs;

    expect(ioRecords).toHaveLength(1);
    expect(ioRecords[0].elements).toHaveLength(200);
    expect(discoveryMs).toBeLessThan(1_500);

    // Simulate viewport intersection for the 8 onscreen paragraphs PLUS 12 stale offscreen paragraphs
    const visibleSlice = paragraphs.slice(0, visibleCount);
    const staleOffscreenSlice = paragraphs.slice(50, 62);
    const dummyObserver = {
      root: null,
      rootMargin: '240px 0px',
      thresholds: [0],
      observe() {},
      unobserve() {},
      disconnect() {},
      takeRecords: () => [],
    } satisfies IntersectionObserver;

    ioRecords[0].callback(
      [...visibleSlice, ...staleOffscreenSlice].map((el) => makeIoEntry(el, true)),
      dummyObserver,
    );

    await vi.waitFor(
      () => {
        const blocks = Array.from(document.querySelectorAll<HTMLElement>('.lr-bilingual-block'));
        expect(blocks).toHaveLength(visibleCount);
        expect(blocks.every((b) => b.dataset.lrLoading === 'false')).toBe(true);
      },
      { timeout: 1_500 },
    );

    const totalElapsedMs = performance.now() - startMs;
    const totalDispatchedParagraphs = dispatchedBatches.reduce((sum, b) => sum + b.length, 0);

    // Zero freeze budget + strict viewport-lazy batching (never eagerly dispatches all 200 paragraphs)
    expect(totalElapsedMs).toBeLessThan(1_500);
    expect(totalDispatchedParagraphs).toBe(visibleCount);
    expect(totalDispatchedParagraphs).toBeLessThanOrEqual(DEFAULT_BATCH_SIZE);
    expect(totalDispatchedParagraphs).toBeLessThan(200);

    // Offscreen paragraphs remain untranslated and stale offscreen candidates were re-observed
    for (const offscreenEl of staleOffscreenSlice) {
      expect(offscreenEl.nextElementSibling?.classList.contains('lr-bilingual-block')).not.toBe(
        true,
      );
      expect(ioRecords[0].elements).toContain(offscreenEl);
    }
  });

  it('parses a 64 KB 24-section streaming translation in 32-char chunks (~2,000+ deltas) in O(N) time (< 1,000 ms) with exact 24-section fidelity', () => {
    const SECTION_COUNT = 24;
    const CHUNK_SIZE = 32;
    const expectedSections: string[] = [];

    const fillerSentence =
      '增量流式解析器（Incremental Stream Parser）按线性复杂度处理每个分片，在保留 [[hl]]关键技术结论[[/hl]] 与 **格式边界** 的同时避免二次正则重扫；';

    for (let i = 0; i < SECTION_COUNT; i += 1) {
      const lines: string[] = [`[SEC_START_${i + 1}] 第 ${i + 1} 段技术说明开始：`];
      while (lines.join('\n').length < 2_720) {
        lines.push(`- 条目 ${lines.length}：${fillerSentence} (section=${i + 1})`);
      }
      lines.push(`[SEC_END_${i + 1}] 第 ${i + 1} 段完整结束。`);
      expectedSections.push(lines.join('\n'));
    }

    const fullStream = expectedSections
      .map((body, idx) => `<<<P${idx + 1}>>>\n${body}`)
      .join('\n');

    // Confirm >= 64 KiB payload and >= 2,000 deltas at 32-char chunk granularity
    expect(fullStream.length).toBeGreaterThanOrEqual(65_536);
    const chunks: string[] = [];
    for (let offset = 0; offset < fullStream.length; offset += CHUNK_SIZE) {
      chunks.push(fullStream.slice(offset, offset + CHUNK_SIZE));
    }
    expect(chunks.length).toBeGreaterThanOrEqual(2_000);

    const parser = createSectionedTranslationParser(SECTION_COUNT);
    let newlyCompletedCount = 0;
    let partialEmitCount = 0;

    const startMs = performance.now();
    for (const chunk of chunks) {
      const step = parser.push(chunk);
      newlyCompletedCount += step.newlyCompleted.length;
      if (step.partial) {
        partialEmitCount += 1;
      }
    }
    const finalized = parser.finalize();
    const elapsedMs = performance.now() - startMs;

    expect(newlyCompletedCount).toBe(SECTION_COUNT - 1);
    expect(partialEmitCount).toBeGreaterThan(1_000);
    expect(Object.keys(finalized)).toHaveLength(SECTION_COUNT);

    for (let i = 0; i < SECTION_COUNT; i += 1) {
      expect(finalized[i]).toBe(expectedSections[i]);
    }
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('benchmarks 10 consecutive SPA navigations on a 200-paragraph (10,000-word) article with zero DOM/Shadow residue and bounded 600-entry TranslationMemoryCache LRU', async () => {
    const SPA_CYCLES = 10;
    const VISIBLE_COUNT = 8;
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;

    const collectAllShadowRoots = (root: Document | ShadowRoot): ShadowRoot[] => {
      const roots: ShadowRoot[] = [];
      const queue: Array<Document | ShadowRoot> = [root];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const el of Array.from(current.querySelectorAll('*'))) {
          if (el.shadowRoot) {
            roots.push(el.shadowRoot);
            queue.push(el.shadowRoot);
          }
        }
      }
      return roots;
    };

    const assertZeroExtensionResidue = (): void => {
      const roots: Array<Document | ShadowRoot> = [document, ...collectAllShadowRoots(document)];
      for (const root of roots) {
        expect(root.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
        expect(root.querySelectorAll('[data-lr-hidden-source]')).toHaveLength(0);
        expect(root.querySelectorAll('[data-lr-hidden-nested]')).toHaveLength(0);
        expect(root.querySelectorAll('style[data-lr-shadow-style]')).toHaveLength(0);
      }
    };

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _pageTitle: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const translations = texts.map((_t, idx) => `连续导航译文 ${idx + 1}`);
        translations.forEach((zh, idx) => {
          onProgress(idx, zh, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'semantic_unverified',
          });
        });
        return {
          translations,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'semantic_unverified' as const),
        };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
    });
    activeTranslators.push(translator);

    const dummyObserver = {
      root: null,
      rootMargin: '240px 0px',
      thresholds: [0],
      observe() {},
      unobserve() {},
      disconnect() {},
      takeRecords: () => [],
    } satisfies IntersectionObserver;

    const discoveryTimesMs: number[] = [];
    const totalStartMs = performance.now();

    try {
      for (let cycle = 0; cycle < SPA_CYCLES; cycle += 1) {
        window.history.replaceState(null, '', `/spa/benchmark-${cycle}`);
        const { container, paragraphs, totalWordCount } = buildTenThousandWordArticle();
        expect(paragraphs).toHaveLength(200);
        expect(totalWordCount).toBe(10_000);

        paragraphs.forEach((p, idx) => {
          const rect =
            idx < VISIBLE_COUNT ? makeDomRect(idx * 90, 60) : makeDomRect(2_400 + idx * 90, 60);
          p.getBoundingClientRect = () => rect;
        });

        document.body.replaceChildren(container);

        const discoveryStartMs = performance.now();
        translator.enable();
        const discoveryMs = performance.now() - discoveryStartMs;
        discoveryTimesMs.push(discoveryMs);

        const activeIo = ioRecords[ioRecords.length - 1];
        expect(activeIo).toBeDefined();
        expect(activeIo.disconnected).toBe(false);
        expect(activeIo.elements).toHaveLength(200);

        const visibleSlice = paragraphs.slice(0, VISIBLE_COUNT);
        activeIo.callback(
          visibleSlice.map((el) => makeIoEntry(el, true)),
          dummyObserver,
        );

        await vi.waitFor(
          () => {
            const blocks = Array.from(
              document.querySelectorAll<HTMLElement>('.lr-bilingual-block'),
            );
            expect(blocks).toHaveLength(VISIBLE_COUNT);
            expect(blocks.every((b) => b.dataset.lrLoading === 'false')).toBe(true);
          },
          { timeout: 1_500 },
        );

        // Exercise Chinese-only source hiding on alternating SPA cycles before resetForNavigation()
        if (cycle % 2 === 1) {
          translator.setMode('chinese');
          expect(paragraphs[0].dataset.lrHiddenSource).toBe('true');
        }

        translator.resetForNavigation();
        expect(activeIo.disconnected).toBe(true);
        assertZeroExtensionResidue();

        document.body.innerHTML = '';
        assertZeroExtensionResidue();
      }

      translator.destroy();
      assertZeroExtensionResidue();

      const totalElapsedMs = performance.now() - totalStartMs;
      const avgDiscoveryMs =
        discoveryTimesMs.reduce((sum, value) => sum + value, 0) / discoveryTimesMs.length;

      expect(discoveryTimesMs).toHaveLength(SPA_CYCLES);
      expect(avgDiscoveryMs).toBeLessThanOrEqual(150);
      expect(totalElapsedMs).toBeLessThan(10_000);

      // Verify TranslationMemoryCache remains bounded (<= 600 entries) under 800-item stress insert
      const cache = new TranslationMemoryCache();
      const makeStressSource = (index: number): string =>
        `Translation memory stress entry ${index} verifying bounded LRU eviction.`;

      for (let i = 0; i < 800; i += 1) {
        const inserted = cache.set(makeStressSource(i), undefined, 'standard', {
          text: `缓存条目译文 ${i}`,
          markupFormat: 'v1-hl',
          acceptanceTier: 'accepted',
          qualityStatus: 'semantic_unverified',
        });
        expect(inserted).toBe(true);
      }

      const oldestEntry = cache.get(makeStressSource(0), undefined, 'standard');
      expect(oldestEntry).toBeUndefined();

      let retainedCount = 0;
      for (let i = 0; i < 800; i += 1) {
        if (cache.get(makeStressSource(i), undefined, 'standard') !== undefined) {
          retainedCount += 1;
        }
      }

      expect(retainedCount).toBeGreaterThan(0);
      expect(retainedCount).toBeLessThanOrEqual(600);
      expect(cache.get(makeStressSource(799), undefined, 'standard')?.text).toBe('缓存条目译文 799');
    } finally {
      window.history.replaceState(null, '', initialHref || '/');
    }
  }, 15_000);
});
