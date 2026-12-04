import React, { useState } from 'react';
import type { GlossaryDomain } from '../../shared/types/context';
import type {
  ConceptLearningPayload,
  LearningItem,
  UpsertConceptCardInput,
} from '../../shared/types/learning';
import { SafeExternalLink } from './SafeExternalLink';
import {
  formatFsrsScheduleSummary,
  GLOSSARY_DOMAIN_LABELS,
  GLOSSARY_DOMAIN_OPTIONS,
  splitDelimitedItems,
} from './study-ui-helpers';

export type ConceptLearningItem = LearningItem & {
  kind: 'concept';
  payload: ConceptLearningPayload;
};

export interface NotebookConceptSectionProps {
  items: ConceptLearningItem[];
  totalCount: number;
  loadState: 'loading' | 'loaded' | 'error';
  onCreateConcept: (input: UpsertConceptCardInput) => Promise<boolean>;
  onDeleteConcept: (id: string) => Promise<void>;
}

export function NotebookConceptSection({
  items,
  totalCount,
  loadState,
  onCreateConcept,
  onDeleteConcept,
}: NotebookConceptSectionProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [conceptName, setConceptName] = useState('');
  const [domain, setDomain] = useState<GlossaryDomain>('general');
  const [definition, setDefinition] = useState('');
  const [plainExplanation, setPlainExplanation] = useState('');
  const [practicalRole, setPracticalRole] = useState('');
  const [examplesRaw, setExamplesRaw] = useState('');
  const [misconceptionsRaw, setMisconceptionsRaw] = useState('');
  const [relatedRaw, setRelatedRaw] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const resetForm = () => {
    setConceptName('');
    setDomain('general');
    setDefinition('');
    setPlainExplanation('');
    setPracticalRole('');
    setExamplesRaw('');
    setMisconceptionsRaw('');
    setRelatedRaw('');
    setSourceUrl('');
    setSourceTitle('');
    setFormError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedName = conceptName.trim();
    const trimmedDef = definition.trim();
    const trimmedPlain = plainExplanation.trim();
    const trimmedRole = practicalRole.trim();

    if (!trimmedName || !trimmedDef || !trimmedPlain || !trimmedRole) {
      setFormError('请完整填写概念名称、定义、通俗解释与实际作用。');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const ok = await onCreateConcept({
        conceptName: trimmedName,
        domain,
        definition: trimmedDef,
        plainExplanation: trimmedPlain,
        practicalRole: trimmedRole,
        examples: splitDelimitedItems(examplesRaw, 8),
        misconceptions: splitDelimitedItems(misconceptionsRaw, 8),
        relatedConcepts: splitDelimitedItems(relatedRaw, 12),
        sourceUrl: sourceUrl.trim(),
        sourceTitle: sourceTitle.trim(),
      });
      if (ok) {
        resetForm();
        setFormOpen(false);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="study-card" style={{ gap: 12 }}>
        <div className="study-row study-row--between">
          <div>
            <strong style={{ fontSize: 15 }}>专业概念卡 ({totalCount})</strong>
            <div className="study-muted" style={{ fontSize: 12.5 }}>
              采用六要素结构沉淀核心技术与学科概念：定义、通俗解释、实际作用、示例、常见误区、关联概念。
            </div>
          </div>
          <button
            type="button"
            className="study-btn study-btn--primary"
            onClick={() => {
              setFormOpen((prev) => !prev);
              setFormError(null);
            }}
          >
            {formOpen ? '收起表单' : '+ 新建概念卡'}
          </button>
        </div>

        {formOpen && (
          <form
            onSubmit={(e) => void handleSubmit(e)}
            style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}
          >
            <div className="study-grid">
              <label className="study-field">
                <span className="study-label">概念名称</span>
                <input
                  type="text"
                  className="study-input"
                  placeholder="例如 Retrieval-Augmented Generation (RAG)"
                  value={conceptName}
                  onChange={(e) => setConceptName(e.target.value)}
                />
              </label>

              <label className="study-field">
                <span className="study-label">所属领域</span>
                <select
                  className="study-select"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value as GlossaryDomain)}
                >
                  {GLOSSARY_DOMAIN_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="study-field">
              <span className="study-label">定义</span>
              <textarea
                className="study-textarea"
                rows={2}
                placeholder="给出该概念的准确定义…"
                value={definition}
                onChange={(e) => setDefinition(e.target.value)}
              />
            </label>

            <label className="study-field">
              <span className="study-label">通俗解释</span>
              <textarea
                className="study-textarea"
                rows={2}
                placeholder="用通俗易懂的语言说明它的直觉含义…"
                value={plainExplanation}
                onChange={(e) => setPlainExplanation(e.target.value)}
              />
            </label>

            <label className="study-field">
              <span className="study-label">实际作用</span>
              <textarea
                className="study-textarea"
                rows={2}
                placeholder="说明该概念在工程或研究中的核心价值与适用场景…"
                value={practicalRole}
                onChange={(e) => setPracticalRole(e.target.value)}
              />
            </label>

            <div className="study-grid">
              <label className="study-field">
                <span className="study-label">示例（逗号或换行分隔，可选）</span>
                <textarea
                  className="study-textarea"
                  rows={2}
                  placeholder="例如 企业知识库问答, 技术文档检索增强"
                  value={examplesRaw}
                  onChange={(e) => setExamplesRaw(e.target.value)}
                />
              </label>

              <label className="study-field">
                <span className="study-label">常见误区（逗号或换行分隔，可选）</span>
                <textarea
                  className="study-textarea"
                  rows={2}
                  placeholder="例如 把 RAG 等同于微调模型权重"
                  value={misconceptionsRaw}
                  onChange={(e) => setMisconceptionsRaw(e.target.value)}
                />
              </label>
            </div>

            <div className="study-grid">
              <label className="study-field">
                <span className="study-label">关联概念（逗号分隔，可选）</span>
                <input
                  type="text"
                  className="study-input"
                  placeholder="例如 Embedding, Vector Index, Reranking"
                  value={relatedRaw}
                  onChange={(e) => setRelatedRaw(e.target.value)}
                />
              </label>

              <label className="study-field">
                <span className="study-label">来源标题（可选）</span>
                <input
                  type="text"
                  className="study-input"
                  placeholder="例如 RAG Architecture Guide"
                  value={sourceTitle}
                  onChange={(e) => setSourceTitle(e.target.value)}
                />
              </label>

              <label className="study-field">
                <span className="study-label">来源链接（可选）</span>
                <input
                  type="text"
                  className="study-input"
                  placeholder="https://example.com/rag-guide"
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                />
              </label>
            </div>

            {formError && <div className="study-notice study-notice--warn">{formError}</div>}

            <div className="study-row">
              <button type="submit" className="study-btn study-btn--primary" disabled={saving}>
                {saving ? '保存中…' : '保存概念卡'}
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={saving}
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
              >
                取消
              </button>
            </div>
          </form>
        )}
      </div>

      {items.length === 0 ? (
        <div className="study-card study-muted">
          {loadState === 'loading'
            ? '正在加载专业概念卡…'
            : loadState === 'error'
              ? '暂未能加载概念卡，请点击上方“重试加载”。'
              : '暂无匹配的专业概念卡。点击右上角「+ 新建概念卡」即可记录六要素概念解析。'}
        </div>
      ) : (
        items.map((item) => {
          const p = item.payload;
          const fsrsText = formatFsrsScheduleSummary(item.fsrs, item.dueAt);
          return (
            <article key={item.id} className="study-card">
              <div className="study-row study-row--between">
                <div className="study-row">
                  <strong style={{ fontSize: 17 }}>{p.conceptName}</strong>
                  <span className="study-pill study-pill--accent">
                    {GLOSSARY_DOMAIN_LABELS[p.domain] ?? p.domain}
                  </span>
                </div>
                <button
                  type="button"
                  className="study-btn study-btn--danger"
                  onClick={() => void onDeleteConcept(item.id)}
                >
                  删除
                </button>
              </div>

              {fsrsText && (
                <div className="study-muted" style={{ fontSize: 12 }}>
                  {fsrsText}
                </div>
              )}

              <div className="study-grid">
                <div className="study-hint-box">
                  <strong>定义：</strong>
                  {p.definition}
                </div>
                <div className="study-hint-box">
                  <strong>通俗解释：</strong>
                  {p.plainExplanation}
                </div>
                <div className="study-hint-box">
                  <strong>实际作用：</strong>
                  {p.practicalRole}
                </div>
              </div>

              <div className="study-grid">
                <div className="study-field">
                  <span className="study-label" style={{ fontSize: 12.5 }}>
                    示例
                  </span>
                  {p.examples.length > 0 ? (
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {p.examples.map((ex, idx) => (
                        <li key={idx} className="study-muted">
                          {ex}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="study-muted">暂无示例</span>
                  )}
                </div>

                <div className="study-field">
                  <span className="study-label" style={{ fontSize: 12.5 }}>
                    常见误区
                  </span>
                  {p.misconceptions.length > 0 ? (
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {p.misconceptions.map((mis, idx) => (
                        <li key={idx} className="study-muted">
                          {mis}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="study-muted">暂无误区记录</span>
                  )}
                </div>
              </div>

              <div className="study-field">
                <span className="study-label" style={{ fontSize: 12.5 }}>
                  关联概念
                </span>
                {p.relatedConcepts.length > 0 ? (
                  <div className="study-row">
                    {p.relatedConcepts.map((rel, idx) => (
                      <span key={idx} className="study-pill">
                        {rel}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span className="study-muted">暂无关联概念</span>
                )}
              </div>

              {p.surroundingParagraph && (
                <details>
                  <summary className="study-muted" style={{ cursor: 'pointer' }}>
                    查看上下文段落
                  </summary>
                  <div className="study-muted" style={{ marginTop: 6 }}>
                    {p.surroundingParagraph}
                  </div>
                </details>
              )}

              {p.userNote && <div className="study-notice">个人备注：{p.userNote}</div>}

              <SafeExternalLink
                url={item.rawSourceUrl}
                label={`来源：${item.sourceTitle || item.rawSourceUrl || '未记录来源'}`}
              />
            </article>
          );
        })
      )}
    </div>
  );
}
