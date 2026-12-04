import { describe, it, expect, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import { upsertWordSense, listWords } from '../../src/storage/word-repo';
import { upsertSentence, listSentences } from '../../src/storage/sentence-repo';
import {
  exportToMarkdown,
  exportToJson,
  formatMarkdownSafeLink,
  parseImportJson,
} from '../../src/shared/utils/export';
import { importBundle } from '../../src/storage/notebook-import-repo';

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

  it('escapes adversarial Markdown in word and sentence exports and encodes parentheses/spaces in link destinations', async () => {
    const adversarialTitle =
      'Click [evil](javascript:alert(1)) ![track](https://evil.test/x.png) <img src=x>';
    const trickyUrl = 'https://example.com/articles/doc_(v2) part [1]';

    await upsertWordSense({
      lemma: 'resilient',
      displayWord: 'resilient [bad](javascript:alert(2))',
      wordForm: 'resilient',
      inflections: ['resilient'],
      contextMeaning: '有韧性的 ![img](https://evil.test/m.png)',
      nuanceNote: '语境说明 [link](javascript:alert(3))',
      otherSenses: ['[sense](javascript:alert(4))'],
      distractors: [],
      originalSentence: 'A resilient system resists ![track](https://evil.test/s.png) injection.',
      surroundingParagraph: 'A resilient system resists injection.',
      sourceUrl: trickyUrl,
      sourceTitle: adversarialTitle,
    });

    await upsertSentence({
      sentence: 'Even when titles include [evil](javascript:alert(5)), Markdown stays safe.',
      translation: '即使标题包含 ![track](https://evil.test/t.png) 也不会注入。',
      surroundingParagraph: 'Context.',
      sourceUrl: trickyUrl,
      sourceTitle: adversarialTitle,
      dissection: {
        coreTrunk: 'Markdown stays safe [x](javascript:alert(6))',
        clauses: [
          {
            text: 'clause` [evil](javascript:alert(7)) `end',
            role: '让步状语 [r](javascript:alert(8))',
            explanation: '解释 ![p](https://evil.test/c.png)',
          },
        ],
        grammarPoints: ['语法点 [g](javascript:alert(9))'],
      },
      extensions: {
        patterns: [
          {
            template: 'Even when `X` ![img](https://evil.test/p.png)',
            explanation: '句型说明 [e](javascript:alert(10))',
          },
        ],
        examples: [
          {
            en: 'Example [ex](javascript:alert(11))',
            zh: '例句 ![ex](https://evil.test/ex.png)',
          },
        ],
      },
    });

    const words = await listWords();
    const sentences = await listSentences();
    const md = exportToMarkdown(words, sentences);

    // Strip valid CommonMark multi-backtick inline code spans (e.g., ``...``) first;
    // any breakout from a code span would leave stray links/images outside.
    const mdWithoutCodeSpans = md.replace(/(`+)(?:(?!\1)[^\r\n])*\1/g, '');

    // Verify backtick-bearing clause/pattern payloads stayed safely fenced inside double backticks
    expect(md).toContain('``clause` [evil](javascript:alert(7)) `end``');
    expect(md).toContain('``Even when `X` ![img](https://evil.test/p.png)``');

    // Unescaped Markdown link/image regex outside code spans
    const unescapedInlineLinks = Array.from(
      mdWithoutCodeSpans.matchAll(/(?<!\\)(!?)(?<!\\)\[((?:\\.|[^\\\]])*)\]\(([^)\r\n]*)\)/g),
    );

    // Exactly two links should exist: the safe source link for the word and the safe source link for the sentence
    expect(unescapedInlineLinks).toHaveLength(2);
    for (const match of unescapedInlineLinks) {
      const [, bang, , dest] = match;
      expect(bang).toBe('');
      expect(dest).toBe('https://example.com/articles/doc_%28v2%29%20part%20%5B1%5D');
      expect(dest).not.toMatch(/[()\s<>]/);
    }

    // No unescaped image syntax or javascript: link destination anywhere outside code spans
    expect(mdWithoutCodeSpans).not.toMatch(/(?<!\\)!\[/);
    expect(mdWithoutCodeSpans).not.toMatch(/(?<!\\)\]\(javascript:/i);
    expect(mdWithoutCodeSpans).not.toMatch(/(?<!\\)\]\(https:\/\/evil\.test/i);
  });

  it('escapes ampersands as &amp; in Markdown link destinations so CommonMark/HTML renderers decode back to the exact URL (Batch 1 F-006)', async () => {
    const queryUrl = 'https://example.com/path?a=1&copy=2&reg;=3';
    const expectedEncodedDest = 'https://example.com/path?a=1&amp;copy=2&amp;reg;=3';

    expect(formatMarkdownSafeLink(queryUrl, 'Query Article')).toBe(
      `[Query Article](${expectedEncodedDest})`,
    );

    await upsertWordSense({
      lemma: 'entity',
      displayWord: 'entity',
      wordForm: 'entity',
      inflections: ['entities'],
      contextMeaning: '实体',
      nuanceNote: '测试链接中的 & 转义',
      otherSenses: [],
      distractors: [],
      originalSentence: 'HTML entities must not corrupt query strings.',
      surroundingParagraph: 'HTML entities must not corrupt query strings.',
      sourceUrl: queryUrl,
      sourceTitle: 'Query Article',
    });

    const words = await listWords();
    const md = exportToMarkdown(words, []);
    expect(md).toContain(`[Query Article](${expectedEncodedDest})`);

    const match = md.match(/\[Query Article\]\(([^)\r\n]+)\)/);
    expect(match).not.toBeNull();
    const serializedDest = match![1];
    expect(serializedDest).toBe(expectedEncodedDest);

    // Decode serialized Markdown destination through the browser HTML entity decoder
    const decoder = document.createElement('textarea');
    decoder.innerHTML = serializedDest;
    expect(decoder.value).toBe(queryUrl);
    expect(decoder.value).not.toContain('©');
    expect(decoder.value).not.toContain('®');
  });
});
