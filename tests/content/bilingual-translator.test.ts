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
});
