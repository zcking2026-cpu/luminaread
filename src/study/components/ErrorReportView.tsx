import { useCallback, useEffect, useMemo, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type {
  ExportedErrorReportBundle,
  TranslationErrorCategory,
  TranslationErrorReportRecord,
} from '../../shared/types/context';
import { TRANSLATION_STYLE_OPTIONS } from '../../shared/types/settings';
import { SafeExternalLink } from './SafeExternalLink';
import {
  ERROR_CATEGORY_LABELS,
  ERROR_CATEGORY_OPTIONS,
  triggerTextDownload,
} from './study-ui-helpers';

type LoadState = 'loading' | 'loaded' | 'error';

const STYLE_SHORT_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  TRANSLATION_STYLE_OPTIONS.map((opt) => [opt.value, opt.shortLabel]),
);

function formatTimestamp(ts: number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return date.toLocaleString('zh-CN');
}

export function ErrorReportView() {
  const [reports, setReports] = useState<TranslationErrorReportRecord[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<'all' | TranslationErrorCategory>('all');
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(null);

  const reload = useCallback(async () => {
    setLoadState((prev) => (prev === 'loaded' ? 'loaded' : 'loading'));
    setLoadError(null);
    try {
      const list = await sendBgMessage<TranslationErrorReportRecord[]>({
        type: 'LIST_ERROR_REPORTS',
      });
      setReports(Array.isArray(list) ? list : []);
      setLoadState('loaded');
    } catch (err) {
      setLoadState('error');
      setLoadError(
        err instanceof Error && err.message ? err.message : '加载纠错记录失败，请稍后重试。',
      );
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const lowerQ = query.trim().toLowerCase();
  const filteredReports = useMemo(() => {
    return reports.filter((rec) => {
      if (categoryFilter !== 'all' && rec.category !== categoryFilter) return false;
      if (!lowerQ) return true;
      return (
        rec.sourceText.toLowerCase().includes(lowerQ) ||
        rec.translatedText.toLowerCase().includes(lowerQ) ||
        (rec.expectedCorrection ?? '').toLowerCase().includes(lowerQ) ||
        rec.pageTitle.toLowerCase().includes(lowerQ) ||
        rec.pageUrl.toLowerCase().includes(lowerQ) ||
        rec.model.toLowerCase().includes(lowerQ)
      );
    });
  }, [reports, categoryFilter, lowerQ]);

  const handleExport = async (sanitized: boolean) => {
    if (exporting) return;
    setExporting(true);
    setStatusMsg(null);
    try {
      const bundle = await sendBgMessage<ExportedErrorReportBundle>({
        type: 'EXPORT_ERROR_REPORTS',
        sanitized,
      });
      if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.reports)) {
        setStatusMsg({ kind: 'warn', text: '导出纠错记录失败，返回数据格式无效。' });
        return;
      }
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = sanitized
        ? `luminaread-error-reports-sanitized-${dateStr}.json`
        : `luminaread-error-reports-raw-${dateStr}.json`;
      triggerTextDownload(
        JSON.stringify(bundle, null, 2),
        filename,
        'application/json;charset=utf-8',
      );
      setStatusMsg({
        kind: 'calm',
        text: sanitized
          ? `已导出脱敏回归集（共 ${bundle.reports.length} 条记录）。`
          : `已导出原始纠错记录（共 ${bundle.reports.length} 条记录）。`,
      });
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? `导出失败：${err.message}` : '导出纠错记录失败。',
      });
    } finally {
      setExporting(false);
    }
  };

  const handleDelete = async (id: string) => {
    setStatusMsg(null);
    try {
      await sendBgMessage({ type: 'DELETE_ERROR_REPORT', id });
      await reload();
      setStatusMsg({ kind: 'calm', text: '已删除该条本地纠错记录。' });
    } catch (err) {
      setStatusMsg({
        kind: 'warn',
        text: err instanceof Error && err.message ? err.message : '删除纠错记录失败，请稍后重试。',
      });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="study-card">
        <div className="study-row study-row--between">
          <div>
            <h2 className="study-card-title">本地翻译纠错记录 ({reports.length})</h2>
            <p className="study-muted" style={{ margin: '4px 0 0' }}>
              汇总阅读过程中标记的误译案例，便于复盘模型表现或构建脱敏回归评测集。
            </p>
          </div>
          <div className="study-row">
            <button
              type="button"
              className="study-btn study-btn--primary"
              disabled={loadState !== 'loaded' || exporting}
              onClick={() => void handleExport(true)}
            >
              导出脱敏回归集 (JSON)
            </button>
            <button
              type="button"
              className="study-btn"
              disabled={loadState !== 'loaded' || exporting}
              onClick={() => void handleExport(false)}
            >
              导出原始记录 (JSON)
            </button>
          </div>
        </div>

        <div className="study-notice" role="note">
          所有翻译纠错记录仅存储于本地 IndexedDB，绝不自动外传。可按需手动导出脱敏回归集。
        </div>

        <div className="study-row">
          <input
            type="search"
            className="study-input"
            style={{ flex: 1, minWidth: 200 }}
            placeholder="搜索原文、译文、期望修正、页面标题或模型名…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="study-select"
            aria-label="按错误类型筛选"
            style={{ width: 190 }}
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'all' | TranslationErrorCategory)}
          >
            <option value="all">全部错误类型</option>
            {ERROR_CATEGORY_OPTIONS.map((opt) => (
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

        {statusMsg && (
          <div className={`study-notice ${statusMsg.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {statusMsg.text}
          </div>
        )}
      </section>

      {filteredReports.length === 0 ? (
        <div className="study-card study-muted">
          {loadState === 'loading'
            ? '正在加载纠错记录…'
            : loadState === 'error'
              ? '暂未能加载纠错记录，请点击上方“重试加载”。'
              : '暂无匹配的本地纠错记录。阅读网页双语译文时，可通过段落操作栏提交本地错误反馈。'}
        </div>
      ) : (
        filteredReports.map((rec) => (
          <article key={rec.id} className="study-card">
            <div className="study-row study-row--between">
              <div className="study-row">
                <span className="study-pill study-pill--accent">
                  {ERROR_CATEGORY_LABELS[rec.category] ?? rec.category}
                </span>
                <span className="study-pill">
                  风格：{STYLE_SHORT_LABELS[rec.style] ?? rec.style}
                </span>
                <span className="study-pill">模型：{rec.model || '未知模型'}</span>
                {rec.qualityStatus && (
                  <span className="study-pill">质检：{rec.qualityStatus}</span>
                )}
                <span className="study-muted" style={{ fontSize: 12 }}>
                  {formatTimestamp(rec.createdAt)}
                </span>
              </div>

              <button
                type="button"
                className="study-btn study-btn--danger"
                onClick={() => void handleDelete(rec.id)}
              >
                删除
              </button>
            </div>

            <div className="study-field">
              <span className="study-label" style={{ fontSize: 12.5 }}>
                原文
              </span>
              <div className="study-quote" style={{ fontSize: 14.5 }}>
                {rec.sourceText}
              </div>
            </div>

            <div className="study-field">
              <span className="study-label" style={{ fontSize: 12.5 }}>
                原译文
              </span>
              <div className="study-prose">{rec.translatedText}</div>
            </div>

            {rec.expectedCorrection && (
              <div className="study-hint-box">
                <strong>期望译文 / 说明：</strong>
                {rec.expectedCorrection}
              </div>
            )}

            <div className="study-row study-row--between">
              <SafeExternalLink
                url={rec.pageUrl}
                label={`来源：${rec.pageTitle || rec.pageUrl || '未记录来源'}`}
              />
            </div>
          </article>
        ))
      )}
    </div>
  );
}
