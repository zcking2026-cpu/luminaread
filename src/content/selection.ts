import type { ArticleExcerptManifestItem } from '../shared/types/messages';
import { truncateContextAround } from '../shared/utils/text';
import {
  MAX_EXCERPT_BLOCK_ID_CHARS,
  MAX_EXCERPT_ITEM_CHARS,
  MAX_EXCERPT_MANIFEST_ITEMS,
  MAX_EXCERPT_MANIFEST_TOTAL_CHARS,
} from '../shared/validation/limits';
import {
  collectReadableBlocks,
  extractSourceText,
  isEligibleReadableElement,
} from './translator/dom-eligibility';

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
  if (el.closest('#luminaread-root, .lr-bilingual-block')) return true;
  if (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
    return true;
  }
  return false;
}

function collectCleanBlockText(root: Node): string {
  let out = '';
  for (const child of Array.from(root.childNodes)) {
    if (child instanceof Element) {
      if (child.classList.contains('lr-bilingual-block') || child.id === 'luminaread-root') {
        continue;
      }
      if (child.tagName.toUpperCase() === 'BR') {
        out += ' ';
        continue;
      }
      out += collectCleanBlockText(child);
    } else if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? '';
    }
  }
  return out;
}

function extractCleanRangeText(range: Range, fallbackSelectionText: string): string {
  if (typeof range.cloneContents === 'function') {
    const frag = range.cloneContents();
    if (frag && frag.childNodes.length > 0) {
      const cleaned = collectCleanBlockText(frag).replace(/\s+/g, ' ').trim();
      return cleaned;
    }
  }
  return fallbackSelectionText.replace(/\s+/g, ' ').trim();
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

  const range = sel.getRangeAt(0);
  const commonEl =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (isExcludedElement(commonEl)) return null;

  const text = extractCleanRangeText(range, sel.toString());
  if (!text) return null;

  const block = findEnclosingBlock(range.commonAncestorContainer);
  const rawParagraph = (block ? collectCleanBlockText(block) : text).replace(/\s+/g, ' ').trim();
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

export interface ViewportExcerptCollection {
  manifest: ArticleExcerptManifestItem[];
  elementsByExcerptId: Map<string, HTMLElement>;
}

const elementBlockIds = new WeakMap<HTMLElement, string>();

function normalizeExcerptText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function computeSourceRevision(normalizedText: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalizedText.length; i += 1) {
    hash ^= normalizedText.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function getStableBlockId(el: HTMLElement, docIndex: number, normalizedText: string): string {
  const attrId = el.getAttribute('data-lr-block-id')?.trim();
  if (attrId && attrId.length <= MAX_EXCERPT_BLOCK_ID_CHARS) {
    return attrId;
  }
  const existing = elementBlockIds.get(el);
  if (existing) {
    return existing;
  }
  const hashHex = computeSourceRevision(`${el.tagName}:${normalizedText}`).toString(16);
  const generated = `blk_${docIndex}_${hashHex}`.slice(0, MAX_EXCERPT_BLOCK_ID_CHARS);
  elementBlockIds.set(el, generated);
  return generated;
}

function clipTextSafely(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 1) {
    const prevCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end).trimEnd();
}

function getViewportRectForBlock(el: HTMLElement): DOMRect | null {
  const nextEl = el.nextElementSibling;
  const target =
    el.dataset.lrHiddenSource === 'true' &&
    nextEl instanceof HTMLElement &&
    nextEl.classList.contains('lr-bilingual-block')
      ? nextEl
      : el;
  return typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
}

function scoreBlockForViewport(
  el: HTMLElement,
  docIndex: number,
  vh: number,
  vw: number,
): { tier: number; distance: number; docIndex: number } {
  const rect = getViewportRectForBlock(el);
  const hasGeometry = Boolean(
    rect && (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.bottom !== 0),
  );
  if (!hasGeometry || !rect) {
    return { tier: 2, distance: Number.MAX_SAFE_INTEGER, docIndex };
  }
  const horizontallyOffscreen = rect.width > 0 && (rect.right <= 0 || rect.left >= vw);
  const intersects = rect.bottom > 0 && rect.top < vh && !horizontallyOffscreen;
  if (intersects) {
    return { tier: 0, distance: 0, docIndex };
  }
  const centerY = (rect.top + rect.bottom) / 2;
  return { tier: 1, distance: Math.abs(centerY - vh / 2), docIndex };
}

export function collectViewportExcerptManifest(
  doc: Document = document,
  options?: { maxItems?: number; maxTotalChars?: number; maxItemChars?: number },
): ViewportExcerptCollection {
  const elementsByExcerptId = new Map<string, HTMLElement>();
  const maxItems = Math.max(0, Math.floor(options?.maxItems ?? MAX_EXCERPT_MANIFEST_ITEMS));
  const maxTotalChars = Math.max(
    0,
    Math.floor(options?.maxTotalChars ?? MAX_EXCERPT_MANIFEST_TOTAL_CHARS),
  );
  const maxItemChars = Math.max(0, Math.floor(options?.maxItemChars ?? MAX_EXCERPT_ITEM_CHARS));
  if (!doc.body || maxItems === 0 || maxTotalChars === 0 || maxItemChars === 0) {
    return { manifest: [], elementsByExcerptId };
  }

  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;

  const eligibleBlocks = collectReadableBlocks(doc.body);
  const ranked: Array<{
    el: HTMLElement;
    text: string;
    docIndex: number;
    score: { tier: number; distance: number; docIndex: number };
  }> = [];

  for (let i = 0; i < eligibleBlocks.length; i += 1) {
    const el = eligibleBlocks[i];
    if (!el.isConnected || !isEligibleReadableElement(el)) continue;
    const text = normalizeExcerptText(extractSourceText(el));
    if (!text) continue;
    ranked.push({
      el,
      text,
      docIndex: i,
      score: scoreBlockForViewport(el, i, vh, vw),
    });
  }

  ranked.sort((a, b) => {
    if (a.score.tier !== b.score.tier) return a.score.tier - b.score.tier;
    if (a.score.tier === 1 && a.score.distance !== b.score.distance) {
      return a.score.distance - b.score.distance;
    }
    return a.docIndex - b.docIndex;
  });

  const manifest: ArticleExcerptManifestItem[] = [];
  let totalChars = 0;

  for (const candidate of ranked) {
    if (manifest.length >= maxItems) break;
    const remaining = maxTotalChars - totalChars;
    if (remaining <= 0) break;

    let clipped = clipTextSafely(candidate.text, maxItemChars);
    if (!clipped) continue;
    if (clipped.length > remaining) {
      if (manifest.length > 0) {
        break;
      }
      clipped = clipTextSafely(clipped, remaining);
      if (!clipped) break;
    }

    const excerptId = `P${manifest.length + 1}`;
    const blockId = getStableBlockId(candidate.el, candidate.docIndex, candidate.text);
    const sourceRevision = computeSourceRevision(candidate.text);

    manifest.push({
      excerptId,
      blockId,
      text: clipped,
      sourceRevision,
    });
    elementsByExcerptId.set(excerptId, candidate.el);
    totalChars += clipped.length;
  }

  return { manifest, elementsByExcerptId };
}

export function verifyExcerptStillValid(
  el: HTMLElement | undefined,
  item: ArticleExcerptManifestItem,
): boolean {
  if (!el || !el.isConnected || !isEligibleReadableElement(el)) {
    return false;
  }
  const currentText = normalizeExcerptText(extractSourceText(el));
  if (!currentText) {
    return false;
  }
  const existingBlockId = el.getAttribute('data-lr-block-id')?.trim();
  if (existingBlockId && existingBlockId !== item.blockId) {
    return false;
  }
  const trackedBlockId = elementBlockIds.get(el);
  if (!existingBlockId && trackedBlockId && trackedBlockId !== item.blockId) {
    return false;
  }
  return computeSourceRevision(currentText) === item.sourceRevision;
}
