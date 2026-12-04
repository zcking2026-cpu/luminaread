import type {
  RuntimeResponse,
  StreamEvent,
} from '../../shared/types/messages';
import type { CostBudgetConfig, ProviderConfig, Settings } from '../../shared/types/settings';
import type { UsageLogEntry, UsageRequestKind } from '../../shared/types/usage';
import { normalizePageUrl } from '../../shared/utils/url';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import {
  isDocumentCurrentForTab,
  issueFollowUpWriteToken,
  issueUndoToken,
  type SenderContext,
  verifyContentPageBinding,
} from '../trust';

export type AuthorizedSenderContext = Exclude<SenderContext, { kind: 'untrusted' }>;
export type TrustedSenderContext = Extract<SenderContext, { kind: 'popup' | 'study' }>;

export interface ServiceContext {
  readonly ctx: AuthorizedSenderContext;
  readonly sender?: chrome.runtime.MessageSender;
  readonly isTrusted: boolean;
}

export interface UsageSettledInfo {
  usage: UsageLogEntry;
  usagePersisted: boolean;
}

export interface StreamUsageMetaPatch {
  kind?: UsageRequestKind;
  provider?: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> | null;
  customPricing?: Settings['customModelPricing'];
  pageUrl?: string;
  pageTitle?: string;
  cacheHitCount?: number;
  savedEstimatedTokens?: number;
}

export interface AdmitStreamBudgetParams {
  config: CostBudgetConfig;
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;
  customPricing: Settings['customModelPricing'];
  kind: UsageRequestKind;
  pageUrl: string;
  messages: Array<{ content: string }>;
  requestedMaxTokens?: number;
}

export interface StreamSessionContext {
  readonly ctx: AuthorizedSenderContext;
  readonly sender?: chrome.runtime.MessageSender;
  readonly isTrusted: boolean;
  readonly signal: AbortSignal;
  resolveStreamPageUrl(payloadUrl?: string): string;
  safePost(event: StreamEvent): void;
  emitTerminal(event: StreamEvent): void;
  abortEarly(usageInfo?: UsageSettledInfo): boolean;
  emitExternalCancelIfNeeded(usageInfo?: UsageSettledInfo): void;
  acquireStreamSlot(provider: ProviderConfig): boolean;
  resolveLiveProvider(slotName: 'primary' | 'fast'): Promise<ProviderConfig | null>;
  admitBudget(
    params: AdmitStreamBudgetParams,
  ): Promise<{ attemptId: string; maxOutputTokens: number } | null>;
  releaseUnsettledBudget(): Promise<void>;
  setUsageMeta(patch: StreamUsageMetaPatch): void;
  setSettledUsage(settled: { entry: UsageLogEntry; persisted: boolean }): UsageSettledInfo;
}

export const FORBIDDEN_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '无权访问后台接口。',
  code: 'FORBIDDEN',
};

export const FORBIDDEN_GLOBAL_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '无权从网页上下文访问全局统计或全局缓存操作。',
  code: 'FORBIDDEN',
};

export const STALE_DOCUMENT_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '当前页面文档已过期，请刷新页面后重试。',
  code: 'STALE_DOCUMENT',
};

export function isTrustedSender(ctx: SenderContext): ctx is TrustedSenderContext {
  return ctx.kind === 'popup' || ctx.kind === 'study';
}

export async function requireContentDocCurrent(
  ctx: AuthorizedSenderContext,
): Promise<RuntimeResponse | null> {
  if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
    return STALE_DOCUMENT_RESPONSE;
  }
  return null;
}

export async function issueContentSaveTokens(params: {
  tabId: number;
  documentId?: string;
  targetKind: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
  deduplicated: boolean;
}): Promise<{ undoToken?: string; followUpWriteToken: string }> {
  const undoToken = !params.deduplicated
    ? await issueUndoToken({
        tabId: params.tabId,
        documentId: params.documentId,
        targetKind: params.targetKind,
        targetId: params.targetId,
        ...(params.senseId !== undefined ? { senseId: params.senseId } : {}),
      })
    : undefined;
  const followUpWriteToken = await issueFollowUpWriteToken({
    tabId: params.tabId,
    documentId: params.documentId,
    targetKind: params.targetKind,
    targetId: params.targetId,
    ...(params.senseId !== undefined ? { senseId: params.senseId } : {}),
  });
  return { undoToken, followUpWriteToken };
}

export async function resolveTrustedTargetPageUrl(
  payloadUrl: string | undefined,
  targetTabId?: number,
): Promise<string> {
  if (
    targetTabId !== undefined &&
    typeof chrome !== 'undefined' &&
    typeof chrome.tabs?.get === 'function'
  ) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      const safeTabUrl = sanitizeHttpUrl(tab?.url);
      if (safeTabUrl) {
        return normalizePageUrl(safeTabUrl);
      }
    } catch {
      // Fall back to payloadUrl below
    }
  }
  return payloadUrl ? normalizePageUrl(payloadUrl) : '';
}

export async function resolveScopedReadPageUrl(
  ctx: AuthorizedSenderContext,
  payloadUrl: string,
  targetTabId?: number,
): Promise<
  | { ok: true; pageUrl: string }
  | { ok: false; code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH'; error: string }
> {
  if (ctx.kind === 'content') {
    if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
      return {
        ok: false,
        code: 'STALE_DOCUMENT',
        error: '当前页面文档已过期，请刷新页面后重试。',
      };
    }
    if (payloadUrl.trim() !== '') {
      return verifyContentPageBinding(ctx, payloadUrl);
    }
    const safeTabUrl = sanitizeHttpUrl(ctx.tabUrl);
    return { ok: true, pageUrl: safeTabUrl ? normalizePageUrl(safeTabUrl) : '' };
  }
  const pageUrl = await resolveTrustedTargetPageUrl(payloadUrl, targetTabId);
  return { ok: true, pageUrl };
}

export async function resolveScopedWritePageUrl(
  ctx: AuthorizedSenderContext,
  payloadUrl: string,
  expectedPageUrl?: string,
  targetTabId?: number,
): Promise<
  | { ok: true; pageUrl: string }
  | {
      ok: false;
      code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH' | 'INVALID_PAGE_URL';
      error: string;
    }
> {
  if (ctx.kind === 'content') {
    return verifyContentPageBinding(ctx, expectedPageUrl ?? payloadUrl);
  }
  const pageUrl = await resolveTrustedTargetPageUrl(payloadUrl, targetTabId);
  if (!pageUrl) {
    return { ok: false, code: 'INVALID_PAGE_URL', error: '无效的页面地址。' };
  }
  if (expectedPageUrl !== undefined) {
    const expectedNorm = normalizePageUrl(expectedPageUrl);
    if (!expectedNorm || expectedNorm !== pageUrl) {
      return { ok: false, code: 'PAGE_MISMATCH', error: '当前页面已切换，请重试。' };
    }
  }
  return { ok: true, pageUrl };
}
