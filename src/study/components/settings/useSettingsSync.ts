import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../../../shared/messaging';
import type { ModelPrice } from '../../../shared/types/pricing';
import {
  DEFAULT_PUBLIC_SETTINGS,
  PROVIDER_PRESETS,
  PUBLIC_SETTINGS_STORAGE_KEY,
  isValidTranslationStyle,
  type AdminSettingsView,
  type CostBudgetConfig,
  type PublicProviderConfig,
  type PublicSettings,
  type PublicSettingsPatch,
  type SiteAutoAttachSettings,
} from '../../../shared/types/settings';
import type { BudgetStatusSnapshot } from '../../../shared/types/usage';
import { makeProviderFingerprint } from '../../../shared/utils/url';
import { validateLlmBaseUrl } from '../../../shared/validation/url-security';
import { buildPriceDraft, parsePriceDraft, type PriceDraft } from './PricingSettingsSection';
import {
  areSiteAutoAttachEqual,
  areStringArraysEqual,
  computeApiKeyAction,
  DEFAULT_ADMIN_SETTINGS,
  DEFAULT_FAST_DRAFT,
  DIRTY_FIELDS,
  ensureProviderOriginsPermission,
  extractOriginSafe,
  isBudgetStatusSnapshot,
  normalizeBudgetConfig,
  resolveLiveSyncedOverrides,
  toPublicProviderPatch,
  type DirtyField,
  type DirtyFieldValues,
  type EditRevs,
  type LatestExternalFields,
  type PendingSaveEcho,
  type SettingsNotice,
} from './settings-sync-model';
import { useSettingsOps } from './useSettingsOps';

export {
  computeApiKeyAction,
  DEFAULT_ADMIN_SETTINGS,
  DEFAULT_FAST_DRAFT,
  ensureProviderOriginPermission,
  ensureProviderOriginsPermission,
  extractOriginSafe,
  isBudgetStatusSnapshot,
  isPermissionStateSnapshot,
  normalizeBudgetConfig,
  resolveLiveSyncedOverrides,
  toPublicProviderPatch,
  type DirtyField,
  type DirtyFieldValues,
  type EditRevs,
  type LatestExternalFields,
  type PendingSaveEcho,
  type SettingsNotice,
} from './settings-sync-model';

export interface UseSettingsSyncOptions {
  onSettingsChanged?: (settings: AdminSettingsView | PublicSettings) => void;
}

export function useSettingsSync({ onSettingsChanged }: UseSettingsSyncOptions) {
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
  const [primaryPriceDraft, setPrimaryPriceDraft] = useState<PriceDraft>({
    input: '',
    output: '',
    cachedInput: '',
    cacheCreation: '',
    reasoning: '',
  });
  const [fastPriceDraft, setFastPriceDraft] = useState<PriceDraft>({
    input: '',
    output: '',
    cachedInput: '',
    cacheCreation: '',
    reasoning: '',
  });
  const [statusMessage, setStatusMessage] = useState<SettingsNotice | null>(null);
  const [budgetStatus, setBudgetStatus] = useState<BudgetStatusSnapshot | null>(null);
  const [savingBudget, setSavingBudget] = useState(false);
  const [resettingBudget, setResettingBudget] = useState(false);
  const [budgetNotice, setBudgetNotice] = useState<SettingsNotice | null>(null);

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

  const handleSiteAutoAttachUpdated = useCallback((siteAutoAttach: SiteAutoAttachSettings) => {
    setSettings((prev) => ({ ...prev, siteAutoAttach }));
  }, []);

  const refreshBudgetStatus = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const snap = await sendBgMessage<BudgetStatusSnapshot>({ type: 'GET_BUDGET_STATUS' });
      if (isCancelled?.()) return;
      if (isBudgetStatusSnapshot(snap)) {
        setBudgetStatus(snap);
      }
    } catch {
      // Gracefully tolerate unavailable GET_BUDGET_STATUS
    }
  }, []);

  const ops = useSettingsOps({
    primaryProvider: settings.primaryProvider,
    primaryApiKeyInput,
    primaryApiKeyClearRequested,
    fastDraft,
    fastApiKeyInput,
    fastApiKeyClearRequested,
    setStatusMessage,
    onSiteAutoAttachUpdated: handleSiteAutoAttachUpdated,
  });

  const handleToggleEnableFastModel = (enabled: boolean) => {
    setEnableFastModel(enabled);
    if (!enabled) {
      ops.clearFastDiagnostics();
    }
  };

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

  const resolveCurrentOverrides = (
    incoming: PublicSettings,
    startStorageVersion: number,
    startEditRevs: EditRevs,
  ) =>
    resolveLiveSyncedOverrides(incoming, startStorageVersion, startEditRevs, {
      latestExternalFields: latestExternalFieldsRef.current,
      dirtyFlags: {
        showFloatingDock: showFloatingDockDirtyRef.current,
        translationStyle: translationStyleDirtyRef.current,
        highlightKeyPoints: highlightKeyPointsDirtyRef.current,
      },
      editRevs: {
        showFloatingDock: showFloatingDockEditRevRef.current,
        translationStyle: translationStyleEditRevRef.current,
        highlightKeyPoints: highlightKeyPointsEditRevRef.current,
      },
      latestLocalDirtyValues: latestLocalDirtyValuesRef.current,
      maxProfileGeneration: maxProfileGenerationRef.current,
    });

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
        isValidTranslationStyle(rawNew.translationStyle) &&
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
          rawNew.preferredTranslationMode === 'chinese' ||
          rawNew.preferredTranslationMode === 'annotated') &&
        (rawOld === undefined ||
          rawNew.preferredTranslationMode !== rawOld.preferredTranslationMode);
      const sitePreferencesChanged =
        rawNew.sitePreferences !== undefined &&
        typeof rawNew.sitePreferences === 'object' &&
        rawNew.sitePreferences !== null &&
        !Array.isArray(rawNew.sitePreferences) &&
        (rawOld === undefined ||
          JSON.stringify(rawOld.sitePreferences ?? {}) !== JSON.stringify(rawNew.sitePreferences));
      const articlePreferencesChanged =
        rawNew.articlePreferences !== undefined &&
        typeof rawNew.articlePreferences === 'object' &&
        rawNew.articlePreferences !== null &&
        !Array.isArray(rawNew.articlePreferences) &&
        (rawOld === undefined ||
          JSON.stringify(rawOld.articlePreferences ?? {}) !==
            JSON.stringify(rawNew.articlePreferences));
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
        (rawOld === undefined ||
          !areSiteAutoAttachEqual(rawOld.siteAutoAttach, incomingSiteAutoAttach));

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
        ...(sitePreferencesChanged
          ? { sitePreferences: rawNew.sitePreferences as PublicSettings['sitePreferences'] }
          : {}),
        ...(articlePreferencesChanged
          ? { articlePreferences: rawNew.articlePreferences as PublicSettings['articlePreferences'] }
          : {}),
      }));
    };

    chrome.storage.onChanged.addListener(handleStorageChange);
    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange);
    };
  }, []);

  const loadAuxiliaryState = ops.loadAuxiliaryState;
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
        const { overrides } = resolveCurrentOverrides(
          loaded,
          loadStartStorageVersion,
          loadStartEditRevs,
        );
        setSettings((prev) => ({
          ...DEFAULT_ADMIN_SETTINGS,
          ...loaded,
          budgetConfig: normalizeBudgetConfig(loaded.budgetConfig),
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

      await Promise.all([
        loadAuxiliaryState(() => cancelled),
        refreshBudgetStatus(() => cancelled),
      ]);
    })();

    return () => {
      cancelled = true;
    };
  }, [loadAuxiliaryState, refreshBudgetStatus]);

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

  const updateFastDraft = (
    patch: Partial<
      Pick<PublicProviderConfig, 'id' | 'name' | 'type' | 'baseUrl' | 'model' | 'stripOriginHeader'>
    >,
  ) => {
    setFastDraft((prev) => ({ ...prev, ...patch }));
  };

  const handlePrimaryApiKeyInputChange = (val: string) => {
    setPrimaryApiKeyInput(val);
    if (val.trim().length > 0) {
      setPrimaryApiKeyClearRequested(false);
    }
  };

  const handleRequestClearPrimaryApiKey = () => {
    setPrimaryApiKeyInput('');
    setPrimaryApiKeyClearRequested(true);
  };

  const handleCancelClearPrimaryApiKey = () => {
    setPrimaryApiKeyClearRequested(false);
  };

  const handleFastApiKeyInputChange = (val: string) => {
    setFastApiKeyInput(val);
    if (val.trim().length > 0) {
      setFastApiKeyClearRequested(false);
    }
  };

  const handleRequestClearFastApiKey = () => {
    setFastApiKeyInput('');
    setFastApiKeyClearRequested(true);
  };

  const handleCancelClearFastApiKey = () => {
    setFastApiKeyClearRequested(false);
  };

  const setShowFloatingDockLocal = (next: boolean) => {
    showFloatingDockDirtyRef.current = true;
    showFloatingDockEditRevRef.current += 1;
    latestLocalDirtyValuesRef.current.showFloatingDock = next;
    setSettings((prev) => ({ ...prev, showFloatingDock: next }));
  };

  const setTranslationStyleLocal = (next: PublicSettings['translationStyle']) => {
    translationStyleDirtyRef.current = true;
    translationStyleEditRevRef.current += 1;
    latestLocalDirtyValuesRef.current.translationStyle = next;
    setSettings((prev) => ({ ...prev, translationStyle: next }));
  };

  const setHighlightKeyPointsLocal = (next: boolean) => {
    highlightKeyPointsDirtyRef.current = true;
    highlightKeyPointsEditRevRef.current += 1;
    latestLocalDirtyValuesRef.current.highlightKeyPoints = next;
    setSettings((prev) => ({ ...prev, highlightKeyPoints: next }));
  };

  const updateSettingsFields = (
    patch: Partial<
      Pick<
        PublicSettings,
        | 'autoSaveLookups'
        | 'showSelectionTrigger'
        | 'globalDoNotDisturb'
        | 'bilingualStyle'
        | 'theme'
        | 'autoRestorePageTranslation'
        | 'mutedDomains'
        | 'persistScopedPreferences'
        | 'proactiveAssistEnabled'
      >
    >,
  ) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  };

  const handlePersistScopedPreferencesChange = (next: boolean) => {
    saveSeqRef.current += 1;
    setSettings((prev) => ({
      ...prev,
      persistScopedPreferences: next,
      ...(next ? {} : { sitePreferences: {}, articlePreferences: {} }),
    }));
    void sendBgMessage<AdminSettingsView>({
      type: 'SAVE_SETTINGS',
      patch: { persistScopedPreferences: next },
    })
      .then((updated) => {
        if (!updated || typeof updated !== 'object') return;
        setSettings((prev) => ({
          ...prev,
          persistScopedPreferences: updated.persistScopedPreferences ?? next,
          sitePreferences: next ? (updated.sitePreferences ?? prev.sitePreferences) : {},
          articlePreferences: next ? (updated.articlePreferences ?? prev.articlePreferences) : {},
        }));
      })
      .catch(() => {});
  };

  const handleClearScopedPreference = (scope: 'site' | 'article', scopeKey: string) => {
    setSettings((prev) => {
      if (scope === 'site') {
        const nextSite = { ...(prev.sitePreferences ?? {}) };
        delete nextSite[scopeKey];
        return { ...prev, sitePreferences: nextSite };
      }
      const nextArticle = { ...(prev.articlePreferences ?? {}) };
      delete nextArticle[scopeKey];
      return { ...prev, articlePreferences: nextArticle };
    });
    void sendBgMessage<PublicSettings>({
      type: 'SET_SCOPED_PREFERENCE',
      scope,
      scopeKey,
      clear: true,
    })
      .then((updated) => {
        if (!updated || typeof updated !== 'object') return;
        setSettings((prev) => ({
          ...prev,
          ...(updated.sitePreferences !== undefined
            ? { sitePreferences: updated.sitePreferences }
            : {}),
          ...(updated.articlePreferences !== undefined
            ? { articlePreferences: updated.articlePreferences }
            : {}),
        }));
      })
      .catch(() => {});
  };

  const handleRestoreHiddenDockDomain = (domain: string) => {
    const removeStartStorageVersion = storageVersionRef.current;
    setSettings((prev) => ({
      ...prev,
      hiddenDockDomains: prev.hiddenDockDomains.filter((item) => item !== domain),
    }));
    void sendBgMessage<PublicSettings>({
      type: 'SET_DOCK_DOMAIN_HIDDEN',
      domain,
      hidden: false,
    })
      .then((updated) => {
        if (
          updated &&
          Array.isArray(updated.hiddenDockDomains) &&
          (latestExternalFieldsRef.current.hiddenDockDomains?.version ?? 0) <=
            removeStartStorageVersion
        ) {
          setSettings((prev) => ({
            ...prev,
            hiddenDockDomains: updated.hiddenDockDomains,
          }));
        }
      })
      .catch(() => {});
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
    const applyParsedPrice = (fp: string, parsedPrice: ModelPrice | null) => {
      if (parsedPrice) {
        nextCustomModelPricing[fp] = {
          inputPerMillionUsd: parsedPrice.inputPerMillionUsd,
          outputPerMillionUsd: parsedPrice.outputPerMillionUsd,
          ...(parsedPrice.cachedInputPerMillionUsd !== undefined
            ? { cachedInputPerMillionUsd: parsedPrice.cachedInputPerMillionUsd }
            : {}),
          ...(parsedPrice.cacheCreationPerMillionUsd !== undefined
            ? { cacheCreationPerMillionUsd: parsedPrice.cacheCreationPerMillionUsd }
            : {}),
          ...(parsedPrice.reasoningPerMillionUsd !== undefined
            ? { reasoningPerMillionUsd: parsedPrice.reasoningPerMillionUsd }
            : {}),
        };
      } else {
        delete nextCustomModelPricing[fp];
      }
    };
    applyParsedPrice(primaryFp, parsedPrimary.price);

    if (enableFastModel && fastFp !== primaryFp) {
      const parsedFast = parsePriceDraft(fastPriceDraft, '快模型自定义单价');
      if (!parsedFast.ok) {
        setStatusMessage({ kind: 'warn', text: parsedFast.error });
        return;
      }
      applyParsedPrice(fastFp, parsedFast.price);
    }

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
      persistScopedPreferences: settings.persistScopedPreferences ?? true,
      proactiveAssistEnabled: settings.proactiveAssistEnabled ?? false,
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

      const { overrides, keepDirty } = resolveCurrentOverrides(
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
        budgetConfig: normalizeBudgetConfig(saved.budgetConfig),
        ...overrides,
      };
      setSettings((prev) => ({
        ...merged,
        budgetConfig: saved.budgetConfig
          ? normalizeBudgetConfig(saved.budgetConfig)
          : prev.budgetConfig,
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
      setPrimaryApiKeyInput('');
      setPrimaryApiKeyClearRequested(false);
      setFastApiKeyInput('');
      setFastApiKeyClearRequested(false);

      onSettingsChanged?.(merged);
      setStatusMessage({ kind: 'calm', text: '配置已保存并同步到本地请求规则。' });
      void ops.refreshPermissionState();
      void refreshBudgetStatus();
    } catch (err) {
      pendingSaveEchoesRef.current = pendingSaveEchoesRef.current.filter((s) => s !== saveRecord);
      setStatusMessage({
        kind: 'warn',
        text: err instanceof Error ? err.message : '保存失败',
      });
    }
  };

  const saveBudgetConfig = async (next: CostBudgetConfig) => {
    setBudgetNotice(null);
    setSavingBudget(true);
    const normalized = normalizeBudgetConfig(next);
    try {
      const saved = await sendBgMessage<AdminSettingsView>({
        type: 'SAVE_SETTINGS',
        patch: { budgetConfig: normalized },
      });
      const persistedBudget = normalizeBudgetConfig(saved?.budgetConfig ?? normalized);
      if (typeof saved?.profileGeneration === 'number') {
        maxProfileGenerationRef.current = Math.max(
          maxProfileGenerationRef.current,
          saved.profileGeneration,
        );
      }
      setSettings((prev) => ({
        ...prev,
        budgetConfig: persistedBudget,
        profileGeneration: Math.max(
          prev.profileGeneration,
          typeof saved?.profileGeneration === 'number' ? saved.profileGeneration : 0,
        ),
        settingsSyncVersion: Math.max(
          prev.settingsSyncVersion,
          typeof saved?.settingsSyncVersion === 'number' ? saved.settingsSyncVersion : 0,
        ),
      }));
      setBudgetNotice({ kind: 'calm', text: '预算护栏配置已保存。' });
      await refreshBudgetStatus();
    } catch (err) {
      setBudgetNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '保存预算配置失败',
      });
    } finally {
      setSavingBudget(false);
    }
  };

  const resetBudgetCounter = async () => {
    setBudgetNotice(null);
    setResettingBudget(true);
    try {
      const snap = await sendBgMessage<BudgetStatusSnapshot>({
        type: 'RESET_BUDGET_COUNTER',
        scope: 'all',
      });
      if (isBudgetStatusSnapshot(snap)) {
        setBudgetStatus(snap);
      } else {
        await refreshBudgetStatus();
      }
      setBudgetNotice({
        kind: 'calm',
        text: '已重置预算计数（今日与单页硬预算计数均已归零）。',
      });
    } catch (err) {
      setBudgetNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '重置预算计数失败',
      });
    } finally {
      setResettingBudget(false);
    }
  };

  const handleClearUsageLogs = async () => {
    await ops.handleClearUsageLogs();
    await refreshBudgetStatus();
  };

  const selectedPreset = PROVIDER_PRESETS.find((p) => p.id === settings.primaryProvider.id);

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
    ops.permissionState?.primaryProviderOrigin ??
    (primaryUrlCheck.ok ? primaryUrlCheck.originPattern : null);
  const fastUrlCheck = enableFastModel ? validateLlmBaseUrl(fastDraft.baseUrl) : null;
  const displayedFastOrigin =
    ops.permissionState?.fastProviderOrigin ??
    (fastUrlCheck?.ok ? fastUrlCheck.originPattern : null);
  const effectiveAllSitesChecked = Boolean(
    settings.siteAutoAttach.allSites &&
      (ops.permissionState ? ops.permissionState.allSitesGranted : true),
  );
  const enabledSiteOrigins =
    settings.siteAutoAttach.origins.length > 0
      ? settings.siteAutoAttach.origins
      : (ops.permissionState?.enabledSiteOrigins ?? []);

  return {
    settings,
    enableFastModel,
    setEnableFastModel: handleToggleEnableFastModel,
    fastDraft,
    updateFastDraft,
    selectedPreset,
    primaryApiKeyInput,
    primaryApiKeyClearRequested,
    primaryApiKeyPlaceholder,
    primaryOriginChangedWithKey,
    handlePrimaryApiKeyInputChange,
    handleRequestClearPrimaryApiKey,
    handleCancelClearPrimaryApiKey,
    fastApiKeyInput,
    fastApiKeyClearRequested,
    fastApiKeyPlaceholder,
    fastOriginChangedWithKey,
    handleFastApiKeyInputChange,
    handleRequestClearFastApiKey,
    handleCancelClearFastApiKey,
    primaryPriceDraft,
    setPrimaryPriceDraft,
    fastPriceDraft,
    setFastPriceDraft,
    models: ops.models,
    loadingModels: ops.loadingModels,
    testing: ops.testing,
    fastModels: ops.fastModels,
    loadingFastModels: ops.loadingFastModels,
    testingFast: ops.testingFast,
    fastStatusMessage: ops.fastStatusMessage,
    statusMessage,
    applyPreset,
    updatePrimary,
    handleListModels: ops.handleListModels,
    handleTestConnection: ops.handleTestConnection,
    handleSave,
    permissionState: ops.permissionState,
    permissionNotice: ops.permissionNotice,
    displayedPrimaryOrigin,
    displayedFastOrigin,
    effectiveAllSitesChecked,
    enabledSiteOrigins,
    handleAuthorizeProviderOrigin: ops.handleAuthorizeProviderOrigin,
    handleToggleAllSitesAutoAttach: ops.handleToggleAllSitesAutoAttach,
    handleRemoveSiteAutoAttachOrigin: ops.handleRemoveSiteAutoAttachOrigin,
    setShowFloatingDockLocal,
    setTranslationStyleLocal,
    setHighlightKeyPointsLocal,
    updateSettingsFields,
    handlePersistScopedPreferencesChange,
    handleClearScopedPreference,
    handleRestoreHiddenDockDomain,
    cacheCount: ops.cacheCount,
    clearingCache: ops.clearingCache,
    cacheNotice: ops.cacheNotice,
    handleClearCache: ops.handleClearCache,
    usageSummary: ops.usageSummary,
    clearingUsage: ops.clearingUsage,
    usageNotice: ops.usageNotice,
    handleClearUsageLogs,
    budgetStatus,
    savingBudget,
    resettingBudget,
    budgetNotice,
    saveBudgetConfig,
    resetBudgetCounter,
    refreshBudgetStatus,
    commands: ops.commands,
  };
}
