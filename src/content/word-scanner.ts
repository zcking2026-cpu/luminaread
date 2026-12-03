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

const MAX_MARKS_PER_PAGE = 15;
const SKIP_ANCESTOR_SELECTOR =
  'script, style, noscript, nav, header, footer, code, pre, textarea, input, select, button, svg, [hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block, .lr-encounter-mark';

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class WordScanner {
  private marks: HTMLElement[] = [];
  private clickHandler: ((payload: WordMarkClickPayload) => void) | null = null;

  onMarkClick(cb: (payload: WordMarkClickPayload) => void): void {
    this.clickHandler = cb;
  }

  clear(): void {
    for (const mark of this.marks) {
      if (!mark.parentNode) continue;
      const textNode = document.createTextNode(mark.textContent ?? '');
      mark.parentNode.replaceChild(textNode, mark);
      textNode.parentElement?.normalize();
    }
    this.marks = [];
  }

  markSolved(lemma: string): void {
    const remaining: HTMLElement[] = [];
    for (const mark of this.marks) {
      if (mark.dataset.lrLemma === lemma) {
        if (mark.parentNode) {
          const textNode = document.createTextNode(mark.textContent ?? '');
          mark.parentNode.replaceChild(textNode, mark);
          textNode.parentElement?.normalize();
        }
      } else {
        remaining.push(mark);
      }
    }
    this.marks = remaining;
  }

  scan(
    words: Array<WordEntry | ScanVocabularyEntry>,
    root: HTMLElement = document.body,
  ): number {
    this.clear();
    if (!root) return 0;

    const dueWords = words.filter((w) => ('senses' in w ? isWordDue(w) : true));
    if (dueWords.length === 0) return 0;

    const formToLemma = new Map<string, string>();
    for (const w of dueWords) {
      const forms = new Set<string>([
        w.lemma,
        ...('displayWord' in w ? [w.displayWord] : []),
        ...w.inflections,
      ]);
      for (const f of forms) {
        const clean = f.trim().toLowerCase();
        if (clean.length >= 2) {
          formToLemma.set(clean, w.lemma);
        }
      }
    }
    if (formToLemma.size === 0) return 0;

    const sortedForms = Array.from(formToLemma.keys()).sort((a, b) => b.length - a.length);
    const pattern = new RegExp(`\\b(${sortedForms.map(escapeRegex).join('|')})\\b`, 'gi');

    const textNodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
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
      textNodes.push(current as Text);
    }

    const markedLemmas = new Set<string>();
    let totalMarks = 0;

    for (const textNode of textNodes) {
      if (totalMarks >= MAX_MARKS_PER_PAGE) break;
      const content = textNode.nodeValue ?? '';
      pattern.lastIndex = 0;

      const hits: Array<{ start: number; end: number; matchText: string; lemma: string }> = [];
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(content)) !== null) {
        if (totalMarks + hits.length >= MAX_MARKS_PER_PAGE) break;
        const matched = m[0];
        const lemma = formToLemma.get(matched.toLowerCase());
        if (!lemma || markedLemmas.has(lemma)) continue;
        markedLemmas.add(lemma);
        hits.push({
          start: m.index,
          end: m.index + matched.length,
          matchText: matched,
          lemma,
        });
      }

      if (hits.length === 0 || !textNode.parentNode) continue;

      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      for (const hit of hits) {
        if (hit.start > lastIdx) {
          frag.appendChild(document.createTextNode(content.slice(lastIdx, hit.start)));
        }
        const span = document.createElement('span');
        span.className = 'lr-encounter-mark';
        span.dataset.lrLemma = hit.lemma;
        span.textContent = hit.matchText;
        span.setAttribute('role', 'button');
        span.setAttribute('tabindex', '0');
        span.title = 'LuminaRead · 点击冷静回想这个词';

        const trigger = (ev: Event) => {
          ev.stopPropagation();
          const containerText =
            span.closest('p, li, blockquote, div, article')?.textContent ?? content;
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

        frag.appendChild(span);
        this.marks.push(span);
        totalMarks += 1;
        lastIdx = hit.end;
      }

      if (lastIdx < content.length) {
        frag.appendChild(document.createTextNode(content.slice(lastIdx)));
      }
      textNode.parentNode.replaceChild(frag, textNode);
    }

    return totalMarks;
  }
}
