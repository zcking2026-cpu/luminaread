import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRuntimeMessage } from '../../src/background/router';
import type { StreamDonePayload, StreamRequest } from '../../src/shared/types/messages';
import type { SentencePuzzle } from '../../src/shared/types/puzzle';
import { resetDbForTest } from '../../src/storage/db';
import { listReviewLogs } from '../../src/storage/review-log-repo';
import { upsertSentence } from '../../src/storage/sentence-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';
import { StudyApp } from '../../src/study/components/StudyApp';

const EXT_ID = 'luminaread-test-ext-id';
const TRUSTED_STUDY_SENDER: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/study.html#puzzle`,
  frameId: 0,
  tab: { id: 905, url: `chrome-extension://${EXT_ID}/study.html#puzzle` } as chrome.tabs.Tab,
};

const samplePuzzle: SentencePuzzle = {
  puzzleId: 'puz_study_1',
  sentenceId: 'sent_1',
  type: 'structure',
  prompt: '这句话真正的主语核心是什么？',
  displaySentence: 'What makes the argument compelling is not its novelty, but its restraint.',
  options: [
    {
      id: 'a',
      label: 'What makes the argument compelling（整个主语从句）',
      explanation: '正确，is 是全句主系动词。',
    },
    { id: 'b', label: 'the argument', explanation: '它只是主语从句内部的宾语。' },
  ],
  correctOptionId: 'a',
  hints: ['找主系动词 is。', '注意 what 引导的整体从句。', '核心主干为 [What...] is not X, but Y。'],
  walkthrough: '主语从句整体充当主语。',
};

describe('StudyApp cross-tab review retry persistence', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    window.location.hash = '#puzzle';
    await resetDbForTest();
    resetSettingsStoreForTest();
    sendMessageMock = vi.fn(async (req: unknown) =>
      handleRuntimeMessage(req, TRUSTED_STUDY_SENDER),
    );
    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        getURL: (path: string) => `chrome-extension://${EXT_ID}/${path}`,
        sendMessage: sendMessageMock,
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
          setAccessLevel: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      permissions: {
        getAll: vi.fn(async () => ({ origins: [] })),
        contains: vi.fn(async () => false),
      },
      commands: {
        getAll: vi.fn(async () => []),
      },
    });
  });

  it('retains a deferred failed sentence review across switching to Notebook tab and retries with the exact original clientOpId', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    let resolveFirstReview: ((res: unknown) => void) | null = null;
    let reviewAttempts = 0;
    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'RECORD_SENTENCE_REVIEW') {
        reviewAttempts += 1;
        if (reviewAttempts === 1) {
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

    render(<StudyApp openStream={openStream} />);

    await waitFor(() => {
      expect(openStream).toHaveBeenCalledTimes(1);
    });

    act(() => {
      activeHandlers!.onDone({
        fullProse: '',
        puzzle: { ...samplePuzzle, sentenceId: entry.id },
      });
    });

    // Answer the puzzle, then immediately switch Study tab to Notebook BEFORE the RPC settles
    fireEvent.click(
      screen.getByRole('button', { name: /What makes the argument compelling/ }),
    );
    await waitFor(() => {
      expect(resolveFirstReview).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('tab', { name: /学习记录档案/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /导出 JSON 备份/ })).toBeInTheDocument();
    });

    // Deferred RPC now fails after PuzzleStudio unmounted
    await act(async () => {
      resolveFirstReview!({ ok: false, error: '切页期间后台写入失败', code: 'NETWORK_ERROR' });
    });

    await waitFor(() => {
      const alertBanner = screen.getByRole('alert');
      expect(alertBanner).toHaveTextContent('切页期间后台写入失败');
      expect(screen.getByRole('button', { name: '重试保存复习记录' })).toBeInTheDocument();
    });

    // Even after switching to Settings tab, the failed attempt stays visible for retry
    fireEvent.click(screen.getByRole('tab', { name: /设置与模型/ }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('切页期间后台写入失败');
    });

    // Retry from Settings tab — must reuse exact original sentenceId and clientOpId
    fireEvent.click(screen.getByRole('button', { name: '重试保存复习记录' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    const reviewCalls = sendMessageMock.mock.calls
      .map((call) => call[0] as { type?: string; sentenceId?: string; clientOpId?: string })
      .filter((req) => req.type === 'RECORD_SENTENCE_REVIEW');
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[0].sentenceId).toBe(entry.id);
    expect(reviewCalls[1].sentenceId).toBe(entry.id);
    expect(reviewCalls[1].clientOpId).toBe(reviewCalls[0].clientOpId);

    const logs = await listReviewLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].targetId).toBe(entry.id);
    expect(logs[0].id).toBe(`op:${reviewCalls[0].clientOpId}`);
  });

  it('allows explicitly discarding a failed review banner after switching tabs', async () => {
    const { entry } = await upsertSentence({
      sentence: samplePuzzle.displaySentence,
      translation: '让这一论点有说服力的不是新颖，而是克制。',
      surroundingParagraph: samplePuzzle.displaySentence,
      sourceUrl: 'https://example.com/clarity',
      sourceTitle: 'On Clarity',
      dissection: { coreTrunk: '[What makes...] is not X, but Y', clauses: [], grammarPoints: [] },
      extensions: { patterns: [], examples: [] },
    });

    sendMessageMock.mockImplementation(async (req: unknown) => {
      const typed = req as { type?: string };
      if (typed.type === 'RECORD_SENTENCE_REVIEW') {
        return { ok: false, error: '保存失败', code: 'NETWORK_ERROR' };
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

    render(<StudyApp openStream={openStream} />);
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
      expect(screen.getByRole('alert')).toHaveTextContent('保存失败');
    });

    fireEvent.click(screen.getByRole('tab', { name: /学习记录档案/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('保存失败');

    fireEvent.click(screen.getByRole('button', { name: '忽略此条' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
