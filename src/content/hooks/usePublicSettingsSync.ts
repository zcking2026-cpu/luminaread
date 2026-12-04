import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { sendBgMessage } from '../../shared/messaging';
import type { RuntimeRequest } from '../../shared/types/messages';
import {
  isValidTranslationStyle,
  normalizeTranslationStyle,
  type BilingualStyle,
  type ContentPublicSettings,
  type PreferenceScope,
  type PreferredPageTranslationMode,
  type TranslationStyle,
} from '../../shared/types/settings';

export interface SetScopedPreferenceParams {
  targetScope: PreferenceScope;
  domain: string;
  pageUrl: string;
  translationStyle: TranslationStyle;
  preferredTranslationMode: PreferredPageTranslationMode;
}

const MAX_SCOPED_ARTICLE_KEY_CHARS = 512;

function isValidPreferenceScope(value: unknown): value is PreferenceScope {
  return value === 'global' || value === 'site' || value === 'article';
}

export type SettingsSyncSource = 'push' | 'rpc';

export interface ApplySettingsOptions {
  expectedSyncVersion?: number;
  skipStyleCallback?: boolean;
  skipWordScan?: boolean;
}

export interface PublicSettingsSyncCallbacks {
  onClearMemoryCache?: () => void;
  onSetBilingualStyle?: (style: BilingualStyle) => void;
  onSetHighlightKeyPoints?: (enabled: boolean) => void;
  onSetTranslationStyle?: (
    style: TranslationStyle,
    options?: { allowLiveFromCacheOnly?: boolean },
  ) => void;
  onSelectionTriggerDisabled?: () => void;
  onDndOrMuteChanged?: (next: ContentPublicSettings) => void;
  onProfileChanged?: () => void;
}

export interface UsePublicSettingsSyncOptions {
  initialSettings: ContentPublicSettings;
  callbacks?: PublicSettingsSyncCallbacks;
  callbacksRef?: MutableRefObject<PublicSettingsSyncCallbacks | undefined>;
}

function normalizeFiniteFloor(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? Math.floor(val) : undefined;
}

/**
 * Manages monotonic public settings synchronization (`settingsSyncVersion` and
 * `profileGeneration` gating), profile-change notifications, and optimistic RPC
 * setters for dock/style/highlight preferences.
 */
export function usePublicSettingsSync({
  initialSettings,
  callbacks,
  callbacksRef,
}: UsePublicSettingsSyncOptions) {
  const [settings, setSettings] = useState<ContentPublicSettings>(initialSettings);
  const settingsRef = useRef<ContentPublicSettings>(settings);
  const settingsSyncVersionRef = useRef<number>(
    normalizeFiniteFloor(initialSettings.settingsSyncVersion) ?? 0,
  );
  const profileVersionRef = useRef<number>(0);
  const localStyleSeqRef = useRef<number>(0);
  const localMountedRef = useRef<boolean>(true);

  useEffect(() => {
    localMountedRef.current = true;
    return () => {
      localMountedRef.current = false;
    };
  }, []);

  const internalCallbacksRef = useRef<PublicSettingsSyncCallbacks | undefined>(callbacks);
  internalCallbacksRef.current = callbacks;

  const commitSettings = useCallback((next: ContentPublicSettings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const applyIncomingSettingsSnapshot = useCallback(
    (
      rawNext: Partial<ContentPublicSettings>,
      source: SettingsSyncSource,
      options?: ApplySettingsOptions,
    ): boolean => {
      const incomingSyncVersion = normalizeFiniteFloor(rawNext.settingsSyncVersion);

      if (
        incomingSyncVersion !== undefined &&
        incomingSyncVersion < settingsSyncVersionRef.current
      ) {
        return false;
      }

      if (source === 'rpc') {
        if (
          options?.expectedSyncVersion !== undefined &&
          settingsSyncVersionRef.current !== options.expectedSyncVersion &&
          (incomingSyncVersion === undefined ||
            incomingSyncVersion <= settingsSyncVersionRef.current)
        ) {
          return false;
        }
        if (
          typeof rawNext.profileGeneration === 'number' &&
          rawNext.profileGeneration < settingsRef.current.profileGeneration
        ) {
          return false;
        }
      } else if (
        typeof rawNext.profileGeneration === 'number' &&
        rawNext.profileGeneration < settingsRef.current.profileGeneration
      ) {
        return false;
      }

      const prev = settingsRef.current;
      const nextSyncVersion =
        incomingSyncVersion !== undefined
          ? Math.max(settingsSyncVersionRef.current, incomingSyncVersion)
          : source === 'push'
            ? settingsSyncVersionRef.current + 1
            : settingsSyncVersionRef.current;

      settingsSyncVersionRef.current = nextSyncVersion;

      const normalizedGen = normalizeFiniteFloor(rawNext.profileGeneration);
      const next: ContentPublicSettings = {
        ...prev,
        ...rawNext,
        settingsSyncVersion: nextSyncVersion,
        profileGeneration:
          normalizedGen !== undefined
            ? Math.max(prev.profileGeneration, normalizedGen)
            : prev.profileGeneration,
        activeProviderFingerprint:
          typeof rawNext.activeProviderFingerprint === 'string'
            ? rawNext.activeProviderFingerprint
            : prev.activeProviderFingerprint,
        activeModelLabel:
          typeof rawNext.activeModelLabel === 'string'
            ? rawNext.activeModelLabel
            : prev.activeModelLabel,
        preferredTranslationMode:
          rawNext.preferredTranslationMode === 'bilingual' ||
          rawNext.preferredTranslationMode === 'chinese' ||
          rawNext.preferredTranslationMode === 'annotated'
            ? rawNext.preferredTranslationMode
            : prev.preferredTranslationMode,
        translationStyle: isValidTranslationStyle(rawNext.translationStyle)
          ? rawNext.translationStyle
          : prev.translationStyle,
        highlightKeyPoints:
          typeof rawNext.highlightKeyPoints === 'boolean'
            ? rawNext.highlightKeyPoints
            : prev.highlightKeyPoints,
        isCurrentDomainMuted:
          typeof rawNext.isCurrentDomainMuted === 'boolean'
            ? rawNext.isCurrentDomainMuted
            : prev.isCurrentDomainMuted,
        isDockHiddenOnCurrentDomain:
          typeof rawNext.isDockHiddenOnCurrentDomain === 'boolean'
            ? rawNext.isDockHiddenOnCurrentDomain
            : prev.isDockHiddenOnCurrentDomain,
        persistScopedPreferences:
          typeof rawNext.persistScopedPreferences === 'boolean'
            ? rawNext.persistScopedPreferences
            : prev.persistScopedPreferences,
        proactiveAssistEnabled:
          typeof rawNext.proactiveAssistEnabled === 'boolean'
            ? rawNext.proactiveAssistEnabled
            : prev.proactiveAssistEnabled,
        effectivePreferenceScope: isValidPreferenceScope(rawNext.effectivePreferenceScope)
          ? rawNext.effectivePreferenceScope
          : prev.effectivePreferenceScope,
        providerConfigGeneration:
          normalizeFiniteFloor(rawNext.providerConfigGeneration) ?? prev.providerConfigGeneration,
        preferenceGeneration:
          normalizeFiniteFloor(rawNext.preferenceGeneration) ?? prev.preferenceGeneration,
      };

      const providerChanged =
        next.activeProviderFingerprint !== prev.activeProviderFingerprint;
      const styleChanged = next.translationStyle !== prev.translationStyle;
      const profileChanged =
        providerChanged ||
        styleChanged ||
        next.profileGeneration !== prev.profileGeneration;

      if (profileChanged) {
        profileVersionRef.current += 1;
      }

      commitSettings(next);

      const cbs = callbacksRef?.current ?? internalCallbacksRef.current;

      if (providerChanged) {
        cbs?.onClearMemoryCache?.();
      }
      if (next.bilingualStyle !== prev.bilingualStyle) {
        cbs?.onSetBilingualStyle?.(next.bilingualStyle);
      }
      if (next.highlightKeyPoints !== prev.highlightKeyPoints) {
        cbs?.onSetHighlightKeyPoints?.(next.highlightKeyPoints);
      }
      if (styleChanged && !options?.skipStyleCallback) {
        cbs?.onSetTranslationStyle?.(next.translationStyle, { allowLiveFromCacheOnly: false });
      }
      if (!next.showSelectionTrigger) {
        cbs?.onSelectionTriggerDisabled?.();
      }

      const dndChanged =
        prev.globalDoNotDisturb !== next.globalDoNotDisturb ||
        prev.isCurrentDomainMuted !== next.isCurrentDomainMuted;

      if (dndChanged && !options?.skipWordScan) {
        cbs?.onDndOrMuteChanged?.(next);
      }

      if (profileChanged) {
        cbs?.onProfileChanged?.();
      }

      return true;
    },
    [callbacksRef, commitSettings],
  );

  const handlePublicSettingsUpdated = useCallback(
    (incoming: ContentPublicSettings): boolean => {
      return applyIncomingSettingsSnapshot(incoming, 'push');
    },
    [applyIncomingSettingsSnapshot],
  );

  const syncPublicSettingsFromBackground = useCallback(
    async (options?: {
      skipWordScan?: boolean;
    }): Promise<{ applied: boolean; settings: ContentPublicSettings | null }> => {
      const reqSyncVersion = settingsSyncVersionRef.current;
      const latest = await sendBgMessage<ContentPublicSettings>({ type: 'GET_PUBLIC_SETTINGS' });
      if (!localMountedRef.current || !latest || typeof latest !== 'object') {
        return { applied: false, settings: null };
      }
      const applied = applyIncomingSettingsSnapshot(latest, 'rpc', {
        expectedSyncVersion: reqSyncVersion,
        skipWordScan: options?.skipWordScan,
      });
      return { applied, settings: latest };
    },
    [applyIncomingSettingsSnapshot],
  );

  const commitOptimisticSettingRpc = useCallback(
    (
      optimisticPatch: Partial<ContentPublicSettings>,
      request: RuntimeRequest,
      extractConfirmedPatch?: (
        updated: ContentPublicSettings,
      ) => Partial<ContentPublicSettings> | null,
    ) => {
      commitSettings({ ...settingsRef.current, ...optimisticPatch });
      const reqSyncVersion = settingsSyncVersionRef.current;
      void sendBgMessage<ContentPublicSettings>(request)
        .then((updated) => {
          if (!localMountedRef.current || !updated || typeof updated !== 'object') return;
          if (extractConfirmedPatch) {
            const confirmedPatch = extractConfirmedPatch(updated);
            if (!confirmedPatch) return;
            if (typeof updated.settingsSyncVersion === 'number') {
              applyIncomingSettingsSnapshot(updated, 'rpc', {
                expectedSyncVersion: reqSyncVersion,
              });
            } else if (settingsSyncVersionRef.current === reqSyncVersion) {
              commitSettings({ ...settingsRef.current, ...confirmedPatch });
            }
          } else if (typeof updated.settingsSyncVersion === 'number') {
            applyIncomingSettingsSnapshot(updated, 'rpc', {
              expectedSyncVersion: reqSyncVersion,
            });
          }
        })
        .catch(() => {});
    },
    [applyIncomingSettingsSnapshot, commitSettings],
  );

  const setPreferredTranslationModeSetting = useCallback(
    (mode: PreferredPageTranslationMode) => {
      const current = settingsRef.current;
      const activeScope =
        current.persistScopedPreferences !== false &&
        (current.effectivePreferenceScope === 'site' ||
          current.effectivePreferenceScope === 'article')
          ? current.effectivePreferenceScope
          : 'global';
      const request: RuntimeRequest =
        activeScope === 'global'
          ? { type: 'SET_PREFERRED_TRANSLATION_MODE', mode }
          : {
              type: 'SET_SCOPED_PREFERENCE',
              scope: activeScope,
              preferredTranslationMode: mode,
            };
      commitOptimisticSettingRpc({ preferredTranslationMode: mode }, request);
    },
    [commitOptimisticSettingRpc],
  );

  const setHighlightKeyPointsSetting = useCallback(
    (enabled: boolean) => {
      const nextEnabled = Boolean(enabled);
      commitOptimisticSettingRpc(
        { highlightKeyPoints: nextEnabled },
        { type: 'SET_HIGHLIGHT_KEY_POINTS', enabled: nextEnabled },
        (updated) =>
          typeof updated.highlightKeyPoints === 'boolean'
            ? { highlightKeyPoints: updated.highlightKeyPoints }
            : null,
      );
    },
    [commitOptimisticSettingRpc],
  );

  const hideDockOnSite = useCallback(
    (domain: string) => {
      if (!domain) return;
      commitOptimisticSettingRpc(
        { isDockHiddenOnCurrentDomain: true },
        { type: 'SET_DOCK_DOMAIN_HIDDEN', domain, hidden: true },
        (updated) =>
          typeof updated.isDockHiddenOnCurrentDomain === 'boolean'
            ? { isDockHiddenOnCurrentDomain: updated.isDockHiddenOnCurrentDomain }
            : null,
      );
    },
    [commitOptimisticSettingRpc],
  );

  const setFloatingDockTopRatio = useCallback(
    (ratio: number) => {
      const clamped = Math.min(0.9, Math.max(0.08, ratio));
      commitOptimisticSettingRpc(
        { floatingDockTopRatio: clamped },
        { type: 'SET_FLOATING_DOCK_TOP_RATIO', ratio: clamped },
        (updated) =>
          typeof updated.floatingDockTopRatio === 'number'
            ? { floatingDockTopRatio: updated.floatingDockTopRatio }
            : null,
      );
    },
    [commitOptimisticSettingRpc],
  );

  const setScopedPreferenceSetting = useCallback(
    async ({
      targetScope,
      domain,
      pageUrl,
      translationStyle,
      preferredTranslationMode,
    }: SetScopedPreferenceParams): Promise<void> => {
      const prevScope: PreferenceScope = settingsRef.current.effectivePreferenceScope ?? 'global';
      if (settingsRef.current.persistScopedPreferences === false && targetScope !== 'global') {
        return;
      }
      const reqSyncVersion = settingsSyncVersionRef.current;
      const siteKey = domain.trim().toLowerCase();
      const articleKey =
        pageUrl.trim() && pageUrl.trim().length <= MAX_SCOPED_ARTICLE_KEY_CHARS
          ? pageUrl.trim()
          : '';

      const requests: RuntimeRequest[] = [];
      if (targetScope === 'article') {
        requests.push({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'article',
          ...(articleKey ? { scopeKey: articleKey } : {}),
          translationStyle,
          preferredTranslationMode,
        });
      } else if (targetScope === 'site') {
        if (prevScope === 'article') {
          requests.push({
            type: 'SET_SCOPED_PREFERENCE',
            scope: 'article',
            ...(articleKey ? { scopeKey: articleKey } : {}),
            clear: true,
          });
        }
        requests.push({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          ...(siteKey ? { scopeKey: siteKey } : {}),
          translationStyle,
          preferredTranslationMode,
        });
      } else {
        if (prevScope === 'article') {
          requests.push({
            type: 'SET_SCOPED_PREFERENCE',
            scope: 'article',
            ...(articleKey ? { scopeKey: articleKey } : {}),
            clear: true,
          });
          requests.push({
            type: 'SET_SCOPED_PREFERENCE',
            scope: 'site',
            ...(siteKey ? { scopeKey: siteKey } : {}),
            clear: true,
          });
        } else if (prevScope === 'site') {
          requests.push({
            type: 'SET_SCOPED_PREFERENCE',
            scope: 'site',
            ...(siteKey ? { scopeKey: siteKey } : {}),
            clear: true,
          });
        } else {
          requests.push({
            type: 'SET_SCOPED_PREFERENCE',
            scope: 'global',
            translationStyle,
            preferredTranslationMode,
          });
        }
      }

      let latestUpdated: ContentPublicSettings | null = null;
      try {
        for (const req of requests) {
          const updated = await sendBgMessage<ContentPublicSettings>(req);
          if (updated && typeof updated === 'object') {
            latestUpdated = updated;
          }
        }
      } catch {
        return;
      }

      if (!localMountedRef.current) return;
      if (latestUpdated && typeof latestUpdated.settingsSyncVersion === 'number') {
        applyIncomingSettingsSnapshot(latestUpdated, 'rpc', {
          expectedSyncVersion: reqSyncVersion,
        });
      } else if (settingsSyncVersionRef.current === reqSyncVersion) {
        commitSettings({
          ...settingsRef.current,
          ...(latestUpdated ?? {}),
          effectivePreferenceScope: isValidPreferenceScope(latestUpdated?.effectivePreferenceScope)
            ? latestUpdated.effectivePreferenceScope
            : targetScope,
        });
      }
    },
    [applyIncomingSettingsSnapshot, commitSettings],
  );

  const commitTranslationStyleRpc = useCallback(
    async (
      nextStyle: TranslationStyle,
      isPageStillCurrent: () => boolean,
    ): Promise<TranslationStyle | null> => {
      const reqSyncVersion = settingsSyncVersionRef.current;
      const seq = (localStyleSeqRef.current += 1);
      const current = settingsRef.current;
      const activeScope =
        current.persistScopedPreferences !== false &&
        (current.effectivePreferenceScope === 'site' ||
          current.effectivePreferenceScope === 'article')
          ? current.effectivePreferenceScope
          : 'global';

      let committed: ContentPublicSettings;
      try {
        committed = await sendBgMessage<ContentPublicSettings>(
          activeScope === 'global'
            ? {
                type: 'SET_TRANSLATION_STYLE',
                style: nextStyle,
              }
            : {
                type: 'SET_SCOPED_PREFERENCE',
                scope: activeScope,
                translationStyle: nextStyle,
              },
        );
      } catch {
        // Never start an uncommitted live session when settings persistence fails (F-003)
        return null;
      }

      if (
        !localMountedRef.current ||
        !isPageStillCurrent() ||
        localStyleSeqRef.current !== seq ||
        !committed ||
        typeof committed !== 'object'
      ) {
        return null;
      }

      const committedSyncVersion =
        normalizeFiniteFloor(committed.settingsSyncVersion) ??
        settingsRef.current.settingsSyncVersion;
      const committedStyle: TranslationStyle = normalizeTranslationStyle(
        committed.translationStyle,
      );
      const committedGen =
        normalizeFiniteFloor(committed.profileGeneration) ??
        settingsRef.current.profileGeneration;
      const currentGen = settingsRef.current.profileGeneration;
      const currentSyncVersion = settingsSyncVersionRef.current;
      const syncUnchanged = currentSyncVersion === reqSyncVersion;
      const matchesObservedCurrent =
        currentGen === committedGen &&
        settingsRef.current.translationStyle === committedStyle &&
        committedSyncVersion >= currentSyncVersion;

      // Apply freshness guard to BOTH settings assignment AND live authorization (F-003)
      if (
        committedGen < currentGen ||
        committedSyncVersion < currentSyncVersion ||
        (!syncUnchanged && !matchesObservedCurrent)
      ) {
        return null;
      }

      if (syncUnchanged) {
        const applied = applyIncomingSettingsSnapshot(
          {
            ...committed,
            settingsSyncVersion: committedSyncVersion,
            translationStyle: committedStyle,
            profileGeneration: committedGen,
          },
          'rpc',
          {
            expectedSyncVersion: reqSyncVersion,
            skipStyleCallback: true,
          },
        );
        if (!applied) {
          return null;
        }
      }

      return committedStyle;
    },
    [applyIncomingSettingsSnapshot],
  );

  return {
    settings,
    settingsRef,
    settingsSyncVersionRef,
    profileVersionRef,
    applyIncomingSettingsSnapshot,
    handlePublicSettingsUpdated,
    syncPublicSettingsFromBackground,
    setPreferredTranslationModeSetting,
    setHighlightKeyPointsSetting,
    hideDockOnSite,
    setFloatingDockTopRatio,
    setScopedPreferenceSetting,
    commitTranslationStyleRpc,
  };
}
