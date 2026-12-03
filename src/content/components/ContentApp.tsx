import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage } from '../../shared/messaging';
import type {
  ContentCommand,
  ContentPageTranslationStateView,
  PageStateResponse,
  PageTranslationMode,
  ScanVocabularyEntry,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../shared/types/messages';
import type { ContentPublicSettings, TranslationStyle } from '../../shared/types/settings';
import { classifySelection, normalizeLemma } from '../../shared/utils/text';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_PAGE_TITLE_CHARS } from '../../shared/validation/limits';
import type { PageUsageSummary } from '../../storage/usage-repo';
import type {
  BatchUsageCallbackPayload,
  ForcedRetranslateIntent,
} from '../bilingual-translator';
import { captureSelectionSnapshot, type SelectionSnapshot } from '../selection';
import type { WordMarkClickPayload } from '../word-scanner';
import { DialogBubble, type BubbleMode } from './DialogBubble';
import { FloatingDock } from './FloatingDock';
import { SelectionTrigger } from './SelectionTrigger';
import { WordEncounterBubble } from './WordEncounterBubble';

export type ContentCommandHandler = (
  msg: ContentCommand,
  sendResponse: (response?: unknown) => void,
) => boolean | void;

export interface ContentAppProps {
  initialSettings: ContentPublicSettings;
  registerCommandHandler?: (handler: ContentCommandHandler) => () => void;
  onToggleBilingual?: (preferred?: 'bilingual' | 'chinese') => boolean;
  isBilingualEnabled?: () => boolean;
  onSetTranslationMode?: (mode: PageTranslationMode) => void;
  getTranslationMode?: () => PageTranslationMode;
  onSetBilingualStyle?: (style: ContentPublicSettings['bilingualStyle']) => void;
  onSetTranslationStyle?: (
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ) => void;
  onSetHighlightKeyPoints?: (enabled: boolean) => void;
  onRestoreCachedMode?: (mode: 'bilingual' | 'chinese') => void;
  onContinueLiveTranslation?: () => void;
  onRetranslatePage?: (
    mode: 'bilingual' | 'chinese',
    intent?: ForcedRetranslateIntent,
  ) => void;
  onClearMemoryCache?: () => void;
  onResetForNavigation?: () => void;
  getRestoreState?: () => { isCacheOnlyRestored: boolean; uncachedCount: number };
  registerTranslatorCallbacks?: (cbs: {
    onRestoreStateChange: (s: { isCacheOnlyRestored: boolean; uncachedCount: number }) => void;
    onBatchSettled: (info: BatchUsageCallbackPayload) => void;
  }) => () => void;
  requireTrustedDockEvents?: boolean;
  onRunWordScan: (vocab: ScanVocabularyEntry[]) => number;
  onClearWordScan: () => void;
  onWordSolvedOnPage: (lemma: string) => void;
  registerMarkClickHandler: (cb: (payload: WordMarkClickPayload) => void) => void;
}

interface ActiveEncounter {
  lemma: string;
  wordView: TabWordView;
  sentence: string;
  wordForm: string;
  rect: DOMRect;
}

function createEmptyPageUsageSummary(pageUrl = ''): PageUsageSummary {
  return {
    pageUrl,
    pageTitle: '',
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    pricingStatus: 'none',
    requestCount: 0,
    cacheHitCount: 0,
    savedEstimatedTokens: 0,
    usageSource: 'none',
    unknownOutcomeCount: 0,
    lastModel: '',
    lastUpdatedAt: 0,
  };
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

function isValidTabWordView(val: unknown): val is TabWordView {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as TabWordView).wordId === 'string' &&
    typeof (val as TabWordView).senseId === 'string' &&
    typeof (val as TabWordView).contextMeaning === 'string'
  );
}

export function ContentApp({
  initialSettings,
  registerCommandHandler,
  onToggleBilingual,
  isBilingualEnabled,
  onSetTranslationMode,
  getTranslationMode,
  onSetBilingualStyle,
  onSetTranslationStyle,
  onSetHighlightKeyPoints,
  onRestoreCachedMode,
  onContinueLiveTranslation,
  onRetranslatePage,
  onClearMemoryCache,
  onResetForNavigation,
  getRestoreState,
  registerTranslatorCallbacks,
  requireTrustedDockEvents = true,
  onRunWordScan,
  onClearWordScan,
  onWordSolvedOnPage,
  registerMarkClickHandler,
}: ContentAppProps) {
  const [settings, setSettings] = useState<ContentPublicSettings>(initialSettings);
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>(
    () => getTranslationMode?.() ?? (isBilingualEnabled?.() ? 'bilingual' : 'off'),
  );
  const activePageUrlRef = useRef<string>(normalizePageUrl(window.location.href));
  const mountedRef = useRef<boolean>(true);
  const scanSeqRef = useRef<number>(0);
  const pageGenerationRef = useRef<number>(0);
  const intentSeqRef = useRef<number>(0);
  const pendingAutoRestoreBaselineIntentRef = useRef<number | null>(null);
  const settingsSyncVersionRef = useRef<number>(
    typeof initialSettings.settingsSyncVersion === 'number' &&
      Number.isFinite(initialSettings.settingsSyncVersion)
      ? Math.floor(initialSettings.settingsSyncVersion)
      : 0,
  );
  const profileVersionRef = useRef<number>(0);
  const autoRestorePendingRef = useRef<boolean>(false);
  const localStyleSeqRef = useRef<number>(0);
  const settingsRef = useRef<ContentPublicSettings>(settings);
  const translationModeRef = useRef<PageTranslationMode>(translationMode);
  const offRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [scannedCount, setScannedCount] = useState(0);
  const [isCacheOnlyRestored, setIsCacheOnlyRestored] = useState(
    () => getRestoreState?.().isCacheOnlyRestored ?? false,
  );
  const [uncachedRestoredCount, setUncachedRestoredCount] = useState(
    () => getRestoreState?.().uncachedCount ?? 0,
  );
  const isCacheOnlyRestoredRef = useRef<boolean>(isCacheOnlyRestored);
  const uncachedRestoredCountRef = useRef<number>(uncachedRestoredCount);
  const [hasCachedTranslations, setHasCachedTranslations] = useState(false);

  const commitRestoreCounts = useCallback((cacheOnly: boolean, uncachedCount: number) => {
    isCacheOnlyRestoredRef.current = cacheOnly;
    uncachedRestoredCountRef.current = uncachedCount;
    setIsCacheOnlyRestored(cacheOnly);
    setUncachedRestoredCount(uncachedCount);
  }, []);
  const [pageUsage, setPageUsage] = useState<PageUsageSummary>(() =>
    createEmptyPageUsageSummary(activePageUrlRef.current),
  );
  const [usagePersistWarning, setUsagePersistWarning] = useState(false);

  const [selectionTrigger, setSelectionTrigger] = useState<SelectionSnapshot | null>(null);
  const [dialogState, setDialogState] = useState<{
    snapshot: SelectionSnapshot;
    mode: BubbleMode;
    existingWord: TabWordView | null;
  } | null>(null);
  const [encounter, setEncounter] = useState<ActiveEncounter | null>(null);

  const currentDomain = window.location.hostname;
  const normalizedDomain = currentDomain.trim().toLowerCase();

  const commitSettings = useCallback((next: ContentPublicSettings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const commitTranslationMode = useCallback((nextMode: PageTranslationMode) => {
    translationModeRef.current = nextMode;
    setTranslationMode(nextMode);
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
    [],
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
            onRestoreCachedMode?.(validState.mode);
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
    [commitRestoreCounts, commitTranslationMode, onRestoreCachedMode],
  );

  const syncPageUrlIfChanged = useCallback((): boolean => {
    const nextUrl = normalizePageUrl(window.location.href);
    if (nextUrl === activePageUrlRef.current) return false;

    if (offRefreshTimerRef.current) {
      clearTimeout(offRefreshTimerRef.current);
      offRefreshTimerRef.current = null;
    }

    activePageUrlRef.current = nextUrl;
    pageGenerationRef.current += 1;
    bumpUserModeIntent();

    onResetForNavigation?.();
    commitTranslationMode('off');
    setDialogState(null);
    setSelectionTrigger(null);
    setEncounter(null);
    commitRestoreCounts(false, 0);
    setHasCachedTranslations(false);
    setUsagePersistWarning(false);
    setPageUsage(createEmptyPageUsageSummary(nextUrl));

    void loadPageStateAndUsage(nextUrl);
    return true;
  }, [
    bumpUserModeIntent,
    commitRestoreCounts,
    commitTranslationMode,
    loadPageStateAndUsage,
    onResetForNavigation,
  ]);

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
    [refreshPageUsage],
  );

  const refreshWordScan = useCallback(
    async (activeSettings: ContentPublicSettings) => {
      const seq = ++scanSeqRef.current;
      if (!mountedRef.current) return;
      if (activeSettings.globalDoNotDisturb || activeSettings.isCurrentDomainMuted) {
        onClearWordScan();
        setScannedCount(0);
        return;
      }
      try {
        const vocab = await sendBgMessage<ScanVocabularyEntry[]>({
          type: 'GET_SCAN_VOCABULARY',
        });
        if (!mountedRef.current || scanSeqRef.current !== seq) return;
        const count = onRunWordScan(Array.isArray(vocab) ? vocab : []);
        setScannedCount(count);
      } catch {
        // Ignore transient background wake errors
      }
    },
    [onClearWordScan, onRunWordScan],
  );

  // Initial scan, page state auto-restore, and usage load on mount
  useEffect(() => {
    mountedRef.current = true;
    void refreshWordScan(settingsRef.current);
    void loadPageStateAndUsage(activePageUrlRef.current);
    return () => {
      mountedRef.current = false;
      scanSeqRef.current += 1;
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

  // SPA navigation detection: popstate, hashchange, throttled MutationObserver, and visible 500ms URL poll
  useEffect(() => {
    const onNav = () => {
      syncPageUrlIfChanged();
    };

    window.addEventListener('popstate', onNav);
    window.addEventListener('hashchange', onNav);

    let moTimer: ReturnType<typeof setTimeout> | null = null;
    let lastCheckAt = 0;
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      observer = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastCheckAt >= 150) {
          lastCheckAt = now;
          syncPageUrlIfChanged();
        } else if (!moTimer) {
          moTimer = setTimeout(() => {
            moTimer = null;
            lastCheckAt = Date.now();
            syncPageUrlIfChanged();
          }, 150);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    const pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncPageUrlIfChanged();
      }
    }, 500);

    return () => {
      window.removeEventListener('popstate', onNav);
      window.removeEventListener('hashchange', onNav);
      observer?.disconnect();
      if (moTimer) clearTimeout(moTimer);
      clearInterval(pollTimer);
    };
  }, [syncPageUrlIfChanged]);

  const applyIncomingSettingsSnapshot = useCallback(
    (
      rawNext: Partial<ContentPublicSettings>,
      source: 'push' | 'rpc',
      options?: {
        expectedSyncVersion?: number;
        skipStyleCallback?: boolean;
        skipWordScan?: boolean;
      },
    ): boolean => {
      const incomingSyncVersion =
        typeof rawNext.settingsSyncVersion === 'number' &&
        Number.isFinite(rawNext.settingsSyncVersion)
          ? Math.floor(rawNext.settingsSyncVersion)
          : undefined;

      if (
        incomingSyncVersion !== undefined &&
        incomingSyncVersion < settingsSyncVersionRef.current
      ) {
        return false;
      }

      if (source === 'rpc') {
        if (
          options?.expectedSyncVersion !== undefined &&
          settingsSyncVersionRef.current !== options.expectedSyncVersion &&
          (incomingSyncVersion === undefined ||
            incomingSyncVersion <= settingsSyncVersionRef.current)
        ) {
          return false;
        }
        if (
          typeof rawNext.profileGeneration === 'number' &&
          rawNext.profileGeneration < settingsRef.current.profileGeneration
        ) {
          return false;
        }
      } else if (
        typeof rawNext.profileGeneration === 'number' &&
        rawNext.profileGeneration < settingsRef.current.profileGeneration
      ) {
        return false;
      }

      const prev = settingsRef.current;
      const nextSyncVersion =
        incomingSyncVersion !== undefined
          ? Math.max(settingsSyncVersionRef.current, incomingSyncVersion)
          : source === 'push'
            ? settingsSyncVersionRef.current + 1
            : settingsSyncVersionRef.current;

      settingsSyncVersionRef.current = nextSyncVersion;

      const next: ContentPublicSettings = {
        ...prev,
        ...rawNext,
        settingsSyncVersion: nextSyncVersion,
        profileGeneration:
          typeof rawNext.profileGeneration === 'number' &&
          Number.isFinite(rawNext.profileGeneration)
            ? Math.max(prev.profileGeneration, Math.floor(rawNext.profileGeneration))
            : prev.profileGeneration,
        activeProviderFingerprint:
          typeof rawNext.activeProviderFingerprint === 'string'
            ? rawNext.activeProviderFingerprint
            : prev.activeProviderFingerprint,
        activeModelLabel:
          typeof rawNext.activeModelLabel === 'string'
            ? rawNext.activeModelLabel
            : prev.activeModelLabel,
        translationStyle:
          rawNext.translationStyle === 'concise' || rawNext.translationStyle === 'standard'
            ? rawNext.translationStyle
            : prev.translationStyle,
        highlightKeyPoints:
          typeof rawNext.highlightKeyPoints === 'boolean'
            ? rawNext.highlightKeyPoints
            : prev.highlightKeyPoints,
        isCurrentDomainMuted:
          typeof rawNext.isCurrentDomainMuted === 'boolean'
            ? rawNext.isCurrentDomainMuted
            : prev.isCurrentDomainMuted,
        isDockHiddenOnCurrentDomain:
          typeof rawNext.isDockHiddenOnCurrentDomain === 'boolean'
            ? rawNext.isDockHiddenOnCurrentDomain
            : prev.isDockHiddenOnCurrentDomain,
      };

      const providerChanged =
        next.activeProviderFingerprint !== prev.activeProviderFingerprint;
      const styleChanged = next.translationStyle !== prev.translationStyle;
      const profileChanged =
        providerChanged ||
        styleChanged ||
        next.profileGeneration !== prev.profileGeneration;

      if (profileChanged) {
        profileVersionRef.current += 1;
      }

      commitSettings(next);

      if (providerChanged) {
        onClearMemoryCache?.();
      }
      if (next.bilingualStyle !== prev.bilingualStyle) {
        onSetBilingualStyle?.(next.bilingualStyle);
      }
      if (next.highlightKeyPoints !== prev.highlightKeyPoints) {
        onSetHighlightKeyPoints?.(next.highlightKeyPoints);
      }
      if (styleChanged && !options?.skipStyleCallback) {
        onSetTranslationStyle?.(next.translationStyle, { allowLiveFromCacheOnly: false });
      }
      if (!next.showSelectionTrigger) {
        setSelectionTrigger(null);
      }

      const dndChanged =
        prev.globalDoNotDisturb !== next.globalDoNotDisturb ||
        prev.isCurrentDomainMuted !== next.isCurrentDomainMuted;

      if (dndChanged && !options?.skipWordScan) {
        void refreshWordScan(next);
      }

      const baselineIntent = pendingAutoRestoreBaselineIntentRef.current;
      if (
        profileChanged &&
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

      return true;
    },
    [
      commitSettings,
      loadPageStateAndUsage,
      onClearMemoryCache,
      onSetBilingualStyle,
      onSetHighlightKeyPoints,
      onSetTranslationStyle,
      refreshWordScan,
    ],
  );

  // Register click handler for subtle word encounter underlines
  useEffect(() => {
    registerMarkClickHandler((payload) => {
      void (async () => {
        syncPageUrlIfChanged();
        const startGen = pageGenerationRef.current;
        const startUrl = activePageUrlRef.current;
        try {
          const wordView = await sendBgMessage<TabWordView | null>({
            type: 'GET_WORD_FOR_TAB',
            lemma: payload.lemma,
          });
          if (
            syncPageUrlIfChanged() ||
            pageGenerationRef.current !== startGen ||
            activePageUrlRef.current !== startUrl
          ) {
            return;
          }
          if (!isValidTabWordView(wordView)) return;
          setSelectionTrigger(null);
          setDialogState(null);
          setEncounter({
            lemma: payload.lemma,
            wordView,
            sentence: payload.sentence,
            wordForm: payload.wordForm,
            rect: payload.rect,
          });
        } catch {
          // ignore
        }
      })();
    });
  }, [registerMarkClickHandler, syncPageUrlIfChanged]);

  const openDialogFromSnapshot = useCallback(
    async (snap: SelectionSnapshot | null, forcedMode?: BubbleMode) => {
      syncPageUrlIfChanged();
      const startGen = pageGenerationRef.current;
      const startUrl = activePageUrlRef.current;
      setSelectionTrigger(null);
      setEncounter(null);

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
        syncPageUrlIfChanged() ||
        pageGenerationRef.current !== startGen ||
        activePageUrlRef.current !== startUrl
      ) {
        return;
      }
      setDialogState({ snapshot: effectiveSnap, mode, existingWord });
    },
    [syncPageUrlIfChanged],
  );

  // Listen to mouseup for optional unobtrusive selection trigger
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest('#luminaread-root')) return;
      if (!settings.showSelectionTrigger) {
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
  }, [settings.showSelectionTrigger]);

  const applyTranslationMode = useCallback(
    (nextMode: PageTranslationMode) => {
      syncPageUrlIfChanged();
      bumpUserModeIntent();

      if (onSetTranslationMode) {
        onSetTranslationMode(nextMode);
      } else if (onToggleBilingual) {
        if (isBilingualEnabled) {
          const currentlyEnabled = isBilingualEnabled();
          if ((nextMode !== 'off') !== currentlyEnabled) {
            onToggleBilingual(nextMode === 'off' ? undefined : nextMode);
          }
        } else {
          onToggleBilingual(nextMode === 'off' ? undefined : nextMode);
        }
      }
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
        commitSettings({
          ...settingsRef.current,
          preferredTranslationMode: nextMode,
        });
        const reqSyncVersion = settingsSyncVersionRef.current;
        void sendBgMessage<ContentPublicSettings>({
          type: 'SET_PREFERRED_TRANSLATION_MODE',
          mode: nextMode,
        })
          .then((updated) => {
            if (
              updated &&
              typeof updated === 'object' &&
              typeof updated.settingsSyncVersion === 'number'
            ) {
              applyIncomingSettingsSnapshot(updated, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
              });
            }
          })
          .catch(() => {});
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
      applyIncomingSettingsSnapshot,
      bumpUserModeIntent,
      commitRestoreCounts,
      commitSettings,
      commitTranslationMode,
      isBilingualEnabled,
      onSetTranslationMode,
      onToggleBilingual,
      refreshPageUsage,
      syncPageUrlIfChanged,
    ],
  );

  const handleCycleTranslationMode = useCallback(() => {
    syncPageUrlIfChanged();
    const cur = translationModeRef.current;
    const nextMode: PageTranslationMode =
      cur === 'off' ? 'bilingual' : cur === 'bilingual' ? 'chinese' : 'off';
    applyTranslationMode(nextMode);
  }, [applyTranslationMode, syncPageUrlIfChanged]);

  const handleSelectTranslationStyle = useCallback(
    async (nextStyle: TranslationStyle) => {
      syncPageUrlIfChanged();
      const startGen = pageGenerationRef.current;
      const startUrl = activePageUrlRef.current;
      const reqSyncVersion = settingsSyncVersionRef.current;
      const seq = (localStyleSeqRef.current += 1);

      let committed: ContentPublicSettings;
      try {
        committed = await sendBgMessage<ContentPublicSettings>({
          type: 'SET_TRANSLATION_STYLE',
          style: nextStyle,
        });
      } catch {
        // Never start an uncommitted live session when settings persistence fails (F-003)
        return;
      }

      if (
        syncPageUrlIfChanged() ||
        pageGenerationRef.current !== startGen ||
        activePageUrlRef.current !== startUrl ||
        localStyleSeqRef.current !== seq ||
        !committed ||
        typeof committed !== 'object'
      ) {
        return;
      }

      const committedSyncVersion =
        typeof committed.settingsSyncVersion === 'number' &&
        Number.isFinite(committed.settingsSyncVersion)
          ? Math.floor(committed.settingsSyncVersion)
          : settingsRef.current.settingsSyncVersion;
      const committedStyle: TranslationStyle =
        committed.translationStyle === 'concise' ? 'concise' : 'standard';
      const committedGen =
        typeof committed.profileGeneration === 'number' &&
        Number.isFinite(committed.profileGeneration)
          ? Math.floor(committed.profileGeneration)
          : settingsRef.current.profileGeneration;
      const currentGen = settingsRef.current.profileGeneration;
      const currentSyncVersion = settingsSyncVersionRef.current;
      const syncUnchanged = currentSyncVersion === reqSyncVersion;
      const matchesObservedCurrent =
        currentGen === committedGen &&
        settingsRef.current.translationStyle === committedStyle &&
        committedSyncVersion >= currentSyncVersion;

      // Apply freshness guard to BOTH settings assignment AND live authorization (F-003):
      // A newer conflicting broadcast (e.g. gen 3 arriving before gen 2 dock reply) blocks stale live upgrade.
      if (
        committedGen < currentGen ||
        committedSyncVersion < currentSyncVersion ||
        (!syncUnchanged && !matchesObservedCurrent)
      ) {
        return;
      }

      if (syncUnchanged) {
        const applied = applyIncomingSettingsSnapshot(
          {
            ...committed,
            settingsSyncVersion: committedSyncVersion,
            translationStyle: committedStyle,
            profileGeneration: committedGen,
          },
          'rpc',
          {
            expectedSyncVersion: reqSyncVersion,
            skipStyleCallback: true,
          },
        );
        if (!applied) {
          return;
        }
      }

      // Direct local dock authorization upgrades a cache-only tab to live independently of style equality
      onSetTranslationStyle?.(committedStyle, { allowLiveFromCacheOnly: true });
      if (translationModeRef.current !== 'off') {
        commitRestoreCounts(false, 0);
      }
    },
    [
      applyIncomingSettingsSnapshot,
      commitRestoreCounts,
      onSetTranslationStyle,
      syncPageUrlIfChanged,
    ],
  );

  const handleToggleHighlightKeyPoints = useCallback(
    (enabled: boolean) => {
      const nextEnabled = Boolean(enabled);
      commitSettings({ ...settingsRef.current, highlightKeyPoints: nextEnabled });
      onSetHighlightKeyPoints?.(nextEnabled);
      const reqSyncVersion = settingsSyncVersionRef.current;
      void sendBgMessage<ContentPublicSettings>({
        type: 'SET_HIGHLIGHT_KEY_POINTS',
        enabled: nextEnabled,
      })
        .then((updated) => {
          if (
            updated &&
            typeof updated === 'object' &&
            typeof updated.highlightKeyPoints === 'boolean'
          ) {
            if (typeof updated.settingsSyncVersion === 'number') {
              applyIncomingSettingsSnapshot(updated, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
              });
            } else if (settingsSyncVersionRef.current === reqSyncVersion) {
              commitSettings({
                ...settingsRef.current,
                highlightKeyPoints: updated.highlightKeyPoints,
              });
            }
          }
        })
        .catch(() => {});
    },
    [applyIncomingSettingsSnapshot, commitSettings, onSetHighlightKeyPoints],
  );

  const handleContinueLive = useCallback(() => {
    syncPageUrlIfChanged();
    if (translationModeRef.current === 'off') return;
    bumpUserModeIntent();
    onContinueLiveTranslation?.();
    commitRestoreCounts(false, 0);
  }, [bumpUserModeIntent, commitRestoreCounts, onContinueLiveTranslation, syncPageUrlIfChanged]);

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

    onRetranslatePage?.(targetMode, forcedIntent);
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
    bumpUserModeIntent,
    commitRestoreCounts,
    commitTranslationMode,
    onRetranslatePage,
    refreshPageUsage,
    syncPageUrlIfChanged,
  ]);

  const handleHideDockOnSite = useCallback(() => {
    if (!normalizedDomain) return;
    commitSettings({ ...settingsRef.current, isDockHiddenOnCurrentDomain: true });
    const reqSyncVersion = settingsSyncVersionRef.current;

    void sendBgMessage<ContentPublicSettings>({
      type: 'SET_DOCK_DOMAIN_HIDDEN',
      domain: normalizedDomain,
      hidden: true,
    })
      .then((updated) => {
        if (
          updated &&
          typeof updated === 'object' &&
          typeof updated.isDockHiddenOnCurrentDomain === 'boolean'
        ) {
          if (typeof updated.settingsSyncVersion === 'number') {
            applyIncomingSettingsSnapshot(updated, 'rpc', {
              expectedSyncVersion: reqSyncVersion,
            });
          } else if (settingsSyncVersionRef.current === reqSyncVersion) {
            commitSettings({
              ...settingsRef.current,
              isDockHiddenOnCurrentDomain: updated.isDockHiddenOnCurrentDomain,
            });
          }
        }
      })
      .catch(() => {});
  }, [applyIncomingSettingsSnapshot, commitSettings, normalizedDomain]);

  const handleDockDragCommit = useCallback(
    (ratio: number) => {
      const clamped = Math.min(0.9, Math.max(0.08, ratio));
      commitSettings({ ...settingsRef.current, floatingDockTopRatio: clamped });
      const reqSyncVersion = settingsSyncVersionRef.current;
      void sendBgMessage<ContentPublicSettings>({
        type: 'SET_FLOATING_DOCK_TOP_RATIO',
        ratio: clamped,
      })
        .then((updated) => {
          if (
            updated &&
            typeof updated === 'object' &&
            typeof updated.floatingDockTopRatio === 'number'
          ) {
            if (typeof updated.settingsSyncVersion === 'number') {
              applyIncomingSettingsSnapshot(updated, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
              });
            } else if (settingsSyncVersionRef.current === reqSyncVersion) {
              commitSettings({
                ...settingsRef.current,
                floatingDockTopRatio: updated.floatingDockTopRatio,
              });
            }
          }
        })
        .catch(() => {});
    },
    [applyIncomingSettingsSnapshot, commitSettings],
  );

  const handleDockExpandChange = useCallback(
    (expanded: boolean) => {
      if (expanded) {
        syncPageUrlIfChanged();
        void refreshPageUsage(activePageUrlRef.current, pageGenerationRef.current);
      }
    },
    [refreshPageUsage, syncPageUrlIfChanged],
  );

  const handleCommand = useCallback<ContentCommandHandler>(
    (msg, sendResponse) => {
      if (msg.type === 'PUBLIC_SETTINGS_UPDATED') {
        if (msg.settings && typeof msg.settings === 'object') {
          applyIncomingSettingsSnapshot(msg.settings, 'push');
        }
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'OPEN_DIALOG_BUBBLE') {
        const snap = captureSelectionSnapshot(document);
        void openDialogFromSnapshot(snap);
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'SET_TRANSLATION_MODE') {
        applyTranslationMode(msg.mode);
        sendResponse({ ok: true, mode: msg.mode });
        return false;
      }

      if (msg.type === 'TOGGLE_BILINGUAL') {
        syncPageUrlIfChanged();
        const preferred = settingsRef.current.preferredTranslationMode ?? 'bilingual';
        const nextMode: PageTranslationMode =
          translationModeRef.current === 'off' ? preferred : 'off';
        applyTranslationMode(nextMode);
        sendResponse({ ok: true, enabled: nextMode !== 'off', mode: nextMode });
        return false;
      }

      if (msg.type === 'CONTINUE_LIVE_TRANSLATION') {
        syncPageUrlIfChanged();
        if (normalizePageUrl(msg.expectedPageUrl) !== activePageUrlRef.current) {
          sendResponse({ ok: false, error: 'PAGE_CHANGED' });
          return false;
        }
        bumpUserModeIntent();
        onContinueLiveTranslation?.();
        commitRestoreCounts(false, 0);
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'SET_BILINGUAL_STYLE') {
        onSetBilingualStyle?.(msg.style);
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'GET_PAGE_STATE') {
        syncPageUrlIfChanged();
        const mode = translationModeRef.current;
        const restore = getRestoreState?.() ?? {
          isCacheOnlyRestored: isCacheOnlyRestoredRef.current,
          uncachedCount: uncachedRestoredCountRef.current,
        };
        const state: PageStateResponse = {
          bilingualEnabled: mode !== 'off',
          translationMode: mode,
          scannedCount,
          domain: currentDomain,
          pageUrl: activePageUrlRef.current,
          isCacheOnlyRestored: restore.isCacheOnlyRestored,
          uncachedRestoredCount: restore.uncachedCount,
        };
        sendResponse(state);
        return false;
      }

      if (msg.type === 'REFRESH_WORD_SCAN') {
        const reqSyncVersion = settingsSyncVersionRef.current;
        void sendBgMessage<ContentPublicSettings>({ type: 'GET_PUBLIC_SETTINGS' })
          .then((latest) => {
            if (!mountedRef.current) {
              sendResponse({ ok: false });
              return;
            }
            if (latest && typeof latest === 'object') {
              const applied = applyIncomingSettingsSnapshot(latest, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
                skipWordScan: true,
              });
              if (applied) {
                onSetBilingualStyle?.(latest.bilingualStyle);
                void refreshWordScan(settingsRef.current);
              } else {
                void refreshWordScan(settingsRef.current);
              }
            }
            sendResponse({ ok: true });
          })
          .catch(() => {
            sendResponse({ ok: false });
          });
        return true;
      }

      return false;
    },
    [
      applyIncomingSettingsSnapshot,
      applyTranslationMode,
      bumpUserModeIntent,
      commitRestoreCounts,
      currentDomain,
      getRestoreState,
      onContinueLiveTranslation,
      onSetBilingualStyle,
      openDialogFromSnapshot,
      refreshWordScan,
      scannedCount,
      syncPageUrlIfChanged,
    ],
  );

  const commandHandlerRef = useRef<ContentCommandHandler>(handleCommand);
  commandHandlerRef.current = handleCommand;

  // Wire into the single content runtime listener when provided, or fall back to chrome.runtime.onMessage in standalone tests
  useEffect(() => {
    const stableHandler: ContentCommandHandler = (msg, sendResponse) =>
      commandHandlerRef.current(msg, sendResponse);

    if (registerCommandHandler) {
      return registerCommandHandler(stableHandler);
    }

    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;

    const fallbackListener = (
      rawMsg: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      const ownExtId = typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined;
      if (ownExtId && sender?.id !== ownExtId) {
        return false;
      }
      if (
        !rawMsg ||
        typeof rawMsg !== 'object' ||
        typeof (rawMsg as { type?: unknown }).type !== 'string'
      ) {
        return false;
      }
      const msg = rawMsg as ContentCommand;
      if (
        'expectedUrl' in msg &&
        typeof msg.expectedUrl === 'string' &&
        msg.expectedUrl.length > 0 &&
        normalizePageUrl(msg.expectedUrl) !== normalizePageUrl(window.location.href)
      ) {
        sendResponse({ ok: false, code: 'PAGE_MISMATCH' });
        return false;
      }
      return stableHandler(msg, sendResponse) === true;
    };

    chrome.runtime.onMessage.addListener(fallbackListener);
    return () => chrome.runtime.onMessage.removeListener(fallbackListener);
  }, [registerCommandHandler]);

  const showDock = settings.showFloatingDock && !settings.isDockHiddenOnCurrentDomain;
  const activeModelLabel = settings.activeModelLabel.trim() || '未配置模型';

  return (
    <div className="lr-root" data-theme={settings.theme}>
      {showDock && (
        <FloatingDock
          mode={translationMode}
          preferredMode={settings.preferredTranslationMode}
          translationStyle={settings.translationStyle}
          highlightKeyPoints={settings.highlightKeyPoints}
          topRatio={settings.floatingDockTopRatio}
          hasCachedTranslations={hasCachedTranslations}
          isCacheOnlyRestored={isCacheOnlyRestored}
          uncachedRestoredCount={uncachedRestoredCount}
          pageUsage={pageUsage}
          usagePersistWarning={usagePersistWarning}
          activeModelLabel={activeModelLabel}
          requireTrustedEvents={requireTrustedDockEvents}
          onCycleMode={handleCycleTranslationMode}
          onSelectMode={applyTranslationMode}
          onSelectTranslationStyle={(style) => void handleSelectTranslationStyle(style)}
          onToggleHighlightKeyPoints={handleToggleHighlightKeyPoints}
          onContinueLive={handleContinueLive}
          onRetranslate={() => void handleRetranslate()}
          onHideOnSite={handleHideDockOnSite}
          onDragCommit={handleDockDragCommit}
          onExpandChange={handleDockExpandChange}
        />
      )}

      {selectionTrigger && !dialogState && !encounter && (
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
            void refreshWordScan(settingsRef.current);
          }}
          onOpenSettings={() => {
            void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' });
          }}
          isPageStillCurrent={() => !syncPageUrlIfChanged()}
          openStream={(req, callbacks) => {
            if (syncPageUrlIfChanged()) {
              return { abort() {} };
            }
            return openBgStream(req, callbacks);
          }}
          onUsageUpdated={handleUsageUpdated}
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

      {encounter && (
        <WordEncounterBubble
          wordView={encounter.wordView}
          encounterSentence={encounter.sentence}
          wordForm={encounter.wordForm}
          anchorRect={encounter.rect}
          onSolved={(wordId, senseId) => {
            void sendBgMessage({
              type: 'RECORD_WORD_ENCOUNTER',
              wordId,
              senseId,
              solved: true,
              encounterToken: encounter.wordView.encounterToken,
            })
              .then(() => {
                if (!mountedRef.current) return;
                onWordSolvedOnPage(encounter.lemma);
              })
              .catch(() => {});
          }}
          onMissed={(wordId, senseId) => {
            void sendBgMessage({
              type: 'RECORD_WORD_ENCOUNTER',
              wordId,
              senseId,
              solved: false,
              encounterToken: encounter.wordView.encounterToken,
            }).catch(() => {});
          }}
          onReExplainWithAi={(wordForm, sentence) => {
            const snap: SelectionSnapshot = {
              text: wordForm,
              rect: {
                top: encounter.rect.top,
                left: encounter.rect.left,
                bottom: encounter.rect.bottom,
                right: encounter.rect.right,
                width: encounter.rect.width,
                height: encounter.rect.height,
              },
              sentence,
              paragraph: sentence,
              sourceUrl: window.location.href,
              sourceTitle: document.title || window.location.hostname,
            };
            void openDialogFromSnapshot(snap, 'word');
          }}
          onClose={() => setEncounter(null)}
        />
      )}
    </div>
  );
}
