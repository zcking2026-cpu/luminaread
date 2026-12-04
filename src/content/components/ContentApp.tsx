import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type {
  ScanVocabularyEntry,
  SelectionKind,
  TabWordView,
} from '../../shared/types/messages';
import type { ContentPublicSettings } from '../../shared/types/settings';
import { classifySelectionDetailed, normalizeLemma } from '../../shared/utils/text';
import { MAX_WORD_CHARS } from '../../shared/validation/limits';
import { useContentCommands, type ContentCommandHandler } from '../hooks/useContentCommands';
import { usePageNavigation } from '../hooks/usePageNavigation';
import { usePageTranslationController } from '../hooks/usePageTranslationController';
import {
  usePublicSettingsSync,
  type PublicSettingsSyncCallbacks,
} from '../hooks/usePublicSettingsSync';
import { isValidTabWordView, useWordEncounter } from '../hooks/useWordEncounter';
import { captureSelectionSnapshot, type SelectionSnapshot } from '../selection';
import {
  createTranslatorPort,
  type TranslatorCallbackProps,
} from '../translator-port';
import type { WordMarkClickPayload } from '../word-scanner';
import { ContentOverlays, type ActiveDialogState } from './ContentOverlays';
import type { BubbleMode } from './DialogBubble';
import { FloatingDock } from './FloatingDock';

export type { ContentCommandHandler } from '../hooks/useContentCommands';

export interface ContentAppProps extends TranslatorCallbackProps {
  initialSettings: ContentPublicSettings;
  registerCommandHandler?: (handler: ContentCommandHandler) => () => void;
  requireTrustedDockEvents?: boolean;
  onRunWordScan: (vocab: ScanVocabularyEntry[]) => number;
  onClearWordScan: () => void;
  onWordSolvedOnPage: (lemma: string) => void;
  registerMarkClickHandler: (cb: (payload: WordMarkClickPayload) => void) => void;
}

const SELECTION_TRIGGER_KEYS = new Set([
  'Shift',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

function mapSelectionKindToBubbleMode(kind: SelectionKind): BubbleMode {
  return kind === 'sentence' || kind === 'paragraph' ? 'sentence' : 'word';
}

/**
 * Slim coordinator component that composes settings sync, SPA navigation tracking,
 * page translation control, word encounter scanning, and runtime command routing,
 * and delegates overlay rendering to `ContentOverlays`.
 */
export function ContentApp(props: ContentAppProps) {
  const {
    initialSettings,
    registerCommandHandler,
    registerTranslatorCallbacks,
    requireTrustedDockEvents = true,
    onRunWordScan,
    onClearWordScan,
    onWordSolvedOnPage,
    registerMarkClickHandler,
  } = props;

  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const propsRef = useRef(props);
  propsRef.current = props;

  const translatorPort = useMemo(
    () => createTranslatorPort(() => propsRef.current),
    [],
  );

  const [selectionTrigger, setSelectionTrigger] = useState<SelectionSnapshot | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [dialogState, setDialogState] = useState<ActiveDialogState | null>(null);

  const settingsCallbacksRef = useRef<PublicSettingsSyncCallbacks | undefined>(undefined);
  const settingsSync = usePublicSettingsSync({
    initialSettings,
    callbacksRef: settingsCallbacksRef,
  });

  const onNavigateRef = useRef<((nextUrl: string) => void) | undefined>(undefined);
  const nav = usePageNavigation({ onNavigateRef });

  const translation = usePageTranslationController({
    translator: translatorPort,
    registerTranslatorCallbacks,
    mountedRef,
    activePageUrlRef: nav.activePageUrlRef,
    pageGenerationRef: nav.pageGenerationRef,
    syncPageUrlIfChanged: nav.syncPageUrlIfChanged,
    settingsRef: settingsSync.settingsRef,
    profileVersionRef: settingsSync.profileVersionRef,
    setPreferredTranslationModeSetting: settingsSync.setPreferredTranslationModeSetting,
    commitTranslationStyleRpc: settingsSync.commitTranslationStyleRpc,
    setHighlightKeyPointsSetting: settingsSync.setHighlightKeyPointsSetting,
    setScopedPreferenceSetting: settingsSync.setScopedPreferenceSetting,
  });

  const handleBeforeOpenEncounter = useCallback(() => {
    setSelectionTrigger(null);
    setDialogState(null);
  }, []);

  const wordEncounter = useWordEncounter({
    initialSettings,
    mountedRef,
    activePageUrlRef: nav.activePageUrlRef,
    pageGenerationRef: nav.pageGenerationRef,
    syncPageUrlIfChanged: nav.syncPageUrlIfChanged,
    onRunWordScan,
    onClearWordScan,
    onWordSolvedOnPage,
    registerMarkClickHandler,
    onBeforeOpenEncounter: handleBeforeOpenEncounter,
  });

  onNavigateRef.current = (nextUrl: string) => {
    translation.resetForNavigation(nextUrl);
    wordEncounter.closeEncounter();
    const activeSettings = settingsSync.settingsRef.current;
    if (!activeSettings.globalDoNotDisturb && !activeSettings.isCurrentDomainMuted) {
      onClearWordScan();
    }
    void wordEncounter.refreshWordScan(activeSettings);
    setDialogState(null);
    setSelectionTrigger(null);
    setSummaryOpen(false);
  };

  settingsCallbacksRef.current = {
    onClearMemoryCache: translation.clearMemoryCache,
    onSetBilingualStyle: translation.applyBilingualStyle,
    onSetHighlightKeyPoints: translation.applyHighlightKeyPoints,
    onSetTranslationStyle: translation.applyPassiveTranslationStyle,
    onSelectionTriggerDisabled: () => setSelectionTrigger(null),
    onDndOrMuteChanged: (next) => {
      void wordEncounter.refreshWordScan(next);
    },
    onProfileChanged: translation.handleProfileChanged,
  };

  const openDialogFromSnapshot = useCallback(
    async (snap: SelectionSnapshot | null, forcedMode?: BubbleMode) => {
      nav.syncPageUrlIfChanged();
      const startGen = nav.pageGenerationRef.current;
      const startUrl = nav.activePageUrlRef.current;
      setSelectionTrigger(null);
      wordEncounter.closeEncounter();

      const effectiveSnap: SelectionSnapshot = snap ?? {
        text: '',
        rect: {
          top: 90,
          left: Math.max(24, (window.innerWidth || 1280) / 2 - 220),
          bottom: 110,
          right: Math.max(24, (window.innerWidth || 1280) / 2 + 220),
          width: 440,
          height: 20,
        },
        sentence: '',
        paragraph: '',
        sourceUrl: window.location.href,
        sourceTitle: document.title || window.location.hostname,
      };

      const detectedKind: SelectionKind | undefined = effectiveSnap.text
        ? classifySelectionDetailed(effectiveSnap.text)
        : undefined;
      const mode: BubbleMode =
        forcedMode ?? (detectedKind ? mapSelectionKindToBubbleMode(detectedKind) : 'free');

      let existingWord: TabWordView | null = null;
      if (mode === 'word' && effectiveSnap.text) {
        const lemma = normalizeLemma(effectiveSnap.text).slice(0, MAX_WORD_CHARS);
        if (lemma) {
          try {
            const res = await sendBgMessage<TabWordView | null>({
              type: 'GET_WORD_FOR_TAB',
              lemma,
            });
            existingWord = isValidTabWordView(res) ? res : null;
          } catch {
            existingWord = null;
          }
        }
      }

      if (
        !mountedRef.current ||
        nav.syncPageUrlIfChanged() ||
        nav.pageGenerationRef.current !== startGen ||
        nav.activePageUrlRef.current !== startUrl
      ) {
        return;
      }
      setDialogState({
        snapshot: effectiveSnap,
        mode,
        selectionKind: detectedKind,
        existingWord,
      });
    },
    [nav, wordEncounter],
  );

  useEffect(() => {
    let touchTimer: ReturnType<typeof setTimeout> | null = null;

    const refreshTrigger = (target: Node | null) => {
      if (target instanceof Element && target.closest('#luminaread-root')) return;
      if (!settingsSync.settings.showSelectionTrigger) {
        setSelectionTrigger(null);
        return;
      }
      const snap = captureSelectionSnapshot(document);
      setSelectionTrigger(snap && snap.text.length >= 2 ? snap : null);
    };

    const onMouseUp = (e: MouseEvent) => refreshTrigger(e.target as Node | null);
    const onKeyUp = (e: KeyboardEvent) => {
      if (SELECTION_TRIGGER_KEYS.has(e.key)) {
        refreshTrigger(e.target as Node | null);
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest('#luminaread-root')) return;
      if (touchTimer) clearTimeout(touchTimer);
      touchTimer = setTimeout(() => {
        touchTimer = null;
        refreshTrigger(target);
      }, 60);
    };

    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('touchend', onTouchEnd);
    return () => {
      if (touchTimer) clearTimeout(touchTimer);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('touchend', onTouchEnd);
    };
  }, [settingsSync.settings.showSelectionTrigger]);

  useContentCommands({
    registerCommandHandler,
    onPublicSettingsUpdated: settingsSync.handlePublicSettingsUpdated,
    onGlossaryUpdated: translation.handleGlossaryUpdated,
    onOpenDialogBubble: () => {
      void openDialogFromSnapshot(captureSelectionSnapshot(document));
    },
    onSetTranslationMode: translation.applyTranslationMode,
    onToggleBilingual: translation.toggleBilingualFromCommand,
    onContinueLiveTranslation: translation.continueLiveFromCommand,
    onSetBilingualStyle: translation.applyBilingualStyle,
    getPageState: () => {
      nav.syncPageUrlIfChanged();
      const mode = translation.translationModeRef.current;
      const restore = translation.getEffectiveRestoreState();
      return {
        bilingualEnabled: mode !== 'off',
        translationMode: mode,
        scannedCount: wordEncounter.scannedCount,
        domain: nav.currentDomain,
        pageUrl: nav.activePageUrlRef.current,
        isCacheOnlyRestored: restore.isCacheOnlyRestored,
        uncachedRestoredCount: restore.uncachedCount,
      };
    },
    onRefreshWordScan: async () => {
      const { applied, settings: latest } =
        await settingsSync.syncPublicSettingsFromBackground({ skipWordScan: true });
      if (!mountedRef.current) return false;
      if (latest) {
        if (applied) {
          translation.applyBilingualStyle(latest.bilingualStyle);
        }
        void wordEncounter.refreshWordScan(settingsSync.settingsRef.current);
      }
      return true;
    },
  });

  const { settings } = settingsSync;
  const showDock = settings.showFloatingDock && !settings.isDockHiddenOnCurrentDomain;
  const activeModelLabel = settings.activeModelLabel.trim() || '未配置模型';

  return (
    <div className="lr-root" data-theme={settings.theme}>
      {showDock && (
        <FloatingDock
          mode={translation.translationMode}
          preferredMode={settings.preferredTranslationMode}
          translationStyle={settings.translationStyle}
          highlightKeyPoints={settings.highlightKeyPoints}
          persistScopedPreferences={settings.persistScopedPreferences}
          effectivePreferenceScope={settings.effectivePreferenceScope}
          topRatio={settings.floatingDockTopRatio}
          hasCachedTranslations={translation.hasCachedTranslations}
          isCacheOnlyRestored={translation.isCacheOnlyRestored}
          uncachedRestoredCount={translation.uncachedRestoredCount}
          unappliedRevisionCount={translation.unappliedRevisions.length}
          pageUsage={translation.pageUsage}
          usagePersistWarning={translation.usagePersistWarning}
          activeModelLabel={activeModelLabel}
          requireTrustedEvents={requireTrustedDockEvents}
          onCycleMode={translation.handleCycleTranslationMode}
          onSelectMode={translation.applyTranslationMode}
          onSelectTranslationStyle={(style) => void translation.handleSelectTranslationStyle(style)}
          onToggleHighlightKeyPoints={translation.handleToggleHighlightKeyPoints}
          onSelectPreferenceScope={(scope) => void translation.handleSelectPreferenceScope(scope)}
          onContinueLive={translation.handleContinueLive}
          onRetranslate={() => void translation.handleRetranslate()}
          onOpenArticleSummary={() => setSummaryOpen(true)}
          onOpenFreeAsk={() => void openDialogFromSnapshot(null, 'free')}
          onOpenStudyTab={(hash) => void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash })}
          onOpenUnappliedRevisions={translation.openUnappliedRevisionsModal}
          onHideOnSite={() => settingsSync.hideDockOnSite(nav.normalizedDomain)}
          onDragCommit={settingsSync.setFloatingDockTopRatio}
          onExpandChange={translation.handleDockExpandChange}
        />
      )}

      <ContentOverlays
        settings={settings}
        activePageUrl={nav.activePageUrlRef.current}
        activeModelLabel={activeModelLabel}
        selectionTrigger={selectionTrigger}
        dialogState={dialogState}
        activeEncounter={wordEncounter.encounter}
        summaryOpen={summaryOpen}
        feedbackModal={translation.feedbackModal}
        unappliedRevisions={translation.unappliedRevisions}
        glossaryEntries={translation.glossaryEntries}
        getLiveBlockDescriptors={translation.getLiveBlockDescriptors}
        syncPageUrlIfChanged={nav.syncPageUrlIfChanged}
        isPageStillCurrent={nav.isPageStillCurrent}
        getNavigationGeneration={() => nav.pageGenerationRef.current}
        onOpenDialogFromSnapshot={(snap, forcedMode) => {
          void openDialogFromSnapshot(snap, forcedMode);
        }}
        onCloseDialog={() => {
          setDialogState(null);
          void wordEncounter.refreshWordScan(settingsSync.settingsRef.current);
        }}
        onCloseSummary={() => setSummaryOpen(false)}
        onCloseFeedbackModal={translation.closeFeedbackModal}
        onUsageUpdated={translation.handleUsageUpdated}
        onEncounterSolved={wordEncounter.handleEncounterSolved}
        onEncounterMissed={wordEncounter.handleEncounterMissed}
        onCloseEncounter={wordEncounter.closeEncounter}
        onSaveRevision={translation.handleSaveRevision}
        onDeleteRevision={translation.handleDeleteRevision}
        onRebindUnappliedRevision={translation.handleRebindUnappliedRevision}
        onSubmitErrorReport={translation.handleSubmitErrorReport}
      />
    </div>
  );
}
