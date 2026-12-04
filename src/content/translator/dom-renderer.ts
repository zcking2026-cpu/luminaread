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
  getNestingPlacement,
  hasEmbeddedMedia,
  hasOperableInlineControl,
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

function clearTypographyVars(el: HTMLElement): void {
  el.style.removeProperty('--lr-source-font-size');
  el.style.removeProperty('--lr-source-line-height');
  el.style.removeProperty('--lr-source-font-weight');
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
  delete el.dataset.lrHiddenNested;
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
.lr-block-controls {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 8px;
  vertical-align: middle;
  user-select: none;
  opacity: 0.56;
  transition: opacity 140ms ease;
}
.lr-bilingual-block:hover .lr-block-controls,
.lr-bilingual-block.lr-pair-active .lr-block-controls,
.lr-block-controls:focus-within,
.lr-bilingual-block[data-lr-mode="annotated"] .lr-block-controls,
.lr-bilingual-block[data-lr-quality-status="user_revised"] .lr-block-controls,
.lr-bilingual-block[data-lr-peeking-source="true"] .lr-block-controls {
  opacity: 1;
}
.lr-quality-dot {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.74em;
  line-height: 1.3;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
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
  font-size: 0.72em;
  line-height: 1.3;
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px dashed rgba(148, 163, 184, 0.55);
  color: inherit;
  opacity: 0.82;
}
.lr-semantic-unverified-dot::after {
  content: attr(data-lr-label);
}
.lr-peek-source-btn,
.lr-block-action-btn {
  display: inline-flex;
  align-items: center;
  font: inherit;
  font-size: 0.74em;
  line-height: 1.3;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid rgba(148, 163, 184, 0.42);
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.lr-peek-source-btn::after,
.lr-block-action-btn::after {
  content: attr(data-lr-label);
}
.lr-peek-source-btn:hover,
.lr-block-action-btn:hover {
  background: rgba(125, 166, 146, 0.14);
  border-color: rgba(125, 166, 146, 0.7);
}
.lr-peek-source-btn[aria-pressed="true"] {
  background: rgba(16, 124, 102, 0.16);
  border-color: rgba(16, 124, 102, 0.75);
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

  private applyHiddenNestedState(sourceEl: HTMLElement): void {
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
  }

  private clearPeekState(sourceEl: HTMLElement, block?: HTMLElement): void {
    this.peekingSources.delete(sourceEl);
    delete sourceEl.dataset.lrPeekingSource;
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
    const isNested = block.parentElement === sourceEl;
    const isCurrentlyPeeking = this.peekingSources.has(sourceEl);
    const peekBtn = block.querySelector<HTMLElement>('.lr-peek-source-btn');

    if (isCurrentlyPeeking) {
      this.peekingSources.delete(sourceEl);
      delete sourceEl.dataset.lrPeekingSource;
      delete block.dataset.lrPeekingSource;
      if (isNested) {
        this.applyHiddenNestedState(sourceEl);
      } else {
        clearHiddenNested(sourceEl);
        sourceEl.dataset.lrHiddenSource = 'true';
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
    sourceEl.dataset.lrPeekingSource = 'true';
    block.dataset.lrPeekingSource = 'true';
    delete sourceEl.dataset.lrHiddenSource;
    if (isNested) {
      delete sourceEl.dataset.lrHiddenNested;
    }
    if (peekBtn) {
      peekBtn.setAttribute('aria-pressed', 'true');
      peekBtn.title = '隐藏原文';
      peekBtn.setAttribute('aria-label', '隐藏原文');
      peekBtn.dataset.lrLabel = '收起原文';
    }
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
        if (!sourceEl.classList.contains('lr-pair-active')) {
          binding.hadClassAttrBeforePair = sourceEl.hasAttribute('class');
        }
        sourceEl.classList.add('lr-pair-active');
        block.classList.add('lr-pair-active');
      },
      onLeave: (ev: PointerEvent) => {
        const next = ev.relatedTarget;
        if (next instanceof Node && (sourceEl.contains(next) || block.contains(next))) {
          return;
        }
        sourceEl.classList.remove('lr-pair-active');
        if (!binding.hadClassAttrBeforePair && sourceEl.getAttribute('class') === '') {
          sourceEl.removeAttribute('class');
        }
        block.classList.remove('lr-pair-active');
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

  applyModeToBlock(sourceEl: HTMLElement, block: HTMLElement, mode: PageTranslationMode): void {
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
    const effectiveMode: PreferredPageTranslationMode =
      mode === 'annotated'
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

    block.dataset.lrMode = effectiveMode;
    block.dataset.lrTag = sourceEl.tagName.toLowerCase();
    block.classList.toggle('lr-annotated-block', effectiveMode === 'annotated');

    if (effectiveMode === 'chinese') {
      if (this.peekingSources.has(sourceEl)) {
        delete sourceEl.dataset.lrHiddenSource;
        if (isNested) {
          delete sourceEl.dataset.lrHiddenNested;
        }
        sourceEl.dataset.lrPeekingSource = 'true';
        block.dataset.lrPeekingSource = 'true';
      } else {
        if (
          sourceEl.dataset.lrHiddenSource !== 'true' &&
          sourceEl.dataset.lrHiddenNested !== 'true'
        ) {
          const cs = window.getComputedStyle(sourceEl);
          if (isValidNonZeroCssValue(cs.fontSize)) {
            applySourceTypographyVar(block, sourceEl, isNested, '--lr-source-font-size', cs.fontSize);
          }
          if (isValidNonZeroCssValue(cs.lineHeight)) {
            applySourceTypographyVar(
              block,
              sourceEl,
              isNested,
              '--lr-source-line-height',
              cs.lineHeight,
            );
          }
          const fontWeight = cs.fontWeight?.trim();
          if (fontWeight) {
            applySourceTypographyVar(
              block,
              sourceEl,
              isNested,
              '--lr-source-font-weight',
              fontWeight,
            );
          }
        }

        if (isNested) {
          this.applyHiddenNestedState(sourceEl);
        } else {
          clearHiddenNested(sourceEl);
          sourceEl.dataset.lrHiddenSource = 'true';
        }
      }
    } else {
      this.clearPeekState(sourceEl, block);
      delete sourceEl.dataset.lrHiddenSource;
      clearHiddenNested(sourceEl);
      clearTypographyVars(block);
    }

    this.syncPeekButton(sourceEl, block, effectiveMode);
  }

  applyModeToAll(mode: PageTranslationMode): void {
    for (const [sourceEl, block] of this.injectedBySource.entries()) {
      this.clearPeekState(sourceEl, block);
      this.applyModeToBlock(sourceEl, block, mode);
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
    if (existing && existing.isConnected && existing.getRootNode() === shadowRoot) {
      return;
    }
    const existingDomStyle = shadowRoot.querySelector<HTMLStyleElement>(
      'style[data-lr-shadow-style="true"]',
    );
    if (existingDomStyle) {
      this.ownedShadowStyles.set(shadowRoot, existingDomStyle);
      return;
    }
    const styleEl = document.createElement('style');
    styleEl.dataset.lrShadowStyle = 'true';
    styleEl.textContent = SHADOW_BLOCK_CSS;
    shadowRoot.appendChild(styleEl);
    this.ownedShadowStyles.set(shadowRoot, styleEl);
  }

  private removeShadowStyle(shadowRoot: ShadowRoot): void {
    const owned = this.ownedShadowStyles.get(shadowRoot);
    if (owned) {
      owned.remove();
      this.ownedShadowStyles.delete(shadowRoot);
    }
    for (const stray of Array.from(
      shadowRoot.querySelectorAll('style[data-lr-shadow-style="true"]'),
    )) {
      stray.remove();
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
    const rootNode = sourceEl.getRootNode();
    if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) {
      this.ensureShadowStyle(rootNode);
      this.sourceShadowRoot.set(sourceEl, rootNode);
    } else {
      this.sourceShadowRoot.delete(sourceEl);
    }
    const placement = getNestingPlacement(sourceEl);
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
    const resolvedStatus = resolveQualityStatus(state);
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
    const canSeedGlossary =
      !state.loading &&
      !state.streaming &&
      !state.isError &&
      !state.provisional &&
      state.acceptanceTier !== 'provisional' &&
      state.acceptanceTier !== 'failed' &&
      state.acceptanceTier !== 'legacy_flagged';
    if (canSeedGlossary) {
      this.onFinalizedRender?.(text);
    }
    this.applyModeToBlock(sourceEl, block, mode);
    this.onRenderedTranslation?.(sourceEl, text, {
      ...state,
      ...(resolvedStatus ? { qualityStatus: resolvedStatus } : {}),
    });
  }

  removeBlockAndResetSource(sourceEl: HTMLElement): void {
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
    delete sourceEl.dataset.lrHiddenSource;
    clearHiddenNested(sourceEl);
    if (shadowRoot && !this.hasAnyTrackedBlockInShadowRoot(shadowRoot)) {
      this.removeShadowStyle(shadowRoot);
    }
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
        delete sourceEl.dataset.lrHiddenSource;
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
      delete leftover.dataset.lrHiddenSource;
      delete leftover.dataset.lrPeekingSource;
      clearHiddenNested(leftover);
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
      delete sourceEl.dataset.lrHiddenSource;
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
      delete leftover.dataset.lrHiddenSource;
      delete leftover.dataset.lrPeekingSource;
      clearHiddenNested(leftover);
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
        delete leftover.dataset.lrHiddenSource;
        delete leftover.dataset.lrPeekingSource;
        clearHiddenNested(leftover);
      }
      this.removeShadowStyle(shadowRoot);
    }
    this.ownedShadowStyles.clear();
  }
}
