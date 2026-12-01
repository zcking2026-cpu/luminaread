import type { ProviderConfig } from '../types/settings';
import { makeProviderFingerprint } from './url';

export type PricingStatus = 'priced' | 'local-free' | 'unpriced';
export type PageUsagePricingStatus = PricingStatus | 'mixed' | 'none';

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface ResolvedModelPrice extends ModelPrice {
  pricingStatus: PricingStatus;
}

export const BUILTIN_MODEL_PRICING: Readonly<Record<string, ModelPrice>> = {
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  'gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
  'gpt-4.1-nano': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
  'gpt-4.1': { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 },
  'deepseek-chat': { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  'deepseek-v3': { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  'deepseek-reasoner': { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 },
  'deepseek-r1': { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 },
  'gemini-2.5-flash': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },
  'claude-3-5-sonnet': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  'claude-sonnet-4': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  'claude-3-5-haiku': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 },
  'claude-haiku-4': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 },
  'moonshot-v1-8k': { inputPerMillionUsd: 1.65, outputPerMillionUsd: 1.65 },
  'qwen2.5-72b-instruct': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.2 },
};

const BUILTIN_PRICING_KEYS_BY_LENGTH = Object.keys(BUILTIN_MODEL_PRICING).sort(
  (a, b) => b.length - a.length,
);

const STRICT_DECIMAL_OCTET_REGEX = /^(?:0|[1-9]\d{0,2})$/;
const CJK_CHAR_REGEX = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

function parseStrictIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!STRICT_DECIMAL_OCTET_REGEX.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function isLocalOrLanBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (hostname === 'localhost' || hostname === '::1') {
      return true;
    }
    const octets = parseStrictIpv4Octets(hostname);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  } catch {
    return false;
  }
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
    candidate.outputPerMillionUsd >= 0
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

export function resolveModelPrice(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  customPricing?: Record<string, ModelPrice>,
): ResolvedModelPrice {
  if (customPricing) {
    const fingerprint = makeProviderFingerprint(provider);
    if (Object.prototype.hasOwnProperty.call(customPricing, fingerprint)) {
      const fpPrice = customPricing[fingerprint];
      if (isValidModelPrice(fpPrice)) {
        return {
          inputPerMillionUsd: fpPrice.inputPerMillionUsd,
          outputPerMillionUsd: fpPrice.outputPerMillionUsd,
          pricingStatus: 'priced',
        };
      }
    } else {
      const legacyKey = provider.model.trim();
      if (legacyKey && Object.prototype.hasOwnProperty.call(customPricing, legacyKey)) {
        const legacyPrice = customPricing[legacyKey];
        if (isValidModelPrice(legacyPrice)) {
          return {
            inputPerMillionUsd: legacyPrice.inputPerMillionUsd,
            outputPerMillionUsd: legacyPrice.outputPerMillionUsd,
            pricingStatus: 'priced',
          };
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
    return {
      inputPerMillionUsd: builtin.inputPerMillionUsd,
      outputPerMillionUsd: builtin.outputPerMillionUsd,
      pricingStatus: 'priced',
    };
  }

  return {
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    pricingStatus: 'unpriced',
  };
}

export function calculateUsageCostUsd(
  promptTokens: number,
  completionTokens: number,
  price: ModelPrice,
): number {
  const safePrompt = Number.isFinite(promptTokens) ? Math.max(0, promptTokens) : 0;
  const safeCompletion = Number.isFinite(completionTokens) ? Math.max(0, completionTokens) : 0;
  return (
    (safePrompt * price.inputPerMillionUsd + safeCompletion * price.outputPerMillionUsd) / 1_000_000
  );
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
