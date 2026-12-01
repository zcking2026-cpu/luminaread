import { DEFAULT_SETTINGS, type Settings } from '../shared/types/settings';
import { isValidModelPrice, type ModelPrice } from '../shared/utils/pricing';

const SETTINGS_KEY = 'luminaread_settings_v1';
const MIN_DOCK_TOP_RATIO = 0.08;
const MAX_DOCK_TOP_RATIO = 0.9;

let writeQueue: Promise<unknown> = Promise.resolve();

function clampDockTopRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SETTINGS.floatingDockTopRatio;
  }
  return Math.min(MAX_DOCK_TOP_RATIO, Math.max(MIN_DOCK_TOP_RATIO, value));
}

function sanitizeCustomModelPricing(raw: unknown): Record<string, ModelPrice> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, ModelPrice> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (isValidModelPrice(val)) {
      clean[trimmedKey] = {
        inputPerMillionUsd: val.inputPerMillionUsd,
        outputPerMillionUsd: val.outputPerMillionUsd,
      };
    }
  }
  return clean;
}

function sanitizeHiddenDockDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_SETTINGS.hiddenDockDomains];
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized) seen.add(normalized);
    }
  }
  return Array.from(seen);
}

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
      : [...DEFAULT_SETTINGS.mutedDomains],
    showFloatingDock:
      typeof raw.showFloatingDock === 'boolean'
        ? raw.showFloatingDock
        : DEFAULT_SETTINGS.showFloatingDock,
    hiddenDockDomains: sanitizeHiddenDockDomains(raw.hiddenDockDomains),
    floatingDockTopRatio: clampDockTopRatio(raw.floatingDockTopRatio),
    autoRestorePageTranslation:
      typeof raw.autoRestorePageTranslation === 'boolean'
        ? raw.autoRestorePageTranslation
        : DEFAULT_SETTINGS.autoRestorePageTranslation,
    customModelPricing: sanitizeCustomModelPricing(raw.customModelPricing),
  };
}

export async function loadSettings(): Promise<Settings> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return mergeSettings(result[SETTINGS_KEY] as Partial<Settings> | undefined);
  }
  return structuredClone(DEFAULT_SETTINGS);
}

function enqueueSettingsWrite(task: () => Promise<Settings>): Promise<Settings> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

async function applySettingsPatch(
  buildPatch: (current: Settings) => Partial<Settings>,
): Promise<Settings> {
  const current = await loadSettings();
  const patch = buildPatch(current);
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

export function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  return enqueueSettingsWrite(() => applySettingsPatch(() => patch));
}

export function setDockDomainHidden(domain: string, hidden: boolean): Promise<Settings> {
  return enqueueSettingsWrite(() =>
    applySettingsPatch((current) => {
      const normalized = domain.trim().toLowerCase();
      if (!normalized) return {};
      const nextSet = new Set(current.hiddenDockDomains);
      if (hidden) {
        nextSet.add(normalized);
      } else {
        nextSet.delete(normalized);
      }
      return { hiddenDockDomains: Array.from(nextSet) };
    }),
  );
}

export function setFloatingDockTopRatio(ratio: number): Promise<Settings> {
  return enqueueSettingsWrite(() =>
    applySettingsPatch(() => ({
      floatingDockTopRatio: clampDockTopRatio(ratio),
    })),
  );
}

export function setShowFloatingDock(show: boolean): Promise<Settings> {
  return enqueueSettingsWrite(() =>
    applySettingsPatch(() => ({
      showFloatingDock: Boolean(show),
    })),
  );
}
