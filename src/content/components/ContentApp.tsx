import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openBgStream, sendBgMessage } from '../../shared/messaging';
import type {
  ScanVocabularyEntry,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../shared/types/messages';
import type { ContentPublicSettings } from '../../shared/types/settings';
import { classifySelection, normalizeLemma } from '../../shared/utils/text';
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
import { ArticleSummaryModal } from './ArticleSummaryModal';
import { DialogBubble, type BubbleMode } from './DialogBubble';
import { FloatingDock } from './FloatingDock';
import { SelectionTrigger } from './SelectionTrigger';
import { WordEncounterBubble } from './WordEncounterBubble';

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

/**
 * Slim coordinator component that composes settings sync, SPA navigation tracking,
 * page translation control, word encounter scanning, and runtime command routing,
 * and renders the Shadow DOM content UI surfaces.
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
  const [dialogState, setDialogState] = useState<{
    snapshot: SelectionSnapshot;
    mode: BubbleMode;
    existingWord: TabWordView | null;
  } | null>(null);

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

      const mode: BubbleMode =
        forcedMode ?? (effectiveSnap.text ? classifySelection(effectiveSnap.text) : 'free');

      let existingWord: TabWordView | null = null;
      if (mode === 'word' && effectiveSnap.text) {
        try {
          const res = await sendBgMessage<TabWordView | null>({
            type: 'GET_WORD_FOR_TAB',
            lemma: normalizeLemma(effectiveSnap.text),
          });
          existingWord = isValidTabWordView(res) ? res : null;
        } catch {
          existingWord = null;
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
      setDialogState({ snapshot: effectiveSnap, mode, existingWord });
    },
    [nav, wordEncounter],
  );

  // Listen to mouseup for optional unobtrusive selection trigger
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest('#luminaread-root')) return;
      if (!settingsSync.settings.showSelectionTrigger) {
        setSelectionTrigger(null);
        return;
      }
      const snap = captureSelectionSnapshot(document);
      if (snap && snap.text.length >= 2) {
        setSelectionTrigger(snap);
      } else {
        setSelectionTrigger(null);
      }
    };

    document.addEventListener('mouseup', onMouseUp);
    return () => document.removeEventListener('mouseup', onMouseUp);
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
  const activeEncounter = wordEncounter.encounter;

  return (
    <div className="lr-root" data-theme={settings.theme}>
      {showDock && (
        <FloatingDock
          mode={translation.translationMode}
          preferredMode={settings.preferredTranslationMode}
          translationStyle={settings.translationStyle}
          highlightKeyPoints={settings.highlightKeyPoints}
          topRatio={settings.floatingDockTopRatio}
          hasCachedTranslations={translation.hasCachedTranslations}
          isCacheOnlyRestored={translation.isCacheOnlyRestored}
          uncachedRestoredCount={translation.uncachedRestoredCount}
          pageUsage={translation.pageUsage}
          usagePersistWarning={translation.usagePersistWarning}
          activeModelLabel={activeModelLabel}
          requireTrustedEvents={requireTrustedDockEvents}
          onCycleMode={translation.handleCycleTranslationMode}
          onSelectMode={translation.applyTranslationMode}
          onSelectTranslationStyle={(style) => void translation.handleSelectTranslationStyle(style)}
          onToggleHighlightKeyPoints={translation.handleToggleHighlightKeyPoints}
          onContinueLive={translation.handleContinueLive}
          onRetranslate={() => void translation.handleRetranslate()}
          onOpenArticleSummary={() => setSummaryOpen(true)}
          onHideOnSite={() => settingsSync.hideDockOnSite(nav.normalizedDomain)}
          onDragCommit={settingsSync.setFloatingDockTopRatio}
          onExpandChange={translation.handleDockExpandChange}
        />
      )}

      {selectionTrigger && !dialogState && !activeEncounter && (
        <SelectionTrigger
          rect={selectionTrigger.rect}
          onActivate={() => void openDialogFromSnapshot(selectionTrigger)}
          onQuickTranslate={() => void openDialogFromSnapshot(selectionTrigger, 'translate')}
        />
      )}

      {dialogState && (
        <DialogBubble
          snapshot={dialogState.snapshot}
          initialMode={dialogState.mode}
          autoSave={settings.autoSaveLookups}
          translationStyle={settings.translationStyle}
          highlightKeyPoints={settings.highlightKeyPoints}
          existingWord={dialogState.existingWord}
          onClose={() => {
            setDialogState(null);
            void wordEncounter.refreshWordScan(settingsSync.settingsRef.current);
          }}
          onOpenSettings={() => {
            void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' });
          }}
          isPageStillCurrent={nav.isPageStillCurrent}
          getNavigationGeneration={() => nav.pageGenerationRef.current}
          openStream={(req, callbacks) => {
            if (nav.syncPageUrlIfChanged()) {
              return { abort() {} };
            }
            return openBgStream(req, callbacks);
          }}
          onUsageUpdated={translation.handleUsageUpdated}
          onSaveWordSense={(input) =>
            sendBgMessage<TabWordSaveReceipt>({
              type: 'UPSERT_WORD_SENSE',
              input,
            })
          }
          onSaveSentence={(input) =>
            sendBgMessage<TabSentenceSaveReceipt>({
              type: 'UPSERT_SENTENCE',
              input,
            })
          }
          onUndoTabSave={async (undoToken) => {
            await sendBgMessage({ type: 'UNDO_TAB_SAVE', undoToken });
          }}
        />
      )}

      {activeEncounter && (
        <WordEncounterBubble
          wordView={activeEncounter.wordView}
          encounterSentence={activeEncounter.sentence}
          wordForm={activeEncounter.wordForm}
          anchorRect={activeEncounter.rect}
          onSolved={wordEncounter.handleEncounterSolved}
          onMissed={wordEncounter.handleEncounterMissed}
          onReExplainWithAi={(wordForm, sentence) => {
            const snap: SelectionSnapshot = {
              text: wordForm,
              rect: {
                top: activeEncounter.rect.top,
                left: activeEncounter.rect.left,
                bottom: activeEncounter.rect.bottom,
                right: activeEncounter.rect.right,
                width: activeEncounter.rect.width,
                height: activeEncounter.rect.height,
              },
              sentence,
              paragraph: sentence,
              sourceUrl: window.location.href,
              sourceTitle: document.title || window.location.hostname,
            };
            void openDialogFromSnapshot(snap, 'word');
          }}
          onClose={wordEncounter.closeEncounter}
        />
      )}

      {summaryOpen && (
        <ArticleSummaryModal
          openStream={(req, cbs) => (nav.syncPageUrlIfChanged() ? { abort() {} } : openBgStream(req, cbs))}
          isPageStillCurrent={nav.isPageStillCurrent}
          getNavigationGeneration={() => nav.pageGenerationRef.current}
          onClose={() => setSummaryOpen(false)}
          onOpenSettings={() => void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' })}
          onUsageUpdated={translation.handleUsageUpdated}
        />
      )}
    </div>
  );
}
