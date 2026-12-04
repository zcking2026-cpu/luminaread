import { resolveModelCapabilities } from '../llm/capabilities';
import type { LlmModelCapabilities } from '../shared/types/llm';
import type {
  ProviderConfig,
  PublicProviderConfig,
  TranslationStyle,
} from '../shared/types/settings';

export type ModelRoutingTaskKind =
  | 'ordinary_translation'
  | 'high_accuracy_translation'
  | 'complex_understanding'
  | 'article_summary'
  | 'terminology_lookup';

export type RoutableProviderConfig = ProviderConfig | PublicProviderConfig;

export interface ModelRouteDecision<
  TProvider extends RoutableProviderConfig = ProviderConfig,
> {
  taskKind: ModelRoutingTaskKind;
  provider: TProvider;
  slot: 'primary' | 'fast';
  capabilities: LlmModelCapabilities;
  reason: string;
  shouldStream: boolean;
  supportsThinking: boolean;
  supportsListModels: boolean;
  localFirst: boolean;
}

function isConfiguredFastProvider<TProvider extends RoutableProviderConfig>(
  provider: TProvider | null | undefined,
): provider is TProvider {
  return Boolean(
    provider &&
      provider.baseUrl.trim().length > 0 &&
      provider.model.trim().length > 0,
  );
}

export function resolveTranslationTaskKind(options: {
  style: TranslationStyle;
  isRecovery?: boolean;
  isConciseFallback?: boolean;
}): 'ordinary_translation' | 'high_accuracy_translation' {
  if (
    options.isRecovery === true ||
    options.isConciseFallback === true ||
    options.style === 'professional' ||
    options.style === 'faithful'
  ) {
    return 'high_accuracy_translation';
  }
  return 'ordinary_translation';
}

export function routeModelForTask<
  TProvider extends RoutableProviderConfig = ProviderConfig,
>(
  settings: {
    primaryProvider: TProvider;
    fastTranslationProvider: TProvider | null;
  },
  taskKind: ModelRoutingTaskKind,
): ModelRouteDecision<TProvider> {
  const configuredFast: TProvider | null = isConfiguredFastProvider(
    settings.fastTranslationProvider,
  )
    ? settings.fastTranslationProvider
    : null;

  let provider: TProvider;
  let slot: 'primary' | 'fast';
  let reason: string;
  let localFirst = false;

  switch (taskKind) {
    case 'ordinary_translation':
      if (configuredFast !== null) {
        provider = configuredFast;
        slot = 'fast';
        reason = 'ordinary_translation_uses_fast';
      } else {
        provider = settings.primaryProvider;
        slot = 'primary';
        reason = 'ordinary_translation_fallback_to_primary';
      }
      break;

    case 'high_accuracy_translation':
      provider = settings.primaryProvider;
      slot = 'primary';
      reason = 'high_accuracy_requires_primary';
      break;

    case 'complex_understanding':
      provider = settings.primaryProvider;
      slot = 'primary';
      reason = 'complex_understanding_requires_primary';
      break;

    case 'article_summary':
      provider = settings.primaryProvider;
      slot = 'primary';
      reason = 'article_summary_requires_primary';
      break;

    case 'terminology_lookup':
      localFirst = true;
      if (configuredFast !== null) {
        provider = configuredFast;
        slot = 'fast';
        reason = 'terminology_lookup_local_first_fast_fallback';
      } else {
        provider = settings.primaryProvider;
        slot = 'primary';
        reason = 'terminology_lookup_local_first_primary_fallback';
      }
      break;
  }

  const capabilities = resolveModelCapabilities(provider);

  return {
    taskKind,
    provider,
    slot,
    capabilities,
    reason,
    shouldStream: capabilities.supportsStreaming,
    supportsThinking: capabilities.supportsThinking,
    supportsListModels: capabilities.supportsListModels,
    localFirst,
  };
}
