import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { handleRuntimeMessage } from '../../src/background/router';
import { MAX_EXPORT_BUNDLE_BYTES, MAX_USER_NOTE_CHARS } from '../../src/shared/validation/limits';
import { resetDbForTest } from '../../src/storage/db';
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
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      const calmNotice = screen.getByText('已导出完整 JSON 备份。');
      expect(calmNotice).not.toHaveClass('study-notice--warn');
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
      expect(createObjectURLMock).toHaveBeenCalledTimes(2);
      expect(anchorClickSpy).toHaveBeenCalledTimes(2);
      const warnNotice = screen.getByText(/超过 10 MB 恢复上限/);
      expect(warnNotice).toHaveClass('study-notice--warn');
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
      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText('已导出完整 JSON 备份。')).toBeInTheDocument();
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
