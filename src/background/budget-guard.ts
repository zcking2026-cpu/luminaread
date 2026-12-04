import { resolveModelCapabilities } from '../llm/capabilities';
import type { CostBudgetConfig, ProviderConfig, Settings } from '../shared/types/settings';
import type { BudgetAdmissionDecision, UsageRequestKind } from '../shared/types/usage';
import {
  calculateWorstCaseUsageCostUsd,
  estimateConservativePromptTokensUpperBound,
  resolveDetailedModelPrice,
} from '../shared/utils/pricing';
import {
  getBudgetStatusSnapshot,
  getLocalDayKey,
  reconcileExpiredBudgetAttempts,
  reserveBudgetAttempt,
  resetBudgetCounter,
  settleBudgetAttempt,
} from '../storage/usage-repo';

export {
  getBudgetStatusSnapshot,
  getLocalDayKey,
  reconcileExpiredBudgetAttempts,
  resetBudgetCounter,
};

const KIND_MAX_OUTPUT_TOKENS: Readonly<Record<UsageRequestKind, number>> = {
  TEST_CONNECTION: 64,
  TRANSLATE_BATCH: 4096,
  QUICK_TRANSLATE: 2048,
  WORD_LOOKUP: 2048,
  SENTENCE_DISSECT: 3072,
  FOLLOW_UP: 2048,
  SUMMARIZE_ARTICLE: 2048,
  GENERATE_PUZZLE: 2048,
  IMITATION_FEEDBACK: 2048,
};

export function createBudgetAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `bgt_${crypto.randomUUID()}`;
  }
  return `bgt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveTaskMaxOutputTokens(
  kind: UsageRequestKind,
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  requestedMaxTokens?: number,
): number {
  const modelCap = resolveModelCapabilities(provider).maxOutputTokens;
  const kindCap = KIND_MAX_OUTPUT_TOKENS[kind] ?? 2048;
  const baseCap = Math.min(modelCap, kindCap);
  if (
    typeof requestedMaxTokens === 'number' &&
    Number.isFinite(requestedMaxTokens) &&
    requestedMaxTokens > 0
  ) {
    return Math.max(1, Math.min(baseCap, Math.floor(requestedMaxTokens)));
  }
  return baseCap;
}

export interface AdmitBillableSendParams {
  config: CostBudgetConfig;
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
  customPricing: Settings['customModelPricing'];
  kind: UsageRequestKind;
  pageUrl: string;
  messages: Array<{ content: string }>;
  requestedMaxTokens?: number;
  attemptId?: string;
  now?: number;
  ttlMs?: number;
}

export async function admitBillableSend(
  params: AdmitBillableSendParams,
): Promise<BudgetAdmissionDecision> {
  const attemptId = params.attemptId ?? createBudgetAttemptId();
  const promptUpper = estimateConservativePromptTokensUpperBound(params.messages);
  const maxOutput = resolveTaskMaxOutputTokens(
    params.kind,
    params.provider,
    params.requestedMaxTokens,
  );
  const reservedTokens = promptUpper + maxOutput;
  const price = resolveDetailedModelPrice(params.provider, params.customPricing);
  const reservedUsd =
    price.pricingStatus === 'priced'
      ? calculateWorstCaseUsageCostUsd(promptUpper, maxOutput, price)
      : 0;

  return reserveBudgetAttempt({
    attemptId,
    config: params.config,
    kind: params.kind,
    pageUrl: params.pageUrl,
    reservedTokens,
    reservedUsd,
    pricingStatus: price.pricingStatus,
    now: params.now,
    ttlMs: params.ttlMs,
  });
}

export async function settleBillableSend(params: {
  attemptId: string;
  actualTokens: number;
  actualCostUsd: number;
  unknownOutcome?: boolean;
}): Promise<void> {
  await settleBudgetAttempt({
    attemptId: params.attemptId,
    actualTokens: params.actualTokens,
    actualCostUsd: params.actualCostUsd,
    unknownOutcome: params.unknownOutcome,
  });
}
