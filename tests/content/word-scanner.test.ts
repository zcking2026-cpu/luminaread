import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WordScanner } from '../../src/content/word-scanner';
import type { WordEntry } from '../../src/shared/types/models';

function makeWord(lemma: string, inflections: string[] = []): WordEntry {
  return {
    id: `w_${lemma}`,
    lemma,
    displayWord: lemma,
    inflections: [lemma, ...inflections],
    muted: false,
    createdAt: 1000,
    updatedAt: 1000,
    senses: [
      {
        senseId: `s_${lemma}`,
        wordForm: lemma,
        contextMeaning: '测试释义',
        nuanceNote: '',
        otherSenses: [],
        distractors: [{ meaning: '干扰1', distinctionNote: '' }],
        originalSentence: 'Original.',
        surroundingParagraph: 'Original.',
        sourceUrl: 'https://a.com',
        sourceTitle: 'A',
        followUpHistory: [],
        masteryLevel: 0,
        encounterCount: 0,
        muted: false,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
  };
}

describe('WordScanner (DOM-safe zero-LLM scanning)', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <article>
        <p id="p1">The committee addressed the nuance early, and addressed it again later.</p>
        <pre><code>addressed nuance inside code must stay untouched</code></pre>
        <textarea>addressed inside textarea</textarea>
        <div contenteditable="true">nuance inside contenteditable</div>
        <div class="lr-bilingual-block">addressed inside bilingual block</div>
      </article>
    `;
  });

  it('matches lemma and inflections on first occurrence only, skips code/inputs/bilingual blocks, emits click payload, and restores DOM on clear', () => {
    const scanner = new WordScanner();
    const onClick = vi.fn();
    scanner.onMarkClick(onClick);

    const count = scanner.scan([
      makeWord('address', ['addressed', 'addressing']),
      makeWord('nuance', ['nuances']),
    ]);

    // Only 2 marks total (first occurrence of 'addressed' + first occurrence of 'nuance')
    expect(count).toBe(2);
    const marks = document.querySelectorAll<HTMLElement>('.lr-encounter-mark');
    expect(marks).toHaveLength(2);
    expect(marks[0].textContent).toBe('addressed');
    expect(marks[0].dataset.lrLemma).toBe('address');
    expect(marks[1].textContent).toBe('nuance');

    // Protected regions completely untouched
    expect(document.querySelector('code .lr-encounter-mark')).toBeNull();
    expect(document.querySelector('[contenteditable="true"] .lr-encounter-mark')).toBeNull();
    expect(document.querySelector('.lr-bilingual-block .lr-encounter-mark')).toBeNull();

    // Clicking mark fires callback with enclosing sentence
    marks[0].click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toMatchObject({
      lemma: 'address',
      wordForm: 'addressed',
      sentence: 'The committee addressed the nuance early, and addressed it again later.',
    });

    // Clear restores text cleanly
    scanner.clear();
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);
    expect(document.getElementById('p1')?.textContent).toBe(
      'The committee addressed the nuance early, and addressed it again later.',
    );
  });

  it('respects calm per-page mark density cap and skips nav, hidden, aria-hidden, and bare contenteditable nodes', () => {
    document.body.innerHTML = `
      <nav>word0 inside navigation should not consume the first occurrence</nav>
      <div hidden>word1 inside hidden drawer should be ignored</div>
      <div aria-hidden="true">word2 inside aria-hidden modal should be ignored</div>
      <div contenteditable>word3 inside bare contenteditable editor should be ignored</div>
      <article>
        <p>word0 and word1 and word2 and word3 in visible article.</p>
      </article>
    `;
    const scanner = new WordScanner();
    const count = scanner.scan([
      makeWord('word0'),
      makeWord('word1'),
      makeWord('word2'),
      makeWord('word3'),
    ]);
    expect(count).toBe(4);
    expect(document.querySelector('nav .lr-encounter-mark')).toBeNull();
    expect(document.querySelector('[hidden] .lr-encounter-mark')).toBeNull();
    expect(document.querySelector('[aria-hidden="true"] .lr-encounter-mark')).toBeNull();
    expect(document.querySelector('[contenteditable] .lr-encounter-mark')).toBeNull();
    expect(document.querySelectorAll('article .lr-encounter-mark')).toHaveLength(4);

    // Density cap check
    const words = Array.from({ length: 25 }, (_, i) => makeWord(`capword${i}`));
    document.body.innerHTML = `<p>${words.map((w) => w.lemma).join(' and ')}.</p>`;
    expect(scanner.scan(words)).toBeLessThanOrEqual(15);
  });

  it('accepts minimal ScanVocabularyEntry[] without requiring full WordEntry senses', () => {
    const scanner = new WordScanner();
    const onClick = vi.fn();
    scanner.onMarkClick(onClick);

    const count = scanner.scan([
      { lemma: 'address', inflections: ['addressed', 'addressing'] },
      { lemma: 'nuance', inflections: ['nuances'] },
    ]);

    expect(count).toBe(2);
    const marks = document.querySelectorAll<HTMLElement>('.lr-encounter-mark');
    expect(marks).toHaveLength(2);
    expect(marks[0].dataset.lrLemma).toBe('address');
    expect(marks[1].dataset.lrLemma).toBe('nuance');
    marks[0].click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0].lemma).toBe('address');
  });
});
