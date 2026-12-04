import type { GlossaryDomain } from '../../shared/types/context';
import type { AcceptanceTier } from '../../shared/types/quality';
import type { TranslationStyle } from '../../shared/types/settings';
import { detectArticleDomain } from '../../shared/utils/domain-glossary';
import {
  formatTermsContextLine,
  selectRelevantTerms,
  type TermPair,
} from '../../shared/utils/glossary';
import { isTranslatableProseText, isTranslatableTableCellText } from '../../shared/utils/text';
import { getAcceptancePermissions } from '../../shared/validation/translation-quality';
import type { NestingPlacement, SourceSnapshot } from './types';

export const LONG_BLOCK_SPLIT_TARGET = 3_500;
export const MAX_OBSERVED_SHADOW_ROOTS = 64;
export const MAX_SHADOW_DEPTH = 4;

export const EMBEDDED_MEDIA_SELECTOR = 'img, picture, video, audio, figure, iframe, canvas';

const CANDIDATE_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'TD',
  'TH',
  'DD',
  'DT',
  'FIGCAPTION',
  'SUMMARY',
  'LEGEND',
  'LABEL',
  'DIV',
]);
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
const ARIA_GRID_CELL_ROLES = new Set(['gridcell', 'rowheader', 'columnheader']);
const SEMANTIC_CONTENT_CONTAINERS =
  'aside, [role="complementary"], [role="dialog"], [aria-modal="true"], article, form';
const LEAF_DIV_FORBIDDEN_CHILDREN =
  'p, div, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, table, pre, section, article, nav, header, footer, aside';
const CONTROL_CANDIDATE_SELECTOR = 'form, input, textarea, select, button, [contenteditable]';
const NESTED_CONTAINER_CHILDREN = 'pre, ul, ol, table';
const IGNORED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'MATH', 'MJX-CONTAINER']);

const MIN_NON_BUTTON_TEXT_CHARS = 8;
const PREFORMATTED_WHITE_SPACE = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);
const INTERACTIVE_BUTTON_WIDGET_ROLES = new Set([
  'combobox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'switch',
  'checkbox',
  'radio',
  'option',
  'treeitem',
]);
const RECOGNIZED_WAI_ARIA_ROLES = new Set<string>([
  ...INTERACTIVE_BUTTON_WIDGET_ROLES,
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'code',
  'columnheader',
  'comment',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'image',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'mark',
  'marquee',
  'math',
  'menu',
  'menubar',
  'meter',
  'navigation',
  'none',
  'note',
  'paragraph',
  'presentation',
  'progressbar',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'suggestion',
  'superscript',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
]);
const MENU_POPUP_VALUES = new Set(['true', 'menu', 'listbox', 'tree', 'grid']);
const INLINE_TYPOGRAPHY_TAGS = new Set(['STRONG', 'B', 'EM', 'I', 'DFN', 'ABBR', 'MARK']);
const EXPLICIT_GLOSSARY_ATTR_NAMES = ['data-glossary', 'data-term'];
const GENERIC_TOOLTIP_ATTR_NAMES = [
  'aria-describedby',
  'data-tooltip',
  'data-tip',
  'data-tippy-content',
  'data-state',
];
const EXPLICIT_GLOSSARY_CLASS_REGEX = /\b(?:glossary|term|define|definition)\b/i;
const GENERIC_TOOLTIP_CLASS_REGEX = /\btooltip\b/i;
const UNAMBIGUOUS_CRUD_ACTION_VERBS = new Set([
  'edit',
  'delete',
  'remove',
  'copy',
  'download',
  'open',
  'close',
  'view',
  'save',
  'cancel',
  'submit',
  'apply',
  'reset',
  'retry',
  'deploy',
  'create',
  'add',
  'update',
  'manage',
  'export',
  'import',
  'rename',
  'archive',
  'restore',
  'dismiss',
  'approve',
  'reject',
  'sort',
  'actions',
  'menu',
]);
const UI_ACTION_BUTTON_LEADING_VERBS = new Set([
  'edit',
  'delete',
  'remove',
  'copy',
  'download',
  'open',
  'close',
  'view',
  'show',
  'hide',
  'save',
  'cancel',
  'submit',
  'apply',
  'reset',
  'retry',
  'start',
  'stop',
  'run',
  'deploy',
  'launch',
  'install',
  'add',
  'create',
  'update',
  'rename',
  'new',
  'select',
  'share',
  'export',
  'import',
  'sort',
  'filter',
  'more',
  'actions',
  'action',
  'menu',
  'next',
  'prev',
  'previous',
  'back',
  'continue',
  'upgrade',
  'subscribe',
  'login',
  'logout',
  'sign',
  'star',
  'fork',
  'watch',
  'follow',
  'like',
  'reply',
  'mute',
  'block',
  'report',
  'flag',
  'pin',
  'archive',
  'restore',
  'refresh',
  'reload',
  'manage',
  'settings',
  'configure',
  'connect',
  'disconnect',
  'enable',
  'disable',
  'activate',
  'deactivate',
  'approve',
  'reject',
  'dismiss',
  'undo',
  'redo',
  'clear',
  'search',
  'compare',
  'expand',
  'collapse',
  'toggle',
  'details',
]);

const UI_ACTION_OBJECT_OR_PREP_TOKENS = new Set([
  'by',
  'all',
  'more',
  'less',
  'items',
  'item',
  'rows',
  'row',
  'columns',
  'column',
  'results',
  'result',
  'entries',
  'entry',
  'records',
  'record',
  'list',
  'lists',
  'table',
  'tables',
  'view',
  'views',
  'menu',
  'menus',
  'panel',
  'modal',
  'dialog',
  'details',
  'info',
  'options',
  'option',
  'settings',
  'filters',
  'filter',
  'selected',
  'selection',
  'users',
  'user',
  'account',
  'post',
  'posts',
  'comment',
  'comments',
  'message',
  'messages',
  'issue',
  'issues',
  'link',
  'links',
  'url',
  'page',
  'pages',
  'tab',
  'tabs',
  'section',
  'sections',
  'now',
  'here',
  'this',
  'that',
  'machine',
  'machines',
  'lab',
  'instance',
  'box',
  'target',
  'scan',
  'server',
  'service',
  'agent',
  'container',
  'file',
  'files',
  'folder',
  'repo',
  'repository',
  'branch',
  'commit',
  'logs',
  'log',
  'history',
  'cache',
]);

const STANDALONE_UI_CONTROL_WORDS = new Set([
  'filter',
  'search',
  'show',
  'hide',
  'expand',
  'collapse',
  'toggle',
  'clear',
  'select',
  'more',
  'details',
  'next',
  'prev',
  'previous',
  'back',
  'continue',
  'refresh',
  'reload',
  'login',
  'logout',
  'subscribe',
  'upgrade',
  'share',
  'follow',
  'mute',
  'reply',
  'settings',
  'configure',
  'undo',
  'redo',
]);

const MAX_DOM_CONTEXT_CHARS = 900;
const MAX_HEADING_CONTEXT_CHARS = 120;
const MAX_PREV_BLOCK_CONTEXT_CHARS = 220;
const MAX_PREV_ZH_CONTEXT_CHARS = 180;

type AncestorVisibilityState = 'visible' | 'vis_hidden' | 'hard_hidden';

function getAssignedSlot(node: Node): HTMLSlotElement | null {
  if ('assignedSlot' in node) {
    return (node as Element | Text).assignedSlot ?? null;
  }
  return null;
}

/**
 * Walks up one step in the flat/composed DOM tree, crossing `<slot>` projections and open `ShadowRoot` hosts.
 */
export function getComposedParentElement(node: Node): Element | null {
  const slot = getAssignedSlot(node);
  if (slot) {
    return slot;
  }
  if (node.parentElement) {
    return node.parentElement;
  }
  if (typeof ShadowRoot !== 'undefined' && node.parentNode instanceof ShadowRoot) {
    return node.parentNode.host;
  }
  return null;
}

/**
 * Finds the nearest element matching `selector` along the flat/composed tree starting from `el`.
 */
export function closestComposed(el: Element, selector: string): Element | null {
  let cur: Element | null = el;
  while (cur) {
    if (typeof cur.matches === 'function' && cur.matches(selector)) {
      return cur;
    }
    cur = getComposedParentElement(cur);
  }
  return null;
}

/**
 * Checks whether `node` is `ancestor` or a flat/composed descendant of `ancestor`.
 */
export function isComposedDescendant(ancestor: Element, node: Node): boolean {
  if (node === ancestor || ancestor.contains(node)) return true;
  let cur: Element | null = getComposedParentElement(node);
  while (cur) {
    if (cur === ancestor) return true;
    cur = getComposedParentElement(cur);
  }
  return false;
}

const EXCLUDED_ANCESTOR_TAGS = new Set([
  'NAV',
  'HEADER',
  'FOOTER',
  'PRE',
  'CODE',
  'KBD',
  'SAMP',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'MATH',
  'MJX-CONTAINER',
  'BUTTON',
  'INPUT',
  'TEXTAREA',
  'SELECT',
]);

function isExcludedElementDirect(el: Element): boolean {
  if (EXCLUDED_ANCESTOR_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.id === 'luminaread-root') return true;
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') {
    return true;
  }
  const cl = el.classList;
  if (
    cl.length > 0 &&
    (cl.contains('lr-bilingual-block') ||
      cl.contains('lr-root') ||
      cl.contains('katex') ||
      cl.contains('MathJax') ||
      cl.contains('mwe-math-element'))
  ) {
    return true;
  }
  return false;
}

function hasExcludedAncestorInternal(
  el: Element,
  cache?: Map<Element, boolean>,
): boolean {
  let cur: Element | null = el;
  const visited: Element[] = [];
  let excluded = false;

  while (cur) {
    const cached = cache?.get(cur);
    if (cached !== undefined) {
      excluded = cached;
      break;
    }
    if (isExcludedElementDirect(cur)) {
      excluded = true;
      visited.push(cur);
      break;
    }
    visited.push(cur);
    cur = getComposedParentElement(cur);
  }

  if (cache) {
    for (const node of visited) {
      cache.set(node, excluded);
    }
  }
  return excluded;
}

export function hasExcludedAncestor(el: Element): boolean {
  return hasExcludedAncestorInternal(el);
}

function isSlotWithAssignedNodes(el: Element): boolean {
  if (el.tagName.toUpperCase() !== 'SLOT') return false;
  const slot = el as HTMLSlotElement;
  if (typeof slot.assignedNodes !== 'function') return false;
  const directAssigned = slot.assignedNodes();
  if (directAssigned.length === 0) return false;
  const flattened = slot.assignedNodes({ flatten: true });
  return flattened.some((node) => node.parentNode !== slot);
}

function resolveWaiAriaRole(el: Element): string | null {
  const raw = el.getAttribute('role');
  if (!raw) return null;
  for (const token of raw.trim().toLowerCase().split(/\s+/)) {
    if (token && RECOGNIZED_WAI_ARIA_ROLES.has(token)) {
      return token;
    }
  }
  return null;
}

function isAriaGridCell(el: Element): boolean {
  const role = resolveWaiAriaRole(el);
  return role !== null && ARIA_GRID_CELL_ROLES.has(role);
}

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

export function hasEmbeddedMedia(el: HTMLElement): boolean {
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
      // Strip named grid line tokens like "[main-start] 1fr [main-end]" before counting tracks.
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

function isMultiColumnContainer(cs: CSSStyleDeclaration): boolean {
  const columnCount = cs.columnCount?.trim().toLowerCase() ?? '';
  if (columnCount && columnCount !== 'auto' && Number(columnCount) > 1) {
    return true;
  }
  const columnWidth = cs.columnWidth?.trim().toLowerCase() ?? '';
  if (columnWidth && columnWidth !== 'auto' && parseFloat(columnWidth) > 0) {
    return true;
  }
  return false;
}

function hasMultiColumnAncestor(sourceEl: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  let cur = getComposedParentElement(sourceEl);
  let depth = 0;
  while (cur && depth < 6) {
    if (cur.tagName === 'HTML') break;
    if (isMultiColumnContainer(window.getComputedStyle(cur))) {
      return true;
    }
    cur = getComposedParentElement(cur);
    depth += 1;
  }
  return false;
}

/**
 * Determines whether a translation block should be nested inside `sourceEl` or inserted after it,
 * accounting for list/table/ARIA-grid semantics, embedded media, horizontal flex/grid parents,
 * CSS multi-column ancestors, and chat cards.
 */
export function getNestingPlacement(sourceEl: HTMLElement): NestingPlacement {
  const composedParent = getComposedParentElement(sourceEl);
  if (
    PHRASING_NEST_TAGS.has(sourceEl.tagName) ||
    (HEADING_TAGS.has(sourceEl.tagName) && composedParent?.tagName === 'SUMMARY')
  ) {
    return { nest: true, styledCard: false, phrasingNest: true };
  }
  if (NEST_INSIDE_TAGS.has(sourceEl.tagName) || isAriaGridCell(sourceEl)) {
    return { nest: true, styledCard: false, phrasingNest: false };
  }
  if (hasEmbeddedMedia(sourceEl)) {
    return { nest: true, styledCard: false, phrasingNest: sourceEl.tagName === 'P' };
  }
  if (composedParent && isHorizontalLayout(window.getComputedStyle(composedParent))) {
    return { nest: true, styledCard: false, phrasingNest: false };
  }
  if (isStyledBoxContainer(sourceEl)) {
    return { nest: true, styledCard: true, phrasingNest: false };
  }
  if (hasMultiColumnAncestor(sourceEl)) {
    return { nest: true, styledCard: false, phrasingNest: false };
  }
  return { nest: false, styledCard: false, phrasingNest: false };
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

function isFirstDirectSummary(detailsEl: Element, child: Element): boolean {
  if (child.tagName.toUpperCase() !== 'SUMMARY') return false;
  let cur = detailsEl.firstElementChild;
  while (cur) {
    if (cur.tagName.toUpperCase() === 'SUMMARY') {
      return cur === child;
    }
    cur = cur.nextElementSibling;
  }
  return false;
}

function isCollapsedDetailsChild(el: Element): boolean {
  const parent = getComposedParentElement(el);
  if (!parent || parent.tagName.toUpperCase() !== 'DETAILS' || parent.hasAttribute('open')) {
    return false;
  }
  return !isFirstDirectSummary(parent, el);
}

function hasInlineCssHidden(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const inlineDisplay = el.style.display.trim().toLowerCase();
  if (inlineDisplay === 'none') return true;
  const inlineVisibility = el.style.visibility.trim().toLowerCase();
  return inlineVisibility === 'hidden' || inlineVisibility === 'collapse';
}

function hasInlineVisibilityVisible(el: Element): boolean {
  return el instanceof HTMLElement && el.style.visibility.trim().toLowerCase() === 'visible';
}

const ownedHiddenSourceElements = new WeakSet<HTMLElement>();
const ownedHiddenNestedElements = new WeakSet<HTMLElement>();
const ownedShadowStyleElements = new WeakSet<HTMLStyleElement>();

export function markOwnedHiddenSource(el: HTMLElement): void {
  ownedHiddenSourceElements.add(el);
}

export function unmarkOwnedHiddenSource(el: HTMLElement): void {
  ownedHiddenSourceElements.delete(el);
}

export function isOwnedHiddenSource(el: Element): boolean {
  return el instanceof HTMLElement && ownedHiddenSourceElements.has(el);
}

export function markOwnedHiddenNested(el: HTMLElement): void {
  ownedHiddenNestedElements.add(el);
}

export function unmarkOwnedHiddenNested(el: HTMLElement): void {
  ownedHiddenNestedElements.delete(el);
}

export function isOwnedHiddenNested(el: Element): boolean {
  return el instanceof HTMLElement && ownedHiddenNestedElements.has(el);
}

export function markOwnedShadowStyle(el: HTMLStyleElement): void {
  ownedShadowStyleElements.add(el);
}

export function unmarkOwnedShadowStyle(el: HTMLStyleElement): void {
  ownedShadowStyleElements.delete(el);
}

export function isOwnedShadowStyle(el: Element): boolean {
  return typeof HTMLStyleElement !== 'undefined'
    ? el instanceof HTMLStyleElement && ownedShadowStyleElements.has(el)
    : el.tagName.toUpperCase() === 'STYLE' && ownedShadowStyleElements.has(el as HTMLStyleElement);
}

function isDirectChildHiddenByNestedChineseMode(el: Element): boolean {
  const parent = el.parentElement;
  if (
    !(parent instanceof HTMLElement) ||
    parent.dataset.lrHiddenNested !== 'true' ||
    !isOwnedHiddenNested(parent)
  ) {
    return false;
  }
  if (el.classList.contains('lr-bilingual-block')) return false;
  if (el.matches(EMBEDDED_MEDIA_SELECTOR)) return false;
  if (el instanceof HTMLElement && el.dataset.lrPreserveMedia === 'true') return false;
  return true;
}

function flushShadowStyleCacheInJsdom(targetEl: Element): boolean {
  if (typeof navigator === 'undefined' || !/\bjsdom\b/i.test(navigator.userAgent)) {
    return false;
  }
  const docEl = targetEl.ownerDocument?.documentElement;
  if (!docEl) return false;
  docEl.setAttribute('data-lr-style-probe', '1');
  docEl.removeAttribute('data-lr-style-probe');
  return true;
}

/**
 * Temporarily removes LuminaRead's hide marker attribute on `hideHostEl` to test whether
 * `targetEl` is still `display: none` due to an independent host CSS rule.
 */
function isDisplayNoneWithoutOwnHideAttr(
  targetEl: Element,
  hideHostEl: HTMLElement,
  attrName: 'data-lr-hidden-source' | 'data-lr-hidden-nested',
): boolean {
  if (hideHostEl.getAttribute(attrName) !== 'true') {
    return true;
  }
  const inShadowRoot =
    typeof ShadowRoot !== 'undefined' && hideHostEl.getRootNode() instanceof ShadowRoot;
  let flushedForShadow = false;
  try {
    hideHostEl.removeAttribute(attrName);
    if (inShadowRoot) {
      // jsdom only invalidates `_ownerDocument._styleCache` on `_attached` Light DOM mutations.
      flushedForShadow = flushShadowStyleCacheInJsdom(targetEl);
    }
    const probedDisplay = window.getComputedStyle(targetEl).display?.trim().toLowerCase();
    return probedDisplay === 'none';
  } finally {
    hideHostEl.setAttribute(attrName, 'true');
    if (flushedForShadow) {
      flushShadowStyleCacheInJsdom(targetEl);
    }
  }
}

function computeRootHasAuthorStyles(root: Node): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  if ('mock' in window.getComputedStyle) {
    return true;
  }
  if (root instanceof Document) {
    const adoptedLen =
      'adoptedStyleSheets' in root && Array.isArray(root.adoptedStyleSheets)
        ? root.adoptedStyleSheets.length
        : 0;
    return (
      root.styleSheets.length > 0 ||
      adoptedLen > 0 ||
      root.querySelector('style, link[rel="stylesheet"]') !== null
    );
  }
  if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
    const hasAuthorSheet =
      'styleSheets' in root && root.styleSheets
        ? Array.from(root.styleSheets).some(
            (sheet) =>
              !(
                sheet.ownerNode instanceof HTMLStyleElement &&
                isOwnedShadowStyle(sheet.ownerNode)
              ),
          )
        : false;
    if (hasAuthorSheet) {
      return true;
    }
    const adoptedLen =
      'adoptedStyleSheets' in root && Array.isArray(root.adoptedStyleSheets)
        ? root.adoptedStyleSheets.length
        : 0;
    if (adoptedLen > 0) {
      return true;
    }
    for (const node of Array.from(root.querySelectorAll('style, link[rel="stylesheet"]'))) {
      if (node.tagName.toUpperCase() === 'LINK' || !isOwnedShadowStyle(node)) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function hasAuthorStylesForElement(
  el: Element,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  const root = el.getRootNode();
  const cached = rootStyleCache?.get(root);
  if (cached !== undefined) {
    return cached;
  }
  const hasStyles = computeRootHasAuthorStyles(root);
  rootStyleCache?.set(root, hasStyles);
  return hasStyles;
}

function isClosedDialogElement(el: Element): boolean {
  return el.tagName.toUpperCase() === 'DIALOG' && !el.hasAttribute('open');
}

function hasComputedCssHiddenSelf(
  el: Element,
  allowNestedChineseChild: boolean,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  if (!hasAuthorStylesForElement(el, rootStyleCache)) {
    return false;
  }
  const cs = window.getComputedStyle(el);
  const vis = cs.visibility?.trim().toLowerCase();
  if (vis === 'hidden' || vis === 'collapse') return true;
  const disp = cs.display?.trim().toLowerCase();
  if (disp !== 'none') return false;
  // Chinese mode sets [data-lr-hidden-source="true"] { display: none !important } on the source itself
  // and [data-lr-hidden-nested="true"] > :not(...) { display: none !important } on direct children;
  // probe without our attribute so independent host CSS hiding rules are never bypassed.
  if (
    el instanceof HTMLElement &&
    el.dataset.lrHiddenSource === 'true' &&
    isOwnedHiddenSource(el)
  ) {
    return isDisplayNoneWithoutOwnHideAttr(el, el, 'data-lr-hidden-source');
  }
  if (allowNestedChineseChild && isDirectChildHiddenByNestedChineseMode(el)) {
    const parent = el.parentElement as HTMLElement;
    return isDisplayNoneWithoutOwnHideAttr(el, parent, 'data-lr-hidden-nested');
  }
  return true;
}

function getOwnAncestorVisibilityState(
  el: Element,
  rootStyleCache?: Map<Node, boolean>,
): AncestorVisibilityState {
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true' ||
    isCollapsedDetailsChild(el) ||
    isClosedDialogElement(el)
  ) {
    return 'hard_hidden';
  }
  if (el instanceof HTMLElement && el.style.display.trim().toLowerCase() === 'none') {
    return 'hard_hidden';
  }
  if (el instanceof HTMLElement) {
    const inlineVis = el.style.visibility.trim().toLowerCase();
    if (inlineVis === 'hidden' || inlineVis === 'collapse') {
      return 'vis_hidden';
    }
  }
  if (
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function' ||
    !hasAuthorStylesForElement(el, rootStyleCache)
  ) {
    return 'visible';
  }
  const cs = window.getComputedStyle(el);
  if (cs.display?.trim().toLowerCase() === 'none') {
    if (
      el instanceof HTMLElement &&
      el.dataset.lrHiddenSource === 'true' &&
      isOwnedHiddenSource(el)
    ) {
      if (isDisplayNoneWithoutOwnHideAttr(el, el, 'data-lr-hidden-source')) {
        return 'hard_hidden';
      }
    } else if (isDirectChildHiddenByNestedChineseMode(el)) {
      const parent = el.parentElement as HTMLElement;
      if (isDisplayNoneWithoutOwnHideAttr(el, parent, 'data-lr-hidden-nested')) {
        return 'hard_hidden';
      }
    } else {
      return 'hard_hidden';
    }
  }
  const vis = cs.visibility?.trim().toLowerCase();
  if (vis === 'hidden' || vis === 'collapse') {
    return 'vis_hidden';
  }
  return 'visible';
}

function isLocalLightSlotHidden(el: Element): boolean {
  const parent = el.parentElement;
  if (!parent || getAssignedSlot(el)) {
    return false;
  }
  if (isSlotWithAssignedNodes(parent)) {
    return true;
  }
  return Boolean(parent.shadowRoot && parent.shadowRoot.mode === 'open');
}

function isComposedChainHidden(
  el: Element,
  ancestorHiddenCache?: Map<Element, AncestorVisibilityState>,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  const allowVisOverride = hasInlineVisibilityVisible(el);
  if (isLocalLightSlotHidden(el)) {
    return true;
  }
  let cur: Element | null = getComposedParentElement(el);
  const visited: Element[] = [];
  let result: AncestorVisibilityState = 'visible';

  while (cur) {
    if (isLocalLightSlotHidden(cur)) {
      result = 'hard_hidden';
      break;
    }
    const cached = ancestorHiddenCache?.get(cur);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    const own = getOwnAncestorVisibilityState(cur, rootStyleCache);
    if (own === 'hard_hidden') {
      result = 'hard_hidden';
      visited.push(cur);
      break;
    }
    if (own === 'vis_hidden') {
      result = 'vis_hidden';
      visited.push(cur);
      break;
    }
    visited.push(cur);
    cur = getComposedParentElement(cur);
  }

  if (ancestorHiddenCache) {
    for (const node of visited) {
      ancestorHiddenCache.set(node, result);
    }
  }

  if (result === 'hard_hidden') return true;
  if (result === 'vis_hidden') return !allowVisOverride;
  return false;
}

function isElementHiddenInternal(
  el: Element,
  ancestorHiddenCache?: Map<Element, AncestorVisibilityState>,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true'
  ) {
    return true;
  }
  if (isCollapsedDetailsChild(el) || isClosedDialogElement(el) || hasInlineCssHidden(el)) {
    return true;
  }
  if (isComposedChainHidden(el, ancestorHiddenCache, rootStyleCache)) {
    return true;
  }
  return hasComputedCssHiddenSelf(el, false, rootStyleCache);
}

/**
 * Checks whether an element is hidden via `[hidden]`, `[aria-hidden="true"]`,
 * a collapsed `<details>` body, inactive `<slot>` fallback / unslotted host child,
 * or CSS `display: none` / `visibility: hidden` along its flat/composed ancestor chain.
 */
export function isElementHidden(el: Element): boolean {
  return isElementHiddenInternal(el);
}

function isSlotTargetChainHidden(
  slot: HTMLSlotElement,
  stopAtHost: Element | null,
  targetNode?: Node,
): boolean {
  const allowVisOverride = targetNode instanceof Element && hasInlineVisibilityVisible(targetNode);
  let cur: Element | null = slot;
  let sawVisHidden = false;

  while (cur && cur !== stopAtHost) {
    if (isLocalLightSlotHidden(cur)) {
      return true;
    }
    const own = getOwnAncestorVisibilityState(cur);
    if (own === 'hard_hidden') {
      return true;
    }
    if (own === 'vis_hidden') {
      sawVisHidden = true;
    }
    cur = getComposedParentElement(cur);
  }

  return sawVisHidden && !allowVisOverride;
}

function isHiddenSubtreeElement(el: Element): boolean {
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true'
  ) {
    return true;
  }
  if (isCollapsedDetailsChild(el) || isClosedDialogElement(el) || hasInlineCssHidden(el)) {
    return true;
  }
  if (isLocalLightSlotHidden(el)) {
    return true;
  }
  const assignedSlot = getAssignedSlot(el);
  if (assignedSlot && isSlotTargetChainHidden(assignedSlot, el.parentElement, el)) {
    return true;
  }
  return hasComputedCssHiddenSelf(el, true);
}

function isIgnoredTextElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (IGNORED_TEXT_TAGS.has(tag)) return true;
  if (
    el.classList.contains('katex') ||
    el.classList.contains('MathJax') ||
    el.classList.contains('mwe-math-element')
  ) {
    return true;
  }
  return isSlotWithAssignedNodes(el);
}

function isClosedDetailsRoot(node: Node): boolean {
  return (
    node instanceof Element &&
    node.tagName.toUpperCase() === 'DETAILS' &&
    !node.hasAttribute('open')
  );
}

function isTextNodeVisibleInSubtree(root: Node, textNode: Node): boolean {
  if (isClosedDetailsRoot(root)) return false;
  if (root instanceof Element && root.shadowRoot && root.shadowRoot.mode === 'open') {
    const slot = getAssignedSlot(textNode);
    if (!slot) return false;
    return !isSlotTargetChainHidden(slot, root, textNode);
  }
  return true;
}

function collectTextFromChildren(
  root: Node,
  excludeButtons: boolean,
  preserveBr: boolean,
): string {
  let text = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        isIgnoredTextElement(node) ||
        isHiddenSubtreeElement(node) ||
        (excludeButtons && tag === 'BUTTON')
      ) {
        continue;
      }
      if (tag === 'BR') {
        if (preserveBr) {
          text += '\n';
        }
        continue;
      }
      text += collectTextFromChildren(node, excludeButtons, preserveBr);
    } else if (node.nodeType === Node.TEXT_NODE && isTextNodeVisibleInSubtree(root, node)) {
      text += node.textContent ?? '';
    }
  }
  return text;
}

export function extractSourceText(el: HTMLElement): string {
  // Exclude any previously injected bilingual block nested inside LI/TD/TH/DD or styled cards
  const raw = collectTextFromChildren(el, false, true);
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw.replace(/\s+/g, ' ').trim();
  }
  return normalizeExtractedText(raw, shouldPreserveLineBreaks(el));
}

function extractTextExcludingButtons(el: HTMLElement): string {
  const raw = collectTextFromChildren(el, true, true);
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw.replace(/\s+/g, ' ').trim();
  }
  return normalizeExtractedText(raw, shouldPreserveLineBreaks(el));
}

function collectFormattedChildren(
  root: Node,
  plainLength: number,
  inBold: boolean,
  preserveLineBreaks: boolean,
  legacyMode: boolean,
): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        isIgnoredTextElement(node) ||
        isHiddenSubtreeElement(node)
      ) {
        continue;
      }
      if (tag === 'BR') {
        if (!legacyMode) {
          out += '\n';
        }
        continue;
      }
      if (!inBold && (tag === 'STRONG' || tag === 'B')) {
        const raw = collectTextFromChildren(node, false, !legacyMode);
        const hasHardBreak = !legacyMode && preserveLineBreaks && raw.includes('\n');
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
        out += collectFormattedChildren(node, plainLength, true, preserveLineBreaks, legacyMode);
        continue;
      }
      out += collectFormattedChildren(node, plainLength, inBold, preserveLineBreaks, legacyMode);
    } else if (node.nodeType === Node.TEXT_NODE && isTextNodeVisibleInSubtree(root, node)) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

export function extractFormattedSourceText(el: HTMLElement): string {
  const preserveLineBreaks = shouldPreserveLineBreaks(el);
  const plain = normalizeExtractedText(
    collectTextFromChildren(el, false, true),
    preserveLineBreaks,
  );
  if (!plain) return '';
  return normalizeExtractedText(
    collectFormattedChildren(el, plain.length, false, preserveLineBreaks, false),
    preserveLineBreaks,
  );
}

/**
 * Exact pre-feature formatted source extractor for lossless DB v3 cache compatibility:
 * treats `<br>` as empty, collapses whitespace, and wraps `<strong>`/`<b>` without hard-break checks.
 */
export function extractLegacyFormattedSourceText(el: HTMLElement): string {
  const plain = collectTextFromChildren(el, false, false).replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  return collectFormattedChildren(el, plain.length, false, false, true)
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeSourceRevisionKey(
  formattedText: string,
  legacyIdentity: string | undefined,
): string {
  return `${formattedText.length}:${formattedText}:${legacyIdentity ?? ''}`;
}

export function getLegacySourceIdentity(
  el: HTMLElement,
  formattedText: string,
  translationStyle: TranslationStyle,
): string | undefined {
  if (translationStyle !== 'standard') {
    return undefined;
  }
  const legacy = extractLegacyFormattedSourceText(el);
  return legacy && legacy !== formattedText ? legacy : undefined;
}

export function getElementSourceSnapshot(
  el: HTMLElement,
  translationStyle: TranslationStyle,
): SourceSnapshot {
  const formattedText = extractFormattedSourceText(el);
  const legacyIdentity = formattedText
    ? getLegacySourceIdentity(el, formattedText, translationStyle)
    : undefined;
  const revision = formattedText ? makeSourceRevisionKey(formattedText, legacyIdentity) : '';
  return { formattedText, legacyIdentity, revision };
}

/**
 * Checks whether an element (or its connected translation sibling when Chinese mode hides `el`)
 * overlaps the viewport plus the 240px preload margin.
 */
export function isNearViewport(el: HTMLElement, fallbackBlock?: HTMLElement): boolean {
  const target =
    isOwnedHiddenSource(el) && el.dataset.lrHiddenSource === 'true' && fallbackBlock?.isConnected
      ? fallbackBlock
      : el;
  if (typeof target.getBoundingClientRect !== 'function') return true;
  const rect = target.getBoundingClientRect();
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
  return rect.bottom >= -240 && rect.top <= vh + 240;
}

/**
 * Single native-control predicate shared across discovery, live eligibility, and Chinese-mode placement:
 * - Form inputs, nested forms, and editable elements are always blocking controls.
 * - `<button>` is blocking if explicit `type="submit"|"reset"`, OR if type is omitted/invalid AND
 *   the button is associated with a form (inside `<form>`, `.form !== null`, or has `[form]`).
 * - Explicit `<button type="button">` is an operable non-blocking inline control even when form-associated.
 */
export function isBlockingFormControl(el: Element): boolean {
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
    const btn = el as HTMLButtonElement;
    return btn.form !== null || el.closest('form') !== null || el.hasAttribute('form');
  }
  return false;
}

function isInsideInjectedBlock(el: Element): boolean {
  return el.closest('.lr-bilingual-block') !== null;
}

function collectHostButtons(el: HTMLElement): HTMLButtonElement[] {
  if (!el.firstElementChild) return [];
  const out: HTMLButtonElement[] = [];
  for (const btn of Array.from(el.querySelectorAll('button'))) {
    if (!isInsideInjectedBlock(btn)) {
      out.push(btn);
    }
  }
  return out;
}

function getVisibleButtonText(btn: HTMLElement): string {
  return collectTextFromChildren(btn, false, false).replace(/\s+/g, ' ').trim();
}

function hasPaintedBackgroundImage(raw: string | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  return Boolean(trimmed) && trimmed !== 'none' && trimmed !== 'initial' && trimmed !== 'unset';
}

function isVisibleComputedBorderEdge(style: string, width: string): boolean {
  const s = style.trim().toLowerCase();
  return Boolean(s) && s !== 'none' && s !== 'hidden' && parseFloat(width || '0') > 0;
}

function hasComputedBoxBorderExcludingBottom(cs: CSSStyleDeclaration): boolean {
  return (
    isVisibleComputedBorderEdge(cs.borderTopStyle, cs.borderTopWidth) ||
    isVisibleComputedBorderEdge(cs.borderRightStyle, cs.borderRightWidth) ||
    isVisibleComputedBorderEdge(cs.borderLeftStyle, cs.borderLeftWidth)
  );
}

function hasVisibleInlineOrComputedEdgeBorder(
  inlineStyle: string,
  inlineWidth: string,
  computedStyle: string,
  computedWidth: string,
): boolean {
  const s = inlineStyle.trim().toLowerCase();
  const w = inlineWidth.trim().toLowerCase();
  if (s === 'none' || s === 'hidden') return false;
  if (w !== '' && parseFloat(w) <= 0) return false;
  if (s !== '' && w !== '') return parseFloat(w) > 0;
  if (w !== '' && parseFloat(w) > 0) {
    const effectiveStyle = s || computedStyle.trim().toLowerCase();
    return Boolean(effectiveStyle) && effectiveStyle !== 'none' && effectiveStyle !== 'hidden';
  }
  return isVisibleComputedBorderEdge(computedStyle, computedWidth);
}

const LOGICAL_APPEARANCE_INLINE_PROPS = [
  'padding-inline',
  'padding-inline-start',
  'padding-inline-end',
  'padding-block',
  'padding-block-start',
  'padding-block-end',
  'border-inline',
  'border-inline-width',
  'border-inline-style',
  'border-inline-start',
  'border-inline-start-width',
  'border-inline-start-style',
  'border-inline-end',
  'border-inline-end-width',
  'border-inline-end-style',
  'border-block',
  'border-block-width',
  'border-block-style',
  'border-block-start',
  'border-block-start-width',
  'border-block-start-style',
] as const;

const LOGICAL_BORDER_VISIBLE_STYLES = new Set([
  'dotted',
  'dashed',
  'solid',
  'double',
  'groove',
  'ridge',
  'inset',
  'outset',
]);

function getInlineStyleProp(btn: HTMLElement, kebabName: string): string {
  return btn.style.getPropertyValue(kebabName).trim();
}

function parseBorderShorthandParts(raw: string): { style: string; width: string } {
  let style = '';
  let width = '';
  for (const token of raw.trim().toLowerCase().split(/\s+/)) {
    if (!token) continue;
    if (token === 'none' || token === 'hidden' || LOGICAL_BORDER_VISIBLE_STYLES.has(token)) {
      style = token;
    } else if (
      token === 'thin' ||
      token === 'medium' ||
      token === 'thick' ||
      /^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|r?em|ch|ex|pt|pc|in|cm|mm|%)?)$/i.test(token)
    ) {
      width = token;
    }
  }
  return { style, width };
}

function isLogicalBorderEdgeVisible(
  btn: HTMLElement,
  edge: string,
  fallbackEdge?: string,
): boolean {
  const shorthand = getInlineStyleProp(btn, edge);
  const styleProp = getInlineStyleProp(btn, `${edge}-style`);
  const widthProp = getInlineStyleProp(btn, `${edge}-width`);

  if (shorthand || styleProp || widthProp) {
    const parsed = shorthand ? parseBorderShorthandParts(shorthand) : { style: '', width: '' };
    const effectiveStyle = (styleProp || parsed.style).toLowerCase();
    const effectiveWidth = (widthProp || parsed.width).toLowerCase();

    if (effectiveStyle === 'none' || effectiveStyle === 'hidden') return false;
    if (
      effectiveWidth !== '' &&
      effectiveWidth !== 'thin' &&
      effectiveWidth !== 'medium' &&
      effectiveWidth !== 'thick' &&
      parseFloat(effectiveWidth) <= 0
    ) {
      return false;
    }
    if (LOGICAL_BORDER_VISIBLE_STYLES.has(effectiveStyle)) {
      return true;
    }
    if (effectiveWidth !== '') {
      const globalStyle = btn.style.borderStyle.trim().toLowerCase();
      if (LOGICAL_BORDER_VISIBLE_STYLES.has(globalStyle)) {
        return true;
      }
      if (fallbackEdge) {
        const fbParsed = parseBorderShorthandParts(getInlineStyleProp(btn, fallbackEdge));
        const fbStyle = (
          getInlineStyleProp(btn, `${fallbackEdge}-style`) || fbParsed.style
        ).toLowerCase();
        if (LOGICAL_BORDER_VISIBLE_STYLES.has(fbStyle)) {
          return true;
        }
      }
    }
    return false;
  }

  return fallbackEdge ? isLogicalBorderEdgeVisible(btn, fallbackEdge) : false;
}

function hasLogicalInlineBoxBorderExcludingBottom(btn: HTMLElement): boolean {
  return (
    isLogicalBorderEdgeVisible(btn, 'border-inline-start', 'border-inline') ||
    isLogicalBorderEdgeVisible(btn, 'border-inline-end', 'border-inline') ||
    isLogicalBorderEdgeVisible(btn, 'border-block-start', 'border-block')
  );
}

function hasVisibleBoxBorderExcludingBottom(btn: HTMLElement, cs: CSSStyleDeclaration): boolean {
  const s = btn.style;
  return (
    hasVisibleInlineOrComputedEdgeBorder(
      s.borderTopStyle || s.borderStyle,
      s.borderTopWidth || s.borderWidth,
      cs.borderTopStyle,
      cs.borderTopWidth,
    ) ||
    hasVisibleInlineOrComputedEdgeBorder(
      s.borderRightStyle || s.borderStyle,
      s.borderRightWidth || s.borderWidth,
      cs.borderRightStyle,
      cs.borderRightWidth,
    ) ||
    hasVisibleInlineOrComputedEdgeBorder(
      s.borderLeftStyle || s.borderStyle,
      s.borderLeftWidth || s.borderWidth,
      cs.borderLeftStyle,
      cs.borderLeftWidth,
    ) ||
    hasLogicalInlineBoxBorderExcludingBottom(btn)
  );
}

function resolveButtonBackgroundColor(btn: HTMLElement, cs: CSSStyleDeclaration): string {
  const inlineBgColor = btn.style.backgroundColor.trim();
  if (inlineBgColor) {
    return inlineBgColor;
  }
  const inlineBg = btn.style.background.trim().toLowerCase();
  if (inlineBg === 'none' || inlineBg === 'transparent') {
    return 'transparent';
  }
  return cs.backgroundColor;
}

const PIXEL_OR_ZERO_LENGTH_REGEX = /^(?:0|(?:\d+(?:\.\d+)?|\.\d+)px)$/i;

function resolvePxFontSize(rawFontSize: string | undefined, basePx: number = 16): number {
  const trimmed = rawFontSize?.trim() ?? '';
  if (!trimmed) return basePx;
  if (PIXEL_OR_ZERO_LENGTH_REGEX.test(trimmed)) {
    const parsed = parseFloat(trimmed);
    if (parsed > 0) return parsed;
    return basePx;
  }
  const pctMatch = trimmed.match(/^(\d+(?:\.\d+)?|\.\d+)%$/);
  if (pctMatch) {
    const parsed = (parseFloat(pctMatch[1]) / 100) * basePx;
    if (parsed > 0) return parsed;
    return basePx;
  }
  const relMatch = trimmed.match(/^(\d+(?:\.\d+)?|\.\d+)(?:r?em)$/i);
  if (relMatch) {
    const parsed = parseFloat(relMatch[1]) * basePx;
    if (parsed > 0) return parsed;
    return basePx;
  }
  return basePx;
}

function resolveRootFontSizePx(): number {
  const rootFontRaw =
    typeof document !== 'undefined' && document.documentElement
      ? window.getComputedStyle(document.documentElement)?.fontSize
      : '';
  return resolvePxFontSize(rootFontRaw, 16);
}

function resolveComputedLengthPx(rawVal: string | undefined, cs: CSSStyleDeclaration): number {
  const raw = rawVal?.trim() ?? '';
  if (!raw) return 0;
  if (PIXEL_OR_ZERO_LENGTH_REGEX.test(raw)) {
    return parseFloat(raw) || 0;
  }
  const remMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)rem$/i);
  if (remMatch) {
    return parseFloat(remMatch[1]) * resolveRootFontSizePx();
  }
  const emMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)em$/i);
  if (emMatch) {
    return parseFloat(emMatch[1]) * resolvePxFontSize(cs.fontSize, resolveRootFontSizePx());
  }
  const ptMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)pt$/i);
  if (ptMatch) {
    return (parseFloat(ptMatch[1]) * 96) / 72;
  }
  const pcMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)pc$/i);
  if (pcMatch) {
    return parseFloat(pcMatch[1]) * 16;
  }
  const inMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)in$/i);
  if (inMatch) {
    return parseFloat(inMatch[1]) * 96;
  }
  const cmMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)cm$/i);
  if (cmMatch) {
    return (parseFloat(cmMatch[1]) * 96) / 2.54;
  }
  const mmMatch = raw.match(/^(\d+(?:\.\d+)?|\.\d+)mm$/i);
  if (mmMatch) {
    return (parseFloat(mmMatch[1]) * 96) / 25.4;
  }
  // Never misinterpret unresolved percentage lengths (e.g. "8%" returned by Chromium for
  // display:none glossary buttons in Pure Chinese mode) as pixel values.
  if (raw.endsWith('%')) {
    return 0;
  }
  return parseFloat(raw) || 0;
}

function resolveMaxShorthandLengthPx(rawShorthand: string, cs: CSSStyleDeclaration): number {
  const trimmed = rawShorthand.trim();
  if (!trimmed) return 0;
  let maxPx = 0;
  for (const part of trimmed.split(/\s+/)) {
    const px = resolveComputedLengthPx(part, cs);
    if (px > maxPx) {
      maxPx = px;
    }
  }
  return maxPx;
}

function hasLogicalInlineHorizontalPaddingChrome(
  btn: HTMLElement,
  cs: CSSStyleDeclaration,
): boolean {
  return (
    resolveMaxShorthandLengthPx(getInlineStyleProp(btn, 'padding-inline'), cs) >= 6 ||
    resolveComputedLengthPx(getInlineStyleProp(btn, 'padding-inline-start'), cs) >= 6 ||
    resolveComputedLengthPx(getInlineStyleProp(btn, 'padding-inline-end'), cs) >= 6
  );
}

function hasLogicalInlineVerticalPaddingChrome(
  btn: HTMLElement,
  cs: CSSStyleDeclaration,
): boolean {
  return (
    resolveMaxShorthandLengthPx(getInlineStyleProp(btn, 'padding-block'), cs) >= 4 ||
    resolveComputedLengthPx(getInlineStyleProp(btn, 'padding-block-start'), cs) >= 4 ||
    resolveComputedLengthPx(getInlineStyleProp(btn, 'padding-block-end'), cs) >= 4
  );
}

function resolveInlineOrComputedPaddingPx(
  inlineVal: string,
  computedVal: string,
  cs: CSSStyleDeclaration,
): number {
  const inline = inlineVal.trim();
  if (inline) {
    return resolveComputedLengthPx(inline, cs);
  }
  return resolveComputedLengthPx(computedVal, cs);
}

function hasExplicitInlineButtonAppearance(btn: HTMLElement): boolean {
  const s = btn.style;
  if (
    s.backgroundColor ||
    s.backgroundImage ||
    s.background ||
    s.border ||
    s.borderWidth ||
    s.borderStyle ||
    s.borderTop ||
    s.borderTopWidth ||
    s.borderTopStyle ||
    s.borderRight ||
    s.borderRightWidth ||
    s.borderRightStyle ||
    s.borderBottom ||
    s.borderBottomWidth ||
    s.borderBottomStyle ||
    s.borderLeft ||
    s.borderLeftWidth ||
    s.borderLeftStyle ||
    s.padding ||
    s.paddingLeft ||
    s.paddingRight ||
    s.paddingTop ||
    s.paddingBottom ||
    s.appearance ||
    s.all
  ) {
    return true;
  }
  return LOGICAL_APPEARANCE_INLINE_PROPS.some((prop) => Boolean(getInlineStyleProp(btn, prop)));
}

function hasInlineGradientOrUrlBackground(btn: HTMLElement): boolean {
  return (
    hasPaintedBackgroundImage(btn.style.backgroundImage) ||
    /gradient\(|url\(/i.test(btn.style.background)
  );
}

function hasComputedButtonChrome(btn: HTMLElement, cs: CSSStyleDeclaration): boolean {
  if (!isTransparentColor(cs.backgroundColor)) return true;
  if (hasPaintedBackgroundImage(cs.backgroundImage)) return true;
  // Guard jsdom inline gradient/shorthand/logical-property quirks when computed styles stay unset.
  if (hasInlineGradientOrUrlBackground(btn)) return true;
  if (hasComputedBoxBorderExcludingBottom(cs) || hasLogicalInlineBoxBorderExcludingBottom(btn)) {
    return true;
  }
  if (
    resolveComputedLengthPx(cs.paddingLeft, cs) >= 6 ||
    resolveComputedLengthPx(cs.paddingRight, cs) >= 6 ||
    hasLogicalInlineHorizontalPaddingChrome(btn, cs) ||
    resolveComputedLengthPx(cs.paddingTop, cs) >= 4 ||
    resolveComputedLengthPx(cs.paddingBottom, cs) >= 4 ||
    hasLogicalInlineVerticalPaddingChrome(btn, cs)
  ) {
    return true;
  }
  return false;
}

function hasInlineFirstButtonBackgroundImage(btn: HTMLElement, cs: CSSStyleDeclaration): boolean {
  if (hasInlineGradientOrUrlBackground(btn)) return true;
  const inlineBgImg = btn.style.backgroundImage.trim().toLowerCase();
  const inlineBg = btn.style.background.trim().toLowerCase();
  if (inlineBgImg === 'none' || inlineBg === 'none' || inlineBg === 'transparent') {
    return false;
  }
  return hasPaintedBackgroundImage(cs.backgroundImage);
}

function hasInlineFirstButtonChrome(btn: HTMLElement, cs: CSSStyleDeclaration): boolean {
  // Prefer explicit inline style declarations over window.getComputedStyle because jsdom caches
  // Shadow DOM computed styles across inline style mutations.
  if (!isTransparentColor(resolveButtonBackgroundColor(btn, cs))) return true;
  if (hasInlineFirstButtonBackgroundImage(btn, cs)) return true;
  if (hasVisibleBoxBorderExcludingBottom(btn, cs)) return true;
  if (
    resolveInlineOrComputedPaddingPx(btn.style.paddingLeft, cs.paddingLeft, cs) >= 6 ||
    resolveInlineOrComputedPaddingPx(btn.style.paddingRight, cs.paddingRight, cs) >= 6 ||
    hasLogicalInlineHorizontalPaddingChrome(btn, cs) ||
    resolveInlineOrComputedPaddingPx(btn.style.paddingTop, cs.paddingTop, cs) >= 4 ||
    resolveInlineOrComputedPaddingPx(btn.style.paddingBottom, cs.paddingBottom, cs) >= 4 ||
    hasLogicalInlineVerticalPaddingChrome(btn, cs)
  ) {
    return true;
  }
  return false;
}

function hasStyledButtonChrome(
  btn: HTMLElement,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  const hasRootAuthorStyles = hasAuthorStylesForElement(btn, rootStyleCache);
  const hasInlineAppearance = hasExplicitInlineButtonAppearance(btn);
  if (
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function' ||
    (!hasRootAuthorStyles && !hasInlineAppearance)
  ) {
    return false;
  }
  const cs = window.getComputedStyle(btn);
  if (hasRootAuthorStyles) {
    return hasComputedButtonChrome(btn, cs);
  }
  return hasInlineFirstButtonChrome(btn, cs);
}

function isSortableHeaderCell(el: HTMLElement): boolean {
  if (el.hasAttribute('aria-sort')) return true;
  const headerCell = closestComposed(el, 'th, [role="columnheader"]');
  return Boolean(headerCell && headerCell.hasAttribute('aria-sort'));
}

function classifyTooltipOrGlossarySemantics(
  btn: HTMLElement,
  boundaryEl: HTMLElement,
): 'glossary' | 'tooltip' | null {
  let hasGenericTooltip = false;
  let cur: Element | null = btn;
  while (cur && cur !== boundaryEl) {
    for (const attr of EXPLICIT_GLOSSARY_ATTR_NAMES) {
      if (cur.hasAttribute(attr)) return 'glossary';
    }
    const className = typeof cur.className === 'string' ? cur.className : '';
    const testId = cur.getAttribute('data-testid') ?? '';
    if (
      EXPLICIT_GLOSSARY_CLASS_REGEX.test(className) ||
      EXPLICIT_GLOSSARY_CLASS_REGEX.test(testId)
    ) {
      return 'glossary';
    }
    if (!hasGenericTooltip) {
      for (const attr of GENERIC_TOOLTIP_ATTR_NAMES) {
        if (cur.hasAttribute(attr)) {
          hasGenericTooltip = true;
          break;
        }
      }
      if (
        !hasGenericTooltip &&
        (cur.getAttribute('aria-haspopup')?.trim().toLowerCase() === 'dialog' ||
          GENERIC_TOOLTIP_CLASS_REGEX.test(className) ||
          GENERIC_TOOLTIP_CLASS_REGEX.test(testId))
      ) {
        hasGenericTooltip = true;
      }
    }
    cur = cur.parentElement;
  }
  return hasGenericTooltip ? 'tooltip' : null;
}

function hasInlineTypographyBinding(btn: HTMLElement, boundaryEl: HTMLElement): boolean {
  let cur: Element | null = btn.parentElement;
  while (cur && cur !== boundaryEl) {
    if (INLINE_TYPOGRAPHY_TAGS.has(cur.tagName.toUpperCase())) {
      return true;
    }
    cur = cur.parentElement;
  }
  return btn.querySelector('strong, b, em, i, dfn, abbr, mark') !== null;
}

function isUnambiguousCrudActionLabel(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const match = trimmed.match(/^[A-Za-z]+/);
  return Boolean(match && UNAMBIGUOUS_CRUD_ACTION_VERBS.has(match[0].toLowerCase()));
}

function isClearGlossaryActionPhrase(text: string): boolean {
  if (isUnambiguousCrudActionLabel(text)) return true;
  const tokens = text.trim().toLowerCase().match(/[a-z]+/g);
  if (!tokens || tokens.length === 0) return false;
  if (tokens.length === 1) {
    return STANDALONE_UI_CONTROL_WORDS.has(tokens[0]);
  }
  return (
    UI_ACTION_BUTTON_LEADING_VERBS.has(tokens[0]) &&
    UI_ACTION_OBJECT_OR_PREP_TOKENS.has(tokens[1])
  );
}

function isUiActionButtonLabel(text: string): boolean {
  if (isUnambiguousCrudActionLabel(text)) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  const match = trimmed.match(/^[A-Za-z]+/);
  return Boolean(match && UI_ACTION_BUTTON_LEADING_VERBS.has(match[0].toLowerCase()));
}

function isInlineGlossaryButtonTableCell(
  el: HTMLElement,
  buttons: HTMLButtonElement[],
  nonButtonText: string,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  if (buttons.length !== 1 || isSortableHeaderCell(el)) return false;

  const btn = buttons[0];
  if (isBlockingFormControl(btn)) return false;
  const role = resolveWaiAriaRole(btn);
  if (role && INTERACTIVE_BUTTON_WIDGET_ROLES.has(role)) return false;
  const popup = btn.getAttribute('aria-haspopup')?.trim().toLowerCase() ?? '';
  if (popup && MENU_POPUP_VALUES.has(popup)) return false;
  if (
    btn.hasAttribute('aria-pressed') ||
    btn.hasAttribute('aria-checked') ||
    btn.hasAttribute('aria-selected')
  ) {
    return false;
  }
  const visibleText = getVisibleButtonText(btn);
  if (!visibleText) return false;
  const semantics = classifyTooltipOrGlossarySemantics(btn, el);
  const ariaLabel = btn.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim();
  if (ariaLabel) {
    const sameAsVisible = ariaLabel.toLowerCase() === visibleText.toLowerCase();
    if (semantics === 'glossary') {
      if (sameAsVisible) {
        // Allow explicit glossary terms whose accessible name repeats the term (e.g. "Block Cipher"),
        // while still rejecting unambiguous CRUD/sort actions and clear UI action phrases (e.g. "Filter items").
        if (isClearGlossaryActionPhrase(ariaLabel)) return false;
      } else if (isUiActionButtonLabel(ariaLabel)) {
        // Distinct explicit action aria-label (e.g. aria-label="Sort by Weight" or "Copy term") is rejected,
        // while descriptive glossary labels (e.g. aria-label="Training Data glossary") stay allowed.
        return false;
      }
    } else if (isUiActionButtonLabel(ariaLabel)) {
      return false;
    }
  }
  if (hasStyledButtonChrome(btn, rootStyleCache)) return false;

  if (semantics === 'glossary') {
    if (isClearGlossaryActionPhrase(visibleText)) return false;
  } else if (isUiActionButtonLabel(visibleText)) {
    return false;
  }

  const hasAccompanyingProse =
    nonButtonText.length >= MIN_NON_BUTTON_TEXT_CHARS || /[A-Za-z]{3,}/.test(nonButtonText);
  if (hasAccompanyingProse) {
    return true;
  }

  if (semantics === 'glossary' || semantics === 'tooltip' || hasInlineTypographyBinding(btn, el)) {
    return true;
  }

  // Real-browser / inline-styled flat inline text button (transparent bg, no box border,
  // minimal padding, no embedded icon, not a UI action label, and no distinct action aria-label).
  const hasStyles =
    hasAuthorStylesForElement(btn, rootStyleCache) || hasExplicitInlineButtonAppearance(btn);
  if (!hasStyles) {
    return false;
  }
  if (btn.querySelector('svg, img')) {
    return false;
  }
  if (ariaLabel && ariaLabel.toLowerCase() !== visibleText.toLowerCase()) {
    return false;
  }
  return true;
}

function hasDisallowedHostButtons(
  el: HTMLElement,
  tableCellCache?: Map<Element, boolean>,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  const buttons = collectHostButtons(el);
  if (buttons.length === 0) return false;
  const nonButtonText = extractTextExcludingButtons(el);
  if (isTableCellElement(el, tableCellCache)) {
    return !isInlineGlossaryButtonTableCell(el, buttons, nonButtonText, rootStyleCache);
  }
  if (nonButtonText.length >= MIN_NON_BUTTON_TEXT_CHARS) return false;
  return true;
}

function hasBlockingFormControlDescendant(el: HTMLElement): boolean {
  if (!el.firstElementChild) return false;
  const candidates = el.querySelectorAll(CONTROL_CANDIDATE_SELECTOR);
  for (const ctrl of Array.from(candidates)) {
    if (!isInsideInjectedBlock(ctrl) && isBlockingFormControl(ctrl)) return true;
  }
  return false;
}

export function hasOperableInlineControl(el: HTMLElement): boolean {
  for (const ctrl of Array.from(el.querySelectorAll('label, summary'))) {
    if (!isInsideInjectedBlock(ctrl)) return true;
  }
  const buttons = el.querySelectorAll('button');
  for (const btn of Array.from(buttons)) {
    if (isInsideInjectedBlock(btn)) continue;
    // Text-bearing inline glossary buttons are part of translated prose; only empty icon-only
    // action buttons require keeping the source visible in Chinese mode.
    if (!isBlockingFormControl(btn) && getVisibleButtonText(btn).length === 0) {
      return true;
    }
  }
  return false;
}

function hasTableCellComposedAncestor(
  el: Element,
  cache?: Map<Element, boolean>,
): boolean {
  let cur: Element | null = el;
  const visited: Element[] = [];
  let inCell = false;

  while (cur) {
    const cached = cache?.get(cur);
    if (cached !== undefined) {
      inCell = cached;
      break;
    }
    const tag = cur.tagName.toUpperCase();
    if (tag === 'TD' || tag === 'TH' || isAriaGridCell(cur)) {
      inCell = true;
      visited.push(cur);
      break;
    }
    visited.push(cur);
    cur = getComposedParentElement(cur);
  }

  if (cache) {
    for (const node of visited) {
      cache.set(node, inCell);
    }
  }
  return inCell;
}

function isTableCellElement(
  el: HTMLElement,
  tableCellCache?: Map<Element, boolean>,
): boolean {
  return (
    el.tagName === 'TH' ||
    el.tagName === 'TD' ||
    isAriaGridCell(el) ||
    (el.tagName === 'P' && hasTableCellComposedAncestor(el, tableCellCache))
  );
}

function collectNonCodeText(root: Node): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (
        node.classList.contains('lr-bilingual-block') ||
        isIgnoredTextElement(node) ||
        isHiddenSubtreeElement(node) ||
        tag === 'CODE' ||
        tag === 'KBD' ||
        tag === 'SAMP'
      ) {
        continue;
      }
      out += collectNonCodeText(node);
    } else if (node.nodeType === Node.TEXT_NODE && isTextNodeVisibleInSubtree(root, node)) {
      out += node.textContent ?? '';
    }
  }
  return out;
}

function isPureCodeCell(el: HTMLElement): boolean {
  if (!el.firstElementChild || !el.querySelector('code, kbd, samp')) return false;
  return collectNonCodeText(el).trim().length === 0;
}

function isEligibleReadableElementInternal(
  el: HTMLElement,
  ancestorHiddenCache?: Map<Element, AncestorVisibilityState>,
  excludedCache?: Map<Element, boolean>,
  tableCellCache?: Map<Element, boolean>,
  rootStyleCache?: Map<Node, boolean>,
): boolean {
  if (!el.isConnected) return false;
  if (hasExcludedAncestorInternal(el, excludedCache)) return false;
  if (isElementHiddenInternal(el, ancestorHiddenCache, rootStyleCache)) return false;
  if (hasBlockingFormControlDescendant(el)) return false;
  if (hasDisallowedHostButtons(el, tableCellCache, rootStyleCache)) return false;
  if (el.firstElementChild && el.querySelector(NESTED_CONTAINER_CHILDREN)) return false;
  return true;
}

export function isEligibleReadableElement(el: HTMLElement): boolean {
  return isEligibleReadableElementInternal(el);
}

function isTranslatableHeadingText(text: string): boolean {
  const latinMatches = text.match(/[A-Za-z]/g) ?? [];
  if (latinMatches.length < 3) return false;
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [];
  const letterTotal = latinMatches.length + cjkMatches.length;
  if (letterTotal === 0) return false;
  return latinMatches.length / letterTotal >= 0.5;
}

export function isTranslatableElementText(el: HTMLElement, text: string): boolean {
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

function collectCandidateElementsFast(
  root: ParentNode,
  out: HTMLElement[],
): void {
  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    if (isExcludedElementDirect(child)) continue;
    if (isSlotWithAssignedNodes(child)) continue;
    const tag = child.tagName.toUpperCase();
    if (tag !== 'SLOT' && (CANDIDATE_TAGS.has(tag) || isAriaGridCell(child))) {
      out.push(child as HTMLElement);
    }
    if (child.firstElementChild !== null) {
      collectCandidateElementsFast(child, out);
    }
  }
}

function collectReadableBlocksIn(
  root: ParentNode,
  ancestorHiddenCache?: Map<Element, AncestorVisibilityState>,
  excludedCache?: Map<Element, boolean>,
  tableCellCache?: Map<Element, boolean>,
  textLengthByBlock?: Map<HTMLElement, number>,
  rootStyleCache?: Map<Node, boolean>,
): HTMLElement[] {
  if (!root) return [];
  if (root instanceof Element && hasExcludedAncestorInternal(root, excludedCache)) {
    return [];
  }
  const all: HTMLElement[] = [];
  collectCandidateElementsFast(root, all);
  const rawAccepted: HTMLElement[] = [];

  for (const el of all) {
    if (hasExcludedAncestorInternal(el, excludedCache)) continue;
    if (isElementHiddenInternal(el, ancestorHiddenCache, rootStyleCache)) continue;
    const hasChildEl = el.firstElementChild !== null;
    if (hasChildEl) {
      if (hasBlockingFormControlDescendant(el)) continue;
      if (hasDisallowedHostButtons(el, tableCellCache, rootStyleCache)) continue;
      if (el.querySelector(NESTED_CONTAINER_CHILDREN)) continue;
    }

    if (SHORT_LABEL_TAGS.has(el.tagName)) {
      if (hasChildEl && el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
      const text = extractSourceText(el);
      if (!isTranslatableHeadingText(text)) continue;
      textLengthByBlock?.set(el, text.length);
      rawAccepted.push(el);
      continue;
    }

    if (isTableCellElement(el, tableCellCache)) {
      if (hasChildEl && el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
      if (hasChildEl && isPureCodeCell(el)) continue;
      const text = extractSourceText(el);
      if (!isTranslatableTableCellText(text)) continue;
      textLengthByBlock?.set(el, text.length);
      rawAccepted.push(el);
      continue;
    }

    if (el.tagName === 'DIV') {
      if (hasChildEl && el.querySelector(LEAF_DIV_FORBIDDEN_CHILDREN)) continue;
      const text = extractSourceText(el);
      if (!isTranslatableProseText(text, { minChars: 12, minLatin: 8 })) continue;
      textLengthByBlock?.set(el, text.length);
      rawAccepted.push(el);
      continue;
    }

    // Skip container elements that wrap other block paragraphs to avoid duplicate translations
    if (hasChildEl && el.querySelector('p, blockquote, h1, h2, h3, h4, h5, h6')) continue;
    const text = extractSourceText(el);
    if (!isTranslatableProseText(text, { minChars: 8, minLatin: 6 })) continue;
    textLengthByBlock?.set(el, text.length);
    rawAccepted.push(el);
  }

  // Deduplicate ancestors when a nested candidate (e.g., leaf div in li/td or h2 in summary) was accepted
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

function collectOpenShadowRootsInternal(
  root: ParentNode,
  maxRoots: number,
  maxDepth: number,
  ancestorHiddenCache: Map<Element, AncestorVisibilityState>,
): ShadowRoot[] {
  if (!root || maxRoots <= 0 || maxDepth <= 0) return [];
  if (
    root instanceof Element &&
    (hasExcludedAncestor(root) || isElementHiddenInternal(root, ancestorHiddenCache))
  ) {
    return [];
  }

  const collected: ShadowRoot[] = [];
  const seen = new Set<ShadowRoot>();

  const tryAddShadowRoot = (host: Element, depth: number): boolean => {
    if (collected.length >= maxRoots) return false;
    const sr = host.shadowRoot;
    if (!sr || sr.mode !== 'open' || seen.has(sr)) return false;
    if (hasExcludedAncestor(host) || isElementHiddenInternal(host, ancestorHiddenCache)) {
      return false;
    }
    seen.add(sr);
    collected.push(sr);
    if (depth < maxDepth) {
      visitParent(sr, depth);
    }
    return true;
  };

  const visitParent = (parent: ParentNode, currentDepth: number): void => {
    if (collected.length >= maxRoots) return;
    if (parent instanceof Element && isSlotWithAssignedNodes(parent)) return;

    for (const child of Array.from(parent.children)) {
      if (collected.length >= maxRoots) break;
      const hasOpenShadow = Boolean(child.shadowRoot && child.shadowRoot.mode === 'open');
      if (!hasOpenShadow && child.firstElementChild === null) {
        continue;
      }
      if (isExcludedElementDirect(child)) {
        continue;
      }
      if (hasOpenShadow && currentDepth + 1 <= maxDepth) {
        tryAddShadowRoot(child, currentDepth + 1);
      }
      if (child.firstElementChild !== null) {
        visitParent(child, currentDepth);
      }
    }
  };

  if (root instanceof Element && root !== document.body && root.shadowRoot?.mode === 'open') {
    tryAddShadowRoot(root, 1);
  }
  visitParent(root, 0);
  return collected;
}

/**
 * Discovers eligible open `ShadowRoot`s under `root`, bounded by `maxRoots` and `maxDepth`,
 * skipping extension UI roots, excluded ancestors, hidden hosts, and inactive `<slot>` fallbacks.
 */
export function collectOpenShadowRoots(
  root: ParentNode = document.body,
  maxRoots: number = MAX_OBSERVED_SHADOW_ROOTS,
  maxDepth: number = MAX_SHADOW_DEPTH,
): ShadowRoot[] {
  return collectOpenShadowRootsInternal(
    root,
    maxRoots,
    maxDepth,
    new Map<Element, AncestorVisibilityState>(),
  );
}

function getComposedPathFromRoot(el: HTMLElement): Element[] {
  const path: Element[] = [];
  let cur: Element | null = el;
  while (cur) {
    path.push(cur);
    cur = getComposedParentElement(cur);
  }
  path.reverse();
  return path;
}

function compareComposedOrder(
  a: HTMLElement,
  b: HTMLElement,
  pathCache: Map<HTMLElement, Element[]>,
): number {
  if (a === b) return 0;
  let pathA = pathCache.get(a);
  if (!pathA) {
    pathA = getComposedPathFromRoot(a);
    pathCache.set(a, pathA);
  }
  let pathB = pathCache.get(b);
  if (!pathB) {
    pathB = getComposedPathFromRoot(b);
    pathCache.set(b, pathB);
  }

  const minLen = Math.min(pathA.length, pathB.length);
  let divergeIdx = 0;
  while (divergeIdx < minLen && pathA[divergeIdx] === pathB[divergeIdx]) {
    divergeIdx += 1;
  }
  if (divergeIdx === minLen) {
    return pathA.length - pathB.length;
  }

  const nodeA = pathA[divergeIdx];
  const nodeB = pathB[divergeIdx];
  if (nodeA.getRootNode() === nodeB.getRootNode()) {
    const pos = nodeA.compareDocumentPosition(nodeB);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  }

  const lca = divergeIdx > 0 ? pathA[divergeIdx - 1] : null;
  if (lca && lca.tagName.toUpperCase() === 'SLOT') {
    const slot = lca as HTMLSlotElement;
    if (typeof slot.assignedNodes === 'function') {
      const assigned = slot.assignedNodes({ flatten: true });
      const idxA = assigned.indexOf(nodeA);
      const idxB = assigned.indexOf(nodeB);
      if (idxA !== -1 && idxB !== -1) {
        return idxA - idxB;
      }
    }
  }
  if (lca && lca.shadowRoot) {
    if (nodeA.getRootNode() === lca.shadowRoot) return -1;
    if (nodeB.getRootNode() === lca.shadowRoot) return 1;
  }
  return 0;
}

function findTopLevelMainElements(
  root: ParentNode,
  ancestorHiddenCache?: Map<Element, AncestorVisibilityState>,
): HTMLElement[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>('main, [role="main"]'));
  return candidates.filter((el) => {
    if (hasExcludedAncestor(el)) return false;
    if (isElementHiddenInternal(el, ancestorHiddenCache)) return false;
    const parent = getComposedParentElement(el);
    const ancestorMain = parent ? closestComposed(parent, 'main, [role="main"]') : null;
    return !ancestorMain || !isComposedDescendant(root as Element, ancestorMain);
  });
}

function findTopLevelWrapperUnderBody(
  el: HTMLElement,
  bodyEl: Element,
  mainEl: HTMLElement,
): HTMLElement {
  let cur: Element = el;
  while (true) {
    const parent = getComposedParentElement(cur);
    if (!parent || parent === bodyEl || isComposedDescendant(parent, mainEl)) {
      break;
    }
    cur = parent;
  }
  return cur as HTMLElement;
}

/**
 * Discovers readable translatable blocks under `root` and its eligible open `ShadowRoot`s,
 * enforcing single render ownership, deduplication, and dominant `<main>` scoping when appropriate.
 */
export function collectReadableBlocks(root: ParentNode = document.body): HTMLElement[] {
  if (!root) return [];
  const ancestorHiddenCache = new Map<Element, AncestorVisibilityState>();
  const excludedCache = new Map<Element, boolean>();
  const tableCellCache = new Map<Element, boolean>();
  const textLengthByBlock = new Map<HTMLElement, number>();
  const rootStyleCache = new Map<Node, boolean>();
  const shadowRoots = collectOpenShadowRootsInternal(
    root,
    MAX_OBSERVED_SHADOW_ROOTS,
    MAX_SHADOW_DEPTH,
    ancestorHiddenCache,
  );

  const dedupedSet = new Set<HTMLElement>();
  const allBlocks: HTMLElement[] = [];
  const pushUnique = (blocks: HTMLElement[]) => {
    for (const el of blocks) {
      if (!dedupedSet.has(el)) {
        dedupedSet.add(el);
        allBlocks.push(el);
      }
    }
  };

  pushUnique(
    collectReadableBlocksIn(
      root,
      ancestorHiddenCache,
      excludedCache,
      tableCellCache,
      textLengthByBlock,
      rootStyleCache,
    ),
  );
  for (const sr of shadowRoots) {
    pushUnique(
      collectReadableBlocksIn(
        sr,
        ancestorHiddenCache,
        excludedCache,
        tableCellCache,
        textLengthByBlock,
        rootStyleCache,
      ),
    );
  }

  if (shadowRoots.length > 0 && allBlocks.length > 1) {
    const pathCache = new Map<HTMLElement, Element[]>();
    allBlocks.sort((a, b) => compareComposedOrder(a, b, pathCache));
  }

  if (allBlocks.length === 0) return allBlocks;

  const isBodyRoot =
    root === document.body || (root instanceof Element && root.tagName.toUpperCase() === 'BODY');
  if (!isBodyRoot) return allBlocks;

  const mains = findTopLevelMainElements(root, ancestorHiddenCache);
  if (mains.length !== 1) return allBlocks;

  const mainEl = mains[0];
  const mainBlocks = allBlocks.filter((el) => isComposedDescendant(mainEl, el));
  if (mainBlocks.length < 2) return allBlocks;

  const getCachedLen = (el: HTMLElement) => textLengthByBlock.get(el) ?? extractSourceText(el).length;
  const allChars = allBlocks.reduce((sum, el) => sum + getCachedLen(el), 0);
  const mainChars = mainBlocks.reduce((sum, el) => sum + getCachedLen(el), 0);
  if (allChars === 0 || mainChars / allChars < 0.5) {
    return allBlocks;
  }

  const keptSet = new Set<HTMLElement>(mainBlocks);
  const genericGroups = new Map<HTMLElement, HTMLElement[]>();
  const bodyEl = root as Element;

  for (const el of allBlocks) {
    if (keptSet.has(el)) continue;
    const semanticContainer = closestComposed(el, SEMANTIC_CONTENT_CONTAINERS);
    if (semanticContainer && !isComposedDescendant(semanticContainer, mainEl)) {
      keptSet.add(el);
      continue;
    }
    const wrapper = findTopLevelWrapperUnderBody(el, bodyEl, mainEl);
    const list = genericGroups.get(wrapper) ?? [];
    list.push(el);
    genericGroups.set(wrapper, list);
  }

  for (const group of genericGroups.values()) {
    const groupChars = group.reduce((sum, el) => sum + getCachedLen(el), 0);
    if (group.length >= 2 || groupChars >= 60) {
      for (const el of group) {
        keptSet.add(el);
      }
    }
  }

  return allBlocks.filter((el) => keptSet.has(el));
}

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

const KNOWN_ACCEPTANCE_TIERS: ReadonlySet<string> = new Set<AcceptanceTier>([
  'accepted',
  'legacy_revalidated_ok',
  'legacy_flagged',
  'provisional',
  'failed',
]);

function isKnownAcceptanceTier(value: string): value is AcceptanceTier {
  return KNOWN_ACCEPTANCE_TIERS.has(value);
}

function canRenderedBlockSeedContext(renderedBlock: HTMLElement): boolean {
  if (renderedBlock.dataset.lrProvisional === 'true') {
    return false;
  }
  const tier = renderedBlock.dataset.lrAcceptanceTier;
  if (tier !== undefined) {
    return isKnownAcceptanceTier(tier) && getAcceptancePermissions(tier).canSeedContext;
  }
  return true;
}

/**
 * Builds bounded preceding DOM context (`[Heading]`, `[Prev]`, `[Prev ZH]`, glossary terms)
 * for a batch without crossing major H1/H2 section boundaries.
 */
export function buildPrecedingDomContext(
  batch: HTMLElement[],
  orderedBlocks: HTMLElement[],
  batchTexts: string[],
  renderedBlocks: ReadonlyMap<HTMLElement, HTMLElement>,
  pageGlossary: ReadonlyMap<string, TermPair>,
  renderedSourceTextByElement?: ReadonlyMap<HTMLElement, string>,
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
    const ancestorHiddenCache = new Map<Element, AncestorVisibilityState>();
    const firstEl = orderedBlocks[firstIdx];
    const firstHeadingLevel = getHeadingLevel(firstEl);
    const startsNewMajorSection = firstHeadingLevel !== null && firstHeadingLevel <= 2;

    let minLevel = firstHeadingLevel ?? 7;
    for (let i = firstIdx - 1; i >= 0 && headingLines.length < 2; i--) {
      const el = orderedBlocks[i];
      if (
        !el.isConnected ||
        batchSet.has(el) ||
        !isEligibleReadableElementInternal(el, ancestorHiddenCache)
      ) {
        continue;
      }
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
        if (
          !el.isConnected ||
          batchSet.has(el) ||
          !isEligibleReadableElementInternal(el, ancestorHiddenCache)
        ) {
          continue;
        }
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

    if (immediatePrevEl && isEligibleReadableElementInternal(immediatePrevEl, ancestorHiddenCache)) {
      const renderedBlock = renderedBlocks.get(immediatePrevEl);
      if (
        renderedBlock &&
        renderedBlock.isConnected &&
        renderedBlock.dataset.lrLoading === 'false' &&
        renderedBlock.dataset.lrStreaming !== 'true' &&
        renderedBlock.dataset.lrError !== 'true' &&
        renderedBlock.dataset.lrStale !== 'true' &&
        canRenderedBlockSeedContext(renderedBlock)
      ) {
        const renderedSourceText = renderedSourceTextByElement?.get(immediatePrevEl);
        const isSourceFresh =
          renderedSourceTextByElement === undefined ||
          (renderedSourceText !== undefined &&
            renderedSourceText === extractFormattedSourceText(immediatePrevEl));
        if (isSourceFresh) {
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

/**
 * Deterministically infers the active article's domain from document title and leading blocks.
 */
export function resolveBatchArticleDomain(
  orderedBlocks: readonly HTMLElement[],
  fallbackTexts?: readonly string[],
): GlossaryDomain {
  const title = typeof document !== 'undefined' ? document.title || '' : '';
  const sample =
    orderedBlocks.length > 0
      ? orderedBlocks
          .slice(0, 4)
          .map((el) => extractFormattedSourceText(el))
          .join('\n')
      : (fallbackTexts ?? []).slice(0, 4).join('\n');
  return detectArticleDomain(title, sample);
}
