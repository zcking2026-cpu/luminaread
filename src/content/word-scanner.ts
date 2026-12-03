import type { ScanVocabularyEntry } from '../shared/types/messages';
import type { WordEntry } from '../shared/types/models';
import { isWordDue } from '../shared/utils/mastery';
import { extractEnclosingSentence } from './selection';

export interface WordMarkClickPayload {
  lemma: string;
  wordForm: string;
  sentence: string;
  rect: DOMRect;
  el: HTMLElement;
}

interface PhraseCandidate {
  tokens: string[];
  lemma: string;
  charLength: number;
}

interface TextHit {
  start: number;
  end: number;
  matchText: string;
  lemma: string;
}

export const MAX_MARKS_PER_PAGE = 15;
const SKIP_ANCESTOR_SELECTOR =
  'script, style, noscript, nav, header, footer, code, pre, textarea, input, select, button, svg, [hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block, .lr-encounter-mark';

const SINGLE_TOKEN_EXACT_REGEX = /^[a-z0-9_]+(?:['-][a-z0-9_]+)*$/;
const TOKEN_GLOBAL_REGEX = /[A-Za-z0-9_]+(?:['\u2019-][A-Za-z0-9_]+)*/g;
const TOKEN_STICKY_REGEX = /[A-Za-z0-9_]+(?:['\u2019-][A-Za-z0-9_]+)*/y;
const WHITESPACE_STICKY_REGEX = /\s+/y;

function normalizeToken(raw: string): string {
  const lower = raw.toLowerCase();
  return lower.indexOf('\u2019') === -1 ? lower : lower.replace(/\u2019/g, "'");
}

export class WordScanner {
  private marks: HTMLElement[] = [];
  private clickHandler: ((payload: WordMarkClickPayload) => void) | null = null;
  private singleWordToLemma = new Map<string, string>();
  private phraseByFirstWord = new Map<string, PhraseCandidate[]>();
  private markedLemmas = new Set<string>();
  private pendingLemmas = new Set<string>();
  private totalMarks = 0;
  private observer: MutationObserver | null = null;
  private scanRoot: HTMLElement | null = null;
  private isMutatingSelf = false;

  onMarkClick(cb: (payload: WordMarkClickPayload) => void): void {
    this.clickHandler = cb;
  }

  private disconnectObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.scanRoot = null;
  }

  clear(): void {
    this.disconnectObserver();
    this.isMutatingSelf = true;
    try {
      for (const mark of this.marks) {
        if (!mark.parentNode) continue;
        const doc = mark.ownerDocument ?? document;
        const textNode = doc.createTextNode(mark.textContent ?? '');
        mark.parentNode.replaceChild(textNode, mark);
        textNode.parentElement?.normalize();
      }
      this.marks = [];
    } finally {
      this.isMutatingSelf = false;
    }
    this.markedLemmas.clear();
    this.pendingLemmas.clear();
    this.totalMarks = 0;
    this.singleWordToLemma.clear();
    this.phraseByFirstWord.clear();
  }

  private removeLemmaFromLookup(lemma: string): void {
    this.pendingLemmas.delete(lemma);
    for (const [form, mappedLemma] of this.singleWordToLemma) {
      if (mappedLemma === lemma) {
        this.singleWordToLemma.delete(form);
      }
    }
    for (const [firstWord, candidates] of this.phraseByFirstWord) {
      const filtered = candidates.filter((c) => c.lemma !== lemma);
      if (filtered.length === 0) {
        this.phraseByFirstWord.delete(firstWord);
      } else if (filtered.length !== candidates.length) {
        this.phraseByFirstWord.set(firstWord, filtered);
      }
    }
    if (
      this.pendingLemmas.size === 0 ||
      (this.singleWordToLemma.size === 0 && this.phraseByFirstWord.size === 0)
    ) {
      this.disconnectObserver();
    }
  }

  markSolved(lemma: string): void {
    this.markedLemmas.add(lemma);
    this.removeLemmaFromLookup(lemma);

    const priorRecords = this.observer?.takeRecords?.() ?? [];
    this.isMutatingSelf = true;
    try {
      const remaining: HTMLElement[] = [];
      for (const mark of this.marks) {
        if (mark.dataset.lrLemma === lemma) {
          if (mark.parentNode) {
            const doc = mark.ownerDocument ?? document;
            const textNode = doc.createTextNode(mark.textContent ?? '');
            mark.parentNode.replaceChild(textNode, mark);
            textNode.parentElement?.normalize();
          }
        } else {
          remaining.push(mark);
        }
      }
      this.marks = remaining;
      this.observer?.takeRecords?.();
    } finally {
      this.isMutatingSelf = false;
    }

    if (priorRecords.length > 0 && this.observer) {
      this.handleMutations(priorRecords);
    }
  }

  private indexVocabulary(dueWords: Array<WordEntry | ScanVocabularyEntry>): void {
    const seenPhraseKeys = new Set<string>();

    const registerForm = (rawForm: string, lemma: string): void => {
      const clean = normalizeToken(rawForm.trim());
      if (clean.length < 2) return;

      if (/\s/.test(clean)) {
        const parts = clean.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return;
        for (let i = 0; i < parts.length; i += 1) {
          if (!SINGLE_TOKEN_EXACT_REGEX.test(parts[i])) return;
        }

        const phraseKey = parts.join(' ');
        if (seenPhraseKeys.has(phraseKey)) return;
        seenPhraseKeys.add(phraseKey);

        const firstWord = parts[0];
        let bucket = this.phraseByFirstWord.get(firstWord);
        if (!bucket) {
          bucket = [];
          this.phraseByFirstWord.set(firstWord, bucket);
        }
        bucket.push({
          tokens: parts,
          lemma,
          charLength: phraseKey.length,
        });
        this.pendingLemmas.add(lemma);
      } else if (SINGLE_TOKEN_EXACT_REGEX.test(clean)) {
        this.singleWordToLemma.set(clean, lemma);
        this.pendingLemmas.add(lemma);
      }
    };

    for (const w of dueWords) {
      registerForm(w.lemma, w.lemma);
      if ('displayWord' in w && w.displayWord !== w.lemma) {
        registerForm(w.displayWord, w.lemma);
      }
      for (const inf of w.inflections) {
        if (inf !== w.lemma) {
          registerForm(inf, w.lemma);
        }
      }
    }

    for (const bucket of this.phraseByFirstWord.values()) {
      if (bucket.length > 1) {
        bucket.sort((a, b) => {
          if (b.tokens.length !== a.tokens.length) {
            return b.tokens.length - a.tokens.length;
          }
          return b.charLength - a.charLength;
        });
      }
    }
  }

  private collectTextNodes(root: Node, target: Text[], seen?: Set<Text>): void {
    if (root.nodeType === Node.TEXT_NODE) {
      const textNode = root as Text;
      if (seen?.has(textNode)) return;
      if (!textNode.nodeValue || textNode.nodeValue.trim().length < 2) return;
      const parent = textNode.parentElement;
      if (!parent || parent.closest(SKIP_ANCESTOR_SELECTOR)) return;
      seen?.add(textNode);
      target.push(textNode);
      return;
    }

    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const rootEl = root as Element;
    if (rootEl.closest(SKIP_ANCESTOR_SELECTOR)) return;

    const ownerDoc = rootEl.ownerDocument ?? document;
    const walker = ownerDoc.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || node.nodeValue.trim().length < 2) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent || parent.closest(SKIP_ANCESTOR_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let current: Node | null;
    while ((current = walker.nextNode())) {
      const textNode = current as Text;
      if (seen) {
        if (seen.has(textNode)) continue;
        seen.add(textNode);
      }
      target.push(textNode);
    }
  }

  private matchLongestPhrase(
    content: string,
    start: number,
    firstTokenEnd: number,
    candidates: PhraseCandidate[],
  ): TextHit | null {
    let maxExtra = 0;
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (!this.markedLemmas.has(c.lemma)) {
        maxExtra = c.tokens.length - 1;
        break;
      }
    }
    if (maxExtra <= 0) return null;

    const lookaheadTokens: string[] = [];
    const lookaheadEnds: number[] = [];
    let cursor = firstTokenEnd;

    for (let k = 0; k < maxExtra; k += 1) {
      WHITESPACE_STICKY_REGEX.lastIndex = cursor;
      if (!WHITESPACE_STICKY_REGEX.exec(content)) break;
      TOKEN_STICKY_REGEX.lastIndex = WHITESPACE_STICKY_REGEX.lastIndex;
      const nextTok = TOKEN_STICKY_REGEX.exec(content);
      if (!nextTok) break;
      lookaheadTokens.push(normalizeToken(nextTok[0]));
      cursor = TOKEN_STICKY_REGEX.lastIndex;
      lookaheadEnds.push(cursor);
    }

    if (lookaheadTokens.length === 0) return null;

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (this.markedLemmas.has(candidate.lemma)) continue;
      const extraNeeded = candidate.tokens.length - 1;
      if (lookaheadTokens.length < extraNeeded) continue;

      let allMatch = true;
      for (let j = 0; j < extraNeeded; j += 1) {
        if (lookaheadTokens[j] !== candidate.tokens[j + 1]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        const phraseEnd = lookaheadEnds[extraNeeded - 1];
        return {
          start,
          end: phraseEnd,
          matchText: content.slice(start, phraseEnd),
          lemma: candidate.lemma,
        };
      }
    }

    return null;
  }

  private findHitsInText(content: string): TextHit[] {
    const hits: TextHit[] = [];
    const hasPhrases = this.phraseByFirstWord.size > 0;
    const hasSingles = this.singleWordToLemma.size > 0;
    if (!hasPhrases && !hasSingles) return hits;

    TOKEN_GLOBAL_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TOKEN_GLOBAL_REGEX.exec(content)) !== null) {
      if (this.totalMarks + hits.length >= MAX_MARKS_PER_PAGE) break;

      const rawToken = m[0];
      const start = m.index;
      const end = start + rawToken.length;
      const lower = normalizeToken(rawToken);

      let matchedPhrase = false;
      if (hasPhrases) {
        const candidates = this.phraseByFirstWord.get(lower);
        if (candidates) {
          const hit = this.matchLongestPhrase(content, start, end, candidates);
          if (hit) {
            this.markedLemmas.add(hit.lemma);
            this.pendingLemmas.delete(hit.lemma);
            hits.push(hit);
            TOKEN_GLOBAL_REGEX.lastIndex = hit.end;
            matchedPhrase = true;
          }
        }
      }

      if (!matchedPhrase && hasSingles) {
        const lemma = this.singleWordToLemma.get(lower);
        if (lemma && !this.markedLemmas.has(lemma)) {
          this.markedLemmas.add(lemma);
          this.pendingLemmas.delete(lemma);
          hits.push({
            start,
            end,
            matchText: rawToken,
            lemma,
          });
        }
      }
    }

    return hits;
  }

  private createMarkSpan(doc: Document, hit: TextHit, fallbackContent: string): HTMLElement {
    const span = doc.createElement('span');
    span.className = 'lr-encounter-mark';
    span.dataset.lrLemma = hit.lemma;
    span.textContent = hit.matchText;
    span.setAttribute('role', 'button');
    span.setAttribute('tabindex', '0');
    span.title = 'LuminaRead · 点击冷静回想这个词';

    const trigger = (ev: Event) => {
      ev.stopPropagation();
      const containerText =
        span.closest('p, li, blockquote, div, article')?.textContent ?? fallbackContent;
      const sentence = extractEnclosingSentence(containerText, hit.matchText);
      this.clickHandler?.({
        lemma: hit.lemma,
        wordForm: hit.matchText,
        sentence,
        rect: span.getBoundingClientRect(),
        el: span,
      });
    };

    span.addEventListener('click', trigger);
    span.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        trigger(ev);
      }
    });

    return span;
  }

  private scanTextNodes(textNodes: Text[]): void {
    if (textNodes.length === 0 || this.totalMarks >= MAX_MARKS_PER_PAGE) return;

    this.isMutatingSelf = true;
    try {
      for (const textNode of textNodes) {
        if (this.totalMarks >= MAX_MARKS_PER_PAGE) break;
        if (!textNode.parentNode) continue;
        const content = textNode.nodeValue ?? '';
        if (content.trim().length < 2) continue;

        const hits = this.findHitsInText(content);
        if (hits.length === 0) continue;

        const doc = textNode.ownerDocument ?? document;
        const frag = doc.createDocumentFragment();
        let lastIdx = 0;

        for (const hit of hits) {
          if (hit.start > lastIdx) {
            frag.appendChild(doc.createTextNode(content.slice(lastIdx, hit.start)));
          }
          const span = this.createMarkSpan(doc, hit, content);
          frag.appendChild(span);
          this.marks.push(span);
          this.totalMarks += 1;
          lastIdx = hit.end;
        }

        if (lastIdx < content.length) {
          frag.appendChild(doc.createTextNode(content.slice(lastIdx)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
      }
      this.observer?.takeRecords?.();
    } finally {
      this.isMutatingSelf = false;
    }
  }

  private handleMutations(records: MutationRecord[]): void {
    if (this.isMutatingSelf) return;
    if (
      this.totalMarks >= MAX_MARKS_PER_PAGE ||
      this.pendingLemmas.size === 0 ||
      (this.singleWordToLemma.size === 0 && this.phraseByFirstWord.size === 0)
    ) {
      this.disconnectObserver();
      return;
    }

    const addedElements = new Set<Element>();
    const candidates: Node[] = [];
    const seenCandidates = new Set<Node>();

    for (const record of records) {
      if (record.type !== 'childList' || record.addedNodes.length === 0) continue;
      for (const node of Array.from(record.addedNodes)) {
        if (seenCandidates.has(node) || !this.scanRoot?.contains(node)) continue;
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
          seenCandidates.add(el);
          addedElements.add(el);
          candidates.push(el);
        } else if (node.nodeType === Node.TEXT_NODE) {
          seenCandidates.add(node);
          candidates.push(node);
        }
      }
    }

    if (candidates.length === 0) return;

    const textNodes: Text[] = [];
    const seenTextNodes = new Set<Text>();

    for (const node of candidates) {
      let ancestor: Element | null = node.parentElement;
      let coveredByAncestor = false;
      while (ancestor) {
        if (addedElements.has(ancestor)) {
          coveredByAncestor = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (coveredByAncestor) continue;
      this.collectTextNodes(node, textNodes, seenTextNodes);
    }

    if (textNodes.length > 0) {
      this.scanTextNodes(textNodes);
    }

    if (this.totalMarks >= MAX_MARKS_PER_PAGE || this.pendingLemmas.size === 0) {
      this.disconnectObserver();
    }
  }

  scan(
    words: Array<WordEntry | ScanVocabularyEntry>,
    root: HTMLElement = document.body,
  ): number {
    this.clear();
    if (!root) return 0;

    const now = Date.now();
    const dueWords = words.filter((w) => ('senses' in w ? isWordDue(w, now) : true));
    if (dueWords.length === 0) return 0;

    this.indexVocabulary(dueWords);
    if (this.singleWordToLemma.size === 0 && this.phraseByFirstWord.size === 0) {
      return 0;
    }

    const textNodes: Text[] = [];
    this.collectTextNodes(root, textNodes);
    this.scanTextNodes(textNodes);

    if (
      this.totalMarks < MAX_MARKS_PER_PAGE &&
      this.pendingLemmas.size > 0 &&
      typeof MutationObserver !== 'undefined'
    ) {
      this.scanRoot = root;
      this.observer = new MutationObserver((records) => {
        this.handleMutations(records);
      });
      this.observer.observe(root, { childList: true, subtree: true });
    }

    return this.totalMarks;
  }
}
