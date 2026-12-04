import type { PublicProviderConfig } from '../../../shared/types/settings';
import { resolveModelPrice, type ModelPrice } from '../../../shared/utils/pricing';
import { makeProviderFingerprint } from '../../../shared/utils/url';

export interface PriceDraft {
  input: string;
  output: string;
}

export function buildPriceDraft(
  provider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>,
  customPricing: Record<string, ModelPrice>,
): PriceDraft {
  const fp = makeProviderFingerprint(provider);
  const override = customPricing[fp];
  if (override) {
    return {
      input: String(override.inputPerMillionUsd),
      output: String(override.outputPerMillionUsd),
    };
  }
  return { input: '', output: '' };
}

export function parsePriceDraft(
  draft: PriceDraft,
  label: string,
): { ok: true; price: ModelPrice | null } | { ok: false; error: string } {
  const inRaw = draft.input.trim();
  const outRaw = draft.output.trim();
  if (!inRaw && !outRaw) {
    return { ok: true, price: null };
  }
  if (!inRaw || !outRaw) {
    return {
      ok: false,
      error: `${label}：请同时填写输入与输出单价，或同时留空以恢复默认单价。`,
    };
  }
  const inNum = Number(inRaw);
  const outNum = Number(outRaw);
  if (!Number.isFinite(inNum) || inNum < 0 || !Number.isFinite(outNum) || outNum < 0) {
    return {
      ok: false,
      error: `${label}：单价必须为非负有效数字（USD / 1M tok）。`,
    };
  }
  return {
    ok: true,
    price: { inputPerMillionUsd: inNum, outputPerMillionUsd: outNum },
  };
}

export interface ProviderPricingEditorProps {
  title: string;
  provider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  customPricing: Record<string, ModelPrice>;
  draft: PriceDraft;
  onChange: (next: PriceDraft) => void;
}

export function ProviderPricingEditor({
  title,
  provider,
  customPricing,
  draft,
  onChange,
}: ProviderPricingEditorProps) {
  const baseline = resolveModelPrice(provider);
  const resolved = resolveModelPrice(provider, customPricing);

  const inputPlaceholder =
    baseline.pricingStatus === 'unpriced'
      ? '未预设，留空不计费'
      : `默认 ${baseline.inputPerMillionUsd}`;
  const outputPlaceholder =
    baseline.pricingStatus === 'unpriced'
      ? '未预设，留空不计费'
      : `默认 ${baseline.outputPerMillionUsd}`;

  let resolvedHint: string;
  if (resolved.pricingStatus === 'local-free') {
    resolvedHint = '当前计费：本地免费（默认 $0 / 1M tok，留空即可）';
  } else if (resolved.pricingStatus === 'priced') {
    resolvedHint = `当前计费：输入 $${resolved.inputPerMillionUsd} / 输出 $${resolved.outputPerMillionUsd}（USD / 1M tok）`;
  } else {
    resolvedHint = '当前计费：未配置内置单价（统计将标记为「未配置单价」）';
  }

  return (
    <div className="study-pricing-box">
      <div className="study-row study-row--between">
        <span className="study-label">{title}</span>
        <span className="study-muted">{resolvedHint}</span>
      </div>
      <div className="study-grid">
        <label className="study-field">
          <span className="study-label">输入单价 (USD / 1M tok)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            value={draft.input}
            placeholder={inputPlaceholder}
            onChange={(e) => onChange({ ...draft, input: e.target.value })}
          />
        </label>
        <label className="study-field">
          <span className="study-label">输出单价 (USD / 1M tok)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            value={draft.output}
            placeholder={outputPlaceholder}
            onChange={(e) => onChange({ ...draft, output: e.target.value })}
          />
        </label>
      </div>
    </div>
  );
}

export interface PricingSettingsSectionProps {
  primaryProvider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  fastProvider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  enableFastModel: boolean;
  customModelPricing: Record<string, ModelPrice>;
  primaryPriceDraft: PriceDraft;
  fastPriceDraft: PriceDraft;
  onPrimaryPriceDraftChange: (next: PriceDraft) => void;
  onFastPriceDraftChange: (next: PriceDraft) => void;
}

export function PricingSettingsSection({
  primaryProvider,
  fastProvider,
  enableFastModel,
  customModelPricing,
  primaryPriceDraft,
  fastPriceDraft,
  onPrimaryPriceDraftChange,
  onFastPriceDraftChange,
}: PricingSettingsSectionProps) {
  return (
    <section className="study-card">
      <div>
        <h2 className="study-card-title">模型自定义单价（按接口与模型指纹独立保存）</h2>
        <p className="study-muted" style={{ margin: '4px 0 0' }}>
          不同接口与模型名称组合按指纹隔离存储单价，留空即可恢复默认单价或不计费。
        </p>
      </div>

      <ProviderPricingEditor
        title="主模型自定义单价（按接口与模型指纹独立保存，留空恢复默认）"
        provider={primaryProvider}
        customPricing={customModelPricing}
        draft={primaryPriceDraft}
        onChange={onPrimaryPriceDraftChange}
      />

      {enableFastModel && (
        <ProviderPricingEditor
          title="快模型自定义单价（与主模型按指纹隔离，互不干扰）"
          provider={fastProvider}
          customPricing={customModelPricing}
          draft={fastPriceDraft}
          onChange={onFastPriceDraftChange}
        />
      )}
    </section>
  );
}
