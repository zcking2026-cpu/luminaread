import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import { isAppError } from '../../src/shared/errors';
import { resetDbForTest } from '../../src/storage/db';
import { listReviewLogs } from '../../src/storage/review-log-repo';
import {
  recordSentenceReviewAtomic,
  recordWordEncounterAtomic,
} from '../../src/storage/review-repo';
import { listSentences, upsertSentence } from '../../src/storage/sentence-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';
import { getWordByLemma, listWords, upsertWordSense } from '../../src/storage/word-repo';

const EXT_ID = 'atomic-review-ext-id';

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

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#notebook`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#notebook`, 91),
};

function makeContentSender(
  url: string,
  tabId = 15,
  documentId = 'doc-atomic-1',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

async function seedWordAndSentence() {
  const wordRes = await upsertWordSense({
    lemma: 'resilient',
    displayWord: 'resilient',
    wordForm: 'resilient',
    inflections: ['resilient'],
    contextMeaning: '有韧性的；能快速恢复的',
    nuanceNote: '强调受压后回弹',
    otherSenses: [],
    distractors: [{ meaning: '脆弱的', distinctionNote: '反义' }],
    originalSentence: 'Atomic storage makes retries resilient.',
    surroundingParagraph: 'Atomic storage makes retries resilient under flaky connections.',
    sourceUrl: 'https://example.com/article',
    sourceTitle: 'Resilience',
  });

  const sentRes = await upsertSentence({
    sentence: 'Idempotent operations tolerate duplicate delivery gracefully.',
    translation: '幂等操作能够优雅地容忍重复投递。',
    surroundingParagraph: 'Idempotent operations tolerate duplicate delivery gracefully.',
    sourceUrl: 'https://example.com/article',
    sourceTitle: 'Resilience',
    dissection: { coreTrunk: 'Operations tolerate delivery.', clauses: [], grammarPoints: [] },
    extensions: { patterns: [], examples: [] },
  });

  return { word: wordRes.word, sense: wordRes.sense, sentence: sentRes.entry };
}

describe('atomic review repo & notebook RPCs', () => {
  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetTrustStateForTest();
    resetConcurrencyForTest();
    resetRouterStateForTest();
    resetDnrStateForTest();
    await resetSettingsStoreForTest();
    await resetDbForTest();
  });

  it('recordWordEncounterAtomic and recordSentenceReviewAtomic enforce idempotent clientOpId, reject cross-target conflicts, and leave zero orphan reviewLogs on missing records', async () => {
    const { word, sense, sentence } = await seedWordAndSentence();

    const w1 = await recordWordEncounterAtomic({
      wordId: word.id,
      senseId: sense.senseId,
      solved: true,
      puzzleType: 'in-page-meaning',
      clientOpId: 'op-word-1',
      now: 100_000,
    });
    expect(w1.deduplicated).toBe(false);
    expect(w1.sense.encounterCount).toBe(1);
    expect(w1.sense.masteryLevel).toBe(1);
    expect(w1.log.id).toBe('op:op-word-1');

    // Replay with same clientOpId returns deduplicated: true without double-incrementing or duplicating logs
    const w2 = await recordWordEncounterAtomic({
      wordId: word.id,
      senseId: sense.senseId,
      solved: true,
      puzzleType: 'in-page-meaning',
      clientOpId: 'op-word-1',
      now: 105_000,
    });
    expect(w2.deduplicated).toBe(true);
    expect(w2.sense.encounterCount).toBe(1);
    expect(w2.sense.masteryLevel).toBe(1);
    expect(w2.log.id).toBe('op:op-word-1');
    expect(await listReviewLogs()).toHaveLength(1);

    // Cross-target conflict (same clientOpId with different senseId/wordId or sentence) fails with INVALID_PAYLOAD
    let wordConflictErr: unknown;
    try {
      await recordWordEncounterAtomic({
        wordId: word.id,
        senseId: 'other-sense-id',
        solved: true,
        clientOpId: 'op-word-1',
      });
    } catch (err) {
      wordConflictErr = err;
    }
    expect(isAppError(wordConflictErr)).toBe(true);
    expect((wordConflictErr as { code: string }).code).toBe('INVALID_PAYLOAD');

    let crossTypeConflictErr: unknown;
    try {
      await recordSentenceReviewAtomic({
        sentenceId: sentence.id,
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 0,
        clientOpId: 'op-word-1',
      });
    } catch (err) {
      crossTypeConflictErr = err;
    }
    expect(isAppError(crossTypeConflictErr)).toBe(true);
    expect((crossTypeConflictErr as { code: string }).code).toBe('INVALID_PAYLOAD');
    expect(await listReviewLogs()).toHaveLength(1);

    // Sentence atomic review + idempotent replay
    const s1 = await recordSentenceReviewAtomic({
      sentenceId: sentence.id,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 1,
      reflection: '主谓清晰',
      clientOpId: 'op-sent-1',
      now: 200_000,
    });
    expect(s1.deduplicated).toBe(false);
    expect(s1.entry.reviewCount).toBe(1);
    expect(s1.entry.masteryLevel).toBe(1);
    expect(s1.log.id).toBe('op:op-sent-1');

    const s2 = await recordSentenceReviewAtomic({
      sentenceId: sentence.id,
      solved: true,
      puzzleType: 'structure',
      hintsUsed: 1,
      reflection: '主谓清晰',
      clientOpId: 'op-sent-1',
      now: 205_000,
    });
    expect(s2.deduplicated).toBe(true);
    expect(s2.entry.reviewCount).toBe(1);
    expect(await listReviewLogs()).toHaveLength(2);

    // Missing word / sense / sentence fails atomically with NOT_FOUND and 0 orphan reviewLogs
    await expect(
      recordWordEncounterAtomic({
        wordId: 'missing-word',
        senseId: sense.senseId,
        solved: true,
        clientOpId: 'op-missing-word',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      recordWordEncounterAtomic({
        wordId: word.id,
        senseId: 'missing-sense',
        solved: true,
        clientOpId: 'op-missing-sense',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      recordSentenceReviewAtomic({
        sentenceId: 'missing-sentence',
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 0,
        clientOpId: 'op-missing-sent',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(await listReviewLogs()).toHaveLength(2);
  });

  it('enforces trusted-only access on DELETE_WORD, SET_WORD_MUTED, SET_SENSE_STATE, SET_SENTENCE_STATE and routes idempotent clientOpId reviews through handleRuntimeMessage', async () => {
    const { word, sense, sentence } = await seedWordAndSentence();
    const pageUrl = 'https://example.com/article';
    const contentSender = makeContentSender(pageUrl, 15, 'doc-atomic-1');
    await recordActiveDocument(15, { documentId: 'doc-atomic-1', url: pageUrl });

    // 1. Content sender MUST be rejected with FORBIDDEN on all 4 trusted-only study RPCs without mutating DB
    for (const req of [
      { type: 'DELETE_WORD' as const, wordId: word.id },
      { type: 'SET_WORD_MUTED' as const, wordId: word.id, muted: true },
      {
        type: 'SET_SENSE_STATE' as const,
        wordId: word.id,
        senseId: sense.senseId,
        patch: { muted: true, masteryLevel: 3, userNote: 'forged' },
      },
      {
        type: 'SET_SENTENCE_STATE' as const,
        id: sentence.id,
        patch: { muted: true, masteryLevel: 3, userNote: 'forged' },
      },
    ]) {
      const res = await handleRuntimeMessage(req, contentSender);
      expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }
    expect(await listWords()).toHaveLength(1);
    expect((await getWordByLemma('resilient'))?.muted).toBe(false);
    expect((await getWordByLemma('resilient'))?.senses[0].userNote).toBeUndefined();
    expect((await listSentences())[0]?.muted).toBe(false);

    // 2. Trusted study sender succeeds on SET_WORD_MUTED, SET_SENSE_STATE, SET_SENTENCE_STATE
    expect(
      await handleRuntimeMessage(
        { type: 'SET_WORD_MUTED', wordId: word.id, muted: true },
        studySender,
      ),
    ).toEqual({ ok: true, data: true });
    expect((await getWordByLemma('resilient'))?.muted).toBe(true);

    expect(
      await handleRuntimeMessage(
        {
          type: 'SET_SENSE_STATE',
          wordId: word.id,
          senseId: sense.senseId,
          patch: { muted: true, masteryLevel: 2, userNote: '核心高频词' },
        },
        studySender,
      ),
    ).toEqual({ ok: true, data: true });
    const updatedWord = await getWordByLemma('resilient');
    expect(updatedWord?.senses[0]).toMatchObject({
      muted: true,
      masteryLevel: 2,
      userNote: '核心高频词',
    });

    expect(
      await handleRuntimeMessage(
        {
          type: 'SET_SENTENCE_STATE',
          id: sentence.id,
          patch: { muted: true, masteryLevel: 3, userNote: '幂等示范句' },
        },
        studySender,
      ),
    ).toEqual({ ok: true, data: true });
    expect((await listSentences())[0]).toMatchObject({
      muted: true,
      masteryLevel: 3,
      userNote: '幂等示范句',
    });

    // 3. RECORD_WORD_ENCOUNTER with clientOpId via handleRuntimeMessage (content with token + trusted study)
    await handleRuntimeMessage(
      { type: 'SET_WORD_MUTED', wordId: word.id, muted: false },
      studySender,
    );
    await handleRuntimeMessage(
      {
        type: 'SET_SENSE_STATE',
        wordId: word.id,
        senseId: sense.senseId,
        patch: { muted: false, masteryLevel: 0 },
      },
      studySender,
    );

    const tabWordRes = await handleRuntimeMessage(
      { type: 'GET_WORD_FOR_TAB', lemma: 'resilient' },
      contentSender,
    );
    expect(tabWordRes.ok).toBe(true);
    const encounterToken = (tabWordRes as { ok: true; data: { encounterToken: string } }).data
      .encounterToken;

    const enc1 = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: word.id,
        senseId: sense.senseId,
        solved: true,
        encounterToken,
        clientOpId: 'rpc-word-op-1',
      },
      contentSender,
    );
    const enc2 = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: word.id,
        senseId: sense.senseId,
        solved: true,
        encounterToken,
        clientOpId: 'rpc-word-op-1',
      },
      contentSender,
    );
    expect(enc1).toMatchObject({
      ok: true,
      data: { senseId: sense.senseId, masteryLevel: 1, encounterCount: 1 },
    });
    expect(enc2).toEqual(enc1);
    expect(await listReviewLogs()).toHaveLength(1);

    // Trusted study sender with its own clientOpId receives full WordSense and is also idempotent
    const studyEnc1 = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: word.id,
        senseId: sense.senseId,
        solved: true,
        puzzleType: 'study-flash',
        clientOpId: 'rpc-word-op-2',
      },
      studySender,
    );
    const studyEnc2 = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: word.id,
        senseId: sense.senseId,
        solved: true,
        puzzleType: 'study-flash',
        clientOpId: 'rpc-word-op-2',
      },
      studySender,
    );
    expect(studyEnc1).toMatchObject({
      ok: true,
      data: { senseId: sense.senseId, masteryLevel: 2, encounterCount: 2 },
    });
    expect(studyEnc2).toEqual(studyEnc1);
    expect(await listReviewLogs()).toHaveLength(2);

    // 4. RECORD_SENTENCE_REVIEW with clientOpId via handleRuntimeMessage
    const rev1 = await handleRuntimeMessage(
      {
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: sentence.id,
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 0,
        reflection: '一次写入',
        clientOpId: 'rpc-sent-op-1',
      },
      studySender,
    );
    const rev2 = await handleRuntimeMessage(
      {
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: sentence.id,
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 0,
        reflection: '一次写入',
        clientOpId: 'rpc-sent-op-1',
      },
      studySender,
    );
    expect(rev1.ok).toBe(true);
    if (rev1.ok) {
      expect(rev1.data).toMatchObject({
        entry: { id: sentence.id, reviewCount: 1, masteryLevel: 4 },
        log: { id: 'op:rpc-sent-op-1', targetId: sentence.id },
      });
    }
    expect(rev2).toEqual(rev1);
    expect(await listReviewLogs()).toHaveLength(3);

    // 5. Trusted DELETE_WORD removes entire WordEntry
    expect(
      await handleRuntimeMessage({ type: 'DELETE_WORD', wordId: word.id }, studySender),
    ).toEqual({ ok: true, data: true });
    expect(await listWords()).toHaveLength(0);
  });

  it('rolls back word and sentence mutations atomically when reviewLogs.put fails mid-transaction', async () => {
    const { word, sense, sentence } = await seedWordAndSentence();

    expect(word.senses[0].encounterCount).toBe(0);
    expect(word.senses[0].masteryLevel).toBe(0);
    expect(sentence.reviewCount).toBe(0);
    expect(sentence.masteryLevel).toBe(0);
    expect(await listReviewLogs()).toHaveLength(0);

    const originalPut = IDBObjectStore.prototype.put;
    let wordsPutCount = 0;
    let sentencesPutCount = 0;
    let reviewLogsPutCount = 0;

    IDBObjectStore.prototype.put = function injectedPut(
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'words') {
        wordsPutCount += 1;
      } else if (this.name === 'sentences') {
        sentencesPutCount += 1;
      } else if (this.name === 'reviewLogs') {
        reviewLogsPutCount += 1;
        throw new DOMException('Simulated reviewLogs put failure', 'AbortError');
      }
      return originalPut.call(this, value, key);
    };

    try {
      await expect(
        recordWordEncounterAtomic({
          wordId: word.id,
          senseId: sense.senseId,
          solved: true,
          puzzleType: 'in-page-meaning',
          clientOpId: 'op-word-rollback-1',
          now: 300_000,
        }),
      ).rejects.toThrow('Simulated reviewLogs put failure');

      await expect(
        recordSentenceReviewAtomic({
          sentenceId: sentence.id,
          solved: true,
          puzzleType: 'structure',
          hintsUsed: 0,
          reflection: 'should roll back',
          clientOpId: 'op-sent-rollback-1',
          now: 305_000,
        }),
      ).rejects.toThrow('Simulated reviewLogs put failure');
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Confirm both primary store puts executed before the injected reviewLogs failure
    expect(wordsPutCount).toBe(1);
    expect(sentencesPutCount).toBe(1);
    expect(reviewLogsPutCount).toBe(2);

    // Read back from IDB to verify single-transaction rollback left both records untouched and 0 reviewLogs
    const wordAfter = await getWordByLemma('resilient');
    expect(wordAfter?.senses[0].encounterCount).toBe(0);
    expect(wordAfter?.senses[0].masteryLevel).toBe(0);
    expect(wordAfter?.senses[0].lastEncounteredAt).toBeUndefined();

    const sentencesAfter = await listSentences();
    expect(sentencesAfter).toHaveLength(1);
    expect(sentencesAfter[0].reviewCount).toBe(0);
    expect(sentencesAfter[0].masteryLevel).toBe(0);
    expect(sentencesAfter[0].lastReviewedAt).toBeUndefined();

    expect(await listReviewLogs()).toHaveLength(0);
  });

  it('allows trusted Study RPCs to mute, edit, and delete a restored word with a 200-character ID while keeping clientOpId bounded', async () => {
    const longWordId = `word_${'a'.repeat(195)}`;
    const longSenseId = `sense_${'b'.repeat(194)}`;
    expect(longWordId.length).toBe(200);
    expect(longSenseId.length).toBe(200);

    const now = 1_700_000_000_000;
    const backupBundle = {
      version: 1,
      exportedAt: now,
      words: [
        {
          id: longWordId,
          lemma: 'tenacious',
          displayWord: 'tenacious',
          inflections: ['tenacious'],
          senses: [
            {
              senseId: longSenseId,
              wordForm: 'tenacious',
              contextMeaning: '顽强的；坚持不懈的',
              nuanceNote: '强调咬定目标不放松',
              otherSenses: [],
              distractors: [{ meaning: '健忘的', distinctionNote: '无关' }],
              originalSentence: 'A tenacious backup keeps long legacy IDs manageable.',
              surroundingParagraph: 'A tenacious backup keeps long legacy IDs manageable.',
              sourceUrl: 'https://example.com/legacy',
              sourceTitle: 'Legacy Backup',
              followUpHistory: [],
              masteryLevel: 0,
              encounterCount: 0,
              muted: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
          muted: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
      sentences: [],
    };

    const importRes = await handleRuntimeMessage(
      {
        type: 'IMPORT_NOTEBOOK_BUNDLE',
        rawJson: JSON.stringify(backupBundle),
      },
      studySender,
    );
    expect(importRes).toEqual({
      ok: true,
      data: { wordsAdded: 1, wordsMerged: 0, sentencesAdded: 0, sanitizedUrlsCount: 0 },
    });

    const restoredWord = await getWordByLemma('tenacious');
    expect(restoredWord?.id).toBe(longWordId);
    expect(restoredWord?.senses[0].senseId).toBe(longSenseId);

    // Mute word with 200-char wordId
    expect(
      await handleRuntimeMessage(
        { type: 'SET_WORD_MUTED', wordId: longWordId, muted: true },
        studySender,
      ),
    ).toEqual({ ok: true, data: true });
    expect((await getWordByLemma('tenacious'))?.muted).toBe(true);

    // Edit sense with 200-char wordId & senseId
    expect(
      await handleRuntimeMessage(
        {
          type: 'SET_SENSE_STATE',
          wordId: longWordId,
          senseId: longSenseId,
          patch: { muted: true, masteryLevel: 2, userNote: '长 ID 备份恢复可编辑' },
        },
        studySender,
      ),
    ).toEqual({ ok: true, data: true });
    expect((await getWordByLemma('tenacious'))?.senses[0]).toMatchObject({
      muted: true,
      masteryLevel: 2,
      userNote: '长 ID 备份恢复可编辑',
    });

    // clientOpId limit remains strictly bounded at 128 chars
    const badClientOpRes = await handleRuntimeMessage(
      {
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: longWordId,
        senseId: longSenseId,
        solved: true,
        clientOpId: 'c'.repeat(129),
      },
      studySender,
    );
    expect(badClientOpRes).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    // Delete word with 200-char wordId
    expect(
      await handleRuntimeMessage({ type: 'DELETE_WORD', wordId: longWordId }, studySender),
    ).toEqual({ ok: true, data: true });
    expect(await listWords()).toHaveLength(0);
  });
});
