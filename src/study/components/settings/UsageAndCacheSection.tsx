import type { GlobalUsageSummary } from '../../../shared/types/usage';
import { getExtensionsShortcutsUrl } from '../../../shared/utils/browser';
import { formatPricingCostLabel, formatTokenCount } from '../../../shared/utils/pricing';
import type { CommandShortcutInfo, SettingsNotice } from './settings-sync-model';

export interface UsageAndCacheSectionProps {
  commands: CommandShortcutInfo[];
  cacheCount: number;
  clearingCache: boolean;
  cacheNotice: SettingsNotice | null;
  onClearCache: () => void | Promise<void>;
  onSave: () => void | Promise<void>;
  usageSummary: GlobalUsageSummary;
  clearingUsage: boolean;
  usageNotice: SettingsNotice | null;
  onClearUsageLogs: () => void | Promise<void>;
}

export function UsageAndCacheSection({
  commands,
  cacheCount,
  clearingCache,
  cacheNotice,
  onClearCache,
  onSave,
  usageSummary,
  clearingUsage,
  usageNotice,
  onClearUsageLogs,
}: UsageAndCacheSectionProps) {
  const { totals, pages } = usageSummary;

  const handleOpenBrowserShortcuts = () => {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
      void chrome.tabs.create({ url: getExtensionsShortcutsUrl() });
    }
  };

  return (
    <>
      <section className="study-card">
        <div className="study-row study-row--between">
          <div>
            <h2 className="study-card-title">快捷键（Chrome 原生管理）</h2>
            <p className="study-muted" style={{ margin: '4px 0 0' }}>
              由浏览器全局托管，避免与网页编辑器或输入法冲突。
            </p>
          </div>
          <button
            type="button"
            className="study-btn"
            onClick={handleOpenBrowserShortcuts}
          >
            在浏览器中修改快捷键
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {commands.map((c) => (
            <div key={c.name} className="study-row study-row--between">
              <span>{c.description}</span>
              <kbd className="study-kbd">{c.shortcut}</kbd>
            </div>
          ))}
        </div>
      </section>

      <section className="study-card">
        <h2 className="study-card-title">持久化译文缓存</h2>

        <div className="study-row study-row--between">
          <span className="study-muted">当前持久化译文缓存：{cacheCount} 条</span>
          <div className="study-row">
            <button type="button" className="study-btn study-btn--primary" onClick={() => void onSave()}>
              保存设置
            </button>
            <button
              type="button"
              className="study-btn study-btn--danger"
              disabled={clearingCache}
              onClick={() => void onClearCache()}
            >
              {clearingCache ? '清空中…' : '清空全部译文缓存'}
            </button>
          </div>
        </div>

        {cacheNotice && (
          <div className={`study-notice ${cacheNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {cacheNotice.text}
          </div>
        )}
      </section>

      <section className="study-card">
        <div className="study-row study-row--between">
          <div>
            <h2 className="study-card-title">Token 与费用统计</h2>
            <p className="study-muted" style={{ margin: '4px 0 0' }}>
              费用按当前各接口与模型配置的单价做参考估算，缓存命中段数不消耗模型 Token。清空统计记录（清空用量日志）仅清除展示历史，不会重置下方硬预算计数。
            </p>
          </div>
          <button
            type="button"
            className="study-btn study-btn--danger"
            disabled={clearingUsage}
            onClick={() => void onClearUsageLogs()}
          >
            {clearingUsage ? '清空中…' : '清空统计记录'}
          </button>
        </div>

        <div className="study-stat-grid">
          <div className="study-stat-tile">
            <span className="study-stat-label">总 Token（输入 / 输出）</span>
            <strong className="study-stat-value">{formatTokenCount(totals.totalTokens)} tok</strong>
            <span className="study-muted">
              输入 {formatTokenCount(totals.promptTokens)} / 输出{' '}
              {formatTokenCount(totals.completionTokens)}
            </span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">累计估算费用</span>
            <strong className="study-stat-value">
              {formatPricingCostLabel(totals.estimatedCostUsd, totals.pricingStatus)}
            </strong>
            <span className="study-muted">参考估算</span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">持久化缓存命中</span>
            <strong className="study-stat-value">{totals.cacheHitCount} 段</strong>
            <span className="study-muted">
              节省约 {formatTokenCount(totals.savedEstimatedTokens)} tok
            </span>
          </div>
        </div>

        {pages.length === 0 ? (
          <div className="study-muted">
            暂无页面 Token 与费用记录，开启整页翻译或划词查询后将自动统计。
          </div>
        ) : (
          <div className="study-table-wrap">
            <table className="study-table">
              <thead>
                <tr>
                  <th>页面</th>
                  <th>最近模型</th>
                  <th>总 Token</th>
                  <th>参考费用</th>
                  <th>缓存命中</th>
                </tr>
              </thead>
              <tbody>
                {pages.map((p) => (
                  <tr key={p.pageUrl}>
                    <td className="study-table-page" title={p.pageUrl}>
                      {p.pageTitle || p.pageUrl}
                    </td>
                    <td>{p.lastModel || '—'}</td>
                    <td>{formatTokenCount(p.totalTokens)} tok</td>
                    <td>{formatPricingCostLabel(p.estimatedCostUsd, p.pricingStatus)}</td>
                    <td>{p.cacheHitCount} 段</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {usageNotice && (
          <div className={`study-notice ${usageNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {usageNotice.text}
          </div>
        )}
      </section>
    </>
  );
}
