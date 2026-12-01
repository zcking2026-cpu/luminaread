import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SettingsView } from '../../src/study/components/SettingsView';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';

describe('SettingsView (Magpie sol6.2 + chrome.commands)', () => {
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let tabsCreateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendMessageMock = vi.fn(async (req: { type: string; patch?: Partial<Settings> }) => {
      if (req.type === 'GET_SETTINGS') return { ok: true, data: DEFAULT_SETTINGS };
      if (req.type === 'SAVE_SETTINGS') {
        return { ok: true, data: { ...DEFAULT_SETTINGS, ...req.patch } };
      }
      if (req.type === 'LIST_MODELS') {
        return { ok: true, data: [{ id: 'codex/gpt-6.2-sol' }, { id: 'qwen2.5-local' }] };
      }
      if (req.type === 'TEST_CONNECTION') {
        return { ok: true, data: { ok: true, latencyMs: 42 } };
      }
      return { ok: true, data: true };
    });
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
});
