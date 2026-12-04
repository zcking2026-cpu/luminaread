import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import { resolveDetailedModelPrice } from '../../shared/utils/pricing';
import { normalizePageUrl } from '../../shared/utils/url';
import { loadPublicSettings } from '../../storage/settings-store';
import { clearUsageLogs, getGlobalUsageSummary, getPageUsageSummary } from '../../storage/usage-repo';
import { getBudgetStatusSnapshot, resetBudgetCounter } from '../budget-guard';
import {
  FORBIDDEN_GLOBAL_RESPONSE,
  resolveScopedReadPageUrl,
  type ServiceContext,
} from './page-scope';

export type UsageRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'GET_PAGE_USAGE'
      | 'GET_USAGE_SUMMARY'
      | 'CLEAR_USAGE_LOGS'
      | 'GET_BUDGET_STATUS'
      | 'RESET_BUDGET_COUNTER';
  }
>;

async function loadActiveBudgetSnapshot(pageUrl: string) {
  const pub = await loadPublicSettings();
  const activeProvider = pub.fastTranslationProvider ?? pub.primaryProvider;
  const price = resolveDetailedModelPrice(activeProvider, pub.customModelPricing);
  return getBudgetStatusSnapshot(pub.budgetConfig, pageUrl, price.pricingStatus);
}

export async function handleUsageMessage(
  message: UsageRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, isTrusted } = scope;

  switch (message.type) {
    case 'GET_PAGE_USAGE': {
      const resolvedUrl = await resolveScopedReadPageUrl(ctx, message.pageUrl, message.targetTabId);
      if (!resolvedUrl.ok) {
        return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
      }
      const summary = await getPageUsageSummary(resolvedUrl.pageUrl);
      return { ok: true, data: summary };
    }

    case 'GET_USAGE_SUMMARY': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      const summary = await getGlobalUsageSummary(message.limit);
      return { ok: true, data: summary };
    }

    case 'CLEAR_USAGE_LOGS': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      await clearUsageLogs();
      return { ok: true, data: true };
    }

    case 'GET_BUDGET_STATUS': {
      let resolvedPageUrl = '';
      if (ctx.kind === 'content' || message.pageUrl !== undefined || message.targetTabId !== undefined) {
        const resolvedUrl = await resolveScopedReadPageUrl(
          ctx,
          message.pageUrl ?? '',
          message.targetTabId,
        );
        if (!resolvedUrl.ok) {
          return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
        }
        resolvedPageUrl = resolvedUrl.pageUrl;
      }
      const snapshot = await loadActiveBudgetSnapshot(resolvedPageUrl);
      return { ok: true, data: snapshot };
    }

    case 'RESET_BUDGET_COUNTER': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      await resetBudgetCounter(message.scope, message.pageUrl);
      const resolvedPageUrl = message.pageUrl ? normalizePageUrl(message.pageUrl) : '';
      const snapshot = await loadActiveBudgetSnapshot(resolvedPageUrl);
      return { ok: true, data: snapshot };
    }
  }
}
