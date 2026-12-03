import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { DialogBubble } from '../../src/content/components/DialogBubble';
import type { StreamDonePayload, StreamRequest } from '../../src/shared/types/messages';
import type { WordEntry } from '../../src/shared/types/models';
import type { SelectionSnapshot } from '../../src/content/selection';

const sampleSnapshot: SelectionSnapshot = {
  text: 'address',
  rect: { top: 100, left: 120, bottom: 120, right: 180, width: 60, height: 20 },
  sentence: 'The committee must address these systemic concerns.',
  paragraph: 'The committee must address these systemic concerns before next quarter.',
  sourceUrl: 'https://example.com/policy',
  sourceTitle: 'Policy Notes',
};

const existingWord: WordEntry = {
  id: 'w_existing',
  lemma: 'address',
  displayWord: 'address',
  inflections: ['address', 'addressed'],
  muted: false,
  createdAt: 1000,
  updatedAt: 1000,
  senses: [
    {
      senseId: 's_old',
      wordForm: 'address',
      contextMeaning: '正式演讲',
      nuanceNote: '用于公开场合致辞',
      otherSenses: [],
      distractors: [],
      originalSentence: 'Her keynote address moved the room.',
      surroundingParagraph: 'Her keynote address moved the room.',
      sourceUrl: 'https://example.com/old',
      sourceTitle: 'Summit',
      followUpHistory: [],
      masteryLevel: 1,
      encounterCount: 1,
      muted: false,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ],
};

describe('DialogBubble', () => {
  it('streams word context guidance, shows existing senses badge, supports undo save and follow-up chat', async () => {
    const abortFn = vi.fn();
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: abortFn };
    });
    const onRemoveWordSense = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <DialogBubble
        snapshot={sampleSnapshot}
        initialMode="word"
        autoSave={true}
        existingWord={existingWord}
        onClose={onClose}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onRemoveWordSense={onRemoveWordSense}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
        onDeleteSentence={vi.fn()}
      />,
    );

    // Past senses badge shown immediately
    expect(screen.getByText(/曾收录过该词的 1 个语境义项/)).toBeInTheDocument();
    expect(openStream).toHaveBeenCalledTimes(1);

    // Stream prose then complete with structured data
    act(() => {
      activeHandlers!.onDelta('这里的 address 强调正面应对。');
    });
    expect(screen.getByText(/这里的 address 强调正面应对/)).toBeInTheDocument();

    act(() => {
      activeHandlers!.onDone({
        fullProse: '这里的 address 强调正面应对。',
        structuredWord: {
          lemma: 'address',
          displayWord: 'address',
          inflections: ['addressed'],
          phonetic: '/əˈdres/',
          partOfSpeech: 'v.',
          contextMeaning: '处理；解决',
          nuanceNote: '正式书面语，强调正面采取措施。',
          otherSenses: ['演讲', '地址'],
          distractors: [{ meaning: '回避', distinctionNote: '语义相反' }],
        },
        savedWord: existingWord,
        savedSense: { ...existingWord.senses[0], senseId: 's_new', contextMeaning: '处理；解决' },
      });
    });

    expect(screen.getByText('处理；解决')).toBeInTheDocument();
    const undoBtn = screen.getByRole('button', { name: /已收录/ });
    await act(async () => {
      fireEvent.click(undoBtn);
    });
    expect(onRemoveWordSense).toHaveBeenCalledWith('w_existing', 's_new');

    // Follow-up chat
    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '可以替换成 tackle 吗？' } });
    fireEvent.submit(input.closest('form')!);
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0]).toMatchObject({
      kind: 'FOLLOW_UP',
      question: '可以替换成 tackle 吗？',
    });
    act(() => {
      activeHandlers!.onDone({ fullProse: '可以，tackle 语气更积极果断。' });
    });
    expect(screen.getByText(/tackle 语气更积极果断/)).toBeInTheDocument();

    // Esc closes bubble
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gracefully shows prose and retry when structured payload is null (malformed LLM JSON) and supports mode switch', () => {
    const abortFn = vi.fn();
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: abortFn };
    });
    const onOpenSettings = vi.fn();

    render(
      <DialogBubble
        snapshot={{
          ...sampleSnapshot,
          text: 'What makes the argument compelling is not its novelty, but its restraint.',
        }}
        initialMode="sentence"
        autoSave={true}
        existingWord={null}
        onClose={vi.fn()}
        onOpenSettings={onOpenSettings}
        openStream={openStream}
        onRemoveWordSense={vi.fn()}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
        onDeleteSentence={vi.fn()}
      />,
    );

    act(() => {
      activeHandlers!.onDone({
        fullProse: '主干是 What makes... is not A, but B，通过先抑后扬突出克制。',
        structuredSentence: null,
      });
    });

    expect(screen.getByText(/通过先抑后扬突出克制/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /重新生成/ })).toBeInTheDocument();

    // Switch mode to word
    fireEvent.click(screen.getByRole('button', { name: /按生词讲解/ }));
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0].kind).toBe('WORD_LOOKUP');

    // Missing config error links to settings
    act(() => {
      activeHandlers!.onError({ message: '请先配置模型', code: 'MISSING_CONFIG' });
    });
    fireEvent.click(screen.getByRole('button', { name: /前往模型设置/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('supports quick-translate mode: sends QUICK_TRANSLATE, renders translation with copy button, hides save button, and shows no parseFallback notice', async () => {
    const abortFn = vi.fn();
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: abortFn };
    });
    const onSaveWordSense = vi.fn();
    const onSaveSentence = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      const longParagraph = 'We will inspect how packet inspection works across modern switches.';
      render(
        <DialogBubble
          snapshot={{
            ...sampleSnapshot,
            text: longParagraph,
            sentence: longParagraph,
          }}
          initialMode="translate"
          autoSave={true}
          existingWord={existingWord}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          onRemoveWordSense={vi.fn()}
          onSaveWordSense={onSaveWordSense}
          onSaveSentence={onSaveSentence}
          onDeleteSentence={vi.fn()}
        />,
      );

      expect(openStream).toHaveBeenCalledTimes(1);
      expect(openStream.mock.calls[0][0]).toEqual({
        kind: 'QUICK_TRANSLATE',
        text: longParagraph,
        paragraph: sampleSnapshot.paragraph,
        sourceTitle: sampleSnapshot.sourceTitle,
        sourceUrl: sampleSnapshot.sourceUrl,
        translationStyle: 'standard',
      });
      expect(screen.getByRole('button', { name: '快速翻译' })).toHaveClass('lr-chip-btn--active');

      act(() => {
        activeHandlers!.onDelta('我们将探讨现代交换机中');
      });
      expect(screen.getByText('译文')).toBeInTheDocument();
      expect(screen.getByText('我们将探讨现代交换机中')).toBeInTheDocument();

      act(() => {
        activeHandlers!.onDone({
          fullProse: '我们将探讨现代交换机中的数据包检测是如何工作的。',
        });
      });

      expect(
        screen.getByText('我们将探讨现代交换机中的数据包检测是如何工作的。'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /收录/ })).not.toBeInTheDocument();
      expect(onSaveWordSense).not.toHaveBeenCalled();
      expect(onSaveSentence).not.toHaveBeenCalled();
      expect(screen.queryByText(/结构化卡片字段未能完整解析/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /重新生成/ })).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '复制译文' }));
      });
      expect(writeText).toHaveBeenCalledWith(
        '我们将探讨现代交换机中的数据包检测是如何工作的。',
      );
      expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument();

      const input = screen.getByPlaceholderText(/继续追问/);
      fireEvent.change(input, { target: { value: '这里的 switches 翻成交换机准确吗？' } });
      fireEvent.submit(input.closest('form')!);
      expect(openStream).toHaveBeenCalledTimes(2);
      expect(openStream.mock.calls[1][0]).toMatchObject({
        kind: 'FOLLOW_UP',
        mode: 'free',
        sourceUrl: sampleSnapshot.sourceUrl,
        question: '这里的 switches 翻成交换机准确吗？',
      });
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('invokes onUsageUpdated on stream onDone and onError across analysis and follow-up calls', async () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string; usagePersisted?: boolean }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onUsageUpdated = vi.fn();

    render(
      <DialogBubble
        snapshot={sampleSnapshot}
        initialMode="translate"
        autoSave={false}
        existingWord={null}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onUsageUpdated={onUsageUpdated}
        onRemoveWordSense={vi.fn()}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
        onDeleteSentence={vi.fn()}
      />,
    );

    act(() => {
      activeHandlers!.onDone({ fullProse: '译文', usagePersisted: true });
    });
    expect(onUsageUpdated).toHaveBeenCalledWith({ usagePersisted: true });

    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '为什么这么翻译？' } });
    fireEvent.submit(input.closest('form')!);

    act(() => {
      activeHandlers!.onError({
        message: '连接断开',
        code: 'NETWORK_ERROR',
        usagePersisted: false,
      });
    });
    expect(onUsageUpdated).toHaveBeenCalledWith({ usagePersisted: false });
  });

  it('forwards concise translationStyle, renders <mark class="lr-key-highlight"> safely, and strips markers on copy while preserving == operators (F-008)', async () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: { fullProse: string }) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;

    const openStream = vi.fn((_req, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      render(
        <DialogBubble
          snapshot={sampleSnapshot}
          initialMode="translate"
          autoSave={false}
          translationStyle="concise"
          highlightKeyPoints={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          onRemoveWordSense={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
          onDeleteSentence={vi.fn()}
        />,
      );

      expect(openStream.mock.calls[0][0]).toMatchObject({
        kind: 'QUICK_TRANSLATE',
        translationStyle: 'concise',
      });

      act(() => {
        activeHandlers!.onDone({
          fullProse:
            '核心：[[hl]]阻断 SSH 爆破[[/hl]]，当 a == b && c == d 时输出 \\[[hl]]raw\\[[/hl]]。',
        });
      });

      const proseEl = document.querySelector('.lr-translate-card .lr-prose') as HTMLElement;
      expect(proseEl.dataset.lrHighlights).toBe('off');
      expect(proseEl.querySelector('mark.lr-key-highlight')?.textContent).toBe('阻断 SSH 爆破');
      expect(proseEl.textContent).toBe(
        '核心：阻断 SSH 爆破，当 a == b && c == d 时输出 [[hl]]raw[[/hl]]。',
      );

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '复制译文' }));
      });
      expect(writeText).toHaveBeenCalledWith(
        '核心：阻断 SSH 爆破，当 a == b && c == d 时输出 [[hl]]raw[[/hl]]。',
      );
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });
});
