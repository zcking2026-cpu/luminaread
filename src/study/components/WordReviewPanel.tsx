import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import { makeWordSenseItemId } from '../../shared/types/learning';
import type { WordEntry, WordSense } from '../../shared/types/models';
import type { WordEncounterChoice } from '../../shared/types/puzzle';
import { isSenseDue, MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';

export interface WordReviewPanelProps {
  onDataChanged?: () => void;
  onSubmitWordReview?: (attempt: PendingWordReviewAttempt) => Promise<WordSense | null | void>;
  lastSavedWordSense?: SavedWordSenseRecord | null;
}

interface WordReviewCard {
  key: string;
  wordId: string;
  displayWord: string;
  lemma: string;
  sense: WordSense;
  isDue: boolean;
}

export interface PendingWordReviewAttempt {
  wordId: string;
  senseId: string;
  solved: boolean;
  hintsUsed: 0 | 1;
  clientOpId: string;
}

export interface FailedWordReviewItem {
  attempt: PendingWordReviewAttempt;
  error: string;
}

export interface SavedWordSenseRecord {
  wordId: string;
  senseId: string;
  sense: WordSense;
  seq: number;
}

export interface UseWordReviewQueueOptions {
  onDataChanged?: () => void | Promise<void>;
}

export function useWordReviewQueue({ onDataChanged }: UseWordReviewQueueOptions = {}) {
  const [failedReviews, setFailedReviews] = useState<FailedWordReviewItem[]>([]);
  const [savingOpIds, setSavingOpIds] = useState<string[]>([]);
  const [lastSavedSense, setLastSavedSense] = useState<SavedWordSenseRecord | null>(null);
  const mountedRef = useRef(true);
  const inFlightOpsRef = useRef<Set<string>>(new Set());
  const saveSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submitWordReview = useCallback(
    async (attempt: PendingWordReviewAttempt): Promise<WordSense | null> => {
      const opId = attempt.clientOpId;
      if (inFlightOpsRef.current.has(opId)) return null;
      inFlightOpsRef.current.add(opId);
      if (mountedRef.current) {
        setSavingOpIds((prev) => (prev.includes(opId) ? prev : [...prev, opId]));
      }
      try {
        const updatedSense = await sendBgMessage<WordSense>({
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: attempt.wordId,
          senseId: attempt.senseId,
          solved: attempt.solved,
          puzzleType: 'study-word-review',
          hintsUsed: attempt.hintsUsed,
          clientOpId: opId,
        });
        if (!mountedRef.current) return null;
        setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== opId));
        if (
          updatedSense &&
          typeof updatedSense === 'object' &&
          typeof updatedSense.masteryLevel === 'number'
        ) {
          saveSeqRef.current += 1;
          setLastSavedSense({
            wordId: attempt.wordId,
            senseId: attempt.senseId,
            sense: updatedSense,
            seq: saveSeqRef.current,
          });
        }
        await onDataChanged?.();
        return updatedSense ?? null;
      } catch (err) {
        if (!mountedRef.current) return null;
        const message =
          err instanceof Error && err.message ? err.message : '生词复习记录保存失败，请点击重试。';
        setFailedReviews((prev) => {
          const exists = prev.some((item) => item.attempt.clientOpId === opId);
          if (exists) {
            return prev.map((item) =>
              item.attempt.clientOpId === opId ? { attempt, error: message } : item,
            );
          }
          return [...prev, { attempt, error: message }];
        });
        return null;
      } finally {
        inFlightOpsRef.current.delete(opId);
        if (mountedRef.current) {
          setSavingOpIds((prev) => prev.filter((id) => id !== opId));
        }
      }
    },
    [onDataChanged],
  );

  const dismissFailedReview = useCallback((clientOpId: string) => {
    setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== clientOpId));
  }, []);

  return {
    failedReviews,
    savingOpIds,
    lastSavedSense,
    submitWordReview,
    dismissFailedReview,
  };
}

function getCardKey(wordId: string, senseId: string): string {
  return makeWordSenseItemId(wordId, senseId);
}

function makeWordReviewOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `word_review_${crypto.randomUUID()}`;
  }
  return `word_review_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function deterministicShuffle<T>(items: readonly T[], seedStr: string): T[] {
  const arr = [...items];
  let seed = 0;
  for (let i = 0; i < seedStr.length; i += 1) {
    seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
  }
  for (let i = arr.length - 1; i > 0; i -= 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function buildWordReviewCards(
  dueWords: readonly WordEntry[],
  allWords: readonly WordEntry[],
  now: number = Date.now(),
): WordReviewCard[] {
  const wordMap = new Map<string, WordEntry>();
  for (const w of allWords) {
    if (!w.muted) {
      wordMap.set(w.id, w);
    }
  }
  for (const w of dueWords) {
    if (!w.muted && !wordMap.has(w.id)) {
      wordMap.set(w.id, w);
    }
  }

  const dueCards: WordReviewCard[] = [];
  const otherCards: WordReviewCard[] = [];

  for (const word of wordMap.values()) {
    for (const sense of word.senses) {
      if (sense.muted) continue;
      const due = isSenseDue(sense, now);
      const card: WordReviewCard = {
        key: getCardKey(word.id, sense.senseId),
        wordId: word.id,
        displayWord: word.displayWord,
        lemma: word.lemma,
        sense,
        isDue: due,
      };
      if (due) {
        dueCards.push(card);
      } else {
        otherCards.push(card);
      }
    }
  }

  dueCards.sort((a, b) => {
    const aDue = a.sense.nextEligibleAt ?? 0;
    const bDue = b.sense.nextEligibleAt ?? 0;
    if (aDue !== bDue) return aDue - bDue;
    if (a.sense.masteryLevel !== b.sense.masteryLevel) {
      return a.sense.masteryLevel - b.sense.masteryLevel;
    }
    return a.sense.createdAt - b.sense.createdAt;
  });

  otherCards.sort((a, b) => {
    if (a.sense.masteryLevel !== b.sense.masteryLevel) {
      return a.sense.masteryLevel - b.sense.masteryLevel;
    }
    return b.sense.updatedAt - a.sense.updatedAt;
  });

  return [...dueCards, ...otherCards];
}

function buildWordChoices(card: WordReviewCard): WordEncounterChoice[] {
  const normalizedCorrect = card.sense.contextMeaning.trim().toLowerCase();
  const validDistractors = card.sense.distractors.filter((d) => {
    const trimmed = d.meaning.trim();
    return trimmed.length > 0 && trimmed.toLowerCase() !== normalizedCorrect;
  });
  if (validDistractors.length === 0) {
    return [];
  }

  const base: WordEncounterChoice[] = [
    {
      id: 'correct',
      meaning: card.sense.contextMeaning,
      isCorrect: true,
      distinctionNote: card.sense.nuanceNote || '这正是它在此语境中的核心含义。',
    },
    ...validDistractors.slice(0, 3).map((d, idx) => ({
      id: `d_${idx}`,
      meaning: d.meaning,
      isCorrect: false,
      distinctionNote: d.distinctionNote || '该项与原语境的细微侧重不同。',
    })),
  ];

  return deterministicShuffle(
    base,
    `${getCardKey(card.wordId, card.sense.senseId)}:${card.sense.originalSentence}`,
  );
}

function renderHighlightedSentence(sentence: string, target: string) {
  const trimmed = target.trim();
  if (!trimmed) return sentence;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = sentence.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, idx) =>
    part.toLowerCase() === trimmed.toLowerCase() ? (
      <strong key={idx} style={{ color: 'var(--accent-ink)' }}>
        {part}
      </strong>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function WordReviewPanel({
  onDataChanged,
  onSubmitWordReview,
  lastSavedWordSense,
}: WordReviewPanelProps) {
  const [cards, setCards] = useState<WordReviewCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedCardKey, setSelectedCardKey] = useState<string | null>(null);
  const [cardOpId, setCardOpId] = useState<string>(() => makeWordReviewOpId());

  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);
  const [selfCheckSolved, setSelfCheckSolved] = useState<boolean | null>(null);
  const [hintOpen, setHintOpen] = useState(false);
  const [hintsUsed, setHintsUsed] = useState<0 | 1>(0);

  const localWordReviewQueue = useWordReviewQueue({ onDataChanged });
  const isExternallyManaged = onSubmitWordReview !== undefined;
  const effectiveLastSavedSense = isExternallyManaged
    ? (lastSavedWordSense ?? null)
    : localWordReviewQueue.lastSavedSense;
  const lastAppliedSaveSeqRef = useRef<number>(effectiveLastSavedSense?.seq ?? 0);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resetCardTurn = useCallback(() => {
    setSelectedChoiceId(null);
    setSelfCheckSolved(null);
    setHintOpen(false);
    setHintsUsed(0);
    setCardOpId(makeWordReviewOpId());
  }, []);

  const loadWords = useCallback(async () => {
    setLoading(true);
    const [dueRes, allRes] = await Promise.allSettled([
      sendBgMessage<WordEntry[]>({ type: 'GET_DUE_WORDS' }),
      sendBgMessage<WordEntry[]>({ type: 'LIST_WORDS' }),
    ]);
    if (!mountedRef.current) return;

    const dueWords =
      dueRes.status === 'fulfilled' && Array.isArray(dueRes.value) ? dueRes.value : [];
    const allWords =
      allRes.status === 'fulfilled' && Array.isArray(allRes.value) ? allRes.value : [];

    const ordered = buildWordReviewCards(dueWords, allWords);
    setCards(ordered);
    setSelectedCardKey((prev) => {
      if (prev && ordered.some((c) => c.key === prev)) {
        return prev;
      }
      return ordered.length > 0 ? ordered[0].key : null;
    });
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadWords();
  }, [loadWords]);

  const activeCard = useMemo(
    () => cards.find((c) => c.key === selectedCardKey) ?? null,
    [cards, selectedCardKey],
  );

  const choices = useMemo<WordEncounterChoice[]>(
    () => (activeCard ? buildWordChoices(activeCard) : []),
    [activeCard],
  );

  const applyUpdatedSenseToCards = useCallback(
    (wordId: string, senseId: string, updatedSense: WordSense) => {
      const targetKey = getCardKey(wordId, senseId);
      setCards((prev) =>
        prev.map((card) =>
          card.key === targetKey
            ? {
                ...card,
                sense: { ...card.sense, ...updatedSense },
                isDue: isSenseDue({ ...card.sense, ...updatedSense }),
              }
            : card,
        ),
      );
    },
    [],
  );

  useEffect(() => {
    if (!effectiveLastSavedSense) return;
    if (effectiveLastSavedSense.seq <= lastAppliedSaveSeqRef.current) return;
    lastAppliedSaveSeqRef.current = effectiveLastSavedSense.seq;
    applyUpdatedSenseToCards(
      effectiveLastSavedSense.wordId,
      effectiveLastSavedSense.senseId,
      effectiveLastSavedSense.sense,
    );
  }, [applyUpdatedSenseToCards, effectiveLastSavedSense]);

  const submitWordReview = useCallback(
    async (attempt: PendingWordReviewAttempt): Promise<void> => {
      if (isExternallyManaged && onSubmitWordReview) {
        const updatedSense = await onSubmitWordReview(attempt);
        if (
          mountedRef.current &&
          updatedSense &&
          typeof updatedSense === 'object' &&
          typeof updatedSense.masteryLevel === 'number'
        ) {
          applyUpdatedSenseToCards(attempt.wordId, attempt.senseId, updatedSense);
        }
        return;
      }
      await localWordReviewQueue.submitWordReview(attempt);
    },
    [
      applyUpdatedSenseToCards,
      isExternallyManaged,
      localWordReviewQueue,
      onSubmitWordReview,
    ],
  );

  const hasAnswered = selectedChoiceId !== null || selfCheckSolved !== null;

  const handleChooseOption = (choice: WordEncounterChoice) => {
    if (!activeCard || hasAnswered) return;
    setSelectedChoiceId(choice.id);
    void submitWordReview({
      wordId: activeCard.wordId,
      senseId: activeCard.sense.senseId,
      solved: choice.isCorrect,
      hintsUsed,
      clientOpId: cardOpId,
    });
  };

  const handleSelfCheck = (solved: boolean) => {
    if (!activeCard || hasAnswered) return;
    setSelfCheckSolved(solved);
    void submitWordReview({
      wordId: activeCard.wordId,
      senseId: activeCard.sense.senseId,
      solved,
      hintsUsed,
      clientOpId: cardOpId,
    });
  };

  const handleToggleHint = () => {
    setHintOpen((prev) => {
      const next = !prev;
      if (next) {
        setHintsUsed(1);
      }
      return next;
    });
  };

  const handleNextWord = () => {
    if (cards.length === 0) return;
    if (cards.length === 1) {
      resetCardTurn();
      void loadWords();
      return;
    }
    const curIdx = cards.findIndex((c) => c.key === activeCard?.key);
    const nextIdx = curIdx >= 0 ? (curIdx + 1) % cards.length : 0;
    setSelectedCardKey(cards[nextIdx].key);
    resetCardTurn();
  };

  if (loading) {
    return (
      <section className="study-card">
        <div className="study-muted">正在整理待回想的语境生词…</div>
      </section>
    );
  }

  if (!activeCard) {
    return (
      <section className="study-card">
        <h2 className="study-card-title">还没有可复习的生词</h2>
        <p className="study-muted" style={{ margin: 0 }}>
          在任意英文网页中选中想要沉淀的生词，按下快捷键 <kbd className="study-kbd">Alt+Q</kbd>{' '}
          完成语境查词后，词汇就会带着原句安静来到这里，供你随时冷静回想。
        </p>
      </section>
    );
  }

  const chosenChoice = choices.find((c) => c.id === selectedChoiceId) ?? null;
  const clampedMastery = Math.max(
    0,
    Math.min(MASTERY_MAX, Math.floor(activeCard.sense.masteryLevel)),
  );
  const masteryLabel = MASTERY_LABELS[clampedMastery] ?? '初遇';
  const dueCount = cards.filter((c) => c.isDue).length;
  const sourceLabel = activeCard.sense.sourceTitle || activeCard.sense.sourceUrl;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="study-card">
        <div className="study-row study-row--between">
          <div className="study-row">
            <label className="study-muted" htmlFor="word-review-select">
              当前复习词：
            </label>
            <select
              id="word-review-select"
              className="study-select"
              style={{ maxWidth: 360 }}
              value={activeCard.key}
              onChange={(e) => {
                setSelectedCardKey(e.target.value);
                resetCardTurn();
              }}
            >
              {cards.map((c, idx) => {
                const lvl = Math.max(0, Math.min(MASTERY_MAX, Math.floor(c.sense.masteryLevel)));
                return (
                  <option key={c.key} value={c.key}>
                    {idx + 1}. {c.displayWord}
                    {c.isDue ? ' · 待复习' : ''}（{MASTERY_LABELS[lvl] ?? '初遇'}）
                  </option>
                );
              })}
            </select>
          </div>
          <span className="study-muted">
            待复习 {dueCount} 项 · 共 {cards.length} 条语境义项
          </span>
        </div>
      </section>

      {!isExternallyManaged &&
        localWordReviewQueue.failedReviews.map((item) => {
          const isRetrying = localWordReviewQueue.savingOpIds.includes(item.attempt.clientOpId);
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
                  onClick={() => void localWordReviewQueue.submitWordReview(item.attempt)}
                >
                  重试保存复习记录
                </button>
                <button
                  type="button"
                  className="study-btn"
                  disabled={isRetrying}
                  onClick={() =>
                    localWordReviewQueue.dismissFailedReview(item.attempt.clientOpId)
                  }
                >
                  忽略此条
                </button>
              </div>
            </div>
          );
        })}

      <section className="study-card">
        <div className="study-row study-row--between">
          <div className="study-row">
            <h2 className="study-card-title" style={{ fontSize: 22 }}>
              {activeCard.displayWord}
            </h2>
            {activeCard.sense.phonetic && (
              <span className="study-muted">{activeCard.sense.phonetic}</span>
            )}
            {activeCard.sense.partOfSpeech && (
              <span className="study-pill">{activeCard.sense.partOfSpeech}</span>
            )}
            {activeCard.isDue && <span className="study-pill">待复习</span>}
          </div>

          <div className="study-row">
            <span className="study-pill study-pill--accent">
              {masteryLabel} ({clampedMastery}/{MASTERY_MAX})
            </span>
            <span className="study-muted">不限时 · 慢慢回想就好</span>
          </div>
        </div>

        {activeCard.sense.originalSentence && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="study-quote">
              {renderHighlightedSentence(
                activeCard.sense.originalSentence,
                activeCard.sense.wordForm || activeCard.displayWord,
              )}
            </div>
            {sourceLabel && <div className="study-muted">出处：{sourceLabel}</div>}
          </div>
        )}

        {choices.length > 0 ? (
          <>
            <div style={{ fontSize: 15, fontWeight: 500 }}>
              结合这句原语境，回想它最贴近的含义：
            </div>
            <div className="study-choice-list">
              {choices.map((choice) => {
                const isPicked = choice.id === selectedChoiceId;
                let cls = 'study-choice';
                if (selectedChoiceId) {
                  if (choice.isCorrect) cls += ' study-choice--correct';
                  else if (isPicked) cls += ' study-choice--missed';
                }
                return (
                  <button
                    key={choice.id}
                    type="button"
                    className={cls}
                    disabled={hasAnswered}
                    onClick={() => handleChooseOption(choice)}
                  >
                    {choice.meaning}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 15, fontWeight: 500 }}>
              先结合原句在心里回想它的语境义项，再冷静自检：
            </div>
            <div className="study-row">
              <button
                type="button"
                className="study-btn study-btn--primary"
                disabled={hasAnswered}
                onClick={() => handleSelfCheck(true)}
              >
                记得这个语境义项
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={hasAnswered}
                onClick={() => handleSelfCheck(false)}
              >
                需要再看一遍
              </button>
            </div>
          </>
        )}

        <div className="study-row study-row--between">
          <button type="button" className="study-btn" onClick={handleToggleHint}>
            {hintOpen ? '收起提示' : '给一点提示'}
          </button>

          <button
            type="button"
            className="study-btn study-btn--soft"
            onClick={handleNextWord}
          >
            下一个词
          </button>
        </div>

        {hintOpen && (
          <div className="study-hint-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {activeCard.sense.nuanceNote && (
              <div>
                <strong>语境提示：</strong>
                {activeCard.sense.nuanceNote}
              </div>
            )}
            {activeCard.sense.otherSenses.length > 0 && (
              <div className="study-muted">
                <strong>其他常见义项：</strong>
                {activeCard.sense.otherSenses.join('；')}
              </div>
            )}
            {!activeCard.sense.nuanceNote && activeCard.sense.otherSenses.length === 0 && (
              <div className="study-muted">
                结合原句上下文语气，先试着在心里勾勒它在这句话里的核心意思即可。
              </div>
            )}
          </div>
        )}

        {chosenChoice && (
          <div className={`study-notice ${chosenChoice.isCorrect ? '' : 'study-notice--warn'}`}>
            {chosenChoice.isCorrect ? (
              <div>
                <strong>想起来了。</strong>
                {activeCard.sense.nuanceNote ? ` ${activeCard.sense.nuanceNote}` : ''}
              </div>
            ) : (
              <div>
                <div>
                  <strong>再细品一下语境差别：</strong>
                  {chosenChoice.distinctionNote}
                </div>
                <div style={{ marginTop: 6 }}>
                  本句语境义项为「<strong>{activeCard.sense.contextMeaning}</strong>」
                  {activeCard.sense.nuanceNote ? `（${activeCard.sense.nuanceNote}）` : ''}
                  ，下次再从容回想即可。
                </div>
              </div>
            )}
          </div>
        )}

        {selfCheckSolved !== null && (
          <div className={`study-notice ${selfCheckSolved ? '' : 'study-notice--warn'}`}>
            <div>
              <strong>{selfCheckSolved ? '想起来了。' : '再熟悉一下这个语境义项：'}</strong>
              「<strong>{activeCard.sense.contextMeaning}</strong>」
            </div>
            {activeCard.sense.nuanceNote && (
              <div style={{ marginTop: 6 }}>{activeCard.sense.nuanceNote}</div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
