import { resolveModelCapabilities } from '../../llm/capabilities';
import { createLlmClient } from '../../llm/client';
import { LlmError } from '../../llm/types';
import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import type { ProviderConfig, PublicSettings } from '../../shared/types/settings';
import { LLM_DIAGNOSTIC_TIMEOUT_MS } from '../../shared/validation/limits';
import { loadPublicSettings, resolveDiagnosticProviderConfig } from '../../storage/settings-store';
import {
  admitBillableSend,
  assertProviderOriginPermitted,
  createAttemptLifecycle,
  resolveAttemptPersistMeta,
  settleBillableSend,
} from '../budget-guard';
import { ensureDnrReady, withTemporaryOriginStripRule } from '../dnr';
import { defaultTaskManager, TASK_DEADLINE_GRACE_MS } from '../tasks/task-manager';
import {
  type AuthorizedSenderContext,
  FORBIDDEN_RESPONSE,
  type ServiceContext,
} from './page-scope';
import { persistUsage } from '../usage-accounting';

export type DiagnosticsRuntimeRequest = Extract<
  RuntimeRequest,
  { type: 'TEST_CONNECTION' | 'LIST_MODELS' }
>;

async function resolveDiagnosticTarget(
  message: DiagnosticsRuntimeRequest,
): Promise<
  | { ok: true; pub: PublicSettings; provider: ProviderConfig }
  | { ok: false; error: string; code: string }
> {
  const pub = await loadPublicSettings();
  const slotName = message.slot ?? 'primary';
  const fallbackPub =
    slotName === 'fast' && pub.fastTranslationProvider
      ? pub.fastTranslationProvider
      : pub.primaryProvider;
  const draft: Omit<ProviderConfig, 'apiKey'> = {
    id: message.provider.id ?? fallbackPub.id,
    name: message.provider.name ?? fallbackPub.name,
    type: message.provider.type ?? fallbackPub.type,
    baseUrl: message.provider.baseUrl ?? fallbackPub.baseUrl,
    model: message.provider.model ?? fallbackPub.model,
    stripOriginHeader: message.provider.stripOriginHeader ?? fallbackPub.stripOriginHeader,
  };
  const resolved = await resolveDiagnosticProviderConfig({
    slot: slotName,
    draft,
    apiKeyAction: message.apiKeyAction,
    explicitApiKey: 'apiKey' in message.provider ? message.provider.apiKey : undefined,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, code: resolved.code };
  }
  return { ok: true, pub, provider: resolved.provider };
}

async function runDiagnosticWithTaskSlot<T>(
  ctx: AuthorizedSenderContext,
  provider: ProviderConfig,
  fn: (client: ReturnType<typeof createLlmClient>, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const providerOrigin = new URL(provider.baseUrl).origin;
  return defaultTaskManager.runManagedTask(
    {
      kind: 'diagnostic',
      tabId: ctx.kind === 'study' ? ctx.tabId : undefined,
      origin: providerOrigin,
      timeoutMs: LLM_DIAGNOSTIC_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS,
    },
    async (task) => {
      await ensureDnrReady(loadPublicSettings);
      if (task.signal.aborted) {
        throw new LlmError('ABORTED', '连接诊断任务已取消。');
      }
      return withTemporaryOriginStripRule(provider, async () => {
        if (task.signal.aborted) {
          throw new LlmError('ABORTED', '连接诊断任务已取消。');
        }
        const client = createLlmClient(provider);
        return fn(client, task.signal);
      });
    },
  );
}

export async function handleDiagnosticsMessage(
  message: DiagnosticsRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  if (!scope.isTrusted) {
    return FORBIDDEN_RESPONSE;
  }

  const target = await resolveDiagnosticTarget(message);
  if (!target.ok) {
    return { ok: false, error: target.error, code: target.code };
  }
  const { pub, provider } = target;

  switch (message.type) {
    case 'TEST_CONNECTION': {
      return runDiagnosticWithTaskSlot(scope.ctx, provider, async (client, signal) => {
        const decision = await admitBillableSend({
          config: pub.budgetConfig,
          provider,
          customPricing: pub.customModelPricing,
          kind: 'TEST_CONNECTION',
          pageUrl: '',
          messages: [{ content: 'Reply with OK.' }],
          requestedMaxTokens: 16,
        });
        if (!decision.allowed) {
          return {
            ok: false,
            error: decision.error,
            code: 'BUDGET_EXCEEDED',
          };
        }

        const diagnosticDeadlineAtMs = Date.now() + LLM_DIAGNOSTIC_TIMEOUT_MS + TASK_DEADLINE_GRACE_MS;
        const attemptLifecycle = createAttemptLifecycle({
          initialAttemptId: decision.attemptId,
          parentOperationId: decision.attemptId,
          provider,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          maxOutputTokens: 16,
          kind: 'TEST_CONNECTION',
          pageUrl: '',
          pageTitle: '连接测试',
          customModelPricing: pub.customModelPricing,
          budgetConfig: pub.budgetConfig,
          preferLiveSettings: true,
          signal,
          checkPreRetry: async () => {
            if (signal.aborted) {
              throw new LlmError('ABORTED', '连接诊断任务已取消。');
            }
            if (Date.now() >= diagnosticDeadlineAtMs) {
              throw new LlmError('TIMEOUT', '连接诊断任务执行超时，请稍后重试。');
            }
            await assertProviderOriginPermitted(provider.baseUrl);
          },
        });

        let attemptSettled = false;
        try {
          const res = await client.testConnection(signal, { attemptLifecycle });
          const persistMeta = await resolveAttemptPersistMeta({
            attemptLifecycle,
            fallbackAttemptId: decision.attemptId,
            fallbackCustomPricing: pub.customModelPricing,
            preferLiveSettings: true,
          });
          await persistUsage({
            pageUrl: '',
            pageTitle: '连接测试',
            provider,
            kind: 'TEST_CONNECTION',
            usage: res.usage,
            ...(res.usageBreakdown ? { usageBreakdown: res.usageBreakdown } : {}),
            ...persistMeta,
          });
          attemptSettled = true;
          return {
            ok: true,
            data: {
              ok: true,
              latencyMs: res.latencyMs,
              usage: res.usage,
              ...(res.usageBreakdown ? { usageBreakdown: res.usageBreakdown } : {}),
            },
          };
        } catch (err) {
          if (err instanceof LlmError && err.partialUsage) {
            const persistMeta = await resolveAttemptPersistMeta({
              attemptLifecycle,
              fallbackAttemptId: decision.attemptId,
              fallbackCustomPricing: pub.customModelPricing,
              preferLiveSettings: true,
            });
            await persistUsage({
              pageUrl: '',
              pageTitle: '连接测试',
              provider,
              kind: 'TEST_CONNECTION',
              usage: err.partialUsage,
              ...(err.usageBreakdown ? { usageBreakdown: err.usageBreakdown } : {}),
              partialOrFailed: true,
              ...persistMeta,
            });
            attemptSettled = true;
          }
          throw err;
        } finally {
          if (!attemptSettled) {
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
      });
    }

    case 'LIST_MODELS': {
      const capabilities = resolveModelCapabilities(provider);
      if (!capabilities.supportsListModels) {
        return {
          ok: false,
          error: '当前模型协议不支持远程拉取模型列表，请手动填写模型名称。',
          code: 'UNSUPPORTED_CAPABILITY',
        };
      }
      return runDiagnosticWithTaskSlot(scope.ctx, provider, async (client, signal) => {
        const models = await client.listModels(signal);
        return { ok: true, data: models };
      });
    }
  }
}
