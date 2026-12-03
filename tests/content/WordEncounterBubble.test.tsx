import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { WordEncounterBubble } from '../../src/content/components/WordEncounterBubble';
import type { TabWordView } from '../../src/shared/types/messages';

const wordView1: TabWordView = {
  wordId: 'w1',
  senseId: 's1',
  displayWord: 'address',
  phonetic: '/əˈdres/',
  partOfSpeech: 'v.',
  contextMeaning: '处理；应对（问题）',
  nuanceNote: '正面回应并采取行动',
  distractors: [
    { meaning: '回避；搁置', distinctionNote: '方向相反，address 强调正视处理。' },
    { meaning: '宣称；主张', distinctionNote: '仅停留在口头表态。' },
    { meaning: '核实；审计', distinctionNote: '仅限查证，不涵盖解决。' },
  ],
  masteryLevel: 1,
  isSavedOnCurrentOrigin: false,
  encounterToken: 'enc_tok_1',
};

const wordView2: TabWordView = {
  wordId: 'w1',
  senseId: 's2',
  displayWord: 'address',
  phonetic: '/ˈædres/',
  partOfSpeech: 'n.',
  contextMeaning: '正式演讲；致辞',
  nuanceNote: '用于公开正式场合致辞',
  distractors: [
    { meaning: '日常闲聊', distinctionNote: '语气过于随意。' },
    { meaning: '书面备忘录', distinctionNote: 'address 偏向口头演讲。' },
    { meaning: '辩论反驳', distinctionNote: '并非对抗性质。' },
  ],
  masteryLevel: 2,
  isSavedOnCurrentOrigin: true,
  encounterToken: 'enc_tok_2',
};

describe('WordEncounterBubble (calm zero-LLM similar-meaning puzzle)', () => {
  it('renders 4 similar-meaning choices without timers/combos, confirms calmly on solve, and leaks zero cross-origin links or sentences', () => {
    const onSolved = vi.fn();
    const onMissed = vi.fn();
    const onReExplainWithAi = vi.fn();

    render(
      <WordEncounterBubble
        wordView={wordView1}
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

    // Solve calmly
    fireEvent.click(screen.getByRole('button', { name: '处理；应对（问题）' }));
    expect(onSolved).toHaveBeenCalledWith('w1', 's1');
    expect(screen.getByText(/想起来了/)).toBeInTheDocument();
    expect(screen.getByText(/正面回应并采取行动/)).toBeInTheDocument();

    // Zero cross-origin original encounter card or raw links leaked into webpage DOM
    expect(screen.queryByText(/初次相遇卡片/)).not.toBeInTheDocument();
    expect(document.querySelector('a')).toBeNull();

    // Polysemy fallback triggers AI re-explain
    fireEvent.click(screen.getByRole('button', { name: /让 AI 按当前语境重讲/ }));
    expect(onReExplainWithAi).toHaveBeenCalledWith(
      'addressed',
      'Leaders finally addressed the underlying flaw.',
    );
  });

  it('shows calm distinction explanation on miss with contextMeaning and nuanceNote, zero penalty', () => {
    const onMissed = vi.fn();

    render(
      <WordEncounterBubble
        wordView={wordView2}
        encounterSentence="Her address lasted twenty minutes."
        wordForm="address"
        anchorRect={{ top: 100, left: 100, bottom: 120, right: 160, width: 60, height: 20 } as DOMRect}
        onSolved={vi.fn()}
        onMissed={onMissed}
        onReExplainWithAi={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '正式演讲；致辞' })).toBeInTheDocument();

    // Pick a distractor -> calm distinction note, zero penalty
    fireEvent.click(screen.getByRole('button', { name: '日常闲聊' }));
    expect(onMissed).toHaveBeenCalledWith('w1', 's2');
    expect(screen.getByText(/语气过于随意/)).toBeInTheDocument();
    expect(screen.getByText(/本条记录的语境释义为/)).toBeInTheDocument();
    expect(screen.getAllByText('正式演讲；致辞')).toHaveLength(2);
    expect(screen.getByText(/用于公开正式场合致辞/)).toBeInTheDocument();
    expect(screen.queryByText(/初次相遇卡片/)).not.toBeInTheDocument();
    expect(document.querySelector('a')).toBeNull();
  });
});
