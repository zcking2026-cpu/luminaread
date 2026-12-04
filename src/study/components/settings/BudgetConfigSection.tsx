import { useEffect, useState } from 'react';
import type { ModelPrice } from '../../../shared/types/pricing';
import {
  MAX_BUDGET_WARN_RATIO,
  MIN_BUDGET_WARN_RATIO,
  type CostBudgetConfig,
  type PublicProviderConfig,
  type UnpricedBudgetPolicy,
} from '../../../shared/types/settings';
import type { BudgetLimitReason, BudgetStatusSnapshot } from '../../../shared/types/usage';
import {
  formatCostUsd,
  formatTokenCount,
  resolveDetailedModelPrice,
} from '../../../shared/utils/pricing';
import {
  MAX_BUDGET_LIMIT_TOKENS,
  MAX_BUDGET_LIMIT_USD,
} from '../../../shared/validation/limits';
import type { SettingsNotice } from './settings-sync-model';

export interface BudgetDraft {
  enabled: boolean;
  dailyLimitUsd: string;
  perPageLimitUsd: string;
  dailyLimitTokens: string;
  perPageLimitTokens: string;
  warnRatio: string;
  hardBlockOnExceed: boolean;
  unpricedPolicy: UnpricedBudgetPolicy;
}

export function buildBudgetDraft(config: CostBudgetConfig): BudgetDraft {
  return {
    enabled: config.enabled,
    dailyLimitUsd: config.dailyLimitUsd === null ? '' : String(config.dailyLimitUsd),
    perPageLimitUsd: config.perPageLimitUsd === null ? '' : String(config.perPageLimitUsd),
    dailyLimitTokens: config.dailyLimitTokens === null ? '' : String(config.dailyLimitTokens),
    perPageLimitTokens: config.perPageLimitTokens === null ? '' : String(config.perPageLimitTokens),
    warnRatio: String(config.warnRatio),
    hardBlockOnExceed: config.hardBlockOnExceed,
    unpricedPolicy: config.unpricedPolicy,
  };
}

function parseOptionalLimit(
  raw: string,
  label: string,
  opts: { max: number; integer: boolean },
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > opts.max) {
    return {
      ok: false,
      error: `${label}必须为 0 至 ${opts.max} 之间的有效数字，或留空表示不限。`,
    };
  }
  if (opts.integer && !Number.isInteger(num)) {
    return {
      ok: false,
      error: `${label}必须为非负整数，或留空表示不限。`,
    };
  }
  return { ok: true, value: num };
}

export function parseBudgetDraft(
  draft: BudgetDraft,
): { ok: true; config: CostBudgetConfig } | { ok: false; error: string } {
  const dailyUsd = parseOptionalLimit(draft.dailyLimitUsd, '每日费用上限 (USD)', {
    max: MAX_BUDGET_LIMIT_USD,
    integer: false,
  });
  if (!dailyUsd.ok) return dailyUsd;

  const perPageUsd = parseOptionalLimit(draft.perPageLimitUsd, '单页费用上限 (USD)', {
    max: MAX_BUDGET_LIMIT_USD,
    integer: false,
  });
  if (!perPageUsd.ok) return perPageUsd;

  const dailyTokens = parseOptionalLimit(draft.dailyLimitTokens, '每日 Token 上限', {
    max: MAX_BUDGET_LIMIT_TOKENS,
    integer: true,
  });
  if (!dailyTokens.ok) return dailyTokens;

  const perPageTokens = parseOptionalLimit(draft.perPageLimitTokens, '单页 Token 上限', {
    max: MAX_BUDGET_LIMIT_TOKENS,
    integer: true,
  });
  if (!perPageTokens.ok) return perPageTokens;

  const warnRaw = draft.warnRatio.trim();
  const warnNum = warnRaw ? Number(warnRaw) : Number.NaN;
  if (
    !Number.isFinite(warnNum) ||
    warnNum < MIN_BUDGET_WARN_RATIO ||
    warnNum > MAX_BUDGET_WARN_RATIO
  ) {
    return {
      ok: false,
      error: `预警比例必须为 ${MIN_BUDGET_WARN_RATIO} 至 ${MAX_BUDGET_WARN_RATIO} 之间的有效数字（例如 0.8 表示 80%）。`,
    };
  }

  return {
    ok: true,
    config: {
      enabled: draft.enabled,
      dailyLimitUsd: dailyUsd.value,
      perPageLimitUsd: perPageUsd.value,
      dailyLimitTokens: dailyTokens.value,
      perPageLimitTokens: perPageTokens.value,
      warnRatio: warnNum,
      hardBlockOnExceed: draft.hardBlockOnExceed,
      unpricedPolicy: draft.unpricedPolicy,
    },
  };
}

function parsePreviewUsdCap(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > MAX_BUDGET_LIMIT_USD) return null;
  return num;
}

function formatBudgetReason(reason: BudgetLimitReason): string {
  switch (reason) {
    case 'daily_usd_exceeded':
      return '每日费用上限';
    case 'per_page_usd_exceeded':
      return '单页费用上限';
    case 'daily_tokens_exceeded':
      return '每日 Token 上限';
    case 'per_page_tokens_exceeded':
      return '单页 Token 上限';
    case 'unpriced_blocked_by_usd_cap':
      return '未定价模型受 USD 上限拦截';
  }
}

export interface BudgetConfigSectionProps {
  budgetConfig: CostBudgetConfig;
  budgetStatus: BudgetStatusSnapshot | null;
  primaryProvider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  fastProvider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  enableFastModel: boolean;
  customModelPricing: Record<string, ModelPrice>;
  savingBudget: boolean;
  resettingBudget: boolean;
  budgetNotice: SettingsNotice | null;
  onSaveBudgetConfig: (next: CostBudgetConfig) => void | Promise<void>;
  onResetBudgetCounter: () => void | Promise<void>;
}

export function BudgetConfigSection({
  budgetConfig,
  budgetStatus,
  primaryProvider,
  fastProvider,
  enableFastModel,
  customModelPricing,
  savingBudget,
  resettingBudget,
  budgetNotice,
  onSaveBudgetConfig,
  onResetBudgetCounter,
}: BudgetConfigSectionProps) {
  const [draft, setDraft] = useState<BudgetDraft>(() => buildBudgetDraft(budgetConfig));
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(buildBudgetDraft(budgetConfig));
    setValidationError(null);
  }, [
    budgetConfig.enabled,
    budgetConfig.dailyLimitUsd,
    budgetConfig.perPageLimitUsd,
    budgetConfig.dailyLimitTokens,
    budgetConfig.perPageLimitTokens,
    budgetConfig.warnRatio,
    budgetConfig.hardBlockOnExceed,
    budgetConfig.unpricedPolicy,
  ]);

  const updateDraft = (patch: Partial<BudgetDraft>) => {
    setValidationError(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleSaveClick = () => {
    const parsed = parseBudgetDraft(draft);
    if (!parsed.ok) {
      setValidationError(parsed.error);
      return;
    }
    setValidationError(null);
    void onSaveBudgetConfig(parsed.config);
  };

  const primaryPricing = resolveDetailedModelPrice(primaryProvider, customModelPricing);
  const fastPricing = enableFastModel
    ? resolveDetailedModelPrice(fastProvider, customModelPricing)
    : null;
  const hasUnpricedActiveModel =
    primaryPricing.pricingStatus === 'unpriced' || fastPricing?.pricingStatus === 'unpriced';

  const previewDailyUsd = parsePreviewUsdCap(draft.dailyLimitUsd);
  const previewPerPageUsd = parsePreviewUsdCap(draft.perPageLimitUsd);
  const hasUsdCap = previewDailyUsd !== null || previewPerPageUsd !== null;
  const showHonestUnpricedNotice =
    draft.enabled && draft.hardBlockOnExceed && hasUsdCap && hasUnpricedActiveModel;

  const warnRatioPreviewNum = Number(draft.warnRatio.trim());
  const warnPercentHint =
    Number.isFinite(warnRatioPreviewNum) &&
    warnRatioPreviewNum >= MIN_BUDGET_WARN_RATIO &&
    warnRatioPreviewNum <= MAX_BUDGET_WARN_RATIO
      ? `当前 ${Math.round(warnRatioPreviewNum * 100)}%`
      : '范围 0.1–0.99';

  const activeNotice = validationError
    ? { kind: 'warn' as const, text: validationError }
    : budgetNotice;

  return (
    <section className="study-card">
      <div className="study-row study-row--between">
        <div>
          <h2 className="study-card-title">费用与 Token 预算护栏</h2>
          <p className="study-muted" style={{ margin: '4px 0 0' }}>
            在发起付费模型请求前按日与单页核算已用及在途预留额度，防止长文批量翻译意外超支。
          </p>
        </div>
        <button
          type="button"
          className="study-btn study-btn--danger"
          disabled={resettingBudget}
          onClick={() => void onResetBudgetCounter()}
        >
          {resettingBudget ? '重置中…' : '重置预算计数'}
        </button>
      </div>

      <label className="study-checkbox">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => updateDraft({ enabled: e.target.checked })}
        />
        <span>启用预算护栏</span>
      </label>

      <label className="study-checkbox">
        <input
          type="checkbox"
          checked={draft.hardBlockOnExceed}
          onChange={(e) => updateDraft({ hardBlockOnExceed: e.target.checked })}
        />
        <span>超限时硬拦截新请求（关闭则仅提醒不拦截）</span>
      </label>

      <div className="study-grid">
        <label className="study-field">
          <span className="study-label">每日费用上限 (USD)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            placeholder="留空表示不限，例如 2.0"
            value={draft.dailyLimitUsd}
            onChange={(e) => updateDraft({ dailyLimitUsd: e.target.value })}
          />
        </label>

        <label className="study-field">
          <span className="study-label">单页费用上限 (USD)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            placeholder="留空表示不限，例如 0.2"
            value={draft.perPageLimitUsd}
            onChange={(e) => updateDraft({ perPageLimitUsd: e.target.value })}
          />
        </label>

        <label className="study-field">
          <span className="study-label">每日 Token 上限</span>
          <input
            type="text"
            inputMode="numeric"
            className="study-input"
            placeholder="留空表示不限，例如 500000"
            value={draft.dailyLimitTokens}
            onChange={(e) => updateDraft({ dailyLimitTokens: e.target.value })}
          />
        </label>

        <label className="study-field">
          <span className="study-label">单页 Token 上限</span>
          <input
            type="text"
            inputMode="numeric"
            className="study-input"
            placeholder="留空表示不限，例如 50000"
            value={draft.perPageLimitTokens}
            onChange={(e) => updateDraft({ perPageLimitTokens: e.target.value })}
          />
        </label>

        <label className="study-field">
          <span className="study-label">预警比例（{warnPercentHint}）</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            placeholder="0.8"
            value={draft.warnRatio}
            onChange={(e) => updateDraft({ warnRatio: e.target.value })}
          />
        </label>

        <label className="study-field">
          <span className="study-label">未定价模型策略</span>
          <select
            className="study-select"
            value={draft.unpricedPolicy}
            onChange={(e) =>
              updateDraft({ unpricedPolicy: e.target.value as UnpricedBudgetPolicy })
            }
          >
            <option value="allow_with_token_limit">
              未定价模型仅受 Token 上限约束（允许放行）
            </option>
            <option value="block_when_usd_cap_set">
              设置 USD 上限时直接拦截未定价模型
            </option>
          </select>
        </label>
      </div>

      {showHonestUnpricedNotice && (
        <div className="study-notice study-notice--warn" role="alert">
          {draft.unpricedPolicy === 'allow_with_token_limit'
            ? '当前存在未配置单价的模型：未定价模型仅受 Token 上限硬拦截，USD 硬上限需先在上方配置自定义单价后才会生效。'
            : '当前未定价模型将被 USD 上限策略直接拦截，请先在上方配置自定义单价。'}
        </div>
      )}

      {budgetStatus && (
        <div className="study-stat-grid">
          <div className="study-stat-tile">
            <span className="study-stat-label">今日硬预算费用（{budgetStatus.dayKey}）</span>
            <strong className="study-stat-value">{formatCostUsd(budgetStatus.dailySpentUsd)}</strong>
            <span className="study-muted">
              在途预留 {formatCostUsd(budgetStatus.dailyReservedUsd)}
              {budgetStatus.config.dailyLimitUsd !== null
                ? ` / 上限 ${formatCostUsd(budgetStatus.config.dailyLimitUsd)}`
                : ' / 上限不限'}
            </span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">今日硬预算 Token</span>
            <strong className="study-stat-value">
              {formatTokenCount(budgetStatus.dailySpentTokens)} tok
            </strong>
            <span className="study-muted">
              在途预留 {formatTokenCount(budgetStatus.dailyReservedTokens)} tok
              {budgetStatus.config.dailyLimitTokens !== null
                ? ` / 上限 ${formatTokenCount(budgetStatus.config.dailyLimitTokens)} tok`
                : ' / 上限不限'}
            </span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">当前预算状态</span>
            <strong className="study-stat-value">
              {budgetStatus.exceededReasons.length > 0
                ? '已触达上限'
                : budgetStatus.warningReasons.length > 0
                  ? '接近上限预警'
                  : budgetStatus.config.enabled
                    ? '监控中'
                    : '未启用'}
            </strong>
            <span className="study-muted">
              活跃预留 {budgetStatus.activeReservationCount} 笔 · 轮次 #{budgetStatus.resetEpoch}
            </span>
          </div>
        </div>
      )}

      {budgetStatus && budgetStatus.exceededReasons.length > 0 && (
        <div className="study-notice study-notice--warn">
          已触发预算上限：{budgetStatus.exceededReasons.map(formatBudgetReason).join('、')}。
        </div>
      )}

      {budgetStatus &&
        budgetStatus.exceededReasons.length === 0 &&
        budgetStatus.warningReasons.length > 0 && (
          <div className="study-notice">
            接近预算上限预警：{budgetStatus.warningReasons.map(formatBudgetReason).join('、')}。
          </div>
        )}

      <div className="study-row study-row--between">
        <button
          type="button"
          className="study-btn study-btn--primary"
          disabled={savingBudget}
          onClick={handleSaveClick}
        >
          {savingBudget ? '保存中…' : '保存预算设置'}
        </button>
        <span className="study-muted">
          清空用量日志（清空统计记录）仅清除展示历史，不会重置硬预算计数；如需清零请点击「重置预算计数」。
        </span>
      </div>

      {activeNotice && (
        <div
          className={`study-notice ${activeNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}
        >
          {activeNotice.text}
        </div>
      )}
    </section>
  );
}
