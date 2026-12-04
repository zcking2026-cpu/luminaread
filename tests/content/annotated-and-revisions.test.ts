import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilingualTranslator,
  type BatchProgressCallback,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';
import { QUALITY_STATUS_LABELS } from '../../src/content/translator/dom-renderer';
import type {
  BlockFeedbackTarget,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../../src/shared/types/context';
import type { TranslationQualityStatus } from '../../src/shared/types/quality';
import { buildRevisionId } from '../../src/shared/utils/revision-anchor';

interface MockObserver {
  callback: IntersectionObserverCallback;
  elements: HTMLElement[];
  disconnected: boolean;
}

let observers: MockObserver[] = [];

class FakeIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = '240px 0px';
  readonly thresholds = [0];
  private readonly record: MockObserver;

  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, elements: [], disconnected: false };
    observers.push(this.record);
  }

  observe(el: Element): void {
    const htmlEl = el as HTMLElement;
    if (!this.record.elements.includes(htmlEl)) {
      this.record.elements.push(htmlEl);
    }
  }

  unobserve(el: Element): void {
    this.record.elements = this.record.elements.filter((item) => item !== el);
  }

  disconnect(): void {
    this.record.disconnected = true;
    this.record.elements = [];
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function triggerAllVisible(obs: MockObserver, targets?: HTMLElement[]): void {
  const list = targets ?? [...obs.elements];
  obs.callback(
    list.map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry),
    {} as IntersectionObserver,
  );
}

describe('Phase 4 & 6: annotated mode, 8 quality statuses, hover pairing, Chinese peek & F-011 revisions', () => {
  const activeTranslators: BilingualTranslator[] = [];

  function track(translator: BilingualTranslator): BilingualTranslator {
    activeTranslators.push(translator);
    return translator;
  }

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    for (const t of activeTranslators.splice(0, activeTranslators.length)) {
      t.destroy();
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('renders annotated mode losslessly, switches bilingual <-> chinese <-> annotated with 0 extra LLM calls, and cleans up 100%', async () => {
    document.body.innerHTML = `
      <article>
        <h1 id="a-h1">Understanding Zero-Trust Security Architecture</h1>
        <p id="a-p1">Zero-trust verifies every request continuously instead of trusting the network perimeter.</p>
        <p id="a-p2">Mutual TLS enforces cryptographic identity across every microservice hop.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
        _options?: BatchTranslateOptions,
      ) => {
        const translations = texts.map((t, i) => `注解译文${i + 1}：[[hl]]核心要点[[/hl]] ${t.slice(0, 12)}`);
        translations.forEach((txt, idx) =>
          onProgress(idx, txt, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'completeness_passed',
          }),
        );
        return {
          translations,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'completeness_passed' as const),
        };
      },
    );

    const translator = track(
      new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        highlightKeyPoints: true,
        getPageUrl: () => 'https://example.com/annotated-test',
      }),
    );

    expect(translator.toggle('annotated')).toBe('annotated');
    expect(translator.getMode()).toBe('annotated');

    const obs = observers[observers.length - 1];
    triggerAllVisible(obs);

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-annotated-block')).toHaveLength(3);
    });

    expect(translateBatchStream).toHaveBeenCalledTimes(1);

    const h1 = document.getElementById('a-h1')!;
    const p1 = document.getElementById('a-p1')!;
    const p2 = document.getElementById('a-p2')!;
    const p1Block = p1.nextElementSibling as HTMLElement;

    // Source elements MUST remain intact and visible in annotated mode
    expect(h1.dataset.lrHiddenSource).toBeUndefined();
    expect(p1.dataset.lrHiddenSource).toBeUndefined();
    expect(p2.dataset.lrHiddenSource).toBeUndefined();
    expect(p1Block.classList.contains('lr-bilingual-block')).toBe(true);
    expect(p1Block.classList.contains('lr-annotated-block')).toBe(true);
    expect(p1Block.dataset.lrMode).toBe('annotated');
    expect(p1Block.querySelector('mark.lr-key-highlight')?.textContent).toBe('核心要点');

    // Switch annotated -> chinese -> bilingual -> annotated in place with 0 extra LLM calls
    translator.setMode('chinese');
    expect(translateBatchStream).toHaveBeenCalledTimes(1);
    expect(p1.dataset.lrHiddenSource).toBe('true');
    expect(p1Block.dataset.lrMode).toBe('chinese');
    expect(p1Block.classList.contains('lr-annotated-block')).toBe(false);
    expect(p1Block.querySelector('.lr-peek-source-btn')).not.toBeNull();

    translator.setMode('bilingual');
    expect(translateBatchStream).toHaveBeenCalledTimes(1);
    expect(p1.dataset.lrHiddenSource).toBeUndefined();
    expect(p1Block.dataset.lrMode).toBe('bilingual');
    expect(p1Block.classList.contains('lr-annotated-block')).toBe(false);
    expect(p1Block.querySelector('.lr-peek-source-btn')).toBeNull();

    translator.setMode('annotated');
    expect(translateBatchStream).toHaveBeenCalledTimes(1);
    expect(p1.dataset.lrHiddenSource).toBeUndefined();
    expect(p1Block.dataset.lrMode).toBe('annotated');
    expect(p1Block.classList.contains('lr-annotated-block')).toBe(true);

    // Also verify cached restore and forced retranslate accept 'annotated'
    translator.retranslateCurrentPage('annotated');
    expect(translator.getMode()).toBe('annotated');
    triggerAllVisible(observers[observers.length - 1]);
    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(2);
      expect(document.querySelectorAll('.lr-annotated-block')).toHaveLength(3);
    });

    // disable() leaves 0 residue
    translator.disable();
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    expect(document.querySelectorAll('.lr-annotated-block')).toHaveLength(0);
    expect(document.querySelectorAll('.lr-pair-active')).toHaveLength(0);
    expect(document.querySelectorAll('[data-lr-hidden-source], [data-lr-peeking-source]')).toHaveLength(0);

    // restoreCachedMode('annotated') works cleanly
    translator.restoreCachedMode('annotated');
    expect(translator.getMode()).toBe('annotated');
    translator.destroy();
    expect(document.querySelectorAll('.lr-annotated-block')).toHaveLength(0);
  });

  it('renders all 8 TranslationQualityStatus badges cleanly without polluting pure finalized block textContent', async () => {
    const statuses: TranslationQualityStatus[] = [
      'completeness_passed',
      'structure_passed',
      'facts_passed',
      'terminology_passed',
      'semantic_unverified',
      'potential_ambiguity',
      'failed',
      'user_revised',
    ];

    document.body.innerHTML = `<article>${statuses
      .map(
        (status, i) =>
          `<p id="q-${i}">Quality status test paragraph number ${i + 1} for ${status} verification.</p>`,
      )
      .join('')}</article>`;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const translations = texts.map((_, idx) =>
          statuses[idx] === 'failed' ? '' : `状态译文-${idx}`,
        );
        const tiers = statuses.map((s) =>
          s === 'failed'
            ? ('failed' as const)
            : s === 'potential_ambiguity'
              ? ('provisional' as const)
              : ('accepted' as const),
        );
        translations.forEach((txt, idx) => {
          onProgress(idx, txt, true, 'v1-hl', {
            acceptanceTier: tiers[idx],
            qualityStatus: statuses[idx],
            ...(tiers[idx] === 'provisional' ? { provisional: true } : {}),
          });
        });
        return {
          translations,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: tiers,
          qualityStatuses: statuses,
        };
      },
    );

    const translator = track(
      new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        batchSize: 12,
      }),
    );
    translator.setMode('bilingual');
    triggerAllVisible(observers[observers.length - 1]);

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(
        statuses.length,
      );
    });

    statuses.forEach((status, idx) => {
      const p = document.getElementById(`q-${idx}`)!;
      const block = p.nextElementSibling as HTMLElement;
      expect(block.dataset.lrQualityStatus).toBe(status);
      expect(block.dataset.lrQualityLabel).toBe(QUALITY_STATUS_LABELS[status]);

      const dot = block.querySelector<HTMLElement>('.lr-quality-dot');
      expect(dot).not.toBeNull();
      expect(dot?.dataset.lrQualityStatus).toBe(status);
      expect(dot?.dataset.lrLabel).toBe(QUALITY_STATUS_LABELS[status]);
      expect(dot?.title).toBe(QUALITY_STATUS_LABELS[status]);
      expect(dot?.textContent).toBe('');

      // Clean accepted / revised blocks MUST keep 100% pure textContent
      if (status !== 'failed' && status !== 'potential_ambiguity') {
        expect(block.textContent).toBe(`状态译文-${idx}`);
      }
    });
  });

  it('pairs source and translation blocks with .lr-pair-active on hover and removes listeners cleanly on disable', async () => {
    document.body.innerHTML = `
      <article>
        <p id="hover-p">Hover pairing highlights both original English and translated Chinese smoothly.</p>
      </article>
    `;

    const translateBatch = vi.fn(async () => ['悬停配对会同时高亮原文与译文。']);
    const translator = track(new BilingualTranslator({ translateBatch, style: 'subtle' }));
    translator.setMode('bilingual');
    triggerAllVisible(observers[observers.length - 1]);

    const p = document.getElementById('hover-p')!;
    await vi.waitFor(() => {
      const block = p.nextElementSibling as HTMLElement | null;
      expect(block?.dataset.lrLoading).toBe('false');
    });

    const block = p.nextElementSibling as HTMLElement;
    expect(p.classList.contains('lr-pair-active')).toBe(false);
    expect(block.classList.contains('lr-pair-active')).toBe(false);

    // Hover source -> both highlighted
    p.dispatchEvent(new MouseEvent('pointerenter', { bubbles: false }));
    expect(p.classList.contains('lr-pair-active')).toBe(true);
    expect(block.classList.contains('lr-pair-active')).toBe(true);

    p.dispatchEvent(new MouseEvent('pointerleave', { bubbles: false }));
    expect(p.classList.contains('lr-pair-active')).toBe(false);
    expect(block.classList.contains('lr-pair-active')).toBe(false);

    // Hover translation block -> both highlighted
    block.dispatchEvent(new MouseEvent('pointerenter', { bubbles: false }));
    expect(p.classList.contains('lr-pair-active')).toBe(true);
    expect(block.classList.contains('lr-pair-active')).toBe(true);

    // Disabling while hovered clears .lr-pair-active and detaches listeners
    translator.disable();
    expect(p.classList.contains('lr-pair-active')).toBe(false);
    expect(p.hasAttribute('class')).toBe(false);

    // Subsequent pointerenter on sourceEl must NOT re-add .lr-pair-active (listener removed!)
    p.dispatchEvent(new MouseEvent('pointerenter', { bubbles: false }));
    expect(p.classList.contains('lr-pair-active')).toBe(false);
  });

  it('enforces trusted clicks for pure-Chinese original peek & block feedback buttons and resets peek on mode switch', async () => {
    document.body.innerHTML = `
      <article>
        <p id="peek-p">Pure Chinese mode lets readers temporarily peek at the original English paragraph.</p>
        <ul>
          <li id="peek-li">Nested list item also supports temporary original text peek cleanly.</li>
        </ul>
      </article>
    `;

    const capturedClicks = new WeakMap<EventTarget, EventListener[]>();
    const origAdd = HTMLElement.prototype.addEventListener;
    const spy = vi.spyOn(HTMLElement.prototype, 'addEventListener').mockImplementation(function (
      this: HTMLElement,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type === 'click' && typeof listener === 'function') {
        const list = capturedClicks.get(this) ?? [];
        list.push(listener);
        capturedClicks.set(this, list);
      }
      return origAdd.call(this, type, listener, options);
    });

    const revisionTargets: BlockFeedbackTarget[] = [];
    const errorTargets: BlockFeedbackTarget[] = [];

    try {
      const translateBatch = vi.fn(async (texts: string[]) =>
        texts.map((_, i) => `纯中文译文-${i}`),
      );
      const translator = track(
        new BilingualTranslator({
          translateBatch,
          style: 'subtle',
          requireTrustedRetryEvents: true,
          onRequestBlockRevision: (target) => revisionTargets.push(target),
          onRequestBlockErrorReport: (target) => errorTargets.push(target),
        }),
      );
      translator.setMode('chinese');
      triggerAllVisible(observers[observers.length - 1]);

      const peekP = document.getElementById('peek-p')!;
      const peekLi = document.getElementById('peek-li')!;
      await vi.waitFor(() => {
        const b = peekP.nextElementSibling as HTMLElement | null;
        expect(b?.dataset.lrMode).toBe('chinese');
        expect(peekLi.querySelector<HTMLElement>('.lr-bilingual-block')?.dataset.lrMode).toBe(
          'chinese',
        );
      });

      const blockP = peekP.nextElementSibling as HTMLElement;
      const blockLi = peekLi.querySelector<HTMLElement>('.lr-bilingual-block')!;
      const peekBtn = blockP.querySelector<HTMLElement>('[data-lr-action="peek-source"]');
      const reviseBtn = blockP.querySelector<HTMLElement>('[data-lr-action="revise"]');
      const errorBtn = blockP.querySelector<HTMLElement>('[data-lr-action="report-error"]');

      expect(peekBtn).not.toBeNull();
      expect(reviseBtn).not.toBeNull();
      expect(errorBtn).not.toBeNull();
      expect(peekP.dataset.lrHiddenSource).toBe('true');

      // 1. Untrusted synthetic clicks MUST be rejected when requireTrustedRetryEvents: true
      peekBtn!.click();
      reviseBtn!.click();
      errorBtn!.click();
      expect(peekP.dataset.lrHiddenSource).toBe('true');
      expect(blockP.dataset.lrPeekingSource).toBeUndefined();
      expect(revisionTargets).toHaveLength(0);
      expect(errorTargets).toHaveLength(0);

      // 2. Trusted click toggles temporary original peek ON while keeping mode === 'chinese'
      const fireTrustedClick = (btn: HTMLElement): void => {
        const handlers = capturedClicks.get(btn) ?? [];
        expect(handlers.length).toBeGreaterThan(0);
        handlers[0].call(btn, {
          type: 'click',
          isTrusted: true,
          preventDefault() {},
          stopPropagation() {},
        } as unknown as MouseEvent);
      };

      fireTrustedClick(peekBtn!);
      expect(blockP.dataset.lrMode).toBe('chinese');
      expect(blockP.dataset.lrPeekingSource).toBe('true');
      expect(peekP.dataset.lrPeekingSource).toBe('true');
      expect(peekP.dataset.lrHiddenSource).toBeUndefined();
      expect(peekBtn?.getAttribute('aria-pressed')).toBe('true');

      // Clicking again hides original again
      fireTrustedClick(peekBtn!);
      expect(blockP.dataset.lrPeekingSource).toBeUndefined();
      expect(peekP.dataset.lrPeekingSource).toBeUndefined();
      expect(peekP.dataset.lrHiddenSource).toBe('true');
      expect(peekBtn?.getAttribute('aria-pressed')).toBe('false');

      // Nested <li> peek toggle
      const liPeekBtn = blockLi.querySelector<HTMLElement>('[data-lr-action="peek-source"]')!;
      expect(peekLi.dataset.lrHiddenNested).toBe('true');
      fireTrustedClick(liPeekBtn);
      expect(peekLi.dataset.lrHiddenNested).toBeUndefined();
      expect(blockLi.dataset.lrPeekingSource).toBe('true');

      // Mode switch cleanly resets peek state on all blocks
      fireTrustedClick(peekBtn!);
      expect(blockP.dataset.lrPeekingSource).toBe('true');
      translator.setMode('annotated');
      expect(blockP.dataset.lrPeekingSource).toBeUndefined();
      expect(peekP.dataset.lrPeekingSource).toBeUndefined();
      expect(blockLi.dataset.lrPeekingSource).toBeUndefined();
      expect(peekLi.dataset.lrPeekingSource).toBeUndefined();
      expect(blockP.querySelector('[data-lr-action="peek-source"]')).toBeNull();

      // 3. Trusted clicks on revise & report-error fire callbacks with exact BlockFeedbackTarget
      fireTrustedClick(reviseBtn!);
      fireTrustedClick(errorBtn!);
      expect(revisionTargets).toHaveLength(1);
      expect(errorTargets).toHaveLength(1);
      expect(revisionTargets[0].currentTranslation).toBe('纯中文译文-0');
      expect(revisionTargets[0].originalTranslation).toBe('纯中文译文-0');
      expect(revisionTargets[0].style).toBe('standard');
      expect(revisionTargets[0].descriptor.sourceText).toContain('Pure Chinese mode lets readers');
      expect(errorTargets[0].descriptor.occurrenceKey).toBe(
        revisionTargets[0].descriptor.occurrenceKey,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('F-011: isolates duplicate paragraph revisions by occurrence, refuses transfer on sibling deletion, supports manual rebind, and restores machine translation on remove', async () => {
    const pageUrl = 'https://example.com/docs/f011-revisions';
    document.body.innerHTML = `
      <article>
        <h2 id="sec-h2">Deployment Checklist</h2>
        <p id="lead-p">Verify container image signatures before rollout.</p>
        <p id="dup-0">Restart the worker pool gracefully after applying configuration.</p>
        <p id="dup-1">Restart the worker pool gracefully after applying configuration.</p>
        <p id="tail-p">Confirm health checks remain green for five minutes.</p>
      </article>
    `;

    const unappliedHistory: UnappliedRevisionEntry[][] = [];
    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const out = texts.map((t) =>
          t.includes('Restart the worker pool') ? '应用配置后优雅重启工作池。' : `机翻：${t.slice(0, 10)}`,
        );
        out.forEach((txt, idx) =>
          onProgress(idx, txt, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'facts_passed',
          }),
        );
        return {
          translations: out,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'facts_passed' as const),
        };
      },
    );

    const translator = track(
      new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        translationStyle: 'standard',
        getPageUrl: () => pageUrl,
        onUnappliedRevisionsChange: (entries) => {
          unappliedHistory.push(entries);
        },
      }),
    );

    translator.setMode('bilingual');
    triggerAllVisible(observers[observers.length - 1]);

    const dup0 = document.getElementById('dup-0')!;
    const dup1 = document.getElementById('dup-1')!;
    await vi.waitFor(() => {
      expect((dup0.nextElementSibling as HTMLElement | null)?.textContent).toBe(
        '应用配置后优雅重启工作池。',
      );
      expect((dup1.nextElementSibling as HTMLElement | null)?.textContent).toBe(
        '应用配置后优雅重启工作池。',
      );
    });

    // 1. Inspect live descriptors: two duplicate occurrences with groupSize=2 and distinct indices 0 & 1
    const descriptors = translator.getLiveBlockDescriptors();
    const dupDescriptors = descriptors.filter((d) =>
      d.sourceText.includes('Restart the worker pool'),
    );
    expect(dupDescriptors).toHaveLength(2);
    expect(dupDescriptors[0].duplicateOccurrenceIndex).toBe(0);
    expect(dupDescriptors[0].duplicateGroupSize).toBe(2);
    expect(dupDescriptors[1].duplicateOccurrenceIndex).toBe(1);
    expect(dupDescriptors[1].duplicateGroupSize).toBe(2);
    expect(dupDescriptors[0].occurrenceKey).not.toBe(dupDescriptors[1].occurrenceKey);

    // 2. Revise ONLY occurrence #1 (#dup-1) -> #dup-0 MUST remain untouched!
    const desc1 = dupDescriptors[1];
    const rev1: TranslationRevisionRecord = {
      id: buildRevisionId(pageUrl, 'standard', desc1.occurrenceKey),
      pageUrl,
      style: 'standard',
      occurrenceKey: desc1.occurrenceKey,
      sectionPathHash: desc1.sectionPathHash,
      tagName: desc1.tagName,
      sourceHash: desc1.sourceHash,
      duplicateOccurrenceIndex: desc1.duplicateOccurrenceIndex,
      duplicateGroupSize: desc1.duplicateGroupSize,
      sourceRevision: desc1.sourceRevision,
      anchorContextHash: desc1.anchorContextHash,
      sourceText: desc1.sourceText,
      originalTranslation: '应用配置后优雅重启工作池。',
      revisedTranslation: '【人工修订】配置生效后请分批平滑重启工作线程池。',
      createdAt: 1000,
      updatedAt: 1000,
    };

    expect(translator.applyRevisionUpdate(rev1)).toBe(true);
    const block0 = dup0.nextElementSibling as HTMLElement;
    const block1 = dup1.nextElementSibling as HTMLElement;
    expect(block1.textContent).toBe('【人工修订】配置生效后请分批平滑重启工作线程池。');
    expect(block1.dataset.lrQualityStatus).toBe('user_revised');
    expect(block1.dataset.lrQualityLabel).toBe('人工修订');
    expect(block0.textContent).toBe('应用配置后优雅重启工作池。');
    expect(block0.dataset.lrQualityStatus).toBe('facts_passed');
    expect(translator.getUnappliedRevisions()).toHaveLength(0);

    // 3. MANDATORY F-011 REGRESSION: Delete the revised duplicate #dup-1 from DOM!
    dup1.remove();

    // Wait for MutationObserver OR explicit re-evaluation -> surviving #dup-0 MUST NOT inherit rev1!
    await vi.waitFor(() => {
      expect(translator.getUnappliedRevisions()).toHaveLength(1);
    });

    const unappliedAfterDelete = translator.applyPageRevisions([rev1]);
    expect(unappliedAfterDelete).toHaveLength(1);
    expect(unappliedAfterDelete[0].revision.id).toBe(rev1.id);
    expect(unappliedAfterDelete[0].reason).toBe('duplicate_sibling_deleted');
    expect(unappliedHistory[unappliedHistory.length - 1]?.[0]?.reason).toBe(
      'duplicate_sibling_deleted',
    );

    // Surviving identical #dup-0 MUST still hold original machine translation (NEVER inherited!)
    expect(block0.textContent).toBe('应用配置后优雅重启工作池。');
    expect(block0.dataset.lrQualityStatus).toBe('facts_passed');

    // 4. Explicit manual rebinding onto surviving #dup-0 binds cleanly and updates occurrence metadata
    const liveAfterDelete = translator.getLiveBlockDescriptors();
    const survivingDesc = liveAfterDelete.find((d) =>
      d.sourceText.includes('Restart the worker pool'),
    )!;
    expect(survivingDesc.duplicateOccurrenceIndex).toBe(0);
    expect(survivingDesc.duplicateGroupSize).toBe(1);

    const rebound = translator.rebindUnappliedRevision(rev1.id, survivingDesc.occurrenceKey);
    expect(rebound).not.toBeNull();
    expect(rebound!.occurrenceKey).toBe(survivingDesc.occurrenceKey);
    expect(rebound!.duplicateOccurrenceIndex).toBe(0);
    expect(rebound!.duplicateGroupSize).toBe(1);
    expect(rebound!.id).toBe(buildRevisionId(pageUrl, 'standard', survivingDesc.occurrenceKey));

    expect(block0.textContent).toBe('【人工修订】配置生效后请分批平滑重启工作线程池。');
    expect(block0.dataset.lrQualityStatus).toBe('user_revised');
    expect(translator.getUnappliedRevisions()).toHaveLength(0);

    // 5. Removing revision restores the original machine translation and prior qualityStatus!
    expect(translator.removeRevisionById(rebound!.id)).toBe(true);
    expect(block0.textContent).toBe('应用配置后优雅重启工作池。');
    expect(block0.dataset.lrQualityStatus).toBe('facts_passed');
    expect(translator.removeRevisionById(rebound!.id)).toBe(false);

    // 6. resetForNavigation clears stored revisions cleanly
    translator.resetForNavigation();
    expect(translator.getUnappliedRevisions()).toHaveLength(0);
  });

  it('mirrors annotated, hover-pairing, quality-dot, peek-button, and citation-flash CSS inside open Shadow DOM', async () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shP = document.createElement('p');
    shP.id = 'sh-annotated-p';
    shP.textContent = 'Shadow DOM paragraph renders annotated mode and cleans up completely.';
    shadow.appendChild(shP);
    document.body.appendChild(host);

    const translateBatch = vi.fn(async () => ['影子 DOM 注解译文。']);
    const translator = track(new BilingualTranslator({ translateBatch, style: 'subtle' }));
    translator.setMode('annotated');
    triggerAllVisible(observers[observers.length - 1]);

    await vi.waitFor(() => {
      expect(shadow.querySelectorAll('.lr-annotated-block')).toHaveLength(1);
    });

    const shadowStyle = shadow.querySelector<HTMLStyleElement>('style[data-lr-shadow-style="true"]');
    expect(shadowStyle).not.toBeNull();
    expect(shadowStyle?.textContent).toContain('.lr-annotated-block');
    expect(shadowStyle?.textContent).toContain('.lr-pair-active');
    expect(shadowStyle?.textContent).toContain('.lr-block-controls');
    expect(shadowStyle?.textContent).toContain('.lr-quality-dot');
    expect(shadowStyle?.textContent).toContain('.lr-peek-source-btn');
    expect(shadowStyle?.textContent).toContain('.lr-citation-flash');

    translator.disable();
    expect(shadow.querySelectorAll('.lr-annotated-block')).toHaveLength(0);
    expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    expect(shadow.querySelectorAll('style[data-lr-shadow-style="true"]')).toHaveLength(0);
  });
});
