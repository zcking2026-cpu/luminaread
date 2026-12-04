import { useCallback, useEffect, useRef, useState } from 'react';
import { openBgStream, sendBgMessage, type OpenStreamFn } from '../../shared/messaging';
import type { SentenceEntry, WordSense } from '../../shared/types/models';
import type { PuzzleType, SentencePuzzle } from '../../shared/types/puzzle';
import type { ImitationRecord } from '../../shared/types/srs';
import { MASTERY_LABELS, MASTERY_MAX } from '../../shared/utils/mastery';
import {
  useSentenceReviewQueue,
  type PendingReviewAttempt,
} from './useSentenceReviewQueue';
import {
  WordReviewPanel,
  type PendingWordReviewAttempt,
  type SavedWordSenseRecord,
} from './WordReviewPanel';

type StudyMode = 'sentences' | 'words';

const MAX_LOCAL_IMITATIONS = 20;

function makeReviewOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `review_${crypto.randomUUID()}`;
  }
  return `review_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function makeImitationRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `imit_${crypto.randomUUID()}`;
  }
  return `imit_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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
  onSubmitReview?: (attempt: PendingReviewAttempt) => Promise<void>;
  onSubmitWordReview?: (attempt: PendingWordReviewAttempt) => Promise<WordSense | null | void>;
  lastSavedWordSense?: SavedWordSenseRecord | null;
  sessionCache?: Map<string, SentencePuzzle>;
  dueWordCount?: number;
}

interface PendingUnsavedImitation {
  sentenceId: string;
  draft: string;
  editorDraft: string;
  feedback: string;
}

function clearDraftIfMatches(
  current: string,
  savedEditorDraft: string,
  savedTrimmedDraft: string,
): string {
  return current === savedEditorDraft || current === savedTrimmedDraft ? '' : current;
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
  onSubmitReview,
  onSubmitWordReview,
  lastSavedWordSense,
  sessionCache,
  dueWordCount = 0,
}: PuzzleStudioProps) {
  const localCacheRef = useRef<Map<string, SentencePuzzle>>(new Map());
  const cache = sessionCache ?? localCacheRef.current;

  const [mode, setMode] = useState<StudyMode>('sentences');
  const [sentences, setSentences] = useState<SentenceEntry[]>([]);
  const [selectedSentenceId, setSelectedSentenceId] = useState<string | null>(null);
  const [puzzleType, setPuzzleType] = useState<PuzzleType>('structure');
  const [puzzle, setPuzzle] = useState<SentencePuzzle | null>(null);
  const [puzzleSaveNotice, setPuzzleSaveNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; code: string } | null>(null);

  const [revealedHints, setRevealedHints] = useState(0);
  const [chosenOptionId, setChosenOptionId] = useState<string | null>(null);
  const [imitationDraft, setImitationDraft] = useState('');
  const [imitationStreaming, setImitationStreaming] = useState(false);
  const [imitationFeedback, setImitationFeedback] = useState('');
  const [pendingUnsavedImitation, setPendingUnsavedImitation] =
    useState<PendingUnsavedImitation | null>(null);
  const [imitationSaveWarning, setImitationSaveWarning] = useState<string | null>(null);
  const [retryingImitationSave, setRetryingImitationSave] = useState(false);

  const mountedRef = useRef(true);
  const puzzleStreamRef = useRef<{ abort: () => void } | null>(null);
  const puzzleRequestIdRef = useRef(0);
  const imitationStreamRef = useRef<{ abort: () => void } | null>(null);
  const imitationRequestIdRef = useRef(0);
  const imitationRetrySeqRef = useRef(0);
  const localReviewQueue = useSentenceReviewQueue({ onDataChanged, onRecordReview });
  const isExternallyManagedReview = onSubmitReview !== undefined && onRecordReview === undefined;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const abortImitationStream = useCallback(() => {
    imitationRequestIdRef.current += 1;
    imitationStreamRef.current?.abort();
    imitationStreamRef.current = null;
    setImitationStreaming(false);
  }, []);

  const resetImitationState = useCallback(() => {
    abortImitationStream();
    imitationRetrySeqRef.current += 1;
    setImitationDraft('');
    setImitationFeedback('');
    setPendingUnsavedImitation(null);
    setImitationSaveWarning(null);
    setRetryingImitationSave(false);
  }, [abortImitationStream]);

  useEffect(() => {
    if (focusedSentenceId) {
      setMode('sentences');
    }
  }, [focusedSentenceId]);

  const loadCandidates = useCallback(async () => {
    const [dueRes, allRes] = await Promise.allSettled([
      sendBgMessage<SentenceEntry[]>({ type: 'GET_DUE_SENTENCES' }),
      sendBgMessage<SentenceEntry[]>({ type: 'LIST_SENTENCES' }),
    ]);
    const due = dueRes.status === 'fulfilled' && Array.isArray(dueRes.value) ? dueRes.value : [];
    const all = allRes.status === 'fulfilled' && Array.isArray(allRes.value) ? allRes.value : [];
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
  const activeSentenceId = activeSentence?.id ?? null;
  const activeSentenceRef = useRef<SentenceEntry | null>(activeSentence);
  activeSentenceRef.current = activeSentence;
  const imitationSentenceIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (imitationSentenceIdRef.current !== activeSentenceId) {
      imitationSentenceIdRef.current = activeSentenceId;
      resetImitationState();
    }
  }, [activeSentenceId, resetImitationState]);

  const generatePuzzle = useCallback(
    (sentence: SentenceEntry, targetType: PuzzleType, forceFresh = false) => {
      const cacheKey = `${sentence.id}:${targetType}`;
      setError(null);
      setPuzzleSaveNotice(null);
      setRevealedHints(0);
      setChosenOptionId(null);

      if (!forceFresh) {
        const cachedInSession = cache.get(cacheKey);
        if (cachedInSession) {
          puzzleRequestIdRef.current += 1;
          puzzleStreamRef.current?.abort();
          puzzleStreamRef.current = null;
          setPuzzle(cachedInSession);
          setLoading(false);
          return;
        }
        const persisted = sentence.cachedPuzzles?.[targetType]?.puzzle;
        if (persisted) {
          puzzleRequestIdRef.current += 1;
          puzzleStreamRef.current?.abort();
          puzzleStreamRef.current = null;
          cache.set(cacheKey, persisted);
          setPuzzle(persisted);
          setLoading(false);
          return;
        }
      }

      puzzleStreamRef.current?.abort();
      const reqId = ++puzzleRequestIdRef.current;
      setPuzzle(null);
      setLoading(true);

      puzzleStreamRef.current = openStream(
        {
          kind: 'GENERATE_PUZZLE',
          sentence,
          puzzleType: targetType,
        },
        {
          onDelta() {
            if (puzzleRequestIdRef.current !== reqId) return;
            // Puzzle payload arrives structured on completion
          },
          onDone(payload) {
            if (puzzleRequestIdRef.current !== reqId) return;
            puzzleStreamRef.current = null;
            setLoading(false);
            const generatedPuzzle = payload.puzzle;
            if (generatedPuzzle) {
              cache.set(cacheKey, generatedPuzzle);
              setPuzzle(generatedPuzzle);
              setPuzzleSaveNotice(
                payload.puzzlePersisted === false
                  ? '题目已生成，但暂未保存到本地学习记录。'
                  : null,
              );
              setSentences((prev) =>
                prev.map((item) =>
                  item.id === sentence.id
                    ? {
                        ...item,
                        cachedPuzzles: {
                          ...(item.cachedPuzzles ?? {}),
                          [targetType]: {
                            puzzle: generatedPuzzle,
                            generatedAt: Date.now(),
                          },
                        },
                      }
                    : item,
                ),
              );
            } else {
              setError({
                message: '本次生成的思考题格式略有偏差，点击下方“重新出题”即可。',
                code: 'PARSE_ERROR',
              });
            }
          },
          onError(err) {
            if (puzzleRequestIdRef.current !== reqId) return;
            puzzleStreamRef.current = null;
            setLoading(false);
            setError(err);
          },
        },
      );
    },
    [cache, openStream],
  );

  useEffect(() => {
    if (mode !== 'sentences' || !activeSentenceId || !activeSentenceRef.current) return;
    generatePuzzle(activeSentenceRef.current, puzzleType, false);
    return () => {
      puzzleRequestIdRef.current += 1;
      puzzleStreamRef.current?.abort();
      puzzleStreamRef.current = null;
      setLoading(false);
    };
  }, [mode, activeSentenceId, puzzleType, generatePuzzle]);

  useEffect(() => {
    if (mode !== 'sentences') return;
    return () => {
      abortImitationStream();
    };
  }, [mode, abortImitationStream]);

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
    if (isExternallyManagedReview && onSubmitReview) {
      await onSubmitReview(attempt);
    } else {
      await localReviewQueue.submitReview(attempt);
    }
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

  const appendPersistedImitation = useCallback((sentenceId: string, record: ImitationRecord) => {
    setSentences((prev) =>
      prev.map((item) =>
        item.id === sentenceId
          ? {
              ...item,
              imitations: [
                record,
                ...(item.imitations ?? []).filter((r) => r.id !== record.id),
              ].slice(0, MAX_LOCAL_IMITATIONS),
            }
          : item,
      ),
    );
  }, []);

  const handleSubmitImitation = () => {
    if (!activeSentence || !imitationDraft.trim() || imitationStreaming) return;
    const sentenceId = activeSentence.id;
    const rawDraft = imitationDraft;
    const submittedDraft = rawDraft.trim();
    imitationRetrySeqRef.current += 1;
    imitationStreamRef.current?.abort();
    const reqId = ++imitationRequestIdRef.current;
    setPendingUnsavedImitation(null);
    setImitationSaveWarning(null);
    setRetryingImitationSave(false);
    setImitationStreaming(true);
    setImitationFeedback('');

    imitationStreamRef.current = openStream(
      {
        kind: 'IMITATION_FEEDBACK',
        sentence: activeSentence,
        userImitation: submittedDraft,
      },
      {
        onDelta(prose) {
          if (imitationRequestIdRef.current !== reqId) return;
          setImitationFeedback(prose);
        },
        onDone(payload) {
          if (imitationRequestIdRef.current !== reqId) return;
          imitationStreamRef.current = null;
          setImitationStreaming(false);
          const cleanFeedback = payload.fullProse.trim();
          if (submittedDraft && cleanFeedback) {
            if (payload.imitationPersisted === false) {
              setImitationFeedback(cleanFeedback);
              setPendingUnsavedImitation({
                sentenceId,
                draft: submittedDraft,
                editorDraft: rawDraft,
                feedback: cleanFeedback,
              });
              setImitationSaveWarning('点评已生成，但本地保存失败，草稿与点评已保留。');
              return;
            }
            const record: ImitationRecord = payload.persistedImitation ?? {
              id: makeImitationRecordId(),
              draft: submittedDraft,
              feedback: cleanFeedback,
              createdAt: Date.now(),
            };
            appendPersistedImitation(sentenceId, record);
            setImitationDraft((current) =>
              clearDraftIfMatches(current, rawDraft, submittedDraft),
            );
            setImitationFeedback('');
            setPendingUnsavedImitation(null);
            setImitationSaveWarning(null);
          } else {
            setImitationFeedback(payload.fullProse);
          }
        },
        onError(err) {
          if (imitationRequestIdRef.current !== reqId) return;
          imitationStreamRef.current = null;
          setImitationStreaming(false);
          setImitationFeedback(`反馈暂不可用：${err.message}`);
        },
      },
    );
  };

  const handleRetrySaveImitation = async () => {
    if (
      !pendingUnsavedImitation ||
      !activeSentence ||
      pendingUnsavedImitation.sentenceId !== activeSentence.id ||
      retryingImitationSave
    ) {
      return;
    }
    const target = pendingUnsavedImitation;
    const retryId = ++imitationRetrySeqRef.current;
    setRetryingImitationSave(true);
    try {
      const savedRecord = await sendBgMessage<ImitationRecord>({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: target.sentenceId,
        draft: target.draft,
        feedback: target.feedback,
      });
      if (!mountedRef.current) return;
      appendPersistedImitation(target.sentenceId, savedRecord);
      if (imitationRetrySeqRef.current !== retryId) return;
      setPendingUnsavedImitation(null);
      setImitationSaveWarning(null);
      setImitationDraft((current) =>
        clearDraftIfMatches(current, target.editorDraft, target.draft),
      );
      setImitationFeedback('');
    } catch (err) {
      if (!mountedRef.current || imitationRetrySeqRef.current !== retryId) return;
      const detail = err instanceof Error && err.message ? `（${err.message}）` : '';
      setImitationSaveWarning(`点评已生成，但本地保存失败，草稿与点评已保留。${detail}`);
    } finally {
      if (mountedRef.current && imitationRetrySeqRef.current === retryId) {
        setRetryingImitationSave(false);
      }
    }
  };

  const modeSwitchBar = (
    <div className="study-row study-row--between">
      <div className="study-tabs" role="tablist" aria-label="安静书房练习模式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'sentences'}
          className={`study-tab ${mode === 'sentences' ? 'study-tab--active' : ''}`}
          onClick={() => setMode('sentences')}
        >
          长难句解谜
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'words'}
          className={`study-tab ${mode === 'words' ? 'study-tab--active' : ''}`}
          onClick={() => setMode('words')}
        >
          生词复习{dueWordCount > 0 ? ` (${dueWordCount})` : ''}
        </button>
      </div>
      <span className="study-muted">
        {mode === 'sentences' ? '剥离句式主干 · 渐进线索' : '语境生词回想 · 不限时零压'}
      </span>
    </div>
  );

  const localFailedReviewBanners = !isExternallyManagedReview
    ? localReviewQueue.failedReviews.map((item) => {
        const isRetrying = localReviewQueue.savingOpIds.includes(item.attempt.clientOpId);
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
                onClick={() => void localReviewQueue.submitReview(item.attempt)}
              >
                重试保存复习记录
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={isRetrying}
                onClick={() => localReviewQueue.dismissFailedReview(item.attempt.clientOpId)}
              >
                忽略此条
              </button>
            </div>
          </div>
        );
      })
    : null;

  if (mode === 'words') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {modeSwitchBar}
        {localFailedReviewBanners}
        <WordReviewPanel
          onDataChanged={onDataChanged}
          onSubmitWordReview={onSubmitWordReview}
          lastSavedWordSense={lastSavedWordSense}
        />
      </div>
    );
  }

  if (sentences.length === 0) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {modeSwitchBar}
        {localFailedReviewBanners}
        <section className="study-card">
          <h2 className="study-card-title">还没有收藏长难句</h2>
          <p className="study-muted" style={{ margin: 0 }}>
            在任意英文网页中选中看不透的长难句，按下快捷键 <kbd className="study-kbd">Alt+Q</kbd>{' '}
            唤出对话气泡完成拆解后，句子就会安静沉淀到这里，供你随时做无压力的思考解谜。
          </p>
        </section>
      </div>
    );
  }

  const chosenOption = puzzle?.options.find((o) => o.id === chosenOptionId) ?? null;
  const isCorrect = Boolean(puzzle && chosenOptionId === puzzle.correctOptionId);
  const imitationHistory = activeSentence?.imitations ?? [];
  const activePendingUnsavedImitation =
    pendingUnsavedImitation &&
    activeSentence &&
    pendingUnsavedImitation.sentenceId === activeSentence.id
      ? pendingUnsavedImitation
      : null;
  const showImitationSection = Boolean(
    activeSentence &&
      (chosenOption ||
        imitationHistory.length > 0 ||
        activePendingUnsavedImitation !== null ||
        imitationStreaming ||
        imitationDraft.length > 0 ||
        imitationFeedback.length > 0 ||
        imitationSaveWarning !== null),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {modeSwitchBar}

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

      {localFailedReviewBanners}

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
            {puzzleSaveNotice && (
              <div className="study-notice" role="status">
                {puzzleSaveNotice}
              </div>
            )}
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
          </>
        )}

        {showImitationSection && activeSentence && (
          <details
            key={activeSentence.id}
            className="study-card"
            style={{ padding: '14px 16px', boxShadow: 'none' }}
          >
            <summary style={{ cursor: 'pointer', fontWeight: 500, color: 'var(--accent-ink)' }}>
              顺手试写一句（可选）
              {imitationHistory.length > 0 ? ` · 已有 ${imitationHistory.length} 条记录` : ''}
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
              {imitationSaveWarning && (
                <div className="study-notice study-notice--warn" role="alert">
                  <div>{imitationSaveWarning}</div>
                  {activePendingUnsavedImitation && (
                    <div className="study-row" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="study-btn study-btn--primary"
                        disabled={retryingImitationSave}
                        onClick={() => void handleRetrySaveImitation()}
                      >
                        {retryingImitationSave ? '正在保存…' : '重试保存到本地'}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {imitationFeedback && (
                <div className="study-hint-box study-prose">{imitationFeedback}</div>
              )}
              {imitationHistory.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                  <div className="study-muted" style={{ fontWeight: 500 }}>
                    历史仿写记录（{imitationHistory.length}）
                  </div>
                  {imitationHistory.map((item) => (
                    <div
                      key={item.id}
                      className="study-hint-box"
                      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                    >
                      <div style={{ fontWeight: 500 }}>{item.draft}</div>
                      <div className="study-prose">{item.feedback}</div>
                      <div className="study-muted" style={{ fontSize: 12 }}>
                        {new Date(item.createdAt).toLocaleString()}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </details>
        )}
      </section>
    </div>
  );
}
