import { useEffect, useMemo, useRef, useState } from 'react';
import type { WordEntry, WordSense } from '../../shared/types/models';
import type { WordEncounterChoice } from '../../shared/types/puzzle';
import { MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';

export interface WordEncounterBubbleProps {
  word: WordEntry;
  initialSense: WordSense;
  encounterSentence: string;
  wordForm: string;
  anchorRect: DOMRect;
  onSolved: (wordId: string, senseId: string) => void;
  onMissed: (wordId: string, senseId: string) => void;
  onReExplainWithAi: (wordForm: string, sentence: string) => void;
  onClose: () => void;
}

function deterministicShuffle<T>(items: T[], seedStr: string): T[] {
  const arr = [...items];
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) {
    seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
  }
  for (let i = arr.length - 1; i > 0; i--) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function renderBoldTarget(sentence: string, target: string) {
  if (!target.trim()) return sentence;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = sentence.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, idx) =>
    part.toLowerCase() === target.toLowerCase() ? (
      <strong key={idx} style={{ color: 'var(--lr-accent-ink)' }}>
        {part}
      </strong>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function WordEncounterBubble({
  word,
  initialSense,
  encounterSentence,
  wordForm,
  anchorRect,
  onSolved,
  onMissed,
  onReExplainWithAi,
  onClose,
}: WordEncounterBubbleProps) {
  const [senseIndex, setSenseIndex] = useState(() => {
    const idx = word.senses.findIndex((s) => s.senseId === initialSense.senseId);
    return idx >= 0 ? idx : 0;
  });
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);

  const activeSense = word.senses[senseIndex] ?? initialSense;

  const choices = useMemo<WordEncounterChoice[]>(() => {
    const base: WordEncounterChoice[] = [
      {
        id: 'correct',
        meaning: activeSense.contextMeaning,
        isCorrect: true,
        distinctionNote: activeSense.nuanceNote || '这正是它在此语境中的核心含义。',
      },
      ...activeSense.distractors.slice(0, 3).map((d, i) => ({
        id: `d_${i}`,
        meaning: d.meaning,
        isCorrect: false,
        distinctionNote: d.distinctionNote || '该项与原语境的细微侧重不同。',
      })),
    ];
    return deterministicShuffle(base, `${activeSense.senseId}:${encounterSentence}`);
  }, [activeSense, encounterSentence]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onMouseDown = (e: MouseEvent) => {
      const path = e.composedPath ? e.composedPath() : [];
      if (bubbleRef.current && (path.includes(bubbleRef.current) || bubbleRef.current.contains(e.target as Node))) {
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [onClose]);

  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const left = Math.max(12, Math.min(vw - 382, anchorRect.left));
  const top =
    anchorRect.bottom + 360 > vh && anchorRect.top > 360
      ? Math.max(12, anchorRect.top - 340)
      : Math.max(12, Math.min(vh - 200, anchorRect.bottom + 8));

  const selectedChoice = choices.find((c) => c.id === selectedChoiceId) ?? null;
  const displayMastery = selectedChoice?.isCorrect
    ? Math.min(MASTERY_MAX, activeSense.masteryLevel + 1)
    : activeSense.masteryLevel;

  const handleChoose = (choice: WordEncounterChoice) => {
    if (selectedChoiceId) return;
    setSelectedChoiceId(choice.id);
    if (choice.isCorrect) {
      onSolved(word.id, activeSense.senseId);
    } else {
      onMissed(word.id, activeSense.senseId);
    }
  };

  const handleCycleSense = () => {
    setSelectedChoiceId(null);
    setSenseIndex((prev) => (prev + 1) % word.senses.length);
  };

  return (
    <div
      ref={bubbleRef}
      className="lr-bubble lr-bubble--compact"
      style={{ top, left }}
      role="dialog"
      aria-label="LuminaRead 重遇词汇冷静解谜"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="lr-bubble-header" style={{ cursor: 'default' }}>
        <span className="lr-brand">
          <span className="lr-trigger-dot" />
          <span>重遇 · {word.displayWord}</span>
        </span>
        <div className="lr-header-actions">
          <span className="lr-mastery-dots" title={`掌握度：${MASTERY_LABELS[displayMastery]}`}>
            {Array.from({ length: MASTERY_MAX }, (_, idx) => (
              <span
                key={idx}
                className={`lr-dot ${idx < displayMastery ? 'lr-dot--filled' : ''}`}
              />
            ))}
          </span>
          <button
            type="button"
            className="lr-icon-btn"
            onClick={onClose}
            aria-label="关闭重遇卡片"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="lr-bubble-body">
        <div className="lr-target-quote">{renderBoldTarget(encounterSentence, wordForm)}</div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span className="lr-muted">结合这句语境，回想一下它在这里最贴近的意思：</span>
        </div>

        {word.senses.length > 1 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="lr-muted">
              已收录 {word.senses.length} 个语境义项（当前第 {senseIndex + 1} 个）
            </span>
            <button type="button" className="lr-link-btn" onClick={handleCycleSense}>
              查看另一义项
            </button>
          </div>
        )}

        <div className="lr-choice-list">
          {choices.map((choice) => {
            const isPicked = choice.id === selectedChoiceId;
            let cls = 'lr-choice-btn';
            if (selectedChoiceId) {
              if (choice.isCorrect) cls += ' lr-choice-btn--correct';
              else if (isPicked) cls += ' lr-choice-btn--missed';
            }
            return (
              <button
                key={choice.id}
                type="button"
                className={cls}
                disabled={selectedChoiceId !== null}
                onClick={() => handleChoose(choice)}
              >
                {choice.meaning}
              </button>
            );
          })}
        </div>

        {selectedChoice && (
          <div className={`lr-notice ${selectedChoice.isCorrect ? 'lr-notice--calm' : ''}`}>
            {selectedChoice.isCorrect ? (
              <div>
                <strong>想起来了</strong> · 当前掌握度：{MASTERY_LABELS[displayMastery]}。
                {activeSense.nuanceNote ? ` ${activeSense.nuanceNote}` : ''}
              </div>
            ) : (
              <div>
                <div>
                  <strong>细致区分：</strong>
                  {selectedChoice.distinctionNote}
                </div>
                <div style={{ marginTop: 4 }}>
                  本条记录的语境释义为「<strong>{activeSense.contextMeaning}</strong>」，下次再遇到时再从容回想即可。
                </div>
              </div>
            )}

            <details className="lr-past-badge" open>
              <summary>初次相遇卡片</summary>
              <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div className="lr-clause-text">“{activeSense.originalSentence}”</div>
                <a
                  href={activeSense.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="lr-link-btn"
                >
                  {activeSense.sourceTitle || activeSense.sourceUrl}
                </a>
              </div>
            </details>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 2 }}>
          <button
            type="button"
            className="lr-link-btn"
            onClick={() => onReExplainWithAi(wordForm, encounterSentence)}
          >
            这句里的意思好像不同？让 AI 按当前语境重讲
          </button>
        </div>
      </div>
    </div>
  );
}
