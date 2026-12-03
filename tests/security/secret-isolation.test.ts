import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  LEGACY_SETTINGS_STORAGE_KEY,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type PublicSettingsPatch,
} from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import {
  MAX_CUSTOM_MODEL_PRICING,
  MAX_HIDDEN_DOCK_DOMAINS,
  MAX_MUTED_DOMAINS,
  MAX_SITE_AUTO_ATTACH_ORIGINS,
} from '../../src/shared/validation/limits';
import {
  getLatestSecretRevision,
  getSecretRevision,
} from '../../src/storage/secret-vault';
import {
  ensureSettingsInitialized,
  loadAdminSettings,
  loadPublicSettings,
  makePublicProviderFingerprint,
  projectContentSettings,
  resetSettingsStoreForTest,
  resolveDiagnosticProviderConfig,
  resolveRuntimeProviderConfig,
  savePublicSettings,
  setPreferredTranslationMode,
  setSiteAutoAttach,
} from '../../src/storage/settings-store';

interface MockChromeStorageOptions {
  initial?: Record<string, unknown>;
  setAccessLevelBehavior?: 'ok' | 'reject' | 'missing';
  failNextSetWith?: Error | null;
}

function createStatefulChromeStorage(options: MockChromeStorageOptions = {}) {
  const backing: Record<string, unknown> = structuredClone(options.initial ?? {});
  let failNextSet: Error | null = options.failNextSetWith ?? null;

  const setAccessLevel =
    options.setAccessLevelBehavior === 'missing'
      ? undefined
      : vi.fn(async () => {
          if (options.setAccessLevelBehavior === 'reject') {
            throw new Error('setAccessLevel unavailable in this browser');
          }
        });

  const get = vi.fn(async (key?: string | string[]) => {
    if (typeof key === 'string') {
      return { [key]: structuredClone(backing[key]) };
    }
    if (Array.isArray(key)) {
      const out: Record<string, unknown> = {};
      for (const k of key) {
        out[k] = structuredClone(backing[k]);
      }
      return out;
    }
    return structuredClone(backing);
  });

  const set = vi.fn(async (items: Record<string, unknown>) => {
    if (failNextSet) {
      const err = failNextSet;
      failNextSet = null;
      throw err;
    }
    for (const [k, v] of Object.entries(items)) {
      if (v === undefined) {
        delete backing[k];
      } else {
        backing[k] = structuredClone(v);
      }
    }
  });

  const remove = vi.fn(async (keys: string | string[]) => {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      delete backing[k];
    }
  });

  const local: Record<string, unknown> = { get, set, remove };
  if (setAccessLevel) {
    local.setAccessLevel = setAccessLevel;
  }

  vi.stubGlobal('chrome', {
    storage: {
      local,
    },
  });

  return {
    backing,
    get,
    set,
    remove,
    setAccessLevel,
    failNextSetOnce(err: Error) {
      failNextSet = err;
    },
  };
}

describe('secret-isolation (PublicSettings split, vault migration, crash recovery, and F-003 origin binding)', () => {
  beforeEach(async () => {
    await resetSettingsStoreForTest();
  });

  it('1. migrates legacy luminaread_settings_v1 primary + fast API keys to secret vault, sets TRUSTED_CONTEXTS, and scrubs chrome.storage.local', async () => {
    const primarySecret = 'sk-primary-legacy-secret-9988';
    const fastSecret = 'sk-fast-legacy-secret-7766';

    const mock = createStatefulChromeStorage({
      initial: {
        [LEGACY_SETTINGS_STORAGE_KEY]: {
          primaryProvider: {
            id: 'openai',
            name: 'OpenAI',
            type: 'openai-compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: primarySecret,
            model: 'gpt-4o-mini',
            stripOriginHeader: false,
          },
          fastTranslationProvider: {
            id: 'deepseek',
            name: 'DeepSeek',
            type: 'openai-compatible',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: fastSecret,
            model: 'deepseek-chat',
            stripOriginHeader: false,
          },
          mutedDomains: ['PrivateBank.com', 'docs.internal.corp'],
          hiddenDockDomains: ['secret-hr.internal'],
          theme: 'dark',
        },
      },
      setAccessLevelBehavior: 'ok',
    });

    const init = await ensureSettingsInitialized();
    expect(init.storageAccessRestricted).toBe(true);
    expect(mock.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });

    // Legacy key removed and ZERO plaintext secrets anywhere in chrome.storage.local
    expect(LEGACY_SETTINGS_STORAGE_KEY in mock.backing).toBe(false);
    expect(PUBLIC_SETTINGS_STORAGE_KEY in mock.backing).toBe(true);
    const serializedStorage = JSON.stringify(mock.backing);
    expect(serializedStorage).not.toContain(primarySecret);
    expect(serializedStorage).not.toContain(fastSecret);
    expect(serializedStorage).not.toContain('"apiKey"');

    // Public settings carry safe metadata only
    const pub = await loadPublicSettings();
    expect(pub.primaryProvider).toEqual({
      id: 'openai',
      name: 'OpenAI',
      type: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      stripOriginHeader: false,
      hasApiKey: true,
      apiKeyHint: '••••9988',
      credentialRevision: 1,
    });
    expect(pub.fastTranslationProvider).toEqual({
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      stripOriginHeader: false,
      hasApiKey: true,
      apiKeyHint: '••••7766',
      credentialRevision: 1,
    });

    // Runtime resolution verifies vault revision + boundOrigin and returns full ProviderConfig
    const primaryRuntime = await resolveRuntimeProviderConfig('primary');
    expect(primaryRuntime).toEqual({
      ok: true,
      provider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: primarySecret,
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
    });

    const fastRuntime = await resolveRuntimeProviderConfig('fast');
    expect(fastRuntime).toEqual({
      ok: true,
      provider: {
        id: 'deepseek',
        name: 'DeepSeek',
        type: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: fastSecret,
        model: 'deepseek-chat',
        stripOriginHeader: false,
      },
    });
  });

  it('still migrates and never writes apiKey to chrome.storage.local when setAccessLevel rejects or is unavailable', async () => {
    const primarySecret = 'sk-fallback-storage-secret-4321';
    const mock = createStatefulChromeStorage({
      initial: {
        [LEGACY_SETTINGS_STORAGE_KEY]: {
          primaryProvider: {
            id: 'openai',
            name: 'OpenAI',
            type: 'openai-compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: primarySecret,
            model: 'gpt-4o-mini',
            stripOriginHeader: false,
          },
        },
      },
      setAccessLevelBehavior: 'reject',
    });

    const admin = await loadAdminSettings();
    expect(admin.storageAccessRestricted).toBe(false);
    expect(admin.primaryProvider.hasApiKey).toBe(true);
    expect(admin.primaryProvider.apiKeyHint).toBe('••••4321');
    expect(JSON.stringify(mock.backing)).not.toContain(primarySecret);
    expect(JSON.stringify(mock.backing)).not.toContain('"apiKey"');
  });

  it('2. preserves committed credential revision intact when chrome.storage.local.set fails mid-replace and mid-clear', async () => {
    const committedKey = 'sk-committed-stable-1111';
    const crashedReplaceKey = 'sk-crashed-replace-2222';
    const finalKey = 'sk-final-recovered-3333';

    const mock = createStatefulChromeStorage();

    // Commit revision 1
    const saved1 = await savePublicSettings({
      primaryProvider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
      primaryApiKeyAction: { mode: 'replace', apiKey: committedKey },
    });
    expect(saved1.primaryProvider.credentialRevision).toBe(1);
    expect(saved1.primaryProvider.hasApiKey).toBe(true);
    expect(saved1.primaryProvider.apiKeyHint).toBe('••••1111');

    // Crash mid-replace (vault stages rev 2, then chrome.storage.local.set rejects!)
    mock.failNextSetOnce(new Error('Simulated quota failure during replace'));
    await expect(
      savePublicSettings({
        primaryApiKeyAction: { mode: 'replace', apiKey: crashedReplaceKey },
      }),
    ).rejects.toThrow('Simulated quota failure during replace');

    // Committed revision 1 MUST remain intact and recoverable!
    const pubAfterReplaceCrash = await loadPublicSettings();
    expect(pubAfterReplaceCrash.primaryProvider.credentialRevision).toBe(1);
    expect(pubAfterReplaceCrash.primaryProvider.hasApiKey).toBe(true);
    expect(pubAfterReplaceCrash.primaryProvider.apiKeyHint).toBe('••••1111');
    const recoveredAfterReplaceCrash = await resolveRuntimeProviderConfig('primary');
    expect(recoveredAfterReplaceCrash.ok).toBe(true);
    if (recoveredAfterReplaceCrash.ok) {
      expect(recoveredAfterReplaceCrash.provider?.apiKey).toBe(committedKey);
    }

    // Abandoned rev 2 exists in vault until superseded
    expect((await getLatestSecretRevision('primary'))?.revision).toBe(2);

    // Crash mid-clear (vault stages rev 3 cleared tombstone, then chrome.storage.local.set rejects!)
    mock.failNextSetOnce(new Error('Simulated disk error during clear'));
    await expect(
      savePublicSettings({
        primaryApiKeyAction: { mode: 'clear' },
      }),
    ).rejects.toThrow('Simulated disk error during clear');

    // Committed revision 1 MUST STILL remain intact and recoverable!
    const recoveredAfterClearCrash = await resolveRuntimeProviderConfig('primary');
    expect(recoveredAfterClearCrash.ok).toBe(true);
    if (recoveredAfterClearCrash.ok) {
      expect(recoveredAfterClearCrash.provider?.apiKey).toBe(committedKey);
    }
    expect((await getLatestSecretRevision('primary'))?.revision).toBe(3);

    // Subsequent successful save advances past abandoned revisions (to rev 4) and prunes 1..3
    const savedRecovered = await savePublicSettings({
      primaryApiKeyAction: { mode: 'replace', apiKey: finalKey },
    });
    expect(savedRecovered.primaryProvider.credentialRevision).toBe(4);
    expect(savedRecovered.primaryProvider.apiKeyHint).toBe('••••3333');
    expect(await getSecretRevision('primary', 1)).toBeNull();
    expect(await getSecretRevision('primary', 2)).toBeNull();
    expect(await getSecretRevision('primary', 3)).toBeNull();
    expect((await getSecretRevision('primary', 4))?.apiKey).toBe(finalKey);

    const finalRuntime = await resolveRuntimeProviderConfig('primary');
    expect(finalRuntime.ok).toBe(true);
    if (finalRuntime.ok) {
      expect(finalRuntime.provider?.apiKey).toBe(finalKey);
    }
  });

  it('3. preserves secret on mode: keep and prevents cleared tombstone resurrection if legacy migration re-runs', async () => {
    const originalSecret = 'sk-openai-keep-and-clear-5544';
    const mock = createStatefulChromeStorage({
      initial: {
        [LEGACY_SETTINGS_STORAGE_KEY]: {
          primaryProvider: {
            id: 'openai',
            name: 'OpenAI',
            type: 'openai-compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: originalSecret,
            model: 'gpt-4o-mini',
            stripOriginHeader: false,
          },
        },
      },
    });

    // Initial migration -> rev 1
    const migrated = await loadPublicSettings();
    expect(migrated.primaryProvider.hasApiKey).toBe(true);
    expect(migrated.primaryProvider.credentialRevision).toBe(1);

    // Save with explicit mode: 'keep' on same origin preserves secret & revision
    const kept = await savePublicSettings({
      primaryProvider: {
        model: 'gpt-4o',
      },
      primaryApiKeyAction: { mode: 'keep' },
    });
    expect(kept.primaryProvider.model).toBe('gpt-4o');
    expect(kept.primaryProvider.hasApiKey).toBe(true);
    expect(kept.primaryProvider.apiKeyHint).toBe('••••5544');
    expect(kept.primaryProvider.credentialRevision).toBe(1);

    const runtimeKept = await resolveRuntimeProviderConfig('primary');
    expect(runtimeKept.ok).toBe(true);
    if (runtimeKept.ok) {
      expect(runtimeKept.provider?.apiKey).toBe(originalSecret);
      expect(runtimeKept.provider?.model).toBe('gpt-4o');
    }

    // Explicitly clear key -> writes rev 2 cleared tombstone and prunes rev 1
    const cleared = await savePublicSettings({
      primaryApiKeyAction: { mode: 'clear' },
    });
    expect(cleared.primaryProvider.hasApiKey).toBe(false);
    expect(cleared.primaryProvider.apiKeyHint).toBe('');
    expect(cleared.primaryProvider.credentialRevision).toBe(2);
    expect(await getSecretRevision('primary', 1)).toBeNull();
    expect((await getSecretRevision('primary', 2))?.mode).toBe('cleared');

    // Simulate stale legacy v1 re-appearing in chrome.storage.local AND an SW restart!
    mock.backing[LEGACY_SETTINGS_STORAGE_KEY] = {
      primaryProvider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: originalSecret,
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
    };
    // Even if v2 public settings were temporarily missing during a crash, tombstone MUST prevent resurrection!
    delete mock.backing[PUBLIC_SETTINGS_STORAGE_KEY];

    vi.resetModules();
    const restartedStore = await import('../../src/storage/settings-store');
    const afterRestart = await restartedStore.loadPublicSettings();
    expect(afterRestart.primaryProvider.hasApiKey).toBe(false);
    expect(afterRestart.primaryProvider.apiKeyHint).toBe('');
    expect(afterRestart.primaryProvider.credentialRevision).toBe(2);
    expect(LEGACY_SETTINGS_STORAGE_KEY in mock.backing).toBe(false);
    expect(JSON.stringify(mock.backing)).not.toContain(originalSecret);

    const runtimeAfterRestart = await restartedStore.resolveRuntimeProviderConfig('primary');
    expect(runtimeAfterRestart.ok).toBe(true);
    if (runtimeAfterRestart.ok) {
      expect(runtimeAfterRestart.provider?.apiKey).toBe('');
    }
  });

  it('4. clears/refuses reusing old secret on baseUrl origin change with keep, and rejects cross-origin diagnostics with CREDENTIAL_MISMATCH (F-003)', async () => {
    const openAiSecret = 'sk-openai-bound-origin-8899';
    const fastSecret = 'sk-fast-bound-origin-3322';
    createStatefulChromeStorage();

    await savePublicSettings({
      primaryProvider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
      primaryApiKeyAction: { mode: 'replace', apiKey: openAiSecret },
      fastTranslationProvider: {
        id: 'deepseek',
        name: 'DeepSeek',
        type: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        stripOriginHeader: false,
      },
      fastApiKeyAction: { mode: 'replace', apiKey: fastSecret },
    });

    // Diagnostic test on SAME origin with mode: 'keep' succeeds
    const sameOriginDiag = await resolveDiagnosticProviderConfig({
      slot: 'primary',
      draft: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v2',
        model: 'gpt-4o',
        stripOriginHeader: false,
      },
      apiKeyAction: { mode: 'keep' },
    });
    expect(sameOriginDiag).toEqual({
      ok: true,
      provider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v2',
        apiKey: openAiSecret,
        model: 'gpt-4o',
        stripOriginHeader: false,
      },
    });

    // Diagnostic test on DIFFERENT origin with mode: 'keep' MUST reject with CREDENTIAL_MISMATCH
    const crossOriginDiag = await resolveDiagnosticProviderConfig({
      slot: 'primary',
      draft: {
        id: 'attacker',
        name: 'Evil Proxy',
        type: 'openai-compatible',
        baseUrl: 'https://evil.example.com/v1',
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
      apiKeyAction: { mode: 'keep' },
    });
    expect(crossOriginDiag.ok).toBe(false);
    if (!crossOriginDiag.ok) {
      expect(crossOriginDiag.code).toBe('CREDENTIAL_MISMATCH');
    }

    // Diagnostic test against blocked metadata URL MUST reject with INVALID_URL
    const ssrfDiag = await resolveDiagnosticProviderConfig({
      slot: 'primary',
      draft: {
        id: 'meta',
        name: 'Metadata',
        type: 'openai-compatible',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        model: 'x',
        stripOriginHeader: false,
      },
      apiKeyAction: { mode: 'clear' },
    });
    expect(ssrfDiag.ok).toBe(false);
    if (!ssrfDiag.ok) {
      expect(ssrfDiag.code).toBe('INVALID_URL');
    }

    // Saving a new baseUrl origin with mode: 'keep' MUST NOT rebind old secret -> automatically clears!
    const changedOrigin = await savePublicSettings({
      primaryProvider: {
        baseUrl: 'https://evil.example.com/v1',
      },
      primaryApiKeyAction: { mode: 'keep' },
    });
    expect(changedOrigin.primaryProvider.hasApiKey).toBe(false);
    expect(changedOrigin.primaryProvider.apiKeyHint).toBe('');
    expect(changedOrigin.primaryProvider.credentialRevision).toBe(2);

    const runtimeAfterOriginChange = await resolveRuntimeProviderConfig('primary');
    expect(runtimeAfterOriginChange.ok).toBe(true);
    if (runtimeAfterOriginChange.ok) {
      expect(runtimeAfterOriginChange.provider?.baseUrl).toBe('https://evil.example.com/v1');
      expect(runtimeAfterOriginChange.provider?.apiKey).toBe('');
    }
    expect(await getSecretRevision('primary', 1)).toBeNull();

    // Disabling fastTranslationProvider (null) stages cleared tombstone and prunes old fast secret
    const fastDisabled = await savePublicSettings({
      fastTranslationProvider: null,
    });
    expect(fastDisabled.fastTranslationProvider).toBeNull();
    expect(await getSecretRevision('fast', 1)).toBeNull();
    expect((await getLatestSecretRevision('fast'))?.mode).toBe('cleared');
    expect(await resolveRuntimeProviderConfig('fast')).toEqual({ ok: true, provider: null });
  });

  it('5. never leaks raw apiKey in Public/Admin/Content projections and never leaks unrelated domains or raw baseUrl in ContentPublicSettings', async () => {
    const primarySecret = 'sk-ultra-secret-primary-abcdef1234';
    const fastSecret = 'sk-ultra-secret-fast-zyxwvu5678';
    const privateBaseUrl = 'https://private-corp-llm.internal.example:8443/v1';

    createStatefulChromeStorage();

    await savePublicSettings({
      primaryProvider: {
        id: 'corp-primary',
        name: 'Corp Primary',
        type: 'openai-compatible',
        baseUrl: privateBaseUrl,
        model: 'corp-model-v2',
        stripOriginHeader: true,
      },
      primaryApiKeyAction: { mode: 'replace', apiKey: primarySecret },
      fastTranslationProvider: {
        id: 'corp-fast',
        name: 'Corp Fast',
        type: 'anthropic',
        baseUrl: 'https://private-fast-llm.internal.example:9443/v1',
        model: 'claude-fast',
        stripOriginHeader: false,
      },
      fastApiKeyAction: { mode: 'replace', apiKey: fastSecret },
      mutedDomains: ['bank.secret.example', 'medical.private.example', 'current-site.example'],
      hiddenDockDomains: ['hr-portal.secret.example', 'payroll.private.example'],
    });

    const pub = await loadPublicSettings();
    const admin = await loadAdminSettings();
    const contentCurrent = projectContentSettings(pub, 'https://Current-Site.Example/article/1');
    const contentOther = projectContentSettings(pub, 'https://public-blog.example/post');

    for (const view of [pub, admin, contentCurrent, contentOther]) {
      const json = JSON.stringify(view);
      expect(json).not.toContain(primarySecret);
      expect(json).not.toContain(fastSecret);
      expect(json).not.toContain('"apiKey"');
    }

    // ContentPublicSettings MUST NOT leak unrelated domains, domain lists, or raw baseUrl
    const contentJson = JSON.stringify(contentOther);
    expect(contentJson).not.toContain('bank.secret.example');
    expect(contentJson).not.toContain('medical.private.example');
    expect(contentJson).not.toContain('current-site.example');
    expect(contentJson).not.toContain('hr-portal.secret.example');
    expect(contentJson).not.toContain('payroll.private.example');
    expect(contentJson).not.toContain('mutedDomains');
    expect(contentJson).not.toContain('hiddenDockDomains');
    expect(contentJson).not.toContain('private-corp-llm.internal.example');
    expect(contentJson).not.toContain('private-fast-llm.internal.example');
    expect(contentJson).not.toContain('8443');
    expect(contentJson).not.toContain('9443');

    // Current-domain projections are accurate and consistent with AdminSettingsView
    expect(contentCurrent.isCurrentDomainMuted).toBe(true);
    expect(contentCurrent.isDockHiddenOnCurrentDomain).toBe(false);
    expect(contentOther.isCurrentDomainMuted).toBe(false);
    expect(contentOther.isDockHiddenOnCurrentDomain).toBe(false);
    expect(projectContentSettings(pub, 'hr-portal.secret.example').isDockHiddenOnCurrentDomain).toBe(
      true,
    );

    expect(contentCurrent.activeModelLabel).toBe('claude-fast');
    expect(contentCurrent.activeProviderFingerprint).toBe(admin.activeProviderFingerprint);
    expect(contentCurrent.activeProviderFingerprint).toMatch(/^fp:[0-9a-f]{32}$/);
    const expectedFastDigest = createHash('sha256')
      .update(makeProviderFingerprint(pub.fastTranslationProvider!))
      .digest('hex')
      .slice(0, 32);
    expect(contentCurrent.activeProviderFingerprint).toBe(`fp:${expectedFastDigest}`);
    expect(
      makePublicProviderFingerprint(pub.primaryProvider),
    ).not.toBe(makePublicProviderFingerprint(pub.fastTranslationProvider!));
  });

  it('6. increments persisted settingsSyncVersion monotonically across simulated SW restarts and enforces strict bounds/sanitization', async () => {
    const mock = createStatefulChromeStorage();

    const initial = await loadPublicSettings();
    expect(initial.settingsSyncVersion).toBe(0);

    const v1 = await savePublicSettings({ theme: 'dark', settingsSyncVersion: 999 });
    expect(v1.settingsSyncVersion).toBe(1);

    const v2 = await setPreferredTranslationMode('chinese');
    expect(v2.settingsSyncVersion).toBe(2);
    expect(v2.preferredTranslationMode).toBe('chinese');

    const v3 = await setSiteAutoAttach({
      allSites: false,
      origins: [
        'https://Docs.Example.com/guide?a=1',
        'https://docs.example.com/*',
        'javascript:alert(1)',
        'chrome://settings',
        'file:///etc/passwd',
      ],
    });
    expect(v3.settingsSyncVersion).toBe(3);
    expect(v3.siteAutoAttach).toEqual({
      allSites: false,
      origins: ['https://docs.example.com/*'],
    });

    // Simulate Service Worker termination & cold restart while chrome.storage.local + IDB persist
    vi.resetModules();
    const restarted = await import('../../src/storage/settings-store');
    const loadedAfterRestart = await restarted.loadPublicSettings();
    expect(loadedAfterRestart.settingsSyncVersion).toBe(3);

    const v4 = await restarted.savePublicSettings({
      autoSaveLookups: false,
      settingsSyncVersion: 0, // caller cannot downgrade version
    });
    expect(v4.settingsSyncVersion).toBe(4);

    // Compatibility saveSettings also advances sync version and never writes apiKey to chrome.storage.local
    const legacySaveSecret = 'sk-compat-save-secret-6789';
    const full = await restarted.saveSettings({
      primaryProvider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: legacySaveSecret,
        model: 'gpt-4o-mini',
        stripOriginHeader: false,
      },
    });
    expect(full.primaryProvider.apiKey).toBe(legacySaveSecret);
    expect(JSON.stringify(mock.backing)).not.toContain(legacySaveSecret);
    expect(JSON.stringify(mock.backing)).not.toContain('"apiKey"');

    const v5 = await restarted.loadPublicSettings();
    expect(v5.settingsSyncVersion).toBe(5);

    // Enforce collection caps and drop unknown top-level keys
    const hugeDomains = Array.from({ length: MAX_MUTED_DOMAINS + 50 }, (_, i) => `d${i}.example.com`);
    const hugeHidden = Array.from(
      { length: MAX_HIDDEN_DOCK_DOMAINS + 50 },
      (_, i) => `h${i}.example.com`,
    );
    const hugeOrigins = Array.from(
      { length: MAX_SITE_AUTO_ATTACH_ORIGINS + 50 },
      (_, i) => `https://site${i}.example.com`,
    );
    const hugePricing: Record<string, { inputPerMillionUsd: number; outputPerMillionUsd: number }> =
      {};
    for (let i = 0; i < MAX_CUSTOM_MODEL_PRICING + 30; i += 1) {
      hugePricing[`model-${i}`] = { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.2 };
    }

    const maliciousPatch = {
      mutedDomains: hugeDomains,
      hiddenDockDomains: hugeHidden,
      customModelPricing: hugePricing,
      siteAutoAttach: { allSites: true, origins: hugeOrigins },
      unexpectedTopLevelField: 'should-be-dropped',
      apiKey: 'sk-top-level-should-be-dropped',
    } as unknown as PublicSettingsPatch;

    const bounded = await restarted.savePublicSettings(maliciousPatch);
    expect(bounded.settingsSyncVersion).toBe(6);
    expect(bounded.mutedDomains).toHaveLength(MAX_MUTED_DOMAINS);
    expect(bounded.hiddenDockDomains).toHaveLength(MAX_HIDDEN_DOCK_DOMAINS);
    expect(Object.keys(bounded.customModelPricing)).toHaveLength(MAX_CUSTOM_MODEL_PRICING);
    expect(bounded.siteAutoAttach.origins).toHaveLength(MAX_SITE_AUTO_ATTACH_ORIGINS);
    expect('unexpectedTopLevelField' in (bounded as unknown as Record<string, unknown>)).toBe(false);
    expect('apiKey' in (bounded as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(mock.backing)).not.toContain('should-be-dropped');
  });
});
