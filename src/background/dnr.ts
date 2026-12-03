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
}

interface ActiveDiagnosticEntry {
  id: number;
  urlFilter: string;
  stripOriginHeader: boolean;
  origin: string;
  suppressedRuleIds: number[];
}

interface SuppressedCommittedEntry {
  id: number;
  urlFilter: string;
  rule: chrome.declarativeNetRequest.Rule;
  refCount: number;
  epochAtRemove: number;
}

let dnrMutexTail: Promise<void> = Promise.resolve();
let dnrReadyPromise: Promise<void> | null = null;
let committedSynced = false;
let committedSyncEpoch = 0;
let nextDiagnosticId = 1;
const activeTempRuleIds = new Set<number>();
const activeEndpointUses = new Map<string, EndpointUseEntry>();
const activeDiagnostics = new Map<number, ActiveDiagnosticEntry>();
const suppressedCommittedById = new Map<number, SuppressedCommittedEntry>();
const drainWaiters = new Set<() => void>();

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

function parseEndpointFilter(filter: string): { origin: string; path: string } | null {
  if (typeof filter !== 'string' || !filter) return null;
  let raw = filter.startsWith('|') ? filter.slice(1) : filter;
  if (raw.endsWith('/*')) {
    raw = raw.slice(0, -2);
  } else if (raw.endsWith('*')) {
    raw = raw.slice(0, -1);
  }
  try {
    const parsed = new URL(raw);
    const origin = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`;
    const path = parsed.pathname.replace(/\/+$/, '');
    return {
      origin,
      path: path === '/' ? '' : path,
    };
  } catch {
    return null;
  }
}

/**
 * Matches Chrome's case-sensitive, path-segment-bounded DNR urlFilter rules:
 * two filters overlap iff they share the same scheme/host/port origin and one
 * is a case-sensitive path-segment prefix of the other.
 */
export function endpointFiltersOverlap(filterA: string, filterB: string): boolean {
  if (filterA === filterB) return true;
  const a = parseEndpointFilter(filterA);
  const b = parseEndpointFilter(filterB);
  if (!a || !b) return false;
  if (a.origin !== b.origin) return false;
  if (a.path === b.path) return true;
  if (a.path === '' || b.path === '') return true;
  return b.path.startsWith(`${a.path}/`) || a.path.startsWith(`${b.path}/`);
}

function endpointFilterCovers(broaderFilter: string, narrowerFilter: string): boolean {
  if (broaderFilter === narrowerFilter) return true;
  const a = parseEndpointFilter(broaderFilter);
  const b = parseEndpointFilter(narrowerFilter);
  if (!a || !b) return false;
  if (a.origin !== b.origin) return false;
  if (a.path === '') return true;
  if (a.path === b.path) return true;
  return b.path.startsWith(`${a.path}/`);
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
    entry = { stripTrue: 0, stripFalse: 0 };
    activeEndpointUses.set(filter, entry);
  }
  return entry;
}

function pruneEndpointEntryIfEmpty(filter: string): void {
  const entry = activeEndpointUses.get(filter);
  if (!entry) return;
  if (entry.stripTrue === 0 && entry.stripFalse === 0) {
    activeEndpointUses.delete(filter);
  }
}

function notifyAllDrainWaiters(): void {
  for (const waiter of Array.from(drainWaiters)) {
    waiter();
  }
}

function hasConflictingUseForDiagnostic(targetFilter: string, desiredStrip: boolean): boolean {
  for (const [filter, entry] of activeEndpointUses.entries()) {
    if (!endpointFiltersOverlap(filter, targetFilter)) continue;
    if (desiredStrip && entry.stripFalse > 0) return true;
    if (!desiredStrip && entry.stripTrue > 0) return true;
  }

  for (const diag of activeDiagnostics.values()) {
    if (
      diag.stripOriginHeader !== desiredStrip &&
      endpointFiltersOverlap(diag.urlFilter, targetFilter)
    ) {
      return true;
    }
  }

  if (desiredStrip) {
    for (const suppressed of suppressedCommittedById.values()) {
      if (endpointFiltersOverlap(suppressed.urlFilter, targetFilter)) {
        return true;
      }
    }
  }

  return false;
}

function waitForConflictDrain(
  filter: string,
  desiredStrip: boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (!hasConflictingUseForDiagnostic(filter, desiredStrip)) {
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;

    const cleanup = () => {
      drainWaiters.delete(onStateChange);
      clearTimeout(timer);
    };

    const onStateChange = () => {
      if (settled) return;
      if (!hasConflictingUseForDiagnostic(filter, desiredStrip)) {
        settled = true;
        cleanup();
        resolve(true);
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(!hasConflictingUseForDiagnostic(filter, desiredStrip));
    }, timeoutMs);

    drainWaiters.add(onStateChange);
  });
}

export async function acquireEndpointUse(
  baseUrl: string,
  stripOriginHeader: boolean,
): Promise<() => void> {
  const filter = extractEndpointUrlFilter(baseUrl);
  if (!filter) {
    return () => {};
  }

  await runDnrSerialized(async () => {
    for (const diag of activeDiagnostics.values()) {
      if (
        diag.stripOriginHeader !== stripOriginHeader &&
        endpointFiltersOverlap(diag.urlFilter, filter)
      ) {
        throw new DnrConflictBusyError();
      }
    }

    const entry = getOrCreateEndpointEntry(filter);
    if (stripOriginHeader) {
      entry.stripTrue += 1;
    } else {
      entry.stripFalse += 1;
    }
  });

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

    pruneEndpointEntryIfEmpty(filter);
    notifyAllDrainWaiters();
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
  const candidateRules: chrome.declarativeNetRequest.Rule[] = [];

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
      candidateRules.push(buildOriginStripRule(DNR_COMMITTED_ID_BASE + idx, urlFilter, extensionId));
      idx += 1;
    }
  }

  if (sweepAllTempRules) {
    activeTempRuleIds.clear();
    activeDiagnostics.clear();
    suppressedCommittedById.clear();
    committedSyncEpoch += 1;
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules: candidateRules,
    });
    committedSynced = true;
    notifyAllDrainWaiters();
    return;
  }

  committedSyncEpoch += 1;
  suppressedCommittedById.clear();
  for (const diag of activeDiagnostics.values()) {
    diag.suppressedRuleIds = [];
  }

  const addRules: chrome.declarativeNetRequest.Rule[] = [];
  for (const rule of candidateRules) {
    const ruleFilter = rule.condition?.urlFilter ?? '';
    const blockingDiagnostics: ActiveDiagnosticEntry[] = [];
    for (const diag of activeDiagnostics.values()) {
      if (!diag.stripOriginHeader && endpointFiltersOverlap(diag.urlFilter, ruleFilter)) {
        blockingDiagnostics.push(diag);
      }
    }

    if (blockingDiagnostics.length > 0) {
      suppressedCommittedById.set(rule.id, {
        id: rule.id,
        urlFilter: ruleFilter,
        rule,
        refCount: blockingDiagnostics.length,
        epochAtRemove: committedSyncEpoch,
      });
      for (const diag of blockingDiagnostics) {
        diag.suppressedRuleIds.push(rule.id);
      }
    } else {
      addRules.push(rule);
    }
  }

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules,
  });

  committedSynced = true;
  notifyAllDrainWaiters();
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
    | { kind: 'noop'; diagId: number }
    | { kind: 'temp_added'; diagId: number; tempId: number }
    | { kind: 'committed_suppressed'; diagId: number };

  let plan: TransitionPlan;

  while (true) {
    const step = await runDnrSerialized(
      async (): Promise<{ status: 'busy' } | { status: 'ready'; plan: TransitionPlan }> => {
        if (hasConflictingUseForDiagnostic(targetFilter, desiredStrip)) {
          return { status: 'busy' };
        }

        const existing = await chrome.declarativeNetRequest.getDynamicRules();
        const committedRules = existing.filter(
          (r) => r.id >= DNR_COMMITTED_ID_BASE && r.id < DNR_COMMITTED_ID_MAX,
        );

        const diagId = nextDiagnosticId++;

        if (!desiredStrip) {
          const matchingCommitted = committedRules.filter(
            (r) =>
              typeof r.condition?.urlFilter === 'string' &&
              endpointFiltersOverlap(r.condition.urlFilter, targetFilter),
          );
          const matchingSuppressed: SuppressedCommittedEntry[] = [];
          for (const suppressed of suppressedCommittedById.values()) {
            if (endpointFiltersOverlap(suppressed.urlFilter, targetFilter)) {
              matchingSuppressed.push(suppressed);
            }
          }

          if (matchingCommitted.length > 0) {
            const epochAtRemove = committedSyncEpoch;
            await chrome.declarativeNetRequest.updateDynamicRules({
              removeRuleIds: matchingCommitted.map((r) => r.id),
              addRules: [],
            });
            for (const rule of matchingCommitted) {
              suppressedCommittedById.set(rule.id, {
                id: rule.id,
                urlFilter: rule.condition?.urlFilter ?? targetFilter,
                rule,
                refCount: 1,
                epochAtRemove,
              });
            }
          }

          for (const suppressed of matchingSuppressed) {
            suppressed.refCount += 1;
          }

          const suppressedRuleIds = [
            ...matchingCommitted.map((r) => r.id),
            ...matchingSuppressed.map((s) => s.id),
          ];

          activeDiagnostics.set(diagId, {
            id: diagId,
            urlFilter: targetFilter,
            stripOriginHeader: false,
            origin: checked.origin,
            suppressedRuleIds,
          });

          return {
            status: 'ready',
            plan: { kind: 'committed_suppressed', diagId },
          };
        }

        // desiredStrip === true
        const alreadyCovered = committedRules.some(
          (r) =>
            typeof r.condition?.urlFilter === 'string' &&
            endpointFilterCovers(r.condition.urlFilter, targetFilter),
        );
        if (alreadyCovered) {
          activeDiagnostics.set(diagId, {
            id: diagId,
            urlFilter: targetFilter,
            stripOriginHeader: true,
            origin: checked.origin,
            suppressedRuleIds: [],
          });
          return { status: 'ready', plan: { kind: 'noop', diagId } };
        }

        const extensionId = getExtensionId();
        if (!extensionId) {
          activeDiagnostics.set(diagId, {
            id: diagId,
            urlFilter: targetFilter,
            stripOriginHeader: true,
            origin: checked.origin,
            suppressedRuleIds: [],
          });
          return { status: 'ready', plan: { kind: 'noop', diagId } };
        }

        const permitted = await hasOriginPermission(checked.originPattern, true);
        if (!permitted) {
          activeDiagnostics.set(diagId, {
            id: diagId,
            urlFilter: targetFilter,
            stripOriginHeader: true,
            origin: checked.origin,
            suppressedRuleIds: [],
          });
          return { status: 'ready', plan: { kind: 'noop', diagId } };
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

        activeDiagnostics.set(diagId, {
          id: diagId,
          urlFilter: targetFilter,
          stripOriginHeader: true,
          origin: checked.origin,
          suppressedRuleIds: [],
        });

        return { status: 'ready', plan: { kind: 'temp_added', diagId, tempId } };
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

    const drained = await waitForConflictDrain(targetFilter, desiredStrip, remainingMs);
    if (!drained) {
      throw new DnrConflictBusyError();
    }
  }

  try {
    return await fn();
  } finally {
    await runDnrSerialized(async () => {
      const diag = activeDiagnostics.get(plan.diagId);
      activeDiagnostics.delete(plan.diagId);

      try {
        if (plan.kind === 'temp_added') {
          const tempIdToRemove = plan.tempId;
          try {
            await chrome.declarativeNetRequest.updateDynamicRules({
              removeRuleIds: [tempIdToRemove],
              addRules: [],
            });
          } finally {
            activeTempRuleIds.delete(tempIdToRemove);
          }
        } else if (plan.kind === 'committed_suppressed' && diag) {
          const rulesToRestore: chrome.declarativeNetRequest.Rule[] = [];
          for (const ruleId of diag.suppressedRuleIds) {
            const entry = suppressedCommittedById.get(ruleId);
            if (!entry) continue;
            entry.refCount -= 1;
            if (entry.refCount <= 0) {
              suppressedCommittedById.delete(ruleId);
              if (committedSyncEpoch === entry.epochAtRemove) {
                rulesToRestore.push(entry.rule);
              }
            }
          }
          if (rulesToRestore.length > 0) {
            await chrome.declarativeNetRequest.updateDynamicRules({
              removeRuleIds: rulesToRestore.map((r) => r.id),
              addRules: rulesToRestore,
            });
          }
        }
      } finally {
        notifyAllDrainWaiters();
      }
    });
  }
}

export function resetDnrStateForTest(): void {
  dnrMutexTail = Promise.resolve();
  dnrReadyPromise = null;
  committedSynced = false;
  committedSyncEpoch = 0;
  nextDiagnosticId = 1;
  activeTempRuleIds.clear();
  activeDiagnostics.clear();
  suppressedCommittedById.clear();
  activeEndpointUses.clear();
  drainWaiters.clear();
}
