import type { PermissionStateSnapshot } from '../../../shared/types/messages';
import {
  DEFAULT_COST_BUDGET_CONFIG,
  DEFAULT_PUBLIC_SETTINGS,
  MAX_BUDGET_WARN_RATIO,
  MIN_BUDGET_WARN_RATIO,
  type AdminSettingsView,
  type ApiKeyAction,
  type CostBudgetConfig,
  type PublicProviderConfig,
  type PublicProviderPatch,
  type PublicSettings,
  type SiteAutoAttachSettings,
  type UnpricedBudgetPolicy,
} from '../../../shared/types/settings';
import type { BudgetStatusSnapshot } from '../../../shared/types/usage';
import {
  MAX_BUDGET_LIMIT_TOKENS,
  MAX_BUDGET_LIMIT_USD,
} from '../../../shared/validation/limits';
import { validateLlmBaseUrl } from '../../../shared/validation/url-security';

export type LiveSyncedField =
  | 'hiddenDockDomains'
  | 'showFloatingDock'
  | 'translationStyle'
  | 'highlightKeyPoints'
  | 'profileGeneration'
  | 'floatingDockTopRatio'
  | 'preferredTranslationMode'
  | 'siteAutoAttach';

export type DirtyField = 'showFloatingDock' | 'translationStyle' | 'highlightKeyPoints';

export type DirtyFieldValues = {
  [K in DirtyField]: PublicSettings[K];
};

export const DIRTY_FIELDS: readonly DirtyField[] = [
  'showFloatingDock',
  'translationStyle',
  'highlightKeyPoints',
];

export interface ExternalFieldRecord<T> {
  value: T;
  version: number;
}

export type LatestExternalFields = {
  [K in LiveSyncedField]?: ExternalFieldRecord<PublicSettings[K]>;
};

export interface EditRevs {
  showFloatingDock: number;
  translationStyle: number;
  highlightKeyPoints: number;
}

export interface PendingSaveEcho {
  id: number;
  startStorageVersion: number;
  startEditRevs: EditRevs;
  patchSent: Partial<Pick<PublicSettings, DirtyField>>;
  consumedEchoFields: Partial<Record<DirtyField, boolean>>;
  completed: boolean;
}

export interface SettingsNotice {
  kind: 'calm' | 'warn';
  text: string;
}

export type ProviderSlot = 'primary' | 'fast';

export interface CommandShortcutInfo {
  name: string;
  shortcut: string;
  description: string;
}

export const DEFAULT_ADMIN_SETTINGS: AdminSettingsView = {
  ...DEFAULT_PUBLIC_SETTINGS,
  budgetConfig: { ...DEFAULT_COST_BUDGET_CONFIG },
  activeProviderFingerprint: '',
  activeModelLabel: DEFAULT_PUBLIC_SETTINGS.primaryProvider.model || '未配置模型',
  storageAccessRestricted: true,
};

export const DEFAULT_FAST_DRAFT: PublicProviderConfig = {
  ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
  id: 'fast-model',
  name: '整页翻译快模型',
  hasApiKey: false,
  apiKeyHint: '',
  credentialRevision: 0,
};

export function areStringArraysEqual(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function areSiteAutoAttachEqual(
  a: Partial<SiteAutoAttachSettings> | undefined,
  b: SiteAutoAttachSettings,
): boolean {
  if (!a || typeof a !== 'object') return false;
  return a.allSites === b.allSites && areStringArraysEqual(a.origins, b.origins);
}

export function extractOriginSafe(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

export function computeApiKeyAction(input: string, clearRequested: boolean): ApiKeyAction {
  const trimmed = input.trim();
  if (trimmed.length > 0) {
    return { mode: 'replace', apiKey: trimmed };
  }
  if (clearRequested) {
    return { mode: 'clear' };
  }
  return { mode: 'keep' };
}

export function toPublicProviderPatch(
  provider: Pick<
    PublicProviderConfig,
    'id' | 'name' | 'type' | 'baseUrl' | 'model' | 'stripOriginHeader'
  >,
): Omit<PublicProviderPatch, 'apiKey'> {
  return {
    id: provider.id,
    name: provider.name,
    type: provider.type,
    baseUrl: provider.baseUrl,
    model: provider.model,
    stripOriginHeader: provider.stripOriginHeader,
  };
}

export function isPermissionStateSnapshot(value: unknown): value is PermissionStateSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'allSitesEnabled' in value &&
    'primaryProviderGranted' in value
  );
}

function isUnpricedBudgetPolicy(value: unknown): value is UnpricedBudgetPolicy {
  return value === 'allow_with_token_limit' || value === 'block_when_usd_cap_set';
}

function normalizeNullableLimit(
  value: unknown,
  fallback: number | null,
  max: number,
  integer: boolean,
): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    return fallback;
  }
  if (integer && !Number.isInteger(value)) {
    return fallback;
  }
  return value;
}

export function normalizeBudgetConfig(
  raw?: Partial<CostBudgetConfig> | null,
): CostBudgetConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_COST_BUDGET_CONFIG };
  }
  const warnRatio =
    typeof raw.warnRatio === 'number' && Number.isFinite(raw.warnRatio)
      ? Math.min(MAX_BUDGET_WARN_RATIO, Math.max(MIN_BUDGET_WARN_RATIO, raw.warnRatio))
      : DEFAULT_COST_BUDGET_CONFIG.warnRatio;
  return {
    enabled:
      typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_COST_BUDGET_CONFIG.enabled,
    dailyLimitUsd: normalizeNullableLimit(
      raw.dailyLimitUsd,
      DEFAULT_COST_BUDGET_CONFIG.dailyLimitUsd,
      MAX_BUDGET_LIMIT_USD,
      false,
    ),
    perPageLimitUsd: normalizeNullableLimit(
      raw.perPageLimitUsd,
      DEFAULT_COST_BUDGET_CONFIG.perPageLimitUsd,
      MAX_BUDGET_LIMIT_USD,
      false,
    ),
    dailyLimitTokens: normalizeNullableLimit(
      raw.dailyLimitTokens,
      DEFAULT_COST_BUDGET_CONFIG.dailyLimitTokens,
      MAX_BUDGET_LIMIT_TOKENS,
      true,
    ),
    perPageLimitTokens: normalizeNullableLimit(
      raw.perPageLimitTokens,
      DEFAULT_COST_BUDGET_CONFIG.perPageLimitTokens,
      MAX_BUDGET_LIMIT_TOKENS,
      true,
    ),
    warnRatio,
    hardBlockOnExceed:
      typeof raw.hardBlockOnExceed === 'boolean'
        ? raw.hardBlockOnExceed
        : DEFAULT_COST_BUDGET_CONFIG.hardBlockOnExceed,
    unpricedPolicy: isUnpricedBudgetPolicy(raw.unpricedPolicy)
      ? raw.unpricedPolicy
      : DEFAULT_COST_BUDGET_CONFIG.unpricedPolicy,
  };
}

export function isBudgetStatusSnapshot(value: unknown): value is BudgetStatusSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<BudgetStatusSnapshot>;
  return (
    typeof candidate.config === 'object' &&
    candidate.config !== null &&
    typeof candidate.dayKey === 'string' &&
    typeof candidate.resetEpoch === 'number' &&
    typeof candidate.dailySpentUsd === 'number' &&
    typeof candidate.dailySpentTokens === 'number' &&
    typeof candidate.dailyReservedUsd === 'number' &&
    typeof candidate.dailyReservedTokens === 'number' &&
    typeof candidate.activeReservationCount === 'number' &&
    Array.isArray(candidate.warningReasons) &&
    Array.isArray(candidate.exceededReasons)
  );
}

export async function ensureProviderOriginsPermission(
  entries: ReadonlyArray<{ baseUrl: string; label: string }>,
): Promise<{ ok: true; originPatterns: string[] } | { ok: false; error: string }> {
  const uniqueOrigins: Array<{ originPattern: string; label: string }> = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const urlCheck = validateLlmBaseUrl(entry.baseUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: `${entry.label}：${urlCheck.error}` };
    }
    if (!seen.has(urlCheck.originPattern)) {
      seen.add(urlCheck.originPattern);
      uniqueOrigins.push({ originPattern: urlCheck.originPattern, label: entry.label });
    }
  }

  if (typeof chrome !== 'undefined' && chrome.permissions) {
    const missingOrigins: string[] = [];
    for (const item of uniqueOrigins) {
      let alreadyGranted = false;
      if (typeof chrome.permissions.contains === 'function') {
        try {
          alreadyGranted = await chrome.permissions.contains({ origins: [item.originPattern] });
        } catch {
          alreadyGranted = false;
        }
      }
      if (!alreadyGranted) {
        missingOrigins.push(item.originPattern);
      }
    }

    if (missingOrigins.length > 0 && typeof chrome.permissions.request === 'function') {
      try {
        const granted = await chrome.permissions.request({ origins: missingOrigins });
        if (!granted) {
          return {
            ok: false,
            error: `需要授权访问 ${missingOrigins.join('、')} 后才能连接该模型接口。`,
          };
        }
      } catch {
        return {
          ok: false,
          error: `申请访问 ${missingOrigins.join('、')} 权限失败，请重试。`,
        };
      }
    }
  }

  return { ok: true, originPatterns: uniqueOrigins.map((o) => o.originPattern) };
}

export async function ensureProviderOriginPermission(
  baseUrl: string,
  label: string,
): Promise<{ ok: true; originPattern: string } | { ok: false; error: string }> {
  const res = await ensureProviderOriginsPermission([{ baseUrl, label }]);
  if (!res.ok) return res;
  return { ok: true, originPattern: res.originPatterns[0] };
}

export interface ResolveLiveSyncedOverridesContext {
  latestExternalFields: LatestExternalFields;
  dirtyFlags: Record<DirtyField, boolean>;
  editRevs: EditRevs;
  latestLocalDirtyValues: DirtyFieldValues;
  maxProfileGeneration: number;
}

export function resolveLiveSyncedOverrides(
  incoming: PublicSettings,
  startStorageVersion: number,
  startEditRevs: EditRevs,
  context: ResolveLiveSyncedOverridesContext,
): {
  overrides: Pick<PublicSettings, LiveSyncedField>;
  keepDirty: Record<DirtyField, boolean>;
} {
  const ext = context.latestExternalFields;

  const resolveDirtyField = <K extends DirtyField>(
    field: K,
    dirty: boolean,
    currentEditRev: number,
    localValue: PublicSettings[K],
  ): { value: PublicSettings[K]; keepDirty: boolean } => {
    if (dirty && currentEditRev > startEditRevs[field]) {
      return {
        value: localValue,
        keepDirty: true,
      };
    }
    const extRecord = ext[field];
    if (extRecord && extRecord.version > startStorageVersion) {
      return {
        value: extRecord.value,
        keepDirty: false,
      };
    }
    return {
      value: incoming[field],
      keepDirty: false,
    };
  };

  const showFloatingDockRes = resolveDirtyField(
    'showFloatingDock',
    context.dirtyFlags.showFloatingDock,
    context.editRevs.showFloatingDock,
    context.latestLocalDirtyValues.showFloatingDock,
  );
  const translationStyleRes = resolveDirtyField(
    'translationStyle',
    context.dirtyFlags.translationStyle,
    context.editRevs.translationStyle,
    context.latestLocalDirtyValues.translationStyle,
  );
  const highlightKeyPointsRes = resolveDirtyField(
    'highlightKeyPoints',
    context.dirtyFlags.highlightKeyPoints,
    context.editRevs.highlightKeyPoints,
    context.latestLocalDirtyValues.highlightKeyPoints,
  );

  const hiddenDockDomains =
    ext.hiddenDockDomains && ext.hiddenDockDomains.version > startStorageVersion
      ? ext.hiddenDockDomains.value
      : incoming.hiddenDockDomains;

  const floatingDockTopRatio =
    ext.floatingDockTopRatio && ext.floatingDockTopRatio.version > startStorageVersion
      ? ext.floatingDockTopRatio.value
      : incoming.floatingDockTopRatio;

  const preferredTranslationMode =
    ext.preferredTranslationMode && ext.preferredTranslationMode.version > startStorageVersion
      ? ext.preferredTranslationMode.value
      : incoming.preferredTranslationMode;

  const siteAutoAttach =
    ext.siteAutoAttach && ext.siteAutoAttach.version > startStorageVersion
      ? ext.siteAutoAttach.value
      : incoming.siteAutoAttach ?? DEFAULT_PUBLIC_SETTINGS.siteAutoAttach;

  const profileGeneration = Math.max(
    context.maxProfileGeneration,
    incoming.profileGeneration,
    ext.profileGeneration?.value ?? 0,
  );

  return {
    overrides: {
      hiddenDockDomains,
      showFloatingDock: showFloatingDockRes.value,
      translationStyle: translationStyleRes.value,
      highlightKeyPoints: highlightKeyPointsRes.value,
      profileGeneration,
      floatingDockTopRatio,
      preferredTranslationMode,
      siteAutoAttach,
    },
    keepDirty: {
      showFloatingDock: showFloatingDockRes.keepDirty,
      translationStyle: translationStyleRes.keepDirty,
      highlightKeyPoints: highlightKeyPointsRes.keepDirty,
    },
  };
}
