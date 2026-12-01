import { describe, it, expect } from 'vitest';
import {
  buildFollowUpMessages,
  buildQuickTranslateMessages,
  buildSectionedBatchMessages,
} from '../../src/llm/prompts';
import { META_DELIMITER } from '../../src/shared/utils/stream-parser';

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

  it('buildQuickTranslateMessages includes text, paragraph, auto EN↔ZH direction, and clean translation-only instruction', () => {
    const messages = buildQuickTranslateMessages({
      text: 'ephemeral restraint',
      paragraph: 'Its strength lies in its ephemeral restraint.',
      sourceTitle: 'Essay on Craft',
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');

    const sys = messages[0].content;
    expect(sys).toContain('简体中文');
    expect(sys).toMatch(/英文|英语|English/i);
    expect(sys).toMatch(/只输出|仅输出|ONLY/i);
    expect(sys).not.toContain(META_DELIMITER);

    const usr = messages[1].content;
    expect(usr).toContain('ephemeral restraint');
    expect(usr).toContain('Its strength lies in its ephemeral restraint.');
    expect(usr).toContain('Essay on Craft');
  });

  it('buildSectionedBatchMessages formats <<<P1>>>..<<<Pn>>> sections with compact instructions', () => {
    const messages = buildSectionedBatchMessages(
      ['First **important** API note.', 'Second MITRE ATT&CK paragraph.'],
      'Security Brief',
    );
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('<<<P1>>>');
    expect(messages[0].content).toContain('<<<Pk>>>');
    expect(messages[0].content).toContain('**bold**');
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toContain('Security Brief');
    expect(messages[1].content).toContain('<<<P1>>>\nFirst **important** API note.');
    expect(messages[1].content).toContain('<<<P2>>>\nSecond MITRE ATT&CK paragraph.');
  });
});
