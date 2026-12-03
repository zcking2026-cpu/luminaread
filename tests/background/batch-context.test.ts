import { describe, it, expect } from 'vitest';
import { buildEffectiveBatchContext } from '../../src/background/batch-context';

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
});
