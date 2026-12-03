import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { SentenceEntry } from '../../shared/types/models';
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

function readTabFromHash(): StudyTabId {
  const hash = window.location.hash.replace(/^#/, '');
  if (hash === 'notebook' || hash === 'settings' || hash === 'puzzle') {
    return hash;
  }
  return 'puzzle';
}

export function StudyApp() {
  const [activeTab, setActiveTab] = useState<StudyTabId>(readTabFromHash);
  const [dueSentenceCount, setDueSentenceCount] = useState(0);
  const [focusedSentenceId, setFocusedSentenceId] = useState<string | null>(null);
  const puzzleSessionCacheRef = useRef<Map<string, SentencePuzzle>>(new Map());

  const applyTheme = (theme: PublicSettings['theme']) => {
    document.documentElement.dataset.theme = theme;
  };

  const refreshDueCount = useCallback(async () => {
    try {
      const due = await sendBgMessage<SentenceEntry[]>({ type: 'GET_DUE_SENTENCES' });
      setDueSentenceCount(due.length);
    } catch {
      // ignore
    }
  }, []);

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
      />

      <main>
        {activeTab === 'puzzle' && (
          <PuzzleStudio
            focusedSentenceId={focusedSentenceId}
            onClearFocus={() => setFocusedSentenceId(null)}
            onOpenSettings={() => selectTab('settings')}
            onDataChanged={() => void refreshDueCount()}
            sessionCache={puzzleSessionCacheRef.current}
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
