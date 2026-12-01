import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SettingsView } from '../../src/study/components/SettingsView';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import type { GlobalUsageSummary } from '../../src/storage/usage-repo';

describe('SettingsView (Magpie sol6.2 + chrome.commands)', () => {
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
    let storedSettings: Settings = { ...DEFAULT_SETTINGS };
    sendMessageMock = vi.fn(
      async (req: {
        type: string;
        patch?: Partial<Settings>;
        domain?: string;
        hidden?: boolean;
        show?: boolean;
      }) => {
        if (req.type === 'GET_SETTINGS') return { ok: true, data: storedSettings };
        if (req.type === 'SAVE_SETTINGS') {
          storedSettings = { ...storedSettings, ...req.patch };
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

  it('saves local Magpie codex/gpt-6.2-sol with blank API key, lists /models, tests connection, and links to chrome shortcuts', async () => {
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

    // Test connection
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }));
    await waitFor(() => {
      expect(screen.getByText(/连接成功.*42/)).toBeInTheDocument();
    });

    // Update port and save with blank API key
    const urlInput = screen.getByLabelText(/接口地址/);
    fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:8088/v1' } });
    fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'SAVE_SETTINGS',
          patch: expect.objectContaining({
            primaryProvider: expect.objectContaining({
              baseUrl: 'http://127.0.0.1:8088/v1',
              apiKey: '',
              model: 'codex/gpt-6.2-sol',
              stripOriginHeader: true,
            }),
          }),
        }),
      );
    });

    // Displays live chrome.commands read-only and jumps to chrome://extensions/shortcuts
    expect(screen.getByText('Alt+Q')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /在浏览器中修改快捷键/ }));
    expect(tabsCreateMock).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });
  });

  it('clears previous apiKey when switching provider presets so credentials never leak across endpoints', async () => {
    render(<SettingsView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
    });

    const presetSelect = screen.getByLabelText(/模型服务预设/);
    fireEvent.change(presetSelect, { target: { value: 'openai' } });
    const apiKeyInput = screen.getByLabelText(/API Key/);
    fireEvent.change(apiKeyInput, { target: { value: 'sk-secret-openai-key' } });
    expect(apiKeyInput).toHaveValue('sk-secret-openai-key');

    // Switch back to local Magpie -> old OpenAI key must be cleared!
    fireEvent.change(presetSelect, { target: { value: 'local-magpie' } });
    expect(apiKeyInput).toHaveValue('');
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
      expect(sendMessageMock).toHaveBeenLastCalledWith({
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
            luminaread_settings_v1: {
              newValue: {
                ...DEFAULT_SETTINGS,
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
            luminaread_settings_v1: {
              oldValue: {
                ...DEFAULT_SETTINGS,
                hiddenDockDomains: [],
                showFloatingDock: false,
                floatingDockTopRatio: 0.35,
              },
              newValue: {
                ...DEFAULT_SETTINGS,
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
});
