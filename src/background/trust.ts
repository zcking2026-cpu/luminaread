import { normalizePageUrl } from '../shared/utils/url';
import { sanitizeHttpUrl } from '../shared/validation/url-security';

export type SenderContext =
  | { kind: 'popup' }
  | { kind: 'study'; tabId?: number }
  | { kind: 'content'; tabId: number; documentId?: string; tabUrl: string; origin: string }
  | { kind: 'untrusted'; reason: string };

export type ContentSenderContext = Extract<SenderContext, { kind: 'content' }>;

export interface ActiveDocumentRecord {
  documentId?: string;
  url: string;
  updatedAt: number;
}

export type VerifyContentPageBindingResult =
  | { ok: true; pageUrl: string }
  | { ok: false; code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH'; error: string };

export interface EncounterTokenParams {
  tabId: number;
  documentId?: string;
  wordId: string;
  senseId: string;
}

export interface UndoTokenParams {
  tabId: number;
  documentId?: string;
  targetKind: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
}

export interface ConsumedUndoTarget {
  targetKind: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
}

export interface FollowUpWriteTokenParams {
  tabId: number;
  documentId?: string;
  targetKind: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
}

type CapabilityRecord =
  | {
      kind: 'encounter';
      tabId: number;
      documentId?: string;
      wordId: string;
      senseId: string;
      expiresAt: number;
    }
  | {
      kind: 'undo';
      tabId: number;
      documentId?: string;
      targetKind: 'word' | 'sentence';
      targetId: string;
      senseId?: string;
      expiresAt: number;
    }
  | {
      kind: 'followup';
      tabId: number;
      documentId?: string;
      targetKind: 'word' | 'sentence';
      targetId: string;
      senseId?: string;
      expiresAt: number;
    };

export const MAX_CAPABILITY_TOKENS = 1000;
export const CAPABILITY_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_ACTIVE_DOCUMENTS = 500;

const activeDocuments = new Map<number, ActiveDocumentRecord>();
const capabilityTokens = new Map<string, CapabilityRecord>();

function parseWebOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

function matchesExtensionPageUrl(senderUrl: string, pagePath: string): boolean {
  const baseUrl = chrome.runtime.getURL(pagePath);
  return (
    senderUrl === baseUrl ||
    senderUrl.startsWith(`${baseUrl}?`) ||
    senderUrl.startsWith(`${baseUrl}#`)
  );
}

function generateCapabilityToken(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

function pruneCapabilityTokens(now: number): void {
  for (const [token, record] of capabilityTokens.entries()) {
    if (record.expiresAt <= now) {
      capabilityTokens.delete(token);
    }
  }
  while (capabilityTokens.size >= MAX_CAPABILITY_TOKENS) {
    const oldestKey = capabilityTokens.keys().next().value;
    if (oldestKey === undefined) break;
    capabilityTokens.delete(oldestKey);
  }
}

/**
 * Strictly fail-closed sender classifier for Chrome extension runtime messages and ports.
 */
export function classifySender(sender?: chrome.runtime.MessageSender): SenderContext {
  if (
    !sender ||
    typeof chrome === 'undefined' ||
    !chrome.runtime?.id ||
    typeof chrome.runtime.getURL !== 'function' ||
    sender.id !== chrome.runtime.id
  ) {
    return { kind: 'untrusted', reason: 'invalid_sender_id' };
  }

  if (
    sender.tab === undefined &&
    sender.frameId === undefined &&
    typeof sender.url === 'string' &&
    matchesExtensionPageUrl(sender.url, 'popup.html')
  ) {
    return { kind: 'popup' };
  }

  if (
    typeof sender.url === 'string' &&
    matchesExtensionPageUrl(sender.url, 'study.html') &&
    (sender.frameId === undefined || sender.frameId === 0)
  ) {
    return {
      kind: 'study',
      ...(sender.tab?.id !== undefined ? { tabId: sender.tab.id } : {}),
    };
  }

  if (sender.tab?.id !== undefined) {
    if (sender.frameId !== 0) {
      return { kind: 'untrusted', reason: 'non_main_frame' };
    }
    const safeUrl = sanitizeHttpUrl(sender.url ?? sender.tab.url);
    if (!safeUrl) {
      return { kind: 'untrusted', reason: 'invalid_content_url' };
    }
    const parsed = new URL(safeUrl);
    return {
      kind: 'content',
      tabId: sender.tab.id,
      ...(sender.documentId !== undefined ? { documentId: sender.documentId } : {}),
      tabUrl: sender.tab.url ?? sender.url ?? '',
      origin: parsed.origin,
    };
  }

  return { kind: 'untrusted', reason: 'unrecognized_surface' };
}

/**
 * Strictly fail-closed trusted extension surface check (popup.html or study.html only).
 * Unlike the legacy compatibility helper, undefined sender returns false.
 */
export function isTrustedExtensionSurfaceStrict(
  sender?: chrome.runtime.MessageSender,
): boolean {
  const ctx = classifySender(sender);
  return ctx.kind === 'popup' || ctx.kind === 'study';
}

/**
 * Legacy compatibility helper retained until Task 1.4b switches router.ts and tests in lockstep.
 */
export function isTrustedExtensionSurface(
  sender?: chrome.runtime.MessageSender,
): boolean {
  if (sender === undefined) {
    return true;
  }
  if (
    typeof chrome === 'undefined' ||
    !chrome.runtime?.id ||
    !chrome.runtime?.getURL
  ) {
    return false;
  }
  const extensionBaseUrl = chrome.runtime.getURL('');
  return (
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(extensionBaseUrl)
  );
}

/**
 * Resolves the authoritative normalized page URL for background reads, writes, and attribution.
 * Content-script writes/clears enforce strict binding to sender.tab.url.
 */
export function resolveAuthoritativePageUrl(
  payloadUrl: string | undefined,
  sender?: chrome.runtime.MessageSender,
  strictTabBinding = false,
): string {
  if (sender === undefined || isTrustedExtensionSurface(sender)) {
    return payloadUrl ? normalizePageUrl(payloadUrl) : '';
  }

  const tabUrl = sender.tab?.url;
  if (!tabUrl) {
    return '';
  }

  if (strictTabBinding) {
    return normalizePageUrl(tabUrl);
  }

  const tabOrigin = parseWebOrigin(tabUrl);
  const payloadOrigin = parseWebOrigin(payloadUrl);
  if (tabOrigin && payloadOrigin && tabOrigin === payloadOrigin && payloadUrl) {
    const normalized = normalizePageUrl(payloadUrl);
    if (parseWebOrigin(normalized) === tabOrigin) {
      return normalized;
    }
  }

  return normalizePageUrl(tabUrl);
}

/**
 * Resolves the original sourceUrl stored in notebook word/sentence records.
 * Preserves original query/hash for exact deduplication and links when trusted or same-origin.
 */
export function resolveNotebookSourceUrl(
  rawSourceUrl: string,
  sender?: chrome.runtime.MessageSender,
  fallbackAuthoritativeUrl?: string,
): string {
  if (sender === undefined || isTrustedExtensionSurface(sender)) {
    return rawSourceUrl;
  }
  const tabOrigin = parseWebOrigin(sender.tab?.url);
  const sourceOrigin = parseWebOrigin(rawSourceUrl);
  if (tabOrigin && sourceOrigin && tabOrigin === sourceOrigin) {
    return rawSourceUrl;
  }
  return fallbackAuthoritativeUrl || sender.tab?.url || '';
}

export function recordActiveDocument(
  tabId: number,
  info: { documentId?: string; url: string; updatedAt?: number },
): void {
  if (!activeDocuments.has(tabId) && activeDocuments.size >= MAX_TRACKED_ACTIVE_DOCUMENTS) {
    const oldestTabId = activeDocuments.keys().next().value;
    if (oldestTabId !== undefined) {
      activeDocuments.delete(oldestTabId);
    }
  }
  // Delete and re-insert to refresh insertion order
  activeDocuments.delete(tabId);
  activeDocuments.set(tabId, {
    ...(info.documentId !== undefined ? { documentId: info.documentId } : {}),
    url: info.url,
    updatedAt: info.updatedAt ?? Date.now(),
  });
}

export function isDocumentCurrentForTab(tabId: number, documentId?: string): boolean {
  const tracked = activeDocuments.get(tabId);
  if (!tracked) return true;
  if (
    documentId !== undefined &&
    tracked.documentId !== undefined &&
    documentId !== tracked.documentId
  ) {
    return false;
  }
  return true;
}

export function clearActiveDocumentForTab(tabId: number): void {
  activeDocuments.delete(tabId);
}

export function verifyContentPageBinding(
  ctx: ContentSenderContext,
  expectedPageUrl?: string,
): VerifyContentPageBindingResult {
  if (ctx.documentId !== undefined && !isDocumentCurrentForTab(ctx.tabId, ctx.documentId)) {
    return {
      ok: false,
      code: 'STALE_DOCUMENT',
      error: '当前页面文档已过期，请刷新页面后重试。',
    };
  }

  const safeTabUrl = sanitizeHttpUrl(ctx.tabUrl);
  const safeExpectedUrl = sanitizeHttpUrl(expectedPageUrl);
  if (!safeTabUrl || !safeExpectedUrl) {
    return {
      ok: false,
      code: 'PAGE_MISMATCH',
      error: '当前页面已切换或地址无效，请重试。',
    };
  }

  const normalizedTabUrl = normalizePageUrl(safeTabUrl);
  const normalizedExpectedUrl = normalizePageUrl(safeExpectedUrl);
  if (!normalizedTabUrl || normalizedTabUrl !== normalizedExpectedUrl) {
    return {
      ok: false,
      code: 'PAGE_MISMATCH',
      error: '当前页面已切换，请重试。',
    };
  }

  return { ok: true, pageUrl: normalizedTabUrl };
}

export function issueEncounterToken(
  params: EncounterTokenParams,
  now: number = Date.now(),
): string {
  pruneCapabilityTokens(now);
  const token = generateCapabilityToken('enc');
  capabilityTokens.set(token, {
    kind: 'encounter',
    tabId: params.tabId,
    ...(params.documentId !== undefined ? { documentId: params.documentId } : {}),
    wordId: params.wordId,
    senseId: params.senseId,
    expiresAt: now + CAPABILITY_TOKEN_TTL_MS,
  });
  return token;
}

export function verifyEncounterToken(
  token: string,
  params: EncounterTokenParams,
  now: number = Date.now(),
): boolean {
  if (!token) return false;
  const record = capabilityTokens.get(token);
  if (!record || record.kind !== 'encounter') return false;
  if (record.expiresAt <= now) {
    capabilityTokens.delete(token);
    return false;
  }
  if (
    record.tabId !== params.tabId ||
    record.documentId !== params.documentId ||
    record.wordId !== params.wordId ||
    record.senseId !== params.senseId
  ) {
    return false;
  }
  if (record.documentId !== undefined && !isDocumentCurrentForTab(record.tabId, record.documentId)) {
    return false;
  }
  return true;
}

export function issueUndoToken(
  params: UndoTokenParams,
  now: number = Date.now(),
): string {
  pruneCapabilityTokens(now);
  const token = generateCapabilityToken('undo');
  capabilityTokens.set(token, {
    kind: 'undo',
    tabId: params.tabId,
    ...(params.documentId !== undefined ? { documentId: params.documentId } : {}),
    targetKind: params.targetKind,
    targetId: params.targetId,
    ...(params.senseId !== undefined ? { senseId: params.senseId } : {}),
    expiresAt: now + CAPABILITY_TOKEN_TTL_MS,
  });
  return token;
}

export function consumeUndoToken(
  token: string,
  params: { tabId: number; documentId?: string },
  now: number = Date.now(),
): ConsumedUndoTarget | null {
  if (!token) return null;
  const record = capabilityTokens.get(token);
  if (!record || record.kind !== 'undo') return null;
  if (record.expiresAt <= now) {
    capabilityTokens.delete(token);
    return null;
  }
  if (record.tabId !== params.tabId || record.documentId !== params.documentId) {
    return null;
  }
  if (record.documentId !== undefined && !isDocumentCurrentForTab(record.tabId, record.documentId)) {
    capabilityTokens.delete(token);
    return null;
  }
  capabilityTokens.delete(token);
  return {
    targetKind: record.targetKind,
    targetId: record.targetId,
    ...(record.senseId !== undefined ? { senseId: record.senseId } : {}),
  };
}

export function issueFollowUpWriteToken(
  params: FollowUpWriteTokenParams,
  now: number = Date.now(),
): string {
  pruneCapabilityTokens(now);
  const token = generateCapabilityToken('fup');
  capabilityTokens.set(token, {
    kind: 'followup',
    tabId: params.tabId,
    ...(params.documentId !== undefined ? { documentId: params.documentId } : {}),
    targetKind: params.targetKind,
    targetId: params.targetId,
    ...(params.senseId !== undefined ? { senseId: params.senseId } : {}),
    expiresAt: now + CAPABILITY_TOKEN_TTL_MS,
  });
  return token;
}

export function verifyFollowUpWriteToken(
  token: string,
  params: FollowUpWriteTokenParams,
  now: number = Date.now(),
): boolean {
  if (!token) return false;
  const record = capabilityTokens.get(token);
  if (!record || record.kind !== 'followup') return false;
  if (record.expiresAt <= now) {
    capabilityTokens.delete(token);
    return false;
  }
  if (
    record.tabId !== params.tabId ||
    record.documentId !== params.documentId ||
    record.targetKind !== params.targetKind ||
    record.targetId !== params.targetId ||
    record.senseId !== params.senseId
  ) {
    return false;
  }
  if (record.documentId !== undefined && !isDocumentCurrentForTab(record.tabId, record.documentId)) {
    return false;
  }
  return true;
}

export function revokeTabTokens(tabId: number): void {
  for (const [token, record] of capabilityTokens.entries()) {
    if (record.tabId === tabId) {
      capabilityTokens.delete(token);
    }
  }
}

export function resetTrustStateForTest(): void {
  activeDocuments.clear();
  capabilityTokens.clear();
}
