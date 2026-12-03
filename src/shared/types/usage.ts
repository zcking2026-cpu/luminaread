import type { PageUsagePricingStatus, PricingStatus } from './pricing';

export type UsageRequestKind =
  | 'TRANSLATE_BATCH'
  | 'QUICK_TRANSLATE'
  | 'WORD_LOOKUP'
  | 'SENTENCE_DISSECT'
  | 'FOLLOW_UP'
  | 'GENERATE_PUZZLE'
  | 'IMITATION_FEEDBACK'
  | 'TEST_CONNECTION';

export interface UsageLogEntry {
  id: string;
  pageUrl: string;
  pageTitle: string;
  model: string;
  kind: UsageRequestKind;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageSource: 'api' | 'estimated';
  estimatedCostUsd: number;
  pricingStatus: PricingStatus;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  partialOrFailed?: boolean;
  unknownOutcome?: boolean;
  createdAt: number;
}

export interface PageUsageSummary {
  pageUrl: string;
  pageTitle: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  pricingStatus: PageUsagePricingStatus;
  requestCount: number;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  usageSource: 'api' | 'estimated' | 'mixed' | 'none';
  unknownOutcomeCount: number;
  lastModel: string;
  lastUpdatedAt: number;
}

export interface GlobalUsageSummary {
  totals: PageUsageSummary;
  pages: PageUsageSummary[];
}

export function createEmptyPageUsageSummary(pageUrl = ''): PageUsageSummary {
  return {
    pageUrl,
    pageTitle: '',
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    pricingStatus: 'none',
    requestCount: 0,
    cacheHitCount: 0,
    savedEstimatedTokens: 0,
    usageSource: 'none',
    unknownOutcomeCount: 0,
    lastModel: '',
    lastUpdatedAt: 0,
  };
}
