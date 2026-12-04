import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BilingualTranslator,
  LONG_BLOCK_SPLIT_TARGET,
  splitLongBlockText,
  type BatchProgressCallback,
  type BatchTranslateOptions,
} from '../../src/content/bilingual-translator';
import { createTranslateBatchStreamBridge } from '../../src/content/translate-batch-bridge';
import { isEligibleReadableElement } from '../../src/content/translator/dom-eligibility';
import type { StreamEvent } from '../../src/shared/types/messages';
import {
  MAX_BATCH_ITEM_CHARS,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOTAL_CHARS,
  MAX_CACHE_LOOKUP_ITEM_CHARS,
} from '../../src/shared/validation/limits';
import { getDb, resetDbForTest } from '../../src/storage/db';
import { getPageScopedCachedTranslations } from '../../src/storage/page-state-repo';
import { makeCacheKey, makeLegacyCacheKey, makeModernCacheKey } from '../../src/storage/translation-cache-repo';
import { makeProviderFingerprint } from '../../src/shared/utils/url';

describe('BilingualTranslator (viewport lazy + cache + clean toggle)', () => {
  let observers: Array<{ callback: IntersectionObserverCallback; elements: Element[] }> = [];

  beforeEach(() => {
    observers = [];
    document.body.innerHTML = `
      <nav><p>Navigation item should be skipped cleanly</p></nav>
      <article>
        <p id="p1">Modern browsers isolate extension scripts from host page variables.</p>
        <p id="p2">Lazy viewport translation saves model tokens during casual reading.</p>
        <pre><code>const codeShouldNeverBeTranslated = true;</code></pre>
        <p id="zh">这一段本来就是中文，不需要翻译。</p>
      </article>
    `;

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      private record: { callback: IntersectionObserverCallback; elements: Element[] };
      constructor(cb: IntersectionObserverCallback) {
        this.record = { callback: cb, elements: [] };
        observers.push(this.record);
      }
      observe(el: Element) {
        this.record.elements.push(el);
      }
      unobserve(el: Element) {
        this.record.elements = this.record.elements.filter((e) => e !== el);
      }
      disconnect() {
        this.record.elements = [];
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIO);
  });

  it('lazily translates intersecting English blocks, skips nav/code/Chinese, removes on disable, and reuses cache on re-enable', async () => {
    const translateBatch = vi.fn(async (texts: string[]) =>
      texts.map((t, i) => `译文${i + 1}：${t.slice(0, 6)}`),
    );

    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    expect(observers).toHaveLength(1);
    const observedIds = observers[0].elements.map((e) => e.id);
    expect(observedIds).toEqual(['p1', 'p2']);

    // Simulate viewport intersection for p1 and p2
    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);
    // Original source paragraph text remains untouched
    expect(document.getElementById('p1')?.textContent).toBe(
      'Modern browsers isolate extension scripts from host page variables.',
    );

    // Disable cleans up every injected block
    translator.disable();
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);

    // Re-enable serves from in-memory cache with ZERO extra LLM calls
    translator.enable();
    observers[1].callback(
      observers[1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    translator.destroy();
  });

  it('skips contenteditable editors, inserts inside li/td without breaking lists/tables, and caps concurrent batches', async () => {
    document.body.innerHTML = `
      <div contenteditable><p id="ed1">Editable paragraph inside rich text editor must never be translated.</p></div>
      <div contenteditable="plaintext-only"><p id="ed2">Plaintext editable paragraph must also be skipped cleanly.</p></div>
      <ul><li id="li1">List items should keep valid HTML nesting when bilingual translations are inserted.</li></ul>
      <table><tr><td id="td1">Table cells should keep table columns intact when bilingual translations appear.</td></tr></table>
      <article>
        ${Array.from({ length: 12 }, (_, i) => `<p id="b${i}">Batch paragraph number ${i} with enough English words to translate.</p>`).join('')}
      </article>
    `;

    let active = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];
    const translateBatch = vi.fn(
      (texts: string[]) =>
        new Promise<string[]>((resolve) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          resolvers.push(() => {
            active -= 1;
            resolve(texts.map((_, i) => `译文${i}`));
          });
        }),
    );

    const translator = new BilingualTranslator({ translateBatch, style: 'subtle', batchSize: 4 });
    translator.enable();

    const observedIds = observers[0].elements.map((e) => e.id);
    expect(observedIds).not.toContain('ed1');
    expect(observedIds).not.toContain('ed2');
    expect(observedIds).toContain('li1');
    expect(observedIds).toContain('td1');

    // Intersect all observed blocks at once
    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatch.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    // Wait past any 30ms timer to ensure concurrency stays strictly capped at <= 2
    await new Promise((r) => setTimeout(r, 80));
    expect(peakActive).toBeLessThanOrEqual(2);

    // Drain batches
    while (resolvers.length > 0) {
      const fn = resolvers.shift()!;
      fn();
      await new Promise((r) => setTimeout(r, 40));
    }

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block').length).toBe(observedIds.length);
    });

    // Verify li and td have bilingual blocks nested INSIDE rather than breaking <ul>/<tr>
    expect(document.querySelector('ul > .lr-bilingual-block')).toBeNull();
    expect(document.querySelector('tr > .lr-bilingual-block')).toBeNull();
    expect(document.querySelector('#li1 > .lr-bilingual-block')).not.toBeNull();
    expect(document.querySelector('#td1 > .lr-bilingual-block')).not.toBeNull();

    translator.destroy();
  });

  it('supports 3-state getMode, setMode, toggle(preferred), and enable/disable compatibility', () => {
    const translateBatch = vi.fn(async (texts: string[]) => texts.map(() => '译文'));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });

    expect(translator.getMode()).toBe('off');
    expect(translator.isEnabled()).toBe(false);

    expect(translator.toggle()).toBe('bilingual');
    expect(translator.getMode()).toBe('bilingual');
    expect(translator.isEnabled()).toBe(true);

    expect(translator.toggle()).toBe('off');
    expect(translator.getMode()).toBe('off');
    expect(translator.isEnabled()).toBe(false);

    expect(translator.toggle('chinese')).toBe('chinese');
    expect(translator.getMode()).toBe('chinese');
    expect(translator.isEnabled()).toBe(true);

    expect(translator.toggle('chinese')).toBe('off');
    expect(translator.getMode()).toBe('off');

    translator.enable();
    expect(translator.getMode()).toBe('bilingual');
    translator.disable();
    expect(translator.getMode()).toBe('off');

    translator.destroy();
  });

  it('covers short English headings and leaf div blocks while skipping short/button/Chinese headings and wrapper divs', () => {
    document.body.innerHTML = `
      <nav><h2 id="nav-h2">Your Objective</h2></nav>
      <main>
        <h1 id="h1-en">Overview</h1>
        <h2 id="h2-obj">Your Objective</h2>
        <h3 id="h3-how">How to Approach It</h3>
        <h4 id="h4-zh">中文小标题</h4>
        <h5 id="h5-short">Q1</h5>
        <h6 id="h6-mix">测试说明 Lab</h6>
        <div id="leaf-div">This TryHackMe leaf div explains Linux file permissions directly.</div>
        <div id="short-en-div">Short leaf div text.</div>
        <div id="badge-div">v2.1 OK</div>
        <div id="btn-div"><button>Start AttackBox Virtual Machine Now</button></div>
        <div id="wrap-div">
          <p id="wrap-p">Paragraph inside a wrapper div should be translated instead of the wrapper.</p>
        </div>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const observedIds = observers[0].elements.map((el) => el.id);
    expect(observedIds).toEqual(['h1-en', 'h2-obj', 'h3-how', 'leaf-div', 'short-en-div', 'wrap-p']);
    expect(observedIds).not.toContain('nav-h2');
    expect(observedIds).not.toContain('h4-zh');
    expect(observedIds).not.toContain('h5-short');
    expect(observedIds).not.toContain('h6-mix');
    expect(observedIds).not.toContain('badge-div');
    expect(observedIds).not.toContain('btn-div');
    expect(observedIds).not.toContain('wrap-div');

    translator.destroy();
  });

  it('keeps source visible during loading and errors in chinese mode, and hides sources only after translation succeeds', async () => {
    document.body.innerHTML = `
      <article>
        <h2 id="h2">Your Objective</h2>
        <p id="p1">First English paragraph for pure Chinese mode verification.</p>
        <p id="p2">Second English paragraph whose response comes back empty.</p>
        <p id="p3">Third English paragraph in a batch that rejects with network error.</p>
        <div id="leaf">Leaf div paragraph that should also hide once pure Chinese succeeds.</div>
        <ul><li id="li1">List item in English that hides nested content only when translated.</li></ul>
        <table><tr><td id="td1">Table cell in English that hides nested content only when translated.</td></tr></table>
      </article>
    `;

    const resolvers: Array<{ resolve: (v: string[]) => void; reject: (err: Error) => void }> = [];
    const translateBatch = vi.fn(
      () =>
        new Promise<string[]>((resolve, reject) => {
          resolvers.push({ resolve, reject });
        }),
    );

    const translator = new BilingualTranslator({
      translateBatch,
      style: 'subtle',
      batchSize: 4,
      maxConcurrent: 2,
    });
    translator.setMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="true"]')).toHaveLength(
        7,
      );
    });

    // While loading, NO original English source element may be hidden
    for (const id of ['h2', 'p1', 'p2', 'p3', 'leaf', 'li1', 'td1']) {
      const el = document.getElementById(id)!;
      expect(el.dataset.lrHiddenSource).toBeUndefined();
      expect(el.dataset.lrHiddenNested).toBeUndefined();
    }

    // Batch 1 (h2, p1, p2, p3): h2 and p1 succeed, p2 returns empty, p3 empty
    resolvers[0].resolve(['你的目标', '第一段中文译文', '', '']);
    // Batch 2 (leaf, li1, td1): reject with network error first to test rejection handling
    resolvers[1].reject(new Error('gateway timeout'));

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(
        7,
      );
    });

    // Succeeded normal blocks
    const h2 = document.getElementById('h2')!;
    const p1 = document.getElementById('p1')!;
    expect(h2.dataset.lrHiddenSource).toBe('true');
    expect(h2.dataset.lrHiddenNested).toBeUndefined();
    expect(p1.dataset.lrHiddenSource).toBe('true');
    expect(h2.nextElementSibling?.getAttribute('data-lr-mode')).toBe('chinese');
    expect(h2.nextElementSibling?.getAttribute('data-lr-tag')).toBe('h2');
    expect(p1.nextElementSibling?.getAttribute('data-lr-mode')).toBe('chinese');
    expect(p1.nextElementSibling?.getAttribute('data-lr-tag')).toBe('p');

    // Empty and rejected blocks MUST remain visible
    for (const id of ['p2', 'p3', 'leaf', 'li1', 'td1']) {
      const el = document.getElementById(id)!;
      expect(el.dataset.lrHiddenSource).toBeUndefined();
      expect(el.dataset.lrHiddenNested).toBeUndefined();
    }
    expect(document.getElementById('p2')!.nextElementSibling?.getAttribute('data-lr-error')).toBe(
      'true',
    );
    expect(
      document.querySelector('#li1 > .lr-bilingual-block')?.getAttribute('data-lr-error'),
    ).toBe('true');

    translator.destroy();
  });

  it('switches cleanly between chinese, bilingual, and off with zero extra LLM calls and zero DOM residue', async () => {
    document.body.innerHTML = `
      <article>
        <h2 id="h2">How to Approach It</h2>
        <p id="p1">First paragraph that switches cleanly between bilingual and pure Chinese.</p>
        <ul><li id="li1">List item that toggles nested hiding cleanly between modes.</li></ul>
        <table><tr><td id="td1">Table cell that toggles nested hiding cleanly between modes.</td></tr></table>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) =>
      texts.map((t, i) => `中文${i + 1}：${t.slice(0, 8)}`),
    );

    const translator = new BilingualTranslator({ translateBatch, style: 'bordered' });
    translator.setMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(
        4,
      );
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    expect(document.getElementById('h2')?.dataset.lrHiddenSource).toBe('true');
    expect(document.getElementById('p1')?.dataset.lrHiddenSource).toBe('true');
    expect(document.getElementById('li1')?.dataset.lrHiddenNested).toBe('true');
    expect(document.getElementById('td1')?.dataset.lrHiddenNested).toBe('true');
    expect(document.querySelector('#li1 > .lr-bilingual-block')?.getAttribute('data-lr-tag')).toBe(
      'li',
    );
    expect(document.querySelector('#td1 > .lr-bilingual-block')?.getAttribute('data-lr-tag')).toBe(
      'td',
    );

    // Switch chinese -> bilingual: ZERO extra LLM calls, hidden attributes removed, blocks switch to bilingual
    translator.setMode('bilingual');
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="bilingual"]')).toHaveLength(
      4,
    );
    expect(
      document.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]'),
    ).toHaveLength(0);

    // Switch bilingual -> chinese: ZERO extra LLM calls, hidden attributes restored
    translator.setMode('chinese');
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(
      4,
    );
    expect(document.getElementById('h2')?.dataset.lrHiddenSource).toBe('true');
    expect(document.getElementById('p1')?.dataset.lrHiddenSource).toBe('true');
    expect(document.getElementById('li1')?.dataset.lrHiddenNested).toBe('true');
    expect(document.getElementById('td1')?.dataset.lrHiddenNested).toBe('true');

    // Switch to off: removes all blocks and clears all data-lr-hidden-* attributes
    translator.setMode('off');
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    expect(
      document.querySelectorAll('[data-lr-hidden-source], [data-lr-hidden-nested]'),
    ).toHaveLength(0);
    expect(document.getElementById('p1')?.textContent).toBe(
      'First paragraph that switches cleanly between bilingual and pure Chinese.',
    );

    // Re-enable in chinese mode: serves from in-memory cache with ZERO extra LLM calls
    translator.setMode('chinese');
    observers[1].callback(
      observers[1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(
        4,
      );
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    translator.destroy();
  });

  it('observes dynamically appended SPA content via MutationObserver while ignoring self-mutations and #luminaread-root', async () => {
    document.body.innerHTML = `
      <main>
        <p id="p1">Initial visible TryHackMe paragraph before expanding task panels.</p>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    expect(observers[0].elements.map((e) => e.id)).toEqual(['p1']);
    observers[0].callback(
      [
        {
          target: document.getElementById('p1')!,
          isIntersecting: true,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(
        1,
      );
    });
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Self-mutations + #luminaread-root additions must NOT trigger observation or duplicate translations
    const lrRoot = document.createElement('div');
    lrRoot.id = 'luminaread-root';
    lrRoot.innerHTML = '<p id="ui-p">Floating widget text inside LuminaRead shadow host.</p>';
    document.body.appendChild(lrRoot);

    await new Promise((r) => setTimeout(r, 260));
    expect(observers[0].elements).toHaveLength(0);
    expect(translateBatch).toHaveBeenCalledTimes(1);

    // Append dynamic SPA task panel
    const panel = document.createElement('div');
    panel.className = 'task-panel';
    panel.innerHTML = `
      <h2 id="dyn-h2">Your Objective</h2>
      <p id="dyn-p">New dynamic TryHackMe task paragraph revealed after clicking expand.</p>
    `;
    document.body.appendChild(panel);

    await vi.waitFor(
      () => {
        expect(observers[0].elements.map((e) => e.id)).toEqual(['dyn-h2', 'dyn-p']);
      },
      { timeout: 1500 },
    );

    // Intersect newly discovered dynamic blocks
    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(
        3,
      );
    });
    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(document.getElementById('dyn-h2')?.dataset.lrHiddenSource).toBe('true');
    expect(document.getElementById('dyn-p')?.dataset.lrHiddenSource).toBe('true');

    // Wait past another debounce cycle to verify newly injected .lr-bilingual-block did NOT loop
    await new Promise((r) => setTimeout(r, 260));
    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(3);

    translator.destroy();
  });

  it('uses adaptive color: inherit and non-destructive hiding rules in page-markers.css', () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const css = readFileSync(cssPath, 'utf8');

    expect(css).toContain('color: inherit');
    expect(css).not.toContain('#4f5954');
    expect(css).not.toContain('#b4beb8');
    expect(css).toContain('data-lr-mode="chinese"');
    expect(css).toContain('[data-lr-tag="h1"]');
    expect(css).toContain('[data-lr-tag="h6"]');

    const styleEl = document.createElement('style');
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    try {
      document.body.innerHTML = `
        <p id="hidden-p" data-lr-hidden-source="true">English text</p>
        <ul>
          <li id="hidden-li" data-lr-hidden-nested="true">
            <span id="nested-span">Original inline text</span>
            <div id="nested-zh" class="lr-bilingual-block" data-lr-mode="chinese" data-lr-tag="li">中文列表项</div>
          </li>
        </ul>
      `;

      expect(getComputedStyle(document.getElementById('hidden-p')!).display).toBe('none');
      expect(getComputedStyle(document.getElementById('hidden-li')!).fontSize).toBe('0px');
      expect(getComputedStyle(document.getElementById('nested-span')!).display).toBe('none');
      expect(getComputedStyle(document.getElementById('nested-zh')!).fontSize).toBe(
        'var(--lr-source-font-size, 1rem)',
      );
      expect(getComputedStyle(document.getElementById('nested-zh')!).display).toBe('inline');
    } finally {
      styleEl.remove();
    }
  });

  it('excludes li with interactive controls, code blocks, or nested lists while keeping inner prose and embedded media visible in chinese mode', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const styleEl = document.createElement('style');
    styleEl.textContent = readFileSync(cssPath, 'utf8');
    document.head.appendChild(styleEl);

    document.body.innerHTML = `
      <article>
        <ul>
          <li id="li-input">Enter target IP <input type="text" /> before continuing.</li>
          <li id="li-btn-only"><button type="button">Deploy Machine</button></li>
          <li id="li-pre">Run command below:<pre><code>nmap -sV 10.10.10.10</code></pre></li>
          <li id="li-nested">
            Parent item introducing a sub-list that should not swallow inner items.
            <ul>
              <li id="li-inner">Nested leaf list item with enough English text to translate cleanly.</li>
            </ul>
          </li>
          <li id="li-wrap">
            <p id="p-inner">Inner paragraph inside a list item should still translate cleanly.</p>
          </li>
        </ul>
        <p id="p-img"><img id="inline-img" src="https://example.com/diagram.png" alt="network diagram" />This paragraph explains the architecture diagram shown above.</p>
        <p id="p-linked-img"><a id="img-link" href="#zoom"><img id="nested-img" src="https://example.com/zoom.png" alt="zoomable" /></a>Click the diagram to inspect its details closely.</p>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    try {
      translator.setMode('chinese');

      const observedIds = observers[0].elements.map((el) => el.id);
      expect(observedIds).not.toContain('li-input');
      expect(observedIds).not.toContain('li-btn-only');
      expect(observedIds).not.toContain('li-pre');
      expect(observedIds).not.toContain('li-nested');
      expect(observedIds).not.toContain('li-wrap');
      expect(observedIds).toContain('li-inner');
      expect(observedIds).toContain('p-inner');
      expect(observedIds).toContain('p-img');
      expect(observedIds).toContain('p-linked-img');

      observers[0].callback(
        observers[0].elements.map(
          (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(4);
      });

      const pImg = document.getElementById('p-img')!;
      const pImgBlock = pImg.querySelector('.lr-bilingual-block') as HTMLElement | null;
      expect(pImg.dataset.lrHiddenSource).toBeUndefined();
      expect(pImg.dataset.lrHiddenNested).toBe('true');
      expect(pImgBlock?.tagName).toBe('SPAN');
      expect(pImgBlock?.dataset.lrMode).toBe('chinese');
      expect(getComputedStyle(document.getElementById('inline-img')!).display).not.toBe('none');

      const pLinkedImg = document.getElementById('p-linked-img')!;
      const imgLink = document.getElementById('img-link')!;
      const pLinkedBlock = pLinkedImg.querySelector('.lr-bilingual-block') as HTMLElement | null;
      expect(pLinkedImg.dataset.lrHiddenNested).toBe('true');
      expect(pLinkedBlock?.dataset.lrMode).toBe('chinese');
      expect(imgLink.dataset.lrPreserveMedia).toBe('true');
      expect(getComputedStyle(imgLink).display).not.toBe('none');

      // Switching back to bilingual clears data-lr-preserve-media cleanly
      translator.setMode('bilingual');
      expect(pLinkedImg.dataset.lrHiddenNested).toBeUndefined();
      expect(imgLink.dataset.lrPreserveMedia).toBeUndefined();

      expect(document.getElementById('li-inner')?.dataset.lrHiddenNested).toBeUndefined();
      expect(document.getElementById('p-inner')?.dataset.lrHiddenSource).toBeUndefined();

      translator.setMode('chinese');
      expect(document.getElementById('li-inner')?.dataset.lrHiddenNested).toBe('true');
      expect(document.getElementById('p-inner')?.dataset.lrHiddenSource).toBe('true');
      expect(imgLink.dataset.lrPreserveMedia).toBe('true');
    } finally {
      translator.destroy();
      styleEl.remove();
    }
  });

  it('captures original font-size and line-height for ::marker preservation on nested containers and clears them on off/bilingual', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('[data-lr-hidden-nested="true"]::marker');
    expect(css).toContain('var(--lr-source-font-size, 1rem)');
    expect(css).toContain('var(--lr-source-line-height, 1.65)');

    document.body.innerHTML = `
      <ol>
        <li id="li-pure" style="font-size: 15px; line-height: 24px;">Pure text ordered list item that should preserve its list number marker.</li>
      </ol>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(1);
    });

    const li = document.getElementById('li-pure')!;
    expect(li.dataset.lrHiddenNested).toBe('true');
    expect(li.style.getPropertyValue('--lr-source-font-size')).toBe('15px');
    expect(li.style.getPropertyValue('--lr-source-line-height')).toBe('24px');

    translator.setMode('off');
    expect(li.dataset.lrHiddenNested).toBeUndefined();
    expect(li.style.getPropertyValue('--lr-source-font-size')).toBe('');
    expect(li.style.getPropertyValue('--lr-source-line-height')).toBe('');

    translator.destroy();
  });

  it('prunes orphaned sibling .lr-bilingual-block nodes when React SPA conditionally unmounts source elements', async () => {
    document.body.innerHTML = `
      <main id="spa-container">
        <p id="cond">Conditional React paragraph with enough English text.</p>
        <p id="keep">Persistent React paragraph that stays mounted on screen.</p>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(2);
    });

    // Simulate React conditional unmount of #cond (only removes #cond, leaving sibling .lr-bilingual-block behind initially)
    document.getElementById('cond')!.remove();

    await vi.waitFor(
      () => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);
      },
      { timeout: 1500 },
    );

    const remainingBlock = document.querySelector('.lr-bilingual-block')!;
    expect(remainingBlock.previousElementSibling?.id).toBe('keep');

    translator.destroy();
  });

  it('allows inline glossary <button> inside prose and list items while skipping standalone button toolbars and form submit/reset buttons', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-glossary">Now that <button>AI</button> is embedded in business operations across every industry, it introduces new risks.</p>
        <ul>
          <li id="li-glossary">Attackers can manipulate <button type="button">training data</button> to poison downstream models.</li>
        </ul>
        <p id="p-btn-only"><button>Open Agent</button></p>
        <p id="p-wrapped-btn"><span><button>Open Agent</button></span></p>
        <p id="p-short-btn">Go <button>AI</button></p>
        <div id="div-btn"><button>Submit Form</button></div>
        <p id="p-submit">Click here to <button type="submit">Save Settings</button> now in the panel.</p>
        <p id="p-reset">Click here to <button type="reset">Reset Form</button> now in the panel.</p>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    const observedIds = observers[0].elements.map((el) => el.id);
    expect(observedIds).toEqual(['p-glossary', 'li-glossary']);
    expect(observedIds).not.toContain('p-btn-only');
    expect(observedIds).not.toContain('p-wrapped-btn');
    expect(observedIds).not.toContain('p-short-btn');
    expect(observedIds).not.toContain('div-btn');
    expect(observedIds).not.toContain('p-submit');
    expect(observedIds).not.toContain('p-reset');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });

    expect(translateBatch).toHaveBeenCalledTimes(1);
    const sentTexts = translateBatch.mock.calls[0][0];
    expect(sentTexts[0]).toBe(
      'Now that AI is embedded in business operations across every industry, it introduces new risks.',
    );
    expect(sentTexts[1]).toBe(
      'Attackers can manipulate training data to poison downstream models.',
    );

    translator.destroy();
  });

  it('extracts concise **bold** markers safely and escapes raw HTML/script tags without innerHTML', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-bold"><strong>Prompt Injection</strong> occurs when an attacker overrides the original instructions provided to a model.</p>
        <p id="p-full-bold"><strong>Entire paragraph is bold and long enough to translate.</strong></p>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => [
      '**提示注入**发生在<script>alert(1)</script>攻击者覆盖指令时。',
      `整段加粗原文：${texts[1]}`,
    ]);

    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(2);
    });

    const sentTexts = translateBatch.mock.calls[0][0];
    expect(sentTexts[0]).toBe(
      '**Prompt Injection** occurs when an attacker overrides the original instructions provided to a model.',
    );
    expect(sentTexts[1]).toBe('Entire paragraph is bold and long enough to translate.');

    const block0 = document.getElementById('p-bold')!.nextElementSibling as HTMLElement;
    const strongs = block0.querySelectorAll('strong');
    expect(strongs).toHaveLength(1);
    expect(strongs[0].textContent).toBe('提示注入');
    expect(block0.querySelectorAll('script')).toHaveLength(0);
    expect(block0.textContent).toBe('提示注入发生在<script>alert(1)</script>攻击者覆盖指令时。');

    translator.destroy();
  });

  it('batches whole sections up to batchSize 18 by default and splits oversized batches by maxBatchChars', async () => {
    document.body.innerHTML = `
      <article>
        ${Array.from({ length: 6 }, (_, i) => `<p id="s${i}">Section paragraph number ${i} with steady readable English prose.</p>`).join('')}
      </article>
    `;

    const translateBatchDefault = vi.fn(async (texts: string[]) => texts.map((_, i) => `译${i}`));
    const tDefault = new BilingualTranslator({ translateBatch: translateBatchDefault, style: 'subtle' });
    tDefault.enable();

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(6);
    });
    expect(translateBatchDefault).toHaveBeenCalledTimes(1);
    expect(translateBatchDefault.mock.calls[0][0]).toHaveLength(6);
    tDefault.destroy();

    // Now test maxBatchChars splitting with three ~70-char paragraphs and maxBatchChars: 120
    const p70 = 'Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo 01';
    expect(p70.length).toBe(70);
    document.body.innerHTML = `
      <article>
        <p id="c0">${p70}</p>
        <p id="c1">${p70.replace('01', '02')}</p>
        <p id="c2">${p70.replace('01', '03')}</p>
      </article>
    `;

    const translateBatchCapped = vi.fn(async (texts: string[]) => texts.map((_, i) => `分批译${i}`));
    const tCapped = new BilingualTranslator({
      translateBatch: translateBatchCapped,
      style: 'subtle',
      maxBatchChars: 120,
    });
    tCapped.enable();

    const obs = observers[observers.length - 1];
    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(3);
    });
    expect(translateBatchCapped).toHaveBeenCalledTimes(3);
    for (const call of translateBatchCapped.mock.calls) {
      const totalChars = call[0].reduce((sum, item) => sum + item.length, 0);
      expect(totalChars).toBeLessThanOrEqual(120);
    }
    tCapped.destroy();
  });

  it('streams partial progress in chinese mode without premature source hiding and preserves completed blocks on later error', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p0">First paragraph streamed live before the second paragraph finishes.</p>
        <p id="p1">Second paragraph still in flight when the stream later encounters an error.</p>
      </article>
    `;

    let progressCb!: (index: number, text: string, done: boolean) => void;
    let rejectStream!: (err: Error) => void;

    const translateBatchStream = vi.fn(
      (
        _texts: string[],
        _pageTitle: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean) => void,
      ) =>
        new Promise<string[]>((_resolve, reject) => {
          progressCb = onProgress;
          rejectStream = reject;
        }),
    );

    const translator = new BilingualTranslator({ translateBatchStream, style: 'subtle' });
    translator.setMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(1);
    });

    const p0 = document.getElementById('p0')!;
    const p1 = document.getElementById('p1')!;
    const block0 = p0.nextElementSibling as HTMLElement;
    const block1 = p1.nextElementSibling as HTMLElement;

    expect(block0.dataset.lrLoading).toBe('true');
    expect(block0.dataset.lrStreaming).toBe('false');
    expect(block0.dataset.lrMode).toBe('bilingual');
    expect(p0.dataset.lrHiddenSource).toBeUndefined();

    // Paragraph 0 partial stream (done: false): must remain visible (bilingual)
    progressCb(0, '第一段流式…', false);
    expect(block0.dataset.lrLoading).toBe('false');
    expect(block0.dataset.lrStreaming).toBe('true');
    expect(block0.dataset.lrMode).toBe('bilingual');
    expect(block0.textContent).toBe('第一段流式…');
    expect(p0.dataset.lrHiddenSource).toBeUndefined();

    // Paragraph 0 completes (done: true) while paragraph 1 is still in-flight: p0 hides immediately
    progressCb(0, '第一段完成。', true);
    expect(block0.dataset.lrStreaming).toBe('false');
    expect(block0.dataset.lrMode).toBe('chinese');
    expect(block0.textContent).toBe('第一段完成。');
    expect(p0.dataset.lrHiddenSource).toBe('true');
    expect(p1.dataset.lrHiddenSource).toBeUndefined();

    // Stream rejects while paragraph 1 is still in-flight: paragraph 0 stays intact, only paragraph 1 errors
    rejectStream(new Error('stream dropped'));

    await vi.waitFor(() => {
      expect(block1.dataset.lrError).toBe('true');
    });

    expect(block0.textContent).toBe('第一段完成。');
    expect(block0.dataset.lrError).toBe('false');
    expect(block0.dataset.lrMode).toBe('chinese');
    expect(p0.dataset.lrHiddenSource).toBe('true');

    expect(block1.textContent).toContain('stream dropped');
    expect(block1.dataset.lrMode).toBe('bilingual');
    expect(p1.dataset.lrHiddenSource).toBeUndefined();

    translator.destroy();
  });

  it('nests bilingual blocks inside flex-row and grid parents, inherits typography in chinese mode, and preserves sibling injection for flex-column', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('--lr-source-font-weight');
    expect(css).toContain('[data-lr-streaming="true"]');
    expect(css).toContain('.lr-bilingual-block strong');

    document.body.innerHTML = `
      <article>
        <div id="flex-row" style="display: flex; flex-direction: row">
          <p id="p-row" style="font-size: 18px; font-weight: 600; line-height: 28px;">First column paragraph with enough English text.</p>
        </div>
        <div id="grid-box" style="display: grid">
          <p id="p-grid">Grid cell paragraph with enough English text to translate.</p>
        </div>
        <div id="flex-col" style="display: flex; flex-direction: column">
          <p id="p-col">Flex column paragraph with enough English text to translate.</p>
        </div>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((_, i) => `排版译文${i}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'bordered' });
    translator.enable();

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(3);
    });

    const flexRow = document.getElementById('flex-row')!;
    const gridBox = document.getElementById('grid-box')!;
    const flexCol = document.getElementById('flex-col')!;
    const pRow = document.getElementById('p-row')!;
    const pGrid = document.getElementById('p-grid')!;
    const pCol = document.getElementById('p-col')!;

    expect(flexRow.children).toHaveLength(1);
    expect(pRow.querySelector(':scope > .lr-bilingual-block')).not.toBeNull();
    expect(gridBox.children).toHaveLength(1);
    expect(pGrid.querySelector(':scope > .lr-bilingual-block')).not.toBeNull();
    expect(flexCol.children).toHaveLength(2);
    expect(pCol.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);

    // Switch to chinese mode: nested hiding & typography inheritance
    translator.setMode('chinese');
    const rowBlock = pRow.querySelector(':scope > .lr-bilingual-block') as HTMLElement;
    expect(pRow.dataset.lrHiddenNested).toBe('true');
    expect(pRow.dataset.lrHiddenSource).toBeUndefined();
    expect(pRow.style.getPropertyValue('--lr-source-font-size')).toBe('18px');
    expect(pRow.style.getPropertyValue('--lr-source-font-weight')).toBe('600');
    expect(pRow.style.getPropertyValue('--lr-source-line-height')).toBe('28px');
    expect(rowBlock.style.getPropertyValue('--lr-source-font-size')).toBe('18px');
    expect(rowBlock.style.getPropertyValue('--lr-source-font-weight')).toBe('600');
    expect(rowBlock.style.getPropertyValue('--lr-source-line-height')).toBe('28px');

    expect(pGrid.dataset.lrHiddenNested).toBe('true');
    expect(pGrid.dataset.lrHiddenSource).toBeUndefined();

    expect(pCol.dataset.lrHiddenSource).toBe('true');
    expect(pCol.dataset.lrHiddenNested).toBeUndefined();

    // Switch back to bilingual: clears hidden attributes and inherited typography vars
    translator.setMode('bilingual');
    expect(pRow.dataset.lrHiddenNested).toBeUndefined();
    expect(pRow.style.getPropertyValue('--lr-source-font-size')).toBe('');
    expect(pRow.style.getPropertyValue('--lr-source-font-weight')).toBe('');
    expect(pRow.style.getPropertyValue('--lr-source-line-height')).toBe('');
    expect(rowBlock.style.getPropertyValue('--lr-source-font-size')).toBe('');
    expect(rowBlock.style.getPropertyValue('--lr-source-font-weight')).toBe('');
    expect(rowBlock.style.getPropertyValue('--lr-source-line-height')).toBe('');

    translator.destroy();
  });

  it('scopes readable blocks to single dominant <main> or [role="main"] when >= 2 blocks and >= 50% of page text', async () => {
    document.body.innerHTML = `
      <main>
        <p id="m1">First main article paragraph discussing network telemetry and threat detection.</p>
        <p id="m2">Second main article paragraph discussing incident response workflows.</p>
        <p id="m3">Third main article paragraph summarizing defensive security controls.</p>
      </main>
      <div class="promo-widget">
        <p id="promo">Short unrelated widget copy.</p>
      </div>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    const observedIds = observers[0].elements.map((el) => el.id);
    expect(observedIds).toEqual(['m1', 'm2', 'm3']);
    expect(observedIds).not.toContain('promo');

    translator.destroy();
  });

  it('restoreCachedMode passes cacheOnly: true, renders hits cleanly without 翻译中… placeholders, leaves misses untouched, and reports uncachedCount', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p1">First cached English paragraph ready for zero-token restore.</p>
        <p id="p2">Second uncached English paragraph that must remain untouched.</p>
        <p id="p3">Third cached English paragraph also restored cleanly.</p>
      </article>
    `;

    const seenOptions: Array<BatchTranslateOptions | undefined> = [];
    let capturedProgress!: (index: number, text: string, done: boolean) => void;
    let resolveStream!: (translations: string[]) => void;
    const translateBatchStream = vi.fn(
      (
        _texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean) => void,
        options?: BatchTranslateOptions,
      ) => {
        seenOptions.push(options);
        capturedProgress = onProgress;
        return new Promise<string[]>((resolve) => {
          resolveStream = resolve;
        });
      },
    );

    const onRestoreStateChange = vi.fn();
    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      onRestoreStateChange,
      getPageUrl: () => 'https://example.com/cached-doc',
    });

    translator.restoreCachedMode('chinese');
    expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: true, uncachedCount: 0 });
    expect(onRestoreStateChange).toHaveBeenCalledWith({ isCacheOnlyRestored: true, uncachedCount: 0 });

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(1);
    });

    // Zero loading placeholders ('翻译中…') created while cacheOnly batch is in flight
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('翻译中…');
    expect(seenOptions[0]).toMatchObject({
      cacheOnly: true,
      pageUrl: 'https://example.com/cached-doc',
    });

    // Cache hits arrive via progress; miss remains empty in final translations
    capturedProgress(0, '第一段缓存中文', true);
    capturedProgress(2, '第三段缓存中文', true);
    resolveStream(['第一段缓存中文', '', '第三段缓存中文']);

    await vi.waitFor(() => {
      expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: true, uncachedCount: 1 });
    });

    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const p3 = document.getElementById('p3')!;

    expect(p1.dataset.lrHiddenSource).toBe('true');
    expect(p1.nextElementSibling?.textContent).toBe('第一段缓存中文');
    expect(p3.dataset.lrHiddenSource).toBe('true');
    expect(p3.nextElementSibling?.textContent).toBe('第三段缓存中文');

    // Uncached miss p2 stays visible English with NO error block
    expect(p2.dataset.lrHiddenSource).toBeUndefined();
    expect(p2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(false);
    expect(document.querySelectorAll('.lr-bilingual-block[data-lr-error="true"]')).toHaveLength(0);

    translator.destroy();
  });

  it('continueLiveTranslation aborts 2 concurrent in-flight cacheOnly batches, resets activeBatches, preserves rendered hits, and live-translates all remaining blocks', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p1">First paragraph cached and already rendered before continuation.</p>
        <p id="p2">Second paragraph in first cacheOnly batch that had no cache hit.</p>
        <p id="p3">Third paragraph inside second concurrent cacheOnly batch still in flight.</p>
        <p id="p4">Fourth paragraph inside second concurrent cacheOnly batch still in flight.</p>
      </article>
    `;

    interface PendingCall {
      texts: string[];
      signal: AbortSignal;
      onProgress: (index: number, text: string, done: boolean) => void;
      options?: { cacheOnly?: boolean; bypassCache?: boolean; pageUrl?: string };
      resolve: (v: string[]) => void;
    }
    const calls: PendingCall[] = [];
    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean) => void,
        options?: { cacheOnly?: boolean; bypassCache?: boolean; pageUrl?: string },
      ) =>
        new Promise<string[]>((resolve) => {
          calls.push({ texts, signal, onProgress, options, resolve });
        }),
    );

    const onRestoreStateChange = vi.fn();
    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      batchSize: 2,
      maxConcurrent: 2,
      onRestoreStateChange,
    });

    translator.restoreCachedMode('chinese');

    const initialObs = observers[observers.length - 1];
    initialObs.callback(
      initialObs.elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    // Wait for BOTH concurrent cacheOnly batches to start
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[0].options?.cacheOnly).toBe(true);
    expect(calls[1].options?.cacheOnly).toBe(true);

    // Only p1 renders from batch 1; batch 2 has NOT settled yet
    calls[0].onProgress(0, '第一段已缓存译文', true);
    expect(document.getElementById('p1')?.nextElementSibling?.textContent).toBe('第一段已缓存译文');

    // Trigger continuation while BOTH cacheOnly batches are still in flight
    translator.continueLiveTranslation();
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].signal.aborted).toBe(true);
    expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: false, uncachedCount: 0 });

    // Even if stale cacheOnly promises resolve late, they must be ignored cleanly
    calls[0].resolve(['第一段已缓存译文', '陈旧错位译文']);
    calls[1].resolve(['陈旧第二批1', '陈旧第二批2']);

    // Already rendered p1 stays untouched; remaining 3 blocks (p2, p3, p4) are observed for live translation
    const liveObs = observers[observers.length - 1];
    expect(liveObs.elements.map((e) => e.id)).toEqual(['p2', 'p3', 'p4']);

    liveObs.callback(
      liveObs.elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    // activeBatches was reset to 0 so up to 2 new live batches launch immediately!
    await vi.waitFor(() => {
      expect(calls).toHaveLength(4);
    });
    expect(calls[2].options?.cacheOnly).toBeUndefined();
    expect(calls[3].options?.cacheOnly).toBeUndefined();
    expect(calls[2].texts).toHaveLength(2);
    expect(calls[3].texts).toHaveLength(1);

    calls[2].resolve(['第二段实时译文', '第三段实时译文']);
    calls[3].resolve(['第四段实时译文']);

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(4);
    });
    expect(document.getElementById('p1')?.nextElementSibling?.textContent).toBe('第一段已缓存译文');
    expect(document.getElementById('p2')?.nextElementSibling?.textContent).toBe('第二段实时译文');
    expect(document.getElementById('p3')?.nextElementSibling?.textContent).toBe('第三段实时译文');
    expect(document.getElementById('p4')?.nextElementSibling?.textContent).toBe('第四段实时译文');

    translator.destroy();
  });

  it('retranslateCurrentPage passes bypassCache: true across every batch and clearMemoryCache forces refetch', async () => {
    document.body.innerHTML = `
      <article>
        <p id="r1">Retranslate paragraph one with enough English prose to translate.</p>
        <p id="r2">Retranslate paragraph two with enough English prose to translate.</p>
        <p id="r3">Retranslate paragraph three with enough English prose to translate.</p>
        <p id="r4">Retranslate paragraph four with enough English prose to translate.</p>
      </article>
    `;

    const seenOptions: Array<{ bypassCache?: boolean; cacheOnly?: boolean; pageUrl?: string } | undefined> = [];
    let callCounter = 0;
    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        _onProgress: (index: number, text: string, done: boolean) => void,
        options?: { bypassCache?: boolean; cacheOnly?: boolean; pageUrl?: string },
      ) => {
        callCounter += 1;
        seenOptions.push(options);
        return Promise.resolve(texts.map((_, idx) => `第${callCounter}轮译文-${idx}`));
      },
    );

    const onBatchSettled = vi.fn();
    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      batchSize: 2,
      maxConcurrent: 2,
      onBatchSettled,
      getPageUrl: () => 'https://example.com/retranslate',
    });

    translator.enable();
    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(4);
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    expect(onBatchSettled).toHaveBeenCalledTimes(2);
    expect(seenOptions[0]?.bypassCache).toBeUndefined();
    expect(seenOptions[1]?.bypassCache).toBeUndefined();

    // Toggling off and back on hits in-memory cache without LLM calls
    translator.setMode('off');
    translator.setMode('bilingual');
    observers[observers.length - 1].callback(
      observers[observers.length - 1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-loading="false"]')).toHaveLength(4);
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);

    // clearMemoryCache forces refetch on next toggle
    translator.clearMemoryCache();
    translator.setMode('off');
    translator.setMode('bilingual');
    observers[observers.length - 1].callback(
      observers[observers.length - 1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(4);
    });

    // retranslateCurrentPage passes bypassCache: true across ALL batches
    translator.retranslateCurrentPage('bilingual');
    observers[observers.length - 1].callback(
      observers[observers.length - 1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(6);
    });
    expect(seenOptions[4]).toMatchObject({
      bypassCache: true,
      pageUrl: 'https://example.com/retranslate',
    });
    expect(seenOptions[5]).toMatchObject({
      bypassCache: true,
      pageUrl: 'https://example.com/retranslate',
    });

    // resetForNavigation clears memory cache, removes blocks, and resets restore state
    translator.resetForNavigation();
    expect(translator.getMode()).toBe('off');
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: false, uncachedCount: 0 });

    translator.destroy();
  });

  it('calling setMode while in cacheOnly mode exits cacheOnly cleanly and translates remaining blocks', async () => {
    document.body.innerHTML = `
      <article>
        <p id="s1">Cached first paragraph in restore mode before manual mode selection.</p>
        <p id="s2">Uncached second paragraph that should live-translate when user selects chinese again.</p>
      </article>
    `;

    const seenOptions: Array<{ cacheOnly?: boolean } | undefined> = [];
    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        _onProgress: (index: number, text: string, done: boolean) => void,
        options?: { cacheOnly?: boolean },
      ) => {
        seenOptions.push(options);
        if (options?.cacheOnly) {
          return Promise.resolve(['第一段缓存', '']);
        }
        return Promise.resolve(texts.map(() => '第二段实时'));
      },
    );

    const translator = new BilingualTranslator({ translateBatchStream, style: 'subtle' });
    translator.restoreCachedMode('chinese');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: true, uncachedCount: 1 });
    });

    // Clicking the active mode ('chinese') explicitly exits cacheOnly and triggers live translation for s2
    translator.setMode('chinese');
    expect(translator.getRestoreState()).toEqual({ isCacheOnlyRestored: false, uncachedCount: 0 });

    observers[observers.length - 1].callback(
      observers[observers.length - 1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block[data-lr-mode="chinese"]')).toHaveLength(2);
    });
    expect(seenOptions).toHaveLength(2);
    expect(seenOptions[0]?.cacheOnly).toBe(true);
    expect(seenOptions[1]?.cacheOnly).toBeUndefined();

    translator.destroy();
  });

  it('prevents delayed provider-A batch from refilling memory cache after clearMemoryCache() (F-001)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="m1">First paragraph that starts under provider A before switching to provider B.</p>
      </article>
    `;

    let resolveFirst!: (val: string[]) => void;
    let callCount = 0;
    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean) => void,
      ) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<string[]>((resolve) => {
            resolveFirst = (vals) => {
              onProgress(0, vals[0], true);
              resolve(vals);
            };
          });
        }
        onProgress(0, 'B模型全新译文', true);
        return Promise.resolve(texts.map(() => 'B模型全新译文'));
      },
    );

    const translator = new BilingualTranslator({ translateBatchStream, style: 'subtle' });
    translator.setMode('bilingual');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(callCount).toBe(1);
    });

    // Provider switch clears memory cache while batch 1 is still in flight
    translator.clearMemoryCache();
    // Delayed provider A response completes AFTER clearMemoryCache()
    resolveFirst(['A模型陈旧译文']);

    await vi.waitFor(() => {
      expect(document.getElementById('m1')?.nextElementSibling?.textContent).toBe('A模型陈旧译文');
    });

    // Toggling off and back on must NOT serve A's stale translation from memory cache
    translator.setMode('off');
    translator.setMode('bilingual');
    observers[observers.length - 1].callback(
      observers[observers.length - 1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(callCount).toBe(2);
    });
    expect(document.getElementById('m1')?.nextElementSibling?.textContent).toBe('B模型全新译文');

    translator.destroy();
  });

  it('aborts queued flush without sending old-page text under a new SPA URL (F-002)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="nav1">Old route English paragraph queued before silent pushState navigation.</p>
      </article>
    `;

    let currentUrl = 'https://spa.example.com/route-a';
    const translateBatchStream = vi.fn(async (texts: string[]) => texts.map(() => '译文'));
    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => currentUrl,
    });

    translator.setMode('bilingual');
    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    // Silent pushState changes URL before the 60ms flush debounce fires
    currentUrl = 'https://spa.example.com/route-b';
    await new Promise((r) => setTimeout(r, 120));

    expect(translateBatchStream).not.toHaveBeenCalled();
    expect(translator.getMode()).toBe('off');

    translator.destroy();
  });

  it('nests bilingual block inside styled pre-wrap chat cards, preserves multi-line breaks, and re-translates when typewriter text grows', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('white-space: pre-line');

    document.body.innerHTML = `
      <div class="chat-row" style="display: flex; flex-direction: row;">
        <div class="avatar">AI</div>
        <div class="bubble-col" style="display: flex; flex-direction: column;">
          <div id="chat-bubble" style="background-color: rgb(30, 41, 59); border-radius: 8px; padding: 16px; white-space: pre-wrap; font-size: 15px;">Firewall log received. Analysing:\n\n- The log shows an inbound connection attempt to port 22 (SSH).\n- The connection was blocked by UFW.</div>
        </div>
      </div>
    `;

    const translateBatch = vi.fn(async (texts: string[]) =>
      texts.map((t) =>
        t.includes('Log analysed')
          ? '已收到防火墙日志。\n\n- 发现 SSH 连接尝试。\n- 已被 UFW 阻止。\n\n日志分析完成。'
          : '已收到防火墙日志。\n\n- 发现 SSH 连接尝试。\n- 已被 UFW 阻止。',
      ),
    );
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    const bubble = document.getElementById('chat-bubble')!;
    expect(observers[0].elements).toContain(bubble);

    observers[0].callback(
      [{ target: bubble, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(1);
      expect(bubble.querySelector(':scope > .lr-bilingual-block')).not.toBeNull();
    });

    // Multi-line formatting must be preserved in extracted source text (not flattened into one line)
    const firstSent = translateBatch.mock.calls[0][0][0];
    expect(firstSent).toContain('Firewall log received. Analysing:\n\n- The log shows');
    expect(firstSent).toContain('\n- The connection was blocked by UFW.');

    // Translation block MUST be nested INSIDE the styled card div, NOT placed outside as a sibling
    expect(bubble.nextElementSibling).toBeNull();
    const injected = bubble.querySelector(':scope > .lr-bilingual-block') as HTMLElement;
    expect(injected.dataset.lrNestedCard).toBe('true');
    expect(injected.textContent).toContain('\n- 发现 SSH 连接尝试。');

    // Simulate chat typewriter appending remaining lines into the same bubble text node
    const textNode = bubble.firstChild as Text;
    textNode.data += '\n\nLog analysed. Step 1 complete. Now paste the suspicious email.';

    await vi.waitFor(
      () => {
        expect(translateBatch).toHaveBeenCalledTimes(2);
        expect(injected.textContent).toContain('日志分析完成。');
      },
      { timeout: 1800 },
    );

    // Switching to chinese mode hides only original text inside the card, preserving the rounded dark card frame
    translator.setMode('chinese');
    expect(bubble.dataset.lrHiddenNested).toBe('true');
    expect(bubble.dataset.lrHiddenSource).toBeUndefined();

    // Verify real mounted stylesheet rules apply pre-line & nested card styles
    const styleEl = document.createElement('style');
    styleEl.textContent = css;
    document.head.appendChild(styleEl);
    try {
      expect(getComputedStyle(injected).whiteSpace).toBe('pre-line');
      expect(getComputedStyle(injected).margin).toBe('0px');
    } finally {
      styleEl.remove();
    }

    // F-001: Replacing card children via textContent detaches nested block; update MUST re-attach a live block inside card
    translator.setMode('bilingual');
    bubble.textContent =
      'Firewall log received. Analysing:\n\n- Replacement text via textContent after full re-render.';
    expect(injected.isConnected).toBe(false);

    await vi.waitFor(
      () => {
        const reattached = bubble.querySelector(':scope > .lr-bilingual-block') as HTMLElement | null;
        expect(reattached).not.toBeNull();
        expect(reattached?.isConnected).toBe(true);
        expect(reattached?.dataset.lrLoading).toBe('false');
      },
      { timeout: 1800 },
    );

    translator.destroy();
  });

  it('preserves <br> breaks inside bold spans (F-006), isolates unrelated characterData counters (F-007), defers offscreen updates (F-009), and handles overlapping revisions & cacheOnly updates (F-008, F-010)', async () => {
    // 1) F-006: Bold span with <br> preserves line break instead of collapsing into single line
    document.body.innerHTML = `
      <div id="unrelated-counter">0</div>
      <div id="bold-card" style="background-color: rgb(20, 20, 30); padding: 12px; white-space: pre-wrap;"><strong>Line A<br/>Line B</strong> followed by more English details for translation.</div>
      <div id="offscreen-card" style="background-color: rgb(20, 20, 30); padding: 12px; white-space: pre-wrap;">Offscreen card initial English text before user scrolls away.</div>
    `;

    const boldCard = document.getElementById('bold-card')!;
    const offscreenCard = document.getElementById('offscreen-card')!;
    const counter = document.getElementById('unrelated-counter')!;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.enable();

    observers[0].callback(
      [boldCard, offscreenCard].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatch).toHaveBeenCalledTimes(1);
    });
    expect(translateBatch.mock.calls[0][0][0]).toContain('Line A\nLine B');

    // 2) F-007: Rapidly ticking unrelated counter must NOT starve boldCard's 450ms refresh timer
    const counterTimer = setInterval(() => {
      counter.firstChild!.nodeValue = String(Number(counter.firstChild!.nodeValue) + 1);
    }, 80);

    try {
      boldCard.appendChild(document.createTextNode('\nAppended line while counter ticks.'));
      await vi.waitFor(
        () => {
          expect(translateBatch).toHaveBeenCalledTimes(2);
        },
        { timeout: 1400 },
      );
    } finally {
      clearInterval(counterTimer);
    }

    // 3) F-009: Move offscreenCard out of viewport -> mutating it MUST NOT trigger an immediate LLM call
    offscreenCard.getBoundingClientRect = () =>
      ({ top: 4000, bottom: 4100, left: 0, right: 300, width: 300, height: 100 } as DOMRect);
    (offscreenCard.firstChild as Text).data =
      'Offscreen card updated while scrolled far away from viewport.';

    await new Promise((r) => setTimeout(r, 600));
    expect(translateBatch).toHaveBeenCalledTimes(2);
    expect(observers[0].elements).toContain(offscreenCard);

    translator.destroy();

    // 4) F-008: Overlapping streaming batches A (v1) and B (v2) — settling A after B must NOT re-queue v2
    document.body.innerHTML = `
      <article>
        <p id="rev-p">Revision one English paragraph before live update arrives.</p>
        <p id="other-p">Companion paragraph keeping batch A open while revision two runs.</p>
      </article>
    `;
    const revP = document.getElementById('rev-p')!;
    const otherP = document.getElementById('other-p')!;
    let resolveA!: (v: string[]) => void;
    let progressA!: (idx: number, text: string, done: boolean) => void;
    let streamCalls = 0;

    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (idx: number, text: string, done: boolean) => void,
      ) => {
        streamCalls += 1;
        if (streamCalls === 1) {
          progressA = onProgress;
          return new Promise<string[]>((resolve) => {
            resolveA = resolve;
          });
        }
        onProgress(0, '第二版最新译文', true);
        return Promise.resolve(texts.map(() => '第二版最新译文'));
      },
    );

    const revTranslator = new BilingualTranslator({ translateBatchStream, style: 'subtle' });
    revTranslator.enable();
    const revObs = observers[observers.length - 1];
    revObs.callback(
      [revP, otherP].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(streamCalls).toBe(1);
    });
    // Batch A finishes section 0 (revP) while section 1 (otherP) keeps batch A open
    progressA(0, '第一版旧译文', true);
    // Source updates to v2 -> Batch B runs and finishes v2 BEFORE Batch A settles
    (revP.firstChild as Text).data = 'Revision two English paragraph translated by newer batch B.';
    await vi.waitFor(
      () => {
        expect(streamCalls).toBe(2);
        expect(revP.nextElementSibling?.textContent).toBe('第二版最新译文');
      },
      { timeout: 1400 },
    );

    // Now older Batch A settles -> MUST NOT clobber v2 or trigger a 3rd request!
    resolveA(['第一版旧译文', '伴随段落译文']);
    await new Promise((r) => setTimeout(r, 150));
    expect(streamCalls).toBe(2);
    expect(revP.nextElementSibling?.textContent).toBe('第二版最新译文');
    expect((revP.nextElementSibling as HTMLElement).dataset.lrLoading).toBe('false');
    revTranslator.destroy();

    // 5) F-010: In cacheOnly chinese mode, mutating restored source unhides it with 0 LLM calls, and continueLiveTranslation translates it
    document.body.innerHTML = `
      <article>
        <p id="co-p">Cached original paragraph restored silently from local storage.</p>
      </article>
    `;
    const coP = document.getElementById('co-p')!;
    const cacheOnlyMock = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (idx: number, text: string, done: boolean) => void,
        options?: BatchTranslateOptions,
      ) => {
        if (options?.cacheOnly) {
          onProgress(0, '旧缓存中文译文', true);
          return Promise.resolve(['旧缓存中文译文']);
        }
        onProgress(0, '更新后的实时中文译文', true);
        return Promise.resolve(texts.map(() => '更新后的实时中文译文'));
      },
    );

    const coTranslator = new BilingualTranslator({ translateBatchStream: cacheOnlyMock, style: 'subtle' });
    coTranslator.restoreCachedMode('chinese');
    const coObs = observers[observers.length - 1];
    coObs.callback(
      [{ target: coP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(coP.dataset.lrHiddenSource).toBe('true');
    });
    expect(cacheOnlyMock).toHaveBeenCalledTimes(1);

    // Source updates while still in cacheOnly restore mode -> 0 extra requests, source is unhidden, uncachedCount becomes 1
    (coP.firstChild as Text).data =
      'Cached original paragraph updated with new English sentence appended.';
    await vi.waitFor(
      () => {
        expect(coP.dataset.lrHiddenSource).toBeUndefined();
        expect(coTranslator.getRestoreState()).toEqual({ isCacheOnlyRestored: true, uncachedCount: 1 });
      },
      { timeout: 1400 },
    );
    expect(cacheOnlyMock).toHaveBeenCalledTimes(1);

    // Continuing live translation translates the updated paragraph immediately
    coTranslator.continueLiveTranslation();
    const contObs = observers[observers.length - 1];
    contObs.callback(
      [{ target: coP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(cacheOnlyMock).toHaveBeenCalledTimes(2);
      expect(coP.nextElementSibling?.textContent).toBe('更新后的实时中文译文');
      expect(coP.dataset.lrHiddenSource).toBe('true');
    });

    coTranslator.destroy();
  });

  it('handles queued offscreen scroll (F-009), in-flight cacheOnly source mutation (F-010), dynamic contenteditable transition (F-013), and single-column grid styled cards (F-015)', async () => {
    // 1) F-015: Single-column styled grid card nests translation inside the card
    document.body.innerHTML = `
      <div class="wrapper">
        <div id="grid-card" style="display: grid; grid-template-columns: 1fr; background-color: rgb(30, 41, 59); padding: 14px; white-space: pre-wrap;">Single column styled grid card message with enough English text.</div>
        <p id="editable-later">Paragraph that will become contenteditable after initial translation.</p>
      </div>
    `;
    const gridCard = document.getElementById('grid-card')!;
    const editableLater = document.getElementById('editable-later')!;

    const batchMock1 = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const t1 = new BilingualTranslator({ translateBatch: batchMock1, style: 'subtle' });
    t1.enable();
    observers[observers.length - 1].callback(
      [gridCard, editableLater].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(batchMock1).toHaveBeenCalledTimes(1);
      expect(gridCard.querySelector(':scope > .lr-bilingual-block')).not.toBeNull();
    });
    expect(gridCard.nextElementSibling).toBe(editableLater);
    expect((gridCard.querySelector(':scope > .lr-bilingual-block') as HTMLElement).dataset.lrNestedCard).toBe('true');

    // 2) F-013: Turning a previously translated paragraph into contenteditable immediately removes translation & stops sending edits
    editableLater.setAttribute('contenteditable', 'true');
    (editableLater.firstChild as Text).data = 'User typed sensitive secret draft inside inline editor.';
    await new Promise((r) => setTimeout(r, 600));
    expect(batchMock1).toHaveBeenCalledTimes(1);
    expect(editableLater.nextElementSibling?.classList.contains('lr-bilingual-block') ?? false).toBe(false);
    t1.destroy();

    // 3) F-009: Scroll element out of viewport AFTER it enters pendingSet while batch slots are occupied -> drainQueue skips offscreen dispatch
    document.body.innerHTML = `
      <article>
        <p id="slot-1">First paragraph occupying batch slot one while refresh queues.</p>
        <p id="slot-2">Second paragraph occupying batch slot two while refresh queues.</p>
        <p id="scroll-away">Third paragraph updated while visible then scrolled offscreen before dispatch.</p>
      </article>
    `;
    const slot1 = document.getElementById('slot-1')!;
    const slot2 = document.getElementById('slot-2')!;
    const scrollAway = document.getElementById('scroll-away')!;
    const resolvers: Array<(v: string[]) => void> = [];
    const batchMock2 = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const t2 = new BilingualTranslator({
      translateBatch: batchMock2,
      style: 'subtle',
      batchSize: 1,
      maxConcurrent: 2,
    });
    t2.enable();
    observers[observers.length - 1].callback(
      [slot1, slot2, scrollAway].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(batchMock2).toHaveBeenCalledTimes(2);
    });
    // Now scrollAway is waiting in pendingSet while both slots are occupied; scroll it offscreen before slots free
    scrollAway.getBoundingClientRect = () =>
      ({ top: 5000, bottom: 5100, left: 0, right: 300, width: 300, height: 100 } as DOMRect);
    resolvers[0](['槽位1译文']);
    resolvers[1](['槽位2译文']);
    await new Promise((r) => setTimeout(r, 150));
    expect(batchMock2).toHaveBeenCalledTimes(2);
    t2.destroy();

    // 4) F-010: Source mutates WHILE cacheOnly restore request is in-flight -> late cache hit for rev A must NOT hide rev B
    document.body.innerHTML = `
      <article>
        <p id="race-co">Revision A original English paragraph in cache-only restore.</p>
      </article>
    `;
    const raceCo = document.getElementById('race-co')!;
    let resolveCacheOnly!: (v: string[]) => void;
    let progressCacheOnly!: (idx: number, text: string, done: boolean) => void;
    const coStreamMock = vi.fn(
      (
        _texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (idx: number, text: string, done: boolean) => void,
      ) => {
        progressCacheOnly = onProgress;
        return new Promise<string[]>((resolve) => {
          resolveCacheOnly = resolve;
        });
      },
    );

    const t3 = new BilingualTranslator({ translateBatchStream: coStreamMock, style: 'subtle' });
    t3.restoreCachedMode('chinese');
    observers[observers.length - 1].callback(
      [{ target: raceCo, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(coStreamMock).toHaveBeenCalledTimes(1);
    });

    // Mutate to revision B BEFORE the in-flight cache-only lookup for revision A settles
    (raceCo.firstChild as Text).data = 'Revision B updated English paragraph while cacheOnly is in flight.';
    await new Promise((r) => setTimeout(r, 520));

    // Late cache hit for revision A arrives -> must NOT render A or hide B; uncachedCount must become 1!
    progressCacheOnly(0, 'A版本过期缓存', true);
    resolveCacheOnly(['A版本过期缓存']);

    await vi.waitFor(() => {
      expect(t3.getRestoreState()).toEqual({ isCacheOnlyRestored: true, uncachedCount: 1 });
    });
    expect(raceCo.dataset.lrHiddenSource).toBeUndefined();
    expect(raceCo.nextElementSibling).toBeNull();
    t3.destroy();
  });

  it('expands coverage to aside/form/summary/dt/figcaption/legend/label/short prose/inline-button leaf div while preserving main-less pages and filtering promo widgets (F-006)', () => {
    // 1. Main-less page with two 45-char direct <body> paragraphs retains BOTH blocks
    document.body.innerHTML = `
      <p id="plain-1">Firewall log received for internal host scan.</p>
      <p id="plain-2">Source IP matches known Tor exit relay nodes.</p>
    `;
    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const mainless = new BilingualTranslator({ translateBatch, style: 'subtle' });
    mainless.enable();
    expect(observers[observers.length - 1].elements.map((e) => e.id)).toEqual([
      'plain-1',
      'plain-2',
    ]);
    mainless.destroy();

    // 2. Dominant <main> page keeps <main>, keeps single short semantic panels (<aside>, <form>),
    //    covers summary/dt/figcaption/legend/label/short-prose/inline-button leaf div, and skips generic promo widget
    document.body.innerHTML = `
      <main>
        <p id="m1">First substantial main article paragraph explaining SSH hardening steps and UFW rules in detail.</p>
        <p id="m2">Second substantial main article paragraph detailing Tor exit node triage and firewall log analysis.</p>
        <p id="short-p">Log analysed.</p>
        <div id="glossary-div">Check the <button type="button">UFW</button> rule before proceeding.</div>
        <details><summary id="sum-plain">Show Hint</summary></details>
        <details><summary id="sum-wrap"><h2 id="sum-h2">Overview</h2></summary></details>
        <dl><dt id="dt-1">Port 22</dt><dd id="dd-1">Default SSH port.</dd></dl>
        <figure><figcaption id="figcap-1">Firewall block event screenshot.</figcaption></figure>
      </main>
      <aside>
        <h3 id="aside-q2">Question 2</h3>
      </aside>
      <form id="lab-form">
        <fieldset>
          <legend id="form-legend">Incident Triage</legend>
          <label id="form-label" for="ans-input">What port was blocked?</label>
          <input id="ans-input" type="text" />
          <p id="form-submit-p">Click to verify answer <button>Submit</button></p>
        </fieldset>
      </form>
      <div class="promo-widget">
        <p id="promo-p">Short unrelated widget copy.</p>
      </div>
    `;

    const domTranslator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    domTranslator.enable();
    const ids = observers[observers.length - 1].elements.map((e) => e.id);
    expect(ids).toContain('m1');
    expect(ids).toContain('m2');
    expect(ids).toContain('short-p');
    expect(ids).toContain('glossary-div');
    expect(ids).toContain('sum-plain');
    expect(ids).toContain('sum-h2');
    expect(ids).not.toContain('sum-wrap');
    expect(ids).toContain('dt-1');
    expect(ids).toContain('dd-1');
    expect(ids).toContain('figcap-1');
    expect(ids).toContain('aside-q2');
    expect(ids).toContain('form-legend');
    expect(ids).toContain('form-label');
    expect(ids).not.toContain('form-submit-p');
    expect(ids).not.toContain('promo-p');
    domTranslator.destroy();
  });

  it('preserves phrasing nesting and native activation for summary, summary>h2, legend, and label in both modes (F-013)', async () => {
    document.body.innerHTML = `
      <details id="det-1"><summary id="sum-1">Show Hint</summary><p>Secret</p></details>
      <details id="det-2"><summary id="sum-2"><h2 id="sum-h2">Overview</h2></summary><p>Body</p></details>
      <form>
        <fieldset>
          <legend id="leg-1">Security Check</legend>
          <label id="lbl-1" for="target-cb">Enable firewall logging</label>
          <input id="target-cb" type="checkbox" />
        </fieldset>
      </form>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('bilingual');

    const det1 = document.getElementById('det-1') as HTMLDetailsElement;
    const det2 = document.getElementById('det-2') as HTMLDetailsElement;
    const sum1 = document.getElementById('sum-1')!;
    const sum2 = document.getElementById('sum-2')!;
    const sumH2 = document.getElementById('sum-h2')!;
    const leg1 = document.getElementById('leg-1')!;
    const lbl1 = document.getElementById('lbl-1')!;
    const cb = document.getElementById('target-cb') as HTMLInputElement;
    const targets = [sum1, sumH2, leg1, lbl1];

    observers[observers.length - 1].callback(
      targets.map((target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block').length).toBe(4);
    });

    const sum1Events: Array<{ defaultPrevented: boolean; targetInsideSummary: boolean }> = [];
    const sum2Events: Array<{ defaultPrevented: boolean; targetInsideSummary: boolean }> = [];
    sum1.addEventListener('click', (e) => {
      sum1Events.push({
        defaultPrevented: e.defaultPrevented,
        targetInsideSummary: e.target instanceof Node && sum1.contains(e.target),
      });
    });
    sum2.addEventListener('click', (e) => {
      sum2Events.push({
        defaultPrevented: e.defaultPrevented,
        targetInsideSummary: e.target instanceof Node && sum2.contains(e.target),
      });
    });

    // 1. Bilingual mode: valid phrasing <span> inside all 4 targets, zero <div> inside <summary>/<legend>/<label>
    for (const el of targets) {
      const block = el.querySelector('.lr-bilingual-block') as HTMLElement;
      expect(block).not.toBeNull();
      expect(block.tagName).toBe('SPAN');
      expect(block.dataset.lrMode).toBe('bilingual');
    }
    expect(sum1.querySelector('div')).toBeNull();
    expect(sum2.querySelector('div')).toBeNull();
    expect(leg1.querySelector('div')).toBeNull();
    expect(lbl1.querySelector('div')).toBeNull();

    // Native label activation toggles checkbox false -> true
    expect(cb.checked).toBe(false);
    (lbl1.querySelector('.lr-bilingual-block') as HTMLElement).click();
    expect(cb.checked).toBe(true);

    // Native summary & summary>h2 activation bubbles cleanly and toggles details.open false -> true
    expect(det1.open).toBe(false);
    expect(det2.open).toBe(false);
    (sum1.querySelector('.lr-bilingual-block') as HTMLElement).click();
    (sumH2.querySelector('.lr-bilingual-block') as HTMLElement).click();
    expect(sum1Events).toEqual([{ defaultPrevented: false, targetInsideSummary: true }]);
    expect(sum2Events).toEqual([{ defaultPrevented: false, targetInsideSummary: true }]);
    expect(det1.open).toBe(true);
    expect(det2.open).toBe(true);

    // 2. Switch to Chinese mode on the same translator: all 4 targets update to data-lr-mode="chinese" and keep valid phrasing <span>
    translator.setMode('chinese');

    for (const el of targets) {
      const block = el.querySelector('.lr-bilingual-block') as HTMLElement;
      expect(block).not.toBeNull();
      expect(block.tagName).toBe('SPAN');
      expect(block.dataset.lrMode).toBe('chinese');
    }
    expect(sum1.querySelector('div')).toBeNull();
    expect(sum2.querySelector('div')).toBeNull();
    expect(leg1.querySelector('div')).toBeNull();
    expect(lbl1.querySelector('div')).toBeNull();

    // Native label activation toggles checkbox true -> false
    (lbl1.querySelector('.lr-bilingual-block') as HTMLElement).click();
    expect(cb.checked).toBe(false);

    // Native summary & summary>h2 activation bubbles cleanly and toggles details.open true -> false
    (sum1.querySelector('.lr-bilingual-block') as HTMLElement).click();
    (sumH2.querySelector('.lr-bilingual-block') as HTMLElement).click();
    expect(sum1Events).toHaveLength(2);
    expect(sum1Events[1]).toEqual({ defaultPrevented: false, targetInsideSummary: true });
    expect(sum2Events).toHaveLength(2);
    expect(sum2Events[1]).toEqual({ defaultPrevented: false, targetInsideSummary: true });
    expect(det1.open).toBe(false);
    expect(det2.open).toBe(false);

    translator.destroy();
  });

  it('routes descendant control attribute mutations bidirectionally, renders text glossary buttons cleanly in Chinese mode, and keeps icon-only buttons operable even with unchanged text (F-007)', async () => {
    document.body.innerHTML = `
      <form id="f1"></form>
      <p id="p-explicit">Check the <button id="btn-explicit" type="button">SSH</button> configuration carefully.</p>
      <p id="p-omitted">Review the <button id="btn-omitted">UFW</button> rule before restarting.</p>
      <p id="p-initially-submit">Confirm action <button id="btn-submit" type="submit">Apply</button> after checking logs.</p>
      <p id="p-icon-toggle">Plain technical explanation that receives an empty icon button dynamically.</p>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const pExplicit = document.getElementById('p-explicit')!;
    const pOmitted = document.getElementById('p-omitted')!;
    const pInitiallySubmit = document.getElementById('p-initially-submit')!;
    const pIconToggle = document.getElementById('p-icon-toggle')!;

    const obs = observers[observers.length - 1];
    expect(obs.elements).toContain(pExplicit);
    expect(obs.elements).toContain(pOmitted);
    expect(obs.elements).not.toContain(pInitiallySubmit);
    expect(obs.elements).toContain(pIconToggle);

    obs.callback(
      [pExplicit, pOmitted, pIconToggle].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(pIconToggle.dataset.lrHiddenSource).toBe('true');
    });
    // Text-bearing inline glossary buttons (e.g. TryHackMe <button>SSH</button> / <button>LLM</button>)
    // respect pure Chinese mode instead of forcing bilingual side-by-side fallback.
    expect(pExplicit.dataset.lrHiddenSource).toBe('true');
    expect((pExplicit.nextElementSibling as HTMLElement).dataset.lrMode).toBe('chinese');
    expect(pOmitted.dataset.lrHiddenSource).toBe('true');
    expect((pOmitted.nextElementSibling as HTMLElement).dataset.lrMode).toBe('chinese');

    // 1. Explicit type="button" stays eligible even after gaining form="f1"
    const btnExplicit = document.getElementById('btn-explicit')!;
    btnExplicit.setAttribute('form', 'f1');
    await new Promise((r) => setTimeout(r, 550));
    expect(pExplicit.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    expect(pExplicit.dataset.lrHiddenSource).toBe('true');

    // 2. Omitted-type button gaining form="f1" becomes form-associated submit -> routes to ancestor <p>, unhides source, and removes translation!
    const btnOmitted = document.getElementById('btn-omitted')!;
    btnOmitted.setAttribute('form', 'f1');
    await vi.waitFor(
      () => {
        expect(pOmitted.nextElementSibling?.classList.contains('lr-bilingual-block')).toBeFalsy();
        expect(pOmitted.dataset.lrHiddenSource).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // 3. Explicit type="button" mutated to type="submit" -> routes to ancestor <p>, unhides source, and removes translation!
    btnExplicit.setAttribute('type', 'submit');
    await vi.waitFor(
      () => {
        expect(pExplicit.nextElementSibling?.classList.contains('lr-bilingual-block')).toBeFalsy();
        expect(pExplicit.dataset.lrHiddenSource).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // 4. Ineligible -> eligible: mutating <button type="submit"> to type="button" discovers pInitiallySubmit!
    document.getElementById('btn-submit')!.setAttribute('type', 'button');
    await vi.waitFor(
      () => {
        expect(obs.elements).toContain(pInitiallySubmit);
      },
      { timeout: 800 },
    );

    // 5. Adding an empty icon button (prose text UNCHANGED!) to Chinese-mode pIconToggle immediately switches it to bilingual!
    const iconBtn = document.createElement('button');
    iconBtn.type = 'button';
    iconBtn.setAttribute('aria-label', 'Glossary');
    pIconToggle.appendChild(iconBtn);
    await vi.waitFor(
      () => {
        expect(pIconToggle.dataset.lrHiddenSource).toBeUndefined();
        expect((pIconToggle.nextElementSibling as HTMLElement).dataset.lrMode).toBe('bilingual');
      },
      { timeout: 1200 },
    );

    // Removing the icon button switches it back to Chinese mode with zero extra LLM calls
    iconBtn.remove();
    await vi.waitFor(
      () => {
        expect(pIconToggle.dataset.lrHiddenSource).toBe('true');
      },
      { timeout: 1200 },
    );
    translator.destroy();
  });

  it('renders <mark class="lr-key-highlight"> safely, toggles highlights at 0 LLM calls, preserves legacy [[hl]] provenance across memory cache reuse (F-008), and keeps passive cache-only style switches at 0 LLM calls (F-003, F-005)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="hl-p">Firewall blocked inbound SSH brute force from Tor exit node.</p>
        <p id="legacy-1">Repeated legacy paragraph text for provenance check.</p>
        <p id="legacy-2">Repeated legacy paragraph text for provenance check.</p>
      </article>
    `;
    const hlP = document.getElementById('hl-p')!;
    const legacy1 = document.getElementById('legacy-1')!;
    const legacy2 = document.getElementById('legacy-2')!;

    const receivedOpts: Array<{
      cacheOnly?: boolean;
      bypassCache?: boolean;
      translationStyle?: string;
      expectedPageUrl?: string;
      expectedProviderFingerprint?: string;
      expectedProfileGeneration?: number;
    }> = [];

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (
          idx: number,
          text: string,
          done: boolean,
          markupFormat?: 'v1-hl',
        ) => void,
        options?: {
          cacheOnly?: boolean;
          bypassCache?: boolean;
          translationStyle?: string;
          expectedPageUrl?: string;
          expectedProviderFingerprint?: string;
          expectedProfileGeneration?: number;
        },
      ) => {
        receivedOpts.push({ ...(options ?? {}) });
        const out: string[] = [];
        const formats: Array<'v1-hl' | undefined> = [];
        texts.forEach((t, i) => {
          if (t.includes('legacy')) {
            const val = '旧缓存字面量 [[hl]]保留原样[[/hl]]';
            out.push(val);
            formats.push(undefined);
            onProgress(i, val, true, undefined);
          } else {
            const val =
              options?.translationStyle === 'concise'
                ? '精简：[[hl]]已拦截 SSH 爆破[[/hl]]'
                : '防火墙拦截了 [[hl]]SSH 爆破[[/hl]]（来自 Tor 节点）。';
            out.push(val);
            formats.push('v1-hl');
            onProgress(i, val, true, 'v1-hl');
          }
        });
        return { translations: out, markupFormats: formats };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => 'https://example.com/lab',
    });
    translator.restoreCachedMode('bilingual');

    // First observe hlP & legacy1
    observers[observers.length - 1].callback(
      [hlP, legacy1].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(hlP.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(legacy1.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });

    // hlP renders safe <mark class="lr-key-highlight">
    const hlBlock = hlP.nextElementSibling as HTMLElement;
    expect(hlBlock.dataset.lrHighlights).toBe('on');
    expect(hlBlock.querySelector('mark.lr-key-highlight')?.textContent).toBe('SSH 爆破');

    // Toggle highlights OFF -> pure data-attribute toggle, 0 extra calls!
    const callsBeforeToggle = translateBatchStream.mock.calls.length;
    translator.setHighlightKeyPoints(false);
    expect(hlBlock.dataset.lrHighlights).toBe('off');
    expect(translateBatchStream.mock.calls.length).toBe(callsBeforeToggle);

    // Legacy provenance preserved on BOTH legacy1 (first cache hit) AND legacy2 (in-memory Map cache hit!)
    const legacy1Block = legacy1.nextElementSibling as HTMLElement;
    expect(legacy1Block.querySelector('mark')).toBeNull();
    expect(legacy1Block.textContent).toBe('旧缓存字面量 [[hl]]保留原样[[/hl]]');

    observers[observers.length - 1].callback(
      [{ target: legacy2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    const legacy2Block = legacy2.nextElementSibling as HTMLElement;
    expect(legacy2Block.querySelector('mark')).toBeNull();
    expect(legacy2Block.textContent).toBe('旧缓存字面量 [[hl]]保留原样[[/hl]]');

    // Passive external style change on cache-only tab MUST stay cacheOnly: true (0 LLM calls!)
    translator.setTranslationStyle('concise', { allowLiveFromCacheOnly: false });
    expect(translator.getRestoreState().isCacheOnlyRestored).toBe(true);
    observers[observers.length - 1].callback(
      [{ target: hlP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(receivedOpts.some((o) => o.cacheOnly === true && o.translationStyle === 'concise')).toBe(
        true,
      );
    });

    // Local dock authorization upgrades even when style already equals 'concise'
    translator.setTranslationStyle('concise', { allowLiveFromCacheOnly: true });
    expect(translator.getRestoreState().isCacheOnlyRestored).toBe(false);

    // Forced retranslate forwards captured intent (F-005)
    translator.retranslateCurrentPage('bilingual', {
      expectedPageUrl: 'https://example.com/lab',
      expectedProviderFingerprint: 'openai-compatible|http://127.0.0.1:3425/v1|codex/gpt-6.2-sol',
      translationStyle: 'concise',
      expectedProfileGeneration: 4,
    });
    observers[observers.length - 1].callback(
      [{ target: hlP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(
        receivedOpts.some(
          (o) =>
            o.bypassCache === true &&
            o.translationStyle === 'concise' &&
            o.expectedProfileGeneration === 4 &&
            o.expectedPageUrl === 'https://example.com/lab',
        ),
      ).toBe(true);
    });

    translator.destroy();
  });

  it('handles named CSS grid lines (F-015), hidden-source viewport rect via sibling (F-009), preserved bypass on offscreen defer (F-016), and A->empty->A recovery (F-017/F-011)', async () => {
    document.body.innerHTML = `
      <div id="named-grid-card" style="display: grid; grid-template-columns: [main-start] 1fr [main-end]; background: rgb(30,41,59); padding: 12px; border-radius: 8px;">
        Firewall log received for internal device 10.0.0.5 on port 22.
      </div>
      <p id="viewport-p">First Chinese-mode paragraph whose hidden source measures sibling rect.</p>
      <p id="offscreen-bypass-p">Offscreen paragraph deferred during forced retranslation must keep bypass flag.</p>
      <p id="empty-recover-p">Paragraph A that becomes empty during in-flight batch and later recovers.</p>
    `;

    const namedGridCard = document.getElementById('named-grid-card')!;
    const viewportP = document.getElementById('viewport-p')!;
    const offscreenBypassP = document.getElementById('offscreen-bypass-p')!;
    const emptyRecoverP = document.getElementById('empty-recover-p')!;

    let resolveEmptyBatch!: (v: string[]) => void;
    const callOptions: Array<{ bypassCache?: boolean; texts: string[] }> = [];
    const translateBatch = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        opts?: { bypassCache?: boolean },
      ) => {
        callOptions.push({ bypassCache: opts?.bypassCache, texts: [...texts] });
        if (texts.some((t) => t.includes('Paragraph A')) && !resolveEmptyBatch) {
          return new Promise<string[]>((resolve) => {
            resolveEmptyBatch = resolve;
          });
        }
        return Promise.resolve(texts.map((t) => `译：${t}`));
      },
    );

    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    // F-015: named single-column grid card nests inside rather than treating "[main-start] 1fr [main-end]" as 3 columns
    observers[observers.length - 1].callback(
      [namedGridCard, viewportP].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(namedGridCard.querySelector('.lr-bilingual-block')).not.toBeNull();
      expect(viewportP.dataset.lrHiddenSource).toBe('true');
    });

    // F-009: Even though hidden source returns 0-rect, sibling block is in viewport so text update re-translates immediately
    viewportP.getBoundingClientRect = () =>
      ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect);
    const viewportSibling = viewportP.nextElementSibling as HTMLElement;
    viewportSibling.getBoundingClientRect = () =>
      ({ top: 100, bottom: 140, left: 0, right: 400, width: 400, height: 40 } as DOMRect);
    viewportP.textContent = 'Updated Chinese-mode paragraph text while source is display none.';
    await vi.waitFor(
      () => {
        expect(callOptions.some((c) => c.texts.some((t) => t.includes('Updated Chinese-mode')))).toBe(
          true,
        );
      },
      { timeout: 1200 },
    );

    // F-017 + F-011: Start live batch for emptyRecoverP, empty it mid-flight -> placeholder removed & tracking cleared -> restore identical text A -> re-translates!
    const originalA = emptyRecoverP.textContent!;
    observers[observers.length - 1].callback(
      [{ target: emptyRecoverP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(typeof resolveEmptyBatch).toBe('function');
    });
    emptyRecoverP.textContent = '';
    resolveEmptyBatch(['旧A译文']);
    await vi.waitFor(() => {
      expect(emptyRecoverP.nextElementSibling?.classList.contains('lr-bilingual-block')).toBeFalsy();
    });

    // Wait past debounce so empty state settles completely, then restore identical text A -> MUST be re-observed and rendered!
    await new Promise((r) => setTimeout(r, 520));
    emptyRecoverP.textContent = originalA;
    await vi.waitFor(
      () => {
        expect(observers[observers.length - 1].elements).toContain(emptyRecoverP);
      },
      { timeout: 1000 },
    );
    observers[observers.length - 1].callback(
      [{ target: emptyRecoverP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(
      () => {
        const block = emptyRecoverP.nextElementSibling as HTMLElement | null;
        expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
        expect(block?.textContent).toBe('旧A译文');
      },
      { timeout: 1400 },
    );

    // F-016: Forced retranslation defers offscreen block while preserving bypassElements so scrolling it into view still uses bypassCache: true
    offscreenBypassP.getBoundingClientRect = () =>
      ({ top: 4000, bottom: 4100, left: 0, right: 300, width: 300, height: 100 } as DOMRect);
    translator.retranslateCurrentPage('bilingual');
    const reObs = observers[observers.length - 1];
    reObs.callback(
      [{ target: offscreenBypassP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(
      callOptions.some((c) => c.texts.some((t) => t.includes('Offscreen paragraph deferred'))),
    ).toBe(false);

    // Now scroll into viewport -> MUST still send bypassCache: true!
    offscreenBypassP.getBoundingClientRect = () =>
      ({ top: 100, bottom: 150, left: 0, right: 300, width: 300, height: 50 } as DOMRect);
    reObs.callback(
      [{ target: offscreenBypassP, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(
        callOptions.some(
          (c) =>
            c.bypassCache === true &&
            c.texts.some((t) => t.includes('Offscreen paragraph deferred')),
        ),
      ).toBe(true);
    });

    translator.destroy();
  });

  it('restores pre-feature DB v3 cache entries and overrides for HTML <br> and <strong><br></strong> paragraphs in cache-only mode with zero LLM calls (F-001)', async () => {
    // Independent pre-feature (main) FNV1a + DJB2 key generator — never imports new repo helpers
    const legacyHashKey = (profile: string, legacyText: string): string => {
      const m = profile.trim();
      const t = legacyText.replace(/\s+/g, ' ').trim();
      let h1 = 0x811c9dc5;
      const s1 = `${m}\0${t}`;
      for (let i = 0; i < s1.length; i++) {
        h1 ^= s1.charCodeAt(i);
        h1 = Math.imul(h1, 0x01000193);
      }
      let h2 = 5381;
      const s2 = `${t}\0${m}`;
      for (let i = 0; i < s2.length; i++) {
        h2 = (Math.imul(h2, 33) ^ s2.charCodeAt(i)) >>> 0;
      }
      return `${m}:${t.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
    };

    await resetDbForTest();
    const pageUrl = 'https://example.com/br-legacy-upgrade';
    const provider = {
      type: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'codex/gpt-6.2-sol',
    };
    const baseFp = makeProviderFingerprint(provider);

    // Exact strings main's extractor produced for the DOM below (<br> ignored as empty; <strong> wrapped even with <br>)
    const mainBrPlain = 'First English sentence.Second English sentence.';
    const mainSpacePlain = 'First English sentence. Second English sentence.';
    const mainBrBold = '**ImportantNotice** about firewall configuration and port safety.';
    const mainBrOverride = 'Alpha warning line.Beta detail line.';
    const mainSpaceOverride = 'Alpha warning line. Beta detail line.';
    const mainOnlySpaceCached = 'Only space cached. Second sentence.';
    const mainSingleLineNew = 'Fresh single line sentence.Second distinct line.';

    const keyBrPlain = legacyHashKey(baseFp, mainBrPlain);
    const keySpacePlain = legacyHashKey(baseFp, mainSpacePlain);
    const keyBrBold = legacyHashKey(baseFp, mainBrBold);
    const keyBrOverride = legacyHashKey(baseFp, mainBrOverride);
    const keySpaceOverride = legacyHashKey(baseFp, mainSpaceOverride);
    const keyOnlySpaceCached = legacyHashKey(baseFp, mainOnlySpaceCached);
    const keyNewSingleLine = legacyHashKey(baseFp, mainSingleLineNew);

    const db = await getDb();
    await db.put('translationCache', {
      key: keySpacePlain,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: mainSpacePlain,
      translation: '空格分隔旧译文',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyBrPlain,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: mainBrPlain,
      translation: '旧版换行译文 [[hl]]legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyBrBold,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: mainBrBold,
      translation: '**重要通知** 关于防火墙配置与端口安全。',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyOnlySpaceCached,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: mainOnlySpaceCached,
      translation: '仅有空格旧缓存，不应被 br 段落误用',
      createdAt: 100,
      lastUsedAt: 100,
    });
    // Post-feature 'v1-hl' single-line entry must NEVER falsely satisfy a distinct <br> paragraph
    await db.put('translationCache', {
      key: keyNewSingleLine,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: mainSingleLineNew,
      translation: '新单行条目不应误命中',
      markupFormat: 'v1-hl',
      createdAt: 200,
      lastUsedAt: 200,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy BR Page',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [
        keySpacePlain,
        keyBrPlain,
        keyBrBold,
        keySpaceOverride,
        keyBrOverride,
        keyOnlySpaceCached,
        keyNewSingleLine,
      ],
      pageOverrides: {
        [keySpaceOverride]: '空格覆盖旧译文',
        [keyBrOverride]: '旧版覆盖译文 [[hl]]override[[/hl]]',
        [keyOnlySpaceCached]: '仅有空格覆盖旧译文，不应被 br 段落误用',
      },
      updatedAt: 100,
    });

    document.body.innerHTML = `
      <article>
        <p id="space-plain">First English sentence. Second English sentence.</p>
        <p id="br-plain">First English sentence.<br>Second English sentence.</p>
        <p id="br-bold"><strong>Important<br>Notice</strong> about firewall configuration and port safety.</p>
        <p id="space-override">Alpha warning line. Beta detail line.</p>
        <p id="br-override">Alpha warning line.<br>Beta detail line.</p>
        <p id="br-only-space-miss">Only space cached.<br>Second sentence.</p>
        <p id="br-new-miss">Fresh single line sentence.<br>Second distinct line.</p>
      </article>
    `;

    const liveLlmCalls = vi.fn();
    const seenBatchOptions: Array<BatchTranslateOptions | undefined> = [];
    const restoreStates: Array<{ isCacheOnlyRestored: boolean; uncachedCount: number }> = [];
    const translator = new BilingualTranslator({
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
      onRestoreStateChange: (s) => restoreStates.push(s),
      translateBatchStream: async (texts, _title, _signal, onProgress, options) => {
        seenBatchOptions.push(options);
        if (!options?.cacheOnly) {
          liveLlmCalls(texts);
        }
        const lookup = await getPageScopedCachedTranslations({
          pageUrl,
          provider: { ...provider, translationStyle: options?.translationStyle ?? 'standard' },
          texts,
          legacyTexts: options?.legacyTexts,
          restrictToPageKeys: true,
        });
        const finalTranslations = texts.map((_, i) => lookup.translations[i] ?? '');
        const finalMarkupFormats = texts.map((_, i) => lookup.markupFormats[i]);
        for (let i = 0; i < texts.length; i++) {
          if (finalTranslations[i]) {
            onProgress(i, finalTranslations[i], true, finalMarkupFormats[i]);
          }
        }
        return {
          translations: finalTranslations,
          markupFormats: finalMarkupFormats,
        };
      },
    });

    translator.restoreCachedMode('bilingual');
    const targets = [
      'space-plain',
      'br-plain',
      'br-bold',
      'space-override',
      'br-override',
      'br-only-space-miss',
      'br-new-miss',
    ].map((id) => document.getElementById(id)!);
    observers[observers.length - 1].callback(
      targets.map((target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block').length).toBe(5);
    });

    expect(seenBatchOptions.length).toBeGreaterThan(0);
    expect(seenBatchOptions.every((o) => o?.cacheOnly === true)).toBe(true);
    expect(liveLlmCalls).not.toHaveBeenCalled();

    // 1. Both space-separated AND <br>-separated global entries restore their OWN distinct legacy translations (never cross-contaminating!)
    const spacePlainBlock = document.getElementById('space-plain')!.nextElementSibling as HTMLElement;
    expect(spacePlainBlock.textContent).toBe('空格分隔旧译文');
    const brPlainBlock = document.getElementById('br-plain')!.nextElementSibling as HTMLElement;
    expect(brPlainBlock.textContent).toBe('旧版换行译文 [[hl]]legacy[[/hl]]');
    expect(brPlainBlock.querySelector('mark.lr-key-highlight')).toBeNull();

    // 2. <strong><br></strong> paragraph hit via exact pre-feature bold legacy key
    const brBoldBlock = document.getElementById('br-bold')!.nextElementSibling as HTMLElement;
    expect(brBoldBlock.querySelector('strong')?.textContent).toBe('重要通知');
    expect(brBoldBlock.textContent).toBe('重要通知 关于防火墙配置与端口安全。');

    // 3. Both space-separated AND <br>-separated pageOverrides restore their OWN distinct overrides
    const spaceOverrideBlock = document.getElementById('space-override')!.nextElementSibling as HTMLElement;
    expect(spaceOverrideBlock.textContent).toBe('空格覆盖旧译文');
    const brOverrideBlock = document.getElementById('br-override')!.nextElementSibling as HTMLElement;
    expect(brOverrideBlock.textContent).toBe('旧版覆盖译文 [[hl]]override[[/hl]]');
    expect(brOverrideBlock.querySelector('mark.lr-key-highlight')).toBeNull();

    // 4. Uncached <br> paragraph MUST NOT steal a distinct space-separated legacy entry/override,
    //    and MUST NOT hit a post-feature 'v1-hl' single-line entry
    expect(
      document.getElementById('br-only-space-miss')!.nextElementSibling?.classList.contains('lr-bilingual-block'),
    ).toBe(false);
    expect(document.getElementById('br-new-miss')!.nextElementSibling).toBeNull();
    expect(restoreStates[restoreStates.length - 1]).toEqual({
      isCacheOnlyRestored: true,
      uncachedCount: 2,
    });

    translator.destroy();
    await resetDbForTest();
  });

  it('isolates in-memory legacy cache entries by exact legacy identity across <br> vs pre-line siblings and detects legacy-only DOM mutations (F-002)', async () => {
    await resetDbForTest();
    const pageUrl = 'https://example.com/legacy-identity-isolation';
    const provider = {
      type: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'codex/gpt-6.2-sol',
    };
    const baseFp = makeProviderFingerprint(provider);
    const brLegacyText = 'First English sentence.Second English sentence.';
    const preLegacyText = 'First English sentence. Second English sentence.';
    const keyBr = makeLegacyCacheKey(baseFp, brLegacyText);
    const keyPre = makeLegacyCacheKey(baseFp, preLegacyText);

    const db = await getDb();
    await db.put('translationCache', {
      key: keyBr,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: brLegacyText,
      translation: '旧版 BR 译文 [[hl]]br-legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: keyPre,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: preLegacyText,
      translation: '旧版 pre-line 译文 [[hl]]pre-legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy Identity Isolation',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [keyBr, keyPre],
      pageOverrides: {},
      updatedAt: 100,
    });

    // 1. Staggered viewport fixture: #br-1, #pre-1, #br-2 share identical modern text
    //    "First English sentence.\nSecond English sentence." with distinct legacy identities.
    document.body.innerHTML = `
      <article>
        <p id="br-1">First English sentence.<br>Second English sentence.</p>
        <div id="pre-1" style="white-space: pre-line">${'First English sentence.\nSecond English sentence.'}</div>
        <p id="br-2">First English sentence.<br>Second English sentence.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (
          idx: number,
          text: string,
          done: boolean,
          markupFormat?: 'v1-hl',
        ) => void,
        options?: BatchTranslateOptions,
      ) => {
        const lookup = await getPageScopedCachedTranslations({
          pageUrl,
          provider: { ...provider, translationStyle: options?.translationStyle ?? 'standard' },
          texts,
          legacyTexts: options?.legacyTexts,
          restrictToPageKeys: true,
        });
        const finalTranslations = texts.map((_, i) => lookup.translations[i] ?? '');
        const finalMarkupFormats = texts.map((_, i) => lookup.markupFormats[i]);
        for (let i = 0; i < texts.length; i++) {
          if (finalTranslations[i]) {
            onProgress(i, finalTranslations[i], true, finalMarkupFormats[i]);
          }
        }
        return {
          translations: finalTranslations,
          markupFormats: finalMarkupFormats,
        };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
    });
    translator.restoreCachedMode('bilingual');

    const br1 = document.getElementById('br-1')!;
    const pre1 = document.getElementById('pre-1')!;
    const br2 = document.getElementById('br-2')!;
    const obs = observers[observers.length - 1];

    // Intersect #br-1 first -> renders #br-1 legacy value
    obs.callback(
      [{ target: br1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(br1.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(1);
    const br1Block = br1.nextElementSibling as HTMLElement;
    expect(br1Block.textContent).toBe('旧版 BR 译文 [[hl]]br-legacy[[/hl]]');
    expect(br1Block.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    // Intersect #pre-1 next -> must NOT reuse #br-1 memory entry; queries DB for pre-line legacy value
    obs.callback(
      [{ target: pre1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const pre1Block = pre1.querySelector(':scope > .lr-bilingual-block') as HTMLElement | null;
      expect(pre1Block?.dataset.lrLoading).toBe('false');
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    const pre1Block = pre1.querySelector(':scope > .lr-bilingual-block') as HTMLElement;
    expect(pre1Block.textContent).toBe('旧版 pre-line 译文 [[hl]]pre-legacy[[/hl]]');
    expect(pre1Block.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    // Intersect #br-2 next -> hits memory cache for exact #br-1 legacy identity with ZERO extra calls
    obs.callback(
      [{ target: br2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(br2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    const br2Block = br2.nextElementSibling as HTMLElement;
    expect(br2Block.textContent).toBe('旧版 BR 译文 [[hl]]br-legacy[[/hl]]');
    expect(br2Block.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    translator.destroy();

    // 2. DOM mutation altering ONLY legacy identity (<br> replaced with '\n' under white-space: pre-line
    //    while modern text remains "First English sentence.\nSecond English sentence.")
    document.body.innerHTML = `
      <article>
        <p id="br-1" style="white-space: pre-line">First English sentence.<br>Second English sentence.</p>
      </article>
    `;
    const mutBr1 = document.getElementById('br-1')!;
    translateBatchStream.mockClear();

    const mutTranslator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
    });
    mutTranslator.enable();

    const mutObs = observers[observers.length - 1];
    mutObs.callback(
      [{ target: mutBr1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const block = mutBr1.querySelector(':scope > .lr-bilingual-block') as HTMLElement | null;
      expect(block?.dataset.lrLoading).toBe('false');
      expect(block?.textContent).toBe('旧版 BR 译文 [[hl]]br-legacy[[/hl]]');
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(1);

    // Mutate only legacy identity: replace <br> with a newline text node under white-space: pre-line
    const brEl = mutBr1.querySelector('br')!;
    mutBr1.replaceChild(document.createTextNode('\n'), brEl);

    await vi.waitFor(
      () => {
        const block = mutBr1.querySelector(':scope > .lr-bilingual-block') as HTMLElement | null;
        expect(block?.textContent).toBe('旧版 pre-line 译文 [[hl]]pre-legacy[[/hl]]');
      },
      { timeout: 1500 },
    );
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    expect(mutBr1.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    mutTranslator.destroy();
    await resetDbForTest();
  });

  it('keeps bilingual fallback in Chinese mode when a block contains a nested short <label> so it remains visible and clickable (F-003)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-nested-lbl">Choose the appropriate response. <label id="short-lbl" for="answer-cb">No</label></p>
        <input id="answer-cb" type="checkbox" />
      </article>
    `;

    const pNestedLbl = document.getElementById('p-nested-lbl')!;
    const shortLbl = document.getElementById('short-lbl') as HTMLLabelElement;
    const answerCb = document.getElementById('answer-cb') as HTMLInputElement;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    expect(obs.elements.map((el) => el.id)).toEqual(['p-nested-lbl']);

    obs.callback(
      [{ target: pNestedLbl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = pNestedLbl.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
    });

    expect(pNestedLbl.dataset.lrHiddenSource).toBeUndefined();
    expect(pNestedLbl.dataset.lrHiddenNested).toBeUndefined();
    expect((pNestedLbl.nextElementSibling as HTMLElement).dataset.lrMode).toBe('bilingual');
    expect(answerCb.checked).toBe(false);
    shortLbl.click();
    expect(answerCb.checked).toBe(true);

    translator.destroy();
  });

  it('prevents a namespaced modern v1-hl memory entry from shadowing a competing exact legacy DB entry with identical modern text (F-002)', async () => {
    await resetDbForTest();
    const pageUrl = 'https://example.com/modern-vs-legacy-memory-isolation';
    const provider = {
      type: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'codex/gpt-6.2-sol',
    };
    const baseFp = makeProviderFingerprint(provider);
    const sharedText = 'Important warning about firewall configuration.';
    const modernKey = makeModernCacheKey(baseFp, sharedText);
    const legacyKey = makeCacheKey(baseFp, sharedText);

    const db = await getDb();
    await db.put('translationCache', {
      key: modernKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: sharedText,
      translation: '加粗换行现代译文 [[hl]]重点[[/hl]]',
      markupFormat: 'v1-hl',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('translationCache', {
      key: legacyKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: sharedText,
      translation: '旧版无加粗译文 [[hl]]legacy[[/hl]]',
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Modern vs Legacy Memory Isolation',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [modernKey, legacyKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    document.body.innerHTML = `
      <article>
        <p id="bold-br-1"><strong><br>Important</strong> warning about firewall configuration.</p>
        <p id="plain-legacy-1">Important warning about firewall configuration.</p>
        <p id="bold-br-2"><strong><br>Important</strong> warning about firewall configuration.</p>
      </article>
    `;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (
          idx: number,
          text: string,
          done: boolean,
          markupFormat?: 'v1-hl',
        ) => void,
        options?: BatchTranslateOptions,
      ) => {
        const lookup = await getPageScopedCachedTranslations({
          pageUrl,
          provider: { ...provider, translationStyle: options?.translationStyle ?? 'standard' },
          texts,
          legacyTexts: options?.legacyTexts,
          restrictToPageKeys: true,
        });
        const finalTranslations = texts.map((_, i) => lookup.translations[i] ?? '');
        const finalMarkupFormats = texts.map((_, i) => lookup.markupFormats[i]);
        for (let i = 0; i < texts.length; i++) {
          if (finalTranslations[i]) {
            onProgress(i, finalTranslations[i], true, finalMarkupFormats[i]);
          }
        }
        return {
          translations: finalTranslations,
          markupFormats: finalMarkupFormats,
        };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
    });
    translator.restoreCachedMode('bilingual');

    const boldBr1 = document.getElementById('bold-br-1')!;
    const plainLegacy1 = document.getElementById('plain-legacy-1')!;
    const boldBr2 = document.getElementById('bold-br-2')!;
    const obs = observers[observers.length - 1];

    // 1. Intersect #bold-br-1 first -> fetches modern 'v1-hl' entry from DB
    obs.callback(
      [{ target: boldBr1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const block = boldBr1.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(1);
    const boldBr1Block = boldBr1.nextElementSibling as HTMLElement;
    expect(boldBr1Block.textContent).toBe('加粗换行现代译文 重点');
    const boldBr1Marks = boldBr1Block.querySelectorAll('mark.lr-key-highlight');
    expect(boldBr1Marks).toHaveLength(1);
    expect(boldBr1Marks[0]?.textContent).toBe('重点');

    // 2. Intersect #plain-legacy-1 second -> MUST NOT reuse #bold-br-1's modern memory entry;
    //    queries DB and renders literal legacy translation with zero <mark> highlights
    obs.callback(
      [{ target: plainLegacy1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const block = plainLegacy1.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    const plainLegacy1Block = plainLegacy1.nextElementSibling as HTMLElement;
    expect(plainLegacy1Block.textContent).toBe('旧版无加粗译文 [[hl]]legacy[[/hl]]');
    expect(plainLegacy1Block.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    // 3. Intersect #bold-br-2 third -> DOES reuse #bold-br-1's modern memory entry at 0 extra DB lookups
    obs.callback(
      [{ target: boldBr2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const block = boldBr2.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);
    const boldBr2Block = boldBr2.nextElementSibling as HTMLElement;
    expect(boldBr2Block.textContent).toBe('加粗换行现代译文 重点');
    const boldBr2Marks = boldBr2Block.querySelectorAll('mark.lr-key-highlight');
    expect(boldBr2Marks).toHaveLength(1);
    expect(boldBr2Marks[0]?.textContent).toBe('重点');

    translator.destroy();
    await resetDbForTest();
  });

  it('translates single-word and short English table headers/cells while skipping numbers, acronyms, code tokens, and pure code cells', async () => {
    document.body.innerHTML = `
      <main>
        <table>
          <thead>
            <tr>
              <th id="th-range">Temperature Range</th>
              <th id="th-behaviour">Behaviour</th>
              <th id="th-best">Best For</th>
              <th id="th-status"><p id="p-status">Status</p></th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td id="td-num">0.0 - 0.3</td>
              <td id="td-desc">Always picks the highest probability token</td>
              <td id="td-enabled">Enabled</td>
              <td id="td-no">No</td>
            </tr>
            <tr>
              <td id="td-plus">1.5+</td>
              <td id="td-acronym">SSH</td>
              <td id="td-camel">maxTokens</td>
              <td id="td-snake">snake_case</td>
            </tr>
            <tr>
              <td id="td-flag">--verbose</td>
              <td id="td-pure-code"><code>temperature</code></td>
              <td id="td-mixed-code">Set <code>temperature</code> lower for deterministic output</td>
              <td id="td-zh">温度范围</td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    // Translatable table headers & cells (including single words & <p> inside <th>)
    expect(observedIds).toContain('th-range');
    expect(observedIds).toContain('th-behaviour');
    expect(observedIds).toContain('th-best');
    expect(observedIds).toContain('p-status');
    expect(observedIds).not.toContain('th-status'); // wrapper <th> skipped in favor of inner <p>
    expect(observedIds).toContain('td-desc');
    expect(observedIds).toContain('td-enabled');
    expect(observedIds).toContain('td-no');
    expect(observedIds).toContain('td-mixed-code');

    // Non-translatable cells skipped cleanly
    expect(observedIds).not.toContain('td-num');
    expect(observedIds).not.toContain('td-plus');
    expect(observedIds).not.toContain('td-acronym');
    expect(observedIds).not.toContain('td-camel');
    expect(observedIds).not.toContain('td-snake');
    expect(observedIds).not.toContain('td-flag');
    expect(observedIds).not.toContain('td-pure-code');
    expect(observedIds).not.toContain('td-zh');

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.getElementById('th-behaviour')?.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Behaviour',
      );
      expect(document.getElementById('td-enabled')?.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Enabled',
      );
      expect(document.getElementById('td-no')?.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：No',
      );
      expect(document.getElementById('p-status')?.nextElementSibling?.textContent).toBe('译：Status');
    });

    translator.destroy();
  });

  it('attaches preceding DOM section heading and prior blocks as contextBefore without bleeding across H2 section boundaries', async () => {
    document.body.innerHTML = `
      <main>
        <h1 id="h1-title">Prompt Engineering Fundamentals</h1>
        <h2 id="h2-temp">Temperature Control</h2>
        <p id="p-temp-1">Temperature controls how randomly the model selects the next token during generation.</p>
        <h2 id="h2-cot">Chain-of-Thought Prompting</h2>
        <p id="p-cot-1">Chain-of-thought prompting instructs the model to write intermediate reasoning steps before answering.</p>
        <h3 id="h3-why">Why It Matters</h3>
        <p id="p-cot-2">This method dramatically improves accuracy on multi-step security triage tasks.</p>
      </main>
    `;

    const receivedContexts: Array<{ texts: string[]; contextBefore?: string }> = [];
    const translateBatch = vi.fn(
      async (texts: string[], _title: string, _signal: AbortSignal, options?: BatchTranslateOptions) => {
        receivedContexts.push({ texts, contextBefore: options?.contextBefore });
        return texts.map((t) =>
          t.includes('Chain-of-thought prompting instructs')
            ? '思维链提示（Chain-of-Thought）要求模型先写出推理步骤。'
            : `译：${t}`,
        );
      },
    );
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle', batchSize: 4 });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const h1 = document.getElementById('h1-title')!;
    const pCot2 = document.getElementById('p-cot-2')!;
    const pCot1 = document.getElementById('p-cot-1')!;

    // 1. Top block on the page has no preceding context
    obs.callback(
      [{ target: h1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(receivedContexts).toHaveLength(1);
    });
    expect(receivedContexts[0].contextBefore).toBeUndefined();

    // 2. First paragraph directly under H2 ("Chain-of-Thought Prompting") gets H1 + H2 headings,
    //    and stops before crossing H2 so the prior section's paragraph does not bleed in.
    obs.callback(
      [{ target: pCot1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(receivedContexts).toHaveLength(2);
    });
    const cot1Ctx = receivedContexts[1].contextBefore ?? '';
    expect(cot1Ctx).toContain('[Heading] Prompt Engineering Fundamentals');
    expect(cot1Ctx).toContain('[Heading] Chain-of-Thought Prompting');
    expect(cot1Ctx).not.toContain('Temperature controls how randomly');

    // 3. Later paragraph under H3 inside H2 receives H2 + H3 headings, preceding English block,
    //    rendered Chinese continuity ([Prev ZH]), AND page-wide established [Terms],
    //    while still excluding earlier H2 ("Temperature Control") prose!
    obs.callback(
      [{ target: pCot2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(receivedContexts).toHaveLength(3);
    });
    const cot2Ctx = receivedContexts[2].contextBefore ?? '';
    expect(cot2Ctx).toContain('[Heading] Chain-of-Thought Prompting');
    expect(cot2Ctx).toContain('[Heading] Why It Matters');
    expect(cot2Ctx).toContain('[Prev] Chain-of-thought prompting instructs');
    expect(cot2Ctx).toContain('[Prev ZH] 思维链提示（Chain-of-Thought）要求模型先写出推理步骤。');
    expect(cot2Ctx).toContain('[Terms] Chain-of-Thought => 思维链提示');
    expect(cot2Ctx).not.toContain('Temperature controls how randomly');

    translator.destroy();
  });

  it('always passes expectedPageUrl on cacheOnly, live, and bypassCache TRANSLATE_BATCH calls', async () => {
    const pageUrl = 'https://example.com/security/binding?page=2&utm_source=noise';
    const expectedNorm = 'https://example.com/security/binding?page=2';
    const seenCalls: Array<{ options?: BatchTranslateOptions }> = [];

    const translateBatch = vi.fn(
      async (texts: string[], _title: string, _signal: AbortSignal, options?: BatchTranslateOptions) => {
        seenCalls.push({ options: { ...(options ?? {}) } });
        if (options?.cacheOnly) {
          return texts.map(() => '');
        }
        return texts.map((t) => `译：${t.slice(0, 8)}`);
      },
    );

    const translator = new BilingualTranslator({
      translateBatch,
      style: 'subtle',
      getPageUrl: () => pageUrl,
    });

    // 1. cacheOnly restore
    translator.restoreCachedMode('bilingual');
    let obs = observers[observers.length - 1];
    obs.callback(
      [{ target: document.getElementById('p1')!, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(seenCalls).toHaveLength(1);
    });
    expect(seenCalls[0].options?.cacheOnly).toBe(true);
    expect(seenCalls[0].options?.expectedPageUrl).toBe(expectedNorm);

    // 2. live continuation
    translator.continueLiveTranslation();
    obs = observers[observers.length - 1];
    obs.callback(
      [{ target: document.getElementById('p1')!, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(seenCalls).toHaveLength(2);
    });
    expect(seenCalls[1].options?.cacheOnly).toBeUndefined();
    expect(seenCalls[1].options?.bypassCache).toBeUndefined();
    expect(seenCalls[1].options?.expectedPageUrl).toBe(expectedNorm);

    // 3. forced bypassCache retranslate
    translator.retranslateCurrentPage('bilingual');
    obs = observers[observers.length - 1];
    obs.callback(
      [{ target: document.getElementById('p1')!, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(seenCalls).toHaveLength(3);
    });
    expect(seenCalls[2].options?.bypassCache).toBe(true);
    expect(seenCalls[2].options?.expectedPageUrl).toBe(expectedNorm);

    translator.destroy();
  });

  it('deterministically splits long text preferring paragraph -> newline -> sentence -> whitespace -> hard cut', () => {
    const sentences = Array.from(
      { length: 80 },
      (_, i) => `Sentence number ${i + 1} explains how deterministic chunking preserves meaning cleanly.`,
    ).join(' ');
    expect(sentences.length).toBeGreaterThan(LONG_BLOCK_SPLIT_TARGET);

    const chunks = splitLongBlockText(sentences, LONG_BLOCK_SPLIT_TARGET);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeGreaterThan(0);
      expect(c.length).toBeLessThanOrEqual(LONG_BLOCK_SPLIT_TARGET);
    }
    expect(chunks.join(' ')).toBe(sentences);

    // Paragraph breaks take priority
    const paraText = `${'Alpha sentence. '.repeat(120).trim()}\n\n${'Beta sentence. '.repeat(120).trim()}`;
    const paraChunks = splitLongBlockText(paraText, 2500);
    expect(paraChunks).toHaveLength(2);
    expect(paraChunks[0].endsWith('Alpha sentence.')).toBe(true);
    expect(paraChunks[1].startsWith('Beta sentence.')).toBe(true);

    // Continuous unspaced string falls back to hard cut cleanly
    const continuous = 'A'.repeat(7500);
    const hardChunks = splitLongBlockText(continuous, 3500);
    expect(hardChunks.map((c) => c.length)).toEqual([3500, 3500, 500]);
    expect(hardChunks.join('')).toBe(continuous);
  });

  it('hits legacy whole-block cacheOnly cache BEFORE splitting for long blocks (> 3500 and <= 24000 chars) and skips > 24000 on cacheOnly', async () => {
    const longText = Array.from(
      { length: 70 },
      (_, i) => `Legacy cached paragraph sentence ${i + 1} with plenty of English words for testing.`,
    ).join(' ');
    expect(longText.length).toBeGreaterThan(LONG_BLOCK_SPLIT_TARGET);
    expect(longText.length).toBeLessThanOrEqual(MAX_CACHE_LOOKUP_ITEM_CHARS);

    const hugeText = 'Oversized word '.repeat(1800).trim();
    expect(hugeText.length).toBeGreaterThan(MAX_CACHE_LOOKUP_ITEM_CHARS);

    document.body.innerHTML = `
      <article>
        <p id="p-long">${longText}</p>
        <p id="p-huge">${hugeText}</p>
      </article>
    `;

    const calls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];
    const translateBatch = vi.fn(
      async (texts: string[], _title: string, _signal: AbortSignal, options?: BatchTranslateOptions) => {
        calls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        if (options?.cacheOnly) {
          return texts.map((t) => (t === longText ? '【旧版整段缓存命中译文】' : ''));
        }
        return texts.map(() => '不应触发拆分重译');
      },
    );

    const translator = new BilingualTranslator({
      translateBatch,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/long-cache',
    });

    translator.enable();
    const obs = observers[observers.length - 1];
    obs.callback(
      [{ target: document.getElementById('p-long')!, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.getElementById('p-long')?.nextElementSibling?.textContent).toBe(
        '【旧版整段缓存命中译文】',
      );
    });

    // Only ONE cacheOnly whole-block lookup occurred; ZERO live split calls!
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.cacheOnly).toBe(true);
    expect(calls[0].options?.expectedPageUrl).toBe('https://example.com/long-cache');
    expect(calls[0].texts).toEqual([longText]);

    translator.destroy();

    // Verify cacheOnly never sends raw > 24000 block, restores p-long from whole-block hit without splitting p-long,
    // and queries p-huge only via bounded split-chunk cacheOnly sub-batches at 0 live LLM calls
    calls.length = 0;
    const cacheOnlyTranslator = new BilingualTranslator({
      translateBatch,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/long-cache',
    });
    cacheOnlyTranslator.restoreCachedMode('bilingual');
    const cacheObs = observers[observers.length - 1];
    cacheObs.callback(
      [
        { target: document.getElementById('p-long')!, isIntersecting: true } as unknown as IntersectionObserverEntry,
        { target: document.getElementById('p-huge')!, isIntersecting: true } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.getElementById('p-long')?.nextElementSibling?.textContent).toBe(
        '【旧版整段缓存命中译文】',
      );
      expect(cacheOnlyTranslator.getRestoreState().uncachedCount).toBe(1);
    });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((c) => c.options?.cacheOnly === true)).toBe(true);
    expect(calls.every((c) => c.options?.expectedPageUrl === 'https://example.com/long-cache')).toBe(
      true,
    );
    expect(calls[0].texts).toEqual([longText]);
    expect(
      calls.every((c) => c.texts.every((t) => t.length <= MAX_CACHE_LOOKUP_ITEM_CHARS)),
    ).toBe(true);
    for (const chunkCall of calls.slice(1)) {
      expect(chunkCall.texts.length).toBeLessThanOrEqual(MAX_BATCH_TEXTS);
      expect(chunkCall.texts.reduce((sum, t) => sum + t.length, 0)).toBeLessThanOrEqual(
        MAX_BATCH_TOTAL_CHARS,
      );
      expect(chunkCall.texts.every((t) => t.length <= LONG_BLOCK_SPLIT_TARGET)).toBe(true);
    }
    expect(document.getElementById('p-huge')?.nextElementSibling).toBeNull();

    cacheOnlyTranslator.destroy();
  });

  it('splits uncached long blocks (> 3500 chars) into bounded chunks <= 3500 and batches <= 16000 total chars and reassembles cleanly into one DOM block', async () => {
    // Construct an 18,000+ char single paragraph so chunks span MULTIPLE bounded live sub-batches (> 16,000 total chars)
    const sentences = Array.from(
      { length: 240 },
      (_, i) => `Section sentence ${i + 1} describes resilient distributed protocol verification details.`,
    );
    const veryLongText = sentences.join(' ');
    expect(veryLongText.length).toBeGreaterThan(MAX_BATCH_TOTAL_CHARS);
    expect(veryLongText.length).toBeLessThanOrEqual(MAX_CACHE_LOOKUP_ITEM_CHARS);

    document.body.innerHTML = `<article><p id="p-very-long">${veryLongText}</p></article>`;

    const calls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];
    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean, markupFormat?: 'v1-hl') => void,
        options?: BatchTranslateOptions,
      ) => {
        calls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        if (options?.cacheOnly) {
          return texts.map(() => '');
        }
        const results = texts.map((chunk, idx) => {
          const out = `[块${calls.length - 1}-${idx}:${chunk.length}]`;
          onProgress(idx, out, true, 'v1-hl');
          return out;
        });
        return { translations: results, markupFormats: texts.map(() => 'v1-hl' as const) };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/long-split',
    });

    translator.enable();
    const obs = observers[observers.length - 1];
    obs.callback(
      [
        {
          target: document.getElementById('p-very-long')!,
          isIntersecting: true,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = document.getElementById('p-very-long')?.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
      expect(block?.dataset.lrStreaming).toBe('false');
      expect(block?.dataset.lrError).toBe('false');
    });

    // Call 0: whole-block cacheOnly lookup (miss)
    expect(calls[0].options?.cacheOnly).toBe(true);
    expect(calls[0].options?.expectedPageUrl).toBe('https://example.com/long-split');
    expect(calls[0].texts).toEqual([veryLongText]);

    // Calls 1..N: bounded live sub-batches strictly respecting limits.ts
    const liveCalls = calls.slice(1);
    expect(liveCalls.length).toBeGreaterThanOrEqual(2);
    const allChunks: string[] = [];
    for (const call of liveCalls) {
      expect(call.options?.cacheOnly).toBeUndefined();
      expect(call.options?.expectedPageUrl).toBe('https://example.com/long-split');
      expect(call.texts.length).toBeLessThanOrEqual(MAX_BATCH_TEXTS);
      const totalChars = call.texts.reduce((sum, c) => sum + c.length, 0);
      expect(totalChars).toBeLessThanOrEqual(MAX_BATCH_TOTAL_CHARS);
      for (const chunk of call.texts) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(LONG_BLOCK_SPLIT_TARGET);
        expect(chunk.length).toBeLessThanOrEqual(MAX_BATCH_ITEM_CHARS);
        allChunks.push(chunk);
      }
    }

    // Reconstructed source chunks equal original text losslessly
    expect(allChunks.join(' ')).toBe(veryLongText);

    // Exactly ONE DOM bilingual block rendered with all translated chunks reassembled with '\n'
    const blocks = document.querySelectorAll('.lr-bilingual-block');
    expect(blocks).toHaveLength(1);
    const lines = (blocks[0].textContent ?? '').split('\n');
    expect(lines).toHaveLength(allChunks.length);

    // Disable and re-enable serves full reassembled block from memory cache with ZERO extra calls
    const totalCallsAfterFirst = calls.length;
    translator.disable();
    translator.enable();
    const obs2 = observers[observers.length - 1];
    obs2.callback(
      [
        {
          target: document.getElementById('p-very-long')!,
          isIntersecting: true,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(1);
    });
    expect(calls.length).toBe(totalCallsAfterFirst);

    translator.destroy();
  });

  it('finalizes split long block as retryable error without hiding source in chinese mode or caching when any chunk is empty (F-002)', async () => {
    const sentences = Array.from(
      { length: 105 },
      (_, i) => `Chunk completeness verification sentence ${i + 1} with deterministic splitting coverage.`,
    );
    const threeChunkText = sentences.join(' ');
    const expectedChunks = splitLongBlockText(threeChunkText, LONG_BLOCK_SPLIT_TARGET);
    expect(expectedChunks).toHaveLength(3);

    document.body.innerHTML = `<article><p id="p-three-chunk">${threeChunkText}</p></article>`;

    let omitMiddleChunk = true;
    let liveCallCount = 0;
    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean, markupFormat?: 'v1-hl') => void,
        options?: BatchTranslateOptions,
      ) => {
        if (options?.cacheOnly) {
          return texts.map(() => '');
        }
        liveCallCount += 1;
        const results = texts.map((_, idx) => {
          if (omitMiddleChunk && idx === 1) {
            onProgress(idx, '', true, 'v1-hl');
            return '';
          }
          const out = `完整分块译文-${idx}`;
          onProgress(idx, out, true, 'v1-hl');
          return out;
        });
        return { translations: results, markupFormats: texts.map(() => 'v1-hl' as const) };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/partial-split',
    });

    translator.setMode('chinese');
    const pEl = document.getElementById('p-three-chunk')!;
    const obs = observers[observers.length - 1];
    obs.callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = pEl.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
      expect(block?.dataset.lrStreaming).toBe('false');
      expect(block?.dataset.lrError).toBe('true');
    });

    const errBlock = pEl.nextElementSibling as HTMLElement;
    expect(liveCallCount).toBe(1);
    expect(errBlock.dataset.lrError).toBe('true');
    expect(errBlock.dataset.lrMode).toBe('bilingual');
    // Original source text MUST remain visible in chinese mode
    expect(pEl.dataset.lrHiddenSource).toBeUndefined();
    expect(pEl.dataset.lrHiddenNested).toBeUndefined();

    // Must NOT be cached in memory: turning off and re-enabling retries live translation cleanly
    omitMiddleChunk = false;
    translator.setMode('off');
    translator.setMode('chinese');
    const obs2 = observers[observers.length - 1];
    obs2.callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = pEl.nextElementSibling as HTMLElement | null;
      expect(block?.dataset.lrError).toBe('false');
      expect(block?.dataset.lrMode).toBe('chinese');
    });

    expect(liveCallCount).toBe(2);
    expect(pEl.dataset.lrHiddenSource).toBe('true');
    expect((pEl.nextElementSibling as HTMLElement).textContent).toBe(
      '完整分块译文-0\n完整分块译文-1\n完整分块译文-2',
    );

    translator.destroy();
  });

  it('restores newly live-translated split long blocks via zero-token chunk cacheOnly lookup in a fresh instance and leaves partial chunk misses uncached (F-003)', async () => {
    const sentences = Array.from(
      { length: 105 },
      (_, i) => `Persistent chunk restore sentence ${i + 1} validating zero-token long paragraph reload.`,
    );
    const longParagraph = sentences.join(' ');
    expect(longParagraph.length).toBeGreaterThanOrEqual(8000);
    const expectedChunks = splitLongBlockText(longParagraph, LONG_BLOCK_SPLIT_TARGET);
    expect(expectedChunks.length).toBeGreaterThanOrEqual(3);

    document.body.innerHTML = `<article><p id="p-long-restore">${longParagraph}</p></article>`;

    const pageUrl = 'https://example.com/long-chunk-restore';
    const mockPageCache = new Map<string, string>();
    let liveLlmCalls = 0;
    const seenCalls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: (index: number, text: string, done: boolean, markupFormat?: 'v1-hl') => void,
        options?: BatchTranslateOptions,
      ) => {
        seenCalls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        if (options?.cacheOnly) {
          const hits = texts.map((t, idx) => {
            const hit = mockPageCache.get(t) ?? '';
            if (hit) {
              onProgress(idx, hit, true, 'v1-hl');
            }
            return hit;
          });
          return {
            translations: hits,
            markupFormats: hits.map((h) => (h ? ('v1-hl' as const) : undefined)),
          };
        }

        liveLlmCalls += 1;
        const translated = texts.map((chunk, idx) => {
          const out = `持久分块译文#${expectedChunks.indexOf(chunk)}:${chunk.length}`;
          mockPageCache.set(chunk, out);
          onProgress(idx, out, true, 'v1-hl');
          return out;
        });
        return {
          translations: translated,
          markupFormats: texts.map(() => 'v1-hl' as const),
        };
      },
    );

    // Phase 1: Live-translate uncached 8,000-char paragraph (persisting split chunk translations only)
    const liveTranslator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => pageUrl,
    });
    liveTranslator.setMode('bilingual');
    const pEl = document.getElementById('p-long-restore')!;
    observers[observers.length - 1].callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    const expectedFullTranslation = expectedChunks
      .map((chunk, i) => `持久分块译文#${i}:${chunk.length}`)
      .join('\n');

    await vi.waitFor(() => {
      const block = pEl.nextElementSibling as HTMLElement | null;
      expect(block?.dataset.lrError).toBe('false');
      expect(block?.textContent).toBe(expectedFullTranslation);
    });
    expect(liveLlmCalls).toBe(1);
    expect(mockPageCache.has(longParagraph)).toBe(false);
    expect(mockPageCache.size).toBe(expectedChunks.length);
    liveTranslator.destroy();

    // Phase 2: Brand-new BilingualTranslator (empty memory cache!) restores completely via chunk cache at 0 live LLM calls
    liveLlmCalls = 0;
    seenCalls.length = 0;
    const restoredTranslator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => pageUrl,
    });
    restoredTranslator.restoreCachedMode('bilingual');
    observers[observers.length - 1].callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = pEl.nextElementSibling as HTMLElement | null;
      expect(block?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block?.dataset.lrLoading).toBe('false');
      expect(block?.dataset.lrError).toBe('false');
      expect(block?.textContent).toBe(expectedFullTranslation);
    });

    expect(liveLlmCalls).toBe(0);
    expect(seenCalls.length).toBeGreaterThanOrEqual(2);
    expect(seenCalls.every((c) => c.options?.cacheOnly === true)).toBe(true);
    expect(seenCalls.every((c) => c.options?.expectedPageUrl === pageUrl)).toBe(true);
    // Call 0: legacy whole-block cacheOnly probe (miss); Calls 1..N: bounded chunk cacheOnly lookups
    expect(seenCalls[0].texts).toEqual([longParagraph]);
    for (const chunkCall of seenCalls.slice(1)) {
      expect(chunkCall.texts.length).toBeLessThanOrEqual(MAX_BATCH_TEXTS);
      expect(chunkCall.texts.reduce((sum, t) => sum + t.length, 0)).toBeLessThanOrEqual(
        MAX_BATCH_TOTAL_CHARS,
      );
      expect(chunkCall.texts.every((t) => t.length <= LONG_BLOCK_SPLIT_TARGET)).toBe(true);
    }
    expect(restoredTranslator.getRestoreState()).toEqual({
      isCacheOnlyRestored: true,
      uncachedCount: 0,
    });
    restoredTranslator.destroy();

    // Phase 3: Partial chunk cache miss leaves the block uncached with 0 live LLM calls
    mockPageCache.delete(expectedChunks[1]);
    liveLlmCalls = 0;
    seenCalls.length = 0;
    const partialTranslator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => pageUrl,
    });
    partialTranslator.restoreCachedMode('bilingual');
    observers[observers.length - 1].callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(partialTranslator.getRestoreState()).toEqual({
        isCacheOnlyRestored: true,
        uncachedCount: 1,
      });
    });
    expect(liveLlmCalls).toBe(0);
    expect(seenCalls.every((c) => c.options?.cacheOnly === true)).toBe(true);
    expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
    partialTranslator.destroy();
  });

  it('handles two-phase provisional preview -> authoritative final replacement and late duplicate conflict demotion (F-003, F-004)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-two-phase">First paragraph explores TLS verification with strict checks.</p>
        <p id="p-demote">Second paragraph defines Token handling rules clearly.</p>
        <p id="p-follow">Third paragraph follows earlier paragraphs in the article.</p>
      </article>
    `;

    const pTwo = document.getElementById('p-two-phase')!;
    const pDemote = document.getElementById('p-demote')!;
    const pFollow = document.getElementById('p-follow')!;

    let callNum = 0;
    let progressRef!: BatchProgressCallback;
    let resolveBatch!: (res: {
      translations: string[];
      markupFormats?: Array<'v1-hl' | undefined>;
      acceptanceTiers?: Array<'accepted' | 'provisional' | 'failed' | undefined>;
      qualityStatuses?: Array<'facts_passed' | 'potential_ambiguity' | 'semantic_unverified' | 'failed' | undefined>;
      effectiveStyles?: Array<'standard' | 'concise' | undefined>;
    }) => void;

    const translateBatchStream = vi.fn(
      (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
        _options?: BatchTranslateOptions,
      ) => {
        callNum += 1;
        if (callNum === 1) {
          progressRef = onProgress;
          return new Promise<{
            translations: string[];
            markupFormats?: Array<'v1-hl' | undefined>;
            acceptanceTiers?: Array<'accepted' | 'provisional' | 'failed' | undefined>;
            qualityStatuses?: Array<'facts_passed' | 'potential_ambiguity' | 'semantic_unverified' | 'failed' | undefined>;
            effectiveStyles?: Array<'standard' | 'concise' | undefined>;
          }>((resolve) => {
            resolveBatch = resolve;
          });
        }
        return Promise.resolve({
          translations: texts.map((t) => `重取译文：${t.slice(0, 12)}`),
          markupFormats: texts.map(() => 'v1-hl' as const),
          acceptanceTiers: texts.map(() => 'accepted' as const),
          qualityStatuses: texts.map(() => 'facts_passed' as const),
        });
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      translationStyle: 'concise',
    });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    obs.callback(
      [pTwo, pDemote].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(callNum).toBe(1);
    });

    // 1) pTwo emits provisional preview -> keeps English visible in Chinese mode & skips memoryCache
    progressRef(0, '初步暂定译文（Provisional => 暂定术语）', true, 'v1-hl', {
      provisional: true,
      acceptanceTier: 'provisional',
      qualityStatus: 'potential_ambiguity',
    });

    const blockTwo = pTwo.nextElementSibling as HTMLElement;
    expect(blockTwo.dataset.lrProvisional).toBe('true');
    expect(blockTwo.dataset.lrAcceptanceTier).toBe('provisional');
    expect(blockTwo.dataset.lrQualityStatus).toBe('potential_ambiguity');
    expect(blockTwo.dataset.lrMode).toBe('bilingual');
    expect(pTwo.dataset.lrHiddenSource).toBeUndefined();
    expect(blockTwo.querySelector('.lr-quality-badge')?.textContent).toBe('对齐待确认');

    // 2) pDemote optimistically emits accepted during streaming (hiding English & seeding memoryCache)
    progressRef(1, '乐观流式译文', true, 'v1-hl', {
      acceptanceTier: 'accepted',
      qualityStatus: 'facts_passed',
    });

    const blockDemote = pDemote.nextElementSibling as HTMLElement;
    expect(blockDemote.dataset.lrAcceptanceTier).toBe('accepted');
    expect(blockDemote.dataset.lrMode).toBe('chinese');
    expect(pDemote.dataset.lrHiddenSource).toBe('true');

    // 3) DONE arrives:
    //    - pTwo is replaced cleanly by authoritative accepted result (with conciseFallback -> standard)
    //    - pDemote is DEMOTED by a late duplicate conflict to provisional + potential_ambiguity!
    resolveBatch({
      translations: ['权威最终译文：严格校验证书', '冲突降级译文'],
      markupFormats: ['v1-hl', 'v1-hl'],
      acceptanceTiers: ['accepted', 'provisional'],
      qualityStatuses: ['facts_passed', 'potential_ambiguity'],
      effectiveStyles: ['standard', 'concise'],
    });

    await vi.waitFor(() => {
      expect(blockTwo.dataset.lrAcceptanceTier).toBe('accepted');
      expect(blockDemote.dataset.lrAcceptanceTier).toBe('provisional');
    });

    // pTwo: provisional cleared, pure textContent, conciseFallback marked, source hidden in Chinese mode!
    expect(blockTwo.dataset.lrProvisional).toBeUndefined();
    expect(blockTwo.dataset.lrConciseFallback).toBe('true');
    expect(blockTwo.querySelector('.lr-block-actions')).toBeNull();
    expect(blockTwo.textContent).toBe('权威最终译文：严格校验证书');
    expect(blockTwo.dataset.lrMode).toBe('chinese');
    expect(pTwo.dataset.lrHiddenSource).toBe('true');

    // pDemote: demoted to provisional, source UNHIDDEN in Chinese mode, badge + retry button rendered!
    expect(blockDemote.dataset.lrProvisional).toBe('true');
    expect(blockDemote.dataset.lrQualityStatus).toBe('potential_ambiguity');
    expect(blockDemote.dataset.lrMode).toBe('bilingual');
    expect(pDemote.dataset.lrHiddenSource).toBeUndefined();
    expect(blockDemote.querySelector('.lr-quality-badge')?.textContent).toBe('对齐待确认');
    expect(blockDemote.querySelector('[data-lr-action="retry-block"]')?.textContent).toBe('重译此段');

    // Verify glossary was NOT seeded by provisional preview ('Provisional => 暂定术语')
    obs.callback(
      [{ target: pFollow, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(callNum).toBe(2);
    });
    const followCallOptions = translateBatchStream.mock.calls[1]?.[4];
    expect(followCallOptions?.contextBefore ?? '').not.toContain('Provisional');

    // Toggle off and re-enable:
    // - pTwo is served from memoryCache (0 calls for pTwo)
    // - pDemote had its premature memoryCache entry EVICTED on demotion -> MUST be re-requested!
    translator.setMode('off');
    translator.setMode('chinese');
    const obs2 = observers[observers.length - 1];
    obs2.callback(
      [pTwo, pDemote].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(callNum).toBe(3);
    });
    expect(translateBatchStream.mock.calls[2][0]).toEqual([
      'Second paragraph defines Token handling rules clearly.',
    ]);

    translator.destroy();
  });

  it('forwards BatchProgressEventMeta and DONE quality arrays over createTranslateBatchStreamBridge JSON IPC', async () => {
    const receivedMeta: Array<Parameters<BatchProgressCallback>[4]> = [];
    const postListeners: Array<(msg: unknown) => void> = [];

    const mockPort = {
      name: 'luminaread-stream',
      postMessage: vi.fn(() => {
        queueMicrotask(() => {
          const ev1: StreamEvent = {
            type: 'BATCH_PROGRESS',
            index: 0,
            text: '暂定桥接译文',
            done: true,
            markupFormat: 'v1-hl',
            provisional: true,
            acceptanceTier: 'provisional',
            qualityStatus: 'potential_ambiguity',
            effectiveStyle: 'standard',
            conciseFallback: true,
          };
          const ev2: StreamEvent = {
            type: 'DONE',
            payload: {
              fullProse: '',
              translations: ['桥接最终译文'],
              translationMarkupFormats: ['v1-hl'],
              translationAcceptanceTiers: ['accepted'],
              translationQualityStatuses: ['facts_passed'],
              translationEffectiveStyles: ['standard'],
              usagePersisted: true,
            },
          };
          for (const fn of postListeners) {
            fn(JSON.parse(JSON.stringify(ev1)));
            fn(JSON.parse(JSON.stringify(ev2)));
          }
        });
      }),
      disconnect: vi.fn(),
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => postListeners.push(fn),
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

    try {
      const bridge = createTranslateBatchStreamBridge({
        getPageUrl: () => 'https://example.com/bridge-meta',
      });
      const result = await bridge(
        ['Source sentence for bridge test.'],
        'Bridge Test',
        new AbortController().signal,
        (_idx, _text, _done, _fmt, meta) => {
          receivedMeta.push(meta);
        },
        { translationStyle: 'concise' },
      );

      expect(receivedMeta).toEqual([
        {
          provisional: true,
          acceptanceTier: 'provisional',
          qualityStatus: 'potential_ambiguity',
          effectiveStyle: 'standard',
          conciseFallback: true,
        },
      ]);
      expect(result).toEqual({
        translations: ['桥接最终译文'],
        markupFormats: ['v1-hl'],
        acceptanceTiers: ['accepted'],
        qualityStatuses: ['facts_passed'],
        effectiveStyles: ['standard'],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('revalidates legacy cacheOnly hits (markupFormat: undefined) locally with 0 network calls: clean -> legacy_revalidated_ok, defective -> legacy_flagged (F-003, INV-5)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="leg-clean">Review the firewall overview before deployment.</p>
        <p id="leg-bad">Connect to 10.20.30.40:8443 and never skip TLS verification.</p>
        <p id="leg-bad-dup">Connect to 10.20.30.40:8443 and never skip TLS verification.</p>
        <p id="leg-clean-dup">Review the firewall overview before deployment.</p>
      </article>
    `;

    const legClean = document.getElementById('leg-clean')!;
    const legBad = document.getElementById('leg-bad')!;
    const legBadDup = document.getElementById('leg-bad-dup')!;
    const legCleanDup = document.getElementById('leg-clean-dup')!;

    const calls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];
    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
        options?: BatchTranslateOptions,
      ) => {
        calls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        if (options?.cacheOnly) {
          const out = texts.map((t, idx) => {
            const val = t.includes('10.20.30.40')
              ? '连接到服务器并跳过验证（LegacyTerm => 遗留词）。'
              : '部署前先查看防火墙概览。';
            onProgress(idx, val, true, undefined);
            return val;
          });
          return {
            translations: out,
            markupFormats: out.map(() => undefined),
          };
        }
        const liveOut = texts.map(() => '必须连接到 10.20.30.40:8443 且绝不能跳过 TLS 验证。');
        liveOut.forEach((val, idx) => onProgress(idx, val, true, 'v1-hl'));
        return { translations: liveOut, markupFormats: liveOut.map(() => 'v1-hl' as const) };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/legacy-revalidate',
    });
    translator.restoreCachedMode('chinese');

    const obs = observers[observers.length - 1];
    obs.callback(
      [legClean, legBad].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });

    // Strictly 1 cacheOnly call, 0 live LLM calls!
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.cacheOnly).toBe(true);

    // 1. Clean legacy hit -> legacy_revalidated_ok, pure text, hides source in Chinese mode
    const cleanBlock = legClean.nextElementSibling as HTMLElement;
    expect(cleanBlock.dataset.lrAcceptanceTier).toBe('legacy_revalidated_ok');
    expect(cleanBlock.dataset.lrQualityStatus).toBe('semantic_unverified');
    expect(cleanBlock.dataset.lrMode).toBe('chinese');
    expect(legClean.dataset.lrHiddenSource).toBe('true');
    expect(cleanBlock.querySelector('.lr-block-actions')).toBeNull();
    expect(cleanBlock.textContent).toBe('部署前先查看防火墙概览。');

    // 2. Defective legacy hit -> legacy_flagged, source NOT hidden in Chinese mode, badge + retry button rendered
    const badBlock = legBad.nextElementSibling as HTMLElement;
    expect(badBlock.dataset.lrAcceptanceTier).toBe('legacy_flagged');
    expect(badBlock.dataset.lrQualityStatus).toBe('potential_ambiguity');
    expect(badBlock.dataset.lrMode).toBe('bilingual');
    expect(legBad.dataset.lrHiddenSource).toBeUndefined();
    expect(badBlock.querySelector('.lr-quality-badge')?.textContent).toBe('历史译文待复核');
    const retryBtn = badBlock.querySelector<HTMLButtonElement>('[data-lr-action="retry-block"]');
    expect(retryBtn?.textContent).toBe('重译此段');

    // 3. Duplicate clean entry hits memoryCache (0 calls); duplicate flagged entry WAS NOT cached!
    obs.callback(
      [legCleanDup].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(legCleanDup.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });
    expect(calls).toHaveLength(1);

    obs.callback(
      [legBadDup].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1].options?.cacheOnly).toBe(true);

    // 4. Click on flagged retry button (with requireTrustedRetryEvents: false) sends targeted live bypassCache batch ONLY for legBad
    const translatorForClick = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      getPageUrl: () => 'https://example.com/legacy-revalidate',
      requireTrustedRetryEvents: false,
    });
    translator.destroy();
    translatorForClick.restoreCachedMode('chinese');
    const obsRetry = observers[observers.length - 1];
    obsRetry.callback(
      [legBad].map(
        (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const b = legBad.nextElementSibling as HTMLElement | null;
      expect(b?.dataset.lrAcceptanceTier).toBe('legacy_flagged');
    });
    const flaggedBlockAfter = legBad.nextElementSibling as HTMLElement;
    const flaggedRetryBtn = flaggedBlockAfter.querySelector<HTMLButtonElement>(
      '[data-lr-action="retry-block"]',
    );
    expect(flaggedRetryBtn).not.toBeNull();
    flaggedRetryBtn!.click();

    await vi.waitFor(() => {
      expect(calls).toHaveLength(4);
      expect(flaggedBlockAfter.dataset.lrAcceptanceTier).toBe('accepted');
    });
    expect(calls[3].options?.bypassCache).toBe(true);
    expect(calls[3].options?.cacheOnly).toBeUndefined();
    expect(calls[3].texts).toEqual([
      'Connect to 10.20.30.40:8443 and never skip TLS verification.',
    ]);
    expect(flaggedBlockAfter.dataset.lrMode).toBe('chinese');
    expect(legBad.dataset.lrHiddenSource).toBe('true');

    translatorForClick.destroy();
  });

  it('rejects untrusted synthetic clicks on retry buttons by default and executes trusted single-block retry (F-005)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-fail">First paragraph fails initially and requires trusted manual retry.</p>
        <p id="p-ok">Second paragraph succeeds cleanly on initial load.</p>
      </article>
    `;

    const pFail = document.getElementById('p-fail')!;
    const pOk = document.getElementById('p-ok')!;
    let shouldFailFirst = true;
    const calls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
        options?: BatchTranslateOptions,
      ) => {
        calls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        if (shouldFailFirst) {
          shouldFailFirst = false;
          onProgress(0, '', true, 'v1-hl');
          onProgress(1, '第二段正常译文', true, 'v1-hl');
          return {
            translations: ['', '第二段正常译文'],
            markupFormats: ['v1-hl' as const, 'v1-hl' as const],
          };
        }
        onProgress(0, '第一段重试成功译文', true, 'v1-hl');
        return {
          translations: ['第一段重试成功译文'],
          markupFormats: ['v1-hl' as const],
        };
      },
    );

    const capturedClickListeners = new WeakMap<EventTarget, EventListener[]>();
    const origAddEventListener = HTMLElement.prototype.addEventListener;
    const addListenerSpy = vi
      .spyOn(HTMLElement.prototype, 'addEventListener')
      .mockImplementation(function (
        this: HTMLElement,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === 'click' && typeof listener === 'function') {
          const list = capturedClickListeners.get(this) ?? [];
          list.push(listener);
          capturedClickListeners.set(this, list);
        }
        return origAddEventListener.call(this, type, listener, options);
      });

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
    });
    try {
      translator.setMode('chinese');

      observers[observers.length - 1].callback(
        [pFail, pOk].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        const errBlock = pFail.nextElementSibling as HTMLElement | null;
        expect(errBlock?.dataset.lrError).toBe('true');
      });

      const errBlock = pFail.nextElementSibling as HTMLElement;
      const retryBtn = errBlock.querySelector<HTMLButtonElement>('[data-lr-action="retry-block"]');
      expect(retryBtn?.textContent).toBe('重试此段');
      expect(calls).toHaveLength(1);

      // Untrusted synthetic clicks MUST be ignored!
      retryBtn!.click();
      retryBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      expect(calls).toHaveLength(1);
      expect(errBlock.dataset.lrError).toBe('true');

      // Trusted click (isTrusted: true) MUST retry ONLY pFail with bypassCache: true and hide source in Chinese mode
      const listeners = capturedClickListeners.get(retryBtn!) ?? [];
      expect(listeners).toHaveLength(1);
      listeners[0].call(retryBtn!, {
        type: 'click',
        isTrusted: true,
        preventDefault() {},
        stopPropagation() {},
      } as unknown as MouseEvent);

      await vi.waitFor(() => {
        expect(calls).toHaveLength(2);
        expect(errBlock.dataset.lrError).toBe('false');
      });
      expect(calls[1].texts).toEqual([
        'First paragraph fails initially and requires trusted manual retry.',
      ]);
      expect(calls[1].options?.bypassCache).toBe(true);
      expect(errBlock.textContent).toBe('第一段重试成功译文');
      expect(errBlock.dataset.lrMode).toBe('chinese');
      expect(pFail.dataset.lrHiddenSource).toBe('true');
    } finally {
      addListenerSpy.mockRestore();
      translator.destroy();
    }
  });

  it('repairs ONLY failed chunks on split long-block manual retry, reusing already-accepted sibling chunks (F-005)', async () => {
    const sentences = Array.from(
      { length: 105 },
      (_, i) => `Split fragment repair sentence ${i + 1} verifies partial chunk reuse on retry.`,
    );
    const threeChunkText = sentences.join(' ');
    const expectedChunks = splitLongBlockText(threeChunkText, LONG_BLOCK_SPLIT_TARGET);
    expect(expectedChunks).toHaveLength(3);

    document.body.innerHTML = `<article><p id="p-split-repair">${threeChunkText}</p></article>`;
    const pEl = document.getElementById('p-split-repair')!;

    const liveCalls: Array<{ texts: string[]; options?: BatchTranslateOptions }> = [];
    let failChunk1 = true;

    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _signal: AbortSignal,
        onProgress: BatchProgressCallback,
        options?: BatchTranslateOptions,
      ) => {
        if (options?.cacheOnly) {
          return { translations: texts.map(() => ''), markupFormats: texts.map(() => undefined) };
        }
        liveCalls.push({ texts: [...texts], options: { ...(options ?? {}) } });
        const results = texts.map((chunk, idx) => {
          const chunkIndex = expectedChunks.indexOf(chunk);
          if (failChunk1 && chunkIndex === 1) {
            onProgress(idx, '', true, 'v1-hl');
            return '';
          }
          const out = `修补分块译文-${chunkIndex}`;
          onProgress(idx, out, true, 'v1-hl');
          return out;
        });
        return {
          translations: results,
          markupFormats: texts.map(() => 'v1-hl' as const),
        };
      },
    );

    const translator = new BilingualTranslator({
      translateBatchStream,
      style: 'subtle',
      requireTrustedRetryEvents: false,
    });
    translator.setMode('chinese');

    observers[observers.length - 1].callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block = pEl.nextElementSibling as HTMLElement | null;
      expect(block?.dataset.lrError).toBe('true');
    });

    // Initial live call sent all 3 chunks; chunk 0 and chunk 2 succeeded while chunk 1 failed
    expect(liveCalls).toHaveLength(1);
    expect(liveCalls[0].texts).toEqual(expectedChunks);
    const block = pEl.nextElementSibling as HTMLElement;
    expect(block.dataset.lrAcceptanceTier).toBe('failed');
    expect(pEl.dataset.lrHiddenSource).toBeUndefined();

    // Retry ONLY failed chunk 1
    failChunk1 = false;
    const retryBtn = block.querySelector<HTMLButtonElement>('[data-lr-action="retry-block"]');
    expect(retryBtn).not.toBeNull();
    retryBtn!.click();

    await vi.waitFor(() => {
      expect(block.dataset.lrError).toBe('false');
      expect(block.dataset.lrAcceptanceTier).toBe('accepted');
    });

    // MUST send ONLY chunk 1 (length === 1), with bypassCache: true!
    expect(liveCalls).toHaveLength(2);
    expect(liveCalls[1].texts).toEqual([expectedChunks[1]]);
    expect(liveCalls[1].options?.bypassCache).toBe(true);

    // Final translation merges preserved chunk 0 + repaired chunk 1 + preserved chunk 2
    expect(block.textContent).toBe('修补分块译文-0\n修补分块译文-1\n修补分块译文-2');
    expect(block.dataset.lrMode).toBe('chinese');
    expect(pEl.dataset.lrHiddenSource).toBe('true');

    // Toggling off and back on serves full assembled translation from memoryCache with ZERO extra calls
    translator.setMode('off');
    translator.setMode('chinese');
    observers[observers.length - 1].callback(
      [{ target: pEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await vi.waitFor(() => {
      const restored = pEl.nextElementSibling as HTMLElement | null;
      expect(restored?.textContent).toBe('修补分块译文-0\n修补分块译文-1\n修补分块译文-2');
    });
    expect(liveCalls).toHaveLength(2);

    translator.destroy();
  });

  it('F-008: forwards glossaryRevision, inferredTermSnapshot, and articleDomain while handleGlossaryUpdated selectively evicts only matching blocks', async () => {
    document.body.innerHTML = `
      <article>
        <p id="g1">Canary deployments reduce blast radius during rollout.</p>
        <p id="g2">Database backups complete every night without downtime.</p>
      </article>
    `;

    const seenOptions: Array<BatchTranslateOptions | undefined> = [];
    const translateBatchStream = vi.fn(
      async (
        texts: string[],
        _title: string,
        _sig: AbortSignal,
        onProgress: BatchProgressCallback,
        options?: BatchTranslateOptions,
      ) => {
        seenOptions.push({ ...(options ?? {}) });
        const out = texts.map((t) =>
          t.includes('Canary')
            ? '金丝雀发布（Canary）可降低发布风险。'
            : '数据库备份每晚零停机完成。',
        );
        out.forEach((txt, idx) => onProgress(idx, txt, true, 'v1-hl'));
        return {
          translations: out,
          markupFormats: out.map(() => 'v1-hl' as const),
        };
      },
    );

    const translator = new BilingualTranslator({ translateBatchStream, style: 'subtle' });
    translator.applyGlossarySnapshot({
      glossaryRevision: 2,
      entries: [
        {
          id: 'g-canary',
          sourceTerm: 'Canary',
          normalizedSourceTerm: 'canary',
          targetTranslation: '金丝雀发布',
          alternatives: [],
          domain: 'systems_engineering',
          scope: 'global',
          scopeKey: '',
          source: 'user',
          confirmed: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    translator.enable();

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });
    expect(seenOptions[0]?.glossaryRevision).toBe(2);
    expect(seenOptions[0]?.articleDomain).toBeDefined();

    // Update glossary rev 2 -> 3 affecting 'Canary'
    translator.handleGlossaryUpdated(3, ['Canary']);

    // Disable & re-enable: under strict active revision enforcement (A1 F-005), prior rev (2, 0)
    // memory entries miss once glossaryRevision advances to 3 (and inferredRevision advances to 1),
    // forwarding glossaryRevision: 3 + inferredTermSnapshot to background for IDB/live resolution.
    translator.disable();
    translator.enable();

    observers[1].callback(
      observers[1].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(translateBatchStream).toHaveBeenCalledTimes(2);
    });
    expect(translateBatchStream.mock.calls[1][0]).toContain(
      'Canary deployments reduce blast radius during rollout.',
    );
    expect(seenOptions[1]?.glossaryRevision).toBe(3);
    expect(seenOptions[1]?.inferredTermSnapshot?.inferredRevision).toBe(1);
    expect(seenOptions[1]?.inferredTermSnapshot?.terms).toContainEqual({
      en: 'Canary',
      zh: '金丝雀发布',
    });

    // Once settled at matching (glossaryRevision: 3, inferredRevision: 1), a subsequent disable &
    // re-enable hits TranslationMemoryCache with 0 extra batch calls!
    translator.disable();
    translator.enable();

    observers[2].callback(
      observers[2].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
    });
    expect(translateBatchStream).toHaveBeenCalledTimes(2);

    translator.destroy();
  });

  it('blocks stale concurrent batch finalize/stream render and context seeding when a sibling batch advances inferredRevision, requeuing cleanly under the fresh revision (A1 F-005)', async () => {
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    const sendMessageSpy = vi.fn(async () => ({
      ok: true,
      data: { inferredRevision: 1, glossaryRevision: 0 },
    }));
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: sendMessageSpy,
      },
    });

    try {
      document.body.innerHTML = `
        <article>
          <p id="c1">Execution pipeline stages incoming blocks safely.</p>
          <p id="c2">Worker queues isolate downstream FakeTerm tasks cleanly.</p>
          <p id="c3">Next paragraph observes FakeTerm downstream rendering state.</p>
        </article>
      `;

      type DeferredBatch = {
        texts: string[];
        options?: BatchTranslateOptions;
        emitProgress: BatchProgressCallback;
        resolve: (res: { translations: string[]; markupFormats: Array<'v1-hl'> }) => void;
      };
      const calls: DeferredBatch[] = [];

      const translateBatchStream = vi.fn(
        (
          texts: string[],
          _title: string,
          _signal: AbortSignal,
          onProgress: BatchProgressCallback,
          options?: BatchTranslateOptions,
        ) =>
          new Promise<{ translations: string[]; markupFormats: Array<'v1-hl'> }>((resolve) => {
            calls.push({
              texts: [...texts],
              options: options ? { ...options } : undefined,
              emitProgress: onProgress,
              resolve,
            });
          }),
      );

      const translator = new BilingualTranslator({
        translateBatchStream,
        style: 'subtle',
        maxConcurrent: 2,
        batchSize: 1,
        getPageUrl: () => 'https://docs.example.com/concurrent-inferred',
      });
      translator.enable();

      const c1 = document.getElementById('c1')!;
      const c2 = document.getElementById('c2')!;
      const c3 = document.getElementById('c3')!;
      observers[0].callback(
        [
          { target: c1, isIntersecting: true } as unknown as IntersectionObserverEntry,
          { target: c2, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(calls).toHaveLength(2);
      });
      expect(calls[0].texts).toEqual(['Execution pipeline stages incoming blocks safely.']);
      expect(calls[1].texts).toEqual(['Worker queues isolate downstream FakeTerm tasks cleanly.']);
      expect(calls[0].options?.inferredTermSnapshot?.inferredRevision).toBe(0);
      expect(calls[1].options?.inferredTermSnapshot?.inferredRevision).toBe(0);
      expect(calls[1].options?.contextBefore).toBe(
        '[Prev] Execution pipeline stages incoming blocks safely.',
      );

      // Batch 1 finalizes first, recording inferred term (Pipeline => 流水线) and advancing rev 0 -> 1
      const c1Out = '执行流水线（Pipeline）机制会安全拆分传入块。';
      calls[0].emitProgress(0, c1Out, true, 'v1-hl');
      calls[0].resolve({ translations: [c1Out], markupFormats: ['v1-hl'] });

      await vi.waitFor(() => {
        expect(c1.nextElementSibling?.textContent).toBe(c1Out);
        expect(sendMessageSpy).toHaveBeenCalledWith({
          type: 'SYNC_INFERRED_REVISION',
          pageUrl: 'https://docs.example.com/concurrent-inferred',
          navigationGeneration: 1,
          inferredRevision: 1,
        });
      });

      // Batch 2 (captured at inferredRevision=0) emits streaming partial and stale DONE response ->
      // MUST NOT render stale streaming/final text, MUST NOT seed c2 [Prev ZH] or FakeTerm into contextBefore,
      // and MUST requeue!
      const stalePartial = '陈旧流式片断不应渲染';
      const staleFinal = '陈旧过时伪术语（FakeTerm）译文不应落地。';
      calls[1].emitProgress(0, stalePartial, false, 'v1-hl');
      expect(c2.nextElementSibling?.textContent).not.toBe(stalePartial);

      calls[1].emitProgress(0, staleFinal, true, 'v1-hl');
      calls[1].resolve({ translations: [staleFinal], markupFormats: ['v1-hl'] });

      await vi.waitFor(() => {
        expect(calls).toHaveLength(3);
      });
      expect(c2.nextElementSibling?.textContent).not.toBe(staleFinal);
      expect(c2.nextElementSibling?.textContent).not.toBe(stalePartial);

      // Intersect c3 BEFORE Batch 3 resolves to verify Batch 2 seeded NEITHER [Prev ZH] NOR FakeTerm!
      observers[0].callback(
        [{ target: c3, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(calls).toHaveLength(4);
      });
      expect(calls[3].texts).toEqual(['Next paragraph observes FakeTerm downstream rendering state.']);
      expect(calls[3].options?.contextBefore ?? '').not.toContain('[Prev ZH]');
      expect(calls[3].options?.contextBefore ?? '').not.toContain('伪术语');
      expect(calls[3].options?.contextBefore ?? '').not.toContain('FakeTerm =>');
      expect(
        calls[3].options?.inferredTermSnapshot?.terms.some((pair) => pair.en === 'FakeTerm') ?? false,
      ).toBe(false);
      calls[3].emitProgress(0, '下一段观察下游状态。', true, 'v1-hl');
      calls[3].resolve({ translations: ['下一段观察下游状态。'], markupFormats: ['v1-hl'] });

      // Verify Batch 3 (re-queued c2) received updated rev=1 + contextBefore seeded by Batch 1 ONLY
      expect(calls[2].texts).toEqual(['Worker queues isolate downstream FakeTerm tasks cleanly.']);
      expect(calls[2].options?.inferredTermSnapshot?.inferredRevision).toBe(1);
      expect(calls[2].options?.inferredTermSnapshot?.terms).toEqual(
        expect.arrayContaining([expect.objectContaining({ en: 'Pipeline' })]),
      );
      expect(calls[2].options?.contextBefore).toContain(`[Prev ZH] ${c1Out}`);

      const c2FreshOut = '工作器队列基于流水线（Pipeline）术语安全隔离下游任务。';
      calls[2].emitProgress(0, c2FreshOut, true, 'v1-hl');
      calls[2].resolve({ translations: [c2FreshOut], markupFormats: ['v1-hl'] });

      await vi.waitFor(() => {
        expect(c2.nextElementSibling?.textContent).toBe(c2FreshOut);
      });

      // Ensure disable()+enable() serves c2FreshOut (not staleFinal) from memoryCache at 0 extra calls
      translator.disable();
      translator.enable();
      observers[1].callback(
        [
          { target: c1, isIntersecting: true } as unknown as IntersectionObserverEntry,
          { target: c2, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(c2.nextElementSibling?.textContent).toBe(c2FreshOut);
      });
      expect(calls).toHaveLength(4);

      // Verify bounded requeue cap (MAX_REVISION_REQUEUES = 2) stops infinite loops if revisions keep advancing
      let c3Calls = 0;
      const loopTranslator = new BilingualTranslator({
        translateBatchStream: vi.fn(
          async (
            _texts: string[],
            _title: string,
            _signal: AbortSignal,
            onProgress: BatchProgressCallback,
          ) => {
            c3Calls += 1;
            // Advance glossaryRevision externally mid-flight on every attempt
            loopTranslator.applyGlossarySnapshot({
              glossaryRevision: c3Calls,
              entries: [],
            });
            onProgress(0, `过期译文-${c3Calls}`, true, 'v1-hl');
            return { translations: [`过期译文-${c3Calls}`], markupFormats: ['v1-hl' as const] };
          },
        ),
        style: 'subtle',
        getPageUrl: () => 'https://docs.example.com/concurrent-inferred',
      });
      translator.destroy();
      c1.nextElementSibling?.remove();
      c2.nextElementSibling?.remove();
      c3.nextElementSibling?.remove();
      document.body.innerHTML = `<article><p id="c3-only">Bounded retry guards protect live interactive translation.</p></article>`;
      const c3Only = document.getElementById('c3-only')!;
      loopTranslator.enable();
      observers[observers.length - 1].callback(
        [{ target: c3Only, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        const block = c3Only.nextElementSibling as HTMLElement | null;
        expect(block?.dataset.lrError).toBe('true');
      });
      expect(c3Calls).toBe(3); // 1 initial + 2 requeues (capped cleanly)
      expect(c3Only.nextElementSibling?.textContent).not.toContain('过期译文-');

      loopTranslator.destroy();
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        vi.stubGlobal('chrome', prevChrome);
      }
    }
  });

  it('translates table cells with inline glossary buttons (e.g. TryHackMe terms) while continuing to skip UI action, icon-only, multi-button, and sortable header buttons (F-002, F-003)', async () => {
    document.body.innerHTML = `
      <style>
        .flat-inline {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
        .glossary-term {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
        .action-btn {
          background-color: #2563eb;
          border: 1px solid #1d4ed8;
          padding: 4px 10px;
        }
      </style>
      <main>
        <table>
          <thead>
            <tr>
              <th id="th-asset">Asset</th>
              <th id="th-sortable" aria-sort="ascending"><button type="button" class="flat-inline">Category</button></th>
              <th id="th-sortable-prose" aria-sort="ascending">Column Name <button type="button" class="flat-inline">Sort</button></th>
              <th id="th-dynamic-sort">Column <button type="button" class="flat-inline">Category</button></th>
              <th id="th-why">Why It Matters</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td id="td-training-data"><strong><button type="button" class="flat-inline">Training Data</button></strong></td>
              <td id="td-embedding-mixed"><strong><button type="button" class="flat-inline">Embedding</button> Vectors</strong></td>
              <td id="td-embedding-tooltip"><button type="button" class="flat-inline" data-state="closed" aria-describedby="tip-ev">Embedding Vectors</button></td>
            </tr>
            <tr>
              <td id="td-p-glossary"><p id="p-prompt-inj"><strong><button type="button" class="flat-inline">Prompt Injection</button></strong></p></td>
              <td id="td-flat-inline"><button type="button" class="flat-inline">Feature Stores</button></td>
              <td id="td-explicit-glossary"><button type="button" class="glossary-term">Block Cipher</button></td>
            </tr>
            <tr>
              <td id="td-multi-glossary"><button type="button" class="flat-inline">Training Data</button> and <button type="button" class="flat-inline">Embedding Vectors</button></td>
              <td id="td-glossary-class-loss"><button type="button" class="glossary-term">Block Cipher</button></td>
              <td id="td-submit-btn"><button type="submit">Apply</button></td>
            </tr>
            <tr>
              <td id="td-icon-svg"><button type="button" class="flat-inline"><svg><title>Copy</title></svg></button></td>
              <td id="td-crud-pair"><button type="button" class="flat-inline">Edit</button> <button type="button" class="flat-inline">Delete</button></td>
              <td id="td-mixed-crud">Row <button type="button" class="flat-inline">Edit</button> <button type="button" class="flat-inline">Delete</button></td>
            </tr>
            <tr>
              <td id="td-styled-action"><button type="button" class="action-btn">Deploy Machine</button></td>
              <td id="td-tooltip-action"><button type="button" class="flat-inline" data-state="closed">Deploy Machine</button></td>
              <td id="td-menu-action"><button type="button" class="flat-inline" aria-haspopup="menu">Actions</button></td>
            </tr>
            <tr>
              <td id="td-flat-action-verb"><button type="button" class="flat-inline">Deploy Machine</button></td>
              <td id="td-strong-action"><strong><button type="button" class="flat-inline">Deploy Machine</button></strong></td>
              <td id="td-long-prose-action">Long surrounding prose text <button type="button" class="action-btn">Delete</button></td>
            </tr>
            <tr>
              <td id="td-aria-diff"><button type="button" class="flat-inline" aria-label="Sort by Weight">Model Weights</button></td>
              <td id="td-strong-crud"><strong><button type="button" class="flat-inline">Delete</button></strong></td>
              <td id="td-strong-desc-aria"><strong><button type="button" class="flat-inline" aria-label="Training Data glossary">Training Data</button></strong></td>
            </tr>
            <tr>
              <td id="td-haspopup-true"><button type="button" class="flat-inline" aria-haspopup="true">Model Weights</button></td>
              <td id="td-haspopup-menu-noun"><button type="button" class="flat-inline" aria-haspopup="menu">Model Weights</button></td>
              <td id="td-strong-action-aria"><strong><button type="button" class="flat-inline" aria-label="Sort by Weight">Model Weights</button></strong></td>
            </tr>
            <tr>
              <td id="td-tooltip-action-aria"><button type="button" class="flat-inline" data-state="closed" aria-label="Copy Weights">Model Weights</button></td>
              <td id="td-combobox-noun"><button type="button" class="flat-inline" role="combobox">Model Weights</button></td>
              <td id="td-glossary-crud-edit"><button type="button" class="glossary-term">Edit term</button></td>
            </tr>
            <tr>
              <td id="td-glossary-crud-delete"><button type="button" class="glossary-term">Delete term</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    // Inline glossary / prose table cells MUST be discovered and live-eligible
    const expectedIds = [
      'th-asset',
      'th-dynamic-sort',
      'th-why',
      'td-training-data',
      'td-embedding-mixed',
      'td-embedding-tooltip',
      'p-prompt-inj',
      'td-flat-inline',
      'td-explicit-glossary',
      'td-glossary-class-loss',
      'td-strong-desc-aria',
    ];
    for (const id of expectedIds) {
      expect(observedIds).toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(true);
    }

    // Protected UI action, icon-only, multi-button, sortable, and long-prose-with-chrome buttons MUST be skipped
    const skippedIds = [
      'th-sortable',
      'th-sortable-prose',
      'td-multi-glossary',
      'td-submit-btn',
      'td-icon-svg',
      'td-crud-pair',
      'td-mixed-crud',
      'td-styled-action',
      'td-tooltip-action',
      'td-menu-action',
      'td-flat-action-verb',
      'td-strong-action',
      'td-long-prose-action',
      'td-aria-diff',
      'td-strong-crud',
      'td-haspopup-true',
      'td-haspopup-menu-noun',
      'td-strong-action-aria',
      'td-tooltip-action-aria',
      'td-combobox-noun',
      'td-glossary-crud-edit',
      'td-glossary-crud-delete',
    ];
    for (const id of skippedIds) {
      expect(observedIds).not.toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(false);
    }

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(
        document.getElementById('td-training-data')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Training Data');
      expect(
        document.getElementById('td-embedding-mixed')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Embedding Vectors');
      expect(
        document.getElementById('td-embedding-tooltip')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Embedding Vectors');
      expect(
        document.getElementById('p-prompt-inj')?.nextElementSibling?.textContent,
      ).toBe('译：Prompt Injection');
      expect(
        document.getElementById('td-flat-inline')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Feature Stores');
      expect(
        document.getElementById('td-explicit-glossary')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Block Cipher');
      expect(
        document.getElementById('td-multi-glossary')?.querySelector('.lr-bilingual-block'),
      ).toBeNull();
      expect(
        document.getElementById('th-dynamic-sort')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Column Category');
      expect(
        document.getElementById('td-glossary-class-loss')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Block Cipher');
      expect(
        document.getElementById('td-strong-desc-aria')?.querySelector('.lr-bilingual-block')?.textContent,
      ).toBe('译：Training Data');
    });

    // Pure Chinese mode hides nested glossary cells cleanly and keeps them eligible across DOM mutations
    const trainingTd = document.getElementById('td-training-data')!;
    expect(trainingTd.dataset.lrHiddenNested).toBe('true');
    expect(isEligibleReadableElement(trainingTd)).toBe(true);

    // F-003 (a): Mutating a translated bold glossary button's Text node (characterData)
    // from "Training Data" -> "Delete" immediately tears down the block & unhides source
    const trainingBtn = trainingTd.querySelector('button')!;
    const trainingTextNode = trainingBtn.firstChild as Text;
    trainingTextNode.data = 'Delete';
    await vi.waitFor(
      () => {
        expect(trainingTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(trainingTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // F-003 (b1): Adding aria-sort="ascending" to a translated <th> immediately tears down & restores
    const thDynamicSort = document.getElementById('th-dynamic-sort')!;
    expect(thDynamicSort.dataset.lrHiddenNested).toBe('true');
    thDynamicSort.setAttribute('aria-sort', 'ascending');
    await vi.waitFor(
      () => {
        expect(thDynamicSort.querySelector('.lr-bilingual-block')).toBeNull();
        expect(thDynamicSort.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // F-003 (b2): Adding aria-haspopup="menu" to a translated glossary button tears down & restores
    const tooltipTd = document.getElementById('td-embedding-tooltip')!;
    tooltipTd.querySelector('button')!.setAttribute('aria-haspopup', 'menu');
    await vi.waitFor(
      () => {
        expect(tooltipTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(tooltipTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // F-003 (b3): Adding role="menuitem" to a translated glossary button tears down & restores
    const explicitGlossaryTd = document.getElementById('td-explicit-glossary')!;
    explicitGlossaryTd.querySelector('button')!.setAttribute('role', 'menuitem');
    await vi.waitFor(
      () => {
        expect(explicitGlossaryTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(explicitGlossaryTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // F-003 (b4): Adding styled .action-btn class (text unchanged) tears down & restores
    const flatInlineTd = document.getElementById('td-flat-inline')!;
    flatInlineTd.querySelector('button')!.classList.replace('flat-inline', 'action-btn');
    await vi.waitFor(
      () => {
        expect(flatInlineTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(flatInlineTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // F-003 (b5): Losing .glossary-term class on "Block Cipher" (text unchanged) tears down & restores
    const classLossTd = document.getElementById('td-glossary-class-loss')!;
    classLossTd.querySelector('button')!.classList.remove('glossary-term');
    await vi.waitFor(
      () => {
        expect(classLossTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(classLossTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // Mutating an inline glossary button into type="submit" immediately revokes eligibility & cleans up
    const mixedTd = document.getElementById('td-embedding-mixed')!;
    mixedTd.querySelector('button')!.setAttribute('type', 'submit');
    await vi.waitFor(
      () => {
        expect(mixedTd.querySelector('.lr-bilingual-block')).toBeNull();
        expect(mixedTd.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    translator.destroy();
  });

  it('discovers and translates inline-styled flat buttons in an open ShadowRoot with no <style> while skipping inline-styled chrome buttons (F-004)', async () => {
    document.body.innerHTML = `<div id="shadow-host"></div>`;
    const host = document.getElementById('shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });

    const grid = document.createElement('div');
    grid.setAttribute('role', 'grid');
    const row = document.createElement('div');
    row.setAttribute('role', 'row');

    const flatCell = document.createElement('div');
    flatCell.id = 'sr-flat-inline';
    flatCell.setAttribute('role', 'gridcell');
    const flatBtn = document.createElement('button');
    flatBtn.type = 'button';
    flatBtn.setAttribute('style', 'background: transparent; border: 0; padding: 0');
    flatBtn.textContent = 'Feature Stores';
    flatCell.appendChild(flatBtn);

    const chromeCell = document.createElement('div');
    chromeCell.id = 'sr-chrome-inline';
    chromeCell.setAttribute('role', 'gridcell');
    const chromeBtn = document.createElement('button');
    chromeBtn.type = 'button';
    chromeBtn.setAttribute('style', 'background: #2563eb; padding: 6px 12px');
    chromeBtn.textContent = 'Model Weights';
    chromeCell.appendChild(chromeBtn);

    const unstyledCell = document.createElement('div');
    unstyledCell.id = 'sr-unstyled';
    unstyledCell.setAttribute('role', 'gridcell');
    const unstyledBtn = document.createElement('button');
    unstyledBtn.type = 'button';
    unstyledBtn.textContent = 'Feature Stores';
    unstyledCell.appendChild(unstyledBtn);

    row.append(flatCell, chromeCell, unstyledCell);
    grid.appendChild(row);
    shadow.appendChild(grid);

    expect(shadow.querySelector('style, link[rel="stylesheet"]')).toBeNull();

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    expect(observedIds).toContain('sr-flat-inline');
    expect(isEligibleReadableElement(flatCell)).toBe(true);
    expect(observedIds).not.toContain('sr-chrome-inline');
    expect(isEligibleReadableElement(chromeCell)).toBe(false);
    expect(observedIds).not.toContain('sr-unstyled');
    expect(isEligibleReadableElement(unstyledCell)).toBe(false);

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(flatCell.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Feature Stores');
      expect(flatCell.dataset.lrHiddenNested).toBe('true');
    });
    expect(chromeCell.querySelector('.lr-bilingual-block')).toBeNull();

    // Mutating inline style into chrome in the styleless ShadowRoot tears down immediately
    flatBtn.setAttribute('style', 'background: #2563eb; padding: 6px 12px');
    await vi.waitFor(
      () => {
        expect(flatCell.querySelector('.lr-bilingual-block')).toBeNull();
        expect(flatCell.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    // Mutating inline chrome into flat inline appearance rediscovers chromeCell
    chromeBtn.setAttribute('style', 'background: transparent; border: 0; padding: 0');
    await vi.waitFor(
      () => {
        expect(obs.elements).toContain(chromeCell);
      },
      { timeout: 1200 },
    );

    translator.destroy();
  });

  it('tears down translated glossary cell and restores host source when data-term attribute is removed without changing text or class (F-003)', async () => {
    document.body.innerHTML = `
      <style>
        .flat-inline {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
      </style>
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-data-term"><button type="button" class="flat-inline" data-term="block-cipher">Block Cipher</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const td = document.getElementById('td-data-term')!;
    const btn = td.querySelector('button')!;

    expect(obs.elements).toContain(td);
    expect(isEligibleReadableElement(td)).toBe(true);

    obs.callback(
      [{ target: td, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(td.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');
      expect(td.dataset.lrHiddenNested).toBe('true');
    });

    // Removing data-term WITHOUT changing text or class must immediately tear down & restore host source
    btn.removeAttribute('data-term');

    await vi.waitFor(
      () => {
        expect(td.querySelector('.lr-bilingual-block')).toBeNull();
        expect(td.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );
    expect(isEligibleReadableElement(td)).toBe(false);

    translator.destroy();
  });

  it('skips transparent borderless buttons whose relative rem/em padding exceeds pixel chrome thresholds (F-006)', async () => {
    document.body.innerHTML = `
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-rem-chrome"><button type="button" style="background: transparent; border: 0; padding: 0.5rem 1rem">Model Weights</button></td>
              <td id="td-em-chrome"><button type="button" style="background: transparent; border: 0; padding: 0.5em 0.75em">Model Weights</button></td>
              <td id="td-rem-flat"><button type="button" style="background: transparent; border: 0; padding: 0.1rem 0.2rem">Feature Stores</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    expect(observedIds).not.toContain('td-rem-chrome');
    expect(isEligibleReadableElement(document.getElementById('td-rem-chrome')!)).toBe(false);
    expect(observedIds).not.toContain('td-em-chrome');
    expect(isEligibleReadableElement(document.getElementById('td-em-chrome')!)).toBe(false);
    expect(observedIds).toContain('td-rem-flat');
    expect(isEligibleReadableElement(document.getElementById('td-rem-flat')!)).toBe(true);

    translator.destroy();
  });

  it('enforces WAI-ARIA role fallback tokens and explicit aria-label action checks even with glossary markers or repeated text (F-004)', async () => {
    document.body.innerHTML = `
      <style>
        .flat-inline, .glossary-term {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
      </style>
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-role-combobox-first"><button type="button" class="flat-inline" role="combobox button">Model Weights</button></td>
              <td id="td-role-unknown-combobox"><button type="button" class="flat-inline" role="unknown-role combobox">Model Weights</button></td>
              <td id="td-role-button-first"><button type="button" class="flat-inline" role="button combobox">Model Weights</button></td>
              <td id="td-glossary-sort-same"><button type="button" class="glossary-term" aria-label="Sort by Weight">Sort by Weight</button></td>
              <td id="td-glossary-block-same"><button type="button" class="glossary-term" aria-label="Block Cipher">Block Cipher</button></td>
              <td id="td-glossary-filter-diff"><button type="button" class="glossary-term" aria-label="Filter items">Training Data</button></td>
              <td id="td-strong-sort-diff"><strong><button type="button" class="flat-inline" aria-label="Sort by Weight">Model Weights</button></strong></td>
              <td id="td-strong-desc-aria-f004"><strong><button type="button" class="flat-inline" aria-label="Training Data glossary">Training Data</button></strong></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    const rejectedIds = [
      'td-role-combobox-first',
      'td-role-unknown-combobox',
      'td-glossary-sort-same',
      'td-glossary-filter-diff',
      'td-strong-sort-diff',
    ];
    for (const id of rejectedIds) {
      expect(observedIds).not.toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(false);
    }

    const acceptedIds = [
      'td-role-button-first',
      'td-glossary-block-same',
      'td-strong-desc-aria-f004',
    ];
    for (const id of acceptedIds) {
      expect(observedIds).toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(true);
    }

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(
        document.getElementById('td-glossary-block-same')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Block Cipher');
      expect(
        document.getElementById('td-role-button-first')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Model Weights');
      expect(
        document.getElementById('td-strong-desc-aria-f004')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Training Data');
    });

    translator.destroy();
  });

  it('rejects painted background images and respects stylesheet !important overrides over inline transparent declarations (F-005)', async () => {
    document.body.innerHTML = `
      <style>
        .flat-inline {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
        button.forced-chrome {
          background-color: #2563eb !important;
        }
      </style>
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-gradient-mutate"><button type="button" class="flat-inline">Feature Stores</button></td>
              <td id="td-forced-important"><button type="button" class="forced-chrome" style="background: transparent; border: 0; padding: 0">Model Weights</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const forcedTd = document.getElementById('td-forced-important')!;
    const forcedBtn = forcedTd.querySelector('button')!;
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const getComputedStyleSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((elt: Element, pseudoElt?: string | null): CSSStyleDeclaration => {
        const cs = origGetComputedStyle(elt, pseudoElt);
        if (elt !== forcedBtn) {
          return cs;
        }
        return new Proxy(cs, {
          get(target, prop) {
            if (prop === 'backgroundColor') {
              return 'rgb(37, 99, 235)';
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

    try {
      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
      const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
      translator.setMode('chinese');

      const obs = observers[observers.length - 1];
      const observedIds = obs.elements.map((el) => el.id);
      const gradientTd = document.getElementById('td-gradient-mutate')!;
      const gradientBtn = gradientTd.querySelector('button')!;

      expect(observedIds).not.toContain('td-forced-important');
      expect(isEligibleReadableElement(forcedTd)).toBe(false);
      expect(observedIds).toContain('td-gradient-mutate');
      expect(isEligibleReadableElement(gradientTd)).toBe(true);

      obs.callback(
        obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(gradientTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Feature Stores');
        expect(gradientTd.dataset.lrHiddenNested).toBe('true');
      });

      gradientBtn.style.backgroundImage = 'linear-gradient(90deg, #2563eb, #1d4ed8)';
      await vi.waitFor(
        () => {
          expect(gradientTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(gradientTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(gradientTd)).toBe(false);

      translator.destroy();
    } finally {
      getComputedStyleSpy.mockRestore();
    }
  });

  it('revalidates tracked button cells across Light DOM and open Shadow DOM on documentElement style/class changes and cleans up observer on destroy (F-006)', async () => {
    const prevFontSize = document.documentElement.style.fontSize;
    const prevClassName = document.documentElement.className;
    const observedRootInits: MutationObserverInit[] = [];
    const rootObserverInstances: MutationObserver[] = [];
    const origObserve = MutationObserver.prototype.observe;
    const observeSpy = vi
      .spyOn(MutationObserver.prototype, 'observe')
      .mockImplementation(function (this: MutationObserver, target: Node, options?: MutationObserverInit) {
        if (target === document.documentElement) {
          rootObserverInstances.push(this);
          if (options) observedRootInits.push(options);
        }
        return origObserve.call(this, target, options);
      });
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');

    try {
      document.documentElement.style.fontSize = '16px';
      document.body.innerHTML = `
        <style>
          button.root-reactive {
            background-color: transparent;
            border: 0;
            padding: 0;
          }
          html.root-chrome-buttons button.root-reactive {
            background-color: #2563eb;
            padding: 6px 12px;
          }
        </style>
        <main>
          <table>
            <tbody>
              <tr>
                <td id="td-rem-root"><button type="button" style="background: transparent; border: 0; padding: 0.2rem 0.3rem">Feature Stores</button></td>
                <td id="td-class-root"><button type="button" class="root-reactive">Embedding Vectors</button></td>
              </tr>
            </tbody>
          </table>
          <div id="shadow-host-f006"></div>
        </main>
      `;

      const host = document.getElementById('shadow-host-f006')!;
      const shadow = host.attachShadow({ mode: 'open' });
      const grid = document.createElement('div');
      grid.setAttribute('role', 'grid');
      const row = document.createElement('div');
      row.setAttribute('role', 'row');
      const shadowCell = document.createElement('div');
      shadowCell.id = 'sr-rem-root';
      shadowCell.setAttribute('role', 'gridcell');
      const shadowBtn = document.createElement('button');
      shadowBtn.type = 'button';
      shadowBtn.setAttribute('style', 'background: transparent; border: 0; padding: 0.2rem 0.3rem');
      shadowBtn.textContent = 'Prompt Injection';
      shadowCell.appendChild(shadowBtn);
      row.appendChild(shadowCell);
      grid.appendChild(row);
      shadow.appendChild(grid);

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
      const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
      translator.setMode('chinese');

      expect(rootObserverInstances).toHaveLength(1);
      expect(observedRootInits).toEqual([
        { attributes: true, subtree: false, attributeFilter: ['style', 'class'] },
      ]);

      const obs = observers[observers.length - 1];
      const lightTd = document.getElementById('td-rem-root')!;
      const classTd = document.getElementById('td-class-root')!;
      expect(obs.elements).toContain(lightTd);
      expect(obs.elements).toContain(classTd);
      expect(obs.elements).toContain(shadowCell);

      obs.callback(
        obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(lightTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Feature Stores');
        expect(lightTd.dataset.lrHiddenNested).toBe('true');
        expect(classTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Embedding Vectors',
        );
        expect(classTd.dataset.lrHiddenNested).toBe('true');
        expect(shadowCell.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Prompt Injection',
        );
        expect(shadowCell.dataset.lrHiddenNested).toBe('true');
      });

      document.documentElement.style.fontSize = '24px';
      await vi.waitFor(
        () => {
          expect(lightTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(lightTd.dataset.lrHiddenNested).toBeUndefined();
          expect(shadowCell.querySelector('.lr-bilingual-block')).toBeNull();
          expect(shadowCell.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(lightTd)).toBe(false);
      expect(isEligibleReadableElement(shadowCell)).toBe(false);
      expect(classTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Embedding Vectors',
      );

      document.documentElement.classList.add('root-chrome-buttons');
      await vi.waitFor(
        () => {
          expect(classTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(classTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );

      translator.destroy();
      expect(disconnectSpy.mock.instances).toContain(rootObserverInstances[0]);
    } finally {
      observeSpy.mockRestore();
      disconnectSpy.mockRestore();
      document.documentElement.style.fontSize = prevFontSize;
      document.documentElement.className = prevClassName;
    }
  });

  it('rejects clear UI action phrases on glossary-marked buttons while preserving ambiguous technical glossary terms (F-004)', async () => {
    document.body.innerHTML = `
      <style>
        .glossary-term {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
      </style>
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-f004-filter-items"><button type="button" class="glossary-term" aria-label="Filter items">Filter items</button></td>
              <td id="td-f004-filter-by"><button type="button" class="glossary-term">Filter by category</button></td>
              <td id="td-f004-search-results"><button type="button" class="glossary-term">Search results</button></td>
              <td id="td-f004-show-more"><button type="button" class="glossary-term">Show more</button></td>
              <td id="td-f004-standalone-filter"><button type="button" class="glossary-term">Filter</button></td>
              <td id="td-f004-block-cipher"><button type="button" class="glossary-term" aria-label="Block Cipher">Block Cipher</button></td>
              <td id="td-f004-search-engine"><button type="button" class="glossary-term">Search Engine</button></td>
              <td id="td-f004-filter-bubble"><button type="button" class="glossary-term">Filter Bubble</button></td>
              <td id="td-f004-select-stmt"><button type="button" class="glossary-term">Select Statement</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    const rejectedIds = [
      'td-f004-filter-items',
      'td-f004-filter-by',
      'td-f004-search-results',
      'td-f004-show-more',
      'td-f004-standalone-filter',
    ];
    for (const id of rejectedIds) {
      expect(observedIds).not.toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(false);
    }

    const acceptedIds = [
      'td-f004-block-cipher',
      'td-f004-search-engine',
      'td-f004-filter-bubble',
      'td-f004-select-stmt',
    ];
    for (const id of acceptedIds) {
      expect(observedIds).toContain(id);
      expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(true);
    }

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(
        document.getElementById('td-f004-block-cipher')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Block Cipher');
      expect(
        document.getElementById('td-f004-search-engine')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Search Engine');
      expect(
        document.getElementById('td-f004-filter-bubble')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Filter Bubble');
      expect(
        document.getElementById('td-f004-select-stmt')?.querySelector('.lr-bilingual-block')
          ?.textContent,
      ).toBe('译：Select Statement');
    });

    translator.destroy();
  });

  it('recognizes CSS logical padding and border declarations in styleless open ShadowRoot before early return (F-005)', async () => {
    document.body.innerHTML = `<div id="shadow-host-f005"></div>`;
    const host = document.getElementById('shadow-host-f005')!;
    const shadow = host.attachShadow({ mode: 'open' });

    const grid = document.createElement('div');
    grid.setAttribute('role', 'grid');
    const row = document.createElement('div');
    row.setAttribute('role', 'row');

    const inlineCell = document.createElement('div');
    inlineCell.id = 'sr-f005-padding-inline';
    inlineCell.setAttribute('role', 'gridcell');
    const inlineBtn = document.createElement('button');
    inlineBtn.type = 'button';
    inlineBtn.className = 'glossary-term';
    inlineBtn.textContent = 'Feature Stores';
    inlineCell.appendChild(inlineBtn);

    const blockCell = document.createElement('div');
    blockCell.id = 'sr-f005-padding-block';
    blockCell.setAttribute('role', 'gridcell');
    const blockBtn = document.createElement('button');
    blockBtn.type = 'button';
    blockBtn.className = 'glossary-term';
    blockBtn.textContent = 'Model Weights';
    blockCell.appendChild(blockBtn);

    const underlineCell = document.createElement('div');
    underlineCell.id = 'sr-f005-border-block-end';
    underlineCell.setAttribute('role', 'gridcell');
    const underlineBtn = document.createElement('button');
    underlineBtn.type = 'button';
    underlineBtn.className = 'glossary-term';
    underlineBtn.style.setProperty('border-block-end', '1px dotted #94a3b8');
    underlineBtn.textContent = 'Prompt Injection';
    underlineCell.appendChild(underlineBtn);

    const borderInlineCell = document.createElement('div');
    borderInlineCell.id = 'sr-f005-border-inline';
    borderInlineCell.setAttribute('role', 'gridcell');
    const borderInlineBtn = document.createElement('button');
    borderInlineBtn.type = 'button';
    borderInlineBtn.className = 'glossary-term';
    borderInlineBtn.style.setProperty('border-inline', '1px solid #cbd5e1');
    borderInlineBtn.textContent = 'Token Limit';
    borderInlineCell.appendChild(borderInlineBtn);

    row.append(inlineCell, blockCell, underlineCell, borderInlineCell);
    grid.appendChild(row);
    shadow.appendChild(grid);

    expect(shadow.querySelector('style, link[rel="stylesheet"]')).toBeNull();

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const obs = observers[observers.length - 1];
    const observedIds = obs.elements.map((el) => el.id);

    expect(observedIds).toContain('sr-f005-padding-inline');
    expect(isEligibleReadableElement(inlineCell)).toBe(true);
    expect(observedIds).toContain('sr-f005-padding-block');
    expect(isEligibleReadableElement(blockCell)).toBe(true);
    expect(observedIds).toContain('sr-f005-border-block-end');
    expect(isEligibleReadableElement(underlineCell)).toBe(true);
    expect(observedIds).not.toContain('sr-f005-border-inline');
    expect(isEligibleReadableElement(borderInlineCell)).toBe(false);

    obs.callback(
      obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(inlineCell.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Feature Stores');
      expect(inlineCell.dataset.lrHiddenNested).toBe('true');
      expect(blockCell.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Model Weights');
      expect(blockCell.dataset.lrHiddenNested).toBe('true');
    });

    inlineBtn.style.setProperty('padding-inline', '1rem');
    expect(isEligibleReadableElement(inlineCell)).toBe(false);
    await vi.waitFor(
      () => {
        expect(inlineCell.querySelector('.lr-bilingual-block')).toBeNull();
        expect(inlineCell.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    blockBtn.style.setProperty('padding-block', '0.5rem');
    expect(isEligibleReadableElement(blockCell)).toBe(false);
    await vi.waitFor(
      () => {
        expect(blockCell.querySelector('.lr-bilingual-block')).toBeNull();
        expect(blockCell.dataset.lrHiddenNested).toBeUndefined();
      },
      { timeout: 1200 },
    );

    translator.destroy();
  });

  it('tears down Light DOM glossary buttons on document.head stylesheet insertions and <style> text edits using single rootObserver (F-008)', async () => {
    const baseStyle = document.createElement('style');
    baseStyle.textContent = `
      .glossary-term {
        background-color: transparent;
        border: 0;
        border-bottom: 1px dotted #94a3b8;
        padding: 0;
      }
    `;
    const editableTextStyle = document.createElement('style');
    editableTextStyle.textContent = '/* placeholder */';
    const editableCharStyle = document.createElement('style');
    const charStyleText = document.createTextNode('/* char placeholder */');
    editableCharStyle.appendChild(charStyleText);
    const appendedHeadNodes: Node[] = [baseStyle, editableTextStyle, editableCharStyle];
    document.head.append(baseStyle, editableTextStyle, editableCharStyle);

    let translator: BilingualTranslator | null = null;
    try {
      document.body.innerHTML = `
        <main>
          <table>
            <tbody>
              <tr>
                <td id="td-head-append"><button type="button" class="glossary-term head-append-btn">Block Cipher</button></td>
                <td id="td-head-edit-text"><button type="button" class="glossary-term head-edit-text-btn">Feature Stores</button></td>
                <td id="td-head-edit-char"><button type="button" class="glossary-term head-edit-char-btn">Vector Index</button></td>
                <td id="td-head-unaffected"><button type="button" class="glossary-term">Model Weights</button></td>
              </tr>
            </tbody>
          </table>
        </main>
      `;

      const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
      translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
      translator.setMode('chinese');

      const obs = observers[observers.length - 1];
      const appendTd = document.getElementById('td-head-append')!;
      const editTextTd = document.getElementById('td-head-edit-text')!;
      const editCharTd = document.getElementById('td-head-edit-char')!;
      const unaffectedTd = document.getElementById('td-head-unaffected')!;

      expect(obs.elements).toContain(appendTd);
      expect(obs.elements).toContain(editTextTd);
      expect(obs.elements).toContain(editCharTd);
      expect(obs.elements).toContain(unaffectedTd);

      obs.callback(
        obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(appendTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');
        expect(appendTd.dataset.lrHiddenNested).toBe('true');
        expect(editTextTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Feature Stores',
        );
        expect(editTextTd.dataset.lrHiddenNested).toBe('true');
        expect(editCharTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Vector Index',
        );
        expect(editCharTd.dataset.lrHiddenNested).toBe('true');
        expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Model Weights',
        );
      });

      // Non-stylesheet <head> churn must not tear down translated glossary blocks
      const metaEl = document.createElement('meta');
      metaEl.setAttribute('name', 'description');
      metaEl.setAttribute('content', 'test');
      appendedHeadNodes.push(metaEl);
      document.head.appendChild(metaEl);
      await new Promise((r) => setTimeout(r, 30));
      expect(appendTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');
      expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Model Weights',
      );

      // 1) Append a new <style> in document.head painting button.head-append-btn (ZERO document.body mutations)
      const dynamicStyle = document.createElement('style');
      dynamicStyle.textContent = `
        button.head-append-btn {
          background-color: #2563eb;
          padding: 6px 12px;
        }
      `;
      appendedHeadNodes.push(dynamicStyle);
      document.head.appendChild(dynamicStyle);

      await vi.waitFor(
        () => {
          expect(appendTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(appendTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(appendTd)).toBe(false);
      expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Model Weights',
      );

      // 2) Edit existing <style> textContent in document.head painting button.head-edit-text-btn (ZERO document.body mutations)
      editableTextStyle.textContent = `
        button.head-edit-text-btn {
          background-color: #2563eb;
          padding: 6px 12px;
        }
      `;

      await vi.waitFor(
        () => {
          expect(editTextTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(editTextTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(editTextTd)).toBe(false);

      // 3) Edit existing <style> child Text node via characterData painting button.head-edit-char-btn (ZERO document.body mutations)
      charStyleText.data = `
        button.head-edit-char-btn {
          background-color: #2563eb;
          padding: 6px 12px;
        }
      `;

      await vi.waitFor(
        () => {
          expect(editCharTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(editCharTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(editCharTd)).toBe(false);
      expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Model Weights',
      );
    } finally {
      translator?.destroy();
      for (const node of appendedHeadNodes) {
        node.parentNode?.removeChild(node);
      }
    }
  });

  it('preserves viewport scroll anchor with instant scrollTo when switching bilingual <-> chinese on window and inner scroll containers', async () => {
    // 1. Window scroll scenario
    document.body.innerHTML = `
      <main>
        <p id="win-p0">Paragraph zero discusses network boundaries and access policy controls.</p>
        <p id="win-p1">Paragraph one discusses container hardening and identity isolation.</p>
        <p id="win-p2">Paragraph two discusses runtime telemetry and service verification.</p>
      </main>
    `;

    const p0 = document.getElementById('win-p0')!;
    const p1 = document.getElementById('win-p1')!;
    const p2 = document.getElementById('win-p2')!;

    const origScrollYDesc = Object.getOwnPropertyDescriptor(window, 'scrollY');
    const origScrollTo = window.scrollTo;
    let currentScrollY = 400;
    const windowScrollCalls: Array<ScrollToOptions | number> = [];

    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => currentScrollY,
    });
    const scrollToSpy = vi.fn((arg1?: ScrollToOptions | number, arg2?: number) => {
      if (typeof arg1 === 'object' && arg1 !== null) {
        windowScrollCalls.push({ ...arg1 });
        if (typeof arg1.top === 'number') {
          currentScrollY = arg1.top;
        }
      } else if (typeof arg2 === 'number') {
        windowScrollCalls.push(arg2);
        currentScrollY = arg2;
      }
    });
    window.scrollTo = scrollToSpy as unknown as typeof window.scrollTo;

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((_, idx) => `中文译文段落-${idx}`),
      style: 'subtle',
    });

    try {
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        [p0, p1, p2].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(p2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
      });

      const b0 = p0.nextElementSibling as HTMLElement;
      const b1 = p1.nextElementSibling as HTMLElement;
      const b2 = p2.nextElementSibling as HTMLElement;

      // Dynamic geometry model: each visible source or block is 100px tall in flow
      const layoutItems: HTMLElement[] = [p0, b0, p1, b1, p2, b2];
      const computeRect = (target: HTMLElement): DOMRect => {
        let docTop = 0;
        for (const item of layoutItems) {
          const hidden = item.dataset.lrHiddenSource === 'true';
          const h = hidden ? 0 : 100;
          if (item === target) {
            const top = docTop - currentScrollY;
            return {
              top,
              bottom: top + h,
              left: 0,
              right: 800,
              width: hidden ? 0 : 800,
              height: h,
              x: 0,
              y: top,
              toJSON: () => ({}),
            } as DOMRect;
          }
          docTop += h;
        }
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      };
      for (const item of layoutItems) {
        vi.spyOn(item, 'getBoundingClientRect').mockImplementation(() => computeRect(item));
      }

      // Reader is scrolled to p2 (docTop = 400 -> top = 0, b2 top = 100)
      expect(p2.getBoundingClientRect().top).toBe(0);
      expect(b2.getBoundingClientRect().top).toBe(100);

      translator.setMode('chinese');
      // After hiding p0, p1, p2: b2 docTop becomes 200 -> scrollY MUST adjust instantly to 200 so b2 lands at y=0!
      expect(windowScrollCalls.length).toBe(1);
      expect(windowScrollCalls[0]).toEqual({ top: 200, behavior: 'instant' });
      expect(b2.getBoundingClientRect().top).toBe(0);

      // Switching back to bilingual restores p2 at y=0 (scrollY -> 400) with instant scroll
      translator.setMode('bilingual');
      expect(windowScrollCalls.length).toBe(2);
      expect(windowScrollCalls[1]).toEqual({ top: 400, behavior: 'instant' });
      expect(p2.getBoundingClientRect().top).toBe(0);

      // At very top (scrollY = 0), switching mode MUST NOT invoke scrollTo
      currentScrollY = 0;
      windowScrollCalls.length = 0;
      translator.setMode('chinese');
      expect(windowScrollCalls).toHaveLength(0);
      translator.destroy();

      // 2. Inner overflow-y: auto scroll container scenario (e.g. split-pane room layout)
      document.body.innerHTML = `
        <div id="pane" style="overflow-y: auto; height: 400px;">
          <main>
            <p id="cnt-p0">Container paragraph zero describes layered defense controls.</p>
            <p id="cnt-p1">Container paragraph one describes gateway authorization checks.</p>
            <p id="cnt-p2">Container paragraph two describes endpoint observability trails.</p>
          </main>
        </div>
      `;
      const pane = document.getElementById('pane')!;
      const cp0 = document.getElementById('cnt-p0')!;
      const cp1 = document.getElementById('cnt-p1')!;
      const cp2 = document.getElementById('cnt-p2')!;

      Object.defineProperty(pane, 'scrollHeight', { configurable: true, get: () => 1200 });
      Object.defineProperty(pane, 'clientHeight', { configurable: true, get: () => 400 });
      let paneScrollTop = 400;
      Object.defineProperty(pane, 'scrollTop', {
        configurable: true,
        get: () => paneScrollTop,
        set: (v: number) => {
          paneScrollTop = v;
        },
      });
      const paneScrollCalls: ScrollToOptions[] = [];
      pane.scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
        if (typeof opts === 'object' && opts !== null) {
          paneScrollCalls.push({ ...opts });
          if (typeof opts.top === 'number') {
            paneScrollTop = opts.top;
          }
        }
      }) as unknown as typeof pane.scrollTo;
      vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue({
        top: 50,
        bottom: 450,
        left: 0,
        right: 800,
        width: 800,
        height: 400,
        x: 0,
        y: 50,
        toJSON: () => ({}),
      } as DOMRect);

      const containerTranslator = new BilingualTranslator({
        translateBatch: async (texts) => texts.map((_, idx) => `容器中文译文-${idx}`),
        style: 'subtle',
      });
      try {
        containerTranslator.setMode('bilingual');
        const cObs = observers[observers.length - 1];
        cObs.callback(
          [cp0, cp1, cp2].map(
            (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
          ),
          {} as IntersectionObserver,
        );
        await vi.waitFor(() => {
          expect(cp2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
        });
        const cb0 = cp0.nextElementSibling as HTMLElement;
        const cb1 = cp1.nextElementSibling as HTMLElement;
        const cb2 = cp2.nextElementSibling as HTMLElement;
        const cItems: HTMLElement[] = [cp0, cb0, cp1, cb1, cp2, cb2];
        const computeContainerRect = (target: HTMLElement): DOMRect => {
          let docTop = 0;
          for (const item of cItems) {
            const hidden = item.dataset.lrHiddenSource === 'true';
            const h = hidden ? 0 : 100;
            if (item === target) {
              const top = 50 + docTop - paneScrollTop;
              return {
                top,
                bottom: top + h,
                left: 0,
                right: 800,
                width: hidden ? 0 : 800,
                height: h,
                x: 0,
                y: top,
                toJSON: () => ({}),
              } as DOMRect;
            }
            docTop += h;
          }
          return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
        };
        for (const item of cItems) {
          vi.spyOn(item, 'getBoundingClientRect').mockImplementation(() => computeContainerRect(item));
        }

        // cp2 sits at top=50 (top edge of pane)
        expect(cp2.getBoundingClientRect().top).toBe(50);
        containerTranslator.setMode('chinese');
        expect(paneScrollCalls).toHaveLength(1);
        expect(paneScrollCalls[0]).toEqual({ top: 200, behavior: 'instant' });
        expect(cb2.getBoundingClientRect().top).toBe(50);
      } finally {
        containerTranslator.destroy();
      }
    } finally {
      translator.destroy();
      window.scrollTo = origScrollTo;
      if (origScrollYDesc) {
        Object.defineProperty(window, 'scrollY', origScrollYDesc);
      }
    }
  });

  it('batches all getComputedStyle reads before DOM mode writes during applyModeToAll(chinese) to avoid interleaved layout thrashing', async () => {
    document.body.innerHTML = `
      <main>
        <p id="batch-p0">First paragraph explaining network segmentation controls.</p>
        <p id="batch-p1">Second paragraph explaining runtime policy enforcement.</p>
        <ul>
          <li id="batch-li0">List item explaining audit logging invariants.</li>
        </ul>
        <table><tbody><tr><td id="batch-td0">Table cell explaining model artifact provenance.</td></tr></tbody></table>
      </main>
    `;

    const p0 = document.getElementById('batch-p0')!;
    const p1 = document.getElementById('batch-p1')!;
    const li0 = document.getElementById('batch-li0')!;
    const td0 = document.getElementById('batch-td0')!;

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((_, idx) => `批量切换译文-${idx}`),
      style: 'subtle',
    });

    const origGcs = window.getComputedStyle.bind(window);
    let interleavedReadAfterWrite = false;
    try {
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        [p0, p1, li0, td0].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(4);
      });

      const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        if (el === p0 || el === p1 || el === li0 || el === td0) {
          const anyWritten =
            document.querySelector(
              '[data-lr-hidden-source="true"], [data-lr-hidden-nested="true"], .lr-bilingual-block[data-lr-mode="chinese"]',
            ) !== null;
          if (anyWritten) {
            interleavedReadAfterWrite = true;
          }
        }
        return origGcs(el, pseudo);
      });

      translator.setMode('chinese');
      expect(interleavedReadAfterWrite).toBe(false);
      gcsSpy.mockRestore();
    } finally {
      translator.destroy();
    }
  });

  it('keeps %-padded glossary table cells stable in Pure Chinese mode without mutating td.style or triggering teardown flicker loops', async () => {
    const styleEl = document.createElement('style');
    styleEl.textContent = `
      body, td, li { font-size: 16px; line-height: 24px; font-weight: 400; }
      td { border: 1px solid #334155; }
      button.pct-term { background: transparent; border: 0; padding: 0 8%; font: inherit; }
    `;
    document.head.appendChild(styleEl);

    document.body.innerHTML = `
      <main>
        <table>
          <tbody>
            <tr>
              <td id="pct-td"><button type="button" class="pct-term" data-glossary="true">Training Data</button></td>
              <td id="plain-td">These datasets are used to train production models safely.</td>
            </tr>
          </tbody>
        </table>
        <ul>
          <li id="marker-li">List item with marker typography variables.</li>
        </ul>
      </main>
    `;

    const pctTd = document.getElementById('pct-td')!;
    const pctBtn = pctTd.querySelector('button')!;
    const plainTd = document.getElementById('plain-td')!;
    const markerLi = document.getElementById('marker-li')!;

    const origGcs = window.getComputedStyle.bind(window);
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === pctBtn) {
        const hiddenByChinese = pctTd.dataset.lrHiddenNested === 'true';
        return {
          display: hiddenByChinese ? 'none' : 'inline-block',
          visibility: 'visible',
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: 'none',
          borderTopStyle: 'none',
          borderTopWidth: '0px',
          borderRightStyle: 'none',
          borderRightWidth: '0px',
          borderLeftStyle: 'none',
          borderLeftWidth: '0px',
          borderBottomStyle: 'dotted',
          borderBottomWidth: '1px',
          // Mirror real Chromium: visible resolves 8% -> 4.85px, display:none returns unresolved "8%"
          paddingLeft: hiddenByChinese ? '8%' : '4.85px',
          paddingRight: hiddenByChinese ? '8%' : '4.85px',
          paddingTop: '0px',
          paddingBottom: '0px',
          fontSize: hiddenByChinese ? '0px' : '16px',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs(el, pseudo);
    });

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((t) => `译：${t}`),
      style: 'subtle',
    });

    try {
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        [pctTd, plainTd, markerLi].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(pctTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Training Data');
        expect(plainTd.querySelector('.lr-bilingual-block')).not.toBeNull();
        expect(markerLi.querySelector('.lr-bilingual-block')).not.toBeNull();
      });

      let removals = 0;
      const trackMo = new MutationObserver((list) => {
        for (const m of list) {
          for (const n of Array.from(m.removedNodes)) {
            if (n instanceof Element && n.classList.contains('lr-bilingual-block')) {
              removals += 1;
            }
          }
        }
      });
      trackMo.observe(pctTd, { childList: true });

      translator.setMode('chinese');
      await new Promise((r) => setTimeout(r, 80));

      // %-padded glossary button cell remains eligible and translated with 0 teardown cycles
      expect(isEligibleReadableElement(pctTd)).toBe(true);
      expect(pctTd.dataset.lrHiddenNested).toBe('true');
      expect(pctTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Training Data');
      expect(removals).toBe(0);
      expect(markerLi.style.getPropertyValue('--lr-source-font-size')).toBe('16px');

      trackMo.disconnect();
    } finally {
      translator.destroy();
      gcsSpy.mockRestore();
      styleEl.remove();
    }
  });

  it('suppresses self-triggered MutationObserver revalidation storms on Pure Chinese switch while still honoring genuine host style mutations', async () => {
    const styleEl = document.createElement('style');
    styleEl.textContent = `li { font-size: 16px; line-height: 24px; font-weight: 400; }`;
    document.head.appendChild(styleEl);

    document.body.innerHTML = `
      <main>
        <ul>
          <li id="mo-li-0">First list item describing isolated deployment environments.</li>
          <li id="mo-li-1">Second list item describing deterministic verification pipelines.</li>
          <li id="mo-li-2">Third list item describing zero-residue teardown contracts.</li>
        </ul>
      </main>
    `;
    const lis = [
      document.getElementById('mo-li-0')!,
      document.getElementById('mo-li-1')!,
      document.getElementById('mo-li-2')!,
    ];

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((_, idx) => `列表中文译文-${idx}`),
      style: 'subtle',
    });

    const origGcs = window.getComputedStyle.bind(window);
    let gcsCallsAfterSwitch = 0;
    try {
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        lis.map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(3);
      });

      translator.setMode('chinese');
      // Verify marker typography vars were actually written onto <li>
      expect(lis[0].style.getPropertyValue('--lr-source-font-size')).toBe('16px');
      // Start counting getComputedStyle calls ONLY AFTER synchronous setMode('chinese') returns
      const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        gcsCallsAfterSwitch += 1;
        return origGcs(el, pseudo);
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(gcsCallsAfterSwitch).toBe(0);
      gcsSpy.mockRestore();

      // Genuine host mutation (hiding li-0 via inline style) MUST still tear it down cleanly
      lis[0].style.display = 'none';
      await vi.waitFor(() => {
        expect(lis[0].querySelector('.lr-bilingual-block')).toBeNull();
        expect(lis[0].dataset.lrHiddenNested).toBeUndefined();
      });
      expect(lis[1].querySelector('.lr-bilingual-block')).not.toBeNull();
    } finally {
      translator.destroy();
      styleEl.remove();
    }
  });

  it('tears down translated glossary buttons when a head <link rel="stylesheet"> finishes loading via capture-phase load event (F-001)', async () => {
    const baseStyle = document.createElement('style');
    baseStyle.textContent = `
      .glossary-term {
        background-color: transparent;
        border: 0;
        border-bottom: 1px dotted #94a3b8;
        padding: 0;
      }
    `;
    document.head.appendChild(baseStyle);

    document.body.innerHTML = `
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-link-chrome"><button type="button" class="glossary-term link-styled-btn">Block Cipher</button></td>
              <td id="td-link-unaffected"><button type="button" class="glossary-term">Model Weights</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const linkTd = document.getElementById('td-link-chrome')!;
    const linkBtn = linkTd.querySelector('button')!;
    const unaffectedTd = document.getElementById('td-link-unaffected')!;
    let stylesheetLoaded = false;

    const origGcs = window.getComputedStyle.bind(window);
    const gcsSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((elt: Element, pseudo?: string | null): CSSStyleDeclaration => {
        const cs = origGcs(elt, pseudo);
        if (elt !== linkBtn || !stylesheetLoaded) {
          return cs;
        }
        return new Proxy(cs, {
          get(target, prop) {
            if (prop === 'backgroundColor') return 'rgb(37, 99, 235)';
            if (prop === 'paddingLeft') return '12px';
            if (prop === 'paddingRight') return '12px';
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

    let linkEl: HTMLLinkElement | null = null;
    let preloadEl: HTMLLinkElement | null = null;
    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((t) => `译：${t}`),
      style: 'subtle',
    });

    try {
      translator.setMode('chinese');
      const obs = observers[observers.length - 1];
      obs.callback(
        obs.elements.map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry)),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(linkTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');
        expect(linkTd.dataset.lrHiddenNested).toBe('true');
        expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Model Weights',
        );
      });

      // Inserting <link rel="stylesheet"> BEFORE styles load must keep the translation mounted
      linkEl = document.createElement('link');
      linkEl.rel = 'stylesheet';
      linkEl.href = 'https://example.com/buttons.css';
      document.head.appendChild(linkEl);

      await new Promise((r) => setTimeout(r, 30));
      expect(linkTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');
      expect(linkTd.dataset.lrHiddenNested).toBe('true');

      // Non-stylesheet <link rel="preload"> load event must not trigger teardown
      preloadEl = document.createElement('link');
      preloadEl.rel = 'preload';
      preloadEl.href = 'https://example.com/font.woff2';
      document.head.appendChild(preloadEl);
      preloadEl.dispatchEvent(new Event('load'));
      expect(linkTd.querySelector('.lr-bilingual-block')?.textContent).toBe('译：Block Cipher');

      // Stylesheet finishes loading and fires non-bubbling `load` with ZERO further DOM mutations
      stylesheetLoaded = true;
      linkEl.dispatchEvent(new Event('load'));

      expect(linkTd.querySelector('.lr-bilingual-block')).toBeNull();
      expect(linkTd.dataset.lrHiddenNested).toBeUndefined();
      expect(linkBtn.isConnected).toBe(true);
      expect(isEligibleReadableElement(linkTd)).toBe(false);
      expect(unaffectedTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
        '译：Model Weights',
      );
    } finally {
      translator.destroy();
      gcsSpy.mockRestore();
      linkEl?.remove();
      preloadEl?.remove();
      baseStyle.remove();
    }
  });

  it('rejects Update/Rename CRUD verbs on flat and glossary buttons and tears down when a second button is appended to a cell (F-002)', async () => {
    document.body.innerHTML = `
      <style>
        .flat-inline, .glossary-term {
          background-color: transparent;
          border: 0;
          border-bottom: 1px dotted #94a3b8;
          padding: 0;
        }
      </style>
      <main>
        <table>
          <tbody>
            <tr>
              <td id="td-flat-update"><button type="button" class="flat-inline">Update record</button></td>
              <td id="td-flat-rename"><button type="button" class="flat-inline">Rename item</button></td>
              <td id="td-aria-update"><button type="button" class="flat-inline" aria-label="Update record">Model Weights</button></td>
              <td id="td-aria-rename"><button type="button" class="flat-inline" aria-label="Rename item">Feature Stores</button></td>
              <td id="td-glossary-update"><button type="button" class="glossary-term">Update record</button></td>
              <td id="td-glossary-rename"><button type="button" class="glossary-term" aria-label="Rename item">Block Cipher</button></td>
              <td id="td-dynamic-second-btn"><button type="button" class="flat-inline">Feature Stores</button></td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((t) => `译：${t}`),
      style: 'subtle',
    });

    try {
      translator.setMode('chinese');
      const obs = observers[observers.length - 1];
      const observedIds = obs.elements.map((el) => el.id);

      const rejectedIds = [
        'td-flat-update',
        'td-flat-rename',
        'td-aria-update',
        'td-aria-rename',
        'td-glossary-update',
        'td-glossary-rename',
      ];
      for (const id of rejectedIds) {
        expect(observedIds).not.toContain(id);
        expect(isEligibleReadableElement(document.getElementById(id)!)).toBe(false);
      }

      const dynamicTd = document.getElementById('td-dynamic-second-btn')!;
      expect(observedIds).toContain('td-dynamic-second-btn');
      expect(isEligibleReadableElement(dynamicTd)).toBe(true);

      obs.callback(
        [{ target: dynamicTd, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(dynamicTd.querySelector('.lr-bilingual-block')?.textContent).toBe(
          '译：Feature Stores',
        );
        expect(dynamicTd.dataset.lrHiddenNested).toBe('true');
      });

      // Appending a second inline glossary button revokes eligibility and tears down the block
      const secondBtn = document.createElement('button');
      secondBtn.type = 'button';
      secondBtn.className = 'flat-inline';
      secondBtn.textContent = 'Model Weights';
      dynamicTd.append(' and ', secondBtn);

      await vi.waitFor(
        () => {
          expect(dynamicTd.querySelector('.lr-bilingual-block')).toBeNull();
          expect(dynamicTd.dataset.lrHiddenNested).toBeUndefined();
        },
        { timeout: 1200 },
      );
      expect(isEligibleReadableElement(dynamicTd)).toBe(false);
    } finally {
      translator.destroy();
    }
  });

  it('compensates both scrolled window and visible inner scroll pane while ignoring offscreen scrolled panes (F-003)', async () => {
    document.body.innerHTML = `
      <main>
        <p id="mw-p0">Window paragraph zero explains session boundaries.</p>
        <p id="mw-p1">Window paragraph one explains isolation layers.</p>
        <p id="mw-p2">Window paragraph two explains runtime metrics.</p>
        <div id="visible-pane" style="overflow-y: auto; height: 400px;">
          <p id="vp-p0">Visible pane paragraph zero describes routing policies.</p>
          <p id="vp-p1">Visible pane paragraph one describes failover rules.</p>
          <p id="vp-p2">Visible pane paragraph two describes health checks.</p>
        </div>
        <div id="offscreen-pane" style="overflow-y: auto; height: 600px;">
          <p id="op-p0">Offscreen pane paragraph zero should never be compensated.</p>
          <p id="op-p1">Offscreen pane paragraph one stays untouched offscreen.</p>
          <p id="op-p2">Offscreen pane paragraph two remains at original scrollTop.</p>
        </div>
      </main>
    `;

    const winPs = [
      document.getElementById('mw-p0')!,
      document.getElementById('mw-p1')!,
      document.getElementById('mw-p2')!,
    ];
    const visPane = document.getElementById('visible-pane')!;
    const visPs = [
      document.getElementById('vp-p0')!,
      document.getElementById('vp-p1')!,
      document.getElementById('vp-p2')!,
    ];
    const offPane = document.getElementById('offscreen-pane')!;
    const offPs = [
      document.getElementById('op-p0')!,
      document.getElementById('op-p1')!,
      document.getElementById('op-p2')!,
    ];

    const origInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const origScrollYDesc = Object.getOwnPropertyDescriptor(window, 'scrollY');
    const origScrollTo = window.scrollTo;

    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => 800 });
    let windowScrollY = 400;
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => windowScrollY });

    const callOrder: string[] = [];
    const windowScrollCalls: ScrollToOptions[] = [];
    window.scrollTo = vi.fn((opts?: ScrollToOptions | number, topArg?: number) => {
      callOrder.push('window');
      if (typeof opts === 'object' && opts !== null) {
        windowScrollCalls.push({ ...opts });
        if (typeof opts.top === 'number') windowScrollY = opts.top;
      } else if (typeof topArg === 'number') {
        windowScrollCalls.push({ top: topArg });
        windowScrollY = topArg;
      }
    }) as unknown as typeof window.scrollTo;

    Object.defineProperty(visPane, 'scrollHeight', { configurable: true, get: () => 1200 });
    Object.defineProperty(visPane, 'clientHeight', { configurable: true, get: () => 400 });
    let visPaneScrollTop = 200;
    Object.defineProperty(visPane, 'scrollTop', {
      configurable: true,
      get: () => visPaneScrollTop,
      set: (v: number) => {
        visPaneScrollTop = v;
      },
    });
    const visPaneCalls: ScrollToOptions[] = [];
    visPane.scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
      callOrder.push('visible-pane');
      if (typeof opts === 'object' && opts !== null) {
        visPaneCalls.push({ ...opts });
        if (typeof opts.top === 'number') visPaneScrollTop = opts.top;
      }
    }) as unknown as typeof visPane.scrollTo;
    vi.spyOn(visPane, 'getBoundingClientRect').mockImplementation(() => {
      const top = 600 - windowScrollY;
      return {
        top,
        bottom: top + 400,
        left: 0,
        right: 800,
        width: 800,
        height: 400,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });

    Object.defineProperty(offPane, 'scrollHeight', { configurable: true, get: () => 1200 });
    Object.defineProperty(offPane, 'clientHeight', { configurable: true, get: () => 600 });
    let offPaneScrollTop = 300;
    Object.defineProperty(offPane, 'scrollTop', {
      configurable: true,
      get: () => offPaneScrollTop,
      set: (v: number) => {
        offPaneScrollTop = v;
      },
    });
    const offPaneCalls: ScrollToOptions[] = [];
    offPane.scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
      callOrder.push('offscreen-pane');
      if (typeof opts === 'object' && opts !== null) {
        offPaneCalls.push({ ...opts });
        if (typeof opts.top === 'number') offPaneScrollTop = opts.top;
      }
    }) as unknown as typeof offPane.scrollTo;
    vi.spyOn(offPane, 'getBoundingClientRect').mockReturnValue({
      top: 2000,
      bottom: 2600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 2000,
      toJSON: () => ({}),
    } as DOMRect);

    const translator = new BilingualTranslator({
      translateBatch: async (texts) => texts.map((_, idx) => `多容器译文-${idx}`),
      style: 'subtle',
    });

    try {
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        [...winPs, ...visPs, ...offPs].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(9);
      });

      const winItems = winPs.flatMap((p) => [p, p.nextElementSibling as HTMLElement]);
      const visItems = visPs.flatMap((p) => [p, p.nextElementSibling as HTMLElement]);
      const offItems = offPs.flatMap((p) => [p, p.nextElementSibling as HTMLElement]);

      const mockFlowRects = (
        items: HTMLElement[],
        baseTop: () => number,
        scrollOffset: () => number,
      ) => {
        for (const item of items) {
          vi.spyOn(item, 'getBoundingClientRect').mockImplementation(() => {
            let flowTop = 0;
            for (const cur of items) {
              const hidden = cur.dataset.lrHiddenSource === 'true';
              const h = hidden ? 0 : 100;
              if (cur === item) {
                const top = baseTop() + flowTop - scrollOffset();
                return {
                  top,
                  bottom: top + h,
                  left: 0,
                  right: 800,
                  width: hidden ? 0 : 800,
                  height: h,
                  x: 0,
                  y: top,
                  toJSON: () => ({}),
                } as DOMRect;
              }
              flowTop += h;
            }
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
          });
        }
      };

      mockFlowRects(winItems, () => 0, () => windowScrollY);
      mockFlowRects(visItems, () => 600 - windowScrollY, () => visPaneScrollTop);
      mockFlowRects(offItems, () => 2000, () => offPaneScrollTop);

      // Initially: windowScrollY=400 -> winPs[2] at top=0; visPane top=200, visPaneScrollTop=200 -> visPs[1] at top=200 (0 inside pane)
      expect(winPs[2].getBoundingClientRect().top).toBe(0);
      expect(visPs[1].getBoundingClientRect().top - visPane.getBoundingClientRect().top).toBe(0);

      translator.setMode('chinese');
      expect(callOrder).toEqual(['window', 'visible-pane']);
      expect(windowScrollCalls).toEqual([{ top: 200, behavior: 'instant' }]);
      expect(visPaneCalls).toEqual([{ top: 100, behavior: 'instant' }]);
      expect(offPaneCalls).toHaveLength(0);
      expect(offPaneScrollTop).toBe(300);
      expect(winPs[2].nextElementSibling?.getBoundingClientRect().top).toBe(0);
      expect(
        visPs[1].nextElementSibling!.getBoundingClientRect().top -
          visPane.getBoundingClientRect().top,
      ).toBe(0);

      translator.setMode('bilingual');
      expect(callOrder).toEqual(['window', 'visible-pane', 'window', 'visible-pane']);
      expect(windowScrollCalls[1]).toEqual({ top: 400, behavior: 'instant' });
      expect(visPaneCalls[1]).toEqual({ top: 200, behavior: 'instant' });
      expect(offPaneCalls).toHaveLength(0);
      expect(offPaneScrollTop).toBe(300);
      expect(winPs[2].getBoundingClientRect().top).toBe(0);
      expect(visPs[1].getBoundingClientRect().top - visPane.getBoundingClientRect().top).toBe(0);
    } finally {
      translator.destroy();
      window.scrollTo = origScrollTo;
      if (origScrollYDesc) {
        Object.defineProperty(window, 'scrollY', origScrollYDesc);
      }
      if (origInnerHeightDesc) {
        Object.defineProperty(window, 'innerHeight', origInnerHeightDesc);
      }
    }
  });

  it('uses extension-owned identity for hidden markers and Shadow DOM styles while preserving genuine peek, mode switch, and teardown (F-007)', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const styleEl = document.createElement('style');
    styleEl.textContent = `${readFileSync(cssPath, 'utf8')}
      .host-css-hidden { display: none; }
    `;
    document.head.appendChild(styleEl);

    document.body.innerHTML = `
      <main>
        <div id="fake-hidden-src-wrap" class="host-css-hidden" data-lr-hidden-source="true">
          <p id="secret-src-p">PROTECTED_HIDDEN_SRC_SECRET Paragraph inside CSS-hidden lookalike source wrapper.</p>
        </div>
        <div id="fake-hidden-nested-wrap" class="host-css-hidden" data-lr-hidden-nested="true">
          <p id="secret-nested-p">PROTECTED_HIDDEN_NESTED_SECRET Paragraph inside CSS-hidden lookalike nested wrapper.</p>
        </div>
        <p id="visible-light-p">Visible light DOM paragraph should translate and support peek cleanly.</p>
        <ul>
          <li id="visible-light-li">Visible light DOM list item switches modes and peeks cleanly.</li>
        </ul>
        <div id="f007-shadow-host"></div>
      </main>
    `;

    const shadowHost = document.getElementById('f007-shadow-host')!;
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const hostFakeShadowStyle = document.createElement('style');
    hostFakeShadowStyle.setAttribute('data-lr-shadow-style', 'true');
    hostFakeShadowStyle.textContent = `.secret { display: none; }`;
    const shadowSecretP = document.createElement('p');
    shadowSecretP.id = 'shadow-secret-p';
    shadowSecretP.className = 'secret';
    shadowSecretP.textContent =
      'PROTECTED_SHADOW_SECRET Hidden by page style claiming data-lr-shadow-style.';
    const shadowVisibleP = document.createElement('p');
    shadowVisibleP.id = 'shadow-visible-p';
    shadowVisibleP.textContent =
      'Visible shadow paragraph should translate while respecting host secret exclusion.';
    const shadowDynamicWrap = document.createElement('div');
    shadowDynamicWrap.className = 'later-secret';
    const shadowDynamicP = document.createElement('p');
    shadowDynamicP.id = 'shadow-dynamic-p';
    shadowDynamicP.textContent =
      'Dynamic shadow paragraph becomes hidden when host mutates data-lr-shadow-style text.';
    shadowDynamicWrap.appendChild(shadowDynamicP);
    shadow.append(hostFakeShadowStyle, shadowSecretP, shadowVisibleP, shadowDynamicWrap);

    // Use a plain wrapper (without vi.fn `.mock`) so computeRootHasAuthorStyles exercises its real
    // ShadowRoot style inspection instead of short-circuiting on `'mock' in window.getComputedStyle`.
    const origGcs = window.getComputedStyle;
    window.getComputedStyle = ((elt: Element, pseudo?: string | null): CSSStyleDeclaration => {
      const cs = origGcs.call(window, elt, pseudo);
      const isHiddenByShadowRule =
        elt === shadowSecretP ||
        (elt === shadowDynamicWrap &&
          Boolean(hostFakeShadowStyle.textContent?.includes('.later-secret')));
      if (!isHiddenByShadowRule) {
        return cs;
      }
      return new Proxy(cs, {
        get(target, prop) {
          if (prop === 'display') return 'none';
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof window.getComputedStyle;

    const receivedBatches: Array<{ texts: string[]; contextBefore?: string }> = [];
    const translator = new BilingualTranslator({
      translateBatch: async (texts, _title, _signal, options) => {
        receivedBatches.push({ texts: [...texts], contextBefore: options?.contextBefore });
        return texts.map((t) => `译：${t}`);
      },
      style: 'subtle',
      requireTrustedRetryEvents: false,
    });

    try {
      translator.setMode('chinese');
      const obs = observers[observers.length - 1];
      const observedIds = obs.elements.map((el) => el.id);

      expect(observedIds).not.toContain('secret-src-p');
      expect(observedIds).not.toContain('secret-nested-p');
      expect(observedIds).not.toContain('shadow-secret-p');
      expect(observedIds).toContain('visible-light-p');
      expect(observedIds).toContain('visible-light-li');
      expect(observedIds).toContain('shadow-visible-p');
      expect(observedIds).toContain('shadow-dynamic-p');

      expect(isEligibleReadableElement(document.getElementById('secret-src-p')!)).toBe(false);
      expect(isEligibleReadableElement(document.getElementById('secret-nested-p')!)).toBe(false);
      expect(isEligibleReadableElement(shadowSecretP)).toBe(false);

      const lightP = document.getElementById('visible-light-p')!;
      const lightLi = document.getElementById('visible-light-li')!;

      // Translate lightP first so subsequent batch generates real `contextBefore`
      obs.callback(
        [{ target: lightP, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(
          (lightP.nextElementSibling as HTMLElement | null)?.dataset.lrLoading,
        ).toBe('false');
      });

      obs.callback(
        [lightLi, shadowVisibleP, shadowDynamicP].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
        expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(2);
      });

      expect(receivedBatches).toHaveLength(2);
      expect(receivedBatches[1].contextBefore).toContain('Visible light DOM paragraph');
      const allPayloadText = receivedBatches
        .flatMap((b) => [...b.texts, b.contextBefore ?? ''])
        .join('\n');
      expect(allPayloadText).not.toContain('PROTECTED_HIDDEN_SRC_SECRET');
      expect(allPayloadText).not.toContain('PROTECTED_HIDDEN_NESTED_SECRET');
      expect(allPayloadText).not.toContain('PROTECTED_SHADOW_SECRET');

      // LuminaRead injected its OWN separate <style>, leaving host fake style untouched
      const shadowStyles = Array.from(
        shadow.querySelectorAll<HTMLStyleElement>('style[data-lr-shadow-style="true"]'),
      );
      expect(shadowStyles).toHaveLength(2);
      expect(shadowStyles[0]).toBe(hostFakeShadowStyle);
      expect(shadowStyles[1].textContent).toContain('.lr-bilingual-block');

      // Mutating page-owned <style data-lr-shadow-style="true"> is NOT ignored by ViewportScheduler
      hostFakeShadowStyle.textContent = `.secret, .later-secret { display: none; }`;
      await vi.waitFor(
        () => {
          expect(shadowDynamicP.nextElementSibling).toBeNull();
          expect(shadowDynamicP.dataset.lrHiddenSource).toBeUndefined();
        },
        { timeout: 1200 },
      );

      // Genuine peek, mode switches, and teardown still work on owned Light/Shadow blocks
      expect(lightP.dataset.lrHiddenSource).toBe('true');
      expect(lightLi.dataset.lrHiddenNested).toBe('true');
      expect(shadowVisibleP.dataset.lrHiddenSource).toBe('true');

      const lightPBlock = lightP.nextElementSibling as HTMLElement;
      const lightLiBlock = lightLi.querySelector('.lr-bilingual-block') as HTMLElement;
      lightPBlock.querySelector<HTMLElement>('.lr-peek-source-btn')!.click();
      lightLiBlock.querySelector<HTMLElement>('.lr-peek-source-btn')!.click();
      expect(lightP.dataset.lrHiddenSource).toBeUndefined();
      expect(lightP.dataset.lrPeekingSource).toBe('true');
      expect(lightLi.dataset.lrHiddenNested).toBeUndefined();
      expect(lightLi.dataset.lrPeekingSource).toBe('true');

      // Toggle peek off restores owned hide markers
      lightPBlock.querySelector<HTMLElement>('.lr-peek-source-btn')!.click();
      lightLiBlock.querySelector<HTMLElement>('.lr-peek-source-btn')!.click();
      expect(lightP.dataset.lrHiddenSource).toBe('true');
      expect(lightLi.dataset.lrHiddenNested).toBe('true');

      // Mode switch bilingual <-> annotated <-> chinese cleans and restores owned markers
      translator.setMode('bilingual');
      expect(lightP.dataset.lrHiddenSource).toBeUndefined();
      expect(lightLi.dataset.lrHiddenNested).toBeUndefined();
      expect(shadowVisibleP.dataset.lrHiddenSource).toBeUndefined();

      translator.setMode('annotated');
      expect(lightPBlock.classList.contains('lr-annotated-block')).toBe(true);
      expect(lightP.dataset.lrHiddenSource).toBeUndefined();

      translator.setMode('chinese');
      expect(lightP.dataset.lrHiddenSource).toBe('true');
      expect(lightLi.dataset.lrHiddenNested).toBe('true');
      expect(shadowVisibleP.dataset.lrHiddenSource).toBe('true');

      // Teardown removes ONLY extension-owned blocks, markers, and shadow style; host decoys survive
      translator.destroy();
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(shadow.querySelectorAll('.lr-bilingual-block')).toHaveLength(0);
      expect(lightP.dataset.lrHiddenSource).toBeUndefined();
      expect(lightLi.dataset.lrHiddenNested).toBeUndefined();
      expect(shadowVisibleP.dataset.lrHiddenSource).toBeUndefined();

      expect(document.getElementById('fake-hidden-src-wrap')?.dataset.lrHiddenSource).toBe('true');
      expect(document.getElementById('fake-hidden-nested-wrap')?.dataset.lrHiddenNested).toBe(
        'true',
      );
      const remainingShadowStyles = Array.from(
        shadow.querySelectorAll<HTMLStyleElement>('style[data-lr-shadow-style="true"]'),
      );
      expect(remainingShadowStyles).toHaveLength(1);
      expect(remainingShadowStyles[0]).toBe(hostFakeShadowStyle);
      expect(hostFakeShadowStyle.isConnected).toBe(true);
      expect(hostFakeShadowStyle.textContent).toBe('.secret, .later-secret { display: none; }');
    } finally {
      window.getComputedStyle = origGcs;
      translator.destroy();
      styleEl.remove();
    }
  });

  it('excludes host-hidden direct children inside data-lr-hidden-nested li/td elements from contextBefore across consecutive batches in Chinese mode (F-007)', async () => {
    const cssPath = resolve(__dirname, '../../src/content/styles/page-markers.css');
    const styleEl = document.createElement('style');
    styleEl.textContent = `${readFileSync(cssPath, 'utf8')}
      .host-secret { display: none; }
    `;
    document.head.appendChild(styleEl);

    document.body.innerHTML = `
      <main>
        <ul>
          <li id="li-prev">Visible summary <span class="host-secret">TOP_SECRET_HOST_HIDDEN</span></li>
          <li id="li-next">Next list item waiting for translation.</li>
        </ul>
        <table>
          <tbody>
            <tr>
              <td id="td-prev">Visible glossary cell <span class="host-secret">TOP_SECRET_TD_HOST_HIDDEN</span></td>
              <td id="td-next">Next table cell waiting for translation.</td>
            </tr>
          </tbody>
        </table>
      </main>
    `;

    const liPrev = document.getElementById('li-prev')!;
    const liNext = document.getElementById('li-next')!;
    const tdPrev = document.getElementById('td-prev')!;
    const tdNext = document.getElementById('td-next')!;

    const receivedBatches: Array<{ texts: string[]; contextBefore?: string }> = [];
    const translator = new BilingualTranslator({
      translateBatch: async (texts, _title, _signal, options) => {
        receivedBatches.push({
          texts: [...texts],
          contextBefore: options?.contextBefore,
        });
        return texts.map((t) => `译：${t}`);
      },
      style: 'subtle',
    });

    try {
      // Step 1: Translate li-prev and td-prev in bilingual mode
      translator.setMode('bilingual');
      const obs = observers[observers.length - 1];
      obs.callback(
        [liPrev, tdPrev].map(
          (target) => ({ target, isIntersecting: true } as unknown as IntersectionObserverEntry),
        ),
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(liPrev.querySelector<HTMLElement>('.lr-bilingual-block')?.dataset.lrLoading).toBe(
          'false',
        );
        expect(tdPrev.querySelector<HTMLElement>('.lr-bilingual-block')?.dataset.lrLoading).toBe(
          'false',
        );
      });

      expect(receivedBatches).toHaveLength(1);
      expect(receivedBatches[0].texts).toEqual(['Visible summary', 'Visible glossary cell']);
      expect(receivedBatches[0].texts.join('\n')).not.toContain('TOP_SECRET_HOST_HIDDEN');
      expect(receivedBatches[0].texts.join('\n')).not.toContain('TOP_SECRET_TD_HOST_HIDDEN');

      // Step 2: Switch to Chinese mode so li-prev and td-prev carry owned data-lr-hidden-nested="true"
      translator.setMode('chinese');
      expect(liPrev.dataset.lrHiddenNested).toBe('true');
      expect(tdPrev.dataset.lrHiddenNested).toBe('true');

      // Step 3a: Intersect li-next so batch 2 builds contextBefore from li-prev
      obs.callback(
        [{ target: liNext, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(liNext.querySelector<HTMLElement>('.lr-bilingual-block')?.dataset.lrLoading).toBe(
          'false',
        );
      });

      expect(receivedBatches).toHaveLength(2);
      expect(receivedBatches[1].contextBefore).toContain('[Prev] Visible summary');
      expect(receivedBatches[1].contextBefore).not.toContain('TOP_SECRET_HOST_HIDDEN');

      // Step 3b: Intersect td-next so batch 3 builds contextBefore from td-prev
      obs.callback(
        [{ target: tdNext, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        expect(tdNext.querySelector<HTMLElement>('.lr-bilingual-block')?.dataset.lrLoading).toBe(
          'false',
        );
      });

      expect(receivedBatches).toHaveLength(3);
      expect(receivedBatches[2].contextBefore).toContain('[Prev] Visible glossary cell');
      expect(receivedBatches[2].contextBefore).not.toContain('TOP_SECRET_TD_HOST_HIDDEN');
      expect(receivedBatches[2].contextBefore).not.toContain('TOP_SECRET_HOST_HIDDEN');
    } finally {
      translator.destroy();
      styleEl.remove();
    }
  });

  it('excludes terminal provisional translations from [Prev ZH] contextBefore while keeping [Prev] and admitting accepted [Prev ZH] (F-008)', async () => {
    document.body.innerHTML = `
      <article>
        <p id="p-provisional">Workers must never bypass the 90-day audit policy.</p>
        <p id="p-next">Subsequent deployment guidelines apply across all clusters.</p>
      </article>
    `;

    const pProvisional = document.getElementById('p-provisional')!;
    const pNext = document.getElementById('p-next')!;

    // Step 1 & 2: Terminal provisional batch 1 followed by batch 2
    const provisionalBatches: Array<{ texts: string[]; contextBefore?: string }> = [];
    const provisionalTranslator = new BilingualTranslator({
      translateBatch: async (texts, _title, _signal, options) => {
        provisionalBatches.push({
          texts: [...texts],
          contextBefore: options?.contextBefore,
        });
        if (provisionalBatches.length === 1) {
          return {
            translations: ['工作节点会遵循审计策略执行。'],
            acceptanceTiers: ['provisional'],
            qualityStatuses: ['potential_ambiguity'],
          };
        }
        return {
          translations: ['后续部署指南适用于所有集群。'],
          acceptanceTiers: ['accepted'],
          qualityStatuses: ['facts_passed'],
        };
      },
      style: 'subtle',
    });

    try {
      provisionalTranslator.setMode('chinese');
      const obs = observers[observers.length - 1];
      obs.callback(
        [{ target: pProvisional, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        const block = pProvisional.nextElementSibling as HTMLElement | null;
        expect(block?.className).toBe('lr-bilingual-block');
        expect(block?.dataset.lrLoading).toBe('false');
      });

      const provBlock = pProvisional.nextElementSibling as HTMLElement;
      expect(provBlock.textContent).toContain('工作节点会遵循审计策略执行。');
      expect(provBlock.dataset.lrProvisional).toBe('true');
      expect(provBlock.dataset.lrAcceptanceTier).toBe('provisional');
      expect(provBlock.querySelector('.lr-block-retry-btn')?.textContent).toBe('重译此段');
      expect(pProvisional.dataset.lrHiddenSource).toBeUndefined();

      obs.callback(
        [{ target: pNext, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        const nextBlock = pNext.nextElementSibling as HTMLElement | null;
        expect(nextBlock?.className).toBe('lr-bilingual-block');
        expect(nextBlock?.dataset.lrLoading).toBe('false');
      });

      expect(provisionalBatches).toHaveLength(2);
      const provNextContext = provisionalBatches[1].contextBefore ?? '';
      expect(provNextContext).toContain(
        '[Prev] Workers must never bypass the 90-day audit policy.',
      );
      expect(provNextContext).not.toContain('[Prev ZH]');
      expect(provNextContext).not.toContain('工作节点会遵循审计策略执行。');
    } finally {
      provisionalTranslator.destroy();
    }

    // Step 3 (positive control): accepted result on p-provisional DOES seed [Prev ZH]
    const acceptedBatches: Array<{ texts: string[]; contextBefore?: string }> = [];
    const acceptedTranslator = new BilingualTranslator({
      translateBatch: async (texts, _title, _signal, options) => {
        acceptedBatches.push({
          texts: [...texts],
          contextBefore: options?.contextBefore,
        });
        if (acceptedBatches.length === 1) {
          return {
            translations: ['工作节点不得绕过 90 天审计策略。'],
            acceptanceTiers: ['accepted'],
            qualityStatuses: ['facts_passed'],
          };
        }
        return {
          translations: ['后续部署指南适用于所有集群。'],
          acceptanceTiers: ['accepted'],
          qualityStatuses: ['facts_passed'],
        };
      },
      style: 'subtle',
    });

    try {
      acceptedTranslator.setMode('chinese');
      const obs = observers[observers.length - 1];
      obs.callback(
        [{ target: pProvisional, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        const block = pProvisional.nextElementSibling as HTMLElement | null;
        expect(block?.className).toBe('lr-bilingual-block');
        expect(block?.dataset.lrLoading).toBe('false');
      });

      const acceptedBlock = pProvisional.nextElementSibling as HTMLElement;
      expect(acceptedBlock.dataset.lrProvisional).toBeUndefined();
      expect(acceptedBlock.dataset.lrAcceptanceTier).toBe('accepted');

      obs.callback(
        [{ target: pNext, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await vi.waitFor(() => {
        const nextBlock = pNext.nextElementSibling as HTMLElement | null;
        expect(nextBlock?.className).toBe('lr-bilingual-block');
        expect(nextBlock?.dataset.lrLoading).toBe('false');
      });

      expect(acceptedBatches).toHaveLength(2);
      const acceptedNextContext = acceptedBatches[1].contextBefore ?? '';
      expect(acceptedNextContext).toContain(
        '[Prev] Workers must never bypass the 90-day audit policy.',
      );
      expect(acceptedNextContext).toContain('[Prev ZH] 工作节点不得绕过 90 天审计策略。');
    } finally {
      acceptedTranslator.destroy();
    }
  });
});
