import type { PageTranslationMode } from '../../shared/types/messages';
import type { BilingualStyle } from '../../shared/types/settings';
import { parseSafeInlineMarkup } from '../../shared/utils/inline-markup';
import {
  EMBEDDED_MEDIA_SELECTOR,
  getNestingPlacement,
  hasEmbeddedMedia,
  hasOperableInlineControl,
} from './dom-eligibility';
import type { RenderTranslationState } from './types';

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

export interface DomRendererOptions {
  style: BilingualStyle;
  highlightKeyPoints: boolean;
  requireTrustedRetryEvents?: boolean;
  onFinalizedRender?: (text: string) => void;
  onBlockRemoved?: (sourceEl: HTMLElement) => void;
}

/**
 * Manages injected `.lr-bilingual-block` DOM nodes, style/highlight datasets,
 * Chinese-only source hiding with embedded media/button preservation, and full DOM cleanup.
 */
export class DomRenderer {
  private readonly injectedBySource = new Map<HTMLElement, HTMLElement>();
  private style: BilingualStyle;
  private highlightKeyPoints: boolean;
  private readonly requireTrustedRetryEvents: boolean;
  private readonly onFinalizedRender?: (text: string) => void;
  private readonly onBlockRemoved?: (sourceEl: HTMLElement) => void;

  constructor(options: DomRendererOptions) {
    this.style = options.style;
    this.highlightKeyPoints = options.highlightKeyPoints;
    this.requireTrustedRetryEvents = options.requireTrustedRetryEvents ?? true;
    this.onFinalizedRender = options.onFinalizedRender;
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
    const effectiveMode: 'bilingual' | 'chinese' =
      mode === 'chinese' &&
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

    if (effectiveMode === 'chinese') {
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

  applyModeToAll(mode: PageTranslationMode): void {
    for (const [sourceEl, block] of this.injectedBySource.entries()) {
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

  renderTranslation(
    sourceEl: HTMLElement,
    text: string,
    state: RenderTranslationState,
    mode: PageTranslationMode,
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
    if (state.qualityStatus) {
      block.dataset.lrQualityStatus = state.qualityStatus;
    } else {
      delete block.dataset.lrQualityStatus;
    }
    if (state.conciseFallback) {
      block.dataset.lrConciseFallback = 'true';
    } else {
      delete block.dataset.lrConciseFallback;
    }
    renderInlineHighlightedText(block, text, {
      enableHighlights: state.enableHighlights ?? true,
      streaming: state.streaming,
    });
    this.appendBlockActions(block, state);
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
  }

  removeBlockAndResetSource(sourceEl: HTMLElement): void {
    const existing = this.injectedBySource.get(sourceEl);
    if (existing) {
      existing.remove();
      this.injectedBySource.delete(sourceEl);
    }
    delete sourceEl.dataset.lrHiddenSource;
    clearHiddenNested(sourceEl);
    this.onBlockRemoved?.(sourceEl);
  }

  cleanupAll(): void {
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
}
