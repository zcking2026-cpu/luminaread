import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilingualTranslator,
  type BatchProgressCallback,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';
import {
  DOCUMENTED_SITE_RECONSTRUCTION_IDS,
  REQUIRED_SITE_IDS,
  SITE_SNAPSHOT_FIXTURES,
  SYNTHETIC_STRESS_FIXTURE_IDS,
  type SiteSnapshotFixture,
} from '../fixtures/site-snapshots';

const EXPECTED_PUBLIC_PLATFORM_HOSTS: Readonly<Record<string, string>> = {
  github: 'github.com',
  wikipedia: 'en.wikipedia.org',
  mdn: 'developer.mozilla.org',
  medium: 'medium.com',
  reddit: 'www.reddit.com',
  gitbook: 'docs.gitbook.com',
  tryhackme: 'tryhackme.com',
};

interface MockIoRecord {
  callback: IntersectionObserverCallback;
  elements: Set<Element>;
  disconnected: boolean;
}

interface ElementSnapshot {
  tagName: string;
  textContent: string;
  innerHTML: string;
  childCount: number;
}

interface MountedFixtureState {
  spec: SiteSnapshotFixture;
  elementsById: Map<string, HTMLElement>;
  openShadowRoots: ShadowRoot[];
}

function makeDomRect(top = 80, height = 48): DOMRect {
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

function createDummyObserver(): IntersectionObserver {
  return {
    root: null,
    rootMargin: '240px 0px',
    thresholds: [0],
    observe() {},
    unobserve() {},
    disconnect() {},
    takeRecords: () => [],
  };
}

function collectOpenShadowRoots(root: Document | ShadowRoot): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  const queue: Array<Document | ShadowRoot> = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const allElements = Array.from(current.querySelectorAll('*'));
    for (const el of allElements) {
      if (el.shadowRoot) {
        roots.push(el.shadowRoot);
        queue.push(el.shadowRoot);
      }
    }
  }
  return roots;
}

function indexElementsById(root: Document | ShadowRoot, map: Map<string, HTMLElement>): void {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('[id]'));
  for (const el of candidates) {
    if (el.id) {
      map.set(el.id, el);
    }
  }
}

function findAssociatedTranslationBlock(sourceEl: HTMLElement): HTMLElement | null {
  const nested = sourceEl.querySelector<HTMLElement>(':scope > .lr-bilingual-block');
  if (nested) return nested;
  const sibling = sourceEl.nextElementSibling;
  if (sibling instanceof HTMLElement && sibling.classList.contains('lr-bilingual-block')) {
    return sibling;
  }
  return null;
}

function snapshotElement(el: HTMLElement): ElementSnapshot {
  return {
    tagName: el.tagName,
    textContent: el.textContent ?? '',
    innerHTML: el.innerHTML,
    childCount: el.children.length,
  };
}

function countResidualMarkersAcrossRoots(): {
  bilingualBlocks: number;
  hiddenSources: number;
  hiddenNested: number;
  preserveMedia: number;
  shadowStyles: number;
} {
  const roots: Array<Document | ShadowRoot> = [document, ...collectOpenShadowRoots(document)];
  let bilingualBlocks = 0;
  let hiddenSources = 0;
  let hiddenNested = 0;
  let preserveMedia = 0;
  let shadowStyles = 0;

  for (const root of roots) {
    bilingualBlocks += root.querySelectorAll('.lr-bilingual-block').length;
    hiddenSources += root.querySelectorAll('[data-lr-hidden-source]').length;
    hiddenNested += root.querySelectorAll('[data-lr-hidden-nested]').length;
    preserveMedia += root.querySelectorAll('[data-lr-preserve-media]').length;
    shadowStyles += root.querySelectorAll('style[data-lr-shadow-style]').length;
  }

  return {
    bilingualBlocks,
    hiddenSources,
    hiddenNested,
    preserveMedia,
    shadowStyles,
  };
}

function mountFrozenSiteSnapshot(spec: SiteSnapshotFixture): MountedFixtureState {
  document.body.innerHTML = spec.bodyHtml;
  const elementsById = new Map<string, HTMLElement>();
  const openShadowRoots: ShadowRoot[] = [];

  for (const hostDesc of spec.shadowHosts) {
    const hostEl = document.getElementById(hostDesc.hostId);
    if (!hostEl) {
      throw new Error(`Shadow host #${hostDesc.hostId} not found in fixture '${spec.siteId}'`);
    }
    const shadowRoot = hostEl.attachShadow({ mode: hostDesc.mode });
    shadowRoot.innerHTML = hostDesc.innerHtml;
    openShadowRoots.push(shadowRoot);
  }

  indexElementsById(document, elementsById);
  for (const shadowRoot of openShadowRoots) {
    indexElementsById(shadowRoot, elementsById);
  }

  return {
    spec,
    elementsById,
    openShadowRoots,
  };
}

describe('Phase 3 integration: frozen provenance-backed real-site compatibility matrix (A3 F-009)', () => {
  let ioRecords: MockIoRecord[] = [];
  let activeTranslators: BilingualTranslator[] = [];
  const originalInnerHeight = window.innerHeight;

  beforeEach(() => {
    ioRecords = [];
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
        this.record = { callback: cb, elements: new Set<Element>(), disconnected: false };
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

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  });

  afterEach(() => {
    while (activeTranslators.length > 0) {
      activeTranslators.pop()?.destroy();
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

  it('loads all 10 frozen JSON fixtures with traceable provenance and explicit documented-reconstruction vs synthetic-stress separation', () => {
    expect(SITE_SNAPSHOT_FIXTURES).toHaveLength(10);
    expect(SITE_SNAPSHOT_FIXTURES.map((f) => f.siteId)).toEqual([...REQUIRED_SITE_IDS]);

    const documentedReconstructions = SITE_SNAPSHOT_FIXTURES.filter(
      (f) => f.fixtureClass === 'documented_site_reconstruction',
    );
    const syntheticStressFixtures = SITE_SNAPSHOT_FIXTURES.filter(
      (f) => f.fixtureClass === 'synthetic_stress_fixture',
    );

    expect(documentedReconstructions).toHaveLength(7);
    expect(documentedReconstructions.map((f) => f.siteId)).toEqual([
      ...DOCUMENTED_SITE_RECONSTRUCTION_IDS,
    ]);
    expect(syntheticStressFixtures).toHaveLength(3);
    expect(syntheticStressFixtures.map((f) => f.siteId)).toEqual([
      ...SYNTHETIC_STRESS_FIXTURE_IDS,
    ]);

    for (const fixture of SITE_SNAPSHOT_FIXTURES) {
      expect(fixture.schemaVersion, `${fixture.siteId}.schemaVersion`).toBe('2.0.0');
      expect(fixture.siteName.trim().length, `${fixture.siteId}.siteName`).toBeGreaterThan(0);
      expect(
        fixture.fixtureClass === 'documented_site_reconstruction' ||
          fixture.fixtureClass === 'synthetic_stress_fixture',
        `${fixture.siteId}.fixtureClass`,
      ).toBe(true);
      expect(
        fixture.referenceSource.trim().length,
        `${fixture.siteId}.referenceSource`,
      ).toBeGreaterThan(30);
      expect(
        fixture.observedStructuralTraits.length,
        `${fixture.siteId}.observedStructuralTraits`,
      ).toBeGreaterThanOrEqual(3);
      for (const trait of fixture.observedStructuralTraits) {
        expect(trait.trim().length, `${fixture.siteId} structural trait`).toBeGreaterThan(5);
      }
      expect(
        fixture.layoutSignature.trim().length,
        `${fixture.siteId}.layoutSignature`,
      ).toBeGreaterThan(20);
      expect(fixture.frozenAt, `${fixture.siteId}.frozenAt`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(fixture.bodyHtml.trim().length, `${fixture.siteId}.bodyHtml`).toBeGreaterThan(20);
      expect(fixture.observedUrlPattern, `${fixture.siteId}.observedUrlPattern`).not.toMatch(
        /example\.(?:org|com|invalid)|<[^>]+>/i,
      );

      if (fixture.fixtureClass === 'documented_site_reconstruction') {
        const parsedUrl = new URL(fixture.observedUrlPattern);
        expect(parsedUrl.protocol, `${fixture.siteId} protocol`).toBe('https:');
        expect(parsedUrl.hostname, `${fixture.siteId} real platform origin`).toBe(
          EXPECTED_PUBLIC_PLATFORM_HOSTS[fixture.siteId],
        );
        expect(
          fixture.sanitizationMethod,
          `${fixture.siteId}.sanitizationMethod`,
        ).toBe('anonymized_structural_reconstruction');
        expect(fixture.referenceSource, `${fixture.siteId} offline reconstruction honesty`).toMatch(
          /not live-scraped/i,
        );
        expect(fixture.referenceSource, `${fixture.siteId} reference URL`).toContain(
          fixture.observedUrlPattern,
        );
      } else {
        expect(fixture.observedUrlPattern, `${fixture.siteId} synthetic URI`).toMatch(
          /^synthetic:\/\/[a-z0-9-]+$/,
        );
        expect(
          fixture.sanitizationMethod,
          `${fixture.siteId}.sanitizationMethod`,
        ).toBe('synthetic_spec_stress_fixture');
        expect(fixture.referenceSource, `${fixture.siteId} spec citation`).toMatch(
          /https:\/\/(?:www\.w3\.org|html\.spec\.whatwg\.org)\//,
        );
        expect(fixture.referenceSource, `${fixture.siteId} synthetic honesty`).toMatch(
          /not an observed third-party website/i,
        );
      }

      expect(fixture.groundTruth.expectedEligibleIds.length).toBeGreaterThan(0);
      expect(fixture.groundTruth.restorableEligibleIds.length).toBeGreaterThan(0);
      expect(fixture.groundTruth.protectedIds.length).toBeGreaterThan(0);
      expect(fixture.groundTruth.protectedSentinels.length).toBeGreaterThan(0);

      const protectedSet = new Set(fixture.groundTruth.protectedIds);
      for (const eligibleId of fixture.groundTruth.expectedEligibleIds) {
        expect(
          protectedSet.has(eligibleId),
          `[${fixture.siteId}] ID #${eligibleId} cannot be both eligible and protected`,
        ).toBe(false);
      }
    }

    const redditFixture = SITE_SNAPSHOT_FIXTURES.find((f) => f.siteId === 'reddit');
    expect(redditFixture?.shadowHosts.length).toBeGreaterThanOrEqual(2);
    expect(redditFixture?.groundTruth.namedSlotEligibleIds?.length).toBeGreaterThanOrEqual(2);
  });

  it.each(SITE_SNAPSHOT_FIXTURES)(
    'enforces hard thresholds on $siteName: recall >= 95%, protected = 0%, named-slot & Chinese-only OK, restoration = 100%, residue = 0',
    async (spec) => {
      const mounted = mountFrozenSiteSnapshot(spec);
      const groundTruth = spec.groundTruth;
      const allExpectedIds = new Set(groundTruth.expectedEligibleIds);
      const restorableExpectedIds = new Set(groundTruth.restorableEligibleIds);

      const initialEligibleSnapshots = new Map<string, ElementSnapshot>();
      const initialProtectedOuterHtml = new Map<string, string>();
      const initialInlineOuterHtml = new Map<string, string>();

      for (const id of groundTruth.expectedEligibleIds) {
        const el = mounted.elementsById.get(id);
        expect(el, `Missing fixture element #${id} in ${spec.siteId}`).toBeDefined();
        initialEligibleSnapshots.set(id, snapshotElement(el!));
      }
      for (const id of groundTruth.protectedIds) {
        const el = mounted.elementsById.get(id);
        expect(el, `Missing protected element #${id} in ${spec.siteId}`).toBeDefined();
        initialProtectedOuterHtml.set(id, el!.outerHTML);
      }
      for (const id of groundTruth.inlinePreservedIds ?? []) {
        const el = mounted.elementsById.get(id);
        expect(el, `Missing inline preserved element #${id} in ${spec.siteId}`).toBeDefined();
        initialInlineOuterHtml.set(id, el!.outerHTML);
      }

      const dispatchedBatches: Array<{ texts: string[]; contextBefore: string | undefined }> = [];
      let translationSeq = 0;

      const translateBatchStream = vi.fn(
        async (
          texts: string[],
          _pageTitle: string,
          _signal: AbortSignal,
          onProgress: BatchProgressCallback,
          options?: BatchTranslateOptions,
        ) => {
          dispatchedBatches.push({
            texts: [...texts],
            contextBefore: options?.contextBefore,
          });
          const translations = texts.map((source) => {
            translationSeq += 1;
            return `站点译文_${spec.siteId}_${translationSeq}：${source.slice(0, 24)}`;
          });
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
        batchSize: 18,
      });
      activeTranslators.push(translator);

      const intersectAllPendingObserved = async (): Promise<void> => {
        const dummyObserver = createDummyObserver();
        const intersectedTargets: HTMLElement[] = [];
        for (const record of ioRecords) {
          if (record.disconnected || record.elements.size === 0) continue;
          const targets = Array.from(record.elements);
          for (const target of targets) {
            if (target instanceof HTMLElement) {
              intersectedTargets.push(target);
            }
          }
          record.callback(
            targets.map((el) => makeIoEntry(el, true)),
            dummyObserver,
          );
        }

        if (intersectedTargets.length === 0) return;

        await vi.waitFor(
          () => {
            for (const targetEl of intersectedTargets) {
              if (!targetEl.isConnected) continue;
              const block = findAssociatedTranslationBlock(targetEl);
              expect(block).not.toBeNull();
              expect(block!.dataset.lrLoading).toBe('false');
              expect(block!.dataset.lrError).toBe('false');
            }
            const roots: Array<Document | ShadowRoot> = [
              document,
              ...collectOpenShadowRoots(document),
            ];
            for (const root of roots) {
              expect(
                root.querySelectorAll('.lr-bilingual-block[data-lr-loading="true"]'),
              ).toHaveLength(0);
            }
          },
          { timeout: 2_500 },
        );
      };

      translator.enable();
      expect(ioRecords.some((r) => !r.disconnected && r.elements.size > 0)).toBe(true);

      // Phase 1: Intersect and translate initial blocks in bilingual mode
      await intersectAllPendingObserved();

      const translatedIds = new Set<string>();
      for (const id of groundTruth.expectedEligibleIds) {
        const sourceEl = mounted.elementsById.get(id)!;
        const block = findAssociatedTranslationBlock(sourceEl);
        if (block && block.dataset.lrLoading === 'false' && block.dataset.lrError === 'false') {
          translatedIds.add(id);
        }
      }

      // Named-slot rendering check in bilingual mode (e.g. Reddit shreddit-comment slot="comment")
      for (const slottedId of groundTruth.namedSlotEligibleIds ?? []) {
        const sourceEl = mounted.elementsById.get(slottedId)!;
        const expectedSlotName = sourceEl.getAttribute('slot');
        expect(expectedSlotName, `[${spec.siteId}] #${slottedId} must carry a named slot`).toBeTruthy();
        const block = findAssociatedTranslationBlock(sourceEl);
        expect(block, `[${spec.siteId}] Missing block for named-slot #${slottedId}`).not.toBeNull();
        const isNested = block!.parentElement === sourceEl;
        if (!isNested) {
          expect(
            block!.getAttribute('slot'),
            `[${spec.siteId}] Sibling translation block for #${slottedId} must mirror slot="${expectedSlotName}"`,
          ).toBe(expectedSlotName);
          expect(
            block!.assignedSlot,
            `[${spec.siteId}] Sibling translation block for #${slottedId} must project into same HTMLSlotElement`,
          ).toBe(sourceEl.assignedSlot);
          expect(block!.assignedSlot?.name).toBe(expectedSlotName);
        }
      }

      // Phase 2: Dynamic SPA & virtual scroll mutation cycle driven from frozen fixture manifest
      if (spec.postInitialMutation) {
        const mutation = spec.postInitialMutation;
        for (const removeElId of mutation.removeElementIds) {
          document.getElementById(removeElId)?.remove();
        }
        for (const removedEligibleId of mutation.removedEligibleIds) {
          restorableExpectedIds.delete(removedEligibleId);
        }

        const addedEligibleIds: string[] = [];
        for (const appendDesc of mutation.appendItems) {
          const parentEl = document.getElementById(appendDesc.parentId);
          expect(
            parentEl,
            `[${spec.siteId}] Missing append parent #${appendDesc.parentId}`,
          ).not.toBeNull();
          const template = document.createElement('template');
          template.innerHTML = appendDesc.html;
          const fragment = template.content;
          for (const node of Array.from(fragment.querySelectorAll<HTMLElement>('[id]'))) {
            mounted.elementsById.set(node.id, node);
          }
          parentEl!.appendChild(fragment);
          for (const addedId of appendDesc.addedEligibleIds) {
            const addedEl = mounted.elementsById.get(addedId);
            expect(addedEl, `[${spec.siteId}] Missing appended #${addedId}`).toBeDefined();
            allExpectedIds.add(addedId);
            restorableExpectedIds.add(addedId);
            initialEligibleSnapshots.set(addedId, snapshotElement(addedEl!));
            addedEligibleIds.push(addedId);
          }
        }

        // Wait for MutationObserver debounce to register newly appended elements in IO
        await vi.waitFor(
          () => {
            const observedSet = new Set<Element>();
            for (const record of ioRecords) {
              if (!record.disconnected) {
                for (const el of record.elements) {
                  observedSet.add(el);
                }
              }
            }
            for (const addedId of addedEligibleIds) {
              const addedEl = mounted.elementsById.get(addedId);
              expect(addedEl).toBeDefined();
              expect(observedSet.has(addedEl!)).toBe(true);
            }
          },
          { timeout: 2_500 },
        );

        await intersectAllPendingObserved();

        for (const addedId of addedEligibleIds) {
          const addedEl = mounted.elementsById.get(addedId)!;
          const block = findAssociatedTranslationBlock(addedEl);
          if (block && block.dataset.lrLoading === 'false' && block.dataset.lrError === 'false') {
            translatedIds.add(addedId);
          }
        }

        // Ensure recycled nodes left zero detached/orphaned .lr-bilingual-block nodes
        if (mutation.removedEligibleIds.length > 0) {
          const liveExpectedBlockCount = Array.from(restorableExpectedIds).filter((id) => {
            const el = mounted.elementsById.get(id);
            return el ? findAssociatedTranslationBlock(el) !== null : false;
          }).length;
          const totalDomBlocks =
            document.querySelectorAll('.lr-bilingual-block').length +
            collectOpenShadowRoots(document).reduce(
              (sum, root) => sum + root.querySelectorAll('.lr-bilingual-block').length,
              0,
            );
          expect(totalDomBlocks).toBe(liveExpectedBlockCount);
        }
      }

      // Threshold 1: Eligible block discovery recall >= 95%
      const missingIds = Array.from(allExpectedIds).filter((id) => !translatedIds.has(id));
      const recall = translatedIds.size / allExpectedIds.size;
      expect(
        recall,
        `[${spec.siteId}] Discovery recall ${translatedIds.size}/${allExpectedIds.size} (${(recall * 100).toFixed(1)}%) below 95% (missing: ${missingIds.join(', ')})`,
      ).toBeGreaterThanOrEqual(0.95);

      // Threshold 2: Protected node mistranslation rate = 0%
      let mistranslatedProtectedCount = 0;
      for (const id of groundTruth.protectedIds) {
        const protectedEl = mounted.elementsById.get(id)!;
        const hasNestedBlock = protectedEl.querySelectorAll('.lr-bilingual-block').length > 0;
        const hasSiblingBlock =
          protectedEl.nextElementSibling?.classList.contains('lr-bilingual-block') ?? false;
        const mutated = protectedEl.outerHTML !== initialProtectedOuterHtml.get(id);
        if (hasNestedBlock || hasSiblingBlock || mutated) {
          mistranslatedProtectedCount += 1;
        }
      }
      expect(
        mistranslatedProtectedCount,
        `[${spec.siteId}] Expected 0% protected node mistranslation`,
      ).toBe(0);

      for (const inlineId of groundTruth.inlinePreservedIds ?? []) {
        const inlineEl = mounted.elementsById.get(inlineId)!;
        expect(inlineEl.outerHTML).toBe(initialInlineOuterHtml.get(inlineId));
        expect(inlineEl.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      }

      for (const batch of dispatchedBatches) {
        for (const sentinel of groundTruth.protectedSentinels) {
          for (const sentText of batch.texts) {
            expect(sentText).not.toContain(sentinel);
          }
          if (batch.contextBefore !== undefined) {
            expect(batch.contextBefore).not.toContain(sentinel);
          }
        }
      }

      // Exercise Chinese-only source hiding AND verify named-slot visibility stays intact
      translator.setMode('chinese');

      for (const slottedId of groundTruth.namedSlotEligibleIds ?? []) {
        const sourceEl = mounted.elementsById.get(slottedId)!;
        const expectedSlotName = sourceEl.getAttribute('slot');
        const block = findAssociatedTranslationBlock(sourceEl);
        expect(block).not.toBeNull();
        expect(block!.dataset.lrMode).toBe('chinese');
        if (block!.parentElement !== sourceEl) {
          expect(sourceEl.dataset.lrHiddenSource).toBe('true');
          expect(block!.getAttribute('slot')).toBe(expectedSlotName);
          expect(block!.assignedSlot?.name).toBe(expectedSlotName);
        }
      }

      // Threshold 3 & 4: disable() restores 100% of originals and leaves 0 residual extension nodes/Shadow styles
      translator.disable();

      let restoredCount = 0;
      for (const id of restorableExpectedIds) {
        const el = mounted.elementsById.get(id)!;
        const snap = initialEligibleSnapshots.get(id)!;
        const hasResidualDataLrAttr = Array.from(el.attributes).some((attr) =>
          attr.name.startsWith('data-lr-'),
        );
        const hasHiddenDescendant =
          el.querySelectorAll(
            '[data-lr-hidden-source], [data-lr-hidden-nested], [data-lr-preserve-media], .lr-bilingual-block',
          ).length > 0;

        const intact =
          el.isConnected &&
          el.tagName === snap.tagName &&
          (el.textContent ?? '') === snap.textContent &&
          el.innerHTML === snap.innerHTML &&
          el.children.length === snap.childCount &&
          !hasResidualDataLrAttr &&
          !hasHiddenDescendant;

        if (intact) {
          restoredCount += 1;
        }
      }
      const restorationRate = restoredCount / restorableExpectedIds.size;
      expect(
        restorationRate,
        `[${spec.siteId}] Expected 100% lossless restoration, got ${restoredCount}/${restorableExpectedIds.size}`,
      ).toBe(1);

      const residueAfterDisable = countResidualMarkersAcrossRoots();
      expect(residueAfterDisable).toEqual({
        bilingualBlocks: 0,
        hiddenSources: 0,
        hiddenNested: 0,
        preserveMedia: 0,
        shadowStyles: 0,
      });

      translator.destroy();
      const residueAfterDestroy = countResidualMarkersAcrossRoots();
      expect(residueAfterDestroy).toEqual({
        bilingualBlocks: 0,
        hiddenSources: 0,
        hiddenNested: 0,
        preserveMedia: 0,
        shadowStyles: 0,
      });
    },
  );
});
