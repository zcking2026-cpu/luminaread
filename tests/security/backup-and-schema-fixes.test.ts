import { beforeEach, describe, expect, it } from 'vitest';
import {
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  type ExportBundleV2,
} from '../../src/shared/types/learning';
import type { FollowUpMessage, SentenceEntry, WordEntry } from '../../src/shared/types/models';
import type { SentencePuzzle } from '../../src/shared/types/puzzle';
import { createInitialFsrsCard } from '../../src/shared/srs/fsrs';
import {
  exportLearningBundleV2,
  listLearningItems,
  listLearningSources,
  saveSentencePuzzle,
} from '../../src/storage/learning-repo';
import { normalizePageUrl } from '../../src/shared/utils/url';
import {
  escapeMarkdownText,
  exportToJson,
  exportToMarkdown,
  formatMarkdownSafeLink,
  type ExportBundle,
} from '../../src/shared/utils/export';
import { importBundle, importBundleFromJson } from '../../src/storage/notebook-import-repo';
import {
  MAX_EXPORT_BUNDLE_BYTES,
  MAX_FOLLOWUP_HISTORY_TURNS,
  MAX_FOLLOWUP_TURN_CHARS,
  MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS,
  MAX_MANUAL_SAVE_FOLLOWUP_TURNS,
} from '../../src/shared/validation/limits';
import {
  validateExportBundleJson,
  validateExportBundleObject,
  validateRuntimeRequest,
  validateStreamRequest,
} from '../../src/shared/validation/runtime-schemas';
import { resetDbForTest } from '../../src/storage/db';
import { listSentences, upsertSentence } from '../../src/storage/sentence-repo';
import { listWords, upsertWordSense } from '../../src/storage/word-repo';

function makeWord(overrides?: Partial<WordEntry>): WordEntry {
  const now = 1_700_000_000_000;
  return {
    id: 'word_fix_1',
    lemma: 'nuance',
    displayWord: 'nuance',
    inflections: ['nuances'],
    senses: [
      {
        senseId: 'sense_1',
        wordForm: 'nuance',
        phonetic: '/ˈnjuːɑːns/',
        partOfSpeech: 'n.',
        contextMeaning: '细微差别',
        nuanceNote: '强调微妙层次',
        otherSenses: ['微差'],
        distractors: [{ meaning: '剧烈冲突', distinctionNote: '语气过重' }],
        originalSentence: 'Every nuance matters.',
        surroundingParagraph: 'Every nuance matters in careful writing.',
        sourceUrl: 'https://example.com/article',
        sourceTitle: 'Careful Writing',
        followUpHistory: [],
        masteryLevel: 1,
        encounterCount: 1,
        muted: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    muted: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSentence(overrides?: Partial<SentenceEntry>): SentenceEntry {
  const now = 1_700_000_000_000;
  return {
    id: 'sent_fix_1',
    sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
    translation: '让这一论证令人信服的并非它的新奇，而是它的克制。',
    surroundingParagraph: 'In craft and reasoning alike, restraint matters.',
    sourceUrl: 'https://example.com/essay',
    sourceTitle: 'Essay on Craft',
    dissection: {
      coreTrunk: 'What makes the argument compelling is not X, but Y',
      clauses: [{ text: 'What makes...', role: '主语从句', explanation: '整句主语' }],
      grammarPoints: ['not A, but B'],
    },
    extensions: {
      patterns: [{ template: 'What makes X compelling is not A, but B.', explanation: '对比强调' }],
      examples: [{ en: 'What makes it work is clarity.', zh: '让它奏效的是清晰。' }],
    },
    followUpHistory: [],
    masteryLevel: 1,
    reviewCount: 1,
    muted: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeLongHistory(turns: number, assistantChars: number): FollowUpMessage[] {
  const history: FollowUpMessage[] = [];
  for (let i = 0; i < turns; i += 1) {
    history.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i % 2 === 0 ? `User question ${i}` : `Reply ${i}: ${'x'.repeat(assistantChars)}`,
      createdAt: 1_700_000_000_000 + i,
    });
  }
  return history;
}

/**
 * Strict CommonMark-aware inline link/image scanner:
 * ignores inline code spans and backslash-escaped syntax, and extracts every active
 * `[label](dest)` or `![alt](dest)` construct from Markdown text.
 */
function extractActiveMarkdownLinksAndImages(
  markdown: string,
): Array<{ isImage: boolean; label: string; destination: string }> {
  const found: Array<{ isImage: boolean; label: string; destination: string }> = [];
  let i = 0;

  while (i < markdown.length) {
    const ch = markdown[i];

    // Skip inline code spans (matching backtick fence runs)
    if (ch === '`') {
      let fenceLen = 0;
      while (i + fenceLen < markdown.length && markdown[i + fenceLen] === '`') {
        fenceLen += 1;
      }
      const fence = '`'.repeat(fenceLen);
      const closeIdx = markdown.indexOf(fence, i + fenceLen);
      if (closeIdx >= 0) {
        i = closeIdx + fenceLen;
        continue;
      }
      i += fenceLen;
      continue;
    }

    // Backslash escape of ASCII punctuation
    if (ch === '\\' && i + 1 < markdown.length) {
      i += 2;
      continue;
    }

    const isImage = ch === '!' && markdown[i + 1] === '[';
    const isLinkStart = ch === '[';
    if (isImage || isLinkStart) {
      const labelStart = isImage ? i + 2 : i + 1;
      let j = labelStart;
      let foundCloseBracket = false;
      while (j < markdown.length) {
        if (markdown[j] === '\\' && j + 1 < markdown.length) {
          j += 2;
          continue;
        }
        if (markdown[j] === ']') {
          foundCloseBracket = true;
          break;
        }
        j += 1;
      }

      if (foundCloseBracket && markdown[j + 1] === '(') {
        const destStart = j + 2;
        let k = destStart;
        let foundCloseParen = false;
        while (k < markdown.length && markdown[k] !== '\n' && markdown[k] !== '\r') {
          if (markdown[k] === '\\' && k + 1 < markdown.length) {
            k += 2;
            continue;
          }
          if (markdown[k] === ')') {
            foundCloseParen = true;
            break;
          }
          k += 1;
        }

        if (foundCloseParen) {
          found.push({
            isImage,
            label: markdown.slice(labelStart, j),
            destination: markdown.slice(destStart, k),
          });
          i = k + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  return found;
}

describe('Study stream validation (F-004 / Batch 3 F-005)', () => {
  it('allows GENERATE_PUZZLE and IMITATION_FEEDBACK for sentences with 60-turn followUpHistory and 5,000-char assistant replies', () => {
    const sentenceWithLargeHistory = makeSentence({
      followUpHistory: makeLongHistory(60, 5_000),
      userNote: 'n'.repeat(5_000),
      sourceUrl: 'javascript:alert(1)',
    });

    const puzzleRes = validateStreamRequest({
      kind: 'GENERATE_PUZZLE',
      sentence: sentenceWithLargeHistory,
      puzzleType: 'structure',
    });
    expect(puzzleRes.ok).toBe(true);
    if (puzzleRes.ok && puzzleRes.value.kind === 'GENERATE_PUZZLE') {
      expect(puzzleRes.value.sentence.id).toBe(sentenceWithLargeHistory.id);
      expect(puzzleRes.value.sentence.sentence).toBe(sentenceWithLargeHistory.sentence);
      expect(puzzleRes.value.sentence.translation).toBe(sentenceWithLargeHistory.translation);
      expect(puzzleRes.value.sentence.dissection.coreTrunk).toBe(
        sentenceWithLargeHistory.dissection.coreTrunk,
      );
      expect(puzzleRes.value.sentence.dissection.grammarPoints).toEqual(
        sentenceWithLargeHistory.dissection.grammarPoints,
      );
      // Unconsumed stored history is stripped rather than forwarded
      expect(puzzleRes.value.sentence.followUpHistory).toEqual([]);
    }

    const imitationRes = validateStreamRequest({
      kind: 'IMITATION_FEEDBACK',
      sentence: sentenceWithLargeHistory,
      userImitation: 'What makes a design durable is not its complexity, but its clarity.',
    });
    expect(imitationRes.ok).toBe(true);
    if (imitationRes.ok && imitationRes.value.kind === 'IMITATION_FEEDBACK') {
      expect(imitationRes.value.sentence.extensions.patterns[0]?.template).toBe(
        sentenceWithLargeHistory.extensions.patterns[0].template,
      );
    }
  });

  it('still validates consumed study fields and rejects prototype pollution or invalid fields', () => {
    const badMissingId = validateStreamRequest({
      kind: 'GENERATE_PUZZLE',
      sentence: makeSentence({ id: '' }),
      puzzleType: 'nuance',
    });
    expect(badMissingId).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    const oversizedSentence = validateStreamRequest({
      kind: 'IMITATION_FEEDBACK',
      sentence: makeSentence({ sentence: 's'.repeat(10_000) }),
      userImitation: 'Test imitation.',
    });
    expect(oversizedSentence).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    const protoPolluted = JSON.parse(
      JSON.stringify({
        kind: 'GENERATE_PUZZLE',
        sentence: makeSentence(),
        puzzleType: 'pivot',
      }).replace('"followUpHistory":[]', '"followUpHistory":[{"__proto__":{"polluted":true}}]'),
    );
    expect(validateStreamRequest(protoPolluted)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });
  });

  it('keeps strict live FOLLOW_UP history caps unchanged', () => {
    expect(
      validateStreamRequest({
        kind: 'FOLLOW_UP',
        mode: 'sentence',
        targetText: 'Sample',
        paragraph: 'Context',
        sourceTitle: 'Doc',
        history: makeLongHistory(MAX_FOLLOWUP_HISTORY_TURNS + 1, 20),
        question: 'Why?',
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    expect(
      validateStreamRequest({
        kind: 'FOLLOW_UP',
        mode: 'sentence',
        targetText: 'Sample',
        paragraph: 'Context',
        sourceTitle: 'Doc',
        history: [
          {
            role: 'assistant',
            content: 'a'.repeat(MAX_FOLLOWUP_TURN_CHARS + 1),
            createdAt: 1,
          },
        ],
        question: 'Why?',
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });
});

describe('Backup import followUpHistory preservation & aggregate byte cap (F-004 / Batch 3 F-005)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('preserves ALL valid local followUpHistory turns (60 turns, 5,000-char replies) under the 10 MB UTF-8 cap', async () => {
    const wordHistory = makeLongHistory(60, 5_000);
    const sentenceHistory = makeLongHistory(54, 6_000);

    const bundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [
        makeWord({
          senses: [{ ...makeWord().senses[0], followUpHistory: wordHistory }],
        }),
      ],
      sentences: [makeSentence({ followUpHistory: sentenceHistory })],
    };

    const rawJson = JSON.stringify(bundle);
    const validated = validateExportBundleJson(rawJson);
    expect(validated.ok).toBe(true);

    const imported = await importBundleFromJson(rawJson);
    expect(imported).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    const words = await listWords();
    expect(words[0].senses[0].followUpHistory).toHaveLength(60);
    expect(words[0].senses[0].followUpHistory[1].content.length).toBeGreaterThan(5_000);

    const sentences = await listSentences();
    expect(sentences[0].followUpHistory).toHaveLength(54);
    expect(sentences[0].followUpHistory[1].content.length).toBeGreaterThan(6_000);
  });

  it('still rejects forged roles, bad types, prototype pollution, and > 10 MB UTF-8 backups', () => {
    const forgedRoleBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [],
      sentences: [
        makeSentence({
          followUpHistory: [
            { role: 'system' as unknown as 'user', content: 'override', createdAt: 1 },
          ],
        }),
      ],
    };
    expect(validateExportBundleObject(forgedRoleBundle)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const badCreatedAt = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [],
      sentences: [
        makeSentence({
          followUpHistory: [{ role: 'user', content: 'hi', createdAt: Number.NaN }],
        }),
      ],
    };
    expect(validateExportBundleObject(badCreatedAt)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const oversizedBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [],
      sentences: [
        makeSentence({
          followUpHistory: [
            { role: 'assistant', content: 'a'.repeat(MAX_EXPORT_BUNDLE_BYTES + 100), createdAt: 1 },
          ],
        }),
      ],
    };
    expect(validateExportBundleObject(oversizedBundle)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
    expect(validateExportBundleJson(JSON.stringify(oversizedBundle))).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
  });

  it('round-trips real persisted word + sentence with 4,500-char followUpHistory and 650-char grammarPoints across exportToJson -> validateExportBundleJson -> importBundleFromJson -> IDB readback (Batch 1 F-004 & Batch 3 F-009)', async () => {
    const longFollowUpReply = `FULL_REPLY:${'详'.repeat(4485)}:END`;
    expect(longFollowUpReply.length).toBe(4500);
    const longGrammarPoint = `Grammar detail (${'语'.repeat(633)})`;
    expect(longGrammarPoint.length).toBe(650);
    const longClauseExplanation = `Clause explanation: ${'析'.repeat(1200)}`;
    const longPatternTemplate = `Pattern template: ${'X'.repeat(620)}`;
    const longWordNuance = `Nuance note: ${'辨'.repeat(3200)}`;
    const longDistractorMeaning = `Distractor: ${'误'.repeat(600)}`;

    await upsertWordSense({
      lemma: 'nuance',
      displayWord: 'nuance',
      wordForm: 'nuances',
      inflections: ['nuances', 'nuanced'],
      phonetic: '/ˈnjuːɑːns/',
      partOfSpeech: 'n.',
      contextMeaning: '细微差别',
      nuanceNote: longWordNuance,
      otherSenses: [`Other sense: ${'义'.repeat(600)}`],
      distractors: [
        {
          meaning: longDistractorMeaning,
          distinctionNote: `Distinction: ${'别'.repeat(1200)}`,
        },
      ],
      originalSentence: 'Every nuance matters in technical writing.',
      surroundingParagraph: 'Every nuance matters in technical writing and editing.',
      sourceUrl: 'https://example.com/nuance',
      sourceTitle: 'Technical Writing',
      followUpHistory: [
        { role: 'user', content: '请详细比较一下近义词。', createdAt: 1_700_000_001_000 },
        { role: 'assistant', content: longFollowUpReply, createdAt: 1_700_000_002_000 },
      ],
    });

    await upsertSentence({
      sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
      translation: `Detailed translation: ${'译'.repeat(4200)}`,
      surroundingParagraph: 'In craft and reasoning alike, restraint matters.',
      sourceUrl: 'https://example.com/craft',
      sourceTitle: 'Essay on Craft',
      dissection: {
        coreTrunk: `Core trunk: ${'干'.repeat(2200)}`,
        clauses: [
          {
            text: 'What makes the argument compelling',
            role: '主语从句',
            explanation: longClauseExplanation,
          },
        ],
        grammarPoints: [longGrammarPoint],
      },
      extensions: {
        patterns: [
          {
            template: longPatternTemplate,
            explanation: `Pattern explanation: ${'型'.repeat(1200)}`,
          },
        ],
        examples: [
          {
            en: 'What makes it durable is clarity.',
            zh: '让它持久的是清晰。',
          },
        ],
        nuanceNote: `Extension nuance: ${'注'.repeat(3200)}`,
      },
      followUpHistory: [
        { role: 'user', content: '请展开讲讲先抑后扬的修辞效果。', createdAt: 1_700_000_003_000 },
        { role: 'assistant', content: longFollowUpReply, createdAt: 1_700_000_004_000 },
      ],
    });

    const exportedWords = await listWords();
    const exportedSentences = await listSentences();
    expect(exportedWords).toHaveLength(1);
    expect(exportedSentences).toHaveLength(1);

    const exportedJson = exportToJson({
      version: 1,
      exportedAt: 1_700_000_010_000,
      words: exportedWords,
      sentences: exportedSentences,
    });

    // Clear DB completely before restoring from exported JSON backup
    await resetDbForTest();
    expect(await listWords()).toHaveLength(0);
    expect(await listSentences()).toHaveLength(0);

    const validated = validateExportBundleJson(exportedJson);
    expect(validated.ok).toBe(true);

    const restored = await importBundleFromJson(exportedJson);
    expect(restored).toEqual({
      wordsAdded: 1,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });

    const wordsAfterRestore = await listWords();
    const sentencesAfterRestore = await listSentences();
    expect(wordsAfterRestore).toHaveLength(1);
    expect(sentencesAfterRestore).toHaveLength(1);

    expect(wordsAfterRestore[0].senses[0].followUpHistory[1].content).toBe(longFollowUpReply);
    expect(wordsAfterRestore[0].senses[0].nuanceNote).toBe(longWordNuance);
    expect(wordsAfterRestore[0].senses[0].distractors[0].meaning).toBe(longDistractorMeaning);

    expect(sentencesAfterRestore[0].followUpHistory[1].content).toBe(longFollowUpReply);
    expect(sentencesAfterRestore[0].dissection.grammarPoints).toEqual([longGrammarPoint]);
    expect(sentencesAfterRestore[0].dissection.clauses[0].explanation).toBe(longClauseExplanation);
    expect(sentencesAfterRestore[0].extensions.patterns[0].template).toBe(longPatternTemplate);
  });

  it('UPSERT_WORD_SENSE and UPSERT_SENTENCE accept 4,500-char followUpHistory replies and reject >32,000-char turns or >200 turns with PAYLOAD_TOO_LARGE (Batch 3 F-009)', () => {
    const reply4500 = `R:${'答'.repeat(4496)}:E`;
    expect(reply4500.length).toBe(4500);

    const validWordUpsert = validateRuntimeRequest({
      type: 'UPSERT_WORD_SENSE',
      input: {
        lemma: 'nuance',
        displayWord: 'nuance',
        wordForm: 'nuance',
        inflections: ['nuances'],
        contextMeaning: '细微差别',
        nuanceNote: '强调微妙层次',
        otherSenses: ['微差'],
        distractors: [],
        originalSentence: 'Every nuance matters.',
        surroundingParagraph: 'Every nuance matters.',
        sourceUrl: 'https://example.com/a',
        sourceTitle: 'Title',
        followUpHistory: [
          { role: 'user', content: '展开讲解', createdAt: 1 },
          { role: 'assistant', content: reply4500, createdAt: 2 },
        ],
      },
    });
    expect(validWordUpsert.ok).toBe(true);
    if (validWordUpsert.ok && validWordUpsert.value.type === 'UPSERT_WORD_SENSE') {
      expect(validWordUpsert.value.input.followUpHistory?.[1].content).toBe(reply4500);
    }

    const oversizedWordUpsert = validateRuntimeRequest({
      type: 'UPSERT_WORD_SENSE',
      input: {
        lemma: 'nuance',
        displayWord: 'nuance',
        wordForm: 'nuance',
        inflections: ['nuances'],
        contextMeaning: '细微差别',
        nuanceNote: '强调微妙层次',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Every nuance matters.',
        surroundingParagraph: 'Every nuance matters.',
        sourceUrl: 'https://example.com/a',
        sourceTitle: 'Title',
        followUpHistory: [
          {
            role: 'assistant',
            content: 'x'.repeat(MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS + 1),
            createdAt: 1,
          },
        ],
      },
    });
    expect(oversizedWordUpsert).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    const validSentenceUpsert = validateRuntimeRequest({
      type: 'UPSERT_SENTENCE',
      input: {
        sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
        translation: '让这一论证令人信服的并非它的新奇，而是它的克制。',
        surroundingParagraph: 'Context.',
        sourceUrl: 'https://example.com/b',
        sourceTitle: 'Essay',
        dissection: {
          coreTrunk: 'What makes it compelling is restraint.',
          clauses: [],
          grammarPoints: ['not A, but B'],
        },
        extensions: {
          patterns: [],
          examples: [],
        },
        followUpHistory: [
          { role: 'user', content: '展开讲解', createdAt: 1 },
          { role: 'assistant', content: reply4500, createdAt: 2 },
        ],
      },
    });
    expect(validSentenceUpsert.ok).toBe(true);
    if (validSentenceUpsert.ok && validSentenceUpsert.value.type === 'UPSERT_SENTENCE') {
      expect(validSentenceUpsert.value.input.followUpHistory?.[1].content).toBe(reply4500);
    }

    const oversizedSentenceChars = validateRuntimeRequest({
      type: 'UPSERT_SENTENCE',
      input: {
        sentence: 'Test sentence.',
        translation: '测试句。',
        surroundingParagraph: 'Context.',
        sourceUrl: 'https://example.com/b',
        sourceTitle: 'Essay',
        dissection: { coreTrunk: 'Test.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
        followUpHistory: [
          {
            role: 'assistant',
            content: 'y'.repeat(MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS + 1),
            createdAt: 1,
          },
        ],
      },
    });
    expect(oversizedSentenceChars).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    const oversizedSentenceTurns = validateRuntimeRequest({
      type: 'UPSERT_SENTENCE',
      input: {
        sentence: 'Test sentence.',
        translation: '测试句。',
        surroundingParagraph: 'Context.',
        sourceUrl: 'https://example.com/b',
        sourceTitle: 'Essay',
        dissection: { coreTrunk: 'Test.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
        followUpHistory: makeLongHistory(MAX_MANUAL_SAVE_FOLLOWUP_TURNS + 1, 10),
      },
    });
    expect(oversizedSentenceTurns).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('validateExportBundleJson accepts 2,048-char word/sense/sentence IDs and rejects 2,049-char IDs with PAYLOAD_TOO_LARGE (F-002)', () => {
    const validId2048 = 'id_'.padEnd(2048, 'x');
    const oversizedId2049 = 'id_'.padEnd(2049, 'x');
    expect(validId2048).toHaveLength(2048);
    expect(oversizedId2049).toHaveLength(2049);

    const validBundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [
        makeWord({
          id: validId2048,
          senses: [{ ...makeWord().senses[0], senseId: validId2048 }],
        }),
      ],
      sentences: [makeSentence({ id: validId2048 })],
    };
    const validRes = validateExportBundleJson(JSON.stringify(validBundle));
    expect(validRes.ok).toBe(true);

    const oversizedWordIdBundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [makeWord({ id: oversizedId2049 })],
      sentences: [],
    };
    expect(validateExportBundleJson(JSON.stringify(oversizedWordIdBundle))).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    const oversizedSenseIdBundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [
        makeWord({
          senses: [{ ...makeWord().senses[0], senseId: oversizedId2049 }],
        }),
      ],
      sentences: [],
    };
    expect(validateExportBundleJson(JSON.stringify(oversizedSenseIdBundle))).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    const oversizedSentenceIdBundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [],
      sentences: [makeSentence({ id: oversizedId2049 })],
    };
    expect(validateExportBundleJson(JSON.stringify(oversizedSentenceIdBundle))).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
  });
});

describe('Duplicate senseId rejection and collision-safe merging (F-005)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('rejects duplicate senseId within a single incoming word.senses array without partial writes', async () => {
    const baseSense = makeWord().senses[0];
    const dupWord = makeWord({
      senses: [
        { ...baseSense, senseId: 'dup_sense', originalSentence: 'Sentence 1.' },
        { ...baseSense, senseId: 'dup_sense', originalSentence: 'Sentence 2.' },
      ],
    });
    const bundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [dupWord],
      sentences: [makeSentence()],
    };

    expect(validateExportBundleObject(bundle)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });
    await expect(importBundle(bundle)).rejects.toThrow(/senseId/i);
    expect(await listWords()).toHaveLength(0);
    expect(await listSentences()).toHaveLength(0);
  });

  it('assigns fresh unique senseIds when merging distinct new senses whose senseId collides with existing IDB or batch senses', async () => {
    const baseSense = makeWord().senses[0];

    // 1. Seed existing word in IDB with senseId: "sense_shared"
    await importBundle({
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [
        makeWord({
          id: 'word_initial',
          lemma: 'nuance',
          senses: [
            {
              ...baseSense,
              senseId: 'sense_shared',
              sourceUrl: 'https://example.com/a',
              originalSentence: 'Sentence A.',
            },
          ],
        }),
      ],
      sentences: [],
    });

    // 2. Import bundle containing TWO word entries for the same normalized lemma ("nuance" and "NUANCE"),
    //    both using colliding senseId "sense_shared" for distinct sentences + one source-deduplicated repeat.
    const mergeBundle: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_001_000,
      words: [
        makeWord({
          id: 'word_incoming_1',
          lemma: 'nuance',
          senses: [
            {
              ...baseSense,
              senseId: 'sense_shared',
              sourceUrl: 'https://example.com/b',
              originalSentence: 'Sentence B.',
            },
            {
              ...baseSense,
              senseId: 'sense_dup_source',
              sourceUrl: 'https://example.com/a',
              originalSentence: 'Sentence A.', // exact same source+sentence -> deduplicated
            },
          ],
        }),
        makeWord({
          id: 'word_incoming_2',
          lemma: 'NUANCE',
          senses: [
            {
              ...baseSense,
              senseId: 'sense_shared',
              sourceUrl: 'https://example.com/c',
              originalSentence: 'Sentence C.',
            },
          ],
        }),
      ],
      sentences: [],
    };

    const res = await importBundleFromJson(JSON.stringify(mergeBundle));
    expect(res).toEqual({
      wordsAdded: 0,
      wordsMerged: 2,
      sentencesAdded: 0,
      sanitizedUrlsCount: 0,
    });

    const words = await listWords();
    expect(words).toHaveLength(1);
    expect(words[0].senses).toHaveLength(3);
    expect(words[0].senses.map((s) => s.originalSentence)).toEqual([
      'Sentence A.',
      'Sentence B.',
      'Sentence C.',
    ]);

    const senseIds = words[0].senses.map((s) => s.senseId);
    expect(new Set(senseIds).size).toBe(3);
    expect(senseIds[0]).toBe('sense_shared');
    expect(senseIds[1]).not.toBe('sense_shared');
    expect(senseIds[2]).not.toBe('sense_shared');
    expect(senseIds[1]).not.toBe(senseIds[2]);
  });
});

describe('Markdown export escaping and safe link formatting (F-006)', () => {
  it('escapeMarkdownText and formatMarkdownSafeLink neutralize all Markdown injection vectors', () => {
    const escaped = escapeMarkdownText(
      'Click [evil](javascript:alert(1)) ![track](https://evil.test/x.png)\n# Heading *em* _u_ `code` <tag>',
    );
    expect(escaped).not.toContain('\n');
    expect(extractActiveMarkdownLinksAndImages(escaped)).toEqual([]);

    // Unsafe URL outputs literal escaped label with ZERO [...](...) syntax
    const unsafeLink = formatMarkdownSafeLink(
      'javascript:alert(1)',
      'Click [evil](javascript:alert(1)) ![track](https://evil.test/x.png)',
    );
    expect(extractActiveMarkdownLinksAndImages(unsafeLink)).toEqual([]);
    expect(unsafeLink).not.toMatch(/(?<!\\)\]\(/);

    // Safe URL with parentheses, spaces, and breakout attempt encodes destination cleanly
    const safeLink = formatMarkdownSafeLink(
      'https://example.com/path_(1) )![track](https://evil.test/x.png',
      'Click [evil](javascript:alert(1)) ![track](https://evil.test/x.png)',
    );
    const parsed = extractActiveMarkdownLinksAndImages(safeLink);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].isImage).toBe(false);
    expect(parsed[0].destination).toBe(
      'https://example.com/path_%281%29%20%29!%5Btrack%5D%28https://evil.test/x.png',
    );
    expect(parsed[0].destination).not.toMatch(/[()\s<>]/);
  });

  it('produces zero unescaped evil links or images across full word and sentence Markdown exports', () => {
    const evilTitle = 'Click [evil](javascript:alert(1)) ![track](https://evil.test/x.png)';
    const word = makeWord({
      displayWord: 'word ![w](https://evil.test/w.png)',
      senses: [
        {
          ...makeWord().senses[0],
          contextMeaning: 'meaning [m](javascript:alert(1))',
          nuanceNote: 'nuance ![n](https://evil.test/n.png)',
          originalSentence: 'orig [o](javascript:alert(2))',
          sourceUrl: 'https://example.com/doc_(1) test',
          sourceTitle: evilTitle,
          userNote: 'note ![u](https://evil.test/u.png)\n[ref]: javascript:alert(3)',
          followUpHistory: [
            { role: 'user', content: 'Q ![q](https://evil.test/q.png)', createdAt: 1 },
            { role: 'assistant', content: 'A [a](javascript:alert(4))', createdAt: 2 },
          ],
        },
        {
          ...makeWord().senses[0],
          senseId: 'sense_2',
          sourceUrl: 'javascript:alert(1)',
          sourceTitle: evilTitle,
        },
      ],
    });

    const sentence = makeSentence({
      sentence: 'Sent ![s](https://evil.test/s.png)',
      translation: 'Trans [t](javascript:alert(5))',
      sourceUrl: 'https://example.com/essay_(2) final',
      sourceTitle: evilTitle,
      userNote: 'Note [un](javascript:alert(6))',
      dissection: {
        coreTrunk: 'Core ![c](https://evil.test/c.png)',
        clauses: [
          {
            text: 'a` [cl](javascript:alert(7)) `b',
            role: 'role ![r](https://evil.test/r.png)',
            explanation: 'exp [e](javascript:alert(8))',
          },
        ],
        grammarPoints: ['gp ![gp](https://evil.test/gp.png)'],
      },
      extensions: {
        patterns: [
          {
            template: 'pat` ![pt](https://evil.test/pt.png) `end',
            explanation: 'pe [pe](javascript:alert(9))',
          },
        ],
        examples: [
          {
            en: 'en [en](javascript:alert(10))',
            zh: 'zh ![zh](https://evil.test/zh.png)',
          },
        ],
      },
    });

    const md = exportToMarkdown([word], [sentence]);
    const activeLinks = extractActiveMarkdownLinksAndImages(md);

    // Strictly ZERO images, and ONLY the 2 sanitized https://example.com/ links exist
    expect(activeLinks.filter((item) => item.isImage)).toEqual([]);
    expect(activeLinks.map((item) => item.destination)).toEqual([
      'https://example.com/doc_%281%29%20test',
      'https://example.com/essay_%282%29%20final',
    ]);
    // No reference-link definition line injected from userNote
    expect(md).not.toMatch(/^\[ref\]:/m);
  });

  it('escapes literal ampersands as &amp; in Markdown link destinations so HTML/CommonMark entity decoding preserves exact query URLs (Batch 1 F-006)', () => {
    const decodeHtmlEntities = (raw: string): string => {
      const textarea = document.createElement('textarea');
      textarea.innerHTML = raw;
      return textarea.value;
    };

    const queryUrl = 'https://example.com/path?a=1&copy=2&reg;=3';
    const mdLink = formatMarkdownSafeLink(queryUrl, 'Query Source');
    const parsed = extractActiveMarkdownLinksAndImages(mdLink);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].destination).toBe('https://example.com/path?a=1&amp;copy=2&amp;reg;=3');
    expect(decodeHtmlEntities(parsed[0].destination)).toBe(queryUrl);
    expect(decodeHtmlEntities(parsed[0].destination)).not.toContain('©');
    expect(decodeHtmlEntities(parsed[0].destination)).not.toContain('®');

    const numericEntityUrl = 'https://example.com/path?q=1&copy;=2&hex=&#x6a;';
    const mdNumericLink = formatMarkdownSafeLink(numericEntityUrl, 'Numeric Entity Source');
    const parsedNumeric = extractActiveMarkdownLinksAndImages(mdNumericLink);
    expect(parsedNumeric).toHaveLength(1);
    expect(parsedNumeric[0].destination).toBe(
      'https://example.com/path?q=1&amp;copy;=2&amp;hex=&amp;#x6a;',
    );
    expect(decodeHtmlEntities(parsedNumeric[0].destination)).toBe(numericEntityUrl);

    // Also verify anchor attribute parsing round-trips cleanly via DOM HTML parser
    const container = document.createElement('div');
    container.innerHTML = `<a href="${parsed[0].destination}">link</a>`;
    expect(container.querySelector('a')?.getAttribute('href')).toBe(queryUrl);
  });
});

describe('Strict v2 backup reconstruction, cachedPuzzles/imitations validation, and derived key bounds (Phase 4 F-002 / F-004)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  function makeValidPuzzle(sentenceId: string): SentencePuzzle {
    return {
      puzzleId: 'puz-valid-1',
      sentenceId,
      type: 'structure',
      prompt: 'Identify the main clause subject.',
      displaySentence: 'What makes the argument compelling is its restraint.',
      options: [
        { id: 'a', label: 'What makes the argument compelling', explanation: 'Nominal clause subject.' },
        { id: 'b', label: 'the argument', explanation: 'Object inside the clause.' },
      ],
      correctOptionId: 'a',
      hints: ['Find the linking verb is.', 'Look left of is.', 'The entire what-clause is subject.'],
      walkthrough: 'The whole what-clause acts as subject of is.',
    };
  }

  function makeValidV2Bundle(): ExportBundleV2 {
    const now = 1_700_000_000_000;
    const word = makeWord();
    const sense = word.senses[0];
    const sentence = makeSentence({
      cachedPuzzles: {
        structure: {
          puzzle: makeValidPuzzle('sent_fix_1'),
          generatedAt: now,
        },
      },
      imitations: [
        {
          id: 'imit-1',
          draft: 'What makes tests reliable is isolation.',
          feedback: 'Clear contrast structure.',
          createdAt: now,
        },
      ],
    });
    const fsrs = createInitialFsrsCard(now);

    const wordItem: ExportBundleV2['learningItems'][number] = {
      id: makeWordSenseItemId(word.id, sense.senseId),
      kind: 'word_sense',
      wordId: word.id,
      senseId: sense.senseId,
      senseOrder: 0,
      lemma: word.lemma,
      displayWord: word.displayWord,
      inflections: word.inflections,
      wordMuted: word.muted,
      sourceId: sense.sourceUrl,
      rawSourceUrl: sense.sourceUrl,
      sourceTitle: sense.sourceTitle,
      dedupeKey: makeWordSenseDedupeKey(word.lemma, sense.sourceUrl, sense.originalSentence),
      payload: {
        kind: 'word_sense',
        wordForm: sense.wordForm,
        ...(sense.phonetic !== undefined ? { phonetic: sense.phonetic } : {}),
        ...(sense.partOfSpeech !== undefined ? { partOfSpeech: sense.partOfSpeech } : {}),
        contextMeaning: sense.contextMeaning,
        nuanceNote: sense.nuanceNote,
        otherSenses: sense.otherSenses,
        distractors: sense.distractors,
        originalSentence: sense.originalSentence,
        surroundingParagraph: sense.surroundingParagraph,
        followUpHistory: sense.followUpHistory,
      },
      fsrs,
      masteryLevel: sense.masteryLevel,
      dueAt: fsrs.dueAt,
      muted: sense.muted,
      reviewCount: sense.encounterCount,
      createdAt: sense.createdAt,
      updatedAt: sense.updatedAt,
    };

    const sentenceItem: ExportBundleV2['learningItems'][number] = {
      id: makeSentenceItemId(sentence.id),
      kind: 'sentence',
      sentenceId: sentence.id,
      sourceId: sentence.sourceUrl,
      rawSourceUrl: sentence.sourceUrl,
      sourceTitle: sentence.sourceTitle,
      dedupeKey: makeSentenceDedupeKey(sentence.sourceUrl, sentence.sentence),
      payload: {
        kind: 'sentence',
        sentence: sentence.sentence,
        translation: sentence.translation,
        surroundingParagraph: sentence.surroundingParagraph,
        dissection: sentence.dissection,
        extensions: sentence.extensions,
        followUpHistory: sentence.followUpHistory,
      },
      fsrs,
      masteryLevel: sentence.masteryLevel,
      dueAt: fsrs.dueAt,
      muted: sentence.muted,
      reviewCount: sentence.reviewCount,
      cachedPuzzles: sentence.cachedPuzzles,
      imitations: sentence.imitations,
      createdAt: sentence.createdAt,
      updatedAt: sentence.updatedAt,
    };

    return {
      version: 2,
      exportedAt: now,
      words: [word],
      sentences: [sentence],
      learningItems: [wordItem, sentenceItem],
      learningSources: [],
      learningEvents: [],
    };
  }

  it('reconstructs v2 learningItems cleanly per-kind without spreading unknown untrusted properties', () => {
    const base = makeValidV2Bundle();
    const withExtraProps = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    const items = withExtraProps.learningItems as Array<Record<string, unknown>>;
    items[0].untrustedExtra = 'should-not-survive';
    (items[0].payload as Record<string, unknown>).payloadExtra = 'strip-me';
    items[1].untrustedSentenceExtra = 42;

    const res = validateExportBundleObject(withExtraProps);
    expect(res.ok).toBe(true);
    if (res.ok && res.value.bundle.version === 2) {
      const reconstructedWord = res.value.bundle.learningItems[0] as unknown as Record<string, unknown>;
      const reconstructedSent = res.value.bundle.learningItems[1] as unknown as Record<string, unknown>;
      expect('untrustedExtra' in reconstructedWord).toBe(false);
      expect('payloadExtra' in (reconstructedWord.payload as Record<string, unknown>)).toBe(false);
      expect('untrustedSentenceExtra' in reconstructedSent).toBe(false);
      expect(reconstructedSent.cachedPuzzles).toBeDefined();
      expect(reconstructedSent.imitations).toHaveLength(1);
    }
  });

  it('rejects v2 backups with malformed cachedPuzzles, malformed imitations, cross-kind fields, or mismatched derived keys before opening IDB', async () => {
    const valid = makeValidV2Bundle();

    // 1. cachedPuzzles is an array instead of a PuzzleType-keyed object
    const arrayPuzzles = structuredClone(valid);
    (arrayPuzzles.learningItems[1] as unknown as Record<string, unknown>).cachedPuzzles = [];
    expect(validateExportBundleObject(arrayPuzzles)).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    // 2. Missing/too few options
    const badOptions = structuredClone(valid);
    badOptions.learningItems[1].cachedPuzzles!.structure!.puzzle.options = [
      { id: 'a', label: 'Only one', explanation: 'Insufficient' },
    ];
    expect(validateExportBundleObject(badOptions)).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    // 3. Duplicate option IDs
    const dupOptionIds = structuredClone(valid);
    dupOptionIds.learningItems[1].cachedPuzzles!.structure!.puzzle.options = [
      { id: 'a', label: 'Opt 1', explanation: 'E1' },
      { id: 'a', label: 'Opt 2', explanation: 'E2' },
    ];
    expect(validateExportBundleObject(dupOptionIds)).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    // 4. correctOptionId does not match any option id
    const badCorrectOption = structuredClone(valid);
    badCorrectOption.learningItems[1].cachedPuzzles!.structure!.puzzle.correctOptionId = 'missing-opt';
    expect(validateExportBundleObject(badCorrectOption)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 5. puzzle.sentenceId mismatches sentenceItem.sentenceId
    const mismatchedPuzzleSentence = structuredClone(valid);
    mismatchedPuzzleSentence.learningItems[1].cachedPuzzles!.structure!.puzzle.sentenceId = 'other_sent';
    expect(validateExportBundleObject(mismatchedPuzzleSentence)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 6. Missing / short hints (must be 3 non-empty strings)
    const missingHints = structuredClone(valid);
    (missingHints.learningItems[1].cachedPuzzles!.structure!.puzzle as unknown as Record<string, unknown>).hints = [
      'only one',
      'only two',
    ];
    expect(validateExportBundleObject(missingHints)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 7. Malformed cachedPuzzles on bundle.sentences[0] is also rejected
    const badOnSentenceEntry = structuredClone(valid);
    badOnSentenceEntry.sentences[0].cachedPuzzles!.structure!.puzzle.correctOptionId = 'nonexistent';
    expect(validateExportBundleObject(badOnSentenceEntry)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 8. Malformed imitations (empty draft / negative createdAt / >50 entries)
    const emptyDraftImit = structuredClone(valid);
    emptyDraftImit.learningItems[1].imitations![0].draft = '   ';
    expect(validateExportBundleObject(emptyDraftImit)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const tooManyImits = structuredClone(valid);
    tooManyImits.learningItems[1].imitations = Array.from({ length: 51 }, (_, idx) => ({
      id: `imit-${idx}`,
      draft: `Draft ${idx}`,
      feedback: `Feedback ${idx}`,
      createdAt: 1_700_000_000_000 + idx,
    }));
    expect(validateExportBundleObject(tooManyImits)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    // 9. Mismatched derived primary key & cross-kind smuggling rejected
    const mismatchedId = structuredClone(valid);
    mismatchedId.learningItems[0].id = 'word_sense:wrong:id';
    expect(validateExportBundleObject(mismatchedId)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const crossKindField = structuredClone(valid);
    (crossKindField.learningItems[0] as unknown as Record<string, unknown>).cachedPuzzles =
      valid.learningItems[1].cachedPuzzles;
    expect(validateExportBundleObject(crossKindField)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 10. Oversized 2,049-char wordId or >12,300-char derived item.id fails with PAYLOAD_TOO_LARGE
    const oversizedDerivedId = structuredClone(valid);
    oversizedDerivedId.learningItems[0].id = `word_sense:${'x'.repeat(12300)}`;
    expect(validateExportBundleObject(oversizedDerivedId)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    await expect(importBundleFromJson(JSON.stringify(badCorrectOption))).rejects.toThrow();
    expect(await listLearningItems()).toHaveLength(0);
  });

  it('rejects ambiguous duplicate record identities across V1 and V2 bundles before opening IDB (Phase 4 F-002)', async () => {
    const v1Base: ExportBundle = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      words: [makeWord({ id: 'w-dup' })],
      sentences: [makeSentence({ id: 's-dup' })],
    };

    // 1. Duplicate word.id across words (V1)
    const dupWordV1: ExportBundle = {
      ...v1Base,
      words: [
        makeWord({ id: 'w-dup', lemma: 'alpha' }),
        makeWord({ id: 'w-dup', lemma: 'beta' }),
      ],
    };
    expect(validateExportBundleObject(dupWordV1)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 2. Duplicate senseId within a single word's senses (V1 & V2)
    const baseSense = makeWord().senses[0];
    const dupSenseV1: ExportBundle = {
      ...v1Base,
      words: [
        makeWord({
          id: 'w-sense-dup',
          senses: [
            { ...baseSense, senseId: 'same-sense', originalSentence: 'One.' },
            { ...baseSense, senseId: 'same-sense', originalSentence: 'Two.' },
          ],
        }),
      ],
    };
    expect(validateExportBundleObject(dupSenseV1)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 3. Duplicate sentence.id across sentences (V1)
    const dupSentenceV1: ExportBundle = {
      ...v1Base,
      sentences: [
        makeSentence({ id: 's-dup', sentence: 'First sentence.' }),
        makeSentence({ id: 's-dup', sentence: 'Second sentence.' }),
      ],
    };
    expect(validateExportBundleObject(dupSentenceV1)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // V2 duplicates
    const validV2 = makeValidV2Bundle();

    // 4. Duplicate word.id / sentence.id in V2
    const dupWordV2 = structuredClone(validV2);
    dupWordV2.words.push(makeWord({ id: validV2.words[0].id, lemma: 'other' }));
    expect(validateExportBundleObject(dupWordV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const dupSentV2 = structuredClone(validV2);
    dupSentV2.sentences.push(makeSentence({ id: validV2.sentences[0].id, sentence: 'Another.' }));
    expect(validateExportBundleObject(dupSentV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 5. Duplicate learningItems[].id (word_sense and sentence) in V2
    const dupItemWordV2 = structuredClone(validV2);
    dupItemWordV2.learningItems.push(structuredClone(validV2.learningItems[0]));
    expect(validateExportBundleObject(dupItemWordV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const dupItemSentV2 = structuredClone(validV2);
    dupItemSentV2.learningItems.push(structuredClone(validV2.learningItems[1]));
    expect(validateExportBundleObject(dupItemSentV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 6. Duplicate learningSources[].id in V2
    const dupSourceV2 = structuredClone(validV2);
    dupSourceV2.learningSources = [
      {
        id: 'https://example.com/article',
        normalizedUrl: 'https://example.com/article',
        title: 'Title 1',
        itemCount: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: 'https://example.com/article',
        normalizedUrl: 'https://example.com/article',
        title: 'Title 2',
        itemCount: 2,
        createdAt: 1,
        updatedAt: 3,
      },
    ];
    expect(validateExportBundleObject(dupSourceV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 7. Duplicate learningEvents[].id in V2
    const dupEventV2 = structuredClone(validV2);
    const sampleEvt = {
      id: 'event:dup-evt',
      itemId: validV2.learningItems[1].id,
      targetType: 'sentence' as const,
      targetId: validV2.sentences[0].id,
      senseId: null,
      puzzleType: 'structure',
      hintsUsed: 0,
      solved: true,
      rating: 4 as const,
      reviewedAt: 1_700_000_000_000,
    };
    dupEventV2.learningEvents = [sampleEvt, { ...sampleEvt, reviewedAt: 1_700_000_000_100 }];
    expect(validateExportBundleObject(dupEventV2)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    await expect(importBundleFromJson(JSON.stringify(dupItemWordV2))).rejects.toThrow();
    expect(await listLearningItems()).toHaveLength(0);
  });

  it('accepts userDraft compatibility alias on V2 imitation records, canonicalizes to draft, and rejects conflicting draft/userDraft (Phase 4 F-010)', () => {
    const baseV2 = makeValidV2Bundle();

    // 1. userDraft only -> accepted and canonicalized into draft
    const userDraftOnly = JSON.parse(JSON.stringify(baseV2)) as Record<string, unknown>;
    const sentItem = (userDraftOnly.learningItems as Array<Record<string, unknown>>)[1];
    sentItem.imitations = [
      {
        id: 'imit-alias-1',
        userDraft: 'What makes APIs ergonomic is consistency.',
        feedback: 'Natural contrast.',
        createdAt: 1_700_000_000_500,
      },
    ];
    const aliasRes = validateExportBundleObject(userDraftOnly);
    expect(aliasRes.ok).toBe(true);
    if (aliasRes.ok && aliasRes.value.bundle.version === 2) {
      const imits = aliasRes.value.bundle.learningItems[1].imitations!;
      expect(imits).toEqual([
        {
          id: 'imit-alias-1',
          draft: 'What makes APIs ergonomic is consistency.',
          feedback: 'Natural contrast.',
          createdAt: 1_700_000_000_500,
        },
      ]);
      expect('userDraft' in (imits[0] as unknown as Record<string, unknown>)).toBe(false);
    }

    // 2. Matching draft + userDraft -> accepted and canonicalized
    const matchingBoth = JSON.parse(JSON.stringify(baseV2)) as Record<string, unknown>;
    (matchingBoth.learningItems as Array<Record<string, unknown>>)[1].imitations = [
      {
        id: 'imit-alias-2',
        draft: 'Same draft text.',
        userDraft: 'Same draft text.',
        feedback: 'Feedback.',
        createdAt: 1_700_000_000_600,
      },
    ];
    expect(validateExportBundleObject(matchingBoth).ok).toBe(true);

    // 3. Conflicting draft vs userDraft -> rejected
    const conflictingBoth = JSON.parse(JSON.stringify(baseV2)) as Record<string, unknown>;
    (conflictingBoth.learningItems as Array<Record<string, unknown>>)[1].imitations = [
      {
        id: 'imit-alias-3',
        draft: 'Draft version A.',
        userDraft: 'Draft version B.',
        feedback: 'Feedback.',
        createdAt: 1_700_000_000_700,
      },
    ];
    expect(validateExportBundleObject(conflictingBoth)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 4. Empty or oversized userDraft -> rejected
    const emptyAlias = JSON.parse(JSON.stringify(baseV2)) as Record<string, unknown>;
    (emptyAlias.learningItems as Array<Record<string, unknown>>)[1].imitations = [
      {
        id: 'imit-alias-4',
        userDraft: '   ',
        feedback: 'Feedback.',
        createdAt: 1_700_000_000_800,
      },
    ];
    expect(validateExportBundleObject(emptyAlias)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    const oversizedAlias = JSON.parse(JSON.stringify(baseV2)) as Record<string, unknown>;
    (oversizedAlias.learningItems as Array<Record<string, unknown>>)[1].imitations = [
      {
        id: 'imit-alias-5',
        userDraft: 'x'.repeat(MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS + 1),
        feedback: 'Feedback.',
        createdAt: 1_700_000_000_900,
      },
    ];
    expect(validateExportBundleObject(oversizedAlias)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
  });

  it('shares MAX_REVIEW_HINTS_USED=100 between RECORD_SENTENCE_REVIEW and V2 learningEvents, validates SAVE_SENTENCE_IMITATION, and returns boolean from saveSentencePuzzle', async () => {
    // 1. Shared hintsUsed bound = 100
    expect(
      validateRuntimeRequest({
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: 'sent_fix_1',
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 100,
      }).ok,
    ).toBe(true);
    expect(
      validateRuntimeRequest({
        type: 'RECORD_SENTENCE_REVIEW',
        sentenceId: 'sent_fix_1',
        solved: true,
        puzzleType: 'structure',
        hintsUsed: 101,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    const v2HintsOk = makeValidV2Bundle();
    v2HintsOk.learningEvents = [
      {
        id: 'event:hints-100',
        itemId: v2HintsOk.learningItems[1].id,
        targetType: 'sentence',
        targetId: v2HintsOk.sentences[0].id,
        senseId: null,
        puzzleType: 'structure',
        hintsUsed: 100,
        solved: true,
        rating: 2,
        reviewedAt: 1_700_000_000_000,
      },
    ];
    expect(validateExportBundleObject(v2HintsOk).ok).toBe(true);

    const v2HintsTooHigh = structuredClone(v2HintsOk);
    v2HintsTooHigh.learningEvents[0].hintsUsed = 101;
    expect(validateExportBundleObject(v2HintsTooHigh)).toMatchObject({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });

    // 2. SAVE_SENTENCE_IMITATION inbound runtime message validation
    const validSaveImit = validateRuntimeRequest({
      type: 'SAVE_SENTENCE_IMITATION',
      sentenceId: 'id_'.padEnd(2048, 's'),
      draft: 'd'.repeat(4000),
      feedback: 'f'.repeat(16000),
    });
    expect(validSaveImit.ok).toBe(true);
    if (validSaveImit.ok && validSaveImit.value.type === 'SAVE_SENTENCE_IMITATION') {
      expect(validSaveImit.value.draft).toHaveLength(4000);
      expect(validSaveImit.value.feedback).toHaveLength(16000);
    }

    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: '   ',
        draft: 'Valid draft.',
        feedback: 'Valid feedback.',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: 's_1',
        draft: '   ',
        feedback: 'Valid feedback.',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: 's_1',
        draft: 'Valid draft.',
        feedback: '',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: 's_'.padEnd(2049, 'x'),
        draft: 'Valid draft.',
        feedback: 'Valid feedback.',
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: 's_1',
        draft: 'd'.repeat(4001),
        feedback: 'Valid feedback.',
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SENTENCE_IMITATION',
        sentenceId: 's_1',
        draft: 'Valid draft.',
        feedback: 'f'.repeat(16001),
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    // 3. saveSentencePuzzle boolean return (false when missing, true when persisted)
    const missingSaved = await saveSentencePuzzle('missing-sent-id', makeValidPuzzle('missing-sent-id'));
    expect(missingSaved).toBe(false);

    const { entry } = await upsertSentence({
      sentence: 'Explicit boolean return prevents silent no-op puzzle writes.',
      translation: '显式布尔返回值可防止静默丢弃题目缓存。',
      surroundingParagraph: 'Context.',
      sourceUrl: 'https://example.com/puzzle-ret',
      sourceTitle: 'Puzzle Return',
      dissection: { coreTrunk: 'Return prevents no-op.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    const persisted = await saveSentencePuzzle(entry.id, makeValidPuzzle(entry.id));
    expect(persisted).toBe(true);
  });

  it('validates derived Unicode sourceId/normalizedUrl bounds (up to 24,576 chars) while rejecting >24,576-char source IDs and round-tripping 240+ CJK URL backups (Phase 4 F-013)', async () => {
    const unicodeUrl250 = `https://example.com/docs/${'汉'.repeat(250)}`;
    const maxUnicodeUrl = `https://example.com/${'字'.repeat(2048 - 'https://example.com/'.length)}`;
    expect(unicodeUrl250.length).toBeLessThanOrEqual(2048);
    expect(maxUnicodeUrl).toHaveLength(2048);

    // 1. Runtime save accepts both 250-CJK and full 2,048-char CJK URLs
    const upsert250 = validateRuntimeRequest({
      type: 'UPSERT_SENTENCE',
      input: {
        sentence: 'Unicode URL runtime save check.',
        translation: 'Unicode URL 保存校验。',
        surroundingParagraph: 'Context.',
        sourceUrl: unicodeUrl250,
        sourceTitle: '中文文档',
        dissection: { coreTrunk: 'Check.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
    });
    expect(upsert250.ok).toBe(true);

    const upsertMax = validateRuntimeRequest({
      type: 'UPSERT_SENTENCE',
      input: {
        sentence: 'Max Unicode URL runtime save check.',
        translation: '极限 Unicode URL 保存校验。',
        surroundingParagraph: 'Context.',
        sourceUrl: maxUnicodeUrl,
        sourceTitle: '极限中文文档',
        dissection: { coreTrunk: 'Check.', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
      },
    });
    expect(upsertMax.ok).toBe(true);

    // 2. Full round-trip: save sentence with 250+ CJK chars -> export V2 -> reset -> validate -> import
    await upsertSentence({
      sentence: 'Percent-encoded sourceId exceeds 2048 chars for valid <=2048-char CJK URLs.',
      translation: '合法 <=2048 字符的中文 URL 经百分号编码后 sourceId 会超过 2048 字符。',
      surroundingParagraph: 'Context.',
      sourceUrl: unicodeUrl250,
      sourceTitle: '中文文档 250',
      dissection: { coreTrunk: 'sourceId exceeds 2048 chars.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    const expectedSourceId = normalizePageUrl(unicodeUrl250);
    expect(expectedSourceId.length).toBeGreaterThan(2048);

    const exportedV2 = await exportLearningBundleV2(1_700_000_005_000);
    const exportedJson = JSON.stringify(exportedV2);
    expect(validateExportBundleJson(exportedJson).ok).toBe(true);

    await resetDbForTest();
    const restored = await importBundleFromJson(exportedJson);
    expect(restored).toEqual({
      wordsAdded: 0,
      wordsMerged: 0,
      sentencesAdded: 1,
      sanitizedUrlsCount: 0,
    });
    const sentencesAfterRestore = await listSentences();
    expect(sentencesAfterRestore).toHaveLength(1);
    expect(sentencesAfterRestore[0].sourceUrl).toBe(unicodeUrl250);
    const sourcesAfterRestore = await listLearningSources();
    expect(sourcesAfterRestore).toHaveLength(1);
    expect(sourcesAfterRestore[0].id).toBe(expectedSourceId);
    expect(sourcesAfterRestore[0].normalizedUrl).toBe(expectedSourceId);

    // 3. Derived bound boundary: accepts 24,576 chars and rejects 24,577 chars with PAYLOAD_TOO_LARGE
    const derived24576 = `https://example.com/${'a'.repeat(24576 - 'https://example.com/'.length)}`;
    const derived24577 = `https://example.com/${'a'.repeat(24577 - 'https://example.com/'.length)}`;
    expect(derived24576).toHaveLength(24576);
    expect(derived24577).toHaveLength(24577);

    const boundaryValid = makeValidV2Bundle();
    boundaryValid.learningItems[1].sourceId = derived24576;
    boundaryValid.learningSources = [
      {
        id: derived24576,
        normalizedUrl: derived24576,
        title: 'Boundary Source',
        itemCount: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ];
    expect(validateExportBundleObject(boundaryValid).ok).toBe(true);

    const oversizedItemSourceId = structuredClone(boundaryValid);
    oversizedItemSourceId.learningItems[1].sourceId = derived24577;
    expect(validateExportBundleObject(oversizedItemSourceId)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    const oversizedSourceId = structuredClone(boundaryValid);
    oversizedSourceId.learningSources[0].id = derived24577;
    expect(validateExportBundleObject(oversizedSourceId)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });

    const oversizedNormalizedUrl = structuredClone(boundaryValid);
    oversizedNormalizedUrl.learningSources[0].normalizedUrl = derived24577;
    expect(validateExportBundleObject(oversizedNormalizedUrl)).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
    });
  });
});
