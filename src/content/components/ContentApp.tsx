import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage } from '../../shared/messaging';
import type { ContentCommand, PageStateResponse, PageTranslationMode } from '../../shared/types/messages';
import type { SentenceEntry, WordEntry, WordSense } from '../../shared/types/models';
import type { Settings } from '../../shared/types/settings';
import { selectDueSense } from '../../shared/utils/mastery';
import { classifySelection, normalizeLemma } from '../../shared/utils/text';
import { captureSelectionSnapshot, type SelectionSnapshot } from '../selection';
import type { WordMarkClickPayload } from '../word-scanner';
import { DialogBubble, type BubbleMode } from './DialogBubble';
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

export function ContentApp({
  initialSettings,
  onToggleBilingual,
  isBilingualEnabled,
  onSetTranslationMode,
  getTranslationMode,
  onSetBilingualStyle,
  onRunWordScan,
  onClearWordScan,
  onWordSolvedOnPage,
  registerMarkClickHandler,
}: ContentAppProps) {
  const [settings, setSettings] = useState<Settings>(initialSettings);
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>(
    () => getTranslationMode?.() ?? (isBilingualEnabled?.() ? 'bilingual' : 'off'),
  );
  const settingsRef = useRef<Settings>(settings);
  const translationModeRef = useRef<PageTranslationMode>(translationMode);
  const [scannedCount, setScannedCount] = useState(0);

  const commitSettings = useCallback((next: Settings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const commitTranslationMode = useCallback((nextMode: PageTranslationMode) => {
    translationModeRef.current = nextMode;
    setTranslationMode(nextMode);
  }, []);
  const [selectionTrigger, setSelectionTrigger] = useState<SelectionSnapshot | null>(null);
  const [dialogState, setDialogState] = useState<{
    snapshot: SelectionSnapshot;
    mode: BubbleMode;
    existingWord: WordEntry | null;
  } | null>(null);
  const [encounter, setEncounter] = useState<ActiveEncounter | null>(null);

  const currentDomain = window.location.hostname;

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

  // Initial scan on mount
  useEffect(() => {
    void refreshWordScan(settingsRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

      const prev = settingsRef.current;
      const next: Settings = {
        ...prev,
        ...rawNew,
        primaryProvider: rawNew.primaryProvider
          ? { ...prev.primaryProvider, ...rawNew.primaryProvider }
          : prev.primaryProvider,
        fastTranslationProvider:
          rawNew.fastTranslationProvider === undefined
            ? prev.fastTranslationProvider
            : rawNew.fastTranslationProvider,
        mutedDomains: Array.isArray(rawNew.mutedDomains)
          ? rawNew.mutedDomains
          : prev.mutedDomains,
      };

      commitSettings(next);

      if (next.bilingualStyle !== prev.bilingualStyle) {
        onSetBilingualStyle?.(next.bilingualStyle);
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
    };

    chrome.storage.onChanged.addListener(onStorageChange);
    return () => chrome.storage.onChanged.removeListener(onStorageChange);
  }, [commitSettings, onSetBilingualStyle, refreshWordScan]);

  // Register click handler for subtle word encounter underlines
  useEffect(() => {
    registerMarkClickHandler((payload) => {
      void (async () => {
        try {
          const word = await sendBgMessage<WordEntry | null>({
            type: 'GET_WORD_BY_LEMMA',
            lemma: payload.lemma,
          });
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
  }, [registerMarkClickHandler]);

  const openDialogFromSnapshot = useCallback(
    async (snap: SelectionSnapshot | null, forcedMode?: BubbleMode) => {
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

      setDialogState({ snapshot: effectiveSnap, mode, existingWord });
    },
    [],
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
      if (onSetTranslationMode) {
        onSetTranslationMode(nextMode);
      } else if (onToggleBilingual && isBilingualEnabled) {
        const currentlyEnabled = isBilingualEnabled();
        if ((nextMode !== 'off') !== currentlyEnabled) {
          onToggleBilingual(nextMode === 'off' ? undefined : nextMode);
        }
      }
      commitTranslationMode(nextMode);

      if (nextMode === 'bilingual' || nextMode === 'chinese') {
        commitSettings({
          ...settingsRef.current,
          preferredTranslationMode: nextMode,
        });
        void sendBgMessage<Settings>({
          type: 'SAVE_SETTINGS',
          patch: { preferredTranslationMode: nextMode },
        }).catch(() => {});
      }
    },
    [
      commitSettings,
      commitTranslationMode,
      isBilingualEnabled,
      onSetTranslationMode,
      onToggleBilingual,
    ],
  );

  // Listen for background commands (Alt+Q, Alt+T, Popup toggles)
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
        const preferred = settingsRef.current.preferredTranslationMode ?? 'bilingual';
        const nextMode: PageTranslationMode =
          translationModeRef.current === 'off' ? preferred : 'off';
        if (onSetTranslationMode) {
          onSetTranslationMode(nextMode);
        } else {
          onToggleBilingual?.(preferred);
        }
        commitTranslationMode(nextMode);
        sendResponse({ ok: true, enabled: nextMode !== 'off', mode: nextMode });
        return false;
      }

      if (msg.type === 'SET_BILINGUAL_STYLE') {
        onSetBilingualStyle?.(msg.style);
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'GET_PAGE_STATE') {
        const mode = translationModeRef.current;
        const state: PageStateResponse = {
          bilingualEnabled: mode !== 'off',
          translationMode: mode,
          scannedCount,
          domain: currentDomain,
        };
        sendResponse(state);
        return false;
      }

      if (msg.type === 'REFRESH_WORD_SCAN') {
        void sendBgMessage<Settings>({ type: 'GET_SETTINGS' }).then((latest) => {
          commitSettings(latest);
          onSetBilingualStyle?.(latest.bilingualStyle);
          void refreshWordScan(latest);
          sendResponse({ ok: true });
        });
        return true;
      }

      return false;
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [
    applyTranslationMode,
    commitSettings,
    commitTranslationMode,
    currentDomain,
    onSetBilingualStyle,
    onSetTranslationMode,
    onToggleBilingual,
    openDialogFromSnapshot,
    refreshWordScan,
    scannedCount,
  ]);

  return (
    <div className="lr-root" data-theme={settings.theme}>
      {translationMode !== 'off' && (
        <div
          className="lr-mode-pill"
          role="group"
          aria-label="页面翻译模式切换"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {(
            [
              { mode: 'chinese', label: '纯中文' },
              { mode: 'bilingual', label: '双语' },
              { mode: 'off', label: '原文' },
            ] as const
          ).map((item) => {
            const active = translationMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                className={`lr-mode-pill-btn ${active ? 'lr-mode-pill-btn--active' : ''}`}
                aria-pressed={active}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyTranslationMode(item.mode)}
              >
                {item.label}
              </button>
            );
          })}
        </div>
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
          existingWord={dialogState.existingWord}
          onClose={() => {
            setDialogState(null);
            void refreshWordScan(settingsRef.current);
          }}
          onOpenSettings={() => {
            void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' });
          }}
          openStream={openBgStream}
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
