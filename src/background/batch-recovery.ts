import { createLlmClient, extractUsageBreakdown } from '../llm/client';
import { buildSectionedBatchMessages } from '../llm/prompts';
import {
  LlmError,
  type LlmAttemptLifecycle,
  type LlmFinishReason,
  type RawUsage,
  type TokenUsage,
  type TokenUsageBreakdown,
} from '../llm/types';
import { AppError } from '../shared/errors';
import type { GlossaryDomain } from '../shared/types/context';
import type {
  ConfirmedTermExpectation,
  SectionAcceptanceResult,
} from '../shared/types/quality';
import type {
  CostBudgetConfig,
  ProviderConfig,
  Settings,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../shared/types/settings';
import type { UsageLogEntry } from '../shared/types/usage';
import type { TermPair } from '../shared/utils/glossary';
import {
  createSectionedTranslationParser,
  type ParsedSectionEntry,
} from '../shared/utils/stream-parser';
import { makeProviderFingerprint } from '../shared/utils/url';
import {
  MAX_AUTO_RETRY_MISSING_PERCENT,
  MAX_RECOVERY_BUDGET_MS,
  MAX_RECOVERY_ROUNDS_PER_OP,
} from '../shared/validation/limits';
import { evaluateSectionAcceptance } from '../shared/validation/translation-quality';
import { validateLlmBaseUrl } from '../shared/validation/url-security';
import { loadPublicSettings, resolveRuntimeProviderConfig } from '../storage/settings-store';
import { buildEffectiveBatchContext } from './batch-context';
import {
  admitBillableSend,
  assertProviderOriginPermitted,
  createAttemptLifecycle,
  createBudgetAttemptId,
  resolveFreshCustomPricing,
  resolveTaskMaxOutputTokens,
  settleBillableSend,
} from './budget-guard';
import { ensureDnrReady } from './dnr';
import { defaultTaskManager } from './tasks/task-manager';
import { persistUsage } from './usage-accounting';

export interface SectionEvaluationOutcome {
  index: number;
  text: string;
  result: SectionAcceptanceResult;
  effectiveStyle: TranslationStyle;
  providerFingerprint: string;
  conciseFallback: boolean;
  markupFormat?: TranslationMarkupFormat;
}

export interface BoundedRecoveryItem {
  localIndex: number;
  originalIndex: number;
  sourceText: string;
}

export interface ExecuteBoundedRecoveryParams {
  items: BoundedRecoveryItem[];
  allTexts: string[];
  knownGoodTranslations: Readonly<Record<number, string | undefined>>;
  contextBefore?: string;
  pageUrl: string;
  pageTitle: string;
  recoveryStyle: TranslationStyle;
  isConciseFallback: boolean;
  recoveryProvider: ProviderConfig;
  budgetConfig: CostBudgetConfig;
  customPricing: Settings['customModelPricing'];
  tabId?: number;
  signal: AbortSignal;
  startedAtMs: number;
  maxBudgetMs?: number;
  parentOperationId?: string;
  confirmedTermsByIndex?: Record<number, readonly ConfirmedTermExpectation[]>;
  articleDomain?: GlossaryDomain;
  resolvedTerms?: readonly TermPair[];
  ensureCurrent: () => Promise<boolean>;
}

export interface BoundedRecoveryAttemptResult {
  attempted: boolean;
  recoveredOutcomes: Record<number, SectionEvaluationOutcome>;
  usageEntry?: UsageLogEntry;
  usagePersisted?: boolean;
  abortedOrStale?: boolean;
}

export function evaluateBatchParsedSections(params: {
  sourceTexts: string[];
  parsedEntries: Record<number, ParsedSectionEntry>;
  expectedCount: number;
  style: TranslationStyle;
  providerFingerprint: string;
  isTruncated?: boolean;
  confirmedTermsByIndex?: Record<number, readonly ConfirmedTermExpectation[]>;
}): Record<number, SectionEvaluationOutcome> {
  const outcomes: Record<number, SectionEvaluationOutcome> = {};

  for (let i = 0; i < params.sourceTexts.length; i += 1) {
    const sourceText = params.sourceTexts[i] ?? '';
    const confirmedTerms = params.confirmedTermsByIndex?.[i];
    const entry = params.parsedEntries[i];
    if (entry) {
      const result = evaluateSectionAcceptance({
        sourceText,
        translationText: entry.text,
        expectedCount: params.expectedCount,
        style: params.style,
        alignmentSource: entry.alignmentSource,
        lateDuplicateConflict: entry.lateDuplicateConflict,
        isTruncatedUnclosed: false,
        ...(confirmedTerms && confirmedTerms.length > 0 ? { confirmedTerms } : {}),
      });
      outcomes[i] = {
        index: i,
        text: entry.text,
        result,
        effectiveStyle: params.style,
        providerFingerprint: params.providerFingerprint,
        conciseFallback: false,
        markupFormat: entry.text.trim().length > 0 ? 'v1-hl' : undefined,
      };
    } else {
      const result = evaluateSectionAcceptance({
        sourceText,
        translationText: '',
        expectedCount: params.expectedCount,
        style: params.style,
        isTruncatedUnclosed: Boolean(params.isTruncated),
      });
      outcomes[i] = {
        index: i,
        text: '',
        result,
        effectiveStyle: params.style,
        providerFingerprint: params.providerFingerprint,
        conciseFallback: false,
      };
    }
  }

  return outcomes;
}

export function evaluateLegacyCachedSection(
  sourceText: string,
  translationText: string,
  style: TranslationStyle,
  isLegacy: boolean,
  confirmedTerms?: readonly ConfirmedTermExpectation[],
): SectionAcceptanceResult {
  return evaluateSectionAcceptance({
    sourceText,
    translationText,
    expectedCount: 1,
    style,
    alignmentSource: isLegacy ? 'legacy_cache' : 'section_marker',
    isLegacyCacheRead: isLegacy,
    ...(confirmedTerms && confirmedTerms.length > 0 ? { confirmedTerms } : {}),
  });
}

export function selectRecoveryCandidates(params: {
  outcomes: Record<number, SectionEvaluationOutcome>;
  totalMissingCount: number;
  requestedStyle: TranslationStyle;
  providerConfirmedTerminal: boolean;
  unknownOutcome: boolean;
  isTruncated?: boolean;
  elapsedMs: number;
}): { missingRecoveryIndices: number[]; conciseFallbackIndices: number[] } {
  if (
    MAX_RECOVERY_ROUNDS_PER_OP < 1 ||
    params.unknownOutcome === true ||
    params.providerConfirmedTerminal !== true ||
    params.isTruncated === true ||
    params.elapsedMs >= MAX_RECOVERY_BUDGET_MS ||
    params.totalMissingCount <= 0
  ) {
    return { missingRecoveryIndices: [], conciseFallbackIndices: [] };
  }

  const conciseFallbackIndices: number[] = [];
  const missingRecoveryIndices: number[] = [];

  for (let i = 0; i < params.totalMissingCount; i += 1) {
    const outcome = params.outcomes[i];
    if (!outcome) {
      missingRecoveryIndices.push(i);
      continue;
    }
    if (
      params.requestedStyle === 'concise' &&
      outcome.result.conciseFallbackRecommended === true
    ) {
      conciseFallbackIndices.push(i);
      continue;
    }
    if (outcome.result.tier === 'failed') {
      missingRecoveryIndices.push(i);
    }
  }

  const totalCandidates = conciseFallbackIndices.length + missingRecoveryIndices.length;
  if (totalCandidates === 0) {
    return { missingRecoveryIndices: [], conciseFallbackIndices: [] };
  }

  if (
    params.totalMissingCount >= 2 &&
    totalCandidates * 100 > params.totalMissingCount * MAX_AUTO_RETRY_MISSING_PERCENT
  ) {
    return { missingRecoveryIndices: [], conciseFallbackIndices: [] };
  }

  return { missingRecoveryIndices, conciseFallbackIndices };
}

async function hasHostPermissionForProvider(provider: ProviderConfig): Promise<boolean> {
  const urlCheck = validateLlmBaseUrl(provider.baseUrl);
  if (!urlCheck.ok) return false;
  if (provider.type !== 'openai-compatible' && !provider.apiKey.trim()) {
    return false;
  }
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
    return true;
  }
  try {
    return await chrome.permissions.contains({ origins: [urlCheck.originPattern] });
  } catch {
    return false;
  }
}

export async function resolveRecoveryProvider(
  activeSlot: 'primary' | 'fast',
  activeProvider: ProviderConfig,
): Promise<ProviderConfig> {
  if (activeSlot !== 'fast') {
    return activeProvider;
  }
  const resolvedPrimary = await resolveRuntimeProviderConfig('primary').catch(() => null);
  if (!resolvedPrimary || !resolvedPrimary.ok || !resolvedPrimary.provider) {
    return activeProvider;
  }
  const primary = resolvedPrimary.provider;
  if (!primary.baseUrl.trim() || !primary.model.trim()) {
    return activeProvider;
  }
  if (makeProviderFingerprint(primary) === makeProviderFingerprint(activeProvider)) {
    return activeProvider;
  }
  const permitted = await hasHostPermissionForProvider(primary);
  return permitted ? primary : activeProvider;
}

export async function executeBoundedRecoveryAttempt(
  params: ExecuteBoundedRecoveryParams,
): Promise<BoundedRecoveryAttemptResult> {
  if (MAX_RECOVERY_ROUNDS_PER_OP < 1 || params.items.length === 0) {
    return { attempted: false, recoveredOutcomes: {} };
  }

  const budgetCapMs = Math.min(
    MAX_RECOVERY_BUDGET_MS,
    params.maxBudgetMs ?? MAX_RECOVERY_BUDGET_MS,
  );
  const remainingBudgetMs = budgetCapMs - Math.max(0, Date.now() - params.startedAtMs);
  if (remainingBudgetMs <= 0) {
    return { attempted: false, recoveredOutcomes: {} };
  }

  if (params.signal.aborted || !(await params.ensureCurrent())) {
    return { attempted: false, recoveredOutcomes: {}, abortedOrStale: true };
  }

  let recoveryOrigin: string;
  try {
    recoveryOrigin = new URL(params.recoveryProvider.baseUrl).origin;
  } catch {
    return { attempted: false, recoveredOutcomes: {} };
  }

  const recoveryOrigIndices = params.items.map((item) => item.originalIndex);
  const recoveryTexts = params.items.map((item) => item.sourceText);
  const hasContextOptions =
    params.articleDomain !== undefined ||
    (params.resolvedTerms !== undefined && params.resolvedTerms.length > 0);
  const effectiveContextBefore = buildEffectiveBatchContext(
    params.contextBefore,
    params.allTexts,
    recoveryOrigIndices,
    params.knownGoodTranslations,
    undefined,
    hasContextOptions
      ? {
          layers: {
            ...(params.articleDomain !== undefined ? { articleDomain: params.articleDomain } : {}),
            ...(params.pageTitle ? { pageTopic: params.pageTitle } : {}),
          },
          resolvedTerms: params.resolvedTerms,
        }
      : undefined,
  );
  const messages = buildSectionedBatchMessages(
    recoveryTexts,
    params.pageTitle,
    params.recoveryStyle,
    effectiveContextBefore,
  );

  const initialAttemptId = createBudgetAttemptId();
  const maxOutputTokens = resolveTaskMaxOutputTokens('TRANSLATE_BATCH', params.recoveryProvider);
  const decision = await admitBillableSend({
    config: params.budgetConfig,
    provider: params.recoveryProvider,
    customPricing: params.customPricing,
    kind: 'TRANSLATE_BATCH',
    pageUrl: params.pageUrl,
    messages,
    requestedMaxTokens: maxOutputTokens,
    attemptId: initialAttemptId,
  });

  if (!decision.allowed) {
    return { attempted: false, recoveredOutcomes: {} };
  }

  let attemptLifecycle: LlmAttemptLifecycle | undefined;
  const getActiveAttemptMeta = () =>
    attemptLifecycle?.getActiveAttemptMeta() ?? {
      attemptId: initialAttemptId,
      parentOperationId: params.parentOperationId ?? initialAttemptId,
      retryAttemptIndex: 1,
    };
  let attemptSettled = false;
  let capturedTaskId: string | undefined;

  const settleZeroAttempt = async (): Promise<void> => {
    if (attemptSettled) return;
    attemptSettled = true;
    const activeAttemptId = getActiveAttemptMeta().attemptId;
    if (!activeAttemptId) return;
    await settleBillableSend({
      attemptId: activeAttemptId,
      actualTokens: 0,
      actualCostUsd: 0,
      unknownOutcome: false,
    }).catch(() => {});
  };

  try {
    if (params.signal.aborted || !(await params.ensureCurrent())) {
      await settleZeroAttempt();
      return { attempted: false, recoveredOutcomes: {}, abortedOrStale: true };
    }

    const postAdmissionRemainingMs = budgetCapMs - Math.max(0, Date.now() - params.startedAtMs);
    if (postAdmissionRemainingMs <= 0) {
      await settleZeroAttempt();
      return { attempted: false, recoveredOutcomes: {} };
    }

    const recoveryController = new AbortController();
    const onExternalAbort = (): void => {
      recoveryController.abort(params.signal.reason);
    };
    if (params.signal.aborted) {
      recoveryController.abort(params.signal.reason);
    } else {
      params.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    attemptLifecycle = createAttemptLifecycle({
      initialAttemptId,
      parentOperationId: params.parentOperationId ?? initialAttemptId,
      initialRetryAttemptIndex: 1,
      provider: params.recoveryProvider,
      messages,
      maxOutputTokens,
      kind: 'TRANSLATE_BATCH',
      pageUrl: params.pageUrl,
      pageTitle: params.pageTitle,
      customModelPricing: params.customPricing,
      budgetConfig: params.budgetConfig,
      signal: recoveryController.signal,
      checkPreRetry: async () => {
        const remMs = budgetCapMs - Math.max(0, Date.now() - params.startedAtMs);
        if (remMs <= 0) {
          throw new LlmError('TIMEOUT', '恢复任务超时，请稍后重试。');
        }
        if (params.signal.aborted || recoveryController.signal.aborted) {
          throw new LlmError('ABORTED', '恢复任务已取消。');
        }
        if (!(await params.ensureCurrent())) {
          throw new AppError('STALE_DOCUMENT', '当前页面文档已过期，请刷新页面后重试。');
        }
        await assertProviderOriginPermitted(params.recoveryProvider.baseUrl);
      },
    });

    let taskResult: {
      raw: string;
      usage: TokenUsage;
      usageBreakdown?: TokenUsageBreakdown;
      finishReason: LlmFinishReason;
      taskId: string;
    };
    try {
      taskResult = await defaultTaskManager.runManagedTask<{
        raw: string;
        usage: TokenUsage;
        usageBreakdown?: TokenUsageBreakdown;
        finishReason: LlmFinishReason;
        taskId: string;
      }>(
        {
          kind: 'batch',
          tabId: params.tabId,
          origin: recoveryOrigin,
          controller: recoveryController,
          timeoutMs: postAdmissionRemainingMs,
        },
        async (task) => {
          capturedTaskId = String(task.id);
          await ensureDnrReady(loadPublicSettings);
          if (task.signal.aborted || params.signal.aborted) {
            throw new LlmError('ABORTED', '恢复任务已取消。');
          }
          if (!(await params.ensureCurrent())) {
            throw new AppError('STALE_DOCUMENT', '当前页面文档已过期，请刷新页面后重试。');
          }

          const client = createLlmClient(params.recoveryProvider);
          let capturedRawUsage: RawUsage | null = null;
          let capturedFinish: LlmFinishReason = 'unknown';

          const res = await client.chatWithUsage(messages, {
            temperature: 0.2,
            maxTokens: maxOutputTokens,
            signal: task.signal,
            attemptLifecycle,
            onUsage: (u) => {
              capturedRawUsage = u;
            },
            onFinish: (reason) => {
              capturedFinish = reason;
            },
          });

          return {
            raw: res.text,
            usage: res.usage,
            usageBreakdown: extractUsageBreakdown(capturedRawUsage),
            finishReason: capturedFinish,
            taskId: String(task.id),
          };
        },
      );
    } finally {
      params.signal.removeEventListener('abort', onExternalAbort);
    }

    const isTruncated =
      taskResult.finishReason !== 'stop' || Boolean(taskResult.usage.unknownOutcome);
    const parser = createSectionedTranslationParser(params.items.length);
    parser.pushIncremental(taskResult.raw);
    const parsedEntries = parser.finalizeDetailed({ truncated: isTruncated });

    const recoveryFp = makeProviderFingerprint(params.recoveryProvider);
    const recoveryConfirmedTermsBySubIdx: Record<number, readonly ConfirmedTermExpectation[]> = {};
    if (params.confirmedTermsByIndex) {
      for (let subIdx = 0; subIdx < params.items.length; subIdx += 1) {
        const expected = params.confirmedTermsByIndex[params.items[subIdx].originalIndex];
        if (expected && expected.length > 0) {
          recoveryConfirmedTermsBySubIdx[subIdx] = expected;
        }
      }
    }
    const evaluated = evaluateBatchParsedSections({
      sourceTexts: recoveryTexts,
      parsedEntries,
      expectedCount: params.items.length,
      style: params.recoveryStyle,
      providerFingerprint: recoveryFp,
      isTruncated,
      confirmedTermsByIndex: recoveryConfirmedTermsBySubIdx,
    });

    const activeMeta = getActiveAttemptMeta();
    const freshCustomPricing =
      activeMeta.retryAttemptIndex > 1
        ? await resolveFreshCustomPricing(params.customPricing)
        : params.customPricing;
    const persisted = await persistUsage({
      pageUrl: params.pageUrl,
      pageTitle: params.pageTitle,
      provider: params.recoveryProvider,
      customPricing: freshCustomPricing,
      kind: 'TRANSLATE_BATCH',
      usage: taskResult.usage,
      ...(taskResult.usageBreakdown ? { usageBreakdown: taskResult.usageBreakdown } : {}),
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      ...(activeMeta.attemptId ? { attemptId: activeMeta.attemptId } : {}),
      ...(params.parentOperationId || activeMeta.parentOperationId
        ? { parentOperationId: params.parentOperationId ?? activeMeta.parentOperationId }
        : {}),
      taskId: taskResult.taskId,
      isRetry: true,
      retryAttempt: Math.max(1, activeMeta.retryAttemptIndex),
      ...(isTruncated ? { partialOrFailed: true } : {}),
    });
    attemptSettled = true;

    const recoveredOutcomes: Record<number, SectionEvaluationOutcome> = {};
    for (let subIdx = 0; subIdx < params.items.length; subIdx += 1) {
      const outcome = evaluated[subIdx];
      if (outcome && outcome.result.tier === 'accepted') {
        const localIndex = params.items[subIdx].localIndex;
        recoveredOutcomes[localIndex] = {
          ...outcome,
          index: localIndex,
          conciseFallback: params.isConciseFallback,
        };
      }
    }

    const abortedOrStale = params.signal.aborted || !(await params.ensureCurrent());
    return {
      attempted: true,
      recoveredOutcomes,
      usageEntry: persisted.entry,
      usagePersisted: persisted.persisted,
      ...(abortedOrStale ? { abortedOrStale: true } : {}),
    };
  } catch (err) {
    if (err instanceof LlmError && err.partialUsage) {
      const activeMeta = getActiveAttemptMeta();
      const freshCustomPricing =
        activeMeta.retryAttemptIndex > 1
          ? await resolveFreshCustomPricing(params.customPricing)
          : params.customPricing;
      const persisted = await persistUsage({
        pageUrl: params.pageUrl,
        pageTitle: params.pageTitle,
        provider: params.recoveryProvider,
        customPricing: freshCustomPricing,
        kind: 'TRANSLATE_BATCH',
        usage: err.partialUsage,
        ...(err.usageBreakdown ? { usageBreakdown: err.usageBreakdown } : {}),
        cacheHitCount: 0,
        savedEstimatedTokens: 0,
        partialOrFailed: true,
        ...(activeMeta.attemptId ? { attemptId: activeMeta.attemptId } : {}),
        ...(params.parentOperationId || activeMeta.parentOperationId
          ? { parentOperationId: params.parentOperationId ?? activeMeta.parentOperationId }
          : {}),
        ...(capturedTaskId ? { taskId: capturedTaskId } : {}),
        isRetry: true,
        retryAttempt: Math.max(1, activeMeta.retryAttemptIndex),
      });
      attemptSettled = true;
      const abortedOrStale =
        params.signal.aborted ||
        err.code === 'ABORTED' ||
        !(await params.ensureCurrent());
      return {
        attempted: true,
        recoveredOutcomes: {},
        usageEntry: persisted.entry,
        usagePersisted: persisted.persisted,
        ...(abortedOrStale ? { abortedOrStale: true } : {}),
      };
    }

    await settleZeroAttempt();
    const abortedOrStale =
      params.signal.aborted ||
      (err instanceof LlmError && err.code === 'ABORTED') ||
      (err instanceof AppError && err.code === 'STALE_DOCUMENT') ||
      !(await params.ensureCurrent());
    return {
      attempted: false,
      recoveredOutcomes: {},
      ...(abortedOrStale ? { abortedOrStale: true } : {}),
    };
  } finally {
    await settleZeroAttempt();
  }
}
