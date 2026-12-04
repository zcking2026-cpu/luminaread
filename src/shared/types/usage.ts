import type { TokenUsageBreakdown } from './llm';
import type { PageUsagePricingStatus, PricingStatus } from './pricing';
import type { CostBudgetConfig } from './settings';

export type UsageRequestKind =
  | 'TRANSLATE_BATCH'
  | 'QUICK_TRANSLATE'
  | 'WORD_LOOKUP'
  | 'SENTENCE_DISSECT'
  | 'FOLLOW_UP'
  | 'SUMMARIZE_ARTICLE'
  | 'GENERATE_PUZZLE'
  | 'IMITATION_FEEDBACK'
  | 'TEST_CONNECTION';

export interface UsageKindTotals {
  requestCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  failedRequestCount: number;
  retryRequestCount: number;
}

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
  usageBreakdown?: TokenUsageBreakdown;
  estimatedCostUsd: number;
  pricingStatus: PricingStatus;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  partialOrFailed?: boolean;
  unknownOutcome?: boolean;
  providerFingerprint?: string;
  isRetry?: boolean;
  retryAttempt?: number;
  attemptId?: string;
  parentOperationId?: string;
  taskId?: string;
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
  failedRequestCount?: number;
  failedEstimatedCostUsd?: number;
  retryRequestCount?: number;
  retryEstimatedCostUsd?: number;
  byKindTotals?: Partial<Record<UsageRequestKind, UsageKindTotals>>;
  lastModel: string;
  lastUpdatedAt: number;
}

export interface GlobalUsageSummary {
  totals: PageUsageSummary;
  pages: PageUsageSummary[];
}

export type BudgetLimitReason =
  | 'daily_usd_exceeded'
  | 'per_page_usd_exceeded'
  | 'daily_tokens_exceeded'
  | 'per_page_tokens_exceeded'
  | 'unpriced_blocked_by_usd_cap';

export interface BudgetStatusSnapshot {
  config: CostBudgetConfig;
  dayKey: string;
  resetEpoch: number;
  dailySpentUsd: number;
  dailySpentTokens: number;
  dailyReservedUsd: number;
  dailyReservedTokens: number;
  pageUrl: string;
  pageSpentUsd: number;
  pageSpentTokens: number;
  pageReservedUsd: number;
  pageReservedTokens: number;
  activeReservationCount: number;
  warningReasons: BudgetLimitReason[];
  exceededReasons: BudgetLimitReason[];
  unpricedUsdCapNotice: boolean;
}

export type BudgetAdmissionDecision =
  | {
      allowed: true;
      attemptId: string;
      dayKey: string;
      resetEpoch: number;
      reservedTokens: number;
      reservedUsd: number;
      warnings: BudgetLimitReason[];
      unpricedUsdCapNotice: boolean;
    }
  | {
      allowed: false;
      code: 'BUDGET_EXCEEDED';
      reason: BudgetLimitReason;
      error: string;
      snapshot: BudgetStatusSnapshot;
    };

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
    failedRequestCount: 0,
    failedEstimatedCostUsd: 0,
    retryRequestCount: 0,
    retryEstimatedCostUsd: 0,
    byKindTotals: {},
    lastModel: '',
    lastUpdatedAt: 0,
  };
}
