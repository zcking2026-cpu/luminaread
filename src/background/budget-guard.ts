import { resolveModelCapabilities } from '../llm/capabilities';
import { LlmError } from '../llm/types';
import { AppError } from '../shared/errors';
import type { LlmAttemptLifecycle, LlmAttemptMeta, LlmMessage, TokenUsage } from '../shared/types/llm';
import type { ModelPrice } from '../shared/types/pricing';
import {
  DEFAULT_COST_BUDGET_CONFIG,
  LEGACY_SETTINGS_STORAGE_KEY,
  PUBLIC_SETTINGS_STORAGE_KEY,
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
import { loadPublicSettings } from '../storage/settings-store';
import {
  getBudgetStatusSnapshot,
  getLocalDayKey,
  reconcileExpiredBudgetAttempts,
  reserveBudgetAttempt,
  resetBudgetCounter,
  settleBudgetAttempt,
} from '../storage/usage-repo';
import { persistUsage, ZERO_API_USAGE } from './usage-accounting';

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

async function hasPersistedSettingsInStorage(): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.storage?.local?.get !== 'function') {
    return false;
  }
  try {
    const pubRes = await chrome.storage.local.get(PUBLIC_SETTINGS_STORAGE_KEY);
    if (
      pubRes &&
      typeof pubRes === 'object' &&
      PUBLIC_SETTINGS_STORAGE_KEY in pubRes &&
      pubRes[PUBLIC_SETTINGS_STORAGE_KEY] != null
    ) {
      return true;
    }
    const legacyRes = await chrome.storage.local.get(LEGACY_SETTINGS_STORAGE_KEY);
    if (
      legacyRes &&
      typeof legacyRes === 'object' &&
      LEGACY_SETTINGS_STORAGE_KEY in legacyRes &&
      legacyRes[LEGACY_SETTINGS_STORAGE_KEY] != null
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function areBudgetConfigsEqual(a: CostBudgetConfig, b: CostBudgetConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.dailyLimitUsd === b.dailyLimitUsd &&
    a.perPageLimitUsd === b.perPageLimitUsd &&
    a.dailyLimitTokens === b.dailyLimitTokens &&
    a.perPageLimitTokens === b.perPageLimitTokens &&
    a.warnRatio === b.warnRatio &&
    a.hardBlockOnExceed === b.hardBlockOnExceed &&
    a.unpricedPolicy === b.unpricedPolicy
  );
}

async function resolveLiveBudgetAndPricing(
  fallbackBudget: CostBudgetConfig | undefined,
  fallbackPricing: Record<string, ModelPrice> | undefined,
  preferLiveSettings: boolean | undefined,
): Promise<{
  budgetConfig: CostBudgetConfig;
  customModelPricing: Record<string, ModelPrice>;
}> {
  const pub = await loadPublicSettings().catch(() => null);
  if (!pub) {
    return {
      budgetConfig: fallbackBudget ?? DEFAULT_COST_BUDGET_CONFIG,
      customModelPricing: fallbackPricing ?? {},
    };
  }
  if (preferLiveSettings || fallbackBudget === undefined) {
    return {
      budgetConfig: pub.budgetConfig,
      customModelPricing: pub.customModelPricing,
    };
  }
  const hasLiveOverrides =
    pub.settingsSyncVersion > 0 ||
    !areBudgetConfigsEqual(pub.budgetConfig, DEFAULT_COST_BUDGET_CONFIG) ||
    Object.keys(pub.customModelPricing).length > 0 ||
    (await hasPersistedSettingsInStorage());
  if (hasLiveOverrides) {
    return {
      budgetConfig: pub.budgetConfig,
      customModelPricing: pub.customModelPricing,
    };
  }
  return {
    budgetConfig: fallbackBudget,
    customModelPricing: fallbackPricing ?? {},
  };
}

export async function resolveFreshCustomPricing(
  fallbackPricing: Record<string, ModelPrice>,
  preferLiveSettings: boolean = false,
): Promise<Record<string, ModelPrice>> {
  const pub = await loadPublicSettings().catch(() => null);
  if (!pub) return fallbackPricing;
  if (
    preferLiveSettings ||
    pub.settingsSyncVersion > 0 ||
    Object.keys(pub.customModelPricing).length > 0 ||
    (await hasPersistedSettingsInStorage())
  ) {
    return pub.customModelPricing;
  }
  return fallbackPricing;
}

export async function resolveAttemptPersistMeta(params: {
  attemptLifecycle?: LlmAttemptLifecycle;
  fallbackAttemptId: string;
  fallbackCustomPricing: Record<string, ModelPrice>;
  preferLiveSettings?: boolean;
}): Promise<{
  attemptId?: string;
  parentOperationId?: string;
  retryAttempt?: number;
  isRetry?: true;
  customPricing: Record<string, ModelPrice>;
}> {
  const meta = params.attemptLifecycle?.getActiveAttemptMeta();
  const attemptId = meta ? (meta.attemptId ?? undefined) : params.fallbackAttemptId || undefined;
  const parentOperationId = meta?.parentOperationId || params.fallbackAttemptId || undefined;
  const retryAttempt = meta ? meta.retryAttemptIndex : params.fallbackAttemptId ? 0 : undefined;
  const customPricing =
    retryAttempt !== undefined && retryAttempt > 0
      ? await resolveFreshCustomPricing(params.fallbackCustomPricing, params.preferLiveSettings)
      : params.fallbackCustomPricing;
  return {
    ...(attemptId ? { attemptId } : {}),
    ...(parentOperationId ? { parentOperationId } : {}),
    ...(retryAttempt !== undefined ? { retryAttempt } : {}),
    ...(retryAttempt !== undefined && retryAttempt > 0 ? { isRetry: true } : {}),
    customPricing,
  };
}

export interface CreateAttemptLifecycleOptions {
  initialAttemptId: string;
  parentOperationId: string;
  initialRetryAttemptIndex?: number;
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
  messages: Array<LlmMessage | { content: string }>;
  maxOutputTokens?: number;
  kind: UsageRequestKind;
  pageUrl: string;
  pageTitle?: string;
  customModelPricing?: Record<string, ModelPrice>;
  budgetConfig?: CostBudgetConfig;
  preferLiveSettings?: boolean;
  signal?: AbortSignal;
  checkPreRetry?: () => Promise<void> | void;
}

export function createAttemptLifecycle(
  options: CreateAttemptLifecycleOptions,
): LlmAttemptLifecycle {
  let activeAttemptId: string | null = options.initialAttemptId || null;
  let retryAttemptIndex = Math.max(0, Math.floor(options.initialRetryAttemptIndex ?? 0));

  async function settleCurrentAttempt(
    attemptToSettle: string,
    customPricing: Record<string, ModelPrice>,
    observedUsage?: TokenUsage,
  ): Promise<void> {
    const usage = observedUsage ?? ZERO_API_USAGE;
    const persisted = await persistUsage({
      pageUrl: options.pageUrl,
      pageTitle: options.pageTitle ?? '',
      provider: options.provider,
      customPricing,
      kind: options.kind,
      usage,
      partialOrFailed: true,
      unknownOutcome: false,
      attemptId: attemptToSettle,
      parentOperationId: options.parentOperationId,
      retryAttempt: retryAttemptIndex,
      ...(retryAttemptIndex > 0 ? { isRetry: true } : {}),
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
    });
    if (!persisted.persisted) {
      await settleBillableSend({
        attemptId: attemptToSettle,
        actualTokens: usage.totalTokens,
        actualCostUsd: persisted.entry.estimatedCostUsd,
        unknownOutcome: false,
      }).catch(() => {});
    }
  }

  return {
    getActiveAttemptId(): string {
      return activeAttemptId ?? '';
    },

    getActiveAttemptMeta(): LlmAttemptMeta {
      return {
        attemptId: activeAttemptId,
        parentOperationId: options.parentOperationId,
        retryAttemptIndex,
      };
    },

    async beforeRetrySend(info: {
      priorAttemptId: string;
      reason: string;
      retryIndex: number;
    }): Promise<{ nextAttemptId: string }> {
      let live = await resolveLiveBudgetAndPricing(
        options.budgetConfig,
        options.customModelPricing,
        options.preferLiveSettings,
      );

      const attemptToSettle = info.priorAttemptId || activeAttemptId || '';
      if (attemptToSettle) {
        await settleCurrentAttempt(attemptToSettle, live.customModelPricing);
        activeAttemptId = null;
      }

      if (options.signal?.aborted) {
        throw toAbortedLlmError(options.signal.reason);
      }

      if (options.checkPreRetry) {
        await options.checkPreRetry();
        live = await resolveLiveBudgetAndPricing(
          options.budgetConfig,
          options.customModelPricing,
          options.preferLiveSettings,
        );
      }

      if (options.signal?.aborted) {
        throw toAbortedLlmError(options.signal.reason);
      }

      const nextAttemptId = createBudgetAttemptId();
      const decision = await admitBillableSend({
        config: live.budgetConfig,
        provider: options.provider,
        customPricing: live.customModelPricing,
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

      retryAttemptIndex += 1;
      activeAttemptId = nextAttemptId;
      return { nextAttemptId };
    },
  };
}
