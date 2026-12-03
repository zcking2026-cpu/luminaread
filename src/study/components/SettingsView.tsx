import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { ModelInfo } from '../../shared/types/llm';
import type { PermissionStateSnapshot } from '../../shared/types/messages';
import {
  DEFAULT_PUBLIC_SETTINGS,
  PROVIDER_PRESETS,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type AdminSettingsView,
  type ApiKeyAction,
  type ProviderType,
  type PublicProviderConfig,
  type PublicProviderPatch,
  type PublicSettings,
  type PublicSettingsPatch,
  type SiteAutoAttachSettings,
} from '../../shared/types/settings';
import {
  createEmptyPageUsageSummary,
  type GlobalUsageSummary,
} from '../../shared/types/usage';
import {
  formatPricingCostLabel,
  formatTokenCount,
  resolveModelPrice,
  type ModelPrice,
} from '../../shared/utils/pricing';
import { makeProviderFingerprint } from '../../shared/utils/url';
import { validateLlmBaseUrl } from '../../shared/validation/url-security';

export interface SettingsViewProps {
  onSettingsChanged?: (settings: AdminSettingsView | PublicSettings) => void;
}

interface PriceDraft {
  input: string;
  output: string;
}

type LiveSyncedField =
  | 'hiddenDockDomains'
  | 'showFloatingDock'
  | 'translationStyle'
  | 'highlightKeyPoints'
  | 'profileGeneration'
  | 'floatingDockTopRatio'
  | 'preferredTranslationMode'
  | 'siteAutoAttach';

type DirtyField = 'showFloatingDock' | 'translationStyle' | 'highlightKeyPoints';

type DirtyFieldValues = {
  [K in DirtyField]: PublicSettings[K];
};

const DIRTY_FIELDS: readonly DirtyField[] = [
  'showFloatingDock',
  'translationStyle',
  'highlightKeyPoints',
];

interface ExternalFieldRecord<T> {
  value: T;
  version: number;
}

type LatestExternalFields = {
  [K in LiveSyncedField]?: ExternalFieldRecord<PublicSettings[K]>;
};

interface EditRevs {
  showFloatingDock: number;
  translationStyle: number;
  highlightKeyPoints: number;
}

interface PendingSaveEcho {
  id: number;
  startStorageVersion: number;
  startEditRevs: EditRevs;
  patchSent: Partial<Pick<PublicSettings, DirtyField>>;
  consumedEchoFields: Partial<Record<DirtyField, boolean>>;
  completed: boolean;
}

const DEFAULT_ADMIN_SETTINGS: AdminSettingsView = {
  ...DEFAULT_PUBLIC_SETTINGS,
  activeProviderFingerprint: '',
  activeModelLabel: DEFAULT_PUBLIC_SETTINGS.primaryProvider.model || '未配置模型',
  storageAccessRestricted: true,
};

function areStringArraysEqual(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areSiteAutoAttachEqual(
  a: Partial<SiteAutoAttachSettings> | undefined,
  b: SiteAutoAttachSettings,
): boolean {
  if (!a || typeof a !== 'object') return false;
  return a.allSites === b.allSites && areStringArraysEqual(a.origins, b.origins);
}

function extractOriginSafe(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function computeApiKeyAction(input: string, clearRequested: boolean): ApiKeyAction {
  const trimmed = input.trim();
  if (trimmed.length > 0) {
    return { mode: 'replace', apiKey: trimmed };
  }
  if (clearRequested) {
    return { mode: 'clear' };
  }
  return { mode: 'keep' };
}

function toPublicProviderPatch(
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

function isPermissionStateSnapshot(value: unknown): value is PermissionStateSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'allSitesEnabled' in value &&
    'primaryProviderGranted' in value
  );
}

async function ensureProviderOriginsPermission(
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

async function ensureProviderOriginPermission(
  baseUrl: string,
  label: string,
): Promise<{ ok: true; originPattern: string } | { ok: false; error: string }> {
  const res = await ensureProviderOriginsPermission([{ baseUrl, label }]);
  if (!res.ok) return res;
  return { ok: true, originPattern: res.originPatterns[0] };
}

const DEFAULT_FAST_DRAFT: PublicProviderConfig = {
  ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
  id: 'fast-model',
  name: '整页翻译快模型',
  hasApiKey: false,
  apiKeyHint: '',
  credentialRevision: 0,
};

function buildPriceDraft(
  provider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>,
  customPricing: Record<string, ModelPrice>,
): PriceDraft {
  const fp = makeProviderFingerprint(provider);
  const override = customPricing[fp];
  if (override) {
    return {
      input: String(override.inputPerMillionUsd),
      output: String(override.outputPerMillionUsd),
    };
  }
  return { input: '', output: '' };
}

function parsePriceDraft(
  draft: PriceDraft,
  label: string,
): { ok: true; price: ModelPrice | null } | { ok: false; error: string } {
  const inRaw = draft.input.trim();
  const outRaw = draft.output.trim();
  if (!inRaw && !outRaw) {
    return { ok: true, price: null };
  }
  if (!inRaw || !outRaw) {
    return {
      ok: false,
      error: `${label}：请同时填写输入与输出单价，或同时留空以恢复默认单价。`,
    };
  }
  const inNum = Number(inRaw);
  const outNum = Number(outRaw);
  if (!Number.isFinite(inNum) || inNum < 0 || !Number.isFinite(outNum) || outNum < 0) {
    return {
      ok: false,
      error: `${label}：单价必须为非负有效数字（USD / 1M tok）。`,
    };
  }
  return {
    ok: true,
    price: { inputPerMillionUsd: inNum, outputPerMillionUsd: outNum },
  };
}

interface ProviderPricingEditorProps {
  title: string;
  provider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>;
  customPricing: Record<string, ModelPrice>;
  draft: PriceDraft;
  onChange: (next: PriceDraft) => void;
}

function ProviderPricingEditor({
  title,
  provider,
  customPricing,
  draft,
  onChange,
}: ProviderPricingEditorProps) {
  const baseline = resolveModelPrice(provider);
  const resolved = resolveModelPrice(provider, customPricing);

  const inputPlaceholder =
    baseline.pricingStatus === 'unpriced'
      ? '未预设，留空不计费'
      : `默认 ${baseline.inputPerMillionUsd}`;
  const outputPlaceholder =
    baseline.pricingStatus === 'unpriced'
      ? '未预设，留空不计费'
      : `默认 ${baseline.outputPerMillionUsd}`;

  let resolvedHint: string;
  if (resolved.pricingStatus === 'local-free') {
    resolvedHint = '当前计费：本地免费（默认 $0 / 1M tok，留空即可）';
  } else if (resolved.pricingStatus === 'priced') {
    resolvedHint = `当前计费：输入 $${resolved.inputPerMillionUsd} / 输出 $${resolved.outputPerMillionUsd}（USD / 1M tok）`;
  } else {
    resolvedHint = '当前计费：未配置内置单价（统计将标记为「未配置单价」）';
  }

  return (
    <div className="study-pricing-box">
      <div className="study-row study-row--between">
        <span className="study-label">{title}</span>
        <span className="study-muted">{resolvedHint}</span>
      </div>
      <div className="study-grid">
        <label className="study-field">
          <span className="study-label">输入单价 (USD / 1M tok)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            value={draft.input}
            placeholder={inputPlaceholder}
            onChange={(e) => onChange({ ...draft, input: e.target.value })}
          />
        </label>
        <label className="study-field">
          <span className="study-label">输出单价 (USD / 1M tok)</span>
          <input
            type="text"
            inputMode="decimal"
            className="study-input"
            value={draft.output}
            placeholder={outputPlaceholder}
            onChange={(e) => onChange({ ...draft, output: e.target.value })}
          />
        </label>
      </div>
    </div>
  );
}

export function SettingsView({ onSettingsChanged }: SettingsViewProps) {
  const [settings, setSettings] = useState<AdminSettingsView>(DEFAULT_ADMIN_SETTINGS);
  const [enableFastModel, setEnableFastModel] = useState(false);
  const [fastDraft, setFastDraft] = useState<PublicProviderConfig>(DEFAULT_FAST_DRAFT);
  const [primaryApiKeyInput, setPrimaryApiKeyInput] = useState('');
  const [primaryApiKeyClearRequested, setPrimaryApiKeyClearRequested] = useState(false);
  const [fastApiKeyInput, setFastApiKeyInput] = useState('');
  const [fastApiKeyClearRequested, setFastApiKeyClearRequested] = useState(false);
  const [savedPrimaryOrigin, setSavedPrimaryOrigin] = useState<string>(() =>
    extractOriginSafe(DEFAULT_PUBLIC_SETTINGS.primaryProvider.baseUrl),
  );
  const [savedFastOrigin, setSavedFastOrigin] = useState<string>('');
  const [permissionState, setPermissionState] = useState<PermissionStateSnapshot | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<{
    kind: 'calm' | 'warn';
    text: string;
  } | null>(null);
  const [primaryPriceDraft, setPrimaryPriceDraft] = useState<PriceDraft>({ input: '', output: '' });
  const [fastPriceDraft, setFastPriceDraft] = useState<PriceDraft>({ input: '', output: '' });
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(
    null,
  );
  const [cacheCount, setCacheCount] = useState(0);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(
    null,
  );
  const [usageSummary, setUsageSummary] = useState<GlobalUsageSummary>(() => ({
    totals: createEmptyPageUsageSummary(''),
    pages: [],
  }));
  const [clearingUsage, setClearingUsage] = useState(false);
  const [usageNotice, setUsageNotice] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(
    null,
  );
  const [commands, setCommands] = useState<Array<{ name: string; shortcut: string; description: string }>>(
    [],
  );
  const [newDomain, setNewDomain] = useState('');
  const showFloatingDockDirtyRef = useRef(false);
  const translationStyleDirtyRef = useRef(false);
  const highlightKeyPointsDirtyRef = useRef(false);
  const showFloatingDockEditRevRef = useRef(0);
  const translationStyleEditRevRef = useRef(0);
  const highlightKeyPointsEditRevRef = useRef(0);
  const latestLocalDirtyValuesRef = useRef<DirtyFieldValues>({
    showFloatingDock: DEFAULT_PUBLIC_SETTINGS.showFloatingDock,
    translationStyle: DEFAULT_PUBLIC_SETTINGS.translationStyle,
    highlightKeyPoints: DEFAULT_PUBLIC_SETTINGS.highlightKeyPoints,
  });
  const storageVersionRef = useRef(0);
  const latestExternalFieldsRef = useRef<LatestExternalFields>({});
  const maxProfileGenerationRef = useRef(DEFAULT_PUBLIC_SETTINGS.profileGeneration);
  const saveSeqRef = useRef(0);
  const pendingSaveEchoesRef = useRef<PendingSaveEcho[]>([]);

  const refreshPermissionState = useCallback(async () => {
    try {
      const snap = await sendBgMessage<PermissionStateSnapshot>({
        type: 'GET_PERMISSION_STATE',
      });
      if (isPermissionStateSnapshot(snap)) {
        setPermissionState(snap);
      }
    } catch {
      // Gracefully keep previous snapshot
    }
  }, []);

  const pruneCompletedSaveEchoes = () => {
    const dirtyState: Record<DirtyField, { dirty: boolean; editRev: number }> = {
      showFloatingDock: {
        dirty: showFloatingDockDirtyRef.current,
        editRev: showFloatingDockEditRevRef.current,
      },
      translationStyle: {
        dirty: translationStyleDirtyRef.current,
        editRev: translationStyleEditRevRef.current,
      },
      highlightKeyPoints: {
        dirty: highlightKeyPointsDirtyRef.current,
        editRev: highlightKeyPointsEditRevRef.current,
      },
    };

    pendingSaveEchoesRef.current = pendingSaveEchoesRef.current.filter((save) => {
      if (!save.completed) return true;
      let hasRemaining = false;
      for (const field of DIRTY_FIELDS) {
        if (!(field in save.patchSent) || save.consumedEchoFields[field]) continue;
        const { dirty, editRev } = dirtyState[field];
        if (dirty && editRev > save.startEditRevs[field]) {
          hasRemaining = true;
        } else {
          save.consumedEchoFields[field] = true;
        }
      }
      return hasRemaining;
    });
  };

  const resolveLiveSyncedOverrides = (
    incoming: PublicSettings,
    startStorageVersion: number,
    startEditRevs: EditRevs,
  ): {
    overrides: Pick<PublicSettings, LiveSyncedField>;
    keepDirty: Record<DirtyField, boolean>;
  } => {
    const ext = latestExternalFieldsRef.current;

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
      showFloatingDockDirtyRef.current,
      showFloatingDockEditRevRef.current,
      latestLocalDirtyValuesRef.current.showFloatingDock,
    );
    const translationStyleRes = resolveDirtyField(
      'translationStyle',
      translationStyleDirtyRef.current,
      translationStyleEditRevRef.current,
      latestLocalDirtyValuesRef.current.translationStyle,
    );
    const highlightKeyPointsRes = resolveDirtyField(
      'highlightKeyPoints',
      highlightKeyPointsDirtyRef.current,
      highlightKeyPointsEditRevRef.current,
      latestLocalDirtyValuesRef.current.highlightKeyPoints,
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
      maxProfileGenerationRef.current,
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
  };

  const primaryFp = makeProviderFingerprint(settings.primaryProvider);
  const fastFp = makeProviderFingerprint(fastDraft);

  useEffect(() => {
    setPrimaryPriceDraft(buildPriceDraft(settings.primaryProvider, settings.customModelPricing));
  }, [primaryFp, settings.customModelPricing]);

  useEffect(() => {
    setFastPriceDraft(buildPriceDraft(fastDraft, settings.customModelPricing));
  }, [fastFp, settings.customModelPricing]);

  // Subscribe to chrome.storage.onChanged BEFORE issuing the initial GET_ADMIN_SETTINGS request
  // so external updates arriving while GET_ADMIN_SETTINGS is in flight are always observed.
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged?.addListener) return;

    const isSupersededOwnSaveEcho = <K extends DirtyField>(
      field: K,
      incomingValue: PublicSettings[K],
      currentDirty: boolean,
      currentEditRev: number,
    ): boolean => {
      for (const save of pendingSaveEchoesRef.current) {
        if (
          !save.consumedEchoFields[field] &&
          field in save.patchSent &&
          save.patchSent[field] === incomingValue
        ) {
          save.consumedEchoFields[field] = true;
          return currentDirty && currentEditRev > save.startEditRevs[field];
        }
      }
      return false;
    };

    const handleStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'local') return;
      const rawNew = changes[PUBLIC_SETTINGS_STORAGE_KEY]?.newValue as
        | Partial<PublicSettings>
        | undefined;
      if (!rawNew || typeof rawNew !== 'object') return;

      const rawOld = changes[PUBLIC_SETTINGS_STORAGE_KEY]?.oldValue as
        | Partial<PublicSettings>
        | undefined;
      const nextVersion = ++storageVersionRef.current;

      const hiddenDockDomainsChanged =
        Array.isArray(rawNew.hiddenDockDomains) &&
        (rawOld === undefined ||
          !areStringArraysEqual(rawOld.hiddenDockDomains, rawNew.hiddenDockDomains));
      const showFloatingDockRawChanged =
        typeof rawNew.showFloatingDock === 'boolean' &&
        (rawOld === undefined || rawNew.showFloatingDock !== rawOld.showFloatingDock);
      const translationStyleRawChanged =
        (rawNew.translationStyle === 'standard' || rawNew.translationStyle === 'concise') &&
        (rawOld === undefined || rawNew.translationStyle !== rawOld.translationStyle);
      const highlightKeyPointsRawChanged =
        typeof rawNew.highlightKeyPoints === 'boolean' &&
        (rawOld === undefined || rawNew.highlightKeyPoints !== rawOld.highlightKeyPoints);
      const profileGenerationChanged =
        typeof rawNew.profileGeneration === 'number' &&
        (rawOld === undefined ||
          rawNew.profileGeneration !== rawOld.profileGeneration ||
          rawNew.profileGeneration > maxProfileGenerationRef.current);
      const floatingDockTopRatioChanged =
        typeof rawNew.floatingDockTopRatio === 'number' &&
        (rawOld === undefined || rawNew.floatingDockTopRatio !== rawOld.floatingDockTopRatio);
      const preferredTranslationModeChanged =
        (rawNew.preferredTranslationMode === 'bilingual' ||
          rawNew.preferredTranslationMode === 'chinese') &&
        (rawOld === undefined ||
          rawNew.preferredTranslationMode !== rawOld.preferredTranslationMode);
      const incomingSiteAutoAttach =
        rawNew.siteAutoAttach &&
        typeof rawNew.siteAutoAttach === 'object' &&
        typeof rawNew.siteAutoAttach.allSites === 'boolean' &&
        Array.isArray(rawNew.siteAutoAttach.origins)
          ? {
              allSites: rawNew.siteAutoAttach.allSites,
              origins: rawNew.siteAutoAttach.origins,
            }
          : null;
      const siteAutoAttachChanged =
        incomingSiteAutoAttach !== null &&
        (rawOld === undefined || !areSiteAutoAttachEqual(rawOld.siteAutoAttach, incomingSiteAutoAttach));

      const applyShowFloatingDock =
        showFloatingDockRawChanged &&
        !isSupersededOwnSaveEcho(
          'showFloatingDock',
          rawNew.showFloatingDock as boolean,
          showFloatingDockDirtyRef.current,
          showFloatingDockEditRevRef.current,
        );
      const applyTranslationStyle =
        translationStyleRawChanged &&
        !isSupersededOwnSaveEcho(
          'translationStyle',
          rawNew.translationStyle as PublicSettings['translationStyle'],
          translationStyleDirtyRef.current,
          translationStyleEditRevRef.current,
        );
      const applyHighlightKeyPoints =
        highlightKeyPointsRawChanged &&
        !isSupersededOwnSaveEcho(
          'highlightKeyPoints',
          rawNew.highlightKeyPoints as boolean,
          highlightKeyPointsDirtyRef.current,
          highlightKeyPointsEditRevRef.current,
        );

      const ext = latestExternalFieldsRef.current;
      if (hiddenDockDomainsChanged) {
        ext.hiddenDockDomains = {
          value: rawNew.hiddenDockDomains as string[],
          version: nextVersion,
        };
      }
      if (applyShowFloatingDock) {
        showFloatingDockDirtyRef.current = false;
        ext.showFloatingDock = {
          value: rawNew.showFloatingDock as boolean,
          version: nextVersion,
        };
      }
      if (applyTranslationStyle) {
        translationStyleDirtyRef.current = false;
        ext.translationStyle = {
          value: rawNew.translationStyle as PublicSettings['translationStyle'],
          version: nextVersion,
        };
      }
      if (applyHighlightKeyPoints) {
        highlightKeyPointsDirtyRef.current = false;
        ext.highlightKeyPoints = {
          value: rawNew.highlightKeyPoints as boolean,
          version: nextVersion,
        };
      }
      if (profileGenerationChanged) {
        const nextProfileGen = Math.max(
          maxProfileGenerationRef.current,
          rawNew.profileGeneration as number,
        );
        maxProfileGenerationRef.current = nextProfileGen;
        ext.profileGeneration = {
          value: nextProfileGen,
          version: nextVersion,
        };
      }
      if (floatingDockTopRatioChanged) {
        ext.floatingDockTopRatio = {
          value: rawNew.floatingDockTopRatio as number,
          version: nextVersion,
        };
      }
      if (preferredTranslationModeChanged) {
        ext.preferredTranslationMode = {
          value: rawNew.preferredTranslationMode as PublicSettings['preferredTranslationMode'],
          version: nextVersion,
        };
      }
      if (siteAutoAttachChanged && incomingSiteAutoAttach) {
        ext.siteAutoAttach = {
          value: incomingSiteAutoAttach,
          version: nextVersion,
        };
      }

      pruneCompletedSaveEchoes();

      setSettings((prev) => ({
        ...prev,
        hiddenDockDomains: hiddenDockDomainsChanged
          ? (rawNew.hiddenDockDomains as string[])
          : prev.hiddenDockDomains,
        showFloatingDock: applyShowFloatingDock
          ? (rawNew.showFloatingDock as boolean)
          : prev.showFloatingDock,
        translationStyle: applyTranslationStyle
          ? (rawNew.translationStyle as PublicSettings['translationStyle'])
          : prev.translationStyle,
        highlightKeyPoints: applyHighlightKeyPoints
          ? (rawNew.highlightKeyPoints as boolean)
          : prev.highlightKeyPoints,
        profileGeneration: profileGenerationChanged
          ? Math.max(prev.profileGeneration, rawNew.profileGeneration as number)
          : prev.profileGeneration,
        floatingDockTopRatio: floatingDockTopRatioChanged
          ? (rawNew.floatingDockTopRatio as number)
          : prev.floatingDockTopRatio,
        preferredTranslationMode: preferredTranslationModeChanged
          ? (rawNew.preferredTranslationMode as PublicSettings['preferredTranslationMode'])
          : prev.preferredTranslationMode,
        siteAutoAttach:
          siteAutoAttachChanged && incomingSiteAutoAttach
            ? incomingSiteAutoAttach
            : prev.siteAutoAttach,
      }));
    };

    chrome.storage.onChanged.addListener(handleStorageChange);
    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadStartStorageVersion = storageVersionRef.current;
    const loadStartEditRevs: EditRevs = {
      showFloatingDock: showFloatingDockEditRevRef.current,
      translationStyle: translationStyleEditRevRef.current,
      highlightKeyPoints: highlightKeyPointsEditRevRef.current,
    };

    void (async () => {
      try {
        const loaded = await sendBgMessage<AdminSettingsView>({ type: 'GET_ADMIN_SETTINGS' });
        if (cancelled) return;
        maxProfileGenerationRef.current = Math.max(
          maxProfileGenerationRef.current,
          loaded.profileGeneration,
        );
        const { overrides } = resolveLiveSyncedOverrides(
          loaded,
          loadStartStorageVersion,
          loadStartEditRevs,
        );
        setSettings((prev) => ({
          ...DEFAULT_ADMIN_SETTINGS,
          ...loaded,
          ...overrides,
          profileGeneration: Math.max(prev.profileGeneration, overrides.profileGeneration),
        }));
        setSavedPrimaryOrigin(extractOriginSafe(loaded.primaryProvider.baseUrl));
        if (loaded.fastTranslationProvider) {
          setEnableFastModel(true);
          setFastDraft(loaded.fastTranslationProvider);
          setSavedFastOrigin(extractOriginSafe(loaded.fastTranslationProvider.baseUrl));
        } else {
          setSavedFastOrigin('');
        }
      } catch {
        // Keep defaults
      }

      try {
        const [summary, cacheStats, permSnap] = await Promise.all([
          sendBgMessage<GlobalUsageSummary>({ type: 'GET_USAGE_SUMMARY', limit: 10 }),
          sendBgMessage<{ count: number }>({ type: 'GET_TRANSLATION_CACHE_STATS' }),
          sendBgMessage<PermissionStateSnapshot>({ type: 'GET_PERMISSION_STATE' }).catch(() => null),
        ]);
        if (cancelled) return;
        if (summary) {
          setUsageSummary(summary);
        }
        if (typeof cacheStats?.count === 'number') {
          setCacheCount(cacheStats.count);
        }
        if (isPermissionStateSnapshot(permSnap)) {
          setPermissionState(permSnap);
        }
      } catch {
        // Gracefully keep empty summary / 0 cache count
      }

      if (typeof chrome !== 'undefined' && chrome.commands?.getAll) {
        try {
          const all = await chrome.commands.getAll();
          if (cancelled) return;
          setCommands(
            all
              .filter((c) => c.name === 'open-dialog-bubble' || c.name === 'toggle-bilingual')
              .map((c) => ({
                name: c.name ?? '',
                shortcut: c.shortcut || '未设置',
                description: c.description || c.name || '',
              })),
          );
        } catch {
          // ignore
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const applyPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (preset.id !== settings.primaryProvider.id) {
      setPrimaryApiKeyInput('');
      setPrimaryApiKeyClearRequested(false);
    }
    setSettings((prev) => ({
      ...prev,
      primaryProvider: {
        ...prev.primaryProvider,
        id: preset.id,
        name: preset.label,
        type: preset.type,
        baseUrl: preset.defaultBaseUrl,
        model: preset.defaultModel,
        stripOriginHeader: preset.defaultStripOriginHeader,
      },
    }));
    setStatusMessage(null);
  };

  const updatePrimary = (
    patch: Partial<
      Pick<PublicProviderConfig, 'id' | 'name' | 'type' | 'baseUrl' | 'model' | 'stripOriginHeader'>
    >,
  ) => {
    setSettings((prev) => ({
      ...prev,
      primaryProvider: { ...prev.primaryProvider, ...patch },
    }));
  };

  const handleListModels = async () => {
    setStatusMessage(null);
    const perm = await ensureProviderOriginPermission(
      settings.primaryProvider.baseUrl,
      '主模型接口',
    );
    if (!perm.ok) {
      setStatusMessage({ kind: 'warn', text: perm.error });
      return;
    }

    setLoadingModels(true);
    try {
      const apiKeyAction = computeApiKeyAction(primaryApiKeyInput, primaryApiKeyClearRequested);
      const list = await sendBgMessage<ModelInfo[]>({
        type: 'LIST_MODELS',
        provider: toPublicProviderPatch(settings.primaryProvider),
        slot: 'primary',
        apiKeyAction,
      });
      setModels(list);
      if (list.length === 0) {
        setStatusMessage({
          kind: 'calm',
          text: '接口未返回模型列表（部分服务不支持 /models），直接手动输入模型名即可。',
        });
      }
      void refreshPermissionState();
    } catch (err) {
      setStatusMessage({
        kind: 'warn',
        text: err instanceof Error ? err.message : '拉取模型列表失败',
      });
    } finally {
      setLoadingModels(false);
    }
  };

  const handleTestConnection = async () => {
    setStatusMessage(null);
    const perm = await ensureProviderOriginPermission(
      settings.primaryProvider.baseUrl,
      '主模型接口',
    );
    if (!perm.ok) {
      setStatusMessage({ kind: 'warn', text: perm.error });
      return;
    }

    setTesting(true);
    try {
      const apiKeyAction = computeApiKeyAction(primaryApiKeyInput, primaryApiKeyClearRequested);
      const res = await sendBgMessage<{ ok: true; latencyMs: number }>({
        type: 'TEST_CONNECTION',
        provider: toPublicProviderPatch(settings.primaryProvider),
        slot: 'primary',
        apiKeyAction,
      });
      setStatusMessage({
        kind: 'calm',
        text: `连接成功，响应耗时 ${res.latencyMs} ms（模型：${settings.primaryProvider.model}）`,
      });
      void refreshPermissionState();
    } catch (err) {
      setStatusMessage({
        kind: 'warn',
        text: err instanceof Error ? err.message : '连接测试失败',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setStatusMessage(null);

    const parsedPrimary = parsePriceDraft(primaryPriceDraft, '主模型自定义单价');
    if (!parsedPrimary.ok) {
      setStatusMessage({ kind: 'warn', text: parsedPrimary.error });
      return;
    }

    const nextCustomModelPricing: Record<string, ModelPrice> = {
      ...settings.customModelPricing,
    };
    if (parsedPrimary.price) {
      nextCustomModelPricing[primaryFp] = parsedPrimary.price;
    } else {
      delete nextCustomModelPricing[primaryFp];
    }

    if (enableFastModel && fastFp !== primaryFp) {
      const parsedFast = parsePriceDraft(fastPriceDraft, '快模型自定义单价');
      if (!parsedFast.ok) {
        setStatusMessage({ kind: 'warn', text: parsedFast.error });
        return;
      }
      if (parsedFast.price) {
        nextCustomModelPricing[fastFp] = parsedFast.price;
      } else {
        delete nextCustomModelPricing[fastFp];
      }
    }

    // Validate all configured provider URLs and request any missing origin permissions in one gesture
    const permTargets: Array<{ baseUrl: string; label: string }> = [
      { baseUrl: settings.primaryProvider.baseUrl, label: '主模型接口' },
    ];
    if (enableFastModel) {
      permTargets.push({ baseUrl: fastDraft.baseUrl, label: '快模型接口' });
    }
    const permCheck = await ensureProviderOriginsPermission(permTargets);
    if (!permCheck.ok) {
      setStatusMessage({ kind: 'warn', text: permCheck.error });
      return;
    }

    const primaryApiKeyAction = computeApiKeyAction(primaryApiKeyInput, primaryApiKeyClearRequested);
    const fastApiKeyAction = computeApiKeyAction(fastApiKeyInput, fastApiKeyClearRequested);

    const patch: PublicSettingsPatch = {
      primaryProvider: toPublicProviderPatch(settings.primaryProvider),
      primaryApiKeyAction,
      fastTranslationProvider: enableFastModel ? toPublicProviderPatch(fastDraft) : null,
      ...(enableFastModel ? { fastApiKeyAction } : {}),
      autoSaveLookups: settings.autoSaveLookups,
      showSelectionTrigger: settings.showSelectionTrigger,
      globalDoNotDisturb: settings.globalDoNotDisturb,
      mutedDomains: settings.mutedDomains,
      theme: settings.theme,
      bilingualStyle: settings.bilingualStyle,
      autoRestorePageTranslation: settings.autoRestorePageTranslation,
      customModelPricing: nextCustomModelPricing,
    };
    const dirtyPatch: Partial<Pick<PublicSettings, DirtyField>> = {};
    if (showFloatingDockDirtyRef.current) {
      patch.showFloatingDock = latestLocalDirtyValuesRef.current.showFloatingDock;
      dirtyPatch.showFloatingDock = patch.showFloatingDock;
    }
    if (translationStyleDirtyRef.current) {
      patch.translationStyle = latestLocalDirtyValuesRef.current.translationStyle;
      dirtyPatch.translationStyle = patch.translationStyle;
    }
    if (highlightKeyPointsDirtyRef.current) {
      patch.highlightKeyPoints = latestLocalDirtyValuesRef.current.highlightKeyPoints;
      dirtyPatch.highlightKeyPoints = patch.highlightKeyPoints;
    }

    const saveId = ++saveSeqRef.current;
    const saveStartStorageVersion = storageVersionRef.current;
    const saveStartEditRevs: EditRevs = {
      showFloatingDock: showFloatingDockEditRevRef.current,
      translationStyle: translationStyleEditRevRef.current,
      highlightKeyPoints: highlightKeyPointsEditRevRef.current,
    };
    const saveRecord: PendingSaveEcho = {
      id: saveId,
      startStorageVersion: saveStartStorageVersion,
      startEditRevs: saveStartEditRevs,
      patchSent: dirtyPatch,
      consumedEchoFields: {},
      completed: false,
    };
    pendingSaveEchoesRef.current.push(saveRecord);

    try {
      const saved = await sendBgMessage<AdminSettingsView>({
        type: 'SAVE_SETTINGS',
        patch,
      });
      saveRecord.completed = true;
      maxProfileGenerationRef.current = Math.max(
        maxProfileGenerationRef.current,
        saved.profileGeneration,
      );
      if (saveId !== saveSeqRef.current) {
        pruneCompletedSaveEchoes();
        return;
      }

      const { overrides, keepDirty } = resolveLiveSyncedOverrides(
        saved,
        saveStartStorageVersion,
        saveStartEditRevs,
      );
      showFloatingDockDirtyRef.current = keepDirty.showFloatingDock;
      translationStyleDirtyRef.current = keepDirty.translationStyle;
      highlightKeyPointsDirtyRef.current = keepDirty.highlightKeyPoints;
      pruneCompletedSaveEchoes();

      const merged: AdminSettingsView = {
        ...DEFAULT_ADMIN_SETTINGS,
        ...saved,
        ...overrides,
      };
      setSettings((prev) => ({
        ...merged,
        profileGeneration: Math.max(prev.profileGeneration, merged.profileGeneration),
      }));
      setSavedPrimaryOrigin(extractOriginSafe(merged.primaryProvider.baseUrl));
      if (merged.fastTranslationProvider) {
        setFastDraft(merged.fastTranslationProvider);
        setSavedFastOrigin(extractOriginSafe(merged.fastTranslationProvider.baseUrl));
      } else {
        setFastDraft((prev) => ({
          ...prev,
          hasApiKey: false,
          apiKeyHint: '',
          credentialRevision: 0,
        }));
        setSavedFastOrigin('');
      }
      // Clear local secret buffers immediately after a successful save
      setPrimaryApiKeyInput('');
      setPrimaryApiKeyClearRequested(false);
      setFastApiKeyInput('');
      setFastApiKeyClearRequested(false);

      onSettingsChanged?.(merged);
      setStatusMessage({ kind: 'calm', text: '配置已保存并同步到本地请求规则。' });
      void refreshPermissionState();
    } catch (err) {
      pendingSaveEchoesRef.current = pendingSaveEchoesRef.current.filter((s) => s !== saveRecord);
      setStatusMessage({
        kind: 'warn',
        text: err instanceof Error ? err.message : '保存失败',
      });
    }
  };

  const handleAuthorizeProviderOrigin = async (originPattern: string, label: string) => {
    setPermissionNotice(null);
    if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
      try {
        const granted = await chrome.permissions.request({ origins: [originPattern] });
        if (!granted) {
          setPermissionNotice({
            kind: 'warn',
            text: `未授予 ${label}（${originPattern}）访问权限。`,
          });
          return;
        }
      } catch {
        setPermissionNotice({
          kind: 'warn',
          text: `申请 ${label}（${originPattern}）访问权限失败。`,
        });
        return;
      }
    }
    setPermissionNotice({
      kind: 'calm',
      text: `已授权访问 ${label}（${originPattern}）。`,
    });
    await refreshPermissionState();
  };

  const handleToggleAllSitesAutoAttach = async (enable: boolean) => {
    setPermissionNotice(null);
    if (enable) {
      if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
        try {
          const granted = await chrome.permissions.request({
            origins: ['http://*/*', 'https://*/*'],
          });
          if (!granted) {
            setPermissionNotice({
              kind: 'warn',
              text: '未授予全部网页权限，当前仍保持按需授权模式。',
            });
            return;
          }
        } catch {
          setPermissionNotice({
            kind: 'warn',
            text: '申请全部网页权限失败，请重试。',
          });
          return;
        }
      }
    }

    try {
      const updated = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        allSites: enable,
      });
      if (updated?.siteAutoAttach) {
        setSettings((prev) => ({ ...prev, siteAutoAttach: updated.siteAutoAttach }));
      }
      setPermissionNotice({
        kind: 'calm',
        text: enable
          ? '已开启全部网页自动挂载悬浮球与历史译文恢复。'
          : '已切换回按需激活模式（仍可按单个站点开启）。',
      });
      await refreshPermissionState();
    } catch (err) {
      setPermissionNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '更新站点自动开启模式失败',
      });
    }
  };

  const handleRemoveSiteAutoAttachOrigin = async (origin: string) => {
    setPermissionNotice(null);
    try {
      const updated = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        origin,
        enabled: false,
      });
      if (updated?.siteAutoAttach) {
        setSettings((prev) => ({ ...prev, siteAutoAttach: updated.siteAutoAttach }));
      }
      await refreshPermissionState();
    } catch (err) {
      setPermissionNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '移除站点授权失败',
      });
    }
  };

  const handleClearCache = async () => {
    setCacheNotice(null);
    setClearingCache(true);
    try {
      const res = await sendBgMessage<{ clearedCount: number }>({
        type: 'CLEAR_ALL_TRANSLATION_CACHE',
      });
      let nextCount = 0;
      try {
        const stats = await sendBgMessage<{ count: number }>({
          type: 'GET_TRANSLATION_CACHE_STATS',
        });
        nextCount = stats?.count ?? 0;
      } catch {
        nextCount = 0;
      }
      setCacheCount(nextCount);
      setCacheNotice({
        kind: 'calm',
        text: `已清空全部持久化译文缓存（共清理 ${res?.clearedCount ?? 0} 条）。`,
      });
    } catch (err) {
      setCacheNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '清空译文缓存失败',
      });
    } finally {
      setClearingCache(false);
    }
  };

  const handleClearUsageLogs = async () => {
    setUsageNotice(null);
    setClearingUsage(true);
    try {
      await sendBgMessage({ type: 'CLEAR_USAGE_LOGS' });
      setUsageSummary({
        totals: createEmptyPageUsageSummary(''),
        pages: [],
      });
      setUsageNotice({ kind: 'calm', text: '已清空 Token 与费用统计记录。' });
    } catch (err) {
      setUsageNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '清空统计记录失败',
      });
    } finally {
      setClearingUsage(false);
    }
  };

  const handleAddMutedDomain = () => {
    const clean = newDomain
      .trim()
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .toLowerCase();
    if (!clean || settings.mutedDomains.includes(clean)) return;
    setSettings((prev) => ({ ...prev, mutedDomains: [...prev.mutedDomains, clean] }));
    setNewDomain('');
  };

  const selectedPreset = PROVIDER_PRESETS.find((p) => p.id === settings.primaryProvider.id);
  const { totals, pages } = usageSummary;

  const currentPrimaryOrigin = extractOriginSafe(settings.primaryProvider.baseUrl);
  const primaryOriginChangedWithKey = Boolean(
    settings.primaryProvider.hasApiKey &&
      savedPrimaryOrigin &&
      currentPrimaryOrigin !== savedPrimaryOrigin &&
      primaryApiKeyInput.trim() === '' &&
      !primaryApiKeyClearRequested,
  );
  const currentFastOrigin = extractOriginSafe(fastDraft.baseUrl);
  const fastOriginChangedWithKey = Boolean(
    enableFastModel &&
      fastDraft.hasApiKey &&
      savedFastOrigin &&
      currentFastOrigin !== savedFastOrigin &&
      fastApiKeyInput.trim() === '' &&
      !fastApiKeyClearRequested,
  );

  const primaryApiKeyPlaceholder = primaryApiKeyClearRequested
    ? '保存后将清除已保存密钥（也可直接输入新密钥）'
    : settings.primaryProvider.hasApiKey
      ? `已安全保存 (${settings.primaryProvider.apiKeyHint || '****'})，留空保持不变`
      : '本地 Magpie / Ollama 可留空';

  const fastApiKeyPlaceholder = fastApiKeyClearRequested
    ? '保存后将清除已保存密钥（也可直接输入新密钥）'
    : fastDraft.hasApiKey
      ? `已安全保存 (${fastDraft.apiKeyHint || '****'})，留空保持不变`
      : '本地映射接口可留空';

  const primaryUrlCheck = validateLlmBaseUrl(settings.primaryProvider.baseUrl);
  const displayedPrimaryOrigin =
    permissionState?.primaryProviderOrigin ?? (primaryUrlCheck.ok ? primaryUrlCheck.originPattern : null);
  const fastUrlCheck = enableFastModel ? validateLlmBaseUrl(fastDraft.baseUrl) : null;
  const displayedFastOrigin =
    permissionState?.fastProviderOrigin ?? (fastUrlCheck?.ok ? fastUrlCheck.originPattern : null);
  const effectiveAllSitesChecked = Boolean(
    settings.siteAutoAttach.allSites && (permissionState ? permissionState.allSitesGranted : true),
  );
  const enabledSiteOrigins =
    settings.siteAutoAttach.origins.length > 0
      ? settings.siteAutoAttach.origins
      : (permissionState?.enabledSiteOrigins ?? []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <section className="study-card">
        <div>
          <h2 className="study-card-title">主 AI 大模型配置（划词讲解 · 长难句拆解 · 冷静出题）</h2>
          <p className="study-muted" style={{ margin: '4px 0 0' }}>
            所有请求由插件后台直连，API Key 仅保存在本机扩展后台密钥库中，不会回传给网页脚本。使用本地
            Magpie 网关（codex/gpt-6.2-sol）或 Ollama 时，API Key 可留空。
          </p>
        </div>

        <label className="study-field">
          <span className="study-label">模型服务预设</span>
          <select
            className="study-select"
            value={settings.primaryProvider.id}
            onChange={(e) => applyPreset(e.target.value)}
          >
            {PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          {selectedPreset && <span className="study-muted">{selectedPreset.description}</span>}
        </label>

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">接口地址（Base URL）</span>
            <input
              type="text"
              className="study-input"
              value={settings.primaryProvider.baseUrl}
              onChange={(e) => updatePrimary({ baseUrl: e.target.value })}
              placeholder="http://127.0.0.1:3425/v1"
            />
          </label>

          <label className="study-field">
            <span className="study-label">模型名称（Model ID）</span>
            <input
              type="text"
              className="study-input"
              value={settings.primaryProvider.model}
              onChange={(e) => updatePrimary({ model: e.target.value })}
              placeholder="codex/gpt-6.2-sol"
            />
          </label>
        </div>

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">接口协议</span>
            <select
              className="study-select"
              value={settings.primaryProvider.type}
              onChange={(e) => updatePrimary({ type: e.target.value as ProviderType })}
            >
              <option value="openai-compatible">OpenAI 兼容（Magpie / Ollama / DeepSeek 等）</option>
              <option value="gemini">Google Gemini 原生</option>
              <option value="anthropic">Anthropic Claude 原生</option>
            </select>
          </label>

          <div className="study-field">
            <label className="study-field">
              <span className="study-label">API Key（本地映射接口可留空）</span>
              <input
                type="password"
                className="study-input"
                value={primaryApiKeyInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setPrimaryApiKeyInput(val);
                  if (val.trim().length > 0) {
                    setPrimaryApiKeyClearRequested(false);
                  }
                }}
                placeholder={primaryApiKeyPlaceholder}
                autoComplete="off"
              />
            </label>
            {settings.primaryProvider.hasApiKey && !primaryApiKeyClearRequested && (
              <div className="study-row study-row--between">
                <span className="study-muted">
                  已安全保存：{settings.primaryProvider.apiKeyHint || '****'}
                </span>
                <button
                  type="button"
                  className="study-btn study-btn--danger"
                  onClick={() => {
                    setPrimaryApiKeyInput('');
                    setPrimaryApiKeyClearRequested(true);
                  }}
                >
                  清除已保存密钥
                </button>
              </div>
            )}
            {primaryApiKeyClearRequested && (
              <div className="study-row study-row--between">
                <span className="study-muted">已标记清空：点击保存后将移除主模型密钥</span>
                <button
                  type="button"
                  className="study-btn"
                  onClick={() => setPrimaryApiKeyClearRequested(false)}
                >
                  取消清除
                </button>
              </div>
            )}
          </div>
        </div>

        {primaryOriginChangedWithKey && (
          <div className="study-notice study-notice--warn">
            检测到主模型接口来源地址已变更：旧地址绑定的 API Key 不会自动迁移到新地址。请为新地址重新输入
            API Key，否则保存时将自动清除旧密钥。
          </div>
        )}

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.primaryProvider.stripOriginHeader}
            onChange={(e) => updatePrimary({ stripOriginHeader: e.target.checked })}
          />
          <span>自动剥离 Origin 请求头（直连本地 Magpie / Ollama 避免 403 拦截）</span>
        </label>

        <ProviderPricingEditor
          title="主模型自定义单价（按接口与模型指纹独立保存，留空恢复默认）"
          provider={settings.primaryProvider}
          customPricing={settings.customModelPricing}
          draft={primaryPriceDraft}
          onChange={setPrimaryPriceDraft}
        />

        {models.length > 0 && (
          <div className="study-row">
            <span className="study-muted">已拉取模型（点击选用）：</span>
            {models.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`study-btn ${settings.primaryProvider.model === m.id ? 'study-btn--soft' : ''}`}
                onClick={() => updatePrimary({ model: m.id })}
              >
                {m.id}
              </button>
            ))}
          </div>
        )}

        <div className="study-row">
          <button
            type="button"
            className="study-btn"
            disabled={loadingModels}
            onClick={() => void handleListModels()}
          >
            {loadingModels ? '拉取中…' : '拉取模型列表 (/models)'}
          </button>
          <button
            type="button"
            className="study-btn"
            disabled={testing}
            onClick={() => void handleTestConnection()}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
          <button type="button" className="study-btn study-btn--primary" onClick={() => void handleSave()}>
            保存配置
          </button>
        </div>

        {statusMessage && (
          <div
            className={`study-notice ${statusMessage.kind === 'warn' ? 'study-notice--warn' : ''}`}
          >
            {statusMessage.text}
          </div>
        )}
      </section>

      <section className="study-card">
        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={enableFastModel}
            onChange={(e) => setEnableFastModel(e.target.checked)}
          />
          <strong>单独配置“整页双语翻译”轻量快模型（可选，未开启时使用主模型）</strong>
        </label>

        {enableFastModel && (
          <>
            <div className="study-grid">
              <label className="study-field">
                <span className="study-label">翻译接口地址</span>
                <input
                  type="text"
                  className="study-input"
                  value={fastDraft.baseUrl}
                  onChange={(e) => setFastDraft((p) => ({ ...p, baseUrl: e.target.value }))}
                />
              </label>
              <label className="study-field">
                <span className="study-label">翻译模型名称</span>
                <input
                  type="text"
                  className="study-input"
                  value={fastDraft.model}
                  onChange={(e) => setFastDraft((p) => ({ ...p, model: e.target.value }))}
                />
              </label>
              <div className="study-field">
                <label className="study-field">
                  <span className="study-label">API Key（可选）</span>
                  <input
                    type="password"
                    className="study-input"
                    value={fastApiKeyInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setFastApiKeyInput(val);
                      if (val.trim().length > 0) {
                        setFastApiKeyClearRequested(false);
                      }
                    }}
                    placeholder={fastApiKeyPlaceholder}
                    autoComplete="off"
                  />
                </label>
                {fastDraft.hasApiKey && !fastApiKeyClearRequested && (
                  <div className="study-row study-row--between">
                    <span className="study-muted">
                      已安全保存：{fastDraft.apiKeyHint || '****'}
                    </span>
                    <button
                      type="button"
                      className="study-btn study-btn--danger"
                      onClick={() => {
                        setFastApiKeyInput('');
                        setFastApiKeyClearRequested(true);
                      }}
                    >
                      清除快模型密钥
                    </button>
                  </div>
                )}
                {fastApiKeyClearRequested && (
                  <div className="study-row study-row--between">
                    <span className="study-muted">已标记清空：点击保存后将移除快模型密钥</span>
                    <button
                      type="button"
                      className="study-btn"
                      onClick={() => setFastApiKeyClearRequested(false)}
                    >
                      取消清除
                    </button>
                  </div>
                )}
              </div>
            </div>

            {fastOriginChangedWithKey && (
              <div className="study-notice study-notice--warn">
                检测到快模型接口来源地址已变更：旧地址绑定的 API Key 不会自动迁移。请重新填写新地址对应的
                API Key，否则保存时将自动清除旧密钥。
              </div>
            )}

            <label className="study-checkbox">
              <input
                type="checkbox"
                checked={fastDraft.stripOriginHeader}
                onChange={(e) =>
                  setFastDraft((p) => ({ ...p, stripOriginHeader: e.target.checked }))
                }
              />
              <span>快模型自动剥离 Origin 请求头（直连本地 Magpie / Ollama 避免 403 拦截）</span>
            </label>

            <ProviderPricingEditor
              title="快模型自定义单价（与主模型按指纹隔离，互不干扰）"
              provider={fastDraft}
              customPricing={settings.customModelPricing}
              draft={fastPriceDraft}
              onChange={setFastPriceDraft}
            />
          </>
        )}
      </section>

      <section className="study-card">
        <div>
          <h2 className="study-card-title">权限与安全状态</h2>
          <p className="study-muted" style={{ margin: '4px 0 0' }}>
            最小权限模式：仅向你显式授权的模型接口和网页域名申请主机权限。
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {displayedPrimaryOrigin && (
            <div className="study-row study-row--between">
              <div className="study-row">
                <span className="study-label">主模型接口权限</span>
                <span className="study-muted">{displayedPrimaryOrigin}</span>
                <span
                  className={`study-pill ${permissionState?.primaryProviderGranted ? 'study-pill--accent' : ''}`}
                >
                  {permissionState?.primaryProviderGranted ? '已授权' : '未授权'}
                </span>
              </div>
              {permissionState && !permissionState.primaryProviderGranted && (
                <button
                  type="button"
                  className="study-btn study-btn--soft"
                  onClick={() => void handleAuthorizeProviderOrigin(displayedPrimaryOrigin, '主模型接口')}
                >
                  授权主模型接口
                </button>
              )}
            </div>
          )}

          {displayedFastOrigin && (
            <div className="study-row study-row--between">
              <div className="study-row">
                <span className="study-label">快模型接口权限</span>
                <span className="study-muted">{displayedFastOrigin}</span>
                <span
                  className={`study-pill ${permissionState?.fastProviderGranted ? 'study-pill--accent' : ''}`}
                >
                  {permissionState?.fastProviderGranted ? '已授权' : '未授权'}
                </span>
              </div>
              {permissionState && !permissionState.fastProviderGranted && (
                <button
                  type="button"
                  className="study-btn study-btn--soft"
                  onClick={() => void handleAuthorizeProviderOrigin(displayedFastOrigin, '快模型接口')}
                >
                  授权快模型接口
                </button>
              )}
            </div>
          )}
        </div>

        <div className="study-divider" />

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={effectiveAllSitesChecked}
            onChange={(e) => void handleToggleAllSitesAutoAttach(e.target.checked)}
          />
          <span>在所有网页自动开启悬浮球、旧词重遇与 0-token 译文恢复</span>
        </label>

        {permissionState?.hasStoredPageCache &&
          !effectiveAllSitesChecked &&
          enabledSiteOrigins.length === 0 && (
            <div className="study-notice">
              检测到本地已有历史译文缓存：当前为按需激活模式，勾选上方选项可一键恢复所有网页的自动译文还原，或在弹窗中按站点单独授权。
            </div>
          )}

        <div className="study-field">
          <span className="study-label">已单独授权自动开启的站点</span>
          {enabledSiteOrigins.length > 0 ? (
            <div className="study-row">
              {enabledSiteOrigins.map((origin) => (
                <span key={origin} className="study-pill study-pill--accent">
                  {origin}
                  <button
                    type="button"
                    className="study-pill-remove"
                    onClick={() => void handleRemoveSiteAutoAttachOrigin(origin)}
                    aria-label={`移除自动开启站点 ${origin}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <span className="study-muted">
              {effectiveAllSitesChecked
                ? '已对全部网页生效，无需逐站添加。'
                : '暂未单独授权站点（点击浏览器扩展图标或按快捷键即可按需激活当前标签页）。'}
            </span>
          )}
        </div>

        {settings.storageAccessRestricted === false && (
          <div className="study-notice study-notice--warn">
            当前浏览器暂不支持将扩展本地存储限制为仅受信任上下文（storage.local accessLevel）。API Key
            已独立存放于后台密钥库，建议保持浏览器更新以获得更强隔离能力。
          </div>
        )}

        {permissionNotice && (
          <div
            className={`study-notice ${permissionNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}
          >
            {permissionNotice.text}
          </div>
        )}
      </section>

      <section className="study-card">
        <div className="study-row study-row--between">
          <div>
            <h2 className="study-card-title">快捷键（Chrome 原生管理）</h2>
            <p className="study-muted" style={{ margin: '4px 0 0' }}>
              由浏览器全局托管，避免与网页编辑器或输入法冲突。
            </p>
          </div>
          <button
            type="button"
            className="study-btn"
            onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}
          >
            在浏览器中修改快捷键
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {commands.map((c) => (
            <div key={c.name} className="study-row study-row--between">
              <span>{c.description}</span>
              <kbd className="study-kbd">{c.shortcut}</kbd>
            </div>
          ))}
        </div>
      </section>

      <section className="study-card">
        <h2 className="study-card-title">阅读与学习偏好</h2>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.autoSaveLookups}
            onChange={(e) => setSettings((p) => ({ ...p, autoSaveLookups: e.target.checked }))}
          />
          <span>查询生词与拆解长难句后自动收录到学习本（气泡内仍可随时一键撤销）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.showSelectionTrigger}
            onChange={(e) =>
              setSettings((p) => ({ ...p, showSelectionTrigger: e.target.checked }))
            }
          />
          <span>划选英文后在选区旁显示克制的「精读」迷你标（关闭后仅通过快捷键唤出气泡）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.globalDoNotDisturb}
            onChange={(e) =>
              setSettings((p) => ({ ...p, globalDoNotDisturb: e.target.checked }))
            }
          />
          <span>全局安静勿扰（暂停所有网页的旧词重遇下划线提示）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.highlightKeyPoints}
            onChange={(e) => {
              const next = e.target.checked;
              highlightKeyPointsDirtyRef.current = true;
              highlightKeyPointsEditRevRef.current += 1;
              latestLocalDirtyValuesRef.current.highlightKeyPoints = next;
              setSettings((p) => ({ ...p, highlightKeyPoints: next }));
            }}
          />
          <span>译文重点信息标记（柔和标出关键结论、核心概念与必做步骤，0-token 实时开关）</span>
        </label>

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">默认译文风格</span>
            <select
              className="study-select"
              value={settings.translationStyle}
              onChange={(e) => {
                const next = e.target.value as PublicSettings['translationStyle'];
                translationStyleDirtyRef.current = true;
                translationStyleEditRevRef.current += 1;
                latestLocalDirtyValuesRef.current.translationStyle = next;
                setSettings((p) => ({
                  ...p,
                  translationStyle: next,
                }));
              }}
            >
              <option value="standard">标准完整版（忠实完整翻译）</option>
              <option value="concise">精简易懂版（通俗直白、篇幅更紧凑）</option>
            </select>
          </label>

          <label className="study-field">
            <span className="study-label">双语译文样式</span>
            <select
              className="study-select"
              value={settings.bilingualStyle}
              onChange={(e) =>
                setSettings((p) => ({
                  ...p,
                  bilingualStyle: e.target.value as PublicSettings['bilingualStyle'],
                }))
              }
            >
              <option value="subtle">极轻留白 + 细左边线</option>
              <option value="bordered">柔和底纹卡片</option>
            </select>
          </label>

          <label className="study-field">
            <span className="study-label">界面主题</span>
            <select
              className="study-select"
              value={settings.theme}
              onChange={(e) =>
                setSettings((p) => ({ ...p, theme: e.target.value as PublicSettings['theme'] }))
              }
            >
              <option value="system">跟随系统</option>
              <option value="light">温暖纸张浅色</option>
              <option value="dark">沉静暖墨深色</option>
            </select>
          </label>
        </div>

        <div className="study-divider" />

        <div className="study-field">
          <span className="study-label">旧词重遇静音站点</span>
          <div className="study-row">
            <input
              type="text"
              className="study-input"
              style={{ maxWidth: 280 }}
              placeholder="例如 docs.github.com"
              value={newDomain}
              onChange={(e) => setNewDomain(e.target.value)}
            />
            <button type="button" className="study-btn" onClick={handleAddMutedDomain}>
              添加静音站点
            </button>
          </div>
          {settings.mutedDomains.length > 0 && (
            <div className="study-row" style={{ marginTop: 6 }}>
              {settings.mutedDomains.map((d) => (
                <span key={d} className="study-pill">
                  {d}
                  <button
                    type="button"
                    style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit' }}
                    onClick={() =>
                      setSettings((p) => ({
                        ...p,
                        mutedDomains: p.mutedDomains.filter((item) => item !== d),
                      }))
                    }
                    aria-label={`移除静音站点 ${d}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div>
          <button type="button" className="study-btn study-btn--primary" onClick={() => void handleSave()}>
            保存全部设置
          </button>
        </div>
      </section>

      <section className="study-card">
        <h2 className="study-card-title">常驻悬浮按钮与页面缓存</h2>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.showFloatingDock}
            onChange={(e) => {
              const next = e.target.checked;
              showFloatingDockDirtyRef.current = true;
              showFloatingDockEditRevRef.current += 1;
              latestLocalDirtyValuesRef.current.showFloatingDock = next;
              setSettings((p) => ({ ...p, showFloatingDock: next }));
            }}
          />
          <span>显示页面右侧常驻翻译悬浮按钮</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.autoRestorePageTranslation}
            onChange={(e) =>
              setSettings((p) => ({ ...p, autoRestorePageTranslation: e.target.checked }))
            }
          />
          <span>重开或刷新已翻译页面时，自动用本地缓存 0-token 恢复上次模式</span>
        </label>

        <div className="study-field">
          <span className="study-label">已隐藏悬浮按钮的网站</span>
          {settings.hiddenDockDomains.length > 0 ? (
            <div className="study-row">
              {settings.hiddenDockDomains.map((d) => (
                <span key={d} className="study-pill">
                  {d}
                  <button
                    type="button"
                    className="study-pill-remove"
                    onClick={() => {
                      const removeStartStorageVersion = storageVersionRef.current;
                      setSettings((p) => ({
                        ...p,
                        hiddenDockDomains: p.hiddenDockDomains.filter((item) => item !== d),
                      }));
                      void sendBgMessage<PublicSettings>({
                        type: 'SET_DOCK_DOMAIN_HIDDEN',
                        domain: d,
                        hidden: false,
                      })
                        .then((updated) => {
                          if (
                            updated &&
                            Array.isArray(updated.hiddenDockDomains) &&
                            (latestExternalFieldsRef.current.hiddenDockDomains?.version ?? 0) <=
                              removeStartStorageVersion
                          ) {
                            setSettings((p) => ({
                              ...p,
                              hiddenDockDomains: updated.hiddenDockDomains,
                            }));
                          }
                        })
                        .catch(() => {});
                    }}
                    aria-label={`恢复悬浮按钮 ${d}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <span className="study-muted">暂无已隐藏悬浮按钮的网站。</span>
          )}
        </div>

        <div className="study-divider" />

        <div className="study-row study-row--between">
          <span className="study-muted">当前持久化译文缓存：{cacheCount} 条</span>
          <div className="study-row">
            <button type="button" className="study-btn study-btn--primary" onClick={() => void handleSave()}>
              保存设置
            </button>
            <button
              type="button"
              className="study-btn study-btn--danger"
              disabled={clearingCache}
              onClick={() => void handleClearCache()}
            >
              {clearingCache ? '清空中…' : '清空全部译文缓存'}
            </button>
          </div>
        </div>

        {cacheNotice && (
          <div className={`study-notice ${cacheNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {cacheNotice.text}
          </div>
        )}
      </section>

      <section className="study-card">
        <div className="study-row study-row--between">
          <div>
            <h2 className="study-card-title">Token 与费用统计</h2>
            <p className="study-muted" style={{ margin: '4px 0 0' }}>
              费用按当前各接口与模型配置的单价做参考估算，缓存命中段数不消耗模型 Token。
            </p>
          </div>
          <button
            type="button"
            className="study-btn study-btn--danger"
            disabled={clearingUsage}
            onClick={() => void handleClearUsageLogs()}
          >
            {clearingUsage ? '清空中…' : '清空统计记录'}
          </button>
        </div>

        <div className="study-stat-grid">
          <div className="study-stat-tile">
            <span className="study-stat-label">总 Token（输入 / 输出）</span>
            <strong className="study-stat-value">{formatTokenCount(totals.totalTokens)} tok</strong>
            <span className="study-muted">
              输入 {formatTokenCount(totals.promptTokens)} / 输出{' '}
              {formatTokenCount(totals.completionTokens)}
            </span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">累计估算费用</span>
            <strong className="study-stat-value">
              {formatPricingCostLabel(totals.estimatedCostUsd, totals.pricingStatus)}
            </strong>
            <span className="study-muted">参考估算</span>
          </div>

          <div className="study-stat-tile">
            <span className="study-stat-label">持久化缓存命中</span>
            <strong className="study-stat-value">{totals.cacheHitCount} 段</strong>
            <span className="study-muted">
              节省约 {formatTokenCount(totals.savedEstimatedTokens)} tok
            </span>
          </div>
        </div>

        {pages.length === 0 ? (
          <div className="study-muted">
            暂无页面 Token 与费用记录，开启整页翻译或划词查询后将自动统计。
          </div>
        ) : (
          <div className="study-table-wrap">
            <table className="study-table">
              <thead>
                <tr>
                  <th>页面</th>
                  <th>最近模型</th>
                  <th>总 Token</th>
                  <th>参考费用</th>
                  <th>缓存命中</th>
                </tr>
              </thead>
              <tbody>
                {pages.map((p) => (
                  <tr key={p.pageUrl}>
                    <td className="study-table-page" title={p.pageUrl}>
                      {p.pageTitle || p.pageUrl}
                    </td>
                    <td>{p.lastModel || '—'}</td>
                    <td>{formatTokenCount(p.totalTokens)} tok</td>
                    <td>{formatPricingCostLabel(p.estimatedCostUsd, p.pricingStatus)}</td>
                    <td>{p.cacheHitCount} 段</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {usageNotice && (
          <div className={`study-notice ${usageNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}>
            {usageNotice.text}
          </div>
        )}
      </section>
    </div>
  );
}
