import React, { useEffect, useRef, useState } from 'react';
import type { OpenStreamFn } from '../../shared/messaging';
import type {
  ParsedSentencePayload,
  ParsedWordPayload,
  StreamRequest,
  UpsertSentenceInput,
  UpsertWordSenseInput,
} from '../../shared/types/messages';
import type { FollowUpMessage, SentenceEntry, WordEntry, WordSense } from '../../shared/types/models';
import type { TranslationStyle } from '../../shared/types/settings';
import {
  parseSafeInlineMarkup,
  stripSafeInlineMarkup,
} from '../../shared/utils/inline-markup';
import type { SelectionSnapshot } from '../selection';
import { normalizePageUrl } from '../../shared/utils/url';
import { SentenceCard } from './SentenceCard';
import { WordCard } from './WordCard';

export type BubbleMode = 'word' | 'sentence' | 'translate' | 'free';

export interface DialogBubbleProps {
  snapshot: SelectionSnapshot;
  initialMode: BubbleMode;
  autoSave: boolean;
  translationStyle?: TranslationStyle;
  highlightKeyPoints?: boolean;
  existingWord: WordEntry | null;
  onClose: () => void;
  onOpenSettings: () => void;
  openStream: OpenStreamFn;
  isPageStillCurrent?: () => boolean;
  onUsageUpdated?: (info: { usagePersisted?: boolean }) => void;
  onSaveWordSense: (
    input: UpsertWordSenseInput,
  ) => Promise<{ word: WordEntry; sense: WordSense; deduplicated: boolean }>;
  onRemoveWordSense: (wordId: string, senseId: string) => Promise<void>;
  onSaveSentence: (
    input: UpsertSentenceInput,
  ) => Promise<{ entry: SentenceEntry; deduplicated: boolean }>;
  onDeleteSentence: (sentenceId: string) => Promise<void>;
}

function computeInitialPos(rect: SelectionSnapshot['rect']) {
  const bubbleW = 440;
  const bubbleH = 420;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;

  let left = Math.max(12, Math.min(vw - bubbleW - 12, rect.left));
  let top = rect.bottom + 10;
  if (top + bubbleH > vh - 12 && rect.top - bubbleH - 10 > 12) {
    top = rect.top - bubbleH - 10;
  } else {
    top = Math.max(12, Math.min(vh - 220, top));
  }
  return { left, top };
}

function renderSafeTranslationMarkup(text: string, streaming: boolean): React.ReactNode[] {
  const tokens = parseSafeInlineMarkup(text, { enableHighlights: true, streaming });
  return tokens.map((token, idx) => {
    if (token.type === 'text') {
      return <React.Fragment key={idx}>{token.value}</React.Fragment>;
    }
    if (token.type === 'bold') {
      return <strong key={idx}>{token.value}</strong>;
    }
    return (
      <mark key={idx} className="lr-key-highlight">
        {token.bold ? <strong>{token.value}</strong> : token.value}
      </mark>
    );
  });
}

export function DialogBubble({
  snapshot,
  initialMode,
  autoSave,
  translationStyle = 'standard',
  highlightKeyPoints = true,
  existingWord,
  onClose,
  onOpenSettings,
  openStream,
  isPageStillCurrent,
  onUsageUpdated,
  onSaveWordSense,
  onRemoveWordSense,
  onSaveSentence,
  onDeleteSentence,
}: DialogBubbleProps) {
  const [mode, setMode] = useState<BubbleMode>(initialMode);
  const [pos, setPos] = useState(() => computeInitialPos(snapshot.rect));
  const [pinned, setPinned] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [prose, setProse] = useState('');
  const [structuredWord, setStructuredWord] = useState<ParsedWordPayload | null>(null);
  const [structuredSentence, setStructuredSentence] = useState<ParsedSentencePayload | null>(null);
  const [parseFallback, setParseFallback] = useState(false);
  const [error, setError] = useState<{ message: string; code: string } | null>(null);

  const [savedWordRef, setSavedWordRef] = useState<{ wordId: string; senseId: string } | null>(null);
  const [savedSentenceId, setSavedSentenceId] = useState<string | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [followUps, setFollowUps] = useState<FollowUpMessage[]>([]);
  const [followUpDraft, setFollowUpDraft] = useState('');
  const [followUpStreaming, setFollowUpStreaming] = useState(false);
  const [followUpLive, setFollowUpLive] = useState('');

  const activeStreamRef = useRef<{ abort: () => void } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const mountedPageUrlRef = useRef(normalizePageUrl(window.location.href));
  const dragStateRef = useRef<{ startX: number; startY: number; origLeft: number; origTop: number } | null>(null);

  const ensurePageStillCurrent = (): boolean => {
    if (isPageStillCurrent && !isPageStillCurrent()) {
      activeStreamRef.current?.abort();
      onClose();
      return false;
    }
    if (normalizePageUrl(window.location.href) !== mountedPageUrlRef.current) {
      activeStreamRef.current?.abort();
      onClose();
      return false;
    }
    return true;
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const runAnalysis = (targetMode: BubbleMode) => {
    if (!ensurePageStillCurrent()) return;
    activeStreamRef.current?.abort();
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setError(null);
    setProse('');
    setStructuredWord(null);
    setStructuredSentence(null);
    setParseFallback(false);
    setSavedWordRef(null);
    setSavedSentenceId(null);
    setSaveFeedback(null);
    setCopied(false);

    if (targetMode === 'free' || !snapshot.text.trim()) {
      setStreaming(false);
      return;
    }

    setStreaming(true);
    const req: StreamRequest =
      targetMode === 'word'
        ? {
            kind: 'WORD_LOOKUP',
            word: snapshot.text,
            sentence: snapshot.sentence,
            paragraph: snapshot.paragraph,
            sourceUrl: snapshot.sourceUrl,
            sourceTitle: snapshot.sourceTitle,
            autoSave,
          }
        : targetMode === 'sentence'
          ? {
              kind: 'SENTENCE_DISSECT',
              sentence: snapshot.text,
              paragraph: snapshot.paragraph,
              sourceUrl: snapshot.sourceUrl,
              sourceTitle: snapshot.sourceTitle,
              autoSave,
            }
          : {
              kind: 'QUICK_TRANSLATE',
              text: snapshot.text,
              paragraph: snapshot.paragraph,
              sourceTitle: snapshot.sourceTitle,
              sourceUrl: snapshot.sourceUrl,
              translationStyle,
            };

    activeStreamRef.current = openStream(req, {
      onDelta(nextProse) {
        setProse(nextProse);
      },
      onDone(payload) {
        setStreaming(false);
        setProse(payload.fullProse);
        if (targetMode === 'word') {
          setStructuredWord(payload.structuredWord ?? null);
          setParseFallback(!payload.structuredWord);
          if (payload.savedWord && payload.savedSense) {
            setSavedWordRef({
              wordId: payload.savedWord.id,
              senseId: payload.savedSense.senseId,
            });
          }
        } else if (targetMode === 'sentence') {
          setStructuredSentence(payload.structuredSentence ?? null);
          setParseFallback(!payload.structuredSentence);
          if (payload.savedSentence) {
            setSavedSentenceId(payload.savedSentence.id);
          }
        }
        onUsageUpdated?.({ usagePersisted: payload.usagePersisted });
      },
      onError(err) {
        setStreaming(false);
        setError(err);
        onUsageUpdated?.({ usagePersisted: err.usagePersisted });
      },
    });
  };

  useEffect(() => {
    runAnalysis(mode);
    return () => {
      activeStreamRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, snapshot.text, snapshot.sentence]);

  // Escape dismisses cleanly and aborts stream
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        activeStreamRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Outside click closes unpinned bubble (works across Closed Shadow DOM)
  useEffect(() => {
    const rootNode = bubbleRef.current?.getRootNode();
    const shadowHost =
      typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode.host : null;

    const handleOutside = (e: MouseEvent, isRootListener: boolean) => {
      if (pinned) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (!isRootListener && shadowHost && (e.target === shadowHost || path.includes(shadowHost))) {
        return;
      }
      if (
        bubbleRef.current &&
        (path.includes(bubbleRef.current) || bubbleRef.current.contains(e.target as Node))
      ) {
        return;
      }
      activeStreamRef.current?.abort();
      onClose();
    };

    const onDocumentMouseDown = (e: MouseEvent) => handleOutside(e, false);
    const onRootMouseDown = (e: Event) => handleOutside(e as MouseEvent, true);

    document.addEventListener('mousedown', onDocumentMouseDown);
    if (shadowHost && rootNode) {
      rootNode.addEventListener('mousedown', onRootMouseDown);
    }
    return () => {
      document.removeEventListener('mousedown', onDocumentMouseDown);
      if (shadowHost && rootNode) {
        rootNode.removeEventListener('mousedown', onRootMouseDown);
      }
    };
  }, [pinned, onClose]);

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    setPinned(true);
    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origLeft: pos.left,
      origTop: pos.top,
    };

    const onMove = (moveEvent: MouseEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      setPos({
        left: Math.max(8, Math.min(vw - 260, drag.origLeft + (moveEvent.clientX - drag.startX))),
        top: Math.max(8, Math.min(vh - 120, drag.origTop + (moveEvent.clientY - drag.startY))),
      });
    };
    const onUp = () => {
      dragStateRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleToggleSave = async () => {
    if (mode !== 'word' && mode !== 'sentence') return;
    if (mode === 'word') {
      if (savedWordRef) {
        await onRemoveWordSense(savedWordRef.wordId, savedWordRef.senseId);
        setSavedWordRef(null);
        setSaveFeedback('已撤销本次收录');
      } else if (structuredWord) {
        const res = await onSaveWordSense({
          lemma: structuredWord.lemma,
          displayWord: structuredWord.displayWord,
          wordForm: snapshot.text,
          inflections: structuredWord.inflections,
          phonetic: structuredWord.phonetic,
          partOfSpeech: structuredWord.partOfSpeech,
          contextMeaning: structuredWord.contextMeaning,
          nuanceNote: structuredWord.nuanceNote,
          otherSenses: structuredWord.otherSenses,
          distractors: structuredWord.distractors,
          originalSentence: snapshot.sentence,
          surroundingParagraph: snapshot.paragraph,
          sourceUrl: snapshot.sourceUrl,
          sourceTitle: snapshot.sourceTitle,
          followUpHistory: followUps,
        });
        setSavedWordRef({ wordId: res.word.id, senseId: res.sense.senseId });
        setSaveFeedback(null);
      }
    } else if (mode === 'sentence') {
      if (savedSentenceId) {
        await onDeleteSentence(savedSentenceId);
        setSavedSentenceId(null);
        setSaveFeedback('已撤销本次收录');
      } else if (structuredSentence) {
        const res = await onSaveSentence({
          sentence: snapshot.text,
          translation: structuredSentence.translation,
          surroundingParagraph: snapshot.paragraph,
          sourceUrl: snapshot.sourceUrl,
          sourceTitle: snapshot.sourceTitle,
          dissection: structuredSentence.dissection,
          extensions: structuredSentence.extensions,
          followUpHistory: followUps,
        });
        setSavedSentenceId(res.entry.id);
        setSaveFeedback(null);
      }
    }
  };

  const handleCopyTranslation = async () => {
    if (!prose || !navigator.clipboard?.writeText) return;
    try {
      const plainText =
        mode === 'translate'
          ? stripSafeInlineMarkup(prose, { enableHighlights: true })
          : prose;
      await navigator.clipboard.writeText(plainText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Ignore clipboard write errors in restricted frames
    }
  };

  const handleFollowUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensurePageStillCurrent()) return;
    const question = followUpDraft.trim();
    if (!question || followUpStreaming) return;

    const userMsg: FollowUpMessage = { role: 'user', content: question, createdAt: Date.now() };
    const nextHistory = [...followUps, userMsg];
    setFollowUps(nextHistory);
    setFollowUpDraft('');
    setFollowUpStreaming(true);
    setFollowUpLive('');
    setError(null);

    activeStreamRef.current?.abort();
    activeStreamRef.current = openStream(
      {
        kind: 'FOLLOW_UP',
        mode: mode === 'translate' ? 'free' : mode,
        targetText: snapshot.text,
        paragraph: snapshot.paragraph,
        sourceTitle: snapshot.sourceTitle,
        sourceUrl: snapshot.sourceUrl,
        history: followUps,
        question,
        savedWordId: savedWordRef?.wordId,
        savedSenseId: savedWordRef?.senseId,
        savedSentenceId: savedSentenceId ?? undefined,
      },
      {
        onDelta(chunk) {
          setFollowUpLive(chunk);
        },
        onDone(payload) {
          setFollowUpStreaming(false);
          setFollowUpLive('');
          setFollowUps((prev) => [
            ...prev,
            { role: 'assistant', content: payload.fullProse, createdAt: Date.now() },
          ]);
          onUsageUpdated?.({ usagePersisted: payload.usagePersisted });
        },
        onError(err) {
          setFollowUpStreaming(false);
          setFollowUpLive('');
          setError(err);
          onUsageUpdated?.({ usagePersisted: err.usagePersisted });
        },
      },
    );
  };

  const isSaved = Boolean(savedWordRef || savedSentenceId);
  const canSave = mode !== 'translate' && Boolean(structuredWord || structuredSentence);

  return (
    <div
      ref={bubbleRef}
      className="lr-bubble"
      style={{ top: pos.top, left: pos.left }}
      role="dialog"
      aria-label="LuminaRead AI 学习对话气泡"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="lr-bubble-header" onMouseDown={handleHeaderMouseDown}>
        <span className="lr-brand">
          <span className="lr-trigger-dot" />
          <span>LuminaRead</span>
        </span>

        <div className="lr-header-actions">
          {snapshot.text && (
            <>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'word' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => setMode('word')}
              >
                按生词讲解
              </button>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'sentence' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => setMode('sentence')}
              >
                按长难句拆解
              </button>
              <button
                type="button"
                className={`lr-chip-btn ${mode === 'translate' ? 'lr-chip-btn--active' : ''}`}
                onClick={() => setMode('translate')}
              >
                快速翻译
              </button>
            </>
          )}

          {canSave && (
            <button
              type="button"
              className={`lr-chip-btn ${isSaved ? 'lr-chip-btn--active' : ''}`}
              onClick={() => void handleToggleSave()}
              title={isSaved ? '点击撤销收录' : '收录到学习本'}
            >
              {isSaved ? '已收录 ✓' : '+ 收录'}
            </button>
          )}

          <button
            type="button"
            className={`lr-icon-btn ${pinned ? 'lr-icon-btn--pinned' : ''}`}
            onClick={() => setPinned((p) => !p)}
            title={pinned ? '取消固定' : '固定气泡'}
            aria-label={pinned ? '取消固定' : '固定气泡'}
          >
            📌
          </button>

          <button
            type="button"
            className="lr-icon-btn"
            onClick={() => {
              activeStreamRef.current?.abort();
              onClose();
            }}
            aria-label="关闭气泡"
            title="关闭 (Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="lr-bubble-body">
        {snapshot.text ? (
          <div className="lr-target-quote">{snapshot.text}</div>
        ) : (
          <div className="lr-muted">当前未选中特定词句，可直接结合本页内容在下方提问。</div>
        )}

        {mode === 'word' && existingWord && existingWord.senses.length > 0 && (
          <details className="lr-past-badge">
            <summary>
              曾收录过该词的 {existingWord.senses.length} 个语境义项（点击对照）
            </summary>
            <ul className="lr-past-list">
              {existingWord.senses.map((s) => (
                <li key={s.senseId}>
                  <strong>{s.contextMeaning}</strong> — “{s.originalSentence}”（{s.sourceTitle}）
                </li>
              ))}
            </ul>
          </details>
        )}

        {saveFeedback && <div className="lr-muted">{saveFeedback}</div>}

        {error && (
          <div className="lr-notice">
            <div>{error.message}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {error.code === 'MISSING_CONFIG' ? (
                <button type="button" className="lr-btn lr-btn--primary" onClick={onOpenSettings}>
                  前往模型设置
                </button>
              ) : (
                <button type="button" className="lr-btn" onClick={() => runAnalysis(mode)}>
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {streaming && !prose && (
          <div className="lr-muted">
            {mode === 'translate' ? '正在快速翻译…' : '正在结合上下文思考…'}
          </div>
        )}

        {structuredWord && mode === 'word' && <WordCard structured={structuredWord} />}
        {structuredSentence && mode === 'sentence' && (
          <SentenceCard structured={structuredSentence} />
        )}

        {mode === 'translate' && prose && (
          <div className="lr-card-section lr-translate-card">
            <div className="lr-card-head">
              <span className="lr-section-title">译文</span>
              <button
                type="button"
                className={`lr-chip-btn ${copied ? 'lr-chip-btn--active' : ''}`}
                onClick={() => void handleCopyTranslation()}
              >
                {copied ? '已复制' : '复制译文'}
              </button>
            </div>
            <div
              className="lr-prose"
              data-lr-highlights={highlightKeyPoints ? 'on' : 'off'}
            >
              {renderSafeTranslationMarkup(prose, streaming)}
            </div>
          </div>
        )}

        {prose && mode !== 'translate' && !structuredWord && !structuredSentence && (
          <div className="lr-card-section">
            <div className="lr-prose">{prose}</div>
          </div>
        )}

        {parseFallback && mode !== 'translate' && !streaming && !error && (
          <div className="lr-notice lr-notice--calm">
            <div>已为你保留模型讲解正文（结构化卡片字段未能完整解析）。</div>
            <div>
              <button type="button" className="lr-btn" onClick={() => runAnalysis(mode)}>
                重新生成结构卡片
              </button>
            </div>
          </div>
        )}

        {(followUps.length > 0 || followUpLive) && (
          <div className="lr-followup-list">
            {followUps.map((msg, idx) => (
              <div key={idx} className={`lr-msg lr-msg--${msg.role}`}>
                {msg.content}
              </div>
            ))}
            {followUpLive && <div className="lr-msg lr-msg--assistant">{followUpLive}</div>}
          </div>
        )}
      </div>

      <form className="lr-followup-form" onSubmit={handleFollowUpSubmit}>
        <input
          type="text"
          className="lr-input"
          placeholder="继续追问语法、语气或替换表达…"
          value={followUpDraft}
          onChange={(e) => setFollowUpDraft(e.target.value)}
          disabled={followUpStreaming}
        />
        <button
          type="submit"
          className="lr-btn lr-btn--primary"
          disabled={!followUpDraft.trim() || followUpStreaming}
        >
          {followUpStreaming ? '思考中' : '提问'}
        </button>
      </form>
    </div>
  );
}
