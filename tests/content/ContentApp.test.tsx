import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { ContentApp } from '../../src/content/components/ContentApp';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import type { ContentCommand } from '../../src/shared/types/messages';

describe('ContentApp controller', () => {
  let commandListener:
    | ((msg: ContentCommand, sender: unknown, sendResponse: (res: unknown) => void) => void)
    | null = null;

  beforeEach(() => {
    commandListener = null;
    document.body.innerHTML = '<p>A calm paragraph for testing commands.</p>';

    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: vi.fn((fn) => {
            commandListener = fn;
          }),
          removeListener: vi.fn(),
        },
        sendMessage: vi.fn(async (req: { type: string }) => {
          if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
          if (req.type === 'GET_DUE_WORDS') return { ok: true, data: [] };
          if (req.type === 'GET_WORD_BY_LEMMA') return { ok: true, data: null };
          return { ok: true, data: true };
        }),
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
    });
  });

  it('opens free-ask DialogBubble when OPEN_DIALOG_BUBBLE command arrives with no text selected', async () => {
    const scanFn = vi.fn().mockReturnValue(0);
    const toggleBilingual = vi.fn().mockReturnValue(true);

    render(
      <ContentApp
        initialSettings={DEFAULT_SETTINGS}
        onToggleBilingual={toggleBilingual}
        isBilingualEnabled={() => false}
        onRunWordScan={scanFn}
        onClearWordScan={vi.fn()}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    await act(async () => {
      commandListener?.({ type: 'OPEN_DIALOG_BUBBLE' }, {}, vi.fn());
    });

    expect(screen.getByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).toBeInTheDocument();
    expect(screen.getByText(/当前未选中特定词句/)).toBeInTheDocument();
  });

  it('skips word scanning when globalDoNotDisturb is enabled', async () => {
    const scanFn = vi.fn().mockReturnValue(0);
    const clearFn = vi.fn();
    const dndSettings: Settings = { ...DEFAULT_SETTINGS, globalDoNotDisturb: true };

    render(
      <ContentApp
        initialSettings={dndSettings}
        onToggleBilingual={vi.fn().mockReturnValue(false)}
        isBilingualEnabled={() => false}
        onRunWordScan={scanFn}
        onClearWordScan={clearFn}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    expect(scanFn).not.toHaveBeenCalled();
    expect(clearFn).toHaveBeenCalled();
  });
});
