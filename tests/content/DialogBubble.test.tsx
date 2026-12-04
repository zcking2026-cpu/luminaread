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
import {
  collectViewportExcerptManifest,
  verifyExcerptStillValid,
  type SelectionSnapshot,
} from '../../src/content/selection';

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
        mode: 'sentence',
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

  it('collects eligible viewport excerptManifest in free mode, ignores hidden/closed details/UI/nav/code/inputs, sends expectedPageUrl + generation, and drops raw paragraph bypass (F-010)', () => {
    document.body.innerHTML = `
      <main>
        <h1 id="h1-main">Resilient Stream Architecture</h1>
        <p id="p-visible-1">First visible paragraph explaining how backpressure works.</p>
        <p id="p-hidden" style="display: none">Hidden secret paragraph that must never be collected.</p>
        <p id="p-attr-hidden" hidden>Attribute hidden paragraph that must never be collected.</p>
        <details id="det-closed">
          <summary>Toggle details heading</summary>
          <p id="p-closed-details">Closed details body paragraph that must remain hidden.</p>
        </details>
        <div id="luminaread-root"><p id="p-own-ui">Extension UI paragraph should be excluded.</p></div>
        <nav><p id="p-nav">Navigation paragraph should be excluded.</p></nav>
        <pre><code>const excludedCodeSnippet = "never collect";</code></pre>
        <p id="p-with-input">Enter value here <input type="text" /> inside paragraph.</p>
        <p id="p-visible-2">Second visible paragraph covering circuit breakers and isolation.</p>
      </main>
    `;

    try {
      const openStream = vi.fn((_req: StreamRequest) => ({ abort: vi.fn() }));
      render(
        <DialogBubble
          snapshot={{
            ...sampleSnapshot,
            text: '',
            sentence: '',
            paragraph: 'RAW_UNVALIDATED_PARAGRAPH_BYPASS',
          }}
          initialMode="free"
          autoSave={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          getNavigationGeneration={() => 4}
          onUndoTabSave={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
        />,
      );

      const input = screen.getByPlaceholderText(/继续追问/);
      fireEvent.change(input, { target: { value: '请总结当前页面讲了什么？' } });
      fireEvent.submit(input.closest('form')!);

      expect(openStream).toHaveBeenCalledTimes(1);
      const req = openStream.mock.calls[0][0];
      expect(req.kind).toBe('FOLLOW_UP');
      if (req.kind === 'FOLLOW_UP') {
        expect(req.mode).toBe('free');
        expect(req.paragraph).toBe('');
        expect(req.expectedPageUrl).toBe(window.location.href);
        expect(req.articleNavigationGeneration).toBe(4);
        expect(req.excerptManifest).toBeDefined();

        const joinedTexts = req.excerptManifest!.map((item) => item.text).join('\n');
        expect(joinedTexts).toContain('Resilient Stream Architecture');
        expect(joinedTexts).toContain('First visible paragraph explaining how backpressure works.');
        expect(joinedTexts).toContain('Second visible paragraph covering circuit breakers and isolation.');
        expect(joinedTexts).not.toContain('Hidden secret paragraph');
        expect(joinedTexts).not.toContain('Attribute hidden paragraph');
        expect(joinedTexts).not.toContain('Closed details body paragraph');
        expect(joinedTexts).not.toContain('Extension UI paragraph');
        expect(joinedTexts).not.toContain('Navigation paragraph');
        expect(joinedTexts).not.toContain('excludedCodeSnippet');
        expect(joinedTexts).not.toContain('Enter value here');
        expect(joinedTexts).not.toContain('RAW_UNVALIDATED_PARAGRAPH_BYPASS');
        expect(req.excerptManifest![0].excerptId).toBe('P1');
        expect(req.excerptManifest![0].sourceRevision).toBeGreaterThanOrEqual(0);
      }
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('prioritizes viewport-intersecting blocks, enforces item/total caps, renders followUpMeta, and degrades stale/unknown [P#] citations to plain text (P0-5e, F-010)', () => {
    document.body.innerHTML = `
      <p id="p-offscreen">Offscreen distant paragraph located far below the viewport.</p>
      <p id="p-view-1">First viewport paragraph describing deterministic hashing.</p>
      <p id="p-view-2">Second viewport paragraph describing navigation generation fences.</p>
    `;

    try {
      const pOffscreen = document.getElementById('p-offscreen') as HTMLElement;
      const pView1 = document.getElementById('p-view-1') as HTMLElement;
      const pView2 = document.getElementById('p-view-2') as HTMLElement;

      pOffscreen.getBoundingClientRect = () =>
        ({ top: 2400, bottom: 2500, left: 0, right: 500, width: 500, height: 100 }) as DOMRect;
      pView1.getBoundingClientRect = () =>
        ({ top: 80, bottom: 160, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;
      pView2.getBoundingClientRect = () =>
        ({ top: 200, bottom: 280, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;

      pView1.scrollIntoView = vi.fn();
      pView2.scrollIntoView = vi.fn();

      // Verify manifest prioritization and caps directly
      const capped = collectViewportExcerptManifest(document, {
        maxItems: 3,
        maxItemChars: 24,
        maxTotalChars: 50,
      });
      expect(capped.manifest).toHaveLength(2);
      expect(capped.manifest[0].excerptId).toBe('P1');
      expect(capped.manifest[0].text.length).toBeLessThanOrEqual(24);
      expect(capped.manifest[0].text).toContain('First viewport');
      expect(capped.manifest[1].excerptId).toBe('P2');
      expect(capped.manifest[1].text.length).toBeLessThanOrEqual(24);
      expect(capped.manifest[1].text).toContain('Second viewport');
      expect(capped.manifest[0].text.length + capped.manifest[1].text.length).toBeLessThanOrEqual(50);
      expect(verifyExcerptStillValid(pView1, capped.manifest[0])).toBe(true);
      expect(
        collectViewportExcerptManifest(document, { maxItems: 1 }).manifest,
      ).toHaveLength(1);

      // When NO blocks intersect viewport, closest to viewport center comes first
      pView1.getBoundingClientRect = () =>
        ({ top: -1500, bottom: -1400, left: 0, right: 500, width: 500, height: 100 }) as DOMRect;
      pView2.getBoundingClientRect = () =>
        ({ top: 900, bottom: 980, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;
      const offscreenClosest = collectViewportExcerptManifest(document);
      expect(offscreenClosest.manifest[0].text).toContain('Second viewport');
      expect(offscreenClosest.elementsByExcerptId.get('P1')).toBe(pView2);

      // Restore intersecting geometry for bubble interaction below
      pView1.getBoundingClientRect = () =>
        ({ top: 80, bottom: 160, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;
      pView2.getBoundingClientRect = () =>
        ({ top: 200, bottom: 280, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;

      let navGen = 7;
      let activeHandlers: {
        onDelta: (t: string) => void;
        onDone: (p: StreamDonePayload) => void;
        onError: (e: { message: string; code: string }) => void;
      } | null = null;
      const openStream = vi.fn((_req: StreamRequest, handlers) => {
        activeHandlers = handlers;
        return { abort: vi.fn() };
      });

      render(
        <DialogBubble
          snapshot={{ ...sampleSnapshot, text: '', sentence: '', paragraph: '' }}
          initialMode="free"
          autoSave={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          getNavigationGeneration={() => navGen}
          onUndoTabSave={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
        />,
      );

      const input = screen.getByPlaceholderText(/继续追问/);
      fireEvent.change(input, { target: { value: '这两个段落各自在讲什么？' } });
      fireEvent.submit(input.closest('form')!);

      act(() => {
        activeHandlers!.onDone({
          fullProse: '见 [P1] 与 [P2]，另外 [P99] 并未提供。',
          followUpMeta: {
            keyTakeaway: '通过哈希校验与代数围栏保障引用可信度。',
            relatedTerms: ['deterministic hashing', 'generation fence'],
          },
        });
      });

      // followUpMeta keyTakeaway + relatedTerms rendered cleanly
      expect(screen.getByText('通过哈希校验与代数围栏保障引用可信度。')).toBeInTheDocument();
      expect(screen.getByText('deterministic hashing')).toBeInTheDocument();
      expect(screen.getByText('generation fence')).toBeInTheDocument();

      // [P1] and [P2] are clickable buttons; [P99] is plain text (never a button)
      const p1Btn = screen.getByRole('button', { name: '[P1]' });
      const p2Btn = screen.getByRole('button', { name: '[P2]' });
      expect(screen.queryByRole('button', { name: '[P99]' })).not.toBeInTheDocument();
      expect(screen.getByText(/\[P99\]/)).toBeInTheDocument();

      // Clicking valid [P1] scrolls pView1 into view
      fireEvent.click(p1Btn);
      expect(pView1.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });

      // Mutate pView1 text in DOM -> clicking [P1] does NOT scroll and degrades button to plain text
      pView1.textContent = 'Mutated text after assistant response.';
      fireEvent.click(p1Btn);
      expect(pView1.scrollIntoView).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: '[P1]' })).not.toBeInTheDocument();
      expect(screen.getByText(/\[P1\]/)).toBeInTheDocument();

      // Bump navigationGeneration -> clicking [P2] does NOT scroll and degrades button to plain text
      navGen = 8;
      fireEvent.click(p2Btn);
      expect(pView2.scrollIntoView).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: '[P2]' })).not.toBeInTheDocument();
      expect(screen.getByText(/\[P2\]/)).toBeInTheDocument();
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('clears stale followUps, followUpMeta, draft, and streaming state when switching bubble modes (P0-5e)', () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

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
        onSaveWordSense={vi.fn()}
        onSaveSentence={vi.fn()}
      />,
    );

    act(() => {
      activeHandlers!.onDone({
        fullProse: '单词讲解完成。',
        structuredWord: {
          lemma: 'address',
          displayWord: 'address',
          inflections: ['addressed'],
          contextMeaning: '处理',
          nuanceNote: '书面',
          otherSenses: [],
          distractors: [],
        },
      });
    });

    const input = screen.getByPlaceholderText(/继续追问/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '旧模式下的追问' } });
    fireEvent.submit(input.closest('form')!);
    act(() => {
      activeHandlers!.onDone({
        fullProse: '旧模式下的回答。',
        followUpMeta: {
          keyTakeaway: '旧模式要点',
          relatedTerms: ['legacy term'],
        },
      });
    });
    expect(screen.getByText('旧模式下的追问')).toBeInTheDocument();
    expect(screen.getByText('旧模式下的回答。')).toBeInTheDocument();
    expect(screen.getByText('旧模式要点')).toBeInTheDocument();
    expect(screen.getByText('legacy term')).toBeInTheDocument();

    // Type draft then switch mode to sentence -> followUps, followUpMeta, and draft must all clear
    fireEvent.change(input, { target: { value: '未发送的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: /按长难句拆解/ }));

    expect(screen.queryByText('旧模式下的追问')).not.toBeInTheDocument();
    expect(screen.queryByText('旧模式下的回答。')).not.toBeInTheDocument();
    expect(screen.queryByText('旧模式要点')).not.toBeInTheDocument();
    expect(screen.queryByText('legacy term')).not.toBeInTheDocument();
    expect(input.value).toBe('');
    expect(openStream).toHaveBeenCalledTimes(3);
    expect(openStream.mock.calls[2][0].kind).toBe('SENTENCE_DISSECT');
  });

  it('blocks free-mode FOLLOW_UP dispatch when navigation generation advances between manifest collection and dispatch (F-010)', () => {
    document.body.innerHTML = '<p id="p1">Paragraph present before navigation.</p>';
    try {
      let navGen = 0;
      const p1 = document.getElementById('p1') as HTMLElement;
      p1.getBoundingClientRect = () => {
        // Simulate SPA navigation advancing generation mid-collection before dispatch
        navGen = 1;
        return { top: 20, bottom: 60, left: 0, right: 400, width: 400, height: 40 } as DOMRect;
      };
      const openStream = vi.fn((_req: StreamRequest) => ({ abort: vi.fn() }));
      render(
        <DialogBubble
          snapshot={{ ...sampleSnapshot, text: '', sentence: '', paragraph: '' }}
          initialMode="free"
          autoSave={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          getNavigationGeneration={() => navGen}
          onUndoTabSave={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
        />,
      );

      const input = screen.getByPlaceholderText(/继续追问/);
      fireEvent.change(input, { target: { value: '生成时发生跳转' } });
      fireEvent.submit(input.closest('form')!);

      expect(openStream).not.toHaveBeenCalled();
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('sends targetText: "" and paragraph: "" with excerptManifest when switching a selection-backed dialog to free mode (A3 F-004)', () => {
    document.body.innerHTML = '<main><h1>Title</h1><p id="p1">Manifest paragraph for free ask.</p></main>';
    try {
      const openStream = vi.fn((_req: StreamRequest) => ({ abort: vi.fn() }));
      render(
        <DialogBubble
          snapshot={sampleSnapshot}
          initialMode="word"
          autoSave={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          getNavigationGeneration={() => 9}
          onUndoTabSave={vi.fn()}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
        />,
      );

      // Switch selection-backed dialog to free mode ("全文提问")
      fireEvent.click(screen.getByRole('button', { name: '全文提问' }));

      const input = screen.getByPlaceholderText(/继续追问/);
      fireEvent.change(input, { target: { value: '总结全文核心意思' } });
      fireEvent.submit(input.closest('form')!);

      const followUpCall = openStream.mock.calls
        .map((c) => c[0])
        .find((req) => req.kind === 'FOLLOW_UP');
      expect(followUpCall).toBeDefined();
      if (followUpCall?.kind === 'FOLLOW_UP') {
        expect(followUpCall.mode).toBe('free');
        expect(followUpCall.targetText).toBe('');
        expect(followUpCall.paragraph).toBe('');
        expect(followUpCall.expectedPageUrl).toBe(window.location.href);
        expect(followUpCall.articleNavigationGeneration).toBe(9);
        expect(followUpCall.outlineHeadings).toEqual(['H1: Title']);
        expect(followUpCall.excerptManifest?.length).toBeGreaterThanOrEqual(1);
      }
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('renders 0-token local glossary badge and deep AI explain button when localGlossaryMatch is true (A1 F-008)', () => {
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    render(
      <DialogBubble
        snapshot={{ ...sampleSnapshot, text: 'zero trust', sentence: 'We adopt zero trust.' }}
        initialMode="word"
        initialSelectionKind="concept"
        autoSave={false}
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
      kind: 'WORD_LOOKUP',
      selectionKind: 'concept',
    });
    expect(openStream.mock.calls[0][0]).not.toHaveProperty('forceDeepExplain');

    act(() => {
      activeHandlers!.onDone({
        fullProse: '本地已确认术语：零信任',
        localGlossaryMatch: true,
        structuredWord: {
          lemma: 'zero trust',
          displayWord: 'zero trust',
          inflections: [],
          contextMeaning: '零信任',
          nuanceNote: '来自本地确认术语表',
          otherSenses: [],
          distractors: [],
        },
      });
    });

    expect(screen.getByText('已命中本地确认术语 · 0 Token')).toBeInTheDocument();
    const deepBtn = screen.getByRole('button', { name: '深度 AI 上下文解析' });
    expect(deepBtn).toBeInTheDocument();

    fireEvent.click(deepBtn);
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0]).toMatchObject({
      kind: 'WORD_LOOKUP',
      word: 'zero trust',
      selectionKind: 'concept',
      forceDeepExplain: true,
    });
  });
});
