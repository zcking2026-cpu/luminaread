import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BilingualTranslator } from '../../src/content/bilingual-translator';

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
        <div id="short-div">Short leaf div text.</div>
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
    expect(observedIds).toEqual(['h1-en', 'h2-obj', 'h3-how', 'leaf-div', 'wrap-p']);
    expect(observedIds).not.toContain('nav-h2');
    expect(observedIds).not.toContain('h4-zh');
    expect(observedIds).not.toContain('h5-short');
    expect(observedIds).not.toContain('h6-mix');
    expect(observedIds).not.toContain('short-div');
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
      expect(getComputedStyle(document.getElementById('nested-zh')!).display).toBe('block');
    } finally {
      styleEl.remove();
    }
  });

  it('excludes li with interactive controls, code blocks, or nested lists while keeping inner prose and embedded media visible in chinese mode', async () => {
    document.body.innerHTML = `
      <article>
        <ul>
          <li id="li-btn">Step with action button <button type="button">Deploy Machine</button> should not be hidden.</li>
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
        <p id="p-img"><img src="https://example.com/diagram.png" alt="network diagram" />This paragraph explains the architecture diagram shown above.</p>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
    translator.setMode('chinese');

    const observedIds = observers[0].elements.map((el) => el.id);
    expect(observedIds).not.toContain('li-btn');
    expect(observedIds).not.toContain('li-pre');
    expect(observedIds).not.toContain('li-nested');
    expect(observedIds).not.toContain('li-wrap');
    expect(observedIds).toContain('li-inner');
    expect(observedIds).toContain('p-inner');
    expect(observedIds).toContain('p-img');

    observers[0].callback(
      observers[0].elements.map(
        (target) => ({ target, isIntersecting: true } as IntersectionObserverEntry),
      ),
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-bilingual-block')).toHaveLength(3);
    });

    const pImg = document.getElementById('p-img')!;
    expect(pImg.dataset.lrHiddenSource).toBeUndefined();
    expect(pImg.nextElementSibling?.getAttribute('data-lr-mode')).toBe('bilingual');
    expect(document.getElementById('li-inner')?.dataset.lrHiddenNested).toBe('true');
    expect(document.getElementById('p-inner')?.dataset.lrHiddenSource).toBe('true');

    translator.destroy();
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
});
