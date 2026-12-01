import { describe, it, expect, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { upsertWordSense, listWords } from '../../src/storage/word-repo';
import { upsertSentence, listSentences } from '../../src/storage/sentence-repo';
import {
  exportToMarkdown,
  exportToJson,
  parseImportJson,
  importBundle,
} from '../../src/shared/utils/export';

describe('export and import utilities', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('exports Markdown with multi-sense words and sentence dissections and round-trips JSON backup', async () => {
    await upsertWordSense({
      lemma: 'nuance',
      displayWord: 'nuance',
      wordForm: 'nuances',
      inflections: ['nuances'],
      contextMeaning: '细微差别',
      nuanceNote: '常用于语意、语气或艺术层次的细微变化',
      otherSenses: [],
      distractors: [{ meaning: '明显冲突', distinctionNote: '程度太强' }],
      originalSentence: 'She captured every nuance of the speech.',
      surroundingParagraph: 'She captured every nuance of the speech.',
      sourceUrl: 'https://example.com/a',
      sourceTitle: 'Reading Notes',
    });

    await upsertSentence({
      sentence: 'Rarely have such modest tools yielded such lasting insight.',
      translation: '如此朴素的工具竟能带来如此深远的洞察，实属罕见。',
      surroundingParagraph: 'Rarely have such modest tools yielded such lasting insight.',
      sourceUrl: 'https://example.com/b',
      sourceTitle: 'Craft Essay',
      dissection: {
        coreTrunk: 'Such modest tools have rarely yielded such lasting insight.',
        clauses: [{ text: 'Rarely have...', role: '部分倒装', explanation: '否定副词提前引起倒装' }],
        grammarPoints: ['否定副词句首部分倒装'],
      },
      extensions: {
        patterns: [{ template: 'Rarely have X yielded Y.', explanation: '书面强调稀缺性' }],
        examples: [{ en: 'Rarely have we seen such calm focus.', zh: '我们很少见到如此冷静的专注。' }],
      },
    });

    const words = await listWords();
    const sentences = await listSentences();

    const md = exportToMarkdown(words, sentences);
    expect(md).toContain('# LuminaRead 英语学习记录');
    expect(md).toContain('## 生词本');
    expect(md).toContain('nuance');
    expect(md).toContain('细微差别');
    expect(md).toContain('https://example.com/a');
    expect(md).toContain('## 长难句本');
    expect(md).toContain('Rarely have such modest tools yielded such lasting insight.');
    expect(md).toContain('否定副词句首部分倒装');

    const json = exportToJson({ version: 1, exportedAt: 123456, words, sentences });
    const parsed = parseImportJson(json);
    expect(parsed.words).toHaveLength(1);
    expect(parsed.sentences).toHaveLength(1);

    await resetDbForTest();
    const res = await importBundle(parsed);
    expect(res).toEqual({ wordsImported: 1, sentencesImported: 1 });
    expect(await listWords()).toHaveLength(1);
    expect(await listSentences()).toHaveLength(1);
  });

  it('throws clear error on invalid import JSON', () => {
    expect(() => parseImportJson('not valid json')).toThrow(/JSON/i);
    expect(() => parseImportJson('{"foo": 1}')).toThrow(/格式/);
  });
});
