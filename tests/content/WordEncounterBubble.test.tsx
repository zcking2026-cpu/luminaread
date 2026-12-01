import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { WordEncounterBubble } from '../../src/content/components/WordEncounterBubble';
import type { WordEntry, WordSense } from '../../src/shared/types/models';

const sense1: WordSense = {
  senseId: 's1',
  wordForm: 'addressed',
  phonetic: '/əˈdres/',
  partOfSpeech: 'v.',
  contextMeaning: '处理；应对（问题）',
  nuanceNote: '正面回应并采取行动',
  otherSenses: ['演讲'],
  distractors: [
    { meaning: '回避；搁置', distinctionNote: '方向相反，address 强调正视处理。' },
    { meaning: '宣称；主张', distinctionNote: '仅停留在口头表态。' },
    { meaning: '核实；审计', distinctionNote: '仅限查证，不涵盖解决。' },
  ],
  originalSentence: 'The team must address the bottleneck early.',
  surroundingParagraph: 'The team must address the bottleneck early.',
  sourceUrl: 'https://example.com/a',
  sourceTitle: 'Engineering Essay',
  followUpHistory: [],
  masteryLevel: 1,
  encounterCount: 1,
  muted: false,
  createdAt: 1000,
  updatedAt: 1000,
};

const sense2: WordSense = {
  ...sense1,
  senseId: 's2',
  wordForm: 'address',
  partOfSpeech: 'n.',
  contextMeaning: '正式演讲；致辞',
  distractors: [
    { meaning: '日常闲聊', distinctionNote: '语气过于随意。' },
    { meaning: '书面备忘录', distinctionNote: 'address 偏向口头演讲。' },
    { meaning: '辩论反驳', distinctionNote: '并非对抗性质。' },
  ],
  originalSentence: 'Her inaugural address was deeply calm.',
  sourceUrl: 'https://example.com/b',
  sourceTitle: 'Keynote Notes',
};

const multiSenseWord: WordEntry = {
  id: 'w1',
  lemma: 'address',
  displayWord: 'address',
  inflections: ['address', 'addressed'],
  senses: [sense1, sense2],
  muted: false,
  createdAt: 1000,
  updatedAt: 1000,
};

describe('WordEncounterBubble (calm zero-LLM similar-meaning puzzle)', () => {
  it('renders 4 similar-meaning choices without timers/combos, confirms calmly on solve, and reveals original encounter card', () => {
    const onSolved = vi.fn();
    const onMissed = vi.fn();
    const onReExplainWithAi = vi.fn();

    render(
      <WordEncounterBubble
        word={multiSenseWord}
        initialSense={sense1}
        encounterSentence="Leaders finally addressed the underlying flaw."
        wordForm="addressed"
        anchorRect={{ top: 100, left: 100, bottom: 120, right: 160, width: 60, height: 20 } as DOMRect}
        onSolved={onSolved}
        onMissed={onMissed}
        onReExplainWithAi={onReExplainWithAi}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/结合这句语境，回想一下它在这里最贴近的意思/)).toBeInTheDocument();
    expect(screen.queryByText(/倒计时|Combo|扣分/)).not.toBeInTheDocument();

    // 4 choices rendered
    expect(screen.getByRole('button', { name: '处理；应对（问题）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '回避；搁置' })).toBeInTheDocument();

    // Multi-sense switcher present with zero LLM calls
    expect(screen.getByText(/已收录 2 个语境义项/)).toBeInTheDocument();

    // Solve calmly
    fireEvent.click(screen.getByRole('button', { name: '处理；应对（问题）' }));
    expect(onSolved).toHaveBeenCalledWith('w1', 's1');
    expect(screen.getByText(/想起来了/)).toBeInTheDocument();
    expect(screen.getByText(/The team must address the bottleneck early\./)).toBeInTheDocument();

    // Polysemy fallback triggers AI re-explain
    fireEvent.click(screen.getByRole('button', { name: /让 AI 按当前语境重讲/ }));
    expect(onReExplainWithAi).toHaveBeenCalledTimes(1);
  });

  it('shows calm distinction explanation on miss and allows switching between saved senses', () => {
    const onMissed = vi.fn();

    render(
      <WordEncounterBubble
        word={multiSenseWord}
        initialSense={sense1}
        encounterSentence="Her address lasted twenty minutes."
        wordForm="address"
        anchorRect={{ top: 100, left: 100, bottom: 120, right: 160, width: 60, height: 20 } as DOMRect}
        onSolved={vi.fn()}
        onMissed={onMissed}
        onReExplainWithAi={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Switch to 2nd saved sense without calling LLM
    fireEvent.click(screen.getByRole('button', { name: /查看另一义项/ }));
    expect(screen.getByRole('button', { name: '正式演讲；致辞' })).toBeInTheDocument();

    // Pick a distractor -> calm distinction note, zero penalty
    fireEvent.click(screen.getByRole('button', { name: '日常闲聊' }));
    expect(onMissed).toHaveBeenCalledWith('w1', 's2');
    expect(screen.getByText(/语气过于随意/)).toBeInTheDocument();
    expect(screen.getByText(/Her inaugural address was deeply calm\./)).toBeInTheDocument();
  });
});
