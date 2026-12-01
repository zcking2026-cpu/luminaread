import { useEffect, useState } from 'react';
import { sendBgMessage } from '../shared/messaging';
import type { PageStateResponse, PageTranslationMode } from '../shared/types/messages';
import { DEFAULT_SETTINGS, type Settings } from '../shared/types/settings';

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
  const [shortcuts, setShortcuts] = useState<Array<{ name: string; shortcut: string }>>([]);

  useEffect(() => {
    void (async () => {
      try {
        const [loadedSettings, loadedStats] = await Promise.all([
          sendBgMessage<Settings>({ type: 'GET_SETTINGS' }),
          sendBgMessage<Stats>({ type: 'GET_STATS' }),
        ]);
        setSettings(loadedSettings);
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
            setDomain(urlObj.hostname);
          } catch {
            // ignore
          }
          try {
            const state = (await chrome.tabs.sendMessage(tab.id, {
              type: 'GET_PAGE_STATE',
            })) as PageStateResponse | undefined;
            if (state) {
              setTranslationMode(
                state.translationMode ?? (state.bilingualEnabled ? 'bilingual' : 'off'),
              );
              if (state.domain) setDomain(state.domain);
            }
          } catch {
            setRestricted(true);
          }
        } catch {
          setRestricted(true);
        }
      }
    })();
  }, []);

  const isDomainMuted = domain ? settings.mutedDomains.includes(domain) : false;

  const handleSelectTranslationMode = async (mode: PageTranslationMode) => {
    if (!activeTabId || restricted) return;
    try {
      const res = (await chrome.tabs.sendMessage(activeTabId, {
        type: 'SET_TRANSLATION_MODE',
        mode,
      })) as { ok?: boolean; mode?: PageTranslationMode } | undefined;
      setTranslationMode(res?.mode ?? mode);
    } catch {
      setRestricted(true);
      return;
    }

    if (mode === 'bilingual' || mode === 'chinese') {
      try {
        const next = await sendBgMessage<Settings>({
          type: 'SAVE_SETTINGS',
          patch: { preferredTranslationMode: mode },
        });
        setSettings(next);
      } catch {
        // Ignore transient background wake errors
      }
    }
  };

  const handleToggleDomainMute = async () => {
    if (!domain) return;
    const nextMuted = isDomainMuted
      ? settings.mutedDomains.filter((d) => d !== domain)
      : [...settings.mutedDomains, domain];
    const next = await sendBgMessage<Settings>({
      type: 'SAVE_SETTINGS',
      patch: { mutedDomains: nextMuted },
    });
    setSettings(next);
    if (activeTabId && !restricted) {
      await chrome.tabs.sendMessage(activeTabId, { type: 'REFRESH_WORD_SCAN' }).catch(() => {});
    }
  };

  const handleToggleGlobalDnd = async () => {
    const next = await sendBgMessage<Settings>({
      type: 'SAVE_SETTINGS',
      patch: { globalDoNotDisturb: !settings.globalDoNotDisturb },
    });
    setSettings(next);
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
