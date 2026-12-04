import type { IDBPObjectStore } from 'idb';
import type { PageUsagePricingStatus, PricingStatus } from '../shared/types/pricing';
import { DEFAULT_COST_BUDGET_CONFIG, type CostBudgetConfig } from '../shared/types/settings';
import {
  createEmptyPageUsageSummary,
  type BudgetAdmissionDecision,
  type BudgetLimitReason,
  type BudgetStatusSnapshot,
  type GlobalUsageSummary,
  type PageUsageSummary,
  type UsageKindTotals,
  type UsageLogEntry,
  type UsageRequestKind,
} from '../shared/types/usage';
import { normalizePageUrl } from '../shared/utils/url';
import { BUDGET_RESERVATION_TTL_MS } from '../shared/validation/limits';
import { getDb, type LuminaSchema, type UsageRollupRecord } from './db';

export { createEmptyPageUsageSummary, type GlobalUsageSummary, type PageUsageSummary };

export const MAX_USAGE_LOG_ENTRIES = 2000;
export const MAX_CACHE_ONLY_PAGE_ROLLUPS = 2000;

const GLOBAL_ROLLUP_KEY = '__global__';
const BUDGET_META_KEY = 'budgetMeta';
const BUDGET_ATTEMPT_PREFIX = 'budgetAttempt:';
const SETTLED_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SETTLED_BUDGET_TOMBSTONES = 200;

type UsageRollupsTxStore = IDBPObjectStore<
  LuminaSchema,
  Array<'usageRollups'> | Array<'usageRollups' | 'usageLogs'> | Array<'usageLogs' | 'usageRollups'>,
  'usageRollups',
  'readwrite'
>;

type UsageLogsTxStore = IDBPObjectStore<
  LuminaSchema,
  Array<'usageRollups' | 'usageLogs'> | Array<'usageLogs' | 'usageRollups'>,
  'usageLogs',
  'readwrite'
>;

function makeUsageLogId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `usage_${crypto.randomUUID()}`;
  }
  return `usage_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getLocalDayKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function makeBudgetDayKey(dayKey: string, resetEpoch: number): string {
  return `budgetDay:${dayKey}:${resetEpoch}`;
}

function makeBudgetPageKey(normPageUrl: string, resetEpoch: number): string {
  return `budgetPage:${normPageUrl}:${resetEpoch}`;
}

function makeBudgetAttemptKey(attemptId: string): string {
  return `${BUDGET_ATTEMPT_PREFIX}${attemptId}`;
}

function getBudgetAttemptKeyRange(): IDBKeyRange | undefined {
  if (typeof IDBKeyRange !== 'undefined' && typeof IDBKeyRange.bound === 'function') {
    return IDBKeyRange.bound(BUDGET_ATTEMPT_PREFIX, `${BUDGET_ATTEMPT_PREFIX}\uffff`);
  }
  return undefined;
}

function createBaseRollupRecord(
  key: string,
  scope: UsageRollupRecord['scope'],
  pageUrl = '',
  now = 0,
): UsageRollupRecord {
  return {
    key,
    scope,
    pageUrl,
    pageTitle: '',
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    pricedRequestCount: 0,
    localFreeRequestCount: 0,
    unpricedRequestCount: 0,
    apiUsageRequestCount: 0,
    estimatedUsageRequestCount: 0,
    unknownOutcomeCount: 0,
    requestCount: 0,
    cacheHitCount: 0,
    savedEstimatedTokens: 0,
    failedRequestCount: 0,
    failedEstimatedCostUsd: 0,
    retryRequestCount: 0,
    retryEstimatedCostUsd: 0,
    byKindTotals: {},
    lastModel: '',
    lastUpdatedAt: now,
  };
}

function cloneByKindTotals(
  raw: Partial<Record<UsageRequestKind, UsageKindTotals>> | undefined,
): Partial<Record<UsageRequestKind, UsageKindTotals>> {
  const out: Partial<Record<UsageRequestKind, UsageKindTotals>> = {};
  if (!raw) return out;
  for (const [kind, totals] of Object.entries(raw) as Array<
    [UsageRequestKind, UsageKindTotals | undefined]
  >) {
    if (!totals) continue;
    out[kind] = {
      requestCount: totals.requestCount,
      totalTokens: totals.totalTokens,
      estimatedCostUsd: totals.estimatedCostUsd,
      failedRequestCount: totals.failedRequestCount,
      retryRequestCount: totals.retryRequestCount,
    };
  }
  return out;
}

export function derivePageUsageSummary(
  record: UsageRollupRecord | undefined,
  pageUrl: string,
): PageUsageSummary {
  if (!record) {
    return createEmptyPageUsageSummary(pageUrl);
  }

  let pricingStatus: PageUsagePricingStatus = 'none';
  if (
    record.pricedRequestCount === 0 &&
    record.localFreeRequestCount === 0 &&
    record.unpricedRequestCount === 0
  ) {
    pricingStatus = 'none';
  } else if (
    record.pricedRequestCount === 0 &&
    record.unpricedRequestCount === 0 &&
    record.localFreeRequestCount > 0
  ) {
    pricingStatus = 'local-free';
  } else if (record.pricedRequestCount > 0 && record.unpricedRequestCount === 0) {
    pricingStatus = 'priced';
  } else if (record.pricedRequestCount > 0 && record.unpricedRequestCount > 0) {
    pricingStatus = 'mixed';
  } else {
    pricingStatus = 'unpriced';
  }

  let usageSource: PageUsageSummary['usageSource'] = 'none';
  if (record.apiUsageRequestCount > 0 && record.estimatedUsageRequestCount > 0) {
    usageSource = 'mixed';
  } else if (record.apiUsageRequestCount > 0) {
    usageSource = 'api';
  } else if (record.estimatedUsageRequestCount > 0) {
    usageSource = 'estimated';
  }

  return {
    pageUrl: record.scope === 'global' ? '' : record.pageUrl || pageUrl,
    pageTitle: record.pageTitle,
    promptTokens: record.promptTokens,
    completionTokens: record.completionTokens,
    totalTokens: record.totalTokens,
    estimatedCostUsd: record.estimatedCostUsd,
    pricingStatus,
    requestCount: record.requestCount,
    cacheHitCount: record.cacheHitCount,
    savedEstimatedTokens: record.savedEstimatedTokens,
    usageSource,
    unknownOutcomeCount: record.unknownOutcomeCount,
    failedRequestCount: record.failedRequestCount ?? 0,
    failedEstimatedCostUsd: record.failedEstimatedCostUsd ?? 0,
    retryRequestCount: record.retryRequestCount ?? 0,
    retryEstimatedCostUsd: record.retryEstimatedCostUsd ?? 0,
    byKindTotals: cloneByKindTotals(record.byKindTotals),
    lastModel: record.lastModel,
    lastUpdatedAt: record.lastUpdatedAt,
  };
}

function applyEventToRollup(
  existing: UsageRollupRecord | undefined,
  key: string,
  scope: 'global' | 'page',
  entry: UsageLogEntry,
  hasModelInference: boolean,
): UsageRollupRecord {
  const base: UsageRollupRecord = existing
    ? {
        ...existing,
        failedRequestCount: existing.failedRequestCount ?? 0,
        failedEstimatedCostUsd: existing.failedEstimatedCostUsd ?? 0,
        retryRequestCount: existing.retryRequestCount ?? 0,
        retryEstimatedCostUsd: existing.retryEstimatedCostUsd ?? 0,
        byKindTotals: cloneByKindTotals(existing.byKindTotals),
      }
    : createBaseRollupRecord(key, scope, scope === 'global' ? '' : entry.pageUrl, 0);

  base.cacheHitCount += entry.cacheHitCount;
  base.savedEstimatedTokens += entry.savedEstimatedTokens;
  base.lastUpdatedAt = Math.max(base.lastUpdatedAt, entry.createdAt);

  if (scope === 'page' && entry.pageTitle.trim()) {
    base.pageTitle = entry.pageTitle.trim();
  }
  if (entry.model) {
    base.lastModel = entry.model;
  }

  if (hasModelInference) {
    base.promptTokens += entry.promptTokens;
    base.completionTokens += entry.completionTokens;
    base.totalTokens += entry.totalTokens;
    base.estimatedCostUsd += entry.estimatedCostUsd;
    base.requestCount += 1;

    if (entry.pricingStatus === 'priced') {
      base.pricedRequestCount += 1;
    } else if (entry.pricingStatus === 'local-free') {
      base.localFreeRequestCount += 1;
    } else {
      base.unpricedRequestCount += 1;
    }

    if (entry.usageSource === 'api') {
      base.apiUsageRequestCount += 1;
    } else {
      base.estimatedUsageRequestCount += 1;
    }

    if (entry.unknownOutcome) {
      base.unknownOutcomeCount += 1;
    }

    if (entry.partialOrFailed) {
      base.failedRequestCount = (base.failedRequestCount ?? 0) + 1;
      base.failedEstimatedCostUsd = (base.failedEstimatedCostUsd ?? 0) + entry.estimatedCostUsd;
    }

    if (entry.isRetry) {
      base.retryRequestCount = (base.retryRequestCount ?? 0) + 1;
      base.retryEstimatedCostUsd = (base.retryEstimatedCostUsd ?? 0) + entry.estimatedCostUsd;
    }

    const byKind = base.byKindTotals ?? {};
    const prevKind = byKind[entry.kind] ?? {
      requestCount: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      failedRequestCount: 0,
      retryRequestCount: 0,
    };
    byKind[entry.kind] = {
      requestCount: prevKind.requestCount + 1,
      totalTokens: prevKind.totalTokens + entry.totalTokens,
      estimatedCostUsd: prevKind.estimatedCostUsd + entry.estimatedCostUsd,
      failedRequestCount: prevKind.failedRequestCount + (entry.partialOrFailed ? 1 : 0),
      retryRequestCount: prevKind.retryRequestCount + (entry.isRetry ? 1 : 0),
    };
    base.byKindTotals = byKind;
  }

  return base;
}

function buildSanitizedUsageLogEntry(
  input: Omit<UsageLogEntry, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
): UsageLogEntry {
  const normalizedPageUrl = input.pageUrl ? normalizePageUrl(input.pageUrl) : '';
  return {
    id: input.id ?? makeUsageLogId(),
    pageUrl: normalizedPageUrl,
    pageTitle: input.pageTitle ?? '',
    model: input.model.trim(),
    kind: input.kind,
    promptTokens: Number.isFinite(input.promptTokens) ? Math.max(0, input.promptTokens) : 0,
    completionTokens: Number.isFinite(input.completionTokens)
      ? Math.max(0, input.completionTokens)
      : 0,
    totalTokens: Number.isFinite(input.totalTokens) ? Math.max(0, input.totalTokens) : 0,
    usageSource: input.usageSource,
    ...(input.usageBreakdown !== undefined ? { usageBreakdown: input.usageBreakdown } : {}),
    estimatedCostUsd: Number.isFinite(input.estimatedCostUsd)
      ? Math.max(0, input.estimatedCostUsd)
      : 0,
    pricingStatus: input.pricingStatus,
    cacheHitCount: Number.isFinite(input.cacheHitCount) ? Math.max(0, input.cacheHitCount) : 0,
    savedEstimatedTokens: Number.isFinite(input.savedEstimatedTokens)
      ? Math.max(0, input.savedEstimatedTokens)
      : 0,
    ...(input.partialOrFailed !== undefined ? { partialOrFailed: input.partialOrFailed } : {}),
    ...(input.unknownOutcome !== undefined ? { unknownOutcome: input.unknownOutcome } : {}),
    ...(input.providerFingerprint !== undefined
      ? { providerFingerprint: input.providerFingerprint }
      : {}),
    ...(input.isRetry !== undefined ? { isRetry: input.isRetry } : {}),
    ...(input.retryAttempt !== undefined ? { retryAttempt: input.retryAttempt } : {}),
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.parentOperationId !== undefined
      ? { parentOperationId: input.parentOperationId }
      : {}),
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    createdAt: input.createdAt ?? Date.now(),
  };
}

async function persistUsageEntryInTx(
  logStore: UsageLogsTxStore,
  rollupStore: UsageRollupsTxStore,
  entry: UsageLogEntry,
  maxLogEntries: number,
  maxCacheOnlyPages: number,
): Promise<void> {
  const hasModelInference =
    entry.totalTokens > 0 ||
    entry.promptTokens > 0 ||
    entry.completionTokens > 0 ||
    Boolean(entry.unknownOutcome);

  await logStore.put(entry);

  const totalLogs = await logStore.count();
  if (totalLogs > maxLogEntries) {
    let toDelete = totalLogs - maxLogEntries;
    let cursor = await logStore.index('by-createdAt').openCursor();
    while (cursor && toDelete > 0) {
      await cursor.delete();
      toDelete--;
      cursor = await cursor.continue();
    }
  }

  const existingGlobal = await rollupStore.get(GLOBAL_ROLLUP_KEY);
  await rollupStore.put(
    applyEventToRollup(existingGlobal, GLOBAL_ROLLUP_KEY, 'global', entry, hasModelInference),
  );

  if (entry.pageUrl !== '') {
    const pageKey = `page:${entry.pageUrl}`;
    const existingPage = await rollupStore.get(pageKey);
    await rollupStore.put(
      applyEventToRollup(existingPage, pageKey, 'page', entry, hasModelInference),
    );
  }

  // Enforce cap ONLY on pure 0-token, 0-spend cache-only page rollups; never evict __global__, paid pages, or budget_* records
  if (
    !hasModelInference &&
    entry.pageUrl !== '' &&
    (await rollupStore.count()) > maxCacheOnlyPages + 1
  ) {
    const cacheOnlyKeys: string[] = [];
    let rollupCursor = await rollupStore.index('by-lastUpdatedAt').openCursor();
    while (rollupCursor) {
      const rec = rollupCursor.value;
      if (
        rec.scope === 'page' &&
        rec.totalTokens === 0 &&
        rec.estimatedCostUsd === 0 &&
        rec.requestCount === 0
      ) {
        cacheOnlyKeys.push(rec.key);
      }
      rollupCursor = await rollupCursor.continue();
    }
    const excessCacheOnly = cacheOnlyKeys.length - maxCacheOnlyPages;
    for (let i = 0; i < excessCacheOnly; i++) {
      await rollupStore.delete(cacheOnlyKeys[i]);
    }
  }
}

export type RecordUsageAndSettleInput = Omit<UsageLogEntry, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: number;
  budgetAttemptId?: string;
  now?: number;
};

export interface RecordUsageAndSettleResult {
  entry: UsageLogEntry;
  settled: boolean;
  deduplicated: boolean;
}

function getSafeNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;
}

function getSafeNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

async function applyBudgetSettlementTx(
  rollupStore: UsageRollupsTxStore,
  rec: UsageRollupRecord,
  params: {
    actualTokens: number;
    actualCostUsd: number;
    unknownOutcome: boolean;
    now: number;
  },
): Promise<{ dayKey: string; resetEpoch: number; pageUrl: string }> {
  const { now, unknownOutcome } = params;
  await rollupStore.put({
    ...rec,
    budgetSettled: true,
    budgetExpiresAt: Math.max(rec.budgetExpiresAt ?? 0, now + SETTLED_TOMBSTONE_TTL_MS),
    lastUpdatedAt: now,
  });

  const dayKey = rec.budgetDayKey || getLocalDayKey(rec.budgetCreatedAt ?? now);
  const resetEpoch = rec.budgetResetEpoch ?? 0;
  const pageUrl = rec.budgetPageUrl ?? '';
  const safeTokens = getSafeNonNegativeInt(params.actualTokens);
  const safeUsd = getSafeNonNegativeNumber(params.actualCostUsd);
  const reservedTokens = getSafeNonNegativeInt(rec.budgetReservedTokens);
  const reservedUsd = getSafeNonNegativeNumber(rec.budgetReservedUsd);

  const hardBudgetTokens = unknownOutcome ? Math.max(reservedTokens, safeTokens) : safeTokens;
  const hardBudgetUsd = unknownOutcome ? Math.max(reservedUsd, safeUsd) : safeUsd;

  if (hardBudgetTokens > 0 || hardBudgetUsd > 0 || unknownOutcome) {
    await incrementBudgetCounterTx(rollupStore, {
      key: makeBudgetDayKey(dayKey, resetEpoch),
      scope: 'budget_day',
      dayKey,
      resetEpoch,
      pageUrl: '',
      tokens: hardBudgetTokens,
      usd: hardBudgetUsd,
      unknownOutcome,
      now,
    });

    if (pageUrl !== '') {
      await incrementBudgetCounterTx(rollupStore, {
        key: makeBudgetPageKey(pageUrl, resetEpoch),
        scope: 'budget_page',
        dayKey: '',
        resetEpoch,
        pageUrl,
        tokens: hardBudgetTokens,
        usd: hardBudgetUsd,
        unknownOutcome,
        now,
      });
    }
  }

  return { dayKey, resetEpoch, pageUrl };
}

export async function recordUsageAndSettleBudgetAttempt(
  input: RecordUsageAndSettleInput,
  options?: { maxLogEntries?: number; maxCacheOnlyPages?: number; now?: number },
): Promise<RecordUsageAndSettleResult> {
  const maxLogEntries = Math.max(0, options?.maxLogEntries ?? MAX_USAGE_LOG_ENTRIES);
  const maxCacheOnlyPages = Math.max(
    0,
    options?.maxCacheOnlyPages ?? MAX_CACHE_ONLY_PAGE_ROLLUPS,
  );
  const attemptId = (input.budgetAttemptId ?? input.attemptId)?.trim() || undefined;
  const entry = buildSanitizedUsageLogEntry({
    ...input,
    ...(attemptId !== undefined ? { attemptId } : {}),
  });
  const now = input.now ?? options?.now ?? entry.createdAt;

  const db = await getDb();
  const tx = db.transaction(['usageLogs', 'usageRollups'], 'readwrite');
  const logStore = tx.objectStore('usageLogs');
  const rollupStore = tx.objectStore('usageRollups');

  let attemptRec: UsageRollupRecord | undefined;
  if (attemptId) {
    attemptRec = await rollupStore.get(makeBudgetAttemptKey(attemptId));
    if (attemptRec && attemptRec.scope === 'budget_attempt' && attemptRec.budgetSettled) {
      await tx.done;
      return { entry, settled: false, deduplicated: true };
    }
  }

  await persistUsageEntryInTx(logStore, rollupStore, entry, maxLogEntries, maxCacheOnlyPages);

  if (attemptRec && attemptRec.scope === 'budget_attempt') {
    await applyBudgetSettlementTx(rollupStore, attemptRec, {
      actualTokens: entry.totalTokens,
      actualCostUsd: entry.estimatedCostUsd,
      unknownOutcome: Boolean(entry.unknownOutcome),
      now,
    });
    await tx.done;
    return { entry, settled: true, deduplicated: false };
  }

  await tx.done;
  return { entry, settled: false, deduplicated: false };
}

export async function recordUsageEvent(
  input: Omit<UsageLogEntry, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
  options?: { maxLogEntries?: number; maxCacheOnlyPages?: number },
): Promise<UsageLogEntry> {
  const maxLogEntries = Math.max(0, options?.maxLogEntries ?? MAX_USAGE_LOG_ENTRIES);
  const maxCacheOnlyPages = Math.max(
    0,
    options?.maxCacheOnlyPages ?? MAX_CACHE_ONLY_PAGE_ROLLUPS,
  );
  const entry = buildSanitizedUsageLogEntry(input);

  const db = await getDb();
  const tx = db.transaction(['usageLogs', 'usageRollups'], 'readwrite');
  await persistUsageEntryInTx(
    tx.objectStore('usageLogs'),
    tx.objectStore('usageRollups'),
    entry,
    maxLogEntries,
    maxCacheOnlyPages,
  );
  await tx.done;
  return entry;
}

export async function getPageUsageSummary(rawUrl: string): Promise<PageUsageSummary> {
  const pageUrl = normalizePageUrl(rawUrl);
  if (!pageUrl) {
    return createEmptyPageUsageSummary('');
  }
  const db = await getDb();
  const record = await db.get('usageRollups', `page:${pageUrl}`);
  return derivePageUsageSummary(record, pageUrl);
}

export async function getGlobalUsageSummary(limit: number = 10): Promise<GlobalUsageSummary> {
  const safeLimit = Math.max(0, limit);
  const db = await getDb();
  const tx = db.transaction('usageRollups', 'readonly');
  const store = tx.objectStore('usageRollups');

  const globalRecord = await store.get(GLOBAL_ROLLUP_KEY);
  const totals = derivePageUsageSummary(globalRecord, '');

  const pages: PageUsageSummary[] = [];
  if (safeLimit > 0) {
    let cursor = await store.index('by-lastUpdatedAt').openCursor(null, 'prev');
    while (cursor && pages.length < safeLimit) {
      const rec = cursor.value;
      if (rec.scope === 'page') {
        pages.push(derivePageUsageSummary(rec, rec.pageUrl));
      }
      cursor = await cursor.continue();
    }
  }

  await tx.done;
  return { totals, pages };
}

export async function clearUsageLogs(): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['usageLogs', 'usageRollups'], 'readwrite');
  await tx.objectStore('usageLogs').clear();
  const rollupStore = tx.objectStore('usageRollups');
  let cursor = await rollupStore.openCursor();
  while (cursor) {
    const rec = cursor.value;
    if (rec.scope === 'global' || rec.scope === 'page') {
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

async function incrementBudgetCounterTx(
  rollupStore: UsageRollupsTxStore,
  params: {
    key: string;
    scope: 'budget_day' | 'budget_page';
    dayKey: string;
    resetEpoch: number;
    pageUrl: string;
    tokens: number;
    usd: number;
    unknownOutcome: boolean;
    now: number;
  },
): Promise<void> {
  const existing = await rollupStore.get(params.key);
  const base = existing
    ? { ...existing }
    : {
        ...createBaseRollupRecord(params.key, params.scope, params.pageUrl, params.now),
        budgetDayKey: params.dayKey,
        budgetResetEpoch: params.resetEpoch,
        budgetPageUrl: params.pageUrl,
      };
  base.totalTokens += params.tokens;
  base.estimatedCostUsd += params.usd;
  base.requestCount += 1;
  if (params.unknownOutcome) {
    base.unknownOutcomeCount += 1;
  }
  base.lastUpdatedAt = Math.max(base.lastUpdatedAt, params.now);
  await rollupStore.put(base);
}

export async function reconcileExpiredBudgetAttemptsTx(
  rollupStore: UsageRollupsTxStore,
  logStore: UsageLogsTxStore | null,
  now: number = Date.now(),
): Promise<number> {
  const expiredRecords: UsageRollupRecord[] = [];
  const settledTombstones: Array<{ key: string; lastUpdatedAt: number; expiresAt: number }> = [];
  let cursor = await rollupStore.openCursor(getBudgetAttemptKeyRange());
  while (cursor) {
    const rec = cursor.value;
    if (rec.scope === 'budget_attempt') {
      if (rec.budgetSettled) {
        settledTombstones.push({
          key: rec.key,
          lastUpdatedAt: rec.lastUpdatedAt,
          expiresAt: typeof rec.budgetExpiresAt === 'number' ? rec.budgetExpiresAt : 0,
        });
      } else if (typeof rec.budgetExpiresAt === 'number' && now >= rec.budgetExpiresAt) {
        expiredRecords.push(rec);
      }
    }
    cursor = await cursor.continue();
  }

  let reconciledCount = 0;
  for (const rec of expiredRecords) {
    const reservedTokens = getSafeNonNegativeInt(rec.budgetReservedTokens);
    const reservedUsd = getSafeNonNegativeNumber(rec.budgetReservedUsd);
    const pageUrl = rec.budgetPageUrl ?? '';

    await applyBudgetSettlementTx(rollupStore, rec, {
      actualTokens: reservedTokens,
      actualCostUsd: reservedUsd,
      unknownOutcome: true,
      now,
    });
    reconciledCount += 1;

    if (logStore && (reservedTokens > 0 || reservedUsd > 0)) {
      const orphanEntry = buildSanitizedUsageLogEntry({
        pageUrl,
        pageTitle: '',
        model: '',
        kind: rec.budgetKind ?? 'TRANSLATE_BATCH',
        promptTokens: reservedTokens,
        completionTokens: 0,
        totalTokens: reservedTokens,
        usageSource: 'estimated',
        estimatedCostUsd: reservedUsd,
        pricingStatus: rec.budgetPricingStatus ?? 'unpriced',
        cacheHitCount: 0,
        savedEstimatedTokens: 0,
        partialOrFailed: true,
        unknownOutcome: true,
        ...(rec.budgetAttemptId ? { attemptId: rec.budgetAttemptId } : {}),
        createdAt: now,
      });
      await persistUsageEntryInTx(
        logStore,
        rollupStore,
        orphanEntry,
        MAX_USAGE_LOG_ENTRIES,
        MAX_CACHE_ONLY_PAGE_ROLLUPS,
      );
    }
  }

  const totalSettled = settledTombstones.length + reconciledCount;
  if (totalSettled > MAX_SETTLED_BUDGET_TOMBSTONES) {
    const expiredTombstones = settledTombstones
      .filter((t) => now >= t.expiresAt)
      .sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt);
    let excess = totalSettled - MAX_SETTLED_BUDGET_TOMBSTONES;
    for (const tombstone of expiredTombstones) {
      if (excess <= 0) break;
      await rollupStore.delete(tombstone.key);
      excess -= 1;
    }
  }

  return reconciledCount;
}

export async function reconcileExpiredBudgetAttempts(now: number = Date.now()): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(['usageRollups', 'usageLogs'], 'readwrite');
  const count = await reconcileExpiredBudgetAttemptsTx(
    tx.objectStore('usageRollups'),
    tx.objectStore('usageLogs'),
    now,
  );
  await tx.done;
  return count;
}

function isUsdLimitExceeded(
  currentUsd: number,
  attemptUsd: number,
  limitUsd: number | null,
  pricingStatus: PricingStatus,
): boolean {
  if (limitUsd === null) return false;
  const alreadyExceeded = currentUsd > limitUsd || (limitUsd > 0 && currentUsd >= limitUsd);
  if (alreadyExceeded) return true;
  if (pricingStatus !== 'priced') return false;
  return currentUsd + attemptUsd > limitUsd;
}

function isTokenLimitExceeded(
  currentTokens: number,
  attemptTokens: number,
  limitTokens: number | null,
): boolean {
  if (limitTokens === null) return false;
  const alreadyExceeded =
    currentTokens > limitTokens || (limitTokens > 0 && currentTokens >= limitTokens);
  if (alreadyExceeded) return true;
  return currentTokens + attemptTokens > limitTokens;
}

function formatBudgetExceededError(reason: BudgetLimitReason): string {
  switch (reason) {
    case 'unpriced_blocked_by_usd_cap':
      return '当前模型未配置单价，且已开启按金额上限拦截，请在「模型设置 → 成本预算」中配置自定义单价或允许按 Token 上限放行。';
    case 'daily_usd_exceeded':
      return '今日预估费用已达到或超出每日金额预算上限。';
    case 'per_page_usd_exceeded':
      return '当前页面预估费用已达到或超出单页金额预算上限。';
    case 'daily_tokens_exceeded':
      return '今日 Token 用量已达到或超出每日预算上限。';
    case 'per_page_tokens_exceeded':
      return '当前页面 Token 用量已达到或超出单页预算上限。';
  }
}

function evaluateBudgetLimits(params: {
  config: CostBudgetConfig;
  pricingStatus: PricingStatus;
  pageUrl: string;
  dailySpentUsd: number;
  dailySpentTokens: number;
  dailyReservedUsd: number;
  dailyReservedTokens: number;
  pageSpentUsd: number;
  pageSpentTokens: number;
  pageReservedUsd: number;
  pageReservedTokens: number;
  attemptUsd: number;
  attemptTokens: number;
}): {
  warningReasons: BudgetLimitReason[];
  exceededReasons: BudgetLimitReason[];
  unpricedUsdCapNotice: boolean;
} {
  const { config, pricingStatus, pageUrl } = params;
  const hasUsdCap = config.dailyLimitUsd !== null || config.perPageLimitUsd !== null;
  const unpricedUsdCapNotice = Boolean(
    config.enabled && hasUsdCap && pricingStatus === 'unpriced',
  );

  if (!config.enabled) {
    return {
      warningReasons: [],
      exceededReasons: [],
      unpricedUsdCapNotice: false,
    };
  }

  const exceededReasons: BudgetLimitReason[] = [];
  const warningReasons: BudgetLimitReason[] = [];

  if (
    unpricedUsdCapNotice &&
    config.hardBlockOnExceed &&
    config.unpricedPolicy === 'block_when_usd_cap_set'
  ) {
    exceededReasons.push('unpriced_blocked_by_usd_cap');
  }

  const currentDailyUsd = params.dailySpentUsd + params.dailyReservedUsd;
  const currentPageUsd = params.pageSpentUsd + params.pageReservedUsd;
  const currentDailyTokens = params.dailySpentTokens + params.dailyReservedTokens;
  const currentPageTokens = params.pageSpentTokens + params.pageReservedTokens;

  const dailyUsdExceeded = isUsdLimitExceeded(
    currentDailyUsd,
    params.attemptUsd,
    config.dailyLimitUsd,
    pricingStatus,
  );
  if (dailyUsdExceeded) {
    exceededReasons.push('daily_usd_exceeded');
  }

  const pageUsdExceeded =
    pageUrl !== '' &&
    isUsdLimitExceeded(
      currentPageUsd,
      params.attemptUsd,
      config.perPageLimitUsd,
      pricingStatus,
    );
  if (pageUsdExceeded) {
    exceededReasons.push('per_page_usd_exceeded');
  }

  const dailyTokensExceeded = isTokenLimitExceeded(
    currentDailyTokens,
    params.attemptTokens,
    config.dailyLimitTokens,
  );
  if (dailyTokensExceeded) {
    exceededReasons.push('daily_tokens_exceeded');
  }

  const pageTokensExceeded =
    pageUrl !== '' &&
    isTokenLimitExceeded(
      currentPageTokens,
      params.attemptTokens,
      config.perPageLimitTokens,
    );
  if (pageTokensExceeded) {
    exceededReasons.push('per_page_tokens_exceeded');
  }

  const projectedDailyUsd =
    currentDailyUsd + (pricingStatus === 'priced' ? params.attemptUsd : 0);
  const projectedPageUsd =
    currentPageUsd + (pricingStatus === 'priced' ? params.attemptUsd : 0);
  const projectedDailyTokens = currentDailyTokens + params.attemptTokens;
  const projectedPageTokens = currentPageTokens + params.attemptTokens;

  const maybePushWarning = (
    reason: BudgetLimitReason,
    exceeded: boolean,
    projected: number,
    limit: number | null,
  ) => {
    if (limit === null) return;
    if (exceeded) {
      if (!config.hardBlockOnExceed) {
        warningReasons.push(reason);
      }
      return;
    }
    if (limit > 0 && projected >= limit * config.warnRatio) {
      warningReasons.push(reason);
    }
  };

  maybePushWarning('daily_usd_exceeded', dailyUsdExceeded, projectedDailyUsd, config.dailyLimitUsd);
  if (pageUrl !== '') {
    maybePushWarning(
      'per_page_usd_exceeded',
      pageUsdExceeded,
      projectedPageUsd,
      config.perPageLimitUsd,
    );
  }
  maybePushWarning(
    'daily_tokens_exceeded',
    dailyTokensExceeded,
    projectedDailyTokens,
    config.dailyLimitTokens,
  );
  if (pageUrl !== '') {
    maybePushWarning(
      'per_page_tokens_exceeded',
      pageTokensExceeded,
      projectedPageTokens,
      config.perPageLimitTokens,
    );
  }

  return {
    warningReasons,
    exceededReasons,
    unpricedUsdCapNotice,
  };
}

async function readBudgetTotalsTx(
  rollupStore: UsageRollupsTxStore,
  dayKey: string,
  normPageUrl: string,
): Promise<{
  resetEpoch: number;
  dailySpentUsd: number;
  dailySpentTokens: number;
  dailyReservedUsd: number;
  dailyReservedTokens: number;
  pageSpentUsd: number;
  pageSpentTokens: number;
  pageReservedUsd: number;
  pageReservedTokens: number;
  activeReservationCount: number;
}> {
  const metaRec = await rollupStore.get(BUDGET_META_KEY);
  const resetEpoch = metaRec?.budgetResetEpoch ?? 0;

  const dayRec = await rollupStore.get(makeBudgetDayKey(dayKey, resetEpoch));
  const pageRec =
    normPageUrl !== '' ? await rollupStore.get(makeBudgetPageKey(normPageUrl, resetEpoch)) : undefined;

  let dailyReservedUsd = 0;
  let dailyReservedTokens = 0;
  let pageReservedUsd = 0;
  let pageReservedTokens = 0;
  let activeReservationCount = 0;

  let cursor = await rollupStore.openCursor(getBudgetAttemptKeyRange());
  while (cursor) {
    const rec = cursor.value;
    if (
      rec.scope === 'budget_attempt' &&
      !rec.budgetSettled &&
      (rec.budgetResetEpoch ?? 0) === resetEpoch
    ) {
      activeReservationCount += 1;
      const rUsd =
        typeof rec.budgetReservedUsd === 'number' && Number.isFinite(rec.budgetReservedUsd)
          ? Math.max(0, rec.budgetReservedUsd)
          : 0;
      const rTok =
        typeof rec.budgetReservedTokens === 'number' && Number.isFinite(rec.budgetReservedTokens)
          ? Math.max(0, rec.budgetReservedTokens)
          : 0;
      if (rec.budgetDayKey === dayKey) {
        dailyReservedUsd += rUsd;
        dailyReservedTokens += rTok;
      }
      if (normPageUrl !== '' && rec.budgetPageUrl === normPageUrl) {
        pageReservedUsd += rUsd;
        pageReservedTokens += rTok;
      }
    }
    cursor = await cursor.continue();
  }

  return {
    resetEpoch,
    dailySpentUsd: dayRec?.estimatedCostUsd ?? 0,
    dailySpentTokens: dayRec?.totalTokens ?? 0,
    dailyReservedUsd,
    dailyReservedTokens,
    pageSpentUsd: pageRec?.estimatedCostUsd ?? 0,
    pageSpentTokens: pageRec?.totalTokens ?? 0,
    pageReservedUsd,
    pageReservedTokens,
    activeReservationCount,
  };
}

export interface ReserveBudgetAttemptParams {
  attemptId: string;
  config: CostBudgetConfig;
  kind: UsageRequestKind;
  pageUrl: string;
  reservedTokens: number;
  reservedUsd: number;
  pricingStatus: PricingStatus;
  now?: number;
  ttlMs?: number;
}

export async function reserveBudgetAttempt(
  params: ReserveBudgetAttemptParams,
): Promise<BudgetAdmissionDecision> {
  const now = params.now ?? Date.now();
  const ttlMs = Math.max(1000, params.ttlMs ?? BUDGET_RESERVATION_TTL_MS);
  const normPageUrl = params.pageUrl ? normalizePageUrl(params.pageUrl) : '';
  const dayKey = getLocalDayKey(now);
  const reservedTokens = Number.isFinite(params.reservedTokens)
    ? Math.max(0, Math.round(params.reservedTokens))
    : 0;
  const reservedUsd =
    params.pricingStatus === 'priced' && Number.isFinite(params.reservedUsd)
      ? Math.max(0, params.reservedUsd)
      : 0;

  const db = await getDb();
  const tx = db.transaction(['usageRollups', 'usageLogs'], 'readwrite');
  const rollupStore = tx.objectStore('usageRollups');
  const logStore = tx.objectStore('usageLogs');

  await reconcileExpiredBudgetAttemptsTx(rollupStore, logStore, now);

  const totals = await readBudgetTotalsTx(rollupStore, dayKey, normPageUrl);
  const evaluation = evaluateBudgetLimits({
    config: params.config,
    pricingStatus: params.pricingStatus,
    pageUrl: normPageUrl,
    ...totals,
    attemptUsd: reservedUsd,
    attemptTokens: reservedTokens,
  });

  if (
    params.config.enabled &&
    params.config.hardBlockOnExceed &&
    evaluation.exceededReasons.length > 0
  ) {
    await tx.done;
    const primaryReason = evaluation.exceededReasons[0];
    return {
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: primaryReason,
      error: formatBudgetExceededError(primaryReason),
      snapshot: {
        config: { ...params.config },
        dayKey,
        resetEpoch: totals.resetEpoch,
        dailySpentUsd: totals.dailySpentUsd,
        dailySpentTokens: totals.dailySpentTokens,
        dailyReservedUsd: totals.dailyReservedUsd,
        dailyReservedTokens: totals.dailyReservedTokens,
        pageUrl: normPageUrl,
        pageSpentUsd: totals.pageSpentUsd,
        pageSpentTokens: totals.pageSpentTokens,
        pageReservedUsd: totals.pageReservedUsd,
        pageReservedTokens: totals.pageReservedTokens,
        activeReservationCount: totals.activeReservationCount,
        warningReasons: evaluation.warningReasons,
        exceededReasons: evaluation.exceededReasons,
        unpricedUsdCapNotice: evaluation.unpricedUsdCapNotice,
      },
    };
  }

  const attemptRecord: UsageRollupRecord = {
    ...createBaseRollupRecord(
      makeBudgetAttemptKey(params.attemptId),
      'budget_attempt',
      normPageUrl,
      now,
    ),
    budgetDayKey: dayKey,
    budgetResetEpoch: totals.resetEpoch,
    budgetAttemptId: params.attemptId,
    budgetKind: params.kind,
    budgetReservedTokens: reservedTokens,
    budgetReservedUsd: reservedUsd,
    budgetCreatedAt: now,
    budgetExpiresAt: now + ttlMs,
    budgetSettled: false,
    budgetPricingStatus: params.pricingStatus,
    budgetPageUrl: normPageUrl,
  };
  await rollupStore.put(attemptRecord);
  await tx.done;

  return {
    allowed: true,
    attemptId: params.attemptId,
    dayKey,
    resetEpoch: totals.resetEpoch,
    reservedTokens,
    reservedUsd,
    warnings: evaluation.warningReasons,
    unpricedUsdCapNotice: evaluation.unpricedUsdCapNotice,
  };
}

export interface SettleBudgetAttemptParams {
  attemptId: string;
  actualTokens: number;
  actualCostUsd: number;
  unknownOutcome?: boolean;
  now?: number;
}

export async function settleBudgetAttempt(
  params: SettleBudgetAttemptParams,
): Promise<{ settled: boolean; dayKey?: string; resetEpoch?: number; pageUrl?: string }> {
  const now = params.now ?? Date.now();
  const db = await getDb();
  const tx = db.transaction(['usageRollups'], 'readwrite');
  const rollupStore = tx.objectStore('usageRollups');

  const key = makeBudgetAttemptKey(params.attemptId);
  const rec = await rollupStore.get(key);
  if (!rec || rec.scope !== 'budget_attempt' || rec.budgetSettled) {
    await tx.done;
    return { settled: false };
  }

  const { dayKey, resetEpoch, pageUrl } = await applyBudgetSettlementTx(rollupStore, rec, {
    actualTokens: params.actualTokens,
    actualCostUsd: params.actualCostUsd,
    unknownOutcome: Boolean(params.unknownOutcome),
    now,
  });

  await tx.done;
  return { settled: true, dayKey, resetEpoch, pageUrl };
}

export async function getBudgetStatusSnapshot(
  config: CostBudgetConfig = DEFAULT_COST_BUDGET_CONFIG,
  pageUrl: string = '',
  pricingStatus: PricingStatus = 'unpriced',
  now: number = Date.now(),
): Promise<BudgetStatusSnapshot> {
  const normPageUrl = pageUrl ? normalizePageUrl(pageUrl) : '';
  const dayKey = getLocalDayKey(now);

  const db = await getDb();
  const tx = db.transaction(['usageRollups', 'usageLogs'], 'readwrite');
  const rollupStore = tx.objectStore('usageRollups');
  const logStore = tx.objectStore('usageLogs');

  await reconcileExpiredBudgetAttemptsTx(rollupStore, logStore, now);

  const totals = await readBudgetTotalsTx(rollupStore, dayKey, normPageUrl);
  await tx.done;

  const evaluation = evaluateBudgetLimits({
    config,
    pricingStatus,
    pageUrl: normPageUrl,
    ...totals,
    attemptUsd: 0,
    attemptTokens: 0,
  });

  return {
    config: { ...config },
    dayKey,
    resetEpoch: totals.resetEpoch,
    dailySpentUsd: totals.dailySpentUsd,
    dailySpentTokens: totals.dailySpentTokens,
    dailyReservedUsd: totals.dailyReservedUsd,
    dailyReservedTokens: totals.dailyReservedTokens,
    pageUrl: normPageUrl,
    pageSpentUsd: totals.pageSpentUsd,
    pageSpentTokens: totals.pageSpentTokens,
    pageReservedUsd: totals.pageReservedUsd,
    pageReservedTokens: totals.pageReservedTokens,
    activeReservationCount: totals.activeReservationCount,
    warningReasons: evaluation.warningReasons,
    exceededReasons: evaluation.exceededReasons,
    unpricedUsdCapNotice: evaluation.unpricedUsdCapNotice,
  };
}

export async function resetBudgetCounter(
  scope: 'all' | 'day' | 'page' = 'all',
  pageUrl?: string,
  now: number = Date.now(),
): Promise<void> {
  const normPageUrl = pageUrl ? normalizePageUrl(pageUrl) : '';
  const db = await getDb();
  const tx = db.transaction(['usageRollups'], 'readwrite');
  const rollupStore = tx.objectStore('usageRollups');

  const metaRec = await rollupStore.get(BUDGET_META_KEY);
  const currentEpoch = metaRec?.budgetResetEpoch ?? 0;

  if (scope === 'page') {
    if (normPageUrl !== '') {
      await rollupStore.delete(makeBudgetPageKey(normPageUrl, currentEpoch));
    }
    await tx.done;
    return;
  }

  const nextEpoch = currentEpoch + 1;
  const nextMeta: UsageRollupRecord = {
    ...(metaRec ?? createBaseRollupRecord(BUDGET_META_KEY, 'budget_meta', '', now)),
    key: BUDGET_META_KEY,
    scope: 'budget_meta',
    budgetResetEpoch: nextEpoch,
    lastUpdatedAt: now,
  };
  await rollupStore.put(nextMeta);

  // Clean up superseded day/page buckets while leaving active in-flight attempts locked to their original epoch
  let cursor = await rollupStore.openCursor();
  while (cursor) {
    const rec = cursor.value;
    if (
      (rec.scope === 'budget_day' || rec.scope === 'budget_page') &&
      (rec.budgetResetEpoch ?? 0) < nextEpoch
    ) {
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }

  await tx.done;
}
