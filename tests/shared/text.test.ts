import { describe, it, expect } from 'vitest';
import {
  classifySelection,
  normalizeLemma,
  isEnglishText,
  truncateContextAround,
} from '../../src/shared/utils/text';

describe('text utilities', () => {
  it('classifies 1-3 words without clause punctuation as word, longer or punctuated clauses as sentence', () => {
    expect(classifySelection('nuance')).toBe('word');
    expect(classifySelection('take into account')).toBe('word');
    expect(classifySelection('Although it seemed simple, the argument failed.')).toBe('sentence');
    expect(classifySelection('a phrase with four words')).toBe('sentence');
    expect(classifySelection('wait, what?')).toBe('sentence');
  });

  it('normalizes lemmas and detects English vs Chinese paragraphs', () => {
    expect(normalizeLemma('  "Addressing," ')).toBe('addressing');
    expect(isEnglishText('This paragraph explains how browsers isolate extensions.')).toBe(true);
    expect(isEnglishText('这是一段纯中文内容，不需要翻译。')).toBe(false);
    expect(isEnglishText('2026-12-01 12:00')).toBe(false);
  });

  it('truncates long context centered around the selected target within maxChars', () => {
    const longPara = 'A'.repeat(500) + 'TARGET_PHRASE' + 'B'.repeat(500);
    const ctx = truncateContextAround(longPara, 'TARGET_PHRASE', 200);
    expect(ctx.length).toBeLessThanOrEqual(210);
    expect(ctx).toContain('TARGET_PHRASE');
  });
});
