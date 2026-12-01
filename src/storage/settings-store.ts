import { DEFAULT_SETTINGS, type Settings } from '../shared/types/settings';

const SETTINGS_KEY = 'luminaread_settings_v1';

function mergeSettings(raw: Partial<Settings> | undefined): Settings {
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  const primaryProvider = {
    ...DEFAULT_SETTINGS.primaryProvider,
    ...(raw.primaryProvider ?? {}),
  };
  // Migrate initial placeholder local-magpie (8000 / sol6.2) to actual local Magpie (3425 / codex/gpt-6.2-sol)
  if (
    primaryProvider.id === 'local-magpie' &&
    primaryProvider.baseUrl === 'http://127.0.0.1:8000/v1' &&
    primaryProvider.model === 'sol6.2'
  ) {
    primaryProvider.baseUrl = DEFAULT_SETTINGS.primaryProvider.baseUrl;
    primaryProvider.model = DEFAULT_SETTINGS.primaryProvider.model;
    primaryProvider.name = DEFAULT_SETTINGS.primaryProvider.name;
  }

  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    primaryProvider,
    fastTranslationProvider:
      raw.fastTranslationProvider === undefined
        ? DEFAULT_SETTINGS.fastTranslationProvider
        : raw.fastTranslationProvider,
    mutedDomains: Array.isArray(raw.mutedDomains)
      ? raw.mutedDomains
      : DEFAULT_SETTINGS.mutedDomains,
  };
}

export async function loadSettings(): Promise<Settings> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return mergeSettings(result[SETTINGS_KEY] as Partial<Settings> | undefined);
  }
  return structuredClone(DEFAULT_SETTINGS);
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings();
  const next = mergeSettings({
    ...current,
    ...patch,
    primaryProvider: patch.primaryProvider
      ? { ...current.primaryProvider, ...patch.primaryProvider }
      : current.primaryProvider,
  });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  }
  return next;
}
