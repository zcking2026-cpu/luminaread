import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilingualTranslator,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';
import { DocumentMutationHub } from '../../src/content/translator/document-mutation-hub';
import {
  buildPrecedingDomContext,
  closestComposed,
  collectOpenShadowRoots,
  collectReadableBlocks,
  extractSourceText,
  getComposedParentElement,
  getNestingPlacement,
  isElementHidden,
  isEligibleReadableElement,
  MAX_OBSERVED_SHADOW_ROOTS,
  MAX_SHADOW_DEPTH,
} from '../../src/content/translator/dom-eligibility';
import { DomRenderer } from '../../src/content/translator/dom-renderer';
import {
  MAX_MEMORY_CACHE_ENTRIES,
  TranslationMemoryCache,
} from '../../src/content/translator/memory-cache';

interface TrackedIoRecord {
  callback: IntersectionObserverCallback;
  elements: Set<Element>;
  disconnected: boolean;
}

function makeDomRect(top = 100, height = 40): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 800,
    bottom: top + height,
    width: 800,
    height,
    toJSON() {
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 800,
        bottom: top + height,
        width: 800,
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

function triggerVisible(record: TrackedIoRecord, elements?: Element[]): void {
  const targets = elements ?? Array.from(record.elements);
  const dummyObserver = {
    root: null,
    rootMargin: '240px 0px',
    thresholds: [0],
    observe() {},
    unobserve() {},
    disconnect() {},
    takeRecords: () => [],
  } satisfies IntersectionObserver;
  record.callback(
    targets.map((el) => makeIoEntry(el, true)),
    dummyObserver,
  );
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('Phase 3 Batch 3.1: Open Shadow DOM (F-009), slotchange, MathML/KaTeX, ARIA Grid, Multi-Column & 600-entry LRU', () => {
  const NativeMutationObserver = globalThis.MutationObserver;
  let ioRecords: TrackedIoRecord[] = [];
  let activeTranslators: BilingualTranslator[] = [];
  let activeHubs: DocumentMutationHub[] = [];

  const trackTranslator = (translator: BilingualTranslator): BilingualTranslator => {
    activeTranslators.push(translator);
    return translator;
  };

  beforeEach(() => {
    ioRecords = [];
    activeTranslators = [];
    activeHubs = [];
    document.body.innerHTML = '';

    class TrackedIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '240px 0px';
      readonly thresholds = [0];
      private readonly record: TrackedIoRecord;

      constructor(cb: IntersectionObserverCallback) {
        this.record = {
          callback: cb,
          elements: new Set<Element>(),
          disconnected: false,
        };
        ioRecords.push(this.record);
      }

      observe(el: Element): void {
        this.record.disconnected = false;
        this.record.elements.add(el);
      }

      unobserve(el: Element): void {
        this.record.elements.delete(el);
      }

      disconnect(): void {
        this.record.elements.clear();
        this.record.disconnected = true;
      }

      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    vi.stubGlobal('IntersectionObserver', TrackedIntersectionObserver);
    vi.stubGlobal('MutationObserver', NativeMutationObserver);
  });

  afterEach(() => {
    while (activeTranslators.length > 0) {
      activeTranslators.pop()?.destroy();
    }
    while (activeHubs.length > 0) {
      activeHubs.pop()?.disconnect();
    }
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('1. Open Shadow DOM discovery, scoped styles, bounds & zero-residual cleanup (F-009)', () => {
    it('discovers open Shadow DOM blocks, injects one scoped <style>, supports Chinese mode, and leaves 0 residual nodes/styles on disable/destroy & host detachment', async () => {
      const host = document.createElement('my-article-card');
      const shadow = host.attachShadow({ mode: 'open' });
      const shP1 = document.createElement('p');
      shP1.id = 'sh-p1';
      shP1.textContent = 'Open Shadow DOM paragraph one explains component encapsulation.';
      const shP2 = document.createElement('p');
      shP2.id = 'sh-p2';
      shP2.textContent = 'Open Shadow DOM paragraph two verifies single scoped style reuse.';
      shadow.append(shP1, shP2);

      const lightP = document.createElement('p');
      lightP.id = 'light-p1';
      lightP.textContent = 'Light DOM paragraph sits cleanly alongside web components.';

      const closedHost = document.createElement('my-closed-card');
      const closedShadow = closedHost.attachShadow({ mode: 'closed' });
      const closedP = document.createElement('p');
      closedP.textContent = 'Closed Shadow DOM paragraph cannot be observed by page scripts.';
      closedShadow.appendChild(closedP);

      const ownUiHost = document.createElement('div');
      ownUiHost.id = 'luminaread-root';
      const ownShadow = ownUiHost.attachShadow({ mode: 'open' });
      const ownP = document.createElement('p');
      ownP.textContent = 'Extension own UI shadow paragraph must never be translated.';
      ownShadow.appendChild(ownP);

      document.body.append(host, lightP, closedHost, ownUiHost);

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译文：${t}`));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.enable();

      expect(ioRecords).toHaveLength(1);
      expect(Array.from(ioRecords[0].elements).map((el) => el.id)).toEqual([
        'sh-p1',
        'sh-p2',
        'light-p1',
      ]);

      triggerVisible(ioRecords[0]);
      await vi.waitFor(() => {
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);
      });

      const styles = shadow.querySelectorAll('style[data-lr-shadow-style="true"]');
      expect(styles).toHaveLength(1);
      expect(styles[0].textContent).toContain('.lr-bilingual-block');
      expect(styles[0].textContent).toContain('[data-lr-hidden-source="true"]');
      expect(styles[0].textContent).toContain('.lr-key-highlight');
      expect(styles[0].textContent).toContain('.lr-block-actions');
      expect(styles[0].textContent).toContain('.lr-block-retry-btn');
      expect(styles[0].textContent).toContain('.lr-quality-badge');
      expect(ownShadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(ownShadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(0);
      expect(closedShadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);

      // Switch to Chinese mode: Shadow DOM source paragraphs hide cleanly via data-lr-hidden-source
      translator.setMode('chinese');
      expect(shP1.dataset.lrHiddenSource).toBe('true');
      expect(shP2.dataset.lrHiddenSource).toBe('true');
      expect(lightP.dataset.lrHiddenSource).toBe('true');

      // disable() leaves 0 residual blocks, hidden attrs, or styles across document AND shadowRoot
      translator.disable();
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(0);
      expect(shadow.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]')).toHaveLength(0);
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(document.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]')).toHaveLength(0);

      // Re-enable in Chinese mode, then detach host -> MutationHub cleans up ShadowRoot completely
      translator.setMode('chinese');
      triggerVisible(ioRecords[1]);
      await vi.waitFor(() => {
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
        expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(1);
      });

      host.remove();
      await vi.waitFor(() => {
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
        expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(0);
        expect(shadow.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]')).toHaveLength(0);
      });
      // Light DOM paragraph remains unaffected by host detachment
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);

      translator.destroy();
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(document.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]')).toHaveLength(0);
    });

    it('removes scoped ShadowRoot <style> when the last block in that root is removed via DomRenderer', () => {
      const host = document.createElement('my-card');
      const shadow = host.attachShadow({ mode: 'open' });
      const p1 = document.createElement('p');
      p1.textContent = 'First shadow paragraph in DomRenderer cleanup test.';
      const p2 = document.createElement('p');
      p2.textContent = 'Second shadow paragraph in DomRenderer cleanup test.';
      shadow.append(p1, p2);
      document.body.appendChild(host);

      const renderer = new DomRenderer({ style: 'subtle', highlightKeyPoints: true });
      renderer.renderTranslation(
        p1,
        '第一段译文',
        { loading: false, streaming: false, isError: false },
        'bilingual',
      );
      renderer.renderTranslation(
        p2,
        '第二段译文',
        { loading: false, streaming: false, isError: false },
        'bilingual',
      );

      expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(1);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);

      // Removing 1st block keeps style while 2nd block remains
      renderer.removeBlockAndResetSource(p1);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);
      expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(1);

      // Removing 2nd (last) block cleans up the scoped style too
      renderer.removeBlockAndResetSource(p2);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(0);
    });

    it('enforces MAX_OBSERVED_SHADOW_ROOTS (64) and MAX_SHADOW_DEPTH (4) in collectOpenShadowRoots & DocumentMutationHub', () => {
      expect(MAX_OBSERVED_SHADOW_ROOTS).toBe(64);
      expect(MAX_SHADOW_DEPTH).toBe(4);

      for (let i = 0; i < 68; i += 1) {
        const host = document.createElement('my-item');
        const sr = host.attachShadow({ mode: 'open' });
        const p = document.createElement('p');
        p.textContent = `Item ${i} open shadow root prose content.`;
        sr.appendChild(p);
        document.body.appendChild(host);
      }

      const collected = collectOpenShadowRoots(document.body);
      expect(collected).toHaveLength(64);

      const hub = new DocumentMutationHub({ onMutations: () => {} });
      activeHubs.push(hub);
      hub.start(document.body);
      expect(hub.getObservedShadowRootCount()).toBe(64);
      hub.disconnect();
      expect(hub.getObservedShadowRootCount()).toBe(0);

      // Depth cap: 6 nested open shadow roots -> only depths 1..4 collected
      document.body.innerHTML = '';
      let parentContainer: ParentNode = document.body;
      const depthRoots: ShadowRoot[] = [];
      for (let d = 1; d <= 6; d += 1) {
        const el = document.createElement('my-nested');
        const sr = el.attachShadow({ mode: 'open' });
        const p = document.createElement('p');
        p.id = `depth-${d}`;
        p.textContent = `Nested shadow root level ${d} paragraph.`;
        sr.appendChild(p);
        parentContainer.appendChild(el);
        depthRoots.push(sr);
        parentContainer = sr;
      }

      const depthCollected = collectOpenShadowRoots(document.body);
      expect(depthCollected).toEqual(depthRoots.slice(0, 4));
      const discoveredIds = collectReadableBlocks(document.body).map((el) => el.id);
      expect(discoveredIds).toEqual(['depth-1', 'depth-2', 'depth-3', 'depth-4']);
    });
  });

  describe('2. Flat-tree hidden slot protection (F-009)', () => {
    it('walks composed parents across slots and ShadowRoot hosts and rejects slotted elements inside hidden/display:none/visibility:hidden/closed-details slots from translation and contextBefore', async () => {
      const host = document.createElement('my-disclosure-card');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <div id="wrap-hidden" hidden><slot name="hid-attr"></slot></div>
        <div id="wrap-display" style="display: none"><slot name="hid-disp"></slot></div>
        <div id="wrap-vis" style="visibility: hidden"><slot name="hid-vis"></slot></div>
        <details id="wrap-details">
          <summary id="sh-sum"><slot name="sum"></slot></summary>
          <slot name="det-body"></slot>
        </details>
        <div id="wrap-visible"><slot name="vis"></slot></div>
      `;

      const pHidAttr = document.createElement('p');
      pHidAttr.id = 'p-hid-attr';
      pHidAttr.setAttribute('slot', 'hid-attr');
      pHidAttr.textContent = 'Secret text projected into hidden attribute slot.';

      const pHidDisp = document.createElement('p');
      pHidDisp.id = 'p-hid-disp';
      pHidDisp.setAttribute('slot', 'hid-disp');
      pHidDisp.textContent = 'Secret text projected into display none slot.';

      const pHidVis = document.createElement('p');
      pHidVis.id = 'p-hid-vis';
      pHidVis.setAttribute('slot', 'hid-vis');
      pHidVis.textContent = 'Secret text projected into visibility hidden slot.';

      const h2Sum = document.createElement('h2');
      h2Sum.id = 'h2-sum';
      h2Sum.setAttribute('slot', 'sum');
      h2Sum.textContent = 'Visible Slotted Summary';

      const pDetBody = document.createElement('p');
      pDetBody.id = 'p-det-body';
      pDetBody.setAttribute('slot', 'det-body');
      pDetBody.textContent = 'Secret text projected into closed details slot.';

      const pUnslotted = document.createElement('p');
      pUnslotted.id = 'p-unslotted';
      pUnslotted.setAttribute('slot', 'unused-slot');
      pUnslotted.textContent = 'Unslotted secret paragraph never rendered in composed tree.';

      const pVisible = document.createElement('p');
      pVisible.id = 'p-visible';
      pVisible.setAttribute('slot', 'vis');
      pVisible.textContent = 'Visible slotted paragraph enters translation and context cleanly.';

      const pTrailing = document.createElement('p');
      pTrailing.id = 'p-trailing';
      pTrailing.textContent = 'Trailing light DOM paragraph checks preceding context isolation.';

      host.append(pHidAttr, pHidDisp, pHidVis, h2Sum, pDetBody, pUnslotted, pVisible);
      document.body.append(host, pTrailing);

      // Direct flat-tree helper assertions
      expect(getComposedParentElement(pHidAttr)).toBe(shadow.querySelector('slot[name="hid-attr"]'));
      expect(getComposedParentElement(shadow.querySelector('slot[name="hid-attr"]')!)).toBe(
        shadow.getElementById('wrap-hidden'),
      );
      expect(getComposedParentElement(shadow.getElementById('wrap-hidden')!)).toBe(host);
      expect(closestComposed(pHidAttr, '[hidden]')).toBe(shadow.getElementById('wrap-hidden'));

      expect(isElementHidden(pHidAttr)).toBe(true);
      expect(isElementHidden(pHidDisp)).toBe(true);
      expect(isElementHidden(pHidVis)).toBe(true);
      expect(isElementHidden(pDetBody)).toBe(true);
      expect(isElementHidden(pUnslotted)).toBe(true);
      expect(isElementHidden(h2Sum)).toBe(false);
      expect(isElementHidden(pVisible)).toBe(false);

      expect(isEligibleReadableElement(pHidAttr)).toBe(false);
      expect(isEligibleReadableElement(pHidDisp)).toBe(false);
      expect(isEligibleReadableElement(pHidVis)).toBe(false);
      expect(isEligibleReadableElement(pDetBody)).toBe(false);
      expect(isEligibleReadableElement(pUnslotted)).toBe(false);
      expect(isEligibleReadableElement(h2Sum)).toBe(true);
      expect(isEligibleReadableElement(pVisible)).toBe(true);

      // Even if a hidden slotted block were forced into orderedBlocks, buildPrecedingDomContext rejects it
      const syntheticContext = buildPrecedingDomContext(
        [pTrailing],
        [h2Sum, pHidAttr, pHidDisp, pHidVis, pDetBody, pUnslotted, pVisible, pTrailing],
        [pTrailing.textContent!],
        new Map(),
        new Map(),
      );
      expect(syntheticContext).toContain('[Heading] Visible Slotted Summary');
      expect(syntheticContext).toContain(
        '[Prev] Visible slotted paragraph enters translation and context cleanly.',
      );
      expect(syntheticContext).not.toContain('Secret text');
      expect(syntheticContext).not.toContain('Unslotted secret');

      const capturedBatches: Array<{ texts: string[]; contextBefore: string | undefined }> = [];
      const translateBatch = vi.fn(
        async (
          texts: string[],
          _title: string,
          _signal: AbortSignal,
          options?: BatchTranslateOptions,
        ) => {
          capturedBatches.push({
            texts: [...texts],
            contextBefore: options?.contextBefore,
          });
          return texts.map((t) => `译文：${t}`);
        },
      );

      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.enable();

      expect(Array.from(ioRecords[0].elements).map((el) => el.id)).toEqual([
        'h2-sum',
        'p-visible',
        'p-trailing',
      ]);

      triggerVisible(ioRecords[0], [pTrailing]);
      await vi.waitFor(() => {
        expect((pTrailing.nextElementSibling as HTMLElement | null)?.dataset.lrLoading).toBe('false');
      });

      const batchCtx = capturedBatches[0].contextBefore ?? '';
      expect(batchCtx).toContain('[Heading] Visible Slotted Summary');
      expect(batchCtx).toContain('[Prev] Visible slotted paragraph');
      expect(batchCtx).not.toContain('Secret text');
      expect(batchCtx).not.toContain('Unslotted secret');

      // Opening shadow <details> discovers and translates pDetBody; closing tears it down
      const detailsEl = shadow.getElementById('wrap-details') as HTMLDetailsElement;
      detailsEl.open = true;
      await vi.waitFor(
        () => {
          expect(ioRecords[0].elements.has(pDetBody)).toBe(true);
        },
        { timeout: 1_200 },
      );

      triggerVisible(ioRecords[0], [pDetBody]);
      await vi.waitFor(() => {
        expect((pDetBody.nextElementSibling as HTMLElement | null)?.className).toBe(
          'lr-bilingual-block',
        );
      });

      detailsEl.open = false;
      await vi.waitFor(() => {
        expect(pDetBody.nextElementSibling?.classList.contains('lr-bilingual-block')).not.toBe(
          true,
        );
      });
    });
  });

  describe('3. slotchange lifecycle & Single Render Ownership', () => {
    it('tears down slotted elements moved to hidden slots and translates fallback content ONLY when slot is empty', async () => {
      const host = document.createElement('my-slot-card');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <div id="card-shell">
          <slot name="main"></slot>
        </div>
        <div id="hidden-bucket" hidden>
          <slot name="hidden-slot"></slot>
        </div>
        <div id="fallback-wrapper">
          <slot name="fb-slot"><p id="sh-fallback">Default fallback prose displayed only when slot is empty.</p></slot>
        </div>
        <div id="inline-fallback-card"><slot name="inline-fb">Inline slot fallback prose with enough English words.</slot></div>
      `;

      const pMain = document.createElement('p');
      pMain.id = 'light-main';
      pMain.setAttribute('slot', 'main');
      pMain.textContent = 'Assigned light paragraph inside card should translate once.';

      const pOverride = document.createElement('p');
      pOverride.id = 'light-override';
      pOverride.setAttribute('slot', 'fb-slot');
      pOverride.textContent = 'Assigned light override hides slot fallback content.';

      const pInlineAssigned = document.createElement('p');
      pInlineAssigned.id = 'light-inline-assigned';
      pInlineAssigned.setAttribute('slot', 'inline-fb');
      pInlineAssigned.textContent = 'Assigned light paragraph prevents wrapper card double translation.';

      host.append(pMain, pOverride, pInlineAssigned);
      document.body.appendChild(host);

      const shFallback = shadow.getElementById('sh-fallback')!;
      const inlineFallbackCard = shadow.getElementById('inline-fallback-card')!;

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译文：${t}`));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.enable();

      // Single render ownership: assigned light paragraphs are observed; fallback & wrapper divs are NOT
      expect(Array.from(ioRecords[0].elements).map((el) => el.id)).toEqual([
        'light-main',
        'light-override',
        'light-inline-assigned',
      ]);

      triggerVisible(ioRecords[0]);
      await vi.waitFor(() => {
        expect(host.querySelectorAll('.lr-bilingual-block')).toHaveLength(3);
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      });

      // Removing pInlineAssigned makes inline-fb empty -> inlineFallbackCard fallback becomes active
      pInlineAssigned.remove();
      await vi.waitFor(
        () => {
          expect(ioRecords[0].elements.has(inlineFallbackCard)).toBe(true);
        },
        { timeout: 1_200 },
      );
      triggerVisible(ioRecords[0], [inlineFallbackCard]);
      await vi.waitFor(() => {
        expect(inlineFallbackCard.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(
          true,
        );
      });

      // Re-assigning a light paragraph to inline-fb tears down inlineFallbackCard's block cleanly
      const pInlineAssigned2 = document.createElement('p');
      pInlineAssigned2.id = 'light-inline-assigned-2';
      pInlineAssigned2.setAttribute('slot', 'inline-fb');
      pInlineAssigned2.textContent = 'Reassigned light paragraph tears down inline fallback card.';
      host.appendChild(pInlineAssigned2);
      await vi.waitFor(() => {
        expect(
          inlineFallbackCard.nextElementSibling?.classList.contains('lr-bilingual-block'),
        ).not.toBe(true);
      });
      pInlineAssigned2.remove();
      await flushMicrotasks();

      // Move pMain into hidden-slot -> slotchange + attribute mutation tears down pMain's block
      pMain.setAttribute('slot', 'hidden-slot');
      await vi.waitFor(() => {
        expect(pMain.nextElementSibling?.classList.contains('lr-bilingual-block')).not.toBe(true);
      });

      // Move pMain back to visible main slot -> rediscovered & re-translated
      pMain.setAttribute('slot', 'main');
      await vi.waitFor(
        () => {
          expect(ioRecords[0].elements.has(pMain)).toBe(true);
        },
        { timeout: 1_200 },
      );
      triggerVisible(ioRecords[0], [pMain]);
      await vi.waitFor(() => {
        expect(pMain.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
      });

      // Remove pOverride so fb-slot becomes empty -> slotchange discovers & translates shFallback!
      pOverride.remove();
      await vi.waitFor(
        () => {
          expect(ioRecords[0].elements.has(shFallback)).toBe(true);
        },
        { timeout: 1_200 },
      );
      triggerVisible(ioRecords[0], [shFallback]);
      await vi.waitFor(() => {
        expect(shFallback.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
      });

      // Assign a new light paragraph to fb-slot -> slotchange tears down shFallback and discovers new node!
      const pOverride2 = document.createElement('p');
      pOverride2.id = 'light-override-2';
      pOverride2.setAttribute('slot', 'fb-slot');
      pOverride2.textContent = 'Newly slotted light paragraph hides fallback translation again.';
      host.appendChild(pOverride2);

      await vi.waitFor(
        () => {
          expect(shFallback.nextElementSibling).toBeNull();
          expect(ioRecords[0].elements.has(pOverride2)).toBe(true);
        },
        { timeout: 1_200 },
      );
      triggerVisible(ioRecords[0], [pOverride2]);
      await vi.waitFor(() => {
        expect(pOverride2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      });
    });
  });

  describe('4. KaTeX / MathML exclusion', () => {
    it('never collects, translates, or mutates <math>, .katex, .MathJax, mjx-container, or .mwe-math-element, and cleanly extracts surrounding prose', async () => {
      document.body.innerHTML = `
        <article>
          <math id="m1"><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math>
          <div class="katex" id="k1"><span class="katex-mathml"><math>quadratic formula</math></span><span class="katex-html" aria-hidden="true">ax^2 + bx + c = 0</span></div>
          <div class="MathJax" id="mj1">The integral over the closed manifold vanishes identically.</div>
          <mjx-container id="mc1"><mjx-math>F = ma in classical mechanics</mjx-math></mjx-container>
          <div class="mwe-math-element" id="mw1">Euler identity connects fundamental constants cleanly.</div>
          <p id="math-only"><span class="katex"><span class="katex-mathml"><math>alpha beta gamma</math></span><span class="katex-html" aria-hidden="true">α + β = γ</span></span></p>
          <p id="math-inline">Relativistic energy satisfies <span class="katex"><span class="katex-mathml"><math>E=mc^2</math></span><span class="katex-html" aria-hidden="true">E=mc²</span></span> in vacuum.</p>
        </article>
      `;

      const collected = collectReadableBlocks(document.body);
      expect(collected.map((el) => el.id)).toEqual(['math-inline']);

      const mathInline = document.getElementById('math-inline')!;
      expect(extractSourceText(mathInline)).toBe('Relativistic energy satisfies in vacuum.');

      const k1Snapshot = document.getElementById('k1')!.outerHTML;
      const m1Snapshot = document.getElementById('m1')!.outerHTML;
      const inlineKatexSnapshot = mathInline.querySelector('.katex')!.outerHTML;

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译文：${t}`));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.enable();
      triggerVisible(ioRecords[0]);

      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);
      });

      expect(translateBatch).toHaveBeenCalledTimes(1);
      expect(translateBatch.mock.calls[0][0]).toEqual(['Relativistic energy satisfies in vacuum.']);
      expect(document.getElementById('k1')!.outerHTML).toBe(k1Snapshot);
      expect(document.getElementById('m1')!.outerHTML).toBe(m1Snapshot);
      expect(mathInline.querySelector('.katex')!.outerHTML).toBe(inlineKatexSnapshot);
      expect(document.getElementById('math-only')!.nextElementSibling?.id).toBe('math-inline');
    });
  });

  describe('5. ARIA Grid & CSS Multi-Column compatibility', () => {
    it('nests translations inside ARIA gridcell/rowheader/columnheader elements and CSS multi-column blocks', async () => {
      document.body.innerHTML = `
        <div role="grid" id="aria-grid">
          <div role="row" id="row-hdr">
            <div role="columnheader" id="col-1">Service Name</div>
            <div role="columnheader" id="col-2">Latency</div>
          </div>
          <div role="row" id="row-body">
            <div role="rowheader" id="rh-1">Translator Gateway</div>
            <div role="gridcell" id="gc-1">Operational</div>
          </div>
        </div>
        <div id="multi-col-count" style="column-count: 2">
          <p id="mc-p1">Multi-column paragraph keeps its bilingual translation nested inside itself.</p>
        </div>
        <div id="multi-col-width" style="column-width: 240px">
          <section>
            <p id="mc-p2">Multi-column width ancestor also keeps its bilingual translation nested inside itself.</p>
          </section>
        </div>
      `;

      const collected = collectReadableBlocks(document.body);
      expect(collected.map((el) => el.id)).toEqual([
        'col-1',
        'col-2',
        'rh-1',
        'gc-1',
        'mc-p1',
        'mc-p2',
      ]);

      expect(getNestingPlacement(document.getElementById('gc-1')!)).toEqual({
        nest: true,
        styledCard: false,
        phrasingNest: false,
      });
      expect(getNestingPlacement(document.getElementById('col-2')!)).toEqual({
        nest: true,
        styledCard: false,
        phrasingNest: false,
      });
      expect(getNestingPlacement(document.getElementById('mc-p1')!)).toEqual({
        nest: true,
        styledCard: false,
        phrasingNest: false,
      });
      expect(getNestingPlacement(document.getElementById('mc-p2')!)).toEqual({
        nest: true,
        styledCard: false,
        phrasingNest: false,
      });

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译文：${t}`));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.enable();
      triggerVisible(ioRecords[0]);

      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(6);
      });

      // Row structure stays strictly 2 cells per row (no extra sibling .lr-bilingual-block breaking grid)
      expect(document.querySelectorAll('#row-hdr > .lr-bilingual-block')).toHaveLength(0);
      expect(document.querySelectorAll('#row-body > .lr-bilingual-block')).toHaveLength(0);
      expect(document.querySelector('#col-1 > .lr-bilingual-block')).not.toBeNull();
      expect(document.querySelector('#col-2 > .lr-bilingual-block')).not.toBeNull();
      expect(document.querySelector('#rh-1 > .lr-bilingual-block')).not.toBeNull();
      expect(document.querySelector('#gc-1 > .lr-bilingual-block')).not.toBeNull();

      // Multi-column paragraphs keep translation nested inside <p>
      expect(document.querySelector('#multi-col-count > .lr-bilingual-block')).toBeNull();
      expect(document.querySelector('#mc-p1 > .lr-bilingual-block')).not.toBeNull();
      expect(document.querySelector('#mc-p2 > .lr-bilingual-block')).not.toBeNull();
    });
  });

  describe('6. TranslationMemoryCache 600-entry bounded LRU', () => {
    it('exports MAX_MEMORY_CACHE_ENTRIES = 600, caps entries at 600 after 650 inserts, and refreshes recency on get/set', () => {
      expect(MAX_MEMORY_CACHE_ENTRIES).toBe(600);

      const cache = new TranslationMemoryCache();
      for (let i = 0; i < 600; i += 1) {
        expect(
          cache.set(`Source paragraph ${i}`, undefined, 'standard', {
            text: `译文 ${i}`,
          }),
        ).toBe(true);
      }

      // Access entry 0 so it becomes the most recently used
      expect(cache.get('Source paragraph 0', undefined, 'standard')?.text).toBe('译文 0');
      // Re-set entry 1 so it also refreshes recency
      cache.set('Source paragraph 1', undefined, 'standard', { text: '译文 1 更新' });

      // Insert 50 more entries (total 650 inserts -> must evict oldest 50 unaccessed entries: 2..51)
      for (let i = 600; i < 650; i += 1) {
        expect(
          cache.set(`Source paragraph ${i}`, undefined, 'standard', {
            text: `译文 ${i}`,
          }),
        ).toBe(true);
      }

      expect(cache.get('Source paragraph 0', undefined, 'standard')?.text).toBe('译文 0');
      expect(cache.get('Source paragraph 1', undefined, 'standard')?.text).toBe('译文 1 更新');

      for (let i = 2; i <= 51; i += 1) {
        expect(cache.get(`Source paragraph ${i}`, undefined, 'standard')).toBeUndefined();
      }

      let survivingCount = 0;
      for (let i = 0; i < 650; i += 1) {
        if (cache.get(`Source paragraph ${i}`, undefined, 'standard')) {
          survivingCount += 1;
        }
      }
      expect(survivingCount).toBe(600);

      // Verify custom bounded cache capacity for exact eviction order
      const small = new TranslationMemoryCache(3);
      small.set('A', undefined, 'standard', { text: '甲' });
      small.set('B', undefined, 'standard', { text: '乙' });
      small.set('C', undefined, 'standard', { text: '丙' });
      expect(small.get('A', undefined, 'standard')?.text).toBe('甲');
      small.set('D', undefined, 'standard', { text: '丁' });
      expect(small.get('B', undefined, 'standard')).toBeUndefined();
      expect(small.get('A', undefined, 'standard')?.text).toBe('甲');
      expect(small.get('C', undefined, 'standard')?.text).toBe('丙');
      expect(small.get('D', undefined, 'standard')?.text).toBe('丁');
    });
  });

  describe('7. A3 F-001 Named-Slot Sibling Visibility & A3 F-002 Unrendered Light DOM Exclusion', () => {
    it('mirrors named slot attribute on Light DOM sibling blocks across bilingual/chinese/reassignment and cleans up cleanly (A3 F-001)', async () => {
      const host = document.createElement('my-slotted-article');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <div id="wrap-body"><slot name="body"></slot></div>
        <div id="wrap-alt"><slot name="alt"></slot></div>
        <div id="wrap-default"><slot></slot></div>
      `;

      const pSlotted = document.createElement('p');
      pSlotted.id = 'slotted-body-p';
      pSlotted.setAttribute('slot', 'body');
      pSlotted.textContent = 'Named slot paragraph projects both source and sibling translation cleanly.';
      host.appendChild(pSlotted);
      document.body.appendChild(host);

      const slotBody = shadow.querySelector<HTMLSlotElement>('slot[name="body"]')!;
      const slotAlt = shadow.querySelector<HTMLSlotElement>('slot[name="alt"]')!;
      const slotDefault = shadow.querySelector<HTMLSlotElement>('slot:not([name])')!;

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译文：${t}`));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );

      // 1. Bilingual mode: sibling block inserted in Light DOM with mirrored slot="body"
      translator.setMode('bilingual');
      triggerVisible(ioRecords[0], [pSlotted]);
      await vi.waitFor(() => {
        expect(pSlotted.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
      });

      const siblingBlock = pSlotted.nextElementSibling as HTMLElement;
      expect(siblingBlock.parentElement).toBe(host);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(siblingBlock.getAttribute('slot')).toBe('body');
      expect(siblingBlock.dataset.lrMirroredSlot).toBe('body');
      expect(slotBody.assignedElements()).toEqual([pSlotted, siblingBlock]);

      // 2. Chinese mode: source hidden while sibling translation remains projected into slot="body"
      translator.setMode('chinese');
      expect(pSlotted.dataset.lrHiddenSource).toBe('true');
      expect(siblingBlock.dataset.lrMode).toBe('chinese');
      expect(siblingBlock.getAttribute('slot')).toBe('body');
      expect(siblingBlock.dataset.lrMirroredSlot).toBe('body');
      expect(slotBody.assignedElements()).toContain(siblingBlock);

      // 3. Slot reassignment to another named slot updates sibling slot attribute dynamically
      pSlotted.setAttribute('slot', 'alt');
      await vi.waitFor(() => {
        expect(siblingBlock.getAttribute('slot')).toBe('alt');
        expect(siblingBlock.dataset.lrMirroredSlot).toBe('alt');
      });
      expect(slotAlt.assignedElements()).toEqual([pSlotted, siblingBlock]);
      expect(slotBody.assignedElements()).toHaveLength(0);

      // 4. Losing named slot (falling back to default <slot>) removes mirrored slot attribute
      pSlotted.removeAttribute('slot');
      await vi.waitFor(() => {
        expect(siblingBlock.hasAttribute('slot')).toBe(false);
        expect(siblingBlock.dataset.lrMirroredSlot).toBeUndefined();
      });
      expect(slotDefault.assignedElements()).toEqual([pSlotted, siblingBlock]);

      // 5. Reassign back to named slot, then disable -> 0 residue
      pSlotted.setAttribute('slot', 'body');
      await vi.waitFor(() => {
        expect(siblingBlock.getAttribute('slot')).toBe('body');
      });

      translator.disable();
      expect(host.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(pSlotted.dataset.lrHiddenSource).toBeUndefined();
      expect(slotBody.assignedElements()).toEqual([pSlotted]);
    });

    it('excludes unrendered direct Light DOM child text and hidden-slot projected children during descendant text walks while preserving Chinese-mode bookkeeping (A3 F-002)', async () => {
      const inlineHost = document.createElement('my-inline-widget');
      const inlineShadow = inlineHost.attachShadow({ mode: 'open' });
      inlineShadow.innerHTML = `
        <div hidden><slot name="hid"></slot></div>
        <details><summary>Toggle</summary><slot name="det-hid"></slot></details>
        <dialog><slot name="dlg-hid"></slot></dialog>
        <slot name="vis"></slot>
      `;
      inlineHost.appendChild(document.createTextNode('Unassigned direct light text '));
      const unslottedSpan = document.createElement('span');
      unslottedSpan.textContent = 'Unslotted child text ';
      const hidSpan = document.createElement('span');
      hidSpan.setAttribute('slot', 'hid');
      hidSpan.textContent = 'Hidden slot text ';
      const detHidSpan = document.createElement('span');
      detHidSpan.setAttribute('slot', 'det-hid');
      detHidSpan.textContent = 'Closed details slot text ';
      const dlgHidSpan = document.createElement('span');
      dlgHidSpan.setAttribute('slot', 'dlg-hid');
      dlgHidSpan.textContent = 'Closed dialog slot text ';
      const visSpan = document.createElement('span');
      visSpan.setAttribute('slot', 'vis');
      visSpan.textContent = 'Rendered slotted phrase';
      inlineHost.append(unslottedSpan, hidSpan, detHidSpan, dlgHidSpan, visSpan);

      const defaultVisibleHost = document.createElement('my-default-widget');
      defaultVisibleHost.attachShadow({ mode: 'open' }).innerHTML = '<span><slot></slot></span>';
      defaultVisibleHost.textContent = 'Projected default text';

      const defaultHiddenHost = document.createElement('my-default-hidden');
      defaultHiddenHost.attachShadow({ mode: 'open' }).innerHTML = '<div hidden><slot></slot></div>';
      defaultHiddenHost.textContent = 'Hidden default text';

      const pWrap = document.createElement('p');
      pWrap.id = 'composed-walk-p';
      pWrap.append(
        document.createTextNode('Visible intro '),
        inlineHost,
        document.createTextNode(' and '),
        defaultVisibleHost,
        document.createTextNode(' '),
        defaultHiddenHost,
        document.createTextNode(' tail.'),
      );
      document.body.appendChild(pWrap);

      expect(extractSourceText(pWrap)).toBe(
        'Visible intro Rendered slotted phrase and Projected default text tail.',
      );

      const translateBatch = vi.fn(async (texts: string[]) => texts.map(() => '组合可见性测试译文。'));
      const translator = trackTranslator(
        new BilingualTranslator({ translateBatch, style: 'subtle' }),
      );
      translator.setMode('chinese');
      triggerVisible(ioRecords[0], [pWrap]);

      await vi.waitFor(() => {
        expect(pWrap.dataset.lrHiddenSource).toBe('true');
      });
      expect(translateBatch).toHaveBeenCalledTimes(1);
      expect(translateBatch.mock.calls[0][0]).toEqual([
        'Visible intro Rendered slotted phrase and Projected default text tail.',
      ]);
      // Even while sourceEl is hidden in Chinese mode, extractSourceText still resolves identically
      expect(extractSourceText(pWrap)).toBe(
        'Visible intro Rendered slotted phrase and Projected default text tail.',
      );
    });
  });
});
