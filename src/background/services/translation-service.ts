import { createLlmClient, extractUsageBreakdown } from '../../llm/client';
import { buildQuickTranslateMessages, buildSectionedBatchMessages } from '../../llm/prompts';
import {
  LlmError,
  type LlmFinishReason,
  type RawUsage,
  type TokenUsage,
  type TokenUsageBreakdown,
} from '../../llm/types';
import { AppError } from '../../shared/errors';
import type {
  ContentPageTranslationStateView,
  RuntimeRequest,
  RuntimeResponse,
  StreamEvent,
  StreamRequest,
} from '../../shared/types/messages';
import type {
  ProviderConfig,
  PublicSettings,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../../shared/types/settings';
import type { UsageLogEntry } from '../../shared/types/usage';
import {
  createSectionedTranslationParser,
  finalizeSectionedTranslationStream,
  shouldEmitPartialProgress,
  stripQuickTranslateWrappers,
} from '../../shared/utils/stream-parser';
import { makeProviderFingerprint, normalizePageUrl } from '../../shared/utils/url';
import { LLM_STREAM_TIMEOUT_MS } from '../../shared/validation/limits';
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
  runSerializedProfileOp,
} from '../../storage/settings-store';
import { commitBatchCache, prepareBatchTranslation } from '../batch-cache';
import { buildEffectiveBatchContext } from '../batch-context';
import {
  admitBillableSend,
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

const PROFILE_MISMATCH_ERROR = {
  ok: false,
  error: '当前翻译配置已变更，请重试。',
  code: 'PROFILE_MISMATCH',
} as const;

function matchesExpectedProfile(
  reconciled: Awaited<ReturnType<typeof reconcileActiveProfileMetaLocked>>,
  expected: {
    expectedProviderFingerprint?: string;
    translationStyle?: TranslationStyle;
    expectedProfileGeneration?: number;
  },
): boolean {
  const publicFp = makePublicProviderFingerprint(reconciled.provider);
  const fpMismatch =
    expected.expectedProviderFingerprint !== undefined &&
    expected.expectedProviderFingerprint !== reconciled.activeBaseFp &&
    expected.expectedProviderFingerprint !== publicFp;
  if (fpMismatch) return false;
  if (
    expected.translationStyle !== undefined &&
    expected.translationStyle !== reconciled.activeStyle
  ) {
    return false;
  }
  if (
    expected.expectedProfileGeneration !== undefined &&
    expected.expectedProfileGeneration !== reconciled.settings.profileGeneration
  ) {
    return false;
  }
  return true;
}

function emitCachedBatchProgress(
  texts: string[],
  cachedMap: Record<number, string>,
  markupFormats: Record<number, TranslationMarkupFormat | undefined>,
  safePost: (event: StreamEvent) => void,
): void {
  for (let i = 0; i < texts.length; i++) {
    const cached = cachedMap[i];
    if (cached) {
      safePost({
        type: 'BATCH_PROGRESS',
        index: i,
        text: cached,
        done: true,
        markupFormat: markupFormats[i],
      });
    }
  }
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
    return { ok: true, data: [] };
  }

  const pub = await loadPublicSettings();
  const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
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
  const translationStyle = message.translationStyle ?? pub.translationStyle;
  const bypassCache = Boolean(message.bypassCache);
  const prepared = (await prepareBatchTranslation({
    texts: message.texts,
    pageUrl,
    provider,
    translationStyle,
    bypassCache,
    expectedPageUrl: message.expectedPageUrl,
  }))!;

  if (prepared.rejectedCode) {
    return {
      ok: false,
      error: prepared.rejectedError ?? '当前翻译配置已变更，请重试。',
      code: prepared.rejectedCode,
    };
  }

  if (prepared.missingTexts.length === 0) {
    const staleBeforeCommit = await requireContentDocCurrent(ctx);
    if (staleBeforeCommit) {
      return staleBeforeCommit;
    }
    if (prepared.hitCount > 0) {
      await commitBatchCache({
        pageUrl,
        pageTitle: message.pageTitle,
        provider,
        translationStyle: prepared.translationStyle,
        hitKeys: prepared.hitKeys,
        newEntries: [],
        bypassCache: false,
        epochSnap: prepared.epochSnap,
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
    return { ok: true, data: prepared.finalTranslations };
  }

  const staleBeforeLlm = await requireContentDocCurrent(ctx);
  if (staleBeforeLlm) {
    return staleBeforeLlm;
  }
  const providerOrigin = new URL(provider.baseUrl).origin;
  let taskResult: {
    raw: string;
    usage: TokenUsage;
    usageBreakdown?: TokenUsageBreakdown;
    finishReason: LlmFinishReason;
    attemptId: string;
  };
  try {
    taskResult = await defaultTaskManager.runManagedTask<{
      raw: string;
      usage: TokenUsage;
      usageBreakdown?: TokenUsageBreakdown;
      finishReason: LlmFinishReason;
      attemptId: string;
    }>(
      {
        kind: 'batch',
        tabId: ctx.kind === 'content' || ctx.kind === 'study' ? ctx.tabId : undefined,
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
          prepared.cachedMap,
        );
        const messages = buildSectionedBatchMessages(
          prepared.missingTexts,
          message.pageTitle,
          prepared.translationStyle,
          effectiveContextBefore,
        );
        const decision = await admitBillableSend({
          config: pub.budgetConfig,
          provider,
          customPricing: pub.customModelPricing,
          kind: 'TRANSLATE_BATCH',
          pageUrl,
          messages,
        });
        if (!decision.allowed) {
          throw new AppError('BUDGET_EXCEEDED', decision.error);
        }
        if (task.signal.aborted) {
          await settleBillableSend({
            attemptId: decision.attemptId,
            actualTokens: 0,
            actualCostUsd: 0,
          }).catch(() => {});
          throw new LlmError('ABORTED', '翻译任务已取消。');
        }

        const maxOutputTokens = resolveTaskMaxOutputTokens('TRANSLATE_BATCH', provider);
        const client = createLlmClient(provider);
        let capturedRawUsage: RawUsage | null = null;
        let capturedFinish: LlmFinishReason = 'unknown';
        let attemptSettled = false;
        let handedOff = false;
        try {
          const res = await client.chatWithUsage(messages, {
            temperature: 0.2,
            maxTokens: maxOutputTokens,
            signal: task.signal,
            onUsage: (u) => {
              capturedRawUsage = u;
            },
            onFinish: (reason) => {
              capturedFinish = reason;
            },
          });
          handedOff = true;
          return {
            raw: res.text,
            usage: res.usage,
            usageBreakdown: extractUsageBreakdown(capturedRawUsage),
            finishReason: capturedFinish,
            attemptId: decision.attemptId,
          };
        } catch (err) {
          if (err instanceof LlmError && err.partialUsage) {
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              customPricing: pub.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: err.partialUsage,
              usageBreakdown: extractUsageBreakdown(capturedRawUsage),
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
              partialOrFailed: true,
              attemptId: decision.attemptId,
            });
            attemptSettled = true;
          } else if (prepared.hitCount > 0) {
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              customPricing: pub.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: ZERO_API_USAGE,
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
              partialOrFailed: true,
              attemptId: decision.attemptId,
            });
            attemptSettled = true;
          }
          throw err;
        } finally {
          if (!handedOff && !attemptSettled) {
            await settleBillableSend({
              attemptId: decision.attemptId,
              actualTokens: 0,
              actualCostUsd: 0,
            }).catch(() => {});
          }
        }
      },
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'BUDGET_EXCEEDED') {
      return { ok: false, error: err.message, code: 'BUDGET_EXCEEDED' };
    }
    throw err;
  }

  const { raw, usage, usageBreakdown, finishReason, attemptId } = taskResult;
  let usageSettled = false;
  try {
    const isTruncated = isTruncatedFinish(finishReason);
    const finalMap = isTruncated
      ? (() => {
          const parser = createSectionedTranslationParser(prepared.missingTexts.length);
          parser.pushIncremental(raw);
          return parser.finalize({ truncated: true });
        })()
      : finalizeSectionedTranslationStream(raw, prepared.missingTexts.length);
    const newlyTranslated: Array<{ sourceText: string; translation: string }> = [];

    for (let localIdx = 0; localIdx < prepared.missingTexts.length; localIdx++) {
      const text = finalMap[localIdx];
      if (!text) continue;
      prepared.finalTranslations[prepared.missingIndices[localIdx]] = text;
      newlyTranslated.push({ sourceText: prepared.missingTexts[localIdx], translation: text });
    }

    await persistUsage({
      pageUrl,
      pageTitle: message.pageTitle,
      provider,
      customPricing: pub.customModelPricing,
      kind: 'TRANSLATE_BATCH',
      usage,
      usageBreakdown,
      cacheHitCount: prepared.hitCount,
      savedEstimatedTokens: prepared.savedEstimatedTokens,
      attemptId,
      ...(isTruncated ? { partialOrFailed: true } : {}),
    });
    usageSettled = true;

    await commitBatchCache({
      pageUrl,
      pageTitle: message.pageTitle,
      provider,
      translationStyle: prepared.translationStyle,
      hitKeys: prepared.hitKeys,
      newEntries: newlyTranslated,
      bypassCache,
      epochSnap: prepared.epochSnap,
    });

    return { ok: true, data: prepared.finalTranslations };
  } finally {
    if (!usageSettled) {
      await settleBillableSend({
        attemptId,
        actualTokens: 0,
        actualCostUsd: 0,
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
      const translationStyle = message.translationStyle ?? pub.translationStyle;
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
        if (hasScopedProfile && !matchesExpectedProfile(reconciled, message)) {
          return PROFILE_MISMATCH_ERROR;
        }
        const saved = await savePageTranslationState({
          pageUrl,
          pageTitle: message.pageTitle,
          mode: message.mode,
          provider: {
            ...reconciled.provider,
            translationStyle: reconciled.activeStyle,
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
        if (!matchesExpectedProfile(reconciled, message)) {
          return PROFILE_MISMATCH_ERROR;
        }

        const cleared = await clearPageTranslationCache(pageUrl, {
          targetBaseProviderFp: reconciled.activeBaseFp,
          translationStyle: reconciled.activeStyle,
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
  const requestedStyle: TranslationStyle = req.translationStyle ?? pub.translationStyle;
  const strictPageBinding = req.expectedPageUrl !== undefined;
  const pageUrl =
    ctx.kind === 'content'
      ? contentBoundBatchUrl
      : resolveAuthoritativePageUrl(req.pageUrl, sender, strictPageBinding);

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

    const lookup = await getPageScopedCachedTranslations({
      pageUrl,
      provider: { ...pubTranslationProvider, translationStyle: requestedStyle },
      texts: req.texts,
      legacyTexts: req.legacyTexts,
      restrictToPageKeys: true,
    }).catch(() => ({
      translations: {} as Record<number, string>,
      markupFormats: {} as Record<number, TranslationMarkupFormat | undefined>,
      hitKeys: [] as string[],
      hitCount: 0,
      matchesActiveProvider: false,
    }));

    if (!(await ensureStreamDocCurrent(session))) return;

    const finalTranslations: string[] = new Array(req.texts.length).fill('');
    const finalMarkupFormats: Array<TranslationMarkupFormat | undefined> = new Array(
      req.texts.length,
    ).fill(undefined);
    for (let i = 0; i < req.texts.length; i++) {
      const cached = lookup.translations[i];
      if (cached) {
        finalTranslations[i] = cached;
        finalMarkupFormats[i] = lookup.markupFormats[i];
      }
    }
    emitCachedBatchProgress(req.texts, lookup.translations, lookup.markupFormats, session.safePost);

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
        translations: finalTranslations,
        translationMarkupFormats: finalMarkupFormats,
        ...(usage !== undefined ? { usage, usagePersisted } : {}),
      },
    });
    return;
  }

  // Branch B: Live / forced retranslate
  const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
  const translationProvider: ProviderConfig | null = await session.resolveLiveProvider(slotName);
  if (!translationProvider) return;
  session.setUsageMeta({ provider: translationProvider });

  const prepared = await prepareBatchTranslation({
    texts: req.texts,
    legacyTexts: req.legacyTexts,
    pageUrl,
    provider: translationProvider,
    translationStyle: req.translationStyle,
    bypassCache: Boolean(req.bypassCache),
    expectedPageUrl: req.expectedPageUrl,
    expectedProviderFingerprint: req.expectedProviderFingerprint,
    expectedProfileGeneration: req.expectedProfileGeneration,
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
    hitKeys,
    hitCount,
    savedEstimatedTokens,
    finalTranslations,
    finalMarkupFormats,
    missingIndices,
    missingTexts,
    missingLegacyTexts,
  } = prepared;

  session.setUsageMeta({
    cacheHitCount: hitCount,
    savedEstimatedTokens,
  });

  if (missingTexts.length === 0) {
    if (!(await ensureStreamDocCurrent(session))) return;
    emitCachedBatchProgress(req.texts, cachedMap, markupFormats, session.safePost);

    if (hitKeys.length > 0) {
      await commitBatchCache({
        pageUrl,
        pageTitle: req.pageTitle,
        provider: translationProvider,
        translationStyle,
        hitKeys,
        newEntries: [],
        bypassCache: false,
        epochSnap,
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

  const effectiveContextBefore = buildEffectiveBatchContext(
    req.contextBefore,
    req.texts,
    missingIndices,
    cachedMap,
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

  emitCachedBatchProgress(req.texts, cachedMap, markupFormats, session.safePost);

  const translationClient = createLlmClient(translationProvider);
  const emittedCompleted = new Set<number>();
  const lastPartialLenByLocal = new Map<number, number>();
  const sectionParser = createSectionedTranslationParser(missingTexts.length);
  let capturedRawUsage: RawUsage | null = null;
  let finishReason: LlmFinishReason = 'unknown';
  let sawDelta = false;

  const { text: fullRaw, usage } = await translationClient.streamChatWithUsage(messages, {
    signal,
    temperature: 0.2,
    maxTokens: admitted.maxOutputTokens,
    onUsage: (u) => {
      capturedRawUsage = u;
    },
    onFinish: (reason) => {
      finishReason = reason;
    },
    onDelta: (chunk) => {
      sawDelta = true;
      const parsed = sectionParser.pushIncremental(chunk);

      for (const item of parsed.newlyCompleted) {
        const localIdx = item.index;
        if (!emittedCompleted.has(localIdx)) {
          emittedCompleted.add(localIdx);
          const origIdx = missingIndices[localIdx];
          finalTranslations[origIdx] = item.text;
          finalMarkupFormats[origIdx] = 'v1-hl';
          session.safePost({
            type: 'BATCH_PROGRESS',
            index: origIdx,
            text: item.text,
            done: true,
            markupFormat: 'v1-hl',
          });
        }
      }

      if (parsed.partialIndex !== null && !emittedCompleted.has(parsed.partialIndex)) {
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
            });
          }
        }
      }
    },
  });

  if (!sawDelta && fullRaw) {
    sectionParser.pushIncremental(fullRaw);
  }
  const isTruncated = isTruncatedFinish(finishReason);
  const finalMap = sectionParser.finalize({ truncated: isTruncated });
  const newlyTranslated: Array<{
    sourceText: string;
    translation: string;
    legacyText?: string;
  }> = [];

  for (let localIdx = 0; localIdx < missingTexts.length; localIdx++) {
    const text = finalMap[localIdx];
    if (!text) continue;
    const origIdx = missingIndices[localIdx];
    finalTranslations[origIdx] = text;
    finalMarkupFormats[origIdx] = 'v1-hl';
    const legacyText = missingLegacyTexts?.[localIdx] ?? req.legacyTexts?.[origIdx];
    newlyTranslated.push({
      sourceText: missingTexts[localIdx],
      translation: text,
      ...(legacyText !== undefined ? { legacyText } : {}),
    });
    if (!emittedCompleted.has(localIdx)) {
      emittedCompleted.add(localIdx);
      session.safePost({
        type: 'BATCH_PROGRESS',
        index: origIdx,
        text,
        done: true,
        markupFormat: 'v1-hl',
      });
    }
  }

  // Always persist spent tokens before emitting DONE, even if epoch changed
  const persisted = await persistUsage({
    pageUrl,
    pageTitle: req.pageTitle,
    provider: translationProvider,
    customPricing: pub.customModelPricing,
    kind: 'TRANSLATE_BATCH',
    usage,
    usageBreakdown: extractUsageBreakdown(capturedRawUsage),
    cacheHitCount: hitCount,
    savedEstimatedTokens,
    attemptId: admitted.attemptId,
    ...(isTruncated ? { partialOrFailed: true } : {}),
  });
  const persistedInfo = session.setSettledUsage(persisted);
  if (session.abortEarly(persistedInfo)) return;

  await commitBatchCache({
    pageUrl,
    pageTitle: req.pageTitle,
    provider: translationProvider,
    translationStyle,
    hitKeys,
    newEntries: newlyTranslated,
    bypassCache: Boolean(req.bypassCache),
    epochSnap,
  });

  if (session.abortEarly(persistedInfo)) return;

  session.emitTerminal({
    type: 'DONE',
    payload: {
      fullProse: fullRaw,
      translations: finalTranslations,
      translationMarkupFormats: finalMarkupFormats,
      usage: persistedInfo.usage,
      usagePersisted: persistedInfo.usagePersisted,
    },
  });
}

export async function handleQuickTranslateStream(
  req: Extract<StreamRequest, { kind: 'QUICK_TRANSLATE' }>,
  pub: PublicSettings,
  session: StreamSessionContext,
): Promise<void> {
  const translationStyle: TranslationStyle = req.translationStyle ?? pub.translationStyle;
  const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
  session.setUsageMeta({
    kind: 'QUICK_TRANSLATE',
    pageUrl,
    pageTitle: req.sourceTitle,
  });

  const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
  const translationProvider = await session.resolveLiveProvider(slotName);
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

  const translationClient = createLlmClient(translationProvider);
  let full = '';
  let lastEmittedQuick = '';
  let capturedRawUsage: RawUsage | null = null;
  let finishReason: LlmFinishReason = 'unknown';
  const { usage } = await translationClient.streamChatWithUsage(messages, {
    signal: session.signal,
    temperature: 0.2,
    maxTokens: admitted.maxOutputTokens,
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
  });

  const cleanedProse = stripQuickTranslateWrappers(full, { streaming: false });
  const persisted = await persistUsage({
    pageUrl,
    pageTitle: req.sourceTitle,
    provider: translationProvider,
    customPricing: pub.customModelPricing,
    kind: 'QUICK_TRANSLATE',
    usage,
    usageBreakdown: extractUsageBreakdown(capturedRawUsage),
    attemptId: admitted.attemptId,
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
