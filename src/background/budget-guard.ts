import { resolveModelCapabilities } from '../llm/capabilities';
import { LlmError } from '../llm/types';
import { AppError } from '../shared/errors';
import type { LlmAttemptLifecycle, LlmMessage } from '../shared/types/llm';
import type { ModelPrice } from '../shared/types/pricing';
import {
  DEFAULT_COST_BUDGET_CONFIG,
  type CostBudgetConfig,
  type ProviderConfig,
  type Settings,
} from '../shared/types/settings';
import { validateLlmBaseUrl } from '../shared/validation/url-security';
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

function toAbortedLlmError(reason: unknown): LlmError {
  if (reason instanceof LlmError) {
    return reason;
  }
  return new LlmError('ABORTED', '请求已取消。', undefined, undefined, { cause: reason });
}

export async function assertProviderOriginPermitted(baseUrl: string): Promise<void> {
  const urlCheck = validateLlmBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    throw new LlmError('INVALID_URL', urlCheck.error);
  }
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
    return;
  }
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: [urlCheck.originPattern] });
  } catch {
    granted = false;
  }
  if (!granted) {
    throw new LlmError(
      'PERMISSION_DENIED',
      '尚未授予该模型 API 域名的网络访问权限，请在设置页点击授权后重试。',
    );
  }
}

export interface CreateAttemptLifecycleOptions {
  initialAttemptId: string;
  parentOperationId: string;
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
  messages: Array<LlmMessage | { content: string }>;
  maxOutputTokens?: number;
  kind: UsageRequestKind;
  pageUrl: string;
  customModelPricing?: Record<string, ModelPrice>;
  budgetConfig?: CostBudgetConfig;
  signal?: AbortSignal;
  checkPreRetry?: () => Promise<void> | void;
}

export function createAttemptLifecycle(
  options: CreateAttemptLifecycleOptions,
): LlmAttemptLifecycle {
  let activeAttemptId = options.initialAttemptId;

  return {
    getActiveAttemptId(): string {
      return activeAttemptId;
    },

    async beforeRetrySend(info: {
      priorAttemptId: string;
      reason: string;
      retryIndex: number;
    }): Promise<{ nextAttemptId: string }> {
      const attemptToSettle = info.priorAttemptId || activeAttemptId;
      if (attemptToSettle) {
        await settleBillableSend({
          attemptId: attemptToSettle,
          actualTokens: 0,
          actualCostUsd: 0,
          unknownOutcome: false,
        });
      }

      if (options.signal?.aborted) {
        throw toAbortedLlmError(options.signal.reason);
      }

      if (options.checkPreRetry) {
        await options.checkPreRetry();
      }

      if (options.signal?.aborted) {
        throw toAbortedLlmError(options.signal.reason);
      }

      const nextAttemptId = createBudgetAttemptId();
      const decision = await admitBillableSend({
        config: options.budgetConfig ?? DEFAULT_COST_BUDGET_CONFIG,
        provider: options.provider,
        customPricing: options.customModelPricing ?? {},
        kind: options.kind,
        pageUrl: options.pageUrl,
        messages: options.messages,
        requestedMaxTokens: options.maxOutputTokens,
        attemptId: nextAttemptId,
      });

      if (options.signal?.aborted) {
        if (decision.allowed) {
          await settleBillableSend({
            attemptId: nextAttemptId,
            actualTokens: 0,
            actualCostUsd: 0,
            unknownOutcome: false,
          }).catch(() => {});
        }
        throw toAbortedLlmError(options.signal.reason);
      }

      if (!decision.allowed) {
        throw new AppError('BUDGET_EXCEEDED', decision.error);
      }

      activeAttemptId = nextAttemptId;
      return { nextAttemptId };
    },
  };
}
