import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type {
  BlockFeedbackTarget,
  BlockOccurrenceDescriptor,
  GlossarySnapshot,
  TranslationErrorReportInput,
  TranslationRevisionInput,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
  UserGlossaryEntry,
} from '../../shared/types/context';
import type { ContentPageTranslationStateView, PageTranslationMode } from '../../shared/types/messages';
import type {
  BilingualStyle,
  ContentPublicSettings,
  PreferenceScope,
  PreferredPageTranslationMode,
  TranslationStyle,
} from '../../shared/types/settings';
import type { SetScopedPreferenceParams } from './usePublicSettingsSync';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../../shared/types/usage';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_PAGE_TITLE_CHARS } from '../../shared/validation/limits';
import type { ForcedRetranslateIntent } from '../bilingual-translator';
import type {
  CommittedRebindResult,
  ReboundRevisionOutcome,
  ResolvedTranslatorPort,
  TranslatorCallbacks,
  TranslatorRestoreState,
} from '../translator-port';

export interface BlockFeedbackModalState {
  mode: 'revision' | 'error_report';
  target: BlockFeedbackTarget | null;
}

export interface UsePageTranslationControllerOptions {
  translator: ResolvedTranslatorPort;
  registerTranslatorCallbacks?: (cbs: TranslatorCallbacks) => () => void;
  mountedRef: MutableRefObject<boolean>;
  activePageUrlRef: MutableRefObject<string>;
  pageGenerationRef: MutableRefObject<number>;
  syncPageUrlIfChanged: () => boolean;
  settingsRef: MutableRefObject<ContentPublicSettings>;
  profileVersionRef: MutableRefObject<number>;
  setPreferredTranslationModeSetting: (mode: PreferredPageTranslationMode) => void;
  commitTranslationStyleRpc: (
    style: TranslationStyle,
    isPageStillCurrent: () => boolean,
  ) => Promise<TranslationStyle | null>;
  setHighlightKeyPointsSetting: (enabled: boolean) => void;
  setScopedPreferenceSetting?: (params: SetScopedPreferenceParams) => Promise<void>;
}

function isValidPageUsageSummary(val: unknown): val is PageUsageSummary {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as PageUsageSummary).totalTokens === 'number' &&
    typeof (val as PageUsageSummary).pricingStatus === 'string'
  );
}

function isValidPageStateSnapshot(val: unknown): val is ContentPageTranslationStateView {
  if (typeof val !== 'object' || val === null) return false;
  const candidate = val as Record<string, unknown>;
  return (
    (candidate.mode === 'off' ||
      candidate.mode === 'bilingual' ||
      candidate.mode === 'chinese' ||
      candidate.mode === 'annotated') &&
    typeof candidate.hasLiveCache === 'boolean' &&
    typeof candidate.matchesActiveProvider === 'boolean' &&
    (candidate.liveCacheCount === undefined || typeof candidate.liveCacheCount === 'number') &&
    (candidate.updatedAt === undefined || typeof candidate.updatedAt === 'number')
  );
}

function isValidGlossarySnapshot(val: unknown): val is GlossarySnapshot {
  if (typeof val !== 'object' || val === null) return false;
  const candidate = val as Record<string, unknown>;
  return (
    typeof candidate.glossaryRevision === 'number' &&
    Number.isFinite(candidate.glossaryRevision) &&
    Array.isArray(candidate.entries)
  );
}

/**
 * Controls the page translation mode state machine (`off` | `bilingual` | `chinese`),
 * zero-token cache-only auto-restore, style/highlight updates, forced retranslation,
 * and per-page usage summary + persistence warning state.
 */
export function usePageTranslationController({
  translator,
  registerTranslatorCallbacks,
  mountedRef,
  activePageUrlRef,
  pageGenerationRef,
  syncPageUrlIfChanged,
  settingsRef,
  profileVersionRef,
  setPreferredTranslationModeSetting,
  commitTranslationStyleRpc,
  setHighlightKeyPointsSetting,
  setScopedPreferenceSetting,
}: UsePageTranslationControllerOptions) {
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>(() =>
    translator.getMode(),
  );
  const translationModeRef = useRef<PageTranslationMode>(translationMode);

  const [isCacheOnlyRestored, setIsCacheOnlyRestored] = useState(
    () => translator.getRestoreState().isCacheOnlyRestored,
  );
  const [uncachedRestoredCount, setUncachedRestoredCount] = useState(
    () => translator.getRestoreState().uncachedCount,
  );
  const isCacheOnlyRestoredRef = useRef<boolean>(isCacheOnlyRestored);
  const uncachedRestoredCountRef = useRef<number>(uncachedRestoredCount);

  const [hasCachedTranslations, setHasCachedTranslations] = useState(false);
  const [pageUsage, setPageUsage] = useState<PageUsageSummary>(() =>
    createEmptyPageUsageSummary(activePageUrlRef.current),
  );
  const [usagePersistWarning, setUsagePersistWarning] = useState(false);
  const [feedbackModal, setFeedbackModal] = useState<BlockFeedbackModalState | null>(null);
  const [unappliedRevisions, setUnappliedRevisions] = useState<UnappliedRevisionEntry[]>([]);
  const [glossaryEntries, setGlossaryEntries] = useState<UserGlossaryEntry[]>([]);

  const intentSeqRef = useRef<number>(0);
  const pendingAutoRestoreBaselineIntentRef = useRef<number | null>(null);
  const autoRestorePendingRef = useRef<boolean>(false);
  const offRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const commitTranslationMode = useCallback((nextMode: PageTranslationMode) => {
    translationModeRef.current = nextMode;
    setTranslationMode(nextMode);
  }, []);

  const commitRestoreCounts = useCallback((cacheOnly: boolean, uncachedCount: number) => {
    isCacheOnlyRestoredRef.current = cacheOnly;
    uncachedRestoredCountRef.current = uncachedCount;
    setIsCacheOnlyRestored(cacheOnly);
    setUncachedRestoredCount(uncachedCount);
  }, []);

  const bumpUserModeIntent = useCallback(() => {
    intentSeqRef.current += 1;
    autoRestorePendingRef.current = false;
    pendingAutoRestoreBaselineIntentRef.current = null;
  }, []);

  const refreshPageUsage = useCallback(
    async (
      targetUrl: string = activePageUrlRef.current,
      expectedGen: number = pageGenerationRef.current,
    ) => {
      if (!targetUrl) return;
      try {
        const summary = await sendBgMessage<PageUsageSummary>({
          type: 'GET_PAGE_USAGE',
          pageUrl: targetUrl,
        });
        if (
          mountedRef.current &&
          pageGenerationRef.current === expectedGen &&
          normalizePageUrl(window.location.href) === targetUrl &&
          isValidPageUsageSummary(summary)
        ) {
          setPageUsage(summary);
        }
      } catch {
        // Ignore transient background errors
      }
    },
    [activePageUrlRef, mountedRef, pageGenerationRef],
  );

  const refreshGlossarySnapshot = useCallback(
    async (
      targetUrl: string = activePageUrlRef.current,
      expectedGen: number = pageGenerationRef.current,
    ) => {
      if (!targetUrl) return;
      try {
        const snapshot = await sendBgMessage<GlossarySnapshot>({
          type: 'GET_GLOSSARY_SNAPSHOT',
          pageUrl: targetUrl,
        });
        if (
          mountedRef.current &&
          pageGenerationRef.current === expectedGen &&
          normalizePageUrl(window.location.href) === targetUrl &&
          isValidGlossarySnapshot(snapshot)
        ) {
          setGlossaryEntries(snapshot.entries);
          translator.applyGlossarySnapshot?.(snapshot);
        }
      } catch {
        // Ignore transient background errors
      }
    },
    [activePageUrlRef, mountedRef, pageGenerationRef, translator],
  );

  const handleGlossaryUpdated = useCallback(
    (glossaryRevision: number, affectedTerms: string[]) => {
      translator.handleGlossaryUpdated?.(glossaryRevision, affectedTerms);
      void refreshGlossarySnapshot(activePageUrlRef.current, pageGenerationRef.current);
    },
    [activePageUrlRef, pageGenerationRef, refreshGlossarySnapshot, translator],
  );

  const refreshPageRevisions = useCallback(
    async (
      targetUrl: string = activePageUrlRef.current,
      style: TranslationStyle = settingsRef.current.translationStyle,
      expectedGen: number = pageGenerationRef.current,
    ) => {
      if (!targetUrl) return;
      try {
        const revisions = await sendBgMessage<TranslationRevisionRecord[]>({
          type: 'LIST_PAGE_REVISIONS',
          pageUrl: targetUrl,
          style,
        });
        if (
          !mountedRef.current ||
          pageGenerationRef.current !== expectedGen ||
          normalizePageUrl(window.location.href) !== targetUrl ||
          settingsRef.current.translationStyle !== style ||
          !Array.isArray(revisions)
        ) {
          return;
        }
        const unapplied = translator.applyPageRevisions?.(revisions);
        if (Array.isArray(unapplied)) {
          setUnappliedRevisions(unapplied);
        }
      } catch {
        // Ignore transient background errors
      }
    },
    [activePageUrlRef, mountedRef, pageGenerationRef, settingsRef, translator],
  );

  const loadPageStateAndUsage = useCallback(
    async (targetUrl: string, options?: { baselineIntentVersion?: number }) => {
      const startGen = pageGenerationRef.current;
      const isFreshPageLookup = options?.baselineIntentVersion === undefined;
      const baselineIntent = options?.baselineIntentVersion ?? intentSeqRef.current;
      const startProfileVersion = profileVersionRef.current;
      const capturedStyle = settingsRef.current.translationStyle;
      if (!targetUrl) {
        if (isFreshPageLookup) {
          autoRestorePendingRef.current = false;
          pendingAutoRestoreBaselineIntentRef.current = null;
        }
        return;
      }
      if (isFreshPageLookup) {
        pendingAutoRestoreBaselineIntentRef.current = baselineIntent;
      }
      autoRestorePendingRef.current = true;

      void refreshGlossarySnapshot(targetUrl, startGen);

      void sendBgMessage<PageUsageSummary>({
        type: 'GET_PAGE_USAGE',
        pageUrl: targetUrl,
      })
        .then((summary) => {
          if (
            mountedRef.current &&
            pageGenerationRef.current === startGen &&
            normalizePageUrl(window.location.href) === targetUrl &&
            isValidPageUsageSummary(summary)
          ) {
            setPageUsage(summary);
          }
        })
        .catch(() => {});

      void sendBgMessage<ContentPageTranslationStateView | null>({
        type: 'GET_PAGE_TRANSLATION_STATE',
        pageUrl: targetUrl,
        translationStyle: capturedStyle,
      })
        .then((state) => {
          if (
            !mountedRef.current ||
            pageGenerationRef.current !== startGen ||
            normalizePageUrl(window.location.href) !== targetUrl ||
            profileVersionRef.current !== startProfileVersion
          ) {
            return;
          }
          autoRestorePendingRef.current = false;
          pendingAutoRestoreBaselineIntentRef.current = null;
          const validState = isValidPageStateSnapshot(state) ? state : null;
          setHasCachedTranslations(Boolean(validState?.hasLiveCache));

          if (
            intentSeqRef.current === baselineIntent &&
            settingsRef.current.autoRestorePageTranslation &&
            validState &&
            validState.mode !== 'off' &&
            validState.matchesActiveProvider &&
            validState.hasLiveCache
          ) {
            translator.restoreCachedMode(validState.mode);
            commitTranslationMode(validState.mode);
            commitRestoreCounts(true, 0);
            void refreshPageRevisions(targetUrl, capturedStyle, startGen);
          }
        })
        .catch(() => {
          if (
            mountedRef.current &&
            pageGenerationRef.current === startGen &&
            normalizePageUrl(window.location.href) === targetUrl &&
            profileVersionRef.current === startProfileVersion
          ) {
            autoRestorePendingRef.current = false;
            pendingAutoRestoreBaselineIntentRef.current = null;
          }
        });
    },
    [
      activePageUrlRef,
      commitRestoreCounts,
      commitTranslationMode,
      mountedRef,
      pageGenerationRef,
      profileVersionRef,
      refreshGlossarySnapshot,
      refreshPageRevisions,
      settingsRef,
      translator,
    ],
  );

  const handleUsageUpdated = useCallback(
    (info?: { usagePersisted?: boolean; hadError?: boolean; fromPageTranslation?: boolean }) => {
      if (info?.usagePersisted === false) {
        setUsagePersistWarning(true);
      } else if (info?.usagePersisted === true) {
        setUsagePersistWarning(false);
      }
      if (info?.fromPageTranslation && !info?.hadError && translationModeRef.current !== 'off') {
        setHasCachedTranslations(true);
      }
      void refreshPageUsage(activePageUrlRef.current, pageGenerationRef.current);
    },
    [activePageUrlRef, pageGenerationRef, refreshPageUsage],
  );

  const resetForNavigation = useCallback(
    (nextUrl: string) => {
      if (offRefreshTimerRef.current) {
        clearTimeout(offRefreshTimerRef.current);
        offRefreshTimerRef.current = null;
      }

      bumpUserModeIntent();
      translator.resetForNavigation();
      commitTranslationMode('off');
      commitRestoreCounts(false, 0);
      setHasCachedTranslations(false);
      setUsagePersistWarning(false);
      setFeedbackModal(null);
      setUnappliedRevisions([]);
      setGlossaryEntries([]);
      setPageUsage(createEmptyPageUsageSummary(nextUrl));

      void loadPageStateAndUsage(nextUrl);
    },
    [
      bumpUserModeIntent,
      commitRestoreCounts,
      commitTranslationMode,
      loadPageStateAndUsage,
      translator,
    ],
  );

  const handleProfileChanged = useCallback(() => {
    const baselineIntent = pendingAutoRestoreBaselineIntentRef.current;
    if (
      autoRestorePendingRef.current &&
      translationModeRef.current === 'off' &&
      activePageUrlRef.current &&
      baselineIntent !== null &&
      intentSeqRef.current === baselineIntent
    ) {
      void loadPageStateAndUsage(activePageUrlRef.current, {
        baselineIntentVersion: baselineIntent,
      });
    }
  }, [activePageUrlRef, loadPageStateAndUsage]);

  // Initial page state auto-restore and usage load on mount
  useEffect(() => {
    void loadPageStateAndUsage(activePageUrlRef.current);
    return () => {
      if (offRefreshTimerRef.current) {
        clearTimeout(offRefreshTimerRef.current);
        offRefreshTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Register translator restore/usage/feedback callbacks when wired from content entrypoint
  useEffect(() => {
    if (!registerTranslatorCallbacks) return;
    return registerTranslatorCallbacks({
      onRestoreStateChange: (s) => {
        commitRestoreCounts(s.isCacheOnlyRestored, s.uncachedCount);
      },
      onBatchSettled: (info) => {
        handleUsageUpdated({ ...info, fromPageTranslation: true });
      },
      onRequestBlockRevision: (target) => {
        setFeedbackModal({ mode: 'revision', target });
      },
      onRequestBlockErrorReport: (target) => {
        setFeedbackModal({ mode: 'error_report', target });
      },
      onUnappliedRevisionsChange: (entries) => {
        setUnappliedRevisions(entries);
      },
    });
  }, [commitRestoreCounts, handleUsageUpdated, registerTranslatorCallbacks]);

  const applyTranslationMode = useCallback(
    (nextMode: PageTranslationMode) => {
      syncPageUrlIfChanged();
      bumpUserModeIntent();

      translator.setMode(nextMode);
      commitTranslationMode(nextMode);
      commitRestoreCounts(false, 0);

      if (nextMode === 'off') {
        if (offRefreshTimerRef.current) {
          clearTimeout(offRefreshTimerRef.current);
        }
        const capturedUrl = activePageUrlRef.current;
        const capturedGen = pageGenerationRef.current;
        offRefreshTimerRef.current = setTimeout(() => {
          offRefreshTimerRef.current = null;
          void refreshPageUsage(capturedUrl, capturedGen);
        }, 220);
      } else {
        if (offRefreshTimerRef.current) {
          clearTimeout(offRefreshTimerRef.current);
          offRefreshTimerRef.current = null;
        }
        setPreferredTranslationModeSetting(nextMode);
        if (activePageUrlRef.current) {
          void refreshPageRevisions(
            activePageUrlRef.current,
            settingsRef.current.translationStyle,
            pageGenerationRef.current,
          );
        }
      }

      if (activePageUrlRef.current) {
        void sendBgMessage({
          type: 'SAVE_PAGE_TRANSLATION_STATE',
          pageUrl: activePageUrlRef.current,
          expectedPageUrl: activePageUrlRef.current,
          pageTitle: (document.title || '').slice(0, MAX_PAGE_TITLE_CHARS),
          mode: nextMode,
        }).catch(() => {});
      }
    },
    [
      activePageUrlRef,
      bumpUserModeIntent,
      commitRestoreCounts,
      commitTranslationMode,
      pageGenerationRef,
      refreshPageRevisions,
      refreshPageUsage,
      setPreferredTranslationModeSetting,
      settingsRef,
      syncPageUrlIfChanged,
      translator,
    ],
  );

  const handleCycleTranslationMode = useCallback(() => {
    syncPageUrlIfChanged();
    const cur = translationModeRef.current;
    const nextMode: PageTranslationMode =
      cur === 'off' ? 'bilingual' : cur === 'bilingual' ? 'chinese' : 'off';
    applyTranslationMode(nextMode);
  }, [applyTranslationMode, syncPageUrlIfChanged]);

  const toggleBilingualFromCommand = useCallback((): PageTranslationMode => {
    syncPageUrlIfChanged();
    const preferred = settingsRef.current.preferredTranslationMode ?? 'bilingual';
    const nextMode: PageTranslationMode =
      translationModeRef.current === 'off' ? preferred : 'off';
    applyTranslationMode(nextMode);
    return nextMode;
  }, [applyTranslationMode, settingsRef, syncPageUrlIfChanged]);

  const handleSelectTranslationStyle = useCallback(
    async (nextStyle: TranslationStyle) => {
      syncPageUrlIfChanged();
      const startGen = pageGenerationRef.current;
      const startUrl = activePageUrlRef.current;

      const committedStyle = await commitTranslationStyleRpc(
        nextStyle,
        () =>
          !syncPageUrlIfChanged() &&
          pageGenerationRef.current === startGen &&
          activePageUrlRef.current === startUrl,
      );
      if (!committedStyle) {
        return;
      }

      // Direct local dock authorization upgrades a cache-only tab to live independently of style equality
      translator.setTranslationStyle(committedStyle, { allowLiveFromCacheOnly: true });
      if (translationModeRef.current !== 'off') {
        commitRestoreCounts(false, 0);
        if (startUrl) {
          void refreshPageRevisions(startUrl, committedStyle, startGen);
        }
      }
    },
    [
      activePageUrlRef,
      commitRestoreCounts,
      commitTranslationStyleRpc,
      pageGenerationRef,
      refreshPageRevisions,
      syncPageUrlIfChanged,
      translator,
    ],
  );

  const handleToggleHighlightKeyPoints = useCallback(
    (enabled: boolean) => {
      const nextEnabled = Boolean(enabled);
      setHighlightKeyPointsSetting(nextEnabled);
      translator.setHighlightKeyPoints(nextEnabled);
    },
    [setHighlightKeyPointsSetting, translator],
  );

  const handleSelectPreferenceScope = useCallback(
    async (targetScope: PreferenceScope) => {
      syncPageUrlIfChanged();
      if (!setScopedPreferenceSetting) return;
      const effectiveMode: PreferredPageTranslationMode =
        translationModeRef.current === 'off'
          ? settingsRef.current.preferredTranslationMode
          : translationModeRef.current;
      await setScopedPreferenceSetting({
        targetScope,
        domain: window.location.hostname.trim().toLowerCase(),
        pageUrl: activePageUrlRef.current,
        translationStyle: settingsRef.current.translationStyle,
        preferredTranslationMode: effectiveMode,
      });
    },
    [activePageUrlRef, setScopedPreferenceSetting, settingsRef, syncPageUrlIfChanged],
  );

  const handleContinueLive = useCallback(() => {
    syncPageUrlIfChanged();
    if (translationModeRef.current === 'off') return;
    bumpUserModeIntent();
    translator.continueLiveTranslation();
    commitRestoreCounts(false, 0);
  }, [bumpUserModeIntent, commitRestoreCounts, syncPageUrlIfChanged, translator]);

  const continueLiveFromCommand = useCallback(
    (expectedPageUrl: string): boolean => {
      syncPageUrlIfChanged();
      if (expectedPageUrl !== activePageUrlRef.current) {
        return false;
      }
      bumpUserModeIntent();
      translator.continueLiveTranslation();
      commitRestoreCounts(false, 0);
      return true;
    },
    [activePageUrlRef, bumpUserModeIntent, commitRestoreCounts, syncPageUrlIfChanged, translator],
  );

  const handleRetranslate = useCallback(async () => {
    syncPageUrlIfChanged();
    bumpUserModeIntent();
    const startGen = pageGenerationRef.current;
    const startIntent = intentSeqRef.current;
    const startProfileVersion = profileVersionRef.current;
    const targetUrl = activePageUrlRef.current;
    const capturedStyle = settingsRef.current.translationStyle;
    const capturedBaseProviderFp = settingsRef.current.activeProviderFingerprint;
    const capturedProfileGeneration = settingsRef.current.profileGeneration;

    if (targetUrl) {
      try {
        await sendBgMessage({
          type: 'CLEAR_PAGE_TRANSLATION_CACHE',
          pageUrl: targetUrl,
          expectedPageUrl: targetUrl,
          translationStyle: capturedStyle,
          expectedProviderFingerprint: capturedBaseProviderFp,
          expectedProfileGeneration: capturedProfileGeneration,
        });
      } catch {
        // Do not start paid retranslation when durable cache clear failed or aborted (F-005)
        if (
          !syncPageUrlIfChanged() &&
          pageGenerationRef.current === startGen &&
          activePageUrlRef.current === targetUrl
        ) {
          setUsagePersistWarning(true);
        }
        return;
      }
    }

    if (
      syncPageUrlIfChanged() ||
      pageGenerationRef.current !== startGen ||
      intentSeqRef.current !== startIntent ||
      profileVersionRef.current !== startProfileVersion ||
      settingsRef.current.profileGeneration !== capturedProfileGeneration ||
      activePageUrlRef.current !== targetUrl
    ) {
      return;
    }

    const targetMode: PreferredPageTranslationMode =
      translationModeRef.current === 'off'
        ? settingsRef.current.preferredTranslationMode
        : translationModeRef.current;

    const forcedIntent: ForcedRetranslateIntent = {
      expectedPageUrl: targetUrl || undefined,
      expectedProviderFingerprint: capturedBaseProviderFp,
      translationStyle: capturedStyle,
      expectedProfileGeneration: capturedProfileGeneration,
    };

    translator.retranslateCurrentPage(targetMode, forcedIntent);
    commitTranslationMode(targetMode);
    commitRestoreCounts(false, 0);
    setHasCachedTranslations(false);

    if (targetUrl) {
      void sendBgMessage({
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        pageUrl: targetUrl,
        expectedPageUrl: targetUrl,
        pageTitle: (document.title || '').slice(0, MAX_PAGE_TITLE_CHARS),
        mode: targetMode,
        translationStyle: capturedStyle,
        expectedProviderFingerprint: capturedBaseProviderFp,
        expectedProfileGeneration: capturedProfileGeneration,
      }).catch(() => {});
      void refreshPageUsage(targetUrl, startGen);
      void refreshPageRevisions(targetUrl, capturedStyle, startGen);
    }
  }, [
    activePageUrlRef,
    bumpUserModeIntent,
    commitRestoreCounts,
    commitTranslationMode,
    pageGenerationRef,
    profileVersionRef,
    refreshPageRevisions,
    refreshPageUsage,
    settingsRef,
    syncPageUrlIfChanged,
    translator,
  ]);

  const handleDockExpandChange = useCallback(
    (expanded: boolean) => {
      if (expanded) {
        syncPageUrlIfChanged();
        void refreshPageUsage(activePageUrlRef.current, pageGenerationRef.current);
      }
    },
    [activePageUrlRef, pageGenerationRef, refreshPageUsage, syncPageUrlIfChanged],
  );

  const getEffectiveRestoreState = useCallback((): TranslatorRestoreState => {
    return (
      translator.readExternalRestoreState() ?? {
        isCacheOnlyRestored: isCacheOnlyRestoredRef.current,
        uncachedCount: uncachedRestoredCountRef.current,
      }
    );
  }, [translator]);

  const applyBilingualStyle = useCallback(
    (style: BilingualStyle) => {
      translator.setStyle(style);
    },
    [translator],
  );

  const applyHighlightKeyPoints = useCallback(
    (enabled: boolean) => {
      translator.setHighlightKeyPoints(enabled);
    },
    [translator],
  );

  const applyPassiveTranslationStyle = useCallback(
    (style: TranslationStyle) => {
      translator.setTranslationStyle(style, { allowLiveFromCacheOnly: false });
      if (translationModeRef.current !== 'off' && activePageUrlRef.current) {
        void refreshPageRevisions(activePageUrlRef.current, style, pageGenerationRef.current);
      }
    },
    [activePageUrlRef, pageGenerationRef, refreshPageRevisions, translator],
  );

  const clearMemoryCache = useCallback(() => {
    translator.clearMemoryCache();
  }, [translator]);

  const closeFeedbackModal = useCallback(() => {
    setFeedbackModal(null);
  }, []);

  const openUnappliedRevisionsModal = useCallback(() => {
    setFeedbackModal({ mode: 'revision', target: null });
  }, []);

  const handleSaveRevision = useCallback(
    async (input: TranslationRevisionInput): Promise<TranslationRevisionRecord> => {
      const saved = await sendBgMessage<TranslationRevisionRecord>({
        type: 'UPSERT_TRANSLATION_REVISION',
        input,
      });
      translator.applyRevisionUpdate?.(saved);
      const nextUnapplied = translator.getUnappliedRevisions?.();
      if (Array.isArray(nextUnapplied)) {
        setUnappliedRevisions(nextUnapplied);
      }
      return saved;
    },
    [translator],
  );

  const handleDeleteRevision = useCallback(
    async (revisionId: string): Promise<void> => {
      await sendBgMessage({
        type: 'DELETE_TRANSLATION_REVISION',
        id: revisionId,
      });
      translator.removeRevisionById?.(revisionId);
      const nextUnapplied = translator.getUnappliedRevisions?.();
      if (Array.isArray(nextUnapplied)) {
        setUnappliedRevisions(nextUnapplied);
      } else {
        setUnappliedRevisions((prev) => prev.filter((item) => item.revision.id !== revisionId));
      }
    },
    [translator],
  );

  const handleRebindUnappliedRevision = useCallback(
    async (
      revisionId: string,
      targetOccurrenceKey: string,
    ): Promise<ReboundRevisionOutcome | null> => {
      const candidates = translator.getManualRebindCandidates?.() ?? [];
      const matchedCandidate = candidates.find(
        (candidate) => candidate.descriptor.occurrenceKey === targetOccurrenceKey,
      );
      const targetDescriptor =
        matchedCandidate?.descriptor ??
        (candidates.length === 0
          ? (translator.getLiveBlockDescriptors?.() ?? []).find(
              (desc) => desc.occurrenceKey === targetOccurrenceKey,
            )
          : undefined);
      if (!targetDescriptor) {
        return null;
      }
      const targetElement = matchedCandidate?.element;

      const unappliedPool = translator.getUnappliedRevisions?.() ?? unappliedRevisions;
      const sourceEntry = unappliedPool.find((entry) => entry.revision.id === revisionId);
      const style = sourceEntry?.revision.style ?? settingsRef.current.translationStyle;
      const pageUrl =
        sourceEntry?.revision.pageUrl ||
        activePageUrlRef.current ||
        normalizePageUrl(window.location.href);
      const startGen = pageGenerationRef.current;
      const startUrl = activePageUrlRef.current;

      const persisted = await sendBgMessage<TranslationRevisionRecord>({
        type: 'REBIND_TRANSLATION_REVISION',
        input: {
          sourceRevisionId: revisionId,
          pageUrl,
          style,
          targetDescriptor,
        },
      });
      if (
        !mountedRef.current ||
        pageGenerationRef.current !== startGen ||
        normalizePageUrl(window.location.href) !== startUrl
      ) {
        return null;
      }

      const applyResult: CommittedRebindResult = translator.applyCommittedRebind
        ? translator.applyCommittedRebind(revisionId, persisted, targetElement)
        : { applied: false, reason: 'stale_target' };
      const nextUnapplied = translator.getUnappliedRevisions?.();
      if (Array.isArray(nextUnapplied)) {
        setUnappliedRevisions(nextUnapplied);
      } else if (applyResult.applied) {
        setUnappliedRevisions((prev) => prev.filter((item) => item.revision.id !== revisionId));
      }
      return {
        ...persisted,
        rebindApplyResult: applyResult,
      };
    },
    [activePageUrlRef, mountedRef, pageGenerationRef, settingsRef, translator, unappliedRevisions],
  );

  const handleSubmitErrorReport = useCallback(
    async (input: TranslationErrorReportInput): Promise<void> => {
      await sendBgMessage({
        type: 'CREATE_ERROR_REPORT',
        input,
      });
    },
    [],
  );

  const getLiveBlockDescriptors = useCallback((): BlockOccurrenceDescriptor[] => {
    return translator.getLiveBlockDescriptors?.() ?? [];
  }, [translator]);

  return {
    translationMode,
    translationModeRef,
    isCacheOnlyRestored,
    uncachedRestoredCount,
    hasCachedTranslations,
    pageUsage,
    usagePersistWarning,
    feedbackModal,
    unappliedRevisions,
    glossaryEntries,
    closeFeedbackModal,
    openUnappliedRevisionsModal,
    handleSaveRevision,
    handleDeleteRevision,
    handleRebindUnappliedRevision,
    handleSubmitErrorReport,
    getLiveBlockDescriptors,
    handleUsageUpdated,
    resetForNavigation,
    handleProfileChanged,
    applyTranslationMode,
    handleCycleTranslationMode,
    toggleBilingualFromCommand,
    handleSelectTranslationStyle,
    handleToggleHighlightKeyPoints,
    handleSelectPreferenceScope,
    handleContinueLive,
    continueLiveFromCommand,
    handleRetranslate,
    handleDockExpandChange,
    getEffectiveRestoreState,
    applyBilingualStyle,
    applyHighlightKeyPoints,
    applyPassiveTranslationStyle,
    clearMemoryCache,
    handleGlossaryUpdated,
  };
}
