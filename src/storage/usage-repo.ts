import type { PageUsagePricingStatus } from '../shared/utils/pricing';
import { normalizePageUrl } from '../shared/utils/url';
import {
  getDb,
  type UsageLogEntry,
  type UsageRollupRecord,
} from './db';

export const MAX_USAGE_LOG_ENTRIES = 2000;
export const MAX_CACHE_ONLY_PAGE_ROLLUPS = 2000;

const GLOBAL_ROLLUP_KEY = '__global__';

export interface PageUsageSummary {
  pageUrl: string;
  pageTitle: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  pricingStatus: PageUsagePricingStatus;
  requestCount: number;
  cacheHitCount: number;
  savedEstimatedTokens: number;
  usageSource: 'api' | 'estimated' | 'mixed' | 'none';
  unknownOutcomeCount: number;
  lastModel: string;
  lastUpdatedAt: number;
}

export interface GlobalUsageSummary {
  totals: PageUsageSummary;
  pages: PageUsageSummary[];
}

function makeUsageLogId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `usage_${crypto.randomUUID()}`;
  }
  return `usage_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createEmptyPageUsageSummary(pageUrl = ''): PageUsageSummary {
  return {
    pageUrl,
    pageTitle: '',
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    pricingStatus: 'none',
    requestCount: 0,
    cacheHitCount: 0,
    savedEstimatedTokens: 0,
    usageSource: 'none',
    unknownOutcomeCount: 0,
    lastModel: '',
    lastUpdatedAt: 0,
  };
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
    ? { ...existing }
    : {
        key,
        scope,
        pageUrl: scope === 'global' ? '' : entry.pageUrl,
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
        lastModel: '',
        lastUpdatedAt: 0,
      };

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
  }

  return base;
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

  const normalizedPageUrl = input.pageUrl ? normalizePageUrl(input.pageUrl) : '';
  const entry: UsageLogEntry = {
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
    estimatedCostUsd: Number.isFinite(input.estimatedCostUsd)
      ? Math.max(0, input.estimatedCostUsd)
      : 0,
    pricingStatus: input.pricingStatus,
    cacheHitCount: Number.isFinite(input.cacheHitCount) ? Math.max(0, input.cacheHitCount) : 0,
    savedEstimatedTokens: Number.isFinite(input.savedEstimatedTokens)
      ? Math.max(0, input.savedEstimatedTokens)
      : 0,
    partialOrFailed: input.partialOrFailed,
    unknownOutcome: input.unknownOutcome,
    createdAt: input.createdAt ?? Date.now(),
  };

  const hasModelInference =
    entry.totalTokens > 0 ||
    entry.promptTokens > 0 ||
    entry.completionTokens > 0 ||
    Boolean(entry.unknownOutcome);

  const db = await getDb();
  const tx = db.transaction(['usageLogs', 'usageRollups'], 'readwrite');
  const logStore = tx.objectStore('usageLogs');
  const rollupStore = tx.objectStore('usageRollups');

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

  // Enforce cap ONLY on pure 0-token, 0-spend cache-only page rollups; never evict __global__ or paid/inferred pages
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
  await tx.objectStore('usageRollups').clear();
  await tx.done;
}
