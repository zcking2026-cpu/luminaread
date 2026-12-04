import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
  BilingualTranslator,
  type BatchProgressCallback,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';
import { ContentApp } from '../../src/content/components/ContentApp';
import {
  createProductionTranslatorCallbackProps,
  DEFAULT_CONTENT_PUBLIC_SETTINGS,
} from '../../src/content/index';
import { createTranslateBatchStreamBridge } from '../../src/content/translate-batch-bridge';
import { QUALITY_STATUS_LABELS } from '../../src/content/translator/dom-renderer';
import type {
  BlockFeedbackTarget,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../../src/shared/types/context';
import type { StreamEvent } from '../../src/shared/types/messages';
import type { TranslationQualityStatus } from '../../src/shared/types/quality';
import { buildRevisionId } from '../../src/shared/utils/revision-anchor';
import { normalizePageUrl } from '../../src/shared/utils/url';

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

      // Rule-pass statuses MUST render an independent semantic-unverified indicator (A3 F-005)
      const unverified = block.querySelector<HTMLElement>('[data-lr-semantic-verified="false"]');
      const isRulePass =
        status === 'completeness_passed' ||
        status === 'structure_passed' ||
        status === 'facts_passed' ||
        status === 'terminology_passed';
      if (isRulePass) {
        expect(unverified).not.toBeNull();
        expect(unverified?.dataset.lrLabel).toBe('未语义核验');
        expect(unverified?.title).toBe('规则已核验 · 未语义核验');
        expect(unverified?.getAttribute('aria-label')).toBe('规则已核验 · 未语义核验');
        expect(unverified?.textContent).toBe('');
      } else {
        expect(unverified).toBeNull();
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

  it('tracks block effectiveStyle & providerFingerprint provenance from bridge/stream through revision overlay & feedback targets (A1 F-009)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="prov-1">First block receives fast-provider concise fallback provenance.</p>
        <p id="prov-2">Second block has no provider fingerprint metadata available.</p>
      </article>
    `;

    const postMessages: unknown[] = [];
    const portListeners: Array<(msg: unknown) => void> = [];
    const mockPort = {
      name: 'luminaread-stream',
      postMessage: vi.fn((req: unknown) => {
        postMessages.push(req);
        queueMicrotask(() => {
          const prog: StreamEvent = {
            type: 'BATCH_PROGRESS',
            index: 0,
            text: '第一段溯源译文。',
            done: true,
            markupFormat: 'v1-hl',
            acceptanceTier: 'accepted',
            qualityStatus: 'facts_passed',
            effectiveStyle: 'standard',
            providerFingerprint: 'fp:fast-model-1',
            conciseFallback: true,
          };
          const doneEv: StreamEvent = {
            type: 'DONE',
            payload: {
              fullProse: '',
              translations: ['第一段溯源译文。', '第二段无溯源译文。'],
              translationMarkupFormats: ['v1-hl', 'v1-hl'],
              translationAcceptanceTiers: ['accepted', 'accepted'],
              translationQualityStatuses: ['facts_passed', 'completeness_passed'],
              translationEffectiveStyles: ['standard', undefined],
              translationProviderFingerprints: ['fp:fast-model-1', undefined],
            },
          };
          for (const fn of portListeners) {
            fn(prog);
            fn(doneEv);
          }
        });
      }),
      disconnect: vi.fn(),
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => portListeners.push(fn),
        removeListener: vi.fn(),
      },
      onDisconnect: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    };

    vi.stubGlobal('chrome', {
      runtime: {
        connect: vi.fn(() => mockPort),
        lastError: undefined,
      },
    });

    const revisionTargets: BlockFeedbackTarget[] = [];
    const errorTargets: BlockFeedbackTarget[] = [];
    const translator = track(
      new BilingualTranslator({
        translateBatchStream: createTranslateBatchStreamBridge({
          getPageUrl: () => 'https://example.com/provenance',
        }),
        style: 'subtle',
        translationStyle: 'concise',
        requireTrustedRetryEvents: false,
        getPageUrl: () => 'https://example.com/provenance',
        onRequestBlockRevision: (t) => revisionTargets.push(t),
        onRequestBlockErrorReport: (t) => errorTargets.push(t),
      }),
    );

    translator.setMode('bilingual');
    triggerAllVisible(observers[observers.length - 1]);

    const p1 = document.getElementById('prov-1')!;
    const p2 = document.getElementById('prov-2')!;
    await vi.waitFor(() => {
      const b2 = p2.nextElementSibling as HTMLElement | null;
      expect(b2?.dataset.lrLoading).toBe('false');
    });

    // Bridge forwarded navigationGeneration on TRANSLATE_BATCH
    expect(postMessages[0]).toMatchObject({
      kind: 'TRANSLATE_BATCH',
      navigationGeneration: 1,
      translationStyle: 'concise',
    });

    const block1 = p1.nextElementSibling as HTMLElement;
    const block2 = p2.nextElementSibling as HTMLElement;
    expect(block1.dataset.lrEffectiveStyle).toBe('standard');
    expect(block1.dataset.lrProviderFingerprint).toBe('fp:fast-model-1');
    expect(block2.dataset.lrEffectiveStyle).toBeUndefined();
    expect(block2.dataset.lrProviderFingerprint).toBeUndefined();

    // Feedback targets preserve resolved provenance (or explicit undefined when unavailable)
    block1.querySelector<HTMLElement>('[data-lr-action="report-error"]')!.click();
    block2.querySelector<HTMLElement>('[data-lr-action="report-error"]')!.click();
    expect(errorTargets).toHaveLength(2);
    expect(errorTargets[0].style).toBe('concise');
    expect(errorTargets[0].effectiveStyle).toBe('standard');
    expect(errorTargets[0].providerFingerprint).toBe('fp:fast-model-1');
    expect(errorTargets[1].effectiveStyle).toBeUndefined();
    expect(errorTargets[1].providerFingerprint).toBeUndefined();

    // Provenance survives user revision overlay AND machine translation restore
    const desc1 = translator.getLiveBlockDescriptors()[0];
    const rev1: TranslationRevisionRecord = {
      id: buildRevisionId('https://example.com/provenance', 'concise', desc1.occurrenceKey),
      pageUrl: 'https://example.com/provenance',
      style: 'concise',
      ...desc1,
      originalTranslation: '第一段溯源译文。',
      revisedTranslation: '人工修订后仍保留溯源。',
      createdAt: 1000,
      updatedAt: 1000,
    };
    translator.applyRevisionUpdate(rev1);
    expect(block1.dataset.lrProviderFingerprint).toBe('fp:fast-model-1');
    expect(block1.dataset.lrEffectiveStyle).toBe('standard');
    block1.querySelector<HTMLElement>('[data-lr-action="revise"]')!.click();
    expect(revisionTargets[0].providerFingerprint).toBe('fp:fast-model-1');

    translator.removeRevisionById(rev1.id);
    expect(block1.dataset.lrProviderFingerprint).toBe('fp:fast-model-1');
    expect(block1.dataset.lrEffectiveStyle).toBe('standard');
  });

  it('A3 F-007: manual rebind is commit-first, refuses CONFLICT without mutating live overlay, and applies committed rebind on success', async () => {
    window.history.replaceState(null, '', '/rebind-commit-first');
    const pageUrl = normalizePageUrl(window.location.href);
    document.body.innerHTML = `
      <article>
        <p id="occ-target">Occupied paragraph already has an active user revision.</p>
        <p id="free-target">Free target paragraph ready to accept manual rebind.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _t: string,
        _s: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const out = texts.map((t) =>
          t.includes('Occupied') ? '已占用段落原机翻。' : '空闲段落原机翻。',
        );
        out.forEach((txt, i) =>
          onProgress(i, txt, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'completeness_passed',
          }),
        );
        return {
          translations: out,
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
        translationStyle: 'standard',
        getPageUrl: () => pageUrl,
      }),
    );

    // Build real descriptors for occupied & free blocks, plus an orphaned unapplied revision
    const liveDescs = translator.getLiveBlockDescriptors();
    const occupiedDesc = liveDescs[0];
    const freeDesc = liveDescs[1];

    const occupiedRev: TranslationRevisionRecord = {
      id: buildRevisionId(pageUrl, 'standard', occupiedDesc.occurrenceKey),
      pageUrl,
      style: 'standard',
      ...occupiedDesc,
      originalTranslation: '已占用段落原机翻。',
      revisedTranslation: '已占用段落既有人工修订。',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const orphanRev: TranslationRevisionRecord = {
      id: buildRevisionId(pageUrl, 'standard', 'sec_missing:p:deadbeef:0'),
      pageUrl,
      style: 'standard',
      occurrenceKey: 'sec_missing:p:deadbeef:0',
      sectionPathHash: 'sec_missing',
      tagName: 'p',
      sourceHash: 'deadbeef',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 777,
      anchorContextHash: 'ctx_missing',
      sourceText: 'Deleted source paragraph text.',
      originalTranslation: '被删段落原译文。',
      revisedTranslation: '待重挂的人工修订译文。',
      createdAt: 900,
      updatedAt: 900,
    };

    let rebindAttempt = 0;
    const sendMessageMock = vi.fn(async (req: { type: string; input?: unknown }) => {
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      if (req.type === 'GET_GLOSSARY_SNAPSHOT') {
        return { ok: true, data: { glossaryRevision: 0, entries: [] } };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl,
            totalTokens: 0,
            promptTokens: 0,
            completionTokens: 0,
            estimatedUsd: 0,
            pricingStatus: 'unpriced',
            requestCount: 0,
          },
        };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'LIST_PAGE_REVISIONS') return { ok: true, data: [occupiedRev, orphanRev] };
      if (req.type === 'SAVE_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'REBIND_TRANSLATION_REVISION') {
        rebindAttempt += 1;
        if (rebindAttempt === 1) {
          return {
            ok: false,
            error: '目标段落已存在人工修订，无法覆盖重挂。',
            code: 'CONFLICT',
          };
        }
        const committed: TranslationRevisionRecord = {
          ...orphanRev,
          id: buildRevisionId(pageUrl, 'standard', freeDesc.occurrenceKey),
          ...freeDesc,
          updatedAt: 2000,
        };
        return { ok: true, data: committed };
      }
      return { ok: true, data: null };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-ext',
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: sendMessageMock,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    });

    let cmdHandler: ((msg: unknown, cb: (r: unknown) => void) => void) | null = null;
    let cbsRef: Parameters<NonNullable<Parameters<typeof ContentApp>[0]['registerTranslatorCallbacks']>>[0] | null = null;
    const wiredTranslator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'standard',
      getPageUrl: () => pageUrl,
      onUnappliedRevisionsChange: (entries) => cbsRef?.onUnappliedRevisionsChange?.(entries),
      onRequestBlockRevision: (t) => cbsRef?.onRequestBlockRevision?.(t),
      onRequestBlockErrorReport: (t) => cbsRef?.onRequestBlockErrorReport?.(t),
    });
    activeTranslators.push(wiredTranslator);

    const uiRoot = document.createElement('div');
    uiRoot.id = 'luminaread-root';
    document.body.appendChild(uiRoot);

    await act(async () => {
      render(
        createElement(ContentApp, {
          initialSettings: DEFAULT_CONTENT_PUBLIC_SETTINGS,
          translator: wiredTranslator,
          requireTrustedDockEvents: false,
          registerCommandHandler: (h) => {
            cmdHandler = h as unknown as (msg: unknown, cb: (r: unknown) => void) => void;
            return () => {};
          },
          registerTranslatorCallbacks: (cbs) => {
            cbsRef = cbs;
            return () => {};
          },
          onRunWordScan: vi.fn().mockReturnValue(0),
          onClearWordScan: vi.fn(),
          onWordSolvedOnPage: vi.fn(),
          registerMarkClickHandler: vi.fn(),
        }),
        { container: uiRoot },
      );
    });

    await act(async () => {
      cmdHandler?.({ type: 'SET_TRANSLATION_MODE', mode: 'bilingual' }, vi.fn());
    });
    triggerAllVisible(observers[observers.length - 1]);

    const occEl = document.getElementById('occ-target')!;
    const freeEl = document.getElementById('free-target')!;
    await vi.waitFor(() => {
      expect((occEl.nextElementSibling as HTMLElement | null)?.textContent).toBe(
        '已占用段落既有人工修订。',
      );
      expect((freeEl.nextElementSibling as HTMLElement | null)?.textContent).toBe(
        '空闲段落原机翻。',
      );
    });

    // Open unapplied revisions modal via dock badge
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /未重挂修订/ }));
    });

    expect(screen.getByText('未自动重挂的历史修订 (1)')).toBeInTheDocument();

    // 1. Rebind onto occupied block -> CONFLICT rejected, live DOM & unapplied revision untouched!
    const selectEl = screen.getByLabelText('选择重挂目标段落');
    fireEvent.change(selectEl, { target: { value: occupiedDesc.occurrenceKey } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });

    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'REBIND_TRANSLATION_REVISION',
      input: {
        sourceRevisionId: orphanRev.id,
        pageUrl,
        style: 'standard',
        targetDescriptor: occupiedDesc,
      },
    });
    expect(screen.getByText('目标段落已存在人工修订，无法覆盖重挂。')).toBeInTheDocument();
    expect((occEl.nextElementSibling as HTMLElement).textContent).toBe('已占用段落既有人工修订。');
    expect((freeEl.nextElementSibling as HTMLElement).textContent).toBe('空闲段落原机翻。');
    expect(wiredTranslator.getUnappliedRevisions()).toHaveLength(1);

    // 2. Rebind onto free block -> succeeds and applies committed revision onto live DOM!
    fireEvent.change(selectEl, { target: { value: freeDesc.occurrenceKey } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });

    expect(screen.getByText('已将历史修订重新挂载到所选段落。')).toBeInTheDocument();
    expect((freeEl.nextElementSibling as HTMLElement).textContent).toBe('待重挂的人工修订译文。');
    expect((freeEl.nextElementSibling as HTMLElement).dataset.lrQualityStatus).toBe('user_revised');
    expect(wiredTranslator.getUnappliedRevisions()).toHaveLength(0);
    expect(sendMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'UPSERT_TRANSLATION_REVISION' }),
    );
  });

  it('A3 F-007 (production callback wiring): binds explicit occurrence #2 across ambiguous duplicate anchorContextHash via applyCommittedRebind', async () => {
    window.history.replaceState(null, '', '/rebind-ambiguous-dup');
    const pageUrl = normalizePageUrl(window.location.href);
    document.body.innerHTML = `
      <article>
        <p id="sep-0">Shared boundary context paragraph around duplicates.</p>
        <p id="dup-0">Restart the worker pool gracefully after applying configuration.</p>
        <p id="sep-1">Shared boundary context paragraph around duplicates.</p>
        <p id="dup-1">Restart the worker pool gracefully after applying configuration.</p>
        <p id="sep-2">Shared boundary context paragraph around duplicates.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _t: string,
        _s: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const out = texts.map((t) =>
          t.includes('Restart the worker pool') ? '重复段落原机翻。' : '分隔段落原机翻。',
        );
        out.forEach((txt, i) =>
          onProgress(i, txt, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'completeness_passed',
          }),
        );
        return {
          translations: out,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'completeness_passed' as const),
        };
      },
    );

    const orphanRev: TranslationRevisionRecord = {
      id: buildRevisionId(pageUrl, 'standard', 'sec_missing:p:deadbeef:0'),
      pageUrl,
      style: 'standard',
      occurrenceKey: 'sec_missing:p:deadbeef:0',
      sectionPathHash: 'sec_missing',
      tagName: 'p',
      sourceHash: 'deadbeef',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 777,
      anchorContextHash: 'ctx_missing',
      sourceText: 'Deleted source paragraph text.',
      originalTranslation: '被删段落原译文。',
      revisedTranslation: '【定向重挂】仅挂载到第二个相同段落。',
      createdAt: 900,
      updatedAt: 900,
    };

    let cmdHandler: ((msg: unknown, cb: (r: unknown) => void) => void) | null = null;
    let cbsRef:
      | Parameters<NonNullable<Parameters<typeof ContentApp>[0]['registerTranslatorCallbacks']>>[0]
      | null = null;
    const wiredTranslator = track(
      new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        translationStyle: 'standard',
        getPageUrl: () => pageUrl,
        onUnappliedRevisionsChange: (entries) => cbsRef?.onUnappliedRevisionsChange?.(entries),
        onRequestBlockRevision: (t) => cbsRef?.onRequestBlockRevision?.(t),
        onRequestBlockErrorReport: (t) => cbsRef?.onRequestBlockErrorReport?.(t),
      }),
    );

    const dupDescs = wiredTranslator
      .getLiveBlockDescriptors()
      .filter((d) => d.sourceText.includes('Restart the worker pool'));
    expect(dupDescs).toHaveLength(2);
    expect(dupDescs[0].anchorContextHash).toBe(dupDescs[1].anchorContextHash);
    expect(dupDescs[0].occurrenceKey).not.toBe(dupDescs[1].occurrenceKey);
    const dup1Desc = dupDescs[1];

    const committedRecord: TranslationRevisionRecord = {
      ...orphanRev,
      id: buildRevisionId(pageUrl, 'standard', dup1Desc.occurrenceKey),
      ...dup1Desc,
      updatedAt: 2000,
    };

    const sendMessageMock = vi.fn(async (req: { type: string; input?: unknown }) => {
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      if (req.type === 'GET_GLOSSARY_SNAPSHOT') {
        return { ok: true, data: { glossaryRevision: 0, entries: [] } };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl,
            totalTokens: 0,
            promptTokens: 0,
            completionTokens: 0,
            estimatedUsd: 0,
            pricingStatus: 'unpriced',
            requestCount: 0,
          },
        };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'LIST_PAGE_REVISIONS') return { ok: true, data: [orphanRev] };
      if (req.type === 'SAVE_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'REBIND_TRANSLATION_REVISION') {
        return { ok: true, data: committedRecord };
      }
      return { ok: true, data: null };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-ext',
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: sendMessageMock,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    });

    const applyCommittedSpy = vi.spyOn(wiredTranslator, 'applyCommittedRebind');
    const applyUpdateSpy = vi.spyOn(wiredTranslator, 'applyRevisionUpdate');

    const uiRoot = document.createElement('div');
    uiRoot.id = 'luminaread-root';
    document.body.appendChild(uiRoot);

    await act(async () => {
      render(
        createElement(ContentApp, {
          initialSettings: DEFAULT_CONTENT_PUBLIC_SETTINGS,
          ...createProductionTranslatorCallbackProps(wiredTranslator, () => true, (cbs) => {
            cbsRef = cbs;
            return () => {};
          }),
          requireTrustedDockEvents: false,
          registerCommandHandler: (h) => {
            cmdHandler = h as unknown as (msg: unknown, cb: (r: unknown) => void) => void;
            return () => {};
          },
          onRunWordScan: vi.fn().mockReturnValue(0),
          onClearWordScan: vi.fn(),
          onWordSolvedOnPage: vi.fn(),
          registerMarkClickHandler: vi.fn(),
        }),
        { container: uiRoot },
      );
    });

    await act(async () => {
      cmdHandler?.({ type: 'SET_TRANSLATION_MODE', mode: 'bilingual' }, vi.fn());
    });
    triggerAllVisible(observers[observers.length - 1]);

    const dup0 = document.getElementById('dup-0')!;
    const dup1 = document.getElementById('dup-1')!;
    await vi.waitFor(() => {
      expect((dup0.nextElementSibling as HTMLElement | null)?.textContent).toBe('重复段落原机翻。');
      expect((dup1.nextElementSibling as HTMLElement | null)?.textContent).toBe('重复段落原机翻。');
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /未重挂修订/ }));
    });

    const selectEl = screen.getByLabelText('选择重挂目标段落');
    fireEvent.change(selectEl, { target: { value: dup1Desc.occurrenceKey } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });

    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'REBIND_TRANSLATION_REVISION',
      input: {
        sourceRevisionId: orphanRev.id,
        pageUrl,
        style: 'standard',
        targetDescriptor: dup1Desc,
      },
    });
    expect(applyCommittedSpy).toHaveBeenCalledTimes(1);
    expect(applyCommittedSpy).toHaveBeenCalledWith(orphanRev.id, committedRecord, dup1);
    expect(applyCommittedSpy.mock.results[0]?.value).toEqual({ applied: true });
    expect(applyUpdateSpy).not.toHaveBeenCalled();

    expect(screen.getByText('已将历史修订重新挂载到所选段落。')).toBeInTheDocument();
    expect((dup1.nextElementSibling as HTMLElement).textContent).toBe(
      '【定向重挂】仅挂载到第二个相同段落。',
    );
    expect((dup1.nextElementSibling as HTMLElement).dataset.lrQualityStatus).toBe('user_revised');
    expect((dup0.nextElementSibling as HTMLElement).textContent).toBe('重复段落原机翻。');
    expect((dup0.nextElementSibling as HTMLElement).dataset.lrQualityStatus).toBe(
      'completeness_passed',
    );
    expect(wiredTranslator.getUnappliedRevisions()).toHaveLength(0);
  });

  it('A3 F-007 (stale target): returns stale_target without mutating siblings and surfaces distinct non-applied UI feedback on mutation or detachment', async () => {
    window.history.replaceState(null, '', '/rebind-stale-target');
    const pageUrl = normalizePageUrl(window.location.href);
    document.body.innerHTML = `
      <article>
        <p id="sep-0">Shared boundary context paragraph around duplicates.</p>
        <p id="dup-0">Restart the worker pool gracefully after applying configuration.</p>
        <p id="sep-1">Shared boundary context paragraph around duplicates.</p>
        <p id="dup-1">Restart the worker pool gracefully after applying configuration.</p>
        <p id="sep-2">Shared boundary context paragraph around duplicates.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _t: string,
        _s: AbortSignal,
        onProgress: BatchProgressCallback,
      ) => {
        const out = texts.map((t) =>
          t.includes('Restart the worker pool') ? '重复段落原机翻。' : '分隔段落原机翻。',
        );
        out.forEach((txt, i) =>
          onProgress(i, txt, true, 'v1-hl', {
            acceptanceTier: 'accepted',
            qualityStatus: 'completeness_passed',
          }),
        );
        return {
          translations: out,
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'completeness_passed' as const),
        };
      },
    );

    const orphanRev: TranslationRevisionRecord = {
      id: buildRevisionId(pageUrl, 'standard', 'sec_missing:p:deadbeef:0'),
      pageUrl,
      style: 'standard',
      occurrenceKey: 'sec_missing:p:deadbeef:0',
      sectionPathHash: 'sec_missing',
      tagName: 'p',
      sourceHash: 'deadbeef',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 777,
      anchorContextHash: 'ctx_missing',
      sourceText: 'Deleted source paragraph text.',
      originalTranslation: '被删段落原译文。',
      revisedTranslation: '【失效重挂测试】不应误挂到失效或兄弟段落。',
      createdAt: 900,
      updatedAt: 900,
    };

    let cmdHandler: ((msg: unknown, cb: (r: unknown) => void) => void) | null = null;
    let cbsRef:
      | Parameters<NonNullable<Parameters<typeof ContentApp>[0]['registerTranslatorCallbacks']>>[0]
      | null = null;
    const wiredTranslator = track(
      new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        translationStyle: 'standard',
        getPageUrl: () => pageUrl,
        onUnappliedRevisionsChange: (entries) => cbsRef?.onUnappliedRevisionsChange?.(entries),
        onRequestBlockRevision: (t) => cbsRef?.onRequestBlockRevision?.(t),
        onRequestBlockErrorReport: (t) => cbsRef?.onRequestBlockErrorReport?.(t),
      }),
    );

    const dupDescs = wiredTranslator
      .getLiveBlockDescriptors()
      .filter((d) => d.sourceText.includes('Restart the worker pool'));
    const dup1Desc = dupDescs[1];

    const dup0 = document.getElementById('dup-0')!;
    const dup1 = document.getElementById('dup-1')!;

    let rebindCall = 0;
    const sendMessageMock = vi.fn(async (req: { type: string; input?: unknown }) => {
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      if (req.type === 'GET_GLOSSARY_SNAPSHOT') {
        return { ok: true, data: { glossaryRevision: 0, entries: [] } };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl,
            totalTokens: 0,
            promptTokens: 0,
            completionTokens: 0,
            estimatedUsd: 0,
            pricingStatus: 'unpriced',
            requestCount: 0,
          },
        };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'LIST_PAGE_REVISIONS') return { ok: true, data: [orphanRev] };
      if (req.type === 'SAVE_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'REBIND_TRANSLATION_REVISION') {
        rebindCall += 1;
        const input = req.input as { targetDescriptor: typeof dup1Desc };
        if (rebindCall === 1) {
          // Mutate target paragraph text while RPC is in flight
          dup1.textContent = 'Target paragraph mutated while rebind commit was in flight.';
          const committedMutated: TranslationRevisionRecord = {
            ...orphanRev,
            id: buildRevisionId(pageUrl, 'standard', input.targetDescriptor.occurrenceKey),
            ...input.targetDescriptor,
            updatedAt: 2001,
          };
          return { ok: true, data: committedMutated };
        }
        // Second attempt: detach target paragraph while RPC is in flight
        dup0.remove();
        const committedDetached: TranslationRevisionRecord = {
          ...orphanRev,
          id: buildRevisionId(pageUrl, 'standard', input.targetDescriptor.occurrenceKey),
          ...input.targetDescriptor,
          updatedAt: 2002,
        };
        return { ok: true, data: committedDetached };
      }
      return { ok: true, data: null };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-ext',
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: sendMessageMock,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    });

    const applyCommittedSpy = vi.spyOn(wiredTranslator, 'applyCommittedRebind');

    const uiRoot = document.createElement('div');
    uiRoot.id = 'luminaread-root';
    document.body.appendChild(uiRoot);

    await act(async () => {
      render(
        createElement(ContentApp, {
          initialSettings: DEFAULT_CONTENT_PUBLIC_SETTINGS,
          ...createProductionTranslatorCallbackProps(wiredTranslator, () => true, (cbs) => {
            cbsRef = cbs;
            return () => {};
          }),
          requireTrustedDockEvents: false,
          registerCommandHandler: (h) => {
            cmdHandler = h as unknown as (msg: unknown, cb: (r: unknown) => void) => void;
            return () => {};
          },
          onRunWordScan: vi.fn().mockReturnValue(0),
          onClearWordScan: vi.fn(),
          onWordSolvedOnPage: vi.fn(),
          registerMarkClickHandler: vi.fn(),
        }),
        { container: uiRoot },
      );
    });

    await act(async () => {
      cmdHandler?.({ type: 'SET_TRANSLATION_MODE', mode: 'bilingual' }, vi.fn());
    });
    triggerAllVisible(observers[observers.length - 1]);

    await vi.waitFor(() => {
      expect((dup0.nextElementSibling as HTMLElement | null)?.textContent).toBe('重复段落原机翻。');
      expect((dup1.nextElementSibling as HTMLElement | null)?.textContent).toBe('重复段落原机翻。');
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /未重挂修订/ }));
    });

    // 1. Target text mutates while RPC is in flight -> stale_target, NOT applied, distinct notice
    const selectEl = screen.getByLabelText('选择重挂目标段落');
    fireEvent.change(selectEl, { target: { value: dup1Desc.occurrenceKey } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });

    expect(applyCommittedSpy).toHaveBeenCalledTimes(1);
    expect(applyCommittedSpy.mock.results[0]?.value).toEqual({
      applied: false,
      reason: 'stale_target',
    });
    expect(screen.queryByText('已将历史修订重新挂载到所选段落。')).toBeNull();
    expect(
      screen.getByText('修订记录已更新，但所选段落已变化或失效，暂未挂载到当前页面元素。'),
    ).toBeInTheDocument();
    expect((dup0.nextElementSibling as HTMLElement).textContent).toBe('重复段落原机翻。');
    expect((dup0.nextElementSibling as HTMLElement).dataset.lrQualityStatus).toBe(
      'completeness_passed',
    );
    expect((dup1.nextElementSibling as HTMLElement).textContent).toBe('重复段落原机翻。');
    expect((dup1.nextElementSibling as HTMLElement).dataset.lrQualityStatus).toBe(
      'completeness_passed',
    );
    expect(wiredTranslator.getUnappliedRevisions()).toHaveLength(1);

    // 2. Target element detaches while RPC is in flight -> stale_target, NOT applied, distinct notice
    const selectAfterMutation = screen.getByLabelText('选择重挂目标段落');
    const dup0CurrentDesc = wiredTranslator
      .getLiveBlockDescriptors()
      .find((d) => d.sourceText.includes('Restart the worker pool'))!;
    fireEvent.change(selectAfterMutation, { target: { value: dup0CurrentDesc.occurrenceKey } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });

    expect(applyCommittedSpy).toHaveBeenCalledTimes(2);
    expect(applyCommittedSpy.mock.results[1]?.value).toEqual({
      applied: false,
      reason: 'stale_target',
    });
    expect(screen.queryByText('已将历史修订重新挂载到所选段落。')).toBeNull();
    expect(
      screen.getByText('修订记录已更新，但所选段落已变化或失效，暂未挂载到当前页面元素。'),
    ).toBeInTheDocument();
    expect(wiredTranslator.getUnappliedRevisions()).toHaveLength(1);
  });
});
