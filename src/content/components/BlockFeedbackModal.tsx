import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import type {
  BlockFeedbackTarget,
  BlockOccurrenceDescriptor,
  TranslationErrorCategory,
  TranslationErrorReportInput,
  TranslationRevisionInput,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
  UnappliedRevisionReason,
} from '../../shared/types/context';
import { MAX_PAGE_TITLE_CHARS } from '../../shared/validation/limits';
import type { ReboundRevisionOutcome } from '../translator-port';

export type BlockFeedbackModalMode = 'revision' | 'error_report';

export interface BlockFeedbackModalProps {
  mode: BlockFeedbackModalMode;
  target: BlockFeedbackTarget | null;
  pageUrl: string;
  pageTitle: string;
  activeModelLabel: string;
  activeProviderFingerprint: string;
  unappliedRevisions: UnappliedRevisionEntry[];
  liveDescriptors: BlockOccurrenceDescriptor[];
  onClose: () => void;
  onSaveRevision: (input: TranslationRevisionInput) => Promise<TranslationRevisionRecord>;
  onDeleteRevision: (revisionId: string) => Promise<void>;
  onRebindUnappliedRevision: (
    revisionId: string,
    targetOccurrenceKey: string,
  ) => Promise<ReboundRevisionOutcome | null>;
  onSubmitErrorReport: (input: TranslationErrorReportInput) => Promise<void>;
}

export const ERROR_REPORT_CATEGORIES: ReadonlyArray<{
  value: TranslationErrorCategory;
  label: string;
  hint: string;
}> = [
  {
    value: 'semantic_mistranslation',
    label: '语义误译',
    hint: '核心含义译错、词义误判或逻辑关系偏差',
  },
  {
    value: 'fact_or_number_loss',
    label: '事实或数字遗漏',
    hint: '数值、日期、单位、实体名称或关键事实缺失或错误',
  },
  {
    value: 'negation_or_condition_flip',
    label: '否定或条件反转',
    hint: '否定词、限制条件、因果方向或例外条款被译反',
  },
  {
    value: 'terminology_inconsistency',
    label: '术语不一致',
    hint: '未按领域/术语表译法或前后文同一术语译法冲突',
  },
  {
    value: 'omission_or_truncation',
    label: '漏译或截断',
    hint: '漏掉整句/分句，或译文在中途截断不完整',
  },
  {
    value: 'alignment_or_layout_defect',
    label: '对齐或排版异常',
    hint: '段落错位、误译代码/公式或破坏原有结构排版',
  },
];

function getUnappliedReasonLabel(reason: UnappliedRevisionReason): string {
  switch (reason) {
    case 'duplicate_sibling_deleted':
      return '重复段落数量变化';
    case 'anchor_context_mismatch':
      return '上下文锚点变化';
    case 'source_changed':
      return '原文内容已变更';
    case 'not_found':
    default:
      return '未找到原段落';
  }
}

function clipSnippet(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen).trimEnd()}…`;
}

export function BlockFeedbackModal({
  mode,
  target,
  pageUrl,
  pageTitle,
  activeModelLabel,
  activeProviderFingerprint,
  unappliedRevisions,
  liveDescriptors,
  onClose,
  onSaveRevision,
  onDeleteRevision,
  onRebindUnappliedRevision,
  onSubmitErrorReport,
}: BlockFeedbackModalProps) {
  const [revisedTranslation, setRevisedTranslation] = useState(
    () => target?.existingRevision?.revisedTranslation ?? target?.currentTranslation ?? '',
  );
  const [note, setNote] = useState(() => target?.existingRevision?.note ?? '');
  const [category, setCategory] = useState<TranslationErrorCategory>('semantic_mistranslation');
  const [expectedCorrection, setExpectedCorrection] = useState('');
  const [rebindTargets, setRebindTargets] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);

  useEffect(() => {
    setRevisedTranslation(
      target?.existingRevision?.revisedTranslation ?? target?.currentTranslation ?? '',
    );
    setNote(target?.existingRevision?.note ?? '');
    setCategory('semantic_mistranslation');
    setExpectedCorrection('');
    setErrorMessage(null);
    setSubmittedNotice(null);
  }, [mode, target]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const defaultDescriptorKey = useMemo(
    () => liveDescriptors[0]?.occurrenceKey ?? '',
    [liveDescriptors],
  );

  const handleSaveRevisionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || submitting) return;
    const trimmedRevised = revisedTranslation.trim();
    if (!trimmedRevised) {
      setErrorMessage('修订后的译文不能为空。');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    setSubmittedNotice(null);
    try {
      const trimmedNote = note.trim();
      await onSaveRevision({
        pageUrl,
        style: target.style,
        occurrenceKey: target.descriptor.occurrenceKey,
        sectionPathHash: target.descriptor.sectionPathHash,
        tagName: target.descriptor.tagName,
        sourceHash: target.descriptor.sourceHash,
        duplicateOccurrenceIndex: target.descriptor.duplicateOccurrenceIndex,
        duplicateGroupSize: target.descriptor.duplicateGroupSize,
        sourceRevision: target.descriptor.sourceRevision,
        anchorContextHash: target.descriptor.anchorContextHash,
        sourceText: target.descriptor.sourceText,
        originalTranslation: target.originalTranslation,
        revisedTranslation: trimmedRevised,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error && err.message ? err.message : '保存译文修订失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevertRevision = async () => {
    if (!target?.existingRevision || submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await onDeleteRevision(target.existingRevision.id);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error && err.message ? err.message : '恢复原译文失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRebind = async (revisionId: string) => {
    if (submitting) return;
    const targetOccurrenceKey = rebindTargets[revisionId] || defaultDescriptorKey;
    if (!targetOccurrenceKey) return;
    setSubmitting(true);
    setErrorMessage(null);
    setSubmittedNotice(null);
    try {
      const rebound = await onRebindUnappliedRevision(revisionId, targetOccurrenceKey);
      if (!rebound) {
        setErrorMessage('未能重挂该历史修订，请确认目标段落仍存在于当前页面。');
      } else if (rebound.rebindApplyResult && !rebound.rebindApplyResult.applied) {
        setErrorMessage('修订记录已更新，但所选段落已变化或失效，暂未挂载到当前页面元素。');
      } else {
        setSubmittedNotice('已将历史修订重新挂载到所选段落。');
      }
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code ?? '')
          : '';
      const msg = err instanceof Error && err.message.trim() ? err.message.trim() : '';
      if (code === 'CONFLICT') {
        setErrorMessage(msg || '目标段落已存在人工修订，无法覆盖重挂。');
      } else {
        setErrorMessage(msg || '重挂历史修订失败。');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteUnapplied = async (revisionId: string) => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await onDeleteRevision(revisionId);
    } catch (err) {
      setErrorMessage(err instanceof Error && err.message ? err.message : '删除历史修订失败。');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitErrorReportForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target || submitting) return;

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const trimmedExpected = expectedCorrection.trim();
      const resolvedStyle = target.effectiveStyle ?? target.style;
      const targetFp = target.providerFingerprint?.trim() ?? '';
      const activeFp = activeProviderFingerprint.trim();
      const resolvedProviderFingerprint = targetFp || 'unknown';
      const resolvedModel =
        targetFp && targetFp === activeFp && activeModelLabel.trim()
          ? activeModelLabel.trim()
          : 'unknown';
      await onSubmitErrorReport({
        pageUrl,
        pageTitle: pageTitle.slice(0, MAX_PAGE_TITLE_CHARS),
        style: resolvedStyle,
        category,
        sourceText: target.descriptor.sourceText,
        translatedText: target.currentTranslation,
        ...(trimmedExpected ? { expectedCorrection: trimmedExpected } : {}),
        model: resolvedModel,
        providerFingerprint: resolvedProviderFingerprint,
        ...(target.qualityStatus ? { qualityStatus: target.qualityStatus } : {}),
      });
      setSubmittedNotice('已保存至本地错误反馈记录，可在安静书房的错误反馈页查看或手动脱敏导出。');
    } catch (err) {
      setErrorMessage(err instanceof Error && err.message ? err.message : '保存本地错误反馈失败，请稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  const isRevisionMode = mode === 'revision';
  const dialogLabel = isRevisionMode ? '编辑本段译文修订' : '本地翻译错误反馈';

  return (
    <div
      className="lr-bubble lr-feedback-modal"
      role="dialog"
      aria-label={dialogLabel}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="lr-bubble-header" style={{ cursor: 'default' }}>
        <span className="lr-brand">
          <span className="lr-trigger-dot" />
          <span>{isRevisionMode ? '编辑本段译文修订' : '本地错误反馈'}</span>
        </span>
        <div className="lr-header-actions">
          {target && (
            <span className="lr-tag">
              风格：{isRevisionMode ? target.style : (target.effectiveStyle ?? target.style)}
            </span>
          )}
          <button
            type="button"
            className="lr-icon-btn"
            onClick={onClose}
            aria-label="关闭反馈弹窗"
            title="关闭 (Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="lr-bubble-body">
        {errorMessage && <div className="lr-notice">{errorMessage}</div>}
        {submittedNotice && <div className="lr-notice lr-notice--calm">{submittedNotice}</div>}

        {isRevisionMode ? (
          <>
            {target && (
              <form className="lr-feedback-form" onSubmit={(e) => void handleSaveRevisionSubmit(e)}>
                <div className="lr-card-section">
                  <span className="lr-section-title">原文</span>
                  <div className="lr-target-quote">{target.descriptor.sourceText}</div>
                  <span className="lr-section-title">原译文</span>
                  <div className="lr-feedback-orig">{target.originalTranslation}</div>
                </div>

                <label className="lr-feedback-field">
                  <span className="lr-section-title">修订后译文</span>
                  <textarea
                    className="lr-textarea"
                    rows={4}
                    value={revisedTranslation}
                    onChange={(e) => setRevisedTranslation(e.target.value)}
                    placeholder="输入你修订后的准确译文…"
                    disabled={submitting}
                  />
                </label>

                <label className="lr-feedback-field">
                  <span className="lr-section-title">修订备注（可选）</span>
                  <input
                    type="text"
                    className="lr-input"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="记录术语依据或语境说明…"
                    disabled={submitting}
                  />
                </label>

                <div className="lr-feedback-actions">
                  <button
                    type="submit"
                    className="lr-btn lr-btn--primary"
                    disabled={submitting || !revisedTranslation.trim()}
                  >
                    {submitting ? '保存中…' : '保存修订'}
                  </button>
                  {target.existingRevision && (
                    <button
                      type="button"
                      className="lr-btn"
                      disabled={submitting}
                      onClick={() => void handleRevertRevision()}
                    >
                      恢复原译文
                    </button>
                  )}
                  <button type="button" className="lr-btn" onClick={onClose}>
                    取消
                  </button>
                </div>
              </form>
            )}

            {unappliedRevisions.length > 0 && (
              <details className="lr-unapplied-box" open={!target}>
                <summary>未自动重挂的历史修订 ({unappliedRevisions.length})</summary>
                <div className="lr-unapplied-list">
                  {unappliedRevisions.map((entry) => {
                    const selectedKey = rebindTargets[entry.revision.id] || defaultDescriptorKey;
                    return (
                      <div key={entry.revision.id} className="lr-unapplied-item">
                        <div className="lr-unapplied-head">
                          <span className="lr-tag">{getUnappliedReasonLabel(entry.reason)}</span>
                          <button
                            type="button"
                            className="lr-link-btn"
                            disabled={submitting}
                            onClick={() => void handleDeleteUnapplied(entry.revision.id)}
                          >
                            删除历史修订
                          </button>
                        </div>
                        <div className="lr-muted">
                          原文：{clipSnippet(entry.revision.sourceText, 120)}
                        </div>
                        <div className="lr-prose">
                          历史修订：{clipSnippet(entry.revision.revisedTranslation, 160)}
                        </div>
                        {liveDescriptors.length > 0 && (
                          <div className="lr-unapplied-rebind">
                            <select
                              className="lr-select"
                              aria-label="选择重挂目标段落"
                              value={selectedKey}
                              onChange={(e) =>
                                setRebindTargets((prev) => ({
                                  ...prev,
                                  [entry.revision.id]: e.target.value,
                                }))
                              }
                              disabled={submitting}
                            >
                              {liveDescriptors.map((desc, idx) => (
                                <option key={desc.occurrenceKey} value={desc.occurrenceKey}>
                                  {`#${idx + 1} (${desc.tagName}) ${clipSnippet(desc.sourceText, 48)}`}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="lr-btn"
                              disabled={submitting || !selectedKey}
                              onClick={() => void handleRebind(entry.revision.id)}
                            >
                              重挂到此段
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </details>
            )}
          </>
        ) : (
          target && (
            <form
              className="lr-feedback-form"
              onSubmit={(e) => void handleSubmitErrorReportForm(e)}
            >
              <div className="lr-card-section">
                <span className="lr-section-title">原文</span>
                <div className="lr-target-quote">{target.descriptor.sourceText}</div>
                <span className="lr-section-title">当前译文</span>
                <div className="lr-feedback-orig">{target.currentTranslation}</div>
              </div>

              <div className="lr-feedback-field">
                <span className="lr-section-title">错误类型</span>
                <div className="lr-error-cat-grid" role="radiogroup" aria-label="错误类型">
                  {ERROR_REPORT_CATEGORIES.map((item) => {
                    const checked = category === item.value;
                    return (
                      <label
                        key={item.value}
                        className={`lr-error-cat-option ${checked ? 'lr-error-cat-option--active' : ''}`}
                      >
                        <input
                          type="radio"
                          name="lr-error-category"
                          value={item.value}
                          checked={checked}
                          onChange={() => setCategory(item.value)}
                          disabled={submitting || Boolean(submittedNotice)}
                        />
                        <span className="lr-error-cat-text">
                          <strong>{item.label}</strong>
                          <span className="lr-muted">{item.hint}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <label className="lr-feedback-field">
                <span className="lr-section-title">期望译文或说明（可选）</span>
                <textarea
                  className="lr-textarea"
                  rows={3}
                  value={expectedCorrection}
                  onChange={(e) => setExpectedCorrection(e.target.value)}
                  placeholder="填写期望的准确译文或具体问题说明…"
                  disabled={submitting || Boolean(submittedNotice)}
                />
              </label>

              <div className="lr-notice lr-notice--calm">
                仅保存至本地数据库，绝不自动上传；可在静默学习页手动脱敏导出
              </div>

              <div className="lr-feedback-actions">
                {!submittedNotice && (
                  <button type="submit" className="lr-btn lr-btn--primary" disabled={submitting}>
                    {submitting ? '保存中…' : '提交本地反馈'}
                  </button>
                )}
                <button type="button" className="lr-btn" onClick={onClose}>
                  {submittedNotice ? '完成关闭' : '取消'}
                </button>
              </div>
            </form>
          )
        )}
      </div>
    </div>
  );
}
