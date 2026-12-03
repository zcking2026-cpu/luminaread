import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBgMessage } from '../shared/messaging';
import type { PageStateResponse, PageTranslationMode } from '../shared/types/messages';
import {
  DEFAULT_SETTINGS,
  type Settings,
  type TranslationStyle,
} from '../shared/types/settings';
import { formatPricingCostLabel, formatTokenCount } from '../shared/utils/pricing';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../storage/usage-repo';

const SETTINGS_STORAGE_KEY = 'luminaread_settings_v1';

interface Stats {
  wordCount: number;
  senseCount: number;
  sentenceCount: number;
  dueSentenceCount: number;
}

function isRestrictedUrl(url?: string): boolean {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

export function PopupApp() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const settingsVersionRef = useRef<number>(0);
  const [stats, setStats] = useState<Stats>({
    wordCount: 0,
    senseCount: 0,
    sentenceCount: 0,
    dueSentenceCount: 0,
  });
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [translationMode, setTranslationMode] = useState<PageTranslationMode>('off');
  const [domain, setDomain] = useState('');
  const [pageUrl, setPageUrl] = useState('');
  const [isCacheOnlyRestored, setIsCacheOnlyRestored] = useState(false);
  const [uncachedRestoredCount, setUncachedRestoredCount] = useState(0);
  const [pageUsage, setPageUsage] = useState<PageUsageSummary>(() => createEmptyPageUsageSummary());
  const [shortcuts, setShortcuts] = useState<Array<{ name: string; shortcut: string }>>([]);

  const applyGuardedSettingsResponse = useCallback((next: Settings, reqVersion: number) => {
    if (settingsVersionRef.current !== reqVersion) return;
    setSettings(next);
  }, []);

  // Subscribe to chrome.storage.onChanged BEFORE firing the initial GET_SETTINGS load (F-012)
  useEffect(() => {
    const handleStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'local') return;
      const rawNew = changes[SETTINGS_STORAGE_KEY]?.newValue as Partial<Settings> | undefined;
      if (!rawNew || typeof rawNew !== 'object') return;
      settingsVersionRef.current += 1;
      setSettings((prev) => ({
        ...prev,
        ...rawNew,
        primaryProvider: rawNew.primaryProvider
          ? { ...prev.primaryProvider, ...rawNew.primaryProvider }
          : prev.primaryProvider,
        fastTranslationProvider:
          rawNew.fastTranslationProvider === undefined
            ? prev.fastTranslationProvider
            : rawNew.fastTranslationProvider,
        mutedDomains: Array.isArray(rawNew.mutedDomains)
          ? rawNew.mutedDomains
          : prev.mutedDomains,
        hiddenDockDomains: Array.isArray(rawNew.hiddenDockDomains)
          ? rawNew.hiddenDockDomains
          : prev.hiddenDockDomains,
        translationStyle:
          rawNew.translationStyle === 'concise' || rawNew.translationStyle === 'standard'
            ? rawNew.translationStyle
            : prev.translationStyle,
        highlightKeyPoints:
          typeof rawNew.highlightKeyPoints === 'boolean'
            ? rawNew.highlightKeyPoints
            : prev.highlightKeyPoints,
      }));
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
          sendBgMessage<Settings>({ type: 'GET_SETTINGS' }),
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
          try {
            const state = (await chrome.tabs.sendMessage(tab.id, {
              type: 'GET_PAGE_STATE',
            })) as PageStateResponse | undefined;
            if (state) {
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
            }
          } catch {
            setRestricted(true);
            return;
          }

          if (resolvedPageUrl) {
            setPageUrl(resolvedPageUrl);
            try {
              const usage = await sendBgMessage<PageUsageSummary>({
                type: 'GET_PAGE_USAGE',
                pageUrl: resolvedPageUrl,
              });
              setPageUsage(usage ?? createEmptyPageUsageSummary(resolvedPageUrl));
            } catch {
              setPageUsage(createEmptyPageUsageSummary(resolvedPageUrl));
            }
          }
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
  }, [applyGuardedSettingsResponse]);

  const isDomainMuted = domain ? settings.mutedDomains.includes(domain) : false;
  const isDockDomainHidden = domain ? settings.hiddenDockDomains.includes(domain) : false;

  const handleSelectTranslationMode = async (mode: PageTranslationMode) => {
    if (!activeTabId || restricted) return;
    try {
      const res = (await chrome.tabs.sendMessage(activeTabId, {
        type: 'SET_TRANSLATION_MODE',
        mode,
      })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      setTranslationMode(res?.mode ?? mode);
      setIsCacheOnlyRestored(false);
      setUncachedRestoredCount(0);
    } catch {
      setRestricted(true);
      return;
    }

    if (mode === 'bilingual' || mode === 'chinese') {
      const reqVersion = settingsVersionRef.current;
      try {
        const next = await sendBgMessage<Settings>({
          type: 'SAVE_SETTINGS',
          patch: { preferredTranslationMode: mode },
        });
        applyGuardedSettingsResponse(next, reqVersion);
      } catch {
        // Ignore transient background wake errors
      }
    }
  };

  const handleSelectTranslationStyle = async (style: TranslationStyle) => {
    const reqVersion = settingsVersionRef.current;
    try {
      const next = await sendBgMessage<Settings>({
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
      const next = await sendBgMessage<Settings>({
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

  const handleToggleFloatingDock = async () => {
    const reqVersion = settingsVersionRef.current;
    try {
      if (!settings.showFloatingDock) {
        const next = await sendBgMessage<Settings>({
          type: 'SET_SHOW_FLOATING_DOCK',
          show: true,
        });
        applyGuardedSettingsResponse(next, reqVersion);
        return;
      }
      if (!domain) return;
      const next = await sendBgMessage<Settings>({
        type: 'SET_DOCK_DOMAIN_HIDDEN',
        domain,
        hidden: !isDockDomainHidden,
      });
      applyGuardedSettingsResponse(next, reqVersion);
    } catch {
      // Ignore transient background wake errors
    }
  };

  const handleToggleDomainMute = async () => {
    if (!domain) return;
    const reqVersion = settingsVersionRef.current;
    const nextMuted = isDomainMuted
      ? settings.mutedDomains.filter((d) => d !== domain)
      : [...settings.mutedDomains, domain];
    const next = await sendBgMessage<Settings>({
      type: 'SAVE_SETTINGS',
      patch: { mutedDomains: nextMuted },
    });
    applyGuardedSettingsResponse(next, reqVersion);
    if (activeTabId && !restricted) {
      await chrome.tabs.sendMessage(activeTabId, { type: 'REFRESH_WORD_SCAN' }).catch(() => {});
    }
  };

  const handleToggleGlobalDnd = async () => {
    const reqVersion = settingsVersionRef.current;
    const next = await sendBgMessage<Settings>({
      type: 'SAVE_SETTINGS',
      patch: { globalDoNotDisturb: !settings.globalDoNotDisturb },
    });
    applyGuardedSettingsResponse(next, reqVersion);
    if (activeTabId && !restricted) {
      await chrome.tabs.sendMessage(activeTabId, { type: 'REFRESH_WORD_SCAN' }).catch(() => {});
    }
  };

  const openBubbleShortcut =
    shortcuts.find((s) => s.name === 'open-dialog-bubble')?.shortcut ?? 'Alt+Q';
  const toggleBilingualShortcut =
    shortcuts.find((s) => s.name === 'toggle-bilingual')?.shortcut ?? 'Alt+T';

  return (
    <div className="popup-shell" data-theme={settings.theme}>
      <header className="popup-header">
        <div className="popup-brand">
          <span className="popup-dot" />
          <span>LuminaRead</span>
        </div>
        <span className="popup-model-pill" title={settings.primaryProvider.baseUrl}>
          {settings.primaryProvider.model || '未配置模型'}
        </span>
      </header>

      {restricted ? (
        <div className="popup-notice">
          当前浏览器内置页面暂不支持划词和双语翻译，可直接进入安静书房复习或配置模型。
        </div>
      ) : (
        <section className="popup-controls">
          <div className="popup-mode-card">
            <div className="popup-mode-head">
              <span>页面翻译</span>
              <span className="popup-toggle-meta">{toggleBilingualShortcut}</span>
            </div>
            <div className="popup-segmented" role="group" aria-label="页面翻译模式">
              {(
                [
                  { mode: 'off', label: '原文' },
                  { mode: 'bilingual', label: '双语' },
                  { mode: 'chinese', label: '纯中文' },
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

          <div className="popup-pref-row">
            <span>译文风格</span>
            <div className="popup-mini-seg" role="group" aria-label="译文风格">
              {(
                [
                  { style: 'standard', label: '标准' },
                  { style: 'concise', label: '精简' },
                ] as const
              ).map((item) => {
                const active = settings.translationStyle === item.style;
                return (
                  <button
                    key={item.style}
                    type="button"
                    className={`popup-mini-btn ${active ? 'popup-mini-btn--active' : ''}`}
                    aria-pressed={active}
                    onClick={() => void handleSelectTranslationStyle(item.style)}
                  >
                    {item.label}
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
              <span>本页用量</span>
              <span className="popup-usage-cost">
                {formatPricingCostLabel(pageUsage.estimatedCostUsd, pageUsage.pricingStatus)}
              </span>
            </div>
            <div className="popup-usage-metrics">
              <span>{formatTokenCount(pageUsage.totalTokens)} tok</span>
              <span>缓存命中 {pageUsage.cacheHitCount} 段</span>
            </div>
          </div>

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
            onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}
          >
            快捷键
          </button>
        </div>
      </footer>
    </div>
  );
}
