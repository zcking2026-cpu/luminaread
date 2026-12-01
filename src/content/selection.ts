import { truncateContextAround } from '../shared/utils/text';

export interface SelectionRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
}

export interface SelectionSnapshot {
  text: string;
  rect: SelectionRect;
  sentence: string;
  paragraph: string;
  sourceUrl: string;
  sourceTitle: string;
}

const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'BLOCKQUOTE',
  'ARTICLE',
  'SECTION',
  'TD',
  'TH',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
]);

function isExcludedElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest('#luminaread-root')) return true;
  if (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
    return true;
  }
  return false;
}

function findEnclosingBlock(node: Node): HTMLElement | null {
  let cur: Node | null = node;
  while (cur) {
    if (cur instanceof HTMLElement && BLOCK_TAGS.has(cur.tagName)) {
      return cur;
    }
    cur = cur.parentNode;
  }
  return node.parentElement;
}

export function extractEnclosingSentence(paragraph: string, target: string): string {
  const normalized = paragraph.replace(/\s+/g, ' ').trim();
  if (!normalized) return target;
  const idx = normalized.toLowerCase().indexOf(target.toLowerCase());
  if (idx < 0) return target;

  // Split by sentence terminators keeping terminator attached
  const sentences = normalized.match(/[^.!?。！？]+[.!?。！？]*/g) ?? [normalized];
  let cursor = 0;
  for (const s of sentences) {
    const start = cursor;
    const end = cursor + s.length;
    cursor = end;
    if (idx >= start && idx < end) {
      return s.trim();
    }
  }
  return target;
}

export function captureSelectionSnapshot(doc: Document = document): SelectionSnapshot | null {
  const sel = doc.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const range = sel.getRangeAt(0);
  const commonEl =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (isExcludedElement(commonEl)) return null;

  const block = findEnclosingBlock(range.commonAncestorContainer);
  const rawParagraph = (block?.textContent ?? text).replace(/\s+/g, ' ').trim();
  const sentence = extractEnclosingSentence(rawParagraph, text);
  const paragraph = truncateContextAround(rawParagraph, text, 720);

  const domRect = range.getBoundingClientRect();
  return {
    text,
    rect: {
      top: domRect.top,
      left: domRect.left,
      bottom: domRect.bottom,
      right: domRect.right,
      width: domRect.width,
      height: domRect.height,
    },
    sentence,
    paragraph,
    sourceUrl: window.location.href,
    sourceTitle: doc.title || window.location.hostname,
  };
}
