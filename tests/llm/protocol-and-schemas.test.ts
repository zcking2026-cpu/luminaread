import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anthropicAdapter } from '../../src/llm/adapters/anthropic';
import { geminiAdapter } from '../../src/llm/adapters/gemini';
import {
  openAiCompatibleAdapter,
  resetStreamOptionsDowngradeCacheForTest,
} from '../../src/llm/adapters/openai-compatible';
import { createLlmClient } from '../../src/llm/client';
import { LlmError, type LlmStreamEvent } from '../../src/llm/types';
import type { ProviderConfig } from '../../src/shared/types/settings';
import {
  createSectionedTranslationParser,
  finalizeSectionedTranslationStream,
  stripQuickTranslateWrappers,
} from '../../src/shared/utils/stream-parser';
import {
  validatePositionalBatchTranslations,
  validateSentenceAnalysisOutput,
  validateSentencePuzzleOutput,
  validateWordAnalysisOutput,
} from '../../src/shared/validation/llm-output-schemas';
import { attachStreamPort } from '../../src/background/stream-handler';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDbForTest } from '../../src/storage/db';
import { saveSettings } from '../../src/storage/settings-store';
import { getPageScopedCachedTranslations } from '../../src/storage/page-state-repo';
import type { StreamEvent, StreamRequest } from '../../src/shared/types/messages';

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const openAiBase: ProviderConfig = {
  id: 'openai',
  name: 'OpenAI',
  type: 'openai-compatible',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test-123',
  model: 'gpt-4o-mini',
  stripOriginHeader: false,
};

const anthropicBase: ProviderConfig = {
  id: 'anthropic',
  name: 'Claude',
  type: 'anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  apiKey: 'sk-ant-test',
  model: 'claude-sonnet-4-20250514',
  stripOriginHeader: false,
};

const geminiBase: ProviderConfig = {
  id: 'gemini',
  name: 'Gemini',
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiKey: 'gem-key',
  model: 'models/gemini-2.5-flash',
  stripOriginHeader: false,
};

describe('Phase 3 protocol compatibility across OpenAI, Anthropic, and Gemini', () => {
  beforeEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
  });

  afterEach(() => {
    resetStreamOptionsDowngradeCacheForTest();
    vi.restoreAllMocks();
  });

  it('OpenAI-compatible gates temperature for reasoning models, strips streaming <think>, parses array content, detects HTTP 200 { error }, and scopes stream_options downgrade by (normBase, model)', async () => {
    // 1) Reasoning model o1-mini omits temperature and converts system -> user
    const fetchReasoning = vi.fn().mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"step 1 ","content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>secret thought</thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>Visible "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":[{"type":"text","text":"Answer"}]},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":40,"total_tokens":140,"prompt_tokens_details":{"cached_tokens":60},"completion_tokens_details":{"reasoning_tokens":15}}}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchReasoning);

    const events: LlmStreamEvent[] = [];
    const client = createLlmClient({ ...openAiBase, model: 'o1-mini' });
    expect(client.capabilities.supportsTemperature).toBe(false);
    expect(client.capabilities.supportsSystemRole).toBe(false);

    const res = await client.stream(
      [
        { role: 'system', content: 'System rule' },
        { role: 'user', content: 'Hello' },
      ],
      { temperature: 0.7, onEvent: (ev) => events.push(ev) },
    );

    expect(res.text).toBe('Visible Answer');
    expect(res.thinking).toContain('step 1 ');
    expect(res.thinking).toContain('secret thought');
    expect(res.finishReason).toBe('stop');
    expect(res.usage).toEqual({
      promptTokens: 100,
      completionTokens: 40,
      totalTokens: 140,
      source: 'api',
    });
    expect(res.usageBreakdown).toEqual({
      cachedInputTokens: 60,
      reasoningTokens: 15,
    });
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.some((e) => e.type === 'thinking_delta')).toBe(true);
    expect(events.filter((e) => e.type === 'done')).toEqual([{ type: 'done', reason: 'stop' }]);

    const sentBody = JSON.parse(String(fetchReasoning.mock.calls[0][1].body));
    expect(sentBody.temperature).toBeUndefined();
    expect(sentBody.messages[0].role).toBe('user');

    // 2) (normBase, model) scoped downgrade & unrelated 400 short-circuit
    const fetchScope = vi
      .fn()
      // Model A: stream_options unsupported -> retry succeeds -> cached for model-a only
      .mockResolvedValueOnce(new Response('unknown parameter: stream_options', { status: 400 }))
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"A"}}]}\n\n', 'data: [DONE]\n\n']),
      )
      // Model B on SAME baseUrl still sends stream_options
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"B"}}]}\n\n', 'data: [DONE]\n\n']),
      )
      // Model C unrelated 400 (context_length_exceeded) must NOT resend
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } }), {
          status: 400,
        }),
      );
    vi.stubGlobal('fetch', fetchScope);

    await openAiCompatibleAdapter.streamChat({ ...openAiBase, model: 'model-a' }, [{ role: 'user', content: 'x' }], {});
    await openAiCompatibleAdapter.streamChat({ ...openAiBase, model: 'model-b' }, [{ role: 'user', content: 'x' }], {});
    expect(JSON.parse(String(fetchScope.mock.calls[2][1].body)).stream_options).toEqual({
      include_usage: true,
    });

    await expect(
      openAiCompatibleAdapter.streamChat({ ...openAiBase, model: 'model-c' }, [{ role: 'user', content: 'x' }], {}),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchScope).toHaveBeenCalledTimes(4);

    // 3) HTTP 200 { error } in JSON and true non-streaming chat()
    const fetch200Err = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { type: 'rate_limit_error', message: 'Quota hit inside 200' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetch200Err);

    await expect(
      createLlmClient(openAiBase).complete([{ role: 'user', content: 'hi' }], { maxRetries: 0 }),
    ).rejects.toMatchObject({ code: 'RATE_LIMIT' });

    const nonStream = await createLlmClient(openAiBase).complete([{ role: 'user', content: 'hi' }]);
    expect(nonStream.text).toBe('OK');
    expect(nonStream.finishReason).toBe('stop');
    expect(JSON.parse(String(fetch200Err.mock.calls[1][1].body)).stream).toBe(false);
  });

  it('Anthropic sends capability max_tokens, direct-browser header, normalizes role alternation, isolates thinking_delta, supports chat() and listModels()', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":40,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden chain"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Final text"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":12}}\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [
              { type: 'thinking', thinking: 'brief check' },
              { type: 'text', text: 'Non-stream reply' },
            ],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' },
              { id: 'claude-3-5-haiku-20241022', display_name: 'Claude 3.5 Haiku' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = createLlmClient(anthropicBase);
    const streamRes = await client.stream([
      { role: 'system', content: 'Sys' },
      { role: 'assistant', content: 'Leading assistant' },
      { role: 'user', content: 'First' },
      { role: 'user', content: 'Second' },
    ]);

    expect(streamRes.text).toBe('Final text');
    expect(streamRes.thinking).toBe('hidden chain');
    expect(streamRes.finishReason).toBe('length');
    expect(streamRes.usageBreakdown).toEqual({
      cachedInputTokens: 100,
      cacheCreationInputTokens: 20,
    });

    const [, init] = fetchMock.mock.calls[0];
    expect((init.headers as Record<string, string>)['anthropic-dangerous-direct-browser-access']).toBe('true');
    const body = JSON.parse(String(init.body));
    expect(body.max_tokens).toBe(8192);
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(body.messages[2].content).toBe('First\n\nSecond');

    const chatRes = await client.complete([{ role: 'user', content: 'Ping' }]);
    expect(chatRes.text).toBe('Non-stream reply');
    expect(chatRes.thinking).toBe('brief check');
    expect(chatRes.finishReason).toBe('stop');

    const models = await anthropicAdapter.listModels!(anthropicBase);
    expect(models).toEqual([
      { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' },
      { id: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' },
    ]);
  });

  it('Gemini normalizes models/ prefix, filters part.thought, captures cachedContentTokenCount, rejects SAFETY blocks, and supports chat() and listModels()', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Internal reasoning","thought":true},{"text":"Clean answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"cachedContentTokenCount":80,"candidatesTokenCount":15,"thoughtsTokenCount":25,"totalTokenCount":160}}\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Embedding',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = createLlmClient(geminiBase);
    const res = await client.stream([{ role: 'user', content: 'Explain' }]);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(res.text).toBe('Clean answer');
    expect(res.thinking).toBe('Internal reasoning');
    expect(res.finishReason).toBe('stop');
    expect(res.usage).toEqual({
      promptTokens: 120,
      completionTokens: 40,
      totalTokens: 160,
      source: 'api',
    });
    expect(res.usageBreakdown).toEqual({
      cachedInputTokens: 80,
      reasoningTokens: 25,
    });

    await expect(client.stream([{ role: 'user', content: 'Blocked' }])).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });

    const models = await geminiAdapter.listModels!(geminiBase);
    expect(models).toEqual([{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }]);
  });

  it('enforces paid-safe retry boundary end-to-end: retries 429 with Retry-After: 0, never auto-retries 502/504 paid POST (unknownOutcome: true), and retries idempotent listModels', async () => {
    const fetchMock = vi
      .fn()
      // 1) 429 with Retry-After: 0 -> succeeds on retry
      .mockResolvedValueOnce(
        new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // 2) 504 on paid POST -> NO auto-retry, throws LlmError with partialUsage.unknownOutcome: true
      .mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }))
      // 3) 502 on idempotent GET listModels -> DOES auto-retry and succeeds
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = createLlmClient(openAiBase);
    const recovered = await client.complete([{ role: 'user', content: 'hi' }]);
    expect(recovered.text).toBe('Recovered');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    let caught504: unknown;
    try {
      await client.complete([{ role: 'user', content: 'paid work' }]);
    } catch (err) {
      caught504 = err;
    }
    expect(caught504).toBeInstanceOf(LlmError);
    expect((caught504 as LlmError).status).toBe(504);
    expect((caught504 as LlmError).partialUsage?.unknownOutcome).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3); // Strictly 1 attempt on 504

    const models = await client.listModels();
    expect(models).toEqual([{ id: 'gpt-4o-mini' }]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('enforces unified LlmProviderAdapter contract and decoupled maxTokensParam across OpenAI, Anthropic, and Gemini (F-001)', async () => {
    for (const [adapter, cfg] of [
      [openAiCompatibleAdapter, openAiBase],
      [anthropicAdapter, anthropicBase],
      [geminiAdapter, geminiBase],
    ] as const) {
      expect(adapter.id).toBe(cfg.type);
      const caps = adapter.capabilities(cfg);
      expect(caps.maxTokensParam).toBe('max_tokens');
      expect(adapter.classifyError(new TypeError('Failed to fetch'), cfg).code).toBe(
        'NETWORK_ERROR',
      );
      expect(
        adapter.normalizeUsage(
          { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          [{ role: 'user', content: 'hi' }],
          'hello',
        ),
      ).toEqual({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        source: 'api',
      });
    }

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n']),
      )
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n']),
      )
      .mockResolvedValueOnce(
        makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n']),
      );
    vi.stubGlobal('fetch', fetchMock);

    // 1) o3-mini: supportsTemperature=false, maxTokensParam='max_completion_tokens'
    await createLlmClient({ ...openAiBase, model: 'o3-mini' }).streamChat(
      [{ role: 'user', content: 'hi' }],
      { maxTokens: 256 },
    );
    const o3Body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(o3Body.temperature).toBeUndefined();
    expect(o3Body.max_completion_tokens).toBe(256);
    expect(o3Body.max_tokens).toBeUndefined();

    // 2) deepseek-reasoner: supportsTemperature=false, maxTokensParam='max_tokens'
    await createLlmClient({
      ...openAiBase,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
    }).streamChat([{ role: 'user', content: 'hi' }], { maxTokens: 512 });
    const dsBody = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(dsBody.temperature).toBeUndefined();
    expect(dsBody.max_tokens).toBe(512);
    expect(dsBody.max_completion_tokens).toBeUndefined();

    // 3) gpt-5-chat: supportsTemperature=true, maxTokensParam='max_completion_tokens'
    await createLlmClient({ ...openAiBase, model: 'gpt-5-chat' }).streamChat(
      [{ role: 'user', content: 'hi' }],
      { temperature: 0.4, maxTokens: 128 },
    );
    const gpt5ChatBody = JSON.parse(String(fetchMock.mock.calls[2][1].body));
    expect(gpt5ChatBody.temperature).toBe(0.4);
    expect(gpt5ChatBody.max_completion_tokens).toBe(128);
    expect(gpt5ChatBody.max_tokens).toBeUndefined();
  });
});

describe('Phase 3 strict LLM output schemas, line-anchored incremental parser, and truncated cache guard', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    resetConcurrencyForTest();
    resetDnrStateForTest();
    await resetDbForTest();
  });

  it('validates and bounds word, sentence, puzzle, and batch array outputs while rejecting malformed shapes', () => {
    expect(validateWordAnalysisOutput(null, 'test')).toBeNull();
    expect(validateWordAnalysisOutput([], 'test')).toBeNull();
    expect(validateWordAnalysisOutput({ contextMeaning: '' }, 'test')).toBeNull();

    const word = validateWordAnalysisOutput(
      {
        lemma: 'Address\u0000\u0007',
        contextMeaning: '处理；应对' + 'x'.repeat(300),
        inflections: Array.from({ length: 20 }, (_, i) => `form${i}`),
        distractors: Array.from({ length: 10 }, (_, i) => ({
          meaning: `干扰项${i}`,
          distinctionNote: `说明${i}`,
        })),
      },
      'addressed',
    );
    expect(word).not.toBeNull();
    expect(word!.lemma).toBe('address');
    expect(word!.contextMeaning.length).toBeLessThanOrEqual(200);
    expect(word!.inflections.length).toBeLessThanOrEqual(12);
    expect(word!.distractors.length).toBeLessThanOrEqual(6);

    // Sentence puzzle rejects invalid correctOptionId or <2 unique options
    expect(
      validateSentencePuzzleOutput(
        {
          type: 'malicious_type',
          prompt: 'Q?',
          options: [
            { id: 'a', label: 'Opt A', explanation: 'exp' },
            { id: 'a', label: 'Dup A', explanation: 'exp' },
          ],
          correctOptionId: 'a',
        },
        'sent_1',
      ),
    ).toBeNull();

    expect(
      validateSentencePuzzleOutput(
        {
          type: 'pivot',
          prompt: 'Q?',
          options: [
            { id: 'a', label: 'Opt A', explanation: 'exp' },
            { id: 'b', label: 'Opt B', explanation: 'exp' },
          ],
          correctOptionId: 'z',
        },
        'sent_1',
      ),
    ).toBeNull();

    // Sentence analysis requires translation or coreTrunk
    expect(validateSentenceAnalysisOutput({ translation: '', dissection: {} })).toBeNull();

    // Positional batch array validator drops non-string objects without shifting slot indices
    expect(validatePositionalBatchTranslations([{ bad: true }, '有效译文', 123], 3)).toEqual([
      undefined,
      '有效译文',
      undefined,
    ]);
  });

  it('anchors <<<Pk>>> at line start, parses incrementally in O(N), excludes truncated trailing section on finalize({ truncated: true }), and preserves non-streaming short <u tails', () => {
    // Mid-line <<<P2>>> must NOT split section 1
    const midLine = '<<<P1>>>\n说明里提到了 <<<P2>>> 但不是新段落。\n<<<P2>>>\n真正的第二段。';
    expect(finalizeSectionedTranslationStream(midLine, 2)).toEqual({
      0: '说明里提到了 <<<P2>>> 但不是新段落。',
      1: '真正的第二段。',
    });
    const midParser = createSectionedTranslationParser(2);
    const midStep = midParser.push(midLine);
    expect(midStep.completed).toEqual({ 0: '说明里提到了 <<<P2>>> 但不是新段落。' });
    expect(midStep.partial).toEqual({ index: 1, text: '真正的第二段。' });

    // Incremental parser with truncated: true omits unclosed trailing section 2
    const inc = createSectionedTranslationParser(2);
    const step1 = inc.push('<<<P1>>>\n第一段完');
    expect(step1.partial).toEqual({ index: 0, text: '第一段完' });
    const step2 = inc.push('整。\n<<<P2>>>\n第二段被截断到一半');
    expect(step2.newlyCompleted).toEqual([{ index: 0, text: '第一段完整。' }]);
    expect(step2.partial).toEqual({ index: 1, text: '第二段被截断到一半' });
    expect(inc.finalize({ truncated: true })).toEqual({ 0: '第一段完整。' });
    expect(inc.finalize({ truncated: false })).toEqual({
      0: '第一段完整。',
      1: '第二段被截断到一半',
    });

    // stripQuickTranslateWrappers preserves legitimate <u or </ in final non-streaming text
    expect(stripQuickTranslateWrappers('比较表达式 a <u', { streaming: false })).toBe('比较表达式 a <u');
    expect(stripQuickTranslateWrappers('示例结尾 </', { streaming: false })).toBe('示例结尾 </');
  });

  it('handleTranslateBatchStream commits only closed <<<Pk>>> sections to translationCache when finish_reason is length (F-011)', async () => {
    const EXT_ID = 'phase3-trunc-ext';
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (k: string) => ({ [k]: store[k] })),
          set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(store, obj)),
          remove: vi.fn(async () => {}),
          setAccessLevel: vi.fn(async () => {}),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => []),
        updateDynamicRules: vi.fn(async () => {}),
      },
      permissions: {
        contains: vi.fn(async () => true),
        getAll: vi.fn(async () => ({ origins: ['http://127.0.0.1/*'] })),
      },
    });

    await resetDbForTest();
    resetDnrStateForTest();
    resetConcurrencyForTest();

    const provider: ProviderConfig = {
      id: 'local',
      name: 'Local',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
      stripOriginHeader: false,
    };
    await saveSettings({ primaryProvider: provider });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"<<<P1>>>\\n第一段完整译文\\n<<<P2>>>\\n第二段写到一半被截"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":50,"completion_tokens":30,"total_tokens":80}}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    );

    const posted: StreamEvent[] = [];
    let onMsg: ((m: StreamRequest) => void) | null = null;
    const port = {
      name: 'luminaread-stream',
      sender: {
        id: EXT_ID,
        url: `chrome-extension://${EXT_ID}/study.html`,
        frameId: 0,
      },
      postMessage: (ev: StreamEvent) => posted.push(ev),
      disconnect: vi.fn(),
      onMessage: { addListener: (fn: (m: StreamRequest) => void) => { onMsg = fn; } },
      onDisconnect: { addListener: vi.fn() },
    } as unknown as chrome.runtime.Port;

    attachStreamPort(port);
    const pageUrl = 'https://example.com/trunc-test';
    onMsg!({
      kind: 'TRANSLATE_BATCH',
      texts: ['Paragraph one.', 'Paragraph two.'],
      pageTitle: 'Trunc Test',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider,
      texts: ['Paragraph one.', 'Paragraph two.'],
      restrictToPageKeys: true,
    });
    // Closed P1 is cached; truncated unclosed P2 MUST NOT be cached
    expect(cached.translations[0]).toBe('第一段完整译文');
    expect(cached.translations[1]).toBeUndefined();
  });

  it('preserves Anthropic model_context_window_exceeded, refusal, pause_turn and Gemini OTHER through client and translation cache guard (F-004)', async () => {
    // 1) Client-level verification for Anthropic & Gemini (SSE + JSON)
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Ctx"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"},"usage":{"output_tokens":4}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Refused"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"},"usage":{"output_tokens":3}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Paused"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":2}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Paused JSON' }],
              stop_reason: 'pause_turn',
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const antClient = createLlmClient(anthropicBase);
    const antCtx = await antClient.stream([{ role: 'user', content: 'a' }]);
    expect(antCtx.finishReason).toBe('length');
    expect(antCtx.usage.unknownOutcome).toBeUndefined();

    const antRef = await antClient.stream([{ role: 'user', content: 'b' }]);
    expect(antRef.finishReason).toBe('content_filter');
    expect(antRef.usage.unknownOutcome).toBeUndefined();

    const antPauseSse = await antClient.stream([{ role: 'user', content: 'c' }]);
    expect(antPauseSse.finishReason).toBe('unknown');
    expect(antPauseSse.usage.unknownOutcome).toBeUndefined();

    const antPauseJson = await antClient.complete([{ role: 'user', content: 'd' }]);
    expect(antPauseJson.finishReason).toBe('unknown');
    expect(antPauseJson.usage.unknownOutcome).toBeUndefined();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Other SSE"}]},"finishReason":"OTHER"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3,"totalTokenCount":15}}\n\n',
          ]),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Other JSON' }] }, finishReason: 'OTHER' }],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    );

    const gemClient = createLlmClient(geminiBase);
    const gemOtherSse = await gemClient.stream([{ role: 'user', content: 'e' }]);
    expect(gemOtherSse.finishReason).toBe('unknown');
    expect(gemOtherSse.usage.unknownOutcome).toBeUndefined();

    const gemOtherJson = await gemClient.complete([{ role: 'user', content: 'f' }]);
    expect(gemOtherJson.finishReason).toBe('unknown');
    expect(gemOtherJson.usage.unknownOutcome).toBeUndefined();

    // 2) Translation cache guard rejects unclosed trailing P2 when Anthropic returns pause_turn + message_stop
    const EXT_ID = 'phase3-pause-turn-ext';
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (k: string) => ({ [k]: store[k] })),
          set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(store, obj)),
          remove: vi.fn(async () => {}),
          setAccessLevel: vi.fn(async () => {}),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn(async () => []),
        updateDynamicRules: vi.fn(async () => {}),
      },
      permissions: {
        contains: vi.fn(async () => true),
        getAll: vi.fn(async () => ({ origins: ['https://api.anthropic.com/*'] })),
      },
    });

    await resetDbForTest();
    resetDnrStateForTest();
    resetConcurrencyForTest();
    await saveSettings({ primaryProvider: anthropicBase });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":30,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"<<<P1>>>\\n第一段\\n<<<P2>>>\\n第二段未完"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":15}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );

    const posted: StreamEvent[] = [];
    let onMsg: ((m: StreamRequest) => void) | null = null;
    const port = {
      name: 'luminaread-stream',
      sender: {
        id: EXT_ID,
        url: `chrome-extension://${EXT_ID}/study.html`,
        frameId: 0,
      },
      postMessage: (ev: StreamEvent) => posted.push(ev),
      disconnect: vi.fn(),
      onMessage: { addListener: (fn: (m: StreamRequest) => void) => { onMsg = fn; } },
      onDisconnect: { addListener: vi.fn() },
    } as unknown as chrome.runtime.Port;

    attachStreamPort(port);
    const pageUrl = 'https://example.com/pause-turn-test';
    onMsg!({
      kind: 'TRANSLATE_BATCH',
      texts: ['One.', 'Two.'],
      pageTitle: 'Pause Turn Test',
      pageUrl,
    });

    await vi.waitFor(() => {
      expect(posted.some((e) => e.type === 'DONE')).toBe(true);
    });

    const cached = await getPageScopedCachedTranslations({
      pageUrl,
      provider: anthropicBase,
      texts: ['One.', 'Two.'],
      restrictToPageKeys: true,
    });
    expect(cached.translations[0]).toBe('第一段');
    expect(cached.translations[1]).toBeUndefined();
  });

  it('preserves unknown finishReason for explicit Gemini FINISH_REASON_UNSPECIFIED in JSON/SSE while keeping omitted JSON as stop (F-004)', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        // 1) chat() buffered JSON with explicit FINISH_REASON_UNSPECIFIED -> finishReason: 'unknown'
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: 'JSON unspecified' }] },
                  finishReason: 'FINISH_REASON_UNSPECIFIED',
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 2) stream() receiving application/json with explicit FINISH_REASON_UNSPECIFIED -> finishReason: 'unknown'
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: 'Stream JSON unspecified' }] },
                  finishReason: 'FINISH_REASON_UNSPECIFIED',
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 3) chat() buffered JSON with omitted finishReason -> finishReason: 'stop' (compatibility preserved)
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'JSON omitted' }] } }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 4) stream() receiving application/json with omitted finishReason -> finishReason: 'stop'
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Stream JSON omitted' }] } }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        // 5) stream() SSE with FINISH_REASON_UNSPECIFIED -> never confirms terminal, unknownOutcome: true
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"SSE unspecified"}]},"finishReason":"FINISH_REASON_UNSPECIFIED"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4,"totalTokenCount":16}}\n\n',
          ]),
        ),
    );

    const gemClient = createLlmClient(geminiBase);

    const jsonUnspecified = await gemClient.complete([{ role: 'user', content: 'a' }]);
    expect(jsonUnspecified.text).toBe('JSON unspecified');
    expect(jsonUnspecified.finishReason).toBe('unknown');

    const streamJsonUnspecified = await gemClient.stream([{ role: 'user', content: 'b' }]);
    expect(streamJsonUnspecified.text).toBe('Stream JSON unspecified');
    expect(streamJsonUnspecified.finishReason).toBe('unknown');

    const jsonOmitted = await gemClient.complete([{ role: 'user', content: 'c' }]);
    expect(jsonOmitted.text).toBe('JSON omitted');
    expect(jsonOmitted.finishReason).toBe('stop');

    const streamJsonOmitted = await gemClient.stream([{ role: 'user', content: 'd' }]);
    expect(streamJsonOmitted.text).toBe('Stream JSON omitted');
    expect(streamJsonOmitted.finishReason).toBe('stop');

    const sseTerminalSpy = vi.fn();
    const sseUnspecified = await gemClient.stream([{ role: 'user', content: 'e' }], {
      onProviderTerminalConfirmed: sseTerminalSpy,
    });
    expect(sseUnspecified.text).toBe('SSE unspecified');
    expect(sseUnspecified.finishReason).toBe('unknown');
    expect(sseUnspecified.usage.unknownOutcome).toBe(true);
    expect(sseTerminalSpy).not.toHaveBeenCalled();
  });
});
