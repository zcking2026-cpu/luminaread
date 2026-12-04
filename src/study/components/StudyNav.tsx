import type { StudyTabHash } from '../../shared/types/messages';

export type StudyTabId = StudyTabHash;

export interface StudyNavProps {
  activeTab: StudyTabId;
  onSelect: (tab: StudyTabId) => void;
  dueSentenceCount: number;
  dueWordCount?: number;
}

export function StudyNav({
  activeTab,
  onSelect,
  dueSentenceCount,
  dueWordCount = 0,
}: StudyNavProps) {
  const totalDueCount = dueSentenceCount + dueWordCount;

  return (
    <nav className="study-nav" aria-label="安静书房导航">
      <div className="study-brand">
        <span className="study-brand-dot" />
        <div>
          <div className="study-brand-title">LuminaRead · 安静书房</div>
          <div className="study-brand-sub">沉下心读懂长难句，冷静回想学过的词</div>
        </div>
      </div>

      <div className="study-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'puzzle'}
          className={`study-tab ${activeTab === 'puzzle' ? 'study-tab--active' : ''}`}
          onClick={() => onSelect('puzzle')}
        >
          长难句冷静解谜{totalDueCount > 0 ? ` (${totalDueCount})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'notebook'}
          className={`study-tab ${activeTab === 'notebook' ? 'study-tab--active' : ''}`}
          onClick={() => onSelect('notebook')}
        >
          学习记录档案
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'glossary'}
          className={`study-tab ${activeTab === 'glossary' ? 'study-tab--active' : ''}`}
          onClick={() => onSelect('glossary')}
        >
          术语库
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reports'}
          className={`study-tab ${activeTab === 'reports' ? 'study-tab--active' : ''}`}
          onClick={() => onSelect('reports')}
        >
          纠错记录
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'settings'}
          className={`study-tab ${activeTab === 'settings' ? 'study-tab--active' : ''}`}
          onClick={() => onSelect('settings')}
        >
          设置与模型
        </button>
      </div>
    </nav>
  );
}
