import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { resetDbForTest } from '../../src/storage/db';
import { upsertWordSense } from '../../src/storage/word-repo';
import { upsertSentence } from '../../src/storage/sentence-repo';
import { NotebookView } from '../../src/study/components/NotebookView';

describe('NotebookView', () => {
  beforeEach(async () => {
    await resetDbForTest();
    await upsertWordSense({
      lemma: 'address',
      displayWord: 'address',
      wordForm: 'addressed',
      inflections: ['addressed'],
      partOfSpeech: 'v.',
      contextMeaning: '处理；应对',
      nuanceNote: '强调正面解决',
      otherSenses: ['演讲'],
      distractors: [{ meaning: '回避', distinctionNote: '相反' }],
      originalSentence: 'They addressed the gap.',
      surroundingParagraph: 'They addressed the gap quickly.',
      sourceUrl: 'https://example.com/shared',
      sourceTitle: 'Shared Essay',
    });
    await upsertWordSense({
      lemma: 'address',
      displayWord: 'address',
      wordForm: 'address',
      inflections: ['address'],
      partOfSpeech: 'n.',
      contextMeaning: '正式致辞',
      nuanceNote: '公开演讲',
      otherSenses: [],
      distractors: [],
      originalSentence: 'A brief address opened the conference.',
      surroundingParagraph: 'A brief address opened the conference.',
      sourceUrl: 'https://example.com/other',
      sourceTitle: 'Other Essay',
    });
    await upsertSentence({
      sentence: 'What makes the book endure is not its scale, but its honesty.',
      translation: '让这本书历久弥新的不是体量，而是坦诚。',
      surroundingParagraph: 'What makes the book endure is not its scale, but its honesty.',
      sourceUrl: 'https://example.com/shared',
      sourceTitle: 'Shared Essay',
      dissection: {
        coreTrunk: 'What makes the book endure is not X, but Y.',
        clauses: [{ text: 'What makes the book endure', role: '主语从句', explanation: '整句主语' }],
        grammarPoints: ['not A, but B'],
      },
      extensions: {
        patterns: [{ template: 'What makes X endure is not A, but B.', explanation: '对比强调' }],
        examples: [{ en: 'What makes work joyful is not speed, but care.', zh: '让工作愉悦的不是速度，而是用心。' }],
      },
    });
  });

  it('groups multi-sense words, switches to sentences and article views, filters by search, and invokes practice callback', async () => {
    const onPracticeSentence = vi.fn();
    render(<NotebookView onPracticeSentence={onPracticeSentence} />);

    // Words sub-view shows grouped lemma with 2 senses
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
      expect(screen.getByText(/2 个语境义项/)).toBeInTheDocument();
      expect(screen.getByText(/处理；应对/)).toBeInTheDocument();
      expect(screen.getByText(/正式致辞/)).toBeInTheDocument();
    });

    // Switch to sentences view
    fireEvent.click(screen.getByRole('button', { name: /长难句本/ }));
    expect(
      screen.getByText('What makes the book endure is not its scale, but its honesty.'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /针对此句出题复习/ }));
    expect(onPracticeSentence).toHaveBeenCalledTimes(1);

    // Switch to article view -> groups word sense + sentence under Shared Essay
    fireEvent.click(screen.getByRole('button', { name: /按文章浏览/ }));
    expect(screen.getByText('Shared Essay')).toBeInTheDocument();
    expect(screen.getByText(/1 个生词义项 · 1 条长难句/)).toBeInTheDocument();

    // Search filters cleanly
    const search = screen.getByPlaceholderText(/搜索单词/);
    fireEvent.change(search, { target: { value: 'Other Essay' } });
    expect(screen.getByText('Other Essay')).toBeInTheDocument();
    expect(screen.queryByText('Shared Essay')).not.toBeInTheDocument();
  });

  it('shows clear error when importing invalid JSON backup', async () => {
    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
    });

    const fileInput = screen.getByLabelText(/导入 JSON 备份/);
    const badFile = new File(['{bad json'], 'backup.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [badFile] } });

    await waitFor(() => {
      expect(screen.getByText(/导入失败/)).toBeInTheDocument();
    });
  });
});
