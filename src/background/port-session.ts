import { LlmError } from '../llm/types';
import { AppError } from '../shared/errors';
import type { LlmAttemptLifecycle } from '../shared/types/llm';
import type { StreamEvent, StreamRequest } from '../shared/types/messages';
import type { ProviderConfig, Settings } from '../shared/types/settings';
import type { UsageLogEntry, UsageRequestKind } from '../shared/types/usage';
import { LLM_STREAM_TIMEOUT_MS } from '../shared/validation/limits';
import { validateStreamRequest } from '../shared/validation/runtime-schemas';
import { resolveRuntimeProviderConfig } from '../storage/settings-store';
import type {
  AdmitStreamBudgetParams,
  StreamSessionContext,
  StreamUsageMetaPatch,
  UsageSettledInfo,
} from './services/page-scope';
import {
  admitBillableSend,
  assertProviderOriginPermitted,
  createAttemptLifecycle,
  resolveTaskMaxOutputTokens,
  settleBillableSend,
} from './budget-guard';
import { defaultTaskManager, TASK_DEADLINE_GRACE_MS } from './tasks/task-manager';
import {
  classifySender,
  isDocumentCurrentForTab,
  resolveAuthoritativePageUrl,
} from './trust';
import { persistUsage, ZERO_API_USAGE } from './usage-accounting';

const TASK_CANCELLED_MESSAGE = '当前任务因权限变更或标签页状态变化已取消。';

interface ActivePortRequestState {
  token: number;
  callerCancelled: boolean;
  controller: AbortController;
}

export type StreamPortHandler = (req: StreamRequest, session: StreamSessionContext) => Promise<void>;

export function runPortSession(port: chrome.runtime.Port, handler: StreamPortHandler): void {
  const sender = port.sender;
  const ctx = classifySender(sender);
  if (ctx.kind === 'untrusted') {
    try {
      port.postMessage({
        type: 'ERROR',
        code: 'FORBIDDEN',
        error: '无权连接流式通道。',
      } satisfies StreamEvent);
    } catch {
      // Ignore post failure on already-closed port
    }
    try {
      port.disconnect();
    } catch {
      // Ignore disconnect failure
    }
    return;
  }

  const isTrusted = ctx.kind === 'popup' || ctx.kind === 'study';
  const senderTabId = ctx.kind === 'popup' ? undefined : ctx.tabId;

  let activeRequestToken = 0;
  let activeRequestState: ActivePortRequestState | null = null;
  let slotRelease: (() => void) | null = null;
  let disconnected = false;

  const releaseActiveSlot = () => {
    if (slotRelease) {
      const fn = slotRelease;
      slotRelease = null;
      fn();
    }
  };

  const resolveStreamPageUrl = (payloadUrl?: string): string =>
    resolveAuthoritativePageUrl(payloadUrl, sender, ctx.kind === 'content');

  const safePost = (event: StreamEvent) => {
    if (disconnected) return;
    try {
      port.postMessage(event);
    } catch {
      disconnected = true;
    }
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    if (activeRequestState) {
      activeRequestState.callerCancelled = true;
      activeRequestState.controller.abort();
    }
    releaseActiveSlot();
  });

  port.onMessage.addListener((rawMsg: unknown) => {
    if (activeRequestState) {
      activeRequestState.callerCancelled = true;
      activeRequestState.controller.abort();
      activeRequestState = null;
    }
    releaseActiveSlot();

    let validated: ReturnType<typeof validateStreamRequest>;
    try {
      validated = validateStreamRequest(rawMsg);
    } catch {
      safePost({
        type: 'ERROR',
        code: 'INVALID_PAYLOAD',
        error: '流式请求格式无效。',
      });
      return;
    }

    if (!validated.ok) {
      safePost({
        type: 'ERROR',
        code: validated.code,
        error: validated.error,
      });
      return;
    }

    const req = validated.value;
    const myRequestToken = ++activeRequestToken;
    const currentController = new AbortController();
    const myRequestState: ActivePortRequestState = {
      token: myRequestToken,
      callerCancelled: false,
      controller: currentController,
    };
    activeRequestState = myRequestState;
    const signal = currentController.signal;

    void (async () => {
      const streamDeadlineMs = LLM_STREAM_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS;
      const reqState: {
        activeKind: UsageRequestKind;
        activeProvider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> | null;
        activeCustomPricing: Settings['customModelPricing'];
        activePageUrl: string;
        activePageTitle: string;
        activeCacheHitCount: number;
        activeSavedEstimatedTokens: number;
        activeAttemptId: string | null;
        activeAttemptLifecycle: LlmAttemptLifecycle | null;
        deadlineAtMs: number;
        settledUsage: { entry: UsageLogEntry; persisted: boolean } | null;
        mySlotRelease: (() => void) | null;
        terminalEmitted: boolean;
      } = {
        activeKind: req.kind,
        activeProvider: null,
        activeCustomPricing: {},
        activePageUrl: '',
        activePageTitle: '',
        activeCacheHitCount: 0,
        activeSavedEstimatedTokens: 0,
        activeAttemptId: null,
        activeAttemptLifecycle: null,
        deadlineAtMs: Date.now() + streamDeadlineMs,
        settledUsage: null,
        mySlotRelease: null,
        terminalEmitted: false,
      };

      const emitTerminal = (event: StreamEvent): void => {
        if (reqState.terminalEmitted) return;
        reqState.terminalEmitted = true;
        safePost(event);
      };

      let preSlotTimeoutId: ReturnType<typeof setTimeout> | undefined;
      const clearPreSlotTimeout = (): void => {
        if (preSlotTimeoutId !== undefined) {
          clearTimeout(preSlotTimeoutId);
          preSlotTimeoutId = undefined;
        }
      };
      const emitDeadlineTimeout = (message = '后台任务执行超时，请稍后重试。'): void => {
        if (
          !disconnected &&
          !myRequestState.callerCancelled &&
          activeRequestState?.token === myRequestToken
        ) {
          emitTerminal({
            type: 'ERROR',
            code: 'TASK_TIMEOUT',
            error: message,
          });
        }
      };

      preSlotTimeoutId = setTimeout(() => {
        preSlotTimeoutId = undefined;
        try {
          currentController.abort();
        } catch {
          // Ignore abort listener exceptions
        }
        emitDeadlineTimeout();
      }, streamDeadlineMs);
      signal.addEventListener('abort', clearPreSlotTimeout, { once: true });

      const emitExternalCancelIfNeeded = (usageInfo?: UsageSettledInfo): void => {
        if (
          !disconnected &&
          !myRequestState.callerCancelled &&
          activeRequestState?.token === myRequestToken
        ) {
          emitTerminal({
            type: 'ERROR',
            code: 'TASK_CANCELLED',
            error: TASK_CANCELLED_MESSAGE,
            ...(usageInfo
              ? { usage: usageInfo.usage, usagePersisted: usageInfo.usagePersisted }
              : {}),
          });
        }
      };

      const abortEarly = (usageInfo?: UsageSettledInfo): boolean => {
        if (!disconnected && !signal.aborted) return false;
        if (signal.aborted) {
          emitExternalCancelIfNeeded(usageInfo);
        }
        return true;
      };

      const acquireStreamSlot = (provider: ProviderConfig): boolean => {
        if (abortEarly()) return false;
        clearPreSlotTimeout();
        const providerOrigin = new URL(provider.baseUrl).origin;
        let acquiredRelease: (() => void) | null = null;
        const acquired = defaultTaskManager.acquireTask({
          kind: 'stream',
          tabId: senderTabId,
          origin: providerOrigin,
          controller: currentController,
          timeoutMs: streamDeadlineMs,
          onTimeout: (timeoutErr) => {
            if (reqState.mySlotRelease === acquiredRelease) {
              reqState.mySlotRelease = null;
            }
            if (slotRelease === acquiredRelease) {
              slotRelease = null;
            }
            emitDeadlineTimeout(timeoutErr.message);
          },
        });
        if (!acquired.ok) {
          emitTerminal({
            type: 'ERROR',
            code: acquired.code,
            error: acquired.error,
          });
          return false;
        }
        acquiredRelease = acquired.task.release;
        reqState.mySlotRelease = acquired.task.release;
        reqState.deadlineAtMs = Date.now() + streamDeadlineMs;
        if (activeRequestState?.token === myRequestToken) {
          slotRelease = acquired.task.release;
        }
        return true;
      };

      const resolveLiveProvider = async (
        slotName: 'primary' | 'fast',
      ): Promise<ProviderConfig | null> => {
        const resolved = await resolveRuntimeProviderConfig(slotName);
        if (abortEarly()) return null;
        if (!resolved.ok) {
          emitTerminal({
            type: 'ERROR',
            code: resolved.code,
            error: resolved.error,
          });
          return null;
        }
        if (!resolved.provider) {
          emitTerminal({
            type: 'ERROR',
            code: 'MISSING_CONFIG',
            error: '请先在“安静书房 → 模型设置”中配置模型接口。',
          });
          return null;
        }
        return resolved.provider;
      };

      const releaseUnsettledBudget = async (): Promise<void> => {
        const attemptId =
          reqState.activeAttemptLifecycle?.getActiveAttemptId() ?? reqState.activeAttemptId;
        if (!attemptId) return;
        reqState.activeAttemptLifecycle = null;
        reqState.activeAttemptId = null;
        await settleBillableSend({
          attemptId,
          actualTokens: 0,
          actualCostUsd: 0,
          unknownOutcome: false,
        }).catch(() => {});
      };

      const admitBudget = async (
        params: AdmitStreamBudgetParams,
      ): Promise<{
        attemptId: string;
        maxOutputTokens: number;
        attemptLifecycle: LlmAttemptLifecycle;
      } | null> => {
        if (abortEarly()) return null;
        await releaseUnsettledBudget();
        const maxOutputTokens = resolveTaskMaxOutputTokens(
          params.kind,
          params.provider,
          params.requestedMaxTokens,
        );
        const decision = await admitBillableSend({
          ...params,
          requestedMaxTokens: maxOutputTokens,
        });
        if (abortEarly()) {
          if (decision.allowed) {
            await settleBillableSend({
              attemptId: decision.attemptId,
              actualTokens: 0,
              actualCostUsd: 0,
              unknownOutcome: false,
            }).catch(() => {});
          }
          return null;
        }
        if (!decision.allowed) {
          emitTerminal({
            type: 'ERROR',
            code: 'BUDGET_EXCEEDED',
            error: decision.error,
          });
          return null;
        }
        const attemptLifecycle = createAttemptLifecycle({
          initialAttemptId: decision.attemptId,
          parentOperationId: decision.attemptId,
          provider: params.provider,
          messages: params.messages,
          maxOutputTokens,
          kind: params.kind,
          pageUrl: params.pageUrl,
          customModelPricing: params.customPricing,
          budgetConfig: params.config,
          signal,
          checkPreRetry: async () => {
            if (disconnected || myRequestState.callerCancelled || signal.aborted) {
              throw new LlmError('ABORTED', '请求已取消。');
            }
            if (Date.now() >= reqState.deadlineAtMs) {
              throw new LlmError('TIMEOUT', '后台任务执行超时，请稍后重试。');
            }
            if (
              ctx.kind === 'content' &&
              !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))
            ) {
              throw new AppError('STALE_DOCUMENT', '当前页面文档已过期，请刷新页面后重试。');
            }
            await assertProviderOriginPermitted(params.provider.baseUrl);
          },
        });
        reqState.activeAttemptId = decision.attemptId;
        reqState.activeAttemptLifecycle = attemptLifecycle;
        return {
          attemptId: decision.attemptId,
          maxOutputTokens,
          attemptLifecycle,
        };
      };

      const setUsageMeta = (patch: StreamUsageMetaPatch): void => {
        if (patch.kind !== undefined) reqState.activeKind = patch.kind;
        if (patch.provider !== undefined) reqState.activeProvider = patch.provider;
        if (patch.customPricing !== undefined) reqState.activeCustomPricing = patch.customPricing;
        if (patch.pageUrl !== undefined) reqState.activePageUrl = patch.pageUrl;
        if (patch.pageTitle !== undefined) reqState.activePageTitle = patch.pageTitle;
        if (patch.cacheHitCount !== undefined) reqState.activeCacheHitCount = patch.cacheHitCount;
        if (patch.savedEstimatedTokens !== undefined) {
          reqState.activeSavedEstimatedTokens = patch.savedEstimatedTokens;
        }
      };

      const setSettledUsage = (settled: {
        entry: UsageLogEntry;
        persisted: boolean;
      }): UsageSettledInfo => {
        reqState.settledUsage = settled;
        reqState.activeAttemptLifecycle = null;
        reqState.activeAttemptId = null;
        return { usage: settled.entry, usagePersisted: settled.persisted };
      };

      const session: StreamSessionContext = {
        ctx,
        sender,
        isTrusted,
        signal,
        resolveStreamPageUrl,
        safePost,
        emitTerminal,
        abortEarly,
        emitExternalCancelIfNeeded,
        acquireStreamSlot,
        resolveLiveProvider,
        admitBudget,
        releaseUnsettledBudget,
        setUsageMeta,
        setSettledUsage,
      };

      try {
        await handler(req, session);
      } catch (err) {
        let errorUsage: UsageLogEntry | undefined = reqState.settledUsage?.entry;
        let errorUsagePersisted: boolean | undefined = reqState.settledUsage?.persisted;
        const unsettledAttemptId =
          reqState.activeAttemptLifecycle?.getActiveAttemptId() ?? reqState.activeAttemptId;

        if (!reqState.settledUsage && reqState.activeProvider) {
          if (err instanceof LlmError && err.partialUsage) {
            reqState.activeAttemptLifecycle = null;
            reqState.activeAttemptId = null;
            const persisted = await persistUsage({
              pageUrl: reqState.activePageUrl,
              pageTitle: reqState.activePageTitle,
              provider: reqState.activeProvider,
              customPricing: reqState.activeCustomPricing,
              kind: reqState.activeKind,
              usage: err.partialUsage,
              ...(err.usageBreakdown ? { usageBreakdown: err.usageBreakdown } : {}),
              cacheHitCount: reqState.activeCacheHitCount,
              savedEstimatedTokens: reqState.activeSavedEstimatedTokens,
              partialOrFailed: true,
              ...(unsettledAttemptId ? { attemptId: unsettledAttemptId } : {}),
            });
            errorUsage = persisted.entry;
            errorUsagePersisted = persisted.persisted;
          } else if (reqState.activeCacheHitCount > 0) {
            reqState.activeAttemptLifecycle = null;
            reqState.activeAttemptId = null;
            const persisted = await persistUsage({
              pageUrl: reqState.activePageUrl,
              pageTitle: reqState.activePageTitle,
              provider: reqState.activeProvider,
              customPricing: reqState.activeCustomPricing,
              kind: reqState.activeKind,
              usage: ZERO_API_USAGE,
              cacheHitCount: reqState.activeCacheHitCount,
              savedEstimatedTokens: reqState.activeSavedEstimatedTokens,
              partialOrFailed: true,
              ...(unsettledAttemptId ? { attemptId: unsettledAttemptId } : {}),
            });
            errorUsage = persisted.entry;
            errorUsagePersisted = persisted.persisted;
          } else {
            await releaseUnsettledBudget();
          }
        } else {
          await releaseUnsettledBudget();
        }

        if (
          disconnected ||
          myRequestState.callerCancelled ||
          activeRequestState?.token !== myRequestToken
        ) {
          return;
        }

        const usageInfo =
          errorUsage !== undefined && errorUsagePersisted !== undefined
            ? { usage: errorUsage, usagePersisted: errorUsagePersisted }
            : undefined;

        if (signal.aborted || (err instanceof LlmError && err.code === 'ABORTED')) {
          emitExternalCancelIfNeeded(usageInfo);
          return;
        }

        const code =
          err instanceof LlmError
            ? err.code
            : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : 'PROVIDER_ERROR';
        const message = err instanceof Error ? err.message : String(err);
        emitTerminal({
          type: 'ERROR',
          error: message,
          code,
          ...(usageInfo ? usageInfo : {}),
        });
      } finally {
        clearPreSlotTimeout();
        if (activeRequestState?.token === myRequestToken) {
          activeRequestState = null;
        }
        if (reqState.mySlotRelease) {
          const fn = reqState.mySlotRelease;
          reqState.mySlotRelease = null;
          if (slotRelease === fn) {
            slotRelease = null;
          }
          fn();
        }
        await releaseUnsettledBudget();
      }
    })();
  });
}
