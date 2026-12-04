import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { GlossarySnapshot } from '../../shared/types/context';
import type { ContentPageTranslationStateView, PageTranslationMode } from '../../shared/types/messages';
import type {
  BilingualStyle,
  ContentPublicSettings,
  TranslationStyle,
} from '../../shared/types/settings';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../../shared/types/usage';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_PAGE_TITLE_CHARS } from '../../shared/validation/limits';
import type { ForcedRetranslateIntent } from '../bilingual-translator';
import type {
  ResolvedTranslatorPort,
  TranslatorCallbacks,
  TranslatorRestoreState,
} from '../translator-port';

export interface UsePageTranslationControllerOptions {
  translator: ResolvedTranslatorPort;
  registerTranslatorCallbacks?: (cbs: TranslatorCallbacks) => () => void;
  mountedRef: MutableRefObject<boolean>;
  activePageUrlRef: MutableRefObject<string>;
  pageGenerationRef: MutableRefObject<number>;
  syncPageUrlIfChanged: () => boolean;
  settingsRef: MutableRefObject<ContentPublicSettings>;
  profileVersionRef: MutableRefObject<number>;
  setPreferredTranslationModeSetting: (mode: 'bilingual' | 'chinese') => void;
  commitTranslationStyleRpc: (
    style: TranslationStyle,
    isPageStillCurrent: () => boolean,
  ) => Promise<TranslationStyle | null>;
  setHighlightKeyPointsSetting: (enabled: boolean) => void;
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
      candidate.mode === 'chinese') &&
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

  // Register translator restore/usage callbacks when wired from content entrypoint
  useEffect(() => {
    if (!registerTranslatorCallbacks) return;
    return registerTranslatorCallbacks({
      onRestoreStateChange: (s) => {
        commitRestoreCounts(s.isCacheOnlyRestored, s.uncachedCount);
      },
      onBatchSettled: (info) => {
        handleUsageUpdated({ ...info, fromPageTranslation: true });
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
      refreshPageUsage,
      setPreferredTranslationModeSetting,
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
      }
    },
    [
      activePageUrlRef,
      commitRestoreCounts,
      commitTranslationStyleRpc,
      pageGenerationRef,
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

    const targetMode: 'bilingual' | 'chinese' =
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
    }
  }, [
    activePageUrlRef,
    bumpUserModeIntent,
    commitRestoreCounts,
    commitTranslationMode,
    pageGenerationRef,
    profileVersionRef,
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
    },
    [translator],
  );

  const clearMemoryCache = useCallback(() => {
    translator.clearMemoryCache();
  }, [translator]);

  return {
    translationMode,
    translationModeRef,
    isCacheOnlyRestored,
    uncachedRestoredCount,
    hasCachedTranslations,
    pageUsage,
    usagePersistWarning,
    handleUsageUpdated,
    resetForNavigation,
    handleProfileChanged,
    applyTranslationMode,
    handleCycleTranslationMode,
    toggleBilingualFromCommand,
    handleSelectTranslationStyle,
    handleToggleHighlightKeyPoints,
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
