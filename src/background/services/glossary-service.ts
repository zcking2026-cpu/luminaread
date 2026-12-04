import type { ContentCommand, RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import { normalizePageUrl } from '../../shared/utils/url';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import {
  deleteUserGlossaryEntry,
  getGlossarySnapshotForPage,
  getUserGlossaryEntryById,
  listUserGlossaryEntries,
  upsertUserGlossaryEntry,
} from '../../storage/glossary-repo';
import { syncObservedInferredRevision } from '../batch-cache';
import { getTrackedActiveDocuments, verifyContentPageBinding } from '../trust';
import {
  FORBIDDEN_GLOBAL_RESPONSE,
  FORBIDDEN_RESPONSE,
  requireContentDocCurrent,
  resolveScopedReadPageUrl,
  type ServiceContext,
} from './page-scope';

export type GlossaryRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'LIST_GLOSSARY_ENTRIES'
      | 'UPSERT_GLOSSARY_ENTRY'
      | 'DELETE_GLOSSARY_ENTRY'
      | 'GET_GLOSSARY_SNAPSHOT'
      | 'SYNC_INFERRED_REVISION';
  }
>;

async function broadcastGlossaryUpdated(
  glossaryRevision: number,
  affectedTerms: string[],
): Promise<void> {
  if (typeof chrome === 'undefined' || typeof chrome.tabs?.sendMessage !== 'function') {
    return;
  }

  let docs;
  try {
    docs = await getTrackedActiveDocuments();
  } catch {
    return;
  }

  const cmd: ContentCommand = {
    type: 'GLOSSARY_UPDATED',
    glossaryRevision,
    affectedTerms,
  };

  await Promise.allSettled(
    docs.map(async (doc) => {
      try {
        await chrome.tabs.sendMessage(doc.tabId, cmd, { frameId: 0 });
      } catch {
        // Best-effort broadcast; ignore tabs without a mounted content listener
      }
    }),
  );
}

function extractOriginLower(rawUrl: string | undefined): string | null {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export async function handleGlossaryMessage(
  message: GlossaryRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, isTrusted } = scope;

  switch (message.type) {
    case 'LIST_GLOSSARY_ENTRIES': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      const entries = await listUserGlossaryEntries({
        ...(message.scope !== undefined ? { scope: message.scope } : {}),
        ...(message.domain !== undefined ? { domain: message.domain } : {}),
        ...(message.pageUrl !== undefined ? { pageUrl: message.pageUrl } : {}),
      });
      return { ok: true, data: entries };
    }

    case 'UPSERT_GLOSSARY_ENTRY': {
      let input = message.input;

      if (ctx.kind === 'content') {
        const stale = await requireContentDocCurrent(ctx);
        if (stale) {
          return stale;
        }

        const requestedScope = input.scope ?? 'global';
        if (requestedScope === 'global') {
          return {
            ok: false,
            error: '网页上下文无权修改全局术语表，请使用站点或文章作用域。',
            code: 'FORBIDDEN',
          };
        }

        const ctxOrigin = extractOriginLower(ctx.origin) ?? extractOriginLower(ctx.tabUrl);
        const safeTabUrl = sanitizeHttpUrl(ctx.tabUrl);
        const ctxPageUrl = safeTabUrl ? normalizePageUrl(safeTabUrl) : '';
        if (!ctxOrigin || !ctxPageUrl) {
          return FORBIDDEN_RESPONSE;
        }

        let effectiveScopeKey: string;
        if (requestedScope === 'site') {
          if (input.scopeKey !== undefined && input.scopeKey.trim() !== '') {
            const keyOrigin = extractOriginLower(input.scopeKey);
            if (!keyOrigin || keyOrigin !== ctxOrigin) {
              return {
                ok: false,
                error: '网页上下文无权修改跨站点的术语表。',
                code: 'FORBIDDEN',
              };
            }
          }
          effectiveScopeKey = ctxOrigin;
        } else {
          if (input.scopeKey !== undefined && input.scopeKey.trim() !== '') {
            const safeScopeUrl = sanitizeHttpUrl(input.scopeKey);
            const normScopeUrl = safeScopeUrl ? normalizePageUrl(safeScopeUrl) : '';
            if (!normScopeUrl || normScopeUrl !== ctxPageUrl) {
              return {
                ok: false,
                error: '网页上下文只能修改当前文章页面的术语表。',
                code: 'FORBIDDEN',
              };
            }
          }
          effectiveScopeKey = ctxPageUrl;
        }

        const requestedId = input.id?.trim();
        if (requestedId) {
          const existing = await getUserGlossaryEntryById(requestedId);
          if (existing) {
            const ownsExisting =
              (existing.scope === 'site' && existing.scopeKey.toLowerCase() === ctxOrigin) ||
              (existing.scope === 'article' && existing.scopeKey === ctxPageUrl);
            if (!ownsExisting) {
              return {
                ok: false,
                error: '网页上下文无权覆盖其他作用域或站点的术语条目。',
                code: 'FORBIDDEN',
              };
            }
          }
        }

        input = {
          ...input,
          scope: requestedScope,
          scopeKey: effectiveScopeKey,
        };
      }

      const result = await upsertUserGlossaryEntry(input);
      await broadcastGlossaryUpdated(result.glossaryRevision, result.affectedTerms);
      return { ok: true, data: result };
    }

    case 'DELETE_GLOSSARY_ENTRY': {
      if (!isTrusted) {
        return FORBIDDEN_GLOBAL_RESPONSE;
      }
      const result = await deleteUserGlossaryEntry(message.id);
      if (result.deleted) {
        await broadcastGlossaryUpdated(result.glossaryRevision, result.affectedTerms);
      }
      return { ok: true, data: result };
    }

    case 'GET_GLOSSARY_SNAPSHOT': {
      const resolved = await resolveScopedReadPageUrl(ctx, message.pageUrl ?? '');
      if (!resolved.ok) {
        return { ok: false, error: resolved.error, code: resolved.code };
      }
      const snapshot = await getGlossarySnapshotForPage(resolved.pageUrl || undefined);
      return { ok: true, data: snapshot };
    }

    case 'SYNC_INFERRED_REVISION': {
      if (ctx.kind !== 'content') {
        return FORBIDDEN_RESPONSE;
      }
      const binding = await verifyContentPageBinding(ctx, message.pageUrl);
      if (!binding.ok) {
        return { ok: false, error: binding.error, code: binding.code };
      }
      const synced = syncObservedInferredRevision({
        senderDocKey: `${ctx.tabId}:${ctx.documentId ?? ''}`,
        pageUrl: binding.pageUrl,
        navigationGeneration: message.navigationGeneration,
        inferredRevision: message.inferredRevision,
      });
      return { ok: true, data: synced };
    }
  }
}
