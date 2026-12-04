import { describe, it, expect, beforeEach } from 'vitest';
import { getDb, resetDbForTest } from '../../src/storage/db';
import {
  clearUsageLogs,
  createEmptyPageUsageSummary,
  derivePageUsageSummary,
  getBudgetStatusSnapshot,
  getGlobalUsageSummary,
  getPageUsageSummary,
  MAX_CACHE_ONLY_PAGE_ROLLUPS,
  MAX_USAGE_LOG_ENTRIES,
  recordUsageEvent,
  reserveBudgetAttempt,
  settleBudgetAttempt,
} from '../../src/storage/usage-repo';

describe('usage-repo durable rollups and bounded logs', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('retains paid page and global spend indefinitely even when cache-only events/pages exceed caps', async () => {
    expect(MAX_USAGE_LOG_ENTRIES).toBe(2000);
    expect(MAX_CACHE_ONLY_PAGE_ROLLUPS).toBe(2000);

    const paidUrl = 'https://paid.example.com/essay?utm_source=share&page=1';
    await recordUsageEvent(
      {
        pageUrl: paidUrl,
        pageTitle: 'Paid Essay',
        model: 'gpt-4o',
        kind: 'TRANSLATE_BATCH',
        promptTokens: 8000,
        completionTokens: 10000,
        totalTokens: 18000,
        usageSource: 'api',
        estimatedCostUsd: 0.12,
        pricingStatus: 'priced',
        cacheHitCount: 0,
        savedEstimatedTokens: 0,
        createdAt: 1000,
      },
      { maxLogEntries: 10, maxCacheOnlyPages: 5 },
    );

    // Record 30 cache-only events across 15 distinct cache-only pages
    for (let i = 0; i < 30; i++) {
      await recordUsageEvent(
        {
          pageUrl: `https://cached.example.com/page-${i % 15}`,
          pageTitle: `Cached Page ${i % 15}`,
          model: 'gpt-4o',
          kind: 'TRANSLATE_BATCH',
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          usageSource: 'api',
          estimatedCostUsd: 0,
          pricingStatus: 'priced',
          cacheHitCount: 2,
          savedEstimatedTokens: 50,
          createdAt: 2000 + i,
        },
        { maxLogEntries: 10, maxCacheOnlyPages: 5 },
      );
    }

    const db = await getDb();
    expect(await db.count('usageLogs')).toBe(10);

    // Paid page rollup & global rollup both retain exact $0.12
    const paidSummary = await getPageUsageSummary('https://paid.example.com/essay?page=1');
    expect(paidSummary.estimatedCostUsd).toBeCloseTo(0.12, 10);
    expect(paidSummary.totalTokens).toBe(18000);
    expect(paidSummary.requestCount).toBe(1);
    expect(paidSummary.pricingStatus).toBe('priced');

    const globalSummary = await getGlobalUsageSummary(20);
    expect(globalSummary.totals.estimatedCostUsd).toBeCloseTo(0.12, 10);
    expect(globalSummary.totals.totalTokens).toBe(18000);
    expect(globalSummary.totals.requestCount).toBe(1);
    expect(globalSummary.totals.cacheHitCount).toBe(60);
    expect(globalSummary.totals.savedEstimatedTokens).toBe(1500);

    // Paid page + 5 remaining cache-only pages = 6 page rollups + 1 __global__ = 7
    const allRollups = await db.getAll('usageRollups');
    const pageRollups = allRollups.filter((r) => r.scope === 'page');
    expect(pageRollups).toHaveLength(6);
    expect(pageRollups.some((r) => r.pageUrl === 'https://paid.example.com/essay?page=1')).toBe(
      true,
    );
  });

  it('aggregates pricingStatus, usageSource, and unknownOutcomeCount accurately and clears logs cleanly', async () => {
    expect(createEmptyPageUsageSummary('https://a.test')).toMatchObject({
      pageUrl: 'https://a.test',
      pricingStatus: 'none',
      usageSource: 'none',
      estimatedCostUsd: 0,
      unknownOutcomeCount: 0,
    });

    // Local-free page
    const localUrl = 'https://local.example.com/post';
    await recordUsageEvent({
      pageUrl: localUrl,
      pageTitle: 'Local',
      model: 'codex/gpt-6.2-sol',
      kind: 'WORD_LOOKUP',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'api',
      estimatedCostUsd: 0,
      pricingStatus: 'local-free',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      createdAt: 100,
    });
    expect((await getPageUsageSummary(localUrl)).pricingStatus).toBe('local-free');
    expect((await getPageUsageSummary(localUrl)).usageSource).toBe('api');

    // Unpriced + unknownOutcome page -> transitions to mixed when priced event is added
    const mixedUrl = 'https://mixed.example.com/post';
    await recordUsageEvent({
      pageUrl: mixedUrl,
      pageTitle: 'Mixed',
      model: 'custom-cloud-x',
      kind: 'TRANSLATE_BATCH',
      promptTokens: 300,
      completionTokens: 0,
      totalTokens: 300,
      usageSource: 'estimated',
      estimatedCostUsd: 0,
      pricingStatus: 'unpriced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      partialOrFailed: true,
      unknownOutcome: true,
      createdAt: 200,
    });
    let mixedSummary = await getPageUsageSummary(mixedUrl);
    expect(mixedSummary.pricingStatus).toBe('unpriced');
    expect(mixedSummary.usageSource).toBe('estimated');
    expect(mixedSummary.unknownOutcomeCount).toBe(1);
    expect(mixedSummary.requestCount).toBe(1);

    await recordUsageEvent({
      pageUrl: mixedUrl,
      pageTitle: 'Mixed',
      model: 'gpt-4o-mini',
      kind: 'SENTENCE_DISSECT',
      promptTokens: 500,
      completionTokens: 200,
      totalTokens: 700,
      usageSource: 'api',
      estimatedCostUsd: 0.0002,
      pricingStatus: 'priced',
      cacheHitCount: 1,
      savedEstimatedTokens: 30,
      createdAt: 300,
    });
    mixedSummary = await getPageUsageSummary(mixedUrl);
    expect(mixedSummary.pricingStatus).toBe('mixed');
    expect(mixedSummary.usageSource).toBe('mixed');
    expect(mixedSummary.unknownOutcomeCount).toBe(1);
    expect(mixedSummary.requestCount).toBe(2);

    // Direct derive check for missing record
    expect(derivePageUsageSummary(undefined, 'https://empty.test').pricingStatus).toBe('none');

    // Global ordering by lastUpdatedAt desc + clearUsageLogs
    const global = await getGlobalUsageSummary(1);
    expect(global.pages).toHaveLength(1);
    expect(global.pages[0].pageUrl).toBe(mixedUrl);

    await clearUsageLogs();
    const afterClear = await getGlobalUsageSummary(10);
    expect(afterClear.totals.totalTokens).toBe(0);
    expect(afterClear.totals.pricingStatus).toBe('none');
    expect(afterClear.pages).toEqual([]);
  });

  it('retains paid page and global spend under default production caps (>2,000 logs and >2,000 cache-only pages via sustained recordUsageEvent)', async () => {
    const paidUrl = 'https://paid.example.com/production-cap';
    await recordUsageEvent({
      pageUrl: paidUrl,
      pageTitle: 'Production Paid Page',
      model: 'gpt-4o',
      kind: 'TRANSLATE_BATCH',
      promptTokens: 20000,
      completionTokens: 7000,
      totalTokens: 27000,
      usageSource: 'api',
      estimatedCostUsd: 0.12,
      pricingStatus: 'priced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      createdAt: 1,
    });

    // Sustained real recordUsageEvent ingestion across 2,005 distinct cache-only pages using default production caps (2,000)
    for (let i = 1; i <= 2005; i++) {
      await recordUsageEvent({
        pageUrl: `https://cache.example.com/prod-${i}`,
        pageTitle: `Prod ${i}`,
        model: 'codex/gpt-6.2-sol',
        kind: 'TRANSLATE_BATCH',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        usageSource: 'api',
        estimatedCostUsd: 0,
        pricingStatus: 'local-free',
        cacheHitCount: 1,
        savedEstimatedTokens: 20,
        createdAt: 100 + i,
      });
    }

    const db = await getDb();
    expect(await db.count('usageLogs')).toBe(MAX_USAGE_LOG_ENTRIES);
    const paidSummary = await getPageUsageSummary(paidUrl);
    expect(paidSummary.estimatedCostUsd).toBeCloseTo(0.12, 8);
    expect(paidSummary.totalTokens).toBe(27000);
    expect(paidSummary.requestCount).toBe(1);

    const globalSummary = await getGlobalUsageSummary(5);
    expect(globalSummary.totals.estimatedCostUsd).toBeCloseTo(0.12, 8);
    expect(globalSummary.totals.totalTokens).toBe(27000);
    expect(globalSummary.totals.requestCount).toBe(1);
    expect(globalSummary.totals.cacheHitCount).toBe(2005);
    expect(globalSummary.totals.savedEstimatedTokens).toBe(40100);

    const allRollups = await db.getAll('usageRollups');
    const cacheOnlyPages = allRollups.filter(
      (r) => r.scope === 'page' && r.totalTokens === 0 && r.estimatedCostUsd === 0 && r.requestCount === 0,
    );
    expect(cacheOnlyPages).toHaveLength(MAX_CACHE_ONLY_PAGE_ROLLUPS);
    expect(allRollups.some((r) => r.pageUrl === paidUrl)).toBe(true);
  }, 30000);

  it('tracks extended ledger totals (failed, retry, byKindTotals, breakdown/meta fields) and preserves budget records across clearUsageLogs()', async () => {
    const pageUrl = 'https://ledger.example.com/article';

    const e1 = await recordUsageEvent({
      pageUrl,
      pageTitle: 'Ledger Article',
      model: 'gpt-4o-mini',
      kind: 'TRANSLATE_BATCH',
      promptTokens: 400,
      completionTokens: 200,
      totalTokens: 600,
      usageSource: 'api',
      usageBreakdown: { cachedInputTokens: 100 },
      estimatedCostUsd: 0.002,
      pricingStatus: 'priced',
      cacheHitCount: 1,
      savedEstimatedTokens: 50,
      providerFingerprint: 'openai-compatible|https://api.openai.com/v1|gpt-4o-mini',
      attemptId: 'att-1',
      parentOperationId: 'op-1',
      taskId: 'task-1',
      createdAt: 1000,
    });
    expect(e1.usageBreakdown).toEqual({ cachedInputTokens: 100 });
    expect(e1.providerFingerprint).toBe('openai-compatible|https://api.openai.com/v1|gpt-4o-mini');
    expect(e1.attemptId).toBe('att-1');
    expect(e1.parentOperationId).toBe('op-1');
    expect(e1.taskId).toBe('task-1');

    const e2 = await recordUsageEvent({
      pageUrl,
      pageTitle: 'Ledger Article',
      model: 'gpt-4o-mini',
      kind: 'QUICK_TRANSLATE',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'estimated',
      estimatedCostUsd: 0.001,
      pricingStatus: 'priced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      partialOrFailed: true,
      isRetry: true,
      retryAttempt: 1,
      createdAt: 2000,
    });
    expect(e2.isRetry).toBe(true);
    expect(e2.retryAttempt).toBe(1);

    const pageSummary = await getPageUsageSummary(pageUrl);
    expect(pageSummary.failedRequestCount).toBe(1);
    expect(pageSummary.failedEstimatedCostUsd).toBeCloseTo(0.001, 10);
    expect(pageSummary.retryRequestCount).toBe(1);
    expect(pageSummary.retryEstimatedCostUsd).toBeCloseTo(0.001, 10);
    expect(pageSummary.byKindTotals).toEqual({
      TRANSLATE_BATCH: {
        requestCount: 1,
        totalTokens: 600,
        estimatedCostUsd: 0.002,
        failedRequestCount: 0,
        retryRequestCount: 0,
      },
      QUICK_TRANSLATE: {
        requestCount: 1,
        totalTokens: 150,
        estimatedCostUsd: 0.001,
        failedRequestCount: 1,
        retryRequestCount: 1,
      },
    });

    const globalSummary = await getGlobalUsageSummary(10);
    expect(globalSummary.totals.failedRequestCount).toBe(1);
    expect(globalSummary.totals.retryRequestCount).toBe(1);
    expect(globalSummary.totals.byKindTotals?.QUICK_TRANSLATE?.failedRequestCount).toBe(1);

    // Seed budgetDay, budgetPage, and active budgetAttempt records
    const budgetCfg = {
      enabled: true,
      dailyLimitUsd: 10,
      perPageLimitUsd: 5,
      dailyLimitTokens: 100_000,
      perPageLimitTokens: 50_000,
      warnRatio: 0.8,
      hardBlockOnExceed: true,
      unpricedPolicy: 'allow_with_token_limit' as const,
    };
    const r1 = await reserveBudgetAttempt({
      attemptId: 'bgt-keep-settled',
      config: budgetCfg,
      kind: 'TRANSLATE_BATCH',
      pageUrl,
      reservedTokens: 500,
      reservedUsd: 0.005,
      pricingStatus: 'priced',
    });
    expect(r1.allowed).toBe(true);
    await settleBudgetAttempt({
      attemptId: 'bgt-keep-settled',
      actualTokens: 400,
      actualCostUsd: 0.004,
    });
    const r2 = await reserveBudgetAttempt({
      attemptId: 'bgt-keep-active',
      config: budgetCfg,
      kind: 'WORD_LOOKUP',
      pageUrl,
      reservedTokens: 300,
      reservedUsd: 0.003,
      pricingStatus: 'priced',
    });
    expect(r2.allowed).toBe(true);

    // clearUsageLogs() MUST clear usageLogs and display rollups while preserving ALL budget_* records!
    await clearUsageLogs();
    const afterClearSummary = await getGlobalUsageSummary(10);
    expect(afterClearSummary.totals.totalTokens).toBe(0);
    expect(afterClearSummary.pages).toEqual([]);

    const db = await getDb();
    expect(await db.count('usageLogs')).toBe(0);
    const snapAfterClear = await getBudgetStatusSnapshot(budgetCfg, pageUrl, 'priced');
    expect(snapAfterClear.dailySpentTokens).toBe(400);
    expect(snapAfterClear.dailySpentUsd).toBeCloseTo(0.004, 10);
    expect(snapAfterClear.pageSpentTokens).toBe(400);
    expect(snapAfterClear.dailyReservedTokens).toBe(300);
    expect(snapAfterClear.activeReservationCount).toBe(1);
  });
});
