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
export type PreferredPageTranslationMode = 'bilingual' | 'chinese' | 'annotated';

/**
 * Enabled translation styles (F-006):
 * - Phase 1 Batch 1.4: 'standard', 'concise', 'faithful', 'plain'
 * - Phase 2 Batch 2.3: 'professional' unlocked alongside persistent domain + user glossary
 * - Phase 4 Batch 4.1: 'learning' unlocked alongside annotated display mode
 * - 'quick_summary' uses dedicated SUMMARIZE_ARTICLE flow (never TRANSLATE_BATCH)
 */
export const ENABLED_TRANSLATION_STYLES = [
  'standard',
  'concise',
  'faithful',
  'plain',
  'professional',
  'learning',
] as const;

export type TranslationStyle = (typeof ENABLED_TRANSLATION_STYLES)[number];

export function isValidTranslationStyle(value: unknown): value is TranslationStyle {
  return (
    typeof value === 'string' &&
    (ENABLED_TRANSLATION_STYLES as readonly string[]).includes(value)
  );
}

export function normalizeTranslationStyle(
  value: unknown,
  fallback: TranslationStyle = 'standard',
): TranslationStyle {
  return isValidTranslationStyle(value) ? value : fallback;
}

export const TRANSLATION_STYLE_OPTIONS: ReadonlyArray<{
  value: TranslationStyle;
  shortLabel: string;
  dockTag: string | null;
  label: string;
  description: string;
}> = [
  {
    value: 'standard',
    shortLabel: '标准',
    dockTag: null,
    label: '标准完整版（忠实自然完整翻译）',
    description: '完整准确翻译每段内容，兼顾自然可读性。',
  },
  {
    value: 'concise',
    shortLabel: '精简',
    dockTag: '简',
    label: '精简易懂版（通俗直白、篇幅更紧凑）',
    description: '删减冗余铺垫、用大白话讲透，受事实红线保护。',
  },
  {
    value: 'faithful',
    shortLabel: '忠实',
    dockTag: '忠',
    label: '忠实严谨版（逐句精准还原、零省略）',
    description: '严格忠于原文逻辑、限定条件与术语精度，不做压缩改写。',
  },
  {
    value: 'plain',
    shortLabel: '通俗',
    dockTag: '俗',
    label: '通俗易懂版（自然大白话、完整保留全部事实）',
    description: '把专业或长难句拆成清晰易懂的中文，完整保留全部细节与事实。',
  },
  {
    value: 'professional',
    shortLabel: '专业',
    dockTag: '专',
    label: '专业领域版（严格执行领域与自定义术语规范）',
    description: '结合安全/AI/系统/学术/法律术语表与用户确认术语，保持全文专业一致性。',
  },
  {
    value: 'learning',
    shortLabel: '学习',
    dockTag: '学',
    label: '语言学习版（译文+核心词句解析注解）',
    description: '准确翻译并标注高频词义、短语搭配与关键句型，适合精读与注释模式。',
  },
];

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

export type PreferenceScope = 'global' | 'site' | 'article';

export interface ScopedTranslationPreference {
  translationStyle?: TranslationStyle;
  preferredTranslationMode?: PreferredPageTranslationMode;
  updatedAt: number;
}

export interface Settings {
  primaryProvider: ProviderConfig;
  fastTranslationProvider: ProviderConfig | null;
  autoSaveLookups: boolean;
  showSelectionTrigger: boolean;
  globalDoNotDisturb: boolean;
  mutedDomains: string[];
  theme: ThemePreference;
  bilingualStyle: BilingualStyle;
  preferredTranslationMode: PreferredPageTranslationMode;
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  profileGeneration: number;
  providerConfigGeneration?: number;
  preferenceGeneration?: number;
  globalPreferenceGeneration?: number;
  scopedPreferenceClearEpoch?: number;
  sitePreferenceGenerations?: Record<string, number>;
  articlePreferenceGenerations?: Record<string, number>;
  showFloatingDock: boolean;
  hiddenDockDomains: string[];
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  customModelPricing: Record<string, ModelPrice>;
  budgetConfig: CostBudgetConfig;
  persistScopedPreferences?: boolean;
  sitePreferences?: Record<string, ScopedTranslationPreference>;
  articlePreferences?: Record<string, ScopedTranslationPreference>;
  proactiveAssistEnabled?: boolean;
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
  preferredTranslationMode: PreferredPageTranslationMode;
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  profileGeneration: number;
  providerConfigGeneration?: number;
  preferenceGeneration?: number;
  globalPreferenceGeneration?: number;
  scopedPreferenceClearEpoch?: number;
  sitePreferenceGenerations?: Record<string, number>;
  articlePreferenceGenerations?: Record<string, number>;
  showFloatingDock: boolean;
  hiddenDockDomains: string[];
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  customModelPricing: Record<string, ModelPrice>;
  budgetConfig: CostBudgetConfig;
  persistScopedPreferences?: boolean;
  sitePreferences?: Record<string, ScopedTranslationPreference>;
  articlePreferences?: Record<string, ScopedTranslationPreference>;
  proactiveAssistEnabled?: boolean;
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
  preferredTranslationMode: PreferredPageTranslationMode;
  translationStyle: TranslationStyle;
  highlightKeyPoints: boolean;
  showFloatingDock: boolean;
  floatingDockTopRatio: number;
  autoRestorePageTranslation: boolean;
  isCurrentDomainMuted: boolean;
  isDockHiddenOnCurrentDomain: boolean;
  persistScopedPreferences?: boolean;
  proactiveAssistEnabled?: boolean;
  effectivePreferenceScope?: PreferenceScope;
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
  globalPreferenceGeneration: 0,
  scopedPreferenceClearEpoch: 0,
  sitePreferenceGenerations: {},
  articlePreferenceGenerations: {},
  showFloatingDock: true,
  hiddenDockDomains: [],
  floatingDockTopRatio: 0.72,
  autoRestorePageTranslation: true,
  customModelPricing: {},
  budgetConfig: { ...DEFAULT_COST_BUDGET_CONFIG },
  persistScopedPreferences: true,
  sitePreferences: {},
  articlePreferences: {},
  proactiveAssistEnabled: false,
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
  globalPreferenceGeneration: 0,
  scopedPreferenceClearEpoch: 0,
  sitePreferenceGenerations: {},
  articlePreferenceGenerations: {},
  showFloatingDock: true,
  hiddenDockDomains: [],
  floatingDockTopRatio: 0.72,
  autoRestorePageTranslation: true,
  customModelPricing: {},
  budgetConfig: { ...DEFAULT_COST_BUDGET_CONFIG },
  persistScopedPreferences: true,
  sitePreferences: {},
  articlePreferences: {},
  proactiveAssistEnabled: false,
  settingsSyncVersion: 0,
  siteAutoAttach: {
    allSites: false,
    origins: [],
  },
};
