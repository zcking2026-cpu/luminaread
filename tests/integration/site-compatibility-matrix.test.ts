import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BilingualTranslator,
  type BatchProgressCallback,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';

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

interface ArchetypeFixture {
  expectedEligibleIds: string[];
  restorableEligibleIds: string[];
  protectedIds: string[];
  protectedSentinels: string[];
  elementsById: Map<string, HTMLElement>;
  openShadowRoots: ShadowRoot[];
  inlinePreservedIds?: string[];
  mutateAfterInitial?: (ctx: {
    elementsById: Map<string, HTMLElement>;
    registerElement: (el: HTMLElement) => void;
    recordProtectedSnapshot: (el: HTMLElement) => void;
    recordEligibleSnapshot: (el: HTMLElement) => void;
  }) => {
    removedIds: string[];
    addedEligibleIds: string[];
  };
}

interface ArchetypeSpec {
  id: string;
  name: string;
  mount: () => ArchetypeFixture;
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

function buildArchetypes(): ArchetypeSpec[] {
  return [
    {
      id: 'github',
      name: '1. GitHub README repository page',
      mount() {
        document.body.innerHTML = `
          <header id="gh-header">
            <nav id="gh-nav">
              <a href="/acme/stream">PROTECTED_GH_NAV Code Pull requests Issues Actions Security</a>
            </nav>
          </header>
          <div class="gh-actions">
            <button id="gh-star-btn" type="button">PROTECTED_GH_STAR_BTN Star repository 12400</button>
            <button id="gh-fork-btn" type="button">PROTECTED_GH_FORK_BTN Fork repository</button>
          </div>
          <main>
            <article class="markdown-body">
              <h1 id="gh-h1">Distributed Stream Runtime</h1>
              <p id="gh-p1">This library implements deterministic backpressure and bounded chunk streaming for browser extensions.</p>
              <h2 id="gh-h2">Architecture Guarantees</h2>
              <ul>
                <li id="gh-li1">Zero innerHTML usage across every rendered bilingual translation block.</li>
                <li id="gh-li2">Incremental stream parsing bounds main thread execution below frame budgets.</li>
              </ul>
              <pre id="gh-pre"><code id="gh-code">PROTECTED_GH_CODE const pipeline = createStreamPipeline({ maxConcurrent: 2, timeoutMs: 5000 });</code></pre>
              <p id="gh-p2">Configure explicit timeouts before enabling automatic batch recovery in production builds.</p>
            </article>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = ['gh-h1', 'gh-p1', 'gh-h2', 'gh-li1', 'gh-li2', 'gh-p2'];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['gh-header', 'gh-nav', 'gh-star-btn', 'gh-fork-btn', 'gh-pre', 'gh-code'],
          protectedSentinels: [
            'PROTECTED_GH_NAV',
            'PROTECTED_GH_STAR_BTN',
            'PROTECTED_GH_FORK_BTN',
            'PROTECTED_GH_CODE',
          ],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'wikipedia',
      name: '2. Wikipedia encyclopedia article with infobox & MathML/KaTeX',
      mount() {
        document.body.innerHTML = `
          <nav id="wiki-sidebar">
            <p id="wiki-nav-p">PROTECTED_WIKI_NAV Main page Contents Current events Random article</p>
          </nav>
          <main id="content">
            <div id="mw-content-text">
              <h1 id="wiki-h1">Relativistic Kinetic Energy</h1>
              <p id="wiki-p1">In special relativity, the total energy of a free particle increases rapidly as velocity approaches light speed.</p>
              <div class="mwe-math-element" id="wiki-math-block">
                <math id="wiki-mathml" xmlns="http://www.w3.org/1998/Math/MathML">
                  <mrow><mi>E</mi><mo>=</mo><mi>γ</mi><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup><mtext> PROTECTED_WIKI_MATH_FORMULA</mtext></mrow>
                </math>
              </div>
              <span class="katex-display" id="wiki-katex-display">
                <span class="katex" id="wiki-katex">
                  <span class="katex-mathml"><math><mtext>PROTECTED_WIKI_KATEX</mtext></math></span>
                  <span class="katex-html" aria-hidden="true">E = mc^2</span>
                </span>
              </span>
              <p id="wiki-p2">Particle accelerator experiments confirm these relativistic momentum predictions across high energy regimes.</p>
              <table class="infobox">
                <tbody>
                  <tr><th id="wiki-th1">Physical Quantity</th><td id="wiki-td1">Invariant rest mass energy</td></tr>
                  <tr><th id="wiki-th2">Measurement Unit</th><td id="wiki-td2">Joule or megaelectronvolt</td></tr>
                  <tr><th id="wiki-th3">Light Speed Value</th><td id="wiki-td-num">299,792,458</td></tr>
                </tbody>
              </table>
            </div>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = [
          'wiki-h1',
          'wiki-p1',
          'wiki-p2',
          'wiki-th1',
          'wiki-td1',
          'wiki-th2',
          'wiki-td2',
          'wiki-th3',
        ];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: [
            'wiki-sidebar',
            'wiki-nav-p',
            'wiki-math-block',
            'wiki-mathml',
            'wiki-katex',
            'wiki-td-num',
          ],
          protectedSentinels: [
            'PROTECTED_WIKI_NAV',
            'PROTECTED_WIKI_MATH_FORMULA',
            'PROTECTED_WIKI_KATEX',
            '299,792,458',
          ],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'mdn',
      name: '3. MDN technical documentation with collapsed details & interactive controls',
      mount() {
        document.body.innerHTML = `
          <main>
            <article>
              <h1 id="mdn-h1">IntersectionObserver Web API</h1>
              <p id="mdn-p1">The IntersectionObserver interface provides a way to asynchronously observe changes in target visibility.</p>
              <details id="mdn-details">
                <summary id="mdn-summary">Browser compatibility implementation notes</summary>
                <p id="mdn-closed-body">PROTECTED_MDN_CLOSED_BODY collapsed section must remain protected until opened.</p>
              </details>
              <pre id="mdn-pre"><code id="mdn-code">PROTECTED_MDN_PRE const observer = new IntersectionObserver(handleEntries, { rootMargin: '240px 0px' });</code></pre>
              <p id="mdn-p2">Press <kbd id="mdn-inline-kbd">Ctrl+Shift+I</kbd> to inspect observer threshold rectangles in developer tools.</p>
              <span class="shortcut-badge"><kbd id="mdn-kbd">PROTECTED_MDN_STANDALONE_KBD</kbd></span>
              <div class="mdn-controls">
                <input id="mdn-input" type="search" value="PROTECTED_MDN_INPUT_VALUE" />
                <select id="mdn-select">
                  <option value="all">PROTECTED_MDN_SELECT_OPTION</option>
                </select>
              </div>
            </article>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = ['mdn-h1', 'mdn-p1', 'mdn-summary', 'mdn-p2'];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['mdn-closed-body', 'mdn-pre', 'mdn-code', 'mdn-kbd', 'mdn-input', 'mdn-select'],
          protectedSentinels: [
            'PROTECTED_MDN_CLOSED_BODY',
            'PROTECTED_MDN_PRE',
            'PROTECTED_MDN_STANDALONE_KBD',
            'PROTECTED_MDN_INPUT_VALUE',
            'PROTECTED_MDN_SELECT_OPTION',
          ],
          inlinePreservedIds: ['mdn-inline-kbd'],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'medium',
      name: '4. Medium long-form essay with blockquote & figure figcaption',
      mount() {
        document.body.innerHTML = `
          <header id="medium-header">
            <p id="medium-header-p">PROTECTED_MEDIUM_HEADER Publication navigation sign in get started</p>
          </header>
          <main>
            <article>
              <h1 id="medium-h1">Designing Calm Reading Interfaces</h1>
              <p id="medium-p1">Thoughtful typography and restrained visual hierarchy allow readers to focus deeply on complex long-form arguments.</p>
              <blockquote id="medium-quote">Good bilingual reading tools respect the original rhythm of the author without cluttering the viewport.</blockquote>
              <figure id="medium-figure">
                <img src="https://example.invalid/diagram.png" alt="Layout rhythm diagram" />
                <figcaption id="medium-figcaption">Figure 1: Inline translation blocks align beneath each paragraph without shifting margins.</figcaption>
              </figure>
              <p id="medium-p2">Readers switch smoothly between bilingual comparison and concise Chinese mode during extended study sessions.</p>
            </article>
          </main>
          <footer id="medium-footer">
            <p id="medium-footer-p">PROTECTED_MEDIUM_FOOTER About publication terms privacy help</p>
          </footer>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = [
          'medium-h1',
          'medium-p1',
          'medium-quote',
          'medium-figcaption',
          'medium-p2',
        ];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['medium-header', 'medium-header-p', 'medium-footer', 'medium-footer-p'],
          protectedSentinels: ['PROTECTED_MEDIUM_HEADER', 'PROTECTED_MEDIUM_FOOTER'],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'reddit',
      name: '5. Reddit Web Component custom element with open Shadow DOM & visible/hidden slots',
      mount() {
        document.body.innerHTML = `
          <main>
            <section class="thread">
              <h1 id="reddit-h1">Browser Extension Architecture Discussion</h1>
              <shreddit-comment id="reddit-comment-1">
                <p id="reddit-light-visible">Light DOM comment projected into the default visible slot should be translated cleanly once.</p>
                <p id="reddit-light-collapsed" slot="collapsed">PROTECTED_REDDIT_COLLAPSED_SLOT comment projected into hidden Shadow DOM slot must remain untranslated.</p>
              </shreddit-comment>
            </section>
          </main>
        `;
        const host = document.getElementById('reddit-comment-1')!;
        const shadowRoot = host.attachShadow({ mode: 'open' });
        shadowRoot.innerHTML = `
          <div class="comment-shell">
            <p id="reddit-shadow-p1">Shadow DOM thread summary explains why flat-tree slot checking prevents hidden content leaks.</p>
            <div class="visible-slot-box"><slot></slot></div>
            <div id="reddit-shadow-hidden-wrap" hidden><slot name="collapsed"></slot></div>
            <div class="comment-actions">
              <button id="reddit-shadow-btn" type="button">PROTECTED_REDDIT_SHADOW_BTN</button>
            </div>
          </div>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        indexElementsById(shadowRoot, elementsById);

        const expected = ['reddit-h1', 'reddit-shadow-p1', 'reddit-light-visible'];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: [
            'reddit-shadow-hidden-wrap',
            'reddit-shadow-btn',
            'reddit-light-collapsed',
          ],
          protectedSentinels: ['PROTECTED_REDDIT_COLLAPSED_SLOT', 'PROTECTED_REDDIT_SHADOW_BTN'],
          elementsById,
          openShadowRoots: [shadowRoot],
        };
      },
    },
    {
      id: 'gitbook',
      name: '6. GitBook hierarchical documentation with callout & table & CLI code',
      mount() {
        document.body.innerHTML = `
          <main>
            <article class="gitbook-page">
              <h1 id="gb-h1">Workspace Configuration Guide</h1>
              <p id="gb-p1">Follow these configuration steps to initialize local environment variables safely.</p>
              <h2 id="gb-h2">Required Environment Flags</h2>
              <ul>
                <li id="gb-li1">Enable strict schema verification before loading workspace plugins.</li>
                <li id="gb-li2">Rotate scoped API tokens after completing staging deployment tests.</li>
              </ul>
              <h3 id="gb-h3">Configuration Reference Matrix</h3>
              <table>
                <thead>
                  <tr>
                    <th id="gb-th1">Setting Name</th>
                    <th id="gb-th2">Behavior Description</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td id="gb-td1">Stream Mode</td>
                    <td id="gb-td2">Streams incremental chunks into viewport blocks as tokens arrive.</td>
                  </tr>
                </tbody>
              </table>
              <div class="callout" id="gb-callout">Warning callout advises keeping credentials isolated inside background storage.</div>
              <pre id="gb-pre"><code id="gb-code">PROTECTED_GITBOOK_CLI pnpm run build &amp;&amp; pnpm run check:manifest -- --check-dist</code></pre>
            </article>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = [
          'gb-h1',
          'gb-p1',
          'gb-h2',
          'gb-li1',
          'gb-li2',
          'gb-h3',
          'gb-th1',
          'gb-th2',
          'gb-td1',
          'gb-td2',
          'gb-callout',
        ];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['gb-pre', 'gb-code'],
          protectedSentinels: ['PROTECTED_GITBOOK_CLI'],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'tryhackme',
      name: '7. TryHackMe interactive lab room with inline flags, hint details, and answer form',
      mount() {
        document.body.innerHTML = `
          <nav id="thm-nav">
            <p id="thm-nav-p">PROTECTED_THM_NAV Dashboard Learn Compete Modules</p>
          </nav>
          <main>
            <section class="task-card">
              <h2 id="thm-h2">Task 3 Network Enumeration Basics</h2>
              <p id="thm-p1">Run the discovery scanner with <code id="thm-inline-code">-sV --min-rate 1000</code> against the target subnet.</p>
              <details id="thm-details">
                <summary id="thm-summary">View enumeration syntax hint</summary>
                <p id="thm-closed-hint">PROTECTED_THM_CLOSED_HINT port 8443 exposes internal diagnostic metrics.</p>
              </details>
              <form id="thm-form">
                <input id="thm-input" type="text" value="PROTECTED_THM_INPUT_FLAG" />
                <button id="thm-submit" type="submit">PROTECTED_THM_SUBMIT_BTN</button>
              </form>
            </section>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = ['thm-h2', 'thm-p1', 'thm-summary'];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['thm-nav', 'thm-nav-p', 'thm-closed-hint', 'thm-form', 'thm-input', 'thm-submit'],
          protectedSentinels: [
            'PROTECTED_THM_NAV',
            'PROTECTED_THM_CLOSED_HINT',
            'PROTECTED_THM_INPUT_FLAG',
            'PROTECTED_THM_SUBMIT_BTN',
          ],
          inlinePreservedIds: ['thm-inline-code'],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'multicolumn-news',
      name: '8. Multi-Column News Site with CSS column-count: 2',
      mount() {
        document.body.innerHTML = `
          <nav id="news-nav">
            <p id="news-nav-p">PROTECTED_NEWS_NAV World Markets Technology Science Opinion</p>
          </nav>
          <main>
            <article class="news-article">
              <h1 id="news-h1">Global Grid Storage Surpasses Record Capacity</h1>
              <div id="news-columns" style="column-count: 2;">
                <p id="news-p1">Regional utility operators deployed grid-scale lithium iron phosphate batteries across coastal substations this quarter.</p>
                <p id="news-p2">Grid balancing software automatically dispatches stored energy during evening demand peaks to avoid fossil peaker plants.</p>
                <figure id="news-figure">
                  <img src="https://example.invalid/grid.png" alt="Battery storage array" />
                  <figcaption id="news-figcaption">Aerial view of the utility battery storage array installed near the northern substation.</figcaption>
                </figure>
                <p id="news-p3">Regulators expect interconnection queue reforms to accelerate additional clean storage projects throughout next year.</p>
              </div>
            </article>
          </main>
          <footer id="news-footer">
            <p id="news-footer-p">PROTECTED_NEWS_FOOTER Daily Chronicle Newsroom Contact Subscriptions</p>
          </footer>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const expected = ['news-h1', 'news-p1', 'news-p2', 'news-figcaption', 'news-p3'];
        return {
          expectedEligibleIds: expected,
          restorableEligibleIds: [...expected],
          protectedIds: ['news-nav', 'news-nav-p', 'news-footer', 'news-footer-p'],
          protectedSentinels: ['PROTECTED_NEWS_NAV', 'PROTECTED_NEWS_FOOTER'],
          elementsById,
          openShadowRoots: [],
        };
      },
    },
    {
      id: 'dynamic-spa',
      name: '9. Dynamic SPA with appended feed posts, contenteditable composer & aria-hidden modal backdrop',
      mount() {
        document.body.innerHTML = `
          <main id="spa-main">
            <h1 id="spa-h1">Engineering Activity Stream</h1>
            <div id="spa-feed">
              <p id="spa-p1">Initial feed entry confirms successful rollout of zero-downtime schema migration.</p>
            </div>
            <div id="spa-composer" contenteditable="true">
              <p id="spa-composer-p">PROTECTED_SPA_COMPOSER Drafting live reply inside rich contenteditable editor.</p>
            </div>
            <div id="spa-backdrop" aria-hidden="true">
              <p id="spa-backdrop-p">PROTECTED_SPA_ARIA_HIDDEN Background modal overlay content.</p>
            </div>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        return {
          expectedEligibleIds: ['spa-h1', 'spa-p1'],
          restorableEligibleIds: ['spa-h1', 'spa-p1'],
          protectedIds: ['spa-composer', 'spa-composer-p', 'spa-backdrop', 'spa-backdrop-p'],
          protectedSentinels: ['PROTECTED_SPA_COMPOSER', 'PROTECTED_SPA_ARIA_HIDDEN'],
          elementsById,
          openShadowRoots: [],
          mutateAfterInitial: ({ registerElement, recordEligibleSnapshot }) => {
            const feed = document.getElementById('spa-feed')!;
            const p2 = document.createElement('p');
            p2.id = 'spa-p2';
            p2.textContent =
              'Dynamically appended feed post announces streaming throughput gains across background workers.';
            const p3 = document.createElement('p');
            p3.id = 'spa-p3';
            p3.textContent =
              'Second dynamically mounted update verifies MutationObserver discovers late SPA paragraphs.';
            feed.append(p2, p3);
            registerElement(p2);
            registerElement(p3);
            recordEligibleSnapshot(p2);
            recordEligibleSnapshot(p3);
            return {
              removedIds: [],
              addedEligibleIds: ['spa-p2', 'spa-p3'],
            };
          },
        };
      },
    },
    {
      id: 'virtual-aria-grid',
      name: '10. Virtual / Infinite Scroll List + ARIA Grid with row recycling',
      mount() {
        document.body.innerHTML = `
          <main id="virt-main">
            <h1 id="virt-h1">Telemetry Cluster Overview</h1>
            <div role="grid" id="aria-grid">
              <div role="row">
                <div role="columnheader" id="grid-col-1">Cluster Service</div>
                <div role="columnheader" id="grid-col-2">Operational Status</div>
              </div>
              <div role="row">
                <div role="gridcell" id="grid-cell-1">Ingestion Worker Pool</div>
                <div role="gridcell" id="grid-cell-2">Healthy across primary zones</div>
              </div>
              <div role="row">
                <div role="gridcell" id="grid-cell-3">Running</div>
                <div role="gridcell" id="grid-cell-num">42.5%</div>
                <div role="gridcell" id="grid-cell-acronym">HTTP</div>
              </div>
            </div>
            <div id="virt-list">
              <article id="virt-item-1">
                <p id="virt-p1">Virtual scroll item one tracks distributed queue lag metrics across shards.</p>
              </article>
              <article id="virt-item-2">
                <p id="virt-p2">Virtual scroll item two monitors memory pool compaction ratios cleanly.</p>
              </article>
            </div>
          </main>
        `;
        const elementsById = new Map<string, HTMLElement>();
        indexElementsById(document, elementsById);
        const initialEligible = [
          'virt-h1',
          'grid-col-1',
          'grid-col-2',
          'grid-cell-1',
          'grid-cell-2',
          'grid-cell-3',
          'virt-p1',
          'virt-p2',
        ];
        return {
          expectedEligibleIds: [...initialEligible],
          restorableEligibleIds: [...initialEligible],
          protectedIds: ['grid-cell-num', 'grid-cell-acronym'],
          protectedSentinels: ['42.5%'],
          elementsById,
          openShadowRoots: [],
          mutateAfterInitial: ({ registerElement, recordEligibleSnapshot }) => {
            document.getElementById('virt-item-1')?.remove();

            const list = document.getElementById('virt-list')!;
            const art3 = document.createElement('article');
            art3.id = 'virt-item-3';
            const p3 = document.createElement('p');
            p3.id = 'virt-p3';
            p3.textContent =
              'Newly scrolled virtual item three renders cluster telemetry summaries lazily.';
            art3.appendChild(p3);

            const art4 = document.createElement('article');
            art4.id = 'virt-item-4';
            const p4 = document.createElement('p');
            p4.id = 'virt-p4';
            p4.textContent =
              'Infinite scroll item four confirms dynamic append and recycle leave zero orphans.';
            art4.appendChild(p4);

            list.append(art3, art4);
            registerElement(art3);
            registerElement(p3);
            registerElement(art4);
            registerElement(p4);
            recordEligibleSnapshot(p3);
            recordEligibleSnapshot(p4);
            return {
              removedIds: ['virt-p1'],
              addedEligibleIds: ['virt-p3', 'virt-p4'],
            };
          },
        };
      },
    },
  ];
}

describe('Phase 3 integration: frozen real-site compatibility matrix (F-015)', () => {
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

  const archetypes = buildArchetypes();

  it('covers all 10 required frozen site archetypes', () => {
    expect(archetypes).toHaveLength(10);
  });

  it.each(archetypes)(
    'enforces hard thresholds on $name: recall >= 95%, protected = 0%, restoration = 100%, residue = 0',
    async (spec) => {
      const fixture = spec.mount();
      const allExpectedIds = new Set(fixture.expectedEligibleIds);
      const restorableExpectedIds = new Set(fixture.restorableEligibleIds);

      const initialEligibleSnapshots = new Map<string, ElementSnapshot>();
      const initialProtectedOuterHtml = new Map<string, string>();
      const initialInlineOuterHtml = new Map<string, string>();

      for (const id of fixture.expectedEligibleIds) {
        const el = fixture.elementsById.get(id);
        expect(el, `Missing fixture element #${id} in ${spec.id}`).toBeDefined();
        initialEligibleSnapshots.set(id, snapshotElement(el!));
      }
      for (const id of fixture.protectedIds) {
        const el = fixture.elementsById.get(id);
        expect(el, `Missing protected element #${id} in ${spec.id}`).toBeDefined();
        initialProtectedOuterHtml.set(id, el!.outerHTML);
      }
      for (const id of fixture.inlinePreservedIds ?? []) {
        const el = fixture.elementsById.get(id);
        expect(el, `Missing inline preserved element #${id} in ${spec.id}`).toBeDefined();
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
            const zh = `站点译文_${spec.id}_${translationSeq}：${source.slice(0, 24)}`;
            return zh;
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
            const roots: Array<Document | ShadowRoot> = [document, ...collectOpenShadowRoots(document)];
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

      // Phase 1: Intersect and translate initial blocks
      await intersectAllPendingObserved();

      const translatedIds = new Set<string>();
      for (const id of fixture.expectedEligibleIds) {
        const sourceEl = fixture.elementsById.get(id)!;
        const block = findAssociatedTranslationBlock(sourceEl);
        if (block && block.dataset.lrLoading === 'false' && block.dataset.lrError === 'false') {
          translatedIds.add(id);
        }
      }

      // Phase 2: Dynamic SPA & virtual scroll mutation cycle (Archetypes 9 & 10)
      if (fixture.mutateAfterInitial) {
        const mutationOutcome = fixture.mutateAfterInitial({
          elementsById: fixture.elementsById,
          registerElement: (el) => {
            if (el.id) fixture.elementsById.set(el.id, el);
          },
          recordProtectedSnapshot: (el) => {
            if (el.id) initialProtectedOuterHtml.set(el.id, el.outerHTML);
          },
          recordEligibleSnapshot: (el) => {
            if (el.id) {
              allExpectedIds.add(el.id);
              restorableExpectedIds.add(el.id);
              initialEligibleSnapshots.set(el.id, snapshotElement(el));
            }
          },
        });

        for (const removedId of mutationOutcome.removedIds) {
          restorableExpectedIds.delete(removedId);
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
            for (const addedId of mutationOutcome.addedEligibleIds) {
              const addedEl = fixture.elementsById.get(addedId);
              expect(addedEl).toBeDefined();
              expect(observedSet.has(addedEl!)).toBe(true);
            }
          },
          { timeout: 2_500 },
        );

        await intersectAllPendingObserved();

        for (const addedId of mutationOutcome.addedEligibleIds) {
          const addedEl = fixture.elementsById.get(addedId)!;
          const block = findAssociatedTranslationBlock(addedEl);
          if (block && block.dataset.lrLoading === 'false' && block.dataset.lrError === 'false') {
            translatedIds.add(addedId);
          }
        }

        // Ensure recycled nodes left zero detached/orphaned .lr-bilingual-block nodes
        if (mutationOutcome.removedIds.length > 0) {
          const liveExpectedBlockCount = Array.from(restorableExpectedIds).filter((id) => {
            const el = fixture.elementsById.get(id);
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
        `[${spec.id}] Discovery recall ${translatedIds.size}/${allExpectedIds.size} (${(recall * 100).toFixed(1)}%) below 95% (missing: ${missingIds.join(', ')})`,
      ).toBeGreaterThanOrEqual(0.95);

      // Threshold 2: Protected node mistranslation rate = 0%
      let mistranslatedProtectedCount = 0;
      for (const id of fixture.protectedIds) {
        const protectedEl = fixture.elementsById.get(id)!;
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
        `[${spec.id}] Expected 0% protected node mistranslation`,
      ).toBe(0);

      for (const inlineId of fixture.inlinePreservedIds ?? []) {
        const inlineEl = fixture.elementsById.get(inlineId)!;
        expect(inlineEl.outerHTML).toBe(initialInlineOuterHtml.get(inlineId));
        expect(inlineEl.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      }

      for (const batch of dispatchedBatches) {
        for (const sentinel of fixture.protectedSentinels) {
          for (const sentText of batch.texts) {
            expect(sentText).not.toContain(sentinel);
          }
          if (batch.contextBefore !== undefined) {
            expect(batch.contextBefore).not.toContain(sentinel);
          }
        }
      }

      // Exercise Chinese-only source hiding before disable() so data-lr-hidden-* restoration is verified
      translator.setMode('chinese');

      // Threshold 3 & 4: disable() restores 100% of originals and leaves 0 residual extension nodes/Shadow styles
      translator.disable();

      let restoredCount = 0;
      for (const id of restorableExpectedIds) {
        const el = fixture.elementsById.get(id)!;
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
        `[${spec.id}] Expected 100% lossless restoration, got ${restoredCount}/${restorableExpectedIds.size}`,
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
