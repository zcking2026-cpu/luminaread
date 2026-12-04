import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { OpenStreamFn } from '../../shared/messaging';
import type { ArticleSummaryResult } from '../../shared/types/context';
import type { ArticleExcerptManifestItem } from '../../shared/types/messages';
import { verifyExcerptStillValid } from '../selection';
import {
  buildArticleSummaryInput,
  type ArticleSummaryCollection,
} from '../translator/article-structure';

export interface ArticleSummaryModalProps {
  openStream: OpenStreamFn;
  isPageStillCurrent: () => boolean;
  getNavigationGeneration: () => number;
  onClose: () => void;
  onOpenSettings: () => void;
  onUsageUpdated?: (info: { usagePersisted?: boolean }) => void;
}

interface ActiveSummarySnapshot {
  collection: ArticleSummaryCollection;
  navigationGeneration: number;
  excerptsById: Map<string, ArticleExcerptManifestItem>;
}

export function ArticleSummaryModal({
  openStream,
  isPageStillCurrent,
  getNavigationGeneration,
  onClose,
  onOpenSettings,
  onUsageUpdated,
}: ArticleSummaryModalProps) {
  const [snapshot, setSnapshot] = useState<ActiveSummarySnapshot | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [prose, setProse] = useState('');
  const [summaryResult, setSummaryResult] = useState<ArticleSummaryResult | null>(null);
  const [error, setError] = useState<{ message: string; code: string } | null>(null);
  const [, setCitationCheckTick] = useState(0);

  const activeStreamRef = useRef<{ abort: () => void } | null>(null);
  const requestSeqRef = useRef(0);

  const handleClose = useCallback(() => {
    activeStreamRef.current?.abort();
    onClose();
  }, [onClose]);

  const runSummary = useCallback(() => {
    activeStreamRef.current?.abort();
    const reqSeq = (requestSeqRef.current += 1);
    const startGen = getNavigationGeneration();
    const expectedPageUrl = window.location.href;
    const collection = buildArticleSummaryInput(document, {
      pageUrl: expectedPageUrl,
      navigationGeneration: startGen,
    });

    if (getNavigationGeneration() !== startGen || !isPageStillCurrent()) {
      handleClose();
      return;
    }

    const excerptsById = new Map<string, ArticleExcerptManifestItem>();
    for (const item of collection.input.excerpts) {
      excerptsById.set(item.excerptId, item);
    }

    setSnapshot({ collection, navigationGeneration: startGen, excerptsById });
    setError(null);
    setProse('');
    setSummaryResult(null);

    if (collection.input.excerpts.length === 0) {
      setStreaming(false);
      return;
    }

    setStreaming(true);
    activeStreamRef.current = openStream(
      {
        kind: 'SUMMARIZE_ARTICLE',
        ...collection.input,
        expectedPageUrl,
        articleNavigationGeneration: startGen,
      },
      {
        onDelta(nextProse) {
          if (requestSeqRef.current !== reqSeq) return;
          setProse(nextProse);
        },
        onDone(payload) {
          if (requestSeqRef.current !== reqSeq) return;
          setStreaming(false);
          setSummaryResult(payload.articleSummary ?? null);
          setProse(payload.articleSummary?.summaryProse ?? payload.fullProse);
          onUsageUpdated?.({ usagePersisted: payload.usagePersisted });
        },
        onError(err) {
          if (requestSeqRef.current !== reqSeq) return;
          setStreaming(false);
          setError(err);
          onUsageUpdated?.({ usagePersisted: err.usagePersisted });
        },
      },
    );
  }, [getNavigationGeneration, handleClose, isPageStillCurrent, onUsageUpdated, openStream]);

  useEffect(() => {
    runSummary();
    return () => {
      requestSeqRef.current += 1;
      activeStreamRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  const handleCitationClick = (excerptId: string) => {
    if (!isPageStillCurrent()) {
      handleClose();
      return;
    }
    const liveGen = getNavigationGeneration();
    const item = snapshot?.excerptsById.get(excerptId);
    const el = snapshot?.collection.elementsByExcerptId.get(excerptId);
    if (
      !snapshot ||
      liveGen !== snapshot.navigationGeneration ||
      !item ||
      !el ||
      !verifyExcerptStillValid(el, item)
    ) {
      setCitationCheckTick((t) => t + 1);
      return;
    }
    const nextEl = el.nextElementSibling;
    const scrollTarget =
      el.dataset.lrHiddenSource === 'true' &&
      nextEl instanceof HTMLElement &&
      nextEl.classList.contains('lr-bilingual-block')
        ? nextEl
        : el;
    scrollTarget.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  };

  const currentNavGen = getNavigationGeneration();

  const renderGroundedText = (text: string): React.ReactNode => {
    if (!snapshot || snapshot.navigationGeneration !== currentNavGen) {
      return text;
    }
    const parts = text.split(/(\[P\d+\])/g);
    const nodes: React.ReactNode[] = [];
    let textBuf = '';

    const flushText = (keySuffix: number) => {
      if (!textBuf) return;
      nodes.push(<React.Fragment key={`t_${keySuffix}`}>{textBuf}</React.Fragment>);
      textBuf = '';
    };

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) continue;
      if (/^\[P\d+\]$/.test(part)) {
        const excerptId = part.slice(1, -1);
        const item = snapshot.excerptsById.get(excerptId);
        const el = snapshot.collection.elementsByExcerptId.get(excerptId);
        if (item && verifyExcerptStillValid(el, item)) {
          flushText(i);
          nodes.push(
            <button
              key={`c_${i}`}
              type="button"
              className="lr-link-btn lr-citation-btn"
              title={`定位到正文 ${excerptId}`}
              onClick={() => handleCitationClick(excerptId)}
            >
              {part}
            </button>,
          );
          continue;
        }
      }
      textBuf += part;
    }
    flushText(parts.length);
    return nodes.length > 0 ? nodes : text;
  };

  const activeInput = snapshot?.collection.input;
  const coveredCount =
    summaryResult?.coveredBlockCount ?? activeInput?.coveredBlockCount ?? 0;
  const totalCount =
    summaryResult?.totalEligibleBlockCount ?? activeInput?.totalEligibleBlockCount ?? 0;
  const coverageMode = summaryResult?.coverageMode ?? activeInput?.coverageMode ?? 'full';
  const coverageBadgeText =
    coverageMode === 'sampled_partial'
      ? `抽样覆盖（已覆盖 ${coveredCount} / 共 ${totalCount} 段，含后文各章节）`
      : `全文覆盖（共 ${totalCount} 段）`;

  const keyPoints = summaryResult?.keyPoints ?? [];

  return (
    <div
      className="lr-bubble"
      style={{
        top: '50%',
        left: '50%',
        transform: 'translate(-50%, -50%)',
        width: 'min(560px, calc(100vw - 24px))',
        maxHeight: 'min(82vh, 720px)',
      }}
      role="dialog"
      aria-label="LuminaRead 全文快速摘要"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="lr-bubble-header" style={{ cursor: 'default' }}>
        <span className="lr-brand">
          <span className="lr-trigger-dot" />
          <span>快速摘要</span>
        </span>
        <div className="lr-header-actions">
          {snapshot && (
            <span className="lr-tag" title="正文覆盖范围说明">
              {coverageBadgeText}
            </span>
          )}
          <button
            type="button"
            className="lr-icon-btn"
            onClick={handleClose}
            aria-label="关闭全文摘要"
            title="关闭 (Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="lr-bubble-body">
        {activeInput?.pageTitle && (
          <div className="lr-muted" style={{ fontWeight: 600, color: 'var(--lr-ink)' }}>
            {activeInput.pageTitle}
          </div>
        )}

        {snapshot && activeInput && activeInput.excerpts.length === 0 && !streaming && !error && (
          <div className="lr-notice lr-notice--calm">
            当前页面未检测到可总结的正文段落。
          </div>
        )}

        {error && (
          <div className="lr-notice">
            <div>{error.message}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {error.code === 'MISSING_CONFIG' ? (
                <button type="button" className="lr-btn lr-btn--primary" onClick={onOpenSettings}>
                  前往模型设置
                </button>
              ) : (
                <button type="button" className="lr-btn" onClick={runSummary}>
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {streaming && !prose && (
          <div className="lr-muted">正在梳理文章结构与各章节核心内容…</div>
        )}

        {prose && (
          <div className="lr-card-section">
            <div className="lr-card-head">
              <span className="lr-section-title">摘要正文</span>
              {activeInput && activeInput.outlineHeadings.length > 0 && (
                <span className="lr-muted">大纲 {activeInput.outlineHeadings.length} 节</span>
              )}
            </div>
            <div className="lr-prose">{renderGroundedText(prose)}</div>
          </div>
        )}

        {keyPoints.length > 0 && (
          <div className="lr-card-section">
            <div className="lr-section-title">核心要点</div>
            <ul
              style={{
                margin: 0,
                paddingLeft: 18,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {keyPoints.map((point, idx) => (
                <li key={idx} style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                  {renderGroundedText(point)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
