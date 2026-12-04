import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DNR_COMMITTED_ID_BASE,
  DNR_COMMITTED_ID_MAX,
  DNR_TEMP_ID_BASE,
  DNR_TEMP_ID_MAX,
  acquireEndpointUse,
  endpointFiltersOverlap,
  ensureDnrReady,
  extractEndpointUrlFilter,
  resetDnrStateForTest,
  syncOriginStripRules,
  withTemporaryOriginStripRule,
} from '../../src/background/dnr';
import { createLlmClient } from '../../src/llm/client';
import { resetStreamOptionsDowngradeCacheForTest } from '../../src/llm/adapters/openai-compatible';
import { LlmError } from '../../src/llm/types';
import { estimateMessagesTokens, isLocalOrLanBaseUrl } from '../../src/shared/utils/pricing';
import { DEFAULT_SETTINGS, type ProviderConfig, type Settings } from '../../src/shared/types/settings';
import {
  LLM_DIAGNOSTIC_TIMEOUT_MS,
  LLM_STREAM_TIMEOUT_MS,
  MAX_ERROR_BODY_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  MAX_STREAM_RESPONSE_BYTES,
} from '../../src/shared/validation/limits';

function createStatefulDnrMock(initialRules: chrome.declarativeNetRequest.Rule[] = []) {
  let rules: chrome.declarativeNetRequest.Rule[] = [...initialRules];

  const getDynamicRules = vi.fn(async () => rules.map((r) => ({ ...r })));
  const updateDynamicRules = vi.fn(
    async (opts: {
      removeRuleIds?: number[];
      addRules?: chrome.declarativeNetRequest.Rule[];
    }) => {
      const removeSet = new Set(opts.removeRuleIds ?? []);
      rules = rules.filter((r) => !removeSet.has(r.id));
      if (opts.addRules) {
        rules.push(...opts.addRules);
      }
    },
  );

  return {
    getDynamicRules,
    updateDynamicRules,
    getRules: () => rules,
  };
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'test-provider',
    name: 'Test Provider',
    type: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-key',
    model: 'gpt-4o-mini',
    stripOriginHeader: false,
    ...overrides,
  };
}

function makeStreamingBytesResponse(
  chunkSize: number,
  chunkCount: number,
  contentType = 'text/event-stream',
  status = 200,
): { response: Response; cancelled: () => boolean } {
  let produced = 0;
  let wasCancelled = false;
  const chunk = new Uint8Array(chunkSize).fill(65); // 'A'

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced < chunkCount) {
        produced += 1;
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
    cancel() {
      wasCancelled = true;
    },
  });

  return {
    response: new Response(stream, {
      status,
      headers: { 'Content-Type': contentType },
    }),
    cancelled: () => wasCancelled,
  };
}

describe('Hardened DNR partitioning, initiator scoping, and conflict gate', () => {
  beforeEach(() => {
    resetDnrStateForTest();
  });

  afterEach(() => {
    resetDnrStateForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('anchors urlFilter, lowercases only scheme/host, preserves pathname case, and rejects unsafe URLs', () => {
    expect(extractEndpointUrlFilter('HTTPS://API.Example.COM/CustomPath/v1/')).toBe(
      '|https://api.example.com/CustomPath/v1/*',
    );
    expect(extractEndpointUrlFilter('HTTP://127.0.0.1:3425/V1/Custom')).toBe(
      '|http://127.0.0.1:3425/V1/Custom/*',
    );
    expect(extractEndpointUrlFilter('http://127.0.0.1:3425/')).toBe('|http://127.0.0.1:3425/*');
    expect(
      extractEndpointUrlFilter('https://API.Example.com/CustomPath/v1', '/chat/completions'),
    ).toBe('|https://api.example.com/CustomPath/v1/chat/completions/*');

    // SSRF / cleartext public HTTP / query strings / DNR metacharacters must be rejected
    expect(extractEndpointUrlFilter('http://169.254.169.254/latest/meta-data')).toBeNull();
    expect(extractEndpointUrlFilter('http://api.openai.com/v1')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.openai.com/v1?key=secret')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.example.com/v1/*/chat')).toBeNull();
    expect(extractEndpointUrlFilter('http://127.0.0.1:8080/v1^/chat')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.example.com/v1|foo')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.example.com/v1', '/chat/*')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.example.com/v1', '/chat|foo')).toBeNull();
    expect(extractEndpointUrlFilter('https://api.example.com/v1', '/chat^foo')).toBeNull();
  });

  it('scopes every DNR rule to initiatorDomains: [chrome.runtime.id] and refuses un-scoped rules when runtime.id is absent', async () => {
    const dnrMock = createStatefulDnrMock();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-abc-123' },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      primaryProvider: makeProvider({
        baseUrl: 'https://API.Example.com/CustomPath/v1',
        stripOriginHeader: true,
      }),
      fastTranslationProvider: null,
    };

    await syncOriginStripRules(settings);
    expect(dnrMock.getRules()).toHaveLength(1);
    expect(dnrMock.getRules()[0]).toMatchObject({
      id: DNR_COMMITTED_ID_BASE,
      condition: {
        urlFilter: '|https://api.example.com/CustomPath/v1/*',
        initiatorDomains: ['ext-abc-123'],
        isUrlFilterCaseSensitive: true,
      },
    });

    // Without chrome.runtime.id, must NOT add un-scoped rules (and still clears stale managed rules)
    vi.stubGlobal('chrome', {
      runtime: {},
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });
    await syncOriginStripRules(settings);
    expect(dnrMock.getRules()).toEqual([]);
  });

  it('sweeps stale temporary rules (1004-1007) on startup while preserving unrelated rules, and skips ungranted origins', async () => {
    const unrelatedRule = {
      id: 42,
      priority: 1,
      action: { type: 'block' },
      condition: { urlFilter: 'unrelated' },
    } as unknown as chrome.declarativeNetRequest.Rule;
    const staleTempRule = {
      id: DNR_TEMP_ID_BASE,
      priority: 1,
      action: { type: 'modifyHeaders' },
      condition: { urlFilter: '|http://127.0.0.1:9999/v1/*' },
    } as unknown as chrome.declarativeNetRequest.Rule;
    const staleTempRule2 = {
      id: DNR_TEMP_ID_MAX - 1,
      priority: 1,
      action: { type: 'modifyHeaders' },
      condition: { urlFilter: '|http://127.0.0.1:8888/v1/*' },
    } as unknown as chrome.declarativeNetRequest.Rule;

    const dnrMock = createStatefulDnrMock([unrelatedRule, staleTempRule, staleTempRule2]);
    const permissionsContains = vi.fn(async ({ origins }: { origins: string[] }) =>
      origins.includes('http://127.0.0.1:3425/*'),
    );

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-startup-1' },
      permissions: { contains: permissionsContains },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    const loadCommitted = vi.fn(async () => ({
      primaryProvider: makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v1',
        stripOriginHeader: true,
      }),
      fastTranslationProvider: makeProvider({
        baseUrl: 'https://ungranted.example.com/v1',
        stripOriginHeader: true,
      }),
    }));

    // Coalesce concurrent startup barrier calls
    await Promise.all([ensureDnrReady(loadCommitted), ensureDnrReady(loadCommitted)]);
    expect(loadCommitted).toHaveBeenCalledTimes(1);

    // Both stale temp rules swept, unrelated rule 42 kept, only granted origin installed
    const remaining = dnrMock.getRules();
    expect(remaining.map((r) => r.id)).toEqual([42, DNR_COMMITTED_ID_BASE]);
    expect(remaining[1].condition.urlFilter).toBe('|http://127.0.0.1:3425/v1/*');
    expect(remaining[1].condition.initiatorDomains).toEqual(['ext-startup-1']);
    expect(permissionsContains).toHaveBeenCalledWith({ origins: ['http://127.0.0.1:3425/*'] });
    expect(permissionsContains).toHaveBeenCalledWith({
      origins: ['https://ungranted.example.com/*'],
    });
  });

  it('isolates temporary rules in 1004-1007 without touching committed 1000-1003 and keeps strip-enabled diagnostic rules alive across concurrent syncOriginStripRules', async () => {
    const dnrMock = createStatefulDnrMock();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-iso-1' },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    await syncOriginStripRules({
      primaryProvider: makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v1',
        stripOriginHeader: true,
      }),
      fastTranslationProvider: null,
    });
    dnrMock.updateDynamicRules.mockClear();

    // 1) Even when committed rule 1000 already covers the endpoint (true === true),
    //    diagnostic installs its own dedicated temp rule in 1004-1007 without touching 1000-1003,
    //    and survives concurrent syncOriginStripRules removing committed rule 1000 mid-diagnostic (B1-F-003).
    let rulesBeforeSync: chrome.declarativeNetRequest.Rule[] = [];
    let rulesAfterSyncMidDiag: chrome.declarativeNetRequest.Rule[] = [];
    const matchedRes = await withTemporaryOriginStripRule(
      { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: true },
      async () => {
        rulesBeforeSync = dnrMock.getRules().map((r) => ({ ...r }));
        await syncOriginStripRules({
          primaryProvider: makeProvider({
            baseUrl: 'http://127.0.0.1:3425/v1',
            stripOriginHeader: false,
          }),
          fastTranslationProvider: null,
        });
        rulesAfterSyncMidDiag = dnrMock.getRules().map((r) => ({ ...r }));
        return 'matched';
      },
    );
    expect(matchedRes).toBe('matched');
    expect(rulesBeforeSync.map((r) => r.id)).toEqual([DNR_COMMITTED_ID_BASE, DNR_TEMP_ID_BASE]);
    expect(rulesBeforeSync[1].condition).toMatchObject({
      urlFilter: '|http://127.0.0.1:3425/v1/*',
      initiatorDomains: ['ext-iso-1'],
    });
    // Committed rule 1000 was removed by syncOriginStripRules, while dedicated temp rule 1004 remained active
    expect(rulesAfterSyncMidDiag.map((r) => r.id)).toEqual([DNR_TEMP_ID_BASE]);
    expect(rulesAfterSyncMidDiag[0].condition).toMatchObject({
      urlFilter: '|http://127.0.0.1:3425/v1/*',
      initiatorDomains: ['ext-iso-1'],
    });
    // Temp rule cleaned up in finally
    expect(dnrMock.getRules()).toEqual([]);

    // Restore committed rule 1000 for remaining isolation checks
    await syncOriginStripRules({
      primaryProvider: makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v1',
        stripOriginHeader: true,
      }),
      fastTranslationProvider: null,
    });
    dnrMock.updateDynamicRules.mockClear();

    // 2) Matching uncommitted state (false === false) -> zero DNR writes
    await withTemporaryOriginStripRule(
      { baseUrl: 'http://127.0.0.1:9999/v1', stripOriginHeader: false },
      async () => 'uncommitted-false',
    );
    expect(dnrMock.updateDynamicRules).not.toHaveBeenCalled();

    // 3) Unsaved endpoint with stripOriginHeader: true -> adds isolated temp rule in 1004-1007, never touches 1000-1003
    let rulesDuringFn: chrome.declarativeNetRequest.Rule[] = [];
    await expect(
      withTemporaryOriginStripRule(
        { baseUrl: 'http://127.0.0.1:9999/CustomApi', stripOriginHeader: true },
        async () => {
          rulesDuringFn = dnrMock.getRules().map((r) => ({ ...r }));
          throw new Error('simulated failure');
        },
      ),
    ).rejects.toThrow('simulated failure');

    expect(rulesDuringFn).toHaveLength(2);
    expect(rulesDuringFn[0].id).toBe(DNR_COMMITTED_ID_BASE);
    expect(rulesDuringFn[1].id).toBeGreaterThanOrEqual(DNR_TEMP_ID_BASE);
    expect(rulesDuringFn[1].id).toBeLessThan(DNR_TEMP_ID_MAX);
    expect(rulesDuringFn[1].condition).toMatchObject({
      urlFilter: '|http://127.0.0.1:9999/CustomApi/*',
      initiatorDomains: ['ext-iso-1'],
    });

    // Add call must NOT remove committed IDs
    const addCall = dnrMock.updateDynamicRules.mock.calls[0][0];
    expect(addCall.removeRuleIds).toEqual([]);
    expect(addCall.addRules?.[0]?.id).toBe(DNR_TEMP_ID_BASE);

    // Finally cleaned up only the temp rule, committed rule still intact
    expect(dnrMock.getRules().map((r) => r.id)).toEqual([DNR_COMMITTED_ID_BASE]);
  });

  it('drains active same-endpoint inference before conflicting DNR toggle and throws DNR_CONFLICT_BUSY on timeout', async () => {
    const dnrMock = createStatefulDnrMock();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-conflict-1' },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    await syncOriginStripRules({
      primaryProvider: makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v1',
        stripOriginHeader: true,
      }),
      fastTranslationProvider: null,
    });
    dnrMock.updateDynamicRules.mockClear();

    // Case 1: Active inference never finishes before drainTimeoutMs -> DNR_CONFLICT_BUSY, zero mutations
    const releaseBusy = await acquireEndpointUse('http://127.0.0.1:3425/v1', true);
    let busyError: unknown;
    try {
      await withTemporaryOriginStripRule(
        { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: false },
        async () => 'should-not-run',
        { drainTimeoutMs: 30 },
      );
    } catch (err) {
      busyError = err;
    } finally {
      releaseBusy();
    }

    expect(busyError).toBeInstanceOf(Error);
    expect((busyError as Error & { code?: string }).code).toBe('DNR_CONFLICT_BUSY');
    expect(dnrMock.updateDynamicRules).not.toHaveBeenCalled();
    expect(dnrMock.getRules().map((r) => r.id)).toEqual([DNR_COMMITTED_ID_BASE]);

    // Case 2: Active inference releases within drainTimeoutMs -> temporarily removes committed rule, runs fn, restores it
    const releaseSoon = await acquireEndpointUse('http://127.0.0.1:3425/v1', true);
    setTimeout(() => releaseSoon(), 25);

    let rulesDuringConflictFn: chrome.declarativeNetRequest.Rule[] = [];
    const result = await withTemporaryOriginStripRule(
      { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: false },
      async () => {
        rulesDuringConflictFn = dnrMock.getRules().map((r) => ({ ...r }));
        return 'drained-ok';
      },
      { drainTimeoutMs: 500 },
    );

    expect(result).toBe('drained-ok');
    expect(rulesDuringConflictFn).toEqual([]);
    // Committed rule restored after diagnostic completes
    expect(dnrMock.getRules()).toHaveLength(1);
    expect(dnrMock.getRules()[0].id).toBe(DNR_COMMITTED_ID_BASE);
    expect(dnrMock.getRules()[0].condition.urlFilter).toBe('|http://127.0.0.1:3425/v1/*');
    expect(DNR_COMMITTED_ID_BASE).toBe(1000);
    expect(DNR_COMMITTED_ID_MAX).toBe(1004);
  });

  it('tracks active createLlmClient inference via acquireEndpointUse so conflicting diagnostics wait until stream completes', async () => {
    const dnrMock = createStatefulDnrMock();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-client-dnr-1' },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    const committedProvider = makeProvider({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: '',
      stripOriginHeader: true,
    });
    await syncOriginStripRules({
      primaryProvider: committedProvider,
      fastTranslationProvider: null,
    });

    let resolveFetch: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const inFlight = createLlmClient(committedProvider).streamChatWithUsage([
      { role: 'user', content: 'hello' },
    ]);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // While inference is in-flight, conflicting diagnostic times out with DNR_CONFLICT_BUSY
    await expect(
      withTemporaryOriginStripRule(
        { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: false },
        async () => 'never',
        { drainTimeoutMs: 25 },
      ),
    ).rejects.toMatchObject({ code: 'DNR_CONFLICT_BUSY' });

    // Once inference finishes, endpoint use is released and conflicting diagnostic succeeds cleanly
    resolveFetch!(
      new Response('data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    expect((await inFlight).text).toBe('done');

    const diagnosticResult = await withTemporaryOriginStripRule(
      { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: false },
      async () => 'after-drain',
      { drainTimeoutMs: 200 },
    );
    expect(diagnosticResult).toBe('after-drain');
    expect(dnrMock.getRules().map((r) => r.id)).toEqual([DNR_COMMITTED_ID_BASE]);
  });

  it('rejects inference starting during an active conflicting diagnostic (including overlapping path prefixes) with DNR_CONFLICT_BUSY before fetching (B1-F-003)', async () => {
    expect(
      endpointFiltersOverlap('|http://127.0.0.1:3425/v1/*', '|http://127.0.0.1:3425/v1/chat/*'),
    ).toBe(true);
    expect(
      endpointFiltersOverlap('|http://127.0.0.1:3425/*', '|http://127.0.0.1:3425/v1/*'),
    ).toBe(true);
    expect(
      endpointFiltersOverlap('|http://127.0.0.1:3425/v1/*', '|http://127.0.0.1:3425/v10/*'),
    ).toBe(false);
    expect(
      endpointFiltersOverlap('|http://127.0.0.1:3425/v1/*', '|http://127.0.0.1:3425/V1/*'),
    ).toBe(false);
    expect(
      endpointFiltersOverlap('|http://127.0.0.1:3425/v1/*', '|http://127.0.0.1:8080/v1/*'),
    ).toBe(false);

    const dnrMock = createStatefulDnrMock();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-bidir-dnr-1' },
      declarativeNetRequest: {
        getDynamicRules: dnrMock.getDynamicRules,
        updateDynamicRules: dnrMock.updateDynamicRules,
      },
    });

    const committedProvider = makeProvider({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: '',
      stripOriginHeader: true,
    });
    await syncOriginStripRules({
      primaryProvider: committedProvider,
      fastTranslationProvider: null,
    });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    let releaseDiag!: () => void;
    const diagWait = new Promise<void>((resolve) => {
      releaseDiag = resolve;
    });
    let diagEntered!: () => void;
    const diagStarted = new Promise<void>((resolve) => {
      diagEntered = resolve;
    });

    const diagPromise = withTemporaryOriginStripRule(
      { baseUrl: 'http://127.0.0.1:3425/v1', stripOriginHeader: false },
      async () => {
        diagEntered();
        await diagWait;
        return 'diag-done';
      },
    );
    await diagStarted;

    // 1. Overlapping path prefix (/v1/chat) with conflicting stripOriginHeader: true MUST throw DNR_CONFLICT_BUSY BEFORE fetch
    await expect(
      createLlmClient(
        makeProvider({
          baseUrl: 'http://127.0.0.1:3425/v1/chat',
          apiKey: '',
          stripOriginHeader: true,
        }),
      ).streamChatWithUsage([{ role: 'user', content: 'hi' }]),
    ).rejects.toMatchObject({ code: 'DNR_CONFLICT_BUSY' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Concurrent syncOriginStripRules MUST NOT prematurely restore the suppressed committed rule while diagnostic is active
    await syncOriginStripRules({
      primaryProvider: committedProvider,
      fastTranslationProvider: null,
    });
    expect(
      dnrMock.getRules().filter((r) => r.id >= DNR_COMMITTED_ID_BASE && r.id < DNR_COMMITTED_ID_MAX),
    ).toEqual([]);

    // 3. Non-overlapping sibling (/v10) is NOT blocked
    fetchMock.mockResolvedValueOnce(
      new Response('data: {"choices":[{"delta":{"content":"ok-v10"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const v10Res = await createLlmClient(
      makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v10',
        apiKey: '',
        stripOriginHeader: true,
      }),
    ).streamChatWithUsage([{ role: 'user', content: 'hi' }]);
    expect(v10Res.text).toBe('ok-v10');

    // Finish diagnostic -> committed rule is restored and inference on /v1/chat succeeds
    releaseDiag();
    expect(await diagPromise).toBe('diag-done');
    expect(dnrMock.getRules().map((r) => r.id)).toEqual([DNR_COMMITTED_ID_BASE]);

    fetchMock.mockResolvedValueOnce(
      new Response('data: {"choices":[{"delta":{"content":"ok-v1-chat"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const afterDiagRes = await createLlmClient(
      makeProvider({
        baseUrl: 'http://127.0.0.1:3425/v1/chat',
        apiKey: '',
        stripOriginHeader: true,
      }),
    ).streamChatWithUsage([{ role: 'user', content: 'hi' }]);
    expect(afterDiagRes.text).toBe('ok-v1-chat');
  });
});

describe('LLM client & adapters URL validation, redirect rejection, permission checks, timeouts, and byte caps', () => {
  beforeEach(() => {
    resetDnrStateForTest();
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetDnrStateForTest();
    resetStreamOptionsDowngradeCacheForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects metadata IPs, cleartext public HTTP, and ?query SSRF in both streamChatWithUsage and listModels', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const badUrls = [
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]/v1',
      'http://api.openai.com/v1',
      'https://api.openai.com/v1?redirect=evil',
      'https://user:pass@api.openai.com/v1',
      'https://api.openai.com/v1/../admin',
    ];

    for (const baseUrl of badUrls) {
      const client = createLlmClient(makeProvider({ baseUrl }));
      await expect(
        client.streamChatWithUsage([{ role: 'user', content: 'hi' }]),
      ).rejects.toMatchObject({ code: 'INVALID_URL' });
      await expect(client.listModels()).rejects.toMatchObject({ code: 'INVALID_URL' });
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('enforces redirect: "error" across OpenAI-compatible (chat, 400 retry, listModels), Anthropic, and Gemini, and passes Gemini key strictly via x-goog-api-key header', async () => {
    const fetchMock = vi
      .fn()
      // 1) OpenAI-compatible initial 400 -> retry 200
      .mockResolvedValueOnce(new Response('unsupported stream_options', { status: 400 }))
      .mockResolvedValueOnce(
        new Response('data: {"choices":[{"delta":{"content":"OpenAI OK"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      )
      // 2) OpenAI-compatible listModels
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // 3) Anthropic streamChat
      .mockResolvedValueOnce(
        new Response(
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude OK"}}\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      // 4) Gemini streamChat
      .mockResolvedValueOnce(
        new Response(
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini OK"}]}}]}\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const openAiClient = createLlmClient(
      makeProvider({ type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }),
    );
    const openAiRes = await openAiClient.streamChatWithUsage([{ role: 'user', content: 'hi' }]);
    expect(openAiRes.text).toBe('OpenAI OK');

    const models = await openAiClient.listModels();
    expect(models).toEqual([{ id: 'gpt-4o-mini' }]);

    const anthropicClient = createLlmClient(
      makeProvider({
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-123',
        model: 'claude-3-5-sonnet-latest',
      }),
    );
    const anthropicRes = await anthropicClient.streamChatWithUsage([
      { role: 'user', content: 'hi' },
    ]);
    expect(anthropicRes.text).toBe('Claude OK');

    const geminiClient = createLlmClient(
      makeProvider({
        type: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-secret-gemini-key',
        model: 'gemini-2.5-flash',
      }),
    );
    const geminiRes = await geminiClient.streamChatWithUsage([{ role: 'user', content: 'hi' }]);
    expect(geminiRes.text).toBe('Gemini OK');

    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const call of fetchMock.mock.calls) {
      expect(call[1].redirect).toBe('error');
    }

    const [geminiUrl, geminiInit] = fetchMock.mock.calls[4];
    expect(geminiUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(geminiUrl).not.toContain('key=');
    expect(geminiUrl).not.toContain('AIza-secret-gemini-key');
    expect((geminiInit.headers as Record<string, string>)['x-goog-api-key']).toBe(
      'AIza-secret-gemini-key',
    );
  });

  it('throws PERMISSION_DENIED before fetch when chrome.permissions.contains returns false', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const containsMock = vi.fn().mockResolvedValue(false);
    vi.stubGlobal('chrome', {
      permissions: { contains: containsMock },
    });

    const client = createLlmClient(makeProvider({ baseUrl: 'https://api.openai.com/v1' }));

    await expect(
      client.streamChatWithUsage([{ role: 'user', content: 'hi' }]),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(client.listModels()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    expect(containsMock).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('enforces Phase 1 stream timeout (90s) and diagnostic timeout (20s) with LlmError TIMEOUT', async () => {
    vi.useFakeTimers();

    const makeAbortableFetch = () =>
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
          });
        });
      });

    // 1) Stream timeout at LLM_STREAM_TIMEOUT_MS (90_000)
    vi.stubGlobal('fetch', makeAbortableFetch());
    const client = createLlmClient(makeProvider({ baseUrl: 'https://api.openai.com/v1' }));
    const streamPromise = client.streamChatWithUsage([{ role: 'user', content: 'hi' }]);
    const streamExpectation = expect(streamPromise).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(LLM_STREAM_TIMEOUT_MS + 10);
    await streamExpectation;

    // 2) Diagnostic listModels timeout at LLM_DIAGNOSTIC_TIMEOUT_MS (20_000)
    vi.stubGlobal('fetch', makeAbortableFetch());
    const listPromise = client.listModels();
    const listExpectation = expect(listPromise).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(LLM_DIAGNOSTIC_TIMEOUT_MS + 10);
    await listExpectation;

    // 3) Diagnostic testConnection timeout at LLM_DIAGNOSTIC_TIMEOUT_MS (20_000)
    vi.stubGlobal('fetch', makeAbortableFetch());
    const testPromise = client.testConnection();
    const testExpectation = expect(testPromise).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(LLM_DIAGNOSTIC_TIMEOUT_MS + 10);
    await testExpectation;
  });

  it('enforces MAX_STREAM_RESPONSE_BYTES and MAX_JSON_RESPONSE_BYTES with RESPONSE_TOO_LARGE and safely truncates huge error bodies', async () => {
    // 1) Oversized SSE stream (> 2 MiB) cancels reader and throws RESPONSE_TOO_LARGE across all 3 adapters
    const chunkSize = 256 * 1024;
    const overflowingChunks = Math.ceil(MAX_STREAM_RESPONSE_BYTES / chunkSize) + 2;

    const providers: ProviderConfig[] = [
      makeProvider({ type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }),
      makeProvider({ type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }),
      makeProvider({
        type: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    ];

    for (const provider of providers) {
      const { response, cancelled } = makeStreamingBytesResponse(chunkSize, overflowingChunks);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      const messages = [{ role: 'user' as const, content: 'hi' }];
      const expPrompt = estimateMessagesTokens(messages);
      let caught: unknown;
      try {
        await createLlmClient(provider).streamChatWithUsage(messages);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LlmError);
      expect((caught as LlmError).code).toBe('RESPONSE_TOO_LARGE');
      expect((caught as LlmError).unknownOutcome).toBe(true);
      expect((caught as LlmError).partialUsage).toEqual({
        promptTokens: expPrompt,
        completionTokens: 0,
        totalTokens: expPrompt,
        source: 'estimated',
        unknownOutcome: true,
      });
      expect(cancelled()).toBe(true);
    }

    // 2) Oversized JSON response (> 512 KiB) in listModels throws RESPONSE_TOO_LARGE and cancels reader
    const jsonChunks = Math.ceil(MAX_JSON_RESPONSE_BYTES / (64 * 1024)) + 2;
    const { response: hugeJsonRes, cancelled: jsonCancelled } = makeStreamingBytesResponse(
      64 * 1024,
      jsonChunks,
      'application/json',
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(hugeJsonRes));
    await expect(
      createLlmClient(makeProvider({ baseUrl: 'https://api.openai.com/v1' })).listModels(),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    expect(jsonCancelled()).toBe(true);

    // 3) Oversized HTTP 500 error body (> 32 KiB) truncates safely and cancels reader instead of OOMing
    const errChunks = Math.ceil(MAX_ERROR_BODY_BYTES / (8 * 1024)) + 4;
    const { response: hugeErrRes, cancelled: errCancelled } = makeStreamingBytesResponse(
      8 * 1024,
      errChunks,
      'text/plain',
      500,
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(hugeErrRes));
    await expect(
      createLlmClient(makeProvider({ baseUrl: 'https://api.openai.com/v1' })).streamChatWithUsage([
        { role: 'user', content: 'hi' },
      ]),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 500 });
    expect(errCancelled()).toBe(true);
  });

  it('rejects wildcard hostnames before any permission check, DNR rule installation, or fetch (Batch 1 F-003)', async () => {
    const permissionsContains = vi.fn().mockResolvedValue(true);
    const updateDynamicRules = vi.fn().mockResolvedValue(undefined);
    const getDynamicRules = vi.fn().mockResolvedValue([]);
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-test-id' },
      permissions: { contains: permissionsContains },
      declarativeNetRequest: {
        getDynamicRules,
        updateDynamicRules,
        RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
        HeaderOperation: { REMOVE: 'remove' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const wildcardUrl = 'https://*.example.com/v1';
    expect(extractEndpointUrlFilter(wildcardUrl)).toBeNull();

    await expect(
      createLlmClient(
        makeProvider({ baseUrl: wildcardUrl, stripOriginHeader: true }),
      ).testConnection(),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });

    const ranInsideTemp = vi.fn().mockResolvedValue('ok');
    await withTemporaryOriginStripRule(
      makeProvider({ baseUrl: wildcardUrl, stripOriginHeader: true }),
      ranInsideTemp,
    );
    expect(ranInsideTemp).toHaveBeenCalledTimes(1);
    expect(permissionsContains).not.toHaveBeenCalled();
    expect(updateDynamicRules).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies *.localhost, *.local, and IPv6 ULA fc00::/7 as local-free while rejecting cloud metadata fd00:ec2::254 and 169.254.169.254', () => {
    expect(isLocalOrLanBaseUrl('http://ollama.localhost:11434/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://dev.local:8080/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://[fc00::1]:8080/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://[fd12:3456:789a::1]:8080/v1')).toBe(true);
    expect(isLocalOrLanBaseUrl('http://[::1]:3425/v1')).toBe(true);

    expect(isLocalOrLanBaseUrl('http://[fd00:ec2::254]/latest/meta-data')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://[fe80::1]/v1')).toBe(false);
    expect(isLocalOrLanBaseUrl('http://[::ffff:127.0.0.1]/v1')).toBe(false);
  });
});
