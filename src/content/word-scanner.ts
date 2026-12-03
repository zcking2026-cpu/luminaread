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

interface AcOutput {
  lemma: string;
  tokenCount: number;
}

interface AcNode {
  children: Map<string, AcNode>;
  fail: AcNode | null;
  output: AcOutput | null;
  dictLink: AcNode | null;
}

interface TextToken {
  norm: string;
  start: number;
  end: number;
  contiguousFromPrev: boolean;
}

interface MatchCandidate {
  endTokenIdx: number;
  lemma: string;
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

function normalizeToken(raw: string): string {
  const lower = raw.toLowerCase();
  return lower.indexOf('\u2019') === -1 ? lower : lower.replace(/\u2019/g, "'");
}

function createAcNode(): AcNode {
  return {
    children: new Map(),
    fail: null,
    output: null,
    dictLink: null,
  };
}

function isPureWhitespaceGap(content: string, start: number, end: number): boolean {
  if (end <= start) return false;
  for (let i = start; i < end; i += 1) {
    const code = content.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code < 128 || !/\s/.test(content[i])) {
      return false;
    }
  }
  return true;
}

export class WordScanner {
  private marks: HTMLElement[] = [];
  private clickHandler: ((payload: WordMarkClickPayload) => void) | null = null;
  private acRoot: AcNode | null = null;
  private lemmaToOutputs = new Map<string, AcNode[]>();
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
    this.acRoot = null;
    this.lemmaToOutputs.clear();
  }

  private deactivateLemma(lemma: string): void {
    this.pendingLemmas.delete(lemma);
    const nodes = this.lemmaToOutputs.get(lemma);
    if (nodes) {
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (node.output?.lemma === lemma) {
          node.output = null;
        }
      }
      this.lemmaToOutputs.delete(lemma);
    }
  }

  private removeLemmaFromLookup(lemma: string): void {
    this.deactivateLemma(lemma);
    if (this.pendingLemmas.size === 0 || !this.acRoot) {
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

  private compileVocabulary(dueWords: Array<WordEntry | ScanVocabularyEntry>): void {
    const root = createAcNode();
    root.fail = root;
    let hasPatterns = false;

    const insertPattern = (tokens: string[], lemma: string, overwriteExisting: boolean): void => {
      let node = root;
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        let next = node.children.get(token);
        if (!next) {
          next = createAcNode();
          node.children.set(token, next);
        }
        node = next;
      }
      if (!overwriteExisting && node.output !== null) return;
      node.output = { lemma, tokenCount: tokens.length };
      hasPatterns = true;
    };

    const registerForm = (rawForm: string, lemma: string): void => {
      const clean = normalizeToken(rawForm.trim());
      if (clean.length < 2) return;

      if (/\s/.test(clean)) {
        const parts = clean.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return;
        for (let i = 0; i < parts.length; i += 1) {
          if (!SINGLE_TOKEN_EXACT_REGEX.test(parts[i])) return;
        }
        insertPattern(parts, lemma, false);
      } else if (SINGLE_TOKEN_EXACT_REGEX.test(clean)) {
        insertPattern([clean], lemma, true);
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

    if (!hasPatterns) {
      this.acRoot = null;
      return;
    }

    const recordOutputNode = (node: AcNode): void => {
      if (node.output === null) return;
      const lemma = node.output.lemma;
      this.pendingLemmas.add(lemma);
      let list = this.lemmaToOutputs.get(lemma);
      if (!list) {
        list = [];
        this.lemmaToOutputs.set(lemma, list);
      }
      list.push(node);
    };

    // Build Aho-Corasick failure and dictionary suffix links via BFS in O(total pattern tokens)
    const queue: AcNode[] = [];
    for (const child of root.children.values()) {
      child.fail = root;
      child.dictLink = null;
      recordOutputNode(child);
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      for (const [token, child] of current.children) {
        let failNode = current.fail!;
        while (failNode !== root && !failNode.children.has(token)) {
          failNode = failNode.fail!;
        }
        const target = failNode.children.get(token) ?? root;
        child.fail = target === child ? root : target;
        child.dictLink = child.fail.output !== null ? child.fail : child.fail.dictLink;
        recordOutputNode(child);
        queue.push(child);
      }
    }

    this.acRoot = this.pendingLemmas.size > 0 ? root : null;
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

  private tokenizeText(content: string): TextToken[] {
    const tokens: TextToken[] = [];
    TOKEN_GLOBAL_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TOKEN_GLOBAL_REGEX.exec(content)) !== null) {
      const raw = m[0];
      const start = m.index;
      const end = start + raw.length;
      const prevEnd = tokens.length > 0 ? tokens[tokens.length - 1].end : -1;
      tokens.push({
        norm: normalizeToken(raw),
        start,
        end,
        contiguousFromPrev: prevEnd >= 0 && isPureWhitespaceGap(content, prevEnd, start),
      });
    }
    return tokens;
  }

  private findHitsInText(content: string): TextHit[] {
    const root = this.acRoot;
    if (!root || this.pendingLemmas.size === 0) return [];

    const tokens = this.tokenizeText(content);
    if (tokens.length === 0) return [];

    const candidatesByStart = new Map<number, MatchCandidate[]>();
    let state = root;

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (i > 0 && !tok.contiguousFromPrev) {
        state = root;
      }
      while (state !== root && !state.children.has(tok.norm)) {
        state = state.fail!;
      }
      state = state.children.get(tok.norm) ?? root;

      let outNode: AcNode | null = state.output !== null ? state : state.dictLink;
      while (outNode !== null) {
        const out = outNode.output;
        if (out !== null && !this.markedLemmas.has(out.lemma)) {
          const startIdx = i - out.tokenCount + 1;
          let list = candidatesByStart.get(startIdx);
          if (!list) {
            list = [];
            candidatesByStart.set(startIdx, list);
          }
          list.push({ endTokenIdx: i, lemma: out.lemma });
        }
        outNode = outNode.dictLink;
      }
    }

    if (candidatesByStart.size === 0) return [];

    const hits: TextHit[] = [];
    let tokenIdx = 0;

    while (tokenIdx < tokens.length && this.totalMarks + hits.length < MAX_MARKS_PER_PAGE) {
      const candidates = candidatesByStart.get(tokenIdx);
      let chosen: MatchCandidate | null = null;
      if (candidates) {
        // Candidates for a fixed startIdx are appended in increasing endTokenIdx order;
        // scanning from back to front picks the longest eligible unmarked match.
        for (let j = candidates.length - 1; j >= 0; j -= 1) {
          const cand = candidates[j];
          if (!this.markedLemmas.has(cand.lemma)) {
            chosen = cand;
            break;
          }
        }
      }

      if (chosen) {
        this.markedLemmas.add(chosen.lemma);
        this.deactivateLemma(chosen.lemma);
        const startOffset = tokens[tokenIdx].start;
        const endOffset = tokens[chosen.endTokenIdx].end;
        hits.push({
          start: startOffset,
          end: endOffset,
          matchText: content.slice(startOffset, endOffset),
          lemma: chosen.lemma,
        });
        tokenIdx = chosen.endTokenIdx + 1;
      } else {
        tokenIdx += 1;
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
      !this.acRoot
    ) {
      this.disconnectObserver();
      return;
    }

    const addedElements = new Set<Element>();
    const candidates: Node[] = [];
    const seenCandidates = new Set<Node>();

    for (const record of records) {
      if (record.type === 'childList') {
        if (record.addedNodes.length === 0) continue;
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
      } else if (record.type === 'characterData') {
        const target = record.target;
        if (
          target.nodeType === Node.TEXT_NODE &&
          !seenCandidates.has(target) &&
          this.scanRoot?.contains(target)
        ) {
          seenCandidates.add(target);
          candidates.push(target);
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

    this.compileVocabulary(dueWords);
    if (!this.acRoot || this.pendingLemmas.size === 0) {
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
      this.observer.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    return this.totalMarks;
  }
}
