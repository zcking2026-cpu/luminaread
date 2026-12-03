import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage } from '../../shared/messaging';
import type { ContentCommand, PageStateResponse, PageTranslationMode } from '../../shared/types/messages';
import type { SentenceEntry, WordEntry, WordSense } from '../../shared/types/models';
import type { Settings, TranslationStyle } from '../../shared/types/settings';
import { selectDueSense } from '../../shared/utils/mastery';
import { classifySelection, normalizeLemma } from '../../shared/utils/text';
import {
  makeProviderFingerprint,
  makeTranslationCacheProfile,
  normalizePageUrl,
} from '../../shared/utils/url';
import type { PageTranslationStateSnapshot } from '../../storage/page-state-repo';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../../storage/usage-repo';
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

const SETTINGS_STORAGE_KEY = 'luminaread_settings_v1';

export interface ContentAppProps {
  initialSettings: Settings;
  onToggleBilingual?: (preferred?: 'bilingual' | 'chinese') => boolean;
  isBilingualEnabled?: () => boolean;
  onSetTranslationMode?: (mode: PageTranslationMode) => void;
  getTranslationMode?: () => PageTranslationMode;
  onSetBilingualStyle?: (style: Settings['bilingualStyle']) => void;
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
  onRunWordScan: (dueWords: WordEntry[]) => number;
  onClearWordScan: () => void;
  onWordSolvedOnPage: (lemma: string) => void;
  registerMarkClickHandler: (cb: (payload: WordMarkClickPayload) => void) => void;
}

interface ActiveEncounter {
  word: WordEntry;
  sense: WordSense;
  sentence: string;
  wordForm: string;
  rect: DOMRect;
}

function isValidPageUsageSummary(val: unknown): val is PageUsageSummary {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as PageUsageSummary).totalTokens === 'number' &&
    typeof (val as PageUsageSummary).pricingStatus === 'string'
  );
}

function isValidPageStateSnapshot(val: unknown): val is PageTranslationStateSnapshot {
  return (
    typeof val === 'object' &&
    val !== null &&
    'mode' in val &&
    'hasLiveCache' in val &&
    'matchesActiveProvider' in val
  );
}

export function ContentApp({
  initialSettings,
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
  const [settings, setSettings] = useState<Settings>(initialSettings);
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>(
    () => getTranslationMode?.() ?? (isBilingualEnabled?.() ? 'bilingual' : 'off'),
  );
  const activePageUrlRef = useRef<string>(normalizePageUrl(window.location.href));
  const pageGenerationRef = useRef<number>(0);
  const intentSeqRef = useRef<number>(0);
  const pendingAutoRestoreBaselineIntentRef = useRef<number | null>(null);
  const settingsSyncVersionRef = useRef<number>(0);
  const profileVersionRef = useRef<number>(0);
  const autoRestorePendingRef = useRef<boolean>(false);
  const localStyleSeqRef = useRef<number>(0);
  const settingsRef = useRef<Settings>(settings);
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
    existingWord: WordEntry | null;
  } | null>(null);
  const [encounter, setEncounter] = useState<ActiveEncounter | null>(null);

  const currentDomain = window.location.hostname;
  const normalizedDomain = currentDomain.trim().toLowerCase();

  const commitSettings = useCallback((next: Settings) => {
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
            pageGenerationRef.current === startGen &&
            normalizePageUrl(window.location.href) === targetUrl &&
            isValidPageUsageSummary(summary)
          ) {
            setPageUsage(summary);
          }
        })
        .catch(() => {});

      void sendBgMessage<PageTranslationStateSnapshot | null>({
        type: 'GET_PAGE_TRANSLATION_STATE',
        pageUrl: targetUrl,
        translationStyle: capturedStyle,
      })
        .then((state) => {
          if (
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
    async (activeSettings: Settings) => {
      if (
        activeSettings.globalDoNotDisturb ||
        activeSettings.mutedDomains.includes(currentDomain)
      ) {
        onClearWordScan();
        setScannedCount(0);
        return;
      }
      try {
        const dueWords = await sendBgMessage<WordEntry[]>({ type: 'GET_DUE_WORDS' });
        const count = onRunWordScan(dueWords);
        setScannedCount(count);
      } catch {
        // Ignore transient background wake errors
      }
    },
    [currentDomain, onClearWordScan, onRunWordScan],
  );

  // Initial scan, page state auto-restore, and usage load on mount
  useEffect(() => {
    void refreshWordScan(settingsRef.current);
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
      rawNext: Partial<Settings>,
      source: 'storage' | 'rpc',
      options?: { expectedSyncVersion?: number; skipStyleCallback?: boolean },
    ): boolean => {
      if (source === 'rpc') {
        if (
          options?.expectedSyncVersion !== undefined &&
          settingsSyncVersionRef.current !== options.expectedSyncVersion
        ) {
          return false;
        }
        if (
          typeof rawNext.profileGeneration === 'number' &&
          rawNext.profileGeneration < settingsRef.current.profileGeneration
        ) {
          return false;
        }
      }

      const prev = settingsRef.current;
      const next: Settings = {
        ...prev,
        ...rawNext,
        primaryProvider: rawNext.primaryProvider
          ? { ...prev.primaryProvider, ...rawNext.primaryProvider }
          : prev.primaryProvider,
        fastTranslationProvider:
          rawNext.fastTranslationProvider === undefined
            ? prev.fastTranslationProvider
            : rawNext.fastTranslationProvider,
        mutedDomains: Array.isArray(rawNext.mutedDomains)
          ? rawNext.mutedDomains
          : prev.mutedDomains,
        hiddenDockDomains: Array.isArray(rawNext.hiddenDockDomains)
          ? rawNext.hiddenDockDomains
          : prev.hiddenDockDomains,
        translationStyle:
          rawNext.translationStyle === 'concise' || rawNext.translationStyle === 'standard'
            ? rawNext.translationStyle
            : prev.translationStyle,
        highlightKeyPoints:
          typeof rawNext.highlightKeyPoints === 'boolean'
            ? rawNext.highlightKeyPoints
            : prev.highlightKeyPoints,
        profileGeneration:
          typeof rawNext.profileGeneration === 'number' &&
          Number.isFinite(rawNext.profileGeneration)
            ? Math.max(prev.profileGeneration, Math.floor(rawNext.profileGeneration))
            : prev.profileGeneration,
      };

      const prevProvider = prev.fastTranslationProvider ?? prev.primaryProvider;
      const nextProvider = next.fastTranslationProvider ?? next.primaryProvider;
      const providerChanged =
        makeProviderFingerprint(prevProvider) !== makeProviderFingerprint(nextProvider);
      const styleChanged = next.translationStyle !== prev.translationStyle;
      const profileChanged =
        providerChanged ||
        styleChanged ||
        makeTranslationCacheProfile(prevProvider, prev.translationStyle) !==
          makeTranslationCacheProfile(nextProvider, next.translationStyle) ||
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
        prev.mutedDomains.length !== next.mutedDomains.length ||
        prev.mutedDomains.some((domain, i) => domain !== next.mutedDomains[i]);

      if (dndChanged) {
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

  // Keep settings live-synced across open tabs via chrome.storage.onChanged
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;

    const onStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'local') return;
      const rawNew = changes[SETTINGS_STORAGE_KEY]?.newValue as Partial<Settings> | undefined;
      if (!rawNew || typeof rawNew !== 'object') return;
      settingsSyncVersionRef.current += 1;
      applyIncomingSettingsSnapshot(rawNew, 'storage');
    };

    chrome.storage.onChanged.addListener(onStorageChange);
    return () => chrome.storage.onChanged.removeListener(onStorageChange);
  }, [applyIncomingSettingsSnapshot]);

  // Register click handler for subtle word encounter underlines
  useEffect(() => {
    registerMarkClickHandler((payload) => {
      void (async () => {
        syncPageUrlIfChanged();
        const startGen = pageGenerationRef.current;
        const startUrl = activePageUrlRef.current;
        try {
          const word = await sendBgMessage<WordEntry | null>({
            type: 'GET_WORD_BY_LEMMA',
            lemma: payload.lemma,
          });
          if (
            syncPageUrlIfChanged() ||
            pageGenerationRef.current !== startGen ||
            activePageUrlRef.current !== startUrl
          ) {
            return;
          }
          if (!word || word.senses.length === 0) return;
          const dueSense = selectDueSense(word) ?? word.senses[0];
          setSelectionTrigger(null);
          setDialogState(null);
          setEncounter({
            word,
            sense: dueSense,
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

      let existingWord: WordEntry | null = null;
      if (mode === 'word' && effectiveSnap.text) {
        try {
          existingWord = await sendBgMessage<WordEntry | null>({
            type: 'GET_WORD_BY_LEMMA',
            lemma: normalizeLemma(effectiveSnap.text),
          });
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
        void sendBgMessage<Settings>({
          type: 'SAVE_SETTINGS',
          patch: { preferredTranslationMode: nextMode },
        }).catch(() => {});
      }

      if (activePageUrlRef.current) {
        void sendBgMessage({
          type: 'SAVE_PAGE_TRANSLATION_STATE',
          pageUrl: activePageUrlRef.current,
          pageTitle: document.title || '',
          mode: nextMode,
        }).catch(() => {});
      }
    },
    [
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

      let committed: Settings;
      try {
        committed = await sendBgMessage<Settings>({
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

      const committedStyle: TranslationStyle =
        committed.translationStyle === 'concise' ? 'concise' : 'standard';
      const committedGen =
        typeof committed.profileGeneration === 'number' && Number.isFinite(committed.profileGeneration)
          ? Math.floor(committed.profileGeneration)
          : settingsRef.current.profileGeneration;
      const currentGen = settingsRef.current.profileGeneration;
      const storageUnchanged = settingsSyncVersionRef.current === reqSyncVersion;
      const matchesObservedCurrent =
        currentGen === committedGen && settingsRef.current.translationStyle === committedStyle;

      // Apply freshness guard to BOTH settings assignment AND live authorization (F-003):
      // A newer conflicting storage generation (e.g. gen 3 arriving before gen 2 dock reply) blocks stale live upgrade.
      if (committedGen < currentGen || (!storageUnchanged && !matchesObservedCurrent)) {
        return;
      }

      if (storageUnchanged) {
        const applied = applyIncomingSettingsSnapshot(
          {
            ...committed,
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
      void sendBgMessage<Settings>({
        type: 'SET_HIGHLIGHT_KEY_POINTS',
        enabled: nextEnabled,
      })
        .then((updated) => {
          if (
            updated &&
            typeof updated === 'object' &&
            typeof updated.highlightKeyPoints === 'boolean' &&
            settingsSyncVersionRef.current === reqSyncVersion
          ) {
            commitSettings({
              ...settingsRef.current,
              highlightKeyPoints: updated.highlightKeyPoints,
            });
          }
        })
        .catch(() => {});
    },
    [commitSettings, onSetHighlightKeyPoints],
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
    const capturedProvider =
      settingsRef.current.fastTranslationProvider ?? settingsRef.current.primaryProvider;
    const capturedBaseProviderFp = makeProviderFingerprint(capturedProvider);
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
        pageTitle: document.title || '',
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
    const nextHidden = settingsRef.current.hiddenDockDomains.includes(normalizedDomain)
      ? settingsRef.current.hiddenDockDomains
      : [...settingsRef.current.hiddenDockDomains, normalizedDomain];
    commitSettings({ ...settingsRef.current, hiddenDockDomains: nextHidden });

    void sendBgMessage<Settings>({
      type: 'SET_DOCK_DOMAIN_HIDDEN',
      domain: normalizedDomain,
      hidden: true,
    })
      .then((updated) => {
        if (updated && typeof updated === 'object' && Array.isArray(updated.hiddenDockDomains)) {
          commitSettings({
            ...settingsRef.current,
            hiddenDockDomains: updated.hiddenDockDomains,
          });
        }
      })
      .catch(() => {});
  }, [commitSettings, normalizedDomain]);

  const handleDockDragCommit = useCallback(
    (ratio: number) => {
      const clamped = Math.min(0.9, Math.max(0.08, ratio));
      commitSettings({ ...settingsRef.current, floatingDockTopRatio: clamped });
      void sendBgMessage<Settings>({
        type: 'SET_FLOATING_DOCK_TOP_RATIO',
        ratio: clamped,
      })
        .then((updated) => {
          if (
            updated &&
            typeof updated === 'object' &&
            typeof updated.floatingDockTopRatio === 'number'
          ) {
            commitSettings({
              ...settingsRef.current,
              floatingDockTopRatio: updated.floatingDockTopRatio,
            });
          }
        })
        .catch(() => {});
    },
    [commitSettings],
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

  // Listen for background commands (Alt+Q, Alt+T, Popup toggles, continuation)
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;

    const listener = (
      msg: ContentCommand,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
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
        void sendBgMessage<Settings>({ type: 'GET_SETTINGS' })
          .then((latest) => {
            if (latest && typeof latest === 'object') {
              const applied = applyIncomingSettingsSnapshot(latest, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
              });
              if (applied) {
                onSetBilingualStyle?.(latest.bilingualStyle);
                void refreshWordScan(latest);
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
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [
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
  ]);

  const showDock =
    settings.showFloatingDock &&
    !settings.hiddenDockDomains.some((d) => d.trim().toLowerCase() === normalizedDomain);
  const activeTranslationProvider = settings.fastTranslationProvider ?? settings.primaryProvider;
  const activeModelLabel =
    activeTranslationProvider.model.trim() || activeTranslationProvider.name || '未配置模型';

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
            sendBgMessage<{ word: WordEntry; sense: WordSense; deduplicated: boolean }>({
              type: 'UPSERT_WORD_SENSE',
              input,
            })
          }
          onRemoveWordSense={async (wordId, senseId) => {
            await sendBgMessage({ type: 'REMOVE_WORD_SENSE', wordId, senseId });
          }}
          onSaveSentence={(input) =>
            sendBgMessage<{ entry: SentenceEntry; deduplicated: boolean }>({
              type: 'UPSERT_SENTENCE',
              input,
            })
          }
          onDeleteSentence={async (id) => {
            await sendBgMessage({ type: 'DELETE_SENTENCE', id });
          }}
        />
      )}

      {encounter && (
        <WordEncounterBubble
          word={encounter.word}
          initialSense={encounter.sense}
          encounterSentence={encounter.sentence}
          wordForm={encounter.wordForm}
          anchorRect={encounter.rect}
          onSolved={(wordId, senseId) => {
            void sendBgMessage({
              type: 'RECORD_WORD_ENCOUNTER',
              wordId,
              senseId,
              solved: true,
            }).then(() => {
              onWordSolvedOnPage(encounter.word.lemma);
            });
          }}
          onMissed={(wordId, senseId) => {
            void sendBgMessage({
              type: 'RECORD_WORD_ENCOUNTER',
              wordId,
              senseId,
              solved: false,
            });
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
