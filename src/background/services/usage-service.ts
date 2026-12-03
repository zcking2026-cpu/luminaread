import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import { clearUsageLogs, getGlobalUsageSummary, getPageUsageSummary } from '../../storage/usage-repo';
import {
  FORBIDDEN_GLOBAL_RESPONSE,
  resolveScopedReadPageUrl,
  type ServiceContext,
} from './page-scope';

export type UsageRuntimeRequest = Extract<
  RuntimeRequest,
  { type: 'GET_PAGE_USAGE' | 'GET_USAGE_SUMMARY' | 'CLEAR_USAGE_LOGS' }
>;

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
  }
}
