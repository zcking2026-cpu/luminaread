import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { ScanVocabularyEntry, TabWordView } from '../../shared/types/messages';
import type { ContentPublicSettings } from '../../shared/types/settings';
import type { WordMarkClickPayload } from '../word-scanner';

function makeEncounterOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `enc_${crypto.randomUUID()}`;
  }
  return `enc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface ActiveEncounter {
  opId: string;
  lemma: string;
  wordView: TabWordView;
  sentence: string;
  wordForm: string;
  rect: DOMRect;
}

export interface UseWordEncounterOptions {
  initialSettings: ContentPublicSettings;
  mountedRef: MutableRefObject<boolean>;
  activePageUrlRef: MutableRefObject<string>;
  pageGenerationRef: MutableRefObject<number>;
  syncPageUrlIfChanged: () => boolean;
  onRunWordScan: (vocab: ScanVocabularyEntry[]) => number;
  onClearWordScan: () => void;
  onWordSolvedOnPage: (lemma: string) => void;
  registerMarkClickHandler: (cb: (payload: WordMarkClickPayload) => void) => void;
  onBeforeOpenEncounter?: () => void;
}

export function isValidTabWordView(val: unknown): val is TabWordView {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as TabWordView).wordId === 'string' &&
    typeof (val as TabWordView).senseId === 'string' &&
    typeof (val as TabWordView).contextMeaning === 'string'
  );
}

/**
 * Manages vocabulary scanning with sequence/mount guards against stale responses,
 * underline mark click lookups (`GET_WORD_FOR_TAB`), encounter quiz open/close state,
 * and `RECORD_WORD_ENCOUNTER` submission with `encounterToken` and `clientOpId`.
 */
export function useWordEncounter({
  initialSettings,
  mountedRef,
  activePageUrlRef,
  pageGenerationRef,
  syncPageUrlIfChanged,
  onRunWordScan,
  onClearWordScan,
  onWordSolvedOnPage,
  registerMarkClickHandler,
  onBeforeOpenEncounter,
}: UseWordEncounterOptions) {
  const [scannedCount, setScannedCount] = useState(0);
  const [encounter, setEncounter] = useState<ActiveEncounter | null>(null);
  const encounterRef = useRef<ActiveEncounter | null>(encounter);
  encounterRef.current = encounter;

  const scanSeqRef = useRef<number>(0);
  const localMountedRef = useRef<boolean>(true);
  const initialSettingsRef = useRef<ContentPublicSettings>(initialSettings);

  const callbacksRef = useRef({
    onRunWordScan,
    onClearWordScan,
    onWordSolvedOnPage,
    onBeforeOpenEncounter,
  });
  callbacksRef.current = {
    onRunWordScan,
    onClearWordScan,
    onWordSolvedOnPage,
    onBeforeOpenEncounter,
  };

  const refreshWordScan = useCallback(
    async (activeSettings: ContentPublicSettings) => {
      const seq = ++scanSeqRef.current;
      if (!localMountedRef.current || !mountedRef.current) return;
      if (activeSettings.globalDoNotDisturb || activeSettings.isCurrentDomainMuted) {
        callbacksRef.current.onClearWordScan();
        setScannedCount(0);
        return;
      }
      try {
        const vocab = await sendBgMessage<ScanVocabularyEntry[]>({
          type: 'GET_SCAN_VOCABULARY',
        });
        if (!localMountedRef.current || !mountedRef.current || scanSeqRef.current !== seq) {
          return;
        }
        const count = callbacksRef.current.onRunWordScan(Array.isArray(vocab) ? vocab : []);
        setScannedCount(count);
      } catch {
        // Ignore transient background wake errors
      }
    },
    [mountedRef],
  );

  useEffect(() => {
    localMountedRef.current = true;
    void refreshWordScan(initialSettingsRef.current);
    return () => {
      localMountedRef.current = false;
      scanSeqRef.current += 1;
    };
  }, [refreshWordScan]);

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
            !localMountedRef.current ||
            !mountedRef.current ||
            syncPageUrlIfChanged() ||
            pageGenerationRef.current !== startGen ||
            activePageUrlRef.current !== startUrl
          ) {
            return;
          }
          if (!isValidTabWordView(wordView)) return;
          callbacksRef.current.onBeforeOpenEncounter?.();
          setEncounter({
            opId: makeEncounterOpId(),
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
  }, [activePageUrlRef, mountedRef, pageGenerationRef, registerMarkClickHandler, syncPageUrlIfChanged]);

  const closeEncounter = useCallback(() => {
    setEncounter(null);
  }, []);

  const handleEncounterSolved = useCallback(
    (wordId: string, senseId: string) => {
      const target = encounterRef.current;
      if (!target) return;
      const targetLemma = target.lemma;
      void sendBgMessage({
        type: 'RECORD_WORD_ENCOUNTER',
        wordId,
        senseId,
        solved: true,
        encounterToken: target.wordView.encounterToken,
        clientOpId: target.opId,
      })
        .then(() => {
          if (!localMountedRef.current || !mountedRef.current) return;
          callbacksRef.current.onWordSolvedOnPage(targetLemma);
        })
        .catch(() => {});
    },
    [mountedRef],
  );

  const handleEncounterMissed = useCallback((wordId: string, senseId: string) => {
    const target = encounterRef.current;
    if (!target) return;
    void sendBgMessage({
      type: 'RECORD_WORD_ENCOUNTER',
      wordId,
      senseId,
      solved: false,
      encounterToken: target.wordView.encounterToken,
      clientOpId: target.opId,
    }).catch(() => {});
  }, []);

  return {
    scannedCount,
    encounter,
    refreshWordScan,
    closeEncounter,
    handleEncounterSolved,
    handleEncounterMissed,
  };
}
