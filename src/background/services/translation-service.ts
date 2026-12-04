import { createLlmClient, extractUsageBreakdown } from '../../llm/client';
import { buildQuickTranslateMessages, buildSectionedBatchMessages } from '../../llm/prompts';
import {
  LlmError,
  type LlmAttemptLifecycle,
  type LlmFinishReason,
  type RawUsage,
  type TokenUsage,
  type TokenUsageBreakdown,
} from '../../llm/types';
import { AppError } from '../../shared/errors';
import type { GlossaryDomain } from '../../shared/types/context';
import type {
  ContentPageTranslationStateView,
  RuntimeRequest,
  RuntimeResponse,
  StreamEvent,
  StreamRequest,
} from '../../shared/types/messages';
import type {
  AcceptanceTier,
  ConfirmedTermExpectation,
  QualityIssue,
  TranslationQualityStatus,
} from '../../shared/types/quality';
import type {
  ProviderConfig,
  PublicSettings,
  ResolvedTranslationIdentity,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../../shared/types/settings';
import type { UsageLogEntry } from '../../shared/types/usage';
import type { TermPair } from '../../shared/utils/glossary';
import {
  createSectionedTranslationParser,
  shouldEmitPartialProgress,
  stripQuickTranslateWrappers,
} from '../../shared/utils/stream-parser';
import { makeProviderFingerprint, normalizePageUrl } from '../../shared/utils/url';
import {
  LLM_STREAM_TIMEOUT_MS,
  MAX_RECOVERY_BUDGET_MS,
} from '../../shared/validation/limits';
import {
  evaluateSectionAcceptance,
  isSoftDegradableFailedOutcome,
} from '../../shared/validation/translation-quality';
import {
  clearAllTranslationCache,
  clearPageTranslationCache,
  getPageScopedCachedTranslations,
  getPageTranslationState,
  getTranslationCacheCount,
  reconcileActiveProfileMetaLocked,
  savePageTranslationState,
} from '../../storage/page-state-repo';
import {
  loadPublicSettings,
  makePublicProviderFingerprint,
  resolveRuntimeProviderConfig,
  resolveScopedReadingPreference,
  runSerializedProfileOp,
} from '../../storage/settings-store';
import {
  resolveTranslationTaskKind,
  routeModelForTask,
} from '../model-router';
import {
  commitBatchCache,
  prepareBatchTranslation,
  resolveBatchGlossaryMetadata,
} from '../batch-cache';
import { buildEffectiveBatchContext } from '../batch-context';
import {
  evaluateBatchParsedSections,
  evaluateLegacyCachedSection,
  executeBoundedRecoveryAttempt,
  resolveRecoveryProvider,
  selectRecoveryCandidates,
  type SectionEvaluationOutcome,
} from '../batch-recovery';
import {
  admitBillableSend,
  assertProviderOriginPermitted,
  createAttemptLifecycle,
  resolveAttemptPersistMeta,
  resolveTaskMaxOutputTokens,
  settleBillableSend,
} from '../budget-guard';
import { ensureDnrReady } from '../dnr';
import { defaultTaskManager, TASK_DEADLINE_GRACE_MS } from '../tasks/task-manager';
import { resolveAuthoritativePageUrl, verifyContentPageBinding } from '../trust';
import {
  computeSavedEstimatedTokens,
  persistUsage,
  ZERO_API_USAGE,
} from '../usage-accounting';
import {
  FORBIDDEN_GLOBAL_RESPONSE,
  requireContentDocCurrent,
  resolveScopedReadPageUrl,
  resolveScopedWritePageUrl,
  type AuthorizedSenderContext,
  type ServiceContext,
  type StreamSessionContext,
} from './page-scope';

export type TranslationRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'TRANSLATE_BATCH'
      | 'GET_PAGE_TRANSLATION_STATE'
      | 'SAVE_PAGE_TRANSLATION_STATE'
      | 'CLEAR_PAGE_TRANSLATION_CACHE'
      | 'CLEAR_ALL_TRANSLATION_CACHE'
      | 'GET_TRANSLATION_CACHE_STATS';
  }
>;

function isTruncatedFinish(reason: LlmFinishReason): boolean {
  return reason !== 'stop';
}

function buildCacheAnchorProvider(
  pub: PublicSettings,
  executionProvider: ProviderConfig,
): ProviderConfig {
  const anchor = pub.fastTranslationProvider ?? pub.primaryProvider;
  if (makeProviderFingerprint(anchor) === makeProviderFingerprint(executionProvider)) {
    return executionProvider;
  }
  return {
    id: anchor.id,
    name: anchor.name,
    type: anchor.type,
    baseUrl: anchor.baseUrl,
    apiKey: '',
    model: anchor.model,
    stripOriginHeader: anchor.stripOriginHeader,
  };
}

const PROFILE_MISMATCH_ERROR = {
  ok: false,
  error: '当前翻译配置已变更，请重试。',
  code: 'PROFILE_MISMATCH',
} as const;

type AdmittedBudgetWithLifecycle = {
  attemptId: string;
  maxOutputTokens: number;
  attemptLifecycle?: LlmAttemptLifecycle;
};

function getAdmittedAttemptLifecycle(
  admitted: AdmittedBudgetWithLifecycle,
): LlmAttemptLifecycle | undefined {
  return admitted.attemptLifecycle;
}

function buildSenderDocKey(ctx: AuthorizedSenderContext): string {
  if (ctx.kind === 'content') {
    return `${ctx.tabId}:${ctx.documentId ?? ''}`;
  }
  if (ctx.kind === 'study') {
    return `study:${ctx.tabId ?? ''}`;
  }
  return 'popup';
}

function parseProviderPartsFromFingerprint(
  canonicalFp: string,
  fallback: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
): Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> {
  const trimmed = canonicalFp.trim();
  if (!trimmed || trimmed.startsWith('fp:')) {
    return fallback;
  }
  const firstPipe = trimmed.indexOf('|');
  const secondPipe = firstPipe >= 0 ? trimmed.indexOf('|', firstPipe + 1) : -1;
  if (firstPipe > 0 && secondPipe > firstPipe) {
    const candidateType = trimmed.slice(0, firstPipe);
    const baseUrl = trimmed.slice(firstPipe + 1, secondPipe);
    const model = trimmed.slice(secondPipe + 1).trim();
    if (
      (candidateType === 'openai-compatible' ||
        candidateType === 'gemini' ||
        candidateType === 'anthropic') &&
      baseUrl &&
      model
    ) {
      return { type: candidateType, baseUrl, model };
    }
  }
  return fallback;
}

function toPublicFingerprintFromCanonical(
  canonicalFp: string | undefined,
  fallbackProvider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
): string {
  const trimmed = canonicalFp?.trim() ?? '';
  if (trimmed.startsWith('fp:')) {
    return trimmed;
  }
  return makePublicProviderFingerprint(
    trimmed ? parseProviderPartsFromFingerprint(trimmed, fallbackProvider) : fallbackProvider,
  );
}

function matchesExpectedProfile(
  reconciled: Awaited<ReturnType<typeof reconcileActiveProfileMetaLocked>>,
  expected: {
    expectedProviderFingerprint?: string;
    translationStyle?: TranslationStyle;
    expectedProfileGeneration?: number;
  },
  pageUrl?: string,
): boolean {
  const publicFp = makePublicProviderFingerprint(reconciled.provider);
  const fpMismatch =
    expected.expectedProviderFingerprint !== undefined &&
    expected.expectedProviderFingerprint !== reconciled.activeBaseFp &&
    expected.expectedProviderFingerprint !== publicFp;
  if (fpMismatch) return false;
  if (expected.translationStyle !== undefined) {
    const boundEffectiveStyle = pageUrl
      ? resolveScopedReadingPreference(reconciled.settings, pageUrl).translationStyle
      : reconciled.activeStyle;
    if (expected.translationStyle !== boundEffectiveStyle) {
      return false;
    }
  }
  if (
    expected.expectedProfileGeneration !== undefined &&
    expected.expectedProfileGeneration !== reconciled.settings.profileGeneration
  ) {
    return false;
  }
  return true;
}

interface EvaluatedCacheHits {
  finalTranslations: string[];
  finalMarkupFormats: Array<TranslationMarkupFormat | undefined>;
  finalAcceptanceTiers: Array<AcceptanceTier | undefined>;
  finalQualityStatuses: Array<TranslationQualityStatus | undefined>;
  finalEffectiveStyles: Array<TranslationStyle | undefined>;
  finalProviderFingerprints: Array<string | undefined>;
  finalIssues: Array<QualityIssue[] | undefined>;
  seedableCachedMap: Record<number, string>;
  hasAnyEvaluation: boolean;
}

function evaluateCachedBatchHits(params: {
  texts: string[];
  translations: Record<number, string>;
  markupFormats: Record<number, TranslationMarkupFormat | undefined>;
  effectiveStyles: Record<number, TranslationStyle>;
  legacyFlags: Record<number, boolean>;
  requestedStyle: TranslationStyle;
  confirmedTermsByIndex?: Record<number, readonly ConfirmedTermExpectation[]>;
  resolvedIdentities?: Record<number, ResolvedTranslationIdentity>;
  fallbackProvider?: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
}): EvaluatedCacheHits {
  const len = params.texts.length;
  const finalTranslations = new Array<string>(len).fill('');
  const finalMarkupFormats = new Array<TranslationMarkupFormat | undefined>(len).fill(undefined);
  const finalAcceptanceTiers = new Array<AcceptanceTier | undefined>(len).fill(undefined);
  const finalQualityStatuses = new Array<TranslationQualityStatus | undefined>(len).fill(undefined);
  const finalEffectiveStyles = new Array<TranslationStyle | undefined>(len).fill(undefined);
  const finalProviderFingerprints = new Array<string | undefined>(len).fill(undefined);
  const finalIssues = new Array<QualityIssue[] | undefined>(len).fill(undefined);
  const seedableCachedMap: Record<number, string> = {};
  let hasAnyEvaluation = false;

  for (let i = 0; i < len; i += 1) {
    const cached = params.translations[i];
    if (!cached) continue;
    hasAnyEvaluation = true;
    const isLegacy = params.legacyFlags[i] ?? params.markupFormats[i] === undefined;
    const effectiveStyle = params.effectiveStyles[i] ?? params.requestedStyle;
    const evalRes = evaluateLegacyCachedSection(
      params.texts[i] ?? '',
      cached,
      effectiveStyle,
      isLegacy,
      params.confirmedTermsByIndex?.[i],
    );
    finalTranslations[i] = cached;
    finalMarkupFormats[i] = params.markupFormats[i];
    finalAcceptanceTiers[i] = evalRes.tier;
    finalQualityStatuses[i] = evalRes.status;
    finalEffectiveStyles[i] = effectiveStyle;
    if (evalRes.tier !== 'failed' && params.fallbackProvider) {
      finalProviderFingerprints[i] = toPublicFingerprintFromCanonical(
        params.resolvedIdentities?.[i]?.providerFingerprint,
        params.fallbackProvider,
      );
    }
    if (evalRes.issues.length > 0) {
      finalIssues[i] = evalRes.issues;
    }
    if (evalRes.permissions.canSeedContext) {
      seedableCachedMap[i] = cached;
    }
  }

  return {
    finalTranslations,
    finalMarkupFormats,
    finalAcceptanceTiers,
    finalQualityStatuses,
    finalEffectiveStyles,
    finalProviderFingerprints,
    finalIssues,
    seedableCachedMap,
    hasAnyEvaluation,
  };
}

function emitEvaluatedCachedProgress(
  evaluated: EvaluatedCacheHits,
  requestedStyle: TranslationStyle,
  safePost: (event: StreamEvent) => void,
): void {
  for (let i = 0; i < evaluated.finalTranslations.length; i += 1) {
    const text = evaluated.finalTranslations[i];
    const tier = evaluated.finalAcceptanceTiers[i];
    if (!text || tier === undefined) continue;
    const effectiveStyle = evaluated.finalEffectiveStyles[i] ?? requestedStyle;
    const providerFingerprint = evaluated.finalProviderFingerprints[i];
    const isConciseFallback = effectiveStyle === 'standard' && requestedStyle === 'concise';
    safePost({
      type: 'BATCH_PROGRESS',
      index: i,
      text,
      done: true,
      markupFormat: evaluated.finalMarkupFormats[i],
      provisional: false,
      acceptanceTier: tier,
      qualityStatus: evaluated.finalQualityStatuses[i],
      effectiveStyle,
      ...(providerFingerprint ? { providerFingerprint } : {}),
      ...(isConciseFallback ? { conciseFallback: true } : {}),
    });
  }
}

function buildKnownGoodTranslations(
  seedableCachedMap: Readonly<Record<number, string>>,
  missingIndices: readonly number[],
  outcomes: Readonly<Record<number, SectionEvaluationOutcome>>,
): Record<number, string> {
  const knownGood: Record<number, string> = { ...seedableCachedMap };
  for (let localIdx = 0; localIdx < missingIndices.length; localIdx += 1) {
    const outcome = outcomes[localIdx];
    if (outcome && outcome.result.permissions.canSeedContext && outcome.text.trim()) {
      knownGood[missingIndices[localIdx]] = outcome.text;
    }
  }
  return knownGood;
}

interface CacheableBatchEntry {
  sourceText: string;
  translation: string;
  legacyText?: string;
  resolvedIdentity: ResolvedTranslationIdentity;
  markupFormat?: TranslationMarkupFormat;
}

function buildMissingConfirmedTermsByLocal(
  missingIndices: readonly number[],
  confirmedTermsByIndex: Record<number, readonly ConfirmedTermExpectation[]>,
): Record<number, readonly ConfirmedTermExpectation[]> {
  const out: Record<number, readonly ConfirmedTermExpectation[]> = {};
  for (let localIdx = 0; localIdx < missingIndices.length; localIdx += 1) {
    const expected = confirmedTermsByIndex[missingIndices[localIdx]];
    if (expected && expected.length > 0) {
      out[localIdx] = expected;
    }
  }
  return out;
}

function collectAcceptedCacheEntries(params: {
  missingTexts: readonly string[];
  missingIndices: readonly number[];
  outcomes: Readonly<Record<number, SectionEvaluationOutcome>>;
  missingLegacyTexts?: ReadonlyArray<string | undefined>;
  reqLegacyTexts?: ReadonlyArray<string | undefined>;
  glossarySigs?: Readonly<Record<number, string>>;
}): CacheableBatchEntry[] {
  const entries: CacheableBatchEntry[] = [];
  for (let localIdx = 0; localIdx < params.missingTexts.length; localIdx += 1) {
    const outcome = params.outcomes[localIdx];
    if (!outcome || !outcome.result.permissions.canWriteIdbCache) {
      continue;
    }
    const trimmedText = outcome.text.trim();
    if (!trimmedText) continue;
    const origIdx = params.missingIndices[localIdx];
    const legacyText = params.missingLegacyTexts?.[localIdx] ?? params.reqLegacyTexts?.[origIdx];
    entries.push({
      sourceText: params.missingTexts[localIdx],
      translation: outcome.text,
      ...(legacyText !== undefined ? { legacyText } : {}),
      resolvedIdentity: {
        effectiveStyle: outcome.effectiveStyle,
        providerFingerprint: outcome.providerFingerprint,
        glossarySig: params.glossarySigs?.[origIdx] ?? '',
      },
      ...(outcome.markupFormat ? { markupFormat: outcome.markupFormat } : {}),
    });
  }
  return entries;
}

async function runSingleRoundBatchRecovery(params: {
  outcomes: Record<number, SectionEvaluationOutcome>;
  allTexts: string[];
  seedableCachedMap: Readonly<Record<number, string>>;
  missingIndices: readonly number[];
  missingTexts: readonly string[];
  contextBefore?: string;
  pageUrl: string;
  pageTitle: string;
  requestedStyle: TranslationStyle;
  pubSettings: Pick<PublicSettings, 'primaryProvider' | 'fastTranslationProvider'>;
  activeSlot: 'primary' | 'fast';
  activeProvider: ProviderConfig;
  budgetConfig: PublicSettings['budgetConfig'];
  customPricing: PublicSettings['customModelPricing'];
  tabId?: number;
  signal: AbortSignal;
  providerConfirmedTerminal: boolean;
  unknownOutcome: boolean;
  isTruncated: boolean;
  recoveryStartedAtMs: number;
  maxBudgetMs: number;
  parentOperationId?: string;
  confirmedTermsByIndex?: Record<number, readonly ConfirmedTermExpectation[]>;
  articleDomain?: GlossaryDomain;
  resolvedTerms?: readonly TermPair[];
  ensureCurrent: () => Promise<boolean>;
}): Promise<{ usagePersisted: boolean; abortedOrStale: boolean }> {
  const { missingRecoveryIndices, conciseFallbackIndices } = selectRecoveryCandidates({
    outcomes: params.outcomes,
    totalMissingCount: params.missingTexts.length,
    requestedStyle: params.requestedStyle,
    providerConfirmedTerminal: params.providerConfirmedTerminal,
    unknownOutcome: params.unknownOutcome,
    isTruncated: params.isTruncated,
    elapsedMs: Math.max(0, Date.now() - params.recoveryStartedAtMs),
  });

  if (conciseFallbackIndices.length === 0 && missingRecoveryIndices.length === 0) {
    return { usagePersisted: true, abortedOrStale: false };
  }

  const hasConciseFallback = conciseFallbackIndices.length > 0;
  const recoveryLocalIndices = hasConciseFallback
    ? Array.from(new Set([...conciseFallbackIndices, ...missingRecoveryIndices])).sort(
        (a, b) => a - b,
      )
    : missingRecoveryIndices;
  const recoveryStyle: TranslationStyle = hasConciseFallback ? 'standard' : params.requestedStyle;
  const isConciseFallback = hasConciseFallback && params.requestedStyle === 'concise';
  const recoveryTaskKind = resolveTranslationTaskKind({
    style: recoveryStyle,
    isRecovery: true,
    isConciseFallback,
  });
  const recoveryRoute = routeModelForTask(params.pubSettings, recoveryTaskKind);
  const recoveryProvider =
    recoveryRoute.slot === 'primary' && params.activeSlot !== 'primary'
      ? await resolveRecoveryProvider(params.activeSlot, params.activeProvider)
      : params.activeProvider;
  const knownGoodTranslations = buildKnownGoodTranslations(
    params.seedableCachedMap,
    params.missingIndices,
    params.outcomes,
  );
  const items = recoveryLocalIndices.map((localIdx) => ({
    localIndex: localIdx,
    originalIndex: params.missingIndices[localIdx],
    sourceText: params.missingTexts[localIdx],
  }));

  const recoveryRes = await executeBoundedRecoveryAttempt({
    items,
    allTexts: params.allTexts,
    knownGoodTranslations,
    contextBefore: params.contextBefore,
    pageUrl: params.pageUrl,
    pageTitle: params.pageTitle,
    recoveryStyle,
    isConciseFallback,
    recoveryProvider,
    budgetConfig: params.budgetConfig,
    customPricing: params.customPricing,
    tabId: params.tabId,
    signal: params.signal,
    startedAtMs: params.recoveryStartedAtMs,
    maxBudgetMs: params.maxBudgetMs,
    parentOperationId: params.parentOperationId,
    confirmedTermsByIndex: params.confirmedTermsByIndex,
    articleDomain: params.articleDomain,
    resolvedTerms: params.resolvedTerms,
    ensureCurrent: params.ensureCurrent,
  });

  for (const [localIdxKey, recoveredOutcome] of Object.entries(recoveryRes.recoveredOutcomes)) {
    params.outcomes[Number(localIdxKey)] = recoveredOutcome;
  }

  return {
    usagePersisted: recoveryRes.usagePersisted ?? true,
    abortedOrStale: Boolean(recoveryRes.abortedOrStale),
  };
}

async function ensureStreamDocCurrent(session: StreamSessionContext): Promise<boolean> {
  if (session.abortEarly()) return false;
  if (session.ctx.kind !== 'content') return true;
  const stale = await requireContentDocCurrent(session.ctx);
  if (!stale) {
    return !session.abortEarly();
  }
  if (!session.abortEarly()) {
    session.emitTerminal({
      type: 'ERROR',
      code: 'STALE_DOCUMENT',
      error: !stale.ok ? stale.error : '当前页面文档已过期，请刷新页面后重试。',
    });
  }
  return false;
}

async function handleTranslateBatchRpc(
  message: Extract<TranslationRuntimeRequest, { type: 'TRANSLATE_BATCH' }>,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx } = scope;
  let pageUrl: string;
  if (ctx.kind === 'content') {
    const binding = await verifyContentPageBinding(
      ctx,
      message.expectedPageUrl ?? message.pageUrl,
    );
    if (!binding.ok) {
      return { ok: false, error: binding.error, code: binding.code };
    }
    pageUrl = binding.pageUrl;
  } else {
    pageUrl = message.pageUrl ? normalizePageUrl(message.pageUrl) : '';
  }

  if (message.texts.length === 0) {
    return {
      ok: true,
      data: {
        translations: [],
        acceptanceTiers: [],
        qualityStatuses: [],
        effectiveStyles: [],
        providerFingerprints: [],
      },
    };
  }

  const senderDocKey = buildSenderDocKey(ctx);
  const pub = await loadPublicSettings();
  const translationStyle =
    message.translationStyle ?? resolveScopedReadingPreference(pub, pageUrl).translationStyle;
  const taskKind = resolveTranslationTaskKind({ style: translationStyle });
  const route = routeModelForTask(pub, taskKind);
  const slotName = route.slot;
  const resolved = await resolveRuntimeProviderConfig(slotName);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, code: resolved.code };
  }
  if (!resolved.provider) {
    return {
      ok: false,
      error: '请先在“安静书房 → 模型设置”中配置模型接口。',
      code: 'MISSING_CONFIG',
    };
  }
  const provider = resolved.provider;
  const cacheProvider = buildCacheAnchorProvider(pub, provider);
  const bypassCache = Boolean(message.bypassCache);
  const prepared = (await prepareBatchTranslation({
    texts: message.texts,
    pageUrl,
    pageTitle: message.pageTitle,
    provider: cacheProvider,
    translationStyle,
    bypassCache,
    expectedPageUrl: message.expectedPageUrl,
    senderDocKey,
  }))!;

  if (prepared.rejectedCode) {
    return {
      ok: false,
      error: prepared.rejectedError ?? '当前翻译配置已变更，请重试。',
      code: prepared.rejectedCode,
    };
  }

  const hitEval = evaluateCachedBatchHits({
    texts: message.texts,
    translations: prepared.cachedMap,
    markupFormats: prepared.markupFormats,
    effectiveStyles: prepared.effectiveStyles,
    legacyFlags: prepared.legacyFlags,
    requestedStyle: prepared.translationStyle,
    confirmedTermsByIndex: prepared.confirmedTermsByIndex,
    resolvedIdentities: prepared.resolvedIdentities,
    fallbackProvider: provider,
  });

  if (prepared.missingTexts.length === 0) {
    const staleBeforeCommit = await requireContentDocCurrent(ctx);
    if (staleBeforeCommit) {
      return staleBeforeCommit;
    }
    if (prepared.hitCount > 0) {
      await commitBatchCache({
        pageUrl,
        pageTitle: message.pageTitle,
        provider: cacheProvider,
        translationStyle: prepared.translationStyle,
        hitKeys: prepared.hitKeys,
        newEntries: [],
        bypassCache: false,
        epochSnap: prepared.epochSnap,
        startGlossaryRevision: prepared.glossaryRevision,
        articleDomain: prepared.articleDomain,
        senderDocKey,
      });
      await persistUsage({
        pageUrl,
        pageTitle: message.pageTitle,
        provider,
        customPricing: pub.customModelPricing,
        kind: 'TRANSLATE_BATCH',
        usage: ZERO_API_USAGE,
        cacheHitCount: prepared.hitCount,
        savedEstimatedTokens: prepared.savedEstimatedTokens,
      });
    }
    const rpcTranslations = hitEval.finalTranslations.map((text, idx) => {
      const tier = hitEval.finalAcceptanceTiers[idx];
      return tier === 'failed' || tier === 'provisional' ? '' : text;
    });
    return {
      ok: true,
      data: {
        translations: rpcTranslations,
        acceptanceTiers: hitEval.finalAcceptanceTiers,
        qualityStatuses: hitEval.finalQualityStatuses,
        effectiveStyles: hitEval.finalEffectiveStyles,
        providerFingerprints: hitEval.finalProviderFingerprints,
      },
    };
  }

  const staleBeforeLlm = await requireContentDocCurrent(ctx);
  if (staleBeforeLlm) {
    return staleBeforeLlm;
  }
  const tabId = ctx.kind === 'content' || ctx.kind === 'study' ? ctx.tabId : undefined;
  const batchStartedAtMs = Date.now();
  const rpcDeadlineAtMs = batchStartedAtMs + LLM_STREAM_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS;
  const providerOrigin = new URL(provider.baseUrl).origin;
  let taskResult: {
    raw: string;
    usage: TokenUsage;
    usageBreakdown?: TokenUsageBreakdown;
    finishReason: LlmFinishReason;
    providerConfirmedTerminal: boolean;
    attemptId: string | null;
    parentOperationId: string;
    retryAttempt: number;
    customPricing: PublicSettings['customModelPricing'];
    taskId: string;
  };
  try {
    taskResult = await defaultTaskManager.runManagedTask<{
      raw: string;
      usage: TokenUsage;
      usageBreakdown?: TokenUsageBreakdown;
      finishReason: LlmFinishReason;
      providerConfirmedTerminal: boolean;
      attemptId: string | null;
      parentOperationId: string;
      retryAttempt: number;
      customPricing: PublicSettings['customModelPricing'];
      taskId: string;
    }>(
      {
        kind: 'batch',
        tabId,
        origin: providerOrigin,
        timeoutMs: LLM_STREAM_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS,
      },
      async (task) => {
        await ensureDnrReady(loadPublicSettings);
        const staleAfterDnr = await requireContentDocCurrent(ctx);
        if (staleAfterDnr && !staleAfterDnr.ok) {
          throw new AppError('STALE_DOCUMENT', staleAfterDnr.error);
        }
        if (task.signal.aborted) {
          throw new LlmError('ABORTED', '翻译任务已取消。');
        }
        const effectiveContextBefore = buildEffectiveBatchContext(
          message.contextBefore,
          message.texts,
          prepared.missingIndices,
          hitEval.seedableCachedMap,
          undefined,
          {
            layers: {
              articleDomain: prepared.articleDomain,
              pageTopic: message.pageTitle,
            },
            resolvedTerms: prepared.matchedTerms,
          },
        );
        const messages = buildSectionedBatchMessages(
          prepared.missingTexts,
          message.pageTitle,
          prepared.translationStyle,
          effectiveContextBefore,
        );
        const maxOutputTokens = resolveTaskMaxOutputTokens('TRANSLATE_BATCH', provider);
        const decision = await admitBillableSend({
          config: pub.budgetConfig,
          provider,
          customPricing: pub.customModelPricing,
          kind: 'TRANSLATE_BATCH',
          pageUrl,
          messages,
          requestedMaxTokens: maxOutputTokens,
        });
        if (!decision.allowed) {
          throw new AppError('BUDGET_EXCEEDED', decision.error);
        }
        if (task.signal.aborted) {
          await settleBillableSend({
            attemptId: decision.attemptId,
            actualTokens: 0,
            actualCostUsd: 0,
            unknownOutcome: false,
          }).catch(() => {});
          throw new LlmError('ABORTED', '翻译任务已取消。');
        }

        const attemptLifecycle = createAttemptLifecycle({
          initialAttemptId: decision.attemptId,
          parentOperationId: decision.attemptId,
          provider,
          messages,
          maxOutputTokens,
          kind: 'TRANSLATE_BATCH',
          pageUrl,
          pageTitle: message.pageTitle,
          customModelPricing: pub.customModelPricing,
          budgetConfig: pub.budgetConfig,
          preferLiveSettings: true,
          signal: task.signal,
          checkPreRetry: async () => {
            if (task.signal.aborted) {
              throw new LlmError('ABORTED', '翻译任务已取消。');
            }
            if (Date.now() >= rpcDeadlineAtMs) {
              throw new LlmError('TIMEOUT', '后台任务执行超时，请稍后重试。');
            }
            const stalePreRetry = await requireContentDocCurrent(ctx);
            if (stalePreRetry && !stalePreRetry.ok) {
              throw new AppError('STALE_DOCUMENT', stalePreRetry.error);
            }
            await assertProviderOriginPermitted(provider.baseUrl);
          },
        });

        const client = createLlmClient(provider);
        let capturedRawUsage: RawUsage | null = null;
        let capturedFinish: LlmFinishReason = 'unknown';
        let providerConfirmedTerminal = false;
        let attemptSettled = false;
        let handedOff = false;
        try {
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
            onProviderTerminalConfirmed: () => {
              providerConfirmedTerminal = true;
            },
          });
          const persistMeta = await resolveAttemptPersistMeta({
            attemptLifecycle,
            fallbackAttemptId: decision.attemptId,
            fallbackCustomPricing: pub.customModelPricing,
            preferLiveSettings: true,
          });
          handedOff = true;
          return {
            raw: res.text,
            usage: res.usage,
            usageBreakdown: extractUsageBreakdown(capturedRawUsage),
            finishReason: capturedFinish,
            providerConfirmedTerminal,
            attemptId: persistMeta.attemptId ?? null,
            parentOperationId: persistMeta.parentOperationId ?? decision.attemptId,
            retryAttempt: persistMeta.retryAttempt ?? 0,
            customPricing: persistMeta.customPricing,
            taskId: String(task.id),
          };
        } catch (err) {
          const partialErr = err instanceof LlmError && err.partialUsage ? err : null;
          if (partialErr?.partialUsage || prepared.hitCount > 0) {
            const persistMeta = await resolveAttemptPersistMeta({
              attemptLifecycle,
              fallbackAttemptId: decision.attemptId,
              fallbackCustomPricing: pub.customModelPricing,
              preferLiveSettings: true,
            });
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              kind: 'TRANSLATE_BATCH',
              usage: partialErr?.partialUsage ?? ZERO_API_USAGE,
              ...(partialErr?.partialUsage
                ? { usageBreakdown: extractUsageBreakdown(capturedRawUsage) }
                : {}),
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
              partialOrFailed: true,
              ...persistMeta,
              taskId: String(task.id),
            });
            attemptSettled = true;
          }
          throw err;
        } finally {
          if (!handedOff && !attemptSettled) {
            const activeAttemptId = attemptLifecycle.getActiveAttemptMeta().attemptId;
            if (activeAttemptId) {
              await settleBillableSend({
                attemptId: activeAttemptId,
                actualTokens: 0,
                actualCostUsd: 0,
                unknownOutcome: false,
              }).catch(() => {});
            }
          }
        }
      },
    );
  } catch (err) {
    if (
      err instanceof AppError &&
      (err.code === 'BUDGET_EXCEEDED' || err.code === 'STALE_DOCUMENT')
    ) {
      return { ok: false, error: err.message, code: err.code };
    }
    throw err;
  }

  const {
    raw,
    usage,
    usageBreakdown,
    finishReason,
    providerConfirmedTerminal,
    attemptId,
    parentOperationId,
    retryAttempt,
    customPricing: finalCustomPricing,
    taskId,
  } = taskResult;
  let usageSettled = false;
  try {
    const isTruncated = isTruncatedFinish(finishReason);
    const parser = createSectionedTranslationParser(prepared.missingTexts.length);
    parser.pushIncremental(raw);
    const parsedEntries = parser.finalizeDetailed({ truncated: isTruncated });
    const providerBaseFp = makeProviderFingerprint(provider);
    const missingConfirmedTermsByLocal = buildMissingConfirmedTermsByLocal(
      prepared.missingIndices,
      prepared.confirmedTermsByIndex,
    );
    const outcomes = evaluateBatchParsedSections({
      sourceTexts: prepared.missingTexts,
      parsedEntries,
      expectedCount: prepared.missingTexts.length,
      style: prepared.translationStyle,
      providerFingerprint: providerBaseFp,
      isTruncated,
      confirmedTermsByIndex: missingConfirmedTermsByLocal,
    });

    await persistUsage({
      pageUrl,
      pageTitle: message.pageTitle,
      provider,
      customPricing: finalCustomPricing,
      kind: 'TRANSLATE_BATCH',
      usage,
      usageBreakdown,
      cacheHitCount: prepared.hitCount,
      savedEstimatedTokens: prepared.savedEstimatedTokens,
      ...(attemptId ? { attemptId } : {}),
      parentOperationId,
      retryAttempt,
      ...(retryAttempt > 0 ? { isRetry: true } : {}),
      taskId,
      ...(isTruncated ? { partialOrFailed: true } : {}),
    });
    usageSettled = true;

    const staleBeforeRecovery = await requireContentDocCurrent(ctx);
    if (staleBeforeRecovery) {
      return staleBeforeRecovery;
    }

    const recoveryStartedAtMs = Date.now();
    const rpcSignal = new AbortController().signal;
    const recoveryRes = await runSingleRoundBatchRecovery({
      outcomes,
      allTexts: message.texts,
      seedableCachedMap: hitEval.seedableCachedMap,
      missingIndices: prepared.missingIndices,
      missingTexts: prepared.missingTexts,
      contextBefore: message.contextBefore,
      pageUrl,
      pageTitle: message.pageTitle,
      requestedStyle: prepared.translationStyle,
      pubSettings: pub,
      activeSlot: slotName,
      activeProvider: provider,
      budgetConfig: pub.budgetConfig,
      customPricing: finalCustomPricing,
      tabId,
      signal: rpcSignal,
      providerConfirmedTerminal,
      unknownOutcome: Boolean(usage.unknownOutcome),
      isTruncated,
      recoveryStartedAtMs,
      maxBudgetMs: Math.min(
        MAX_RECOVERY_BUDGET_MS,
        Math.max(0, batchStartedAtMs + LLM_STREAM_TIMEOUT_MS - recoveryStartedAtMs),
      ),
      parentOperationId,
      confirmedTermsByIndex: prepared.confirmedTermsByIndex,
      articleDomain: prepared.articleDomain,
      resolvedTerms: prepared.matchedTerms,
      ensureCurrent: async () => (await requireContentDocCurrent(ctx)) === null,
    });

    if (recoveryRes.abortedOrStale) {
      const staleAfterRecovery = await requireContentDocCurrent(ctx);
      if (staleAfterRecovery) {
        return staleAfterRecovery;
      }
    }

    const staleBeforeCommit = await requireContentDocCurrent(ctx);
    if (staleBeforeCommit) {
      return staleBeforeCommit;
    }

    const rpcTranslations = new Array<string>(message.texts.length).fill('');
    const acceptanceTiers = new Array<AcceptanceTier | undefined>(message.texts.length).fill(
      undefined,
    );
    const qualityStatuses = new Array<TranslationQualityStatus | undefined>(
      message.texts.length,
    ).fill(undefined);
    const effectiveStyles = new Array<TranslationStyle | undefined>(message.texts.length).fill(
      undefined,
    );
    const providerFingerprints = new Array<string | undefined>(message.texts.length).fill(
      undefined,
    );

    for (let i = 0; i < message.texts.length; i += 1) {
      const hitTier = hitEval.finalAcceptanceTiers[i];
      if (hitTier !== undefined) {
        rpcTranslations[i] =
          hitTier === 'failed' || hitTier === 'provisional' ? '' : hitEval.finalTranslations[i];
        acceptanceTiers[i] = hitTier;
        qualityStatuses[i] = hitEval.finalQualityStatuses[i];
        effectiveStyles[i] = hitEval.finalEffectiveStyles[i];
        providerFingerprints[i] =
          hitTier === 'failed' ? undefined : hitEval.finalProviderFingerprints[i];
      }
    }

    for (let localIdx = 0; localIdx < prepared.missingTexts.length; localIdx += 1) {
      const outcome = outcomes[localIdx];
      const origIdx = prepared.missingIndices[localIdx];
      const tier = outcome?.result.tier ?? 'failed';
      const status = outcome?.result.status ?? 'failed';
      const effStyle = outcome?.effectiveStyle ?? prepared.translationStyle;
      const publicFp =
        tier === 'failed' || !outcome
          ? undefined
          : toPublicFingerprintFromCanonical(outcome.providerFingerprint, provider);

      acceptanceTiers[origIdx] = tier;
      qualityStatuses[origIdx] = status;
      effectiveStyles[origIdx] = effStyle;
      providerFingerprints[origIdx] = publicFp;
      rpcTranslations[origIdx] =
        !outcome || tier === 'failed' || tier === 'provisional' ? '' : outcome.text;
    }

    const newlyTranslated = collectAcceptedCacheEntries({
      missingTexts: prepared.missingTexts,
      missingIndices: prepared.missingIndices,
      outcomes,
      missingLegacyTexts: prepared.missingLegacyTexts,
      glossarySigs: prepared.glossarySigs,
    });

    if (newlyTranslated.length > 0 || prepared.hitKeys.length > 0) {
      await commitBatchCache({
        pageUrl,
        pageTitle: message.pageTitle,
        provider: cacheProvider,
        translationStyle: prepared.translationStyle,
        hitKeys: prepared.hitKeys,
        newEntries: newlyTranslated,
        bypassCache,
        epochSnap: prepared.epochSnap,
        startGlossaryRevision: prepared.glossaryRevision,
        articleDomain: prepared.articleDomain,
        senderDocKey,
      });
    }

    return {
      ok: true,
      data: {
        translations: rpcTranslations,
        acceptanceTiers,
        qualityStatuses,
        effectiveStyles,
        providerFingerprints,
      },
    };
  } finally {
    if (!usageSettled && attemptId) {
      await settleBillableSend({
        attemptId,
        actualTokens: 0,
        actualCostUsd: 0,
        unknownOutcome: false,
      }).catch(() => {});
    }
  }
}

export async function handleTranslationMessage(
  message: TranslationRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, isTrusted } = scope;

  switch (message.type) {
    case 'TRANSLATE_BATCH':
      return handleTranslateBatchRpc(message, scope);

    case 'GET_PAGE_TRANSLATION_STATE': {
      const resolvedUrl = await resolveScopedReadPageUrl(ctx, message.pageUrl, message.targetTabId);
      if (!resolvedUrl.ok) {
        return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
      }
      const pub = await loadPublicSettings();
      const provider = pub.fastTranslationProvider ?? pub.primaryProvider;
      const translationStyle =
        message.translationStyle ??
        resolveScopedReadingPreference(pub, resolvedUrl.pageUrl).translationStyle;
      const state = resolvedUrl.pageUrl
        ? await getPageTranslationState(resolvedUrl.pageUrl, { ...provider, translationStyle })
        : null;
      if (ctx.kind === 'content') {
        const projected: ContentPageTranslationStateView | null = state
          ? {
              mode: state.mode,
              hasLiveCache: state.hasLiveCache,
              liveCacheCount: state.liveCacheCount,
              matchesActiveProvider: state.matchesActiveProvider,
              updatedAt: state.updatedAt,
            }
          : null;
        return { ok: true, data: projected };
      }
      return { ok: true, data: state };
    }

    case 'SAVE_PAGE_TRANSLATION_STATE': {
      const resolvedUrl = await resolveScopedWritePageUrl(
        ctx,
        message.pageUrl,
        message.expectedPageUrl,
        message.targetTabId,
      );
      if (!resolvedUrl.ok) {
        return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
      }
      const pageUrl = resolvedUrl.pageUrl;
      return runSerializedProfileOp<RuntimeResponse>(async () => {
        const reconciled = await reconcileActiveProfileMetaLocked();
        const hasScopedProfile =
          message.expectedProviderFingerprint !== undefined ||
          message.translationStyle !== undefined ||
          message.expectedProfileGeneration !== undefined;
        if (hasScopedProfile && !matchesExpectedProfile(reconciled, message, pageUrl)) {
          return PROFILE_MISMATCH_ERROR;
        }
        const effectiveStyle =
          message.translationStyle ??
          resolveScopedReadingPreference(reconciled.settings, pageUrl).translationStyle;
        const saved = await savePageTranslationState({
          pageUrl,
          pageTitle: message.pageTitle,
          mode: message.mode,
          provider: {
            ...reconciled.provider,
            translationStyle: effectiveStyle,
          },
          expectedProfileGeneration: reconciled.activeProfileGeneration,
          expectedProfileFingerprint: reconciled.activeProfileFp,
        });
        if (ctx.kind === 'content') {
          return {
            ok: true,
            data: { mode: saved.mode, updatedAt: saved.updatedAt },
          };
        }
        return { ok: true, data: saved };
      });
    }

    case 'CLEAR_PAGE_TRANSLATION_CACHE': {
      const resolvedUrl = await resolveScopedWritePageUrl(
        ctx,
        message.pageUrl,
        message.expectedPageUrl,
        message.targetTabId,
      );
      if (!resolvedUrl.ok) {
        return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
      }
      const pageUrl = resolvedUrl.pageUrl;
      return runSerializedProfileOp<RuntimeResponse>(async () => {
        const hasScopedIntent =
          message.expectedPageUrl !== undefined ||
          message.translationStyle !== undefined ||
          message.expectedProviderFingerprint !== undefined ||
          message.expectedProfileGeneration !== undefined;

        if (!hasScopedIntent) {
          const cleared = await clearPageTranslationCache(pageUrl);
          return { ok: true, data: cleared };
        }

        const reconciled = await reconcileActiveProfileMetaLocked();
        if (!matchesExpectedProfile(reconciled, message, pageUrl)) {
          return PROFILE_MISMATCH_ERROR;
        }
        const effectiveStyle =
          message.translationStyle ??
          resolveScopedReadingPreference(reconciled.settings, pageUrl).translationStyle;

        const cleared = await clearPageTranslationCache(pageUrl, {
          targetBaseProviderFp: reconciled.activeBaseFp,
          translationStyle: effectiveStyle,
          expectedProfileGeneration: reconciled.activeProfileGeneration,
          expectedProfileFingerprint: reconciled.activeProfileFp,
        });
        if (cleared.aborted) {
          return PROFILE_MISMATCH_ERROR;
        }
        return { ok: true, data: cleared };
      });
    }

    case 'CLEAR_ALL_TRANSLATION_CACHE': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      const clearedCount = await clearAllTranslationCache();
      return { ok: true, data: { clearedCount } };
    }

    case 'GET_TRANSLATION_CACHE_STATS': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      const count = await getTranslationCacheCount();
      return { ok: true, data: { count } };
    }
  }
}

export async function handleTranslateBatchStream(
  req: Extract<StreamRequest, { kind: 'TRANSLATE_BATCH' }>,
  pub: PublicSettings,
  contentBoundBatchUrl: string,
  session: StreamSessionContext,
): Promise<void> {
  const { ctx, sender, signal } = session;
  const strictPageBinding = req.expectedPageUrl !== undefined;
  const pageUrl =
    ctx.kind === 'content'
      ? contentBoundBatchUrl
      : resolveAuthoritativePageUrl(req.pageUrl, sender, strictPageBinding);
  const requestedStyle: TranslationStyle =
    req.translationStyle ?? resolveScopedReadingPreference(pub, pageUrl).translationStyle;

  session.setUsageMeta({
    kind: 'TRANSLATE_BATCH',
    pageUrl,
    pageTitle: req.pageTitle,
  });

  // Branch A: Worker-enforced 0-call auto-restore (no secret vault read, no LLM slot, no LLM client)
  if (req.cacheOnly) {
    const pubTranslationProvider = pub.fastTranslationProvider ?? pub.primaryProvider;
    session.setUsageMeta({ provider: pubTranslationProvider });

    if (
      req.expectedProviderFingerprint !== undefined ||
      req.expectedProfileGeneration !== undefined
    ) {
      const canonicalFp = makeProviderFingerprint(pubTranslationProvider);
      const publicFp = makePublicProviderFingerprint(pubTranslationProvider);
      const fpMatches =
        req.expectedProviderFingerprint === undefined ||
        req.expectedProviderFingerprint === canonicalFp ||
        req.expectedProviderFingerprint === publicFp;
      const genMatches =
        req.expectedProfileGeneration === undefined ||
        req.expectedProfileGeneration === pub.profileGeneration;
      if (!fpMatches || !genMatches) {
        session.emitTerminal({
          type: 'ERROR',
          code: 'PROFILE_MISMATCH',
          error: '当前翻译配置已变更，请重试。',
        });
        return;
      }
    }

    const glossaryMeta = await resolveBatchGlossaryMetadata({
      texts: req.texts,
      pageUrl,
      pageTitle: req.pageTitle,
      style: requestedStyle,
      inferredTermSnapshot: req.inferredTermSnapshot,
      articleDomain: req.articleDomain,
    });

    const lookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...pubTranslationProvider, translationStyle: requestedStyle },
      texts: req.texts,
      legacyTexts: req.legacyTexts,
      glossarySigs: glossaryMeta.glossarySigs,
      restrictToPageKeys: true,
    }).catch(() => ({
      translations: {} as Record<number, string>,
      markupFormats: {} as Record<number, TranslationMarkupFormat | undefined>,
      effectiveStyles: {} as Record<number, TranslationStyle>,
      legacyFlags: {} as Record<number, boolean>,
      resolvedIdentities: {} as Record<number, ResolvedTranslationIdentity>,
      hitKeys: [] as string[],
      hitCount: 0,
      matchesActiveProvider: false,
    }));

    if (!(await ensureStreamDocCurrent(session))) return;

    const evaluatedHits = evaluateCachedBatchHits({
      texts: req.texts,
      translations: lookup.translations,
      markupFormats: lookup.markupFormats,
      effectiveStyles: lookup.effectiveStyles,
      legacyFlags: lookup.legacyFlags,
      requestedStyle,
      confirmedTermsByIndex: glossaryMeta.confirmedTermsByIndex,
      resolvedIdentities: lookup.resolvedIdentities,
      fallbackProvider: pubTranslationProvider,
    });
    emitEvaluatedCachedProgress(evaluatedHits, requestedStyle, session.safePost);

    let usage: UsageLogEntry | undefined;
    let usagePersisted: boolean | undefined;
    if (lookup.hitCount > 0) {
      const persisted = await persistUsage({
        pageUrl,
        pageTitle: req.pageTitle,
        provider: pubTranslationProvider,
        customPricing: pub.customModelPricing,
        kind: 'TRANSLATE_BATCH',
        usage: ZERO_API_USAGE,
        cacheHitCount: lookup.hitCount,
        savedEstimatedTokens: computeSavedEstimatedTokens(req.texts, lookup.translations),
      });
      const settledInfo = session.setSettledUsage(persisted);
      usage = settledInfo.usage;
      usagePersisted = settledInfo.usagePersisted;
    }

    if (
      session.abortEarly(
        usage !== undefined && usagePersisted !== undefined
          ? { usage, usagePersisted }
          : undefined,
      )
    ) {
      return;
    }

    session.emitTerminal({
      type: 'DONE',
      payload: {
        fullProse: '',
        translations: evaluatedHits.finalTranslations,
        translationMarkupFormats: evaluatedHits.finalMarkupFormats,
        ...(evaluatedHits.hasAnyEvaluation
          ? {
              translationAcceptanceTiers: evaluatedHits.finalAcceptanceTiers,
              translationQualityStatuses: evaluatedHits.finalQualityStatuses,
              translationEffectiveStyles: evaluatedHits.finalEffectiveStyles,
              translationProviderFingerprints: evaluatedHits.finalProviderFingerprints,
              translationIssues: evaluatedHits.finalIssues,
            }
          : {}),
        ...(usage !== undefined ? { usage, usagePersisted } : {}),
      },
    });
    return;
  }

  // Branch B: Live / forced retranslate
  const batchStartedAtMs = Date.now();
  const senderDocKey = buildSenderDocKey(ctx);
  const navigationGeneration =
    req.navigationGeneration ?? req.inferredTermSnapshot?.navigationGeneration ?? 0;
  const taskKind = resolveTranslationTaskKind({ style: requestedStyle });
  const route = routeModelForTask(pub, taskKind);
  const slotName = route.slot;
  const translationProvider: ProviderConfig | null = await session.resolveLiveProvider(slotName);
  if (!translationProvider) return;
  const cacheProvider = buildCacheAnchorProvider(pub, translationProvider);
  session.setUsageMeta({ provider: translationProvider });

  const hasScopedIntent =
    req.expectedPageUrl !== undefined ||
    req.expectedProviderFingerprint !== undefined ||
    req.expectedProfileGeneration !== undefined;
  const prepared = await prepareBatchTranslation({
    texts: req.texts,
    legacyTexts: req.legacyTexts,
    pageUrl,
    pageTitle: req.pageTitle,
    provider: cacheProvider,
    translationStyle: req.translationStyle ?? (hasScopedIntent ? undefined : requestedStyle),
    bypassCache: Boolean(req.bypassCache),
    expectedPageUrl: req.expectedPageUrl,
    expectedProviderFingerprint: req.expectedProviderFingerprint,
    expectedProfileGeneration: req.expectedProfileGeneration,
    glossaryRevision: req.glossaryRevision,
    inferredTermSnapshot: req.inferredTermSnapshot,
    articleDomain: req.articleDomain,
    navigationGeneration,
    senderDocKey,
    signal,
  });
  if (session.abortEarly()) return;
  if (!prepared) {
    session.emitExternalCancelIfNeeded();
    return;
  }

  if (prepared.rejectedCode) {
    session.emitTerminal({
      type: 'ERROR',
      code: prepared.rejectedCode,
      error: prepared.rejectedError ?? '当前翻译配置已变更，请重试。',
    });
    return;
  }

  const {
    epochSnap,
    translationStyle,
    cachedMap,
    markupFormats,
    effectiveStyles,
    legacyFlags,
    resolvedIdentities,
    hitKeys,
    hitCount,
    savedEstimatedTokens,
    missingIndices,
    missingTexts,
    missingLegacyTexts,
    glossaryRevision,
    glossarySigs,
    confirmedTermsByIndex,
    matchedTerms,
    articleDomain,
  } = prepared;

  const evaluatedHits = evaluateCachedBatchHits({
    texts: req.texts,
    translations: cachedMap,
    markupFormats,
    effectiveStyles,
    legacyFlags,
    requestedStyle: translationStyle,
    confirmedTermsByIndex,
    resolvedIdentities,
    fallbackProvider: translationProvider,
  });
  const {
    finalTranslations,
    finalMarkupFormats,
    finalAcceptanceTiers,
    finalQualityStatuses,
    finalEffectiveStyles,
    finalProviderFingerprints,
    finalIssues,
    seedableCachedMap,
  } = evaluatedHits;

  session.setUsageMeta({
    cacheHitCount: hitCount,
    savedEstimatedTokens,
  });

  if (missingTexts.length === 0) {
    if (!(await ensureStreamDocCurrent(session))) return;
    emitEvaluatedCachedProgress(evaluatedHits, translationStyle, session.safePost);

    if (hitKeys.length > 0) {
      await commitBatchCache({
        pageUrl,
        pageTitle: req.pageTitle,
        provider: cacheProvider,
        translationStyle,
        hitKeys,
        newEntries: [],
        bypassCache: false,
        epochSnap,
        startGlossaryRevision: glossaryRevision,
        clientGlossaryRevision: req.glossaryRevision,
        inferredTermSnapshot: req.inferredTermSnapshot,
        articleDomain,
        navigationGeneration,
        senderDocKey,
      });
    }

    const persisted = await persistUsage({
      pageUrl,
      pageTitle: req.pageTitle,
      provider: translationProvider,
      customPricing: pub.customModelPricing,
      kind: 'TRANSLATE_BATCH',
      usage: ZERO_API_USAGE,
      cacheHitCount: hitCount,
      savedEstimatedTokens,
    });
    const persistedInfo = session.setSettledUsage(persisted);
    if (session.abortEarly(persistedInfo)) return;

    session.emitTerminal({
      type: 'DONE',
      payload: {
        fullProse: '',
        translations: finalTranslations,
        translationMarkupFormats: finalMarkupFormats,
        translationAcceptanceTiers: finalAcceptanceTiers,
        translationQualityStatuses: finalQualityStatuses,
        translationEffectiveStyles: finalEffectiveStyles,
        translationProviderFingerprints: finalProviderFingerprints,
        translationIssues: finalIssues,
        usage: persistedInfo.usage,
        usagePersisted: persistedInfo.usagePersisted,
      },
    });
    return;
  }

  await ensureDnrReady(loadPublicSettings);
  if (session.abortEarly()) return;
  if (!(await ensureStreamDocCurrent(session))) return;
  if (!session.acquireStreamSlot(translationProvider)) return;

  const missingConfirmedTermsByLocal = buildMissingConfirmedTermsByLocal(
    missingIndices,
    confirmedTermsByIndex,
  );
  const effectiveContextBefore = buildEffectiveBatchContext(
    req.contextBefore,
    req.texts,
    missingIndices,
    seedableCachedMap,
    undefined,
    {
      layers: {
        articleDomain,
        pageTopic: req.pageTitle,
      },
      resolvedTerms: matchedTerms,
    },
  );
  const messages = buildSectionedBatchMessages(
    missingTexts,
    req.pageTitle,
    translationStyle,
    effectiveContextBefore,
  );
  const admitted = await session.admitBudget({
    config: pub.budgetConfig,
    provider: translationProvider,
    customPricing: pub.customModelPricing,
    kind: 'TRANSLATE_BATCH',
    pageUrl,
    messages,
  });
  if (!admitted) return;

  const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
  emitEvaluatedCachedProgress(evaluatedHits, translationStyle, session.safePost);

  const translationClient = createLlmClient(translationProvider);
  const providerBaseFp = makeProviderFingerprint(translationProvider);
  const streamPublicFp = makePublicProviderFingerprint(translationProvider);
  const lastEmittedDoneState = new Map<
    number,
    {
      text: string;
      provisional: boolean;
      tier: AcceptanceTier;
      status: TranslationQualityStatus;
      effectiveStyle: TranslationStyle;
      providerFingerprint: string;
      conciseFallback: boolean;
    }
  >();
  const conflictedLocalSet = new Set<number>();
  const lastPartialLenByLocal = new Map<number, number>();
  const sectionParser = createSectionedTranslationParser(missingTexts.length);
  let capturedRawUsage: RawUsage | null = null;
  let finishReason: LlmFinishReason = 'unknown';
  let providerConfirmedTerminal = false;
  let sawDelta = false;

  let fullRaw = '';
  let usage: TokenUsage;
  try {
    const streamRes = route.shouldStream
      ? await translationClient.streamChatWithUsage(messages, {
          signal,
          temperature: 0.2,
          maxTokens: admitted.maxOutputTokens,
          ...(attemptLifecycle ? { attemptLifecycle } : {}),
          onUsage: (u) => {
            capturedRawUsage = u;
          },
          onFinish: (reason) => {
            finishReason = reason;
          },
          onProviderTerminalConfirmed: () => {
            providerConfirmedTerminal = true;
          },
          onDelta: (chunk) => {
            sawDelta = true;
            const parsed = sectionParser.pushIncremental(chunk);

            for (const conflictLocalIdx of parsed.newlyConflicted) {
              conflictedLocalSet.add(conflictLocalIdx);
              const prevEmitted = lastEmittedDoneState.get(conflictLocalIdx);
              const conflictedText = parsed.completed[conflictLocalIdx] ?? prevEmitted?.text ?? '';
              if (conflictedText || prevEmitted) {
                const origIdx = missingIndices[conflictLocalIdx];
                lastEmittedDoneState.set(conflictLocalIdx, {
                  text: conflictedText,
                  provisional: true,
                  tier: 'provisional',
                  status: 'potential_ambiguity',
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                  conciseFallback: false,
                });
                session.safePost({
                  type: 'BATCH_PROGRESS',
                  index: origIdx,
                  text: conflictedText,
                  done: true,
                  markupFormat: 'v1-hl',
                  provisional: true,
                  acceptanceTier: 'provisional',
                  qualityStatus: 'potential_ambiguity',
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                });
              }
            }

            for (const item of parsed.newlyCompleted) {
              const localIdx = item.index;
              if (lastEmittedDoneState.has(localIdx)) continue;
              const origIdx = missingIndices[localIdx];
              const isConflicted =
                conflictedLocalSet.has(localIdx) || sectionParser.getConflictedIndices().has(localIdx);
              const expectedTerms = missingConfirmedTermsByLocal[localIdx];
              const evalRes = evaluateSectionAcceptance({
                sourceText: missingTexts[localIdx] ?? '',
                translationText: item.text,
                expectedCount: missingTexts.length,
                style: translationStyle,
                alignmentSource: 'section_marker',
                lateDuplicateConflict: isConflicted,
                ...(expectedTerms && expectedTerms.length > 0 ? { confirmedTerms: expectedTerms } : {}),
              });
              if (evalRes.accepted && !isConflicted) {
                lastEmittedDoneState.set(localIdx, {
                  text: item.text,
                  provisional: false,
                  tier: 'accepted',
                  status: evalRes.status,
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                  conciseFallback: false,
                });
                session.safePost({
                  type: 'BATCH_PROGRESS',
                  index: origIdx,
                  text: item.text,
                  done: true,
                  markupFormat: 'v1-hl',
                  provisional: false,
                  acceptanceTier: 'accepted',
                  qualityStatus: evalRes.status,
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                });
              } else if (item.text.trim().length > 0) {
                lastEmittedDoneState.set(localIdx, {
                  text: item.text,
                  provisional: true,
                  tier: 'provisional',
                  status: evalRes.status,
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                  conciseFallback: false,
                });
                session.safePost({
                  type: 'BATCH_PROGRESS',
                  index: origIdx,
                  text: item.text,
                  done: true,
                  markupFormat: 'v1-hl',
                  provisional: true,
                  acceptanceTier: 'provisional',
                  qualityStatus: evalRes.status,
                  effectiveStyle: translationStyle,
                  providerFingerprint: streamPublicFp,
                });
              }
            }

            if (parsed.partialIndex !== null && !lastEmittedDoneState.has(parsed.partialIndex)) {
              const prevLen = lastPartialLenByLocal.get(parsed.partialIndex);
              if (shouldEmitPartialProgress(parsed.partialLength, prevLen)) {
                const partialText = parsed.readPartialText();
                if (partialText) {
                  lastPartialLenByLocal.set(parsed.partialIndex, partialText.length);
                  session.safePost({
                    type: 'BATCH_PROGRESS',
                    index: missingIndices[parsed.partialIndex],
                    text: partialText,
                    done: false,
                    markupFormat: 'v1-hl',
                    provisional: true,
                  });
                }
              }
            }
          },
        })
      : await translationClient.chatWithUsage(messages, {
          signal,
          temperature: 0.2,
          maxTokens: admitted.maxOutputTokens,
          ...(attemptLifecycle ? { attemptLifecycle } : {}),
          onUsage: (u) => {
            capturedRawUsage = u;
          },
          onFinish: (reason) => {
            finishReason = reason;
          },
          onProviderTerminalConfirmed: () => {
            providerConfirmedTerminal = true;
          },
        });
    fullRaw = streamRes.text;
    usage = streamRes.usage;
  } catch (streamErr) {
    const isAbortError =
      signal.aborted || (streamErr instanceof LlmError && streamErr.code === 'ABORTED');
    if (!isAbortError && sawDelta) {
      const rescuedParsed = sectionParser.finalizeDetailed({ truncated: true });
      if (Object.keys(rescuedParsed).length > 0) {
        const rescuedOutcomes = evaluateBatchParsedSections({
          sourceTexts: missingTexts,
          parsedEntries: rescuedParsed,
          expectedCount: missingTexts.length,
          style: translationStyle,
          providerFingerprint: providerBaseFp,
          isTruncated: true,
          confirmedTermsByIndex: missingConfirmedTermsByLocal,
        });
        const rescuedEntries = collectAcceptedCacheEntries({
          missingTexts,
          missingIndices,
          outcomes: rescuedOutcomes,
          missingLegacyTexts,
          reqLegacyTexts: req.legacyTexts,
          glossarySigs,
        });
        if (rescuedEntries.length > 0) {
          const canRescueCommit =
            !signal.aborted &&
            (ctx.kind !== 'content' || (await requireContentDocCurrent(ctx)) === null);
          if (canRescueCommit) {
            await commitBatchCache({
              pageUrl,
              pageTitle: req.pageTitle,
              provider: cacheProvider,
              translationStyle,
              hitKeys,
              newEntries: rescuedEntries,
              bypassCache: Boolean(req.bypassCache),
              epochSnap,
              startGlossaryRevision: glossaryRevision,
              clientGlossaryRevision: req.glossaryRevision,
              inferredTermSnapshot: req.inferredTermSnapshot,
              articleDomain,
              navigationGeneration,
              senderDocKey,
            }).catch(() => {});
          }
        }
      }
    }
    throw streamErr;
  }

  if (!sawDelta && fullRaw) {
    sectionParser.pushIncremental(fullRaw);
  }
  const isTruncated = isTruncatedFinish(finishReason);
  const parsedEntries = sectionParser.finalizeDetailed({ truncated: isTruncated });
  const outcomes = evaluateBatchParsedSections({
    sourceTexts: missingTexts,
    parsedEntries,
    expectedCount: missingTexts.length,
    style: translationStyle,
    providerFingerprint: providerBaseFp,
    isTruncated,
    confirmedTermsByIndex: missingConfirmedTermsByLocal,
  });

  // Always persist spent tokens before emitting DONE, even if epoch changed
  const streamPersistMeta = await resolveAttemptPersistMeta({
    attemptLifecycle,
    fallbackAttemptId: admitted.attemptId,
    fallbackCustomPricing: pub.customModelPricing,
    preferLiveSettings: true,
  });
  const persisted = await persistUsage({
    pageUrl,
    pageTitle: req.pageTitle,
    provider: translationProvider,
    kind: 'TRANSLATE_BATCH',
    usage,
    usageBreakdown: extractUsageBreakdown(capturedRawUsage),
    cacheHitCount: hitCount,
    savedEstimatedTokens,
    ...streamPersistMeta,
    ...(isTruncated ? { partialOrFailed: true } : {}),
  });
  const persistedInfo = session.setSettledUsage(persisted);
  if (session.abortEarly(persistedInfo)) return;
  if (!(await ensureStreamDocCurrent(session))) return;

  const recoveryStartedAtMs = Date.now();
  const recoveryRes = await runSingleRoundBatchRecovery({
    outcomes,
    allTexts: req.texts,
    seedableCachedMap,
    missingIndices,
    missingTexts,
    contextBefore: req.contextBefore,
    pageUrl,
    pageTitle: req.pageTitle,
    requestedStyle: translationStyle,
    pubSettings: pub,
    activeSlot: slotName,
    activeProvider: translationProvider,
    budgetConfig: pub.budgetConfig,
    customPricing: streamPersistMeta.customPricing,
    tabId: ctx.kind === 'content' || ctx.kind === 'study' ? ctx.tabId : undefined,
    signal,
    providerConfirmedTerminal,
    unknownOutcome: Boolean(usage.unknownOutcome),
    isTruncated,
    recoveryStartedAtMs,
    maxBudgetMs: Math.min(
      MAX_RECOVERY_BUDGET_MS,
      Math.max(0, batchStartedAtMs + LLM_STREAM_TIMEOUT_MS - recoveryStartedAtMs),
    ),
    parentOperationId: streamPersistMeta.parentOperationId ?? admitted.attemptId,
    confirmedTermsByIndex,
    articleDomain,
    resolvedTerms: matchedTerms,
    ensureCurrent: async () =>
      !signal.aborted &&
      (ctx.kind !== 'content' || (await requireContentDocCurrent(ctx)) === null),
  });

  if (recoveryRes.abortedOrStale) {
    if (session.abortEarly(persistedInfo)) return;
    if (!(await ensureStreamDocCurrent(session))) return;
  }

  for (let localIdx = 0; localIdx < missingTexts.length; localIdx += 1) {
    const outcome = outcomes[localIdx];
    const origIdx = missingIndices[localIdx];
    const softDegraded = isSoftDegradableFailedOutcome(outcome.result, outcome.text);
    const tier: AcceptanceTier = softDegraded ? 'provisional' : outcome.result.tier;
    const status: TranslationQualityStatus = softDegraded
      ? 'potential_ambiguity'
      : outcome.result.status;
    finalAcceptanceTiers[origIdx] = tier;
    finalQualityStatuses[origIdx] = status;
    finalEffectiveStyles[origIdx] = outcome.effectiveStyle;
    if (outcome.result.issues.length > 0) {
      finalIssues[origIdx] = outcome.result.issues;
    }

    const prevEmitted = lastEmittedDoneState.get(localIdx);

    if (tier === 'failed') {
      finalTranslations[origIdx] = '';
      finalMarkupFormats[origIdx] = undefined;
      finalProviderFingerprints[origIdx] = undefined;
      if (!prevEmitted || prevEmitted.provisional || prevEmitted.tier !== 'failed' || prevEmitted.text !== '') {
        session.safePost({
          type: 'BATCH_PROGRESS',
          index: origIdx,
          text: '',
          done: true,
          markupFormat: undefined,
          provisional: false,
          acceptanceTier: 'failed',
          qualityStatus: status,
          effectiveStyle: outcome.effectiveStyle,
        });
      }
      continue;
    }

    const publicFp = toPublicFingerprintFromCanonical(
      outcome.providerFingerprint,
      translationProvider,
    );
    finalProviderFingerprints[origIdx] = publicFp;

    const isProvisional = tier === 'provisional';
    finalTranslations[origIdx] = outcome.text;
    finalMarkupFormats[origIdx] = outcome.markupFormat;

    const needsProgressEmit =
      !prevEmitted ||
      prevEmitted.provisional !== isProvisional ||
      prevEmitted.tier !== tier ||
      prevEmitted.status !== status ||
      prevEmitted.text !== outcome.text ||
      prevEmitted.effectiveStyle !== outcome.effectiveStyle ||
      prevEmitted.providerFingerprint !== publicFp ||
      prevEmitted.conciseFallback !== outcome.conciseFallback;

    if (needsProgressEmit) {
      session.safePost({
        type: 'BATCH_PROGRESS',
        index: origIdx,
        text: outcome.text,
        done: true,
        markupFormat: outcome.markupFormat,
        provisional: isProvisional,
        acceptanceTier: tier,
        qualityStatus: status,
        effectiveStyle: outcome.effectiveStyle,
        providerFingerprint: publicFp,
        ...(outcome.conciseFallback ? { conciseFallback: true } : {}),
      });
    }
  }

  const newlyTranslated = collectAcceptedCacheEntries({
    missingTexts,
    missingIndices,
    outcomes,
    missingLegacyTexts,
    reqLegacyTexts: req.legacyTexts,
    glossarySigs,
  });

  if (newlyTranslated.length > 0 || hitKeys.length > 0) {
    await commitBatchCache({
      pageUrl,
      pageTitle: req.pageTitle,
      provider: cacheProvider,
      translationStyle,
      hitKeys,
      newEntries: newlyTranslated,
      bypassCache: Boolean(req.bypassCache),
      epochSnap,
      startGlossaryRevision: glossaryRevision,
      clientGlossaryRevision: req.glossaryRevision,
      inferredTermSnapshot: req.inferredTermSnapshot,
      articleDomain,
      navigationGeneration,
      senderDocKey,
    });
  }

  if (session.abortEarly(persistedInfo)) return;

  session.emitTerminal({
    type: 'DONE',
    payload: {
      fullProse: fullRaw,
      translations: finalTranslations,
      translationMarkupFormats: finalMarkupFormats,
      translationAcceptanceTiers: finalAcceptanceTiers,
      translationQualityStatuses: finalQualityStatuses,
      translationEffectiveStyles: finalEffectiveStyles,
      translationProviderFingerprints: finalProviderFingerprints,
      translationIssues: finalIssues,
      usage: persistedInfo.usage,
      usagePersisted: persistedInfo.usagePersisted && recoveryRes.usagePersisted,
    },
  });
}

export async function handleQuickTranslateStream(
  req: Extract<StreamRequest, { kind: 'QUICK_TRANSLATE' }>,
  pub: PublicSettings,
  session: StreamSessionContext,
): Promise<void> {
  const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
  const translationStyle: TranslationStyle =
    req.translationStyle ?? resolveScopedReadingPreference(pub, pageUrl).translationStyle;
  session.setUsageMeta({
    kind: 'QUICK_TRANSLATE',
    pageUrl,
    pageTitle: req.sourceTitle,
  });

  const taskKind = resolveTranslationTaskKind({ style: translationStyle });
  const route = routeModelForTask(pub, taskKind);
  const translationProvider = await session.resolveLiveProvider(route.slot);
  if (!translationProvider) return;
  session.setUsageMeta({ provider: translationProvider });

  await ensureDnrReady(loadPublicSettings);
  if (session.abortEarly()) return;
  if (!(await ensureStreamDocCurrent(session))) return;
  if (!session.acquireStreamSlot(translationProvider)) return;

  const messages = buildQuickTranslateMessages({
    text: req.text,
    paragraph: req.paragraph,
    sourceTitle: req.sourceTitle,
    translationStyle,
  });
  const admitted = await session.admitBudget({
    config: pub.budgetConfig,
    provider: translationProvider,
    customPricing: pub.customModelPricing,
    kind: 'QUICK_TRANSLATE',
    pageUrl,
    messages,
  });
  if (!admitted) return;

  const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
  const translationClient = createLlmClient(translationProvider);
  let full = '';
  let lastEmittedQuick = '';
  let capturedRawUsage: RawUsage | null = null;
  let finishReason: LlmFinishReason = 'unknown';
  const quickRes = route.shouldStream
    ? await translationClient.streamChatWithUsage(messages, {
        signal: session.signal,
        temperature: 0.2,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          capturedRawUsage = u;
        },
        onFinish: (reason) => {
          finishReason = reason;
        },
        onDelta: (delta) => {
          full += delta;
          const nextProse = stripQuickTranslateWrappers(full, { streaming: true });
          if (nextProse && nextProse !== lastEmittedQuick) {
            lastEmittedQuick = nextProse;
            session.safePost({ type: 'DELTA', prose: nextProse });
          }
        },
      })
    : await translationClient.chatWithUsage(messages, {
        signal: session.signal,
        temperature: 0.2,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          capturedRawUsage = u;
        },
        onFinish: (reason) => {
          finishReason = reason;
        },
      });
  if (!route.shouldStream) {
    full = quickRes.text;
  }
  const { usage } = quickRes;

  const cleanedProse = stripQuickTranslateWrappers(full, { streaming: false });
  const quickPersistMeta = await resolveAttemptPersistMeta({
    attemptLifecycle,
    fallbackAttemptId: admitted.attemptId,
    fallbackCustomPricing: pub.customModelPricing,
    preferLiveSettings: true,
  });
  const persisted = await persistUsage({
    pageUrl,
    pageTitle: req.sourceTitle,
    provider: translationProvider,
    kind: 'QUICK_TRANSLATE',
    usage,
    usageBreakdown: extractUsageBreakdown(capturedRawUsage),
    ...quickPersistMeta,
    ...(isTruncatedFinish(finishReason) ? { partialOrFailed: true } : {}),
  });
  const persistedInfo = session.setSettledUsage(persisted);
  if (session.abortEarly(persistedInfo)) return;

  session.emitTerminal({
    type: 'DONE',
    payload: {
      fullProse: cleanedProse,
      usage: persistedInfo.usage,
      usagePersisted: persistedInfo.usagePersisted,
    },
  });
}
