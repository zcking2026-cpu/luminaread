import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { handleRuntimeMessage } from '../../src/background/router';
import { makeWordSenseItemId } from '../../src/shared/types/learning';
import type { WordEntry } from '../../src/shared/types/models';
import { resetDbForTest } from '../../src/storage/db';
import { saveSentenceImitation, saveSentencePuzzle } from '../../src/storage/learning-repo';
import { listReviewLogs } from '../../src/storage/review-log-repo';
import { getSentenceById, upsertSentence } from '../../src/storage/sentence-repo';
import { upsertWordSense } from '../../src/storage/word-repo';
import { PuzzleStudio } from '../../src/study/components/PuzzleStudio';
import type { StreamDonePayload, StreamRequest } from '../../src/shared/types/messages';
import type { SentencePuzzle } from '../../src/shared/types/puzzle';

const EXT_ID = 'luminaread-test-ext-id';
const TRUSTED_STUDY_SENDER: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/study.html#puzzle`,
  frameId: 0,
  tab: { id: 902, url: `chrome-extension://${EXT_ID}/study.html#puzzle` } as chrome.tabs.Tab,
};

const samplePuzzle: SentencePuzzle = {
  puzzleId: 'puz_1',
  sentenceId: 'sent_1',
  type: 'structure',
  prompt: '这句话真正的主语核心是什么？',
  displaySentence: 'What makes the argument compelling is not its novelty, but its restraint.',
  options: [
    { id: 'a', label: 'What makes the argument compelling（整个主语从句）', explanation: '正确，is 是全句主系动词。' },
    { id: 'b', label: 'the argument', explanation: '它只是主语从句内部的宾语。' },
    { id: 'c', label: 'its novelty', explanation: '这是表语中被否定的部分。' },
  ],
  correctOptionId: 'a',
  hints: [
    '先在句中找唯一不受从句约束的主谓/主系动词。',
    '主系动词 is 之前的整段由 what 引导，整体充当主语。',
    '核心主干为：[What makes the argument compelling] is not X, but Y。',
  ],
  walkthrough: '定位全句主系动词 is 后，前后主表结构立刻清晰。',
};

describe('PuzzleStudio (calm AI sentence thinking puzzles)', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    sendMessageMock = vi.fn(async (req: unknown) =>
      handleRuntimeMessage(req, TRUSTED_STUDY_SENDER),
    );
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (path: string) => `chrome-extension://${EXT_ID}/${path}`,
        sendMessage: sendMessageMock,
      },
    });
  });

  it('shows calm empty state when no complex sentences are saved yet', async () => {
    render(<PuzzleStudio openStream={vi.fn()} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(/还没有收藏长难句/)).toBeInTheDocument();
      expect(screen.getByText(/Alt\+Q/)).toBeInTheDocument();
    });
  });

  it('supports 3-level progressive hints, calm solving without timers, and optional imitation sandbox', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: {
        coreTrunk: '[What makes...] is not X, but Y',
        clauses: [{ text: 'What makes the argument compelling', role: '主语从句', explanation: '主语' }],
        grammarPoints: ['not A, but B'],
      },
      extensions: {
        patterns: [{ template: 'What makes X compelling is not A, but B.', explanation: '对比强调' }],
        examples: [],
      },
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    const onRecordReview = vi.fn().mockResolvedValue(undefined);

    render(
      <PuzzleStudio
        openStream={openStream}
        onOpenSettings={vi.fn()}
        onRecordReview={onRecordReview}
      />,
    );

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });
    expect(openStream.mock.calls[0][0].kind).toBe('GENERATE_PUZZLE');

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: entry.id },
      });
    });

    expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    expect(screen.queryByText(/倒计时|Combo|扣分/)).not.toBeInTheDocument();

    // Progressive 3-level hints
    const hintBtn = screen.getByRole('button', { name: /给一点线索/ });
    fireEvent.click(hintBtn);
    expect(screen.getByText(/先在句中找唯一不受从句约束/)).toBeInTheDocument();

    fireEvent.click(hintBtn);
    expect(screen.getByText(/主系动词 is 之前的整段/)).toBeInTheDocument();

    fireEvent.click(hintBtn);
    expect(screen.getByText(/核心主干为/)).toBeInTheDocument();

    // Solve calmly
    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );
    await waitFor(() => {
      expect(onRecordReview).toHaveBeenCalledWith(entry.id, true, 'structure', 3);
    });
    expect(screen.getByText(/定位全句主系动词 is 后/)).toBeInTheDocument();

    // Optional imitation sandbox (collapsed by default, expandable)
    const imitationSummary = screen.getByText(/顺手试写一句（可选）/);
    fireEvent.click(imitationSummary);

    const textarea = screen.getByPlaceholderText(/试着用相似的句式/);
    fireEvent.change(textarea, {
      target: { value: 'What makes a walk refreshing is not its distance, but its quiet.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));

    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0].kind).toBe('IMITATION_FEEDBACK');

    act(() => {
      activeHandlers!.onDone({ fullProse: '结构运用非常自然，quiet 作名词也很地道。' });
    });
    expect(screen.getByText(/结构运用非常自然/)).toBeInTheDocument();
  });

  it('records sentence review atomically through background RECORD_SENTENCE_REVIEW RPC with clientOpId when onRecordReview is omitted', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onDataChanged = vi.fn();

    render(
      <PuzzleStudio
        openStream={openStream}
        onOpenSettings={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: entry.id },
      });
    });

    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'RECORD_SENTENCE_REVIEW',
          sentenceId: entry.id,
          solved: true,
          puzzleType: 'structure',
          hintsUsed: 0,
          clientOpId: expect.any(String),
        }),
      );
      expect(onDataChanged).toHaveBeenCalledTimes(1);
    });

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetType).toBe('sentence');
    expect(logs[0].targetId).toBe(entry.id);
    expect(logs[0].id).toMatch(/^op:review_/);
  });

  it('keeps pending review on RECORD_SENTENCE_REVIEW failure and retries with the exact same clientOpId', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let reviewAttempts = 0;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'RECORD_SENTENCE_REVIEW') {
        reviewAttempts += 1;
        if (reviewAttempts === 1) {
          return { ok: false, error: '后台暂不可用', code: 'NETWORK_ERROR' };
        }
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onDataChanged = vi.fn();

    render(
      <PuzzleStudio
        openStream={openStream}
        onOpenSettings={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: entry.id },
      });
    });

    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );

    await waitFor(() => {
      const alertBanner = screen.getByRole('alert');
      expect(alertBanner).toHaveClass('study-notice', 'study-notice--warn');
      expect(alertBanner).toHaveTextContent('后台暂不可用');
      expect(screen.getByRole('button', { name: '重试保存复习记录' })).toBeInTheDocument();
    });
    expect(onDataChanged).not.toHaveBeenCalled();
    expect(await listReviewLogs()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '重试保存复习记录' }));

    await waitFor(() => {
      expect(onDataChanged).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重试保存复习记录' })).not.toBeInTheDocument();
    });

    const reviewCalls = sendMessageMock.mock.calls
      .map((call) => call[0] as { type?: string; clientOpId?: string })
      .filter((req) => req.type === 'RECORD_SENTENCE_REVIEW');
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[0].clientOpId).toEqual(expect.any(String));
    expect(reviewCalls[0].clientOpId!.length).toBeGreaterThan(0);
    expect(reviewCalls[1].clientOpId).toBe(reviewCalls[0].clientOpId);

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetType).toBe('sentence');
    expect(logs[0].targetId).toBe(entry.id);
    expect(logs[0].id).toBe(`op:${reviewCalls[0].clientOpId}`);
  });

  it('retains a deferred failed review across advancing to the next sentence and retries with the same clientOpId', async () => {
    const { entry: firstEntry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    const { entry: secondEntry } = await upsertSentence({
      sentence: 'What sustains curiosity is not certainty, but attentive doubt.',
      translation: '维系好奇心的不是笃定，而是专注的怀疑。',
      surroundingParagraph: 'What sustains curiosity is not certainty, but attentive doubt.',
      sourceUrl: 'https://example.com/curiosity',
      sourceTitle: 'On Curiosity',
      dissection: { coreTrunk: '[What sustains...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let resolveFirstReview: ((res: unknown) => void) | null = null;
    let reviewCallCount = 0;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'RECORD_SENTENCE_REVIEW') {
        reviewCallCount += 1;
        if (reviewCallCount === 1) {
          return new Promise((resolve) => {
            resolveFirstReview = resolve;
          });
        }
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onDataChanged = vi.fn();

    render(
      <PuzzleStudio
        openStream={openStream}
        onOpenSettings={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });
    const initialSentenceId = (openStream.mock.calls[0][0] as { sentence: { id: string } }).sentence.id;
    expect([firstEntry.id, secondEntry.id]).toContain(initialSentenceId);

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: initialSentenceId },
      });
    });

    // Submit answer, then immediately advance to the next sentence BEFORE the review RPC settles
    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );
    await waitFor(() => {
      expect(resolveFirstReview).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: '下一句' }));
    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(2);
    });

    // Deferred first review RPC now fails AFTER the user advanced to the second sentence
    await act(async () => {
      resolveFirstReview!({ ok: false, error: '后台重启导致保存失败', code: 'NETWORK_ERROR' });
    });

    await waitFor(() => {
      const alertBanner = screen.getByRole('alert');
      expect(alertBanner).toHaveTextContent('后台重启导致保存失败');
      expect(screen.getByRole('button', { name: '重试保存复习记录' })).toBeInTheDocument();
    });
    expect(onDataChanged).not.toHaveBeenCalled();

    // Retry from the second sentence view — must resend the exact same sentenceId & clientOpId
    fireEvent.click(screen.getByRole('button', { name: '重试保存复习记录' }));

    await waitFor(() => {
      expect(onDataChanged).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    const reviewCalls = sendMessageMock.mock.calls
      .map((call) => call[0] as { type?: string; sentenceId?: string; clientOpId?: string })
      .filter((req) => req.type === 'RECORD_SENTENCE_REVIEW');
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[0].sentenceId).toBe(initialSentenceId);
    expect(reviewCalls[1].sentenceId).toBe(initialSentenceId);
    expect(reviewCalls[1].clientOpId).toBe(reviewCalls[0].clientOpId);

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetId).toBe(initialSentenceId);
    expect(logs[0].id).toBe(`op:${reviewCalls[0].clientOpId}`);
  });

  it('hydrates persisted sentence.cachedPuzzles with zero openStream calls and forces regeneration on 换一道题', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    await saveSentencePuzzle(entry.id, {
      ...samplePuzzle,
      sentenceId: entry.id,
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    render(<PuzzleStudio openStream={openStream} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });
    expect(openStream).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '换一道题' }));
    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });
    expect(openStream.mock.calls[0][0].kind).toBe('GENERATE_PUZZLE');

    const regeneratedPrompt = '如果删去修饰成分，句子核心对比落在哪两个概念之间？';
    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: {
          ...samplePuzzle,
          puzzleId: 'puz_regenerated',
          sentenceId: entry.id,
          prompt: regeneratedPrompt,
        },
      });
    });

    expect(screen.getByText(regeneratedPrompt)).toBeInTheDocument();
  });

  it('renders persisted sentence.imitations history and appends newly completed imitations', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: {
        patterns: [{ template: 'What makes X compelling is not A, but B.', explanation: '对比强调' }],
        examples: [],
      },
    });

    await saveSentencePuzzle(entry.id, { ...samplePuzzle, sentenceId: entry.id });
    await saveSentenceImitation(
      entry.id,
      'What makes reading calm is not speed, but patience.',
      '历史点评：主语从句节奏非常稳。',
    );

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    render(<PuzzleStudio openStream={openStream} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    const imitationSummary = screen.getByText(/顺手试写一句（可选）/);
    fireEvent.click(imitationSummary);

    expect(
      screen.getByText('What makes reading calm is not speed, but patience.'),
    ).toBeInTheDocument();
    expect(screen.getByText('历史点评：主语从句节奏非常稳。')).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(/试着用相似的句式/);
    fireEvent.change(textarea, {
      target: { value: 'What makes practice stick is not pressure, but curiosity.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));

    expect(openStream).toHaveBeenCalledTimes(1);
    expect(openStream.mock.calls[0][0].kind).toBe('IMITATION_FEEDBACK');

    act(() => {
      activeHandlers!.onDone({ fullProse: '新点评：用词自然且准确承接了对比结构。' });
    });

    expect(
      screen.getByText('What makes practice stick is not pressure, but curiosity.'),
    ).toBeInTheDocument();
    expect(screen.getByText('新点评：用词自然且准确承接了对比结构。')).toBeInTheDocument();
    expect(screen.getByText('历史点评：主语从句节奏非常稳。')).toBeInTheDocument();
  });

  it('switches to 生词复习 tab, reviews a word sense card, and sends RECORD_WORD_ENCOUNTER with clientOpId and study-word-review', async () => {
    const { word, sense } = await upsertWordSense({
      lemma: 'restraint',
      displayWord: 'restraint',
      wordForm: 'restraint',
      inflections: ['restraints'],
      phonetic: '/rɪˈstreɪnt/',
      partOfSpeech: 'n.',
      contextMeaning: '克制，节制',
      nuanceNote: '此处强调行文不过度渲染，而保持冷静分寸。',
      otherSenses: ['约束装置', '限制措施'],
      distractors: [
        { meaning: '新奇与独特', distinctionNote: '那是 novelty 的含义。' },
        { meaning: '仓促与草率', distinctionNote: '与克制语义相反。' },
      ],
      originalSentence:
        'What makes the argument compelling is not its novelty, but its restraint.',
      surroundingParagraph:
        'What makes the argument compelling is not its novelty, but its restraint.',
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
    });

    const onDataChanged = vi.fn();
    render(
      <PuzzleStudio
        openStream={vi.fn()}
        onOpenSettings={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /生词复习/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'restraint' })).toBeInTheDocument();
    });
    expect(screen.getByText('/rɪˈstreɪnt/')).toBeInTheDocument();
    expect(screen.getByText('n.')).toBeInTheDocument();
    expect(screen.getByText(/出处：On Clarity/)).toBeInTheDocument();
    expect(screen.getByText('初遇 (0/4)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '给一点提示' }));
    expect(screen.getByText(/此处强调行文不过度渲染/)).toBeInTheDocument();
    expect(screen.getByText(/约束装置；限制措施/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '克制，节制' }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'RECORD_WORD_ENCOUNTER',
          wordId: word.id,
          senseId: sense.senseId,
          solved: true,
          puzzleType: 'study-word-review',
          hintsUsed: 1,
          clientOpId: expect.any(String),
        }),
      );
      expect(onDataChanged).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByRole('button', { name: '下一个词' })).toBeInTheDocument();

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetType).toBe('word');
    expect(logs[0].targetId).toBe(word.id);
    expect(logs[0].senseId).toBe(sense.senseId);
    expect(logs[0].puzzleType).toBe('study-word-review');
    expect(logs[0].hintsUsed).toBe(1);
    expect(logs[0].solved).toBe(true);
  });

  it('supports self-check fallback without distractors and retries failed RECORD_WORD_ENCOUNTER with the same clientOpId', async () => {
    const { word, sense } = await upsertWordSense({
      lemma: 'candor',
      displayWord: 'candor',
      wordForm: 'candor',
      inflections: [],
      phonetic: '/ˈkændər/',
      partOfSpeech: 'n.',
      contextMeaning: '坦率，直言不讳',
      nuanceNote: '强调真诚不加掩饰的表达态度。',
      otherSenses: [],
      distractors: [],
      originalSentence: 'She spoke with quiet candor about the limits of the study.',
      surroundingParagraph: 'She spoke with quiet candor about the limits of the study.',
      sourceUrl: 'https://example.com/candor',
      sourceTitle: 'Notes on Candor',
    });

    let encounterAttempts = 0;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'RECORD_WORD_ENCOUNTER') {
        encounterAttempts += 1;
        if (encounterAttempts === 1) {
          return { ok: false, error: '生词保存暂时失败', code: 'NETWORK_ERROR' };
        }
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    const onDataChanged = vi.fn();
    render(
      <PuzzleStudio
        openStream={vi.fn()}
        onOpenSettings={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /生词复习/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'candor' })).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '记得这个语境义项' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '需要再看一遍' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '记得这个语境义项' }));

    await waitFor(() => {
      const alertBanner = screen.getByRole('alert');
      expect(alertBanner).toHaveTextContent('生词保存暂时失败');
      expect(screen.getByRole('button', { name: '重试保存复习记录' })).toBeInTheDocument();
    });
    expect(onDataChanged).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '重试保存复习记录' }));

    await waitFor(() => {
      expect(onDataChanged).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    const encounterCalls = sendMessageMock.mock.calls
      .map((call) => call[0] as { type?: string; wordId?: string; senseId?: string; clientOpId?: string })
      .filter((req) => req.type === 'RECORD_WORD_ENCOUNTER');
    expect(encounterCalls).toHaveLength(2);
    expect(encounterCalls[0].wordId).toBe(word.id);
    expect(encounterCalls[0].senseId).toBe(sense.senseId);
    expect(encounterCalls[1].clientOpId).toBe(encounterCalls[0].clientOpId);

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetType).toBe('word');
    expect(logs[0].targetId).toBe(word.id);
    expect(logs[0].id).toBe(`op:${encounterCalls[0].clientOpId}`);
  });

  it('distinguishes colon-bearing wordId and senseId pairs in WordReviewPanel using canonical makeWordSenseItemId', async () => {
    const now = Date.now();
    const firstWord: WordEntry = {
      id: 'a:b',
      lemma: 'alpha',
      displayWord: 'alpha',
      inflections: ['alpha'],
      muted: false,
      createdAt: now,
      updatedAt: now,
      senses: [
        {
          senseId: 'c',
          wordForm: 'alpha',
          contextMeaning: '首个语义',
          nuanceNote: '来自 a:b + c',
          otherSenses: [],
          distractors: [],
          originalSentence: 'Alpha appears first.',
          surroundingParagraph: 'Alpha appears first.',
          sourceUrl: 'https://example.com/a',
          sourceTitle: 'Source A',
          followUpHistory: [],
          masteryLevel: 0,
          encounterCount: 0,
          nextEligibleAt: now - 2000,
          muted: false,
          createdAt: now - 2000,
          updatedAt: now - 2000,
        },
      ],
    };
    const secondWord: WordEntry = {
      id: 'a',
      lemma: 'beta',
      displayWord: 'beta',
      inflections: ['beta'],
      muted: false,
      createdAt: now,
      updatedAt: now,
      senses: [
        {
          senseId: 'b:c',
          wordForm: 'beta',
          contextMeaning: '第二个语义',
          nuanceNote: '来自 a + b:c',
          otherSenses: [],
          distractors: [],
          originalSentence: 'Beta appears second.',
          surroundingParagraph: 'Beta appears second.',
          sourceUrl: 'https://example.com/b',
          sourceTitle: 'Source B',
          followUpHistory: [],
          masteryLevel: 0,
          encounterCount: 0,
          nextEligibleAt: now - 1000,
          muted: false,
          createdAt: now - 1000,
          updatedAt: now - 1000,
        },
      ],
    };

    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'GET_DUE_WORDS' || typed.type === 'LIST_WORDS') {
        return { ok: true, data: [firstWord, secondWord] };
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    render(<PuzzleStudio openStream={vi.fn()} onOpenSettings={vi.fn()} />);

    fireEvent.click(screen.getByRole('tab', { name: /生词复习/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'alpha' })).toBeInTheDocument();
    });

    const select = document.getElementById('word-review-select') as HTMLSelectElement;
    expect(select).not.toBeNull();
    const optionValues = Array.from(select.options).map((opt) => opt.value);
    expect(optionValues).toEqual([
      makeWordSenseItemId('a:b', 'c'),
      makeWordSenseItemId('a', 'b:c'),
    ]);
    expect(optionValues[0]).not.toBe(optionValues[1]);

    // Advancing to next card selects the second distinct colon-bearing entry
    fireEvent.click(screen.getByRole('button', { name: '下一个词' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'beta' })).toBeInTheDocument();
    });
    expect(select.value).toBe(makeWordSenseItemId('a', 'b:c'));

    // Switching explicitly via select returns to the first card
    fireEvent.change(select, { target: { value: makeWordSenseItemId('a:b', 'c') } });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'alpha' })).toBeInTheDocument();
    });
  });

  it('resets imitation streaming state on mode switch abort, ignores stale callbacks by request ID, and allows fresh submission', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    await saveSentencePuzzle(entry.id, { ...samplePuzzle, sentenceId: entry.id });
    await saveSentenceImitation(
      entry.id,
      'Existing history draft.',
      'Existing history feedback.',
    );

    const streamRecords: Array<{
      abort: ReturnType<typeof vi.fn>;
      handlers: {
        onDelta: (t: string) => void;
        onDone: (p: StreamDonePayload) => void;
        onError: (e: { message: string; code: string }) => void;
      };
    }> = [];
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      const abort = vi.fn();
      streamRecords.push({ abort, handlers });
      return { abort };
    });

    render(<PuzzleStudio openStream={openStream} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/顺手试写一句（可选）/));
    fireEvent.change(screen.getByPlaceholderText(/试着用相似的句式/), {
      target: { value: 'Aborted imitation draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));

    expect(openStream).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '正在细读…' })).toBeDisabled();

    // Switch practice mode while imitation stream is active -> aborts stream and invalidates requestId
    fireEvent.click(screen.getByRole('tab', { name: /生词复习/ }));
    expect(streamRecords[0].abort).toHaveBeenCalledTimes(1);

    // Late/stale callbacks from aborted stream MUST be ignored
    act(() => {
      streamRecords[0].handlers.onDelta('stale delta output');
      streamRecords[0].handlers.onError({ message: 'stale error', code: 'ABORTED' });
      streamRecords[0].handlers.onDone({
        fullProse: 'stale completed feedback',
        imitationPersisted: true,
      });
    });

    // Switch back to sentences practice mode
    fireEvent.click(screen.getByRole('tab', { name: /长难句解谜/ }));
    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/顺手试写一句（可选）/));
    expect(screen.queryByText(/stale delta output/)).not.toBeInTheDocument();
    expect(screen.queryByText(/stale completed feedback/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '正在细读…' })).not.toBeInTheDocument();

    const submitBtn = screen.getByRole('button', { name: '请 AI 温和点评' });
    fireEvent.change(screen.getByPlaceholderText(/试着用相似的句式/), {
      target: { value: 'Fresh imitation draft after switch' },
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);
    expect(openStream).toHaveBeenCalledTimes(2);

    act(() => {
      streamRecords[1].handlers.onDelta('新点评流…');
      streamRecords[1].handlers.onDone({
        fullProse: '新点评完成！',
        imitationPersisted: true,
      });
    });

    expect(screen.getByText('Fresh imitation draft after switch')).toBeInTheDocument();
    expect(screen.getByText('新点评完成！')).toBeInTheDocument();
  });

  it('shows calm non-blocking notice when GENERATE_PUZZLE returns puzzlePersisted: false while still allowing solving', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onRecordReview = vi.fn().mockResolvedValue(undefined);

    render(
      <PuzzleStudio
        openStream={openStream}
        onOpenSettings={vi.fn()}
        onRecordReview={onRecordReview}
      />,
    );

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: entry.id },
        puzzlePersisted: false,
      });
    });

    const notice = screen.getByText('题目已生成，但暂未保存到本地学习记录。');
    expect(notice).toHaveClass('study-notice');
    expect(notice).not.toHaveClass('study-notice--warn');

    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );
    await waitFor(() => {
      expect(onRecordReview).toHaveBeenCalledWith(entry.id, true, 'structure', 0);
    });
  });

  it('retains imitation draft and feedback when imitationPersisted is false and persists via 重试保存到本地', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    await saveSentencePuzzle(entry.id, { ...samplePuzzle, sentenceId: entry.id });

    let retryCount = 0;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'SAVE_SENTENCE_IMITATION') {
        retryCount += 1;
        if (retryCount === 1) {
          return { ok: false, error: '存储写入受限', code: 'STORAGE_ERROR' };
        }
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    render(<PuzzleStudio openStream={openStream} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /What makes the argument compelling/ }));
    fireEvent.click(screen.getByText(/顺手试写一句（可选）/));

    const draftText = 'What makes clarity endure is not volume, but precision.';
    const feedbackText = '对比结构很稳，precision 用词贴切。';
    const textarea = screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: draftText } });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));

    expect(openStream).toHaveBeenCalledTimes(1);

    act(() => {
      activeHandlers!.onDone({
        fullProse: feedbackText,
        imitationPersisted: false,
      });
    });

    // Draft and feedback MUST be retained alongside warning notice & retry button
    expect(textarea.value).toBe(draftText);
    expect(screen.getByText(feedbackText)).toBeInTheDocument();
    const warnBanner = screen.getByRole('alert');
    expect(warnBanner).toHaveClass('study-notice--warn');
    expect(warnBanner).toHaveTextContent('点评已生成，但本地保存失败，草稿与点评已保留。');
    expect(screen.getByRole('button', { name: '重试保存到本地' })).toBeInTheDocument();

    // 1st retry fails -> draft, feedback, and retry button remain intact
    fireEvent.click(screen.getByRole('button', { name: '重试保存到本地' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('存储写入受限');
    });
    expect(textarea.value).toBe(draftText);
    expect(screen.getByText(feedbackText)).toBeInTheDocument();

    // 2nd retry succeeds -> appends returned ImitationRecord, clears draft & warning notice
    fireEvent.click(screen.getByRole('button', { name: '重试保存到本地' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重试保存到本地' })).not.toBeInTheDocument();
    });

    expect(textarea.value).toBe('');
    expect(screen.getByText(draftText)).toBeInTheDocument();
    expect(screen.getByText(feedbackText)).toBeInTheDocument();
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SAVE_SENTENCE_IMITATION',
      sentenceId: entry.id,
      draft: draftText,
      feedback: feedbackText,
    });

    const persisted = await getSentenceById(entry.id);
    expect(persisted?.imitations).toHaveLength(1);
    expect(persisted?.imitations?.[0]).toMatchObject({
      draft: draftText,
      feedback: feedbackText,
    });
  });

  it('preserves failed imitation draft, feedback, and retry action across same-sentence puzzle switches and regeneration, while resetting on sentence switch', async () => {
    const { entry: firstEntry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    const { entry: secondEntry } = await upsertSentence({
      sentence: 'What sustains curiosity is not certainty, but attentive doubt.',
      translation: '维系好奇心的不是笃定，而是专注的怀疑。',
      surroundingParagraph: 'What sustains curiosity is not certainty, but attentive doubt.',
      sourceUrl: 'https://example.com/curiosity',
      sourceTitle: 'On Curiosity',
      dissection: { coreTrunk: '[What sustains...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    await saveSentencePuzzle(firstEntry.id, { ...samplePuzzle, sentenceId: firstEntry.id });

    const streamRecords: Array<{
      req: StreamRequest;
      handlers: {
        onDelta: (t: string) => void;
        onDone: (p: StreamDonePayload) => void;
        onError: (e: { message: string; code: string }) => void;
      };
    }> = [];
    const openStream = vi.fn((req: StreamRequest, handlers) => {
      streamRecords.push({ req, handlers });
      return { abort: vi.fn() };
    });

    render(
      <PuzzleStudio
        focusedSentenceId={firstEntry.id}
        openStream={openStream}
        onOpenSettings={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    // Solve structure puzzle and trigger an imitation save failure
    fireEvent.click(screen.getByRole('button', { name: /What makes the argument compelling/ }));
    fireEvent.click(screen.getByText(/顺手试写一句（可选）/));

    const draftText = 'What makes restraint persuasive is not silence, but proportion.';
    const feedbackText = '层次清晰，proportion 呼应原句克制感很准确。';
    const textarea = screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: draftText } });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));

    expect(streamRecords).toHaveLength(1);
    expect(streamRecords[0].req.kind).toBe('IMITATION_FEEDBACK');

    act(() => {
      streamRecords[0].handlers.onDone({
        fullProse: feedbackText,
        imitationPersisted: false,
      });
    });

    expect(textarea.value).toBe(draftText);
    expect(screen.getByText(feedbackText)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试保存到本地' })).toBeInTheDocument();

    // Switch puzzle type on the SAME sentence -> failed imitation state MUST be preserved
    fireEvent.click(screen.getByRole('button', { name: '语义精辨题' }));
    await waitFor(() => {
      expect(streamRecords).toHaveLength(2);
    });
    expect(streamRecords[1].req.kind).toBe('GENERATE_PUZZLE');

    // Preserved even while the nuance puzzle is still loading
    expect((screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement).value).toBe(
      draftText,
    );
    expect(screen.getByText(feedbackText)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试保存到本地' })).toBeInTheDocument();

    const nuancePrompt = '这里 restraint 相比 modesty 更强调哪一层语境含义？';
    act(() => {
      streamRecords[1].handlers.onDone({
        fullProse: '',
        puzzle: {
          ...samplePuzzle,
          puzzleId: 'puz_nuance_1',
          sentenceId: firstEntry.id,
          type: 'nuance',
          prompt: nuancePrompt,
        },
      });
    });

    expect(screen.getByText(nuancePrompt)).toBeInTheDocument();
    expect((screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement).value).toBe(
      draftText,
    );
    expect(screen.getByText(feedbackText)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试保存到本地' })).toBeInTheDocument();

    // Regenerate another puzzle on the SAME sentence via 换一道题 -> STILL preserved
    fireEvent.click(screen.getByRole('button', { name: '换一道题' }));
    await waitFor(() => {
      expect(streamRecords).toHaveLength(3);
    });
    expect(streamRecords[2].req.kind).toBe('GENERATE_PUZZLE');

    const regeneratedNuancePrompt = '若把 restraint 换成 hesitation，句意会发生什么变化？';
    act(() => {
      streamRecords[2].handlers.onDone({
        fullProse: '',
        puzzle: {
          ...samplePuzzle,
          puzzleId: 'puz_nuance_2',
          sentenceId: firstEntry.id,
          type: 'nuance',
          prompt: regeneratedNuancePrompt,
        },
      });
    });

    expect(screen.getByText(regeneratedNuancePrompt)).toBeInTheDocument();
    expect((screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement).value).toBe(
      draftText,
    );
    expect(screen.getByText(feedbackText)).toBeInTheDocument();

    // Clicking local retry after same-sentence puzzle switches still persists the failed imitation
    fireEvent.click(screen.getByRole('button', { name: '重试保存到本地' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重试保存到本地' })).not.toBeInTheDocument();
    });
    expect((screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByText(draftText)).toBeInTheDocument();
    expect(screen.getByText(feedbackText)).toBeInTheDocument();

    const persistedFirst = await getSentenceById(firstEntry.id);
    expect(persistedFirst?.imitations).toHaveLength(1);
    expect(persistedFirst?.imitations?.[0]).toMatchObject({
      draft: draftText,
      feedback: feedbackText,
    });

    // Trigger another failed imitation on firstEntry, then switch to a DIFFERENT sentence -> resets
    const secondFailedDraft = 'What makes a note useful is not length, but clarity.';
    const secondFailedFeedback = '这条失败状态属于第一句，切句后应清空。';
    fireEvent.change(screen.getByPlaceholderText(/试着用相似的句式/), {
      target: { value: secondFailedDraft },
    });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));
    expect(streamRecords).toHaveLength(4);

    act(() => {
      streamRecords[3].handlers.onDone({
        fullProse: secondFailedFeedback,
        imitationPersisted: false,
      });
    });
    expect(screen.getByRole('button', { name: '重试保存到本地' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下一句' }));
    await waitFor(() => {
      expect(streamRecords).toHaveLength(5);
    });
    expect((streamRecords[4].req as { sentence: { id: string } }).sentence.id).toBe(secondEntry.id);
    expect(screen.queryByRole('button', { name: '重试保存到本地' })).not.toBeInTheDocument();
    expect(screen.queryByText(secondFailedFeedback)).not.toBeInTheDocument();
  });

  it('preserves newer editor text when an in-flight stream save or local retry save succeeds, and clears only when unchanged', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });
    await saveSentencePuzzle(entry.id, { ...samplePuzzle, sentenceId: entry.id });

    let resolveDeferredRetry: ((res: unknown) => void) | null = null;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'SAVE_SENTENCE_IMITATION') {
        const persistedResult = await handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
        return new Promise((resolve) => {
          resolveDeferredRetry = () => resolve(persistedResult);
        });
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    const streamRecords: Array<{
      req: StreamRequest;
      handlers: {
        onDelta: (t: string) => void;
        onDone: (p: StreamDonePayload) => void;
        onError: (e: { message: string; code: string }) => void;
      };
    }> = [];
    const openStream = vi.fn((req: StreamRequest, handlers) => {
      streamRecords.push({ req, handlers });
      return { abort: vi.fn() };
    });

    render(<PuzzleStudio openStream={openStream} onOpenSettings={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(samplePuzzle.prompt)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /What makes the argument compelling/ }));
    fireEvent.click(screen.getByText(/顺手试写一句（可选）/));

    const textarea = screen.getByPlaceholderText(/试着用相似的句式/) as HTMLTextAreaElement;

    // 1. Stream save succeeds AFTER the user already edited the textarea -> keep the newer draft
    const firstDraft = 'What makes a habit last is not force, but rhythm.';
    const newerDraftDuringStream = 'What makes a conversation memorable is not wit, but care.';
    fireEvent.change(textarea, { target: { value: firstDraft } });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));
    expect(streamRecords).toHaveLength(1);

    fireEvent.change(textarea, { target: { value: newerDraftDuringStream } });
    act(() => {
      streamRecords[0].handlers.onDone({
        fullProse: '第一条点评：rhythm 用词贴切。',
        imitationPersisted: true,
      });
    });

    expect(screen.getByText(firstDraft)).toBeInTheDocument();
    expect(screen.getByText('第一条点评：rhythm 用词贴切。')).toBeInTheDocument();
    expect(textarea.value).toBe(newerDraftDuringStream);

    // 2. Unchanged editor (including surrounding whitespace) DOES clear to '' upon stream save success
    const paddedSecondDraft = `  ${newerDraftDuringStream}  `;
    fireEvent.change(textarea, { target: { value: paddedSecondDraft } });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));
    expect(streamRecords).toHaveLength(2);

    act(() => {
      streamRecords[1].handlers.onDone({
        fullProse: '第二条点评：语义过渡非常自然。',
        imitationPersisted: true,
      });
    });

    expect(screen.getByText(newerDraftDuringStream)).toBeInTheDocument();
    expect(screen.getByText('第二条点评：语义过渡非常自然。')).toBeInTheDocument();
    expect(textarea.value).toBe('');

    // 3. Local retry save succeeds AFTER the user edited the textarea while retry was in flight -> preserve newer text
    const failedThirdDraft = 'What makes a design calm is not emptiness, but order.';
    const thirdFeedback = '第三条点评：对比节奏平衡。';
    const newerDraftDuringRetry = 'What makes study sustainable is not urgency, but ease.';
    fireEvent.change(textarea, { target: { value: failedThirdDraft } });
    fireEvent.click(screen.getByRole('button', { name: /请 AI 温和点评/ }));
    expect(streamRecords).toHaveLength(3);

    act(() => {
      streamRecords[2].handlers.onDone({
        fullProse: thirdFeedback,
        imitationPersisted: false,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '重试保存到本地' }));
    await waitFor(() => {
      expect(resolveDeferredRetry).not.toBeNull();
    });

    // Edit textarea while SAVE_SENTENCE_IMITATION is still pending
    fireEvent.change(textarea, { target: { value: newerDraftDuringRetry } });

    await act(async () => {
      resolveDeferredRetry!(undefined);
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '重试保存到本地' })).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    expect(textarea.value).toBe(newerDraftDuringRetry);
    expect(screen.getByText(failedThirdDraft)).toBeInTheDocument();
    expect(screen.getByText(thirdFeedback)).toBeInTheDocument();

    const persisted = await getSentenceById(entry.id);
    expect(persisted?.imitations).toHaveLength(1);
    expect(persisted?.imitations?.[0]).toMatchObject({
      draft: failedThirdDraft,
      feedback: thirdFeedback,
    });
  });

  it('delegates word review submission to external onSubmitWordReview prop when provided', async () => {
    const { word, sense } = await upsertWordSense({
      lemma: 'candor',
      displayWord: 'candor',
      wordForm: 'candor',
      inflections: [],
      phonetic: '/ˈkændər/',
      partOfSpeech: 'n.',
      contextMeaning: '坦率，直言不讳',
      nuanceNote: '强调真诚不加掩饰。',
      otherSenses: [],
      distractors: [],
      originalSentence: 'She spoke with quiet candor.',
      surroundingParagraph: 'She spoke with quiet candor.',
      sourceUrl: 'https://example.com/candor',
      sourceTitle: 'Notes on Candor',
    });

    const onSubmitWordReview = vi.fn().mockResolvedValue(null);
    render(
      <PuzzleStudio
        openStream={vi.fn()}
        onOpenSettings={vi.fn()}
        onSubmitWordReview={onSubmitWordReview}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /生词复习/ }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'candor' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '记得这个语境义项' }));
    await waitFor(() => {
      expect(onSubmitWordReview).toHaveBeenCalledTimes(1);
    });
    expect(onSubmitWordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        wordId: word.id,
        senseId: sense.senseId,
        solved: true,
        hintsUsed: 0,
        clientOpId: expect.stringMatching(/^word_review_/),
      }),
    );
    expect(
      sendMessageMock.mock.calls.some(
        (call) => (call[0] as { type?: string })?.type === 'RECORD_WORD_ENCOUNTER',
      ),
    ).toBe(false);
  });
});
