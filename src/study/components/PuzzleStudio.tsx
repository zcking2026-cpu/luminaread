import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage, type OpenStreamFn } from '../../shared/messaging';
import type { SentenceEntry } from '../../shared/types/models';
import type { PuzzleType, SentencePuzzle } from '../../shared/types/puzzle';
import { MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';

interface PendingReviewAttempt {
  optionId: string;
  sentenceId: string;
  solved: boolean;
  puzzleType: PuzzleType;
  hintsUsed: number;
  clientOpId: string;
}

interface FailedReviewItem {
  attempt: PendingReviewAttempt;
  error: string;
}

function makeReviewOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `review_${crypto.randomUUID()}`;
  }
  return `review_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface PuzzleStudioProps {
  focusedSentenceId?: string | null;
  onClearFocus?: () => void;
  onOpenSettings: () => void;
  onDataChanged?: () => void;
  openStream?: OpenStreamFn;
  onRecordReview?: (
    sentenceId: string,
    solved: boolean,
    puzzleType: PuzzleType,
    hintsUsed: number,
  ) => Promise<void>;
  sessionCache?: Map<string, SentencePuzzle>;
}

const PUZZLE_TYPE_ORDER: readonly PuzzleType[] = ['structure', 'nuance', 'pivot'];
const PUZZLE_TYPE_LABELS: Record<PuzzleType, string> = {
  structure: '结构剥离题',
  nuance: '语义精辨题',
  pivot: '结构枢纽补全',
};

export function PuzzleStudio({
  focusedSentenceId,
  onClearFocus,
  onOpenSettings,
  onDataChanged,
  openStream = openBgStream,
  onRecordReview,
  sessionCache,
}: PuzzleStudioProps) {
  const localCacheRef = useRef<Map<string, SentencePuzzle>>(new Map());
  const cache = sessionCache ?? localCacheRef.current;

  const [sentences, setSentences] = useState<SentenceEntry[]>([]);
  const [selectedSentenceId, setSelectedSentenceId] = useState<string | null>(null);
  const [puzzleType, setPuzzleType] = useState<PuzzleType>('structure');
  const [puzzle, setPuzzle] = useState<SentencePuzzle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; code: string } | null>(null);

  const [revealedHints, setRevealedHints] = useState(0);
  const [chosenOptionId, setChosenOptionId] = useState<string | null>(null);
  const [failedReviews, setFailedReviews] = useState<FailedReviewItem[]>([]);
  const [savingOpIds, setSavingOpIds] = useState<string[]>([]);
  const [imitationDraft, setImitationDraft] = useState('');
  const [imitationStreaming, setImitationStreaming] = useState(false);
  const [imitationFeedback, setImitationFeedback] = useState('');

  const activeStreamRef = useRef<{ abort: () => void } | null>(null);
  const mountedRef = useRef(true);
  const inFlightReviewOpsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadCandidates = useCallback(async () => {
    const [due, all] = await Promise.all([
      sendBgMessage<SentenceEntry[]>({ type: 'GET_DUE_SENTENCES' }),
      sendBgMessage<SentenceEntry[]>({ type: 'LIST_SENTENCES' }),
    ]);
    const ordered = [
      ...due,
      ...all.filter((s) => !due.some((d) => d.id === s.id)),
    ];
    setSentences(ordered);

    if (focusedSentenceId && ordered.some((s) => s.id === focusedSentenceId)) {
      setSelectedSentenceId(focusedSentenceId);
    } else if (ordered.length > 0) {
      setSelectedSentenceId((prev) =>
        prev && ordered.some((s) => s.id === prev) ? prev : ordered[0].id,
      );
    } else {
      setSelectedSentenceId(null);
    }
  }, [focusedSentenceId]);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates]);

  const activeSentence = sentences.find((s) => s.id === selectedSentenceId) ?? null;

  const generatePuzzle = useCallback(
    (sentence: SentenceEntry, targetType: PuzzleType, forceFresh = false) => {
      const cacheKey = `${sentence.id}:${targetType}`;
      setError(null);
      setRevealedHints(0);
      setChosenOptionId(null);
      setImitationDraft('');
      setImitationFeedback('');

      if (!forceFresh && cache.has(cacheKey)) {
        setPuzzle(cache.get(cacheKey)!);
        setLoading(false);
        return;
      }

      activeStreamRef.current?.abort();
      setPuzzle(null);
      setLoading(true);

      activeStreamRef.current = openStream(
        {
          kind: 'GENERATE_PUZZLE',
          sentence,
          puzzleType: targetType,
        },
        {
          onDelta() {
            // Puzzle payload arrives structured on completion
          },
          onDone(payload) {
            setLoading(false);
            if (payload.puzzle) {
              cache.set(cacheKey, payload.puzzle);
              setPuzzle(payload.puzzle);
            } else {
              setError({
                message: '本次生成的思考题格式略有偏差，点击下方“重新出题”即可。',
                code: 'PARSE_ERROR',
              });
            }
          },
          onError(err) {
            setLoading(false);
            setError(err);
          },
        },
      );
    },
    [cache, openStream],
  );

  useEffect(() => {
    if (!activeSentence) return;
    generatePuzzle(activeSentence, puzzleType, false);
    return () => {
      activeStreamRef.current?.abort();
    };
  }, [activeSentence, puzzleType, generatePuzzle]);

  const submitReview = useCallback(
    async (attempt: PendingReviewAttempt) => {
      const opId = attempt.clientOpId;
      if (inFlightReviewOpsRef.current.has(opId)) return;
      inFlightReviewOpsRef.current.add(opId);
      setSavingOpIds((prev) => (prev.includes(opId) ? prev : [...prev, opId]));
      try {
        if (onRecordReview) {
          await onRecordReview(
            attempt.sentenceId,
            attempt.solved,
            attempt.puzzleType,
            attempt.hintsUsed,
          );
        } else {
          await sendBgMessage({
            type: 'RECORD_SENTENCE_REVIEW',
            sentenceId: attempt.sentenceId,
            solved: attempt.solved,
            puzzleType: attempt.puzzleType,
            hintsUsed: attempt.hintsUsed,
            clientOpId: opId,
          });
          if (mountedRef.current) {
            onDataChanged?.();
          }
        }
        if (!mountedRef.current) return;
        setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== opId));
      } catch (err) {
        if (!mountedRef.current) return;
        const message =
          err instanceof Error && err.message ? err.message : '复习记录保存失败，请点击重试。';
        setFailedReviews((prev) => {
          const exists = prev.some((item) => item.attempt.clientOpId === opId);
          if (exists) {
            return prev.map((item) =>
              item.attempt.clientOpId === opId ? { attempt, error: message } : item,
            );
          }
          return [...prev, { attempt, error: message }];
        });
      } finally {
        inFlightReviewOpsRef.current.delete(opId);
        if (mountedRef.current) {
          setSavingOpIds((prev) => prev.filter((id) => id !== opId));
        }
      }
    },
    [onDataChanged, onRecordReview],
  );

  const dismissFailedReview = (clientOpId: string) => {
    setFailedReviews((prev) => prev.filter((item) => item.attempt.clientOpId !== clientOpId));
  };

  const handleChooseOption = async (optionId: string) => {
    if (!puzzle || !activeSentence || chosenOptionId !== null) {
      return;
    }
    const attempt: PendingReviewAttempt = {
      optionId,
      sentenceId: activeSentence.id,
      solved: optionId === puzzle.correctOptionId,
      puzzleType: puzzle.type,
      hintsUsed: revealedHints,
      clientOpId: makeReviewOpId(),
    };
    setChosenOptionId(optionId);
    await submitReview(attempt);
  };

  const handleNextSentence = () => {
    if (sentences.length === 0) return;
    onClearFocus?.();
    const curIdx = sentences.findIndex((s) => s.id === selectedSentenceId);
    const nextIdx = (curIdx + 1) % sentences.length;
    const nextTypeIdx = (PUZZLE_TYPE_ORDER.indexOf(puzzleType) + 1) % PUZZLE_TYPE_ORDER.length;
    setPuzzleType(PUZZLE_TYPE_ORDER[nextTypeIdx]);
    setSelectedSentenceId(sentences[nextIdx].id);
  };

  const handleSubmitImitation = () => {
    if (!activeSentence || !imitationDraft.trim() || imitationStreaming) return;
    setImitationStreaming(true);
    setImitationFeedback('');
    activeStreamRef.current?.abort();

    activeStreamRef.current = openStream(
      {
        kind: 'IMITATION_FEEDBACK',
        sentence: activeSentence,
        userImitation: imitationDraft.trim(),
      },
      {
        onDelta(prose) {
          setImitationFeedback(prose);
        },
        onDone(payload) {
          setImitationStreaming(false);
          setImitationFeedback(payload.fullProse);
        },
        onError(err) {
          setImitationStreaming(false);
          setImitationFeedback(`反馈暂不可用：${err.message}`);
        },
      },
    );
  };

  if (sentences.length === 0) {
    return (
      <section className="study-card">
        <h2 className="study-card-title">还没有收藏长难句</h2>
        <p className="study-muted" style={{ margin: 0 }}>
          在任意英文网页中选中看不透的长难句，按下快捷键 <kbd className="study-kbd">Alt+Q</kbd>{' '}
          唤出对话气泡完成拆解后，句子就会安静沉淀到这里，供你随时做无压力的思考解谜。
        </p>
      </section>
    );
  }

  const chosenOption = puzzle?.options.find((o) => o.id === chosenOptionId) ?? null;
  const isCorrect = Boolean(puzzle && chosenOptionId === puzzle.correctOptionId);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="study-card">
        <div className="study-row study-row--between">
          <div className="study-row">
            <label className="study-muted" htmlFor="puzzle-sentence-select">
              当前思考句：
            </label>
            <select
              id="puzzle-sentence-select"
              className="study-select"
              style={{ maxWidth: 380 }}
              value={selectedSentenceId ?? ''}
              onChange={(e) => {
                onClearFocus?.();
                setSelectedSentenceId(e.target.value);
              }}
            >
              {sentences.map((s, idx) => (
                <option key={s.id} value={s.id}>
                  {idx + 1}. {s.sentence.slice(0, 56)}
                  {s.sentence.length > 56 ? '…' : ''}（{MASTERY_LABELS[s.masteryLevel] ?? '初遇'}）
                </option>
              ))}
            </select>
          </div>

          <div className="study-row">
            {PUZZLE_TYPE_ORDER.map((t) => (
              <button
                key={t}
                type="button"
                className={`study-btn ${puzzleType === t ? 'study-btn--soft' : ''}`}
                onClick={() => setPuzzleType(t)}
              >
                {PUZZLE_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
        </div>
      </section>

      {failedReviews.map((item) => {
        const isRetrying = savingOpIds.includes(item.attempt.clientOpId);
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
                onClick={() => void submitReview(item.attempt)}
              >
                重试保存复习记录
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={isRetrying}
                onClick={() => dismissFailedReview(item.attempt.clientOpId)}
              >
                忽略此条
              </button>
            </div>
          </div>
        );
      })}

      <section className="study-card">
        {loading && <div className="study-muted">正在结合这条长难句构思一道冷静思考题…</div>}

        {error && (
          <div className="study-notice study-notice--warn">
            <div>{error.message}</div>
            <div className="study-row" style={{ marginTop: 10 }}>
              {error.code === 'MISSING_CONFIG' ? (
                <button
                  type="button"
                  className="study-btn study-btn--primary"
                  onClick={onOpenSettings}
                >
                  前往模型设置
                </button>
              ) : (
                activeSentence && (
                  <button
                    type="button"
                    className="study-btn"
                    onClick={() => generatePuzzle(activeSentence, puzzleType, true)}
                  >
                    重新出题
                  </button>
                )
              )}
            </div>
          </div>
        )}

        {puzzle && activeSentence && (
          <>
            <div className="study-row study-row--between">
              <span className="study-pill study-pill--accent">
                {PUZZLE_TYPE_LABELS[puzzle.type]}
              </span>
              <span className="study-muted">
                不限时 · 慢慢想通就好 · 当前掌握度：{MASTERY_LABELS[activeSentence.masteryLevel]} (
                {activeSentence.masteryLevel}/{MASTERY_MAX})
              </span>
            </div>

            <div className="study-quote">{puzzle.displaySentence || activeSentence.sentence}</div>

            <div style={{ fontSize: 15.5, fontWeight: 500 }}>{puzzle.prompt}</div>

            <div className="study-choice-list">
              {puzzle.options.map((opt) => {
                const isPicked = chosenOptionId === opt.id;
                let cls = 'study-choice';
                if (chosenOptionId) {
                  if (opt.id === puzzle.correctOptionId) cls += ' study-choice--correct';
                  else if (isPicked) cls += ' study-choice--missed';
                }
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={cls}
                    disabled={chosenOptionId !== null}
                    onClick={() => void handleChooseOption(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="study-row study-row--between">
              <button
                type="button"
                className="study-btn"
                disabled={revealedHints >= 3}
                onClick={() => setRevealedHints((n) => Math.min(3, n + 1))}
              >
                {revealedHints === 0
                  ? '给一点线索'
                  : revealedHints < 3
                    ? `再给一点线索 (${revealedHints}/3)`
                    : '线索已全部展开'}
              </button>

              <div className="study-row">
                <button
                  type="button"
                  className="study-btn"
                  onClick={() => generatePuzzle(activeSentence, puzzleType, true)}
                >
                  换一道题
                </button>
                {sentences.length > 1 && (
                  <button
                    type="button"
                    className="study-btn study-btn--soft"
                    onClick={handleNextSentence}
                  >
                    下一句
                  </button>
                )}
              </div>
            </div>

            {revealedHints > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {puzzle.hints.slice(0, revealedHints).map((hint, idx) => (
                  <div key={idx} className="study-hint-box">
                    <strong>线索 {idx + 1}：</strong>
                    {hint}
                  </div>
                ))}
                {revealedHints >= 2 && activeSentence.dissection.coreTrunk && (
                  <div className="study-muted">
                    原句主干参考：{activeSentence.dissection.coreTrunk}（出处：
                    {activeSentence.sourceTitle || activeSentence.sourceUrl}）
                  </div>
                )}
              </div>
            )}

            {chosenOption && (
              <div className={`study-notice ${isCorrect ? '' : 'study-notice--warn'}`}>
                <div>
                  <strong>{isCorrect ? '想通了。' : '再细品一下这里的层次：'}</strong>{' '}
                  {chosenOption.explanation}
                </div>
                <div style={{ marginTop: 8 }}>{puzzle.walkthrough}</div>
                <div className="study-muted" style={{ marginTop: 8 }}>
                  参考译文：{activeSentence.translation}
                </div>
              </div>
            )}

            {chosenOption && (
              <details className="study-card" style={{ padding: '14px 16px', boxShadow: 'none' }}>
                <summary style={{ cursor: 'pointer', fontWeight: 500, color: 'var(--accent-ink)' }}>
                  顺手试写一句（可选）
                </summary>
                <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {activeSentence.extensions.patterns.length > 0 && (
                    <div className="study-muted">
                      参考句型：<code>{activeSentence.extensions.patterns[0].template}</code>
                    </div>
                  )}
                  <textarea
                    rows={3}
                    className="study-textarea"
                    placeholder="试着用相似的句式写一句你自己的英文表达（不打分，纯粹练手）…"
                    value={imitationDraft}
                    onChange={(e) => setImitationDraft(e.target.value)}
                  />
                  <div className="study-row">
                    <button
                      type="button"
                      className="study-btn study-btn--primary"
                      disabled={!imitationDraft.trim() || imitationStreaming}
                      onClick={handleSubmitImitation}
                    >
                      {imitationStreaming ? '正在细读…' : '请 AI 温和点评'}
                    </button>
                  </div>
                  {imitationFeedback && (
                    <div className="study-hint-box study-prose">{imitationFeedback}</div>
                  )}
                </div>
              </details>
            )}
          </>
        )}
      </section>
    </div>
  );
}
