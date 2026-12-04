import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ContentApp } from '../../src/content/components/ContentApp';
import { DEFAULT_CONTENT_PUBLIC_SETTINGS } from '../../src/content/index';
import type { ContentPublicSettings, PreferredPageTranslationMode } from '../../src/shared/types/settings';
import type {
  ContentCommand,
  PageTranslationMode,
  TabWordView,
} from '../../src/shared/types/messages';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../../src/storage/usage-repo';
import { normalizePageUrl } from '../../src/shared/utils/url';

const TEST_EXT_ID = 'luminaread-test-ext-id';
const TEST_PROVIDER_FP = 'fp:0123456789abcdef0123456789abcdef';

const BASE_CONTENT_SETTINGS: ContentPublicSettings = {
  ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
  activeProviderFingerprint: TEST_PROVIDER_FP,
  activeModelLabel: 'codex/gpt-6.2-sol',
};

describe('ContentApp controller', () => {
  let commandListener:
    | ((
        msg: ContentCommand,
        sender: { id?: string },
        sendResponse: (res: unknown) => void,
      ) => void)
    | null = null;
  let storageOnChangedAddListener: ReturnType<typeof vi.fn>;
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let postMessageMock: ReturnType<typeof vi.fn>;

  const dispatchCmd = (msg: ContentCommand, sendResponse: (res: unknown) => void = vi.fn()) => {
    commandListener?.(msg, { id: TEST_EXT_ID }, sendResponse);
  };

  beforeEach(() => {
    commandListener = null;
    storageOnChangedAddListener = vi.fn();
    window.history.replaceState(null, '', '/article');
    document.body.innerHTML = '<p>A calm paragraph for testing commands.</p>';
    postMessageMock = vi.fn();
    sendMessageMock = vi.fn(
      async (req: {
        type: string;
        pageUrl?: string;
        domain?: string;
        hidden?: boolean;
        ratio?: number;
        mode?: PreferredPageTranslationMode;
      }) => {
        if (req.type === 'GET_PUBLIC_SETTINGS') return { ok: true, data: BASE_CONTENT_SETTINGS };
        if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
        if (req.type === 'GET_WORD_FOR_TAB') return { ok: true, data: null };
        if (req.type === 'SET_PREFERRED_TRANSLATION_MODE') {
          return {
            ok: true,
            data: {
              ...BASE_CONTENT_SETTINGS,
              preferredTranslationMode: req.mode ?? BASE_CONTENT_SETTINGS.preferredTranslationMode,
            },
          };
        }
        if (req.type === 'GET_PAGE_USAGE') {
          return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
        }
        if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
        if (req.type === 'SAVE_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
        if (req.type === 'CLEAR_PAGE_TRANSLATION_CACHE') {
          return { ok: true, data: { clearedCount: 0, newEpoch: 1 } };
        }
        if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
          return {
            ok: true,
            data: {
              ...BASE_CONTENT_SETTINGS,
              isDockHiddenOnCurrentDomain: Boolean(req.hidden),
            },
          };
        }
        if (req.type === 'SET_FLOATING_DOCK_TOP_RATIO') {
          return {
            ok: true,
            data: {
              ...BASE_CONTENT_SETTINGS,
              floatingDockTopRatio: req.ratio ?? BASE_CONTENT_SETTINGS.floatingDockTopRatio,
            },
          };
        }
        return { ok: true, data: true };
      },
    );

    vi.stubGlobal('chrome', {
      runtime: {
        id: TEST_EXT_ID,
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
          addListener: storageOnChangedAddListener,
          removeListener: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens free-ask DialogBubble when OPEN_DIALOG_BUBBLE command arrives with no text selected and never registers chrome.storage.onChanged', async () => {
    const scanFn = vi.fn().mockReturnValue(0);
    const toggleBilingual = vi.fn().mockReturnValue(true);

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onToggleBilingual={toggleBilingual}
          isBilingualEnabled={() => false}
          onRunWordScan={scanFn}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    expect(storageOnChangedAddListener).not.toHaveBeenCalled();
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'GET_SCAN_VOCABULARY' });

    // Foreign sender id is ignored in fallback listener
    const foreignRes = vi.fn();
    await act(async () => {
      commandListener?.({ type: 'OPEN_DIALOG_BUBBLE' }, { id: 'evil-ext' }, foreignRes);
    });
    expect(foreignRes).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).not.toBeInTheDocument();

    await act(async () => {
      dispatchCmd({ type: 'OPEN_DIALOG_BUBBLE' });
    });

    expect(screen.getByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).toBeInTheDocument();
    expect(screen.getByText(/当前未选中特定词句/)).toBeInTheDocument();
  });

  it('skips word scanning when globalDoNotDisturb or isCurrentDomainMuted is enabled', async () => {
    const scanFn = vi.fn().mockReturnValue(0);
    const clearFn = vi.fn();
    const dndSettings: ContentPublicSettings = {
      ...BASE_CONTENT_SETTINGS,
      globalDoNotDisturb: true,
    };

    const { unmount } = await act(async () =>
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
      ),
    );

    expect(scanFn).not.toHaveBeenCalled();
    expect(clearFn).toHaveBeenCalled();
    unmount();

    const mutedSettings: ContentPublicSettings = {
      ...BASE_CONTENT_SETTINGS,
      isCurrentDomainMuted: true,
    };
    await act(async () => {
      render(
        <ContentApp
          initialSettings={mutedSettings}
          onToggleBilingual={vi.fn().mockReturnValue(false)}
          isBilingualEnabled={() => false}
          onRunWordScan={scanFn}
          onClearWordScan={clearFn}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });
    expect(scanFn).not.toHaveBeenCalled();
  });

  it('renders persistent FloatingDock and switches between modes and off on SET_TRANSLATION_MODE and panel clicks', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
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
    });

    // Collapsed dock renders immediately in 'off' state with '译' badge; popover closed
    expect(screen.getByText('译')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();

    const setRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'SET_TRANSLATION_MODE', mode: 'chinese' }, setRes);
    });

    expect(onSetTranslationMode).toHaveBeenCalledWith('chinese');
    expect(setRes).toHaveBeenCalledWith({ ok: true, mode: 'chinese' });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SET_PREFERRED_TRANSLATION_MODE',
      mode: 'chinese',
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        expectedPageUrl: normalizePageUrl(window.location.href),
        mode: 'chinese',
      }),
    );
    expect(screen.getByText('中')).toBeInTheDocument();

    // Expand FloatingDock popover to access 3-state mode switcher
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    expect(screen.getByRole('group', { name: '页面翻译模式切换' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '纯中文' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'false');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '双语' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('bilingual');
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SET_PREFERRED_TRANSLATION_MODE',
      mode: 'bilingual',
    });
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('双')).toBeInTheDocument();

    const stateRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'GET_PAGE_STATE' }, stateRes);
    });
    expect(stateRes).toHaveBeenCalledWith(
      expect.objectContaining({
        bilingualEnabled: true,
        translationMode: 'bilingual',
        pageUrl: normalizePageUrl(window.location.href),
      }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '原文' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('off');
    expect(screen.getByRole('button', { name: '原文' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('译')).toBeInTheDocument();

    const offStateRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'GET_PAGE_STATE' }, offStateRes);
    });
    expect(offStateRes).toHaveBeenCalledWith(
      expect.objectContaining({
        bilingualEnabled: false,
        translationMode: 'off',
      }),
    );
  });

  it('toggles between off and preferredTranslationMode on TOGGLE_BILINGUAL command and persists mode off with expectedPageUrl', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });
    const onToggleBilingual = vi.fn((preferred: PreferredPageTranslationMode = 'bilingual') => {
      currentMode = currentMode === 'off' ? preferred : 'off';
      return currentMode !== 'off';
    });

    await act(async () => {
      render(
        <ContentApp
          initialSettings={{ ...BASE_CONTENT_SETTINGS, preferredTranslationMode: 'chinese' }}
          requireTrustedDockEvents={false}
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
    });

    const onRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'TOGGLE_BILINGUAL' }, onRes);
    });
    expect(onRes).toHaveBeenCalledWith({ ok: true, enabled: true, mode: 'chinese' });
    expect(screen.getByText('中')).toBeInTheDocument();
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        expectedPageUrl: normalizePageUrl(window.location.href),
        mode: 'chinese',
      }),
    );

    const offRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'TOGGLE_BILINGUAL' }, offRes);
    });
    expect(offRes).toHaveBeenCalledWith({ ok: true, enabled: false, mode: 'off' });
    expect(screen.getByText('译')).toBeInTheDocument();
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'SAVE_PAGE_TRANSLATION_STATE',
        expectedPageUrl: normalizePageUrl(window.location.href),
        mode: 'off',
      }),
    );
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
      await act(async () => {
        render(
          <ContentApp
            initialSettings={BASE_CONTENT_SETTINGS}
            onToggleBilingual={vi.fn().mockReturnValue(false)}
            isBilingualEnabled={() => false}
            onRunWordScan={vi.fn().mockReturnValue(0)}
            onClearWordScan={vi.fn()}
            onWordSolvedOnPage={vi.fn()}
            registerMarkClickHandler={vi.fn()}
          />,
        );
      });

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
          sourceUrl: window.location.href,
        }),
      );
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('live-syncs preferredTranslationMode and DND settings via PUBLIC_SETTINGS_UPDATED monotonically and ignores stale settingsSyncVersion', async () => {
    let currentMode: PageTranslationMode = 'off';
    const onSetTranslationMode = vi.fn((mode: PageTranslationMode) => {
      currentMode = mode;
    });
    const onToggleBilingual = vi.fn((preferred: PreferredPageTranslationMode = 'bilingual') => {
      currentMode = currentMode === 'off' ? preferred : 'off';
      return currentMode !== 'off';
    });
    const onClearWordScan = vi.fn();
    const onSetBilingualStyle = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={{
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 1,
            preferredTranslationMode: 'bilingual',
          }}
          requireTrustedDockEvents={false}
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
    });

    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 3,
          preferredTranslationMode: 'chinese',
          bilingualStyle: 'bordered',
          globalDoNotDisturb: true,
        },
      });
    });

    expect(onSetBilingualStyle).toHaveBeenCalledWith('bordered');
    expect(onClearWordScan).toHaveBeenCalled();

    // Out-of-order stale version 2 must be ignored
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          preferredTranslationMode: 'bilingual',
          bilingualStyle: 'subtle',
        },
      });
    });
    expect(onSetBilingualStyle).toHaveBeenCalledTimes(1);

    const onRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'TOGGLE_BILINGUAL' }, onRes);
    });

    expect(onSetTranslationMode).toHaveBeenCalledTimes(1);
    expect(onSetTranslationMode).toHaveBeenCalledWith('chinese');
    expect(onToggleBilingual).not.toHaveBeenCalled();
    expect(onRes).toHaveBeenCalledWith({ ok: true, enabled: true, mode: 'chinese' });
    expect(screen.getByText('中')).toBeInTheDocument();
  });

  it('rejects untrusted (isTrusted: false) FloatingDock events by default when requireTrustedDockEvents is true', async () => {
    const onSetTranslationMode = vi.fn();

    let unmount!: () => void;
    await act(async () => {
      const rendered = render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onSetTranslationMode={onSetTranslationMode}
          getTranslationMode={() => 'off'}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
      unmount = rendered.unmount;
    });

    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(onSetTranslationMode).not.toHaveBeenCalled();

    // Untrusted expand click is also rejected under default trust enforcement (F-014)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    expect(screen.queryByRole('dialog', { name: /页面翻译与用量面板/ })).not.toBeInTheDocument();
    expect(onSetTranslationMode).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SAVE_PAGE_TRANSLATION_STATE' }),
    );
    unmount();

    // Verify with requireTrustedDockEvents={false} the same click path activates mode
    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onSetTranslationMode={onSetTranslationMode}
          getTranslationMode={() => 'off'}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '纯中文' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('chinese');
  });

  it('auto-restores on mount when provider and live cache match, and skips stale auto-restore if user manually changed mode first', async () => {
    sendMessageMock.mockImplementation(async (req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        return {
          ok: true,
          data: {
            pageUrl: normalizePageUrl(window.location.href),
            pageTitle: 'Article',
            mode: 'chinese',
            providerFingerprint: TEST_PROVIDER_FP,
            model: 'codex/gpt-6.2-sol',
            cacheEpoch: 1,
            cachedKeys: ['k1'],
            pageOverrides: {},
            updatedAt: 1000,
            hasLiveCache: true,
            liveCacheCount: 1,
            matchesActiveProvider: true,
          },
        };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      return { ok: true, data: BASE_CONTENT_SETTINGS };
    });

    const onRestoreCachedMode = vi.fn();
    let unmountFirst!: () => void;
    await act(async () => {
      const res = render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onRestoreCachedMode={onRestoreCachedMode}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
      unmountFirst = res.unmount;
    });

    expect(onRestoreCachedMode).toHaveBeenCalledWith('chinese');
    expect(screen.getByText('中')).toBeInTheDocument();
    unmountFirst();

    let resolveState!: (val: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        return new Promise((resolve) => {
          resolveState = resolve;
        });
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
    });

    const onRestoreSkipped = vi.fn();
    const onSetMode = vi.fn();
    render(
      <ContentApp
        initialSettings={BASE_CONTENT_SETTINGS}
        onSetTranslationMode={onSetMode}
        onRestoreCachedMode={onRestoreSkipped}
        onRunWordScan={vi.fn().mockReturnValue(0)}
        onClearWordScan={vi.fn()}
        onWordSolvedOnPage={vi.fn()}
        registerMarkClickHandler={vi.fn()}
      />,
    );

    await act(async () => {
      dispatchCmd({ type: 'SET_TRANSLATION_MODE', mode: 'bilingual' });
    });
    expect(onSetMode).toHaveBeenCalledWith('bilingual');

    await act(async () => {
      resolveState({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article',
          mode: 'chinese',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k1'],
          pageOverrides: {},
          updatedAt: 1000,
          hasLiveCache: true,
          liveCacheCount: 1,
          matchesActiveProvider: true,
        },
      });
    });

    expect(onRestoreSkipped).not.toHaveBeenCalled();
    expect(screen.getByText('双')).toBeInTheDocument();
  });

  it('validates expectedPageUrl on CONTINUE_LIVE_TRANSLATION and clears memory cache on activeProviderFingerprint change', async () => {
    const onContinueLiveTranslation = vi.fn();
    const onClearMemoryCache = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onContinueLiveTranslation={onContinueLiveTranslation}
          onClearMemoryCache={onClearMemoryCache}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    const mismatchRes = vi.fn();
    await act(async () => {
      dispatchCmd(
        {
          type: 'CONTINUE_LIVE_TRANSLATION',
          expectedPageUrl: 'https://example.com/other-page',
        },
        mismatchRes,
      );
    });
    expect(mismatchRes).toHaveBeenCalledWith({ ok: false, error: 'PAGE_CHANGED' });
    expect(onContinueLiveTranslation).not.toHaveBeenCalled();

    const matchRes = vi.fn();
    await act(async () => {
      dispatchCmd(
        {
          type: 'CONTINUE_LIVE_TRANSLATION',
          expectedPageUrl: `${window.location.origin}/article?utm_source=ignore#section-2`,
        },
        matchRes,
      );
    });
    expect(matchRes).toHaveBeenCalledWith({ ok: true });
    expect(onContinueLiveTranslation).toHaveBeenCalledTimes(1);

    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          activeProviderFingerprint: 'fp:fedcba9876543210fedcba9876543210',
        },
      });
    });
    expect(onClearMemoryCache).toHaveBeenCalledTimes(1);
  });

  it('supports FloatingDock retranslate with opaque activeProviderFingerprint and hide-on-site actions, and refreshes usage on expand', async () => {
    const onRetranslatePage = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={{ ...BASE_CONTENT_SETTINGS, preferredTranslationMode: 'chinese' }}
          requireTrustedDockEvents={false}
          onRetranslatePage={onRetranslatePage}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'GET_PAGE_USAGE',
      pageUrl: normalizePageUrl(window.location.href),
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'CLEAR_PAGE_TRANSLATION_CACHE',
      pageUrl: normalizePageUrl(window.location.href),
      expectedPageUrl: normalizePageUrl(window.location.href),
      translationStyle: 'standard',
      expectedProviderFingerprint: TEST_PROVIDER_FP,
      expectedProfileGeneration: 0,
    });
    expect(onRetranslatePage).toHaveBeenCalledWith('chinese', {
      expectedPageUrl: normalizePageUrl(window.location.href),
      expectedProviderFingerprint: TEST_PROVIDER_FP,
      translationStyle: 'standard',
      expectedProfileGeneration: 0,
    });
    expect(screen.getByText('中')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '本站隐藏' }));
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SET_DOCK_DOMAIN_HIDDEN',
      domain: window.location.hostname,
      hidden: true,
    });
    expect(document.querySelector('.lr-dock')).toBeNull();
  });

  it('resets translator, closes open DialogBubble, and discards stale old-page usage responses on SPA navigation (pushState and hashchange)', async () => {
    vi.useFakeTimers();

    let resolveOldUsage!: (val: unknown) => void;
    let usageCallCount = 0;
    sendMessageMock.mockImplementation((req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_PAGE_USAGE') {
        usageCallCount += 1;
        if (usageCallCount === 1) {
          return new Promise((resolve) => {
            resolveOldUsage = resolve;
          });
        }
        const newSummary: PageUsageSummary = {
          ...createEmptyPageUsageSummary(req.pageUrl ?? ''),
          totalTokens: 42,
          promptTokens: 30,
          completionTokens: 12,
          pricingStatus: 'local-free',
          usageSource: 'api',
        };
        return Promise.resolve({ ok: true, data: newSummary });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return Promise.resolve({ ok: true, data: null });
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
    });

    const onResetForNavigation = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onResetForNavigation={onResetForNavigation}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    await act(async () => {
      dispatchCmd({ type: 'OPEN_DIALOG_BUBBLE' });
    });
    expect(screen.getByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).toBeInTheDocument();

    window.history.pushState(null, '', '/next-article');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550);
    });

    expect(onResetForNavigation).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).not.toBeInTheDocument();

    await act(async () => {
      resolveOldUsage({
        ok: true,
        data: {
          ...createEmptyPageUsageSummary('http://localhost/article'),
          totalTokens: 9999,
          promptTokens: 5000,
          completionTokens: 4999,
          pricingStatus: 'priced',
          estimatedCostUsd: 1.5,
          usageSource: 'api',
        },
      });
    });

    expect(screen.queryByText('10k')).not.toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();

    window.location.hash = '#/b';
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(onResetForNavigation).toHaveBeenCalledTimes(2);
  });

  it('surfaces usagePersisted=false warning from translator callbacks, clears on usagePersisted=true, and refreshes usage when switching off', async () => {
    vi.useFakeTimers();

    let registeredCbs: {
      onRestoreStateChange: (s: { isCacheOnlyRestored: boolean; uncachedCount: number }) => void;
      onBatchSettled: (info: { usagePersisted?: boolean; hadError?: boolean }) => void;
    } | null = null;

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          registerTranslatorCallbacks={(cbs) => {
            registeredCbs = cbs;
            return () => {
              registeredCbs = null;
            };
          }}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });

    await act(async () => {
      registeredCbs?.onBatchSettled({ usagePersisted: false, hadError: true });
    });
    expect(screen.getByText(/用量写入失败，当前统计可能滞后/)).toBeInTheDocument();

    await act(async () => {
      registeredCbs?.onBatchSettled({ usagePersisted: true, hadError: false });
    });
    expect(screen.queryByText(/用量写入失败，当前统计可能滞后/)).not.toBeInTheDocument();

    const usageCallsBeforeOff = sendMessageMock.mock.calls.filter(
      ([req]) => req.type === 'GET_PAGE_USAGE',
    ).length;

    await act(async () => {
      dispatchCmd({ type: 'SET_TRANSLATION_MODE', mode: 'off' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    const usageCallsAfterOff = sendMessageMock.mock.calls.filter(
      ([req]) => req.type === 'GET_PAGE_USAGE',
    ).length;
    expect(usageCallsAfterOff).toBe(usageCallsBeforeOff + 1);
  });

  it('uses closed Shadow DOM in src/content/index.ts and never imports settings-store or secret-vault', () => {
    const indexPath = resolve(__dirname, '../../src/content/index.ts');
    const source = readFileSync(indexPath, 'utf8');
    expect(source).toContain("attachShadow({ mode: 'closed' })");
    expect(source).not.toContain("attachShadow({ mode: 'open' })");
    expect(source).not.toContain('settings-store');
    expect(source).not.toContain('secret-vault');
  });

  it('uses GET_WORD_FOR_TAB + encounterToken for word encounters, drops pending lookups after SPA navigation (F-003), and aborts retranslate if clear fails (F-009)', async () => {
    let resolveWordLookup!: (res: unknown) => void;
    const markClickHolder: {
      cb:
        | ((payload: {
            lemma: string;
            wordForm: string;
            sentence: string;
            rect: DOMRect;
            el: HTMLElement;
          }) => void)
        | null;
    } = { cb: null };
    const onWordSolvedOnPage = vi.fn();

    const tabWord: TabWordView = {
      wordId: 'w1',
      senseId: 's1',
      displayWord: 'resilient',
      contextMeaning: '有韧性的',
      nuanceNote: '强调在压力下迅速恢复',
      distractors: [{ meaning: '脆弱的', distinctionNote: '含义相反' }],
      masteryLevel: 1,
      isSavedOnCurrentOrigin: false,
      encounterToken: 'enc_tok_resilient',
    };

    let lookupCount = 0;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_WORD_FOR_TAB') {
        lookupCount += 1;
        if (lookupCount === 1) {
          return Promise.resolve({ ok: true, data: tabWord });
        }
        return new Promise((resolve) => {
          resolveWordLookup = resolve;
        });
      }
      if (req.type === 'RECORD_WORD_ENCOUNTER') {
        return Promise.resolve({ ok: true, data: { senseId: 's1', masteryLevel: 2 } });
      }
      if (req.type === 'CLEAR_PAGE_TRANSLATION_CACHE') {
        return Promise.resolve({ ok: false, error: 'IDB write failed' });
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(window.location.href) });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return Promise.resolve({ ok: true, data: null });
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
    });

    const onRetranslatePage = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onRetranslatePage={onRetranslatePage}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={onWordSolvedOnPage}
          registerMarkClickHandler={(cb) => {
            markClickHolder.cb = cb;
          }}
        />,
      );
    });

    // Happy path: word click fetches GET_WORD_FOR_TAB and passes encounterToken on solve
    await act(async () => {
      markClickHolder.cb?.({
        lemma: 'resilient',
        wordForm: 'resilient',
        sentence: 'A resilient system.',
        rect: { top: 10, left: 10, bottom: 20, right: 50, width: 40, height: 10 } as DOMRect,
        el: document.createElement('span'),
      });
    });
    expect(screen.getByRole('button', { name: '有韧性的' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '有韧性的' }));
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'RECORD_WORD_ENCOUNTER',
      wordId: 'w1',
      senseId: 's1',
      solved: true,
      encounterToken: 'enc_tok_resilient',
      clientOpId: expect.any(String),
    });
    const encounterCall = sendMessageMock.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'RECORD_WORD_ENCOUNTER',
    )?.[0] as { clientOpId?: string } | undefined;
    expect(encounterCall?.clientOpId?.trim().length).toBeGreaterThan(0);
    expect(onWordSolvedOnPage).toHaveBeenCalledWith('resilient');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭重遇卡片' }));
    });

    // F-009: Failed CLEAR_PAGE_TRANSLATION_CACHE must NOT invoke onRetranslatePage
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
    });
    expect(onRetranslatePage).not.toHaveBeenCalled();

    // F-003: Start word encounter lookup on old route, navigate via hashchange, then resolve lookup -> must NOT open encounter bubble
    markClickHolder.cb?.({
      lemma: 'resilient',
      wordForm: 'resilient',
      sentence: 'A resilient system.',
      rect: { top: 10, left: 10, bottom: 20, right: 50, width: 40, height: 10 } as DOMRect,
      el: document.createElement('span'),
    });
    await vi.waitFor(() => {
      expect(typeof resolveWordLookup).toBe('function');
    });

    window.location.hash = '#/after-nav';
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

    await act(async () => {
      resolveWordLookup({ ok: true, data: tabWord });
    });

    expect(screen.queryByText('有韧性的')).not.toBeInTheDocument();
  });

  it('drops stale async opens, retranslate, and mount auto-restore after silent history.pushState before 500ms poll (F-003, F-013)', async () => {
    vi.useFakeTimers();

    let resolveMountState!: (res: unknown) => void;
    let resolveWordLookup!: (res: unknown) => void;
    let resolveClearCache!: (res: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        return new Promise((resolve) => {
          resolveMountState = resolve;
        });
      }
      if (req.type === 'GET_WORD_FOR_TAB') {
        return new Promise((resolve) => {
          resolveWordLookup = resolve;
        });
      }
      if (req.type === 'CLEAR_PAGE_TRANSLATION_CACHE') {
        return new Promise((resolve) => {
          resolveClearCache = resolve;
        });
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
    });

    const onRestoreCachedMode = vi.fn();
    const onRetranslatePage = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onRestoreCachedMode={onRestoreCachedMode}
          onRetranslatePage={onRetranslatePage}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    // 1. Silent pushState BEFORE mount GET_PAGE_TRANSLATION_STATE resolves (no timer advance, no popstate/hashchange)
    window.history.pushState(null, '', '/silent-route-1');
    await act(async () => {
      resolveMountState({
        ok: true,
        data: {
          pageUrl: 'http://localhost/article',
          pageTitle: 'Old Article',
          mode: 'chinese',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k1'],
          pageOverrides: {},
          updatedAt: 1000,
          hasLiveCache: true,
          liveCacheCount: 1,
          matchesActiveProvider: true,
        },
      });
    });
    expect(onRestoreCachedMode).not.toHaveBeenCalled();

    // Sync via timer to /silent-route-1, then test openDialogFromSnapshot with silent pushState mid-GET_WORD_FOR_TAB
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550);
    });
    const p = document.querySelector('p')!;
    const textNode = p.firstChild!;
    const getSelectionSpy = vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'resilient',
      getRangeAt: () =>
        ({
          commonAncestorContainer: textNode,
          getBoundingClientRect: () => ({
            top: 40,
            left: 50,
            bottom: 60,
            right: 120,
            width: 70,
            height: 20,
          }),
        }) as unknown as Range,
    } as unknown as Selection);

    try {
      await act(async () => {
        dispatchCmd({ type: 'OPEN_DIALOG_BUBBLE' });
        await Promise.resolve();
      });

      // Silent pushState WITHOUT advancing timer or dispatching events
      window.history.pushState(null, '', '/silent-route-2');
      await act(async () => {
        resolveWordLookup({ ok: true, data: null });
      });
      expect(screen.queryByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).not.toBeInTheDocument();
    } finally {
      getSelectionSpy.mockRestore();
    }

    // 3. Test handleRetranslate with silent pushState mid-CLEAR_PAGE_TRANSLATION_CACHE (no timer advance!)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
      await Promise.resolve();
    });

    window.history.pushState(null, '', '/silent-route-3');
    await act(async () => {
      resolveClearCache({ ok: true, data: { clearedCount: 1, newEpoch: 2 } });
    });
    expect(onRetranslatePage).not.toHaveBeenCalled();
  });

  it('closes an already-open DialogBubble and blocks follow-up dispatch after silent history.pushState before 500ms poll (F-015)', async () => {
    vi.useFakeTimers();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    await act(async () => {
      dispatchCmd({ type: 'OPEN_DIALOG_BUBBLE' });
    });
    expect(screen.getByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).toBeInTheDocument();

    const input = screen.getByPlaceholderText(/直接向 AI 提问|继续追问/);
    fireEvent.change(input, { target: { value: '旧页面追问' } });
    postMessageMock.mockClear();

    // Silent SPA navigation WITHOUT advancing the 500ms poll timer
    window.history.pushState(null, '', '/silent-followup-target');

    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });

    expect(postMessageMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /LuminaRead AI 学习对话气泡/ })).not.toBeInTheDocument();
  });

  it('cycles collapsed FloatingDock through off -> bilingual -> chinese -> off, enforces committed-first style authorization with freshness guard (F-003), and live-syncs highlights', async () => {
    const onSetTranslationMode = vi.fn();
    const onSetTranslationStyle = vi.fn();
    const onSetHighlightKeyPoints = vi.fn();

    let resolveStyleRpc!: (val: unknown) => void;
    let styleRpcShouldFail = false;

    sendMessageMock.mockImplementation((req: { type: string; style?: string; enabled?: boolean }) => {
      if (req.type === 'GET_PAGE_USAGE') {
        return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary() });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        return Promise.resolve({ ok: true, data: null });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') {
        return Promise.resolve({ ok: true, data: [] });
      }
      if (req.type === 'SET_TRANSLATION_STYLE') {
        if (styleRpcShouldFail) {
          return Promise.resolve({ ok: false, error: 'storage write failed' });
        }
        return new Promise((resolve) => {
          resolveStyleRpc = resolve;
        });
      }
      if (req.type === 'SET_HIGHLIGHT_KEY_POINTS') {
        return Promise.resolve({
          ok: true,
          data: {
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 1,
            highlightKeyPoints: Boolean(req.enabled),
          },
        });
      }
      return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
    });

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onSetTranslationMode={onSetTranslationMode}
          onSetTranslationStyle={onSetTranslationStyle}
          onSetHighlightKeyPoints={onSetHighlightKeyPoints}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    // 1. Collapsed FloatingDock main button cycles off -> bilingual -> chinese -> off
    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(onSetTranslationMode).toHaveBeenLastCalledWith('bilingual');
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(onSetTranslationMode).toHaveBeenLastCalledWith('chinese');
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(onSetTranslationMode).toHaveBeenLastCalledWith('off');

    // Expand panel for style & highlight controls
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });

    // 2. Highlight toggle updates translator immediately (0-token) and sends SET_HIGHLIGHT_KEY_POINTS
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '已开启' }));
    });
    expect(onSetHighlightKeyPoints).toHaveBeenCalledWith(false);
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SET_HIGHLIGHT_KEY_POINTS',
      enabled: false,
    });

    // 3. Failed SET_TRANSLATION_STYLE starts ZERO live translation (F-003)
    styleRpcShouldFail = true;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
    });
    expect(onSetTranslationStyle).not.toHaveBeenCalled();

    // 4. Newer conflicting broadcast (gen 3 standard, sync 3) arriving BEFORE dock's gen 2 concise reply blocks stale live authorization (F-003)
    styleRpcShouldFail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
    });
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 3,
          translationStyle: 'standard',
          profileGeneration: 3,
        },
      });
    });
    await act(async () => {
      resolveStyleRpc({
        ok: true,
        data: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          translationStyle: 'concise',
          profileGeneration: 2,
        },
      });
    });
    expect(onSetTranslationStyle).not.toHaveBeenCalledWith('concise', {
      allowLiveFromCacheOnly: true,
    });

    // 5. Matching broadcast arriving BEFORE RPC reply still authorizes local live upgrade (F-003)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
    });
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 4,
          translationStyle: 'concise',
          profileGeneration: 4,
        },
      });
    });
    expect(onSetTranslationStyle).toHaveBeenCalledWith('concise', {
      allowLiveFromCacheOnly: false,
    });
    await act(async () => {
      resolveStyleRpc({
        ok: true,
        data: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 4,
          translationStyle: 'concise',
          profileGeneration: 4,
        },
      });
    });
    expect(onSetTranslationStyle).toHaveBeenCalledWith('concise', {
      allowLiveFromCacheOnly: true,
    });
  });

  it('restarts pending zero-token auto-restore on RPC-first dock style commit, invokes onSetTranslationStyle once, and skips double-restore on matching PUBLIC_SETTINGS_UPDATED broadcast (F-004)', async () => {
    const stateRequests: Array<{
      translationStyle?: string;
      pageUrl?: string;
      resolve: (val: unknown) => void;
    }> = [];

    sendMessageMock.mockImplementation(
      (req: { type: string; pageUrl?: string; translationStyle?: string; style?: string }) => {
        if (req.type === 'GET_PAGE_USAGE') {
          return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') });
        }
        if (req.type === 'GET_SCAN_VOCABULARY') {
          return Promise.resolve({ ok: true, data: [] });
        }
        if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
          return new Promise((resolve) => {
            stateRequests.push({
              translationStyle: req.translationStyle,
              pageUrl: req.pageUrl,
              resolve,
            });
          });
        }
        if (req.type === 'SET_TRANSLATION_STYLE') {
          const nextGen = req.style === 'concise' ? 2 : 3;
          return Promise.resolve({
            ok: true,
            data: {
              ...BASE_CONTENT_SETTINGS,
              settingsSyncVersion: nextGen,
              autoRestorePageTranslation: true,
              translationStyle: req.style === 'concise' ? 'concise' : 'standard',
              profileGeneration: nextGen,
            },
          });
        }
        return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
      },
    );

    const onRestoreCachedMode = vi.fn();
    const onSetTranslationStyle = vi.fn();
    const onSetTranslationMode = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={{
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 1,
            autoRestorePageTranslation: true,
            translationStyle: 'standard',
            profileGeneration: 1,
          }}
          requireTrustedDockEvents={false}
          onSetTranslationMode={onSetTranslationMode}
          onSetTranslationStyle={onSetTranslationStyle}
          onRestoreCachedMode={onRestoreCachedMode}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    expect(stateRequests).toHaveLength(1);
    expect(stateRequests[0].translationStyle).toBe('standard');
    expect(screen.getByText('译')).toBeInTheDocument();

    // Switch style in dock while initial 'standard' auto-restore lookup is still pending;
    // SET_TRANSLATION_STYLE RPC resolves BEFORE PUBLIC_SETTINGS_UPDATED arrives.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
    });

    expect(stateRequests).toHaveLength(2);
    expect(stateRequests[1].translationStyle).toBe('concise');
    expect(onSetTranslationStyle).toHaveBeenCalledTimes(1);
    expect(onSetTranslationStyle).toHaveBeenCalledWith('concise', {
      allowLiveFromCacheOnly: true,
    });

    // Stale first lookup ('standard', mode: 'bilingual') must be dropped
    await act(async () => {
      stateRequests[0].resolve({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article',
          mode: 'bilingual',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k1'],
          pageOverrides: {},
          updatedAt: 1000,
          hasLiveCache: true,
          liveCacheCount: 5,
          matchesActiveProvider: true,
        },
      });
    });
    expect(onRestoreCachedMode).not.toHaveBeenCalled();
    expect(screen.getByText('译')).toBeInTheDocument();

    // Fresh concise lookup resolves -> restores 'chinese' at 0 LLM calls
    await act(async () => {
      stateRequests[1].resolve({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article',
          mode: 'chinese',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k2'],
          pageOverrides: {},
          updatedAt: 2000,
          hasLiveCache: true,
          liveCacheCount: 3,
          matchesActiveProvider: true,
        },
      });
    });
    expect(onRestoreCachedMode).toHaveBeenCalledTimes(1);
    expect(onRestoreCachedMode).toHaveBeenCalledWith('chinese');
    expect(onSetTranslationMode).not.toHaveBeenCalled();
    expect(screen.getByText('中')).toBeInTheDocument();

    // Matching PUBLIC_SETTINGS_UPDATED arriving AFTER RPC reply must not re-query, double-restore, or double-callback
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          autoRestorePageTranslation: true,
          translationStyle: 'concise',
          profileGeneration: 2,
        },
      });
    });

    expect(stateRequests).toHaveLength(2);
    expect(onRestoreCachedMode).toHaveBeenCalledTimes(1);
    expect(onSetTranslationStyle).toHaveBeenCalledTimes(1);
    expect(onSetTranslationMode).not.toHaveBeenCalled();

    // Also verify SPA navigation + RPC-first commit where matching broadcast arrives BEFORE restarted lookup resolves
    window.history.pushState(null, '', '/article-next');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(stateRequests).toHaveLength(3);
    expect(stateRequests[2].translationStyle).toBe('concise');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '标准' }));
    });
    expect(stateRequests).toHaveLength(4);
    expect(stateRequests[3].translationStyle).toBe('standard');
    expect(onSetTranslationStyle).toHaveBeenCalledTimes(2);
    expect(onSetTranslationStyle).toHaveBeenLastCalledWith('standard', {
      allowLiveFromCacheOnly: true,
    });

    // Matching broadcast arrives while restarted lookup #4 is still in flight
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 3,
          autoRestorePageTranslation: true,
          translationStyle: 'standard',
          profileGeneration: 3,
        },
      });
    });
    expect(stateRequests).toHaveLength(4);
    expect(onSetTranslationStyle).toHaveBeenCalledTimes(2);

    await act(async () => {
      stateRequests[3].resolve({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article Next',
          mode: 'bilingual',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k3'],
          pageOverrides: {},
          updatedAt: 3000,
          hasLiveCache: true,
          liveCacheCount: 2,
          matchesActiveProvider: true,
        },
      });
    });
    expect(onRestoreCachedMode).toHaveBeenCalledTimes(2);
    expect(onRestoreCachedMode).toHaveBeenLastCalledWith('bilingual');
    expect(screen.getByText('双')).toBeInTheDocument();
  });

  it('blocks auto-restore after explicit manual off during pending initial lookup even when profile or style later changes (F-004)', async () => {
    const stateRequests: Array<{
      translationStyle?: string;
      resolve: (val: unknown) => void;
    }> = [];

    sendMessageMock.mockImplementation(
      (req: { type: string; pageUrl?: string; translationStyle?: string; style?: string }) => {
        if (req.type === 'GET_PAGE_USAGE') {
          return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') });
        }
        if (req.type === 'GET_SCAN_VOCABULARY') {
          return Promise.resolve({ ok: true, data: [] });
        }
        if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
          return new Promise((resolve) => {
            stateRequests.push({
              translationStyle: req.translationStyle,
              resolve,
            });
          });
        }
        if (req.type === 'SET_TRANSLATION_STYLE') {
          return Promise.resolve({
            ok: true,
            data: {
              ...BASE_CONTENT_SETTINGS,
              settingsSyncVersion: 2,
              autoRestorePageTranslation: true,
              translationStyle: req.style === 'concise' ? 'concise' : 'standard',
              profileGeneration: 2,
            },
          });
        }
        return Promise.resolve({ ok: true, data: BASE_CONTENT_SETTINGS });
      },
    );

    const onRestoreCachedMode = vi.fn();
    const onSetTranslationMode = vi.fn();

    let unmountFirst!: () => void;
    await act(async () => {
      const rendered = render(
        <ContentApp
          initialSettings={{
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 1,
            autoRestorePageTranslation: true,
            translationStyle: 'standard',
            profileGeneration: 1,
          }}
          requireTrustedDockEvents={false}
          onSetTranslationMode={onSetTranslationMode}
          onRestoreCachedMode={onRestoreCachedMode}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
      unmountFirst = rendered.unmount;
    });

    expect(stateRequests).toHaveLength(1);

    // 1. User explicitly clicks '原文' (off) in dock while initial lookup is pending
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '原文' }));
    });
    expect(onSetTranslationMode).toHaveBeenCalledWith('off');

    // Subsequent profile/style change arrives via PUBLIC_SETTINGS_UPDATED
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          autoRestorePageTranslation: true,
          translationStyle: 'concise',
          profileGeneration: 2,
        },
      });
    });

    // No replacement auto-restore lookup may start
    expect(stateRequests).toHaveLength(1);

    await act(async () => {
      stateRequests[0].resolve({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article',
          mode: 'bilingual',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k1'],
          pageOverrides: {},
          updatedAt: 1000,
          hasLiveCache: true,
          liveCacheCount: 4,
          matchesActiveProvider: true,
        },
      });
    });

    expect(onRestoreCachedMode).not.toHaveBeenCalled();
    expect(screen.getByText('译')).toBeInTheDocument();
    unmountFirst();

    // 2. Also verify SET_TRANSLATION_MODE 'off' + dock style switch ('精简') never restarts or restores
    await act(async () => {
      render(
        <ContentApp
          initialSettings={{
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 1,
            autoRestorePageTranslation: true,
            translationStyle: 'standard',
            profileGeneration: 1,
          }}
          requireTrustedDockEvents={false}
          onSetTranslationMode={onSetTranslationMode}
          onRestoreCachedMode={onRestoreCachedMode}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    expect(stateRequests).toHaveLength(2);

    const setOffRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'SET_TRANSLATION_MODE', mode: 'off' }, setOffRes);
    });
    expect(setOffRes).toHaveBeenCalledWith({ ok: true, mode: 'off' });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
    });

    expect(stateRequests).toHaveLength(2);

    await act(async () => {
      stateRequests[1].resolve({
        ok: true,
        data: {
          pageUrl: normalizePageUrl(window.location.href),
          pageTitle: 'Article',
          mode: 'chinese',
          providerFingerprint: TEST_PROVIDER_FP,
          model: 'codex/gpt-6.2-sol',
          cacheEpoch: 1,
          cachedKeys: ['k2'],
          pageOverrides: {},
          updatedAt: 2000,
          hasLiveCache: true,
          liveCacheCount: 2,
          matchesActiveProvider: true,
        },
      });
    });

    expect(onRestoreCachedMode).not.toHaveBeenCalled();
    expect(screen.getByText('译')).toBeInTheDocument();
  });

  it('handles REFRESH_WORD_SCAN via GET_PUBLIC_SETTINGS instead of GET_SETTINGS', async () => {
    const scanFn = vi.fn().mockReturnValue(2);
    const onSetBilingualStyle = vi.fn();

    sendMessageMock.mockImplementation(async (req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return {
          ok: true,
          data: {
            ...BASE_CONTENT_SETTINGS,
            settingsSyncVersion: 2,
            bilingualStyle: 'bordered',
          },
        };
      }
      if (req.type === 'GET_SCAN_VOCABULARY') {
        return {
          ok: true,
          data: [{ lemma: 'calm', inflections: ['calmly'] }],
        };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      return { ok: true, data: true };
    });

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onSetBilingualStyle={onSetBilingualStyle}
          onRunWordScan={scanFn}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    const refreshRes = vi.fn();
    await act(async () => {
      dispatchCmd({ type: 'REFRESH_WORD_SCAN' }, refreshRes);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'GET_PUBLIC_SETTINGS' });
    expect(sendMessageMock).not.toHaveBeenCalledWith({ type: 'GET_SETTINGS' });
    expect(onSetBilingualStyle).toHaveBeenCalledWith('bordered');
    expect(refreshRes).toHaveBeenCalledWith({ ok: true });
    expect(scanFn).toHaveBeenCalledWith([{ lemma: 'calm', inflections: ['calmly'] }]);
  });

  it('invalidates in-flight GET_SCAN_VOCABULARY when DND/mute toggles or component unmounts, and accepts minimal projected page state view (F-001)', async () => {
    let resolveVocab: ((val: unknown) => void) | null = null;
    const scanFn = vi.fn().mockReturnValue(1);
    const clearFn = vi.fn();
    const onRestoreCachedMode = vi.fn();

    sendMessageMock.mockImplementation((req: { type: string; pageUrl?: string }) => {
      if (req.type === 'GET_SCAN_VOCABULARY') {
        return new Promise((resolve) => {
          resolveVocab = resolve;
        });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        // Minimal projected ContentPageTranslationStateView (no providerFingerprint or cachedKeys)
        return Promise.resolve({
          ok: true,
          data: {
            mode: 'chinese',
            hasLiveCache: true,
            liveCacheCount: 3,
            matchesActiveProvider: true,
            updatedAt: 123456,
          },
        });
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return Promise.resolve({ ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') });
      }
      return Promise.resolve({ ok: true, data: true });
    });

    const { unmount } = await act(async () =>
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onRestoreCachedMode={onRestoreCachedMode}
          onRunWordScan={scanFn}
          onClearWordScan={clearFn}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      ),
    );

    // Minimal projected page state view auto-restores smoothly
    expect(onRestoreCachedMode).toHaveBeenCalledWith('chinese');
    expect(resolveVocab).not.toBeNull();

    // Enable DND while GET_SCAN_VOCABULARY is still in flight -> invalidates stale scan sequence
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 2,
          globalDoNotDisturb: true,
        },
      });
    });
    expect(clearFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveVocab!({
        ok: true,
        data: [{ lemma: 'calm', inflections: ['calm'] }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scanFn).not.toHaveBeenCalled();

    // Re-enable scanning, defer again, then unmount before resolution -> must NOT scan after unmount
    resolveVocab = null;
    await act(async () => {
      dispatchCmd({
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: {
          ...BASE_CONTENT_SETTINGS,
          settingsSyncVersion: 3,
          globalDoNotDisturb: false,
        },
      });
    });
    expect(resolveVocab).not.toBeNull();

    unmount();

    await act(async () => {
      resolveVocab!({
        ok: true,
        data: [{ lemma: 'calm', inflections: ['calm'] }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scanFn).not.toHaveBeenCalled();
  });

  it('includes a non-empty per-attempt clientOpId on both missed and solved RECORD_WORD_ENCOUNTER calls (F-001)', async () => {
    const markClickHolder: {
      cb:
        | ((payload: {
            lemma: string;
            wordForm: string;
            sentence: string;
            rect: DOMRect;
            el: HTMLElement;
          }) => void)
        | null;
    } = { cb: null };

    const tabWord: TabWordView = {
      wordId: 'w1',
      senseId: 's1',
      displayWord: 'resilient',
      contextMeaning: '有韧性的',
      nuanceNote: '强调在压力下迅速恢复',
      distractors: [{ meaning: '脆弱的', distinctionNote: '含义相反' }],
      masteryLevel: 1,
      isSavedOnCurrentOrigin: false,
      encounterToken: 'enc_tok_resilient',
    };

    sendMessageMock.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'GET_WORD_FOR_TAB') return { ok: true, data: tabWord };
      if (req.type === 'RECORD_WORD_ENCOUNTER') {
        return { ok: true, data: { senseId: 's1', masteryLevel: 1 } };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return { ok: true, data: createEmptyPageUsageSummary(window.location.href) };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      return { ok: true, data: BASE_CONTENT_SETTINGS };
    });

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          requireTrustedDockEvents={false}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={(cb) => {
            markClickHolder.cb = cb;
          }}
        />,
      );
    });

    // Attempt 1: missed
    await act(async () => {
      markClickHolder.cb?.({
        lemma: 'resilient',
        wordForm: 'resilient',
        sentence: 'A resilient system.',
        rect: { top: 10, left: 10, bottom: 20, right: 50, width: 40, height: 10 } as DOMRect,
        el: document.createElement('span'),
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '脆弱的' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '关闭重遇卡片' }));
    });

    // Attempt 2: solved
    await act(async () => {
      markClickHolder.cb?.({
        lemma: 'resilient',
        wordForm: 'resilient',
        sentence: 'A resilient system.',
        rect: { top: 10, left: 10, bottom: 20, right: 50, width: 40, height: 10 } as DOMRect,
        el: document.createElement('span'),
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '有韧性的' }));
    });

    const encounterCalls = sendMessageMock.mock.calls
      .map((call) => call[0] as { type?: string; solved?: boolean; clientOpId?: string })
      .filter((req) => req.type === 'RECORD_WORD_ENCOUNTER');

    expect(encounterCalls).toHaveLength(2);
    expect(encounterCalls[0]).toEqual(
      expect.objectContaining({
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: 'w1',
        senseId: 's1',
        solved: false,
        encounterToken: 'enc_tok_resilient',
        clientOpId: expect.any(String),
      }),
    );
    expect(encounterCalls[1]).toEqual(
      expect.objectContaining({
        type: 'RECORD_WORD_ENCOUNTER',
        wordId: 'w1',
        senseId: 's1',
        solved: true,
        encounterToken: 'enc_tok_resilient',
        clientOpId: expect.any(String),
      }),
    );
    expect(encounterCalls[0].clientOpId!.trim().length).toBeGreaterThan(0);
    expect(encounterCalls[1].clientOpId!.trim().length).toBeGreaterThan(0);
    expect(encounterCalls[1].clientOpId).not.toBe(encounterCalls[0].clientOpId);
  });

  it('handles GLOSSARY_UPDATED command by forwarding targeted eviction to translator and refreshing GET_GLOSSARY_SNAPSHOT (F-008)', async () => {
    const mockSnapshot = {
      glossaryRevision: 4,
      entries: [
        {
          id: 'g-1',
          sourceTerm: 'Canary',
          normalizedSourceTerm: 'canary',
          targetTranslation: '金丝雀发布',
          alternatives: [],
          domain: 'general' as const,
          scope: 'global' as const,
          scopeKey: '',
          source: 'user' as const,
          confirmed: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };

    sendMessageMock.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'GET_GLOSSARY_SNAPSHOT') return { ok: true, data: mockSnapshot };
      if (req.type === 'GET_PAGE_USAGE') {
        return { ok: true, data: createEmptyPageUsageSummary(window.location.href) };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      return { ok: true, data: BASE_CONTENT_SETTINGS };
    });

    const onGlossaryUpdated = vi.fn();
    const onApplyGlossarySnapshot = vi.fn();

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          onGlossaryUpdated={onGlossaryUpdated}
          onApplyGlossarySnapshot={onApplyGlossarySnapshot}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    expect(onApplyGlossarySnapshot).toHaveBeenCalledWith(mockSnapshot);
    onApplyGlossarySnapshot.mockClear();

    const cmdRes = vi.fn();
    await act(async () => {
      dispatchCmd(
        { type: 'GLOSSARY_UPDATED', glossaryRevision: 4, affectedTerms: ['Canary'] },
        cmdRes,
      );
    });

    expect(cmdRes).toHaveBeenCalledWith({ ok: true });
    expect(onGlossaryUpdated).toHaveBeenCalledWith(4, ['Canary']);
    expect(onApplyGlossarySnapshot).toHaveBeenCalledWith(mockSnapshot);
  });

  it('activates annotated mode, loads LIST_PAGE_REVISIONS, and opens BlockFeedbackModal from translator callbacks', async () => {
    const sampleRevision = {
      id: 'rev_1',
      pageUrl: normalizePageUrl(window.location.href),
      style: 'standard' as const,
      occurrenceKey: 'occ_1',
      sectionPathHash: 'sec_1',
      tagName: 'P',
      sourceHash: 'src_1',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 42,
      anchorContextHash: 'ctx_1',
      sourceText: 'A calm paragraph for testing commands.',
      originalTranslation: '一段用于测试的平静文字。',
      revisedTranslation: '一段用于测试命令的平静段落。',
      createdAt: 1000,
      updatedAt: 1000,
    };

    const applyPageRevisions = vi.fn().mockReturnValue([]);
    const applyRevisionUpdate = vi.fn().mockReturnValue(true);
    let registeredCbs: Parameters<NonNullable<Parameters<typeof ContentApp>[0]['registerTranslatorCallbacks']>>[0] | null = null;

    sendMessageMock.mockImplementation(async (req: { type: string; pageUrl?: string }) => {
      if (req.type === 'LIST_PAGE_REVISIONS') return { ok: true, data: [sampleRevision] };
      if (req.type === 'UPSERT_TRANSLATION_REVISION') return { ok: true, data: sampleRevision };
      if (req.type === 'CREATE_ERROR_REPORT') return { ok: true, data: { id: 'err_1' } };
      if (req.type === 'GET_PAGE_USAGE') {
        return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      return { ok: true, data: BASE_CONTENT_SETTINGS };
    });

    const mockTranslator = {
      getMode: () => 'off' as PageTranslationMode,
      isEnabled: () => false,
      getRestoreState: () => ({ isCacheOnlyRestored: false, uncachedCount: 0 }),
      setMode: vi.fn(),
      toggle: vi.fn().mockReturnValue('annotated' as PageTranslationMode),
      setStyle: vi.fn(),
      setTranslationStyle: vi.fn(),
      setHighlightKeyPoints: vi.fn(),
      restoreCachedMode: vi.fn(),
      continueLiveTranslation: vi.fn(),
      retranslateCurrentPage: vi.fn(),
      clearMemoryCache: vi.fn(),
      resetForNavigation: vi.fn(),
      applyPageRevisions,
      applyRevisionUpdate,
      getLiveBlockDescriptors: () => [],
      getUnappliedRevisions: () => [],
    };

    await act(async () => {
      render(
        <ContentApp
          initialSettings={BASE_CONTENT_SETTINGS}
          translator={mockTranslator}
          requireTrustedDockEvents={false}
          registerTranslatorCallbacks={(cbs) => {
            registeredCbs = cbs;
            return () => {
              registeredCbs = null;
            };
          }}
          onRunWordScan={vi.fn().mockReturnValue(0)}
          onClearWordScan={vi.fn()}
          onWordSolvedOnPage={vi.fn()}
          registerMarkClickHandler={vi.fn()}
        />,
      );
    });

    await act(async () => {
      dispatchCmd({ type: 'SET_TRANSLATION_MODE', mode: 'annotated' });
    });

    expect(mockTranslator.setMode).toHaveBeenCalledWith('annotated');
    expect(screen.getByText('注')).toBeInTheDocument();
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'SET_PREFERRED_TRANSLATION_MODE',
      mode: 'annotated',
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'LIST_PAGE_REVISIONS',
      pageUrl: normalizePageUrl(window.location.href),
      style: 'standard',
    });
    expect(applyPageRevisions).toHaveBeenCalledWith([sampleRevision]);

    // Trigger block revision modal via translator callback
    await act(async () => {
      registeredCbs?.onRequestBlockRevision?.({
        descriptor: {
          occurrenceKey: 'occ_1',
          sectionPathHash: 'sec_1',
          tagName: 'P',
          sourceHash: 'src_1',
          duplicateOccurrenceIndex: 0,
          duplicateGroupSize: 1,
          sourceRevision: 42,
          anchorContextHash: 'ctx_1',
          sourceText: 'A calm paragraph for testing commands.',
        },
        currentTranslation: '一段用于测试的平静文字。',
        originalTranslation: '一段用于测试的平静文字。',
        style: 'standard',
      });
    });

    expect(screen.getByRole('dialog', { name: '编辑本段译文修订' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存修订' }));
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'UPSERT_TRANSLATION_REVISION' }),
    );
    expect(applyRevisionUpdate).toHaveBeenCalledWith(sampleRevision);
  });
});
