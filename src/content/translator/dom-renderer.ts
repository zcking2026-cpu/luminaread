import type { PageTranslationMode } from '../../shared/types/messages';
import type { TranslationQualityStatus } from '../../shared/types/quality';
import type {
  BilingualStyle,
  PreferredPageTranslationMode,
  TranslationStyle,
} from '../../shared/types/settings';
import { parseSafeInlineMarkup } from '../../shared/utils/inline-markup';
import {
  EMBEDDED_MEDIA_SELECTOR,
  getComposedParentElement,
  getNestingPlacement,
  hasEmbeddedMedia,
  hasOperableInlineControl,
  isOwnedHiddenNested,
  isOwnedHiddenSource,
  isOwnedShadowStyle,
  markOwnedHiddenNested,
  markOwnedHiddenSource,
  markOwnedShadowStyle,
  unmarkOwnedHiddenNested,
  unmarkOwnedHiddenSource,
  unmarkOwnedShadowStyle,
} from './dom-eligibility';
import type { RenderTranslationState } from './types';

export const QUALITY_STATUS_LABELS: Readonly<Record<TranslationQualityStatus, string>> = {
  completeness_passed: '完整通过',
  structure_passed: '结构通过',
  facts_passed: '事实核验',
  terminology_passed: '术语一致',
  semantic_unverified: '历史缓存·未语义核验',
  potential_ambiguity: '潜在歧义',
  failed: '翻译失败',
  user_revised: '人工修订',
};

const RULE_PASS_STATUSES = new Set<TranslationQualityStatus>([
  'completeness_passed',
  'structure_passed',
  'facts_passed',
  'terminology_passed',
]);

const VALID_TRANSLATION_STYLES = new Set<TranslationStyle>(['standard', 'professional', 'concise']);

type RenderTranslationStateWithProvenance = RenderTranslationState & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
};

function resolveQualityStatus(
  state: RenderTranslationState,
): TranslationQualityStatus | undefined {
  if (state.loading || state.streaming) return undefined;
  if (state.qualityStatus) return state.qualityStatus;
  if (state.isError || state.acceptanceTier === 'failed') return 'failed';
  if (
    state.provisional ||
    state.acceptanceTier === 'provisional' ||
    state.acceptanceTier === 'legacy_flagged'
  ) {
    return 'potential_ambiguity';
  }
  if (state.acceptanceTier === 'legacy_revalidated_ok') {
    return 'semantic_unverified';
  }
  return 'completeness_passed';
}

function isValidNonZeroCssValue(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return !/^0+(?:\.0+)?(?:[a-z%]+)?$/i.test(trimmed);
}

interface CapturedSourceTypography {
  fontSize?: string;
  lineHeight?: string;
  fontWeight?: string;
}

interface ScrollAnchorSnapshot {
  scrollContainer: HTMLElement | null;
  anchorEl: HTMLElement;
  targetOffset: number;
}

function captureSourceTypography(sourceEl: HTMLElement): CapturedSourceTypography {
  const cs = window.getComputedStyle(sourceEl);
  const out: CapturedSourceTypography = {};
  if (isValidNonZeroCssValue(cs.fontSize)) {
    out.fontSize = cs.fontSize;
  }
  if (isValidNonZeroCssValue(cs.lineHeight)) {
    out.lineHeight = cs.lineHeight;
  }
  const fontWeight = cs.fontWeight?.trim();
  if (fontWeight) {
    out.fontWeight = fontWeight;
  }
  return out;
}

function resolveEffectiveModeForBlock(
  sourceEl: HTMLElement,
  block: HTMLElement,
  mode: PageTranslationMode,
): PreferredPageTranslationMode {
  const isLoading = block.dataset.lrLoading === 'true';
  const isStreaming = block.dataset.lrStreaming === 'true';
  const isError = block.dataset.lrError === 'true';
  const isProvisional =
    block.dataset.lrProvisional === 'true' ||
    block.dataset.lrAcceptanceTier === 'provisional';
  const isBlockedTier =
    block.dataset.lrAcceptanceTier === 'failed' ||
    block.dataset.lrAcceptanceTier === 'legacy_flagged';
  const isNested = block.parentElement === sourceEl;
  return mode === 'annotated'
    ? 'annotated'
    : mode === 'chinese' &&
        !isLoading &&
        !isStreaming &&
        !isError &&
        !isProvisional &&
        !isBlockedTier &&
        !(hasEmbeddedMedia(sourceEl) && !isNested) &&
        !hasOperableInlineControl(sourceEl)
      ? 'chinese'
      : 'bilingual';
}

function getWindowScrollY(): number {
  if (typeof window === 'undefined') return 0;
  if (typeof window.scrollY === 'number' && Number.isFinite(window.scrollY)) {
    return window.scrollY;
  }
  if (typeof document !== 'undefined') {
    return document.documentElement?.scrollTop || document.body?.scrollTop || 0;
  }
  return 0;
}

function findScrollContainer(
  el: HTMLElement,
  cache: Map<Element, HTMLElement | null>,
): HTMLElement | null {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null;
  }
  const visited: Element[] = [];
  let cur: Element | null = getComposedParentElement(el);
  let found: HTMLElement | null = null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cache.has(cur)) {
      found = cache.get(cur) ?? null;
      break;
    }
    visited.push(cur);
    if (cur instanceof HTMLElement) {
      const oy = window.getComputedStyle(cur).overflowY?.trim().toLowerCase() ?? '';
      if (
        (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        cur.scrollHeight > cur.clientHeight + 1
      ) {
        found = cur;
        break;
      }
    }
    cur = getComposedParentElement(cur);
  }
  for (const node of visited) {
    cache.set(node, found);
  }
  return found;
}

function scrollInstant(container: HTMLElement | null, nextTop: number): void {
  const clampedTop = Math.max(0, nextTop);
  if (container) {
    if (typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({ top: clampedTop, behavior: 'instant' as ScrollBehavior });
        return;
      } catch {
        // Fall through to direct scrollTop assignment
      }
    }
    container.scrollTop = clampedTop;
    return;
  }
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    try {
      window.scrollTo({ top: clampedTop, behavior: 'instant' as ScrollBehavior });
    } catch {
      // Ignore environments (e.g. jsdom) where window.scrollTo is unimplemented
    }
  }
}

function clearTypographyVars(el: HTMLElement): void {
  if (el.style.getPropertyValue('--lr-source-font-size')) {
    el.style.removeProperty('--lr-source-font-size');
  }
  if (el.style.getPropertyValue('--lr-source-line-height')) {
    el.style.removeProperty('--lr-source-line-height');
  }
  if (el.style.getPropertyValue('--lr-source-font-weight')) {
    el.style.removeProperty('--lr-source-font-weight');
  }
}

function applySourceTypographyVar(
  block: HTMLElement,
  sourceEl: HTMLElement,
  isNested: boolean,
  prop: string,
  value: string,
): void {
  block.style.setProperty(prop, value);
  if (isNested) {
    sourceEl.style.setProperty(prop, value);
  }
}

/**
 * Restores nested Chinese-mode attributes and preserved-media markers on a source element.
 */
export function clearHiddenNested(el: HTMLElement): void {
  if (isOwnedHiddenNested(el)) {
    unmarkOwnedHiddenNested(el);
    delete el.dataset.lrHiddenNested;
  }
  for (const child of Array.from(el.children)) {
    if (child instanceof HTMLElement && child.dataset.lrPreserveMedia === 'true') {
      delete child.dataset.lrPreserveMedia;
    }
  }
  clearTypographyVars(el);
}

/**
 * Renders inline bold (`**...**`) and highlight (`[[hl]]...[[/hl]]`) markup into `container`
 * strictly using DOM TextNode and element creation (never `.innerHTML`).
 */
export function renderInlineHighlightedText(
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

export const SHADOW_BLOCK_CSS = `
.lr-bilingual-block {
  position: relative;
  display: block;
  margin: 0.35em 0 0.85em 0;
  padding: 0.25em 0.65em;
  font-size: 0.94em;
  line-height: 1.65;
  color: inherit;
  opacity: 0.84;
  border-left: 2px solid rgba(125, 166, 146, 0.55);
  background: transparent;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  white-space: pre-line;
  overflow-wrap: break-word;
  box-sizing: border-box;
  max-width: 100%;
  user-select: text;
}
.lr-bilingual-block[data-lr-nested-card="true"]:not([data-lr-mode="chinese"]) {
  margin: 0.75em 0 0 0;
  padding: 0.65em 0 0 0.75em;
  font-size: 0.96em;
  grid-column: 1 / -1;
  border-top: 1px solid rgba(148, 163, 184, 0.24);
  border-left: 2px solid rgba(125, 166, 146, 0.68);
}
.lr-bilingual-block[data-lr-mode="bilingual"] {
  opacity: 0.84;
  border-left: 2px solid rgba(125, 166, 146, 0.55);
}
.lr-bilingual-block:not([data-lr-mode="chinese"])[data-lr-style="bordered"] {
  background: rgba(125, 166, 146, 0.08);
  border-left: 2.5px solid rgba(125, 166, 146, 0.68);
  border-radius: 0 6px 6px 0;
  padding: 0.4em 0.75em;
}
.lr-bilingual-block[data-lr-mode="chinese"] {
  opacity: 1;
  border-left: none;
  border-radius: 0;
  background: transparent;
  padding: 0;
  margin: 0 0 0.85em 0;
  font-size: var(--lr-source-font-size, inherit);
  font-weight: var(--lr-source-font-weight, inherit);
  line-height: var(--lr-source-line-height, 1.65);
}
.lr-bilingual-block strong {
  font-weight: 600;
  color: inherit;
}
.lr-bilingual-block mark.lr-key-highlight {
  background: rgba(234, 179, 8, 0.22);
  color: inherit;
  border-bottom: 1.5px solid rgba(217, 155, 38, 0.55);
  padding: 0.04em 0.22em;
  border-radius: 3px;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
.lr-bilingual-block[data-lr-highlights="off"] mark.lr-key-highlight {
  background: transparent;
  border-bottom: none;
  padding: 0;
  border-radius: 0;
}
.lr-bilingual-block[data-lr-loading="true"] {
  opacity: 0.65;
  font-style: italic;
}
.lr-bilingual-block[data-lr-streaming="true"] {
  opacity: 0.9;
}
.lr-bilingual-block[data-lr-error="true"],
.lr-bilingual-block:not([data-lr-mode="chinese"])[data-lr-style="bordered"][data-lr-error="true"] {
  color: #d96b57;
  opacity: 0.95;
  border-left-color: rgba(217, 107, 87, 0.55);
}
.lr-block-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: 8px;
}
.lr-block-retry-btn {
  font: inherit;
  font-size: 0.85em;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.lr-quality-badge {
  font-size: 0.8em;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(234, 179, 8, 0.16);
}
.lr-bilingual-block[data-lr-mode="annotated"],
.lr-annotated-block {
  opacity: 0.92;
  margin: 0.25em 0 0.7em 0;
  padding: 0.3em 0.7em;
  font-size: 0.9em;
  line-height: 1.6;
  border-left: 3px solid rgba(16, 124, 102, 0.65);
  background: rgba(16, 124, 102, 0.055);
  border-radius: 0 6px 6px 0;
}
.lr-pair-active {
  background-color: rgba(125, 166, 146, 0.12) !important;
  outline: 1px solid rgba(125, 166, 146, 0.32);
  border-radius: 4px;
  transition: background-color 140ms ease, outline-color 140ms ease;
}
.lr-bilingual-block:hover,
[data-lr-hidden-nested="true"]:hover > .lr-bilingual-block,
.lr-bilingual-block.lr-pair-active,
.lr-bilingual-block:focus-within,
.lr-bilingual-block[data-lr-peeking-source="true"] {
  z-index: 40;
}
.lr-block-controls {
  position: absolute;
  left: 0;
  top: 100%;
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 2px 0 0 0;
  padding: 3px 6px;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(15, 23, 42, 0.94);
  color: #f1f5f9;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  font-style: normal;
  line-height: 1.3;
  letter-spacing: normal;
  user-select: none;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(-2px);
  transition: opacity 120ms ease, transform 120ms ease, visibility 0s linear 120ms;
}
.lr-block-controls::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -8px;
  height: 8px;
}
.lr-bilingual-block:hover > .lr-block-controls,
[data-lr-hidden-nested="true"]:hover > .lr-bilingual-block > .lr-block-controls,
.lr-bilingual-block.lr-pair-active > .lr-block-controls {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.28);
  transform: translateY(0);
  transition: opacity 150ms ease 160ms, transform 150ms ease 160ms, visibility 0s linear 160ms;
}
.lr-block-controls:focus-within,
.lr-bilingual-block:focus-within > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block:focus-within > .lr-block-controls,
.lr-bilingual-block[data-lr-peeking-source="true"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-peeking-source="true"] > .lr-block-controls {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.28);
  transform: translateY(0);
  transition: opacity 120ms ease 0ms, transform 120ms ease 0ms, visibility 0s linear 0ms;
}
.lr-bilingual-block[data-lr-error="true"] > .lr-block-controls,
.lr-bilingual-block[data-lr-quality-status="failed"] > .lr-block-controls,
.lr-bilingual-block[data-lr-quality-status="potential_ambiguity"] > .lr-block-controls,
.lr-bilingual-block[data-lr-provisional="true"] > .lr-block-controls,
.lr-bilingual-block[data-lr-acceptance-tier="legacy_flagged"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-error="true"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-quality-status="failed"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-quality-status="potential_ambiguity"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-provisional="true"] > .lr-block-controls,
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-acceptance-tier="legacy_flagged"] > .lr-block-controls {
  position: static;
  margin: 0 0 0 6px;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: inherit;
  box-shadow: none;
  vertical-align: middle;
  opacity: 0.92;
  visibility: visible;
  pointer-events: auto;
  transform: none;
  transition: opacity 140ms ease;
}
.lr-bilingual-block[data-lr-error="true"] > .lr-block-controls::before,
.lr-bilingual-block[data-lr-quality-status="failed"] > .lr-block-controls::before,
.lr-bilingual-block[data-lr-quality-status="potential_ambiguity"] > .lr-block-controls::before,
.lr-bilingual-block[data-lr-provisional="true"] > .lr-block-controls::before,
.lr-bilingual-block[data-lr-acceptance-tier="legacy_flagged"] > .lr-block-controls::before {
  display: none;
}
.lr-quality-dot {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  line-height: 1.3;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.18);
  color: inherit;
}
.lr-quality-dot::before {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #64748b;
}
.lr-quality-dot::after {
  content: attr(data-lr-label);
}
.lr-quality-dot[data-lr-quality-status="completeness_passed"]::before {
  background: #16a34a;
}
.lr-quality-dot[data-lr-quality-status="structure_passed"]::before {
  background: #0d9488;
}
.lr-quality-dot[data-lr-quality-status="facts_passed"]::before {
  background: #059669;
}
.lr-quality-dot[data-lr-quality-status="terminology_passed"]::before {
  background: #0284c7;
}
.lr-quality-dot[data-lr-quality-status="semantic_unverified"]::before {
  background: #64748b;
}
.lr-quality-dot[data-lr-quality-status="potential_ambiguity"]::before {
  background: #d97706;
}
.lr-quality-dot[data-lr-quality-status="failed"]::before {
  background: #dc2626;
}
.lr-quality-dot[data-lr-quality-status="user_revised"] {
  background: rgba(99, 102, 241, 0.14);
}
.lr-quality-dot[data-lr-quality-status="user_revised"]::before {
  background: #4f46e5;
}
.lr-semantic-unverified-dot {
  display: inline-flex;
  align-items: center;
  font-size: 10.5px;
  line-height: 1.3;
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px dashed rgba(148, 163, 184, 0.45);
  color: inherit;
  opacity: 0.78;
}
.lr-semantic-unverified-dot::after {
  content: attr(data-lr-label);
}
.lr-peek-source-btn,
.lr-block-action-btn {
  display: inline-flex;
  align-items: center;
  font: inherit;
  font-size: 11px;
  line-height: 1.3;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid rgba(148, 163, 184, 0.36);
  background: rgba(255, 255, 255, 0.04);
  color: inherit;
  cursor: pointer;
  visibility: visible;
}
.lr-peek-source-btn::after,
.lr-block-action-btn::after {
  content: attr(data-lr-label);
}
.lr-peek-source-btn:hover,
.lr-block-action-btn:hover {
  background: rgba(125, 166, 146, 0.24);
  border-color: rgba(125, 166, 146, 0.8);
}
.lr-peek-source-btn:focus-visible,
.lr-block-action-btn:focus-visible {
  outline: 2px solid #38bdf8;
  outline-offset: 1px;
}
.lr-peek-source-btn[aria-pressed="true"] {
  background: rgba(16, 124, 102, 0.32);
  border-color: rgba(45, 212, 191, 0.75);
}
[data-lr-peeking-source="true"]:not(.lr-bilingual-block) {
  background-color: rgba(234, 179, 8, 0.09);
  border-radius: 4px;
}
@keyframes lr-citation-pulse {
  0% { background-color: rgba(234, 179, 8, 0.36); }
  100% { background-color: transparent; }
}
.lr-citation-flash {
  animation: lr-citation-pulse 1.8s ease-out 1;
  border-radius: 4px;
}
[data-lr-hidden-source="true"] {
  display: none !important;
}
[data-lr-hidden-nested="true"] {
  font-size: 0 !important;
  line-height: 0 !important;
}
[data-lr-hidden-nested="true"] > :not(.lr-bilingual-block):not(img):not(picture):not(video):not(audio):not(figure):not(iframe):not(canvas):not([data-lr-preserve-media="true"]) {
  display: none !important;
}
[data-lr-hidden-nested="true"] > .lr-bilingual-block[data-lr-mode="chinese"] {
  display: inline;
  font-size: var(--lr-source-font-size, 1rem);
  font-weight: var(--lr-source-font-weight, inherit);
  line-height: var(--lr-source-line-height, 1.65);
  margin: 0;
  padding: 0;
  border: none;
}
td[data-lr-hidden-nested="true"]:not(:has(> img, > picture, > video, > audio, > figure, > iframe, > canvas, > [data-lr-preserve-media="true"])) > .lr-bilingual-block[data-lr-mode="chinese"],
th[data-lr-hidden-nested="true"]:not(:has(> img, > picture, > video, > audio, > figure, > iframe, > canvas, > [data-lr-preserve-media="true"])) > .lr-bilingual-block[data-lr-mode="chinese"],
[role="gridcell"][data-lr-hidden-nested="true"]:not(:has(> img, > picture, > video, > audio, > figure, > iframe, > canvas, > [data-lr-preserve-media="true"])) > .lr-bilingual-block[data-lr-mode="chinese"],
[role="rowheader"][data-lr-hidden-nested="true"]:not(:has(> img, > picture, > video, > audio, > figure, > iframe, > canvas, > [data-lr-preserve-media="true"])) > .lr-bilingual-block[data-lr-mode="chinese"],
[role="columnheader"][data-lr-hidden-nested="true"]:not(:has(> img, > picture, > video, > audio, > figure, > iframe, > canvas, > [data-lr-preserve-media="true"])) > .lr-bilingual-block[data-lr-mode="chinese"] {
  display: block;
}
`.trim();

export interface DomRendererOptions {
  style: BilingualStyle;
  highlightKeyPoints: boolean;
  requireTrustedRetryEvents?: boolean;
  onFinalizedRender?: (text: string) => void;
  onRenderedTranslation?: (
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationStateWithProvenance,
  ) => void;
  onProvenanceUpdated?: (
    sourceEl: HTMLElement,
    effectiveStyle?: TranslationStyle,
    providerFingerprint?: string,
  ) => void;
  onRequestBlockRevision?: (sourceEl: HTMLElement) => void;
  onRequestBlockErrorReport?: (sourceEl: HTMLElement) => void;
  onBlockRemoved?: (sourceEl: HTMLElement) => void;
  runWithOwnDomMutation?: <T>(fn: () => T) => T;
}

interface HoverPairBinding {
  block: HTMLElement;
  onEnter: () => void;
  onLeave: (ev: PointerEvent) => void;
  hadClassAttrBeforePair: boolean;
}

/**
 * Manages injected `.lr-bilingual-block` DOM nodes, style/highlight datasets,
 * annotated/bilingual/Chinese display modes, quality status controls, hover pairing,
 * Chinese-only temporary original peek, and full DOM cleanup.
 */
export class DomRenderer {
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private readonly ownedShadowStyles = new Map<ShadowRoot, HTMLStyleElement>();
  private readonly sourceShadowRoot = new Map<HTMLElement, ShadowRoot>();
  private readonly hoverBindings = new Map<HTMLElement, HoverPairBinding>();
  private readonly peekingSources = new Set<HTMLElement>();
  private readonly ownedPeekingSources = new WeakSet<HTMLElement>();
  private style: BilingualStyle;
  private highlightKeyPoints: boolean;
  private readonly requireTrustedRetryEvents: boolean;
  private readonly onFinalizedRender?: (text: string) => void;
  private readonly onRenderedTranslation?: (
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationStateWithProvenance,
  ) => void;
  private readonly onProvenanceUpdated?: (
    sourceEl: HTMLElement,
    effectiveStyle?: TranslationStyle,
    providerFingerprint?: string,
  ) => void;
  private readonly onRequestBlockRevision?: (sourceEl: HTMLElement) => void;
  private readonly onRequestBlockErrorReport?: (sourceEl: HTMLElement) => void;
  private readonly onBlockRemoved?: (sourceEl: HTMLElement) => void;
  private readonly runWithOwnDomMutation?: <T>(fn: () => T) => T;

  constructor(options: DomRendererOptions) {
    this.style = options.style;
    this.highlightKeyPoints = options.highlightKeyPoints;
    this.requireTrustedRetryEvents = options.requireTrustedRetryEvents ?? true;
    this.onFinalizedRender = options.onFinalizedRender;
    this.onRenderedTranslation = options.onRenderedTranslation;
    this.onProvenanceUpdated = options.onProvenanceUpdated;
    this.onRequestBlockRevision = options.onRequestBlockRevision;
    this.onRequestBlockErrorReport = options.onRequestBlockErrorReport;
    this.onBlockRemoved = options.onBlockRemoved;
    this.runWithOwnDomMutation = options.runWithOwnDomMutation;
  }

  private withOwnDomMutation<T>(fn: () => T): T {
    return this.runWithOwnDomMutation ? this.runWithOwnDomMutation(fn) : fn();
  }

  getBlock(sourceEl: HTMLElement): HTMLElement | undefined {
    return this.injectedBySource.get(sourceEl);
  }

  hasBlock(sourceEl: HTMLElement): boolean {
    return this.injectedBySource.has(sourceEl);
  }

  getRenderedBlocks(): ReadonlyMap<HTMLElement, HTMLElement> {
    return this.injectedBySource;
  }

  getEntries(): Array<[HTMLElement, HTMLElement]> {
    return Array.from(this.injectedBySource.entries());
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

  private setHiddenSource(el: HTMLElement): void {
    markOwnedHiddenSource(el);
    el.dataset.lrHiddenSource = 'true';
  }

  private clearHiddenSource(el: HTMLElement): void {
    if (isOwnedHiddenSource(el)) {
      unmarkOwnedHiddenSource(el);
      delete el.dataset.lrHiddenSource;
    }
  }

  private isOwnHiddenState(el: HTMLElement): boolean {
    return (
      (isOwnedHiddenSource(el) && el.dataset.lrHiddenSource === 'true') ||
      (isOwnedHiddenNested(el) && el.dataset.lrHiddenNested === 'true')
    );
  }

  private applyHiddenNestedState(sourceEl: HTMLElement): void {
    this.clearHiddenSource(sourceEl);
    markOwnedHiddenNested(sourceEl);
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
  }

  private clearPeekState(sourceEl: HTMLElement, block?: HTMLElement): void {
    this.peekingSources.delete(sourceEl);
    if (this.ownedPeekingSources.has(sourceEl)) {
      this.ownedPeekingSources.delete(sourceEl);
      delete sourceEl.dataset.lrPeekingSource;
    }
    if (block) {
      delete block.dataset.lrPeekingSource;
      const peekBtn = block.querySelector<HTMLElement>('.lr-peek-source-btn');
      if (peekBtn) {
        peekBtn.setAttribute('aria-pressed', 'false');
        peekBtn.title = '临时查看原文';
        peekBtn.setAttribute('aria-label', '临时查看原文');
        peekBtn.dataset.lrLabel = '原文';
      }
    }
  }

  private togglePeekSource(sourceEl: HTMLElement, block: HTMLElement): void {
    if (block.dataset.lrMode !== 'chinese') return;
    this.withOwnDomMutation(() => {
      const isNested = block.parentElement === sourceEl;
      const isCurrentlyPeeking = this.peekingSources.has(sourceEl);
      const peekBtn = block.querySelector<HTMLElement>('.lr-peek-source-btn');

      if (isCurrentlyPeeking) {
        this.peekingSources.delete(sourceEl);
        this.ownedPeekingSources.delete(sourceEl);
        delete sourceEl.dataset.lrPeekingSource;
        delete block.dataset.lrPeekingSource;
        if (isNested) {
          this.applyHiddenNestedState(sourceEl);
        } else {
          clearHiddenNested(sourceEl);
          this.setHiddenSource(sourceEl);
        }
        if (peekBtn) {
          peekBtn.setAttribute('aria-pressed', 'false');
          peekBtn.title = '临时查看原文';
          peekBtn.setAttribute('aria-label', '临时查看原文');
          peekBtn.dataset.lrLabel = '原文';
        }
        return;
      }

      this.peekingSources.add(sourceEl);
      this.ownedPeekingSources.add(sourceEl);
      sourceEl.dataset.lrPeekingSource = 'true';
      block.dataset.lrPeekingSource = 'true';
      this.clearHiddenSource(sourceEl);
      if (isNested && isOwnedHiddenNested(sourceEl)) {
        unmarkOwnedHiddenNested(sourceEl);
        delete sourceEl.dataset.lrHiddenNested;
      }
      if (peekBtn) {
        peekBtn.setAttribute('aria-pressed', 'true');
        peekBtn.title = '隐藏原文';
        peekBtn.setAttribute('aria-label', '隐藏原文');
        peekBtn.dataset.lrLabel = '收起原文';
      }
    });
  }

  private syncPeekButton(
    sourceEl: HTMLElement,
    block: HTMLElement,
    effectiveMode: PreferredPageTranslationMode,
  ): void {
    const controls = block.querySelector<HTMLElement>('.lr-block-controls');
    if (!controls) return;
    const existing = controls.querySelector<HTMLElement>('.lr-peek-source-btn');
    if (effectiveMode !== 'chinese') {
      existing?.remove();
      return;
    }
    const isPeeking = this.peekingSources.has(sourceEl);
    if (existing) {
      existing.setAttribute('aria-pressed', isPeeking ? 'true' : 'false');
      existing.title = isPeeking ? '隐藏原文' : '临时查看原文';
      existing.setAttribute('aria-label', existing.title);
      existing.dataset.lrLabel = isPeeking ? '收起原文' : '原文';
      return;
    }
    const btn = document.createElement('span');
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.className = 'lr-peek-source-btn';
    btn.dataset.lrAction = 'peek-source';
    btn.dataset.lrLabel = isPeeking ? '收起原文' : '原文';
    btn.title = isPeeking ? '隐藏原文' : '临时查看原文';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', isPeeking ? 'true' : 'false');
    const activate = (ev: Event): void => {
      if (this.requireTrustedRetryEvents && !ev.isTrusted) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      this.togglePeekSource(sourceEl, block);
    };
    btn.addEventListener('click', activate);
    btn.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        activate(ev);
      }
    });
    const anchor =
      controls.querySelector('[data-lr-semantic-verified="false"]') ??
      controls.querySelector('.lr-quality-dot');
    if (anchor && anchor.nextSibling) {
      controls.insertBefore(btn, anchor.nextSibling);
    } else {
      controls.appendChild(btn);
    }
  }

  /**
   * Synchronizes a sibling `.lr-bilingual-block`'s `slot` attribute with `sourceEl`
   * so Light DOM sibling translations project into the same named `<slot>` as their source.
   */
  syncMirroredSlotAttribute(sourceEl: HTMLElement): void {
    const block = this.injectedBySource.get(sourceEl);
    if (!block) return;

    if (block.parentElement === sourceEl) {
      if (block.dataset.lrMirroredSlot !== undefined) {
        block.removeAttribute('slot');
        delete block.dataset.lrMirroredSlot;
      }
      return;
    }

    const slotAttr = sourceEl.getAttribute('slot');
    if (slotAttr !== null && slotAttr !== '') {
      if (block.getAttribute('slot') !== slotAttr) {
        block.setAttribute('slot', slotAttr);
      }
      block.dataset.lrMirroredSlot = slotAttr;
    } else if (block.dataset.lrMirroredSlot !== undefined || block.hasAttribute('slot')) {
      block.removeAttribute('slot');
      delete block.dataset.lrMirroredSlot;
    }
  }

  /**
   * Updates provenance datasets (`lrEffectiveStyle`, `lrProviderFingerprint`) on a finalized block.
   */
  updateBlockProvenance(
    sourceEl: HTMLElement,
    effectiveStyle?: TranslationStyle,
    providerFingerprint?: string,
  ): void {
    const block = this.injectedBySource.get(sourceEl);
    if (!block || !block.isConnected || block.dataset.lrLoading === 'true' || block.dataset.lrError === 'true') {
      return;
    }
    const resolvedStyle =
      effectiveStyle && VALID_TRANSLATION_STYLES.has(effectiveStyle) ? effectiveStyle : undefined;
    if (resolvedStyle) {
      block.dataset.lrEffectiveStyle = resolvedStyle;
    }
    const trimmedFp = providerFingerprint?.trim();
    if (trimmedFp) {
      block.dataset.lrProviderFingerprint = trimmedFp;
    }
    this.onProvenanceUpdated?.(sourceEl, resolvedStyle, trimmedFp);
  }

  private attachHoverPairing(sourceEl: HTMLElement, block: HTMLElement): void {
    const existing = this.hoverBindings.get(sourceEl);
    if (existing) {
      if (existing.block === block) return;
      this.detachHoverPairing(sourceEl);
    }

    const binding: HoverPairBinding = {
      block,
      hadClassAttrBeforePair: sourceEl.hasAttribute('class'),
      onEnter: () => {
        this.withOwnDomMutation(() => {
          if (!sourceEl.classList.contains('lr-pair-active')) {
            binding.hadClassAttrBeforePair = sourceEl.hasAttribute('class');
          }
          sourceEl.classList.add('lr-pair-active');
          block.classList.add('lr-pair-active');
        });
      },
      onLeave: (ev: PointerEvent) => {
        const next = ev.relatedTarget;
        if (next instanceof Node && (sourceEl.contains(next) || block.contains(next))) {
          return;
        }
        this.withOwnDomMutation(() => {
          sourceEl.classList.remove('lr-pair-active');
          if (!binding.hadClassAttrBeforePair && sourceEl.getAttribute('class') === '') {
            sourceEl.removeAttribute('class');
          }
          block.classList.remove('lr-pair-active');
        });
      },
    };

    sourceEl.addEventListener('pointerenter', binding.onEnter);
    sourceEl.addEventListener('pointerleave', binding.onLeave);
    block.addEventListener('pointerenter', binding.onEnter);
    block.addEventListener('pointerleave', binding.onLeave);
    this.hoverBindings.set(sourceEl, binding);
  }

  private detachHoverPairing(sourceEl: HTMLElement): void {
    const binding = this.hoverBindings.get(sourceEl);
    if (!binding) return;
    sourceEl.removeEventListener('pointerenter', binding.onEnter);
    sourceEl.removeEventListener('pointerleave', binding.onLeave);
    binding.block.removeEventListener('pointerenter', binding.onEnter);
    binding.block.removeEventListener('pointerleave', binding.onLeave);
    sourceEl.classList.remove('lr-pair-active');
    if (!binding.hadClassAttrBeforePair && sourceEl.getAttribute('class') === '') {
      sourceEl.removeAttribute('class');
    }
    binding.block.classList.remove('lr-pair-active');
    this.hoverBindings.delete(sourceEl);
  }

  private captureScrollAnchors(
    entries: Array<[HTMLElement, HTMLElement]>,
    mode: PageTranslationMode,
    effectiveModes: Map<HTMLElement, PreferredPageTranslationMode>,
  ): ScrollAnchorSnapshot[] {
    if (entries.length === 0 || typeof window === 'undefined') return [];

    const scrollContainerCache = new Map<Element, HTMLElement | null>();
    const containerRectCache = new Map<HTMLElement, DOMRect>();
    const viewportHeight = window.innerHeight > 0 ? window.innerHeight : 800;

    type SurfaceCandidate = {
      bestInView: { snapshot: ScrollAnchorSnapshot; pairTop: number } | null;
      bestSpanningTop: { snapshot: ScrollAnchorSnapshot; pairTop: number } | null;
    };
    const perSurface = new Map<HTMLElement | null, SurfaceCandidate>();

    for (const [sourceEl, block] of entries) {
      if (!sourceEl.isConnected || !block.isConnected) continue;
      if (
        typeof sourceEl.getBoundingClientRect !== 'function' ||
        typeof block.getBoundingClientRect !== 'function'
      ) {
        continue;
      }

      const scrollContainer = findScrollContainer(block, scrollContainerCache);
      const currentScrollTop = scrollContainer ? scrollContainer.scrollTop : getWindowScrollY();
      if (currentScrollTop <= 2) {
        continue;
      }

      let viewTop = 0;
      let viewBottom = viewportHeight;
      let scTop = 0;
      if (scrollContainer) {
        if (typeof scrollContainer.getBoundingClientRect !== 'function') {
          continue;
        }
        let scRect = containerRectCache.get(scrollContainer);
        if (!scRect) {
          scRect = scrollContainer.getBoundingClientRect();
          containerRectCache.set(scrollContainer, scRect);
        }
        viewTop = Math.max(0, scRect.top);
        viewBottom = Math.min(viewportHeight, scRect.bottom);
        if (scRect.height <= 0 || viewBottom <= viewTop + 1) {
          continue;
        }
        scTop = scRect.top;
      }

      const sourceRect = sourceEl.getBoundingClientRect();
      const blockRect = block.getBoundingClientRect();
      const sourceVisible =
        sourceRect.height > 0 && sourceRect.bottom > viewTop + 1 && sourceRect.top < viewBottom;
      const blockVisible =
        blockRect.height > 0 && blockRect.bottom > viewTop + 1 && blockRect.top < viewBottom;
      if (!sourceVisible && !blockVisible) {
        continue;
      }

      const pairTop =
        sourceVisible && blockVisible
          ? Math.min(sourceRect.top, blockRect.top)
          : sourceVisible
            ? sourceRect.top
            : blockRect.top;

      const isNested = block.parentElement === sourceEl;
      const nextEffective = effectiveModes.get(sourceEl) ?? resolveEffectiveModeForBlock(sourceEl, block, mode);

      let anchorEl: HTMLElement = block;
      let targetTop = blockVisible ? blockRect.top : sourceRect.top;

      if (nextEffective === 'chinese') {
        if (isNested) {
          anchorEl = sourceEl;
          targetTop = sourceVisible ? sourceRect.top : blockRect.top;
        } else {
          anchorEl = block;
          targetTop =
            sourceVisible && sourceRect.top >= viewTop - 8 ? sourceRect.top : blockRect.top;
        }
      } else if (
        !isNested &&
        isOwnedHiddenSource(sourceEl) &&
        sourceEl.dataset.lrHiddenSource === 'true' &&
        blockVisible &&
        blockRect.top >= viewTop - 8
      ) {
        anchorEl = sourceEl;
        targetTop = blockRect.top;
      } else if (!isNested && sourceVisible && sourceRect.top >= viewTop - 8) {
        anchorEl = sourceEl;
        targetTop = sourceRect.top;
      } else if (isNested && sourceVisible) {
        anchorEl = sourceEl;
        targetTop = sourceRect.top;
      }

      const snapshot: ScrollAnchorSnapshot = {
        scrollContainer,
        anchorEl,
        targetOffset: scrollContainer ? targetTop - scTop : targetTop,
      };

      let surface = perSurface.get(scrollContainer);
      if (!surface) {
        surface = { bestInView: null, bestSpanningTop: null };
        perSurface.set(scrollContainer, surface);
      }

      if (pairTop >= viewTop - 8) {
        if (!surface.bestInView || pairTop < surface.bestInView.pairTop) {
          surface.bestInView = { snapshot, pairTop };
        }
      } else if (!surface.bestSpanningTop || pairTop > surface.bestSpanningTop.pairTop) {
        surface.bestSpanningTop = { snapshot, pairTop };
      }
    }

    const snapshots: ScrollAnchorSnapshot[] = [];
    const windowCandidate = perSurface.get(null);
    if (windowCandidate) {
      const winner = windowCandidate.bestInView?.snapshot ?? windowCandidate.bestSpanningTop?.snapshot;
      if (winner) {
        snapshots.push(winner);
      }
    }
    for (const [container, candidate] of perSurface.entries()) {
      if (container === null) continue;
      const winner = candidate.bestInView?.snapshot ?? candidate.bestSpanningTop?.snapshot;
      if (winner) {
        snapshots.push(winner);
      }
    }
    return snapshots;
  }

  private applyModeToBlockInternal(
    sourceEl: HTMLElement,
    block: HTMLElement,
    mode: PageTranslationMode,
    precomputed?: {
      effectiveMode: PreferredPageTranslationMode;
      typography?: CapturedSourceTypography;
    },
  ): void {
    const isNested = block.parentElement === sourceEl;
    const effectiveMode =
      precomputed?.effectiveMode ?? resolveEffectiveModeForBlock(sourceEl, block, mode);

    block.dataset.lrMode = effectiveMode;
    block.dataset.lrTag = sourceEl.tagName.toLowerCase();
    block.classList.toggle('lr-annotated-block', effectiveMode === 'annotated');

    if (effectiveMode === 'chinese') {
      if (this.peekingSources.has(sourceEl)) {
        this.clearHiddenSource(sourceEl);
        if (isNested && isOwnedHiddenNested(sourceEl)) {
          unmarkOwnedHiddenNested(sourceEl);
          delete sourceEl.dataset.lrHiddenNested;
        }
        this.ownedPeekingSources.add(sourceEl);
        sourceEl.dataset.lrPeekingSource = 'true';
        block.dataset.lrPeekingSource = 'true';
      } else {
        if (!this.isOwnHiddenState(sourceEl)) {
          const typography = precomputed?.typography ?? captureSourceTypography(sourceEl);
          if (typography.fontSize) {
            applySourceTypographyVar(
              block,
              sourceEl,
              isNested,
              '--lr-source-font-size',
              typography.fontSize,
            );
          }
          if (typography.lineHeight) {
            applySourceTypographyVar(
              block,
              sourceEl,
              isNested,
              '--lr-source-line-height',
              typography.lineHeight,
            );
          }
          if (typography.fontWeight) {
            applySourceTypographyVar(
              block,
              sourceEl,
              isNested,
              '--lr-source-font-weight',
              typography.fontWeight,
            );
          }
        }

        if (isNested) {
          this.applyHiddenNestedState(sourceEl);
        } else {
          clearHiddenNested(sourceEl);
          this.setHiddenSource(sourceEl);
        }
      }
    } else {
      this.clearPeekState(sourceEl, block);
      this.clearHiddenSource(sourceEl);
      clearHiddenNested(sourceEl);
      clearTypographyVars(block);
    }

    this.syncPeekButton(sourceEl, block, effectiveMode);
  }

  applyModeToBlock(sourceEl: HTMLElement, block: HTMLElement, mode: PageTranslationMode): void {
    const effectiveMode = resolveEffectiveModeForBlock(sourceEl, block, mode);
    const needsTypography =
      effectiveMode === 'chinese' &&
      !this.peekingSources.has(sourceEl) &&
      !this.isOwnHiddenState(sourceEl);
    const typography = needsTypography ? captureSourceTypography(sourceEl) : undefined;
    this.withOwnDomMutation(() => {
      this.applyModeToBlockInternal(sourceEl, block, mode, { effectiveMode, typography });
    });
  }

  applyModeToAll(mode: PageTranslationMode): void {
    const entries = Array.from(this.injectedBySource.entries());
    if (entries.length === 0) return;

    // Phase 1 (READ-ONLY): resolve effective modes, capture scroll anchors, and snapshot source
    // typography BEFORE any DOM mutation so Chromium performs 0 interleaved forced reflows.
    const effectiveModes = new Map<HTMLElement, PreferredPageTranslationMode>();
    const capturedTypography = new Map<HTMLElement, CapturedSourceTypography>();
    for (const [sourceEl, block] of entries) {
      const effectiveMode = resolveEffectiveModeForBlock(sourceEl, block, mode);
      effectiveModes.set(sourceEl, effectiveMode);
      if (effectiveMode === 'chinese' && !this.isOwnHiddenState(sourceEl)) {
        capturedTypography.set(sourceEl, captureSourceTypography(sourceEl));
      }
    }
    const scrollAnchors = this.captureScrollAnchors(entries, mode, effectiveModes);

    // Phase 2 (WRITE-ONLY): apply all DOM/dataset/style updates in one batch while suppressing
    // self-triggered MutationObserver revalidation storms.
    this.withOwnDomMutation(() => {
      for (const [sourceEl, block] of entries) {
        this.clearPeekState(sourceEl, block);
        this.applyModeToBlockInternal(sourceEl, block, mode, {
          effectiveMode: effectiveModes.get(sourceEl) ?? 'bilingual',
          typography: capturedTypography.get(sourceEl),
        });
      }
    });

    // Phase 3 (INSTANT SCROLL LOCK): compensate window first, then each visible inner scroll surface,
    // synchronously before the browser paints a single frame so reading position never jumps.
    for (const anchor of scrollAnchors) {
      if (!anchor.anchorEl.isConnected) continue;
      if (anchor.scrollContainer && !anchor.scrollContainer.isConnected) continue;
      const afterRect = anchor.anchorEl.getBoundingClientRect();
      if (afterRect.height <= 0) continue;
      let afterOffset = afterRect.top;
      if (anchor.scrollContainer) {
        const scRect = anchor.scrollContainer.getBoundingClientRect();
        if (scRect.height <= 0) continue;
        afterOffset -= scRect.top;
      }
      const delta = afterOffset - anchor.targetOffset;
      if (Math.abs(delta) <= 0.5) continue;
      const currentTop = anchor.scrollContainer
        ? anchor.scrollContainer.scrollTop
        : getWindowScrollY();
      scrollInstant(anchor.scrollContainer, currentTop + delta);
    }
  }

  private createRetryButton(label: string, onRetry: (ev: MouseEvent) => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lr-block-retry-btn';
    btn.dataset.lrAction = 'retry-block';
    btn.textContent = label;
    btn.addEventListener('click', (ev: MouseEvent) => {
      if (this.requireTrustedRetryEvents && !ev.isTrusted) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      onRetry(ev);
    });
    return btn;
  }

  private createBlockActionButton(
    action: 'revise' | 'report-error',
    shortLabel: string,
    title: string,
    onTrigger: () => void,
  ): HTMLSpanElement {
    const btn = document.createElement('span');
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.className = 'lr-block-action-btn';
    btn.dataset.lrAction = action;
    btn.dataset.lrLabel = shortLabel;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    const activate = (ev: Event): void => {
      if (this.requireTrustedRetryEvents && !ev.isTrusted) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      onTrigger();
    };
    btn.addEventListener('click', activate);
    btn.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        activate(ev);
      }
    });
    return btn;
  }

  private appendBlockActions(block: HTMLElement, state: RenderTranslationState): void {
    if (state.loading || state.streaming) return;

    if (state.isError) {
      if (!state.onRetry) return;
      const actions = document.createElement('span');
      actions.className = 'lr-block-actions';
      actions.appendChild(this.createRetryButton('重试此段', state.onRetry));
      block.appendChild(actions);
      return;
    }

    const isLegacyFlagged = state.acceptanceTier === 'legacy_flagged';
    const isAmbiguous =
      state.provisional === true ||
      state.acceptanceTier === 'provisional' ||
      state.qualityStatus === 'potential_ambiguity';

    if (!isLegacyFlagged && !isAmbiguous) return;

    const actions = document.createElement('span');
    actions.className = 'lr-block-actions';
    const badge = document.createElement('span');
    badge.className = 'lr-quality-badge';
    if (isLegacyFlagged) {
      badge.dataset.lrBadge = 'legacy_flagged';
      badge.textContent = '历史译文待复核';
    } else {
      badge.dataset.lrBadge =
        state.acceptanceTier === 'provisional' ? 'provisional' : 'potential_ambiguity';
      badge.textContent = '对齐待确认';
    }
    actions.appendChild(badge);
    if (state.onRetry) {
      actions.appendChild(this.createRetryButton('重译此段', state.onRetry));
    }
    block.appendChild(actions);
  }

  private appendBlockControls(
    sourceEl: HTMLElement,
    block: HTMLElement,
    state: RenderTranslationState,
    resolvedStatus: TranslationQualityStatus | undefined,
  ): void {
    if (state.loading || state.streaming || !resolvedStatus) return;

    const controls = document.createElement('span');
    controls.className = 'lr-block-controls';
    controls.dataset.lrUi = 'block-controls';

    const label = QUALITY_STATUS_LABELS[resolvedStatus];
    const dot = document.createElement('span');
    dot.className = 'lr-quality-dot';
    dot.dataset.lrQualityStatus = resolvedStatus;
    dot.dataset.lrLabel = label;
    dot.title = label;
    dot.setAttribute('aria-label', label);
    controls.appendChild(dot);

    if (RULE_PASS_STATUSES.has(resolvedStatus)) {
      const unverified = document.createElement('span');
      unverified.className = 'lr-semantic-unverified-dot';
      unverified.dataset.lrSemanticVerified = 'false';
      unverified.dataset.lrLabel = '未语义核验';
      unverified.title = '规则已核验 · 未语义核验';
      unverified.setAttribute('aria-label', '规则已核验 · 未语义核验');
      controls.appendChild(unverified);
    }

    if (!state.isError) {
      controls.appendChild(
        this.createBlockActionButton('revise', '修订', '修订译文', () => {
          this.onRequestBlockRevision?.(sourceEl);
        }),
      );
    }

    controls.appendChild(
      this.createBlockActionButton('report-error', '纠错', '反馈翻译错误', () => {
        this.onRequestBlockErrorReport?.(sourceEl);
      }),
    );

    block.appendChild(controls);
  }

  private ensureShadowStyle(shadowRoot: ShadowRoot): void {
    const existing = this.ownedShadowStyles.get(shadowRoot);
    if (
      existing &&
      existing.isConnected &&
      existing.getRootNode() === shadowRoot &&
      isOwnedShadowStyle(existing)
    ) {
      return;
    }
    if (existing) {
      unmarkOwnedShadowStyle(existing);
      this.ownedShadowStyles.delete(shadowRoot);
    }
    const styleEl = document.createElement('style');
    styleEl.dataset.lrShadowStyle = 'true';
    styleEl.textContent = SHADOW_BLOCK_CSS;
    markOwnedShadowStyle(styleEl);
    shadowRoot.appendChild(styleEl);
    this.ownedShadowStyles.set(shadowRoot, styleEl);
  }

  private removeShadowStyle(shadowRoot: ShadowRoot): void {
    const owned = this.ownedShadowStyles.get(shadowRoot);
    if (owned) {
      unmarkOwnedShadowStyle(owned);
      owned.remove();
      this.ownedShadowStyles.delete(shadowRoot);
    }
  }

  private hasAnyTrackedBlockInShadowRoot(shadowRoot: ShadowRoot): boolean {
    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      if (
        this.sourceShadowRoot.get(sourceEl) === shadowRoot ||
        sourceEl.getRootNode() === shadowRoot ||
        block.getRootNode() === shadowRoot
      ) {
        return true;
      }
    }
    return false;
  }

  renderTranslation(
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationStateWithProvenance,
    mode: PageTranslationMode,
  ): void {
    const placement = getNestingPlacement(sourceEl);
    const resolvedStatus = resolveQualityStatus(state);
    const canSeedGlossary =
      !state.loading &&
      !state.streaming &&
      !state.isError &&
      !state.provisional &&
      state.acceptanceTier !== 'provisional' &&
      state.acceptanceTier !== 'failed' &&
      state.acceptanceTier !== 'legacy_flagged';

    this.withOwnDomMutation(() => {
      const rootNode = sourceEl.getRootNode();
      if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) {
        this.ensureShadowStyle(rootNode);
        this.sourceShadowRoot.set(sourceEl, rootNode);
      } else {
        this.sourceShadowRoot.delete(sourceEl);
      }
      const desiredTag = placement.phrasingNest ? 'SPAN' : 'DIV';
      let block = this.injectedBySource.get(sourceEl);
      if (block && block.tagName.toUpperCase() !== desiredTag) {
        this.detachHoverPairing(sourceEl);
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
      this.clearPeekState(sourceEl, block);
      this.attachHoverPairing(sourceEl, block);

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
      this.syncMirroredSlotAttribute(sourceEl);
      block.dataset.lrLoading = state.loading ? 'true' : 'false';
      block.dataset.lrStreaming = state.streaming ? 'true' : 'false';
      block.dataset.lrError = state.isError ? 'true' : 'false';
      if (state.provisional) {
        block.dataset.lrProvisional = 'true';
      } else {
        delete block.dataset.lrProvisional;
      }
      if (state.acceptanceTier) {
        block.dataset.lrAcceptanceTier = state.acceptanceTier;
      } else {
        delete block.dataset.lrAcceptanceTier;
      }
      if (resolvedStatus) {
        block.dataset.lrQualityStatus = resolvedStatus;
        block.dataset.lrQualityLabel = QUALITY_STATUS_LABELS[resolvedStatus];
      } else {
        delete block.dataset.lrQualityStatus;
        delete block.dataset.lrQualityLabel;
      }
      if (state.conciseFallback) {
        block.dataset.lrConciseFallback = 'true';
      } else {
        delete block.dataset.lrConciseFallback;
      }
      if (state.loading || state.isError) {
        delete block.dataset.lrEffectiveStyle;
        delete block.dataset.lrProviderFingerprint;
      } else if (!state.streaming) {
        if (state.effectiveStyle && VALID_TRANSLATION_STYLES.has(state.effectiveStyle)) {
          block.dataset.lrEffectiveStyle = state.effectiveStyle;
        } else if (state.qualityStatus !== 'user_revised') {
          delete block.dataset.lrEffectiveStyle;
        }
        const trimmedFp = state.providerFingerprint?.trim();
        if (trimmedFp) {
          block.dataset.lrProviderFingerprint = trimmedFp;
        } else if (state.qualityStatus !== 'user_revised') {
          delete block.dataset.lrProviderFingerprint;
        }
      }
      renderInlineHighlightedText(block, text, {
        enableHighlights: state.enableHighlights ?? true,
        streaming: state.streaming,
      });
      this.appendBlockActions(block, state);
      this.appendBlockControls(sourceEl, block, state, resolvedStatus);
      this.applyModeToBlock(sourceEl, block, mode);
    });

    if (canSeedGlossary) {
      this.onFinalizedRender?.(text);
    }
    this.onRenderedTranslation?.(sourceEl, text, {
      ...state,
      ...(resolvedStatus ? { qualityStatus: resolvedStatus } : {}),
    });
  }

  private cleanupOwnedLeftoverAttributes(leftover: HTMLElement): void {
    if (isOwnedHiddenSource(leftover)) {
      this.clearHiddenSource(leftover);
    }
    if (isOwnedHiddenNested(leftover)) {
      clearHiddenNested(leftover);
    }
    if (this.ownedPeekingSources.has(leftover)) {
      this.ownedPeekingSources.delete(leftover);
      delete leftover.dataset.lrPeekingSource;
    }
  }

  removeBlockAndResetSource(sourceEl: HTMLElement): void {
    this.withOwnDomMutation(() => {
      const existing = this.injectedBySource.get(sourceEl);
      const trackedRoot = this.sourceShadowRoot.get(sourceEl);
      const existingRoot = existing?.getRootNode();
      const shadowRoot =
        trackedRoot ??
        (typeof ShadowRoot !== 'undefined' && existingRoot instanceof ShadowRoot
          ? existingRoot
          : undefined);
      this.detachHoverPairing(sourceEl);
      this.clearPeekState(sourceEl, existing);
      if (existing) {
        existing.remove();
        this.injectedBySource.delete(sourceEl);
      }
      this.sourceShadowRoot.delete(sourceEl);
      this.clearHiddenSource(sourceEl);
      clearHiddenNested(sourceEl);
      if (shadowRoot && !this.hasAnyTrackedBlockInShadowRoot(shadowRoot)) {
        this.removeShadowStyle(shadowRoot);
      }
    });
    this.onBlockRemoved?.(sourceEl);
  }

  cleanupShadowRoot(shadowRoot: ShadowRoot): void {
    for (const [sourceEl, block] of Array.from(this.injectedBySource.entries())) {
      if (
        this.sourceShadowRoot.get(sourceEl) === shadowRoot ||
        sourceEl.getRootNode() === shadowRoot ||
        block.getRootNode() === shadowRoot
      ) {
        this.detachHoverPairing(sourceEl);
        this.clearPeekState(sourceEl, block);
        block.remove();
        this.injectedBySource.delete(sourceEl);
        this.sourceShadowRoot.delete(sourceEl);
        this.clearHiddenSource(sourceEl);
        clearHiddenNested(sourceEl);
        this.onBlockRemoved?.(sourceEl);
      }
    }

    for (const strayBlock of Array.from(
      shadowRoot.querySelectorAll('.lr-bilingual-block, .lr-annotated-block'),
    )) {
      strayBlock.remove();
    }
    for (const paired of Array.from(shadowRoot.querySelectorAll<HTMLElement>('.lr-pair-active'))) {
      paired.classList.remove('lr-pair-active');
    }
    for (const leftover of Array.from(
      shadowRoot.querySelectorAll<HTMLElement>(
        '[data-lr-hidden-source], [data-lr-hidden-nested], [data-lr-peeking-source]',
      ),
    )) {
      this.cleanupOwnedLeftoverAttributes(leftover);
    }
    this.removeShadowStyle(shadowRoot);
  }

  cleanupAll(): void {
    const trackedShadowRoots = new Set<ShadowRoot>();
    for (const sr of this.ownedShadowStyles.keys()) {
      trackedShadowRoots.add(sr);
    }
    for (const sr of this.sourceShadowRoot.values()) {
      trackedShadowRoots.add(sr);
    }

    for (const [sourceEl, block] of Array.from(this.injectedBySource.entries())) {
      const blockRoot = block.getRootNode();
      if (typeof ShadowRoot !== 'undefined' && blockRoot instanceof ShadowRoot) {
        trackedShadowRoots.add(blockRoot);
      }
      this.detachHoverPairing(sourceEl);
      this.clearPeekState(sourceEl, block);
      block.remove();
      this.clearHiddenSource(sourceEl);
      clearHiddenNested(sourceEl);
    }
    this.injectedBySource.clear();
    this.sourceShadowRoot.clear();
    this.hoverBindings.clear();
    this.peekingSources.clear();

    for (const paired of document.querySelectorAll<HTMLElement>('.lr-pair-active')) {
      paired.classList.remove('lr-pair-active');
    }
    for (const leftover of document.querySelectorAll<HTMLElement>(
      '[data-lr-hidden-source], [data-lr-hidden-nested], [data-lr-peeking-source]',
    )) {
      this.cleanupOwnedLeftoverAttributes(leftover);
    }

    for (const shadowRoot of trackedShadowRoots) {
      for (const strayBlock of Array.from(
        shadowRoot.querySelectorAll('.lr-bilingual-block, .lr-annotated-block'),
      )) {
        strayBlock.remove();
      }
      for (const paired of Array.from(shadowRoot.querySelectorAll<HTMLElement>('.lr-pair-active'))) {
        paired.classList.remove('lr-pair-active');
      }
      for (const leftover of Array.from(
        shadowRoot.querySelectorAll<HTMLElement>(
          '[data-lr-hidden-source], [data-lr-hidden-nested], [data-lr-peeking-source]',
        ),
      )) {
        this.cleanupOwnedLeftoverAttributes(leftover);
      }
      this.removeShadowStyle(shadowRoot);
    }
    this.ownedShadowStyles.clear();
  }
}
