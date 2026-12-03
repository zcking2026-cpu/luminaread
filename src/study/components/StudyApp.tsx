import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage, type OpenStreamFn } from '../../shared/messaging';
import type { SentenceEntry, WordEntry } from '../../shared/types/models';
import type { SentencePuzzle } from '../../shared/types/puzzle';
import {
  DEFAULT_PUBLIC_SETTINGS,
  type AdminSettingsView,
  type PublicSettings,
} from '../../shared/types/settings';
import { NotebookView } from './NotebookView';
import { PuzzleStudio } from './PuzzleStudio';
import { SettingsView } from './SettingsView';
import { StudyNav, type StudyTabId } from './StudyNav';
import { useSentenceReviewQueue } from './useSentenceReviewQueue';

export interface StudyAppProps {
  openStream?: OpenStreamFn;
}

function readTabFromHash(): StudyTabId {
  const hash = window.location.hash.replace(/^#/, '');
  if (hash === 'notebook' || hash === 'settings' || hash === 'puzzle') {
    return hash;
  }
  return 'puzzle';
}

export function StudyApp({ openStream = openBgStream }: StudyAppProps = {}) {
  const [activeTab, setActiveTab] = useState<StudyTabId>(readTabFromHash);
  const [dueSentenceCount, setDueSentenceCount] = useState(0);
  const [dueWordCount, setDueWordCount] = useState(0);
  const [focusedSentenceId, setFocusedSentenceId] = useState<string | null>(null);
  const puzzleSessionCacheRef = useRef<Map<string, SentencePuzzle>>(new Map());

  const applyTheme = (theme: PublicSettings['theme']) => {
    document.documentElement.dataset.theme = theme;
  };

  const refreshDueCount = useCallback(async () => {
    const [dueSentencesRes, dueWordsRes] = await Promise.allSettled([
      sendBgMessage<SentenceEntry[]>({ type: 'GET_DUE_SENTENCES' }),
      sendBgMessage<WordEntry[]>({ type: 'GET_DUE_WORDS' }),
    ]);
    if (dueSentencesRes.status === 'fulfilled' && Array.isArray(dueSentencesRes.value)) {
      setDueSentenceCount(dueSentencesRes.value.length);
    }
    if (dueWordsRes.status === 'fulfilled' && Array.isArray(dueWordsRes.value)) {
      setDueWordCount(dueWordsRes.value.length);
    }
  }, []);

  const reviewQueue = useSentenceReviewQueue({
    onDataChanged: refreshDueCount,
  });

  useEffect(() => {
    void refreshDueCount();
    void sendBgMessage<AdminSettingsView>({ type: 'GET_ADMIN_SETTINGS' })
      .then((s) => applyTheme(s.theme))
      .catch(() => applyTheme(DEFAULT_PUBLIC_SETTINGS.theme));

    const onHashChange = () => setActiveTab(readTabFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [refreshDueCount]);

  const selectTab = (tab: StudyTabId) => {
    setActiveTab(tab);
    if (window.location.hash !== `#${tab}`) {
      window.location.hash = tab;
    }
  };

  return (
    <div className="study-shell">
      <StudyNav
        activeTab={activeTab}
        onSelect={selectTab}
        dueSentenceCount={dueSentenceCount}
        dueWordCount={dueWordCount}
      />

      {reviewQueue.failedReviews.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
          {reviewQueue.failedReviews.map((item) => {
            const isRetrying = reviewQueue.savingOpIds.includes(item.attempt.clientOpId);
            return (
              <div
                key={item.attempt.clientOpId}
                className="study-notice study-notice--warn"
                role="alert"
              >
                <div>{item.error}</div>
                <div className="study-row" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="study-btn study-btn--primary"
                    disabled={isRetrying}
                    onClick={() => void reviewQueue.submitReview(item.attempt)}
                  >
                    重试保存复习记录
                  </button>
                  <button
                    type="button"
                    className="study-btn"
                    disabled={isRetrying}
                    onClick={() => reviewQueue.dismissFailedReview(item.attempt.clientOpId)}
                  >
                    忽略此条
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <main>
        {activeTab === 'puzzle' && (
          <PuzzleStudio
            focusedSentenceId={focusedSentenceId}
            onClearFocus={() => setFocusedSentenceId(null)}
            onOpenSettings={() => selectTab('settings')}
            onDataChanged={() => void refreshDueCount()}
            onSubmitReview={reviewQueue.submitReview}
            openStream={openStream}
            sessionCache={puzzleSessionCacheRef.current}
            dueWordCount={dueWordCount}
          />
        )}

        {activeTab === 'notebook' && (
          <NotebookView
            onPracticeSentence={(sentenceId) => {
              setFocusedSentenceId(sentenceId);
              selectTab('puzzle');
            }}
            onDataChanged={() => void refreshDueCount()}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            onSettingsChanged={(next: Pick<PublicSettings, 'theme'>) => {
              applyTheme(next.theme);
            }}
          />
        )}
      </main>
    </div>
  );
}
