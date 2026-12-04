import type { ModelPrice } from './pricing';

export const LEGACY_SETTINGS_STORAGE_KEY = 'luminaread_settings_v1';
export const PUBLIC_SETTINGS_STORAGE_KEY = 'luminaread_public_settings_v2';

export type ProviderType = 'openai-compatible' | 'gemini' | 'anthropic';

export type ApiKeyAction =
  | { mode: 'keep' }
  | { mode: 'replace'; apiKey: string }
  | { mode: 'clear' };

export interface ProviderConfig {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  stripOriginHeader: boolean;
}

export interface PublicProviderConfig {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  model: string;
  stripOriginHeader: boolean;
  hasApiKey: boolean;
  apiKeyHint: string;
  credentialRevision: number;
}

export interface SiteAutoAttachSettings {
  allSites: boolean;
  origins: string[];
}

export type ThemePreference = 'system' | 'light' | 'dark';
export type BilingualStyle = 'subtle' | 'bordered';
export type TranslationStyle = 'standard' | 'concise';
export type TranslationMarkupFormat = 'v1-hl';
export type UnpricedBudgetPolicy = 'allow_with_token_limit' | 'block_when_usd_cap_set';

export interface ResolvedTranslationIdentity {
  effectiveStyle: TranslationStyle;
  providerFingerprint: string;
  glossarySig: string;
}

export interface CostBudgetConfig {
  enabled: boolean;
  dailyLimitUsd: number | null;
  perPageLimitUsd: number | null;
  dailyLimitTokens: number | null;
  perPageLimitTokens: number | null;
  warnRatio: number;
  hardBlockOnExceed: boolean;
  unpricedPolicy: UnpricedBudgetPolicy;
}

export const MIN_BUDGET_WARN_RATIO = 0.1;
export const MAX_BUDGET_WARN_RATIO = 0.99;

export const DEFAULT_COST_BUDGET_CONFIG: CostBudgetConfig = {
  enabled: false,
  dailyLimitUsd: null,
  perPageLimitUsd: null,
  dailyLimitTokens: null,
  perPageLimitTokens: null,
  warnRatio: 0.8,
  hardBlockOnExceed: false,
  unpricedPolicy: 'allow_with_token_limit',
};

export interface Settings {
  primaryProvider: ProviderConfig;
  fastTranslationProvider: ProviderConfig | null;
  autoSaveLookups: boolean;
  showSelectionTrigger: boolean;
  globalDoNotDisturb: boolean;
  mutedDomains: string[];
  theme: ThemePreference;
  bilingualStyle: BilingualStyle;
  preferredTranslationMode: 'bilingual' | 'chinese';
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  profileGeneration: number;
  providerConfigGeneration?: number;
  preferenceGeneration?: number;
  showFloatingDock: boolean;
  hiddenDockDomains: string[];
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  customModelPricing: Record<string, ModelPrice>;
  budgetConfig: CostBudgetConfig;
}

export interface PublicSettings {
  primaryProvider: PublicProviderConfig;
  fastTranslationProvider: PublicProviderConfig | null;
  autoSaveLookups: boolean;
  showSelectionTrigger: boolean;
  globalDoNotDisturb: boolean;
  mutedDomains: string[];
  theme: ThemePreference;
  bilingualStyle: BilingualStyle;
  preferredTranslationMode: 'bilingual' | 'chinese';
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  profileGeneration: number;
  providerConfigGeneration?: number;
  preferenceGeneration?: number;
  showFloatingDock: boolean;
  hiddenDockDomains: string[];
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  customModelPricing: Record<string, ModelPrice>;
  budgetConfig: CostBudgetConfig;
  settingsSyncVersion: number;
  siteAutoAttach: SiteAutoAttachSettings;
}

export interface AdminSettingsView extends PublicSettings {
  activeProviderFingerprint: string;
  activeModelLabel: string;
  storageAccessRestricted: boolean;
}

export interface ContentPublicSettings {
  settingsSyncVersion: number;
  profileGeneration: number;
  providerConfigGeneration?: number;
  preferenceGeneration?: number;
  activeProviderFingerprint: string;
  activeModelLabel: string;
  autoSaveLookups: boolean;
  showSelectionTrigger: boolean;
  globalDoNotDisturb: boolean;
  theme: ThemePreference;
  bilingualStyle: BilingualStyle;
  preferredTranslationMode: 'bilingual' | 'chinese';
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  showFloatingDock: boolean;
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  isCurrentDomainMuted: boolean;
  isDockHiddenOnCurrentDomain: boolean;
}

export type PublicProviderPatch = Partial<
  Omit<PublicProviderConfig, 'hasApiKey' | 'apiKeyHint' | 'credentialRevision'>
> & { apiKey?: string };

export interface PublicSettingsPatch
  extends Partial<
    Omit<
      PublicSettings,
      'primaryProvider' | 'fastTranslationProvider' | 'siteAutoAttach' | 'budgetConfig'
    >
  > {
  primaryProvider?: PublicProviderPatch;
  fastTranslationProvider?: PublicProviderPatch | null;
  siteAutoAttach?: Partial<SiteAutoAttachSettings>;
  budgetConfig?: Partial<CostBudgetConfig>;
  primaryApiKeyAction?: ApiKeyAction;
  fastApiKeyAction?: ApiKeyAction;
}

export interface ProviderPreset {
  id: string;
  label: string;
  description: string;
  type: ProviderType;
  defaultBaseUrl: string;
  defaultModel: string;
  allowEmptyApiKey: boolean;
  defaultStripOriginHeader: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'local-magpie',
    label: '本地 Magpie 网关（codex/gpt-6.2-sol）',
    description: '直连本机 Magpie 网关 http://127.0.0.1:3425/v1，默认模型 codex/gpt-6.2-sol（GPT-6.2-Sol），API Key 可留空，自动剥离 Origin 请求头。',
    type: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:3425/v1',
    defaultModel: 'codex/gpt-6.2-sol',
    allowEmptyApiKey: true,
    defaultStripOriginHeader: true,
  },
  {
    id: 'ollama',
    label: 'Ollama 本地服务',
    description: '连接本机 Ollama OpenAI 兼容端点，自动剥离 Origin 头避免 403。',
    type: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    allowEmptyApiKey: true,
    defaultStripOriginHeader: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    description: 'DeepSeek 官方 OpenAI 兼容接口。',
    type: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    description: 'OpenAI 官方接口。',
    type: 'openai-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    description: '月之暗面 OpenAI 兼容接口。',
    type: 'openai-compatible',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'siliconflow',
    label: '硅基流动 (SiliconFlow)',
    description: '国内 OpenAI 兼容多模型网关。',
    type: 'openai-compatible',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description: '多模型统一 OpenAI 兼容网关。',
    type: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'gemini',
    label: 'Google Gemini (原生)',
    description: 'Google Generative Language 原生流式接口。',
    type: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude (原生)',
    description: 'Anthropic Messages 原生流式接口。',
    type: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-sonnet-latest',
    allowEmptyApiKey: false,
    defaultStripOriginHeader: false,
  },
  {
    id: 'custom-openai',
    label: '自定义 OpenAI 兼容接口',
    description: '任意自建中转或局域网 OpenAI 兼容端点。',
    type: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    defaultModel: '',
    allowEmptyApiKey: true,
    defaultStripOriginHeader: true,
  },
];

export const DEFAULT_SETTINGS: Settings = {
  primaryProvider: {
    id: 'local-magpie',
    name: '本地 Magpie 网关（codex/gpt-6.2-sol）',
    type: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    model: 'codex/gpt-6.2-sol',
    stripOriginHeader: true,
  },
  fastTranslationProvider: null,
  autoSaveLookups: true,
  showSelectionTrigger: true,
  globalDoNotDisturb: false,
  mutedDomains: [],
  theme: 'system',
  bilingualStyle: 'subtle',
  preferredTranslationMode: 'bilingual',
  translationStyle: 'standard',
  highlightKeyPoints: true,
  profileGeneration: 0,
  providerConfigGeneration: 0,
  preferenceGeneration: 0,
  showFloatingDock: true,
  hiddenDockDomains: [],
  floatingDockTopRatio: 0.72,
  autoRestorePageTranslation: true,
  customModelPricing: {},
  budgetConfig: { ...DEFAULT_COST_BUDGET_CONFIG },
};

export const DEFAULT_PUBLIC_SETTINGS: PublicSettings = {
  primaryProvider: {
    id: 'local-magpie',
    name: '本地 Magpie 网关（codex/gpt-6.2-sol）',
    type: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:3425/v1',
    model: 'codex/gpt-6.2-sol',
    stripOriginHeader: true,
    hasApiKey: false,
    apiKeyHint: '',
    credentialRevision: 0,
  },
  fastTranslationProvider: null,
  autoSaveLookups: true,
  showSelectionTrigger: true,
  globalDoNotDisturb: false,
  mutedDomains: [],
  theme: 'system',
  bilingualStyle: 'subtle',
  preferredTranslationMode: 'bilingual',
  translationStyle: 'standard',
  highlightKeyPoints: true,
  profileGeneration: 0,
  providerConfigGeneration: 0,
  preferenceGeneration: 0,
  showFloatingDock: true,
  hiddenDockDomains: [],
  floatingDockTopRatio: 0.72,
  autoRestorePageTranslation: true,
  customModelPricing: {},
  budgetConfig: { ...DEFAULT_COST_BUDGET_CONFIG },
  settingsSyncVersion: 0,
  siteAutoAttach: {
    allSites: false,
    origins: [],
  },
};
