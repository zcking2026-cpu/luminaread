import { useEffect, useState } from 'react';
import type { ModelInfo } from '../../llm/types';
import { sendBgMessage } from '../../shared/messaging';
import {
  DEFAULT_SETTINGS,
  PROVIDER_PRESETS,
  type ProviderConfig,
  type Settings,
} from '../../shared/types/settings';

export interface SettingsViewProps {
  onSettingsChanged?: (settings: Settings) => void;
}

export function SettingsView({ onSettingsChanged }: SettingsViewProps) {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [enableFastModel, setEnableFastModel] = useState(false);
  const [fastDraft, setFastDraft] = useState<ProviderConfig>({
    ...DEFAULT_SETTINGS.primaryProvider,
    id: 'fast-model',
    name: '整页翻译快模型',
  });
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'calm' | 'warn'; text: string } | null>(
    null,
  );
  const [commands, setCommands] = useState<Array<{ name: string; shortcut: string; description: string }>>(
    [],
  );
  const [newDomain, setNewDomain] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const loaded = await sendBgMessage<Settings>({ type: 'GET_SETTINGS' });
        setSettings(loaded);
        if (loaded.fastTranslationProvider) {
          setEnableFastModel(true);
          setFastDraft(loaded.fastTranslationProvider);
        }
      } catch {
        // Keep defaults
      }

      if (typeof chrome !== 'undefined' && chrome.commands?.getAll) {
        try {
          const all = await chrome.commands.getAll();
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
  }, []);

  const applyPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setSettings((prev) => ({
      ...prev,
      primaryProvider: {
        ...prev.primaryProvider,
        id: preset.id,
        name: preset.label,
        type: preset.type,
        baseUrl: preset.defaultBaseUrl,
        apiKey: preset.id !== prev.primaryProvider.id ? '' : prev.primaryProvider.apiKey,
        model: preset.defaultModel,
        stripOriginHeader: preset.defaultStripOriginHeader,
      },
    }));
    setStatusMessage(null);
  };

  const updatePrimary = (patch: Partial<ProviderConfig>) => {
    setSettings((prev) => ({
      ...prev,
      primaryProvider: { ...prev.primaryProvider, ...patch },
    }));
  };

  const handleListModels = async () => {
    setLoadingModels(true);
    setStatusMessage(null);
    try {
      const list = await sendBgMessage<ModelInfo[]>({
        type: 'LIST_MODELS',
        provider: settings.primaryProvider,
      });
      setModels(list);
      if (list.length === 0) {
        setStatusMessage({
          kind: 'calm',
          text: '接口未返回模型列表（部分服务不支持 /models），直接手动输入模型名即可。',
        });
      }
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
    setTesting(true);
    setStatusMessage(null);
    try {
      const res = await sendBgMessage<{ ok: true; latencyMs: number }>({
        type: 'TEST_CONNECTION',
        provider: settings.primaryProvider,
      });
      setStatusMessage({
        kind: 'calm',
        text: `连接成功，响应耗时 ${res.latencyMs} ms（模型：${settings.primaryProvider.model}）`,
      });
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
    try {
      const saved = await sendBgMessage<Settings>({
        type: 'SAVE_SETTINGS',
        patch: {
          ...settings,
          fastTranslationProvider: enableFastModel ? fastDraft : null,
        },
      });
      setSettings(saved);
      onSettingsChanged?.(saved);
      setStatusMessage({ kind: 'calm', text: '配置已保存并同步到本地请求规则。' });
    } catch (err) {
      setStatusMessage({
        kind: 'warn',
        text: err instanceof Error ? err.message : '保存失败',
      });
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <section className="study-card">
        <div>
          <h2 className="study-card-title">主 AI 大模型配置（划词讲解 · 长难句拆解 · 冷静出题）</h2>
          <p className="study-muted" style={{ margin: '4px 0 0' }}>
            所有请求由插件后台直连，API Key 仅保存在你的本机浏览器中。使用本地 Magpie 网关（
            codex/gpt-6.2-sol）或 Ollama 时，API Key 可留空。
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
              onChange={(e) =>
                updatePrimary({ type: e.target.value as ProviderConfig['type'] })
              }
            >
              <option value="openai-compatible">OpenAI 兼容（Magpie / Ollama / DeepSeek 等）</option>
              <option value="gemini">Google Gemini 原生</option>
              <option value="anthropic">Anthropic Claude 原生</option>
            </select>
          </label>

          <label className="study-field">
            <span className="study-label">API Key（本地映射接口可留空）</span>
            <input
              type="password"
              className="study-input"
              value={settings.primaryProvider.apiKey}
              onChange={(e) => updatePrimary({ apiKey: e.target.value })}
              placeholder="本地 Magpie / Ollama 可留空"
            />
          </label>
        </div>

        <label className="study-checkbox">
          <input
            type="checkbox"
            checked={settings.primaryProvider.stripOriginHeader}
            onChange={(e) => updatePrimary({ stripOriginHeader: e.target.checked })}
          />
          <span>自动剥离 Origin 请求头（直连本地 Magpie / Ollama 避免 403 拦截）</span>
        </label>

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
            <label className="study-field">
              <span className="study-label">API Key（可选）</span>
              <input
                type="password"
                className="study-input"
                value={fastDraft.apiKey}
                onChange={(e) => setFastDraft((p) => ({ ...p, apiKey: e.target.value }))}
              />
            </label>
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

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">双语译文样式</span>
            <select
              className="study-select"
              value={settings.bilingualStyle}
              onChange={(e) =>
                setSettings((p) => ({
                  ...p,
                  bilingualStyle: e.target.value as Settings['bilingualStyle'],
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
                setSettings((p) => ({ ...p, theme: e.target.value as Settings['theme'] }))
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
    </div>
  );
}
