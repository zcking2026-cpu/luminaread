import { useState } from 'react';
import {
  TRANSLATION_STYLE_OPTIONS,
  isValidTranslationStyle,
  type PublicSettings,
  type ScopedTranslationPreference,
} from '../../../shared/types/settings';

const STYLE_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  TRANSLATION_STYLE_OPTIONS.map((opt) => [opt.value, opt.shortLabel]),
);

const MODE_LABELS: Readonly<Record<string, string>> = {
  bilingual: '双语对照',
  chinese: '纯中文阅读',
  annotated: '注释阅读',
};

export interface ReadingPreferencesSectionProps {
  autoSaveLookups: boolean;
  showSelectionTrigger: boolean;
  globalDoNotDisturb: boolean;
  highlightKeyPoints: boolean;
  translationStyle: PublicSettings['translationStyle'];
  preferredTranslationMode?: PublicSettings['preferredTranslationMode'];
  bilingualStyle: PublicSettings['bilingualStyle'];
  theme: PublicSettings['theme'];
  mutedDomains: string[];
  showFloatingDock: boolean;
  autoRestorePageTranslation: boolean;
  hiddenDockDomains: string[];
  persistScopedPreferences?: boolean;
  sitePreferences?: Record<string, ScopedTranslationPreference>;
  articlePreferences?: Record<string, ScopedTranslationPreference>;
  proactiveAssistEnabled?: boolean;
  onUpdateFields: (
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
  ) => void;
  onHighlightKeyPointsChange: (next: boolean) => void;
  onTranslationStyleChange: (next: PublicSettings['translationStyle']) => void;
  onPreferredTranslationModeChange?: (next: PublicSettings['preferredTranslationMode']) => void;
  onShowFloatingDockChange: (next: boolean) => void;
  onRestoreHiddenDockDomain: (domain: string) => void;
  onPersistScopedPreferencesChange?: (next: boolean) => void;
  onClearScopedPreference?: (scope: 'site' | 'article', scopeKey: string) => void;
  onSave: () => void | Promise<void>;
}

export function ReadingPreferencesSection({
  autoSaveLookups,
  showSelectionTrigger,
  globalDoNotDisturb,
  highlightKeyPoints,
  translationStyle,
  preferredTranslationMode,
  bilingualStyle,
  theme,
  mutedDomains,
  showFloatingDock,
  autoRestorePageTranslation,
  hiddenDockDomains,
  persistScopedPreferences = true,
  sitePreferences,
  articlePreferences,
  proactiveAssistEnabled = false,
  onUpdateFields,
  onHighlightKeyPointsChange,
  onTranslationStyleChange,
  onPreferredTranslationModeChange,
  onShowFloatingDockChange,
  onRestoreHiddenDockDomain,
  onPersistScopedPreferencesChange,
  onClearScopedPreference,
  onSave,
}: ReadingPreferencesSectionProps) {
  const [newDomain, setNewDomain] = useState('');

  const savedScopedEntries = [
    ...Object.entries(sitePreferences ?? {}).map(([scopeKey, pref]) => ({
      scope: 'site' as const,
      scopeKey,
      pref,
    })),
    ...Object.entries(articlePreferences ?? {}).map(([scopeKey, pref]) => ({
      scope: 'article' as const,
      scopeKey,
      pref,
    })),
  ].sort((a, b) => (b.pref.updatedAt ?? 0) - (a.pref.updatedAt ?? 0));

  const handleAddMutedDomain = () => {
    const clean = newDomain
      .trim()
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .toLowerCase();
    if (!clean || mutedDomains.includes(clean)) return;
    onUpdateFields({ mutedDomains: [...mutedDomains, clean] });
    setNewDomain('');
  };

  return (
    <>
      <section className="study-card">
        <h2 className="study-card-title">阅读与学习偏好</h2>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={autoSaveLookups}
            onChange={(e) => onUpdateFields({ autoSaveLookups: e.target.checked })}
          />
          <span>查询生词与拆解长难句后自动收录到学习本（气泡内仍可随时一键撤销）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={showSelectionTrigger}
            onChange={(e) => onUpdateFields({ showSelectionTrigger: e.target.checked })}
          />
          <span>划选英文后在选区旁显示克制的「精读」迷你标（关闭后仅通过快捷键唤出气泡）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={globalDoNotDisturb}
            onChange={(e) => onUpdateFields({ globalDoNotDisturb: e.target.checked })}
          />
          <span>全局安静勿扰（暂停所有网页的旧词重遇下划线提示）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={highlightKeyPoints}
            onChange={(e) => onHighlightKeyPointsChange(e.target.checked)}
          />
          <span>译文重点信息标记（柔和标出关键结论、核心概念与必做步骤，0-token 实时开关）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={persistScopedPreferences}
            onChange={(e) => {
              const next = e.target.checked;
              if (onPersistScopedPreferencesChange) {
                onPersistScopedPreferencesChange(next);
              } else {
                onUpdateFields({ persistScopedPreferences: next });
              }
            }}
          />
          <span>记住站点级与文章级翻译偏好（关闭后将立即清除已保存的站点与文章偏好）</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={proactiveAssistEnabled}
            onChange={(e) => onUpdateFields({ proactiveAssistEnabled: e.target.checked })}
          />
          <span>启用克制型本地主动辅助（仅基于本地术语库与生词本，绝不触发自动 API 请求）</span>
        </label>

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">默认译文风格</span>
            <select
              className="study-select"
              value={translationStyle}
              onChange={(e) => {
                if (isValidTranslationStyle(e.target.value)) {
                  onTranslationStyleChange(e.target.value);
                }
              }}
            >
              {TRANSLATION_STYLE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {preferredTranslationMode !== undefined && onPreferredTranslationModeChange && (
            <label className="study-field">
              <span className="study-label">默认显示模式</span>
              <select
                className="study-select"
                value={preferredTranslationMode}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'bilingual' || val === 'chinese' || val === 'annotated') {
                    onPreferredTranslationModeChange(val);
                  }
                }}
              >
                <option value="bilingual">双语对照</option>
                <option value="chinese">纯中文阅读</option>
                <option value="annotated">注释阅读</option>
              </select>
            </label>
          )}

          <label className="study-field">
            <span className="study-label">双语译文样式</span>
            <select
              className="study-select"
              value={bilingualStyle}
              onChange={(e) =>
                onUpdateFields({
                  bilingualStyle: e.target.value as PublicSettings['bilingualStyle'],
                })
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
              value={theme}
              onChange={(e) =>
                onUpdateFields({ theme: e.target.value as PublicSettings['theme'] })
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
          <span className="study-label">已保存的站点级与文章级偏好 ({savedScopedEntries.length})</span>
          {savedScopedEntries.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {savedScopedEntries.map(({ scope, scopeKey, pref }) => {
                const descParts: string[] = [];
                if (pref.translationStyle) {
                  descParts.push(`风格：${STYLE_LABELS[pref.translationStyle] ?? pref.translationStyle}`);
                }
                if (pref.preferredTranslationMode) {
                  descParts.push(
                    `模式：${MODE_LABELS[pref.preferredTranslationMode] ?? pref.preferredTranslationMode}`,
                  );
                }
                const scopeLabel = scope === 'site' ? '站点' : '文章';
                return (
                  <div
                    key={`${scope}:${scopeKey}`}
                    className="study-row study-row--between"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 10,
                      background: 'var(--surface-soft)',
                    }}
                  >
                    <div className="study-row" style={{ gap: 8 }}>
                      <span className="study-pill study-pill--accent">{scopeLabel}</span>
                      <span style={{ fontSize: 12.5, wordBreak: 'break-all' }}>{scopeKey}</span>
                      {descParts.length > 0 && (
                        <span className="study-muted" style={{ fontSize: 12 }}>
                          {descParts.join(' · ')}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="study-btn"
                      aria-label={`清除${scopeLabel}偏好 ${scopeKey}`}
                      onClick={() => onClearScopedPreference?.(scope, scopeKey)}
                    >
                      清除
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <span className="study-muted">暂无已保存的站点级或文章级偏好。</span>
          )}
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
          {mutedDomains.length > 0 && (
            <div className="study-row" style={{ marginTop: 6 }}>
              {mutedDomains.map((d) => (
                <span key={d} className="study-pill">
                  {d}
                  <button
                    type="button"
                    style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit' }}
                    onClick={() =>
                      onUpdateFields({
                        mutedDomains: mutedDomains.filter((item) => item !== d),
                      })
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
          <button type="button" className="study-btn study-btn--primary" onClick={() => void onSave()}>
            保存全部设置
          </button>
        </div>
      </section>

      <section className="study-card">
        <h2 className="study-card-title">常驻悬浮按钮与译文恢复</h2>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={showFloatingDock}
            onChange={(e) => onShowFloatingDockChange(e.target.checked)}
          />
          <span>显示页面右侧常驻翻译悬浮按钮</span>
        </label>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={autoRestorePageTranslation}
            onChange={(e) =>
              onUpdateFields({ autoRestorePageTranslation: e.target.checked })
            }
          />
          <span>重开或刷新已翻译页面时，自动用本地缓存 0-token 恢复上次模式</span>
        </label>

        <div className="study-field">
          <span className="study-label">已隐藏悬浮按钮的网站</span>
          {hiddenDockDomains.length > 0 ? (
            <div className="study-row">
              {hiddenDockDomains.map((d) => (
                <span key={d} className="study-pill">
                  {d}
                  <button
                    type="button"
                    className="study-pill-remove"
                    onClick={() => onRestoreHiddenDockDomain(d)}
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
      </section>
    </>
  );
}
