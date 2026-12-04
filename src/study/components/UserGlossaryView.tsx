import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type {
  GlossaryDomain,
  GlossaryScope,
  UserGlossaryEntry,
  UserGlossaryEntryInput,
} from '../../shared/types/context';
import { normalizeGlossaryTerm } from '../../shared/utils/glossary';
import {
  MAX_GLOSSARY_ALTERNATIVES,
  MAX_GLOSSARY_NOTES_CHARS,
  MAX_GLOSSARY_TERM_CHARS,
  MAX_GLOSSARY_TRANSLATION_CHARS,
} from '../../shared/validation/limits';
import {
  GLOSSARY_DOMAIN_LABELS,
  GLOSSARY_DOMAIN_OPTIONS,
  GLOSSARY_SCOPE_LABELS,
  GLOSSARY_SCOPE_OPTIONS,
  splitDelimitedItems,
} from './study-ui-helpers';

type LoadState = 'loading' | 'loaded' | 'error';

const SCOPE_PRIORITY_RANK: Readonly<Record<GlossaryScope, number>> = {
  article: 3,
  site: 2,
  global: 1,
};

interface GlossaryConflictBadge {
  kind: 'winner' | 'overridden' | 'sibling';
  label: string;
}

function compareEntriesByPriority(a: UserGlossaryEntry, b: UserGlossaryEntry): number {
  const rankDiff = SCOPE_PRIORITY_RANK[b.scope] - SCOPE_PRIORITY_RANK[a.scope];
  if (rankDiff !== 0) return rankDiff;
  if (a.confirmed !== b.confirmed) return a.confirmed ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function buildCrossScopeConflictMap(entries: readonly UserGlossaryEntry[]): {
  badgesById: Map<string, GlossaryConflictBadge>;
  conflictGroupCount: number;
} {
  const groups = new Map<string, UserGlossaryEntry[]>();
  for (const entry of entries) {
    const key = entry.normalizedSourceTerm || normalizeGlossaryTerm(entry.sourceTerm);
    if (!key) continue;
    const list = groups.get(key);
    if (list) {
      list.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  const badgesById = new Map<string, GlossaryConflictBadge>();
  let conflictGroupCount = 0;

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const distinctScopes = new Set(group.map((e) => e.scope));
    if (distinctScopes.size < 2) continue;

    conflictGroupCount += 1;
    const sorted = [...group].sort(compareEntriesByPriority);
    const winner = sorted[0];
    const winnerScopeLabel = GLOSSARY_SCOPE_LABELS[winner.scope];
    const winnerRank = SCOPE_PRIORITY_RANK[winner.scope];

    for (const entry of sorted) {
      if (entry.id === winner.id) {
        badgesById.set(entry.id, {
          kind: 'winner',
          label: `高优先级生效（${winnerScopeLabel}优先）`,
        });
      } else if (SCOPE_PRIORITY_RANK[entry.scope] < winnerRank) {
        badgesById.set(entry.id, {
          kind: 'overridden',
          label: `被更高优先级覆盖：优先使用「${winner.targetTranslation}」（${winnerScopeLabel}）`,
        });
      } else {
        badgesById.set(entry.id, {
          kind: 'sibling',
          label: `与同级高优先级条目并存（${winnerScopeLabel}）`,
        });
      }
    }
  }

  return { badgesById, conflictGroupCount };
}

export function UserGlossaryView() {
  const [entries, setEntries] = useState<UserGlossaryEntry[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(null);

  // Filters
  const [query, setQuery] = useState('');
  const [domainFilter, setDomainFilter] = useState<'all' | GlossaryDomain>('all');
  const [scopeFilter, setScopeFilter] = useState<'all' | GlossaryScope>('all');

  // Add/Edit form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sourceTerm, setSourceTerm] = useState('');
  const [targetTranslation, setTargetTranslation] = useState('');
  const [alternativesRaw, setAlternativesRaw] = useState('');
  const [domain, setDomain] = useState<GlossaryDomain>('general');
  const [scope, setScope] = useState<GlossaryScope>('global');
  const [scopeKey, setScopeKey] = useState('');
  const [confirmed, setConfirmed] = useState(true);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    setLoadState((prev) => (prev === 'loaded' ? 'loaded' : 'loading'));
    setLoadError(null);
    try {
      const list = await sendBgMessage<UserGlossaryEntry[]>({ type: 'LIST_GLOSSARY_ENTRIES' });
      setEntries(Array.isArray(list) ? list : []);
      setLoadState('loaded');
    } catch (err) {
      setLoadState('error');
      setLoadError(
        err instanceof Error && err.message ? err.message : '加载术语库失败，请稍后重试。',
      );
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const resetForm = () => {
    setEditingId(null);
    setSourceTerm('');
    setTargetTranslation('');
    setAlternativesRaw('');
    setDomain('general');
    setScope('global');
    setScopeKey('');
    setConfirmed(true);
    setNotes('');
  };

  const handleEdit = (entry: UserGlossaryEntry) => {
    setEditingId(entry.id);
    setSourceTerm(entry.sourceTerm);
    setTargetTranslation(entry.targetTranslation);
    setAlternativesRaw(entry.alternatives.join(', '));
    setDomain(entry.domain);
    setScope(entry.scope);
    setScopeKey(entry.scopeKey);
    setConfirmed(entry.confirmed);
    setNotes(entry.notes ?? '');
    setStatusMsg(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedSource = sourceTerm.trim();
    const trimmedTarget = targetTranslation.trim();
    const trimmedScopeKey = scopeKey.trim();
    const trimmedNotes = notes.trim();

    if (!trimmedSource) {
      setStatusMsg({ kind: 'warn', text: '请填写英文术语原文。' });
      return;
    }
    if (!trimmedTarget) {
      setStatusMsg({ kind: 'warn', text: '请填写中文译法。' });
      return;
    }
    if ((scope === 'site' || scope === 'article') && !trimmedScopeKey) {
      setStatusMsg({
        kind: 'warn',
        text:
          scope === 'site'
            ? '站点级术语请填写有效的 http/https 站点地址（例如 https://example.com）。'
            : '文章级术语请填写有效的 http/https 页面地址。',
      });
      return;
    }

    const alternatives = splitDelimitedItems(alternativesRaw, MAX_GLOSSARY_ALTERNATIVES);

    const input: UserGlossaryEntryInput = {
      ...(editingId ? { id: editingId } : {}),
      sourceTerm: trimmedSource,
      targetTranslation: trimmedTarget,
      alternatives,
      domain,
      scope,
      ...(scope !== 'global' ? { scopeKey: trimmedScopeKey } : {}),
      confirmed,
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
    };

    setSaving(true);
    setStatusMsg(null);
    try {
      await sendBgMessage({ type: 'UPSERT_GLOSSARY_ENTRY', input });
      await reload();
      setStatusMsg({
        kind: 'calm',
        text: editingId
          ? `已更新术语「${trimmedSource}」→「${trimmedTarget}」。`
          : `已保存术语「${trimmedSource}」→「${trimmedTarget}」。`,
      });
      resetForm();
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? err.message : '保存术语失败，请稍后重试。',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (entry: UserGlossaryEntry) => {
    setStatusMsg(null);
    try {
      await sendBgMessage({ type: 'DELETE_GLOSSARY_ENTRY', id: entry.id });
      if (editingId === entry.id) {
        resetForm();
      }
      await reload();
      setStatusMsg({ kind: 'calm', text: `已删除术语「${entry.sourceTerm}」。` });
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? err.message : '删除术语失败，请稍后重试。',
      });
    }
  };

  const { badgesById, conflictGroupCount } = useMemo(
    () => buildCrossScopeConflictMap(entries),
    [entries],
  );

  const lowerQ = query.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      if (domainFilter !== 'all' && entry.domain !== domainFilter) return false;
      if (scopeFilter !== 'all' && entry.scope !== scopeFilter) return false;
      if (!lowerQ) return true;
      return (
        entry.sourceTerm.toLowerCase().includes(lowerQ) ||
        entry.targetTranslation.toLowerCase().includes(lowerQ) ||
        entry.alternatives.some((alt) => alt.toLowerCase().includes(lowerQ)) ||
        entry.scopeKey.toLowerCase().includes(lowerQ) ||
        (entry.notes ?? '').toLowerCase().includes(lowerQ)
      );
    });
  }, [entries, domainFilter, scopeFilter, lowerQ]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="study-card">
        <div>
          <h2 className="study-card-title">个人与领域术语库 ({entries.length})</h2>
          <p className="study-muted" style={{ margin: '4px 0 0' }}>
            统一管理跨站或单篇文章的专业术语译法，翻译时自动遵循优先级并执行术语一致性校验。
          </p>
        </div>

        <div className="study-notice" role="note">
          生效优先级：用户文章级 &gt; 用户站点级 &gt; 用户全局 &gt; 内置领域术语 &gt; 页面推断（用户确认术语绝不被低置信推断覆盖）
        </div>

        {conflictGroupCount > 0 && (
          <div className="study-notice study-notice--warn">
            检测到 {conflictGroupCount} 组跨作用域同名术语，已在列表中标明更高优先级生效条目。
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="study-row study-row--between">
            <span className="study-label">{editingId ? '编辑术语条目' : '新增自定义术语'}</span>
            {editingId && (
              <button type="button" className="study-btn" onClick={resetForm}>
                取消编辑
              </button>
            )}
          </div>

          <div className="study-grid">
            <label className="study-field">
              <span className="study-label">英文术语</span>
              <input
                type="text"
                className="study-input"
                maxLength={MAX_GLOSSARY_TERM_CHARS}
                placeholder="例如 zero-trust architecture"
                value={sourceTerm}
                onChange={(e) => setSourceTerm(e.target.value)}
              />
            </label>

            <label className="study-field">
              <span className="study-label">中文译法</span>
              <input
                type="text"
                className="study-input"
                maxLength={MAX_GLOSSARY_TRANSLATION_CHARS}
                placeholder="例如 零信任架构"
                value={targetTranslation}
                onChange={(e) => setTargetTranslation(e.target.value)}
              />
            </label>

            <label className="study-field">
              <span className="study-label">备选译法（逗号分隔，可选）</span>
              <input
                type="text"
                className="study-input"
                placeholder="例如 零信任体系, 零信任框架"
                value={alternativesRaw}
                onChange={(e) => setAlternativesRaw(e.target.value)}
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

            <label className="study-field">
              <span className="study-label">生效作用域</span>
              <select
                className="study-select"
                value={scope}
                onChange={(e) => setScope(e.target.value as GlossaryScope)}
              >
                {GLOSSARY_SCOPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            {(scope === 'site' || scope === 'article') && (
              <label className="study-field">
                <span className="study-label">
                  {scope === 'site' ? '站点地址 (Scope Key)' : '文章地址 (Scope Key)'}
                </span>
                <input
                  type="text"
                  className="study-input"
                  placeholder={
                    scope === 'site'
                      ? 'https://example.com'
                      : 'https://example.com/posts/architecture'
                  }
                  value={scopeKey}
                  onChange={(e) => setScopeKey(e.target.value)}
                />
              </label>
            )}

            <label className="study-field">
              <span className="study-label">备注说明（可选）</span>
              <input
                type="text"
                className="study-input"
                maxLength={MAX_GLOSSARY_NOTES_CHARS}
                placeholder="例如 沿用安全团队内部文档译法"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
          </div>

          <label className="study-checkbox">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>用户已确认（参与术语一致性校验，绝不被页面低置信推断覆盖）</span>
          </label>

          <div className="study-row">
            <button type="submit" className="study-btn study-btn--primary" disabled={saving}>
              {saving ? '保存中…' : editingId ? '保存修改' : '添加术语'}
            </button>
          </div>
        </form>

        {statusMsg && (
          <div className={`study-notice ${statusMsg.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {statusMsg.text}
          </div>
        )}
      </section>

      <section className="study-card">
        <div className="study-row">
          <input
            type="search"
            className="study-input"
            style={{ flex: 1, minWidth: 200 }}
            placeholder="搜索英文术语、中文译法、备选译法、站点或备注…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="study-select"
            aria-label="按领域筛选"
            style={{ width: 160 }}
            value={domainFilter}
            onChange={(e) => setDomainFilter(e.target.value as 'all' | GlossaryDomain)}
          >
            <option value="all">全部领域</option>
            {GLOSSARY_DOMAIN_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            className="study-select"
            aria-label="按作用域筛选"
            style={{ width: 140 }}
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value as 'all' | GlossaryScope)}
          >
            <option value="all">全部作用域</option>
            {GLOSSARY_SCOPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {loadError && (
          <div className="study-notice study-notice--warn" role="alert">
            <div className="study-row study-row--between">
              <span>加载失败：{loadError}</span>
              <button
                type="button"
                className="study-btn study-btn--primary"
                onClick={() => void reload()}
              >
                重试加载
              </button>
            </div>
          </div>
        )}

        {filteredEntries.length === 0 ? (
          <div className="study-muted">
            {loadState === 'loading'
              ? '正在加载术语库…'
              : loadState === 'error'
                ? '暂未能加载术语条目，请点击上方“重试加载”。'
                : '暂无匹配的自定义术语。可在上方表单添加常用专业术语，或在阅读网页时按需收录。'}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {filteredEntries.map((entry) => {
              const conflictBadge = badgesById.get(entry.id);
              return (
                <article
                  key={entry.id}
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: 'var(--surface-soft)',
                    border:
                      conflictBadge?.kind === 'overridden'
                        ? '1px solid var(--warn)'
                        : conflictBadge?.kind === 'winner'
                          ? '1px solid var(--accent)'
                          : '1px solid var(--border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div className="study-row study-row--between">
                    <div className="study-row">
                      <strong style={{ fontSize: 15.5, fontFamily: 'Georgia, serif' }}>
                        {entry.sourceTerm}
                      </strong>
                      <span className="study-muted">→</span>
                      <strong style={{ fontSize: 15 }}>{entry.targetTranslation}</strong>
                      <span className="study-pill study-pill--accent">
                        {GLOSSARY_DOMAIN_LABELS[entry.domain]}
                      </span>
                      <span className="study-pill">
                        {GLOSSARY_SCOPE_LABELS[entry.scope]}
                      </span>
                      <span
                        className={`study-pill ${entry.confirmed ? 'study-pill--accent' : ''}`}
                      >
                        {entry.confirmed ? '已确认' : '待确认'}
                      </span>
                    </div>

                    <div className="study-row">
                      <button
                        type="button"
                        className="study-btn"
                        onClick={() => handleEdit(entry)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="study-btn study-btn--danger"
                        onClick={() => void handleDelete(entry)}
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  {entry.alternatives.length > 0 && (
                    <div className="study-muted">
                      备选译法：{entry.alternatives.join(' / ')}
                    </div>
                  )}

                  {entry.scope !== 'global' && entry.scopeKey && (
                    <div className="study-muted" style={{ fontSize: 12.5 }}>
                      作用域目标：{entry.scopeKey}
                    </div>
                  )}

                  {entry.notes && (
                    <div className="study-muted" style={{ fontSize: 12.5 }}>
                      备注：{entry.notes}
                    </div>
                  )}

                  {conflictBadge && (
                    <div
                      className={`study-notice ${
                        conflictBadge.kind === 'overridden' ? 'study-notice--warn' : ''
                      }`}
                      style={{ padding: '7px 11px', fontSize: 12.5 }}
                    >
                      {conflictBadge.label}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
