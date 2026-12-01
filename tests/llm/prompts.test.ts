import { describe, it, expect } from 'vitest';
import { buildFollowUpMessages } from '../../src/llm/prompts';

describe('LLM prompts role alternation', () => {
  it('buildFollowUpMessages never produces consecutive user messages (strict Jinja / Anthropic compatibility)', () => {
    const firstTurn = buildFollowUpMessages({
      mode: 'word',
      targetText: 'restraint',
      paragraph: 'Its strength lies in its restraint.',
      sourceTitle: 'Essay',
      history: [],
      question: '这里和 control 有什么区别？',
    });

    expect(firstTurn[0].role).toBe('system');
    expect(firstTurn[0].content).toContain('restraint');
    expect(firstTurn.slice(1).map((m) => m.role)).toEqual(['user']);

    const multiTurn = buildFollowUpMessages({
      mode: 'sentence',
      targetText: 'What makes it work is restraint.',
      paragraph: 'What makes it work is restraint.',
      sourceTitle: 'Essay',
      history: [
        { role: 'user', content: '主语是什么？', createdAt: 1 },
        { role: 'assistant', content: '主语从句 What makes it work。', createdAt: 2 },
      ],
      question: '能举个类似例句吗？',
    });

    const roles = multiTurn.slice(1).map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'user']);
  });
});
