import { describe, it, expect } from 'vitest';
import {
  extractTermPairs,
  formatTermsContextLine,
  selectRelevantTerms,
} from '../../src/shared/utils/glossary';

describe('glossary terminology helpers', () => {
  it('extracts established Chinese-English concept pairs (including plain-Chinese numeral phrases) while filtering acronyms paired with generic nouns', () => {
    const zh =
      '通过[[hl]]单示例提示[[/hl]]（One-shot Prompting）和温度（Temperature）参数，配合检索增强生成（RAG），把 22 端口（SSH）的日志（10.0.0.5）整理清楚，就像给 1 个例子的提示法（One-shot）一样好懂。';
    const pairs = extractTermPairs(zh);
    expect(pairs).toEqual([
      { en: 'One-shot Prompting', zh: '单示例提示' },
      { en: 'Temperature', zh: '温度' },
      { en: 'RAG', zh: '检索增强生成' },
      { en: 'One-shot', zh: '给 1 个例子的提示法' },
    ]);
  });

  it('prioritizes terms mentioned in the current batch and formats a compact [Terms] line', () => {
    const glossary = new Map([
      ['temperature', { en: 'Temperature', zh: '温度' }],
      ['one-shot', { en: 'One-shot', zh: '单示例' }],
      ['token', { en: 'Token', zh: '词元' }],
    ]);
    const selected = selectRelevantTerms(glossary, ['Later we reuse one-shot examples for triage.'], 2);
    expect(selected[0]).toEqual({ en: 'One-shot', zh: '单示例' });
    expect(formatTermsContextLine(selected)).toContain('[Terms] One-shot => 单示例');
  });
});
