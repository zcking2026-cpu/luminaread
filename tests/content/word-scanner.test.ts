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
    const scanner = trackScanner(new WordScanner());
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
    const scanner = trackScanner(new WordScanner());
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
    const scanner = trackScanner(new WordScanner());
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

  it('falls back to shorter phrases and single words within the same text node once the longest match is consumed', () => {
    document.body.innerHTML = `
      <article>
        <p id="fallback-p">First break down into steps, second break down into pieces, third break down now, fourth break.</p>
      </article>
    `;

    const scanner = trackScanner(new WordScanner());
    const count = scanner.scan([
      makeWord('break'),
      makeWord('break down'),
      makeWord('break down into'),
    ]);

    expect(count).toBe(3);
    const marks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(marks.map((el) => ({ text: el.textContent, lemma: el.dataset.lrLemma }))).toEqual([
      { text: 'break down into', lemma: 'break down into' },
      { text: 'break down', lemma: 'break down' },
      { text: 'break', lemma: 'break' },
    ]);
  });

  it('handles 3,000 shared-prefix multi-word phrases in linear time without O(text * V) slowdown (F-006)', () => {
    const vocab: ScanVocabularyEntry[] = [];
    for (let i = 1; i <= 3000; i += 1) {
      const suffix = String(i).padStart(4, '0');
      vocab.push({
        lemma: `take alpha${suffix}`,
        inflections: [],
      });
    }
    expect(vocab).toHaveLength(3000);

    const repeatedNearMiss = Array.from({ length: 600 }, () => 'take something').join(' ');
    const article = document.createElement('article');
    const p = document.createElement('p');
    p.textContent = `${repeatedNearMiss} and finally take alpha2999 here.`;
    article.appendChild(p);
    document.body.innerHTML = '';
    document.body.appendChild(article);

    const scanner = trackScanner(new WordScanner());
    const startMs = performance.now();
    const count = scanner.scan(vocab, article);
    const elapsedMs = performance.now() - startMs;

    expect(count).toBe(1);
    const marks = article.querySelectorAll<HTMLElement>('.lr-encounter-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe('take alpha2999');
    expect(marks[0].dataset.lrLemma).toBe('take alpha2999');
    expect(elapsedMs).toBeLessThan(150);
  });

  it('handles repeated long-prefix near-misses in linear time with zero quadratic backtracking (F-006)', () => {
    const vocab: ScanVocabularyEntry[] = [
      { lemma: 'alpha beta gamma delta epsilon target', inflections: [] },
      { lemma: 'alpha beta gamma delta omega', inflections: [] },
      { lemma: 'beta gamma delta epsilon zeta', inflections: [] },
    ];

    const repeatedPrefix = Array.from({ length: 500 }, () => 'alpha beta gamma delta epsilon').join(
      ' ',
    );
    const article = document.createElement('article');
    const p = document.createElement('p');
    p.textContent = `${repeatedPrefix} alpha beta gamma delta epsilon target.`;
    article.appendChild(p);
    document.body.innerHTML = '';
    document.body.appendChild(article);

    const scanner = trackScanner(new WordScanner());
    const startMs = performance.now();
    const count = scanner.scan(vocab, article);
    const elapsedMs = performance.now() - startMs;

    expect(count).toBe(1);
    const marks = article.querySelectorAll<HTMLElement>('.lr-encounter-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe('alpha beta gamma delta epsilon target');
    expect(marks[0].dataset.lrLemma).toBe('alpha beta gamma delta epsilon target');
    expect(elapsedMs).toBeLessThan(150);
  });

  it('incrementally scans in-place characterData textNode.data mutations without duplicate marks or self-mutation loops (F-007)', async () => {
    const flushMutations = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    document.body.innerHTML = `
      <article>
        <p id="p-pre">Already marked nuance here.</p>
        <p id="p-live">Initial plain placeholder text.</p>
        <pre><code id="code-live">Initial code placeholder text.</code></pre>
      </article>
      <div id="luminaread-root">Extension UI placeholder text.</div>
      <div class="lr-bilingual-block">Bilingual block placeholder text.</div>
    `;

    const scanner = trackScanner(new WordScanner());
    const initialCount = scanner.scan([
      makeWord('nuance'),
      makeWord('resilient'),
      makeWord('pragmatic'),
    ]);
    expect(initialCount).toBe(1);

    const liveP = document.getElementById('p-live')!;
    const liveTextNode = liveP.firstChild as Text;
    expect(liveTextNode.nodeType).toBe(Node.TEXT_NODE);

    // Count MutationObserver callbacks fired on article to guard against infinite self-loops
    let observedCallbackCount = 0;
    const loopGuardObserver = new MutationObserver(() => {
      observedCallbackCount += 1;
    });
    loopGuardObserver.observe(liveP, { childList: true, subtree: true, characterData: true });

    try {
      // Mutate skipped regions in-place: must remain unmarked
      (document.getElementById('code-live')!.firstChild as Text).data =
        'Code now contains resilient pragmatic';
      (document.getElementById('luminaread-root')!.firstChild as Text).data =
        'Extension now contains resilient pragmatic';
      (document.querySelector('.lr-bilingual-block')!.firstChild as Text).data =
        'Bilingual now contains resilient pragmatic';

      // Mutate eligible Text node in-place via characterData
      liveTextNode.data = 'Now contains resilient nuance';

      await flushMutations();

      // 'nuance' was already marked in #p-pre, so ONLY 'resilient' should be newly marked in #p-live
      const allMarks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
      expect(allMarks).toHaveLength(2);
      expect(allMarks.map((m) => m.dataset.lrLemma)).toEqual(['nuance', 'resilient']);

      const liveMarks = liveP.querySelectorAll<HTMLElement>('.lr-encounter-mark');
      expect(liveMarks).toHaveLength(1);
      expect(liveMarks[0].textContent).toBe('resilient');
      expect(liveP.textContent).toBe('Now contains resilient nuance');

      // Protected / extension regions remained completely untouched
      expect(document.querySelector('code .lr-encounter-mark')).toBeNull();
      expect(document.querySelector('#luminaread-root .lr-encounter-mark')).toBeNull();
      expect(document.querySelector('.lr-bilingual-block .lr-encounter-mark')).toBeNull();

      // Ensure no runaway mutation loop occurs across subsequent microtasks
      const countAfterFirstSettle = observedCallbackCount;
      await flushMutations();
      await flushMutations();
      expect(observedCallbackCount).toBe(countAfterFirstSettle);

      // Subsequent characterData mutation on remaining trailing text node marks 'pragmatic' cleanly
      const trailingText = liveMarks[0].nextSibling as Text;
      expect(trailingText.nodeType).toBe(Node.TEXT_NODE);
      trailingText.data = ' nuance and pragmatic insight';

      await flushMutations();

      const finalMarks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
      expect(finalMarks.map((m) => m.dataset.lrLemma)).toEqual([
        'nuance',
        'resilient',
        'pragmatic',
      ]);
      expect(liveP.textContent).toBe('Now contains resilient nuance and pragmatic insight');
    } finally {
      loopGuardObserver.disconnect();
    }
  });

  it('preserves exact leftmost-longest selection, rewind, punctuation reset, and trailing matches across overlapping phrase edge cases (F-006)', () => {
    // 1) Longer leftmost phrase "a b c" beats interior shorter word "b"
    {
      document.body.innerHTML = `<article><p id="case1">alpha beta gamma</p></article>`;
      const scanner = trackScanner(new WordScanner());
      const count = scanner.scan([makeWord('beta'), makeWord('alpha beta gamma')]);
      expect(count).toBe(1);
      const marks = Array.from(document.querySelectorAll<HTMLElement>('#case1 .lr-encounter-mark'));
      expect(marks.map((m) => ({ text: m.textContent, lemma: m.dataset.lrLemma }))).toEqual([
        { text: 'alpha beta gamma', lemma: 'alpha beta gamma' },
      ]);
    }

    // 2) Failed longer phrase "a b c" on "a b d" commits "a" and rewinds to still match "b"
    {
      document.body.innerHTML = `<article><p id="case2">alpha beta delta</p></article>`;
      const scanner = trackScanner(new WordScanner());
      const count = scanner.scan([
        makeWord('alpha'),
        makeWord('beta'),
        makeWord('alpha beta gamma'),
      ]);
      expect(count).toBe(2);
      const marks = Array.from(document.querySelectorAll<HTMLElement>('#case2 .lr-encounter-mark'));
      expect(marks.map((m) => ({ text: m.textContent, lemma: m.dataset.lrLemma }))).toEqual([
        { text: 'alpha', lemma: 'alpha' },
        { text: 'beta', lemma: 'beta' },
      ]);
    }

    // 3) Punctuation boundary commits pending shorter candidate, rewinds across interior tokens, and resets state
    {
      document.body.innerHTML = `<article><p id="case3">alpha beta, delta</p></article>`;
      const scanner = trackScanner(new WordScanner());
      const count = scanner.scan([
        makeWord('alpha'),
        makeWord('beta'),
        makeWord('delta'),
        makeWord('alpha beta gamma'),
      ]);
      expect(count).toBe(3);
      const marks = Array.from(document.querySelectorAll<HTMLElement>('#case3 .lr-encounter-mark'));
      expect(marks.map((m) => ({ text: m.textContent, lemma: m.dataset.lrLemma }))).toEqual([
        { text: 'alpha', lemma: 'alpha' },
        { text: 'beta', lemma: 'beta' },
        { text: 'delta', lemma: 'delta' },
      ]);
      expect(document.getElementById('case3')?.textContent).toBe('alpha beta, delta');
    }

    // 4) Trailing candidate after an earlier shorter commit when maxPhraseTokens exceeds text length
    {
      document.body.innerHTML = `<article><p id="case4">take care resilient</p></article>`;
      const scanner = trackScanner(new WordScanner());
      const count = scanner.scan([
        makeWord('take care'),
        makeWord('resilient'),
        makeWord('take care alpha beta gamma'),
      ]);
      expect(count).toBe(2);
      const marks = Array.from(document.querySelectorAll<HTMLElement>('#case4 .lr-encounter-mark'));
      expect(marks.map((m) => ({ text: m.textContent, lemma: m.dataset.lrLemma }))).toEqual([
        { text: 'take care', lemma: 'take care' },
        { text: 'resilient', lemma: 'resilient' },
      ]);
    }

    // 5) Mid-node MAX_MARKS_PER_PAGE cap stops immediately after remainingMarks without over-marking
    {
      const priorWords = Array.from({ length: MAX_MARKS_PER_PAGE - 1 }, (_, i) => `preword${i}`);
      const tailWords = ['tailalpha', 'tailbeta', 'tailgamma', 'taildelta'];
      document.body.innerHTML = `
        <article>
          <p id="prior-p">${priorWords.join(' ')}</p>
          <p id="tail-p">${tailWords.join(' ')}</p>
        </article>
      `;
      const scanner = trackScanner(new WordScanner());
      const count = scanner.scan([...priorWords, ...tailWords].map((w) => makeWord(w)));
      expect(count).toBe(MAX_MARKS_PER_PAGE);
      const tailMarks = Array.from(
        document.querySelectorAll<HTMLElement>('#tail-p .lr-encounter-mark'),
      );
      expect(tailMarks).toHaveLength(1);
      expect(tailMarks[0].dataset.lrLemma).toBe('tailalpha');
    }
  });

  it('bounds dense overlapping output selection by MAX_MARKS_PER_PAGE independently of total overlapping matches (F-006)', () => {
    const cycleLen = 32;
    const cycleTokens = Array.from({ length: cycleLen }, (_, idx) => `dense${idx}`);

    // Register 32 nested overlapping phrases starting at every offset (1,024 distinct lemmas total),
    // so every token after position 30 matches 32 overlapping phrases simultaneously.
    const vocab: ScanVocabularyEntry[] = [];
    for (let offset = 0; offset < cycleLen; offset += 1) {
      for (let len = 1; len <= cycleLen; len += 1) {
        const phraseTokens: string[] = [];
        for (let k = 0; k < len; k += 1) {
          phraseTokens.push(cycleTokens[(offset + k) % cycleLen]);
        }
        vocab.push({
          lemma: phraseTokens.join(' '),
          inflections: [],
        });
      }
    }
    expect(vocab.length).toBe(1024);

    // 125 cycles x 32 tokens = 4,000 tokens (> 120,000 theoretical overlapping matches)
    const repeatedTokens: string[] = [];
    for (let rep = 0; rep < 125; rep += 1) {
      repeatedTokens.push(...cycleTokens);
    }
    expect(repeatedTokens).toHaveLength(4000);

    const article = document.createElement('article');
    const denseP = document.createElement('p');
    denseP.textContent = repeatedTokens.join(' ');
    article.appendChild(denseP);
    document.body.innerHTML = '';
    document.body.appendChild(article);

    const scanner = trackScanner(new WordScanner());
    const startMs = performance.now();
    const count = scanner.scan(vocab, article);
    const elapsedMs = performance.now() - startMs;

    expect(count).toBe(MAX_MARKS_PER_PAGE);
    const marks = Array.from(article.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(marks).toHaveLength(MAX_MARKS_PER_PAGE);

    // Verify exact leftmost-longest selection + lemma deduplication across the 15 marks
    const expectedLemmas: string[] = [];
    const seen = new Set<string>();
    let cursor = 0;
    for (let m = 0; m < MAX_MARKS_PER_PAGE; m += 1) {
      const offset = cursor % cycleLen;
      let pickedLen = cycleLen;
      let pickedLemma = '';
      while (pickedLen >= 1) {
        const candidate = Array.from(
          { length: pickedLen },
          (_, k) => cycleTokens[(offset + k) % cycleLen],
        ).join(' ');
        if (!seen.has(candidate)) {
          pickedLemma = candidate;
          break;
        }
        pickedLen -= 1;
      }
      seen.add(pickedLemma);
      expectedLemmas.push(pickedLemma);
      cursor += pickedLen;
    }

    expect(marks.map((m) => m.dataset.lrLemma)).toEqual(expectedLemmas);
    expect(new Set(marks.map((m) => m.dataset.lrLemma)).size).toBe(MAX_MARKS_PER_PAGE);
    expect(elapsedMs).toBeLessThan(100);

    // Also verify amortized O(1) dictLink path compression across 4,000 tokens and active-fallback after deactivated layers
    {
      const chainLen = 35;
      const chainTokens = Array.from({ length: chainLen }, (_, idx) => `layer${idx}`);
      const compressedVocab: ScanVocabularyEntry[] = [];

      // 14 lemmas consumed in preP whose multi-word inflections populate a 34-layer deactivated dictLink chain
      for (let d = 0; d < 14; d += 1) {
        const inflections: string[] = [];
        for (let len = 2 + d; len <= chainLen; len += 14) {
          inflections.push(chainTokens.slice(chainLen - len).join(' '));
        }
        compressedVocab.push({ lemma: `deact${d}`, inflections });
      }
      compressedVocab.push({ lemma: 'tailtarget', inflections: [] });

      const fillerRepeat = Array.from({ length: 114 }, () => chainTokens.join(' ')).join(' ');
      const compressedArticle = document.createElement('article');
      const preP = document.createElement('p');
      preP.textContent = Array.from({ length: 14 }, (_, d) => `deact${d}`).join(' ');
      const bodyP = document.createElement('p');
      bodyP.textContent = `${fillerRepeat} tailtarget`;
      compressedArticle.appendChild(preP);
      compressedArticle.appendChild(bodyP);
      document.body.innerHTML = '';
      document.body.appendChild(compressedArticle);

      const compressedScanner = trackScanner(new WordScanner());
      const t2Start = performance.now();
      const marked = compressedScanner.scan(compressedVocab, compressedArticle);
      const t2Elapsed = performance.now() - t2Start;

      expect(marked).toBe(MAX_MARKS_PER_PAGE);
      const bodyMarks = Array.from(bodyP.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
      expect(bodyMarks.map((m) => m.dataset.lrLemma)).toEqual(['tailtarget']);
      expect(t2Elapsed).toBeLessThan(100);
    }

    // Verify dictLink skips 14 deactivated suffix layers and selects the longest remaining active suffix
    {
      const chainLen = 20;
      const chainTokens = Array.from({ length: chainLen }, (_, idx) => `sublayer${idx}`);
      const suffixVocab: ScanVocabularyEntry[] = [];
      for (let len = 1; len <= chainLen; len += 1) {
        suffixVocab.push({
          lemma: chainTokens.slice(chainLen - len).join(' '),
          inflections: [],
        });
      }

      const suffixArticle = document.createElement('article');
      const preP = document.createElement('p');
      // Consume the top 14 longest suffixes (lengths 7..20) in preP
      preP.textContent = suffixVocab
        .slice(6, chainLen)
        .map((v) => v.lemma)
        .join(', ');
      const bodyP = document.createElement('p');
      bodyP.textContent = chainTokens.join(' ');
      suffixArticle.appendChild(preP);
      suffixArticle.appendChild(bodyP);
      document.body.innerHTML = '';
      document.body.appendChild(suffixArticle);

      const suffixScanner = trackScanner(new WordScanner());
      const marked = suffixScanner.scan(suffixVocab, suffixArticle);
      expect(marked).toBe(MAX_MARKS_PER_PAGE);
      const bodyMarks = Array.from(bodyP.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
      expect(bodyMarks).toHaveLength(1);
      // Longest remaining active suffix after lengths 7..20 were deactivated is length 6
      expect(bodyMarks[0].dataset.lrLemma).toBe(chainTokens.slice(chainLen - 6).join(' '));
    }
  });

  it('invalidates stale encounter mark when its contained text changes externally via characterData, releases old lemma, and freshly marks new word within MAX_MARKS_PER_PAGE (F-011)', async () => {
    const flushMutations = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    document.body.innerHTML = `
      <article>
        <p id="p-mutate">A resilient design adapts smoothly under pressure.</p>
      </article>
    `;

    const scanner = trackScanner(new WordScanner());
    const onClick = vi.fn();
    scanner.onMarkClick(onClick);

    const initialCount = scanner.scan([
      makeWord('resilient'),
      makeWord('nuanced'),
    ]);
    expect(initialCount).toBe(1);

    const staleMark = document.querySelector<HTMLElement>('.lr-encounter-mark');
    expect(staleMark).not.toBeNull();
    expect(staleMark?.textContent).toBe('resilient');
    expect(staleMark?.dataset.lrLemma).toBe('resilient');

    // Page JS mutates the text node inside the existing .lr-encounter-mark externally
    const innerTextNode = staleMark!.firstChild as Text;
    expect(innerTextNode.nodeType).toBe(Node.TEXT_NODE);
    innerTextNode.data = 'nuanced';

    await flushMutations();

    // Old stale mark is unwrapped/disconnected and replaced by a fresh mark for 'nuanced'
    expect(staleMark?.isConnected).toBe(false);
    expect(document.querySelector('[data-lr-lemma="resilient"]')).toBeNull();

    const freshMarks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(freshMarks).toHaveLength(1);
    expect(freshMarks[0].textContent).toBe('nuanced');
    expect(freshMarks[0].dataset.lrLemma).toBe('nuanced');
    expect(document.getElementById('p-mutate')?.textContent).toBe(
      'A nuanced design adapts smoothly under pressure.',
    );

    // Click handler reflects the new 'nuanced' mark rather than stale 'resilient'
    freshMarks[0].click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toMatchObject({
      lemma: 'nuanced',
      wordForm: 'nuanced',
    });

    // Old lemma ('resilient') was released and can now be marked in newly added content
    const reappearP = document.createElement('p');
    reappearP.id = 'p-reappear';
    reappearP.textContent = 'A resilient fallback recovers cleanly.';
    document.querySelector('article')!.appendChild(reappearP);

    await flushMutations();

    const afterReappearMarks = Array.from(
      document.querySelectorAll<HTMLElement>('.lr-encounter-mark'),
    );
    expect(afterReappearMarks).toHaveLength(2);
    expect(reappearP.querySelector<HTMLElement>('.lr-encounter-mark')?.dataset.lrLemma).toBe(
      'resilient',
    );

    // Respects MAX_MARKS_PER_PAGE cap even when mutating a mark at the page limit
    const capWords = Array.from({ length: MAX_MARKS_PER_PAGE }, (_, i) => makeWord(`capterm${i}`));
    capWords.push(makeWord('replacement'));
    document.body.innerHTML = `
      <article>
        <p id="p-cap">${capWords
          .slice(0, MAX_MARKS_PER_PAGE)
          .map((w) => w.lemma)
          .join(' ')}</p>
      </article>
    `;
    const capScanner = trackScanner(new WordScanner());
    expect(capScanner.scan(capWords)).toBe(MAX_MARKS_PER_PAGE);

    const firstCapMark = document.querySelector<HTMLElement>('[data-lr-lemma="capterm0"]')!;
    (firstCapMark.firstChild as Text).data = 'replacement';
    await flushMutations();

    expect(firstCapMark.isConnected).toBe(false);
    expect(document.querySelector('[data-lr-lemma="capterm0"]')).toBeNull();
    const capMarks = Array.from(document.querySelectorAll<HTMLElement>('.lr-encounter-mark'));
    expect(capMarks).toHaveLength(MAX_MARKS_PER_PAGE);
    expect(document.querySelector('[data-lr-lemma="replacement"]')?.textContent).toBe('replacement');

    // Single-word vocabulary (pendingLemmas empty after initial scan) still unwraps mutated marks
    document.body.innerHTML = `<article><p id="p-single">Only resilient here.</p></article>`;
    const singleScanner = trackScanner(new WordScanner());
    expect(singleScanner.scan([makeWord('resilient')])).toBe(1);
    const singleMark = document.querySelector<HTMLElement>('#p-single .lr-encounter-mark')!;
    (singleMark.firstChild as Text).data = 'unrelated';
    await flushMutations();

    expect(singleMark.isConnected).toBe(false);
    expect(document.querySelectorAll('#p-single .lr-encounter-mark')).toHaveLength(0);
    expect(document.getElementById('p-single')?.textContent).toBe('Only unrelated here.');
  });

  it('prunes disconnected marks when an ancestor section is removed, decrements count below MAX_MARKS_PER_PAGE, reactivates lemmas, and disconnects when exhausted (P0-5d)', async () => {
    const flushMutations = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    const NativeMutationObserver = globalThis.MutationObserver;
    const moRecords: Array<{ active: boolean; disconnectCount: number }> = [];
    class TrackedMutationObserver implements MutationObserver {
      private readonly inner: MutationObserver;
      private readonly record = { active: false, disconnectCount: 0 };

      constructor(cb: MutationCallback) {
        this.inner = new NativeMutationObserver(cb);
        moRecords.push(this.record);
      }

      observe(target: Node, options?: MutationObserverInit): void {
        this.record.active = true;
        this.inner.observe(target, options);
      }

      disconnect(): void {
        this.record.active = false;
        this.record.disconnectCount += 1;
        this.inner.disconnect();
      }

      takeRecords(): MutationRecord[] {
        return this.inner.takeRecords();
      }
    }
    vi.stubGlobal('MutationObserver', TrackedMutationObserver);

    try {
      const words = Array.from({ length: MAX_MARKS_PER_PAGE + 1 }, (_, i) =>
        makeWord(`pruneterm${i}`),
      );
      const removedSlice = words.slice(0, 2);
      const extraRemovedWord = words[2];
      const keptSlice = words.slice(3, MAX_MARKS_PER_PAGE);
      const extraWord = words[MAX_MARKS_PER_PAGE];

      document.body.innerHTML = `
        <article id="spa-prune-article">
          <section id="sec-remove">
            <p>${removedSlice.map((w) => w.lemma).join(' and ')}.</p>
          </section>
          <section id="sec-remove-extra">
            <p>${extraRemovedWord.lemma}.</p>
          </section>
          <section id="sec-keep">
            <p>${keptSlice.map((w) => w.lemma).join(' ')}.</p>
          </section>
        </article>
      `;

      const scanner = trackScanner(new WordScanner());
      const onClick = vi.fn();
      scanner.onMarkClick(onClick);
      expect(scanner.scan(words)).toBe(MAX_MARKS_PER_PAGE);
      expect(moRecords).toHaveLength(1);
      expect(moRecords[0].active).toBe(true);

      // Remove ancestor <section> containing 2 marks -> prunes them and drops active marks from 15 to 13
      const secRemove = document.getElementById('sec-remove')!;
      secRemove.remove();
      await flushMutations();

      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE - 2);
      expect(document.querySelector('[data-lr-lemma="pruneterm0"]')).toBeNull();
      expect(document.querySelector('[data-lr-lemma="pruneterm1"]')).toBeNull();
      expect(moRecords[0].active).toBe(true);

      // Newly inserted content marks the 2 reactivated lemmas up to MAX_MARKS_PER_PAGE (15), stopping before extraWord
      const replacementP = document.createElement('p');
      replacementP.id = 'p-replacement';
      replacementP.textContent = `Freshly mounted ${removedSlice[0].lemma}, ${removedSlice[1].lemma}, and ${extraWord.lemma}.`;
      document.getElementById('spa-prune-article')!.appendChild(replacementP);
      await flushMutations();

      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE);
      const newTerm0Mark = replacementP.querySelector<HTMLElement>('[data-lr-lemma="pruneterm0"]');
      expect(newTerm0Mark?.textContent).toBe('pruneterm0');
      expect(replacementP.querySelector<HTMLElement>('[data-lr-lemma="pruneterm1"]')?.textContent).toBe(
        'pruneterm1',
      );
      expect(replacementP.querySelector(`[data-lr-lemma="${extraWord.lemma}"]`)).toBeNull();

      // Removing another section frees 1 slot -> rescan immediately marks pending extraWord in replacementP
      document.getElementById('sec-remove-extra')!.remove();
      await flushMutations();
      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(MAX_MARKS_PER_PAGE);
      expect(
        replacementP.querySelector<HTMLElement>(`[data-lr-lemma="${extraWord.lemma}"]`)?.textContent,
      ).toBe(extraWord.lemma);

      newTerm0Mark?.click();
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(onClick.mock.calls[0][0].lemma).toBe('pruneterm0');

      // When single remaining lemma is solved & no pending lemmas exist, observer disconnects cleanly
      document.body.innerHTML = `
        <article id="single-article">
          <section id="sec-solo"><p>Solo resilient word here.</p></section>
        </article>
      `;
      const soloScanner = trackScanner(new WordScanner());
      expect(soloScanner.scan([makeWord('resilient')])).toBe(1);
      expect(moRecords[1].active).toBe(true);

      document.getElementById('sec-solo')!.remove();
      await flushMutations();
      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);
      // 'resilient' is still pending in vocabulary so observer stays active for replacement content
      expect(moRecords[1].active).toBe(true);

      // Insert replacement, then markSolved('resilient') -> 0 marks & 0 pendingLemmas -> observer disconnects
      const soloNext = document.createElement('p');
      soloNext.textContent = 'Replacement resilient word.';
      document.getElementById('single-article')!.appendChild(soloNext);
      await flushMutations();
      expect(soloNext.querySelectorAll('.lr-encounter-mark')).toHaveLength(1);

      soloScanner.markSolved('resilient');
      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);
      expect(moRecords[1].active).toBe(false);
      expect(moRecords[1].disconnectCount).toBeGreaterThanOrEqual(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
