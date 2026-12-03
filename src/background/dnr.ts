import type {
  ProviderConfig,
  PublicProviderConfig,
  PublicSettings,
  Settings,
} from '../shared/types/settings';
import {
  resolveAndValidateLlmEndpoint,
  validateLlmBaseUrl,
} from '../shared/validation/url-security';

export const DNR_RULE_ID_BASE = 1000;
export const DNR_COMMITTED_ID_BASE = 1000;
export const DNR_COMMITTED_ID_MAX = 1004;
export const DNR_TEMP_ID_BASE = 1004;
export const DNR_TEMP_ID_MAX = 1008;

export type DnrProviderLike =
  | Pick<ProviderConfig, 'baseUrl' | 'stripOriginHeader'>
  | Pick<PublicProviderConfig, 'baseUrl' | 'stripOriginHeader'>;

export type DnrSettingsLike =
  | Pick<Settings, 'primaryProvider' | 'fastTranslationProvider'>
  | Pick<PublicSettings, 'primaryProvider' | 'fastTranslationProvider'>;

export interface SyncOriginStripRulesOptions {
  checkPermissions?: boolean;
  sweepAllTempRules?: boolean;
}

export class DnrConflictBusyError extends Error {
  readonly code = 'DNR_CONFLICT_BUSY' as const;

  constructor(message = '当前存在使用相同端点的进行中请求，请稍后再试。') {
    super(message);
    this.name = 'DnrConflictBusyError';
  }
}

interface EndpointUseEntry {
  stripTrue: number;
  stripFalse: number;
  waiters: Set<() => void>;
}

interface SuppressedCommittedEntry {
  refCount: number;
  removedRules: chrome.declarativeNetRequest.Rule[];
  epochAtRemove: number;
}

let dnrMutexTail: Promise<void> = Promise.resolve();
let dnrReadyPromise: Promise<void> | null = null;
let committedSynced = false;
let committedSyncEpoch = 0;
const activeTempRuleIds = new Set<number>();
const activeEndpointUses = new Map<string, EndpointUseEntry>();
const suppressedCommittedByFilter = new Map<string, SuppressedCommittedEntry>();

function getExtensionId(): string | null {
  if (typeof chrome === 'undefined') return null;
  const id = chrome.runtime?.id;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
}

async function hasOriginPermission(
  originPattern: string,
  checkPermissions: boolean,
): Promise<boolean> {
  if (!checkPermissions) return true;
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
    return true;
  }
  try {
    return await chrome.permissions.contains({ origins: [originPattern] });
  } catch {
    return false;
  }
}

function buildOriginStripRule(
  id: number,
  urlFilter: string,
  extensionId: string,
): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
      requestHeaders: [
        {
          header: 'Origin',
          operation: 'remove' as chrome.declarativeNetRequest.HeaderOperation,
        },
      ],
    },
    condition: {
      urlFilter,
      isUrlFilterCaseSensitive: true,
      initiatorDomains: [extensionId],
      resourceTypes: [
        'xmlhttprequest' as chrome.declarativeNetRequest.ResourceType,
        'other' as chrome.declarativeNetRequest.ResourceType,
      ],
    },
  };
}

export function extractEndpointUrlFilter(
  baseUrl: string,
  endpointSuffix?: string,
): string | null {
  if (endpointSuffix !== undefined) {
    const resolved = resolveAndValidateLlmEndpoint(baseUrl, endpointSuffix);
    if (!resolved.ok) return null;
    const origin = `${resolved.url.protocol.toLowerCase()}//${resolved.url.host.toLowerCase()}`;
    const normalizedPath = resolved.pathname.replace(/\/+$/, '');
    if (!normalizedPath || normalizedPath === '/') {
      return `|${origin}/*`;
    }
    return `|${origin}${normalizedPath}/*`;
  }

  const checked = validateLlmBaseUrl(baseUrl);
  if (!checked.ok) return null;
  const origin = `${checked.url.protocol.toLowerCase()}//${checked.url.host.toLowerCase()}`;
  const normalizedPath = checked.url.pathname.replace(/\/+$/, '');
  if (!normalizedPath || normalizedPath === '/') {
    return `|${origin}/*`;
  }
  return `|${origin}${normalizedPath}/*`;
}

export function extractHostFilter(baseUrl: string): string | null {
  return extractEndpointUrlFilter(baseUrl);
}

export function runDnrSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = dnrMutexTail.then(fn, fn);
  dnrMutexTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function getOrCreateEndpointEntry(filter: string): EndpointUseEntry {
  let entry = activeEndpointUses.get(filter);
  if (!entry) {
    entry = { stripTrue: 0, stripFalse: 0, waiters: new Set() };
    activeEndpointUses.set(filter, entry);
  }
  return entry;
}

function pruneEndpointEntryIfEmpty(filter: string): void {
  const entry = activeEndpointUses.get(filter);
  if (!entry) return;
  if (entry.stripTrue === 0 && entry.stripFalse === 0 && entry.waiters.size === 0) {
    activeEndpointUses.delete(filter);
  }
}

function getTotalActiveCount(filter: string): number {
  const entry = activeEndpointUses.get(filter);
  if (!entry) return 0;
  return entry.stripTrue + entry.stripFalse;
}

function notifyEndpointWaiters(filter: string): void {
  const current = activeEndpointUses.get(filter);
  if (!current) return;
  if (current.waiters.size > 0) {
    for (const waiter of Array.from(current.waiters)) {
      waiter();
    }
  }
  pruneEndpointEntryIfEmpty(filter);
}

function isFilterBusyForTransition(filter: string, desiredStrip: boolean): boolean {
  if (getTotalActiveCount(filter) > 0) return true;
  if (desiredStrip && suppressedCommittedByFilter.has(filter)) return true;
  return false;
}

function waitForEndpointDrain(
  filter: string,
  desiredStrip: boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (!isFilterBusyForTransition(filter, desiredStrip)) {
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const entry = getOrCreateEndpointEntry(filter);
    let settled = false;

    const cleanup = () => {
      entry.waiters.delete(onRelease);
      clearTimeout(timer);
      pruneEndpointEntryIfEmpty(filter);
    };

    const onRelease = () => {
      if (settled) return;
      if (!isFilterBusyForTransition(filter, desiredStrip)) {
        settled = true;
        cleanup();
        resolve(true);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(!isFilterBusyForTransition(filter, desiredStrip));
    }, timeoutMs);

    entry.waiters.add(onRelease);
  });
}

export function acquireEndpointUse(baseUrl: string, stripOriginHeader: boolean): () => void {
  const filter = extractEndpointUrlFilter(baseUrl);
  if (!filter) {
    return () => {};
  }

  const entry = getOrCreateEndpointEntry(filter);
  if (stripOriginHeader) {
    entry.stripTrue += 1;
  } else {
    entry.stripFalse += 1;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;

    const current = activeEndpointUses.get(filter);
    if (!current) return;
    if (stripOriginHeader) {
      current.stripTrue = Math.max(0, current.stripTrue - 1);
    } else {
      current.stripFalse = Math.max(0, current.stripFalse - 1);
    }

    notifyEndpointWaiters(filter);
  };
}

async function syncOriginStripRulesLocked(
  settings: DnrSettingsLike,
  options?: SyncOriginStripRulesOptions,
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) {
    committedSynced = true;
    return;
  }

  const checkPermissions = options?.checkPermissions !== false;
  const sweepAllTempRules = options?.sweepAllTempRules === true;
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing
    .map((r) => r.id)
    .filter((id) => {
      if (id >= DNR_COMMITTED_ID_BASE && id < DNR_COMMITTED_ID_MAX) {
        return true;
      }
      if (id >= DNR_TEMP_ID_BASE && id < DNR_TEMP_ID_MAX) {
        return sweepAllTempRules || !activeTempRuleIds.has(id);
      }
      return false;
    });

  const extensionId = getExtensionId();
  const addRules: chrome.declarativeNetRequest.Rule[] = [];

  if (extensionId) {
    const providers: DnrProviderLike[] = [settings.primaryProvider];
    if (settings.fastTranslationProvider) {
      providers.push(settings.fastTranslationProvider);
    }

    const uniqueFilters = new Set<string>();
    for (const provider of providers) {
      if (!provider.stripOriginHeader) continue;
      const checked = validateLlmBaseUrl(provider.baseUrl);
      if (!checked.ok) continue;
      const filter = extractEndpointUrlFilter(provider.baseUrl);
      if (!filter || uniqueFilters.has(filter)) continue;
      const permitted = await hasOriginPermission(checked.originPattern, checkPermissions);
      if (!permitted) continue;
      uniqueFilters.add(filter);
    }

    const maxCommitted = DNR_COMMITTED_ID_MAX - DNR_COMMITTED_ID_BASE;
    let idx = 0;
    for (const urlFilter of uniqueFilters) {
      if (idx >= maxCommitted) break;
      addRules.push(buildOriginStripRule(DNR_COMMITTED_ID_BASE + idx, urlFilter, extensionId));
      idx += 1;
    }
  }

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules,
  });

  if (sweepAllTempRules) {
    activeTempRuleIds.clear();
  }
  suppressedCommittedByFilter.clear();
  committedSyncEpoch += 1;
  committedSynced = true;
}

export async function syncOriginStripRules(
  settings: DnrSettingsLike,
  options?: SyncOriginStripRulesOptions,
): Promise<void> {
  await runDnrSerialized(() => syncOriginStripRulesLocked(settings, options));
}

export async function ensureDnrReady(
  loadCommittedSettings?: () => Promise<DnrSettingsLike>,
): Promise<void> {
  if (committedSynced) {
    return;
  }
  if (dnrReadyPromise) {
    return dnrReadyPromise;
  }
  if (!loadCommittedSettings) {
    return;
  }

  const run = (async () => {
    const settings = await loadCommittedSettings();
    await syncOriginStripRules(settings, { sweepAllTempRules: true });
  })();

  dnrReadyPromise = run;
  try {
    await run;
  } catch (err) {
    if (dnrReadyPromise === run) {
      dnrReadyPromise = null;
    }
    throw err;
  }
}

export async function withTemporaryOriginStripRule<T>(
  provider: DnrProviderLike,
  fn: () => Promise<T>,
  options?: { drainTimeoutMs?: number },
): Promise<T> {
  if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) {
    return fn();
  }

  const checked = validateLlmBaseUrl(provider.baseUrl);
  if (!checked.ok) {
    return fn();
  }

  const targetFilter = extractEndpointUrlFilter(provider.baseUrl);
  if (!targetFilter) {
    return fn();
  }

  const desiredStrip = Boolean(provider.stripOriginHeader);
  const drainTimeoutMs = options?.drainTimeoutMs ?? 5000;
  const deadline = Date.now() + Math.max(0, drainTimeoutMs);

  type TransitionPlan =
    | { kind: 'noop' }
    | { kind: 'temp_added'; tempId: number }
    | { kind: 'committed_suppressed'; filter: string };

  let plan: TransitionPlan = { kind: 'noop' };

  while (true) {
    const step = await runDnrSerialized(
      async (): Promise<{ status: 'busy' } | { status: 'ready'; plan: TransitionPlan }> => {
        const suppressed = suppressedCommittedByFilter.get(targetFilter);
        if (suppressed) {
          if (!desiredStrip) {
            suppressed.refCount += 1;
            return {
              status: 'ready',
              plan: { kind: 'committed_suppressed', filter: targetFilter },
            };
          }
          return { status: 'busy' };
        }

        const existing = await chrome.declarativeNetRequest.getDynamicRules();
        const matchingCommitted = existing.filter(
          (r) =>
            r.id >= DNR_COMMITTED_ID_BASE &&
            r.id < DNR_COMMITTED_ID_MAX &&
            r.condition?.urlFilter === targetFilter,
        );
        const inCommitted = matchingCommitted.length > 0;

        if (inCommitted === desiredStrip) {
          return { status: 'ready', plan: { kind: 'noop' } };
        }

        if (isFilterBusyForTransition(targetFilter, desiredStrip)) {
          return { status: 'busy' };
        }

        if (inCommitted && !desiredStrip) {
          const epochAtRemove = committedSyncEpoch;
          await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: matchingCommitted.map((r) => r.id),
            addRules: [],
          });
          suppressedCommittedByFilter.set(targetFilter, {
            refCount: 1,
            removedRules: matchingCommitted,
            epochAtRemove,
          });
          return {
            status: 'ready',
            plan: { kind: 'committed_suppressed', filter: targetFilter },
          };
        }

        const extensionId = getExtensionId();
        if (!extensionId) {
          return { status: 'ready', plan: { kind: 'noop' } };
        }

        const permitted = await hasOriginPermission(checked.originPattern, true);
        if (!permitted) {
          return { status: 'ready', plan: { kind: 'noop' } };
        }

        const usedIds = new Set<number>(existing.map((r) => r.id));
        for (const activeId of activeTempRuleIds) {
          usedIds.add(activeId);
        }

        let tempId: number | null = null;
        for (let candidate = DNR_TEMP_ID_BASE; candidate < DNR_TEMP_ID_MAX; candidate += 1) {
          if (!usedIds.has(candidate)) {
            tempId = candidate;
            break;
          }
        }
        if (tempId === null) {
          throw new DnrConflictBusyError('临时诊断规则槽位已满，请稍后再试。');
        }

        const rule = buildOriginStripRule(tempId, targetFilter, extensionId);
        activeTempRuleIds.add(tempId);
        try {
          await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [],
            addRules: [rule],
          });
        } catch (err) {
          activeTempRuleIds.delete(tempId);
          throw err;
        }

        return { status: 'ready', plan: { kind: 'temp_added', tempId } };
      },
    );

    if (step.status === 'ready') {
      plan = step.plan;
      break;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DnrConflictBusyError();
    }

    const drained = await waitForEndpointDrain(targetFilter, desiredStrip, remainingMs);
    if (!drained) {
      throw new DnrConflictBusyError();
    }
  }

  try {
    return await fn();
  } finally {
    if (plan.kind === 'temp_added') {
      const tempIdToRemove = plan.tempId;
      await runDnrSerialized(async () => {
        try {
          await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [tempIdToRemove],
            addRules: [],
          });
        } finally {
          activeTempRuleIds.delete(tempIdToRemove);
        }
      });
    } else if (plan.kind === 'committed_suppressed') {
      const filterToRestore = plan.filter;
      await runDnrSerialized(async () => {
        const entry = suppressedCommittedByFilter.get(filterToRestore);
        if (!entry) return;
        entry.refCount -= 1;
        if (entry.refCount > 0) return;
        suppressedCommittedByFilter.delete(filterToRestore);
        try {
          if (committedSyncEpoch !== entry.epochAtRemove) {
            return;
          }
          await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: entry.removedRules.map((r) => r.id),
            addRules: entry.removedRules,
          });
        } finally {
          notifyEndpointWaiters(filterToRestore);
        }
      });
    }
  }
}

export function resetDnrStateForTest(): void {
  dnrMutexTail = Promise.resolve();
  dnrReadyPromise = null;
  committedSynced = false;
  committedSyncEpoch = 0;
  activeTempRuleIds.clear();
  suppressedCommittedByFilter.clear();
  for (const entry of activeEndpointUses.values()) {
    entry.waiters.clear();
  }
  activeEndpointUses.clear();
}
