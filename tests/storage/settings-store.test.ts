import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PUBLIC_SETTINGS_STORAGE_KEY } from '../../src/shared/types/settings';
import { validateRuntimeRequest } from '../../src/shared/validation/runtime-schemas';
import { resetDbForTest } from '../../src/storage/db';
import {
  getCacheEpochSnapshot,
  reconcileActiveProfileMetaLocked,
} from '../../src/storage/page-state-repo';
import {
  loadPublicSettings,
  loadSettings,
  projectContentSettings,
  resetSettingsStoreForTest,
  resolveRuntimeProviderConfig,
  savePublicSettings,
  saveSettings,
  setDockDomainHidden,
  setFloatingDockTopRatio,
  setShowFloatingDock,
  setTranslationStyle,
} from '../../src/storage/settings-store';

describe('settings-store defaults, Magpie migration, sanitization, and serialized saves', () => {
  beforeEach(async () => {
    await resetSettingsStoreForTest();
  });
  it('defaults to local Magpie gateway at http://127.0.0.1:3425/v1 with codex/gpt-6.2-sol and dock/pricing defaults', async () => {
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
    expect(settings.showFloatingDock).toBe(true);
    expect(settings.hiddenDockDomains).toEqual([]);
    expect(settings.floatingDockTopRatio).toBe(0.72);
    expect(settings.autoRestorePageTranslation).toBe(true);
    expect(settings.customModelPricing).toEqual({});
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

  it('clears legacy API key during Magpie port-8000 -> 3425 migration and never binds keys from invalid/missing legacy URLs', async () => {
    const store: Record<string, unknown> = {
      luminaread_settings_v1: {
        primaryProvider: {
          id: 'local-magpie',
          name: '本地映射模型（Magpie）',
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: 'sk-old-port-8000',
          model: 'sol6.2',
          stripOriginHeader: true,
        },
        fastTranslationProvider: {
          id: 'fast-bad-url',
          name: 'Cleartext Legacy Fast',
          type: 'openai-compatible',
          baseUrl: 'http://api.openai.com/v1',
          apiKey: 'sk-cleartext-fast-secret',
          model: 'gpt-4o-mini',
          stripOriginHeader: false,
        },
      },
    };

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete store[key];
          }),
        },
      },
    });

    const pub = await loadPublicSettings();
    expect(pub.primaryProvider.baseUrl).toBe('http://127.0.0.1:3425/v1');
    expect(pub.primaryProvider.model).toBe('codex/gpt-6.2-sol');
    expect(pub.primaryProvider.hasApiKey).toBe(false);
    expect(pub.primaryProvider.apiKeyHint).toBe('');

    const resolvedPrimary = await resolveRuntimeProviderConfig('primary');
    expect(resolvedPrimary.ok).toBe(true);
    if (resolvedPrimary.ok) {
      expect(resolvedPrimary.provider?.baseUrl).toBe('http://127.0.0.1:3425/v1');
      expect(resolvedPrimary.provider?.apiKey).toBe('');
    }

    // Legacy fast provider with invalid cleartext public HTTP URL also has its key cleared
    expect(pub.fastTranslationProvider?.hasApiKey).toBe(false);
    expect(pub.fastTranslationProvider?.apiKeyHint).toBe('');
    expect(JSON.stringify(store)).not.toContain('sk-old-port-8000');
    expect(JSON.stringify(store)).not.toContain('sk-cleartext-fast-secret');
  });

  it('preserves valid legacy API keys when legacy URL is valid and origin does not change', async () => {
    const store: Record<string, unknown> = {
      luminaread_settings_v1: {
        primaryProvider: {
          id: 'openai',
          name: 'OpenAI',
          type: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-valid-legacy-9999',
          model: 'gpt-4o-mini',
          stripOriginHeader: false,
        },
      },
    };

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete store[key];
          }),
        },
      },
    });

    const pub = await loadPublicSettings();
    expect(pub.primaryProvider.hasApiKey).toBe(true);
    expect(pub.primaryProvider.apiKeyHint).toBe('••••9999');

    const resolvedPrimary = await resolveRuntimeProviderConfig('primary');
    expect(resolvedPrimary.ok).toBe(true);
    if (resolvedPrimary.ok) {
      expect(resolvedPrimary.provider?.apiKey).toBe('sk-valid-legacy-9999');
    }
  });

  it('serializes concurrent saves without race clobbering, clamps top ratio [0.08, 0.9], and strips invalid custom prices', async () => {
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => {
            await new Promise((r) => setTimeout(r, 5));
            return { [key]: store[key] };
          }),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            await new Promise((r) => setTimeout(r, 5));
            Object.assign(store, obj);
          }),
        },
      },
    });

    const [s1, s2, s3, s4] = await Promise.all([
      setDockDomainHidden('Docs.Example.com', true),
      setFloatingDockTopRatio(0.01), // should clamp to 0.08
      setShowFloatingDock(false),
      saveSettings({
        autoRestorePageTranslation: false,
        customModelPricing: {
          'openai-compatible|https://api.openai.com/v1|gpt-4o-mini': {
            inputPerMillionUsd: 0.15,
            outputPerMillionUsd: 0.6,
          },
          badNeg: {
            inputPerMillionUsd: -0.5,
            outputPerMillionUsd: 1,
          },
          badNan: {
            inputPerMillionUsd: Number.NaN,
            outputPerMillionUsd: 1,
          },
        },
      }),
    ]);

    expect(s1.hiddenDockDomains).toEqual(['docs.example.com']);
    expect(s2.floatingDockTopRatio).toBe(0.08);
    expect(s3.showFloatingDock).toBe(false);

    const finalSettings = await loadSettings();
    expect(s4).toEqual(finalSettings);
    expect(finalSettings.hiddenDockDomains).toEqual(['docs.example.com']);
    expect(finalSettings.floatingDockTopRatio).toBe(0.08);
    expect(finalSettings.showFloatingDock).toBe(false);
    expect(finalSettings.autoRestorePageTranslation).toBe(false);
    expect(finalSettings.customModelPricing).toEqual({
      'openai-compatible|https://api.openai.com/v1|gpt-4o-mini': {
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
      },
    });

    // Upper bound clamp and unhide domain
    const clampedHigh = await setFloatingDockTopRatio(0.99);
    expect(clampedHigh.floatingDockTopRatio).toBe(0.9);
    const unhidden = await setDockDomainHidden('docs.example.com', false);
    expect(unhidden.hiddenDockDomains).toEqual([]);

    // Never stores raw apiKey in chrome.storage.local
    expect(JSON.stringify(store)).not.toContain('"apiKey"');

    // Sanitizes corrupted stored values on loadSettings()
    store[PUBLIC_SETTINGS_STORAGE_KEY] = {
      floatingDockTopRatio: Number.NaN,
      hiddenDockDomains: [' Example.com ', 'example.com', 123],
      customModelPricing: {
        valid: { inputPerMillionUsd: 0, outputPerMillionUsd: 0.5 },
        invalidNeg: { inputPerMillionUsd: -1, outputPerMillionUsd: 0.5 },
      },
    };
    const sanitizedLoad = await loadSettings();
    expect(sanitizedLoad.floatingDockTopRatio).toBe(0.72);
    expect(sanitizedLoad.hiddenDockDomains).toEqual(['example.com']);
    expect(sanitizedLoad.customModelPricing).toEqual({
      valid: { inputPerMillionUsd: 0, outputPerMillionUsd: 0.5 },
    });
  });

  it('preserves optional detailed token pricing rates (cachedInput, cacheCreation, reasoning) across runtime validation, saveSettings, and loadPublicSettings (Phase 3 F-009)', async () => {
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
        },
      },
    });

    const detailedPricing = {
      'anthropic|https://api.anthropic.com/v1|claude-sonnet-4': {
        inputPerMillionUsd: 3.0,
        outputPerMillionUsd: 15.0,
        cachedInputPerMillionUsd: 0.3,
        cacheCreationPerMillionUsd: 3.75,
        reasoningPerMillionUsd: 15.0,
      },
      'openai-compatible|https://api.deepseek.com/v1|deepseek-reasoner': {
        inputPerMillionUsd: 0.55,
        outputPerMillionUsd: 2.19,
        cachedInputPerMillionUsd: 0.14,
        reasoningPerMillionUsd: 2.19,
      },
    };

    const validated = validateRuntimeRequest({
      type: 'SAVE_SETTINGS',
      patch: { customModelPricing: detailedPricing },
    });
    expect(validated.ok).toBe(true);
    if (validated.ok && validated.value.type === 'SAVE_SETTINGS') {
      expect(validated.value.patch.customModelPricing).toEqual(detailedPricing);
    }

    // Rejects invalid negative optional detailed rate at validation boundary
    expect(
      validateRuntimeRequest({
        type: 'SAVE_SETTINGS',
        patch: {
          customModelPricing: {
            badDetailed: {
              inputPerMillionUsd: 1,
              outputPerMillionUsd: 2,
              cachedInputPerMillionUsd: -0.01,
            },
          },
        },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PAYLOAD' });

    const saved = await saveSettings({
      customModelPricing: {
        ...detailedPricing,
        invalidReasoning: {
          inputPerMillionUsd: 1,
          outputPerMillionUsd: 2,
          reasoningPerMillionUsd: Number.NaN,
        },
      },
    });
    expect(saved.customModelPricing).toEqual(detailedPricing);

    const loadedPublic = await loadPublicSettings();
    expect(loadedPublic.customModelPricing).toEqual(detailedPricing);

    const loadedFull = await loadSettings();
    expect(loadedFull.customModelPricing).toEqual(detailedPricing);
  });

  it('tracks providerConfigGeneration and preferenceGeneration independently across style, provider, credential, and sanitization paths (F-007)', async () => {
    await resetDbForTest();
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
        },
      },
    });

    const initial = await loadPublicSettings();
    expect(initial.providerConfigGeneration).toBe(0);
    expect(initial.preferenceGeneration).toBe(0);
    expect(initial.profileGeneration).toBe(0);

    const initialContent = projectContentSettings(initial, 'https://example.com');
    expect(initialContent.providerConfigGeneration).toBe(0);
    expect(initialContent.preferenceGeneration).toBe(0);

    // 1. Changing translationStyle increments preferenceGeneration (and profileGeneration) WITHOUT incrementing providerConfigGeneration
    const concisePub = await setTranslationStyle('concise');
    expect(concisePub.translationStyle).toBe('concise');
    expect(concisePub.preferenceGeneration).toBe(1);
    expect(concisePub.providerConfigGeneration).toBe(0);
    expect(concisePub.profileGeneration).toBe(1);

    // No-op style save does NOT increment any generation
    const conciseNoop = await setTranslationStyle('concise');
    expect(conciseNoop.preferenceGeneration).toBe(1);
    expect(conciseNoop.providerConfigGeneration).toBe(0);
    expect(conciseNoop.profileGeneration).toBe(1);

    // Switching style back via savePublicSettings increments preferenceGeneration again, still keeping providerConfigGeneration = 0
    const backToStd = await savePublicSettings({
      translationStyle: 'standard',
      preferenceGeneration: 0, // caller cannot downgrade
      providerConfigGeneration: 99, // caller cannot forge
    });
    expect(backToStd.preferenceGeneration).toBe(2);
    expect(backToStd.providerConfigGeneration).toBe(0);
    expect(backToStd.profileGeneration).toBe(2);

    // 2. Changing primaryProvider config (model / baseUrl / credentialRevision / stripOriginHeader / type)
    //    increments providerConfigGeneration WITHOUT incrementing preferenceGeneration
    const afterPrimaryModel = await savePublicSettings({
      primaryProvider: { model: 'gpt-4o' },
    });
    expect(afterPrimaryModel.providerConfigGeneration).toBe(1);
    expect(afterPrimaryModel.preferenceGeneration).toBe(2);
    expect(afterPrimaryModel.profileGeneration).toBe(3);

    const afterPrimaryKey = await savePublicSettings({
      primaryApiKeyAction: { mode: 'replace', apiKey: 'sk-test-secret-1234' },
    });
    expect(afterPrimaryKey.providerConfigGeneration).toBe(2);
    expect(afterPrimaryKey.preferenceGeneration).toBe(2);

    // 3. Enabling fastTranslationProvider, changing primaryProvider while fast is active, and disabling fast
    //    all increment providerConfigGeneration independently without touching preferenceGeneration
    const afterEnableFast = await savePublicSettings({
      fastTranslationProvider: {
        id: 'fast',
        name: 'Fast',
        type: 'openai-compatible',
        baseUrl: 'https://fast.example.com/v1',
        model: 'fast-model',
        stripOriginHeader: false,
      },
    });
    expect(afterEnableFast.providerConfigGeneration).toBe(3);
    expect(afterEnableFast.preferenceGeneration).toBe(2);
    expect(afterEnableFast.profileGeneration).toBe(4);

    // Changing primaryProvider while fastTranslationProvider is active bumps providerConfigGeneration even though profileGeneration stays 4!
    const afterPrimaryWhileFast = await savePublicSettings({
      primaryProvider: { model: 'gpt-4.1' },
    });
    expect(afterPrimaryWhileFast.providerConfigGeneration).toBe(4);
    expect(afterPrimaryWhileFast.preferenceGeneration).toBe(2);
    expect(afterPrimaryWhileFast.profileGeneration).toBe(4);

    const reconciled = await reconcileActiveProfileMetaLocked();
    expect(reconciled.activeProviderConfigGeneration).toBe(4);
    expect(reconciled.activePreferenceGeneration).toBe(2);
    expect(reconciled.activeProfileGeneration).toBe(4);

    const snap = await getCacheEpochSnapshot('https://example.com/gen-check', 'standard');
    expect(snap.startProviderConfigGeneration).toBe(4);
    expect(snap.startPreferenceGeneration).toBe(2);

    // Full settings + content projection carry both independent generations
    const fullSettings = await loadSettings();
    expect(fullSettings.providerConfigGeneration).toBe(4);
    expect(fullSettings.preferenceGeneration).toBe(2);
    const projectedContent = projectContentSettings(afterPrimaryWhileFast, 'https://example.com');
    expect(projectedContent.providerConfigGeneration).toBe(4);
    expect(projectedContent.preferenceGeneration).toBe(2);

    // Disabling fastTranslationProvider (nullability change) increments providerConfigGeneration
    const afterDisableFast = await savePublicSettings({
      fastTranslationProvider: null,
    });
    expect(afterDisableFast.providerConfigGeneration).toBe(5);
    expect(afterDisableFast.preferenceGeneration).toBe(2);

    // Sanitizes corrupted negative/NaN stored generation values
    store[PUBLIC_SETTINGS_STORAGE_KEY] = {
      ...(store[PUBLIC_SETTINGS_STORAGE_KEY] as Record<string, unknown>),
      providerConfigGeneration: -3,
      preferenceGeneration: Number.NaN,
    };
    const sanitized = await loadPublicSettings();
    expect(sanitized.providerConfigGeneration).toBe(0);
    expect(sanitized.preferenceGeneration).toBe(0);
  });
});
