import type { ArticleExcerptManifestItem } from '../shared/types/messages';
import { truncateContextAround } from '../shared/utils/text';
import {
  MAX_EXCERPT_BLOCK_ID_CHARS,
  MAX_EXCERPT_ITEM_CHARS,
  MAX_EXCERPT_MANIFEST_ITEMS,
  MAX_EXCERPT_MANIFEST_TOTAL_CHARS,
  MAX_FOLLOWUP_OUTLINE_HEADING_CHARS,
  MAX_FOLLOWUP_OUTLINE_HEADINGS,
} from '../shared/validation/limits';
import { buildArticleStructureSnapshot } from './translator/article-structure';
import {
  collectReadableBlocks,
  extractSourceText,
  isElementHidden,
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

const FORM_CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'OPTION']);
const IGNORED_RANGE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);

function isHiddenOrFormElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (FORM_CONTROL_TAGS.has(tag) || IGNORED_RANGE_TAGS.has(tag)) {
    return true;
  }
  if (el.hasAttribute('hidden')) {
    return true;
  }
  if (el.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true') {
    return true;
  }
  if (el instanceof HTMLElement) {
    const inlineDisplay = el.style.display.trim().toLowerCase();
    if (inlineDisplay === 'none') {
      return true;
    }
    const inlineVisibility = el.style.visibility.trim().toLowerCase();
    if (inlineVisibility === 'hidden' || inlineVisibility === 'collapse') {
      return true;
    }
  }
  return false;
}

function isEditableElement(el: Element): boolean {
  if (el.hasAttribute('contenteditable')) {
    const val = el.getAttribute('contenteditable')?.trim().toLowerCase() ?? '';
    if (val !== 'false') {
      return true;
    }
  }
  if (el instanceof HTMLElement && el.isContentEditable === true) {
    return true;
  }
  return false;
}

function isExcludedElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest('#luminaread-root, .lr-root, .lr-bilingual-block')) return true;
  if (el.closest('input, textarea, select, button, option, script, style, noscript')) {
    return true;
  }
  let cur: Element | null = el;
  while (cur) {
    if (isHiddenOrFormElement(cur) || isEditableElement(cur)) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function isDirectTextNodeUnrendered(parentNode: Node | null, textNode: Node): boolean {
  if (!(parentNode instanceof Element)) return false;
  const tag = parentNode.tagName.toUpperCase();
  if (tag === 'DETAILS' && !parentNode.hasAttribute('open')) {
    return true;
  }
  if (parentNode.shadowRoot && parentNode.shadowRoot.mode === 'open') {
    const slot = (textNode as Text).assignedSlot ?? null;
    if (!slot || isElementHidden(slot)) {
      return true;
    }
  }
  if (tag === 'SLOT') {
    const slotEl = parentNode as HTMLSlotElement;
    if (
      typeof slotEl.assignedNodes === 'function' &&
      slotEl.assignedNodes({ flatten: true }).some((n) => n.parentNode !== slotEl)
    ) {
      return true;
    }
  }
  return false;
}

function isLiveTextNodeExcludedOrHidden(textNode: Text): boolean {
  let parentEl: Element | null = textNode.parentElement;
  if (!parentEl && typeof ShadowRoot !== 'undefined' && textNode.parentNode instanceof ShadowRoot) {
    parentEl = textNode.parentNode.host;
  }
  if (!parentEl) return true;
  if (isExcludedElement(parentEl) || isElementHidden(parentEl)) {
    return true;
  }
  return isDirectTextNodeUnrendered(textNode.parentNode, textNode);
}

function collectCleanBlockText(root: Node): string {
  if (root instanceof Element && (isExcludedElement(root) || isElementHidden(root))) {
    return '';
  }
  let out = '';
  for (const child of Array.from(root.childNodes)) {
    if (child instanceof Element) {
      const tag = child.tagName.toUpperCase();
      if (isExcludedElement(child) || isElementHidden(child)) {
        continue;
      }
      if (tag === 'BR') {
        out += ' ';
        continue;
      }
      out += collectCleanBlockText(child);
    } else if (child.nodeType === Node.TEXT_NODE) {
      if (isDirectTextNodeUnrendered(root, child)) {
        continue;
      }
      out += child.textContent ?? '';
    }
  }
  return out;
}

function extractLiveRangeText(range: Range, doc: Document): string {
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const textNode = range.startContainer as Text;
    if (isLiveTextNodeExcludedOrHidden(textNode)) {
      return '';
    }
    const raw = textNode.data ?? '';
    const start = Math.max(0, Math.min(raw.length, range.startOffset));
    const end = Math.max(start, Math.min(raw.length, range.endOffset));
    return raw.slice(start, end).replace(/\s+/g, ' ').trim();
  }

  const walker = doc.createTreeWalker(
    range.commonAncestorContainer,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  );
  let out = '';
  let node = walker.nextNode();
  while (node) {
    if (node instanceof Element) {
      if (typeof range.intersectsNode !== 'function' || range.intersectsNode(node)) {
        const tag = node.tagName.toUpperCase();
        if (!isExcludedElement(node) && !isElementHidden(node)) {
          if (tag === 'BR' || (BLOCK_TAGS.has(tag) && out.length > 0 && !/\s$/.test(out))) {
            out += ' ';
          }
        }
      }
    } else if (node.nodeType === Node.TEXT_NODE) {
      if (typeof range.intersectsNode !== 'function' || range.intersectsNode(node)) {
        const textNode = node as Text;
        if (!isLiveTextNodeExcludedOrHidden(textNode)) {
          const raw = textNode.data ?? '';
          const start =
            textNode === range.startContainer
              ? Math.max(0, Math.min(raw.length, range.startOffset))
              : 0;
          const end =
            textNode === range.endContainer
              ? Math.max(start, Math.min(raw.length, range.endOffset))
              : raw.length;
          if (end > start) {
            out += raw.slice(start, end);
          }
        }
      }
    }
    node = walker.nextNode();
  }

  return out.replace(/\s+/g, ' ').trim();
}

function extractCleanRangeText(
  range: Range,
  fallbackSelectionText: string,
  doc: Document,
): string {
  if (
    range.startContainer &&
    range.endContainer &&
    typeof range.startOffset === 'number' &&
    typeof range.endOffset === 'number'
  ) {
    return extractLiveRangeText(range, doc);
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
  if (isExcludedElement(commonEl) || (commonEl !== null && isElementHidden(commonEl))) {
    return null;
  }

  const text = extractCleanRangeText(range, sel.toString(), doc);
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

export interface ArticleAwareExcerptCollection extends ViewportExcerptCollection {
  outlineHeadings: string[];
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

const QUESTION_ASCII_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'with',
  'this',
  'from',
  'what',
  'how',
  'why',
  'are',
  'was',
  'were',
  'about',
  'into',
  'does',
  'did',
  'can',
  'will',
  'not',
  'but',
  'have',
  'has',
  'its',
  'their',
  'our',
  'your',
  'which',
  'where',
  'when',
  'who',
  'they',
  'them',
  'then',
  'than',
  'also',
  'more',
  'some',
  'such',
  'only',
  'very',
  'just',
  'like',
  'here',
  'there',
  'is',
  'in',
  'on',
  'at',
  'to',
  'of',
  'by',
  'or',
  'an',
  'as',
  'be',
  'do',
  'if',
  'it',
  'me',
  'my',
  'no',
  'so',
  'up',
  'us',
  'we',
  'he',
]);

const QUESTION_CJK_STOPWORDS = new Set([
  '什么',
  '怎么',
  '为什么',
  '一下',
  '哪些',
  '如何',
  '这个',
  '那个',
  '文章',
  '页面',
  '这里',
  '哪里',
  '是否',
  '可以',
  '请问',
  '总结',
  '解释',
  '介绍',
  '讲了',
  '内容',
  '部分',
  '段落',
  '意思',
]);

function extractMeaningfulQuestionTokens(question?: string): string[] {
  const trimmed = question?.trim();
  if (!trimmed) return [];
  const tokens = new Set<string>();

  const asciiMatches = trimmed.toLowerCase().match(/[a-z0-9][a-z0-9._+-]{1,}/g) ?? [];
  for (const raw of asciiMatches) {
    const cleaned = raw.replace(/^[._+-]+|[._+-]+$/g, '');
    if (cleaned.length < 2) continue;
    if (QUESTION_ASCII_STOPWORDS.has(cleaned)) continue;
    tokens.add(cleaned);
  }

  const cjkChunks = trimmed.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const chunk of cjkChunks) {
    if (!QUESTION_CJK_STOPWORDS.has(chunk)) {
      tokens.add(chunk);
    }
    if (chunk.length > 2) {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const bigram = chunk.slice(i, i + 2);
        if (!QUESTION_CJK_STOPWORDS.has(bigram)) {
          tokens.add(bigram);
        }
      }
    }
  }

  return Array.from(tokens).slice(0, 24);
}

function sampleEvenlySelection<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (count >= items.length) return [...items];
  if (count === 1) return [items[0]];
  const out: T[] = [];
  const used = new Set<number>();
  for (let i = 0; i < count; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (count - 1));
    if (!used.has(idx)) {
      used.add(idx);
      out.push(items[idx]);
    }
  }
  for (let i = 0; i < items.length && out.length < count; i += 1) {
    if (!used.has(i)) {
      used.add(i);
      out.push(items[i]);
    }
  }
  return out;
}

function allocateExcerptBudgets(
  desiredLengths: readonly number[],
  maxTotalChars: number,
  maxItemChars: number,
): number[] {
  const count = desiredLengths.length;
  if (count === 0 || maxTotalChars <= 0 || maxItemChars <= 0) return [];

  const desired = desiredLengths.map((len) => Math.min(Math.max(0, len), maxItemChars));
  const totalDesired = desired.reduce((sum, len) => sum + len, 0);
  if (totalDesired <= maxTotalChars) {
    return desired;
  }

  // Ensure items get meaningful slices rather than 3-char stubs when total budget is small
  const minUsableFloor = Math.min(40, maxItemChars);
  const effectiveCount =
    maxTotalChars < minUsableFloor
      ? 1
      : Math.min(count, Math.max(1, Math.floor(maxTotalChars / minUsableFloor)));

  const budgets = new Array<number>(count).fill(0);
  const active = new Array<boolean>(effectiveCount).fill(true);
  let remaining = maxTotalChars;

  while (remaining > 0) {
    let activeCount = 0;
    for (let i = 0; i < effectiveCount; i += 1) {
      if (active[i] && budgets[i] < desired[i]) {
        activeCount += 1;
      } else {
        active[i] = false;
      }
    }
    if (activeCount === 0) break;

    const share = Math.floor(remaining / activeCount);
    if (share === 0) {
      for (let i = 0; i < effectiveCount && remaining > 0; i += 1) {
        if (!active[i] || budgets[i] >= desired[i]) continue;
        budgets[i] += 1;
        remaining -= 1;
      }
      break;
    }

    let granted = 0;
    for (let i = 0; i < effectiveCount; i += 1) {
      if (!active[i]) continue;
      const room = desired[i] - budgets[i];
      const add = Math.min(room, share);
      budgets[i] += add;
      granted += add;
      if (budgets[i] >= desired[i]) {
        active[i] = false;
      }
    }
    remaining -= granted;
    if (granted === 0) break;
  }

  return budgets;
}

interface ArticleExcerptCandidate {
  el: HTMLElement;
  text: string;
  docIndex: number;
  sourceRevision: number;
  sectionPath: string;
  headingText: string;
  isHeading: boolean;
  score: { tier: number; distance: number; docIndex: number };
}

function pickCrossSectionRepresentatives(
  unpicked: readonly ArticleExcerptCandidate[],
  slots: number,
): ArticleExcerptCandidate[] {
  if (slots <= 0 || unpicked.length === 0) return [];
  if (unpicked.length <= slots) return [...unpicked];

  const sectionBuckets: ArticleExcerptCandidate[][] = [];
  let currentKey: string | null = null;
  for (const item of unpicked) {
    const topSection = item.sectionPath.split('.')[0] || '0';
    if (topSection !== currentKey) {
      currentKey = topSection;
      sectionBuckets.push([item]);
    } else {
      sectionBuckets[sectionBuckets.length - 1].push(item);
    }
  }

  if (sectionBuckets.length >= 2) {
    const activeBuckets =
      sectionBuckets.length <= slots
        ? sectionBuckets
        : sampleEvenlySelection(sectionBuckets, slots);
    const picked: ArticleExcerptCandidate[] = [];
    const pickedSet = new Set<ArticleExcerptCandidate>();

    // Pass 1: 1 representative per sampled section bucket (preferring non-heading prose)
    for (const bucket of activeBuckets) {
      if (picked.length >= slots) break;
      const substantive = bucket.filter((b) => !b.isHeading);
      const rep = substantive.length > 0 ? substantive[0] : bucket[0];
      if (!pickedSet.has(rep)) {
        pickedSet.add(rep);
        picked.push(rep);
      }
    }

    // Pass 2: fill any remaining slots evenly across leftover candidates
    if (picked.length < slots) {
      const leftovers = unpicked.filter((c) => !pickedSet.has(c));
      const substantiveLeftovers = leftovers.filter((c) => !c.isHeading);
      const pool = substantiveLeftovers.length >= slots - picked.length ? substantiveLeftovers : leftovers;
      for (const extra of sampleEvenlySelection(pool, slots - picked.length)) {
        if (!pickedSet.has(extra)) {
          pickedSet.add(extra);
          picked.push(extra);
        }
      }
    }

    return picked.sort((a, b) => a.docIndex - b.docIndex);
  }

  const substantive = unpicked.filter((c) => !c.isHeading);
  const pool = substantive.length >= slots ? substantive : unpicked;
  return sampleEvenlySelection(pool, slots).sort((a, b) => a.docIndex - b.docIndex);
}

/**
 * Collects cross-section article-aware excerpts and outline headings for free-ask Q&A (Batch 4.2, F-010):
 * 1. Current viewport blocks (up to 4)
 * 2. Keyword-matched cross-section blocks matching meaningful tokens in `question` (up to 4)
 * 3. Evenly distributed cross-section representative blocks spanning early/mid/late sections
 */
export function collectArticleAwareExcerptManifest(
  doc: Document = document,
  question?: string,
  options?: { maxItems?: number; maxTotalChars?: number; maxItemChars?: number },
): ArticleAwareExcerptCollection {
  const elementsByExcerptId = new Map<string, HTMLElement>();
  const maxItems = Math.max(0, Math.floor(options?.maxItems ?? MAX_EXCERPT_MANIFEST_ITEMS));
  const maxTotalChars = Math.max(
    0,
    Math.floor(options?.maxTotalChars ?? MAX_EXCERPT_MANIFEST_TOTAL_CHARS),
  );
  const maxItemChars = Math.max(0, Math.floor(options?.maxItemChars ?? MAX_EXCERPT_ITEM_CHARS));

  if (!doc.body) {
    return { manifest: [], elementsByExcerptId, outlineHeadings: [] };
  }

  const structureSnapshot = buildArticleStructureSnapshot(doc);
  const outlineHeadings = sampleEvenlySelection(
    structureSnapshot.headings,
    MAX_FOLLOWUP_OUTLINE_HEADINGS,
  )
    .map((h) => clipTextSafely(`H${h.level}: ${h.text}`, MAX_FOLLOWUP_OUTLINE_HEADING_CHARS))
    .filter(Boolean);

  if (maxItems === 0 || maxTotalChars === 0 || maxItemChars === 0) {
    return { manifest: [], elementsByExcerptId, outlineHeadings };
  }

  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;

  const eligibleBlocks = collectReadableBlocks(doc.body);
  const candidates: ArticleExcerptCandidate[] = [];

  for (let i = 0; i < eligibleBlocks.length; i += 1) {
    const el = eligibleBlocks[i];
    if (!el.isConnected || !isEligibleReadableElement(el)) continue;
    const text = normalizeExcerptText(extractSourceText(el));
    if (!text) continue;
    const sourceRevision = computeSourceRevision(text);
    const structMeta = structureSnapshot.blocks[candidates.length];
    const alignedMeta =
      structMeta && structMeta.sourceRevision === sourceRevision ? structMeta : undefined;
    const tag = el.tagName.toUpperCase();
    candidates.push({
      el,
      text,
      docIndex: i,
      sourceRevision,
      sectionPath: alignedMeta?.sectionPath ?? '0',
      headingText: alignedMeta?.headingText ?? '',
      isHeading: alignedMeta ? alignedMeta.role === 'heading' : /^H[1-6]$/.test(tag),
      score: scoreBlockForViewport(el, i, vh, vw),
    });
  }

  if (candidates.length === 0) {
    return { manifest: [], elementsByExcerptId, outlineHeadings };
  }

  const selected: ArticleExcerptCandidate[] = [];
  const pickedDocIndices = new Set<number>();

  // Tier 1: Viewport-intersecting blocks (priority tier 0, up to 4)
  const viewportCap = Math.min(4, maxItems);
  const viewportCandidates = candidates
    .filter((c) => c.score.tier === 0)
    .sort((a, b) => a.docIndex - b.docIndex);
  for (const cand of viewportCandidates) {
    if (selected.length >= viewportCap) break;
    selected.push(cand);
    pickedDocIndices.add(cand.docIndex);
  }

  // Tier 2: Keyword-matched cross-section blocks matching meaningful question tokens (up to 4)
  const queryTokens = extractMeaningfulQuestionTokens(question);
  if (queryTokens.length > 0 && selected.length < maxItems) {
    const keywordCap = Math.min(4, maxItems - selected.length);
    const scoredMatches: Array<{ cand: ArticleExcerptCandidate; matchScore: number }> = [];
    for (const cand of candidates) {
      if (pickedDocIndices.has(cand.docIndex)) continue;
      const lowerText = cand.text.toLowerCase();
      const lowerHeading = cand.headingText.toLowerCase();
      let matchScore = 0;
      for (const token of queryTokens) {
        if (lowerText.includes(token)) {
          matchScore += 1;
        } else if (lowerHeading && lowerHeading.includes(token)) {
          matchScore += 0.5;
        }
      }
      if (matchScore > 0) {
        scoredMatches.push({ cand, matchScore });
      }
    }

    scoredMatches.sort((a, b) => {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      if (a.cand.isHeading !== b.cand.isHeading) return a.cand.isHeading ? 1 : -1;
      return a.cand.docIndex - b.cand.docIndex;
    });

    for (let i = 0; i < scoredMatches.length && i < keywordCap; i += 1) {
      const cand = scoredMatches[i].cand;
      selected.push(cand);
      pickedDocIndices.add(cand.docIndex);
    }
  }

  // Tier 3: Evenly distributed cross-section representative blocks across early/mid/late sections
  if (selected.length < maxItems) {
    const unpicked = candidates.filter((c) => !pickedDocIndices.has(c.docIndex));
    const reps = pickCrossSectionRepresentatives(unpicked, maxItems - selected.length);
    for (const cand of reps) {
      selected.push(cand);
      pickedDocIndices.add(cand.docIndex);
    }
  }

  const budgets = allocateExcerptBudgets(
    selected.map((c) => c.text.length),
    maxTotalChars,
    maxItemChars,
  );

  const manifest: ArticleExcerptManifestItem[] = [];
  let totalChars = 0;

  for (let i = 0; i < selected.length; i += 1) {
    if (manifest.length >= maxItems) break;
    const budget = Math.min(budgets[i] ?? 0, maxTotalChars - totalChars, maxItemChars);
    if (budget <= 0) continue;

    const candidate = selected[i];
    const clipped = clipTextSafely(candidate.text, budget);
    if (!clipped) continue;

    const excerptId = `P${manifest.length + 1}`;
    const blockId = getStableBlockId(candidate.el, candidate.docIndex, candidate.text);

    manifest.push({
      excerptId,
      blockId,
      text: clipped,
      sourceRevision: candidate.sourceRevision,
    });
    elementsByExcerptId.set(excerptId, candidate.el);
    totalChars += clipped.length;
  }

  return { manifest, elementsByExcerptId, outlineHeadings };
}
