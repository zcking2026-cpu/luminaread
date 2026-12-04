import type { TokenUsage, TokenUsageBreakdown } from '../shared/types/llm';
import type { ProviderConfig, Settings } from '../shared/types/settings';
import type { UsageLogEntry, UsageRequestKind } from '../shared/types/usage';
import {
  calculateUsageCostUsd,
  estimateSavedParagraphTokens,
  resolveDetailedModelPrice,
} from '../shared/utils/pricing';
import { makeProviderFingerprint, normalizePageUrl } from '../shared/utils/url';
import {
  recordUsageAndSettleBudgetAttempt,
  recordUsageEvent,
} from '../storage/usage-repo';

export const ZERO_API_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  source: 'api',
};

function makeFallbackEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `usage_${crypto.randomUUID()}`;
  }
  return `usage_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isTestEnvironment(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.env?.NODE_ENV === 'test' || Boolean(process.env?.VITEST))
  );
}

/**
 * Estimates total tokens saved by persistent IndexedDB cache hits in a batch.
 */
export function computeSavedEstimatedTokens(
  texts: string[],
  cachedMap: Record<number, string>,
): number {
  let saved = 0;
  for (let i = 0; i < texts.length; i++) {
    const translated = cachedMap[i];
    if (translated) {
      saved += estimateSavedParagraphTokens(texts[i] ?? '', translated);
    }
  }
  return saved;
}

/**
 * Resolves model pricing, builds a UsageLogEntry, and awaits durable IndexedDB persistence.
 * Never throws: returns `{ entry, persisted: false }` on storage failure.
 */
export async function persistUsage(params: {
  pageUrl: string;
  pageTitle: string;
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
  customPricing: Settings['customModelPricing'];
  kind: UsageRequestKind;
  usage: TokenUsage;
  usageBreakdown?: TokenUsageBreakdown;
  cacheHitCount?: number;
  savedEstimatedTokens?: number;
  partialOrFailed?: boolean;
  unknownOutcome?: boolean;
  attemptId?: string;
  budgetAttemptId?: string;
  parentOperationId?: string;
  taskId?: string;
  isRetry?: boolean;
  retryAttempt?: number;
}): Promise<{ entry: UsageLogEntry; persisted: boolean }> {
  const effectiveAttemptId = params.budgetAttemptId ?? params.attemptId;
  const resolvedUnknownOutcome = params.unknownOutcome ?? params.usage.unknownOutcome;
  const price = resolveDetailedModelPrice(params.provider, params.customPricing);
  const promptTokens = Number.isFinite(params.usage.promptTokens)
    ? Math.max(0, params.usage.promptTokens)
    : 0;
  const completionTokens = Number.isFinite(params.usage.completionTokens)
    ? Math.max(0, params.usage.completionTokens)
    : 0;
  const totalTokens = Number.isFinite(params.usage.totalTokens)
    ? Math.max(0, params.usage.totalTokens)
    : promptTokens + completionTokens;
  const estimatedCostUsd = calculateUsageCostUsd(
    promptTokens,
    completionTokens,
    price,
    params.usageBreakdown,
  );

  const builtEntry: UsageLogEntry = {
    id: makeFallbackEntryId(),
    pageUrl: params.pageUrl ? normalizePageUrl(params.pageUrl) : '',
    pageTitle: params.pageTitle ?? '',
    model: params.provider.model.trim(),
    kind: params.kind,
    promptTokens,
    completionTokens,
    totalTokens,
    usageSource: params.usage.source,
    ...(params.usageBreakdown ? { usageBreakdown: params.usageBreakdown } : {}),
    estimatedCostUsd,
    pricingStatus: price.pricingStatus,
    cacheHitCount: Number.isFinite(params.cacheHitCount)
      ? Math.max(0, params.cacheHitCount ?? 0)
      : 0,
    savedEstimatedTokens: Number.isFinite(params.savedEstimatedTokens)
      ? Math.max(0, params.savedEstimatedTokens ?? 0)
      : 0,
    ...(params.partialOrFailed ? { partialOrFailed: true } : {}),
    ...(resolvedUnknownOutcome !== undefined ? { unknownOutcome: resolvedUnknownOutcome } : {}),
    providerFingerprint: makeProviderFingerprint(params.provider),
    ...(params.isRetry !== undefined ? { isRetry: params.isRetry } : {}),
    ...(params.retryAttempt !== undefined ? { retryAttempt: params.retryAttempt } : {}),
    ...(effectiveAttemptId !== undefined ? { attemptId: effectiveAttemptId } : {}),
    ...(params.parentOperationId !== undefined
      ? { parentOperationId: params.parentOperationId }
      : {}),
    ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
    createdAt: Date.now(),
  };

  try {
    if (effectiveAttemptId) {
      const saved = await recordUsageAndSettleBudgetAttempt({
        ...builtEntry,
        budgetAttemptId: effectiveAttemptId,
      });
      return { entry: saved.entry, persisted: true };
    }
    const saved = await recordUsageEvent(builtEntry);
    return { entry: saved, persisted: true };
  } catch (err) {
    if (!isTestEnvironment()) {
      console.warn('[LuminaRead] Failed to persist usage event:', err);
    }
    return { entry: builtEntry, persisted: false };
  }
}
