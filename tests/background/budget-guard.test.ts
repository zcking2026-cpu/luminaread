import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admitBillableSend,
  createAttemptLifecycle,
  createBudgetAttemptId,
  getBudgetStatusSnapshot,
  getLocalDayKey,
  reconcileExpiredBudgetAttempts,
  resetBudgetCounter,
  resolveTaskMaxOutputTokens,
  settleBillableSend,
} from '../../src/background/budget-guard';
import { persistUsage } from '../../src/background/usage-accounting';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { attachStreamPort } from '../../src/background/stream-handler';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import { createLlmClient } from '../../src/llm/client';
import { resetStreamOptionsDowngradeCacheForTest } from '../../src/llm/adapters/openai-compatible';
import { LlmError } from '../../src/llm/types';
import { AppError } from '../../src/shared/errors';
import {
  DEFAULT_COST_BUDGET_CONFIG,
  MAX_BUDGET_WARN_RATIO,
  MIN_BUDGET_WARN_RATIO,
  type CostBudgetConfig,
  type ProviderConfig,
} from '../../src/shared/types/settings';
import type { StreamEvent } from '../../src/shared/types/messages';
import type { BudgetStatusSnapshot, UsageLogEntry } from '../../src/shared/types/usage';
import {
  calculateWorstCaseUsageCostUsd,
  estimateConservativePromptTokensUpperBound,
  estimateMessagesTokens,
  resolveDetailedModelPrice,
} from '../../src/shared/utils/pricing';
import {
  BUDGET_RESERVATION_TTL_MS,
  MAX_BUDGET_LIMIT_TOKENS,
  MAX_BUDGET_LIMIT_USD,
} from '../../src/shared/validation/limits';
import { getDb, resetDbForTest } from '../../src/storage/db';
import {
  loadPublicSettings,
  loadSettings,
  projectContentSettings,
  resetSettingsStoreForTest,
  saveSettings,
} from '../../src/storage/settings-store';
import {
  getGlobalUsageSummary,
  getPageUsageSummary,
  recordUsageAndSettleBudgetAttempt,
  reserveBudgetAttempt,
  settleBudgetAttempt,
} from '../../src/storage/usage-repo';

const EXT_ID = 'luminaread-budget-test-ext';

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#settings`,
  tab: {
    id: 50,
    index: 0,
    pinned: false,
    highlighted: true,
    windowId: 1,
    active: true,
    incognito: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    groupId: -1,
    url: `chrome-extension://${EXT_ID}/study.html#settings`,
  },
};

function makeContentSender(url: string, tabId = 7, documentId = 'doc-bgt-1'): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: {
      id: tabId,
      index: 0,
      pinned: false,
      highlighted: true,
      windowId: 1,
      active: true,
      incognito: false,
      selected: true,
      discarded: false,
      autoDiscardable: true,
      frozen: false,
      groupId: -1,
      url,
    },
  };
}

function makeCloudPricedProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'openai-priced',
    name: 'OpenAI Priced',
    type: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o',
    stripOriginHeader: false,
    ...overrides,
  };
}

function makeUnpricedCloudProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'custom-unpriced',
    name: 'Custom Unpriced',
    type: 'openai-compatible',
    baseUrl: 'https://api.custom-cloud.example/v1',
    apiKey: 'sk-custom',
    model: 'proprietary-model-x',
    stripOriginHeader: false,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<CostBudgetConfig> = {}): CostBudgetConfig {
  return {
    ...DEFAULT_COST_BUDGET_CONFIG,
    enabled: true,
    hardBlockOnExceed: true,
    ...overrides,
  };
}

describe('budget-guard atomic reservations, reconciliation, and policy enforcement (F-002)', () => {
  let storageMap: Record<string, unknown>;

  beforeEach(async () => {
    resetStreamOptionsDowngradeCacheForTest();
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();

    storageMap = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        },
      },
      permissions: {
        contains: vi.fn().mockResolvedValue(true),
        getAll: vi.fn().mockResolvedValue({ origins: ['<all_urls>'] }),
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn().mockResolvedValue([]),
        updateDynamicRules: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(async () => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    await resetSettingsStoreForTest();
    await resetDbForTest();
  });

  it('computes conservative prompt upper bounds, worst-case USD costs, per-kind output caps, and budgetConfig normalization', async () => {
    const samples = [
      [],
      [{ content: 'Hello world!' }],
      [{ content: '这是一个包含中文和符号的句子，用来测试保守词元上界。' }],
      [{ content: 'Emoji 🚀🔥 and mixed 日本語 text.' }],
    ];
    for (const msgs of samples) {
      expect(estimateConservativePromptTokensUpperBound(msgs)).toBeGreaterThanOrEqual(
        estimateMessagesTokens(msgs),
      );
    }

    const worstUsd = calculateWorstCaseUsageCostUsd(10_000, 2_000, {
      inputPerMillionUsd: 3.0,
      outputPerMillionUsd: 15.0,
      cachedInputPerMillionUsd: 0.3,
      cacheCreationPerMillionUsd: 3.75,
      reasoningPerMillionUsd: 20.0,
    });
    expect(worstUsd).toBeCloseTo((10_000 * 3.75 + 2_000 * 20.0) / 1_000_000, 10);

    const provider = makeCloudPricedProvider({
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-sonnet',
    });
    expect(resolveTaskMaxOutputTokens('TEST_CONNECTION', provider, 16)).toBe(16);
    expect(resolveTaskMaxOutputTokens('TEST_CONNECTION', provider, 999)).toBe(64);
    expect(resolveTaskMaxOutputTokens('TRANSLATE_BATCH', provider)).toBe(4096);
    expect(resolveTaskMaxOutputTokens('QUICK_TRANSLATE', provider)).toBe(2048);
    expect(resolveTaskMaxOutputTokens('SENTENCE_DISSECT', provider)).toBe(3072);

    // Settings normalization clamps warnRatio, sanitizes caps, and never exposes budgetConfig to content
    const saved = await saveSettings({
      budgetConfig: {
        enabled: true,
        dailyLimitUsd: 5.5,
        perPageLimitUsd: MAX_BUDGET_LIMIT_USD + 1,
        dailyLimitTokens: 100.7 as unknown as number,
        perPageLimitTokens: MAX_BUDGET_LIMIT_TOKENS,
        warnRatio: 0.01,
        hardBlockOnExceed: true,
        unpricedPolicy: 'block_when_usd_cap_set',
      },
    });
    expect(saved.budgetConfig).toEqual({
      enabled: true,
      dailyLimitUsd: 5.5,
      perPageLimitUsd: null,
      dailyLimitTokens: null,
      perPageLimitTokens: MAX_BUDGET_LIMIT_TOKENS,
      warnRatio: MIN_BUDGET_WARN_RATIO,
      hardBlockOnExceed: true,
      unpricedPolicy: 'block_when_usd_cap_set',
    });

    const savedHighRatio = await saveSettings({
      budgetConfig: { warnRatio: 5 },
    });
    expect(savedHighRatio.budgetConfig.warnRatio).toBe(MAX_BUDGET_WARN_RATIO);
    expect((await loadPublicSettings()).budgetConfig.warnRatio).toBe(MAX_BUDGET_WARN_RATIO);
    expect((await loadSettings()).budgetConfig.dailyLimitUsd).toBe(5.5);

    const contentProjected = projectContentSettings(await loadPublicSettings(), 'https://example.com');
    expect('budgetConfig' in contentProjected).toBe(false);
  });

  it('enforces daily USD, per-page USD, daily tokens, per-page tokens, hard blocks, and soft warnings', async () => {
    const provider = makeCloudPricedProvider();
    const pageA = 'https://example.com/a';
    const pageB = 'https://example.com/b';

    // 1. Daily token cap + soft warn at warnRatio
    const tokenConfig = makeConfig({
      dailyLimitTokens: 200,
      perPageLimitTokens: 120,
      warnRatio: 0.8,
      hardBlockOnExceed: true,
    });

    const r1 = await admitBillableSend({
      config: tokenConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: pageA,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 64, // ~39 + 64 = 103 >= 120 * 0.8 (96) -> warns per_page_tokens_exceeded
    });
    expect(r1.allowed).toBe(true);
    if (r1.allowed) {
      expect(r1.warnings).toContain('per_page_tokens_exceeded');
      await settleBillableSend({
        attemptId: r1.attemptId,
        actualTokens: 100,
        actualCostUsd: 0.001,
      });
    }

    // Per-page token cap exceeded on pageA while pageB still allowed
    const rPageABlocked = await admitBillableSend({
      config: tokenConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: pageA,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 32,
    });
    expect(rPageABlocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'per_page_tokens_exceeded',
    });

    const rPageBOk = await admitBillableSend({
      config: tokenConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: pageB,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16, // 100 + ~55 = 155 <= 200
    });
    expect(rPageBOk.allowed).toBe(true);
    if (rPageBOk.allowed) {
      await settleBillableSend({
        attemptId: rPageBOk.attemptId,
        actualTokens: 100,
        actualCostUsd: 0.001,
      });
    }

    // Now dailySpentTokens === 200 -> daily_tokens_exceeded blocks pageB too
    const rDailyTokenBlocked = await admitBillableSend({
      config: tokenConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: pageB,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(rDailyTokenBlocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });

    // Soft warning mode (hardBlockOnExceed: false) allows and emits warnings
    const softDecision = await admitBillableSend({
      config: { ...tokenConfig, hardBlockOnExceed: false },
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: pageB,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(softDecision.allowed).toBe(true);
    if (softDecision.allowed) {
      expect(softDecision.warnings).toContain('daily_tokens_exceeded');
      await settleBillableSend({
        attemptId: softDecision.attemptId,
        actualTokens: 0,
        actualCostUsd: 0,
      });
    }

    // 2. USD caps (per-page USD & daily USD)
    await resetBudgetCounter('all');
    const usdConfig = makeConfig({
      dailyLimitUsd: 0.05,
      perPageLimitUsd: 0.02,
      hardBlockOnExceed: true,
    });
    const usdAttempt1 = await reserveBudgetAttempt({
      attemptId: createBudgetAttemptId(),
      config: usdConfig,
      kind: 'TRANSLATE_BATCH',
      pageUrl: pageA,
      reservedTokens: 1000,
      reservedUsd: 0.02,
      pricingStatus: 'priced',
    });
    expect(usdAttempt1.allowed).toBe(true);
    if (usdAttempt1.allowed) {
      await settleBudgetAttempt({
        attemptId: usdAttempt1.attemptId,
        actualTokens: 1000,
        actualCostUsd: 0.02,
      });
    }

    const usdPageBlocked = await reserveBudgetAttempt({
      attemptId: createBudgetAttemptId(),
      config: usdConfig,
      kind: 'TRANSLATE_BATCH',
      pageUrl: pageA,
      reservedTokens: 500,
      reservedUsd: 0.01,
      pricingStatus: 'priced',
    });
    expect(usdPageBlocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'per_page_usd_exceeded',
    });

    const usdPageBOk = await reserveBudgetAttempt({
      attemptId: createBudgetAttemptId(),
      config: usdConfig,
      kind: 'TRANSLATE_BATCH',
      pageUrl: pageB,
      reservedTokens: 1000,
      reservedUsd: 0.02,
      pricingStatus: 'priced',
    });
    expect(usdPageBOk.allowed).toBe(true);
    if (usdPageBOk.allowed) {
      await settleBudgetAttempt({
        attemptId: usdPageBOk.attemptId,
        actualTokens: 1000,
        actualCostUsd: 0.03, // total daily = 0.05
      });
    }

    const usdDailyBlocked = await reserveBudgetAttempt({
      attemptId: createBudgetAttemptId(),
      config: usdConfig,
      kind: 'TRANSLATE_BATCH',
      pageUrl: 'https://example.com/c',
      reservedTokens: 500,
      reservedUsd: 0.005,
      pricingStatus: 'priced',
    });
    expect(usdDailyBlocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_usd_exceeded',
    });
  });

  it('serializes concurrent admission races atomically so parallel calls cannot both exceed a cap', async () => {
    const config = makeConfig({ dailyLimitTokens: 120 });
    const [d1, d2] = await Promise.all([
      reserveBudgetAttempt({
        attemptId: 'race-1',
        config,
        kind: 'QUICK_TRANSLATE',
        pageUrl: 'https://example.com/race',
        reservedTokens: 80,
        reservedUsd: 0.001,
        pricingStatus: 'priced',
      }),
      reserveBudgetAttempt({
        attemptId: 'race-2',
        config,
        kind: 'QUICK_TRANSLATE',
        pageUrl: 'https://example.com/race',
        reservedTokens: 80,
        reservedUsd: 0.001,
        pricingStatus: 'priced',
      }),
    ]);

    const allowedCount = [d1, d2].filter((d) => d.allowed).length;
    const blocked = [d1, d2].find((d) => !d.allowed);
    expect(allowedCount).toBe(1);
    expect(blocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });
  });

  it('enforces idempotent double settlement and locks cross-midnight settlement to original dayKey', async () => {
    const config = makeConfig({ dailyLimitTokens: 10_000, dailyLimitUsd: 10 });
    const beforeMidnight = new Date(2026, 11, 4, 23, 59, 50).getTime();
    const afterMidnight = new Date(2026, 11, 5, 0, 0, 10).getTime();
    const dayBefore = getLocalDayKey(beforeMidnight);
    const dayAfter = getLocalDayKey(afterMidnight);
    expect(dayBefore).not.toBe(dayAfter);

    const reserved = await reserveBudgetAttempt({
      attemptId: 'midnight-1',
      config,
      kind: 'TRANSLATE_BATCH',
      pageUrl: 'https://example.com/midnight',
      reservedTokens: 500,
      reservedUsd: 0.05,
      pricingStatus: 'priced',
      now: beforeMidnight,
    });
    expect(reserved.allowed).toBe(true);

    // Concurrent + sequential double settlement must charge exactly once and lock onto dayBefore
    const [s1, s2] = await Promise.all([
      settleBudgetAttempt({
        attemptId: 'midnight-1',
        actualTokens: 250,
        actualCostUsd: 0.025,
        now: afterMidnight,
      }),
      settleBudgetAttempt({
        attemptId: 'midnight-1',
        actualTokens: 250,
        actualCostUsd: 0.025,
        now: afterMidnight,
      }),
    ]);
    const s3 = await settleBudgetAttempt({
      attemptId: 'midnight-1',
      actualTokens: 250,
      actualCostUsd: 0.025,
      now: afterMidnight,
    });

    expect([s1.settled, s2.settled, s3.settled].filter(Boolean)).toHaveLength(1);

    const snapBefore = await getBudgetStatusSnapshot(
      config,
      'https://example.com/midnight',
      'priced',
      beforeMidnight,
    );
    expect(snapBefore.dailySpentTokens).toBe(250);
    expect(snapBefore.dailySpentUsd).toBeCloseTo(0.025, 10);

    const snapAfter = await getBudgetStatusSnapshot(
      config,
      'https://example.com/midnight',
      'priced',
      afterMidnight,
    );
    expect(snapAfter.dailySpentTokens).toBe(0);
    expect(snapAfter.dailySpentUsd).toBe(0);
    // Page budget still carries page spend within the same epoch unless reset
    expect(snapAfter.pageSpentTokens).toBe(250);
  });

  it('lazily expires stale budgetAttempt records (> 100s) and reconciles via reconcileExpiredBudgetAttempts()', async () => {
    const config = makeConfig({ dailyLimitTokens: 200, dailyLimitUsd: 1.0 });
    const t0 = 1_700_000_000_000;

    // Case 1: Lazy expiration inside reserveBudgetAttempt
    const stale1 = await reserveBudgetAttempt({
      attemptId: 'stale-lazy-1',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl: 'https://example.com/stale',
      reservedTokens: 150,
      reservedUsd: 0.15,
      pricingStatus: 'priced',
      now: t0,
    });
    expect(stale1.allowed).toBe(true);

    // At t0 + BUDGET_RESERVATION_TTL_MS, stale1 expires lazily and blocks next 60-token request (150 + 60 > 200)
    const blockedAfterExpiry = await reserveBudgetAttempt({
      attemptId: 'fresh-after-stale',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl: 'https://example.com/stale',
      reservedTokens: 60,
      reservedUsd: 0.06,
      pricingStatus: 'priced',
      now: t0 + BUDGET_RESERVATION_TTL_MS,
    });
    expect(blockedAfterExpiry).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });
    if (!blockedAfterExpiry.allowed) {
      expect(blockedAfterExpiry.snapshot.dailySpentTokens).toBe(150);
      expect(blockedAfterExpiry.snapshot.dailySpentUsd).toBeCloseTo(0.15, 10);
      expect(blockedAfterExpiry.snapshot.activeReservationCount).toBe(0);
    }

    const globalSummary = await getGlobalUsageSummary(10);
    expect(globalSummary.totals.unknownOutcomeCount).toBe(1);
    expect(globalSummary.totals.failedRequestCount).toBe(1);
    expect(globalSummary.totals.totalTokens).toBe(150);

    // Case 2: Explicit SW startup reconcileExpiredBudgetAttempts()
    const t1 = t0 + 10_000;
    const stale2 = await reserveBudgetAttempt({
      attemptId: 'stale-startup-2',
      config: makeConfig({ dailyLimitTokens: 1000 }),
      kind: 'WORD_LOOKUP',
      pageUrl: 'https://example.com/startup-stale',
      reservedTokens: 120,
      reservedUsd: 0.08,
      pricingStatus: 'priced',
      now: t1,
      ttlMs: 5_000,
    });
    expect(stale2.allowed).toBe(true);

    const reconciledCount = await reconcileExpiredBudgetAttempts(t1 + 5_000);
    expect(reconciledCount).toBe(1);
    const snap = await getBudgetStatusSnapshot(
      config,
      'https://example.com/startup-stale',
      'priced',
      t1 + 5_000,
    );
    expect(snap.pageSpentTokens).toBe(120);
    expect(snap.pageSpentUsd).toBeCloseTo(0.08, 10);
    expect(snap.activeReservationCount).toBe(0);
  });

  it('preserves budget counters across CLEAR_USAGE_LOGS and isolates epochs on RESET_BUDGET_COUNTER', async () => {
    const pageUrl = 'https://example.com/preserve-budget';
    const provider = makeCloudPricedProvider();
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 150,
        dailyLimitUsd: 1.0,
        hardBlockOnExceed: true,
      }),
    });

    const res1 = await admitBillableSend({
      config: (await loadPublicSettings()).budgetConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(res1.allowed).toBe(true);
    if (res1.allowed) {
      await settleBillableSend({
        attemptId: res1.attemptId,
        actualTokens: 120,
        actualCostUsd: 0.05,
      });
    }

    // Reserve an in-flight attempt BEFORE reset
    const inFlightBeforeReset = await reserveBudgetAttempt({
      attemptId: 'inflight-old-epoch',
      config: (await loadPublicSettings()).budgetConfig,
      kind: 'QUICK_TRANSLATE',
      pageUrl,
      reservedTokens: 20,
      reservedUsd: 0.01,
      pricingStatus: 'priced',
    });
    expect(inFlightBeforeReset.allowed).toBe(true);

    // CLEAR_USAGE_LOGS clears display logs/rollups ONLY, never budget records!
    const clearLogsRes = await handleRuntimeMessage({ type: 'CLEAR_USAGE_LOGS' }, studySender);
    expect(clearLogsRes.ok).toBe(true);
    expect((await getGlobalUsageSummary(10)).totals.totalTokens).toBe(0);

    const db = await getDb();
    const budgetRecordsAfterClear = (await db.getAll('usageRollups')).filter((r) =>
      r.scope.startsWith('budget_'),
    );
    expect(budgetRecordsAfterClear.length).toBeGreaterThanOrEqual(3);

    // Budget cap is STILL enforced after CLEAR_USAGE_LOGS (120 spent + 20 reserved + 30 > 150)
    const blockedAfterClear = await admitBillableSend({
      config: (await loadPublicSettings()).budgetConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(blockedAfterClear).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });

    // Content sender CANNOT call RESET_BUDGET_COUNTER, and GET_BUDGET_STATUS is strictly scoped to own tab
    await recordActiveDocument(7, { documentId: 'doc-bgt-1', url: pageUrl });
    const contentSender = makeContentSender(pageUrl, 7, 'doc-bgt-1');
    expect(
      await handleRuntimeMessage({ type: 'RESET_BUDGET_COUNTER', scope: 'all' }, contentSender),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    expect(
      await handleRuntimeMessage(
        { type: 'GET_BUDGET_STATUS', pageUrl: 'https://evil.example/other' },
        contentSender,
      ),
    ).toMatchObject({ ok: false, code: 'PAGE_MISMATCH' });

    const ownBudgetRes = await handleRuntimeMessage(
      { type: 'GET_BUDGET_STATUS' },
      contentSender,
    );
    expect(ownBudgetRes.ok).toBe(true);
    if (ownBudgetRes.ok) {
      expect((ownBudgetRes.data as BudgetStatusSnapshot).pageUrl).toBe(pageUrl);
      expect((ownBudgetRes.data as BudgetStatusSnapshot).dailySpentTokens).toBe(120);
    }

    // Trusted RESET_BUDGET_COUNTER increments resetEpoch and starts clean
    const resetRes = await handleRuntimeMessage(
      { type: 'RESET_BUDGET_COUNTER', scope: 'all', pageUrl },
      studySender,
    );
    expect(resetRes.ok).toBe(true);
    if (resetRes.ok) {
      const snap = resetRes.data as BudgetStatusSnapshot;
      expect(snap.resetEpoch).toBe(1);
      expect(snap.dailySpentTokens).toBe(0);
      expect(snap.pageSpentTokens).toBe(0);
      expect(snap.activeReservationCount).toBe(0);
    }

    // Old-epoch in-flight attempt settling later must NOT corrupt new resetEpoch (1)
    await settleBudgetAttempt({
      attemptId: 'inflight-old-epoch',
      actualTokens: 20,
      actualCostUsd: 0.01,
    });
    const afterOldSettle = await handleRuntimeMessage(
      { type: 'GET_BUDGET_STATUS', pageUrl },
      studySender,
    );
    expect(afterOldSettle.ok).toBe(true);
    if (afterOldSettle.ok) {
      const snap = afterOldSettle.data as BudgetStatusSnapshot;
      expect(snap.dailySpentTokens).toBe(0);
      expect(snap.dailySpentUsd).toBe(0);
    }

    // New request succeeds cleanly after reset
    const resAfterReset = await admitBillableSend({
      config: (await loadPublicSettings()).budgetConfig,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(resAfterReset.allowed).toBe(true);
  });

  it('enforces unpricedPolicy (allow_with_token_limit vs block_when_usd_cap_set) and local-free exemption', async () => {
    const unpriced = makeUnpricedCloudProvider();
    const localUla = makeUnpricedCloudProvider({
      baseUrl: 'http://[fd12:3456::1]:8080/v1',
      model: 'local-llama',
    });

    // 1. allow_with_token_limit sets unpricedUsdCapNotice and enforces token cap
    const allowConfig = makeConfig({
      dailyLimitUsd: 1.0,
      dailyLimitTokens: 120,
      unpricedPolicy: 'allow_with_token_limit',
    });
    const allowRes = await admitBillableSend({
      config: allowConfig,
      provider: unpriced,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: '',
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(allowRes).toMatchObject({
      allowed: true,
      unpricedUsdCapNotice: true,
      reservedUsd: 0,
    });
    if (allowRes.allowed) {
      await settleBillableSend({
        attemptId: allowRes.attemptId,
        actualTokens: 120,
        actualCostUsd: 0,
      });
    }

    const tokenBlocked = await admitBillableSend({
      config: allowConfig,
      provider: unpriced,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: '',
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(tokenBlocked).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });

    // 2. block_when_usd_cap_set blocks unpriced cloud model but allows local-free ULA/mDNS
    await resetBudgetCounter('all');
    const strictUnpricedConfig = makeConfig({
      dailyLimitUsd: 1.0,
      unpricedPolicy: 'block_when_usd_cap_set',
    });
    expect(resolveDetailedModelPrice(unpriced, {}).pricingStatus).toBe('unpriced');
    expect(resolveDetailedModelPrice(localUla, {}).pricingStatus).toBe('local-free');

    const blockedUnpriced = await admitBillableSend({
      config: strictUnpricedConfig,
      provider: unpriced,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: '',
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(blockedUnpriced).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'unpriced_blocked_by_usd_cap',
    });

    const allowedLocal = await admitBillableSend({
      config: strictUnpricedConfig,
      provider: localUla,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: '',
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 16,
    });
    expect(allowedLocal).toMatchObject({
      allowed: true,
      unpricedUsdCapNotice: false,
      reservedUsd: 0,
    });
  });

  it('routes TEST_CONNECTION through budget guard (blocking on BUDGET_EXCEEDED with 0 fetch calls) and forwards usageBreakdown', async () => {
    const provider = makeCloudPricedProvider();
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 100,
        hardBlockOnExceed: true,
      }),
    });

    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 10,
            total_tokens: 30,
            prompt_tokens_details: { cached_tokens: 10 },
            completion_tokens_details: { reasoning_tokens: 4 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Direct client.testConnection preserves usageBreakdown
    const clientRes = await createLlmClient(provider).testConnection();
    expect(clientRes.usageBreakdown).toEqual({
      cachedInputTokens: 10,
      reasoningTokens: 4,
    });

    // Router TEST_CONNECTION succeeds first time (100 limit, ~55 reserved, 30 actual)
    const testOk = await handleRuntimeMessage(
      { type: 'TEST_CONNECTION', provider },
      studySender,
    );
    expect(testOk.ok).toBe(true);
    if (testOk.ok) {
      expect(testOk.data).toMatchObject({
        ok: true,
        usage: { totalTokens: 30 },
        usageBreakdown: { cachedInputTokens: 10, reasoningTokens: 4 },
      });
    }

    // Second TEST_CONNECTION with 30 spent + 55 reserved = 85 <= 100 succeeds,
    // third TEST_CONNECTION (60 spent + 55 reserved > 100) is blocked with BUDGET_EXCEEDED and 0 fetch calls!
    const testSecond = await handleRuntimeMessage(
      { type: 'TEST_CONNECTION', provider },
      studySender,
    );
    expect(testSecond.ok).toBe(true);

    fetchMock.mockClear();
    const testBlocked = await handleRuntimeMessage(
      { type: 'TEST_CONNECTION', provider },
      studySender,
    );
    expect(testBlocked).toMatchObject({
      ok: false,
      code: 'BUDGET_EXCEEDED',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // TRANSLATE_BATCH RPC is also blocked by BUDGET_EXCEEDED with 0 fetch calls
    const batchBlocked = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Hello world'],
        pageTitle: 'Budget Test',
        pageUrl: 'https://example.com/rpc-budget',
      },
      studySender,
    );
    expect(batchBlocked).toMatchObject({
      ok: false,
      code: 'BUDGET_EXCEEDED',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Pre-dispatch 401 on TEST_CONNECTION releases the reservation without leaking activeReservationCount
    await resetBudgetCounter('all');
    fetchMock.mockImplementationOnce(async () => new Response('Unauthorized', { status: 401 }));
    const failedAuth = await handleRuntimeMessage(
      { type: 'TEST_CONNECTION', provider },
      studySender,
    );
    expect(failedAuth).toMatchObject({ ok: false, code: 'AUTH_ERROR' });
    const snapAfter401 = await getBudgetStatusSnapshot(
      (await loadPublicSettings()).budgetConfig,
      '',
      'priced',
    );
    expect(snapAfter401.activeReservationCount).toBe(0);
    expect(snapAfter401.dailySpentTokens).toBe(0);
  });

  it('charges conservative Math.max(reserved, actual) to hard-budget counters on unknownOutcome while keeping observed partial usage in display rollups (A1 F-001 / A2 F-003)', async () => {
    const pageUrl = 'https://example.com/unknown-outcome-conservative';
    const beforeMidnight = new Date(2026, 11, 4, 23, 59, 50).getTime();
    const afterMidnight = new Date(2026, 11, 5, 0, 0, 10).getTime();
    const config = makeConfig({
      dailyLimitTokens: 250,
      perPageLimitTokens: 250,
      dailyLimitUsd: 0.05,
      perPageLimitUsd: 0.05,
      hardBlockOnExceed: true,
    });

    // 1. Direct settleBudgetAttempt across midnight with unknownOutcome: true charges Math.max(reserved, actual) to original dayKey
    const r1 = await reserveBudgetAttempt({
      attemptId: 'unk-direct-1',
      config,
      kind: 'TRANSLATE_BATCH',
      pageUrl,
      reservedTokens: 200,
      reservedUsd: 0.04,
      pricingStatus: 'priced',
      now: beforeMidnight,
    });
    expect(r1.allowed).toBe(true);

    const settled1 = await settleBudgetAttempt({
      attemptId: 'unk-direct-1',
      actualTokens: 45,
      actualCostUsd: 0.001,
      unknownOutcome: true,
      now: afterMidnight,
    });
    expect(settled1).toMatchObject({
      settled: true,
      dayKey: getLocalDayKey(beforeMidnight),
      resetEpoch: 0,
    });

    const snapBefore = await getBudgetStatusSnapshot(config, pageUrl, 'priced', beforeMidnight);
    expect(snapBefore.dailySpentTokens).toBe(200);
    expect(snapBefore.dailySpentUsd).toBeCloseTo(0.04, 10);
    expect(snapBefore.pageSpentTokens).toBe(200);
    expect(snapBefore.pageSpentUsd).toBeCloseTo(0.04, 10);

    // Hard budget blocks another 60-token request on beforeMidnight (200 + 60 > 250)
    const blockedAfterUnknown = await reserveBudgetAttempt({
      attemptId: 'unk-blocked-next',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl,
      reservedTokens: 60,
      reservedUsd: 0.005,
      pricingStatus: 'priced',
      now: beforeMidnight,
    });
    expect(blockedAfterUnknown).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      reason: 'daily_tokens_exceeded',
    });

    // 2. When actual > reserved on unknownOutcome: true, Math.max(reserved, actual) uses actual
    await resetBudgetCounter('all');
    const r2 = await reserveBudgetAttempt({
      attemptId: 'unk-actual-higher',
      config: makeConfig({ dailyLimitTokens: 1000, dailyLimitUsd: 1.0 }),
      kind: 'TRANSLATE_BATCH',
      pageUrl,
      reservedTokens: 100,
      reservedUsd: 0.01,
      pricingStatus: 'priced',
    });
    expect(r2.allowed).toBe(true);
    await settleBudgetAttempt({
      attemptId: 'unk-actual-higher',
      actualTokens: 180,
      actualCostUsd: 0.025,
      unknownOutcome: true,
    });
    const snapHigher = await getBudgetStatusSnapshot(
      makeConfig({ dailyLimitTokens: 1000, dailyLimitUsd: 1.0 }),
      pageUrl,
      'priced',
    );
    expect(snapHigher.dailySpentTokens).toBe(180);
    expect(snapHigher.dailySpentUsd).toBeCloseTo(0.025, 10);

    // 3. persistUsage -> recordUsageAndSettleBudgetAttempt stores partial observed usage in display logs/rollups
    //    while charging Math.max(reserved, actual) in hard-budget counters
    await resetBudgetCounter('all');
    const provider = makeCloudPricedProvider();
    const partialPage = 'https://example.com/unknown-partial-display';
    const admitted = await admitBillableSend({
      config,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl: partialPage,
      messages: [{ content: 'Reply with OK.' }],
      requestedMaxTokens: 64,
    });
    expect(admitted.allowed).toBe(true);
    if (!admitted.allowed) return;

    expect(admitted.reservedTokens).toBeGreaterThan(60);
    expect(admitted.reservedUsd).toBeGreaterThan(0.0005);

    const persisted = await persistUsage({
      pageUrl: partialPage,
      pageTitle: 'Unknown Partial',
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      usage: {
        promptTokens: 30,
        completionTokens: 0,
        totalTokens: 30,
        source: 'estimated',
        unknownOutcome: true,
      },
      partialOrFailed: true,
      attemptId: admitted.attemptId,
    });
    expect(persisted.persisted).toBe(true);

    // Display rollups keep observed partial tokens (30) and observed cost
    const pageSummary = await getPageUsageSummary(partialPage);
    expect(pageSummary.totalTokens).toBe(30);
    expect(pageSummary.unknownOutcomeCount).toBe(1);
    expect(pageSummary.estimatedCostUsd).toBeCloseTo(persisted.entry.estimatedCostUsd, 10);
    expect(pageSummary.estimatedCostUsd).toBeLessThan(admitted.reservedUsd);

    // Hard budget retains conservative reservedTokens & reservedUsd
    const snapDisplayVsHard = await getBudgetStatusSnapshot(config, partialPage, 'priced');
    expect(snapDisplayVsHard.dailySpentTokens).toBe(admitted.reservedTokens);
    expect(snapDisplayVsHard.dailySpentUsd).toBeCloseTo(admitted.reservedUsd, 10);
    expect(snapDisplayVsHard.pageSpentTokens).toBe(admitted.reservedTokens);
    expect(snapDisplayVsHard.pageSpentUsd).toBeCloseTo(admitted.reservedUsd, 10);
    expect(snapDisplayVsHard.activeReservationCount).toBe(0);
  });

  it('deduplicates recordUsageAndSettleBudgetAttempt atomically with orphan expiry in all orderings (A2 F-004)', async () => {
    const db = await getDb();
    const config = makeConfig({ dailyLimitTokens: 10_000, dailyLimitUsd: 10 });
    const t0 = 1_700_100_000_000;

    // Order A: Normal completion first, then orphan expiry -> exactly 1 usageLog and 1 budget charge
    const pageA = 'https://example.com/dedup-order-a';
    const rA = await reserveBudgetAttempt({
      attemptId: 'dedup-att-a',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl: pageA,
      reservedTokens: 400,
      reservedUsd: 0.04,
      pricingStatus: 'priced',
      now: t0,
    });
    expect(rA.allowed).toBe(true);

    const resA = await recordUsageAndSettleBudgetAttempt({
      pageUrl: pageA,
      pageTitle: 'Order A',
      model: 'gpt-4o',
      kind: 'QUICK_TRANSLATE',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'api',
      estimatedCostUsd: 0.0015,
      pricingStatus: 'priced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      budgetAttemptId: 'dedup-att-a',
      now: t0 + 1_000,
    });
    expect(resA.settled).toBe(true);
    expect(resA.deduplicated).toBe(false);

    const expiredA = await reconcileExpiredBudgetAttempts(t0 + BUDGET_RESERVATION_TTL_MS);
    expect(expiredA).toBe(0);

    const logsA = (await db.getAll('usageLogs')).filter((l) => l.attemptId === 'dedup-att-a');
    expect(logsA).toHaveLength(1);
    expect(logsA[0].totalTokens).toBe(150);
    expect((await getPageUsageSummary(pageA)).requestCount).toBe(1);
    expect((await getPageUsageSummary(pageA)).totalTokens).toBe(150);
    const snapA = await getBudgetStatusSnapshot(config, pageA, 'priced', t0 + 1_000);
    expect(snapA.pageSpentTokens).toBe(150);
    expect(snapA.pageSpentUsd).toBeCloseTo(0.0015, 10);

    // Order B: Orphan expiry first, then late completion -> exactly 1 usageLog and 1 budget charge
    const pageB = 'https://example.com/dedup-order-b';
    const rB = await reserveBudgetAttempt({
      attemptId: 'dedup-att-b',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl: pageB,
      reservedTokens: 400,
      reservedUsd: 0.04,
      pricingStatus: 'priced',
      now: t0,
    });
    expect(rB.allowed).toBe(true);

    const expiredB = await reconcileExpiredBudgetAttempts(t0 + BUDGET_RESERVATION_TTL_MS);
    expect(expiredB).toBe(1);

    const resB = await recordUsageAndSettleBudgetAttempt({
      pageUrl: pageB,
      pageTitle: 'Order B',
      model: 'gpt-4o',
      kind: 'QUICK_TRANSLATE',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      usageSource: 'api',
      estimatedCostUsd: 0.0015,
      pricingStatus: 'priced',
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      budgetAttemptId: 'dedup-att-b',
      now: t0 + BUDGET_RESERVATION_TTL_MS + 100,
    });
    expect(resB.settled).toBe(false);
    expect(resB.deduplicated).toBe(true);

    const logsB = (await db.getAll('usageLogs')).filter((l) => l.attemptId === 'dedup-att-b');
    expect(logsB).toHaveLength(1);
    expect(logsB[0].totalTokens).toBe(400);
    expect(logsB[0].unknownOutcome).toBe(true);
    expect((await getPageUsageSummary(pageB)).requestCount).toBe(1);
    expect((await getPageUsageSummary(pageB)).totalTokens).toBe(400);
    const snapB = await getBudgetStatusSnapshot(config, pageB, 'priced', t0);
    expect(snapB.pageSpentTokens).toBe(400);
    expect(snapB.pageSpentUsd).toBeCloseTo(0.04, 10);

    // Order C: Concurrent race via Promise.all -> exactly 1 usageLog and 1 budget charge
    const pageC = 'https://example.com/dedup-race-c';
    const rC = await reserveBudgetAttempt({
      attemptId: 'dedup-att-c',
      config,
      kind: 'QUICK_TRANSLATE',
      pageUrl: pageC,
      reservedTokens: 300,
      reservedUsd: 0.03,
      pricingStatus: 'priced',
      now: t0,
    });
    expect(rC.allowed).toBe(true);

    await Promise.all([
      recordUsageAndSettleBudgetAttempt({
        pageUrl: pageC,
        pageTitle: 'Race C',
        model: 'gpt-4o',
        kind: 'QUICK_TRANSLATE',
        promptTokens: 120,
        completionTokens: 80,
        totalTokens: 200,
        usageSource: 'api',
        estimatedCostUsd: 0.002,
        pricingStatus: 'priced',
        cacheHitCount: 0,
        savedEstimatedTokens: 0,
        budgetAttemptId: 'dedup-att-c',
        now: t0 + BUDGET_RESERVATION_TTL_MS,
      }),
      reconcileExpiredBudgetAttempts(t0 + BUDGET_RESERVATION_TTL_MS),
    ]);

    const logsC = (await db.getAll('usageLogs')).filter((l) => l.attemptId === 'dedup-att-c');
    expect(logsC).toHaveLength(1);
    expect((await getPageUsageSummary(pageC)).requestCount).toBe(1);
    const snapC = await getBudgetStatusSnapshot(config, pageC, 'priced', t0);
    expect(snapC.pageSpentTokens).toBe(logsC[0].totalTokens);
    expect(snapC.activeReservationCount).toBe(0);
  });

  it('createAttemptLifecycle settles prior attempt at 0, checks pre-retry guards, mints distinct nextAttemptId, and enforces retry budget across 429 & stream_options fallback (A1 F-002 / A2 F-002)', async () => {
    const provider = makeCloudPricedProvider();
    const pageUrl = 'https://example.com/lifecycle-retry';
    const config = makeConfig({
      dailyLimitTokens: 120,
      hardBlockOnExceed: true,
    });
    const messages = [{ role: 'user' as const, content: 'Hello' }];

    // 1. 429 retry through createLlmClient settles initial attempt at 0, mints distinct nextAttemptId, preserves parentOperationId
    const initialDecision = await admitBillableSend({
      config,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages,
      requestedMaxTokens: 16,
    });
    expect(initialDecision.allowed).toBe(true);
    if (!initialDecision.allowed) return;

    const parentOperationId = initialDecision.attemptId;
    const preRetrySpy = vi.fn();
    const lifecycle = createAttemptLifecycle({
      initialAttemptId: initialDecision.attemptId,
      parentOperationId,
      provider,
      messages,
      maxOutputTokens: 16,
      kind: 'TEST_CONNECTION',
      pageUrl,
      customModelPricing: {},
      budgetConfig: config,
      checkPreRetry: preRetrySpy,
    });

    const fetchRetry = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchRetry);

    const res = await createLlmClient(provider).chatWithUsage(messages, {
      maxTokens: 16,
      attemptLifecycle: lifecycle,
    });
    expect(res.text).toBe('Recovered');
    expect(preRetrySpy).toHaveBeenCalledTimes(1);

    const finalAttemptId = lifecycle.getActiveAttemptId();
    expect(finalAttemptId).not.toBe(initialDecision.attemptId);

    const persisted = await persistUsage({
      pageUrl,
      pageTitle: 'Retry Test',
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      usage: res.usage,
      attemptId: finalAttemptId,
      parentOperationId,
      isRetry: true,
      retryAttempt: 1,
    });
    expect(persisted.persisted).toBe(true);
    expect(persisted.entry.attemptId).toBe(finalAttemptId);
    expect(persisted.entry.parentOperationId).toBe(parentOperationId);

    const snapAfter429 = await getBudgetStatusSnapshot(config, pageUrl, 'priced');
    expect(snapAfter429.dailySpentTokens).toBe(20);
    expect(snapAfter429.activeReservationCount).toBe(0);

    // 2. stream_options 422 fallback aborts cleanly BEFORE issuing second POST when concurrent spend exhausts budget
    await resetBudgetCounter('all');
    const fallbackDecision = await admitBillableSend({
      config,
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages,
      requestedMaxTokens: 16,
    });
    expect(fallbackDecision.allowed).toBe(true);
    if (!fallbackDecision.allowed) return;

    const fallbackLifecycle = createAttemptLifecycle({
      initialAttemptId: fallbackDecision.attemptId,
      parentOperationId: fallbackDecision.attemptId,
      provider,
      messages,
      maxOutputTokens: 16,
      kind: 'TEST_CONNECTION',
      pageUrl,
      customModelPricing: {},
      budgetConfig: config,
    });

    const fetchFallbackBlocked = vi.fn().mockImplementation(async () => {
      // Simulate concurrent spend consuming budget while first POST is in-flight
      const concurrent = await reserveBudgetAttempt({
        attemptId: 'concurrent-burn',
        config: makeConfig({ dailyLimitTokens: 1000 }),
        kind: 'QUICK_TRANSLATE',
        pageUrl,
        reservedTokens: 80,
        reservedUsd: 0.001,
        pricingStatus: 'priced',
      });
      if (concurrent.allowed) {
        await settleBudgetAttempt({
          attemptId: 'concurrent-burn',
          actualTokens: 80,
          actualCostUsd: 0.001,
        });
      }
      return new Response('unknown parameter: stream_options', { status: 422 });
    });
    vi.stubGlobal('fetch', fetchFallbackBlocked);

    await expect(
      createLlmClient(provider).streamChatWithUsage(messages, {
        maxTokens: 16,
        attemptLifecycle: fallbackLifecycle,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.code === 'BUDGET_EXCEEDED',
    );
    // Fallback POST must NEVER be sent
    expect(fetchFallbackBlocked).toHaveBeenCalledTimes(1);

    const snapAfterBlockedFallback = await getBudgetStatusSnapshot(config, pageUrl, 'priced');
    expect(snapAfterBlockedFallback.activeReservationCount).toBe(0);
    expect(snapAfterBlockedFallback.dailySpentTokens).toBe(80);

    // 3. Aborted signal in checkPreRetry/signal throws LlmError('ABORTED') and settles prior attempt at 0
    const abortCtrl = new AbortController();
    const abortedAdmit = await admitBillableSend({
      config: makeConfig({ dailyLimitTokens: 10_000 }),
      provider,
      customPricing: {},
      kind: 'TEST_CONNECTION',
      pageUrl,
      messages,
      requestedMaxTokens: 16,
    });
    expect(abortedAdmit.allowed).toBe(true);
    if (!abortedAdmit.allowed) return;

    const abortedLifecycle = createAttemptLifecycle({
      initialAttemptId: abortedAdmit.attemptId,
      parentOperationId: abortedAdmit.attemptId,
      provider,
      messages,
      maxOutputTokens: 16,
      kind: 'TEST_CONNECTION',
      pageUrl,
      budgetConfig: makeConfig({ dailyLimitTokens: 10_000 }),
      signal: abortCtrl.signal,
    });
    abortCtrl.abort();

    await expect(
      abortedLifecycle.beforeRetrySend({
        priorAttemptId: abortedAdmit.attemptId,
        reason: 'rate_limit_429',
        retryIndex: 1,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof LlmError && err.code === 'ABORTED');
    const snapAfterAbortedLifecycle = await getBudgetStatusSnapshot(
      makeConfig({ dailyLimitTokens: 10_000 }),
      pageUrl,
      'priced',
    );
    expect(snapAfterAbortedLifecycle.activeReservationCount).toBe(0);
  });

  it('persists BOTH rejected attempt 0 and final attempt 1 linked by parentOperationId & retryAttempt, and reloads live costBudget/customModelPricing mid-backoff across TRANSLATE_BATCH RPC/stream and TEST_CONNECTION', async () => {
    const provider = makeCloudPricedProvider();
    const pageUrl = 'https://example.com/live-retry-e2e';
    const db = await getDb();
    await recordActiveDocument(7, { documentId: 'doc-bgt-1', url: pageUrl });
    const contentSender = makeContentSender(pageUrl, 7, 'doc-bgt-1');

    // 1. TRANSLATE_BATCH RPC via handleRuntimeMessage: 429 followed by 200 retry -> persists attempt 0 (rejected, retryAttempt: 0, partialOrFailed: true, unknownOutcome: false)
    //    AND attempt 1 (succeeded, retryAttempt: 1, isRetry: true) sharing exact same parentOperationId, using updated customModelPricing!
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 20_000,
        dailyLimitUsd: 10,
        hardBlockOnExceed: true,
      }),
      customModelPricing: {
        [provider.model]: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
      },
    });

    const rpcRetryFetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        // Update customModelPricing during 429 backoff (Retry-After: 0)
        await saveSettings({
          customModelPricing: {
            [provider.model]: { inputPerMillionUsd: 100.0, outputPerMillionUsd: 200.0 },
          },
        });
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } });
      })
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '<<<P0>>>\n你好世界。\n' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', rpcRetryFetch);

    const rpcRetryRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Hello world.'],
        pageTitle: 'RPC Live Retry',
        pageUrl,
      },
      contentSender,
    );
    expect(rpcRetryRes.ok).toBe(true);
    expect(rpcRetryFetch).toHaveBeenCalledTimes(2);

    const rpcLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(rpcLogs).toHaveLength(2);
    const rpcRejected = rpcLogs.find((l) => l.retryAttempt === 0)!;
    const rpcSucceeded = rpcLogs.find((l) => l.retryAttempt === 1)!;
    expect(rpcRejected).toBeDefined();
    expect(rpcSucceeded).toBeDefined();
    expect(rpcRejected.parentOperationId).toBeTruthy();
    expect(rpcSucceeded.parentOperationId).toBe(rpcRejected.parentOperationId);
    expect(rpcRejected.attemptId).not.toBe(rpcSucceeded.attemptId);
    expect(rpcRejected.partialOrFailed).toBe(true);
    expect(rpcRejected.unknownOutcome).toBe(false);
    expect(rpcRejected.totalTokens).toBe(0);
    expect(rpcSucceeded.isRetry).toBe(true);
    expect(rpcSucceeded.totalTokens).toBe(15);
    // Live customModelPricing updated mid-backoff: (10*100 + 5*200) / 1_000_000 = 0.002
    expect(rpcSucceeded.estimatedCostUsd).toBeCloseTo(0.002, 10);

    const snapAfterRpc = await getBudgetStatusSnapshot(
      (await loadPublicSettings()).budgetConfig,
      pageUrl,
      'priced',
    );
    expect(snapAfterRpc.activeReservationCount).toBe(0);
    expect(snapAfterRpc.dailySpentTokens).toBe(15);

    // 2. TRANSLATE_BATCH stream via attachStreamPort: 429 followed by 200 retry -> persists BOTH linked attempts sharing parentOperationId
    await db.clear('usageLogs');
    await resetBudgetCounter('all');
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 20_000,
        dailyLimitUsd: 10,
        hardBlockOnExceed: true,
      }),
      customModelPricing: {},
    });

    const encoder = new TextEncoder();
    const streamRetryFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
      )
      .mockImplementationOnce(async () => {
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: '<<<P0>>>\n流式你好世界。\n' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      });
    vi.stubGlobal('fetch', streamRetryFetch);

    const postedEvents: StreamEvent[] = [];
    const messageListeners: Array<(msg: unknown) => void> = [];
    const mockPort = {
      name: 'luminaread-stream',
      sender: contentSender,
      postMessage: vi.fn((ev: StreamEvent) => {
        postedEvents.push(ev);
      }),
      onMessage: { addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn) },
      onDisconnect: { addListener: vi.fn() },
      disconnect: vi.fn(),
    } as unknown as chrome.runtime.Port;

    attachStreamPort(mockPort);
    for (const listener of messageListeners) {
      listener({
        kind: 'TRANSLATE_BATCH',
        texts: ['Hello stream retry.'],
        pageTitle: 'Live Retry Page',
        pageUrl,
      });
    }

    await vi.waitFor(() => {
      expect(postedEvents.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(streamRetryFetch).toHaveBeenCalledTimes(2);

    const streamLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(streamLogs).toHaveLength(2);
    const streamAttempt0 = streamLogs.find((l) => l.retryAttempt === 0)!;
    const streamAttempt1 = streamLogs.find((l) => l.retryAttempt === 1)!;
    expect(streamAttempt0).toBeDefined();
    expect(streamAttempt1).toBeDefined();
    expect(streamAttempt0.parentOperationId).toBeTruthy();
    expect(streamAttempt1.parentOperationId).toBe(streamAttempt0.parentOperationId);
    expect(streamAttempt0.attemptId).not.toBe(streamAttempt1.attemptId);
    expect(streamAttempt0.partialOrFailed).toBe(true);
    expect(streamAttempt0.unknownOutcome).toBe(false);
    expect(streamAttempt0.totalTokens).toBe(0);
    expect(streamAttempt1.isRetry).toBe(true);
    expect(streamAttempt1.totalTokens).toBe(30);

    // 3. Lowering costBudget during 429 backoff causes retry admission to fail with BUDGET_EXCEEDED and prevents 2nd HTTP fetch
    await db.clear('usageLogs');
    await resetBudgetCounter('all');
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 20_000,
        dailyLimitUsd: 10,
        hardBlockOnExceed: true,
      }),
    });

    let resolveFirst429Fetch!: () => void;
    const first429FetchDispatched = new Promise<void>((resolve) => {
      resolveFirst429Fetch = resolve;
    });
    const lowerBudgetOnBackoffFetch = vi.fn().mockImplementationOnce(async () => {
      resolveFirst429Fetch();
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0.15' } });
    });
    vi.stubGlobal('fetch', lowerBudgetOnBackoffFetch);

    const rpcPromise = handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Hello lowered budget.'],
        pageTitle: 'Lowered Budget Mid-Backoff',
        pageUrl,
      },
      contentSender,
    );

    // Lower hard token budget deterministically after 1st fetch returns 429 and before Retry-After elapses
    await first429FetchDispatched;
    await saveSettings({
      budgetConfig: makeConfig({
        dailyLimitTokens: 1,
        hardBlockOnExceed: true,
      }),
    });

    const rpcBlocked = await rpcPromise;
    expect(rpcBlocked).toMatchObject({
      ok: false,
      code: 'BUDGET_EXCEEDED',
    });
    expect(lowerBudgetOnBackoffFetch).toHaveBeenCalledTimes(1);

    const blockedLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(blockedLogs).toHaveLength(1);
    expect(blockedLogs[0].retryAttempt).toBe(0);
    expect(blockedLogs[0].partialOrFailed).toBe(true);
    expect(blockedLogs[0].unknownOutcome).toBe(false);
    expect(blockedLogs[0].totalTokens).toBe(0);

    const snapAfterMidBackoffBlock = await getBudgetStatusSnapshot(
      (await loadPublicSettings()).budgetConfig,
      pageUrl,
      'priced',
    );
    expect(snapAfterMidBackoffBlock.activeReservationCount).toBe(0);

    // 4. OpenAI 422 stream_options fallback via attachStreamPort also reloads live costBudget before 2nd POST
    resetStreamOptionsDowngradeCacheForTest();
    await db.clear('usageLogs');
    await resetBudgetCounter('all');
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 20_000,
        dailyLimitUsd: 10,
        hardBlockOnExceed: true,
      }),
    });

    const fallbackBlockedFetch = vi.fn().mockImplementationOnce(async () => {
      await saveSettings({
        budgetConfig: makeConfig({
          dailyLimitTokens: 1,
          hardBlockOnExceed: true,
        }),
      });
      return new Response('unknown parameter: stream_options', { status: 422 });
    });
    vi.stubGlobal('fetch', fallbackBlockedFetch);

    const fallbackEvents: StreamEvent[] = [];
    const fallbackListeners: Array<(msg: unknown) => void> = [];
    const fallbackPort = {
      name: 'luminaread-stream',
      sender: contentSender,
      postMessage: vi.fn((ev: StreamEvent) => {
        fallbackEvents.push(ev);
      }),
      onMessage: { addListener: (fn: (msg: unknown) => void) => fallbackListeners.push(fn) },
      onDisconnect: { addListener: vi.fn() },
      disconnect: vi.fn(),
    } as unknown as chrome.runtime.Port;

    attachStreamPort(fallbackPort);
    for (const listener of fallbackListeners) {
      listener({
        kind: 'TRANSLATE_BATCH',
        texts: ['Hello stream fallback.'],
        pageTitle: 'Stream Fallback Budget Block',
        pageUrl,
      });
    }

    await vi.waitFor(() => {
      expect(fallbackEvents.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(fallbackEvents.find((e) => e.type === 'ERROR')).toMatchObject({
      type: 'ERROR',
      code: 'BUDGET_EXCEEDED',
    });
    expect(fallbackBlockedFetch).toHaveBeenCalledTimes(1);

    const fallbackLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(fallbackLogs).toHaveLength(1);
    expect(fallbackLogs[0].retryAttempt).toBe(0);
    expect(fallbackLogs[0].partialOrFailed).toBe(true);
    expect(fallbackLogs[0].unknownOutcome).toBe(false);
    const snapAfterFallbackBlock = await getBudgetStatusSnapshot(
      (await loadPublicSettings()).budgetConfig,
      pageUrl,
      'priced',
    );
    expect(snapAfterFallbackBlock.activeReservationCount).toBe(0);

    // 5. TEST_CONNECTION propagates parentOperationId & retryAttempt: 0 and enforces INV-6 (no auto-retry on 504 unknown_outcome)
    await db.clear('usageLogs');
    await resetBudgetCounter('all');
    await saveSettings({
      primaryProvider: provider,
      budgetConfig: makeConfig({
        dailyLimitTokens: 10_000,
        hardBlockOnExceed: true,
      }),
    });

    const testDiagFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }));
    vi.stubGlobal('fetch', testDiagFetch);

    const diagOk = await handleRuntimeMessage({ type: 'TEST_CONNECTION', provider }, studySender);
    expect(diagOk.ok).toBe(true);
    const diag504 = await handleRuntimeMessage({ type: 'TEST_CONNECTION', provider }, studySender);
    expect(diag504).toMatchObject({ ok: false, code: 'PROVIDER_ERROR' });
    // INV-6: 504 never auto-retries (only 1 fetch per TEST_CONNECTION call = 2 total)
    expect(testDiagFetch).toHaveBeenCalledTimes(2);

    const diagLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(diagLogs).toHaveLength(2);
    const diagOkLog = diagLogs.find((l) => !l.partialOrFailed)!;
    const diag504Log = diagLogs.find((l) => l.partialOrFailed === true)!;
    expect(diagOkLog.parentOperationId).toBe(diagOkLog.attemptId);
    expect(diagOkLog.retryAttempt).toBe(0);
    expect(diag504Log.parentOperationId).toBe(diag504Log.attemptId);
    expect(diag504Log.retryAttempt).toBe(0);
    expect(diag504Log.unknownOutcome).toBe(true);
  });
});
