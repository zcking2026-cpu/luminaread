import type { PageTranslationMode } from '../shared/types/messages';
import type {
  BilingualStyle,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../shared/types/settings';
import {
  extractTermPairs,
  formatTermsContextLine,
  selectRelevantTerms,
  type TermPair,
} from '../shared/utils/glossary';
import { parseSafeInlineMarkup } from '../shared/utils/inline-markup';
import { isTranslatableProseText, isTranslatableTableCellText } from '../shared/utils/text';
import { normalizePageUrl } from '../shared/utils/url';
import {
  MAX_BATCH_ITEM_CHARS,
  MAX_BATCH_TEXTS,
  MAX_BATCH_TOTAL_CHARS,
  MAX_CACHE_LOOKUP_ITEM_CHARS,
  MAX_PAGE_TITLE_CHARS,
} from '../shared/validation/limits';

export const LONG_BLOCK_SPLIT_TARGET = 3_500;

function findLastParagraphBreak(text: string, minPos: number, limit: number): number {
  const searchWindow = text.slice(0, Math.min(text.length, limit + 2));
  let idx = searchWindow.lastIndexOf('\n\n');
  while (idx >= minPos) {
    if (idx <= limit) {
      return idx;
    }
    idx = searchWindow.lastIndexOf('\n\n', idx - 1);
  }
  return -1;
}

function findLastNewlineBreak(text: string, minPos: number, limit: number): number {
  const searchWindow = text.slice(0, Math.min(text.length, limit + 1));
  let idx = searchWindow.lastIndexOf('\n');
  while (idx >= minPos) {
    if (idx <= limit) {
      return idx;
    }
    idx = searchWindow.lastIndexOf('\n', idx - 1);
  }
  return -1;
}

function findLastSentenceBoundary(text: string, minPos: number, limit: number): number {
  const upper = Math.min(text.length, limit);
  for (let end = upper; end >= Math.max(1, minPos); end -= 1) {
    const ch = text[end - 1];
    if (ch === '。' || ch === '！' || ch === '？') {
      return end;
    }
    if (ch === '.' || ch === '?' || ch === '!') {
      if (end >= text.length || /\s/.test(text[end])) {
        return end;
      }
    }
  }
  return -1;
}

function findLastWhitespaceBoundary(text: string, minPos: number, limit: number): number {
  const upper = Math.min(text.length, limit);
  for (let end = upper; end >= Math.max(1, minPos); end -= 1) {
    if (end < text.length && /\s/.test(text[end]) && !/\s/.test(text[end - 1])) {
      return end;
    }
  }
  return -1;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Deterministically splits oversized text blocks into chunks <= `maxChunkChars`,
 * preferring paragraph breaks -> line breaks -> sentence punctuation -> whitespace -> hard cut.
 */
export function splitLongBlockText(
  text: string,
  maxChunkChars: number = LONG_BLOCK_SPLIT_TARGET,
): string[] {
  const limit = Math.max(1, Math.floor(maxChunkChars));
  let remaining = text.trim();
  if (!remaining) return [];
  if (remaining.length <= limit) return [remaining];

  const chunks: string[] = [];
  const minPreferred = Math.max(1, Math.floor(limit * 0.25));

  while (remaining.length > 0) {
    remaining = remaining.trimStart();
    if (!remaining) break;
    if (remaining.length <= limit) {
      const tail = remaining.trimEnd();
      if (tail) chunks.push(tail);
      break;
    }

    let cut = -1;
    let nextOffset = -1;

    const tryPick = (minPos: number): boolean => {
      const paraIdx = findLastParagraphBreak(remaining, minPos, limit);
      if (paraIdx > 0) {
        cut = paraIdx;
        nextOffset = paraIdx + 2;
        return true;
      }
      const lineIdx = findLastNewlineBreak(remaining, minPos, limit);
      if (lineIdx > 0) {
        cut = lineIdx;
        nextOffset = lineIdx + 1;
        return true;
      }
      const sentEnd = findLastSentenceBoundary(remaining, minPos, limit);
      if (sentEnd > 0) {
        cut = sentEnd;
        nextOffset = sentEnd;
        return true;
      }
      const wsEnd = findLastWhitespaceBoundary(remaining, minPos, limit);
      if (wsEnd > 0) {
        cut = wsEnd;
        nextOffset = wsEnd;
        return true;
      }
      return false;
    };

    if (!tryPick(minPreferred)) {
      tryPick(1);
    }

    if (cut <= 0) {
      cut = limit;
      if (
        cut > 1 &&
        cut < remaining.length &&
        isHighSurrogate(remaining.charCodeAt(cut - 1)) &&
        isLowSurrogate(remaining.charCodeAt(cut))
      ) {
        cut -= 1;
      }
      nextOffset = cut;
    }

    const chunk = remaining.slice(0, cut).trimEnd();
    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(Math.max(cut, nextOffset));
  }

  return chunks;
}

export type BatchProgressCallback = (
  index: number,
  text: string,
  done: boolean,
  markupFormat?: TranslationMarkupFormat,
) => void;

export interface ForcedRetranslateIntent {
  expectedPageUrl?: string;
  expectedProviderFingerprint?: string;
  translationStyle?: TranslationStyle;
  expectedProfileGeneration?: number;
}

export interface BatchTranslateOptions {
  cacheOnly?: boolean;
  bypassCache?: boolean;
  pageUrl?: string;
  contextBefore?: string;
  expectedPageUrl?: string;
  translationStyle?: TranslationStyle;
  expectedProviderFingerprint?: string;
  expectedProfileGeneration?: number;
  legacyTexts?: Array<string | undefined>;
}

export type BatchTranslateReturn =
  | string[]
  | {
      translations: string[];
      markupFormats?: Array<TranslationMarkupFormat | undefined>;
    };

export interface BatchUsageCallbackPayload {
  usagePersisted?: boolean;
  hadError?: boolean;
}

export interface BilingualTranslatorOptions {
  translateBatch?: (
    texts: string[],
    pageTitle: string,
    signal: AbortSignal,
    options?: BatchTranslateOptions,
  ) => Promise<BatchTranslateReturn>;
  translateBatchStream?: (
    texts: string[],
    pageTitle: string,
    signal: AbortSignal,
    onProgress: BatchProgressCallback,
    options?: BatchTranslateOptions,
  ) => Promise<BatchTranslateReturn>;
  style: BilingualStyle;
  translationStyle?: TranslationStyle;
  highlightKeyPoints?: boolean;
  batchSize?: number;
  maxBatchChars?: number;
  maxConcurrent?: number;
  onRestoreStateChange?: (state: { isCacheOnlyRestored: boolean; uncachedCount: number }) => void;
  onBatchSettled?: (info: BatchUsageCallbackPayload) => void;
  getPageUrl?: () => string;
}

interface RenderTranslationState {
  loading: boolean;
  streaming: boolean;
  isError: boolean;
  enableHighlights?: boolean;
}

interface CachedTranslationEntry {
  text: string;
  markupFormat?: TranslationMarkupFormat;
}

const CANDIDATE_SELECTOR =
  'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, dd, dt, figcaption, summary, legend, label, div';
const EXCLUDED_ANCESTORS =
  'nav, header, footer, pre, code, kbd, samp, script, style, noscript, svg, button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block';
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const SHORT_LABEL_TAGS = new Set([
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SUMMARY',
  'DT',
  'LEGEND',
  'LABEL',
]);
const NEST_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DD', 'DT', 'FIGCAPTION']);
const PHRASING_NEST_TAGS = new Set(['SUMMARY', 'LEGEND', 'LABEL']);
const SEMANTIC_CONTENT_CONTAINERS =
  'aside, [role="complementary"], [role="dialog"], [aria-modal="true"], article, form';
const LEAF_DIV_FORBIDDEN_CHILDREN =
  'p, div, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, table, pre, section, article, nav, header, footer, aside';
const CONTROL_CANDIDATE_SELECTOR = 'form, input, textarea, select, button, [contenteditable]';
const NESTED_CONTAINER_CHILDREN = 'pre, ul, ol, table';
const EMBEDDED_MEDIA_SELECTOR = 'img, picture, video, audio, figure, iframe, canvas';
const IGNORED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);

const DEFAULT_BATCH_SIZE = 18;
const DEFAULT_MAX_BATCH_CHARS = 3500;
const DEFAULT_MAX_CONCURRENT = 2;
const FLUSH_DEBOUNCE_MS = 60;
const MUTATION_DEBOUNCE_MS = 180;
const TEXT_UPDATE_DEBOUNCE_MS = 450;
const MIN_NON_BUTTON_TEXT_CHARS = 8;
const PREFORMATTED_WHITE_SPACE = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);

function hasEmbeddedMedia(el: HTMLElement): boolean {
  return Boolean(el.querySelector(EMBEDDED_MEDIA_SELECTOR));
}

function isTransparentColor(color: string | undefined): boolean {
  const trimmed = color?.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent') return true;
  if (/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(trimmed)) return true;
  if (/\/\s*0(?:\.0+)?%?\s*\)$/.test(trimmed)) return true;
  return false;
}

function isHorizontalLayout(cs: CSSStyleDeclaration): boolean {
  if (cs.display === 'grid' || cs.display === 'inline-grid') return true;
  if (
    (cs.display === 'flex' || cs.display === 'inline-flex') &&
    (!cs.flexDirection || cs.flexDirection.startsWith('row'))
  ) {
    return true;
  }
  return false;
}

function hasVisibleBorder(cs: CSSStyleDeclaration): boolean {
  const sides: Array<[string, string]> = [
    [cs.borderTopStyle, cs.borderTopWidth],
    [cs.borderRightStyle, cs.borderRightWidth],
    [cs.borderBottomStyle, cs.borderBottomWidth],
    [cs.borderLeftStyle, cs.borderLeftWidth],
  ];
  return sides.some(
    ([style, width]) => Boolean(style) && style !== 'none' && parseFloat(width || '0') > 0,
  );
}

function isMultiColumnOrHorizontalSelf(cs: CSSStyleDeclaration): boolean {
  if (
    (cs.display === 'flex' || cs.display === 'inline-flex') &&
    (!cs.flexDirection || cs.flexDirection.startsWith('row'))
  ) {
    return true;
  }
  if (cs.display === 'grid' || cs.display === 'inline-grid') {
    if (cs.gridAutoFlow?.toLowerCase().includes('column')) return true;
    const cols = cs.gridTemplateColumns?.trim().toLowerCase() ?? '';
    if (cols && cols !== 'none') {
      // Multi-track grid template (e.g. "1fr 1fr", "200px 1fr", "repeat(2, ...)") stays horizontal.
      // F-015: Strip named grid line tokens like "[main-start] 1fr [main-end]" before counting tracks.
      if (/\brepeat\(\s*(?:auto-fill|auto-fit|[2-9]\d*)/i.test(cols)) return true;
      const normalizedCols = cols.replace(/\[[^\]]*\]/g, ' ').trim();
      const trackCount = normalizedCols ? normalizedCols.split(/\s+/).filter(Boolean).length : 0;
      if (trackCount >= 2) return true;
    }
    return false;
  }
  return false;
}

function isStyledBoxContainer(sourceEl: HTMLElement): boolean {
  if (HEADING_TAGS.has(sourceEl.tagName)) return false;
  const cs = window.getComputedStyle(sourceEl);
  if (isMultiColumnOrHorizontalSelf(cs)) return false;

  const hasBg = !isTransparentColor(cs.backgroundColor);
  const hasBorder = hasVisibleBorder(cs);
  const hasCardShape =
    parseFloat(cs.borderTopLeftRadius || '0') >= 4 &&
    (parseFloat(cs.paddingTop || '0') >= 6 || parseFloat(cs.paddingLeft || '0') >= 8);
  const hasPreLines = PREFORMATTED_WHITE_SPACE.has(cs.whiteSpace?.trim().toLowerCase() ?? '');
  return hasBg || hasBorder || hasCardShape || hasPreLines;
}

function shouldPreserveLineBreaks(el: HTMLElement): boolean {
  if (el.querySelector('br')) return true;
  const ws = window.getComputedStyle(el).whiteSpace?.trim().toLowerCase() ?? '';
  return PREFORMATTED_WHITE_SPACE.has(ws);
}

function normalizeExtractedText(raw: string, preserveLineBreaks: boolean): string {
  if (!preserveLineBreaks) {
    return raw.replace(/\s+/g, ' ').trim();
  }
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isValidNonZeroCssValue(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return !/^0+(?:\.0+)?(?:[a-z%]+)?$/i.test(trimmed);
}

function clearTypographyVars(el: HTMLElement): void {
  el.style.removeProperty('--lr-source-font-size');
  el.style.removeProperty('--lr-source-line-height');
  el.style.removeProperty('--lr-source-font-weight');
}

function clearHiddenNested(el: HTMLElement): void {
  delete el.dataset.lrHiddenNested;
  for (const child of Array.from(el.children)) {
    if (child instanceof HTMLElement && child.dataset.lrPreserveMedia === 'true') {
      delete child.dataset.lrPreserveMedia;
    }
  }
  clearTypographyVars(el);
}

function getNestingPlacement(sourceEl: HTMLElement): {
  nest: boolean;
  styledCard: boolean;
  phrasingNest: boolean;
} {
  if (
    PHRASING_NEST_TAGS.has(sourceEl.tagName) ||
    (HEADING_TAGS.has(sourceEl.tagName) && sourceEl.parentElement?.tagName === 'SUMMARY')
  ) {
    return { nest: true, styledCard: false, phrasingNest: true };
  }
  if (NEST_INSIDE_TAGS.has(sourceEl.tagName)) {
    return { nest: true, styledCard: false, phrasingNest: false };
  }
  if (hasEmbeddedMedia(sourceEl)) {
    return { nest: true, styledCard: false, phrasingNest: sourceEl.tagName === 'P' };
  }
  const parent = sourceEl.parentElement;
  if (parent && isHorizontalLayout(window.getComputedStyle(parent))) {
    return { nest: true, styledCard: false, phrasingNest: false };
  }
  if (isStyledBoxContainer(sourceEl)) {
    return { nest: true, styledCard: true, phrasingNest: false };
  }
  return { nest: false, styledCard: false, phrasingNest: false };
}

function collectTextFromChildren(root: Node, excludeButtons: boolean): string {
  let text = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        IGNORED_TEXT_TAGS.has(tag) ||
        (excludeButtons && tag === 'BUTTON')
      ) {
        continue;
      }
      if (tag === 'BR') {
        text += '\n';
        continue;
      }
      text += collectTextFromChildren(node, excludeButtons);
    } else if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? '';
    }
  }
  return text;
}

function extractSourceText(el: HTMLElement): string {
  // Exclude any previously injected bilingual block nested inside LI/TD/TH/DD or styled cards
  return normalizeExtractedText(collectTextFromChildren(el, false), shouldPreserveLineBreaks(el));
}

function extractTextExcludingButtons(el: HTMLElement): string {
  return normalizeExtractedText(collectTextFromChildren(el, true), shouldPreserveLineBreaks(el));
}

function isNearViewport(el: HTMLElement, fallbackBlock?: HTMLElement): boolean {
  // F-009: When Chinese mode hides sourceEl (display: none -> zero rect), measure the connected translation sibling.
  const target =
    el.dataset.lrHiddenSource === 'true' && fallbackBlock?.isConnected ? fallbackBlock : el;
  if (typeof target.getBoundingClientRect !== 'function') return true;
  const rect = target.getBoundingClientRect();
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
  return rect.bottom >= -240 && rect.top <= vh + 240;
}

function collectFormattedChildren(
  root: Node,
  plainLength: number,
  inBold: boolean,
  preserveLineBreaks: boolean,
): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (node.classList.contains('lr-bilingual-block') || IGNORED_TEXT_TAGS.has(tag)) {
        continue;
      }
      if (tag === 'BR') {
        out += '\n';
        continue;
      }
      if (!inBold && (tag === 'STRONG' || tag === 'B')) {
        const raw = collectTextFromChildren(node, false);
        const hasHardBreak = preserveLineBreaks && raw.includes('\n');
        const inner = raw.replace(/\s+/g, ' ').trim();
        if (
          !hasHardBreak &&
          inner.length >= 2 &&
          inner.length <= 80 &&
          inner.length < plainLength * 0.85
        ) {
          const lead = /^\s/.test(raw) ? ' ' : '';
          const trail = /\s$/.test(raw) ? ' ' : '';
          out += `${lead}**${inner}**${trail}`;
          continue;
        }
        out += collectFormattedChildren(node, plainLength, true, preserveLineBreaks);
        continue;
      }
      out += collectFormattedChildren(node, plainLength, inBold, preserveLineBreaks);
    } else if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

function extractFormattedSourceText(el: HTMLElement): string {
  const preserveLineBreaks = shouldPreserveLineBreaks(el);
  const plain = normalizeExtractedText(collectTextFromChildren(el, false), preserveLineBreaks);
  if (!plain) return '';
  return normalizeExtractedText(
    collectFormattedChildren(el, plain.length, false, preserveLineBreaks),
    preserveLineBreaks,
  );
}

/**
 * Exact pre-feature (main) formatted source extractor for lossless DB v3 cache compatibility:
 * treats <br> as an empty element, collapses all whitespace to single spaces, and wraps <strong>/<b>
 * without the post-feature hasHardBreak exemption.
 */
function collectLegacyTextFromChildren(root: Node): string {
  let text = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (node.classList.contains('lr-bilingual-block') || IGNORED_TEXT_TAGS.has(tag)) {
        continue;
      }
      text += collectLegacyTextFromChildren(node);
    } else if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? '';
    }
  }
  return text;
}

function collectLegacyFormattedChildren(root: Node, plainLength: number, inBold: boolean): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (node.classList.contains('lr-bilingual-block') || IGNORED_TEXT_TAGS.has(tag)) {
        continue;
      }
      if (!inBold && (tag === 'STRONG' || tag === 'B')) {
        const raw = collectLegacyTextFromChildren(node);
        const inner = raw.replace(/\s+/g, ' ').trim();
        if (inner.length >= 2 && inner.length <= 80 && inner.length < plainLength * 0.85) {
          const lead = /^\s/.test(raw) ? ' ' : '';
          const trail = /\s$/.test(raw) ? ' ' : '';
          out += `${lead}**${inner}**${trail}`;
          continue;
        }
        out += collectLegacyFormattedChildren(node, plainLength, true);
        continue;
      }
      out += collectLegacyFormattedChildren(node, plainLength, inBold);
    } else if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

function extractLegacyFormattedSourceText(el: HTMLElement): string {
  const plain = collectLegacyTextFromChildren(el).replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  return collectLegacyFormattedChildren(el, plain.length, false).replace(/\s+/g, ' ').trim();
}

function makeMemoryCacheKey(formattedText: string, legacyIdentity: string | undefined): string {
  return `K:${formattedText.length}:${formattedText}:${legacyIdentity ?? ''}`;
}

function makeSourceRevisionKey(formattedText: string, legacyIdentity: string | undefined): string {
  return `${formattedText.length}:${formattedText}:${legacyIdentity ?? ''}`;
}

function renderSafeFormattedText(
  container: HTMLElement,
  text: string,
  options?: { enableHighlights?: boolean; streaming?: boolean },
): void {
  container.replaceChildren();
  const tokens = parseSafeInlineMarkup(text, {
    enableHighlights: options?.enableHighlights ?? true,
    streaming: options?.streaming ?? false,
  });

  for (const token of tokens) {
    if (token.type === 'text') {
      container.appendChild(document.createTextNode(token.value));
    } else if (token.type === 'bold') {
      const strong = document.createElement('strong');
      strong.textContent = token.value;
      container.appendChild(strong);
    } else {
      const mark = document.createElement('mark');
      mark.className = 'lr-key-highlight';
      if (token.bold) {
        const strong = document.createElement('strong');
        strong.textContent = token.value;
        mark.appendChild(strong);
      } else {
        mark.textContent = token.value;
      }
      container.appendChild(mark);
    }
  }
}

/**
 * Single native-control predicate shared across discovery, live eligibility, and Chinese-mode placement:
 * - Form inputs, nested forms, and editable elements are always blocking controls.
 * - <button> is blocking if explicit type="submit"|"reset", OR if type is omitted/invalid AND
 *   the button is associated with a form (inside <form>, .form !== null, or has [form] attribute).
 * - Explicit <button type="button"> is an operable non-blocking inline control even when form-associated.
 */
function isBlockingFormControl(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (tag === 'FORM' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (
    el.hasAttribute('contenteditable') &&
    el.getAttribute('contenteditable')?.trim().toLowerCase() !== 'false'
  ) {
    return true;
  }
  if (tag === 'BUTTON') {
    const rawType = el.getAttribute('type')?.trim().toLowerCase();
    if (rawType === 'submit' || rawType === 'reset') return true;
    if (rawType === 'button') return false;
    // Omitted or invalid type defaults to submit when associated with a form
    const btn = el as HTMLButtonElement;
    return btn.form !== null || el.closest('form') !== null || el.hasAttribute('form');
  }
  return false;
}

function hasBlockingFormControlDescendant(el: HTMLElement): boolean {
  const candidates = el.querySelectorAll(CONTROL_CANDIDATE_SELECTOR);
  for (const ctrl of Array.from(candidates)) {
    if (isBlockingFormControl(ctrl)) return true;
  }
  return false;
}

function hasOperableInlineControl(el: HTMLElement): boolean {
  if (el.querySelector('label, summary')) return true;
  const buttons = el.querySelectorAll('button');
  for (const btn of Array.from(buttons)) {
    // Text-bearing inline glossary buttons (e.g. TryHackMe <button>LLM</button>) are part of the
    // translated prose and should respect pure Chinese mode; only empty icon-only action buttons
    // (no text equivalent in the translation) require keeping the source visible.
    if (!isBlockingFormControl(btn) && (btn.textContent?.trim().length ?? 0) === 0) {
      return true;
    }
  }
  return false;
}

function isTableCellElement(el: HTMLElement): boolean {
  return (
    el.tagName === 'TH' ||
    el.tagName === 'TD' ||
    (el.tagName === 'P' && el.closest('td, th') !== null)
  );
}

function collectNonCodeText(root: Node): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        IGNORED_TEXT_TAGS.has(tag) ||
        tag === 'CODE' ||
        tag === 'KBD' ||
        tag === 'SAMP'
      ) {
        continue;
      }
      out += collectNonCodeText(node);
    } else if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

function isPureCodeCell(el: HTMLElement): boolean {
  if (!el.querySelector('code, kbd, samp')) return false;
  return collectNonCodeText(el).trim().length === 0;
}

function isEligibleReadableElement(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.closest(EXCLUDED_ANCESTORS)) return false;
  if (hasBlockingFormControlDescendant(el)) return false;
  if (el.querySelector('button')) {
    if (extractTextExcludingButtons(el).length < MIN_NON_BUTTON_TEXT_CHARS) return false;
  }
  if (el.querySelector(NESTED_CONTAINER_CHILDREN)) return false;
  return true;
}

function isTranslatableElementText(el: HTMLElement, text: string): boolean {
  if (SHORT_LABEL_TAGS.has(el.tagName)) {
    return isTranslatableHeadingText(text);
  }
  if (isTableCellElement(el)) {
    if (isPureCodeCell(el)) return false;
    return isTranslatableTableCellText(text);
  }
  if (el.tagName === 'DIV') {
    return isTranslatableProseText(text, { minChars: 12, minLatin: 8 });
  }
  return isTranslatableProseText(text, { minChars: 8, minLatin: 6 });
}

function isTranslatableHeadingText(text: string): boolean {
  const latinMatches = text.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 3) return false;
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  return latinMatches.length / letterTotal >= 0.5;
}

function collectReadableBlocksIn(root: ParentNode): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR));
  const rawAccepted: HTMLElement[] = [];

  for (const el of all) {
    if (el.closest(EXCLUDED_ANCESTORS)) continue;
    if (hasBlockingFormControlDescendant(el)) continue;
    if (el.querySelector('button')) {
      if (extractTextExcludingButtons(el).length < MIN_NON_BUTTON_TEXT_CHARS) continue;
    }
    if (el.querySelector(NESTED_CONTAINER_CHILDREN)) continue;

    if (el.tagName === 'DIV') {
      if (el.querySelector(LEAF_DIV_FORBIDDEN_CHILDREN)) continue;
      const text = extractSourceText(el);
      if (!isTranslatableProseText(text, { minChars: 12, minLatin: 8 })) continue;
      rawAccepted.push(el);
      continue;
    }

    if (SHORT_LABEL_TAGS.has(el.tagName)) {
      if (el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
      const text = extractSourceText(el);
      if (!isTranslatableHeadingText(text)) continue;
      rawAccepted.push(el);
      continue;
    }

    if (isTableCellElement(el)) {
      if (el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
      if (isPureCodeCell(el)) continue;
      const text = extractSourceText(el);
      if (!isTranslatableTableCellText(text)) continue;
      rawAccepted.push(el);
      continue;
    }

    // Skip container elements that wrap other block paragraphs to avoid duplicate translations
    if (el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
    const text = extractSourceText(el);
    if (!isTranslatableProseText(text, { minChars: 8, minLatin: 6 })) continue;
    rawAccepted.push(el);
  }

  // Deduplicate ancestors if a nested candidate (e.g. leaf div inside li/td, or h2 inside summary) was already accepted
  const acceptedSet = new Set(rawAccepted);
  const ancestorsToDrop = new Set<HTMLElement>();
  for (const el of rawAccepted) {
    let parent = el.parentElement;
    while (parent) {
      if (acceptedSet.has(parent)) {
        ancestorsToDrop.add(parent);
      }
      parent = parent.parentElement;
    }
  }
  return rawAccepted.filter((el) => !ancestorsToDrop.has(el));
}

function findTopLevelMainElements(root: ParentNode): HTMLElement[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('main, [role="main"]'));
  return candidates.filter((el) => {
    if (el.closest(EXCLUDED_ANCESTORS)) return false;
    const ancestorMain = el.parentElement?.closest('main, [role="main"]');
    return !ancestorMain || !root.contains(ancestorMain);
  });
}

function findTopLevelWrapperUnderBody(
  el: HTMLElement,
  bodyEl: Element,
  mainEl: HTMLElement,
): HTMLElement {
  let cur: HTMLElement = el;
  while (cur.parentElement && cur.parentElement !== bodyEl && !cur.parentElement.contains(mainEl)) {
    cur = cur.parentElement;
  }
  return cur;
}

function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  const allBlocks = collectReadableBlocksIn(root);
  if (allBlocks.length === 0) return allBlocks;

  const isBodyRoot =
    root === document.body || (root instanceof Element && root.tagName.toUpperCase() === 'BODY');
  if (!isBodyRoot) return allBlocks;

  const mains = findTopLevelMainElements(root);
  if (mains.length !== 1) return allBlocks;

  const mainEl = mains[0];
  const mainBlocks = allBlocks.filter((el) => mainEl.contains(el));
  if (mainBlocks.length < 2) return allBlocks;

  const allChars = allBlocks.reduce((sum, el) => sum + extractSourceText(el).length, 0);
  const mainChars = mainBlocks.reduce((sum, el) => sum + extractSourceText(el).length, 0);
  if (allChars === 0 || mainChars / allChars < 0.5) {
    return allBlocks;
  }

  // Dominant single <main> / [role="main"] detected:
  // Always keep <main> blocks; outside <main>, keep any semantic content panel (>= 1 eligible block)
  // and keep generic wrappers only when substantive (>= 2 blocks OR >= 60 chars), skipping small promo widgets.
  const keptSet = new Set<HTMLElement>(mainBlocks);
  const genericGroups = new Map<HTMLElement, HTMLElement[]>();
  const bodyEl = root as Element;

  for (const el of allBlocks) {
    if (keptSet.has(el)) continue;
    const semanticContainer = el.closest(SEMANTIC_CONTENT_CONTAINERS);
    if (semanticContainer && !semanticContainer.contains(mainEl)) {
      keptSet.add(el);
      continue;
    }
    const wrapper = findTopLevelWrapperUnderBody(el, bodyEl, mainEl);
    const list = genericGroups.get(wrapper) ?? [];
    list.push(el);
    genericGroups.set(wrapper, list);
  }

  for (const group of genericGroups.values()) {
    const groupChars = group.reduce((sum, el) => sum + extractSourceText(el).length, 0);
    if (group.length >= 2 || groupChars >= 60) {
      for (const el of group) {
        keptSet.add(el);
      }
    }
  }

  return allBlocks.filter((el) => keptSet.has(el));
}

const MAX_DOM_CONTEXT_CHARS = 900;
const MAX_HEADING_CONTEXT_CHARS = 120;
const MAX_PREV_BLOCK_CONTEXT_CHARS = 220;
const MAX_PREV_ZH_CONTEXT_CHARS = 180;
const MAX_PAGE_GLOSSARY_TERMS = 24;

function compactContextSnippet(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/\[\[\/?hl\]\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function getHeadingLevel(el: HTMLElement): number | null {
  if (!HEADING_TAGS.has(el.tagName)) return null;
  return Number(el.tagName[1]);
}

function buildPrecedingDomContext(
  batch: HTMLElement[],
  orderedBlocks: HTMLElement[],
  batchTexts: string[],
  renderedBlocks: ReadonlyMap<HTMLElement, HTMLElement>,
  pageGlossary: ReadonlyMap<string, TermPair>,
): string | undefined {
  if (batch.length === 0 || orderedBlocks.length === 0) return undefined;
  const batchSet = new Set(batch);
  let firstIdx = -1;
  for (let i = 0; i < orderedBlocks.length; i++) {
    if (batchSet.has(orderedBlocks[i])) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx <= 0 && pageGlossary.size === 0) return undefined;

  const headingLines: string[] = [];
  const prevLines: string[] = [];
  let prevZhLine: string | undefined;

  if (firstIdx > 0) {
    const firstEl = orderedBlocks[firstIdx];
    const firstHeadingLevel = getHeadingLevel(firstEl);
    const startsNewMajorSection = firstHeadingLevel !== null && firstHeadingLevel <= 2;

    let minLevel = firstHeadingLevel ?? 7;
    for (let i = firstIdx - 1; i >= 0 && headingLines.length < 2; i--) {
      const el = orderedBlocks[i];
      if (!el.isConnected || batchSet.has(el)) continue;
      const level = getHeadingLevel(el);
      if (level !== null && level < minLevel) {
        const snippet = compactContextSnippet(extractSourceText(el), MAX_HEADING_CONTEXT_CHARS);
        if (snippet) {
          headingLines.unshift(`[Heading] ${snippet}`);
          minLevel = level;
        }
      }
    }

    let immediatePrevEl: HTMLElement | null = null;
    if (!startsNewMajorSection) {
      for (let i = firstIdx - 1; i >= 0 && prevLines.length < 2; i--) {
        const el = orderedBlocks[i];
        if (!el.isConnected || batchSet.has(el)) continue;
        const level = getHeadingLevel(el);
        if (level !== null) {
          if (level <= 2) break;
          continue;
        }
        const snippet = compactContextSnippet(extractSourceText(el), MAX_PREV_BLOCK_CONTEXT_CHARS);
        if (snippet) {
          if (!immediatePrevEl) immediatePrevEl = el;
          prevLines.unshift(`[Prev] ${snippet}`);
        }
      }
    }

    if (immediatePrevEl) {
      const renderedBlock = renderedBlocks.get(immediatePrevEl);
      if (
        renderedBlock &&
        renderedBlock.dataset.lrLoading !== 'true' &&
        renderedBlock.dataset.lrStreaming !== 'true' &&
        renderedBlock.dataset.lrError !== 'true'
      ) {
        const zhSnippet = compactContextSnippet(
          renderedBlock.textContent ?? '',
          MAX_PREV_ZH_CONTEXT_CHARS,
        );
        if (zhSnippet) {
          prevZhLine = `[Prev ZH] ${zhSnippet}`;
        }
      }
    }
  }

  const termsLine =
    pageGlossary.size > 0
      ? formatTermsContextLine(selectRelevantTerms(pageGlossary, batchTexts, 8), 260)
      : '';

  const lines = [
    ...headingLines,
    ...prevLines,
    ...(prevZhLine ? [prevZhLine] : []),
    ...(termsLine ? [termsLine] : []),
  ];
  if (lines.length === 0) return undefined;

  const out: string[] = [];
  let total = 0;
  for (const line of lines) {
    const sep = out.length > 0 ? 1 : 0;
    const remaining = MAX_DOM_CONTEXT_CHARS - total - sep;
    if (remaining <= 20) break;
    const fitted = line.length <= remaining ? line : compactContextSnippet(line, remaining);
    if (!fitted) continue;
    out.push(fitted);
    total += sep + fitted.length;
  }
  return out.length > 0 ? out.join('\n') : undefined;
}

export class BilingualTranslator {
  private mode: PageTranslationMode = 'off';
  private style: BilingualStyle;
  private translationStyle: TranslationStyle;
  private sessionTranslationStyle: TranslationStyle;
  private highlightKeyPoints: boolean;
  private forcedRetranslateIntent: ForcedRetranslateIntent | null = null;
  private readonly batchSize: number;
  private readonly maxBatchChars: number;
  private readonly maxConcurrent: number;
  private readonly translateBatch?: BilingualTranslatorOptions['translateBatch'];
  private readonly translateBatchStream?: BilingualTranslatorOptions['translateBatchStream'];
  private readonly onRestoreStateChangeCallback?: BilingualTranslatorOptions['onRestoreStateChange'];
  private readonly onBatchSettledCallback?: BilingualTranslatorOptions['onBatchSettled'];
  private readonly getPageUrl: () => string;
  private readonly cache = new Map<string, CachedTranslationEntry>();
  private readonly pageGlossary = new Map<string, TermPair>();
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private readonly sourceTextByElement = new Map<HTMLElement, string>();
  private readonly renderedSourceTextByElement = new Map<HTMLElement, string>();
  private sourceRevisionByElement = new WeakMap<HTMLElement, string>();
  private renderedRevisionByElement = new WeakMap<HTMLElement, string>();
  private readonly observedSet = new Set<HTMLElement>();
  private orderedReadableBlocks: HTMLElement[] = [];
  private readonly pendingSet = new Set<HTMLElement>();
  private readonly inFlightSet = new Set<HTMLElement>();
  private readonly uncachedRestoredSet = new Set<HTMLElement>();
  private bypassElements = new WeakSet<HTMLElement>();
  private sessionGeneration = 0;
  private cacheGeneration = 0;
  private sessionPageUrl = '';
  private restoreCacheOnly = false;
  private activeBatches = 0;
  private observer: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private controller: AbortController | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly textUpdateTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  constructor(options: BilingualTranslatorOptions) {
    if (!options.translateBatchStream && !options.translateBatch) {
      throw new Error('BilingualTranslator requires translateBatchStream or translateBatch');
    }
    this.translateBatch = options.translateBatch;
    this.translateBatchStream = options.translateBatchStream;
    this.onRestoreStateChangeCallback = options.onRestoreStateChange;
    this.onBatchSettledCallback = options.onBatchSettled;
    this.getPageUrl =
      options.getPageUrl ??
      (() => (typeof window !== 'undefined' ? window.location.href : ''));
    this.style = options.style;
    this.translationStyle = options.translationStyle ?? 'standard';
    this.sessionTranslationStyle = this.translationStyle;
    this.highlightKeyPoints = options.highlightKeyPoints ?? true;
    this.batchSize = Math.min(
      MAX_BATCH_TEXTS,
      Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE),
    );
    this.maxBatchChars = Math.min(
      MAX_BATCH_TOTAL_CHARS,
      Math.max(1, options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS),
    );
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  }

  getMode(): PageTranslationMode {
    return this.mode;
  }

  isEnabled(): boolean {
    return this.mode !== 'off';
  }

  getRestoreState(): { isCacheOnlyRestored: boolean; uncachedCount: number } {
    return {
      isCacheOnlyRestored: this.restoreCacheOnly,
      uncachedCount: this.uncachedRestoredSet.size,
    };
  }

  private emitRestoreState(): void {
    this.onRestoreStateChangeCallback?.(this.getRestoreState());
  }

  private getLegacySourceIdentity(el: HTMLElement, formattedText: string): string | undefined {
    if (this.sessionTranslationStyle !== 'standard') {
      return undefined;
    }
    const legacy = extractLegacyFormattedSourceText(el);
    return legacy && legacy !== formattedText ? legacy : undefined;
  }

  private getElementSourceSnapshot(el: HTMLElement): {
    formattedText: string;
    legacyIdentity: string | undefined;
    revision: string;
  } {
    const formattedText = extractFormattedSourceText(el);
    const legacyIdentity = formattedText
      ? this.getLegacySourceIdentity(el, formattedText)
      : undefined;
    const revision = formattedText ? makeSourceRevisionKey(formattedText, legacyIdentity) : '';
    return { formattedText, legacyIdentity, revision };
  }

  private getMemoryCacheEntry(
    el: HTMLElement,
    formattedText: string,
    legacyIdentity?: string,
  ): CachedTranslationEntry | undefined {
    const leg =
      legacyIdentity !== undefined
        ? legacyIdentity
        : this.getLegacySourceIdentity(el, formattedText);
    return this.cache.get(
      makeMemoryCacheKey(formattedText, this.sessionTranslationStyle === 'standard' ? leg : undefined),
    );
  }

  private setMemoryCacheEntry(
    formattedText: string,
    legacyIdentity: string | undefined,
    entry: CachedTranslationEntry,
  ): void {
    this.cache.set(
      makeMemoryCacheKey(
        formattedText,
        this.sessionTranslationStyle === 'standard' ? legacyIdentity : undefined,
      ),
      entry,
    );
  }

  private setTrackedSource(el: HTMLElement, formattedText: string, revision: string): void {
    this.sourceTextByElement.set(el, formattedText);
    this.sourceRevisionByElement.set(el, revision);
  }

  private clearTrackedSource(el: HTMLElement): void {
    this.sourceTextByElement.delete(el);
    this.sourceRevisionByElement.delete(el);
  }

  private setRenderedSource(el: HTMLElement, formattedText: string, revision: string): void {
    this.renderedSourceTextByElement.set(el, formattedText);
    this.renderedRevisionByElement.set(el, revision);
  }

  private fulfillPendingFromMemoryCache(skipBypass: boolean): void {
    let restoreStateChanged = false;
    for (const el of Array.from(this.pendingSet)) {
      if (skipBypass && this.bypassElements.has(el)) continue;
      const { formattedText, legacyIdentity, revision } = this.getElementSourceSnapshot(el);
      if (!formattedText) continue;
      const cached = this.getMemoryCacheEntry(el, formattedText, legacyIdentity);
      if (!cached) continue;
      this.pendingSet.delete(el);
      this.setTrackedSource(el, formattedText, revision);
      this.setRenderedSource(el, formattedText, revision);
      if (this.uncachedRestoredSet.delete(el) && this.restoreCacheOnly) {
        restoreStateChanged = true;
      }
      this.renderTranslation(el, cached.text, {
        loading: false,
        streaming: false,
        isError: false,
        enableHighlights: cached.markupFormat === 'v1-hl',
      });
    }
    if (restoreStateChanged) {
      this.emitRestoreState();
    }
  }

  setStyle(style: BilingualStyle): void {
    this.style = style;
    for (const block of this.injectedBySource.values()) {
      block.dataset.lrStyle = style;
    }
  }

  setHighlightKeyPoints(enabled: boolean): void {
    this.highlightKeyPoints = Boolean(enabled);
    const val = this.highlightKeyPoints ? 'on' : 'off';
    for (const block of this.injectedBySource.values()) {
      block.dataset.lrHighlights = val;
    }
  }

  setTranslationStyle(
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ): void {
    const normalized: TranslationStyle = style === 'concise' ? 'concise' : 'standard';
    const allowLiveFromCacheOnly = Boolean(options?.allowLiveFromCacheOnly);
    if (
      this.translationStyle === normalized &&
      !(allowLiveFromCacheOnly && this.restoreCacheOnly && this.mode !== 'off')
    ) {
      return;
    }

    this.translationStyle = normalized;
    this.clearMemoryCache();

    if (this.mode === 'off') {
      return;
    }

    const prevMode = this.mode;
    if (this.restoreCacheOnly && !allowLiveFromCacheOnly) {
      // Passive external style broadcast on a cache-only restored tab MUST stay cache-only (0 LLM calls, INV-1)
      this.restoreCachedMode(prevMode);
      return;
    }

    this.cleanupActiveTranslation();
    this.restoreCacheOnly = false;
    this.uncachedRestoredSet.clear();
    this.sessionGeneration += 1;
    this.mode = prevMode;
    this.emitRestoreState();
    this.startObservers();
  }

  setMode(mode: PageTranslationMode): void {
    if (mode === this.mode && !(this.restoreCacheOnly && mode !== 'off')) {
      return;
    }

    if (mode === 'off') {
      this.cleanupActiveTranslation();
      this.restoreCacheOnly = false;
      this.uncachedRestoredSet.clear();
      this.emitRestoreState();
      return;
    }

    if (this.restoreCacheOnly) {
      this.mode = mode;
      for (const [sourceEl, block] of this.injectedBySource.entries()) {
        this.applyModeToBlock(sourceEl, block);
      }
      this.continueLiveTranslation();
      return;
    }

    const wasOff = this.mode === 'off';
    this.mode = mode;

    if (wasOff) {
      this.sessionGeneration += 1;
      this.startObservers();
      return;
    }

    // Switching 'bilingual' <-> 'chinese' updates already-rendered blocks in place with 0 LLM calls
    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      this.applyModeToBlock(sourceEl, block);
    }
  }

  restoreCachedMode(mode: 'bilingual' | 'chinese'): void {
    this.cleanupActiveTranslation();
    this.sessionGeneration += 1;
    this.mode = mode;
    this.restoreCacheOnly = true;
    this.uncachedRestoredSet.clear();
    this.emitRestoreState();
    this.startObservers();
  }

  continueLiveTranslation(): void {
    if (this.mode === 'off' || !this.restoreCacheOnly) return;

    this.sessionGeneration += 1;
    this.controller?.abort();
    this.controller = new AbortController();
    this.activeBatches = 0;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    this.restoreCacheOnly = false;

    for (const [sourceEl, block] of Array.from(this.injectedBySource.entries())) {
      const currentSnapshot = sourceEl.isConnected
        ? this.getElementSourceSnapshot(sourceEl)
        : { formattedText: '', legacyIdentity: undefined, revision: '' };
      const renderedRevision = this.renderedRevisionByElement.get(sourceEl);
      const isFinalized =
        block.isConnected &&
        block.dataset.lrLoading === 'false' &&
        block.dataset.lrStreaming === 'false' &&
        block.dataset.lrError === 'false' &&
        Boolean(currentSnapshot.formattedText) &&
        currentSnapshot.revision === renderedRevision;
      if (!isFinalized) {
        block.remove();
        delete sourceEl.dataset.lrHiddenSource;
        clearHiddenNested(sourceEl);
        this.injectedBySource.delete(sourceEl);
        this.renderedSourceTextByElement.delete(sourceEl);
        this.renderedRevisionByElement.delete(sourceEl);
        this.sourceTextByElement.delete(sourceEl);
        this.sourceRevisionByElement.delete(sourceEl);
      }
    }

    for (const el of this.observedSet) {
      this.observer?.unobserve(el);
    }
    this.observedSet.clear();
    this.pendingSet.clear();
    this.inFlightSet.clear();
    this.uncachedRestoredSet.clear();
    this.emitRestoreState();

    if (!this.observer) {
      this.observer = this.createIntersectionObserver();
    }
    if (!this.mutationObserver && typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationObserver = this.createMutationObserver();
    }
    this.observeReadableBlocks();
  }

  retranslateCurrentPage(
    targetMode: 'bilingual' | 'chinese',
    intent?: ForcedRetranslateIntent,
  ): void {
    if (intent?.translationStyle) {
      this.translationStyle = intent.translationStyle;
    }
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pageGlossary.clear();
    this.restoreCacheOnly = false;
    this.uncachedRestoredSet.clear();
    this.cleanupActiveTranslation();
    this.forcedRetranslateIntent = intent ?? null;

    if (document.body) {
      for (const el of collectReadableBlocks(document.body)) {
        this.bypassElements.add(el);
      }
    }

    this.sessionGeneration += 1;
    this.mode = targetMode;
    this.emitRestoreState();
    this.startObservers();
  }

  clearMemoryCache(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pageGlossary.clear();
  }

  resetForNavigation(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pageGlossary.clear();
    this.sessionPageUrl = '';
    this.cleanupActiveTranslation();
    this.restoreCacheOnly = false;
    this.uncachedRestoredSet.clear();
    this.emitRestoreState();
  }

  toggle(preferred: 'bilingual' | 'chinese' = 'bilingual'): PageTranslationMode {
    if (this.mode === 'off') {
      this.setMode(preferred);
    } else {
      this.setMode('off');
    }
    return this.mode;
  }

  enable(): void {
    this.setMode('bilingual');
  }

  disable(): void {
    this.setMode('off');
  }

  destroy(): void {
    this.resetForNavigation();
  }

  private createIntersectionObserver(): IntersectionObserver {
    return new IntersectionObserver(
      (entries) => {
        if (this.mode === 'off') return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer?.unobserve(el);
          this.handleVisibleBlock(el);
        }
      },
      { rootMargin: '240px 0px' },
    );
  }

  private createMutationObserver(): MutationObserver {
    const mo = new MutationObserver((mutations) => {
      this.handleMutations(mutations);
    });
    if (document.body) {
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['contenteditable', 'type', 'form'],
      });
    }
    return mo;
  }

  private startObservers(): void {
    this.sessionPageUrl = normalizePageUrl(this.getPageUrl());
    this.sessionTranslationStyle = this.translationStyle;
    this.controller = new AbortController();
    this.observer = this.createIntersectionObserver();

    this.observeReadableBlocks();

    if (typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationObserver = this.createMutationObserver();
    }
  }

  private cleanupActiveTranslation(): void {
    this.sessionGeneration += 1;
    this.mode = 'off';
    this.forcedRetranslateIntent = null;
    this.controller?.abort();
    this.controller = null;
    this.observer?.disconnect();
    this.observer = null;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    for (const timer of this.textUpdateTimers.values()) {
      clearTimeout(timer);
    }
    this.textUpdateTimers.clear();
    this.pendingSet.clear();
    this.inFlightSet.clear();
    this.observedSet.clear();
    this.orderedReadableBlocks = [];
    this.sourceTextByElement.clear();
    this.renderedSourceTextByElement.clear();
    this.sourceRevisionByElement = new WeakMap<HTMLElement, string>();
    this.renderedRevisionByElement = new WeakMap<HTMLElement, string>();
    this.bypassElements = new WeakSet<HTMLElement>();
    this.activeBatches = 0;

    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      block.remove();
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
    }
    this.injectedBySource.clear();

    for (const leftover of document.querySelectorAll<HTMLElement>(
      '[data-lr-hidden-source], [data-lr-hidden-nested]',
    )) {
      delete leftover.dataset.lrHiddenSource;
      clearHiddenNested(leftover);
    }
  }

  private pruneDisconnectedBlocks(): void {
    let restoreStateChanged = false;
    for (const [sourceEl, block] of Array.from(this.injectedBySource.entries())) {
      if (sourceEl.isConnected) continue;
      block.remove();
      this.injectedBySource.delete(sourceEl);
      this.sourceTextByElement.delete(sourceEl);
      this.sourceRevisionByElement.delete(sourceEl);
      this.renderedSourceTextByElement.delete(sourceEl);
      this.renderedRevisionByElement.delete(sourceEl);
      const pendingTimer = this.textUpdateTimers.get(sourceEl);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.textUpdateTimers.delete(sourceEl);
      }
      this.observedSet.delete(sourceEl);
      this.pendingSet.delete(sourceEl);
      this.inFlightSet.delete(sourceEl);
      if (this.uncachedRestoredSet.delete(sourceEl)) {
        restoreStateChanged = true;
      }
      this.observer?.unobserve(sourceEl);
    }

    for (const sourceEl of Array.from(this.observedSet)) {
      if (sourceEl.isConnected) continue;
      this.observedSet.delete(sourceEl);
      this.pendingSet.delete(sourceEl);
      this.inFlightSet.delete(sourceEl);
      this.sourceTextByElement.delete(sourceEl);
      this.sourceRevisionByElement.delete(sourceEl);
      if (this.uncachedRestoredSet.delete(sourceEl)) {
        restoreStateChanged = true;
      }
      this.observer?.unobserve(sourceEl);
    }

    for (const sourceEl of Array.from(this.uncachedRestoredSet)) {
      if (sourceEl.isConnected) continue;
      this.uncachedRestoredSet.delete(sourceEl);
      restoreStateChanged = true;
    }

    if (restoreStateChanged && this.restoreCacheOnly) {
      this.emitRestoreState();
    }
  }

  private observeReadableBlocks(): void {
    if (this.mode === 'off' || !this.observer) return;
    this.pruneDisconnectedBlocks();
    const blocks = collectReadableBlocks(document.body);
    this.orderedReadableBlocks = blocks;
    for (const el of blocks) {
      if (
        this.observedSet.has(el) ||
        this.injectedBySource.has(el) ||
        this.inFlightSet.has(el) ||
        this.pendingSet.has(el)
      ) {
        continue;
      }
      this.observedSet.add(el);
      this.observer.observe(el);
    }
  }

  private isOwnUiNode(node: Node | null): boolean {
    if (!node) return false;
    const el = node instanceof Element ? node : node.parentElement;
    return el
      ? el.closest('#luminaread-root, .lr-bilingual-block, .lr-encounter-mark') !== null
      : false;
  }

  private findTrackedSourceForNode(node: Node | null): HTMLElement | null {
    let cur: Node | null = node;
    while (cur) {
      if (cur instanceof HTMLElement && this.sourceTextByElement.has(cur)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  private removeBlockAndResetSource(sourceEl: HTMLElement): void {
    const existing = this.injectedBySource.get(sourceEl);
    if (existing) {
      existing.remove();
      this.injectedBySource.delete(sourceEl);
    }
    delete sourceEl.dataset.lrHiddenSource;
    clearHiddenNested(sourceEl);
    this.renderedSourceTextByElement.delete(sourceEl);
    this.renderedRevisionByElement.delete(sourceEl);
  }

  private recheckSingleSourceBlock(sourceEl: HTMLElement): void {
    if (this.mode === 'off') return;
    if (!isEligibleReadableElement(sourceEl)) {
      this.removeBlockAndResetSource(sourceEl);
      this.sourceTextByElement.delete(sourceEl);
      this.sourceRevisionByElement.delete(sourceEl);
      this.observedSet.delete(sourceEl);
      this.observer?.unobserve(sourceEl);
      this.pendingSet.delete(sourceEl);
      if (this.uncachedRestoredSet.delete(sourceEl) && this.restoreCacheOnly) {
        this.emitRestoreState();
      }
      return;
    }
    if (this.inFlightSet.has(sourceEl) || this.pendingSet.has(sourceEl)) {
      return;
    }

    const prevRevision = this.sourceRevisionByElement.get(sourceEl) ?? '';
    const existingBlock = this.injectedBySource.get(sourceEl);
    const blockDetached = Boolean(existingBlock && !existingBlock.isConnected);
    const {
      formattedText: nextText,
      legacyIdentity: nextLegacy,
      revision: nextRevision,
    } = this.getElementSourceSnapshot(sourceEl);

    if (!nextText || !isTranslatableElementText(sourceEl, nextText)) {
      if (existingBlock) {
        this.removeBlockAndResetSource(sourceEl);
      }
      this.sourceTextByElement.delete(sourceEl);
      this.sourceRevisionByElement.delete(sourceEl);
      this.observedSet.delete(sourceEl);
      this.observer?.unobserve(sourceEl);
      return;
    }

    if (nextRevision === prevRevision && !blockDetached) {
      if (existingBlock && existingBlock.isConnected) {
        // F-007: Reapply visibility even when prose text is unchanged (e.g., empty/icon-only inline button added/removed)
        this.applyModeToBlock(sourceEl, existingBlock);
      }
      return;
    }

    const cached = this.getMemoryCacheEntry(sourceEl, nextText, nextLegacy);
    if (this.restoreCacheOnly) {
      if (cached) {
        this.sourceTextByElement.set(sourceEl, nextText);
        this.sourceRevisionByElement.set(sourceEl, nextRevision);
        this.renderedSourceTextByElement.set(sourceEl, nextText);
        this.renderedRevisionByElement.set(sourceEl, nextRevision);
        if (this.uncachedRestoredSet.delete(sourceEl)) {
          this.emitRestoreState();
        }
        this.renderTranslation(sourceEl, cached.text, {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: cached.markupFormat === 'v1-hl',
        });
      } else {
        // Keep 0-token invariant: unhide updated source and mark as uncached for optional continuation
        this.removeBlockAndResetSource(sourceEl);
        this.sourceTextByElement.set(sourceEl, nextText);
        this.sourceRevisionByElement.set(sourceEl, nextRevision);
        if (!this.uncachedRestoredSet.has(sourceEl)) {
          this.uncachedRestoredSet.add(sourceEl);
          this.emitRestoreState();
        }
      }
      return;
    }

    if (cached) {
      this.sourceTextByElement.set(sourceEl, nextText);
      this.sourceRevisionByElement.set(sourceEl, nextRevision);
      this.renderedSourceTextByElement.set(sourceEl, nextText);
      this.renderedRevisionByElement.set(sourceEl, nextRevision);
      this.renderTranslation(sourceEl, cached.text, {
        loading: false,
        streaming: false,
        isError: false,
        enableHighlights: cached.markupFormat === 'v1-hl',
      });
      return;
    }

    if (!isNearViewport(sourceEl, existingBlock)) {
      // Defer offscreen re-translation until the element intersects the viewport again
      this.removeBlockAndResetSource(sourceEl);
      this.sourceTextByElement.delete(sourceEl);
      this.sourceRevisionByElement.delete(sourceEl);
      this.observedSet.add(sourceEl);
      this.observer?.observe(sourceEl);
      return;
    }

    this.sourceTextByElement.set(sourceEl, nextText);
    this.sourceRevisionByElement.set(sourceEl, nextRevision);
    this.pendingSet.add(sourceEl);
    this.scheduleFlush();
  }

  private scheduleTextUpdateFor(sourceEl: HTMLElement): void {
    const existing = this.textUpdateTimers.get(sourceEl);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.textUpdateTimers.delete(sourceEl);
      this.recheckSingleSourceBlock(sourceEl);
    }, TEXT_UPDATE_DEBOUNCE_MS);
    this.textUpdateTimers.set(sourceEl, timer);
  }

  private handleMutations(mutations: MutationRecord[]): void {
    if (this.mode === 'off' || typeof Element === 'undefined') return;
    let hasExternalAddition = false;
    let hasExternalRemoval = false;
    const updatedTrackedSources = new Set<HTMLElement>();

    for (const mutation of mutations) {
      if (this.isOwnUiNode(mutation.target)) continue;

      if (mutation.type === 'attributes') {
        if (mutation.target instanceof HTMLElement) {
          // 1. Keep ancestor-to-descendant invalidation (e.g., ancestor contenteditable toggled to true)
          for (const tracked of Array.from(this.sourceTextByElement.keys())) {
            if (tracked === mutation.target || mutation.target.contains(tracked)) {
              if (!isEligibleReadableElement(tracked)) {
                this.removeBlockAndResetSource(tracked);
                this.sourceTextByElement.delete(tracked);
                this.sourceRevisionByElement.delete(tracked);
                this.observedSet.delete(tracked);
                this.observer?.unobserve(tracked);
                this.pendingSet.delete(tracked);
                if (this.uncachedRestoredSet.delete(tracked) && this.restoreCacheOnly) {
                  this.emitRestoreState();
                }
                const pendingTimer = this.textUpdateTimers.get(tracked);
                if (pendingTimer) {
                  clearTimeout(pendingTimer);
                  this.textUpdateTimers.delete(tracked);
                }
              }
            }
          }
          // 2. F-007: Route descendant attribute mutations (e.g., <button type="submit"> / [form]) to tracked source ancestor
          const trackedAncestor = this.findTrackedSourceForNode(mutation.target);
          if (trackedAncestor) {
            updatedTrackedSources.add(trackedAncestor);
          }
          // 3. Rediscover blocks that transitioned from ineligible -> eligible (e.g., submit -> button, contenteditable -> false)
          hasExternalAddition = true;
        }
        continue;
      }

      if (mutation.type === 'characterData') {
        const tracked = this.findTrackedSourceForNode(mutation.target);
        if (tracked) {
          updatedTrackedSources.add(tracked);
        } else {
          hasExternalAddition = true;
        }
        continue;
      }

      if (mutation.type !== 'childList') continue;

      const trackedTarget = this.findTrackedSourceForNode(mutation.target);
      if (trackedTarget) {
        const hasExternalChildChange = [
          ...Array.from(mutation.addedNodes),
          ...Array.from(mutation.removedNodes),
        ].some((n) => !this.isOwnUiNode(n));
        if (hasExternalChildChange) {
          updatedTrackedSources.add(trackedTarget);
        }
      }

      if (!hasExternalAddition && mutation.addedNodes.length > 0) {
        for (const added of Array.from(mutation.addedNodes)) {
          if (this.isOwnUiNode(added)) continue;
          if (
            added instanceof Element ||
            (added.nodeType === Node.TEXT_NODE && (added.textContent?.trim().length ?? 0) > 0)
          ) {
            hasExternalAddition = true;
            break;
          }
        }
      }

      if (!hasExternalRemoval && mutation.removedNodes.length > 0) {
        for (const removed of Array.from(mutation.removedNodes)) {
          if (this.isOwnUiNode(removed)) continue;
          if (removed instanceof Element) {
            hasExternalRemoval = true;
            break;
          }
        }
      }
    }

    if (hasExternalRemoval) {
      this.pruneDisconnectedBlocks();
    }

    for (const sourceEl of updatedTrackedSources) {
      this.scheduleTextUpdateFor(sourceEl);
    }

    if (!hasExternalAddition) return;
    if (this.mutationTimer) {
      clearTimeout(this.mutationTimer);
    }
    this.mutationTimer = setTimeout(() => {
      this.mutationTimer = null;
      this.observeReadableBlocks();
    }, MUTATION_DEBOUNCE_MS);
  }

  private handleVisibleBlock(el: HTMLElement): void {
    if (this.mode === 'off' || !el.isConnected) return;
    const existingBlock = this.injectedBySource.get(el);
    if ((existingBlock && existingBlock.isConnected) || this.inFlightSet.has(el)) return;
    const { formattedText: text, legacyIdentity, revision } = this.getElementSourceSnapshot(el);
    if (!text) return;
    this.setTrackedSource(el, text, revision);
    if (!this.bypassElements.has(el)) {
      const cached = this.getMemoryCacheEntry(el, text, legacyIdentity);
      if (cached) {
        this.setRenderedSource(el, text, revision);
        this.renderTranslation(el, cached.text, {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: cached.markupFormat === 'v1-hl',
        });
        return;
      }
    }
    this.pendingSet.add(el);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.activeBatches >= this.maxConcurrent) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.drainQueue();
    }, FLUSH_DEBOUNCE_MS);
  }

  private drainQueue(): void {
    while (this.mode !== 'off' && this.activeBatches < this.maxConcurrent && this.pendingSet.size > 0) {
      const liveUrl = normalizePageUrl(this.getPageUrl());
      if (this.sessionPageUrl && liveUrl && liveUrl !== this.sessionPageUrl) {
        this.resetForNavigation();
        return;
      }

      for (const el of Array.from(this.pendingSet)) {
        if (!isEligibleReadableElement(el)) {
          this.pendingSet.delete(el);
          this.bypassElements.delete(el);
          this.removeBlockAndResetSource(el);
          this.clearTrackedSource(el);
        }
      }
      if (this.pendingSet.size === 0) break;

      const batch: HTMLElement[] = [];
      let batchChars = 0;

      if (this.restoreCacheOnly) {
        this.fulfillPendingFromMemoryCache(false);
        if (this.pendingSet.size === 0) break;
        for (const el of this.pendingSet) {
          const textLen = extractFormattedSourceText(el).length;
          if (
            batch.length > 0 &&
            (batch.length >= this.batchSize || batchChars + textLen > this.maxBatchChars)
          ) {
            break;
          }
          batch.push(el);
          batchChars += textLen;
        }
        if (batch.length === 0) break;

        for (const el of batch) {
          this.pendingSet.delete(el);
          this.inFlightSet.add(el);
        }
        void this.runBatch(batch, { cacheOnly: true });
        continue;
      }

      for (const el of Array.from(this.pendingSet)) {
        if (!isNearViewport(el, this.injectedBySource.get(el))) {
          this.pendingSet.delete(el);
          // F-016: Preserve this.bypassElements membership when deferring an offscreen forced-retranslation block
          this.removeBlockAndResetSource(el);
          this.clearTrackedSource(el);
          this.observedSet.add(el);
          this.observer?.observe(el);
        }
      }
      if (this.pendingSet.size === 0) break;

      this.fulfillPendingFromMemoryCache(true);
      if (this.pendingSet.size === 0) break;

      let hasBypassCandidate = false;
      for (const el of this.pendingSet) {
        if (this.bypassElements.has(el)) {
          hasBypassCandidate = true;
          break;
        }
      }

      for (const el of this.pendingSet) {
        if (hasBypassCandidate && !this.bypassElements.has(el)) continue;
        const textLen = extractFormattedSourceText(el).length;
        if (
          batch.length > 0 &&
          (batch.length >= this.batchSize || batchChars + textLen > this.maxBatchChars)
        ) {
          break;
        }
        batch.push(el);
        batchChars += textLen;
      }

      if (batch.length === 0) break;

      for (const el of batch) {
        this.pendingSet.delete(el);
        this.bypassElements.delete(el);
        this.inFlightSet.add(el);
        this.renderTranslation(el, '翻译中…', { loading: true, streaming: false, isError: false });
      }
      void this.runBatch(batch, hasBypassCandidate ? { bypassCache: true } : {});
    }
  }

  private async runBatch(
    batch: HTMLElement[],
    batchOpts: { cacheOnly?: boolean; bypassCache?: boolean },
  ): Promise<void> {
    if (this.mode === 'off' || !this.controller) return;
    const liveUrl = normalizePageUrl(this.getPageUrl());
    if (this.sessionPageUrl && liveUrl && liveUrl !== this.sessionPageUrl) {
      this.resetForNavigation();
      return;
    }
    const gen = this.sessionGeneration;
    const batchCacheGen = this.cacheGeneration;
    const signal = this.controller.signal;
    const capturedPageUrl = this.sessionPageUrl || liveUrl;
    const capturedTitle = (document.title || '').slice(0, MAX_PAGE_TITLE_CHARS);
    const texts = batch.map((el) => extractFormattedSourceText(el));
    const legacyIdentities = batch.map((el, i) => this.getLegacySourceIdentity(el, texts[i]));
    const batchRevisions = batch.map((_, i) => makeSourceRevisionKey(texts[i], legacyIdentities[i]));
    batch.forEach((el, i) => {
      this.setTrackedSource(el, texts[i], batchRevisions[i]);
    });
    const completedIndices = new Set<number>();
    const isCacheOnly = Boolean(batchOpts.cacheOnly);
    const isBypass = Boolean(batchOpts.bypassCache);
    const forcedIntent = isBypass ? this.forcedRetranslateIntent : null;
    const effectiveStyle = forcedIntent?.translationStyle ?? this.sessionTranslationStyle;
    const resolvedExpectedPageUrl =
      forcedIntent?.expectedPageUrl ?? (capturedPageUrl ? capturedPageUrl : undefined);
    const legacyTexts =
      effectiveStyle === 'standard'
        ? batch.map((_, idx) => {
            const legacy = legacyIdentities[idx];
            if (legacy === undefined || legacy.length > MAX_CACHE_LOOKUP_ITEM_CHARS) {
              return undefined;
            }
            const collapsedNew = texts[idx].replace(/\s+/g, ' ').trim();
            return legacy !== collapsedNew ? legacy : undefined;
          })
        : undefined;
    const hasLegacyTexts = Boolean(legacyTexts && legacyTexts.some((t) => t !== undefined));
    let contextBefore: string | undefined;
    if (!isCacheOnly) {
      contextBefore = buildPrecedingDomContext(
        batch,
        this.orderedReadableBlocks,
        texts,
        this.injectedBySource,
        this.pageGlossary,
      );
      if (
        contextBefore === undefined &&
        document.body &&
        !batch.some((el) => this.orderedReadableBlocks.includes(el))
      ) {
        this.orderedReadableBlocks = collectReadableBlocks(document.body);
        contextBefore = buildPrecedingDomContext(
          batch,
          this.orderedReadableBlocks,
          texts,
          this.injectedBySource,
          this.pageGlossary,
        );
      }
    }
    const requestOptions: BatchTranslateOptions = {
      ...(isCacheOnly ? { cacheOnly: true } : {}),
      ...(isBypass ? { bypassCache: true } : {}),
      pageUrl: capturedPageUrl,
      ...(resolvedExpectedPageUrl !== undefined
        ? { expectedPageUrl: resolvedExpectedPageUrl }
        : {}),
      ...(contextBefore ? { contextBefore } : {}),
      translationStyle: effectiveStyle,
      ...(hasLegacyTexts ? { legacyTexts } : {}),
      ...(forcedIntent?.expectedProviderFingerprint !== undefined
        ? { expectedProviderFingerprint: forcedIntent.expectedProviderFingerprint }
        : {}),
      ...(forcedIntent?.expectedProfileGeneration !== undefined
        ? { expectedProfileGeneration: forcedIntent.expectedProfileGeneration }
        : {}),
    };
    this.activeBatches += 1;
    let hadError = false;

    const finalizeBlock = (
      idx: number,
      rawText: string,
      resolvedFormat: TranslationMarkupFormat | undefined,
      opts?: { cacheable?: boolean; treatEmptyAsCacheMiss?: boolean },
    ): boolean => {
      const el = batch[idx];
      if (!el || completedIndices.has(idx)) return false;
      completedIndices.add(idx);
      this.inFlightSet.delete(el);
      if (!isEligibleReadableElement(el)) {
        this.removeBlockAndResetSource(el);
        this.clearTrackedSource(el);
        return false;
      }
      const liveRevision = this.getElementSourceSnapshot(el).revision;
      const trimmed = rawText.trim();
      const enableHighlights = resolvedFormat === 'v1-hl';
      if (trimmed) {
        if (opts?.cacheable !== false && batchCacheGen === this.cacheGeneration) {
          this.setMemoryCacheEntry(texts[idx], legacyIdentities[idx], {
            text: trimmed,
            markupFormat: resolvedFormat,
          });
        }
        if (
          this.sourceRevisionByElement.get(el) !== batchRevisions[idx] ||
          liveRevision !== batchRevisions[idx]
        ) {
          return false;
        }
        const restoreChanged = this.uncachedRestoredSet.delete(el);
        this.setRenderedSource(el, texts[idx], batchRevisions[idx]);
        this.renderTranslation(el, trimmed, {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights,
        });
        return restoreChanged;
      }
      if (opts?.treatEmptyAsCacheMiss ?? isCacheOnly) {
        if (!this.uncachedRestoredSet.has(el)) {
          this.uncachedRestoredSet.add(el);
          return true;
        }
        return false;
      }
      if (
        this.sourceRevisionByElement.get(el) === batchRevisions[idx] &&
        liveRevision === batchRevisions[idx]
      ) {
        this.renderTranslation(el, '（该段译文暂缺，可重试）', {
          loading: false,
          streaming: false,
          isError: true,
          enableHighlights: false,
        });
      }
      return false;
    };

    const renderStreamingBlock = (idx: number, text: string, enableHighlights: boolean): void => {
      const el = batch[idx];
      if (!el || !isEligibleReadableElement(el) || isCacheOnly) return;
      const liveRevision = this.getElementSourceSnapshot(el).revision;
      if (
        this.sourceRevisionByElement.get(el) !== batchRevisions[idx] ||
        liveRevision !== batchRevisions[idx]
      ) {
        return;
      }
      if (!completedIndices.has(idx) && text.trim().length > 0) {
        this.renderTranslation(el, text, {
          loading: false,
          streaming: true,
          isError: false,
          enableHighlights,
        });
      }
    };

    const invokeProvider = async (
      callTexts: string[],
      onProgress: BatchProgressCallback,
      callOptions: BatchTranslateOptions,
    ): Promise<{
      translations: string[];
      markupFormats?: Array<TranslationMarkupFormat | undefined>;
    }> => {
      const rawResult = this.translateBatchStream
        ? await this.translateBatchStream(callTexts, capturedTitle, signal, onProgress, callOptions)
        : await this.translateBatch!(callTexts, capturedTitle, signal, callOptions);
      return Array.isArray(rawResult)
        ? { translations: rawResult, markupFormats: undefined }
        : { translations: rawResult.translations, markupFormats: rawResult.markupFormats };
    };

    try {
      const totalBatchChars = texts.reduce((sum, t) => sum + t.length, 0);
      const splitTarget = Math.min(LONG_BLOCK_SPLIT_TARGET, MAX_BATCH_ITEM_CHARS);
      const hasLongBlock = texts.some(
        (t) => t.length > splitTarget || t.length > MAX_BATCH_ITEM_CHARS,
      );
      const hasOversizedCacheBlock = texts.some((t) => t.length > MAX_CACHE_LOOKUP_ITEM_CHARS);
      const exceedsLiveLimits =
        !isCacheOnly &&
        (hasLongBlock || texts.length > MAX_BATCH_TEXTS || totalBatchChars > MAX_BATCH_TOTAL_CHARS);
      const needsStructuredCacheLookup =
        isCacheOnly && (hasLongBlock || hasOversizedCacheBlock || texts.length > MAX_BATCH_TEXTS);

      if (!exceedsLiveLimits && !needsStructuredCacheLookup) {
        const { translations, markupFormats: batchMarkupFormats } = await invokeProvider(
          texts,
          (
            ...progressArgs: [
              index: number,
              text: string,
              done: boolean,
              markupFormat?: TranslationMarkupFormat,
            ]
          ) => {
            const [idx, text, done, progressMarkupFormat] = progressArgs;
            if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
            if (!batch[idx]) return;

            // Preserve explicit legacy `undefined` when progress callback passed a 4th argument;
            // default to 'v1-hl' only for legacy 3-argument test mocks.
            const resolvedFormat: TranslationMarkupFormat | undefined =
              progressArgs.length >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';
            const enableHighlights = resolvedFormat === 'v1-hl';

            if (done) {
              if (finalizeBlock(idx, text, resolvedFormat)) {
                this.emitRestoreState();
              }
              return;
            }
            renderStreamingBlock(idx, text, enableHighlights);
          },
          requestOptions,
        );

        if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;

        let restoreStateChanged = false;
        batch.forEach((_el, idx) => {
          if (completedIndices.has(idx)) return;
          const resolvedFormat: TranslationMarkupFormat | undefined = batchMarkupFormats
            ? (batchMarkupFormats[idx] ?? undefined)
            : 'v1-hl';
          if (finalizeBlock(idx, translations[idx] ?? '', resolvedFormat)) {
            restoreStateChanged = true;
          }
        });
        if (restoreStateChanged) {
          this.emitRestoreState();
        }
      } else if (needsStructuredCacheLookup) {
        // Bounded cacheOnly lookup:
        // 1. Attempt whole-block lookup for blocks <= MAX_CACHE_LOOKUP_ITEM_CHARS (preserving legacy hits).
        // 2. For missed long blocks (> splitTarget) AND blocks > MAX_CACHE_LOOKUP_ITEM_CHARS,
        //    deterministically split with splitLongBlockText and query bounded page-bound cacheOnly sub-batches.
        //    Restore a split block ONLY when EVERY chunk hits cache; otherwise mark uncached with 0 LLM calls.
        const wholeLookupIndices: number[] = [];
        for (let i = 0; i < batch.length; i += 1) {
          if (texts[i].length <= MAX_CACHE_LOOKUP_ITEM_CHARS) {
            wholeLookupIndices.push(i);
          }
        }

        for (let start = 0; start < wholeLookupIndices.length; start += MAX_BATCH_TEXTS) {
          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
          const subIndices = wholeLookupIndices.slice(start, start + MAX_BATCH_TEXTS);
          const subTexts = subIndices.map((idx) => texts[idx]);
          const subLegacy = legacyTexts ? subIndices.map((idx) => legacyTexts[idx]) : undefined;
          const hasSubLegacy = Boolean(subLegacy && subLegacy.some((t) => t !== undefined));
          const subOptions: BatchTranslateOptions = {
            cacheOnly: true,
            pageUrl: capturedPageUrl,
            ...(resolvedExpectedPageUrl !== undefined
              ? { expectedPageUrl: resolvedExpectedPageUrl }
              : {}),
            translationStyle: effectiveStyle,
            ...(hasSubLegacy ? { legacyTexts: subLegacy } : {}),
          };

          const { translations, markupFormats: subMarkupFormats } = await invokeProvider(
            subTexts,
            (...progressArgs) => {
              const [subIdx, text, done, progressMarkupFormat] = progressArgs;
              if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
              const origIdx = subIndices[subIdx];
              if (origIdx === undefined || !done) return;
              const resolvedFormat: TranslationMarkupFormat | undefined =
                progressArgs.length >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';
              if (text.trim().length > 0 || texts[origIdx].length <= splitTarget) {
                if (finalizeBlock(origIdx, text, resolvedFormat, { treatEmptyAsCacheMiss: true })) {
                  this.emitRestoreState();
                }
              }
            },
            subOptions,
          );

          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;

          let subRestoreChanged = false;
          subIndices.forEach((origIdx, subIdx) => {
            if (completedIndices.has(origIdx)) return;
            const translated = translations[subIdx] ?? '';
            const resolvedFormat: TranslationMarkupFormat | undefined = subMarkupFormats
              ? (subMarkupFormats[subIdx] ?? undefined)
              : 'v1-hl';
            if (translated.trim().length > 0 || texts[origIdx].length <= splitTarget) {
              if (
                finalizeBlock(origIdx, translated, resolvedFormat, {
                  treatEmptyAsCacheMiss: true,
                })
              ) {
                subRestoreChanged = true;
              }
            }
          });
          if (subRestoreChanged) {
            this.emitRestoreState();
          }
        }

        interface CacheSplitBlockState {
          origIdx: number;
          chunks: string[];
          results: string[];
          done: boolean[];
          formats: Array<TranslationMarkupFormat | undefined>;
          doneCount: number;
        }
        interface CacheChunkWorkItem {
          origIdx: number;
          chunkIdx: number;
          text: string;
        }

        const cacheSplitStates = new Map<number, CacheSplitBlockState>();
        const chunkWorkItems: CacheChunkWorkItem[] = [];
        let emptySplitRestoreChanged = false;

        for (let origIdx = 0; origIdx < batch.length; origIdx += 1) {
          if (completedIndices.has(origIdx)) continue;
          const chunks = splitLongBlockText(texts[origIdx], splitTarget);
          if (chunks.length === 0) {
            if (finalizeBlock(origIdx, '', undefined, { treatEmptyAsCacheMiss: true })) {
              emptySplitRestoreChanged = true;
            }
            continue;
          }
          cacheSplitStates.set(origIdx, {
            origIdx,
            chunks,
            results: new Array<string>(chunks.length).fill(''),
            done: new Array<boolean>(chunks.length).fill(false),
            formats: new Array<TranslationMarkupFormat | undefined>(chunks.length).fill(undefined),
            doneCount: 0,
          });
          chunks.forEach((chunk, chunkIdx) => {
            chunkWorkItems.push({ origIdx, chunkIdx, text: chunk });
          });
        }
        if (emptySplitRestoreChanged) {
          this.emitRestoreState();
        }

        const chunkSubBatches: CacheChunkWorkItem[][] = [];
        let currentChunkSub: CacheChunkWorkItem[] = [];
        let currentChunkChars = 0;
        for (const item of chunkWorkItems) {
          if (
            currentChunkSub.length > 0 &&
            (currentChunkSub.length >= MAX_BATCH_TEXTS ||
              currentChunkChars + item.text.length > MAX_BATCH_TOTAL_CHARS)
          ) {
            chunkSubBatches.push(currentChunkSub);
            currentChunkSub = [];
            currentChunkChars = 0;
          }
          currentChunkSub.push(item);
          currentChunkChars += item.text.length;
        }
        if (currentChunkSub.length > 0) {
          chunkSubBatches.push(currentChunkSub);
        }

        const finalizeCacheSplitState = (state: CacheSplitBlockState): boolean => {
          if (completedIndices.has(state.origIdx) || state.doneCount < state.chunks.length) {
            return false;
          }
          const allNonEmpty =
            state.results.length === state.chunks.length &&
            state.results.every((part) => Boolean(part && part.trim().length > 0));
          if (!allNonEmpty) {
            return finalizeBlock(state.origIdx, '', undefined, {
              cacheable: false,
              treatEmptyAsCacheMiss: true,
            });
          }
          const assembled = state.results.map((part) => part.trim()).join('\n');
          const allV1Hl =
            state.formats.length === state.chunks.length &&
            state.formats.every((fmt) => fmt === 'v1-hl');
          return finalizeBlock(state.origIdx, assembled, allV1Hl ? 'v1-hl' : undefined, {
            cacheable: true,
            treatEmptyAsCacheMiss: true,
          });
        };

        for (let subBatchIdx = 0; subBatchIdx < chunkSubBatches.length; subBatchIdx += 1) {
          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
          const subBatch = chunkSubBatches[subBatchIdx];
          const subTexts = subBatch.map((w) => w.text);
          const subOptions: BatchTranslateOptions = {
            cacheOnly: true,
            pageUrl: capturedPageUrl,
            ...(resolvedExpectedPageUrl !== undefined
              ? { expectedPageUrl: resolvedExpectedPageUrl }
              : {}),
            translationStyle: effectiveStyle,
          };

          const { translations, markupFormats: subMarkupFormats } = await invokeProvider(
            subTexts,
            (...progressArgs) => {
              const [subIdx, text, done, progressMarkupFormat] = progressArgs;
              if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
              const item = subBatch[subIdx];
              if (!item || !done) return;
              const state = cacheSplitStates.get(item.origIdx);
              if (!state || state.done[item.chunkIdx]) return;
              const resolvedFormat: TranslationMarkupFormat | undefined =
                progressArgs.length >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';
              state.results[item.chunkIdx] = text.trim();
              state.formats[item.chunkIdx] = resolvedFormat;
              state.done[item.chunkIdx] = true;
              state.doneCount += 1;
              if (finalizeCacheSplitState(state)) {
                this.emitRestoreState();
              }
            },
            subOptions,
          );

          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;

          const touchedStates = new Set<CacheSplitBlockState>();
          let subRestoreChanged = false;
          subBatch.forEach((item, subIdx) => {
            const state = cacheSplitStates.get(item.origIdx);
            if (!state || state.done[item.chunkIdx]) return;
            const resolvedFormat: TranslationMarkupFormat | undefined = subMarkupFormats
              ? (subMarkupFormats[subIdx] ?? undefined)
              : 'v1-hl';
            state.results[item.chunkIdx] = (translations[subIdx] ?? '').trim();
            state.formats[item.chunkIdx] = resolvedFormat;
            state.done[item.chunkIdx] = true;
            state.doneCount += 1;
            touchedStates.add(state);
          });
          for (const state of touchedStates) {
            if (finalizeCacheSplitState(state)) {
              subRestoreChanged = true;
            }
          }
          if (subRestoreChanged) {
            this.emitRestoreState();
          }
        }
      } else {
        // Live / bypassCache path with long-block Cache-Then-Split + strict limits.ts bounds
        if (!isBypass) {
          const longCacheIndices: number[] = [];
          for (let i = 0; i < batch.length; i += 1) {
            if (
              texts[i].length > LONG_BLOCK_SPLIT_TARGET &&
              texts[i].length <= MAX_CACHE_LOOKUP_ITEM_CHARS
            ) {
              longCacheIndices.push(i);
            }
          }

          for (let start = 0; start < longCacheIndices.length; start += MAX_BATCH_TEXTS) {
            if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
            const groupIndices = longCacheIndices.slice(start, start + MAX_BATCH_TEXTS);
            const lookupTexts = groupIndices.map((idx) => texts[idx]);
            const lookupLegacy = legacyTexts
              ? groupIndices.map((idx) => legacyTexts[idx])
              : undefined;
            const hasLookupLegacy = Boolean(
              lookupLegacy && lookupLegacy.some((t) => t !== undefined),
            );
            const lookupOptions: BatchTranslateOptions = {
              cacheOnly: true,
              pageUrl: capturedPageUrl,
              ...(resolvedExpectedPageUrl !== undefined
                ? { expectedPageUrl: resolvedExpectedPageUrl }
                : {}),
              translationStyle: effectiveStyle,
              ...(hasLookupLegacy ? { legacyTexts: lookupLegacy } : {}),
            };

            try {
              const { translations, markupFormats: lookupMarkupFormats } = await invokeProvider(
                lookupTexts,
                (...progressArgs) => {
                  const [subIdx, text, done, progressMarkupFormat] = progressArgs;
                  if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
                  const origIdx = groupIndices[subIdx];
                  if (origIdx === undefined || !done || !text.trim()) return;
                  const resolvedFormat: TranslationMarkupFormat | undefined =
                    progressArgs.length >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';
                  if (finalizeBlock(origIdx, text, resolvedFormat)) {
                    this.emitRestoreState();
                  }
                },
                lookupOptions,
              );

              if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;

              let lookupRestoreChanged = false;
              groupIndices.forEach((origIdx, subIdx) => {
                if (completedIndices.has(origIdx)) return;
                const hit = translations[subIdx]?.trim();
                if (!hit) return;
                const resolvedFormat: TranslationMarkupFormat | undefined = lookupMarkupFormats
                  ? (lookupMarkupFormats[subIdx] ?? undefined)
                  : 'v1-hl';
                if (finalizeBlock(origIdx, hit, resolvedFormat)) {
                  lookupRestoreChanged = true;
                }
              });
              if (lookupRestoreChanged) {
                this.emitRestoreState();
              }
            } catch (lookupErr) {
              if (signal.aborted || gen !== this.sessionGeneration) {
                throw lookupErr;
              }
              // Non-fatal whole-block cache pre-lookup failure falls back to split live translation
            }
          }
        }

        interface SplitBlockState {
          origIdx: number;
          chunks: string[];
          results: string[];
          done: boolean[];
          formats: Array<TranslationMarkupFormat | undefined>;
          doneCount: number;
          isSplit: boolean;
        }
        interface LiveWorkItem {
          origIdx: number;
          chunkIdx: number;
          text: string;
          legacyText?: string;
        }

        const blockStates = new Map<number, SplitBlockState>();
        const workItems: LiveWorkItem[] = [];

        for (let origIdx = 0; origIdx < batch.length; origIdx += 1) {
          if (completedIndices.has(origIdx)) continue;
          const src = texts[origIdx];
          if (src.length <= LONG_BLOCK_SPLIT_TARGET && src.length <= MAX_BATCH_ITEM_CHARS) {
            blockStates.set(origIdx, {
              origIdx,
              chunks: [src],
              results: [''],
              done: [false],
              formats: [undefined],
              doneCount: 0,
              isSplit: false,
            });
            workItems.push({
              origIdx,
              chunkIdx: 0,
              text: src,
              legacyText: legacyTexts?.[origIdx],
            });
          } else {
            const chunks = splitLongBlockText(
              src,
              Math.min(LONG_BLOCK_SPLIT_TARGET, MAX_BATCH_ITEM_CHARS),
            );
            if (chunks.length === 0) {
              finalizeBlock(origIdx, '', undefined, { treatEmptyAsCacheMiss: false });
              continue;
            }
            blockStates.set(origIdx, {
              origIdx,
              chunks,
              results: new Array(chunks.length).fill(''),
              done: new Array(chunks.length).fill(false),
              formats: new Array(chunks.length).fill(undefined),
              doneCount: 0,
              isSplit: true,
            });
            chunks.forEach((chunk, chunkIdx) => {
              workItems.push({
                origIdx,
                chunkIdx,
                text: chunk,
              });
            });
          }
        }

        // Pack work items into bounded sub-batches strictly respecting limits.ts
        const subBatches: LiveWorkItem[][] = [];
        let currentSub: LiveWorkItem[] = [];
        let currentChars = 0;
        for (const item of workItems) {
          if (
            currentSub.length > 0 &&
            (currentSub.length >= MAX_BATCH_TEXTS ||
              currentChars + item.text.length > MAX_BATCH_TOTAL_CHARS)
          ) {
            subBatches.push(currentSub);
            currentSub = [];
            currentChars = 0;
          }
          currentSub.push(item);
          currentChars += item.text.length;
        }
        if (currentSub.length > 0) {
          subBatches.push(currentSub);
        }

        const applySplitBlockState = (state: SplitBlockState): boolean => {
          if (completedIndices.has(state.origIdx)) return false;
          const assembled = state.results
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
            .join('\n');
          const populatedFormats = state.formats.filter(
            (_fmt, i) => state.done[i] || state.results[i].trim().length > 0,
          );
          const enableHighlights =
            populatedFormats.length > 0 && populatedFormats.every((fmt) => fmt === 'v1-hl');

          if (state.doneCount >= state.chunks.length) {
            const allNonEmpty =
              state.results.length === state.chunks.length &&
              state.results.every((part) => Boolean(part && part.trim().length > 0));
            if (!allNonEmpty) {
              hadError = true;
              return finalizeBlock(state.origIdx, '', undefined, {
                cacheable: false,
                treatEmptyAsCacheMiss: false,
              });
            }
            const finalFormat: TranslationMarkupFormat | undefined = enableHighlights
              ? 'v1-hl'
              : undefined;
            return finalizeBlock(state.origIdx, assembled, finalFormat, {
              cacheable: true,
              treatEmptyAsCacheMiss: false,
            });
          }

          if (assembled.length > 0) {
            renderStreamingBlock(state.origIdx, assembled, enableHighlights);
          }
          return false;
        };

        for (let subBatchIdx = 0; subBatchIdx < subBatches.length; subBatchIdx += 1) {
          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
          const subBatch = subBatches[subBatchIdx];
          const subTexts = subBatch.map((w) => w.text);
          const subLegacyTexts = subBatch.map((w) => w.legacyText);
          const hasSubLegacy = subLegacyTexts.some((t) => t !== undefined);
          const subOptions: BatchTranslateOptions = {
            ...(isBypass ? { bypassCache: true } : {}),
            pageUrl: capturedPageUrl,
            ...(resolvedExpectedPageUrl !== undefined
              ? { expectedPageUrl: resolvedExpectedPageUrl }
              : {}),
            ...(subBatchIdx === 0 && contextBefore ? { contextBefore } : {}),
            translationStyle: effectiveStyle,
            ...(hasSubLegacy ? { legacyTexts: subLegacyTexts } : {}),
            ...(forcedIntent?.expectedProviderFingerprint !== undefined
              ? { expectedProviderFingerprint: forcedIntent.expectedProviderFingerprint }
              : {}),
            ...(forcedIntent?.expectedProfileGeneration !== undefined
              ? { expectedProfileGeneration: forcedIntent.expectedProfileGeneration }
              : {}),
          };

          const { translations, markupFormats: subMarkupFormats } = await invokeProvider(
            subTexts,
            (...progressArgs) => {
              const [subIdx, text, done, progressMarkupFormat] = progressArgs;
              if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
              const item = subBatch[subIdx];
              if (!item) return;
              const state = blockStates.get(item.origIdx);
              if (!state) return;

              const resolvedFormat: TranslationMarkupFormat | undefined =
                progressArgs.length >= 4 ? (progressMarkupFormat ?? undefined) : 'v1-hl';

              if (!state.isSplit) {
                if (done) {
                  state.results[0] = text.trim();
                  state.formats[0] = resolvedFormat;
                  if (!state.done[0]) {
                    state.done[0] = true;
                    state.doneCount = 1;
                  }
                  if (finalizeBlock(item.origIdx, text, resolvedFormat)) {
                    this.emitRestoreState();
                  }
                } else {
                  renderStreamingBlock(item.origIdx, text, resolvedFormat === 'v1-hl');
                }
                return;
              }

              state.results[item.chunkIdx] = done ? text.trim() : text;
              state.formats[item.chunkIdx] = resolvedFormat;
              if (done && !state.done[item.chunkIdx]) {
                state.done[item.chunkIdx] = true;
                state.doneCount += 1;
              }
              if (applySplitBlockState(state)) {
                this.emitRestoreState();
              }
            },
            subOptions,
          );

          if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;

          const touchedSplitStates = new Set<SplitBlockState>();
          let subRestoreChanged = false;

          subBatch.forEach((item, subIdx) => {
            const state = blockStates.get(item.origIdx);
            if (!state || state.done[item.chunkIdx]) return;
            const resolvedFormat: TranslationMarkupFormat | undefined = subMarkupFormats
              ? (subMarkupFormats[subIdx] ?? undefined)
              : 'v1-hl';
            const translated = translations[subIdx] ?? '';
            state.results[item.chunkIdx] = translated.trim();
            state.formats[item.chunkIdx] = resolvedFormat;
            state.done[item.chunkIdx] = true;
            state.doneCount += 1;

            if (!state.isSplit) {
              if (finalizeBlock(item.origIdx, translated, resolvedFormat)) {
                subRestoreChanged = true;
              }
            } else {
              touchedSplitStates.add(state);
            }
          });

          for (const state of touchedSplitStates) {
            if (applySplitBlockState(state)) {
              subRestoreChanged = true;
            }
          }
          if (subRestoreChanged) {
            this.emitRestoreState();
          }
        }
      }
    } catch (err) {
      if (gen !== this.sessionGeneration || signal.aborted || !this.isEnabled()) return;
      hadError = true;
      const msg = err instanceof Error ? err.message : '翻译请求失败';
      let restoreStateChanged = false;
      batch.forEach((el, idx) => {
        if (completedIndices.has(idx) || !this.inFlightSet.has(el)) return;
        this.inFlightSet.delete(el);
        if (isCacheOnly) {
          if (el.isConnected && !this.uncachedRestoredSet.has(el)) {
            this.uncachedRestoredSet.add(el);
            restoreStateChanged = true;
          }
        } else if (el.isConnected && this.sourceRevisionByElement.get(el) === batchRevisions[idx]) {
          this.renderTranslation(el, `翻译暂不可用：${msg}`, {
            loading: false,
            streaming: false,
            isError: true,
            enableHighlights: false,
          });
        }
      });
      if (restoreStateChanged) {
        this.emitRestoreState();
      }
    } finally {
      if (gen === this.sessionGeneration && !signal.aborted) {
        this.activeBatches = Math.max(0, this.activeBatches - 1);
        this.onBatchSettledCallback?.({ hadError });
        if (this.isEnabled()) {
          let cacheOnlyStateChanged = false;
          for (let i = 0; i < batch.length; i++) {
            const el = batch[i];
            if (this.inFlightSet.has(el) || this.pendingSet.has(el)) continue;
            if (!isEligibleReadableElement(el)) {
              this.removeBlockAndResetSource(el);
              this.clearTrackedSource(el);
              this.observedSet.delete(el);
              this.observer?.unobserve(el);
              if (this.uncachedRestoredSet.delete(el)) {
                cacheOnlyStateChanged = true;
              }
              continue;
            }
            const {
              formattedText: latestText,
              legacyIdentity: latestLegacy,
              revision: latestRevision,
            } = this.getElementSourceSnapshot(el);
            if (!latestText || !isTranslatableElementText(el, latestText)) {
              // F-017 + F-011: Remove stuck loading placeholder and clear tracking + observedSet so identical text can recover (A -> empty -> A)
              this.removeBlockAndResetSource(el);
              this.clearTrackedSource(el);
              this.observedSet.delete(el);
              this.observer?.unobserve(el);
              if (this.uncachedRestoredSet.delete(el)) {
                cacheOnlyStateChanged = true;
              }
              continue;
            }
            // Skip if a newer batch already rendered this exact latest revision
            if (latestRevision === this.renderedRevisionByElement.get(el)) continue;
            if (latestRevision === batchRevisions[i]) continue;
            const cachedLatest = this.getMemoryCacheEntry(el, latestText, latestLegacy);
            if (cachedLatest) {
              this.setTrackedSource(el, latestText, latestRevision);
              this.setRenderedSource(el, latestText, latestRevision);
              if (this.uncachedRestoredSet.delete(el)) {
                cacheOnlyStateChanged = true;
              }
              this.renderTranslation(el, cachedLatest.text, {
                loading: false,
                streaming: false,
                isError: false,
                enableHighlights: cachedLatest.markupFormat === 'v1-hl',
              });
            } else if (this.restoreCacheOnly) {
              // F-010: Source mutated while cache-only batch was in flight; never hide newer source
              this.removeBlockAndResetSource(el);
              this.setTrackedSource(el, latestText, latestRevision);
              if (!this.uncachedRestoredSet.has(el)) {
                this.uncachedRestoredSet.add(el);
                cacheOnlyStateChanged = true;
              }
            } else if (isNearViewport(el, this.injectedBySource.get(el))) {
              this.setTrackedSource(el, latestText, latestRevision);
              this.pendingSet.add(el);
            } else {
              this.removeBlockAndResetSource(el);
              this.clearTrackedSource(el);
              this.observedSet.add(el);
              this.observer?.observe(el);
            }
          }
          if (cacheOnlyStateChanged && this.restoreCacheOnly) {
            this.emitRestoreState();
          }
        }
        if (this.isEnabled() && this.pendingSet.size > 0) {
          this.drainQueue();
        }
      }
    }
  }

  private applyModeToBlock(sourceEl: HTMLElement, block: HTMLElement): void {
    const isLoading = block.dataset.lrLoading === 'true';
    const isStreaming = block.dataset.lrStreaming === 'true';
    const isError = block.dataset.lrError === 'true';
    const isNested = block.parentElement === sourceEl;
    const effectiveMode: 'bilingual' | 'chinese' =
      this.mode === 'chinese' &&
      !isLoading &&
      !isStreaming &&
      !isError &&
      !(hasEmbeddedMedia(sourceEl) && !isNested) &&
      !hasOperableInlineControl(sourceEl)
        ? 'chinese'
        : 'bilingual';

    block.dataset.lrMode = effectiveMode;
    block.dataset.lrTag = sourceEl.tagName.toLowerCase();

    if (effectiveMode === 'chinese') {
      if (
        sourceEl.dataset.lrHiddenSource !== 'true' &&
        sourceEl.dataset.lrHiddenNested !== 'true'
      ) {
        const cs = window.getComputedStyle(sourceEl);
        if (isValidNonZeroCssValue(cs.fontSize)) {
          block.style.setProperty('--lr-source-font-size', cs.fontSize);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-font-size', cs.fontSize);
          }
        }
        if (isValidNonZeroCssValue(cs.lineHeight)) {
          block.style.setProperty('--lr-source-line-height', cs.lineHeight);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-line-height', cs.lineHeight);
          }
        }
        const fontWeight = cs.fontWeight?.trim();
        if (fontWeight) {
          block.style.setProperty('--lr-source-font-weight', fontWeight);
          if (isNested) {
            sourceEl.style.setProperty('--lr-source-font-weight', fontWeight);
          }
        }
      }

      if (isNested) {
        delete sourceEl.dataset.lrHiddenSource;
        sourceEl.dataset.lrHiddenNested = 'true';
        const containsMedia = hasEmbeddedMedia(sourceEl);
        for (const child of Array.from(sourceEl.children)) {
          if (!(child instanceof HTMLElement) || child.classList.contains('lr-bilingual-block')) {
            continue;
          }
          if (
            containsMedia &&
            !child.matches(EMBEDDED_MEDIA_SELECTOR) &&
            child.querySelector(EMBEDDED_MEDIA_SELECTOR)
          ) {
            child.dataset.lrPreserveMedia = 'true';
          } else if (child.dataset.lrPreserveMedia === 'true') {
            delete child.dataset.lrPreserveMedia;
          }
        }
      } else {
        clearHiddenNested(sourceEl);
        sourceEl.dataset.lrHiddenSource = 'true';
      }
    } else {
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
      clearTypographyVars(block);
    }
  }

  private renderTranslation(
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationState,
  ): void {
    const placement = getNestingPlacement(sourceEl);
    const desiredTag = placement.phrasingNest ? 'SPAN' : 'DIV';
    let block = this.injectedBySource.get(sourceEl);
    if (block && block.tagName.toUpperCase() !== desiredTag) {
      block.remove();
      block = undefined;
    }
    if (!block) {
      block = document.createElement(placement.phrasingNest ? 'span' : 'div');
      block.className = 'lr-bilingual-block';
      block.dataset.lrStyle = this.style;
      block.dataset.lrHighlights = this.highlightKeyPoints ? 'on' : 'off';
      block.setAttribute('lang', 'zh-CN');
      this.injectedBySource.set(sourceEl, block);
    } else {
      block.dataset.lrHighlights = this.highlightKeyPoints ? 'on' : 'off';
    }
    if (placement.styledCard) {
      block.dataset.lrNestedCard = 'true';
    } else {
      delete block.dataset.lrNestedCard;
    }
    const needsAttach =
      !block.isConnected ||
      (placement.nest
        ? block.parentElement !== sourceEl
        : block.previousElementSibling !== sourceEl);
    if (needsAttach) {
      if (placement.nest) {
        sourceEl.appendChild(block);
      } else {
        sourceEl.insertAdjacentElement('afterend', block);
      }
    }
    block.dataset.lrLoading = state.loading ? 'true' : 'false';
    block.dataset.lrStreaming = state.streaming ? 'true' : 'false';
    block.dataset.lrError = state.isError ? 'true' : 'false';
    renderSafeFormattedText(block, text, {
      enableHighlights: state.enableHighlights ?? true,
      streaming: state.streaming,
    });
    if (!state.loading && !state.streaming && !state.isError) {
      this.recordGlossaryTerms(text);
    }
    this.applyModeToBlock(sourceEl, block);
  }

  private recordGlossaryTerms(zhText: string): void {
    if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) return;
    for (const pair of extractTermPairs(zhText)) {
      const key = pair.en.toLowerCase();
      if (!this.pageGlossary.has(key)) {
        this.pageGlossary.set(key, pair);
        if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) break;
      }
    }
  }
}
