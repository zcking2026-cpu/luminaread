import type {
  BlockFeedbackTarget,
  BlockOccurrenceDescriptor,
  GlossarySnapshot,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../shared/types/context';
import type { PageTranslationMode } from '../shared/types/messages';
import type {
  BilingualStyle,
  PreferredPageTranslationMode,
  TranslationStyle,
} from '../shared/types/settings';
import type {
  BatchUsageCallbackPayload,
  CommittedRebindResult,
  ForcedRetranslateIntent,
  ManualRebindCandidate,
} from './bilingual-translator';

export type { CommittedRebindResult, ManualRebindCandidate };

export type ReboundRevisionOutcome = TranslationRevisionRecord & {
  readonly rebindApplyResult?: CommittedRebindResult;
};

export interface TranslatorRestoreState {
  isCacheOnlyRestored: boolean;
  uncachedCount: number;
}

export interface TranslatorCallbacks {
  onRestoreStateChange: (state: TranslatorRestoreState) => void;
  onBatchSettled: (info: BatchUsageCallbackPayload) => void;
  onRequestBlockRevision?: (target: BlockFeedbackTarget) => void;
  onRequestBlockErrorReport?: (target: BlockFeedbackTarget) => void;
  onUnappliedRevisionsChange?: (entries: UnappliedRevisionEntry[]) => void;
}

/**
 * Structural abstraction over BilingualTranslator lifecycle methods used by
 * ContentApp and its controller hooks.
 */
export interface TranslatorPort {
  getMode(): PageTranslationMode;
  isEnabled(): boolean;
  getRestoreState(): TranslatorRestoreState;
  setMode(mode: PageTranslationMode): void;
  toggle(preferred?: PreferredPageTranslationMode): PageTranslationMode;
  setStyle(style: BilingualStyle): void;
  setTranslationStyle(
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ): void;
  setHighlightKeyPoints(enabled: boolean): void;
  restoreCachedMode(mode: PreferredPageTranslationMode): void;
  continueLiveTranslation(): void;
  retranslateCurrentPage(
    targetMode: PreferredPageTranslationMode,
    intent?: ForcedRetranslateIntent,
  ): void;
  clearMemoryCache(): void;
  applyGlossarySnapshot?(snapshot: GlossarySnapshot): void;
  handleGlossaryUpdated?(glossaryRevision: number, affectedTerms: string[]): void;
  applyPageRevisions?(revisions: TranslationRevisionRecord[]): UnappliedRevisionEntry[];
  applyRevisionUpdate?(revision: TranslationRevisionRecord): boolean;
  removeRevisionById?(revisionId: string): boolean;
  rebindUnappliedRevision?(
    revisionId: string,
    targetOccurrenceKey: string,
  ): TranslationRevisionRecord | null;
  applyCommittedRebind?(
    sourceRevisionId: string,
    committed: TranslationRevisionRecord,
    targetElement?: Element | null,
  ): CommittedRebindResult;
  getUnappliedRevisions?(): UnappliedRevisionEntry[];
  getLiveBlockDescriptors?(): BlockOccurrenceDescriptor[];
  getManualRebindCandidates?(): ManualRebindCandidate[];
  resetForNavigation(): void;
  destroy?(): void;
}

export interface TranslatorCallbackProps {
  translator?: TranslatorPort;
  onToggleBilingual?: (preferred?: PreferredPageTranslationMode) => boolean;
  isBilingualEnabled?: () => boolean;
  onSetTranslationMode?: (mode: PageTranslationMode) => void;
  getTranslationMode?: () => PageTranslationMode;
  onSetBilingualStyle?: (style: BilingualStyle) => void;
  onSetTranslationStyle?: (
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ) => void;
  onSetHighlightKeyPoints?: (enabled: boolean) => void;
  onRestoreCachedMode?: (mode: PreferredPageTranslationMode) => void;
  onContinueLiveTranslation?: () => void;
  onRetranslatePage?: (
    mode: PreferredPageTranslationMode,
    intent?: ForcedRetranslateIntent,
  ) => void;
  onClearMemoryCache?: () => void;
  onApplyGlossarySnapshot?: (snapshot: GlossarySnapshot) => void;
  onGlossaryUpdated?: (glossaryRevision: number, affectedTerms: string[]) => void;
  onApplyPageRevisions?: (revisions: TranslationRevisionRecord[]) => UnappliedRevisionEntry[];
  onApplyRevisionUpdate?: (revision: TranslationRevisionRecord) => boolean;
  onRemoveRevisionById?: (revisionId: string) => boolean;
  onRebindUnappliedRevision?: (
    revisionId: string,
    targetOccurrenceKey: string,
  ) => TranslationRevisionRecord | null;
  onApplyCommittedRebind?: (
    sourceRevisionId: string,
    committed: TranslationRevisionRecord,
    targetElement?: Element | null,
  ) => CommittedRebindResult;
  getUnappliedRevisions?: () => UnappliedRevisionEntry[];
  getLiveBlockDescriptors?: () => BlockOccurrenceDescriptor[];
  getManualRebindCandidates?: () => ManualRebindCandidate[];
  onResetForNavigation?: () => void;
  getRestoreState?: () => TranslatorRestoreState;
  registerTranslatorCallbacks?: (cbs: TranslatorCallbacks) => () => void;
}

export interface ResolvedTranslatorPort extends TranslatorPort {
  readExternalRestoreState(): TranslatorRestoreState | undefined;
}

const EMPTY_RESTORE_STATE: TranslatorRestoreState = {
  isCacheOnlyRestored: false,
  uncachedCount: 0,
};

/**
 * Resolves either a direct TranslatorPort instance or legacy callback props
 * from ContentAppProps into a uniform TranslatorPort adapter.
 */
export function createTranslatorPort(
  getProps: () => TranslatorCallbackProps,
): ResolvedTranslatorPort {
  const port: ResolvedTranslatorPort = {
    getMode() {
      const props = getProps();
      if (props.translator) return props.translator.getMode();
      return props.getTranslationMode?.() ?? (props.isBilingualEnabled?.() ? 'bilingual' : 'off');
    },

    isEnabled() {
      const props = getProps();
      if (props.translator) return props.translator.isEnabled();
      return (
        props.isBilingualEnabled?.() ??
        (props.getTranslationMode ? props.getTranslationMode() !== 'off' : false)
      );
    },

    getRestoreState() {
      const props = getProps();
      return (
        props.translator?.getRestoreState() ??
        props.getRestoreState?.() ??
        EMPTY_RESTORE_STATE
      );
    },

    readExternalRestoreState() {
      const props = getProps();
      return props.translator ? props.translator.getRestoreState() : props.getRestoreState?.();
    },

    setMode(nextMode: PageTranslationMode) {
      const props = getProps();
      if (props.translator) {
        props.translator.setMode(nextMode);
        return;
      }
      if (props.onSetTranslationMode) {
        props.onSetTranslationMode(nextMode);
        return;
      }
      if (props.onToggleBilingual) {
        if (props.isBilingualEnabled) {
          const currentlyEnabled = props.isBilingualEnabled();
          if ((nextMode !== 'off') !== currentlyEnabled) {
            props.onToggleBilingual(nextMode === 'off' ? undefined : nextMode);
          }
        } else {
          props.onToggleBilingual(nextMode === 'off' ? undefined : nextMode);
        }
      }
    },

    toggle(preferred?: PreferredPageTranslationMode) {
      const props = getProps();
      if (props.translator) return props.translator.toggle(preferred);
      const current = port.getMode();
      const next: PageTranslationMode = current === 'off' ? (preferred ?? 'bilingual') : 'off';
      port.setMode(next);
      return next;
    },

    setStyle(style: BilingualStyle) {
      const props = getProps();
      if (props.translator) {
        props.translator.setStyle(style);
        return;
      }
      props.onSetBilingualStyle?.(style);
    },

    setTranslationStyle(
      style: TranslationStyle,
      options?: { allowLiveFromCacheOnly?: boolean },
    ) {
      const props = getProps();
      if (props.translator) {
        props.translator.setTranslationStyle(style, options);
        return;
      }
      props.onSetTranslationStyle?.(style, options);
    },

    setHighlightKeyPoints(enabled: boolean) {
      const props = getProps();
      if (props.translator) {
        props.translator.setHighlightKeyPoints(enabled);
        return;
      }
      props.onSetHighlightKeyPoints?.(enabled);
    },

    restoreCachedMode(mode: PreferredPageTranslationMode) {
      const props = getProps();
      if (props.translator) {
        props.translator.restoreCachedMode(mode);
        return;
      }
      props.onRestoreCachedMode?.(mode);
    },

    continueLiveTranslation() {
      const props = getProps();
      if (props.translator) {
        props.translator.continueLiveTranslation();
        return;
      }
      props.onContinueLiveTranslation?.();
    },

    retranslateCurrentPage(
      targetMode: PreferredPageTranslationMode,
      intent?: ForcedRetranslateIntent,
    ) {
      const props = getProps();
      if (props.translator) {
        props.translator.retranslateCurrentPage(targetMode, intent);
        return;
      }
      props.onRetranslatePage?.(targetMode, intent);
    },

    clearMemoryCache() {
      const props = getProps();
      if (props.translator) {
        props.translator.clearMemoryCache();
        return;
      }
      props.onClearMemoryCache?.();
    },

    applyGlossarySnapshot(snapshot: GlossarySnapshot) {
      const props = getProps();
      if (props.translator) {
        props.translator.applyGlossarySnapshot?.(snapshot);
        return;
      }
      props.onApplyGlossarySnapshot?.(snapshot);
    },

    handleGlossaryUpdated(glossaryRevision: number, affectedTerms: string[]) {
      const props = getProps();
      if (props.translator) {
        props.translator.handleGlossaryUpdated?.(glossaryRevision, affectedTerms);
        return;
      }
      props.onGlossaryUpdated?.(glossaryRevision, affectedTerms);
    },

    applyPageRevisions(revisions: TranslationRevisionRecord[]) {
      const props = getProps();
      if (props.translator) {
        return props.translator.applyPageRevisions?.(revisions) ?? [];
      }
      return props.onApplyPageRevisions?.(revisions) ?? [];
    },

    applyRevisionUpdate(revision: TranslationRevisionRecord) {
      const props = getProps();
      if (props.translator) {
        return props.translator.applyRevisionUpdate?.(revision) ?? false;
      }
      return props.onApplyRevisionUpdate?.(revision) ?? false;
    },

    removeRevisionById(revisionId: string) {
      const props = getProps();
      if (props.translator) {
        return props.translator.removeRevisionById?.(revisionId) ?? false;
      }
      return props.onRemoveRevisionById?.(revisionId) ?? false;
    },

    rebindUnappliedRevision(revisionId: string, targetOccurrenceKey: string) {
      const props = getProps();
      if (props.translator) {
        return props.translator.rebindUnappliedRevision?.(revisionId, targetOccurrenceKey) ?? null;
      }
      return props.onRebindUnappliedRevision?.(revisionId, targetOccurrenceKey) ?? null;
    },

    applyCommittedRebind(
      sourceRevisionId: string,
      committed: TranslationRevisionRecord,
      targetElement?: Element | null,
    ): CommittedRebindResult {
      const props = getProps();
      if (props.translator) {
        if (props.translator.applyCommittedRebind) {
          return props.translator.applyCommittedRebind(sourceRevisionId, committed, targetElement);
        }
        props.translator.removeRevisionById?.(sourceRevisionId);
        const applied = props.translator.applyRevisionUpdate?.(committed) ?? false;
        return applied ? { applied: true } : { applied: false, reason: 'stale_target' };
      }
      if (props.onApplyCommittedRebind) {
        return props.onApplyCommittedRebind(sourceRevisionId, committed, targetElement);
      }
      props.onRemoveRevisionById?.(sourceRevisionId);
      const applied = props.onApplyRevisionUpdate?.(committed) ?? false;
      return applied ? { applied: true } : { applied: false, reason: 'stale_target' };
    },

    getUnappliedRevisions() {
      const props = getProps();
      if (props.translator) {
        return props.translator.getUnappliedRevisions?.() ?? [];
      }
      return props.getUnappliedRevisions?.() ?? [];
    },

    getLiveBlockDescriptors() {
      const props = getProps();
      if (props.translator) {
        return props.translator.getLiveBlockDescriptors?.() ?? [];
      }
      return props.getLiveBlockDescriptors?.() ?? [];
    },

    getManualRebindCandidates() {
      const props = getProps();
      if (props.translator) {
        return props.translator.getManualRebindCandidates?.() ?? [];
      }
      return props.getManualRebindCandidates?.() ?? [];
    },

    resetForNavigation() {
      const props = getProps();
      if (props.translator) {
        props.translator.resetForNavigation();
        return;
      }
      props.onResetForNavigation?.();
    },

    destroy() {
      const props = getProps();
      props.translator?.destroy?.();
    },
  };

  return port;
}
