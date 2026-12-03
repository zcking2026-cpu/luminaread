import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { DialogBubble } from '../../src/content/components/DialogBubble';
import type {
  StreamDonePayload,
  StreamRequest,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../src/shared/types/messages';
import {
  MAX_FOLLOWUP_HISTORY_TURNS,
  MAX_FOLLOWUP_TURN_CHARS,
} from '../../src/shared/validation/limits';
import type { SelectionSnapshot } from '../../src/content/selection';

const sampleSnapshot: SelectionSnapshot = {
  text: 'address',
  rect: { top: 100, left: 120, bottom: 120, right: 180, width: 60, height: 20 },
  sentence: 'The committee must address these systemic concerns.',
  paragraph: 'The committee must address these systemic concerns before next quarter.',
  sourceUrl: 'https://example.com/policy',
  sourceTitle: 'Policy Notes',
};

const existingWordView: TabWordView = {
  wordId: 'w_existing',
  senseId: 's_old',
  displayWord: 'address',
  contextMeaning: '正式演讲',
  nuanceNote: '用于公开场合致辞',
  distractors: [],
  masteryLevel: 1,
  isSavedOnCurrentOrigin: false,
  encounterToken: 'enc_existing_1',
};

describe('DialogBubble', () => {
  it('streams word context guidance, shows minimal existing-sense badge without cross-origin leaks, supports token-scoped undo and followUpWriteToken chat', async () => {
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
    const onUndoTabSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <DialogBubble
        snapshot={sampleSnapshot}
        initialMode="word"
        autoSave={true}
        existingWord={existingWordView}
        onClose={onClose}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onUndoTabSave={onUndoTabSave}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
      />,
    );

    // Minimal existing sense badge shown immediately without cross-origin URLs/sentences
    expect(screen.getByText(/学习本中已收录该词当前义项/)).toBeInTheDocument();
    expect(screen.getByText('正式演讲')).toBeInTheDocument();
    expect(openStream).toHaveBeenCalledTimes(1);

    // Stream prose then complete with structured data + TabWordSaveReceipt
    act(() => {
      activeHandlers!.onDelta('这里的 address 强调正面应对。');
    });
    expect(screen.getByText(/这里的 address 强调正面应对/)).toBeInTheDocument();

    const tabWordReceipt: TabWordSaveReceipt = {
      wordId: 'w_existing',
      senseId: 's_new',
      displayWord: 'address',
      contextMeaning: '处理；解决',
      masteryLevel: 0,
      deduplicated: false,
      undoToken: 'undo_tok_word_1',
      followUpWriteToken: 'fu_tok_word_1',
    };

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
        tabWordReceipt,
        followUpWriteToken: 'fu_tok_word_1',
      });
    });

    expect(screen.getByText('处理；解决')).toBeInTheDocument();

    // Follow-up chat BEFORE undo includes savedWordId, savedSenseId, and followUpWriteToken
    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '可以替换成 tackle 吗？' } });
    fireEvent.submit(input.closest('form')!);
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0]).toMatchObject({
      kind: 'FOLLOW_UP',
      question: '可以替换成 tackle 吗？',
      savedWordId: 'w_existing',
      savedSenseId: 's_new',
      followUpWriteToken: 'fu_tok_word_1',
    });
    act(() => {
      activeHandlers!.onDone({ fullProse: '可以，tackle 语气更积极果断。' });
    });
    expect(screen.getByText(/tackle 语气更积极果断/)).toBeInTheDocument();

    // Undo uses token-scoped onUndoTabSave(undoToken)
    const undoBtn = screen.getByRole('button', { name: /已收录/ });
    await act(async () => {
      fireEvent.click(undoBtn);
    });
    expect(onUndoTabSave).toHaveBeenCalledWith('undo_tok_word_1');

    // Follow-up AFTER undo omits savedWordId/followUpWriteToken cleanly
    fireEvent.change(input, { target: { value: '撤销后还能继续问吗？' } });
    fireEvent.submit(input.closest('form')!);
    expect(openStream).toHaveBeenCalledTimes(3);
    expect(openStream.mock.calls[2][0]).toMatchObject({
      kind: 'FOLLOW_UP',
      question: '撤销后还能继续问吗？',
    });
    expect(openStream.mock.calls[2][0]).not.toHaveProperty('savedWordId');
    expect(openStream.mock.calls[2][0]).not.toHaveProperty('followUpWriteToken');

    // Esc closes bubble
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows non-undoable saved badge when receipt is deduplicated (no undoToken) and caps FOLLOW_UP history to 12 turns', async () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onUndoTabSave = vi.fn();

    render(
      <DialogBubble
        snapshot={sampleSnapshot}
        initialMode="word"
        autoSave={true}
        existingWord={existingWordView}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onUndoTabSave={onUndoTabSave}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
      />,
    );

    act(() => {
      activeHandlers!.onDone({
        fullProse: '说明',
        structuredWord: {
          lemma: 'address',
          displayWord: 'address',
          inflections: ['addressed'],
          contextMeaning: '处理；解决',
          nuanceNote: '强调正视问题',
          otherSenses: [],
          distractors: [],
        },
        tabWordReceipt: {
          wordId: 'w_existing',
          senseId: 's_old',
          displayWord: 'address',
          contextMeaning: '处理；解决',
          masteryLevel: 1,
          deduplicated: true,
          followUpWriteToken: 'fu_tok_dedup',
        },
      });
    });

    const dedupBtn = screen.getByRole('button', { name: /已在学习本/ });
    expect(dedupBtn).toBeDisabled();
    fireEvent.click(dedupBtn);
    expect(onUndoTabSave).not.toHaveBeenCalled();

    // Submit 8 Q&A pairs (16 messages in state), verify outgoing history is capped at MAX_FOLLOWUP_HISTORY_TURNS (12)
    const input = screen.getByPlaceholderText(/继续追问/);
    for (let i = 1; i <= 8; i += 1) {
      fireEvent.change(input, { target: { value: `追问 ${i}` } });
      fireEvent.submit(input.closest('form')!);
      act(() => {
        activeHandlers!.onDone({ fullProse: `回答 ${i}` });
      });
    }

    const lastCallReq = openStream.mock.calls[openStream.mock.calls.length - 1][0];
    expect(lastCallReq.kind).toBe('FOLLOW_UP');
    if (lastCallReq.kind === 'FOLLOW_UP') {
      expect(lastCallReq.history.length).toBe(MAX_FOLLOWUP_HISTORY_TURNS);
      expect(lastCallReq.history[lastCallReq.history.length - 1].content).toBe('回答 7');
      expect(lastCallReq.followUpWriteToken).toBe('fu_tok_dedup');
    }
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
        onUndoTabSave={vi.fn()}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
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
          existingWord={existingWordView}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          onUndoTabSave={vi.fn()}
          onSaveWordSense={onSaveWordSense}
          onSaveSentence={onSaveSentence}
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
        onUndoTabSave={vi.fn()}
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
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
          onUndoTabSave={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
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

  it('bounds outbound FOLLOW_UP.history turns to MAX_FOLLOWUP_TURN_CHARS while preserving the full 4,500-char assistant reply in UI state and manual word save (Batch 3 F-009)', async () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onSaveWordSense = vi.fn().mockResolvedValue({
      wordId: 'w_long',
      senseId: 's_long',
      displayWord: 'address',
      contextMeaning: '处理；解决',
      masteryLevel: 0,
      deduplicated: false,
      undoToken: 'undo_long_1',
    } satisfies TabWordSaveReceipt);

    render(
      <DialogBubble
        snapshot={sampleSnapshot}
        initialMode="word"
        autoSave={false}
        existingWord={null}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onUndoTabSave={vi.fn()}
        onSaveWordSense={onSaveWordSense}
        onSaveSentence={vi.fn()}
      />,
    );

    act(() => {
      activeHandlers!.onDone({
        fullProse: '初始讲解完成。',
        structuredWord: {
          lemma: 'address',
          displayWord: 'address',
          inflections: ['addressed'],
          contextMeaning: '处理；解决',
          nuanceNote: '正式书面语',
          otherSenses: [],
          distractors: [],
        },
      });
    });

    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '请详细展开各个语境下的用法差异。' } });
    fireEvent.submit(input.closest('form')!);

    const longAssistantReply = `PREFIX:${'详'.repeat(4486)}:SUFFIX`;
    expect(longAssistantReply.length).toBe(4500);
    expect(longAssistantReply.length).toBeGreaterThan(MAX_FOLLOWUP_TURN_CHARS);

    act(() => {
      activeHandlers!.onDone({ fullProse: longAssistantReply });
    });

    // Full untruncated 4,500-char assistant reply is visible in local React state
    expect(screen.getByText(longAssistantReply)).toBeInTheDocument();

    // Ask another follow-up question
    fireEvent.change(input, { target: { value: '那在口语中怎么替换更自然？' } });
    fireEvent.submit(input.closest('form')!);

    // Full 4,500-char reply STILL remains visible in the UI
    expect(screen.getByText(longAssistantReply)).toBeInTheDocument();

    const lastCallReq = openStream.mock.calls[openStream.mock.calls.length - 1][0];
    expect(lastCallReq.kind).toBe('FOLLOW_UP');
    if (lastCallReq.kind === 'FOLLOW_UP') {
      expect(lastCallReq.history).toHaveLength(2);
      const assistantHistoryTurn = lastCallReq.history[1];
      expect(assistantHistoryTurn.role).toBe('assistant');
      expect(assistantHistoryTurn.content.length).toBeLessThanOrEqual(MAX_FOLLOWUP_TURN_CHARS);
      expect(assistantHistoryTurn.content.length).toBe(MAX_FOLLOWUP_TURN_CHARS);
      expect(assistantHistoryTurn.content).toBe(
        longAssistantReply.slice(0, MAX_FOLLOWUP_TURN_CHARS),
      );
    }

    // Complete second follow-up and verify manual save preserves the FULL 4,500-char reply untruncated
    act(() => {
      activeHandlers!.onDone({ fullProse: '口语里常用 handle 或 deal with。' });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '+ 收录' }));
    });
    expect(onSaveWordSense).toHaveBeenCalledTimes(1);
    const savedHistory = onSaveWordSense.mock.calls[0][0].followUpHistory as Array<{
      role: string;
      content: string;
    }>;
    expect(savedHistory).toHaveLength(4);
    expect(savedHistory[1].content.length).toBe(4500);
    expect(savedHistory[1].content).toBe(longAssistantReply);
  });

  it('preserves full 4,500-char reply on manual sentence save and reports explicit error feedback when manual save rejects (Batch 3 F-009)', async () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });
    const onSaveSentence = vi
      .fn()
      .mockRejectedValueOnce(new Error('PAYLOAD_TOO_LARGE: 追问内容超出上限'))
      .mockResolvedValueOnce({
        sentenceId: 'sent_long_1',
        deduplicated: false,
        undoToken: 'undo_sent_1',
      } satisfies TabSentenceSaveReceipt);

    render(
      <DialogBubble
        snapshot={{
          ...sampleSnapshot,
          text: 'What makes the argument compelling is not its novelty, but its restraint.',
        }}
        initialMode="sentence"
        autoSave={false}
        existingWord={null}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
        openStream={openStream}
        onUndoTabSave={vi.fn()}
        onSaveWordSense={vi.fn()}
        onSaveSentence={onSaveSentence}
      />,
    );

    act(() => {
      activeHandlers!.onDone({
        fullProse: '长难句拆解完成。',
        structuredSentence: {
          translation: '让论证令人信服的是克制而非新奇。',
          dissection: {
            coreTrunk: 'What makes the argument compelling is not A, but B.',
            clauses: [],
            grammarPoints: ['not A, but B'],
          },
          extensions: {
            patterns: [],
            examples: [],
          },
        },
      });
    });

    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '展开讲讲这个句式。' } });
    fireEvent.submit(input.closest('form')!);

    const longAssistantReply = `SENT_PREFIX:${'解'.repeat(4476)}:SENT_SUFFIX`;
    expect(longAssistantReply.length).toBe(4500);
    act(() => {
      activeHandlers!.onDone({ fullProse: longAssistantReply });
    });

    // First manual save rejects -> explicit user-visible failure feedback, button stays unsaved
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '+ 收录' }));
    });
    expect(onSaveSentence).toHaveBeenCalledTimes(1);
    expect(onSaveSentence.mock.calls[0][0].followUpHistory[1].content).toBe(longAssistantReply);
    expect(screen.getByText(/收录失败：PAYLOAD_TOO_LARGE/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ 收录' })).toBeInTheDocument();

    // Retry manual save succeeds with full 4,500-char reply preserved and clears error feedback
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '+ 收录' }));
    });
    expect(onSaveSentence).toHaveBeenCalledTimes(2);
    expect(onSaveSentence.mock.calls[1][0].followUpHistory[1].content).toBe(longAssistantReply);
    expect(screen.queryByText(/收录失败/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已收录/ })).toBeInTheDocument();
  });
});
