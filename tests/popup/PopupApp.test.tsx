import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { PopupApp } from '../../src/popup/PopupApp';
import {
  DEFAULT_PUBLIC_SETTINGS,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type AdminSettingsView,
} from '../../src/shared/types/settings';
import type { PermissionStateSnapshot } from '../../src/shared/types/messages';

function makeAdminSettings(overrides: Partial<AdminSettingsView> = {}): AdminSettingsView {
  return {
    ...DEFAULT_PUBLIC_SETTINGS,
    activeProviderFingerprint: 'fp:default',
    activeModelLabel: DEFAULT_PUBLIC_SETTINGS.primaryProvider.model,
    storageAccessRestricted: true,
    ...overrides,
  };
}

function makePermissionSnapshot(
  overrides: Partial<PermissionStateSnapshot> = {},
): PermissionStateSnapshot {
  return {
    hasActiveTabSitePermission: false,
    activeTabOrigin: 'https://example.com/*',
    allSitesGranted: false,
    allSitesEnabled: false,
    enabledSiteOrigins: [],
    primaryProviderOrigin: 'http://127.0.0.1:3425/*',
    primaryProviderGranted: true,
    fastProviderOrigin: null,
    fastProviderGranted: false,
    hasStoredPageCache: false,
    ...overrides,
  };
}

describe('PopupApp', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let tabsQueryMock: ReturnType<typeof vi.fn>;
  let tabsSendMessageMock: ReturnType<typeof vi.fn>;
  let tabsCreateMock: ReturnType<typeof vi.fn>;
  let executeScriptMock: ReturnType<typeof vi.fn>;
  let permissionsRequestMock: ReturnType<typeof vi.fn>;
  let permissionsContainsMock: ReturnType<typeof vi.fn>;
  let storageListeners: Array<
    (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
  >;

  beforeEach(() => {
    const defaultAdmin = makeAdminSettings();
    const defaultPerm = makePermissionSnapshot();

    sendMessageMock = vi.fn(
      async (req: { type: string; mode?: 'bilingual' | 'chinese' | 'annotated' }) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: defaultAdmin };
      if (req.type === 'GET_PERMISSION_STATE') return { ok: true, data: defaultPerm };
      if (req.type === 'GET_STATS') {
        return {
          ok: true,
          data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 },
        };
      }
      if (req.type === 'SAVE_SETTINGS') return { ok: true, data: defaultAdmin };
      if (req.type === 'SET_PREFERRED_TRANSLATION_MODE') {
        return {
          ok: true,
          data: { ...DEFAULT_PUBLIC_SETTINGS, preferredTranslationMode: req.mode ?? 'bilingual' },
        };
      }
      if (req.type === 'SET_SITE_AUTO_ATTACH') {
        return { ok: true, data: DEFAULT_PUBLIC_SETTINGS };
      }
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
        return { ok: true, data: { ...DEFAULT_PUBLIC_SETTINGS, showFloatingDock: true } };
      }
      if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
        return { ok: true, data: { ...DEFAULT_PUBLIC_SETTINGS, hiddenDockDomains: [] } };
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
    executeScriptMock = vi.fn().mockResolvedValue([{ frameId: 0 }]);
    permissionsRequestMock = vi.fn().mockResolvedValue(true);
    permissionsContainsMock = vi.fn().mockResolvedValue(false);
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
      scripting: {
        executeScript: executeScriptMock,
      },
      permissions: {
        request: permissionsRequestMock,
        contains: permissionsContainsMock,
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
    const annotatedBtn = screen.getByRole('button', { name: '注释阅读' });

    expect(originalBtn).toHaveAttribute('aria-pressed', 'true');
    expect(bilingualBtn).toHaveAttribute('aria-pressed', 'false');
    expect(chineseBtn).toHaveAttribute('aria-pressed', 'false');
    expect(annotatedBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Alt+T')).toBeInTheDocument();
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'GET_ADMIN_SETTINGS' });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'GET_PERMISSION_STATE',
      targetTabId: 10,
    });

    fireEvent.click(chineseBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'chinese',
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_PREFERRED_TRANSLATION_MODE',
        mode: 'chinese',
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
        type: 'SET_PREFERRED_TRANSLATION_MODE',
        mode: 'bilingual',
      });
    });
    expect(bilingualBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(annotatedBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'annotated',
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_PREFERRED_TRANSLATION_MODE',
        mode: 'annotated',
      });
    });
    expect(annotatedBtn).toHaveAttribute('aria-pressed', 'true');

    const prefCallsBeforeOff = sendMessageMock.mock.calls.filter(
      (c) => c[0]?.type === 'SET_PREFERRED_TRANSLATION_MODE',
    ).length;
    fireEvent.click(originalBtn);
    await waitFor(() => {
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'off',
      });
    });
    const prefCallsAfterOff = sendMessageMock.mock.calls.filter(
      (c) => c[0]?.type === 'SET_PREFERRED_TRANSLATION_MODE',
    ).length;
    expect(prefCallsAfterOff).toBe(prefCallsBeforeOff);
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

  it('does NOT mark normal http(s) tab restricted when content script is not mounted yet; injects content.js before SET_TRANSLATION_MODE', async () => {
    let injected = false;
    const callOrder: string[] = [];
    executeScriptMock.mockImplementation(async () => {
      callOrder.push('executeScript');
      injected = true;
      return [{ frameId: 0 }];
    });
    tabsSendMessageMock.mockImplementation(async (_tabId: number, cmd: { type: string; mode?: string }) => {
      if (cmd.type === 'GET_PAGE_STATE' && !injected) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      if (cmd.type === 'SET_TRANSLATION_MODE') {
        callOrder.push('SET_TRANSLATION_MODE');
        return { ok: true, mode: cmd.mode };
      }
      return { ok: true };
    });

    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '双语' })).toBeInTheDocument();
    });
    expect(screen.queryByText(/浏览器内置页面暂不支持/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '原文' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '双语' }));

    await waitFor(() => {
      expect(executeScriptMock).toHaveBeenCalledWith({
        target: { tabId: 10, frameIds: [0] },
        files: ['content.js'],
      });
      expect(tabsSendMessageMock).toHaveBeenCalledWith(10, {
        type: 'SET_TRANSLATION_MODE',
        mode: 'bilingual',
      });
    });
    expect(callOrder).toEqual(['executeScript', 'SET_TRANSLATION_MODE']);
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('requests chrome.permissions.request and sends SET_SITE_AUTO_ATTACH on site permission toggle and upgrade banner', async () => {
    let currentSettings = makeAdminSettings();
    let currentPerm = makePermissionSnapshot({
      hasStoredPageCache: true,
      hasActiveTabSitePermission: false,
      allSitesEnabled: false,
      allSitesGranted: false,
    });
    tabsSendMessageMock.mockRejectedValueOnce(new Error('not injected'));

    sendMessageMock.mockImplementation(
      async (req: { type: string; origin?: string; enabled?: boolean; allSites?: boolean }) => {
        if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: currentSettings };
        if (req.type === 'GET_PERMISSION_STATE') return { ok: true, data: currentPerm };
        if (req.type === 'GET_STATS') {
          return { ok: true, data: { wordCount: 8, senseCount: 11, sentenceCount: 4, dueSentenceCount: 2 } };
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
        if (req.type === 'SET_SITE_AUTO_ATTACH') {
          const nextOrigins =
            req.origin && req.enabled !== undefined
              ? req.enabled
                ? Array.from(new Set([...currentSettings.siteAutoAttach.origins, req.origin]))
                : currentSettings.siteAutoAttach.origins.filter((o) => o !== req.origin)
              : currentSettings.siteAutoAttach.origins;
          const nextAllSites =
            req.allSites !== undefined ? req.allSites : currentSettings.siteAutoAttach.allSites;
          currentSettings = {
            ...currentSettings,
            siteAutoAttach: { allSites: nextAllSites, origins: nextOrigins },
          };
          currentPerm = {
            ...currentPerm,
            hasActiveTabSitePermission: nextAllSites || nextOrigins.includes('https://example.com/*'),
            allSitesEnabled: nextAllSites,
            allSitesGranted: nextAllSites ? true : currentPerm.allSitesGranted,
            enabledSiteOrigins: nextOrigins,
          };
          return { ok: true, data: currentSettings };
        }
        return { ok: true, data: true };
      },
    );

    render(<PopupApp />);

    // Upgrade banner appears when cached pages exist without all-sites or site permission
    const upgradeBtn = await screen.findByRole('button', { name: '在所有网页启用自动恢复' });
    expect(upgradeBtn).toBeInTheDocument();

    // Per-site toggle requests host permission and calls SET_SITE_AUTO_ATTACH + injects content.js
    const siteToggle = screen.getByRole('button', { name: /此站点自动开启悬浮球与重遇/ });
    expect(siteToggle).toHaveTextContent('授权当前站点');

    fireEvent.click(siteToggle);
    await waitFor(() => {
      expect(permissionsRequestMock).toHaveBeenCalledWith({
        origins: ['https://example.com/*'],
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_SITE_AUTO_ATTACH',
        origin: 'https://example.com/*',
        enabled: true,
      });
      expect(executeScriptMock).toHaveBeenCalledWith({
        target: { tabId: 10, frameIds: [0] },
        files: ['content.js'],
      });
      expect(siteToggle).toHaveTextContent('已授权 · 自动开启');
    });

    // Disabling site auto-attach sends enabled: false
    fireEvent.click(siteToggle);
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_SITE_AUTO_ATTACH',
        origin: 'https://example.com/*',
        enabled: false,
      });
    });

    // Clicking upgrade banner requests all-sites origins and enables allSites
    const upgradeBtnAgain = await screen.findByRole('button', { name: '在所有网页启用自动恢复' });
    fireEvent.click(upgradeBtnAgain);
    await waitFor(() => {
      expect(permissionsRequestMock).toHaveBeenCalledWith({
        origins: ['http://*/*', 'https://*/*'],
      });
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_SITE_AUTO_ATTACH',
        allSites: true,
      });
    });
  });

  it('renders compact page usage summary and passes targetTabId on GET_PAGE_USAGE', async () => {
    render(<PopupApp />);

    await waitFor(() => {
      expect(screen.getByText('1.2k tok')).toBeInTheDocument();
      expect(screen.getByText('$0.0024')).toBeInTheDocument();
      expect(screen.getByText('缓存命中 5 段')).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'GET_PAGE_USAGE',
      pageUrl: 'https://example.com/article',
      targetTabId: 10,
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

  it('recovers globally disabled showFloatingDock and per-domain hidden dock with targetTabId', async () => {
    let currentSettings = makeAdminSettings({
      showFloatingDock: false,
      hiddenDockDomains: ['example.com'],
    });
    sendMessageMock.mockImplementation(
      async (req: { type: string; show?: boolean; domain?: string; hidden?: boolean }) => {
        if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: currentSettings };
        if (req.type === 'GET_PERMISSION_STATE') {
          return { ok: true, data: makePermissionSnapshot() };
        }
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
      },
    );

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
        targetTabId: 10,
      });
      expect(dockBtn).toHaveTextContent('显示中');
    });
  });

  it('exposes style & highlight controls and ensures inbound storage.onChanged beats a delayed unrelated dock-visibility RPC response (F-012)', async () => {
    let resolveDelayedDockRpc!: (val: unknown) => void;
    const defaultAdmin = makeAdminSettings();
    sendMessageMock.mockImplementation(
      async (req: { type: string; style?: string; enabled?: boolean }) => {
        if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: defaultAdmin };
        if (req.type === 'GET_PERMISSION_STATE') {
          return { ok: true, data: makePermissionSnapshot() };
        }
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
            data: { ...DEFAULT_PUBLIC_SETTINGS, translationStyle: req.style, profileGeneration: 1 },
          };
        }
        if (req.type === 'SET_HIGHLIGHT_KEY_POINTS') {
          return {
            ok: true,
            data: { ...DEFAULT_PUBLIC_SETTINGS, highlightKeyPoints: Boolean(req.enabled) },
          };
        }
        if (req.type === 'SET_DOCK_DOMAIN_HIDDEN') {
          return new Promise((resolve) => {
            resolveDelayedDockRpc = resolve;
          });
        }
        return { ok: true, data: defaultAdmin };
      },
    );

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
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: DEFAULT_PUBLIC_SETTINGS,
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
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
          ...DEFAULT_PUBLIC_SETTINGS,
          translationStyle: 'standard',
          highlightKeyPoints: false,
          hiddenDockDomains: ['example.com'],
        },
      });
    });
    expect(screen.getByRole('button', { name: '精简' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /译文重点标记/ })).toHaveTextContent('已开启');
  });

  it('renders all 6 Phase 4 translation styles (including learning), dispatches SET_TRANSLATION_STYLE, and ignores unknown values', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req: { type: string; style?: string }) => {
      if (req.type === 'SET_TRANSLATION_STYLE') {
        return {
          ok: true,
          data: {
            ...DEFAULT_PUBLIC_SETTINGS,
            translationStyle: req.style,
            profileGeneration: 1,
          },
        };
      }
      return baseImpl(req);
    });

    render(<PopupApp />);

    const styleGroup = await screen.findByRole('group', { name: '译文风格' });
    const styleButtons = Array.from(styleGroup.querySelectorAll('button'));
    expect(styleButtons.map((btn) => btn.textContent)).toEqual([
      '标准',
      '精简',
      '忠实',
      '通俗',
      '专业',
      '学习',
    ]);
    expect(styleGroup.textContent).not.toMatch(/速读|quick_summary/i);

    fireEvent.click(screen.getByRole('button', { name: '忠实' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_TRANSLATION_STYLE',
        style: 'faithful',
      });
      expect(screen.getByRole('button', { name: '忠实' })).toHaveAttribute('aria-pressed', 'true');
    });

    fireEvent.click(screen.getByRole('button', { name: '通俗' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_TRANSLATION_STYLE',
        style: 'plain',
      });
      expect(screen.getByRole('button', { name: '通俗' })).toHaveAttribute('aria-pressed', 'true');
    });

    fireEvent.click(screen.getByRole('button', { name: '专业' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_TRANSLATION_STYLE',
        style: 'professional',
      });
      expect(screen.getByRole('button', { name: '专业' })).toHaveAttribute('aria-pressed', 'true');
    });

    fireEvent.click(screen.getByRole('button', { name: '学习' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_TRANSLATION_STYLE',
        style: 'learning',
      });
      expect(screen.getByRole('button', { name: '学习' })).toHaveAttribute('aria-pressed', 'true');
    });

    // Live storage sync accepts all 6 enabled styles ('faithful' / 'professional' / 'learning') and ignores unknown values
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: DEFAULT_PUBLIC_SETTINGS,
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'faithful',
                profileGeneration: 2,
              },
            },
          },
          'local',
        );
      }
    });
    expect(screen.getByRole('button', { name: '忠实' })).toHaveAttribute('aria-pressed', 'true');

    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: DEFAULT_PUBLIC_SETTINGS,
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'learning',
                profileGeneration: 3,
              },
            },
          },
          'local',
        );
      }
    });
    expect(screen.getByRole('button', { name: '学习' })).toHaveAttribute('aria-pressed', 'true');

    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: DEFAULT_PUBLIC_SETTINGS,
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'quick_summary',
                profileGeneration: 4,
              },
            },
          },
          'local',
        );
      }
    });
    expect(screen.getByRole('button', { name: '学习' })).toHaveAttribute('aria-pressed', 'true');
  });
});
