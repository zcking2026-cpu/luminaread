import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { handleRuntimeMessage } from '../../src/background/router';

describe('background router RPC', () => {
  const storageMap: Record<string, unknown> = {};
  let updateDynamicRules: ReturnType<typeof vi.fn>;
  let tabsQuery: ReturnType<typeof vi.fn>;
  let tabsCreate: ReturnType<typeof vi.fn>;
  let tabsUpdate: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

    updateDynamicRules = vi.fn().mockResolvedValue(undefined);
    tabsQuery = vi.fn().mockResolvedValue([]);
    tabsCreate = vi.fn().mockResolvedValue({ id: 99 });
    tabsUpdate = vi.fn().mockResolvedValue({});

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
        },
      },
      declarativeNetRequest: {
        getDynamicRules: vi.fn().mockResolvedValue([]),
        updateDynamicRules,
        RuleActionType: { MODIFY_HEADERS: 'modifyHeaders' },
        HeaderOperation: { REMOVE: 'remove' },
        ResourceType: { XMLHTTPREQUEST: 'xmlhttprequest', OTHER: 'other' },
      },
      runtime: {
        getURL: (p: string) => `chrome-extension://test-id/${p}`,
      },
      tabs: {
        query: tabsQuery,
        create: tabsCreate,
        update: tabsUpdate,
      },
    });
  });

  it('saves settings (syncing DNR) and proxies word/sentence CRUD and stats', async () => {
    const saved = await handleRuntimeMessage({
      type: 'SAVE_SETTINGS',
      patch: {
        primaryProvider: {
          id: 'local-magpie',
          name: 'Magpie',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:9000/v1',
          apiKey: '',
          model: 'sol6.2',
          stripOriginHeader: true,
        },
      },
    });
    expect(saved.ok).toBe(true);
    expect(updateDynamicRules).toHaveBeenCalledTimes(1);

    const upserted = await handleRuntimeMessage({
      type: 'UPSERT_WORD_SENSE',
      input: {
        lemma: 'subtle',
        displayWord: 'subtle',
        wordForm: 'subtle',
        inflections: ['subtle'],
        contextMeaning: '微妙的；克制的',
        nuanceNote: '',
        otherSenses: [],
        distractors: [{ meaning: '明显的', distinctionNote: '相反' }],
        originalSentence: 'A subtle shift in tone.',
        surroundingParagraph: 'A subtle shift in tone.',
        sourceUrl: 'https://example.com/1',
        sourceTitle: 'Tone',
      },
    });
    expect(upserted.ok).toBe(true);

    const stats = await handleRuntimeMessage({ type: 'GET_STATS' });
    expect(stats.ok).toBe(true);
    if (stats.ok) {
      expect(stats.data).toMatchObject({ wordCount: 1, sentenceCount: 0 });
    }
  });

  it('opens Quiet Study tab or focuses existing one with hash', async () => {
    const res1 = await handleRuntimeMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' });
    expect(res1.ok).toBe(true);
    expect(tabsCreate).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/study.html#settings',
    });

    tabsQuery.mockResolvedValue([{ id: 7, url: 'chrome-extension://test-id/study.html#puzzle' }]);
    const res2 = await handleRuntimeMessage({ type: 'OPEN_STUDY_TAB', hash: 'notebook' });
    expect(res2.ok).toBe(true);
    expect(tabsUpdate).toHaveBeenCalledWith(7, {
      active: true,
      url: 'chrome-extension://test-id/study.html#notebook',
    });
  });

  it('uses fastTranslationProvider when configured for TRANSLATE_BATCH', async () => {
    await handleRuntimeMessage({
      type: 'SAVE_SETTINGS',
      patch: {
        fastTranslationProvider: {
          id: 'fast',
          name: 'Fast',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:7777/v1',
          apiKey: '',
          model: 'fast-model',
          stripOriginHeader: true,
        },
      },
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: '["你好世界"]' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await handleRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Hello world'],
      pageTitle: 'Test',
    });
    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:7777/v1/chat/completions');
    if (res.ok) {
      expect(res.data).toEqual(['你好世界']);
    }

    // Second call with same text & provider model should hit IndexedDB cache without fetching
    fetchMock.mockClear();
    const resCached = await handleRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Hello world'],
      pageTitle: 'Test',
    });
    expect(resCached.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    if (resCached.ok) {
      expect(resCached.data).toEqual(['你好世界']);
    }
  });
});
