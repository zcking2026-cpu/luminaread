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
});
