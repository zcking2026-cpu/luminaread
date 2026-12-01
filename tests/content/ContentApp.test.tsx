import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ContentApp } from '../../src/content/components/ContentApp';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import type { ContentCommand, PageTranslationMode } from '../../src/shared/types/messages';

describe('ContentApp controller', () => {
  let commandListener:
    | ((msg: ContentCommand, sender: unknown, sendResponse: (res: unknown) => void) => void)
    | null = null;
  let storageChangeListener:
    | ((
        changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
        areaName: string,
      ) => void)
    | null = null;
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let postMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    commandListener = null;
    storageChangeListener = null;
    document.body.innerHTML = '<p>A calm paragraph for testing commands.</p>';
    postMessageMock = vi.fn();
    sendMessageMock = vi.fn(async (req: { type: string }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'GET_DUE_WORDS') return { ok: true, data: [] };
      if (req.type === 'GET_WORD_BY_LEMMA') return { ok: true, data: null };
      if (req.type === 'SAVE_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      return { ok: true, data: true };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: vi.fn((fn) => {
            commandListener = fn;
          }),
          removeListener: vi.fn(),
        },
        sendMessage: sendMessageMock,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: postMessageMock,
          disconnect: vi.fn(),
        })),
      },
      storage: {
        onChanged: {
          addListener: vi.fn((fn) => {
            storageChangeListener = fn;
          }),
          removeListener: vi.fn(),
        },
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

  it('shows bottom-right floating mode pill on SET_TRANSLATION_MODE and switches between modes and off', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });

    render(
      <ContentApp
        initialSettings={DEFAULT_SETTINGS}
        onToggleBilingual={vi.fn(() => {
          currentMode = currentMode === 'off' ? 'bilingual' : 'off';
          return currentMode !== 'off';
        })}
        isBilingualEnabled={() => currentMode !== 'off'}
        onSetTranslationMode={onSetTranslationMode}
        getTranslationMode={() => currentMode}
        onRunWordScan={vi.fn().mockReturnValue(0)}
        onClearWordScan={vi.fn()}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();

    const setRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'SET_TRANSLATION_MODE', mode: 'chinese' }, {}, setRes);
    });

    expect(onSetTranslationMode).toHaveBeenCalledWith('chinese');
    expect(setRes).toHaveBeenCalledWith({ ok: true, mode: 'chinese' });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SAVE_SETTINGS',
      patch: { preferredTranslationMode: 'chinese' },
    });

    const pill = screen.getByRole('group', { name: '页面翻译模式切换' });
    expect(pill).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '纯中文' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'false');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '双语' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('bilingual');
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SAVE_SETTINGS',
      patch: { preferredTranslationMode: 'bilingual' },
    });
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'true');

    const stateRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'GET_PAGE_STATE' }, {}, stateRes);
    });
    expect(stateRes).toHaveBeenCalledWith(
      expect.objectContaining({
        bilingualEnabled: true,
        translationMode: 'bilingual',
      }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '原文' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('off');
    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();

    const offStateRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'GET_PAGE_STATE' }, {}, offStateRes);
    });
    expect(offStateRes).toHaveBeenCalledWith(
      expect.objectContaining({
        bilingualEnabled: false,
        translationMode: 'off',
      }),
    );
  });

  it('toggles between off and preferredTranslationMode on TOGGLE_BILINGUAL command', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });
    const onToggleBilingual = vi.fn((preferred: 'bilingual' | 'chinese' = 'bilingual') => {
      currentMode = currentMode === 'off' ? preferred : 'off';
      return currentMode !== 'off';
    });

    render(
      <ContentApp
        initialSettings={{ ...DEFAULT_SETTINGS, preferredTranslationMode: 'chinese' }}
        onToggleBilingual={onToggleBilingual}
        isBilingualEnabled={() => currentMode !== 'off'}
        onSetTranslationMode={onSetTranslationMode}
        getTranslationMode={() => currentMode}
        onRunWordScan={vi.fn().mockReturnValue(0)}
        onClearWordScan={vi.fn()}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    const onRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'TOGGLE_BILINGUAL' }, {}, onRes);
    });
    expect(onRes).toHaveBeenCalledWith({ ok: true, enabled: true, mode: 'chinese' });
    expect(screen.getByRole('group', { name: '页面翻译模式切换' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '纯中文' })).toHaveAttribute('aria-pressed', 'true');

    const offRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'TOGGLE_BILINGUAL' }, {}, offRes);
    });
    expect(offRes).toHaveBeenCalledWith({ ok: true, enabled: false, mode: 'off' });
    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();
  });

  it('renders SelectionTrigger with 精读 and 翻译 and opens quick-translate bubble when 翻译 is clicked', async () => {
    const p = document.querySelector('p')!;
    const textNode = p.firstChild!;
    const getSelectionSpy = vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'A calm paragraph for testing commands.',
      getRangeAt: () =>
        ({
          commonAncestorContainer: textNode,
          getBoundingClientRect: () => ({
            top: 40,
            left: 50,
            bottom: 60,
            right: 250,
            width: 200,
            height: 20,
          }),
        }) as unknown as Range,
    } as unknown as Selection);

    try {
      render(
        <ContentApp
          initialSettings={DEFAULT_SETTINGS}
          onToggleBilingual={vi.fn().mockReturnValue(false)}
          isBilingualEnabled={() => false}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );

      await act(async () => {
        fireEvent.mouseUp(p);
      });

      expect(screen.getByRole('button', { name: '精读' })).toBeInTheDocument();
      const quickTranslateBtn = screen.getByRole('button', { name: '翻译' });
      expect(quickTranslateBtn).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(quickTranslateBtn);
      });

      expect(screen.getByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).toBeInTheDocument();
      expect(postMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'QUICK_TRANSLATE',
          text: 'A calm paragraph for testing commands.',
        }),
      );
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('live-syncs preferredTranslationMode and DND settings via chrome.storage.onChanged so Alt+T uses latest mode without double-invoking callbacks', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });
    const onToggleBilingual = vi.fn((preferred: 'bilingual' | 'chinese' = 'bilingual') => {
      currentMode = currentMode === 'off' ? preferred : 'off';
      return currentMode !== 'off';
    });
    const onClearWordScan = vi.fn();
    const onSetBilingualStyle = vi.fn();

    render(
      <ContentApp
        initialSettings={{ ...DEFAULT_SETTINGS, preferredTranslationMode: 'bilingual' }}
        onToggleBilingual={onToggleBilingual}
        isBilingualEnabled={() => currentMode !== 'off'}
        onSetTranslationMode={onSetTranslationMode}
        getTranslationMode={() => currentMode}
        onSetBilingualStyle={onSetBilingualStyle}
        onRunWordScan={vi.fn().mockReturnValue(0)}
        onClearWordScan={onClearWordScan}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    expect(storageChangeListener).not.toBeNull();

    // Simulate another tab updating preferredTranslationMode to 'chinese', bilingualStyle to 'bordered', and globalDoNotDisturb to true
    await act(async () => {
      storageChangeListener?.(
        {
          luminaread_settings_v1: {
            oldValue: { ...DEFAULT_SETTINGS, preferredTranslationMode: 'bilingual' },
            newValue: {
              ...DEFAULT_SETTINGS,
              preferredTranslationMode: 'chinese',
              bilingualStyle: 'bordered',
              globalDoNotDisturb: true,
            },
          },
        },
        'local',
      );
    });

    expect(onSetBilingualStyle).toHaveBeenCalledWith('bordered');
    expect(onClearWordScan).toHaveBeenCalled();

    const onRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'TOGGLE_BILINGUAL' }, {}, onRes);
    });

    expect(onSetTranslationMode).toHaveBeenCalledTimes(1);
    expect(onSetTranslationMode).toHaveBeenCalledWith('chinese');
    expect(onToggleBilingual).not.toHaveBeenCalled();
    expect(onRes).toHaveBeenCalledWith({ ok: true, enabled: true, mode: 'chinese' });
    expect(screen.getByRole('button', { name: '纯中文' })).toHaveAttribute('aria-pressed', 'true');
  });
});
