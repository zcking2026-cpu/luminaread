import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MAX_MARKS_PER_PAGE, WordScanner } from '../../src/content/word-scanner';
import type { ScanVocabularyEntry } from '../../src/shared/types/messages';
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
  const activeScanners: WordScanner[] = [];

  const trackScanner = (scanner: WordScanner): WordScanner => {
    activeScanners.push(scanner);
    return scanner;
  };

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

  afterEach(() => {
    while (activeScanners.length > 0) {
      activeScanners.pop()?.clear();
    }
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

  it('matches multi-word phrases longest-first, hyphenated words, and contractions while respecting punctuation boundaries', () => {
    document.body.innerHTML = `
      <article>
        <p id="phrase-p">Complex tasks break down into steps, trucks broke down nearby, take a break, test self-driving cars, and don’t hesitate.</p>
        <p id="punct-p">Do not break, down the hallway; instead break down carefully.</p>
      </article>
    `;

    const scanner = trackScanner(new WordScanner());
    const onClick = vi.fn();
    scanner.onMarkClick(onClick);

    const count = scanner.scan([
      makeWord('break'),
      makeWord('break down', ['broke down', 'breaking down']),
      makeWord('break down into'),
      makeWord('self-driving'),
      makeWord("don't"),
    ]);

    expect(count).toBe(5);
    const marks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(marks.map((el) => ({ text: el.textContent, lemma: el.dataset.lrLemma }))).toEqual([
      { text: 'break down into', lemma: 'break down into' },
      { text: 'broke down', lemma: 'break down' },
      { text: 'break', lemma: 'break' },
      { text: 'self-driving', lemma: 'self-driving' },
      { text: 'don’t', lemma: "don't" },
    ]);

    marks[0].click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toMatchObject({
      lemma: 'break down into',
      wordForm: 'break down into',
    });

    // Punctuation between phrase tokens must NOT trigger a multi-word match
    const punctContainer = document.getElementById('punct-p')!;
    const punctScanner = trackScanner(new WordScanner());
    const punctCount = punctScanner.scan([makeWord('break down')], punctContainer);
    expect(punctCount).toBe(1);
    const punctMarks = punctContainer.querySelectorAll<HTMLElement>('.lr-encounter-mark');
    expect(punctMarks).toHaveLength(1);
    expect(punctMarks[0].textContent).toBe('break down');
    expect(punctContainer.textContent).toBe(
      'Do not break, down the hallway; instead break down carefully.',
    );
  });

  it('incrementally marks dynamically appended SPA nodes without duplicating existing marks, ignores extension blocks, handles markSolved, and auto-disconnects at cap', async () => {
    const flushMutations = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    const scanner = trackScanner(new WordScanner());
    const onClick = vi.fn();
    scanner.onMarkClick(onClick);

    const initialCount = scanner.scan([
      makeWord('address', ['addressed']),
      makeWord('nuance'),
      makeWord('resilient'),
      makeWord('pragmatic'),
      makeWord('break down', ['broke down']),
    ]);
    expect(initialCount).toBe(2);

    const initialMarks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(initialMarks).toHaveLength(2);
    const [initialAddressEl, initialNuanceEl] = initialMarks;

    // Appending inside #luminaread-root and .lr-bilingual-block must be ignored
    const extRoot = document.createElement('div');
    extRoot.id = 'luminaread-root';
    extRoot.textContent = 'resilient pragmatic break down';
    document.body.appendChild(extRoot);

    const bilingualBlock = document.createElement('div');
    bilingualBlock.className = 'lr-bilingual-block';
    bilingualBlock.textContent = 'resilient pragmatic break down';
    document.body.appendChild(bilingualBlock);

    await flushMutations();
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(2);
    expect(extRoot.querySelector('.lr-encounter-mark')).toBeNull();
    expect(bilingualBlock.querySelector('.lr-encounter-mark')).toBeNull();

    // Appending dynamic SPA article content incrementally marks ONLY new due words
    const article = document.querySelector('article')!;
    const dynamicP = document.createElement('p');
    dynamicP.id = 'p-dynamic';
    dynamicP.textContent =
      'A resilient design will not break down even after addressed repeatedly.';
    article.appendChild(dynamicP);

    await flushMutations();

    const afterAppendMarks = Array.from(
      document.querySelectorAll<HTMLElement>('.lr-encounter-mark'),
    );
    expect(afterAppendMarks).toHaveLength(4);
    // Existing marks remain the exact same DOM elements (not rescanned or duplicated)
    expect(afterAppendMarks[0]).toBe(initialAddressEl);
    expect(afterAppendMarks[1]).toBe(initialNuanceEl);
    expect(afterAppendMarks[2].dataset.lrLemma).toBe('resilient');
    expect(afterAppendMarks[3].dataset.lrLemma).toBe('break down');
    expect(dynamicP.querySelectorAll('[data-lr-lemma="address"]')).toHaveLength(0);

    afterAppendMarks[2].click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toMatchObject({
      lemma: 'resilient',
      wordForm: 'resilient',
    });

    // markSolved unwraps cleanly without observer loops and blocks future incremental matches
    scanner.markSolved('resilient');
    await flushMutations();
    expect(document.querySelector('[data-lr-lemma="resilient"]')).toBeNull();
    expect(dynamicP.textContent).toBe(
      'A resilient design will not break down even after addressed repeatedly.',
    );

    const dynamicP2 = document.createElement('p');
    dynamicP2.textContent = 'Another resilient approach stays pragmatic under pressure.';
    article.appendChild(dynamicP2);

    await flushMutations();
    expect(dynamicP2.querySelector('[data-lr-lemma="resilient"]')).toBeNull();
    expect(dynamicP2.querySelector('[data-lr-lemma="pragmatic"]')?.textContent).toBe('pragmatic');

    // clear() disconnects observer so later DOM mutations produce zero marks
    scanner.clear();
    const afterClearP = document.createElement('p');
    afterClearP.textContent = 'pragmatic nuance addressed break down';
    article.appendChild(afterClearP);
    await flushMutations();
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);

    // Observer auto-disconnects once totalMarks reaches MAX_MARKS_PER_PAGE
    const capWords = Array.from({ length: MAX_MARKS_PER_PAGE + 5 }, (_, i) =>
      makeWord(`dynword${i}`),
    );
    document.body.innerHTML = `<article><p>${capWords
      .slice(0, MAX_MARKS_PER_PAGE - 1)
      .map((w) => w.lemma)
      .join(' ')}</p></article>`;

    const capScanner = trackScanner(new WordScanner());
    expect(capScanner.scan(capWords)).toBe(MAX_MARKS_PER_PAGE - 1);

    const overflowP = document.createElement('p');
    overflowP.textContent = capWords
      .slice(MAX_MARKS_PER_PAGE - 1)
      .map((w) => w.lemma)
      .join(' ');
    document.querySelector('article')!.appendChild(overflowP);

    await flushMutations();
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE);

    const postCapP = document.createElement('p');
    postCapP.textContent = capWords[capWords.length - 1].lemma;
    document.querySelector('article')!.appendChild(postCapP);
    await flushMutations();
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE);
  });

  it('scales cleanly to 5,000 due words against a 10,000-word DOM document and respects MAX_MARKS_PER_PAGE', () => {
    const vocab: ScanVocabularyEntry[] = [];
    for (let i = 0; i < 4500; i += 1) {
      vocab.push({
        lemma: `vocabterm${i}`,
        inflections: [`vocabterm${i}ed`, `vocabterm${i}ing`],
      });
    }
    for (let i = 0; i < 500; i += 1) {
      vocab.push({
        lemma: `phrasestart${i} phraseend${i}`,
        inflections: [`phrasestart${i}ed phraseend${i}`],
      });
    }
    expect(vocab).toHaveLength(5000);

    // 100 paragraphs x 100 words = 10,000 words; place matches in the last paragraphs
    // so the scanner must traverse almost the entire document before hitting the cap.
    const fillerParagraph = Array.from({ length: 100 }, (_, j) => `plainword${j % 50}`).join(' ');
    const article = document.createElement('article');
    for (let p = 0; p < 98; p += 1) {
      const el = document.createElement('p');
      el.textContent = `${fillerParagraph}.`;
      article.appendChild(el);
    }

    const hitParagraph1 = document.createElement('p');
    const tailWords1 = Array.from({ length: 10 }, (_, k) => `vocabterm${4400 + k}ed`);
    const tailPhrases = Array.from({ length: 10 }, (_, k) => `phrasestart${400 + k} phraseend${400 + k}`);
    hitParagraph1.textContent = `${fillerParagraph.split(' ').slice(0, 70).join(' ')} ${tailWords1.join(' ')} ${tailPhrases.join(' ')}.`;
    article.appendChild(hitParagraph1);

    const hitParagraph2 = document.createElement('p');
    const tailWords2 = Array.from({ length: 10 }, (_, k) => `vocabterm${4450 + k}ing`);
    hitParagraph2.textContent = `${fillerParagraph.split(' ').slice(0, 90).join(' ')} ${tailWords2.join(' ')}.`;
    article.appendChild(hitParagraph2);

    document.body.innerHTML = '';
    document.body.appendChild(article);

    const scanner = trackScanner(new WordScanner());
    const startMs = performance.now();
    const count = scanner.scan(vocab, article);
    const elapsedMs = performance.now() - startMs;

    expect(count).toBe(MAX_MARKS_PER_PAGE);
    expect(article.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE);
    expect(elapsedMs).toBeLessThan(200);
  });
});
