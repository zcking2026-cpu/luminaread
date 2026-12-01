import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BilingualTranslator, type BatchTranslateOptions } from '../../src/content/bilingual-translator';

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
        <p id="p-img"><img src="https://example.com/diagram.png" alt="network diagram" />This paragraph explains the architecture diagram shown above.</p>
      </article>
    `;

    const translateBatch = vi.fn(async (texts: string[]) => texts.map((t) => `译：${t}`));
    const translator = new BilingualTranslator({ translateBatch, style: 'subtle' });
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
});
