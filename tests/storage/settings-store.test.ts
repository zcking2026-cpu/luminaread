import { describe, it, expect, vi } from 'vitest';
import { loadSettings } from '../../src/storage/settings-store';

describe('settings-store defaults and Magpie migration', () => {
  it('defaults to local Magpie gateway at http://127.0.0.1:3425/v1 with codex/gpt-6.2-sol', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });

    const settings = await loadSettings();
    expect(settings.primaryProvider).toMatchObject({
      id: 'local-magpie',
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: '',
      model: 'codex/gpt-6.2-sol',
      stripOriginHeader: true,
    });
  });

  it('migrates old placeholder local-magpie (8000 / sol6.2) to actual local Magpie (3425 / codex/gpt-6.2-sol)', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({
            luminaread_settings_v1: {
              primaryProvider: {
                id: 'local-magpie',
                name: '本地映射模型（Magpie）',
                type: 'openai-compatible',
                baseUrl: 'http://127.0.0.1:8000/v1',
                apiKey: '',
                model: 'sol6.2',
                stripOriginHeader: true,
              },
            },
          }),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    });

    const settings = await loadSettings();
    expect(settings.primaryProvider.baseUrl).toBe('http://127.0.0.1:3425/v1');
    expect(settings.primaryProvider.model).toBe('codex/gpt-6.2-sol');
  });
});
