import { describe, it, expect } from 'vitest';
import { buildEffectiveBatchContext } from '../../src/background/batch-context';
import { MAX_BATCH_CONTEXT_CHARS } from '../../src/shared/validation/limits';

describe('buildEffectiveBatchContext', () => {
  it('returns undefined when no DOM context or cached gap exists', () => {
    expect(buildEffectiveBatchContext(undefined, ['Para 1', 'Para 2'], [0, 1])).toBeUndefined();
    expect(buildEffectiveBatchContext('   ', ['Para 1'], [0])).toBeUndefined();
    expect(buildEffectiveBatchContext('[Heading] Intro', ['Para 1'], [])).toBeUndefined();
  });

  it('preserves DOM contextBefore directly when all batch items are missing', () => {
    const domCtx = '[Heading] Chain-of-Thought\n[Prev] Break problems into intermediate steps.';
    expect(buildEffectiveBatchContext(domCtx, ['This method improves accuracy.'], [0])).toBe(domCtx);
  });

  it('merges DOM headings, cached leading blocks, cached Chinese continuity, and extracted terms', () => {
    const domCtx =
      '[Heading] Prompting Techniques\n[Prev] Very old paragraph before the batch.\n[Prev] Another older paragraph.\n[Terms] Temperature => 温度';
    const allTexts = [
      'One-shot prompting provides a single worked example before the real task.',
      'This method improves accuracy while keeping one-shot prompts short.',
    ];
    const cachedMap = [
      '[[hl]]单示例提示[[/hl]]（One-shot）是在真正提问前先给模型看 1 个完整例子。',
      undefined,
    ];
    const effective = buildEffectiveBatchContext(domCtx, allTexts, [1], cachedMap);
    expect(effective).toContain('[Heading] Prompting Techniques');
    expect(effective).toContain('[Prev] Another older paragraph.');
    expect(effective).toContain(
      '[Prev] One-shot prompting provides a single worked example before the real task.',
    );
    expect(effective).toContain(
      '[Prev ZH] 单示例提示（One-shot）是在真正提问前先给模型看 1 个完整例子。',
    );
    expect(effective).toContain('[Terms] One-shot => 单示例提示; Temperature => 温度');
    expect(effective).not.toContain('Very old paragraph');
  });

  it('adds [Before Pk] anchors for interior cached blocks separating missing items', () => {
    const allTexts = [
      'Intro paragraph.',
      'Temperature controls randomness when selecting the next token.',
      'Setting it above 1.2 reduces coherence.',
    ];
    const effective = buildEffectiveBatchContext(undefined, allTexts, [0, 2]);
    expect(effective).toBe(
      '[Before P2] Temperature controls randomness when selecting the next token.',
    );
  });

  it('enforces maxChars budget cleanly', () => {
    const longCtx = `[Heading] Overview\n[Prev] ${'word '.repeat(200)}`;
    const effective = buildEffectiveBatchContext(longCtx, ['Next'], [0], undefined, 180);
    expect(effective).toBeDefined();
    expect(effective!.length).toBeLessThanOrEqual(180);
    expect(effective).toContain('[Heading] Overview');
  });

  it('synthesizes all 5 bounded layers (<= 1,300 chars) and never lets inferred DOM/cached terms override authoritative resolvedTerms', () => {
    const domCtx = [
      '[Heading] Exploitation Primitives',
      `[Prev] ${'Preceding details '.repeat(35)}`,
      '[Terms] Zero-Day => 零日攻击; Token => 临时口令; InferredOnly => 仅推断',
    ].join('\n');
    const allTexts = [
      'Cached antecedent explains how zero-day bugs bypass token verification.',
      'Exploit chains trigger privilege escalation via zero-day and token reuse.',
      'Middle cached bridge paragraph.',
      'Final missing block mentions zero-day again.',
    ];
    const cachedMap: Record<number, string> = {
      0: '前置段落提到了零日漏洞（Zero-Day）以及令牌（Token）和额外概念（ExtraConcept）。',
      2: '中间缓冲段说明了额外机制（BridgeTerm）。',
    };

    const effective = buildEffectiveBatchContext(
      domCtx,
      allTexts,
      [1, 3],
      cachedMap,
      undefined,
      {
        layers: {
          articleDomain: 'cybersecurity',
          pageTopic: 'Modern Kernel Hardening',
          sectionPath: 'Kernel Security > Mitigations > Control Flow',
          sectionHeading: 'Mitigation Overview',
          userPreferenceNote: 'Keep identifiers in backticks untouched',
        },
        resolvedTerms: [
          { en: 'Zero-Day', zh: '权威零日漏洞' },
          { en: 'Token', zh: '权威访问令牌' },
          { en: 'Privilege Escalation', zh: '权限提升' },
        ],
      },
    );

    expect(effective).toBeDefined();
    expect(effective!.length).toBeLessThanOrEqual(MAX_BATCH_CONTEXT_CHARS);

    const lines = effective!.split('\n');
    const pageIdx = lines.findIndex((l) => l.startsWith('[Page]'));
    const headingIdx = lines.findIndex((l) => l.startsWith('[Heading]'));
    const sectionIdx = lines.findIndex((l) => l.startsWith('[Section]'));
    const prevIdx = lines.findIndex((l) => l.startsWith('[Prev]'));
    const prevZhIdx = lines.findIndex((l) => l.startsWith('[Prev ZH]'));
    const beforeIdx = lines.findIndex((l) => l.startsWith('[Before P2]'));
    const termsIdx = lines.findIndex((l) => l.startsWith('[Terms]'));
    const prefIdx = lines.findIndex((l) => l.startsWith('[Pref]'));

    expect(pageIdx).toBeGreaterThanOrEqual(0);
    expect(headingIdx).toBeGreaterThan(pageIdx);
    expect(sectionIdx).toBeGreaterThan(headingIdx);
    expect(prevIdx).toBeGreaterThan(sectionIdx);
    expect(prevZhIdx).toBeGreaterThan(prevIdx);
    expect(beforeIdx).toBeGreaterThan(prevZhIdx);
    expect(termsIdx).toBeGreaterThan(beforeIdx);
    expect(prefIdx).toBeGreaterThan(termsIdx);

    expect(effective).toContain('[Page] 领域: cybersecurity | 主题: Modern Kernel Hardening');
    expect(effective).toContain('[Section] Kernel Security > Mitigations > Control Flow');
    expect(effective).toContain('[Heading] Exploitation Primitives');
    expect(effective).toContain('[Heading] Mitigation Overview');
    expect(effective).toContain('[Pref] Keep identifiers in backticks untouched');

    // Authoritative resolvedTerms MUST win over conflicting DOM [Terms] and cached extracted terms!
    const termsLine = lines[termsIdx];
    expect(termsLine).toContain('Zero-Day => 权威零日漏洞');
    expect(termsLine).toContain('Token => 权威访问令牌');
    expect(termsLine).toContain('Privilege Escalation => 权限提升');
    expect(termsLine).not.toContain('零日攻击');
    expect(termsLine).not.toContain('临时口令');
    expect(termsLine).not.toContain('Zero-Day => 零日漏洞');
    expect(termsLine).not.toContain('Token => 令牌');
  });
});
