import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../shared/messaging';
import type {
  PageStateResponse,
  PageTranslationMode,
  PermissionStateSnapshot,
} from '../shared/types/messages';
import {
  DEFAULT_PUBLIC_SETTINGS,
  PUBLIC_SETTINGS_STORAGE_KEY,
  TRANSLATION_STYLE_OPTIONS,
  isValidTranslationStyle,
  type AdminSettingsView,
  type PreferredPageTranslationMode,
  type PublicSettings,
  type TranslationStyle,
} from '../shared/types/settings';
import { getExtensionsShortcutsUrl, isRestrictedExtensionPageUrl } from '../shared/utils/browser';
import { formatPricingCostLabel, formatTokenCount } from '../shared/utils/pricing';
import { normalizeOriginPattern } from '../shared/validation/url-security';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../shared/types/usage';

const DEFAULT_ADMIN_SETTINGS: AdminSettingsView = {
  ...DEFAULT_PUBLIC_SETTINGS,
  activeProviderFingerprint: '',
  activeModelLabel: DEFAULT_PUBLIC_SETTINGS.primaryProvider.model || '未配置模型',
  storageAccessRestricted: true,
};

interface Stats {
  wordCount: number;
  senseCount: number;
  sentenceCount: number;
  dueSentenceCount: number;
  dueWordCount?: number;
  conceptCount?: number;
}

function getUsageSourceLabel(source: PageUsageSummary['usageSource']): string | null {
  switch (source) {
    case 'api':
      return '实测';
    case 'estimated':
      return '估算';
    case 'mixed':
      return '混合';
    case 'none':
    default:
      return null;
  }
}

function isRestrictedUrl(url?: string): boolean {
  return isRestrictedExtensionPageUrl(url);
}

function isPermissionStateSnapshot(value: unknown): value is PermissionStateSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'hasActiveTabSitePermission' in value &&
    'allSitesEnabled' in value
  );
}

function mergeAdminSettings(
  prev: AdminSettingsView,
  incoming: Partial<AdminSettingsView> | Partial<PublicSettings>,
): AdminSettingsView {
  const mergedPrimary = incoming.primaryProvider
    ? { ...prev.primaryProvider, ...incoming.primaryProvider }
    : prev.primaryProvider;
  const mergedFast =
    incoming.fastTranslationProvider === undefined
      ? prev.fastTranslationProvider
      : incoming.fastTranslationProvider;
  const effectiveProvider = mergedFast ?? mergedPrimary;
  const nextAsAdmin = incoming as Partial<AdminSettingsView>;
  const activeModelLabel =
    typeof nextAsAdmin.activeModelLabel === 'string' && nextAsAdmin.activeModelLabel.trim()
      ? nextAsAdmin.activeModelLabel
      : effectiveProvider.model?.trim() || mergedPrimary.model?.trim() || '未配置模型';

  return {
    ...prev,
    ...incoming,
    primaryProvider: mergedPrimary,
    fastTranslationProvider: mergedFast,
    mutedDomains: Array.isArray(incoming.mutedDomains) ? incoming.mutedDomains : prev.mutedDomains,
    hiddenDockDomains: Array.isArray(incoming.hiddenDockDomains)
      ? incoming.hiddenDockDomains
      : prev.hiddenDockDomains,
    translationStyle: isValidTranslationStyle(incoming.translationStyle)
      ? incoming.translationStyle
      : prev.translationStyle,
    highlightKeyPoints:
      typeof incoming.highlightKeyPoints === 'boolean'
        ? incoming.highlightKeyPoints
        : prev.highlightKeyPoints,
    persistScopedPreferences:
      typeof incoming.persistScopedPreferences === 'boolean'
        ? incoming.persistScopedPreferences
        : prev.persistScopedPreferences,
    sitePreferences:
      incoming.sitePreferences && typeof incoming.sitePreferences === 'object'
        ? incoming.sitePreferences
        : prev.sitePreferences,
    articlePreferences:
      incoming.articlePreferences && typeof incoming.articlePreferences === 'object'
        ? incoming.articlePreferences
        : prev.articlePreferences,
    proactiveAssistEnabled:
      typeof incoming.proactiveAssistEnabled === 'boolean'
        ? incoming.proactiveAssistEnabled
        : prev.proactiveAssistEnabled,
    siteAutoAttach: incoming.siteAutoAttach
      ? {
          allSites:
            typeof incoming.siteAutoAttach.allSites === 'boolean'
              ? incoming.siteAutoAttach.allSites
              : prev.siteAutoAttach.allSites,
          origins: Array.isArray(incoming.siteAutoAttach.origins)
            ? incoming.siteAutoAttach.origins
            : prev.siteAutoAttach.origins,
        }
      : prev.siteAutoAttach,
    activeProviderFingerprint:
      typeof nextAsAdmin.activeProviderFingerprint === 'string'
        ? nextAsAdmin.activeProviderFingerprint
        : prev.activeProviderFingerprint,
    activeModelLabel,
    storageAccessRestricted:
      typeof nextAsAdmin.storageAccessRestricted === 'boolean'
        ? nextAsAdmin.storageAccessRestricted
        : prev.storageAccessRestricted,
  };
}

export function PopupApp() {
  const [settings, setSettings] = useState<AdminSettingsView>(DEFAULT_ADMIN_SETTINGS);
  const settingsVersionRef = useRef<number>(0);
  const [stats, setStats] = useState<Stats>({
    wordCount: 0,
    senseCount: 0,
    sentenceCount: 0,
    dueSentenceCount: 0,
    dueWordCount: 0,
    conceptCount: 0,
  });
  const [retranslating, setRetranslating] = useState(false);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [, setContentMounted] = useState(false);
  const contentMountedRef = useRef(false);
  const [permissionState, setPermissionState] = useState<PermissionStateSnapshot | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>('off');
  const [domain, setDomain] = useState('');
  const [pageUrl, setPageUrl] = useState('');
  const [isCacheOnlyRestored, setIsCacheOnlyRestored] = useState(false);
  const [uncachedRestoredCount, setUncachedRestoredCount] = useState(0);
  const [pageUsage, setPageUsage] = useState<PageUsageSummary>(() => createEmptyPageUsageSummary());
  const [shortcuts, setShortcuts] = useState<Array<{ name: string; shortcut: string }>>([]);

  const applyGuardedSettingsResponse = useCallback(
    (next: PublicSettings | AdminSettingsView, reqVersion: number) => {
      if (settingsVersionRef.current !== reqVersion) return;
      setSettings((prev) => mergeAdminSettings(prev, next));
    },
    [],
  );

  const refreshPermissionState = useCallback(async (tabId?: number) => {
    try {
      const snap = await sendBgMessage<PermissionStateSnapshot>({
        type: 'GET_PERMISSION_STATE',
        ...(tabId !== undefined ? { targetTabId: tabId } : {}),
      });
      if (isPermissionStateSnapshot(snap)) {
        setPermissionState(snap);
      }
    } catch {
      // ignore transient permission snapshot errors
    }
  }, []);

  const ensureContentMounted = useCallback(async (tabId: number): Promise<boolean> => {
    if (contentMountedRef.current) return true;
    if (typeof chrome === 'undefined' || typeof chrome.scripting?.executeScript !== 'function') {
      return false;
    }
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['content.js'],
    });
    contentMountedRef.current = true;
    setContentMounted(true);
    return true;
  }, []);

  // Subscribe to chrome.storage.onChanged BEFORE firing the initial GET_ADMIN_SETTINGS load (F-012)
  useEffect(() => {
    const handleStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'local') return;
      const rawNew = changes[PUBLIC_SETTINGS_STORAGE_KEY]?.newValue as
        | Partial<PublicSettings>
        | undefined;
      if (!rawNew || typeof rawNew !== 'object') return;
      settingsVersionRef.current += 1;
      setSettings((prev) => mergeAdminSettings(prev, rawNew));
    };

    const hasStorageEvents =
      typeof chrome !== 'undefined' && Boolean(chrome.storage?.onChanged?.addListener);
    if (hasStorageEvents) {
      chrome.storage.onChanged.addListener(handleStorageChange);
    }

    const mountSettingsVersion = settingsVersionRef.current;

    void (async () => {
      try {
        const [loadedSettings, loadedStats] = await Promise.all([
          sendBgMessage<AdminSettingsView>({ type: 'GET_ADMIN_SETTINGS' }),
          sendBgMessage<Stats>({ type: 'GET_STATS' }),
        ]);
        applyGuardedSettingsResponse(loadedSettings, mountSettingsVersion);
        setStats(loadedStats);
      } catch {
        // ignore
      }

      if (typeof chrome !== 'undefined' && chrome.commands?.getAll) {
        try {
          const cmds = await chrome.commands.getAll();
          setShortcuts(
            cmds
              .filter((c) => c.name === 'open-dialog-bubble' || c.name === 'toggle-bilingual')
              .map((c) => ({ name: c.name ?? '', shortcut: c.shortcut || '未设置' })),
          );
        } catch {
          // ignore
        }
      }

      if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab?.id || isRestrictedUrl(tab.url)) {
            setRestricted(true);
            contentMountedRef.current = false;
            setContentMounted(false);
            return;
          }
          setActiveTabId(tab.id);
          try {
            const urlObj = new URL(tab.url!);
            setDomain(urlObj.hostname.toLowerCase());
          } catch {
            // ignore
          }

          let resolvedPageUrl = tab.url ?? '';
          setPageUrl(resolvedPageUrl);

          const permPromise = refreshPermissionState(tab.id);

          try {
            const state = (await chrome.tabs.sendMessage(tab.id, {
              type: 'GET_PAGE_STATE',
            })) as PageStateResponse | undefined;
            if (state) {
              contentMountedRef.current = true;
              setContentMounted(true);
              setTranslationMode(
                state.translationMode ?? (state.bilingualEnabled ? 'bilingual' : 'off'),
              );
              if (state.domain) setDomain(state.domain.toLowerCase());
              if (state.pageUrl) resolvedPageUrl = state.pageUrl;
              setPageUrl(resolvedPageUrl);
              setIsCacheOnlyRestored(Boolean(state.isCacheOnlyRestored));
              setUncachedRestoredCount(
                typeof state.uncachedRestoredCount === 'number' ? state.uncachedRestoredCount : 0,
              );
            } else {
              contentMountedRef.current = false;
              setContentMounted(false);
              setTranslationMode('off');
            }
          } catch {
            // Normal http(s) page without pre-injected content script (MV3 Option A on-demand injection)
            contentMountedRef.current = false;
            setContentMounted(false);
            setTranslationMode('off');
            setIsCacheOnlyRestored(false);
            setUncachedRestoredCount(0);
          }

          if (resolvedPageUrl) {
            setPageUrl(resolvedPageUrl);
            try {
              const usage = await sendBgMessage<PageUsageSummary>({
                type: 'GET_PAGE_USAGE',
                pageUrl: resolvedPageUrl,
                targetTabId: tab.id,
              });
              setPageUsage(usage ?? createEmptyPageUsageSummary(resolvedPageUrl));
            } catch {
              setPageUsage(createEmptyPageUsageSummary(resolvedPageUrl));
            }
          }

          await permPromise;
        } catch {
          setRestricted(true);
        }
      }
    })();

    return () => {
      if (hasStorageEvents) {
        chrome.storage.onChanged.removeListener(handleStorageChange);
      }
    };
  }, [applyGuardedSettingsResponse, refreshPermissionState]);

  const isDomainMuted = domain ? settings.mutedDomains.includes(domain) : false;
  const isDockDomainHidden = domain ? settings.hiddenDockDomains.includes(domain) : false;
  const currentSitePreference = domain ? settings.sitePreferences?.[domain] : undefined;
  const hasSitePreference = Boolean(
    currentSitePreference &&
      (currentSitePreference.translationStyle !== undefined ||
        currentSitePreference.preferredTranslationMode !== undefined),
  );

  const activeTabOriginPattern =
    permissionState?.activeTabOrigin ?? normalizeOriginPattern(pageUrl);
  const allSitesEffective = Boolean(
    settings.siteAutoAttach.allSites &&
      (permissionState ? permissionState.allSitesGranted : true),
  );
  const siteOriginEnabled = Boolean(
    activeTabOriginPattern &&
      (settings.siteAutoAttach.origins.includes(activeTabOriginPattern) ||
        permissionState?.enabledSiteOrigins.includes(activeTabOriginPattern)),
  );
  const isSiteAutoAttachOn = Boolean(
    allSitesEffective ||
      (siteOriginEnabled && (permissionState ? permissionState.hasActiveTabSitePermission : true)),
  );
  const showAllSitesUpgradeBanner = Boolean(
    !restricted &&
      permissionState?.hasStoredPageCache &&
      !permissionState.allSitesEnabled &&
      !settings.siteAutoAttach.allSites &&
      !permissionState.hasActiveTabSitePermission,
  );

  const handleSelectTranslationMode = async (mode: PageTranslationMode) => {
    if (!activeTabId || restricted) return;
    setActionNotice(null);

    if (mode === 'off' && !contentMountedRef.current) {
      setTranslationMode('off');
      setIsCacheOnlyRestored(false);
      setUncachedRestoredCount(0);
      return;
    }

    try {
      if (!contentMountedRef.current) {
        const mounted = await ensureContentMounted(activeTabId);
        if (!mounted) {
          setActionNotice('当前页面暂不支持按需注入翻译脚本，请刷新页面后重试。');
          return;
        }
      }

      let res: { ok?: boolean; mode?: PageTranslationMode } | undefined;
      try {
        res = (await chrome.tabs.sendMessage(activeTabId, {
          type: 'SET_TRANSLATION_MODE',
          mode,
        })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      } catch {
        // Recover if page navigated after mount while popup stayed open
        contentMountedRef.current = false;
        setContentMounted(false);
        if (mode === 'off') {
          setTranslationMode('off');
          return;
        }
        const remounted = await ensureContentMounted(activeTabId);
        if (!remounted) {
          setActionNotice('无法连接当前页面翻译脚本，请刷新页面后重试。');
          return;
        }
        res = (await chrome.tabs.sendMessage(activeTabId, {
          type: 'SET_TRANSLATION_MODE',
          mode,
        })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      }

      setTranslationMode(res?.mode ?? mode);
      setIsCacheOnlyRestored(false);
      setUncachedRestoredCount(0);
    } catch {
      contentMountedRef.current = false;
      setContentMounted(false);
      setActionNotice('无法在当前页面启动翻译，请刷新页面后重试。');
      return;
    }

    if (mode === 'bilingual' || mode === 'chinese' || mode === 'annotated') {
      const reqVersion = settingsVersionRef.current;
      try {
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_PREFERRED_TRANSLATION_MODE',
          mode,
        });
        applyGuardedSettingsResponse(next, reqVersion);
      } catch {
        // Ignore transient background wake errors
      }
    }
  };

  const handleToggleSiteAutoAttach = async () => {
    if (!activeTabOriginPattern || restricted) return;
    setActionNotice(null);

    if (allSitesEffective) {
      const reqVersion = settingsVersionRef.current;
      try {
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_SITE_AUTO_ATTACH',
          allSites: false,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        if (!siteOriginEnabled) {
          contentMountedRef.current = false;
          setContentMounted(false);
          setTranslationMode('off');
        }
        setPermissionState((prev) =>
          prev
            ? {
                ...prev,
                allSitesEnabled: false,
              }
            : prev,
        );
        await refreshPermissionState(activeTabId ?? undefined);
      } catch {
        setActionNotice('更新全局自动开启状态失败，请重试。');
      }
      return;
    }

    if (!isSiteAutoAttachOn) {
      // Request Chrome host permission directly from the user click gesture!
      if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
        try {
          const granted = await chrome.permissions.request({
            origins: [activeTabOriginPattern],
          });
          if (!granted) {
            setActionNotice('未授予当前站点权限，仍可通过上方按钮按需翻译当前页。');
            return;
          }
        } catch {
          setActionNotice('申请当前站点权限失败，请重试。');
          return;
        }
      }

      const reqVersion = settingsVersionRef.current;
      try {
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_SITE_AUTO_ATTACH',
          origin: activeTabOriginPattern,
          enabled: true,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        setPermissionState((prev) =>
          prev
            ? {
                ...prev,
                hasActiveTabSitePermission: true,
                enabledSiteOrigins: Array.from(
                  new Set([...prev.enabledSiteOrigins, activeTabOriginPattern]),
                ),
              }
            : prev,
        );
        if (!contentMountedRef.current && activeTabId !== null) {
          try {
            await ensureContentMounted(activeTabId);
          } catch {
            // Best-effort immediate attach on current tab
          }
        }
        await refreshPermissionState(activeTabId ?? undefined);
      } catch {
        setActionNotice('保存当前站点自动开启设置失败，请重试。');
      }
      return;
    }

    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        origin: activeTabOriginPattern,
        enabled: false,
      });
      applyGuardedSettingsResponse(next, reqVersion);
      contentMountedRef.current = false;
      setContentMounted(false);
      setTranslationMode('off');
      setPermissionState((prev) =>
        prev
          ? {
              ...prev,
              enabledSiteOrigins: prev.enabledSiteOrigins.filter(
                (o) => o !== activeTabOriginPattern,
              ),
            }
          : prev,
      );
      await refreshPermissionState(activeTabId ?? undefined);
    } catch {
      setActionNotice('关闭当前站点自动开启失败，请重试。');
    }
  };

  const handleEnableAllSitesAutoRestore = async () => {
    setActionNotice(null);
    if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
      try {
        const granted = await chrome.permissions.request({
          origins: ['http://*/*', 'https://*/*'],
        });
        if (!granted) {
          setActionNotice('未授予全部网页权限，你仍可按站点单独授权或点击翻译。');
          return;
        }
      } catch {
        setActionNotice('申请全部网页权限失败，请重试。');
        return;
      }
    }

    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        allSites: true,
      });
      applyGuardedSettingsResponse(next, reqVersion);
      setPermissionState((prev) =>
        prev
          ? {
              ...prev,
              allSitesGranted: true,
              allSitesEnabled: true,
              hasActiveTabSitePermission: true,
            }
          : prev,
      );
      if (!contentMountedRef.current && activeTabId !== null) {
        try {
          await ensureContentMounted(activeTabId);
        } catch {
          // Best-effort attach
        }
      }
      await refreshPermissionState(activeTabId ?? undefined);
    } catch {
      setActionNotice('启用全部网页自动恢复失败，请重试。');
    }
  };

  const handleSelectTranslationStyle = async (style: TranslationStyle) => {
    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<PublicSettings>({
        type: 'SET_TRANSLATION_STYLE',
        style,
      });
      applyGuardedSettingsResponse(next, reqVersion);
    } catch {
      // Ignore transient background wake errors
    }
  };

  const handleToggleHighlightKeyPoints = async () => {
    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<PublicSettings>({
        type: 'SET_HIGHLIGHT_KEY_POINTS',
        enabled: !settings.highlightKeyPoints,
      });
      applyGuardedSettingsResponse(next, reqVersion);
    } catch {
      // Ignore transient background wake errors
    }
  };

  const handleContinueLiveTranslation = async () => {
    if (!activeTabId || restricted || !pageUrl) return;
    try {
      const res = (await chrome.tabs.sendMessage(activeTabId, {
        type: 'CONTINUE_LIVE_TRANSLATION',
        expectedPageUrl: pageUrl,
      })) as { ok?: boolean } | undefined;
      if (res?.ok) {
        setIsCacheOnlyRestored(false);
        setUncachedRestoredCount(0);
      }
    } catch {
      // Ignore transient tab messaging errors
    }
  };

  const handleRetranslatePage = async () => {
    if (!activeTabId || restricted || !pageUrl || retranslating) return;
    setActionNotice(null);
    setRetranslating(true);
    try {
      await sendBgMessage({
        type: 'CLEAR_PAGE_TRANSLATION_CACHE',
        pageUrl,
        expectedPageUrl: pageUrl,
        translationStyle: settings.translationStyle,
        ...(settings.activeProviderFingerprint
          ? { expectedProviderFingerprint: settings.activeProviderFingerprint }
          : {}),
        expectedProfileGeneration: settings.profileGeneration,
        targetTabId: activeTabId,
      });
    } catch {
      setActionNotice('清除本页缓存失败，请重试。');
      setRetranslating(false);
      return;
    }

    const targetMode: PreferredPageTranslationMode =
      translationMode === 'off' ? settings.preferredTranslationMode : translationMode;

    try {
      if (!contentMountedRef.current) {
        const mounted = await ensureContentMounted(activeTabId);
        if (!mounted) {
          setActionNotice('已清除本页缓存，但无法连接当前页面脚本，请刷新页面后重试。');
          return;
        }
      }

      const activateFresh = async () => {
        if (translationMode !== 'off') {
          await chrome.tabs.sendMessage(activeTabId, {
            type: 'SET_TRANSLATION_MODE',
            mode: 'off',
          });
        }
        return (await chrome.tabs.sendMessage(activeTabId, {
          type: 'SET_TRANSLATION_MODE',
          mode: targetMode,
        })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      };

      let res: { ok?: boolean; mode?: PageTranslationMode } | undefined;
      try {
        res = await activateFresh();
      } catch {
        contentMountedRef.current = false;
        setContentMounted(false);
        const remounted = await ensureContentMounted(activeTabId);
        if (!remounted) {
          setActionNotice('已清除本页缓存，但无法连接当前页面翻译脚本，请刷新页面后重试。');
          return;
        }
        res = (await chrome.tabs.sendMessage(activeTabId, {
          type: 'SET_TRANSLATION_MODE',
          mode: targetMode,
        })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      }

      setTranslationMode(res?.mode ?? targetMode);
      setIsCacheOnlyRestored(false);
      setUncachedRestoredCount(0);
      setActionNotice('已清除本页缓存并重新开始翻译。');
    } catch {
      contentMountedRef.current = false;
      setContentMounted(false);
      setActionNotice('已清除本页缓存，但重新启动翻译失败，请刷新页面后重试。');
    } finally {
      setRetranslating(false);
    }
  };

  const handleToggleSitePreference = async () => {
    if (!domain || restricted || settings.persistScopedPreferences === false) return;
    setActionNotice(null);
    const reqVersion = settingsVersionRef.current;
    try {
      if (hasSitePreference) {
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          scopeKey: domain,
          clear: true,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        setActionNotice(`已清除 ${domain} 的本站偏好，恢复跟随全局设置。`);
      } else {
        const effectivePreferredMode: PreferredPageTranslationMode =
          translationMode === 'off' ? settings.preferredTranslationMode : translationMode;
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          scopeKey: domain,
          translationStyle: settings.translationStyle,
          preferredTranslationMode: effectivePreferredMode,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        setActionNotice(`已将当前风格与模式固定为 ${domain} 的本站偏好。`);
      }
    } catch {
      setActionNotice('保存本站偏好失败，请重试。');
    }
  };

  const handleToggleFloatingDock = async () => {
    const reqVersion = settingsVersionRef.current;
    try {
      if (!settings.showFloatingDock) {
        const next = await sendBgMessage<PublicSettings>({
          type: 'SET_SHOW_FLOATING_DOCK',
          show: true,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        return;
      }
      if (!domain) return;
      const next = await sendBgMessage<PublicSettings>({
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain,
        hidden: !isDockDomainHidden,
        ...(activeTabId !== null ? { targetTabId: activeTabId } : {}),
      });
      applyGuardedSettingsResponse(next, reqVersion);
    } catch {
      // Ignore transient background wake errors
    }
  };

  const handleToggleDomainMute = async () => {
    if (!domain) return;
    setActionNotice(null);
    const reqVersion = settingsVersionRef.current;
    const nextMuted = isDomainMuted
      ? settings.mutedDomains.filter((d) => d !== domain)
      : [...settings.mutedDomains, domain];
    try {
      const next = await sendBgMessage<AdminSettingsView>({
        type: 'SAVE_SETTINGS',
        patch: { mutedDomains: nextMuted },
      });
      applyGuardedSettingsResponse(next, reqVersion);
      if (activeTabId && !restricted && contentMountedRef.current) {
        await chrome.tabs.sendMessage(activeTabId, { type: 'REFRESH_WORD_SCAN' }).catch(() => {});
      }
    } catch {
      setActionNotice('更新本站点旧词重遇静音状态失败，请重试。');
    }
  };

  const handleToggleGlobalDnd = async () => {
    setActionNotice(null);
    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<AdminSettingsView>({
        type: 'SAVE_SETTINGS',
        patch: { globalDoNotDisturb: !settings.globalDoNotDisturb },
      });
      applyGuardedSettingsResponse(next, reqVersion);
      if (activeTabId && !restricted && contentMountedRef.current) {
        await chrome.tabs.sendMessage(activeTabId, { type: 'REFRESH_WORD_SCAN' }).catch(() => {});
      }
    } catch {
      setActionNotice('更新全局安静勿扰状态失败，请重试。');
    }
  };

  const openBubbleShortcut =
    shortcuts.find((s) => s.name === 'open-dialog-bubble')?.shortcut ?? 'Alt+Q';
  const toggleBilingualShortcut =
    shortcuts.find((s) => s.name === 'toggle-bilingual')?.shortcut ?? 'Alt+T';
  const activeProvider = settings.fastTranslationProvider ?? settings.primaryProvider;
  const modelPillLabel =
    settings.activeModelLabel || activeProvider.model || settings.primaryProvider.model || '未配置模型';
  const usageSourceLabel = getUsageSourceLabel(pageUsage.usageSource);
  const dueWordCount = typeof stats.dueWordCount === 'number' ? stats.dueWordCount : 0;
  const conceptCount = typeof stats.conceptCount === 'number' ? stats.conceptCount : 0;

  return (
    <div className="popup-shell" data-theme={settings.theme}>
      <header className="popup-header">
        <div className="popup-brand">
          <span className="popup-dot" />
          <span>LuminaRead</span>
        </div>
        <span className="popup-model-pill" title={activeProvider.baseUrl}>
          {modelPillLabel}
        </span>
      </header>

      {restricted ? (
        <div className="popup-notice">
          当前浏览器内置页面暂不支持划词和双语翻译，可直接进入安静书房复习或配置模型。
        </div>
      ) : (
        <section className="popup-controls">
          {showAllSitesUpgradeBanner && (
            <div className="popup-upgrade-banner">
              <span className="popup-upgrade-text">
                检测到已有历史译文缓存：现已改为按需授权模式，可一键开启全部网页自动恢复与悬浮球。
              </span>
              <button
                type="button"
                className="popup-upgrade-btn"
                onClick={() => void handleEnableAllSitesAutoRestore()}
              >
                在所有网页启用自动恢复
              </button>
            </div>
          )}

          <div className="popup-mode-card">
            <div className="popup-mode-head">
              <span>页面翻译</span>
              <span className="popup-toggle-meta">{toggleBilingualShortcut}</span>
            </div>
            <div
              className="popup-segmented"
              role="group"
              aria-label="页面翻译模式"
              style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}
            >
              {(
                [
                  { mode: 'off', label: '原文' },
                  { mode: 'bilingual', label: '双语' },
                  { mode: 'chinese', label: '纯中文' },
                  { mode: 'annotated', label: '注释阅读' },
                ] as const
              ).map((item) => {
                const active = translationMode === item.mode;
                return (
                  <button
                    key={item.mode}
                    type="button"
                    className={`popup-segment-btn ${active ? 'popup-segment-btn--active' : ''}`}
                    aria-pressed={active}
                    onClick={() => void handleSelectTranslationMode(item.mode)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {actionNotice && <div className="popup-inline-notice">{actionNotice}</div>}

          <div className="popup-pref-row">
            <span>译文风格</span>
            <div
              className="popup-mini-seg"
              role="group"
              aria-label="译文风格"
              style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}
            >
              {TRANSLATION_STYLE_OPTIONS.map((item) => {
                const active = settings.translationStyle === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    className={`popup-mini-btn ${active ? 'popup-mini-btn--active' : ''}`}
                    title={item.description}
                    aria-pressed={active}
                    onClick={() => void handleSelectTranslationStyle(item.value)}
                  >
                    {item.shortLabel}
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            className={`popup-toggle ${settings.highlightKeyPoints ? 'popup-toggle--on' : ''}`}
            aria-pressed={settings.highlightKeyPoints}
            onClick={() => void handleToggleHighlightKeyPoints()}
          >
            <span>译文重点标记</span>
            <span className="popup-toggle-meta">
              {settings.highlightKeyPoints ? '已开启' : '已关闭'}
            </span>
          </button>

          {isCacheOnlyRestored && uncachedRestoredCount > 0 && (
            <button
              type="button"
              className="popup-continue-btn"
              onClick={() => void handleContinueLiveTranslation()}
            >
              继续翻译剩余 {uncachedRestoredCount} 段
            </button>
          )}

          <div className="popup-usage-card" aria-label="本页用量">
            <div className="popup-usage-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span>本页用量</span>
                {usageSourceLabel && (
                  <span
                    className="popup-model-pill"
                    style={{ padding: '0 6px', fontSize: 10.5 }}
                  >
                    {usageSourceLabel}
                  </span>
                )}
              </span>
              <span className="popup-usage-cost">
                {formatPricingCostLabel(pageUsage.estimatedCostUsd, pageUsage.pricingStatus)}
              </span>
            </div>
            <div className="popup-usage-metrics">
              <span>{formatTokenCount(pageUsage.totalTokens)} tok</span>
              <span>缓存命中 {pageUsage.cacheHitCount} 段</span>
            </div>
            {pageUsage.unknownOutcomeCount > 0 && (
              <div className="popup-inline-notice" style={{ marginTop: 4 }}>
                含 {pageUsage.unknownOutcomeCount} 次中断估算
              </div>
            )}
          </div>

          <button
            type="button"
            className="popup-toggle"
            disabled={!pageUrl || retranslating}
            onClick={() => void handleRetranslatePage()}
          >
            <span>{retranslating ? '正在清缓存并重译…' : '清本页缓存并重译'}</span>
            <span className="popup-toggle-meta">刷新译文</span>
          </button>

          {domain && settings.persistScopedPreferences !== false && (
            <button
              type="button"
              className={`popup-toggle ${hasSitePreference ? 'popup-toggle--on' : ''}`}
              aria-pressed={hasSitePreference}
              onClick={() => void handleToggleSitePreference()}
            >
              <span>本站偏好</span>
              <span className="popup-toggle-meta">
                {hasSitePreference ? '已固定 · 点此恢复全局' : '固定当前风格/模式'}
              </span>
            </button>
          )}

          {activeTabOriginPattern && (
            <button
              type="button"
              className={`popup-toggle ${isSiteAutoAttachOn ? 'popup-toggle--on' : ''}`}
              aria-pressed={isSiteAutoAttachOn}
              onClick={() => void handleToggleSiteAutoAttach()}
            >
              <span>此站点自动开启悬浮球与重遇</span>
              <span className="popup-toggle-meta">
                {allSitesEffective
                  ? '全站已开启 · 点此关闭'
                  : isSiteAutoAttachOn
                    ? '已授权 · 自动开启'
                    : '授权当前站点'}
              </span>
            </button>
          )}

          <button
            type="button"
            className={`popup-toggle ${
              !settings.showFloatingDock || isDockDomainHidden
                ? 'popup-toggle--warn'
                : 'popup-toggle--on'
            }`}
            onClick={() => void handleToggleFloatingDock()}
          >
            <span>页面悬浮按钮</span>
            <span className="popup-toggle-meta">
              {!settings.showFloatingDock
                ? '全局已关闭 · 点此开启'
                : isDockDomainHidden
                  ? '本站已隐藏 · 点此恢复'
                  : '显示中'}
            </span>
          </button>

          <button
            type="button"
            className={`popup-toggle ${!isDomainMuted && !settings.globalDoNotDisturb ? 'popup-toggle--on' : ''}`}
            onClick={() => void handleToggleDomainMute()}
          >
            <span>本页旧词重遇</span>
            <span className="popup-toggle-meta">
              {settings.globalDoNotDisturb
                ? '全局勿扰中'
                : isDomainMuted
                  ? '本站点已静音'
                  : '柔和开启'}
            </span>
          </button>

          <button
            type="button"
            className={`popup-toggle ${settings.globalDoNotDisturb ? 'popup-toggle--warn' : ''}`}
            onClick={() => void handleToggleGlobalDnd()}
          >
            <span>全局安静勿扰</span>
            <span className="popup-toggle-meta">
              {settings.globalDoNotDisturb ? '已静音全部重遇' : '关闭'}
            </span>
          </button>
        </section>
      )}

      <section className="popup-stats" aria-label="学习记录概况">
        <div className="popup-stat">
          <span className="popup-stat-num">{stats.wordCount}</span>
          <span className="popup-stat-label">收录生词</span>
        </div>
        <div className="popup-stat">
          <span className="popup-stat-num">{stats.sentenceCount}</span>
          <span className="popup-stat-label">收藏长难句</span>
        </div>
        <div className="popup-stat">
          <span className="popup-stat-num">{stats.dueSentenceCount}</span>
          <span className="popup-stat-label">可解谜句子</span>
        </div>
      </section>

      <div className="popup-usage-metrics" aria-label="待复习概况">
        <span>
          待复习：{stats.dueSentenceCount} 句 · {dueWordCount} 词
        </span>
        {conceptCount > 0 && <span>概念卡 {conceptCount} 张</span>}
      </div>

      <button
        type="button"
        className="popup-primary-btn"
        onClick={() => void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'puzzle' })}
      >
        打开安静书房（解谜复习 &amp; 学习本）
      </button>

      <footer className="popup-footer">
        <span className="popup-hint">划词后按 {openBubbleShortcut} 唤出气泡</span>
        <div className="popup-links">
          <button
            type="button"
            className="popup-link"
            onClick={() => void sendBgMessage({ type: 'OPEN_STUDY_TAB', hash: 'settings' })}
          >
            模型设置
          </button>
          <button
            type="button"
            className="popup-link"
            onClick={() => void chrome.tabs.create({ url: getExtensionsShortcutsUrl() })}
          >
            快捷键
          </button>
        </div>
      </footer>
    </div>
  );
}
