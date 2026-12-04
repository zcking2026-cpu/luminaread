import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateBatchParsedSections,
  evaluateLegacyCachedSection,
  executeBoundedRecoveryAttempt,
  selectRecoveryCandidates,
} from '../../src/background/batch-recovery';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { attachStreamPort } from '../../src/background/stream-handler';
import { recordActiveDocument, markTabNavigated, resetTrustStateForTest } from '../../src/background/trust';
import type { StreamEvent } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS, type ProviderConfig } from '../../src/shared/types/settings';
import type { UsageLogEntry } from '../../src/shared/types/usage';
import {
  makeProviderFingerprint,
  makeResolvedCacheProfile,
  makeTranslationCacheProfile,
} from '../../src/shared/utils/url';
import {
  MAX_RECOVERY_BUDGET_MS,
} from '../../src/shared/validation/limits';
import { getDb, resetDbForTest } from '../../src/storage/db';
import {
  getPageScopedCachedTranslations,
  getTranslationCacheCount,
} from '../../src/storage/page-state-repo';
import { resetSettingsStoreForTest, saveSettings } from '../../src/storage/settings-store';
import { makeCacheKey } from '../../src/storage/translation-cache-repo';

const EXT_ID = 'test-id';

function makeTab(url: string, id = 1): chrome.tabs.Tab {
  return {
    id,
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
  };
}

const defaultStudySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html`, 100),
};

function makeContentSender(
  url: string,
  tabId = 1,
  documentId = 'doc-recovery-1',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

function createMockPort(sender: chrome.runtime.MessageSender = defaultStudySender) {
  const messageListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const posted: StreamEvent[] = [];

  const port = {
    name: 'luminaread-stream',
    sender,
    postMessage: vi.fn((msg: StreamEvent) => {
      posted.push(msg);
    }),
    onMessage: { addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
    disconnect: vi.fn(),
  };

  return {
    port: port as unknown as chrome.runtime.Port,
    posted,
    emitMessage: (msg: unknown) => messageListeners.forEach((fn) => fn(msg)),
    emitDisconnect: () => disconnectListeners.forEach((fn) => fn()),
  };
}

function makeSseResponse(
  chunks: string[],
  options?: {
    finishReason?: string;
    includeDone?: boolean;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  },
): Response {
  const encoder = new TextEncoder();
  const includeDone = options?.includeDone ?? true;
  const finishReason = options?.finishReason;

  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`,
          ),
        );
      }
      if (finishReason !== undefined) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`,
          ),
        );
      }
      if (options?.usage) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [], usage: options.usage })}\n\n`,
          ),
        );
      }
      if (includeDone) {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeJsonChatResponse(
  content: string,
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } = {
    prompt_tokens: 18,
    completion_tokens: 12,
    total_tokens: 30,
  },
): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('batch-recovery & unified acceptance pipeline', () => {
  const storageMap: Record<string, unknown> = {};

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (key?: string) =>
            key ? { [key]: storageMap[key] } : { ...storageMap },
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn().mockResolvedValue([]),
        updateDynamicRules: vi.fn().mockResolvedValue(undefined),
      },
      permissions: {
        contains: vi.fn().mockResolvedValue(true),
        getAll: vi.fn().mockResolvedValue({ origins: ['<all_urls>'] }),
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
  });

  it('unit: enforces INV-6, elapsed budget, and 50% missing threshold in selectRecoveryCandidates & evaluateLegacyCachedSection', () => {
    const fp = makeProviderFingerprint(DEFAULT_SETTINGS.primaryProvider);
    const twoOutcomes = evaluateBatchParsedSections({
      sourceTexts: ['First sentence.', 'Second sentence.'],
      parsedEntries: {
        0: { text: '第一句译文。', alignmentSource: 'section_marker' },
      },
      expectedCount: 2,
      style: 'standard',
      providerFingerprint: fp,
    });

    // Strict INV-6: never auto-retry on unknownOutcome or unconfirmed terminal
    expect(
      selectRecoveryCandidates({
        outcomes: twoOutcomes,
        totalMissingCount: 2,
        requestedStyle: 'standard',
        providerConfirmedTerminal: false,
        unknownOutcome: false,
        elapsedMs: 100,
      }),
    ).toEqual({ missingRecoveryIndices: [], conciseFallbackIndices: [] });

    expect(
      selectRecoveryCandidates({
        outcomes: twoOutcomes,
        totalMissingCount: 2,
        requestedStyle: 'standard',
        providerConfirmedTerminal: true,
        unknownOutcome: true,
        elapsedMs: 100,
      }),
    ).toEqual({ missingRecoveryIndices: [], conciseFallbackIndices: [] });

    // Exhausted recovery budget
    expect(
      selectRecoveryCandidates({
        outcomes: twoOutcomes,
        totalMissingCount: 2,
        requestedStyle: 'standard',
        providerConfirmedTerminal: true,
        unknownOutcome: false,
        elapsedMs: MAX_RECOVERY_BUDGET_MS,
      }),
    ).toEqual({ missingRecoveryIndices: [], conciseFallbackIndices: [] });

    // 1/2 (50%) allowed when terminal confirmed
    expect(
      selectRecoveryCandidates({
        outcomes: twoOutcomes,
        totalMissingCount: 2,
        requestedStyle: 'standard',
        providerConfirmedTerminal: true,
        unknownOutcome: false,
        elapsedMs: 0,
      }),
    ).toEqual({ missingRecoveryIndices: [1], conciseFallbackIndices: [] });

    // 2/3 (> 50%) rejected
    const threeOutcomes = evaluateBatchParsedSections({
      sourceTexts: ['One.', 'Two.', 'Three.'],
      parsedEntries: {
        0: { text: '一。', alignmentSource: 'section_marker' },
      },
      expectedCount: 3,
      style: 'standard',
      providerFingerprint: fp,
    });
    expect(
      selectRecoveryCandidates({
        outcomes: threeOutcomes,
        totalMissingCount: 3,
        requestedStyle: 'standard',
        providerConfirmedTerminal: true,
        unknownOutcome: false,
        elapsedMs: 0,
      }),
    ).toEqual({ missingRecoveryIndices: [], conciseFallbackIndices: [] });

    // Legacy evaluation preserves 0-network local classification
    const cleanLegacy = evaluateLegacyCachedSection(
      'Check TLS 1.3 config.',
      '检查 TLS 1.3 配置。',
      'standard',
      true,
    );
    expect(cleanLegacy.tier).toBe('legacy_revalidated_ok');
    expect(cleanLegacy.permissions.canWriteIdbCache).toBe(false);

    const badLegacy = evaluateLegacyCachedSection(
      'Listen on port 443 and never disable auth.',
      '监听端口并关闭认证。',
      'standard',
      true,
    );
    expect(badLegacy.tier).toBe('legacy_flagged');
    expect(badLegacy.status).toBe('potential_ambiguity');
    expect(badLegacy.permissions.canSeedContext).toBe(false);
  });

  it('auto-recovers <=50% missing section on confirmed terminal with fresh attemptId, independent retry usage log, and IDB commit', async () => {
    const pageUrl = 'https://example.com/missing-recover';
    const provider = DEFAULT_SETTINGS.primaryProvider;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse(['<<<P1>>>\n第一段完整译文。'], {
          finishReason: 'stop',
          includeDone: true,
          usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonChatResponse('<<<P1>>>\n第二段恢复译文。', {
          prompt_tokens: 22,
          completion_tokens: 14,
          total_tokens: 36,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['First paragraph text.', 'Second paragraph text.'],
      pageTitle: 'Recovery Page',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(retryBody.stream).toBe(false);
    expect(retryBody.messages[1].content).toContain('<<<P1>>>\nSecond paragraph text.');
    expect(retryBody.messages[1].content).toContain('[Prev ZH] 第一段完整译文。');

    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.translations).toEqual(['第一段完整译文。', '第二段恢复译文。']);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'accepted']);
    expect(done.payload.usagePersisted).toBe(true);

    const db = await getDb();
    const usageLogs = (await db.getAll('usageLogs')) as UsageLogEntry[];
    expect(usageLogs).toHaveLength(2);
    const primaryLog = usageLogs.find((u) => !u.isRetry)!;
    const retryLog = usageLogs.find((u) => u.isRetry === true)!;
    expect(primaryLog).toBeDefined();
    expect(retryLog).toBeDefined();
    expect(retryLog.retryAttempt).toBe(1);
    expect(retryLog.attemptId).toBeTruthy();
    expect(retryLog.attemptId).not.toBe(primaryLog.attemptId);
    expect(retryLog.parentOperationId).toBe(primaryLog.attemptId);
    expect(retryLog.cacheHitCount).toBe(0);
    expect(retryLog.totalTokens).toBe(36);

    const cachedAfter = await getPageScopedCachedTranslations({
      pageUrl,
      provider,
      texts: ['First paragraph text.', 'Second paragraph text.'],
      restrictToPageKeys: true,
    });
    expect(cachedAfter.translations).toEqual({
      0: '第一段完整译文。',
      1: '第二段恢复译文。',
    });
  });

  it('enforces strict INV-6: never auto-retries on unknownOutcome or truncated finishReason (length / silent EOF)', async () => {
    const pageUrlEof = 'https://example.com/silent-eof';
    const pageUrlLen = 'https://example.com/length-trunc';

    const fetchMock = vi
      .fn()
      // Case 1: silent stream EOF (no finish_reason, no [DONE]) -> unknownOutcome
      .mockResolvedValueOnce(
        makeSseResponse(['<<<P1>>>\n第一段译文。\n<<<P2>>>\n未闭合半截'], {
          includeDone: false,
        }),
      )
      // Case 2: finish_reason: 'length' -> truncated
      .mockResolvedValueOnce(
        makeSseResponse(['<<<P1>>>\n第一段译文。\n<<<P2>>>\n截断半截'], {
          finishReason: 'length',
          includeDone: true,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mockEof = createMockPort();
    attachStreamPort(mockEof.port);
    mockEof.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['First paragraph.', 'Second paragraph.'],
      pageTitle: 'EOF Page',
      pageUrl: pageUrlEof,
    });

    await vi.waitFor(() => {
      expect(mockEof.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const doneEof = mockEof.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(doneEof.payload.translations).toEqual(['第一段译文。', '']);
    expect(doneEof.payload.translationAcceptanceTiers).toEqual(['accepted', 'failed']);
    expect(doneEof.payload.usage?.unknownOutcome).toBe(true);

    const mockLen = createMockPort();
    attachStreamPort(mockLen.port);
    mockLen.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['First paragraph.', 'Second paragraph.'],
      pageTitle: 'Length Page',
      pageUrl: pageUrlLen,
    });

    await vi.waitFor(() => {
      expect(mockLen.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const doneLen = mockLen.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(doneLen.payload.translations).toEqual(['第一段译文。', '']);
    expect(doneLen.payload.translationAcceptanceTiers).toEqual(['accepted', 'failed']);

    const cachedLen = await getPageScopedCachedTranslations({
      pageUrl: pageUrlLen,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: ['First paragraph.', 'Second paragraph.'],
      restrictToPageKeys: true,
    });
    expect(cachedLen.translations).toEqual({ 0: '第一段译文。' });
  });

  it('does NOT auto-retry when missing ratio exceeds 50% (e.g., 2/3 missing), surfaces failed cleanly, and excludes failed entries from IDB', async () => {
    const pageUrl = 'https://example.com/over-50-missing';
    const fetchMock = vi.fn().mockResolvedValueOnce(
      makeSseResponse(['<<<P1>>>\n仅第一段成功译文。'], {
        finishReason: 'stop',
        includeDone: true,
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Paragraph alpha.', 'Paragraph beta.', 'Paragraph gamma.'],
      pageTitle: 'Over Threshold',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.translations).toEqual(['仅第一段成功译文。', '', '']);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'failed', 'failed']);
    expect(done.payload.translationQualityStatuses).toEqual([
      'structure_passed',
      'failed',
      'failed',
    ]);

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: ['Paragraph alpha.', 'Paragraph beta.', 'Paragraph gamma.'],
      restrictToPageKeys: true,
    });
    expect(cached.translations).toEqual({ 0: '仅第一段成功译文。' });
  });

  it('skips recovery gracefully when budget guard denies recovery without failing already-accepted sections', async () => {
    const pageUrl = 'https://example.com/budget-deny-recovery';
    await saveSettings({
      budgetConfig: {
        enabled: true,
        dailyLimitTokens: 9000,
        hardBlockOnExceed: true,
      },
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      makeSseResponse(['<<<P1>>>\n第一段完整译文。'], {
        finishReason: 'stop',
        includeDone: true,
        usage: { prompt_tokens: 5900, completion_tokens: 100, total_tokens: 6000 },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['First paragraph text.', 'Second paragraph text.'],
      pageTitle: 'Budget Recovery Page',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    // Only primary call ran; recovery was blocked by budget guard without failing P1
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.translations).toEqual(['第一段完整译文。', '']);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'failed']);

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: ['First paragraph text.', 'Second paragraph text.'],
      restrictToPageKeys: true,
    });
    expect(cached.translations).toEqual({ 0: '第一段完整译文。' });
  });

  it('recovers concise fact loss via concise->standard fallback escalated to primaryProvider and isolates IDB cache via resolvedEntries', async () => {
    const fastProvider: ProviderConfig = {
      id: 'fast',
      name: 'Fast',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:7777/v1',
      apiKey: '',
      model: 'fast-model',
      stripOriginHeader: true,
    };
    const primaryProvider: ProviderConfig = {
      ...DEFAULT_SETTINGS.primaryProvider,
      baseUrl: 'http://127.0.0.1:3425/v1',
      model: 'primary-accurate-model',
    };
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      translationStyle: 'concise',
    });

    const pageUrl = 'https://example.com/concise-fallback';
    const src1 = 'Review the overview document before deployment.';
    const src2 = 'Connect to port 8443 and must not skip certificate checks.';

    const fetchMock = vi
      .fn()
      // 1. Primary stream via fast provider: P1 clean, P2 drops :8443 and negation!
      .mockResolvedValueOnce(
        makeSseResponse(
          [
            '<<<P1>>>\n部署前先看总览文档。\n',
            '<<<P2>>>\n连接服务并做证书校验。\n',
            '<<<P3>>>\n第三段简明译文。',
          ],
          {
            finishReason: 'stop',
            includeDone: true,
            usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
          },
        ),
      )
      // 2. Recovery escalated to primaryProvider in standard mode
      .mockResolvedValueOnce(
        makeJsonChatResponse('<<<P1>>>\n连接到端口 8443，且不得跳过证书校验。', {
          prompt_tokens: 35,
          completion_tokens: 20,
          total_tokens: 55,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [src1, src2, 'Keep deployment notes handy.'],
      pageTitle: 'Concise Fallback Page',
      pageUrl,
      translationStyle: 'concise',
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:7777/v1/chat/completions');
    expect(fetchMock.mock.calls[1][0]).toBe('http://127.0.0.1:3425/v1/chat/completions');

    // Verify recovery prompt used standard style (not concise prompt marker)
    const recoveryBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(recoveryBody.messages[0].content).toContain('STYLE (STANDARD COMPLETE)');
    expect(recoveryBody.messages[1].content).toContain(`<<<P1>>>\n${src2}`);

    const progress = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> => e.type === 'BATCH_PROGRESS',
    );
    // Mid-stream P2 was demoted to provisional preview instead of optimistic accepted
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '连接服务并做证书校验。',
        done: true,
        provisional: true,
        acceptanceTier: 'provisional',
      }),
    );
    // Post-recovery P2 replaced with accepted standard fallback + conciseFallback: true
    expect(progress).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '连接到端口 8443，且不得跳过证书校验。',
        done: true,
        provisional: false,
        acceptanceTier: 'accepted',
        effectiveStyle: 'standard',
        conciseFallback: true,
      }),
    );

    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.translations).toEqual([
      '部署前先看总览文档。',
      '连接到端口 8443，且不得跳过证书校验。',
      '第三段简明译文。',
    ]);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'accepted', 'accepted']);
    expect(done.payload.translationEffectiveStyles).toEqual(['concise', 'standard', 'concise']);

    // Verify IDB isolation: concise+fast cache is NOT polluted by P2; standard+primary holds P2!
    const db = await getDb();
    const pollutedConciseKey = makeCacheKey(
      makeTranslationCacheProfile(fastProvider, 'concise'),
      src2,
    );
    expect(await db.get('translationCache', pollutedConciseKey)).toBeUndefined();

    const primaryFp = makeProviderFingerprint(primaryProvider);
    const resolvedProfile = makeResolvedCacheProfile({
      effectiveStyle: 'standard',
      providerFingerprint: primaryFp,
      glossarySig: '',
    });
    const resolvedKey = makeCacheKey(resolvedProfile, src2);
    const storedFallbackRow = await db.get('translationCache', resolvedKey);
    expect(storedFallbackRow?.translation).toBe('连接到端口 8443，且不得跳过证书校验。');
    expect(storedFallbackRow?.effectiveStyle).toBe('standard');
    expect(storedFallbackRow?.baseProviderFingerprint).toBe(primaryFp);

    const pageState = await db.get('pageTranslationStates', pageUrl);
    const requestedKeyForP2 = makeCacheKey(
      makeTranslationCacheProfile(fastProvider, 'concise'),
      src2,
    );
    expect(pageState?.styleBuckets?.concise?.resolvedEntries?.[requestedKeyForP2]).toMatchObject({
      key: resolvedKey,
      effectiveStyle: 'standard',
      providerFingerprint: primaryFp,
    });

    // Re-open in cacheOnly concise mode: restores P1 (concise) and P2 (standard + conciseFallback: true) at 0 LLM calls!
    fetchMock.mockClear();
    const restorePort = createMockPort();
    attachStreamPort(restorePort.port);
    restorePort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [src1, src2, 'Keep deployment notes handy.'],
      pageTitle: 'Concise Fallback Page',
      pageUrl,
      cacheOnly: true,
      translationStyle: 'concise',
    });

    await vi.waitFor(() => {
      expect(restorePort.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(restorePort.posted).toContainEqual(
      expect.objectContaining({
        type: 'BATCH_PROGRESS',
        index: 1,
        text: '连接到端口 8443，且不得跳过证书校验。',
        done: true,
        acceptanceTier: 'accepted',
        effectiveStyle: 'standard',
        conciseFallback: true,
      }),
    );
  });

  it('F-004: demotes late duplicate <<<P1>>> marker mid-stream to provisional (potential_ambiguity) and excludes it from IDB cache', async () => {
    const pageUrl = 'https://example.com/late-duplicate-demotion';
    const provider = DEFAULT_SETTINGS.primaryProvider;

    const fetchMock = vi.fn().mockResolvedValueOnce(
      makeSseResponse(
        [
          '<<<P1>>>\n第一段首次闭合译文。',
          '\n<<<P2>>>\n第二段正常译文。',
          '\n<<<P1>>>\n重复冲突覆盖段。',
        ],
        {
          finishReason: 'stop',
          includeDone: true,
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['First English paragraph.', 'Second English paragraph.'],
      pageTitle: 'Late Duplicate Page',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    // No auto-retry for provisional late duplicate conflict
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const p1Progress = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> =>
        e.type === 'BATCH_PROGRESS' && e.index === 0 && e.done === true,
    );
    expect(p1Progress.length).toBeGreaterThanOrEqual(2);
    // First optimistic accepted emission followed by immediate provisional demotion!
    expect(p1Progress[0]).toMatchObject({
      index: 0,
      text: '第一段首次闭合译文。',
      provisional: false,
      acceptanceTier: 'accepted',
    });
    expect(p1Progress[p1Progress.length - 1]).toMatchObject({
      index: 0,
      text: '第一段首次闭合译文。',
      provisional: true,
      acceptanceTier: 'provisional',
      qualityStatus: 'potential_ambiguity',
    });

    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(done.payload.translations).toEqual(['第一段首次闭合译文。', '第二段正常译文。']);
    expect(done.payload.translationAcceptanceTiers).toEqual(['provisional', 'accepted']);
    expect(done.payload.translationQualityStatuses).toEqual([
      'potential_ambiguity',
      'structure_passed',
    ]);

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider,
      texts: ['First English paragraph.', 'Second English paragraph.'],
      restrictToPageKeys: true,
    });
    expect(cached.translations[0]).toBeUndefined();
    expect(cached.translations[1]).toBe('第二段正常译文。');
  });

  it('F-004: demotes positional JSON array (expectedCount > 1) to provisional without IDB commit, while caching authoritative keyed JSON', async () => {
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const positionalUrl = 'https://example.com/positional-provisional';
    const keyedUrl = 'https://example.com/keyed-authoritative';

    const fetchMock = vi
      .fn()
      // 1. Positional JSON for 2 items
      .mockResolvedValueOnce(
        makeSseResponse(['["译文一", "译文二"]'], {
          finishReason: 'stop',
          includeDone: true,
        }),
      )
      // 2. Authoritative keyed JSON for 3 items (only P3 provided -> 2/3 missing -> no recovery)
      .mockResolvedValueOnce(
        makeSseResponse(['[{"id":"P3","text":"第三段权威键值译文"}]'], {
          finishReason: 'stop',
          includeDone: true,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mockPos = createMockPort();
    attachStreamPort(mockPos.port);
    mockPos.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Positional paragraph A.', 'Positional paragraph B.'],
      pageTitle: 'Positional',
      pageUrl: positionalUrl,
    });

    await vi.waitFor(() => {
      expect(mockPos.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const donePos = mockPos.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(donePos.payload.translations).toEqual(['译文一', '译文二']);
    expect(donePos.payload.translationAcceptanceTiers).toEqual(['provisional', 'provisional']);
    expect(donePos.payload.translationQualityStatuses).toEqual([
      'potential_ambiguity',
      'potential_ambiguity',
    ]);
    expect(await getTranslationCacheCount()).toBe(0);

    const mockKeyed = createMockPort();
    attachStreamPort(mockKeyed.port);
    mockKeyed.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Keyed paragraph A.', 'Keyed paragraph B.', 'Keyed paragraph C.'],
      pageTitle: 'Keyed',
      pageUrl: keyedUrl,
    });

    await vi.waitFor(() => {
      expect(mockKeyed.posted.some((e) => e.type === 'DONE')).toBe(true);
    });
    const doneKeyed = mockKeyed.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;
    expect(doneKeyed.payload.translations).toEqual(['', '', '第三段权威键值译文']);
    expect(doneKeyed.payload.translationAcceptanceTiers).toEqual([
      'failed',
      'failed',
      'accepted',
    ]);

    const cachedKeyed = await getPageScopedCachedTranslations({
      pageUrl: keyedUrl,
      provider,
      texts: ['Keyed paragraph A.', 'Keyed paragraph B.', 'Keyed paragraph C.'],
      restrictToPageKeys: true,
    });
    expect(cachedKeyed.translations).toEqual({ 2: '第三段权威键值译文' });
  });

  it('rescues already-closed accepted P1 on mid-stream network failure ONLY when !aborted && docCurrent, and skips rescue on abort, stale doc, or late conflict', async () => {
    const encoder = new TextEncoder();
    const provider = DEFAULT_SETTINGS.primaryProvider;

    // Case A: Non-abort network drop after P1 closed -> P1 rescued and committed to IDB
    const rescueUrl = 'https://example.com/mid-rescue-ok';
    await recordActiveDocument(1, { documentId: 'doc-rescue-a', url: rescueUrl });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        let step = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (step === 0) {
              step += 1;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    choices: [{ delta: { content: '<<<P1>>>\n第一段已闭合译文。\n<<<P2>>>\n半截' } }],
                  })}\n\n`,
                ),
              );
            } else {
              controller.error(new TypeError('network connection lost'));
            }
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockRescue = createMockPort(makeContentSender(rescueUrl, 1, 'doc-rescue-a'));
    attachStreamPort(mockRescue.port);
    mockRescue.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Closed paragraph one.', 'Crashing paragraph two.'],
      pageTitle: 'Rescue OK',
      pageUrl: rescueUrl,
      expectedPageUrl: rescueUrl,
    });

    await vi.waitFor(() => {
      expect(mockRescue.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });

    const cachedRescue = await getPageScopedCachedTranslations({
      pageUrl: rescueUrl,
      provider,
      texts: ['Closed paragraph one.', 'Crashing paragraph two.'],
      restrictToPageKeys: true,
    });
    expect(cachedRescue.translations).toEqual({ 0: '第一段已闭合译文。' });

    // Case B: Port disconnect (signal.aborted) after P1 closed -> rescue MUST NOT commit
    await resetDbForTest();
    const abortUrl = 'https://example.com/mid-rescue-abort';
    await recordActiveDocument(2, { documentId: 'doc-rescue-b', url: abortUrl });
    let abortStreamController!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            abortStreamController = controller;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: '<<<P1>>>\n断开前译文。\n<<<P2>>>\n' } }],
                })}\n\n`,
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            });
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockAbort = createMockPort(makeContentSender(abortUrl, 2, 'doc-rescue-b'));
    attachStreamPort(mockAbort.port);
    mockAbort.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Closed before abort.', 'Aborted second.'],
      pageTitle: 'Rescue Abort',
      pageUrl: abortUrl,
      expectedPageUrl: abortUrl,
    });

    await vi.waitFor(() => {
      expect(
        mockAbort.posted.some((e) => e.type === 'BATCH_PROGRESS' && e.index === 0 && e.done),
      ).toBe(true);
    });
    mockAbort.emitDisconnect();
    await new Promise((r) => setTimeout(r, 30));
    expect(abortStreamController).toBeDefined();
    expect(await getTranslationCacheCount()).toBe(0);

    // Case C: Tab navigated mid-stream (stale doc) before network error -> rescue MUST NOT commit
    const staleUrl = 'https://example.com/mid-rescue-stale';
    await recordActiveDocument(3, { documentId: 'doc-rescue-c', url: staleUrl });
    let triggerNavError!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: '<<<P1>>>\n导航前译文。\n<<<P2>>>\n' } }],
                })}\n\n`,
              ),
            );
            triggerNavError = () => controller.error(new TypeError('network connection lost'));
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockStale = createMockPort(makeContentSender(staleUrl, 3, 'doc-rescue-c'));
    attachStreamPort(mockStale.port);
    mockStale.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Closed before nav.', 'Nav second.'],
      pageTitle: 'Rescue Stale',
      pageUrl: staleUrl,
      expectedPageUrl: staleUrl,
    });

    await vi.waitFor(() => {
      expect(
        mockStale.posted.some((e) => e.type === 'BATCH_PROGRESS' && e.index === 0 && e.done),
      ).toBe(true);
    });
    await markTabNavigated(3);
    triggerNavError();

    await vi.waitFor(() => {
      expect(mockStale.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(await getTranslationCacheCount()).toBe(0);

    // Case D: Late duplicate conflict on P1 before network crash -> conflicted P1 MUST NOT be rescued
    const conflictCrashUrl = 'https://example.com/mid-rescue-conflict';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        let step = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (step === 0) {
              step += 1;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    choices: [
                      {
                        delta: {
                          content: '<<<P1>>>\n第一段译文。\n<<<P2>>>\n第二段\n<<<P1>>>\n冲突重复\n',
                        },
                      },
                    ],
                  })}\n\n`,
                ),
              );
            } else {
              controller.error(new TypeError('network connection lost'));
            }
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }),
    );

    const mockConflictCrash = createMockPort();
    attachStreamPort(mockConflictCrash.port);
    mockConflictCrash.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: ['Conflicted first.', 'Second incomplete.'],
      pageTitle: 'Conflict Crash',
      pageUrl: conflictCrashUrl,
    });

    await vi.waitFor(() => {
      expect(mockConflictCrash.posted.some((e) => e.type === 'ERROR')).toBe(true);
    });
    expect(await getTranslationCacheCount()).toBe(0);
  });

  it('routes TRANSLATE_BATCH RPC through the same acceptance + bounded recovery + IDB gating contract', async () => {
    const pageUrl = 'https://example.com/rpc-recovery';
    const fetchMock = vi
      .fn()
      // 1. Primary RPC call omits P2
      .mockResolvedValueOnce(
        makeJsonChatResponse('<<<P1>>>\nRPC第一段译文。', {
          prompt_tokens: 20,
          completion_tokens: 10,
          total_tokens: 30,
        }),
      )
      // 2. Bounded recovery recovers P2
      .mockResolvedValueOnce(
        makeJsonChatResponse('<<<P1>>>\nRPC第二段恢复译文。', {
          prompt_tokens: 15,
          completion_tokens: 10,
          total_tokens: 25,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const rpcRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['RPC paragraph one.', 'RPC paragraph two.'],
        pageTitle: 'RPC Page',
        pageUrl,
      },
      defaultStudySender,
    );

    expect(rpcRes).toMatchObject({
      ok: true,
      data: {
        translations: ['RPC第一段译文。', 'RPC第二段恢复译文。'],
        acceptanceTiers: ['accepted', 'accepted'],
        qualityStatuses: ['structure_passed', 'completeness_passed'],
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: ['RPC paragraph one.', 'RPC paragraph two.'],
      restrictToPageKeys: true,
    });
    expect(cached.translations).toEqual({
      0: 'RPC第一段译文。',
      1: 'RPC第二段恢复译文。',
    });

    // RPC positional JSON array (2 sections) must NOT pollute IDB
    const posUrl = 'https://example.com/rpc-positional';
    fetchMock.mockResolvedValueOnce(makeJsonChatResponse('["位置1", "位置2"]'));
    const posRes = await handleRuntimeMessage(
      {
        type: 'TRANSLATE_BATCH',
        texts: ['Pos one.', 'Pos two.'],
        pageTitle: 'RPC Positional',
        pageUrl: posUrl,
      },
      defaultStudySender,
    );
    expect(posRes).toMatchObject({
      ok: true,
      data: {
        translations: ['', ''],
        acceptanceTiers: ['provisional', 'provisional'],
        qualityStatuses: ['potential_ambiguity', 'potential_ambiguity'],
      },
    });
    const cachedPos = await getPageScopedCachedTranslations({
      pageUrl: posUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: ['Pos one.', 'Pos two.'],
      restrictToPageKeys: true,
    });
    expect(cachedPos.translations).toEqual({});
  });

  it('executeBoundedRecoveryAttempt settles 0 spend and stops cleanly when aborted or budget-rejected', async () => {
    const controller = new AbortController();
    controller.abort();
    const abortedRes = await executeBoundedRecoveryAttempt({
      items: [{ localIndex: 0, originalIndex: 0, sourceText: 'Hello' }],
      allTexts: ['Hello'],
      knownGoodTranslations: {},
      pageUrl: 'https://example.com/aborted',
      pageTitle: 'Aborted',
      recoveryStyle: 'standard',
      isConciseFallback: false,
      recoveryProvider: DEFAULT_SETTINGS.primaryProvider,
      budgetConfig: DEFAULT_SETTINGS.budgetConfig,
      customPricing: {},
      signal: controller.signal,
      startedAtMs: Date.now(),
      ensureCurrent: async () => true,
    });
    expect(abortedRes).toEqual({
      attempted: false,
      recoveredOutcomes: {},
      abortedOrStale: true,
    });

    // Budget exceeded pre-send: returns attempted: false cleanly without throwing
    const budgetRes = await executeBoundedRecoveryAttempt({
      items: [{ localIndex: 0, originalIndex: 0, sourceText: 'Hello' }],
      allTexts: ['Hello'],
      knownGoodTranslations: {},
      pageUrl: 'https://example.com/budget-exceeded',
      pageTitle: 'Budget',
      recoveryStyle: 'standard',
      isConciseFallback: false,
      recoveryProvider: DEFAULT_SETTINGS.primaryProvider,
      budgetConfig: {
        enabled: true,
        dailyLimitTokens: 1,
        dailyLimitUsd: null,
        perPageLimitTokens: null,
        perPageLimitUsd: null,
        warnRatio: 0.8,
        hardBlockOnExceed: true,
        unpricedPolicy: 'allow_with_token_limit',
      },
      customPricing: {},
      signal: new AbortController().signal,
      startedAtMs: Date.now(),
      ensureCurrent: async () => true,
    });
    expect(budgetRes).toEqual({
      attempted: false,
      recoveredOutcomes: {},
    });
  });

  it('Scheme A: soft-degrades post-recovery non-empty heuristic mismatches to provisional (displayable, non-cached) while still hard-failing empty/untranslated-echo outputs', async () => {
    const pageUrl = 'https://example.com/scheme-a-soft-degrade';
    const src1 = 'The cluster runs smoothly across regions.';
    const src2 = 'Workers must never bypass the 90-day audit policy.';
    const src3 =
      'Modern cloud infrastructure enforces strict runtime sandboxing for untrusted workloads.';

    const fetchMock = vi
      .fn()
      // Primary stream: P1 accepted, P2 drops negation + 90-day (non-empty Chinese), P3 echoes English verbatim
      .mockResolvedValueOnce(
        makeSseResponse(
          [
            '<<<P1>>>\n集群在多个区域内平稳运行。\n',
            '<<<P2>>>\n工作节点会遵循审计策略执行。\n',
            `<<<P3>>>\n${src3}`,
          ],
          {
            finishReason: 'stop',
            includeDone: true,
            usage: { prompt_tokens: 45, completion_tokens: 30, total_tokens: 75 },
          },
        ),
      );
    // Note: 2/3 sections failed (> 50% threshold), so single-round recovery is skipped — testing terminal delivery directly
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [src1, src2, src3],
      pageTitle: 'Scheme A Soft Degrade Page',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;

    // P1: accepted; P2: soft-degraded to provisional preserving non-empty Chinese text; P3: UNTRANSLATED_ECHO stays hard failed ('')
    expect(done.payload.translations).toEqual([
      '集群在多个区域内平稳运行。',
      '工作节点会遵循审计策略执行。',
      '',
    ]);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'provisional', 'failed']);
    expect(done.payload.translationQualityStatuses).toEqual([
      'structure_passed',
      'potential_ambiguity',
      'failed',
    ]);

    // Final BATCH_PROGRESS for P2 keeps Chinese text with provisional: true (never wiped to '')
    const p2ProgressEvents = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> =>
        e.type === 'BATCH_PROGRESS' && e.index === 1 && e.done === true,
    );
    const lastP2 = p2ProgressEvents[p2ProgressEvents.length - 1];
    expect(lastP2).toMatchObject({
      text: '工作节点会遵循审计策略执行。',
      provisional: true,
      acceptanceTier: 'provisional',
      qualityStatus: 'potential_ambiguity',
    });

    // Neither P2 (soft-degraded provisional) nor P3 (hard failed) may pollute IDB cache!
    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: [src1, src2, src3],
      restrictToPageKeys: true,
    });
    expect(cached.translations).toEqual({ 0: '集群在多个区域内平稳运行。' });
  });

  it('Scheme A: executes single-round recovery for <=50% failed sections and soft-degrades post-recovery heuristic mismatches to provisional', async () => {
    const pageUrl = 'https://example.com/scheme-a-post-recovery-soft-degrade';
    const src1 = 'The cluster runs smoothly across regions.';
    const src2 = 'Workers must never bypass the 90-day audit policy.';

    const fetchMock = vi
      .fn()
      // Primary stream: P1 accepted, P2 drops negation + 90-day (non-empty Chinese) -> 1/2 (50% <= threshold)
      .mockResolvedValueOnce(
        makeSseResponse(
          [
            '<<<P1>>>\n集群在多个区域内平稳运行。\n',
            '<<<P2>>>\n工作节点会遵循审计策略执行。\n',
          ],
          {
            finishReason: 'stop',
            includeDone: true,
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          },
        ),
      )
      // Recovery call: returns non-empty Chinese that still drops negation + 90-day
      .mockResolvedValueOnce(
        makeJsonChatResponse('<<<P1>>>\n工作节点必须遵循审计策略。', {
          prompt_tokens: 22,
          completion_tokens: 12,
          total_tokens: 34,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mock = createMockPort();
    attachStreamPort(mock.port);
    mock.emitMessage({
      kind: 'TRANSLATE_BATCH',
      texts: [src1, src2],
      pageTitle: 'Scheme A Post-Recovery Soft Degrade Page',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(mock.posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const done = mock.posted.find((e) => e.type === 'DONE') as Extract<
      StreamEvent,
      { type: 'DONE' }
    >;

    expect(done.payload.translations).toEqual([
      '集群在多个区域内平稳运行。',
      '工作节点会遵循审计策略执行。',
    ]);
    expect(done.payload.translationAcceptanceTiers).toEqual(['accepted', 'provisional']);
    expect(done.payload.translationQualityStatuses).toEqual([
      'structure_passed',
      'potential_ambiguity',
    ]);

    const p2ProgressEvents = mock.posted.filter(
      (e): e is Extract<StreamEvent, { type: 'BATCH_PROGRESS' }> =>
        e.type === 'BATCH_PROGRESS' && e.index === 1 && e.done === true,
    );
    const lastP2 = p2ProgressEvents[p2ProgressEvents.length - 1];
    expect(lastP2).toMatchObject({
      text: '工作节点会遵循审计策略执行。',
      provisional: true,
      acceptanceTier: 'provisional',
      qualityStatus: 'potential_ambiguity',
    });

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: DEFAULT_SETTINGS.primaryProvider,
      texts: [src1, src2],
      restrictToPageKeys: true,
    });
    expect(cached.translations).toEqual({ 0: '集群在多个区域内平稳运行。' });
  });
});
