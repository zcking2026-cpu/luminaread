import { describe, it, expect } from 'vitest';
import {
  classifySelection,
  normalizeLemma,
  isEnglishText,
  isTranslatableTableCellText,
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

  it('detects translatable single-word and short table cells while filtering numbers, acronyms, and code tokens', () => {
    // Positive: single-word headers, values, short phrases, and prose mentioning inline code
    expect(isTranslatableTableCellText('Behaviour')).toBe(true);
    expect(isTranslatableTableCellText('BEHAVIOUR')).toBe(true);
    expect(isTranslatableTableCellText('Name')).toBe(true);
    expect(isTranslatableTableCellText('Type')).toBe(true);
    expect(isTranslatableTableCellText('Enabled')).toBe(true);
    expect(isTranslatableTableCellText('Low')).toBe(true);
    expect(isTranslatableTableCellText('High')).toBe(true);
    expect(isTranslatableTableCellText('Yes')).toBe(true);
    expect(isTranslatableTableCellText('No')).toBe(true);
    expect(isTranslatableTableCellText('On')).toBe(true);
    expect(isTranslatableTableCellText('Read-only')).toBe(true);
    expect(isTranslatableTableCellText('Read/Write')).toBe(true);
    expect(isTranslatableTableCellText('Best For')).toBe(true);
    expect(isTranslatableTableCellText('Temperature Range')).toBe(true);
    expect(isTranslatableTableCellText('Step 1')).toBe(true);
    expect(isTranslatableTableCellText('Uses maxTokens=512 with v2.1 endpoints')).toBe(true);

    // Negative: pure numbers/ranges, IPs, URLs/paths, acronyms, code identifiers, flags, units, Chinese
    expect(isTranslatableTableCellText('')).toBe(false);
    expect(isTranslatableTableCellText('0.0 - 0.3')).toBe(false);
    expect(isTranslatableTableCellText('1.5+')).toBe(false);
    expect(isTranslatableTableCellText('10.0.0.5')).toBe(false);
    expect(isTranslatableTableCellText('SSH')).toBe(false);
    expect(isTranslatableTableCellText('TCP')).toBe(false);
    expect(isTranslatableTableCellText('HTTP')).toBe(false);
    expect(isTranslatableTableCellText('HTTP/2')).toBe(false);
    expect(isTranslatableTableCellText('JSON')).toBe(false);
    expect(isTranslatableTableCellText('API')).toBe(false);
    expect(isTranslatableTableCellText('ID')).toBe(false);
    expect(isTranslatableTableCellText('IP')).toBe(false);
    expect(isTranslatableTableCellText('OK')).toBe(false);
    expect(isTranslatableTableCellText('N/A')).toBe(false);
    expect(isTranslatableTableCellText('maxTokens')).toBe(false);
    expect(isTranslatableTableCellText('getMaxTokens')).toBe(false);
    expect(isTranslatableTableCellText('snake_case')).toBe(false);
    expect(isTranslatableTableCellText('user_profile_name')).toBe(false);
    expect(isTranslatableTableCellText('--verbose')).toBe(false);
    expect(isTranslatableTableCellText('--max-tokens 512')).toBe(false);
    expect(isTranslatableTableCellText('index.ts')).toBe(false);
    expect(isTranslatableTableCellText('50ms')).toBe(false);
    expect(isTranslatableTableCellText('v2.1')).toBe(false);
    expect(isTranslatableTableCellText('/etc/hosts')).toBe(false);
    expect(isTranslatableTableCellText('https://example.com')).toBe(false);
    expect(isTranslatableTableCellText('温度范围')).toBe(false);
  });

  it('truncates long context centered around the selected target within maxChars', () => {
    const longPara = 'A'.repeat(500) + 'TARGET_PHRASE' + 'B'.repeat(500);
    const ctx = truncateContextAround(longPara, 'TARGET_PHRASE', 200);
    expect(ctx.length).toBeLessThanOrEqual(210);
    expect(ctx).toContain('TARGET_PHRASE');
  });
});
