import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SettingsView } from '../../src/study/components/SettingsView';
import {
  DEFAULT_COST_BUDGET_CONFIG,
  DEFAULT_PUBLIC_SETTINGS,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type AdminSettingsView,
  type ApiKeyAction,
  type PublicProviderConfig,
  type PublicSettingsPatch,
} from '../../src/shared/types/settings';
import type { PermissionStateSnapshot } from '../../src/shared/types/messages';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import type { BudgetStatusSnapshot, GlobalUsageSummary } from '../../src/shared/types/usage';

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

function applyMockApiKeyAction(
  prev: PublicProviderConfig,
  action?: ApiKeyAction,
): PublicProviderConfig {
  if (!action || action.mode === 'keep') return prev;
  if (action.mode === 'clear') {
    return {
      ...prev,
      hasApiKey: false,
      apiKeyHint: '',
      credentialRevision: prev.credentialRevision + 1,
    };
  }
  const key = action.apiKey.trim();
  if (!key) {
    return {
      ...prev,
      hasApiKey: false,
      apiKeyHint: '',
      credentialRevision: prev.credentialRevision + 1,
    };
  }
  const hint = key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '****';
  return {
    ...prev,
    hasApiKey: true,
    apiKeyHint: hint,
    credentialRevision: prev.credentialRevision + 1,
  };
}

describe('SettingsView (Magpie sol6.2 + chrome.commands + Phase 1 security)', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let tabsCreateMock: ReturnType<typeof vi.fn>;
  let storageListeners: Array<
    (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
  >;

  beforeEach(() => {
    storageListeners = [];
    const defaultUsageSummary: GlobalUsageSummary = {
      totals: {
        pageUrl: '',
        pageTitle: '',
        promptTokens: 1500,
        completionTokens: 500,
        totalTokens: 2000,
        estimatedCostUsd: 0.0045,
        pricingStatus: 'priced',
        requestCount: 3,
        cacheHitCount: 7,
        savedEstimatedTokens: 900,
        usageSource: 'api',
        unknownOutcomeCount: 0,
        lastModel: 'gpt-4o-mini',
        lastUpdatedAt: 1700000000000,
      },
      pages: [
        {
          pageUrl: 'https://example.com/deep-read',
          pageTitle: 'Deep Read Essay',
          promptTokens: 1000,
          completionTokens: 300,
          totalTokens: 1300,
          estimatedCostUsd: 0.0033,
          pricingStatus: 'priced',
          requestCount: 2,
          cacheHitCount: 4,
          savedEstimatedTokens: 500,
          usageSource: 'api',
          unknownOutcomeCount: 0,
          lastModel: 'gpt-4o-mini',
          lastUpdatedAt: 1700000000000,
        },
      ],
    };

    let mockCacheCount = 24;
    let storedSettings: AdminSettingsView = makeAdminSettings();
    let permSnapshot: PermissionStateSnapshot = makePermissionSnapshot();

    sendMessageMock = vi.fn(
      async (req: {
        type: string;
        patch?: PublicSettingsPatch;
        domain?: string;
        hidden?: boolean;
        show?: boolean;
        allSites?: boolean;
        origin?: string;
        enabled?: boolean;
      }) => {
        if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: storedSettings };
        if (req.type === 'GET_PERMISSION_STATE') return { ok: true, data: permSnapshot };
        if (req.type === 'SAVE_SETTINGS' && req.patch) {
          const nextPrimaryBase: PublicProviderConfig = req.patch.primaryProvider
            ? { ...storedSettings.primaryProvider, ...req.patch.primaryProvider }
            : storedSettings.primaryProvider;
          const nextPrimary = applyMockApiKeyAction(nextPrimaryBase, req.patch.primaryApiKeyAction);

          let nextFast: PublicProviderConfig | null = storedSettings.fastTranslationProvider;
          if (req.patch.fastTranslationProvider === null) {
            nextFast = null;
          } else if (req.patch.fastTranslationProvider) {
            const baseFast: PublicProviderConfig = storedSettings.fastTranslationProvider ?? {
              ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
              id: 'fast-model',
              name: '整页翻译快模型',
              hasApiKey: false,
              apiKeyHint: '',
              credentialRevision: 0,
            };
            nextFast = applyMockApiKeyAction(
              { ...baseFast, ...req.patch.fastTranslationProvider },
              req.patch.fastApiKeyAction,
            );
          }

          storedSettings = {
            ...storedSettings,
            ...req.patch,
            primaryProvider: nextPrimary,
            fastTranslationProvider: nextFast,
            siteAutoAttach: storedSettings.siteAutoAttach,
            budgetConfig: req.patch.budgetConfig
              ? { ...storedSettings.budgetConfig, ...req.patch.budgetConfig }
              : storedSettings.budgetConfig,
          };
          return { ok: true, data: storedSettings };
        }
        if (req.type === 'SET_SHOW_FLOATING_DOCK' && typeof req.show === 'boolean') {
          storedSettings = { ...storedSettings, showFloatingDock: req.show };
          return { ok: true, data: storedSettings };
        }
        if (req.type === 'SET_DOCK_DOMAIN_HIDDEN' && req.domain) {
          const nextHidden = req.hidden
            ? Array.from(new Set([...storedSettings.hiddenDockDomains, req.domain]))
            : storedSettings.hiddenDockDomains.filter((d) => d !== req.domain);
          storedSettings = { ...storedSettings, hiddenDockDomains: nextHidden };
          return { ok: true, data: storedSettings };
        }
        if (req.type === 'SET_SITE_AUTO_ATTACH') {
          const nextOrigins =
            req.origin && req.enabled !== undefined
              ? req.enabled
                ? Array.from(new Set([...storedSettings.siteAutoAttach.origins, req.origin]))
                : storedSettings.siteAutoAttach.origins.filter((o) => o !== req.origin)
              : storedSettings.siteAutoAttach.origins;
          const nextAllSites =
            req.allSites !== undefined ? req.allSites : storedSettings.siteAutoAttach.allSites;
          storedSettings = {
            ...storedSettings,
            siteAutoAttach: { allSites: nextAllSites, origins: nextOrigins },
          };
          permSnapshot = {
            ...permSnapshot,
            allSitesEnabled: nextAllSites,
            allSitesGranted: nextAllSites ? true : permSnapshot.allSitesGranted,
            enabledSiteOrigins: nextOrigins,
          };
          return { ok: true, data: storedSettings };
        }
        if (req.type === 'LIST_MODELS') {
          return { ok: true, data: [{ id: 'codex/gpt-6.2-sol' }, { id: 'qwen2.5-local' }] };
        }
        if (req.type === 'TEST_CONNECTION') {
          return { ok: true, data: { ok: true, latencyMs: 42 } };
        }
        if (req.type === 'GET_USAGE_SUMMARY') {
          return { ok: true, data: defaultUsageSummary };
        }
        if (req.type === 'GET_TRANSLATION_CACHE_STATS') {
          return { ok: true, data: { count: mockCacheCount } };
        }
        if (req.type === 'CLEAR_ALL_TRANSLATION_CACHE') {
          const clearedCount = mockCacheCount;
          mockCacheCount = 0;
          return { ok: true, data: { clearedCount } };
        }
        if (req.type === 'CLEAR_USAGE_LOGS') {
          return { ok: true, data: true };
        }
        return { ok: true, data: true };
      },
    );
    tabsCreateMock = vi.fn().mockResolvedValue({});

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      tabs: { create: tabsCreateMock },
      commands: {
        getAll: vi.fn().mockResolvedValue([
          { name: 'open-dialog-bubble', shortcut: 'Alt+Q', description: '唤出 AI 学习对话气泡' },
          { name: 'toggle-bilingual', shortcut: 'Alt+T', description: '开关双语对照翻译' },
        ]),
      },
      storage: {
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.push(fn)),
          removeListener: vi.fn((fn) => {
            storageListeners = storageListeners.filter((l) => l !== fn);
          }),
        },
      },
    });
  });

  it('saves local Magpie codex/gpt-6.2-sol with blank API key using ApiKeyAction, lists /models, tests connection, and links to chrome shortcuts', async () => {
    const onSettingsChanged = vi.fn();
    render(<SettingsView onSettingsChanged={onSettingsChanged} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    // Pull models
    fireEvent.click(screen.getByRole('button', { name: /拉取模型列表/ }));
    await waitFor(() => {
      expect(screen.getByText('qwen2.5-local')).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'LIST_MODELS',
        slot: 'primary',
        apiKeyAction: { mode: 'keep' },
      }),
    );

    // Test connection
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));
    await waitFor(() => {
      expect(screen.getByText(/连接成功.*42/)).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'TEST_CONNECTION',
        slot: 'primary',
        apiKeyAction: { mode: 'keep' },
      }),
    );

    // Update port and save with blank API key
    const urlInput = screen.getByLabelText(/接口地址/);
    fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:8088/v1' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      const patch = saveCall![0].patch as PublicSettingsPatch;
      expect(patch.primaryProvider).toEqual(
        expect.objectContaining({
          baseUrl: 'http://127.0.0.1:8088/v1',
          model: 'codex/gpt-6.2-sol',
          stripOriginHeader: true,
        }),
      );
      expect('apiKey' in (patch.primaryProvider as Record<string, unknown>)).toBe(false);
      expect(patch.primaryApiKeyAction).toEqual({ mode: 'keep' });
    });

    // Displays live chrome.commands read-only and jumps to chrome://extensions/shortcuts
    expect(screen.getByText('Alt+Q')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /在浏览器中修改快捷键/ }));
    expect(tabsCreateMock).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });
  });

  it('clears previous apiKey input when switching provider presets so credentials never leak across endpoints', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    const presetSelect = screen.getByLabelText(/模型服务预设/);
    fireEvent.change(presetSelect, { target: { value: 'openai' } });
    const apiKeyInput = screen.getByLabelText(/API Key/);
    fireEvent.change(apiKeyInput, { target: { value: 'sk-secret-openai-key' } });
    expect(apiKeyInput).toHaveValue('sk-secret-openai-key');

    // Switch back to local Magpie -> old OpenAI key input must be cleared!
    fireEvent.change(presetSelect, { target: { value: 'local-magpie' } });
    expect(apiKeyInput).toHaveValue('');
  });

  it('supports masked apiKeyHint and explicit keep / replace / clear ApiKeyAction transitions without keeping plaintext keys in state', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let stored = makeAdminSettings({
      primaryProvider: {
        ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
        hasApiKey: true,
        apiKeyHint: 'sk-…9876',
        credentialRevision: 2,
      },
    });
    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: stored };
      if (req.type === 'SAVE_SETTINGS' && req.patch) {
        const nextPrimary = applyMockApiKeyAction(
          { ...stored.primaryProvider, ...req.patch.primaryProvider },
          req.patch.primaryApiKeyAction,
        );
        stored = { ...stored, ...req.patch, primaryProvider: nextPrimary };
        return { ok: true, data: stored };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    // Renders masked apiKeyHint and empty password input
    await waitFor(() => {
      expect(screen.getByText(/已安全保存：sk-…9876/)).toBeInTheDocument();
    });
    const apiKeyInput = screen.getByLabelText(/API Key/) as HTMLInputElement;
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.placeholder).toContain('sk-…9876');

    // 1. Untouched save -> keep
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0][0].patch.primaryApiKeyAction).toEqual({ mode: 'keep' });
      expect('apiKey' in saveCalls[0][0].patch.primaryProvider).toBe(false);
    });

    // 2. Typing a new key -> replace, and clears input immediately after save
    fireEvent.change(apiKeyInput, { target: { value: 'sk-brand-new-secret-key-4321' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[1][0].patch.primaryApiKeyAction).toEqual({
        mode: 'replace',
        apiKey: 'sk-brand-new-secret-key-4321',
      });
      expect(apiKeyInput.value).toBe('');
      expect(screen.getByText(/已安全保存：sk-…4321/)).toBeInTheDocument();
    });

    // 3. Changing baseUrl origin shows re-enter warning when hasApiKey is true
    const urlInput = screen.getByLabelText(/接口地址/);
    fireEvent.change(urlInput, { target: { value: 'https://api.deepseek.com/v1' } });
    expect(screen.getByText(/旧地址绑定的 API Key 不会自动迁移/)).toBeInTheDocument();

    // Restore origin and click clear button -> clear
    fireEvent.change(urlInput, { target: { value: 'https://api.openai.com/v1' } });
    fireEvent.click(screen.getByRole('button', { name: '清除已保存密钥' }));
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(3);
      expect(saveCalls[2][0].patch.primaryApiKeyAction).toEqual({ mode: 'clear' });
      expect(screen.queryByText(/已安全保存：/)).not.toBeInTheDocument();
    });
  });

  it('persists fast model stripOriginHeader toggle and fastApiKeyAction in SAVE_SETTINGS', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText(/单独配置“整页双语翻译”轻量快模型/));
    fireEvent.change(screen.getByLabelText('翻译接口地址'), {
      target: { value: 'https://api.deepseek.com/v1' },
    });
    fireEvent.change(screen.getByLabelText('翻译模型名称'), {
      target: { value: 'deepseek-chat' },
    });

    const fastStripCheckbox = screen.getByLabelText(/快模型自动剥离 Origin 请求头/) as HTMLInputElement;
    expect(fastStripCheckbox.checked).toBe(true);
    fireEvent.click(fastStripCheckbox);
    expect(fastStripCheckbox.checked).toBe(false);

    const fastKeyInput = screen.getByLabelText('API Key（可选）') as HTMLInputElement;
    fireEvent.change(fastKeyInput, { target: { value: 'sk-fast-key-9999' } });

    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      const patch = saveCall![0].patch as PublicSettingsPatch;
      expect(patch.fastTranslationProvider).toEqual(
        expect.objectContaining({
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          stripOriginHeader: false,
        }),
      );
      expect('apiKey' in (patch.fastTranslationProvider as Record<string, unknown>)).toBe(false);
      expect(patch.fastApiKeyAction).toEqual({ mode: 'replace', apiKey: 'sk-fast-key-9999' });
      expect(fastKeyInput.value).toBe('');
    });
  });

  it('requests chrome.permissions.request for model origin before TEST_CONNECTION/SAVE_SETTINGS and blocks invalid metadata URL upfront', async () => {
    const permissionsContainsMock = vi.fn().mockResolvedValue(false);
    const permissionsRequestMock = vi.fn().mockResolvedValue(true);

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      tabs: { create: tabsCreateMock },
      permissions: {
        contains: permissionsContainsMock,
        request: permissionsRequestMock,
      },
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      storage: {
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.push(fn)),
          removeListener: vi.fn((fn) => {
            storageListeners = storageListeners.filter((l) => l !== fn);
          }),
        },
      },
    });

    render(<SettingsView />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    // 1. Metadata IP 169.254.169.254 must be blocked upfront with NO permission prompt and NO background call
    const urlInput = screen.getByLabelText(/接口地址/);
    fireEvent.change(urlInput, { target: { value: 'http://169.254.169.254/v1' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    await waitFor(() => {
      expect(screen.getByText(/禁止访问云元数据/)).toBeInTheDocument();
    });
    expect(permissionsRequestMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'TEST_CONNECTION' }),
    );

    // 2. Valid public HTTPS origin requests chrome.permissions.request before TEST_CONNECTION and SAVE_SETTINGS
    fireEvent.change(urlInput, { target: { value: 'https://api.openai.com/v1' } });
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));

    await waitFor(() => {
      expect(permissionsContainsMock).toHaveBeenCalledWith({
        origins: ['https://api.openai.com/*'],
      });
      expect(permissionsRequestMock).toHaveBeenCalledWith({
        origins: ['https://api.openai.com/*'],
      });
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'TEST_CONNECTION', slot: 'primary' }),
      );
    });

    permissionsRequestMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      expect(permissionsRequestMock).toHaveBeenCalledWith({
        origins: ['https://api.openai.com/*'],
      });
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'SAVE_SETTINGS' }),
      );
    });
  });

  it('renders permissions card with provider authorization, all-sites toggle, and storageAccessRestricted warning', async () => {
    const permissionsRequestMock = vi.fn().mockResolvedValue(true);
    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') {
        return {
          ok: true,
          data: makeAdminSettings({
            storageAccessRestricted: false,
            siteAutoAttach: { allSites: false, origins: ['https://docs.example.com/*'] },
          }),
        };
      }
      if (req.type === 'GET_PERMISSION_STATE') {
        return {
          ok: true,
          data: makePermissionSnapshot({
            primaryProviderOrigin: 'https://api.openai.com/*',
            primaryProviderGranted: false,
            enabledSiteOrigins: ['https://docs.example.com/*'],
          }),
        };
      }
      return baseImpl(req);
    });

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      tabs: { create: tabsCreateMock },
      permissions: {
        contains: vi.fn().mockResolvedValue(false),
        request: permissionsRequestMock,
      },
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      storage: {
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.push(fn)),
          removeListener: vi.fn((fn) => {
            storageListeners = storageListeners.filter((l) => l !== fn);
          }),
        },
      },
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByText(/storage\.local accessLevel/)).toBeInTheDocument();
      expect(screen.getByText('https://docs.example.com/*')).toBeInTheDocument();
    });

    // 1-click authorize model endpoint
    fireEvent.click(screen.getByRole('button', { name: '授权主模型接口' }));
    await waitFor(() => {
      expect(permissionsRequestMock).toHaveBeenCalledWith({
        origins: ['https://api.openai.com/*'],
      });
    });

    // All-sites auto-attach toggle requests broad origins then calls SET_SITE_AUTO_ATTACH
    const allSitesCheckbox = screen.getByLabelText(/在所有网页自动开启悬浮球/);
    fireEvent.click(allSitesCheckbox);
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

  it('saves independent fingerprint pricing overrides for primary and fast providers with same model ID and rejects negative price', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    // Configure primary provider to OpenAI gpt-4o-mini
    fireEvent.change(screen.getByLabelText(/模型服务预设/), { target: { value: 'openai' } });
    expect(screen.getByDisplayValue('gpt-4o-mini')).toBeInTheDocument();

    // Enable fast model with SAME model ID gpt-4o-mini on local URL
    fireEvent.click(screen.getByLabelText(/单独配置“整页双语翻译”轻量快模型/));
    fireEvent.change(screen.getByLabelText('翻译接口地址'), {
      target: { value: 'http://127.0.0.1:11434/v1' },
    });
    fireEvent.change(screen.getByLabelText('翻译模型名称'), {
      target: { value: 'gpt-4o-mini' },
    });

    const inputPriceFields = screen.getAllByLabelText(/输入单价/);
    const outputPriceFields = screen.getAllByLabelText(/输出单价/);
    expect(inputPriceFields).toHaveLength(2);
    expect(outputPriceFields).toHaveLength(2);

    // Try negative price -> should warn and NOT call SAVE_SETTINGS
    fireEvent.change(inputPriceFields[0], { target: { value: '-0.5' } });
    fireEvent.change(outputPriceFields[0], { target: { value: '1.2' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      expect(screen.getByText(/单价必须为非负有效数字/)).toBeInTheDocument();
    });
    expect(sendMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SAVE_SETTINGS' }),
    );

    // Fix primary pricing and set distinct fast pricing
    fireEvent.change(inputPriceFields[0], { target: { value: '0.25' } });
    fireEvent.change(outputPriceFields[0], { target: { value: '1.0' } });
    fireEvent.change(inputPriceFields[1], { target: { value: '0' } });
    fireEvent.change(outputPriceFields[1], { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    const expectedPrimaryFp = makeProviderFingerprint({
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    const expectedFastFp = makeProviderFingerprint({
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gpt-4o-mini',
    });

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SAVE_SETTINGS',
        patch: expect.objectContaining({
          customModelPricing: {
            [expectedPrimaryFp]: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 1.0 },
            [expectedFastFp]: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
          },
        }),
      });
    });

    // Clear both primary price inputs -> deletes primaryFp override while preserving fastFp
    fireEvent.change(inputPriceFields[0], { target: { value: '' } });
    fireEvent.change(outputPriceFields[0], { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls.length).toBeGreaterThanOrEqual(2);
      expect(saveCalls[saveCalls.length - 1][0]).toEqual({
        type: 'SAVE_SETTINGS',
        patch: expect.objectContaining({
          customModelPricing: {
            [expectedFastFp]: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
          },
        }),
      });
    });
  });

  it('omits floatingDockTopRatio and preferredTranslationMode from SAVE_SETTINGS patch and syncs hiddenDockDomains from storage.onChanged', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    expect(storageListeners.length).toBeGreaterThan(0);
    // Simulate another tab hiding news.ycombinator.com and turning off dock BEFORE SettingsView saves
    await sendMessageMock({
      type: 'SET_DOCK_DOMAIN_HIDDEN',
      domain: 'news.ycombinator.com',
      hidden: true,
    });
    await sendMessageMock({
      type: 'SET_SHOW_FLOATING_DOCK',
      show: false,
    });
    sendMessageMock.mockClear();

    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                hiddenDockDomains: ['news.ycombinator.com'],
                showFloatingDock: false,
                floatingDockTopRatio: 0.35,
                preferredTranslationMode: 'chinese',
              },
            },
          },
          'local',
        );
      }
    });

    await waitFor(() => {
      expect(screen.getByText('news.ycombinator.com')).toBeInTheDocument();
      expect(
        (screen.getByLabelText(/显示页面右侧常驻翻译悬浮按钮/) as HTMLInputElement).checked,
      ).toBe(false);
    });

    // F-004: Ordinary save does NOT include hiddenDockDomains or untouched showFloatingDock
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      const patch = saveCall![0].patch as Record<string, unknown>;
      expect('floatingDockTopRatio' in patch).toBe(false);
      expect('preferredTranslationMode' in patch).toBe(false);
      expect('hiddenDockDomains' in patch).toBe(false);
      expect('showFloatingDock' in patch).toBe(false);
    });

    // Removing a hidden dock domain pill dispatches atomic SET_DOCK_DOMAIN_HIDDEN immediately
    fireEvent.click(screen.getByRole('button', { name: '恢复悬浮按钮 news.ycombinator.com' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain: 'news.ycombinator.com',
        hidden: false,
      });
    });

    // Explicitly toggling showFloatingDock includes showFloatingDock in the next SAVE_SETTINGS patch
    fireEvent.click(screen.getByLabelText(/显示页面右侧常驻翻译悬浮按钮/));

    // F-014: An unrelated storage.onChanged event (e.g., dock drag updating floatingDockTopRatio while showFloatingDock is unchanged)
    // must NOT revert the user's unsaved checkbox toggle or clear its dirty flag
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                hiddenDockDomains: [],
                showFloatingDock: false,
                floatingDockTopRatio: 0.35,
              },
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                hiddenDockDomains: [],
                showFloatingDock: false,
                floatingDockTopRatio: 0.62,
              },
            },
          },
          'local',
        );
      }
    });
    expect(
      (screen.getByLabelText(/显示页面右侧常驻翻译悬浮按钮/) as HTMLInputElement).checked,
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls.length).toBeGreaterThanOrEqual(2);
      const lastPatch = saveCalls[saveCalls.length - 1][0].patch as Record<string, unknown>;
      expect(lastPatch.showFloatingDock).toBe(true);
      expect('hiddenDockDomains' in lastPatch).toBe(false);
    });
  });

  it('renders global totals, top pages table, and cache count, and triggers CLEAR_ALL_TRANSLATION_CACHE and CLEAR_USAGE_LOGS', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByText(/当前持久化译文缓存：24 条/)).toBeInTheDocument();
      expect(screen.getByText('2k tok')).toBeInTheDocument();
      expect(screen.getByText('$0.0045')).toBeInTheDocument();
      expect(screen.getByText('Deep Read Essay')).toBeInTheDocument();
      expect(screen.getByText('1.3k tok')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '清空全部译文缓存' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({ type: 'CLEAR_ALL_TRANSLATION_CACHE' });
      expect(screen.getByText(/当前持久化译文缓存：0 条/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '清空统计记录' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({ type: 'CLEAR_USAGE_LOGS' });
      expect(screen.queryByText('Deep Read Essay')).not.toBeInTheDocument();
      expect(screen.getByText(/暂无页面 Token 与费用记录/)).toBeInTheDocument();
    });
  });

  it('supports translationStyle & highlightKeyPoints with non-clobbering dirty-ref saves and live storage sync', async () => {
    render(<SettingsView />);

    const styleSelect = (await screen.findByLabelText(/默认译文风格/)) as HTMLSelectElement;
    const hlCheckbox = screen.getByLabelText(/译文重点信息标记/) as HTMLInputElement;
    expect(styleSelect.value).toBe('standard');
    expect(hlCheckbox.checked).toBe(true);

    // Untouched save MUST omit translationStyle, highlightKeyPoints, and profileGeneration
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      const patch = saveCall![0].patch as Record<string, unknown>;
      expect('translationStyle' in patch).toBe(false);
      expect('highlightKeyPoints' in patch).toBe(false);
      expect('profileGeneration' in patch).toBe(false);
    });

    // External storage update syncs both controls live
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: DEFAULT_PUBLIC_SETTINGS,
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'concise',
                highlightKeyPoints: false,
                profileGeneration: 2,
              },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('concise');
    expect(hlCheckbox.checked).toBe(false);

    // Explicit user edits in SettingsView ARE persisted on save
    fireEvent.change(styleSelect, { target: { value: 'standard' } });
    fireEvent.click(hlCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      const lastPatch = saveCalls[saveCalls.length - 1][0].patch as Record<string, unknown>;
      expect(lastPatch.translationStyle).toBe('standard');
      expect(lastPatch.highlightKeyPoints).toBe(true);
      expect('profileGeneration' in lastPatch).toBe(false);
    });
  });

  it('preserves newer chrome.storage.onChanged updates when initial mount GET_ADMIN_SETTINGS resolves late with stale values', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let resolveGetSettings!: (res: { ok: true; data: AdminSettingsView }) => void;
    const getSettingsPromise = new Promise<{ ok: true; data: AdminSettingsView }>((resolve) => {
      resolveGetSettings = resolve;
    });
    sendMessageMock.mockImplementation((req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return getSettingsPromise;
      if (req.type === 'SAVE_SETTINGS') {
        return Promise.resolve({
          ok: true,
          data: makeAdminSettings({
            ...req.patch,
            primaryProvider: {
              ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
              ...(req.patch?.primaryProvider ?? {}),
            },
            fastTranslationProvider: null,
            translationStyle: 'standard',
            highlightKeyPoints: true,
            profileGeneration: 1,
          }),
        });
      }
      return baseImpl(req);
    });

    const onSettingsChanged = vi.fn();
    render(<SettingsView onSettingsChanged={onSettingsChanged} />);

    // chrome.storage.onChanged listener must already be subscribed before GET_ADMIN_SETTINGS resolves
    expect(storageListeners.length).toBeGreaterThan(0);

    const styleSelect = screen.getByLabelText(/默认译文风格/) as HTMLSelectElement;
    const hlCheckbox = screen.getByLabelText(/译文重点信息标记/) as HTMLInputElement;
    const themeSelect = screen.getByLabelText(/界面主题/) as HTMLSelectElement;

    // External storage change arrives BEFORE initial GET_ADMIN_SETTINGS resolves
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'standard',
                highlightKeyPoints: true,
                profileGeneration: 1,
              },
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'concise',
                highlightKeyPoints: false,
                profileGeneration: 5,
              },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('concise');
    expect(hlCheckbox.checked).toBe(false);

    // Delayed mount GET_ADMIN_SETTINGS resolves with stale snapshot (except non-live theme='dark')
    await act(async () => {
      resolveGetSettings({
        ok: true,
        data: makeAdminSettings({
          theme: 'dark',
          translationStyle: 'standard',
          highlightKeyPoints: true,
          profileGeneration: 1,
        }),
      });
    });

    await waitFor(() => {
      expect(themeSelect.value).toBe('dark');
    });
    expect(styleSelect.value).toBe('concise');
    expect(hlCheckbox.checked).toBe(false);

    // Subsequent unrelated save must also preserve profileGeneration >= 5 even if response carries stale 1
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      expect(onSettingsChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          profileGeneration: 5,
        }),
      );
    });
  });

  it('preserves newer external storage updates that arrive while SAVE_SETTINGS is pending', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let resolveSave!: (res: { ok: true; data: AdminSettingsView }) => void;
    const savePromise = new Promise<{ ok: true; data: AdminSettingsView }>((resolve) => {
      resolveSave = resolve;
    });
    sendMessageMock.mockImplementation((req) => {
      if (req.type === 'SAVE_SETTINGS') return savePromise;
      return baseImpl(req);
    });

    const onSettingsChanged = vi.fn();
    render(<SettingsView onSettingsChanged={onSettingsChanged} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    const styleSelect = screen.getByLabelText(/默认译文风格/) as HTMLSelectElement;
    const hlCheckbox = screen.getByLabelText(/译文重点信息标记/) as HTMLInputElement;
    const themeSelect = screen.getByLabelText(/界面主题/) as HTMLSelectElement;

    // User edits unrelated setting and clicks Save -> SAVE_SETTINGS is pending
    fireEvent.change(themeSelect, { target: { value: 'dark' } });
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'SAVE_SETTINGS',
          patch: expect.objectContaining({ theme: 'dark' }),
        }),
      );
    });

    // While SAVE_SETTINGS is pending, Dock/Popup updates translationStyle & highlightKeyPoints via storage
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'standard',
                highlightKeyPoints: true,
                profileGeneration: 1,
              },
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'concise',
                highlightKeyPoints: false,
                profileGeneration: 4,
              },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('concise');
    expect(hlCheckbox.checked).toBe(false);

    // Delayed SAVE_SETTINGS resolves with older snapshot
    await act(async () => {
      resolveSave({
        ok: true,
        data: makeAdminSettings({
          theme: 'dark',
          translationStyle: 'standard',
          highlightKeyPoints: true,
          profileGeneration: 1,
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText('配置已保存并同步到本地请求规则。')).toBeInTheDocument();
    });
    expect(styleSelect.value).toBe('concise');
    expect(hlCheckbox.checked).toBe(false);
    expect(onSettingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: 'dark',
        translationStyle: 'concise',
        highlightKeyPoints: false,
        profileGeneration: 4,
      }),
    );
  });

  it('preserves a newer local edit and its dirty flag when made before a pending save storage notification and reply', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let saveCount = 0;
    let resolveFirstSave!: (res: { ok: true; data: AdminSettingsView }) => void;
    const firstSavePromise = new Promise<{ ok: true; data: AdminSettingsView }>((resolve) => {
      resolveFirstSave = resolve;
    });
    sendMessageMock.mockImplementation((req) => {
      if (req.type === 'SAVE_SETTINGS') {
        saveCount += 1;
        if (saveCount === 1) return firstSavePromise;
      }
      return baseImpl(req);
    });

    const onSettingsChanged = vi.fn();
    render(<SettingsView onSettingsChanged={onSettingsChanged} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    const styleSelect = screen.getByLabelText(/默认译文风格/) as HTMLSelectElement;
    expect(styleSelect.value).toBe('standard');

    // User selects 'concise' and triggers Save #1 (pending)
    fireEvent.change(styleSelect, { target: { value: 'concise' } });
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0][0].patch.translationStyle).toBe('concise');
    });

    // Before Save #1's storage notification AND reply arrive, user edits back to 'standard' locally
    fireEvent.change(styleSelect, { target: { value: 'standard' } });
    expect(styleSelect.value).toBe('standard');

    // Save #1's own storage.onChanged notification arrives (standard -> concise)
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'standard',
                profileGeneration: 0,
              },
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'concise',
                profileGeneration: 1,
              },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('standard');

    // Save #1's SAVE_SETTINGS reply resolves with 'concise'
    await act(async () => {
      resolveFirstSave({
        ok: true,
        data: makeAdminSettings({
          translationStyle: 'concise',
          profileGeneration: 1,
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText('配置已保存并同步到本地请求规则。')).toBeInTheDocument();
    });
    expect(styleSelect.value).toBe('standard');
    expect(onSettingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        translationStyle: 'standard',
        profileGeneration: 1,
      }),
    );

    // Clicking Save a second time MUST still include translationStyle: 'standard'
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[1][0].patch.translationStyle).toBe('standard');
    });
  });

  it('preserves a newer local edit even when pending save reply resolves before its delayed storage echo arrives', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let saveCount = 0;
    let resolveFirstSave!: (res: { ok: true; data: AdminSettingsView }) => void;
    const firstSavePromise = new Promise<{ ok: true; data: AdminSettingsView }>((resolve) => {
      resolveFirstSave = resolve;
    });
    sendMessageMock.mockImplementation((req) => {
      if (req.type === 'SAVE_SETTINGS') {
        saveCount += 1;
        if (saveCount === 1) return firstSavePromise;
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    const styleSelect = screen.getByLabelText(/默认译文风格/) as HTMLSelectElement;

    // User selects 'concise' and triggers Save #1 (pending)
    fireEvent.change(styleSelect, { target: { value: 'concise' } });
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(1);
    });

    // User locally switches back to 'standard' while Save #1 is in flight
    fireEvent.change(styleSelect, { target: { value: 'standard' } });
    expect(styleSelect.value).toBe('standard');

    // Save #1 reply arrives FIRST
    await act(async () => {
      resolveFirstSave({
        ok: true,
        data: makeAdminSettings({
          translationStyle: 'concise',
          profileGeneration: 1,
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText('配置已保存并同步到本地请求规则。')).toBeInTheDocument();
    });
    expect(styleSelect.value).toBe('standard');

    // Save #1's delayed storage.onChanged echo arrives AFTER reply
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'standard',
                profileGeneration: 0,
              },
              newValue: {
                ...DEFAULT_PUBLIC_SETTINGS,
                translationStyle: 'concise',
                profileGeneration: 1,
              },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('standard');

    // Save #2 MUST still include translationStyle: 'standard'
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[1][0].patch.translationStyle).toBe('standard');
    });
  });

  it('preserves existing detailed customModelPricing fields when editing base rates and deletes entire override when both base rates are cleared', async () => {
    const primaryProvider: PublicProviderConfig = {
      ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      id: 'openai',
      name: 'OpenAI',
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      stripOriginHeader: false,
    };
    const fastProvider: PublicProviderConfig = {
      ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      id: 'fast-model',
      name: '整页翻译快模型',
      type: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      stripOriginHeader: true,
    };
    const primaryFp = makeProviderFingerprint(primaryProvider);
    const fastFp = makeProviderFingerprint(fastProvider);

    let stored = makeAdminSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
      customModelPricing: {
        [primaryFp]: {
          inputPerMillionUsd: 0.15,
          outputPerMillionUsd: 0.6,
          cachedInputPerMillionUsd: 0.075,
          cacheCreationPerMillionUsd: 0.2,
          reasoningPerMillionUsd: 1.5,
        },
        [fastFp]: {
          inputPerMillionUsd: 0.55,
          outputPerMillionUsd: 2.19,
          cachedInputPerMillionUsd: 0.14,
          reasoningPerMillionUsd: 2.19,
        },
      },
    });

    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: stored };
      if (req.type === 'SAVE_SETTINGS' && req.patch) {
        stored = { ...stored, ...req.patch };
        return { ok: true, data: stored };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('0.15')).toBeInTheDocument();
      expect(screen.getByDisplayValue('0.55')).toBeInTheDocument();
    });

    const inputPriceFields = screen.getAllByLabelText(/输入单价/);
    const outputPriceFields = screen.getAllByLabelText(/输出单价/);
    expect(inputPriceFields).toHaveLength(2);
    expect(outputPriceFields).toHaveLength(2);

    // 1. Edit base input/output rates on both providers -> detailed rates must be preserved
    fireEvent.change(inputPriceFields[0], { target: { value: '0.25' } });
    fireEvent.change(outputPriceFields[0], { target: { value: '1.0' } });
    fireEvent.change(inputPriceFields[1], { target: { value: '0.5' } });
    fireEvent.change(outputPriceFields[1], { target: { value: '2.0' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(1);
      const pricing = saveCalls[0][0].patch.customModelPricing as Record<string, unknown>;
      expect(pricing[primaryFp]).toEqual({
        inputPerMillionUsd: 0.25,
        outputPerMillionUsd: 1.0,
        cachedInputPerMillionUsd: 0.075,
        cacheCreationPerMillionUsd: 0.2,
        reasoningPerMillionUsd: 1.5,
      });
      expect(pricing[fastFp]).toEqual({
        inputPerMillionUsd: 0.5,
        outputPerMillionUsd: 2.0,
        cachedInputPerMillionUsd: 0.14,
        reasoningPerMillionUsd: 2.19,
      });
    });

    // 2. Explicitly clear both base inputs for primaryFp -> deletes primaryFp override cleanly while keeping fastFp
    fireEvent.change(inputPriceFields[0], { target: { value: '' } });
    fireEvent.change(outputPriceFields[0], { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(2);
      const pricing = saveCalls[1][0].patch.customModelPricing as Record<string, unknown>;
      expect(primaryFp in pricing).toBe(false);
      expect(pricing[fastFp]).toEqual({
        inputPerMillionUsd: 0.5,
        outputPerMillionUsd: 2.0,
        cachedInputPerMillionUsd: 0.14,
        reasoningPerMillionUsd: 2.19,
      });
    });
  });

  it('supports fast provider protocol selector (anthropic/gemini), fast-slot LIST_MODELS and TEST_CONNECTION diagnostics, and saves protocol', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'LIST_MODELS' && (req as { slot?: string }).slot === 'fast') {
        return {
          ok: true,
          data: [{ id: 'claude-3-5-haiku' }, { id: 'gemini-2.5-flash' }],
        };
      }
      if (req.type === 'TEST_CONNECTION' && (req as { slot?: string }).slot === 'fast') {
        return { ok: true, data: { ok: true, latencyMs: 77 } };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    // Enabling fast model initially matches primaryFp -> deduplicated notice shown instead of 2nd price editor
    fireEvent.click(screen.getByLabelText(/单独配置“整页双语翻译”轻量快模型/));
    expect(screen.getByText(/快模型与主模型配置相同.*共用上方自定义单价/)).toBeInTheDocument();
    expect(screen.getAllByLabelText(/输入单价/)).toHaveLength(1);

    // Configure fastDraft to Anthropic protocol on a different endpoint/model
    const fastProtocolSelect = screen.getByLabelText('翻译接口协议') as HTMLSelectElement;
    expect(fastProtocolSelect.value).toBe('openai-compatible');
    fireEvent.change(fastProtocolSelect, { target: { value: 'anthropic' } });
    expect(fastProtocolSelect.value).toBe('anthropic');

    fireEvent.change(screen.getByLabelText('翻译接口地址'), {
      target: { value: 'https://api.anthropic.com/v1' },
    });
    fireEvent.change(screen.getByLabelText('翻译模型名称'), {
      target: { value: 'claude-3-5-haiku' },
    });
    fireEvent.change(screen.getByLabelText('API Key（可选）'), {
      target: { value: 'sk-ant-fast-secret' },
    });

    // Built-in tiered pricing indicator should appear for claude-3-5-haiku
    expect(screen.getByText(/已启用细分费率（内置分层单价）.*缓存读取 \$0\.08.*缓存写入 \$1/)).toBeInTheDocument();
    expect(screen.getAllByLabelText(/输入单价/)).toHaveLength(2);

    // Pull fast-slot models
    fireEvent.click(screen.getByRole('button', { name: '拉取模型列表' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'gemini-2.5-flash' })).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'LIST_MODELS',
        slot: 'fast',
        provider: expect.objectContaining({
          type: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'claude-3-5-haiku',
        }),
        apiKeyAction: { mode: 'replace', apiKey: 'sk-ant-fast-secret' },
      }),
    );

    // Switch fast protocol to gemini and select gemini-2.5-flash from fast model chips
    fireEvent.change(fastProtocolSelect, { target: { value: 'gemini' } });
    fireEvent.click(screen.getByRole('button', { name: 'gemini-2.5-flash' }));
    expect(screen.getByLabelText('翻译模型名称')).toHaveValue('gemini-2.5-flash');

    // Test fast-slot connection
    fireEvent.click(screen.getByRole('button', { name: '测试快模型连接' }));
    await waitFor(() => {
      expect(screen.getByText(/快模型连接成功，响应耗时 77 ms（模型：gemini-2\.5-flash）/)).toBeInTheDocument();
    });
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'TEST_CONNECTION',
        slot: 'fast',
        provider: expect.objectContaining({
          type: 'gemini',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'gemini-2.5-flash',
        }),
        apiKeyAction: { mode: 'replace', apiKey: 'sk-ant-fast-secret' },
      }),
    );

    // Save configuration and verify fastTranslationProvider.type === 'gemini'
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));
    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      const patch = saveCall![0].patch as PublicSettingsPatch;
      expect(patch.fastTranslationProvider).toEqual(
        expect.objectContaining({
          type: 'gemini',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'gemini-2.5-flash',
        }),
      );
      expect(patch.fastApiKeyAction).toEqual({ mode: 'replace', apiKey: 'sk-ant-fast-secret' });
    });
  });

  it('deduplicates fast pricing editor when fastFp equals primaryFp and shows detailed tiered rate indicator for custom overrides', async () => {
    const sharedProvider: PublicProviderConfig = {
      ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      id: 'openai',
      name: 'OpenAI',
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      stripOriginHeader: false,
    };
    const sharedFp = makeProviderFingerprint(sharedProvider);

    let stored = makeAdminSettings({
      primaryProvider: sharedProvider,
      fastTranslationProvider: {
        ...sharedProvider,
        id: 'fast-model',
        name: '整页翻译快模型',
      },
      customModelPricing: {
        [sharedFp]: {
          inputPerMillionUsd: 0.15,
          outputPerMillionUsd: 0.6,
          cachedInputPerMillionUsd: 0.075,
          cacheCreationPerMillionUsd: 0.2,
          reasoningPerMillionUsd: 1.5,
        },
      },
    });

    const baseImpl = sendMessageMock.getMockImplementation()!;
    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: stored };
      if (req.type === 'SAVE_SETTINGS' && req.patch) {
        stored = { ...stored, ...req.patch };
        return { ok: true, data: stored };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('0.15')).toBeInTheDocument();
    });

    // Same fingerprint -> single price editor + deduplication notice + detailed rate indicator
    expect(screen.getAllByLabelText(/输入单价/)).toHaveLength(1);
    expect(screen.getAllByLabelText(/输出单价/)).toHaveLength(1);
    expect(screen.getByText(/快模型与主模型配置相同.*共用上方自定义单价/)).toBeInTheDocument();
    expect(
      screen.getByText(
        /已启用细分费率（自定义分层单价，保存基础单价时自动保留）：缓存读取 \$0\.075 · 缓存写入 \$0\.2 · 推理输出 \$1\.5/,
      ),
    ).toBeInTheDocument();

    // Saving modified base rates preserves all detailed tiered rates on sharedFp
    fireEvent.change(screen.getByLabelText(/输入单价/), { target: { value: '0.3' } });
    fireEvent.change(screen.getByLabelText(/输出单价/), { target: { value: '1.2' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      const saveCalls = sendMessageMock.mock.calls.filter((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCalls).toHaveLength(1);
      const pricing = saveCalls[0][0].patch.customModelPricing as Record<string, unknown>;
      expect(pricing[sharedFp]).toEqual({
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cachedInputPerMillionUsd: 0.075,
        cacheCreationPerMillionUsd: 0.2,
        reasoningPerMillionUsd: 1.5,
      });
    });
  });

  it('saves budgetConfig via SAVE_SETTINGS patch, validates bounds, and refreshes budgetStatus', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let currentBudgetStatus: BudgetStatusSnapshot = {
      config: { ...DEFAULT_COST_BUDGET_CONFIG },
      dayKey: '2026-12-04',
      resetEpoch: 1,
      dailySpentUsd: 0.42,
      dailySpentTokens: 12000,
      dailyReservedUsd: 0.05,
      dailyReservedTokens: 1500,
      pageUrl: '',
      pageSpentUsd: 0,
      pageSpentTokens: 0,
      pageReservedUsd: 0,
      pageReservedTokens: 0,
      activeReservationCount: 1,
      warningReasons: [],
      exceededReasons: [],
      unpricedUsdCapNotice: false,
    };

    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_BUDGET_STATUS') {
        return { ok: true, data: currentBudgetStatus };
      }
      if (req.type === 'SAVE_SETTINGS' && req.patch?.budgetConfig) {
        currentBudgetStatus = {
          ...currentBudgetStatus,
          config: { ...currentBudgetStatus.config, ...req.patch.budgetConfig },
        };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByText('费用与 Token 预算护栏')).toBeInTheDocument();
      expect(screen.getByText('$0.42')).toBeInTheDocument();
      expect(screen.getByText('12k tok')).toBeInTheDocument();
    });

    // Reject out-of-range warnRatio before sending SAVE_SETTINGS
    const warnRatioInput = screen.getByLabelText(/预警比例/);
    fireEvent.change(warnRatioInput, { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: '保存预算设置' }));
    expect(screen.getByText(/预警比例必须为 0\.1 至 0\.99/)).toBeInTheDocument();
    expect(sendMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SAVE_SETTINGS' }),
    );

    // Fill valid budget config values (leave perPageLimitUsd blank -> null)
    fireEvent.click(screen.getByLabelText('启用预算护栏'));
    fireEvent.click(screen.getByLabelText(/超限时硬拦截新请求/));
    fireEvent.change(screen.getByLabelText('每日费用上限 (USD)'), { target: { value: '3.5' } });
    fireEvent.change(screen.getByLabelText('单页费用上限 (USD)'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('每日 Token 上限'), { target: { value: '500000' } });
    fireEvent.change(screen.getByLabelText('单页 Token 上限'), { target: { value: '50000' } });
    fireEvent.change(warnRatioInput, { target: { value: '0.85' } });
    fireEvent.change(screen.getByLabelText('未定价模型策略'), {
      target: { value: 'block_when_usd_cap_set' },
    });

    fireEvent.click(screen.getByRole('button', { name: '保存预算设置' }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'SAVE_SETTINGS',
        patch: {
          budgetConfig: {
            enabled: true,
            dailyLimitUsd: 3.5,
            perPageLimitUsd: null,
            dailyLimitTokens: 500000,
            perPageLimitTokens: 50000,
            warnRatio: 0.85,
            hardBlockOnExceed: true,
            unpricedPolicy: 'block_when_usd_cap_set',
          },
        },
      });
      expect(screen.getByText('预算护栏配置已保存。')).toBeInTheDocument();
      expect(screen.getByText(/上限 \$3\.50/)).toBeInTheDocument();
    });
  });

  it('shows honest F-002 unpriced model USD cap notice for allow_with_token_limit and updates wording for block_when_usd_cap_set', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    const unpricedRemoteProvider: PublicProviderConfig = {
      ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      id: 'custom-openai',
      name: '自定义中转',
      type: 'openai-compatible',
      baseUrl: 'https://relay.example.com/v1',
      model: 'custom-unpriced-model-v9',
      stripOriginHeader: false,
    };

    const stored = makeAdminSettings({
      primaryProvider: unpricedRemoteProvider,
      budgetConfig: {
        ...DEFAULT_COST_BUDGET_CONFIG,
        enabled: true,
        hardBlockOnExceed: true,
        dailyLimitUsd: 2,
        unpricedPolicy: 'allow_with_token_limit',
      },
    });

    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: stored };
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(
        screen.getByText(
          '当前存在未配置单价的模型：未定价模型仅受 Token 上限硬拦截，USD 硬上限需先在上方配置自定义单价后才会生效。',
        ),
      ).toBeInTheDocument();
    });

    // Switch policy to block_when_usd_cap_set -> notice text updates honestly
    fireEvent.change(screen.getByLabelText('未定价模型策略'), {
      target: { value: 'block_when_usd_cap_set' },
    });

    expect(
      screen.getByText('当前未定价模型将被 USD 上限策略直接拦截，请先在上方配置自定义单价。'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/未定价模型仅受 Token 上限硬拦截/),
    ).not.toBeInTheDocument();

    // Clearing USD caps hides the USD-specific unpriced warning
    fireEvent.change(screen.getByLabelText('每日费用上限 (USD)'), { target: { value: '' } });
    expect(
      screen.queryByText(/当前未定价模型将被 USD 上限策略直接拦截/),
    ).not.toBeInTheDocument();

    // Priced primary + unpriced fast model with perPageLimitUsd also triggers honest F-002 notice
    fireEvent.change(screen.getByLabelText(/模型服务预设/), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('单页费用上限 (USD)'), { target: { value: '0.5' } });
    expect(
      screen.queryByText(/当前未定价模型将被 USD 上限策略直接拦截/),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/单独配置“整页双语翻译”轻量快模型/));
    fireEvent.change(screen.getByLabelText('翻译接口地址'), {
      target: { value: 'https://relay.example.com/v1' },
    });
    fireEvent.change(screen.getByLabelText('翻译模型名称'), {
      target: { value: 'unpriced-fast-v1' },
    });
    expect(
      screen.getByText('当前未定价模型将被 USD 上限策略直接拦截，请先在上方配置自定义单价。'),
    ).toBeInTheDocument();
  });

  it('dispatches RESET_BUDGET_COUNTER with scope all and keeps hard budget counters separate from CLEAR_USAGE_LOGS', async () => {
    const baseImpl = sendMessageMock.getMockImplementation()!;
    let snapshot: BudgetStatusSnapshot = {
      config: {
        ...DEFAULT_COST_BUDGET_CONFIG,
        enabled: true,
        dailyLimitUsd: 5,
        hardBlockOnExceed: true,
      },
      dayKey: '2026-12-04',
      resetEpoch: 2,
      dailySpentUsd: 1.75,
      dailySpentTokens: 42000,
      dailyReservedUsd: 0.1,
      dailyReservedTokens: 2000,
      pageUrl: '',
      pageSpentUsd: 0,
      pageSpentTokens: 0,
      pageReservedUsd: 0,
      pageReservedTokens: 0,
      activeReservationCount: 1,
      warningReasons: [],
      exceededReasons: [],
      unpricedUsdCapNotice: false,
    };

    sendMessageMock.mockImplementation(async (req) => {
      if (req.type === 'GET_BUDGET_STATUS') {
        return { ok: true, data: snapshot };
      }
      if (req.type === 'RESET_BUDGET_COUNTER') {
        snapshot = {
          ...snapshot,
          resetEpoch: snapshot.resetEpoch + 1,
          dailySpentUsd: 0,
          dailySpentTokens: 0,
          dailyReservedUsd: 0,
          dailyReservedTokens: 0,
          activeReservationCount: 0,
        };
        return { ok: true, data: snapshot };
      }
      return baseImpl(req);
    });

    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByText('$1.75')).toBeInTheDocument();
      expect(screen.getByText('42k tok')).toBeInTheDocument();
      expect(screen.getByText(/轮次 #2/)).toBeInTheDocument();
    });

    // Clearing display usage logs does NOT reset hard budget counters and refreshes GET_BUDGET_STATUS
    const getStatusCountBefore = sendMessageMock.mock.calls.filter(
      (c) => c[0]?.type === 'GET_BUDGET_STATUS',
    ).length;
    fireEvent.click(screen.getByRole('button', { name: '清空统计记录' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({ type: 'CLEAR_USAGE_LOGS' });
      const getStatusCountAfter = sendMessageMock.mock.calls.filter(
        (c) => c[0]?.type === 'GET_BUDGET_STATUS',
      ).length;
      expect(getStatusCountAfter).toBeGreaterThan(getStatusCountBefore);
      expect(screen.getByText('$1.75')).toBeInTheDocument();
    });

    // Clicking 重置预算计数 dispatches RESET_BUDGET_COUNTER { scope: 'all' } and resets counters
    fireEvent.click(screen.getByRole('button', { name: '重置预算计数' }));
    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith({
        type: 'RESET_BUDGET_COUNTER',
        scope: 'all',
      });
      expect(screen.getByText(/已重置预算计数/)).toBeInTheDocument();
      expect(screen.getByText(/轮次 #3/)).toBeInTheDocument();
      expect(screen.queryByText('$1.75')).not.toBeInTheDocument();
    });
  });

  it('exposes all 6 Phase 4 translationStyle options (including professional and learning), syncs learning, and excludes quick_summary', async () => {
    render(<SettingsView />);

    const styleSelect = (await screen.findByLabelText(/默认译文风格/)) as HTMLSelectElement;
    const optionValues = Array.from(styleSelect.options).map((opt) => opt.value);
    expect(optionValues).toEqual([
      'standard',
      'concise',
      'faithful',
      'plain',
      'professional',
      'learning',
    ]);
    expect(optionValues).toContain('professional');
    expect(optionValues).toContain('learning');
    expect(optionValues).not.toContain('quick_summary');

    // User selects 'learning' and saves
    fireEvent.change(styleSelect, { target: { value: 'learning' } });
    expect(styleSelect.value).toBe('learning');
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      const saveCall = sendMessageMock.mock.calls.find((c) => c[0]?.type === 'SAVE_SETTINGS');
      expect(saveCall).toBeDefined();
      expect((saveCall![0].patch as Record<string, unknown>).translationStyle).toBe('learning');
    });

    // External storage.onChanged syncs 'plain', 'professional', and 'learning' live and ignores unknown 'quick_summary'
    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: { ...DEFAULT_PUBLIC_SETTINGS, translationStyle: 'learning' },
              newValue: { ...DEFAULT_PUBLIC_SETTINGS, translationStyle: 'plain', profileGeneration: 2 },
            },
          },
          'local',
        );
      }
    });
    expect(styleSelect.value).toBe('plain');

    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: { ...DEFAULT_PUBLIC_SETTINGS, translationStyle: 'plain' },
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
    expect(styleSelect.value).toBe('learning');

    await act(async () => {
      for (const listener of storageListeners) {
        listener(
          {
            [PUBLIC_SETTINGS_STORAGE_KEY]: {
              oldValue: { ...DEFAULT_PUBLIC_SETTINGS, translationStyle: 'learning' },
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
    expect(styleSelect.value).toBe('learning');
  });
});
