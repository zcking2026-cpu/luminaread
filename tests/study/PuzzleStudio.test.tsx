import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { handleRuntimeMessage } from '../../src/background/router';
import { resetDbForTest } from '../../src/storage/db';
import { saveSentenceImitation, saveSentencePuzzle } from '../../src/storage/learning-repo';
import { listReviewLogs } from '../../src/storage/review-log-repo';
import { upsertSentence } from '../../src/storage/sentence-repo';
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
});
