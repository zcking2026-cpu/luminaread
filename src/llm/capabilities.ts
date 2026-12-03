import type { LlmModelCapabilities } from '../shared/types/llm';
import type { ProviderConfig } from '../shared/types/settings';

function extractModelBaseName(model: string): string {
  const normalized = model.trim().toLowerCase().replace(/^models\//, '');
  const slashIdx = normalized.lastIndexOf('/');
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

function isGpt5Model(baseName: string): boolean {
  return /^gpt-5(?=$|[-:.])/.test(baseName);
}

function isGpt5ChatModel(baseName: string): boolean {
  return /^gpt-5(?:\.\d+)?-chat(?=$|[-:.])/.test(baseName);
}

function isOpenAiReasoningModel(baseName: string): boolean {
  return (
    /^o[134](?:$|-|:)/.test(baseName) ||
    (isGpt5Model(baseName) && !isGpt5ChatModel(baseName)) ||
    baseName.includes('deepseek-reasoner') ||
    /^deepseek-r1(?:$|-|:)/.test(baseName) ||
    /^qwq(?:$|-|:)/.test(baseName)
  );
}

function resolveOpenAiMaxTokensParam(
  baseName: string,
): LlmModelCapabilities['maxTokensParam'] {
  if (/^o[134](?:$|-|:)/.test(baseName) || isGpt5Model(baseName)) {
    return 'max_completion_tokens';
  }
  return 'max_tokens';
}

function isThinkingCapableModel(type: ProviderConfig['type'], baseName: string): boolean {
  if (type === 'gemini') {
    return /^gemini-(?:2\.5|3)/.test(baseName) || baseName.includes('thinking');
  }
  if (type === 'anthropic') {
    return (
      baseName.includes('claude-3-7') ||
      baseName.includes('claude-3.7') ||
      baseName.includes('claude-sonnet-4') ||
      baseName.includes('claude-opus-4') ||
      baseName.includes('claude-haiku-4') ||
      baseName.includes('claude-4')
    );
  }
  return (
    isOpenAiReasoningModel(baseName) ||
    /^qwen3(?:$|-|:)/.test(baseName) ||
    baseName.includes('thinking') ||
    baseName.includes('reasoner')
  );
}

function resolveAnthropicMaxOutputTokens(baseName: string): number {
  if (
    baseName.includes('claude-3-7') ||
    baseName.includes('claude-3.7') ||
    baseName.includes('claude-sonnet-4') ||
    baseName.includes('claude-opus-4') ||
    baseName.includes('claude-haiku-4') ||
    baseName.includes('claude-4')
  ) {
    return 8192;
  }
  if (baseName.includes('claude-3-5') || baseName.includes('claude-3.5')) {
    return 8192;
  }
  return 4096;
}

export function resolveModelCapabilities(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
): LlmModelCapabilities {
  const baseName = extractModelBaseName(provider.model || '');

  switch (provider.type) {
    case 'anthropic':
      return {
        supportsTemperature: true,
        supportsStreaming: true,
        supportsStreamUsageOptions: false,
        supportsThinking: isThinkingCapableModel('anthropic', baseName),
        maxOutputTokens: resolveAnthropicMaxOutputTokens(baseName),
        maxTokensParam: 'max_tokens',
        supportsSystemRole: true,
        supportsListModels: true,
      };

    case 'gemini':
      return {
        supportsTemperature: true,
        supportsStreaming: true,
        supportsStreamUsageOptions: false,
        supportsThinking: isThinkingCapableModel('gemini', baseName),
        maxOutputTokens: 8192,
        maxTokensParam: 'max_tokens',
        supportsSystemRole: true,
        supportsListModels: true,
      };

    case 'openai-compatible':
    default: {
      const reasoning = isOpenAiReasoningModel(baseName);
      return {
        supportsTemperature: !reasoning,
        supportsStreaming: true,
        supportsStreamUsageOptions: true,
        supportsThinking: isThinkingCapableModel('openai-compatible', baseName),
        maxOutputTokens: 8192,
        maxTokensParam: resolveOpenAiMaxTokensParam(baseName),
        supportsSystemRole: !/^o1-(?:mini|preview)(?:$|-)/.test(baseName),
        supportsListModels: true,
      };
    }
  }
}
