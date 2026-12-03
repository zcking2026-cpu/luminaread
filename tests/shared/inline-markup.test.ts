import { describe, it, expect } from 'vitest';
import {
  parseSafeInlineMarkup,
  stripSafeInlineMarkup,
} from '../../src/shared/utils/inline-markup';

describe('inline-markup (safe [[hl]] + **bold** linear parser)', () => {
  it('parses **bold**, [[hl]]highlight[[/hl]], and 1-level nesting', () => {
    expect(parseSafeInlineMarkup('先检查 **防火墙日志**，重点是 [[hl]]禁用 SSH 密码登录[[/hl]]。')).toEqual([
      { type: 'text', value: '先检查 ' },
      { type: 'bold', value: '防火墙日志' },
      { type: 'text', value: '，重点是 ' },
      { type: 'highlight', value: '禁用 SSH 密码登录' },
      { type: 'text', value: '。' },
    ]);

    expect(parseSafeInlineMarkup('**[[hl]]核心警告[[/hl]]** 必须立即处理')).toEqual([
      { type: 'highlight', value: '核心警告', bold: true },
      { type: 'text', value: ' 必须立即处理' },
    ]);

    expect(parseSafeInlineMarkup('[[hl]]必须 **立即封禁** 该来源 IP[[/hl]]')).toEqual([
      { type: 'highlight', value: '必须 ' },
      { type: 'highlight', value: '立即封禁', bold: true },
      { type: 'highlight', value: ' 该来源 IP' },
    ]);
  });

  it('preserves literal repeated equality operators (==, ===) verbatim in streaming, final, and copy', () => {
    const codeExprs = [
      '当条件 a == b && c == d 成立时触发告警。',
      '比较 x==1 && y==2 或 status === 200。',
      '输出 [[hl]]核心结论[[/hl]] 且满足 a == b && c == d。',
    ];

    expect(parseSafeInlineMarkup(codeExprs[0], { streaming: false })).toEqual([
      { type: 'text', value: codeExprs[0] },
    ]);
    expect(parseSafeInlineMarkup(codeExprs[0], { streaming: true })).toEqual([
      { type: 'text', value: codeExprs[0] },
    ]);
    expect(stripSafeInlineMarkup(codeExprs[0])).toBe(codeExprs[0]);

    expect(parseSafeInlineMarkup(codeExprs[1])).toEqual([
      { type: 'text', value: codeExprs[1] },
    ]);
    expect(stripSafeInlineMarkup(codeExprs[1])).toBe(codeExprs[1]);

    expect(parseSafeInlineMarkup(codeExprs[2])).toEqual([
      { type: 'text', value: '输出 ' },
      { type: 'highlight', value: '核心结论' },
      { type: 'text', value: ' 且满足 a == b && c == d。' },
    ]);
    expect(stripSafeInlineMarkup(codeExprs[2])).toBe('输出 核心结论 且满足 a == b && c == d。');
  });

  it('supports reversible escapes (\\[[hl]], \\\\[[hl]]) and keeps backtick inline code spans opaque', () => {
    const escaped = '文档示例：\\[[hl]]literal\\[[/hl]] 与 \\\\[[hl]]raw\\\\[[/hl]]';
    expect(parseSafeInlineMarkup(escaped)).toEqual([
      { type: 'text', value: '文档示例：[[hl]]literal[[/hl]] 与 \\[[hl]]raw\\[[/hl]]' },
    ]);
    expect(stripSafeInlineMarkup(escaped)).toBe(
      '文档示例：[[hl]]literal[[/hl]] 与 \\[[hl]]raw\\[[/hl]]',
    );

    const codeSpan = '运行 `[[hl]]**not-bold**[[/hl]]` 查看输出，重点是 [[hl]]阻断入侵[[/hl]]。';
    expect(parseSafeInlineMarkup(codeSpan)).toEqual([
      { type: 'text', value: '运行 `[[hl]]**not-bold**[[/hl]]` 查看输出，重点是 ' },
      { type: 'highlight', value: '阻断入侵' },
      { type: 'text', value: '。' },
    ]);
    expect(stripSafeInlineMarkup(codeSpan)).toBe(
      '运行 `[[hl]]**not-bold**[[/hl]]` 查看输出，重点是 阻断入侵。',
    );
  });

  it('suppresses trailing partial highlight tags and renders active open highlights while streaming, and strips orphaned markers on finalization', () => {
    for (const tail of ['[', '[[', '[[h', '[[hl', '[[hl]', '\\', '\\[', '\\[[', '\\[[h']) {
      expect(parseSafeInlineMarkup(`关键提示：${tail}`, { streaming: true })).toEqual([
        { type: 'text', value: '关键提示：' },
      ]);
    }

    expect(parseSafeInlineMarkup('重点是 [[hl]]禁用密码登录', { streaming: true })).toEqual([
      { type: 'text', value: '重点是 ' },
      { type: 'highlight', value: '禁用密码登录' },
    ]);

    for (const closeTail of ['[', '[[', '[[/', '[[/h', '[[/hl', '[[/hl]']) {
      expect(
        parseSafeInlineMarkup(`重点是 [[hl]]禁用密码登录${closeTail}`, { streaming: true }),
      ).toEqual([
        { type: 'text', value: '重点是 ' },
        { type: 'highlight', value: '禁用密码登录' },
      ]);
    }

    // Finalization strips orphaned unclosed/stray markers without losing prose
    expect(parseSafeInlineMarkup('截断输出 [[hl]]关键结论未闭合', { streaming: false })).toEqual([
      { type: 'text', value: '截断输出 关键结论未闭合' },
    ]);
    expect(parseSafeInlineMarkup('多余结束标记 [[/hl]] 继续输出', { streaming: false })).toEqual([
      { type: 'text', value: '多余结束标记  继续输出' },
    ]);
  });

  it('preserves literal [[hl]] and \\[[hl]] verbatim when enableHighlights is false (legacy pre-feature cache entries)', () => {
    const legacy = '旧版缓存提到 [[hl]]example[[/hl]] 与 \\[[hl]]raw\\[[/hl]] 以及 **加粗**。';
    expect(parseSafeInlineMarkup(legacy, { enableHighlights: false })).toEqual([
      { type: 'text', value: '旧版缓存提到 [[hl]]example[[/hl]] 与 \\[[hl]]raw\\[[/hl]] 以及 ' },
      { type: 'bold', value: '加粗' },
      { type: 'text', value: '。' },
    ]);
    expect(stripSafeInlineMarkup(legacy, { enableHighlights: false })).toBe(
      '旧版缓存提到 [[hl]]example[[/hl]] 与 \\[[hl]]raw\\[[/hl]] 以及 加粗。',
    );
  });

  it('treats HTML/script payloads as plain text tokens (zero HTML interpretation)', () => {
    const xss = '注意 [[hl]]<img src=x onerror=alert(1)>[[/hl]] 漏洞';
    expect(parseSafeInlineMarkup(xss)).toEqual([
      { type: 'text', value: '注意 ' },
      { type: 'highlight', value: '<img src=x onerror=alert(1)>' },
      { type: 'text', value: ' 漏洞' },
    ]);
  });

  it('enforces the 120-char highlight span cap and strips delimiters cleanly when exceeded', () => {
    const exact120 = 'a'.repeat(120);
    expect(parseSafeInlineMarkup(`[[hl]]${exact120}[[/hl]]`)).toEqual([
      { type: 'highlight', value: exact120 },
    ]);

    const over121 = 'a'.repeat(121);
    expect(parseSafeInlineMarkup(`[[hl]]${over121}[[/hl]]`)).toEqual([
      { type: 'text', value: over121 },
    ]);
    expect(parseSafeInlineMarkup(`前文 [[hl]]${over121}[[/hl]] 后文`)).toEqual([
      { type: 'text', value: `前文 ${over121} 后文` },
    ]);
  });

  it('handles repeated unmatched orphan [[hl]] and ** markers deterministically in linear time', () => {
    expect(parseSafeInlineMarkup('[[hl]]'.repeat(2000) + 'tail')).toEqual([
      { type: 'text', value: 'tail' },
    ]);

    expect(
      parseSafeInlineMarkup('[[hl]]x'.repeat(2000) + ' '.repeat(121) + '[[hl]]ok[[/hl]]'),
    ).toEqual([
      { type: 'text', value: 'x'.repeat(2000) + ' '.repeat(121) },
      { type: 'highlight', value: 'ok' },
    ]);

    // When orphan openers fall within the 120-char span cap of a trailing [[/hl]], the first in-range opener captures it deterministically
    expect(parseSafeInlineMarkup('[[hl]]x'.repeat(2000) + '[[hl]]ok[[/hl]]')).toEqual([
      { type: 'text', value: 'x'.repeat(1984) },
      { type: 'highlight', value: 'x'.repeat(16) + 'ok' },
    ]);

    expect(parseSafeInlineMarkup('[[hl]]**[[/hl]]'.repeat(2000))).toEqual([
      { type: 'highlight', value: '**'.repeat(2000) },
    ]);
  });

  it('ignores backtick-enclosed and escaped [[/hl]] when matching a real closing [[/hl]]', () => {
    expect(parseSafeInlineMarkup('[[hl]]prefix `[[/hl]]` suffix[[/hl]]')).toEqual([
      { type: 'highlight', value: 'prefix `[[/hl]]` suffix' },
    ]);
    expect(parseSafeInlineMarkup('[[hl]]prefix `[[/hl]]` suffix')).toEqual([
      { type: 'text', value: 'prefix `[[/hl]]` suffix' },
    ]);
    expect(
      parseSafeInlineMarkup('[[hl]]escaped \\[[/hl]] and \\\\[[/hl]] end[[/hl]]'),
    ).toEqual([
      { type: 'highlight', value: 'escaped [[/hl]] and \\[[/hl]] end' },
    ]);
  });
});
