import type { TokenUsageBreakdown } from '../types/llm';
import type {
  ModelPrice,
  PageUsagePricingStatus,
  PricingStatus,
  ResolvedModelPrice,
} from '../types/pricing';
import type { ProviderConfig } from '../types/settings';
import { isLocalOrPrivateHostname } from '../validation/url-security';
import { makeProviderFingerprint } from './url';

export type { ModelPrice, PageUsagePricingStatus, PricingStatus, ResolvedModelPrice };

export const BUILTIN_MODEL_PRICING: Readonly<Record<string, ModelPrice>> = {
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.075 },
  'gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 1.25 },
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.1 },
  'gpt-4.1-nano': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.025 },
  'gpt-4.1': { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.5 },
  'gpt-5': {
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
    cachedInputPerMillionUsd: 0.125,
    reasoningPerMillionUsd: 10.0,
  },
  'gpt-5-mini': {
    inputPerMillionUsd: 0.25,
    outputPerMillionUsd: 2.0,
    cachedInputPerMillionUsd: 0.025,
    reasoningPerMillionUsd: 2.0,
  },
  'gpt-5-nano': {
    inputPerMillionUsd: 0.05,
    outputPerMillionUsd: 0.4,
    cachedInputPerMillionUsd: 0.005,
    reasoningPerMillionUsd: 0.4,
  },
  o1: {
    inputPerMillionUsd: 15.0,
    outputPerMillionUsd: 60.0,
    cachedInputPerMillionUsd: 7.5,
    reasoningPerMillionUsd: 60.0,
  },
  o3: {
    inputPerMillionUsd: 2.0,
    outputPerMillionUsd: 8.0,
    cachedInputPerMillionUsd: 0.5,
    reasoningPerMillionUsd: 8.0,
  },
  'o3-mini': {
    inputPerMillionUsd: 1.1,
    outputPerMillionUsd: 4.4,
    cachedInputPerMillionUsd: 0.55,
    reasoningPerMillionUsd: 4.4,
  },
  'o4-mini': {
    inputPerMillionUsd: 1.1,
    outputPerMillionUsd: 4.4,
    cachedInputPerMillionUsd: 0.275,
    reasoningPerMillionUsd: 4.4,
  },
  'deepseek-chat': { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.07 },
  'deepseek-v3': { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.07 },
  'deepseek-reasoner': {
    inputPerMillionUsd: 0.55,
    outputPerMillionUsd: 2.19,
    cachedInputPerMillionUsd: 0.14,
    reasoningPerMillionUsd: 2.19,
  },
  'deepseek-r1': {
    inputPerMillionUsd: 0.55,
    outputPerMillionUsd: 2.19,
    cachedInputPerMillionUsd: 0.14,
    reasoningPerMillionUsd: 2.19,
  },
  'gemini-2.5-flash': {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cachedInputPerMillionUsd: 0.0375,
    reasoningPerMillionUsd: 0.6,
  },
  'gemini-2.5-flash-lite': {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    cachedInputPerMillionUsd: 0.025,
    reasoningPerMillionUsd: 0.4,
  },
  'gemini-2.5-pro': {
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
    cachedInputPerMillionUsd: 0.3125,
    reasoningPerMillionUsd: 10.0,
  },
  'claude-3-5-sonnet': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
    cacheCreationPerMillionUsd: 3.75,
  },
  'claude-3.5-sonnet': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
    cacheCreationPerMillionUsd: 3.75,
  },
  'claude-3-7-sonnet': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
    cacheCreationPerMillionUsd: 3.75,
    reasoningPerMillionUsd: 15.0,
  },
  'claude-3.7-sonnet': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
    cacheCreationPerMillionUsd: 3.75,
    reasoningPerMillionUsd: 15.0,
  },
  'claude-sonnet-4': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
    cacheCreationPerMillionUsd: 3.75,
    reasoningPerMillionUsd: 15.0,
  },
  'claude-opus-4': {
    inputPerMillionUsd: 15.0,
    outputPerMillionUsd: 75.0,
    cachedInputPerMillionUsd: 1.5,
    cacheCreationPerMillionUsd: 18.75,
    reasoningPerMillionUsd: 75.0,
  },
  'claude-opus-4-1': {
    inputPerMillionUsd: 15.0,
    outputPerMillionUsd: 75.0,
    cachedInputPerMillionUsd: 1.5,
    cacheCreationPerMillionUsd: 18.75,
    reasoningPerMillionUsd: 75.0,
  },
  'claude-3-5-haiku': {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.08,
    cacheCreationPerMillionUsd: 1.0,
  },
  'claude-3.5-haiku': {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.08,
    cacheCreationPerMillionUsd: 1.0,
  },
  'claude-haiku-4': {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.08,
    cacheCreationPerMillionUsd: 1.0,
  },
  'moonshot-v1-8k': { inputPerMillionUsd: 1.65, outputPerMillionUsd: 1.65 },
  'qwen2.5-72b-instruct': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.2 },
};

const BUILTIN_PRICING_KEYS_BY_LENGTH = Object.keys(BUILTIN_MODEL_PRICING).sort(
  (a, b) => b.length - a.length,
);

const CJK_CHAR_REGEX = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const UTF8_ENCODER = new TextEncoder();

export function isLocalOrLanBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return isLocalOrPrivateHostname(url.hostname);
  } catch {
    return false;
  }
}

function isOptionalNonNegativeNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

export function isValidModelPrice(price: unknown): price is ModelPrice {
  if (typeof price !== 'object' || price === null) return false;
  const candidate = price as Partial<ModelPrice>;
  return (
    typeof candidate.inputPerMillionUsd === 'number' &&
    Number.isFinite(candidate.inputPerMillionUsd) &&
    candidate.inputPerMillionUsd >= 0 &&
    typeof candidate.outputPerMillionUsd === 'number' &&
    Number.isFinite(candidate.outputPerMillionUsd) &&
    candidate.outputPerMillionUsd >= 0 &&
    isOptionalNonNegativeNumber(candidate.cachedInputPerMillionUsd) &&
    isOptionalNonNegativeNumber(candidate.cacheCreationPerMillionUsd) &&
    isOptionalNonNegativeNumber(candidate.reasoningPerMillionUsd)
  );
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_REGEX);
  const cjk = cjkMatches ? cjkMatches.length : 0;
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.1 + other / 4);
}

export function estimateMessagesTokens(messages: Array<{ content: string }>): number {
  if (messages.length === 0) return 0;
  return messages.reduce((sum, m) => sum + estimateTextTokens(m.content) + 4, 0) + 3;
}

export function estimateConservativePromptTokensUpperBound(
  messages: Array<{ content: string }>,
): number {
  if (messages.length === 0) return 0;
  let total = 16;
  for (const m of messages) {
    const bytes = UTF8_ENCODER.encode(m.content ?? '').byteLength;
    total += Math.ceil(bytes * 0.75) + 12;
  }
  return Math.max(total, estimateMessagesTokens(messages));
}

export function estimateSavedParagraphTokens(sourceText: string, translation: string): number {
  return estimateTextTokens(sourceText) + estimateTextTokens(translation) + 12;
}

function matchBuiltinModelPrice(model: string): ModelPrice | null {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return null;

  const slashIdx = normalized.lastIndexOf('/');
  const suffix = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;

  if (BUILTIN_MODEL_PRICING[normalized]) {
    return BUILTIN_MODEL_PRICING[normalized];
  }
  if (BUILTIN_MODEL_PRICING[suffix]) {
    return BUILTIN_MODEL_PRICING[suffix];
  }

  for (const key of BUILTIN_PRICING_KEYS_BY_LENGTH) {
    for (const candidate of [normalized, suffix]) {
      if (candidate.startsWith(key)) {
        const nextChar = candidate[key.length];
        if (nextChar === undefined || nextChar === '-' || nextChar === ':' || nextChar === '@') {
          return BUILTIN_MODEL_PRICING[key];
        }
      }
    }
  }

  return null;
}

function toBaseResolvedPrice(price: ModelPrice, pricingStatus: PricingStatus): ResolvedModelPrice {
  return {
    inputPerMillionUsd: price.inputPerMillionUsd,
    outputPerMillionUsd: price.outputPerMillionUsd,
    pricingStatus,
  };
}

function toDetailedResolvedPrice(
  price: ModelPrice,
  pricingStatus: PricingStatus,
): ResolvedModelPrice {
  return {
    inputPerMillionUsd: price.inputPerMillionUsd,
    outputPerMillionUsd: price.outputPerMillionUsd,
    ...(price.cachedInputPerMillionUsd !== undefined
      ? { cachedInputPerMillionUsd: price.cachedInputPerMillionUsd }
      : {}),
    ...(price.cacheCreationPerMillionUsd !== undefined
      ? { cacheCreationPerMillionUsd: price.cacheCreationPerMillionUsd }
      : {}),
    ...(price.reasoningPerMillionUsd !== undefined
      ? { reasoningPerMillionUsd: price.reasoningPerMillionUsd }
      : {}),
    pricingStatus,
  };
}

export function resolveDetailedModelPrice(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  customPricing?: Record<string, ModelPrice>,
): ResolvedModelPrice {
  if (customPricing) {
    const fingerprint = makeProviderFingerprint(provider);
    if (Object.prototype.hasOwnProperty.call(customPricing, fingerprint)) {
      const fpPrice = customPricing[fingerprint];
      if (isValidModelPrice(fpPrice)) {
        return toDetailedResolvedPrice(fpPrice, 'priced');
      }
    } else {
      const legacyKey = provider.model.trim();
      if (legacyKey && Object.prototype.hasOwnProperty.call(customPricing, legacyKey)) {
        const legacyPrice = customPricing[legacyKey];
        if (isValidModelPrice(legacyPrice)) {
          return toDetailedResolvedPrice(legacyPrice, 'priced');
        }
      }
    }
  }

  if (isLocalOrLanBaseUrl(provider.baseUrl)) {
    return {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      pricingStatus: 'local-free',
    };
  }

  const builtin = matchBuiltinModelPrice(provider.model);
  if (builtin) {
    return toDetailedResolvedPrice(builtin, 'priced');
  }

  return {
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    pricingStatus: 'unpriced',
  };
}

export function resolveModelPrice(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  customPricing?: Record<string, ModelPrice>,
): ResolvedModelPrice {
  const detailed = resolveDetailedModelPrice(provider, customPricing);
  return toBaseResolvedPrice(detailed, detailed.pricingStatus);
}

function clampNonNegative(value: number | undefined, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, max);
}

export function calculateUsageCostUsd(
  promptTokens: number,
  completionTokens: number,
  price: ModelPrice,
  breakdown?: TokenUsageBreakdown,
): number {
  const safePrompt = Number.isFinite(promptTokens) ? Math.max(0, promptTokens) : 0;
  const safeCompletion = Number.isFinite(completionTokens) ? Math.max(0, completionTokens) : 0;

  if (!breakdown) {
    return (
      (safePrompt * price.inputPerMillionUsd + safeCompletion * price.outputPerMillionUsd) /
      1_000_000
    );
  }

  const cachedInput = clampNonNegative(breakdown.cachedInputTokens, safePrompt);
  const cacheCreation = clampNonNegative(
    breakdown.cacheCreationInputTokens,
    Math.max(0, safePrompt - cachedInput),
  );
  const uncachedInput = Math.max(0, safePrompt - cachedInput - cacheCreation);

  const reasoning = clampNonNegative(breakdown.reasoningTokens, safeCompletion);
  const regularOutput = Math.max(0, safeCompletion - reasoning);

  const cachedRate = price.cachedInputPerMillionUsd ?? price.inputPerMillionUsd;
  const cacheCreationRate = price.cacheCreationPerMillionUsd ?? price.inputPerMillionUsd;
  const reasoningRate = price.reasoningPerMillionUsd ?? price.outputPerMillionUsd;

  return (
    (uncachedInput * price.inputPerMillionUsd +
      cachedInput * cachedRate +
      cacheCreation * cacheCreationRate +
      regularOutput * price.outputPerMillionUsd +
      reasoning * reasoningRate) /
    1_000_000
  );
}

export function calculateWorstCaseUsageCostUsd(
  promptTokens: number,
  maxOutputTokens: number,
  price: ModelPrice,
): number {
  const safePrompt = Number.isFinite(promptTokens) ? Math.max(0, promptTokens) : 0;
  const safeOutput = Number.isFinite(maxOutputTokens) ? Math.max(0, maxOutputTokens) : 0;
  const worstInputRate = Math.max(
    price.inputPerMillionUsd,
    price.cacheCreationPerMillionUsd ?? 0,
  );
  const worstOutputRate = Math.max(
    price.outputPerMillionUsd,
    price.reasoningPerMillionUsd ?? 0,
  );
  return (safePrompt * worstInputRate + safeOutput * worstOutputRate) / 1_000_000;
}

export function formatTokenCount(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? n : 0;
  if (safe < 1000) {
    return String(Math.round(safe));
  }
  if (safe < 1_000_000) {
    return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 0.1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatPricingCostLabel(
  usd: number,
  pricingStatus: PageUsagePricingStatus,
): string {
  switch (pricingStatus) {
    case 'local-free':
      return '本地 $0';
    case 'unpriced':
      return '未配置单价';
    case 'mixed':
      return `${formatCostUsd(usd)}+（含未定价）`;
    case 'priced':
      return formatCostUsd(usd);
    case 'none':
    default:
      return '$0';
  }
}
