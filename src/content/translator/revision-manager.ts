import type {
  BlockFeedbackTarget,
  BlockOccurrenceDescriptor,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../../shared/types/context';
import type {
  AcceptanceTier,
  TranslationQualityStatus,
} from '../../shared/types/quality';
import type { TranslationStyle } from '../../shared/types/settings';
import {
  buildOccurrenceDescriptors,
  buildRevisionId,
  resolveRevisionReattachment,
} from '../../shared/utils/revision-anchor';
import {
  collectReadableBlocks,
  extractSourceText,
  isEligibleReadableElement,
} from './dom-eligibility';
import type { DomRenderer } from './dom-renderer';
import type { RenderTranslationState, TranslatorRuntimeState } from './types';

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const VALID_TRANSLATION_STYLES = new Set<TranslationStyle>(['standard', 'professional', 'concise']);

function readValidTranslationStyle(raw: string | undefined): TranslationStyle | undefined {
  return raw && VALID_TRANSLATION_STYLES.has(raw as TranslationStyle)
    ? (raw as TranslationStyle)
    : undefined;
}

type RenderTranslationStateWithProvenance = RenderTranslationState & {
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
};

interface SavedMachineState {
  text: string;
  enableHighlights: boolean;
  acceptanceTier?: AcceptanceTier;
  qualityStatus?: TranslationQualityStatus;
  conciseFallback?: boolean;
  effectiveStyle?: TranslationStyle;
  providerFingerprint?: string;
}

interface LiveOccurrenceItem {
  id: string;
  el: HTMLElement;
  descriptor: BlockOccurrenceDescriptor;
}

export type CommittedRebindResult =
  | { applied: true }
  | { applied: false; reason: 'stale_target' };

export interface ManualRebindCandidate {
  descriptor: BlockOccurrenceDescriptor;
  element: HTMLElement;
}

export interface RevisionManagerDeps {
  readonly state: TranslatorRuntimeState;
  readonly renderer: DomRenderer;
  readonly onRequestBlockRevision?: (target: BlockFeedbackTarget) => void;
  readonly onRequestBlockErrorReport?: (target: BlockFeedbackTarget) => void;
  readonly onUnappliedRevisionsChange?: (entries: UnappliedRevisionEntry[]) => void;
}

function normalizeLiveText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function buildUnappliedSignature(entries: readonly UnappliedRevisionEntry[]): string {
  return entries
    .map((entry) => `${entry.revision.id}:${entry.reason}:${entry.revision.updatedAt}`)
    .join('|');
}

/**
 * Manages occurrence-level human translation revisions with strict F-011 positive
 * continuity evidence (WeakMap DOM node identity + duplicate-group shrinkage protection),
 * machine-translation restoration on delete, and explicit manual rebinding.
 */
export class RevisionManager {
  private readonly deps: RevisionManagerDeps;
  private storedRevisions: TranslationRevisionRecord[] = [];
  private weakBoundRevisionByElement = new WeakMap<HTMLElement, string>();
  private originalStateByElement = new WeakMap<HTMLElement, SavedMachineState>();
  private appliedRevisionByElement = new WeakMap<HTMLElement, TranslationRevisionRecord>();
  private readonly appliedElements = new Set<HTMLElement>();
  private unappliedRevisions: UnappliedRevisionEntry[] = [];
  private lastUnappliedSignature = '';
  private applyingRevisionOverlay = false;

  constructor(deps: RevisionManagerDeps) {
    this.deps = deps;
  }

  private getActiveStyle(): TranslationStyle {
    const { state } = this.deps;
    return state.mode !== 'off' ? state.sessionTranslationStyle : state.translationStyle;
  }

  private getActiveStyleRevisions(): TranslationRevisionRecord[] {
    const activeStyle = this.getActiveStyle();
    return this.storedRevisions.filter((rev) => rev.style === activeStyle);
  }

  private emitUnappliedIfChanged(next: UnappliedRevisionEntry[]): void {
    const signature = buildUnappliedSignature(next);
    this.unappliedRevisions = next;
    if (signature !== this.lastUnappliedSignature) {
      this.lastUnappliedSignature = signature;
      this.deps.onUnappliedRevisionsChange?.(next.map((entry) => ({ ...entry })));
    }
  }

  private collectLiveOccurrenceItems(): LiveOccurrenceItem[] {
    if (typeof document === 'undefined' || !document.body) {
      return [];
    }
    const eligible = collectReadableBlocks(document.body);
    let rootHeadingCount = 0;
    const headingStack: Array<{
      level: number;
      path: string;
      childCount: number;
    }> = [];

    const rawItems: Array<{
      id: string;
      el: HTMLElement;
      sectionPath: string;
      tagName: string;
      sourceText: string;
    }> = [];

    for (let i = 0; i < eligible.length; i += 1) {
      const el = eligible[i];
      if (!el.isConnected || !isEligibleReadableElement(el)) continue;
      const sourceText = normalizeLiveText(extractSourceText(el));
      if (!sourceText) continue;

      const tag = el.tagName.toUpperCase();
      let sectionPath =
        headingStack.length > 0 ? headingStack[headingStack.length - 1].path : '0';

      if (HEADING_TAGS.has(tag)) {
        const level = Number(tag[1]);
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        if (headingStack.length === 0) {
          rootHeadingCount += 1;
          sectionPath = String(rootHeadingCount);
        } else {
          const parent = headingStack[headingStack.length - 1];
          parent.childCount += 1;
          sectionPath = `${parent.path}.${parent.childCount}`;
        }
        headingStack.push({ level, path: sectionPath, childCount: 0 });
      }

      rawItems.push({
        id: `live_${rawItems.length}`,
        el,
        sectionPath,
        tagName: tag.toLowerCase(),
        sourceText,
      });
    }

    const descriptors = buildOccurrenceDescriptors(rawItems);
    return descriptors.map((item, idx) => ({
      id: item.id,
      el: rawItems[idx].el,
      descriptor: item.descriptor,
    }));
  }

  getLiveBlockDescriptors(): BlockOccurrenceDescriptor[] {
    return this.collectLiveOccurrenceItems().map((item) => item.descriptor);
  }

  getManualRebindCandidates(): ManualRebindCandidate[] {
    return this.collectLiveOccurrenceItems().map((item) => ({
      descriptor: item.descriptor,
      element: item.el,
    }));
  }

  getUnappliedRevisions(): UnappliedRevisionEntry[] {
    return this.unappliedRevisions.map((entry) => ({ ...entry }));
  }

  private captureOriginalIfMissing(
    el: HTMLElement,
    fallbackOriginalText?: string,
  ): void {
    if (this.originalStateByElement.has(el)) return;
    const block = this.deps.renderer.getBlock(el);
    if (
      block &&
      block.dataset.lrLoading === 'false' &&
      block.dataset.lrStreaming === 'false' &&
      block.dataset.lrError === 'false' &&
      block.dataset.lrQualityStatus !== 'user_revised'
    ) {
      this.originalStateByElement.set(el, {
        text: block.textContent ?? fallbackOriginalText ?? '',
        enableHighlights: true,
        acceptanceTier: (block.dataset.lrAcceptanceTier as AcceptanceTier | undefined) ?? 'accepted',
        qualityStatus:
          (block.dataset.lrQualityStatus as TranslationQualityStatus | undefined) ??
          'completeness_passed',
        conciseFallback: block.dataset.lrConciseFallback === 'true',
        effectiveStyle: readValidTranslationStyle(block.dataset.lrEffectiveStyle),
        providerFingerprint: block.dataset.lrProviderFingerprint?.trim() || undefined,
      });
      return;
    }
    if (fallbackOriginalText !== undefined) {
      this.originalStateByElement.set(el, {
        text: fallbackOriginalText,
        enableHighlights: false,
        acceptanceTier: 'accepted',
        qualityStatus: 'completeness_passed',
        conciseFallback: false,
      });
    }
  }

  private renderRevisionOnElement(
    el: HTMLElement,
    revision: TranslationRevisionRecord,
  ): void {
    const { state, renderer } = this.deps;
    if (state.mode === 'off' || !el.isConnected) return;

    this.captureOriginalIfMissing(el, revision.originalTranslation);
    const existingBlock = renderer.getBlock(el);
    if (
      existingBlock &&
      existingBlock.isConnected &&
      existingBlock.dataset.lrQualityStatus === 'user_revised' &&
      existingBlock.textContent === revision.revisedTranslation
    ) {
      return;
    }

    const saved = this.originalStateByElement.get(el);
    const effectiveStyle =
      saved?.effectiveStyle ?? readValidTranslationStyle(existingBlock?.dataset.lrEffectiveStyle);
    const providerFingerprint =
      saved?.providerFingerprint ??
      (existingBlock?.dataset.lrProviderFingerprint?.trim() || undefined);

    this.applyingRevisionOverlay = true;
    try {
      renderer.renderTranslation(
        el,
        revision.revisedTranslation,
        {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: true,
          provisional: false,
          acceptanceTier: 'accepted',
          qualityStatus: 'user_revised',
          ...(effectiveStyle ? { effectiveStyle } : {}),
          ...(providerFingerprint ? { providerFingerprint } : {}),
        } as RenderTranslationStateWithProvenance,
        state.mode,
      );
    } finally {
      this.applyingRevisionOverlay = false;
    }
  }

  private restoreOriginalOnElement(el: HTMLElement, fallbackText?: string): void {
    const { state, renderer } = this.deps;
    if (state.mode === 'off' || !el.isConnected) return;

    const saved = this.originalStateByElement.get(el);
    const existingBlock = renderer.getBlock(el);
    const textToRender = saved?.text ?? fallbackText;
    if (textToRender === undefined) return;
    const effectiveStyle =
      saved?.effectiveStyle ?? readValidTranslationStyle(existingBlock?.dataset.lrEffectiveStyle);
    const providerFingerprint =
      saved?.providerFingerprint ??
      (existingBlock?.dataset.lrProviderFingerprint?.trim() || undefined);

    this.applyingRevisionOverlay = true;
    try {
      renderer.renderTranslation(
        el,
        textToRender,
        {
          loading: false,
          streaming: false,
          isError: false,
          enableHighlights: saved?.enableHighlights ?? false,
          provisional: false,
          acceptanceTier: saved?.acceptanceTier ?? 'accepted',
          qualityStatus: saved?.qualityStatus ?? 'completeness_passed',
          conciseFallback: saved?.conciseFallback ?? false,
          ...(effectiveStyle ? { effectiveStyle } : {}),
          ...(providerFingerprint ? { providerFingerprint } : {}),
        } as RenderTranslationStateWithProvenance,
        state.mode,
      );
    } finally {
      this.applyingRevisionOverlay = false;
    }
  }

  private reconcileRevisions(options?: {
    renderToLiveBlocks?: boolean;
    restoreUnmatched?: boolean;
    forceUnapplied?: UnappliedRevisionEntry;
  }): UnappliedRevisionEntry[] {
    const activeRevisions = this.getActiveStyleRevisions();
    const renderToLiveBlocks = options?.renderToLiveBlocks ?? true;
    const restoreUnmatched = options?.restoreUnmatched ?? false;
    const forceUnapplied = options?.forceUnapplied;

    if (activeRevisions.length === 0) {
      if (restoreUnmatched) {
        for (const el of Array.from(this.appliedElements)) {
          const prevRev = this.appliedRevisionByElement.get(el);
          this.appliedElements.delete(el);
          this.appliedRevisionByElement.delete(el);
          this.weakBoundRevisionByElement.delete(el);
          if (el.isConnected && this.deps.renderer.hasBlock(el)) {
            this.restoreOriginalOnElement(el, prevRev?.originalTranslation);
          }
        }
      }
      this.emitUnappliedIfChanged([]);
      return [];
    }

    const liveItems = this.collectLiveOccurrenceItems();
    const liveById = new Map<string, LiveOccurrenceItem>();
    const weakBoundMap = new Map<string, string>();
    for (const item of liveItems) {
      liveById.set(item.id, item);
      const boundId = this.weakBoundRevisionByElement.get(item.el);
      if (boundId) {
        weakBoundMap.set(item.id, boundId);
      }
    }

    const revisionsToResolve = forceUnapplied
      ? activeRevisions.filter((rev) => rev.id !== forceUnapplied.revision.id)
      : activeRevisions;

    const { appliedByItemId, unapplied } = resolveRevisionReattachment(
      revisionsToResolve,
      liveItems,
      weakBoundMap,
    );
    if (
      forceUnapplied &&
      activeRevisions.some((rev) => rev.id === forceUnapplied.revision.id)
    ) {
      unapplied.push(forceUnapplied);
    }

    const nextAppliedElements = new Set<HTMLElement>();
    for (const [itemId, rev] of appliedByItemId.entries()) {
      const item = liveById.get(itemId);
      if (!item) continue;
      nextAppliedElements.add(item.el);
      this.weakBoundRevisionByElement.set(item.el, rev.id);
      this.appliedRevisionByElement.set(item.el, rev);
      if (
        renderToLiveBlocks &&
        this.deps.state.mode !== 'off' &&
        this.deps.renderer.hasBlock(item.el)
      ) {
        this.renderRevisionOnElement(item.el, rev);
      }
    }

    for (const prevEl of Array.from(this.appliedElements)) {
      if (!nextAppliedElements.has(prevEl)) {
        const prevRev = this.appliedRevisionByElement.get(prevEl);
        this.appliedElements.delete(prevEl);
        this.appliedRevisionByElement.delete(prevEl);
        this.weakBoundRevisionByElement.delete(prevEl);
        if (
          restoreUnmatched &&
          prevEl.isConnected &&
          this.deps.renderer.getBlock(prevEl)?.dataset.lrQualityStatus === 'user_revised'
        ) {
          this.restoreOriginalOnElement(prevEl, prevRev?.originalTranslation);
        }
      }
    }

    for (const el of nextAppliedElements) {
      this.appliedElements.add(el);
    }

    this.emitUnappliedIfChanged(unapplied);
    return this.getUnappliedRevisions();
  }

  applyPageRevisions(revisions: TranslationRevisionRecord[]): UnappliedRevisionEntry[] {
    this.storedRevisions = revisions.map((rev) => ({ ...rev }));
    const validIds = new Set(this.storedRevisions.map((r) => r.id));
    for (const el of Array.from(this.appliedElements)) {
      const boundId = this.weakBoundRevisionByElement.get(el);
      if (boundId && !validIds.has(boundId)) {
        this.weakBoundRevisionByElement.delete(el);
      }
    }
    return this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: true });
  }

  applyRevisionUpdate(revision: TranslationRevisionRecord): boolean {
    const nextCopy: TranslationRevisionRecord = { ...revision };
    const idx = this.storedRevisions.findIndex((r) => r.id === nextCopy.id);
    if (idx >= 0) {
      this.storedRevisions[idx] = nextCopy;
    } else {
      this.storedRevisions.push(nextCopy);
    }

    if (nextCopy.style !== this.getActiveStyle()) {
      return false;
    }

    const liveItems = this.collectLiveOccurrenceItems();
    const liveById = new Map<string, LiveOccurrenceItem>();
    const weakBoundMap = new Map<string, string>();
    for (const item of liveItems) {
      liveById.set(item.id, item);
      const boundId = this.weakBoundRevisionByElement.get(item.el);
      if (boundId) {
        weakBoundMap.set(item.id, boundId);
      }
    }

    const singleResult = resolveRevisionReattachment([nextCopy], liveItems, weakBoundMap);
    let matchedEl: HTMLElement | null = null;
    for (const [itemId] of singleResult.appliedByItemId.entries()) {
      const item = liveById.get(itemId);
      if (item) {
        matchedEl = item.el;
        break;
      }
    }

    if (matchedEl) {
      this.weakBoundRevisionByElement.set(matchedEl, nextCopy.id);
      this.appliedRevisionByElement.set(matchedEl, nextCopy);
      this.appliedElements.add(matchedEl);
      if (this.deps.state.mode !== 'off') {
        this.renderRevisionOnElement(matchedEl, nextCopy);
      }
    }

    this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: false });
    return matchedEl !== null;
  }

  removeRevisionById(revisionId: string): boolean {
    const trimmed = revisionId.trim();
    if (!trimmed) return false;

    const removedRecord = this.storedRevisions.find((r) => r.id === trimmed);
    const hadStored = removedRecord !== undefined;
    const hadUnapplied = this.unappliedRevisions.some((u) => u.revision.id === trimmed);
    let hadApplied = false;

    this.storedRevisions = this.storedRevisions.filter((r) => r.id !== trimmed);

    for (const el of Array.from(this.appliedElements)) {
      const applied = this.appliedRevisionByElement.get(el);
      const boundId = this.weakBoundRevisionByElement.get(el);
      if (applied?.id === trimmed || boundId === trimmed) {
        hadApplied = true;
        this.appliedElements.delete(el);
        this.appliedRevisionByElement.delete(el);
        this.weakBoundRevisionByElement.delete(el);
        this.restoreOriginalOnElement(el, removedRecord?.originalTranslation ?? applied?.originalTranslation);
      }
    }

    this.reconcileRevisions({ renderToLiveBlocks: false, restoreUnmatched: false });
    return hadStored || hadApplied || hadUnapplied;
  }

  private doesLiveDescriptorMatchCommitted(
    live: BlockOccurrenceDescriptor,
    committed: TranslationRevisionRecord,
  ): boolean {
    return (
      live.occurrenceKey === committed.occurrenceKey &&
      live.sectionPathHash === committed.sectionPathHash &&
      live.tagName === committed.tagName &&
      live.sourceHash === committed.sourceHash &&
      live.sourceRevision === committed.sourceRevision &&
      live.anchorContextHash === committed.anchorContextHash &&
      normalizeLiveText(live.sourceText) === normalizeLiveText(committed.sourceText)
    );
  }

  applyCommittedRebind(
    sourceRevisionId: string,
    committed: TranslationRevisionRecord,
    targetElement?: Element | null,
  ): CommittedRebindResult {
    const trimmedSourceId = sourceRevisionId.trim();
    if (!trimmedSourceId) {
      return { applied: false, reason: 'stale_target' };
    }
    const nextCopy: TranslationRevisionRecord = { ...committed };

    this.storedRevisions = this.storedRevisions.filter(
      (r) => r.id !== trimmedSourceId && r.id !== nextCopy.id,
    );
    this.storedRevisions.push(nextCopy);

    for (const el of Array.from(this.appliedElements)) {
      const applied = this.appliedRevisionByElement.get(el);
      const boundId = this.weakBoundRevisionByElement.get(el);
      if (applied?.id === trimmedSourceId || boundId === trimmedSourceId) {
        this.appliedElements.delete(el);
        this.appliedRevisionByElement.delete(el);
        this.weakBoundRevisionByElement.delete(el);
        if (
          el !== targetElement &&
          el.isConnected &&
          this.deps.renderer.getBlock(el)?.dataset.lrQualityStatus === 'user_revised'
        ) {
          this.restoreOriginalOnElement(el, applied?.originalTranslation);
        }
      }
    }

    if (nextCopy.style !== this.getActiveStyle()) {
      this.reconcileRevisions({ renderToLiveBlocks: false, restoreUnmatched: false });
      return { applied: false, reason: 'stale_target' };
    }

    const liveItems = this.collectLiveOccurrenceItems();
    let matchedEl: HTMLElement | null = null;

    if (targetElement !== undefined) {
      if (targetElement && targetElement.isConnected) {
        const liveItem = liveItems.find((item) => item.el === targetElement);
        if (liveItem && this.doesLiveDescriptorMatchCommitted(liveItem.descriptor, nextCopy)) {
          const existingApplied = this.appliedRevisionByElement.get(liveItem.el);
          if (!existingApplied || existingApplied.id === nextCopy.id) {
            matchedEl = liveItem.el;
          }
        }
        if (!matchedEl) {
          const reason: UnappliedRevisionEntry['reason'] = !liveItem
            ? 'not_found'
            : liveItem.descriptor.sourceHash !== nextCopy.sourceHash ||
                liveItem.descriptor.sourceRevision !== nextCopy.sourceRevision ||
                normalizeLiveText(liveItem.descriptor.sourceText) !==
                  normalizeLiveText(nextCopy.sourceText)
              ? 'source_changed'
              : 'anchor_context_mismatch';
          this.reconcileRevisions({
            renderToLiveBlocks: true,
            restoreUnmatched: false,
            forceUnapplied: { revision: nextCopy, reason },
          });
          return { applied: false, reason: 'stale_target' };
        }
      } else {
        this.reconcileRevisions({
          renderToLiveBlocks: true,
          restoreUnmatched: false,
          forceUnapplied: { revision: nextCopy, reason: 'not_found' },
        });
        return { applied: false, reason: 'stale_target' };
      }
    } else {
      const liveById = new Map<string, LiveOccurrenceItem>();
      const weakBoundMap = new Map<string, string>();
      for (const item of liveItems) {
        liveById.set(item.id, item);
        const boundId = this.weakBoundRevisionByElement.get(item.el);
        if (boundId) {
          weakBoundMap.set(item.id, boundId);
        }
      }
      const singleResult = resolveRevisionReattachment([nextCopy], liveItems, weakBoundMap);
      for (const [itemId] of singleResult.appliedByItemId.entries()) {
        const item = liveById.get(itemId);
        if (item) {
          matchedEl = item.el;
          break;
        }
      }
    }

    if (matchedEl) {
      this.weakBoundRevisionByElement.set(matchedEl, nextCopy.id);
      this.appliedRevisionByElement.set(matchedEl, nextCopy);
      this.appliedElements.add(matchedEl);
      if (this.deps.state.mode !== 'off') {
        this.renderRevisionOnElement(matchedEl, nextCopy);
      }
      this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: false });
      return { applied: true };
    }

    this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: false });
    return { applied: false, reason: 'stale_target' };
  }

  rebindUnappliedRevision(
    revisionId: string,
    targetOccurrenceKey: string,
  ): TranslationRevisionRecord | null {
    const trimmedId = revisionId.trim();
    const trimmedKey = targetOccurrenceKey.trim();
    if (!trimmedId || !trimmedKey) return null;

    const existing =
      this.unappliedRevisions.find((u) => u.revision.id === trimmedId)?.revision ??
      this.storedRevisions.find((r) => r.id === trimmedId);
    if (!existing) return null;

    const liveItems = this.collectLiveOccurrenceItems();
    const target = liveItems.find((item) => item.descriptor.occurrenceKey === trimmedKey);
    if (!target) return null;

    const nextId = buildRevisionId(existing.pageUrl, existing.style, target.descriptor.occurrenceKey);
    const savedOriginal = this.originalStateByElement.get(target.el);
    const currentBlock = this.deps.renderer.getBlock(target.el);
    const originalTranslation =
      savedOriginal?.text ??
      (currentBlock && currentBlock.dataset.lrQualityStatus !== 'user_revised'
        ? currentBlock.textContent ?? existing.originalTranslation
        : existing.originalTranslation);

    const rebound: TranslationRevisionRecord = {
      ...existing,
      id: nextId,
      occurrenceKey: target.descriptor.occurrenceKey,
      sectionPathHash: target.descriptor.sectionPathHash,
      tagName: target.descriptor.tagName,
      sourceHash: target.descriptor.sourceHash,
      duplicateOccurrenceIndex: target.descriptor.duplicateOccurrenceIndex,
      duplicateGroupSize: target.descriptor.duplicateGroupSize,
      sourceRevision: target.descriptor.sourceRevision,
      anchorContextHash: target.descriptor.anchorContextHash,
      sourceText: target.descriptor.sourceText,
      originalTranslation,
      updatedAt: Date.now(),
    };

    this.storedRevisions = this.storedRevisions.filter(
      (r) => r.id !== trimmedId && r.id !== rebound.id,
    );
    this.storedRevisions.push(rebound);

    this.weakBoundRevisionByElement.set(target.el, rebound.id);
    this.appliedRevisionByElement.set(target.el, rebound);
    this.appliedElements.add(target.el);

    if (this.deps.state.mode !== 'off') {
      this.renderRevisionOnElement(target.el, rebound);
    }

    this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: false });
    return { ...rebound };
  }

  handleElementRendered(
    sourceEl: HTMLElement,
    text: string,
    renderState: RenderTranslationStateWithProvenance,
  ): void {
    if (this.applyingRevisionOverlay) return;
    if (renderState.loading || renderState.streaming || renderState.isError) return;

    if (renderState.qualityStatus !== 'user_revised') {
      this.originalStateByElement.set(sourceEl, {
        text,
        enableHighlights: renderState.enableHighlights ?? true,
        acceptanceTier: renderState.acceptanceTier,
        qualityStatus: renderState.qualityStatus,
        conciseFallback: renderState.conciseFallback,
        ...(renderState.effectiveStyle ? { effectiveStyle: renderState.effectiveStyle } : {}),
        ...(renderState.providerFingerprint
          ? { providerFingerprint: renderState.providerFingerprint }
          : {}),
      });
    }

    if (this.storedRevisions.length === 0 || renderState.qualityStatus === 'user_revised') {
      return;
    }

    this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: false });
  }

  updateOriginalProvenance(
    sourceEl: HTMLElement,
    effectiveStyle?: TranslationStyle,
    providerFingerprint?: string,
  ): void {
    const saved = this.originalStateByElement.get(sourceEl);
    if (!saved) return;
    if (effectiveStyle) {
      saved.effectiveStyle = effectiveStyle;
    }
    const trimmedFp = providerFingerprint?.trim();
    if (trimmedFp) {
      saved.providerFingerprint = trimmedFp;
    }
  }

  handleDomMutated(): void {
    if (this.storedRevisions.length === 0 && this.unappliedRevisions.length === 0) {
      return;
    }
    this.reconcileRevisions({ renderToLiveBlocks: true, restoreUnmatched: true });
  }

  handleStyleChanged(): void {
    this.appliedElements.clear();
    this.appliedRevisionByElement = new WeakMap<HTMLElement, TranslationRevisionRecord>();
    if (this.storedRevisions.length === 0 && this.unappliedRevisions.length === 0) {
      return;
    }
    this.reconcileRevisions({ renderToLiveBlocks: false, restoreUnmatched: false });
  }

  buildFeedbackTarget(sourceEl: HTMLElement): BlockFeedbackTarget | null {
    if (!sourceEl.isConnected) return null;
    const liveItems = this.collectLiveOccurrenceItems();
    let descriptor = liveItems.find((item) => item.el === sourceEl)?.descriptor;
    if (!descriptor) {
      const fallbackText = normalizeLiveText(extractSourceText(sourceEl));
      if (!fallbackText) return null;
      descriptor = buildOccurrenceDescriptors([
        {
          id: 'fallback_0',
          sectionPath: '0',
          tagName: sourceEl.tagName.toLowerCase(),
          sourceText: fallbackText,
        },
      ])[0]?.descriptor;
    }
    if (!descriptor) return null;

    const block = this.deps.renderer.getBlock(sourceEl);
    const existingRevision = this.appliedRevisionByElement.get(sourceEl) ?? null;
    const currentTranslation = existingRevision?.revisedTranslation ?? (block?.textContent ?? '');
    const originalTranslation =
      this.originalStateByElement.get(sourceEl)?.text ??
      existingRevision?.originalTranslation ??
      currentTranslation;
    const effectiveStyle = readValidTranslationStyle(block?.dataset.lrEffectiveStyle);
    const providerFingerprint = block?.dataset.lrProviderFingerprint?.trim() || undefined;

    return {
      descriptor,
      currentTranslation,
      originalTranslation,
      style: this.getActiveStyle(),
      ...(effectiveStyle ? { effectiveStyle } : {}),
      ...(providerFingerprint ? { providerFingerprint } : {}),
      ...(block?.dataset.lrQualityStatus
        ? { qualityStatus: block.dataset.lrQualityStatus }
        : {}),
      existingRevision,
    };
  }

  requestBlockRevision(sourceEl: HTMLElement): void {
    const target = this.buildFeedbackTarget(sourceEl);
    if (target) {
      this.deps.onRequestBlockRevision?.(target);
    }
  }

  requestBlockErrorReport(sourceEl: HTMLElement): void {
    const target = this.buildFeedbackTarget(sourceEl);
    if (target) {
      this.deps.onRequestBlockErrorReport?.(target);
    }
  }

  resetForNavigation(): void {
    this.storedRevisions = [];
    this.weakBoundRevisionByElement = new WeakMap<HTMLElement, string>();
    this.originalStateByElement = new WeakMap<HTMLElement, SavedMachineState>();
    this.appliedRevisionByElement = new WeakMap<HTMLElement, TranslationRevisionRecord>();
    this.appliedElements.clear();
    this.emitUnappliedIfChanged([]);
  }
}
