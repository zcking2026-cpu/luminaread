import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { PopupApp } from '../../src/popup/PopupApp';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

describe('PopupApp', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let tabsQueryMock: ReturnType<typeof vi.fn>;
  let tabsSendMessageMock: ReturnType<typeof vi.fn>;
  let tabsCreateMock: ReturnType<typeof vi.fn>;
  let storageListeners: Array<
    (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
  >;

  beforeEach(() => {
    sendMessageMock = vi.fn(async (req: { type: string }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'GET_STATS') {
        return {
          ok: true,
          data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 },
        };
      }
      if (req.type === 'SAVE_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl: 'https://example.com/article',
            pageTitle: 'Example Article',
            promptTokens: 800,
            completionTokens: 400,
            totalTokens: 1200,
            estimatedCostUsd: 0.0024,
            pricingStatus: 'priced',
            requestCount: 1,
            cacheHitCount: 5,
            savedEstimatedTokens: 320,
            usageSource: 'api',
            unknownOutcomeCount: 0,
            lastModel: 'gpt-4o-mini',
            lastUpdatedAt: 1700000000000,
          },
        };
      }
      if (req.type === 'SET_SHOW_FLOATING_DOCK') {
        return { ok: true, data: { ...DEFAULT_SETTINGS, showFloatingDock: true } };
      }
      if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
        return { ok: true, data: { ...DEFAULT_SETTINGS, hiddenDockDomains: [] } };
      }
      return { ok: true, data: true };
    });
    tabsQueryMock = vi.fn().mockResolvedValue([{ id: 10, url: 'https://example.com/article' }]);
    tabsSendMessageMock = vi.fn().mockResolvedValue({
      bilingualEnabled: false,
      translationMode: 'off',
      scannedCount: 3,
      domain: 'example.com',
      pageUrl: 'https://example.com/article',
      isCacheOnlyRestored: false,
      uncachedRestoredCount: 0,
    });
    tabsCreateMock = vi.fn().mockResolvedValue({});
    storageListeners = [];

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      storage: {
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.push(fn)),
          removeListener: vi.fn((fn) => {
            storageListeners = storageListeners.filter((l) => l !== fn);
          }),
        },
      },
      tabs: {
        query: tabsQueryMock,
        sendMessage: tabsSendMessageMock,
        create: tabsCreateMock,
      },
      commands: {
        getAll: vi.fn().mockResolvedValue([
          { name: 'open-dialog-bubble', shortcut: 'Alt+Q', description: '唤出对话气泡' },
          { name: 'toggle-bilingual', shortcut: 'Alt+T', description: '双语对照' },
        ]),
      },
    });
  });

  it('renders 3-state translation selector, sets mode & persists preference, and opens Quiet Study', async () => {
    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText('8')).toBeInTheDocument();
      expect(screen.getByText('4')).toBeInTheDocument();
    });

    const originalBtn = screen.getByRole('button', { name: '原文' });
    const bilingualBtn = screen.getByRole('button', { name: '双语' });
    const chineseBtn = screen.getByRole('button', { name: '纯中文' });

    expect(originalBtn).toHaveAttribute('aria-pressed', 'true');
    expect(bilingualBtn).toHaveAttribute('aria-pressed', 'false');
    expect(chineseBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Alt+T')).toBeInTheDocument();

    fireEvent.click(chineseBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'chinese',
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SAVE_SETTINGS',
        patch: { preferredTranslationMode: 'chinese' },
      });
    });
    expect(chineseBtn).toHaveAttribute('aria-pressed', 'true');
    expect(originalBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(bilingualBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'bilingual',
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SAVE_SETTINGS',
        patch: { preferredTranslationMode: 'bilingual' },
      });
    });
    expect(bilingualBtn).toHaveAttribute('aria-pressed', 'true');

    const saveCallsBeforeOff = sendMessageMock.mock.calls.filter(
      (c) => c[0]?.type === 'SAVE_SETTINGS',
    ).length;
    fireEvent.click(originalBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'off',
      });
    });
    const saveCallsAfterOff = sendMessageMock.mock.calls.filter(
      (c) => c[0]?.type === 'SAVE_SETTINGS',
    ).length;
    expect(saveCallsAfterOff).toBe(saveCallsBeforeOff);
    expect(originalBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: /打开安静书房/ }));
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' });
  });

  it('falls back to bilingualEnabled when GET_PAGE_STATE omits translationMode', async () => {
    tabsSendMessageMock.mockResolvedValueOnce({
      bilingualEnabled: true,
      scannedCount: 2,
      domain: 'example.com',
      pageUrl: 'https://example.com/article',
      isCacheOnlyRestored: false,
      uncachedRestoredCount: 0,
    });

    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('shows calm notice on restricted browser pages while keeping Quiet Study accessible', async () => {
    tabsQueryMock.mockResolvedValue([{ id: 1, url: 'chrome://extensions/' }]);

    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText(/浏览器内置页面暂不支持/)).toBeInTheDocument();
    });

    const studyBtn = screen.getByRole('button', { name: /打开安静书房/ });
    expect(studyBtn).toBeEnabled();
    fireEvent.click(studyBtn);
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' });
  });

  it('renders compact page usage summary (tokens, cost label, persistent cache hits)', async () => {
    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText('1.2k tok')).toBeInTheDocument();
      expect(screen.getByText('$0.0024')).toBeInTheDocument();
      expect(screen.getByText('缓存命中 5 段')).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'GET_PAGE_USAGE',
      pageUrl: 'https://example.com/article',
    });
  });

  it('shows continue live translation button for cache-only restored pages and sends CONTINUE_LIVE_TRANSLATION', async () => {
    tabsSendMessageMock.mockImplementation(async (_tabId: number, cmd: { type: string }) => {
      if (cmd.type === 'GET_PAGE_STATE') {
        return {
          bilingualEnabled: true,
          translationMode: 'bilingual',
          scannedCount: 3,
          domain: 'example.com',
          pageUrl: 'https://example.com/a',
          isCacheOnlyRestored: true,
          uncachedRestoredCount: 3,
        };
      }
      if (cmd.type === 'CONTINUE_LIVE_TRANSLATION') {
        return { ok: true };
      }
      return { ok: true };
    });

    render(<PopupApp />);

    const continueBtn = await screen.findByRole('button', { name: '继续翻译剩余 3 段' });
    fireEvent.click(continueBtn);

    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'CONTINUE_LIVE_TRANSLATION',
        expectedPageUrl: 'https://example.com/a',
      });
      expect(screen.queryByRole('button', { name: /继续翻译剩余/ })).not.toBeInTheDocument();
    });
  });

  it('recovers globally disabled showFloatingDock and per-domain hidden dock', async () => {
    let currentSettings = {
      ...DEFAULT_SETTINGS,
      showFloatingDock: false,
      hiddenDockDomains: ['example.com'],
    };
    sendMessageMock.mockImplementation(async (req: { type: string; show?: boolean; domain?: string; hidden?: boolean }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: currentSettings };
      if (req.type === 'GET_STATS') {
        return {
          ok: true,
          data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 },
        };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl: 'https://example.com/article',
            pageTitle: '',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            pricingStatus: 'none',
            requestCount: 0,
            cacheHitCount: 0,
            savedEstimatedTokens: 0,
            usageSource: 'none',
            unknownOutcomeCount: 0,
            lastModel: '',
            lastUpdatedAt: 0,
          },
        };
      }
      if (req.type === 'SET_SHOW_FLOATING_DOCK') {
        currentSettings = { ...currentSettings, showFloatingDock: Boolean(req.show) };
        return { ok: true, data: currentSettings };
      }
      if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
        const nextHidden = req.hidden
          ? [...currentSettings.hiddenDockDomains, req.domain!]
          : currentSettings.hiddenDockDomains.filter((d) => d !== req.domain);
        currentSettings = { ...currentSettings, hiddenDockDomains: nextHidden };
        return { ok: true, data: currentSettings };
      }
      return { ok: true, data: true };
    });

    render(<PopupApp />);

    const dockBtn = await screen.findByRole('button', { name: /页面悬浮按钮/ });
    expect(dockBtn).toHaveTextContent('全局已关闭 · 点此开启');

    fireEvent.click(dockBtn);
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_SHOW_FLOATING_DOCK',
        show: true,
      });
      expect(dockBtn).toHaveTextContent('本站已隐藏 · 点此恢复');
    });

    fireEvent.click(dockBtn);
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain: 'example.com',
        hidden: false,
      });
      expect(dockBtn).toHaveTextContent('显示中');
    });
  });

  it('exposes style & highlight controls and ensures inbound storage.onChanged beats a delayed unrelated dock-visibility RPC response (F-012)', async () => {
    let resolveDelayedDockRpc!: (val: unknown) => void;
    sendMessageMock.mockImplementation(async (req: { type: string; style?: string; enabled?: boolean }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'GET_STATS') {
        return {
          ok: true,
          data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 },
        };
      }
      if (req.type === 'GET_PAGE_USAGE') {
        return {
          ok: true,
          data: {
            pageUrl: 'https://example.com/article',
            pageTitle: '',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            pricingStatus: 'none',
            requestCount: 0,
            cacheHitCount: 0,
            savedEstimatedTokens: 0,
            usageSource: 'none',
            unknownOutcomeCount: 0,
            lastModel: '',
            lastUpdatedAt: 0,
          },
        };
      }
      if (req.type === 'SET_TRANSLATION_STYLE') {
        return {
          ok: true,
          data: { ...DEFAULT_SETTINGS, translationStyle: req.style, profileGeneration: 1 },
        };
      }
      if (req.type === 'SET_HIGHLIGHT_KEY_POINTS') {
        return {
          ok: true,
          data: { ...DEFAULT_SETTINGS, highlightKeyPoints: Boolean(req.enabled) },
        };
      }
      if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
        return new Promise((resolve) => {
          resolveDelayedDockRpc = resolve;
        });
      }
      return { ok: true, data: DEFAULT_SETTINGS };
    });

    render(<PopupApp />);

    const conciseBtn = await screen.findByRole('button', { name: '精简' });
    fireEvent.click(conciseBtn);
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_TRANSLATION_STYLE',
        style: 'concise',
      });
    });

    const hlBtn = screen.getByRole('button', { name: /译文重点标记/ });
    fireEvent.click(hlBtn);
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_HIGHLIGHT_KEY_POINTS',
        enabled: false,
      });
    });

    // Trigger an unrelated dock-visibility RPC whose reply is delayed
    fireEvent.click(screen.getByRole('button', { name: /页面悬浮按钮/ }));
    await waitFor(() => {
      expect(typeof resolveDelayedDockRpc).toBe('function');
    });

    // External surface updates storage to concise + highlightKeyPoints: true BEFORE the delayed dock RPC returns
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            luminaread_settings_v1: {
              oldValue: DEFAULT_SETTINGS,
              newValue: {
                ...DEFAULT_SETTINGS,
                translationStyle: 'concise',
                highlightKeyPoints: true,
                profileGeneration: 2,
              },
            },
          },
          'local',
        );
      }
    });
    expect(screen.getByRole('button', { name: '精简' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /译文重点标记/ })).toHaveTextContent('已开启');

    // Now the stale dock RPC response (carrying old standard + highlightKeyPoints: false) arrives -> MUST NOT overwrite newer storage!
    await act(async () => {
      resolveDelayedDockRpc({
        ok: true,
        data: {
          ...DEFAULT_SETTINGS,
          translationStyle: 'standard',
          highlightKeyPoints: false,
          hiddenDockDomains: ['example.com'],
        },
      });
    });
    expect(screen.getByRole('button', { name: '精简' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /译文重点标记/ })).toHaveTextContent('已开启');
  });
});
