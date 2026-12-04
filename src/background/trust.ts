import type { ContentCommand } from '../shared/types/messages';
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
  supersededDocumentIds?: string[];
  needsRevalidation?: boolean;
  pendingSpaUrl?: string;
}

export interface TrackedActiveDocumentEntry {
  tabId: number;
  documentId?: string;
  url: string;
  origin: string;
}

export type VerifyContentPageBindingResult =
  | { ok: true; pageUrl: string }
  | { ok: false; code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH'; error: string };

export type VerifyAndEnrollDocumentResult =
  | { ok: true }
  | { ok: false; code: 'STALE_DOCUMENT'; error: string };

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

interface PersistedTrustSessionState {
  activeDocuments: Record<string, ActiveDocumentRecord>;
  capabilityTokens: Record<string, CapabilityRecord>;
}

interface SessionStorageAreaLike {
  get: (
    keys?: string | string[] | Record<string, unknown> | null,
  ) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove?: (keys: string | string[]) => Promise<void>;
  setAccessLevel?: (accessOptions: {
    accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  }) => Promise<void>;
}

export const TRUST_SESSION_STORAGE_KEY = 'luminaread_trust_session_v1';
export const MAX_CAPABILITY_TOKENS = 1000;
export const CAPABILITY_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_ACTIVE_DOCUMENTS = 500;
const MAX_SUPERSEDED_DOCS_PER_TAB = 20;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const activeDocuments = new Map<number, ActiveDocumentRecord>();
const capabilityTokens = new Map<string, CapabilityRecord>();

let trustOpQueue: Promise<void> = Promise.resolve();
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let hydratedStorageRef: SessionStorageAreaLike | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getChromeSessionStorage(): SessionStorageAreaLike | null {
  if (typeof chrome === 'undefined' || !chrome.storage) {
    return null;
  }
  const rawSession = (chrome.storage as unknown as { session?: unknown }).session;
  if (!isPlainRecord(rawSession)) {
    return null;
  }
  const candidate = rawSession as unknown as Partial<SessionStorageAreaLike>;
  if (typeof candidate.get !== 'function' || typeof candidate.set !== 'function') {
    return null;
  }
  return candidate as SessionStorageAreaLike;
}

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

function sanitizeSupersededList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  if (deduped.length === 0) return undefined;
  return deduped.slice(-MAX_SUPERSEDED_DOCS_PER_TAB);
}

function sanitizePersistedActiveDocument(raw: unknown): ActiveDocumentRecord | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.url !== 'string') return null;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
  const documentId =
    typeof raw.documentId === 'string' && raw.documentId.length > 0 ? raw.documentId : undefined;
  const supersededDocumentIds = sanitizeSupersededList(raw.supersededDocumentIds);
  const needsRevalidation = raw.needsRevalidation === true ? true : undefined;
  const safePendingSpa =
    typeof raw.pendingSpaUrl === 'string' ? sanitizeHttpUrl(raw.pendingSpaUrl) : null;
  const pendingSpaUrl = safePendingSpa ? normalizePageUrl(safePendingSpa) : undefined;

  return {
    ...(documentId !== undefined ? { documentId } : {}),
    url: raw.url,
    updatedAt,
    ...(supersededDocumentIds !== undefined ? { supersededDocumentIds } : {}),
    ...(needsRevalidation !== undefined ? { needsRevalidation } : {}),
    ...(pendingSpaUrl !== undefined ? { pendingSpaUrl } : {}),
  };
}

function sanitizePersistedCapabilityRecord(raw: unknown): CapabilityRecord | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.tabId !== 'number' || !Number.isInteger(raw.tabId) || raw.tabId < 0) {
    return null;
  }
  if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) {
    return null;
  }
  const documentId =
    typeof raw.documentId === 'string' && raw.documentId.length > 0 ? raw.documentId : undefined;

  if (raw.kind === 'encounter') {
    if (typeof raw.wordId !== 'string' || typeof raw.senseId !== 'string') return null;
    return {
      kind: 'encounter',
      tabId: raw.tabId,
      ...(documentId !== undefined ? { documentId } : {}),
      wordId: raw.wordId,
      senseId: raw.senseId,
      expiresAt: raw.expiresAt,
    };
  }

  if (raw.kind === 'undo' || raw.kind === 'followup') {
    if (raw.targetKind !== 'word' && raw.targetKind !== 'sentence') return null;
    if (typeof raw.targetId !== 'string') return null;
    const senseId =
      typeof raw.senseId === 'string' && raw.senseId.length > 0 ? raw.senseId : undefined;
    return {
      kind: raw.kind,
      tabId: raw.tabId,
      ...(documentId !== undefined ? { documentId } : {}),
      targetKind: raw.targetKind,
      targetId: raw.targetId,
      ...(senseId !== undefined ? { senseId } : {}),
      expiresAt: raw.expiresAt,
    };
  }

  return null;
}

async function loadTrustStateFromSession(
  sessionStorage: SessionStorageAreaLike | null,
): Promise<void> {
  if (!sessionStorage) {
    return;
  }

  if (typeof sessionStorage.setAccessLevel === 'function') {
    try {
      await sessionStorage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    } catch {
      // Ignore environments/mocks where setAccessLevel is unsupported
    }
  }

  const stored = await sessionStorage.get(TRUST_SESSION_STORAGE_KEY);
  const rawState = stored?.[TRUST_SESSION_STORAGE_KEY];
  if (!isPlainRecord(rawState)) {
    return;
  }

  activeDocuments.clear();
  if (isPlainRecord(rawState.activeDocuments)) {
    const entries: Array<[number, ActiveDocumentRecord]> = [];
    for (const [key, val] of Object.entries(rawState.activeDocuments)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
      const tabId = Number(key);
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      const sanitized = sanitizePersistedActiveDocument(val);
      if (sanitized) {
        entries.push([tabId, sanitized]);
      }
    }
    const bounded = entries.slice(-MAX_TRACKED_ACTIVE_DOCUMENTS);
    for (const [tabId, rec] of bounded) {
      activeDocuments.set(tabId, rec);
    }
  }

  capabilityTokens.clear();
  if (isPlainRecord(rawState.capabilityTokens)) {
    const entries: Array<[string, CapabilityRecord]> = [];
    for (const [token, val] of Object.entries(rawState.capabilityTokens)) {
      if (!token || FORBIDDEN_RECORD_KEYS.has(token)) continue;
      const sanitized = sanitizePersistedCapabilityRecord(val);
      if (sanitized) {
        entries.push([token, sanitized]);
      }
    }
    const bounded = entries.slice(-MAX_CAPABILITY_TOKENS);
    for (const [token, rec] of bounded) {
      capabilityTokens.set(token, rec);
    }
  }
}

export function ensureTrustStateLoaded(): Promise<void> {
  const sessionStorage = getChromeSessionStorage();
  if (hydrated && hydratedStorageRef === sessionStorage) {
    return Promise.resolve();
  }
  if (hydratePromise && hydratedStorageRef === sessionStorage) {
    return hydratePromise;
  }

  hydratedStorageRef = sessionStorage;
  const run = loadTrustStateFromSession(sessionStorage).then(
    () => {
      if (hydratePromise === run) {
        hydrated = true;
      }
    },
    (err) => {
      if (hydratePromise === run) {
        hydratePromise = null;
        hydratedStorageRef = null;
        hydrated = false;
      }
      throw err;
    },
  );
  hydratePromise = run;
  return run;
}

async function persistTrustState(): Promise<void> {
  const sessionStorage = getChromeSessionStorage();
  if (!sessionStorage) {
    return;
  }

  const serializedDocs: Record<string, ActiveDocumentRecord> = {};
  for (const [tabId, rec] of activeDocuments.entries()) {
    serializedDocs[String(tabId)] = {
      ...(rec.documentId !== undefined ? { documentId: rec.documentId } : {}),
      url: rec.url,
      updatedAt: rec.updatedAt,
      ...(rec.supersededDocumentIds && rec.supersededDocumentIds.length > 0
        ? { supersededDocumentIds: [...rec.supersededDocumentIds] }
        : {}),
      ...(rec.needsRevalidation ? { needsRevalidation: true } : {}),
      ...(rec.pendingSpaUrl !== undefined ? { pendingSpaUrl: rec.pendingSpaUrl } : {}),
    };
  }

  const serializedTokens: Record<string, CapabilityRecord> = {};
  for (const [token, rec] of capabilityTokens.entries()) {
    serializedTokens[token] = { ...rec };
  }

  const payload: PersistedTrustSessionState = {
    activeDocuments: serializedDocs,
    capabilityTokens: serializedTokens,
  };
  await sessionStorage.set({ [TRUST_SESSION_STORAGE_KEY]: payload });
}

function runTrustOp<T>(op: () => Promise<T>): Promise<T> {
  const run = async () => {
    await ensureTrustStateLoaded();
    return op();
  };
  const next = trustOpQueue.then(run, run);
  trustOpQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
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

function isDocumentCurrentForTabSync(tabId: number, documentId?: string): boolean {
  const tracked = activeDocuments.get(tabId);
  if (!tracked) return false;
  if (tracked.needsRevalidation) return false;
  if (documentId !== undefined && tracked.supersededDocumentIds?.includes(documentId)) {
    return false;
  }
  if (tracked.documentId !== undefined) {
    return documentId !== undefined && documentId === tracked.documentId;
  }
  return documentId === undefined;
}

function appendSupersededDocumentId(
  existingList: string[] | undefined,
  supersededId: string | undefined,
  removeId?: string,
): string[] | undefined {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of existingList ?? []) {
    if (!id || id === removeId || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  if (supersededId && supersededId !== removeId && !seen.has(supersededId)) {
    next.push(supersededId);
  }
  if (next.length === 0) return undefined;
  return next.slice(-MAX_SUPERSEDED_DOCS_PER_TAB);
}

function staleDocumentFailure(): { ok: false; code: 'STALE_DOCUMENT'; error: string } {
  return {
    ok: false,
    code: 'STALE_DOCUMENT',
    error: '当前页面文档已过期，请刷新页面后重试。',
  };
}

async function pingDocumentReady(
  tabId: number,
  target: { documentId?: string; expectedUrl?: string },
): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.tabs?.sendMessage !== 'function') {
    return false;
  }
  const cmd: ContentCommand = {
    type: 'PING_CONTENT_READY',
    ...(target.expectedUrl ? { expectedUrl: target.expectedUrl } : {}),
  };
  const options: chrome.tabs.MessageSendOptions = {
    frameId: 0,
    ...(target.documentId !== undefined ? { documentId: target.documentId } : {}),
  };
  try {
    const res = (await chrome.tabs.sendMessage(tabId, cmd, options)) as
      | { ok?: boolean; ready?: boolean }
      | undefined;
    return Boolean(res && (res.ok === true || res.ready === true));
  } catch {
    return false;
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
 * Strictly fail-closed trusted extension surface check (popup.html or study.html only).
 * Undefined, foreign, subframe, and content-script senders always return false.
 */
export function isTrustedExtensionSurface(
  sender?: chrome.runtime.MessageSender,
): boolean {
  return isTrustedExtensionSurfaceStrict(sender);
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
  if (isTrustedExtensionSurfaceStrict(sender)) {
    return payloadUrl ? normalizePageUrl(payloadUrl) : '';
  }

  const tabUrl = sender?.tab?.url;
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
  if (isTrustedExtensionSurfaceStrict(sender)) {
    return rawSourceUrl;
  }
  const tabOrigin = parseWebOrigin(sender?.tab?.url);
  const sourceOrigin = parseWebOrigin(rawSourceUrl);
  if (tabOrigin && sourceOrigin && tabOrigin === sourceOrigin) {
    return rawSourceUrl;
  }
  return fallbackAuthoritativeUrl || sender?.tab?.url || '';
}

function upsertActiveDocumentInMemory(
  tabId: number,
  info: {
    documentId?: string;
    url: string;
    updatedAt?: number;
    preserveDocumentIdIfMissing?: boolean;
  },
): void {
  const existing = activeDocuments.get(tabId);
  if (!existing && activeDocuments.size >= MAX_TRACKED_ACTIVE_DOCUMENTS) {
    const oldestTabId = activeDocuments.keys().next().value;
    if (oldestTabId !== undefined) {
      activeDocuments.delete(oldestTabId);
    }
  }

  const resolvedDocId =
    info.documentId ??
    (info.preserveDocumentIdIfMissing && existing && !existing.needsRevalidation
      ? existing.documentId
      : undefined);

  const supersededDocumentIds = appendSupersededDocumentId(
    existing?.supersededDocumentIds,
    existing?.documentId && resolvedDocId && existing.documentId !== resolvedDocId
      ? existing.documentId
      : undefined,
    resolvedDocId,
  );

  // Delete and re-insert to refresh insertion order
  activeDocuments.delete(tabId);
  activeDocuments.set(tabId, {
    ...(resolvedDocId !== undefined ? { documentId: resolvedDocId } : {}),
    url: info.url,
    updatedAt: info.updatedAt ?? Date.now(),
    ...(supersededDocumentIds !== undefined ? { supersededDocumentIds } : {}),
  });
}

export function recordActiveDocument(
  tabId: number,
  info: {
    documentId?: string;
    url: string;
    updatedAt?: number;
    preserveDocumentIdIfMissing?: boolean;
  },
): Promise<void> {
  return runTrustOp(async () => {
    upsertActiveDocumentInMemory(tabId, info);
    await persistTrustState();
  });
}

export function getTrackedActiveDocumentForTab(
  tabId: number,
): Promise<ActiveDocumentRecord | undefined> {
  return runTrustOp(async () => {
    const rec = activeDocuments.get(tabId);
    if (!rec) return undefined;
    return {
      ...rec,
      ...(rec.supersededDocumentIds
        ? { supersededDocumentIds: [...rec.supersededDocumentIds] }
        : {}),
    };
  });
}

export function getTrackedActiveDocuments(): Promise<TrackedActiveDocumentEntry[]> {
  return runTrustOp(async () => {
    const result: TrackedActiveDocumentEntry[] = [];
    for (const [tabId, rec] of activeDocuments.entries()) {
      result.push({
        tabId,
        ...(rec.documentId !== undefined ? { documentId: rec.documentId } : {}),
        url: rec.url,
        origin: parseWebOrigin(rec.url) ?? '',
      });
    }
    return result;
  });
}

export function verifyAndEnrollContentDocument(
  ctx: ContentSenderContext,
): Promise<VerifyAndEnrollDocumentResult> {
  const safeCtxUrl = sanitizeHttpUrl(ctx.tabUrl);
  const normalizedCtxUrl = safeCtxUrl ? normalizePageUrl(safeCtxUrl) : '';
  if (!normalizedCtxUrl) {
    return Promise.resolve(staleDocumentFailure());
  }

  return runTrustOp(async () => {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.get === 'function') {
      let tab: chrome.tabs.Tab | undefined;
      try {
        tab = await chrome.tabs.get(ctx.tabId);
      } catch {
        return staleDocumentFailure();
      }
      if (!tab || typeof tab.url !== 'string' || !tab.url.trim()) {
        return staleDocumentFailure();
      }
      const safeCurrentUrl = sanitizeHttpUrl(tab.url);
      const normalizedCurrentUrl = safeCurrentUrl ? normalizePageUrl(safeCurrentUrl) : '';
      if (!normalizedCurrentUrl || normalizedCurrentUrl !== normalizedCtxUrl) {
        return staleDocumentFailure();
      }
    }

    const tracked = activeDocuments.get(ctx.tabId);
    if (tracked && tracked.documentId === ctx.documentId && !tracked.needsRevalidation) {
      upsertActiveDocumentInMemory(ctx.tabId, {
        ...(ctx.documentId !== undefined ? { documentId: ctx.documentId } : {}),
        url: normalizedCtxUrl,
      });
      await persistTrustState();
      return { ok: true };
    }

    const hasSendMessage =
      typeof chrome !== 'undefined' && typeof chrome.tabs?.sendMessage === 'function';

    if (hasSendMessage) {
      if (tracked?.documentId !== undefined && tracked.documentId !== ctx.documentId) {
        const trackedAlive = await pingDocumentReady(ctx.tabId, {
          documentId: tracked.documentId,
        });
        if (trackedAlive) {
          return staleDocumentFailure();
        }
      }

      const candidateAlive = await pingDocumentReady(ctx.tabId, {
        ...(ctx.documentId !== undefined ? { documentId: ctx.documentId } : {}),
        expectedUrl: ctx.tabUrl,
      });
      if (!candidateAlive) {
        return staleDocumentFailure();
      }

      upsertActiveDocumentInMemory(ctx.tabId, {
        ...(ctx.documentId !== undefined ? { documentId: ctx.documentId } : {}),
        url: normalizedCtxUrl,
      });
      await persistTrustState();
      return { ok: true };
    }

    // Minimal unit mock fallback without chrome.tabs.sendMessage
    if (
      ctx.documentId !== undefined &&
      tracked?.supersededDocumentIds?.includes(ctx.documentId)
    ) {
      return staleDocumentFailure();
    }
    if (tracked?.needsRevalidation) {
      return staleDocumentFailure();
    }
    if (tracked?.documentId !== undefined && ctx.documentId !== tracked.documentId) {
      return staleDocumentFailure();
    }

    upsertActiveDocumentInMemory(ctx.tabId, {
      ...(ctx.documentId !== undefined ? { documentId: ctx.documentId } : {}),
      url: normalizedCtxUrl,
    });
    await persistTrustState();
    return { ok: true };
  });
}

export function isDocumentCurrentForTab(
  tabId: number,
  documentId?: string,
): Promise<boolean> {
  return runTrustOp(async () => isDocumentCurrentForTabSync(tabId, documentId));
}

export function clearActiveDocumentForTab(tabId: number): Promise<void> {
  return runTrustOp(async () => {
    if (activeDocuments.delete(tabId)) {
      await persistTrustState();
    }
  });
}

export function markTabNavigated(
  tabId: number,
  options?: { nextUrl?: string },
): Promise<void> {
  return runTrustOp(async () => {
    let changed = false;

    for (const [token, record] of capabilityTokens.entries()) {
      if (record.tabId === tabId) {
        capabilityTokens.delete(token);
        changed = true;
      }
    }

    const tracked = activeDocuments.get(tabId);
    if (tracked) {
      const supersededDocumentIds = appendSupersededDocumentId(
        tracked.supersededDocumentIds,
        tracked.documentId,
      );
      const safeNextUrl = options?.nextUrl ? sanitizeHttpUrl(options.nextUrl) : null;
      const normalizedNextUrl = safeNextUrl ? normalizePageUrl(safeNextUrl) : '';
      const trackedOrigin = parseWebOrigin(tracked.url);
      const nextOrigin = normalizedNextUrl ? parseWebOrigin(normalizedNextUrl) : null;
      const pendingSpaUrl =
        trackedOrigin && nextOrigin && trackedOrigin === nextOrigin
          ? normalizedNextUrl
          : undefined;
      activeDocuments.set(tabId, {
        ...(tracked.documentId !== undefined ? { documentId: tracked.documentId } : {}),
        url: tracked.url,
        updatedAt: tracked.updatedAt,
        ...(supersededDocumentIds !== undefined ? { supersededDocumentIds } : {}),
        needsRevalidation: true,
        ...(pendingSpaUrl !== undefined ? { pendingSpaUrl } : {}),
      });
      changed = true;
    }

    if (changed) {
      await persistTrustState();
    }
  });
}

export const invalidateTabDocument = markTabNavigated;

/**
 * Checks whether a content-script sender belongs to the currently active document of its tab.
 *
 * Chromium emits `chrome.tabs.onUpdated({ status: 'loading', url })` for same-document SPA
 * transitions (`history.pushState` / `replaceState`), which marks the tracked document as
 * `needsRevalidation`. When a subsequent request arrives from that exact same `documentId` on
 * a same-origin SPA URL, fail-closed live revalidation (`chrome.tabs.get` + `PING_CONTENT_READY`
 * scoped to `documentId` + `expectedUrl`) distinguishes a live SPA navigation from a reloaded,
 * cross-document, or BFCache-frozen stale document.
 */
export async function ensureContentDocumentCurrent(ctx: ContentSenderContext): Promise<boolean> {
  if (await isDocumentCurrentForTab(ctx.tabId, ctx.documentId)) {
    return true;
  }

  if (
    ctx.documentId === undefined ||
    typeof chrome === 'undefined' ||
    typeof chrome.tabs?.sendMessage !== 'function'
  ) {
    return false;
  }

  const safeCtxUrl = sanitizeHttpUrl(ctx.tabUrl);
  const normalizedCtxUrl = safeCtxUrl ? normalizePageUrl(safeCtxUrl) : '';
  if (!normalizedCtxUrl) {
    return false;
  }

  const tracked = await getTrackedActiveDocumentForTab(ctx.tabId);
  if (!tracked || !tracked.needsRevalidation || tracked.documentId !== ctx.documentId) {
    return false;
  }

  const trackedOrigin = parseWebOrigin(tracked.url);
  const ctxOrigin = parseWebOrigin(normalizedCtxUrl);
  if (!trackedOrigin || !ctxOrigin || trackedOrigin !== ctxOrigin) {
    return false;
  }
  if (tracked.url === normalizedCtxUrl && tracked.pendingSpaUrl !== normalizedCtxUrl) {
    return false;
  }

  const revalidated = await verifyAndEnrollContentDocument(ctx);
  return revalidated.ok;
}

export async function verifyContentPageBinding(
  ctx: ContentSenderContext,
  expectedPageUrl?: string,
): Promise<VerifyContentPageBindingResult> {
  if (!(await ensureContentDocumentCurrent(ctx))) {
    return staleDocumentFailure();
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
): Promise<string> {
  return runTrustOp(async () => {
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
    try {
      await persistTrustState();
    } catch (err) {
      capabilityTokens.delete(token);
      throw err;
    }
    return token;
  });
}

export function verifyEncounterToken(
  token: string,
  params: EncounterTokenParams,
  now: number = Date.now(),
): Promise<boolean> {
  if (!token) return Promise.resolve(false);
  return runTrustOp(async () => {
    const record = capabilityTokens.get(token);
    if (!record || record.kind !== 'encounter') return false;
    if (record.expiresAt <= now) {
      capabilityTokens.delete(token);
      await persistTrustState();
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
    if (!isDocumentCurrentForTabSync(record.tabId, record.documentId)) {
      return false;
    }
    return true;
  });
}

export function issueUndoToken(
  params: UndoTokenParams,
  now: number = Date.now(),
): Promise<string> {
  return runTrustOp(async () => {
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
    try {
      await persistTrustState();
    } catch (err) {
      capabilityTokens.delete(token);
      throw err;
    }
    return token;
  });
}

export function consumeUndoToken(
  token: string,
  params: { tabId: number; documentId?: string },
  now: number = Date.now(),
): Promise<ConsumedUndoTarget | null> {
  if (!token) return Promise.resolve(null);
  return runTrustOp(async () => {
    const record = capabilityTokens.get(token);
    if (!record || record.kind !== 'undo') return null;
    if (record.expiresAt <= now) {
      capabilityTokens.delete(token);
      await persistTrustState();
      return null;
    }
    if (record.tabId !== params.tabId || record.documentId !== params.documentId) {
      return null;
    }
    if (!isDocumentCurrentForTabSync(record.tabId, record.documentId)) {
      capabilityTokens.delete(token);
      await persistTrustState();
      return null;
    }
    capabilityTokens.delete(token);
    try {
      await persistTrustState();
    } catch (err) {
      capabilityTokens.set(token, record);
      throw err;
    }
    return {
      targetKind: record.targetKind,
      targetId: record.targetId,
      ...(record.senseId !== undefined ? { senseId: record.senseId } : {}),
    };
  });
}

export function issueFollowUpWriteToken(
  params: FollowUpWriteTokenParams,
  now: number = Date.now(),
): Promise<string> {
  return runTrustOp(async () => {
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
    try {
      await persistTrustState();
    } catch (err) {
      capabilityTokens.delete(token);
      throw err;
    }
    return token;
  });
}

export function verifyFollowUpWriteToken(
  token: string,
  params: FollowUpWriteTokenParams,
  now: number = Date.now(),
): Promise<boolean> {
  if (!token) return Promise.resolve(false);
  return runTrustOp(async () => {
    const record = capabilityTokens.get(token);
    if (!record || record.kind !== 'followup') return false;
    if (record.expiresAt <= now) {
      capabilityTokens.delete(token);
      await persistTrustState();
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
    if (!isDocumentCurrentForTabSync(record.tabId, record.documentId)) {
      return false;
    }
    return true;
  });
}

export function revokeTabTokens(tabId: number): Promise<void> {
  return runTrustOp(async () => {
    let changed = false;
    for (const [token, record] of capabilityTokens.entries()) {
      if (record.tabId === tabId) {
        capabilityTokens.delete(token);
        changed = true;
      }
    }
    if (changed) {
      await persistTrustState();
    }
  });
}

export function simulateWorkerRestartForTest(): void {
  activeDocuments.clear();
  capabilityTokens.clear();
  hydrated = false;
  hydratePromise = null;
  hydratedStorageRef = null;
  trustOpQueue = Promise.resolve();
}

export function resetTrustStateForTest(): Promise<void> {
  activeDocuments.clear();
  capabilityTokens.clear();
  hydrated = false;
  hydratePromise = null;
  hydratedStorageRef = null;

  const sessionStorage = getChromeSessionStorage();
  if (sessionStorage && typeof sessionStorage.remove === 'function') {
    const cleanup = Promise.resolve(sessionStorage.remove(TRUST_SESSION_STORAGE_KEY)).catch(
      () => {},
    );
    trustOpQueue = cleanup;
    return cleanup;
  }
  trustOpQueue = Promise.resolve();
  return Promise.resolve();
}
