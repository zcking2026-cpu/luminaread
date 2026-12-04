import type { ModelInfo } from '../../../shared/types/llm';
import {
  PROVIDER_PRESETS,
  type ProviderPreset,
  type ProviderType,
  type PublicProviderConfig,
} from '../../../shared/types/settings';
import type { ProviderSlot, SettingsNotice } from './settings-sync-model';

const PROVIDER_PROTOCOL_OPTIONS: ReadonlyArray<{ value: ProviderType; label: string }> = [
  { value: 'openai-compatible', label: 'OpenAI 兼容（Magpie / Ollama / DeepSeek 等）' },
  { value: 'gemini', label: 'Google Gemini 原生' },
  { value: 'anthropic', label: 'Anthropic Claude 原生' },
];

export interface ProviderConfigSectionProps {
  primaryProvider: PublicProviderConfig;
  selectedPreset: ProviderPreset | undefined;
  primaryApiKeyInput: string;
  primaryApiKeyClearRequested: boolean;
  primaryApiKeyPlaceholder: string;
  primaryOriginChangedWithKey: boolean;
  onApplyPreset: (presetId: string) => void;
  onUpdatePrimary: (
    patch: Partial<
      Pick<PublicProviderConfig, 'id' | 'name' | 'type' | 'baseUrl' | 'model' | 'stripOriginHeader'>
    >,
  ) => void;
  onPrimaryApiKeyInputChange: (val: string) => void;
  onRequestClearPrimaryApiKey: () => void;
  onCancelClearPrimaryApiKey: () => void;
  models: ModelInfo[];
  loadingModels: boolean;
  testing: boolean;
  fastModels?: ModelInfo[];
  loadingFastModels?: boolean;
  testingFast?: boolean;
  fastStatusMessage?: SettingsNotice | null;
  statusMessage: SettingsNotice | null;
  onListModels: (slot?: ProviderSlot) => void | Promise<void>;
  onTestConnection: (slot?: ProviderSlot) => void | Promise<void>;
  onSave: () => void | Promise<void>;
  enableFastModel: boolean;
  onToggleEnableFastModel: (enabled: boolean) => void;
  fastDraft: PublicProviderConfig;
  onUpdateFastDraft: (
    patch: Partial<
      Pick<PublicProviderConfig, 'id' | 'name' | 'type' | 'baseUrl' | 'model' | 'stripOriginHeader'>
    >,
  ) => void;
  fastApiKeyInput: string;
  fastApiKeyClearRequested: boolean;
  fastApiKeyPlaceholder: string;
  fastOriginChangedWithKey: boolean;
  onFastApiKeyInputChange: (val: string) => void;
  onRequestClearFastApiKey: () => void;
  onCancelClearFastApiKey: () => void;
}

interface ApiKeyFieldProps {
  label: string;
  value: string;
  placeholder: string;
  hasApiKey: boolean;
  apiKeyHint: string;
  clearRequested: boolean;
  clearButtonLabel: string;
  clearPendingText: string;
  onChange: (val: string) => void;
  onRequestClear: () => void;
  onCancelClear: () => void;
}

function ApiKeyField({
  label,
  value,
  placeholder,
  hasApiKey,
  apiKeyHint,
  clearRequested,
  clearButtonLabel,
  clearPendingText,
  onChange,
  onRequestClear,
  onCancelClear,
}: ApiKeyFieldProps) {
  return (
    <div className="study-field">
      <label className="study-field">
        <span className="study-label">{label}</span>
        <input
          type="password"
          className="study-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete="off"
        />
      </label>
      {hasApiKey && !clearRequested && (
        <div className="study-row study-row--between">
          <span className="study-muted">已安全保存：{apiKeyHint || '****'}</span>
          <button type="button" className="study-btn study-btn--danger" onClick={onRequestClear}>
            {clearButtonLabel}
          </button>
        </div>
      )}
      {clearRequested && (
        <div className="study-row study-row--between">
          <span className="study-muted">{clearPendingText}</span>
          <button type="button" className="study-btn" onClick={onCancelClear}>
            取消清除
          </button>
        </div>
      )}
    </div>
  );
}

export function ProviderConfigSection({
  primaryProvider,
  selectedPreset,
  primaryApiKeyInput,
  primaryApiKeyClearRequested,
  primaryApiKeyPlaceholder,
  primaryOriginChangedWithKey,
  onApplyPreset,
  onUpdatePrimary,
  onPrimaryApiKeyInputChange,
  onRequestClearPrimaryApiKey,
  onCancelClearPrimaryApiKey,
  models,
  loadingModels,
  testing,
  fastModels = [],
  loadingFastModels = false,
  testingFast = false,
  fastStatusMessage = null,
  statusMessage,
  onListModels,
  onTestConnection,
  onSave,
  enableFastModel,
  onToggleEnableFastModel,
  fastDraft,
  onUpdateFastDraft,
  fastApiKeyInput,
  fastApiKeyClearRequested,
  fastApiKeyPlaceholder,
  fastOriginChangedWithKey,
  onFastApiKeyInputChange,
  onRequestClearFastApiKey,
  onCancelClearFastApiKey,
}: ProviderConfigSectionProps) {
  return (
    <>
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
            value={primaryProvider.id}
            onChange={(e) => onApplyPreset(e.target.value)}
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
              value={primaryProvider.baseUrl}
              onChange={(e) => onUpdatePrimary({ baseUrl: e.target.value })}
              placeholder="http://127.0.0.1:3425/v1"
            />
          </label>

          <label className="study-field">
            <span className="study-label">模型名称（Model ID）</span>
            <input
              type="text"
              className="study-input"
              value={primaryProvider.model}
              onChange={(e) => onUpdatePrimary({ model: e.target.value })}
              placeholder="codex/gpt-6.2-sol"
            />
          </label>
        </div>

        <div className="study-grid">
          <label className="study-field">
            <span className="study-label">接口协议</span>
            <select
              className="study-select"
              value={primaryProvider.type}
              onChange={(e) => onUpdatePrimary({ type: e.target.value as ProviderType })}
            >
              {PROVIDER_PROTOCOL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <ApiKeyField
            label="API Key（本地映射接口可留空）"
            value={primaryApiKeyInput}
            placeholder={primaryApiKeyPlaceholder}
            hasApiKey={primaryProvider.hasApiKey}
            apiKeyHint={primaryProvider.apiKeyHint}
            clearRequested={primaryApiKeyClearRequested}
            clearButtonLabel="清除已保存密钥"
            clearPendingText="已标记清空：点击保存后将移除主模型密钥"
            onChange={onPrimaryApiKeyInputChange}
            onRequestClear={onRequestClearPrimaryApiKey}
            onCancelClear={onCancelClearPrimaryApiKey}
          />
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
            checked={primaryProvider.stripOriginHeader}
            onChange={(e) => onUpdatePrimary({ stripOriginHeader: e.target.checked })}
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
                className={`study-btn ${primaryProvider.model === m.id ? 'study-btn--soft' : ''}`}
                onClick={() => onUpdatePrimary({ model: m.id })}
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
            onClick={() => void onListModels('primary')}
          >
            {loadingModels ? '拉取中…' : '拉取模型列表 (/models)'}
          </button>
          <button
            type="button"
            className="study-btn"
            disabled={testing}
            onClick={() => void onTestConnection('primary')}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
          <button type="button" className="study-btn study-btn--primary" onClick={() => void onSave()}>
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
            onChange={(e) => onToggleEnableFastModel(e.target.checked)}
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
                  onChange={(e) => onUpdateFastDraft({ baseUrl: e.target.value })}
                />
              </label>
              <label className="study-field">
                <span className="study-label">翻译模型名称</span>
                <input
                  type="text"
                  className="study-input"
                  value={fastDraft.model}
                  onChange={(e) => onUpdateFastDraft({ model: e.target.value })}
                />
              </label>
            </div>

            <div className="study-grid">
              <label className="study-field">
                <span className="study-label">翻译接口协议</span>
                <select
                  className="study-select"
                  value={fastDraft.type}
                  onChange={(e) => onUpdateFastDraft({ type: e.target.value as ProviderType })}
                >
                  {PROVIDER_PROTOCOL_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <ApiKeyField
                label="API Key（可选）"
                value={fastApiKeyInput}
                placeholder={fastApiKeyPlaceholder}
                hasApiKey={fastDraft.hasApiKey}
                apiKeyHint={fastDraft.apiKeyHint}
                clearRequested={fastApiKeyClearRequested}
                clearButtonLabel="清除快模型密钥"
                clearPendingText="已标记清空：点击保存后将移除快模型密钥"
                onChange={onFastApiKeyInputChange}
                onRequestClear={onRequestClearFastApiKey}
                onCancelClear={onCancelClearFastApiKey}
              />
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
                onChange={(e) => onUpdateFastDraft({ stripOriginHeader: e.target.checked })}
              />
              <span>快模型自动剥离 Origin 请求头（直连本地 Magpie / Ollama 避免 403 拦截）</span>
            </label>

            {fastModels.length > 0 && (
              <div className="study-row">
                <span className="study-muted">已拉取快模型（点击选用）：</span>
                {fastModels.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`study-btn ${fastDraft.model === m.id ? 'study-btn--soft' : ''}`}
                    onClick={() => onUpdateFastDraft({ model: m.id })}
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
                disabled={loadingFastModels}
                onClick={() => void onListModels('fast')}
              >
                {loadingFastModels ? '拉取中…' : '拉取模型列表'}
              </button>
              <button
                type="button"
                className="study-btn"
                disabled={testingFast}
                onClick={() => void onTestConnection('fast')}
              >
                {testingFast ? '测试中…' : '测试快模型连接'}
              </button>
            </div>

            {fastStatusMessage && (
              <div
                className={`study-notice ${fastStatusMessage.kind === 'warn' ? 'study-notice--warn' : ''}`}
              >
                {fastStatusMessage.text}
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
