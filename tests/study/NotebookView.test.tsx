import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { handleRuntimeMessage } from '../../src/background/router';
import { MAX_EXPORT_BUNDLE_BYTES, MAX_USER_NOTE_CHARS } from '../../src/shared/validation/limits';
import { resetDbForTest } from '../../src/storage/db';
import { saveSentenceImitation } from '../../src/storage/learning-repo';
import { upsertWordSense } from '../../src/storage/word-repo';
import { upsertSentence } from '../../src/storage/sentence-repo';
import { NotebookView } from '../../src/study/components/NotebookView';

const EXT_ID = 'luminaread-test-ext-id';
const TRUSTED_STUDY_SENDER: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/study.html#notebook`,
  frameId: 0,
  tab: { id: 901, url: `chrome-extension://${EXT_ID}/study.html#notebook` } as chrome.tabs.Tab,
};

describe('NotebookView', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDbForTest();
    sendMessageMock = vi.fn(async (req: { type: string; rawJson?: string }) => {
      if (req.type === 'IMPORT_NOTEBOOK_BUNDLE') {
        try {
          JSON.parse(req.rawJson ?? '');
          return {
            ok: true,
            data: {
              wordsAdded: 2,
              wordsMerged: 1,
              sentencesAdded: 3,
              sanitizedUrlsCount: 1,
            },
          };
        } catch {
          return { ok: false, error: 'JSON 格式无效', code: 'INVALID_PAYLOAD' };
        }
      }
      return handleRuntimeMessage(req, TRUSTED_STUDY_SENDER);
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (path: string) => `chrome-extension://${EXT_ID}/${path}`,
        sendMessage: sendMessageMock,
      },
    });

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

  it('sends IMPORT_NOTEBOOK_BUNDLE to background and displays added, merged, and sanitized counts', async () => {
    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
    });

    const payload = JSON.stringify({ version: 1, exportedAt: 1700000000000, words: [], sentences: [] });
    const fileInput = screen.getByLabelText(/导入 JSON 备份/);
    const validFile = new File([payload], 'backup.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [validFile] } });

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'IMPORT_NOTEBOOK_BUNDLE',
        rawJson: payload,
      });
      expect(
        screen.getByText(/新增 2 个生词、合并 1 个生词、导入 3 条长难句.*过滤 1 条/),
      ).toBeInTheDocument();
    });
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

  it('sanitizes javascript:/data: sourceUrls to plain spans while rendering safe https links with noopener noreferrer across words, sentences, and articles views', async () => {
    await upsertWordSense({
      lemma: 'xssword',
      displayWord: 'xssword',
      wordForm: 'xssword',
      inflections: ['xssword'],
      partOfSpeech: 'n.',
      contextMeaning: '测试危险链接',
      nuanceNote: 'xss test',
      otherSenses: [],
      distractors: [],
      originalSentence: 'Testing xssword link safety.',
      surroundingParagraph: 'Testing xssword link safety.',
      sourceUrl: 'javascript:alert(1)',
      sourceTitle: 'Evil JS Article',
    });
    await upsertSentence({
      sentence: 'Data URLs must never become clickable links.',
      translation: 'Data URL 绝不能成为可点击链接。',
      surroundingParagraph: 'Data URLs must never become clickable links.',
      sourceUrl: 'data:text/html,<script>alert(1)</script>',
      sourceTitle: 'Evil Data Article',
      dissection: { coreTrunk: 'Data URLs must never...', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    const { container } = render(<NotebookView onPracticeSentence={vi.fn()} />);

    // 1. Words view
    await waitFor(() => {
      expect(screen.getByText('Evil JS Article')).toBeInTheDocument();
    });
    const evilWordEl = screen.getByText('Evil JS Article');
    expect(evilWordEl.tagName).toBe('SPAN');
    expect(evilWordEl.closest('a')).toBeNull();

    const safeWordLink = screen.getByRole('link', { name: 'Shared Essay' });
    expect(safeWordLink).toHaveAttribute('href', 'https://example.com/shared');
    expect(safeWordLink).toHaveAttribute('rel', 'noopener noreferrer');

    // Verify no anchor in words view has javascript: or data: href
    for (const anchor of Array.from(container.querySelectorAll('a'))) {
      expect(anchor.getAttribute('href')).toMatch(/^https?:\/\//);
    }

    // 2. Sentences view
    fireEvent.click(screen.getByRole('button', { name: /长难句本/ }));
    const evilSentEl = await screen.findByText('来源：Evil Data Article');
    expect(evilSentEl.tagName).toBe('SPAN');
    expect(evilSentEl.closest('a')).toBeNull();

    const safeSentLink = screen.getByRole('link', { name: '来源：Shared Essay' });
    expect(safeSentLink).toHaveAttribute('href', 'https://example.com/shared');
    expect(safeSentLink).toHaveAttribute('rel', 'noopener noreferrer');

    for (const anchor of Array.from(container.querySelectorAll('a'))) {
      expect(anchor.getAttribute('href')).toMatch(/^https?:\/\//);
    }

    // 3. Articles view
    fireEvent.click(screen.getByRole('button', { name: /按文章浏览/ }));
    const evilJsUrlText = await screen.findByText('javascript:alert(1)');
    expect(evilJsUrlText.tagName).toBe('SPAN');
    expect(evilJsUrlText.closest('a')).toBeNull();

    const evilDataUrlText = screen.getByText('data:text/html,<script>alert(1)</script>');
    expect(evilDataUrlText.tagName).toBe('SPAN');
    expect(evilDataUrlText.closest('a')).toBeNull();

    const safeArticleLink = screen.getByRole('link', { name: 'https://example.com/shared' });
    expect(safeArticleLink).toHaveAttribute('href', 'https://example.com/shared');
    expect(safeArticleLink).toHaveAttribute('rel', 'noopener noreferrer');

    for (const anchor of Array.from(container.querySelectorAll('a'))) {
      expect(anchor.getAttribute('href')).toMatch(/^https?:\/\//);
    }
  });

  it('warns when exported JSON backup exceeds 10 MB restore limit while still allowing download', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLMock = vi.fn(() => 'blob:mock-backup');
    const revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock,
      configurable: true,
      writable: true,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      // First verify normal-sized export shows calm notice
      const { unmount } = render(<NotebookView onPracticeSentence={vi.fn()} />);
      await waitFor(() => {
        expect(screen.getByText('address')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        expect(createObjectURLMock).toHaveBeenCalledTimes(1);
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
        const calmNotice = screen.getByText('已导出完整 JSON 备份。');
        expect(calmNotice).not.toHaveClass('study-notice--warn');
      });
      unmount();

      // Now add a sentence with large local followUpHistory exceeding MAX_EXPORT_BUNDLE_BYTES (10 MB)
      const oversizedPayload = 'a'.repeat(MAX_EXPORT_BUNDLE_BYTES + 2048);
      await upsertSentence({
        sentence: 'Large history sentence for export guard check.',
        translation: '用于检测导出上限的长难句。',
        surroundingParagraph: 'Large history sentence.',
        sourceUrl: 'https://example.com/huge',
        sourceTitle: 'Huge Backup',
        dissection: { coreTrunk: 'Sentence', clauses: [], grammarPoints: [] },
        extensions: { patterns: [], examples: [] },
        followUpHistory: [
          { role: 'user', content: 'Explain deeply', createdAt: 1 },
          { role: 'assistant', content: oversizedPayload, createdAt: 2 },
        ],
      });

      render(<NotebookView onPracticeSentence={vi.fn()} />);
      await waitFor(() => {
        expect(screen.getByText(/长难句本 \(2\)/)).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(
        () => {
          expect(createObjectURLMock).toHaveBeenCalledTimes(2);
          expect(anchorClickSpy).toHaveBeenCalledTimes(2);
          const warnNotice = screen.getByText(/超过 10 MB 恢复上限/);
          expect(warnNotice).toHaveClass('study-notice--warn');
        },
        { timeout: 10_000 },
      );
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        value: origCreateObjectURL,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: origRevokeObjectURL,
        configurable: true,
        writable: true,
      });
      anchorClickSpy.mockRestore();
    }
  }, 15_000);

  it('mutates words and sentences through background RPCs (SET_WORD_MUTED, DELETE_SENTENCE)', async () => {
    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '整词静音' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'SET_WORD_MUTED', muted: true }),
      );
      expect(screen.getByText('整词已静音')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /长难句本/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'DELETE_SENTENCE' }),
      );
      expect(screen.getByText(/暂无匹配的长难句记录/)).toBeInTheDocument();
    });
  });

  it('enforces note length limit, surfaces warning on failure while preserving draft, and clears warning on retry success', async () => {
    let failNextSenseSave = false;
    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req: { type: string; rawJson?: string }) => {
      if (req.type === 'SET_SENSE_STATE' && failNextSenseSave) {
        failNextSenseSave = false;
        return { ok: false, error: '存储写入受限', code: 'STORAGE_ERROR' };
      }
      return baseImpl(req);
    });

    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
    });

    const noteButtons = screen.getAllByRole('button', { name: '备注' });
    fireEvent.click(noteButtons[0]);

    const input = screen.getByPlaceholderText('写一句帮助自己记住的联想或备注…') as HTMLInputElement;
    expect(input).toHaveAttribute('maxLength', String(MAX_USER_NOTE_CHARS));
    expect(screen.getByText(`0/${MAX_USER_NOTE_CHARS}`)).toBeInTheDocument();

    // 1. Over-limit note shows warning notice and retains editor + draft
    const oversizedNote = 'x'.repeat(MAX_USER_NOTE_CHARS + 5);
    fireEvent.change(input, { target: { value: oversizedNote } });
    expect(screen.getByText(`${oversizedNote.length}/${MAX_USER_NOTE_CHARS}`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      const warnNotice = screen.getByText(/备注保存失败/);
      expect(warnNotice).toHaveClass('study-notice--warn');
    });
    expect(screen.getByPlaceholderText('写一句帮助自己记住的联想或备注…')).toHaveValue(oversizedNote);

    // 2. Valid-length note when RPC fails still shows warning notice and retains editor + draft
    failNextSenseSave = true;
    const validDraft = '记住这个语境含义';
    fireEvent.change(input, { target: { value: validDraft } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      const warnNotice = screen.getByText(/备注保存失败：存储写入受限/);
      expect(warnNotice).toHaveClass('study-notice--warn');
    });
    expect(screen.getByPlaceholderText('写一句帮助自己记住的联想或备注…')).toHaveValue(validDraft);

    // 3. Retry save succeeds -> clears editor and prior error notice, displays saved note
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText('写一句帮助自己记住的联想或备注…')).not.toBeInTheDocument();
      expect(screen.queryByText(/备注保存失败/)).not.toBeInTheDocument();
      expect(screen.getByText(`个人备注：${validDraft}`)).toBeInTheDocument();
    });
  });

  it('displays load error banner with retry on initial RPC failure, disables exports until retry succeeds, then loads items and allows export', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLMock = vi.fn(() => 'blob:mock-retry-backup');
    const revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock,
      configurable: true,
      writable: true,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    let failInitialLoad = true;
    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req: { type: string; rawJson?: string }) => {
      if (req.type === 'LIST_WORDS' && failInitialLoad) {
        failInitialLoad = false;
        throw new Error('IndexedDB 读取失败');
      }
      return baseImpl(req);
    });

    try {
      render(<NotebookView onPracticeSentence={vi.fn()} />);

      await waitFor(() => {
        const alertBanner = screen.getByRole('alert');
        expect(alertBanner).toHaveTextContent('IndexedDB 读取失败');
        expect(screen.getByRole('button', { name: '重试加载' })).toBeInTheDocument();
      });

      const exportJsonBtn = screen.getByRole('button', { name: '导出 JSON 备份' });
      const exportMdBtn = screen.getByRole('button', { name: '导出 Markdown' });
      expect(exportJsonBtn).toBeDisabled();
      expect(exportMdBtn).toBeDisabled();
      expect(screen.queryByText(/暂无匹配的生词记录/)).not.toBeInTheDocument();

      fireEvent.click(exportJsonBtn);
      fireEvent.click(exportMdBtn);
      expect(createObjectURLMock).not.toHaveBeenCalled();
      expect(anchorClickSpy).not.toHaveBeenCalled();
      expect(screen.queryByText(/已导出/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '重试加载' }));

      await waitFor(() => {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('address')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '导出 JSON 备份' })).toBeEnabled();
        expect(screen.getByRole('button', { name: '导出 Markdown' })).toBeEnabled();
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        expect(createObjectURLMock).toHaveBeenCalledTimes(1);
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByText('已导出完整 JSON 备份。')).toBeInTheDocument();
      });
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        value: origCreateObjectURL,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: origRevokeObjectURL,
        configurable: true,
        writable: true,
      });
      anchorClickSpy.mockRestore();
    }
  });

  it('aggregates #sec-1 and #sec-2 URLs under a single normalized article group while preserving raw sourceUrls on entry cards', async () => {
    await upsertWordSense({
      lemma: 'nuance',
      displayWord: 'nuance',
      wordForm: 'nuance',
      inflections: ['nuance'],
      partOfSpeech: 'n.',
      contextMeaning: '细微差别',
      nuanceNote: '强调微妙层次',
      otherSenses: [],
      distractors: [],
      originalSentence: 'The essay captures the nuance of quiet leadership.',
      surroundingParagraph: 'The essay captures the nuance of quiet leadership.',
      sourceUrl: 'https://example.com/essay#sec-1',
      sourceTitle: 'Quiet Leadership Essay',
    });
    await upsertSentence({
      sentence: 'Not every signal deserves an immediate reaction.',
      translation: '并非每个信号都值得立刻做出反应。',
      surroundingParagraph: 'Not every signal deserves an immediate reaction.',
      sourceUrl: 'https://example.com/essay#sec-2',
      sourceTitle: 'Quiet Leadership Essay',
      dissection: { coreTrunk: 'Not every signal deserves a reaction.', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    render(<NotebookView onPracticeSentence={vi.fn()} />);

    // Words card preserves original #sec-1 sourceUrl
    await waitFor(() => {
      expect(screen.getByText('nuance')).toBeInTheDocument();
    });
    const wordLink = screen.getByRole('link', { name: 'Quiet Leadership Essay' });
    expect(wordLink).toHaveAttribute('href', 'https://example.com/essay#sec-1');

    // Sentences card preserves original #sec-2 sourceUrl
    fireEvent.click(screen.getByRole('button', { name: /长难句本/ }));
    const sentenceLink = screen.getByRole('link', { name: '来源：Quiet Leadership Essay' });
    expect(sentenceLink).toHaveAttribute('href', 'https://example.com/essay#sec-2');

    // Articles view aggregates #sec-1 and #sec-2 into a single article card
    fireEvent.click(screen.getByRole('button', { name: /按文章浏览 \(3\)/ }));
    expect(screen.getAllByText('Quiet Leadership Essay')).toHaveLength(1);
    const articleLink = screen.getByRole('link', { name: 'https://example.com/essay' });
    expect(articleLink).toHaveAttribute('href', 'https://example.com/essay');
    const essayCard = articleLink.closest('article');
    expect(essayCard).not.toBeNull();
    expect(essayCard).toHaveTextContent('1 个生词义项 · 1 条长难句');
    expect(essayCard).toHaveTextContent('nuance');
    expect(essayCard).toHaveTextContent('Not every signal deserves an immediate reaction.');
  });

  it('toggles per-sense mute via SET_SENSE_STATE and displays muted pill', async () => {
    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('address')).toBeInTheDocument();
    });

    const muteButtons = screen.getAllByRole('button', { name: '静音此义项' });
    expect(muteButtons).toHaveLength(2);
    expect(screen.queryByText('义项已静音')).not.toBeInTheDocument();

    fireEvent.click(muteButtons[0]);

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'SET_SENSE_STATE',
          patch: { muted: true },
        }),
      );
      expect(screen.getByText('义项已静音')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '恢复此义项' })).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: '静音此义项' })).toHaveLength(1);
    });

    fireEvent.click(screen.getByRole('button', { name: '恢复此义项' }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'SET_SENSE_STATE',
          patch: { muted: false },
        }),
      );
      expect(screen.queryByText('义项已静音')).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: '静音此义项' })).toHaveLength(2);
    });
  });

  it('renders sentence followUpHistory turns and saved imitation count pill in sentences view', async () => {
    const { entry } = await upsertSentence({
      sentence: 'Rarely have such modest tools produced such durable clarity.',
      translation: '如此朴素的工具很少能带来如此持久的清晰感。',
      surroundingParagraph: 'Rarely have such modest tools produced such durable clarity.',
      sourceUrl: 'https://example.com/clarity-tools',
      sourceTitle: 'Modest Tools',
      dissection: {
        coreTrunk: 'Modest tools have rarely produced durable clarity.',
        clauses: [],
        grammarPoints: ['否定副词前置倒装'],
      },
      extensions: { patterns: [], examples: [] },
      followUpHistory: [
        { role: 'user', content: '这里为什么把 have 提前了？', createdAt: 100 },
        { role: 'assistant', content: '否定副词 Rarely 置于句首会触发部分倒装。', createdAt: 200 },
      ],
    });
    await saveSentenceImitation(
      entry.id,
      'Rarely have quiet habits produced such lasting calm.',
      '倒装结构非常自然准确。',
      300,
    );
    await saveSentenceImitation(
      entry.id,
      'Seldom have simple notes created such clear recall.',
      '句型迁移恰当。',
      400,
    );

    render(<NotebookView onPracticeSentence={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText(/长难句本 \(2\)/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /长难句本/ }));

    expect(screen.getByText('已仿写 2 次')).toBeInTheDocument();
    expect(screen.getByText('查看气泡追问记录（2 条）')).toBeInTheDocument();
    expect(screen.getByText('这里为什么把 have 提前了？')).toBeInTheDocument();
    expect(screen.getByText('否定副词 Rarely 置于句首会触发部分倒装。')).toBeInTheDocument();
  });

  it('exports ExportBundleV2 via EXPORT_NOTEBOOK_BUNDLE when available and refuses partial V1 download if RPC fails or returns invalid data', async () => {
    const readBlobText = (blob: Blob): Promise<string> => {
      if (typeof blob.text === 'function') {
        return blob.text();
      }
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('Blob read failed'));
        reader.readAsText(blob);
      });
    };

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const capturedBlobs: Blob[] = [];
    const createObjectURLMock = vi.fn((blob: Blob) => {
      capturedBlobs.push(blob);
      return `blob:mock-v2-${capturedBlobs.length}`;
    });
    const revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock,
      configurable: true,
      writable: true,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      render(<NotebookView onPracticeSentence={vi.fn()} />);
      await waitFor(() => {
        expect(screen.getByText('address')).toBeInTheDocument();
      });

      // 1. EXPORT_NOTEBOOK_BUNDLE succeeds -> exports version 2 bundle
      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        expect(createObjectURLMock).toHaveBeenCalledTimes(1);
        expect(screen.getByText('已导出完整 JSON 备份。')).toBeInTheDocument();
      });
      expect(sendMessageMock).toHaveBeenCalledWith({ type: 'EXPORT_NOTEBOOK_BUNDLE' });

      const v2Parsed = JSON.parse(await readBlobText(capturedBlobs[0])) as {
        version: number;
        words: unknown[];
        sentences: unknown[];
        learningItems: unknown[];
        learningSources: unknown[];
        learningEvents: unknown[];
      };
      expect(v2Parsed.version).toBe(2);
      expect(v2Parsed.words).toHaveLength(1);
      expect(v2Parsed.sentences).toHaveLength(1);
      expect(v2Parsed.learningItems).toHaveLength(3);
      expect(v2Parsed.learningSources.length).toBeGreaterThanOrEqual(2);
      expect(Array.isArray(v2Parsed.learningEvents)).toBe(true);

      // 2. EXPORT_NOTEBOOK_BUNDLE rejected -> shows warn notice and triggers ZERO additional downloads
      const baseImpl = sendMessageMock.getMockImplementation()!;
      sendMessageMock.mockImplementation(async (req: { type: string; rawJson?: string }) => {
        if (req.type === 'EXPORT_NOTEBOOK_BUNDLE') {
          return { ok: false, error: 'Unsupported RPC', code: 'INVALID_PAYLOAD' };
        }
        return baseImpl(req);
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        const warnNotice = screen.getByText(/导出完整 JSON 备份失败/);
        expect(warnNotice).toHaveClass('study-notice--warn');
      });
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('已导出完整 JSON 备份。')).not.toBeInTheDocument();

      // 3. EXPORT_NOTEBOOK_BUNDLE returns invalid non-v2 payload -> shows warn notice and triggers ZERO downloads
      sendMessageMock.mockImplementation(async (req: { type: string; rawJson?: string }) => {
        if (req.type === 'EXPORT_NOTEBOOK_BUNDLE') {
          return {
            ok: true,
            data: { version: 1, exportedAt: 1, words: [], sentences: [] },
          };
        }
        return baseImpl(req);
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        const warnNotice = screen.getByText('导出完整 JSON 备份失败，请稍后重试。');
        expect(warnNotice).toHaveClass('study-notice--warn');
      });
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        value: origCreateObjectURL,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: origRevokeObjectURL,
        configurable: true,
        writable: true,
      });
      anchorClickSpy.mockRestore();
    }
  });

  it('triggers zero downloads and displays warn notice when EXPORT_NOTEBOOK_BUNDLE fails on first export', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLMock = vi.fn(() => 'blob:should-not-happen');
    const revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock,
      configurable: true,
      writable: true,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req: { type: string; rawJson?: string }) => {
      if (req.type === 'EXPORT_NOTEBOOK_BUNDLE') {
        return { ok: false, error: 'IndexedDB 导出异常', code: 'STORAGE_ERROR' };
      }
      return baseImpl(req);
    });

    try {
      render(<NotebookView onPracticeSentence={vi.fn()} />);
      await waitFor(() => {
        expect(screen.getByText('address')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: '导出 JSON 备份' }));
      await waitFor(() => {
        const warnNotice = screen.getByText(/导出完整 JSON 备份失败：IndexedDB 导出异常/);
        expect(warnNotice).toHaveClass('study-notice--warn');
      });
      expect(createObjectURLMock).not.toHaveBeenCalled();
      expect(anchorClickSpy).not.toHaveBeenCalled();
      expect(screen.queryByText('已导出完整 JSON 备份。')).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        value: origCreateObjectURL,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: origRevokeObjectURL,
        configurable: true,
        writable: true,
      });
      anchorClickSpy.mockRestore();
    }
  });
});
