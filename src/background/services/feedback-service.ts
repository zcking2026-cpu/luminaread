import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import { normalizePageUrl } from '../../shared/utils/url';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import {
  createErrorReport,
  deleteErrorReport,
  deleteTranslationRevision,
  exportErrorReports,
  getTranslationRevisionById,
  listErrorReports,
  listPageRevisions,
  rebindTranslationRevision,
  upsertTranslationRevision,
} from '../../storage/revision-repo';
import {
  loadPublicSettings,
  makePublicProviderFingerprint,
} from '../../storage/settings-store';
import { resolveAuthoritativePageUrl, verifyContentPageBinding } from '../trust';
import {
  FORBIDDEN_RESPONSE,
  requireContentDocCurrent,
  resolveScopedReadPageUrl,
  type ServiceContext,
} from './page-scope';

export type FeedbackRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'LIST_PAGE_REVISIONS'
      | 'UPSERT_TRANSLATION_REVISION'
      | 'REBIND_TRANSLATION_REVISION'
      | 'DELETE_TRANSLATION_REVISION'
      | 'CREATE_ERROR_REPORT'
      | 'LIST_ERROR_REPORTS'
      | 'DELETE_ERROR_REPORT'
      | 'EXPORT_ERROR_REPORTS';
  }
>;

async function resolveScopedWritePageUrlStrict(
  scope: ServiceContext,
  requestedRawUrl: string,
): Promise<{ ok: true; pageUrl: string } | { ok: false; response: RuntimeResponse }> {
  const { ctx, sender } = scope;
  const safeRequested = sanitizeHttpUrl(requestedRawUrl);
  const requestedPageUrl = safeRequested ? normalizePageUrl(safeRequested) : '';

  if (ctx.kind === 'content') {
    const stale = await requireContentDocCurrent(ctx);
    if (stale) {
      return { ok: false, response: stale };
    }
    const authPageUrl = resolveAuthoritativePageUrl(requestedRawUrl, sender, true);
    if (!authPageUrl || !requestedPageUrl || requestedPageUrl !== authPageUrl) {
      return { ok: false, response: FORBIDDEN_RESPONSE };
    }
    const binding = await verifyContentPageBinding(ctx, authPageUrl);
    if (!binding.ok) {
      return {
        ok: false,
        response: { ok: false, error: binding.error, code: binding.code },
      };
    }
    return { ok: true, pageUrl: authPageUrl };
  }

  if (!requestedPageUrl) {
    return {
      ok: false,
      response: { ok: false, error: '无效的页面地址。', code: 'INVALID_PAYLOAD' },
    };
  }
  return { ok: true, pageUrl: requestedPageUrl };
}

export async function handleFeedbackMessage(
  message: FeedbackRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, sender, isTrusted } = scope;

  switch (message.type) {
    case 'LIST_PAGE_REVISIONS': {
      const resolved = await resolveScopedReadPageUrl(ctx, message.pageUrl, message.targetTabId);
      if (!resolved.ok) {
        return { ok: false, error: resolved.error, code: resolved.code };
      }
      const revisions = await listPageRevisions(resolved.pageUrl, message.style);
      return { ok: true, data: revisions };
    }

    case 'UPSERT_TRANSLATION_REVISION': {
      const target = await resolveScopedWritePageUrlStrict(scope, message.input.pageUrl);
      if (!target.ok) {
        return target.response;
      }
      const saved = await upsertTranslationRevision({
        ...message.input,
        pageUrl: target.pageUrl,
      });
      return { ok: true, data: saved };
    }

    case 'REBIND_TRANSLATION_REVISION': {
      const target = await resolveScopedWritePageUrlStrict(scope, message.input.pageUrl);
      if (!target.ok) {
        return target.response;
      }
      const rebound = await rebindTranslationRevision({
        ...message.input,
        pageUrl: target.pageUrl,
      });
      if (!rebound.ok) {
        return { ok: false, code: rebound.code, error: rebound.error };
      }
      return { ok: true, data: rebound.record };
    }

    case 'DELETE_TRANSLATION_REVISION': {
      if (ctx.kind === 'content') {
        const stale = await requireContentDocCurrent(ctx);
        if (stale) {
          return stale;
        }
        const authPageUrl = resolveAuthoritativePageUrl(undefined, sender, true);
        if (!authPageUrl) {
          return FORBIDDEN_RESPONSE;
        }
        const existing = await getTranslationRevisionById(message.id);
        if (!existing) {
          return { ok: true, data: false };
        }
        if (existing.pageUrl !== authPageUrl) {
          return FORBIDDEN_RESPONSE;
        }
        const binding = await verifyContentPageBinding(ctx, authPageUrl);
        if (!binding.ok) {
          return { ok: false, error: binding.error, code: binding.code };
        }
      }
      const deleted = await deleteTranslationRevision(message.id);
      return { ok: true, data: deleted };
    }

    case 'CREATE_ERROR_REPORT': {
      const target = await resolveScopedWritePageUrlStrict(scope, message.input.pageUrl);
      if (!target.ok) {
        return target.response;
      }

      let model = message.input.model?.trim() ?? '';
      let providerFingerprint = message.input.providerFingerprint?.trim() ?? '';
      if (!model || !providerFingerprint) {
        const pub = await loadPublicSettings();
        const effective = pub.fastTranslationProvider ?? pub.primaryProvider;
        if (!model) {
          model = effective.model.trim() || effective.name.trim() || 'unknown';
        }
        if (!providerFingerprint) {
          providerFingerprint = makePublicProviderFingerprint(effective);
        }
      }

      const created = await createErrorReport({
        ...message.input,
        pageUrl: target.pageUrl,
        model,
        providerFingerprint,
      });
      return { ok: true, data: created };
    }

    case 'LIST_ERROR_REPORTS': {
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      const reports = await listErrorReports({
        ...(message.pageUrl !== undefined ? { pageUrl: message.pageUrl } : {}),
        ...(message.category !== undefined ? { category: message.category } : {}),
        ...(message.limit !== undefined ? { limit: message.limit } : {}),
      });
      return { ok: true, data: reports };
    }

    case 'DELETE_ERROR_REPORT': {
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      const deleted = await deleteErrorReport(message.id);
      return { ok: true, data: deleted };
    }

    case 'EXPORT_ERROR_REPORTS': {
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      const bundle = await exportErrorReports(Boolean(message.sanitized));
      return { ok: true, data: bundle };
    }
  }
}
