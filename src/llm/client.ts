import type { ProviderConfig } from '../shared/types/settings';
import { openAiCompatibleAdapter } from './adapters/openai-compatible';
import { geminiAdapter } from './adapters/gemini';
import { anthropicAdapter } from './adapters/anthropic';
import { LlmError, type LlmAdapter, type LlmMessage, type ModelInfo, type StreamOptions } from './types';

function isLocalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === 'localhost' ||
      u.hostname === '127.0.0.1' ||
      u.hostname === '::1' ||
      u.hostname.startsWith('192.168.') ||
      u.hostname.startsWith('10.')
    );
  } catch {
    return false;
  }
}

function getAdapter(config: ProviderConfig): LlmAdapter {
  switch (config.type) {
    case 'gemini':
      return geminiAdapter;
    case 'anthropic':
      return anthropicAdapter;
    default:
      return openAiCompatibleAdapter;
  }
}

function validateConfig(config: ProviderConfig): void {
  if (!config.baseUrl?.trim() || !config.model?.trim()) {
    throw new LlmError(
      'MISSING_CONFIG',
      '请先在“安静书房 → 模型设置”中填写完整的接口地址（Base URL）和模型名称。',
    );
  }
  if (config.type !== 'openai-compatible' && !config.apiKey?.trim()) {
    throw new LlmError('MISSING_CONFIG', '该原生接口需要填写 API Key 后才能调用。');
  }
}

function classifyError(err: unknown, config: ProviderConfig): LlmError {
  if (err instanceof LlmError) return err;

  if (err instanceof Error && err.name === 'AbortError') {
    return new LlmError('ABORTED', '请求已取消。');
  }

  const status = (err as { status?: number } | undefined)?.status;
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (status === 401) {
    return new LlmError('AUTH_ERROR', '接口鉴权失败（401），请检查 API Key 是否正确。', 401);
  }
  if (status === 403) {
    if (isLocalUrl(config.baseUrl)) {
      return new LlmError(
        'FORBIDDEN_ORIGIN',
        '本地模型接口返回 403，通常是 Origin 请求头被拦截；请在设置中开启“自动剥离 Origin 请求头”并保存后重试。',
        403,
      );
    }
    return new LlmError('AUTH_ERROR', '接口拒绝访问（403），请检查密钥权限或模型名称。', 403);
  }
  if (status === 429) {
    return new LlmError('RATE_LIMIT', '请求频率受限（429），稍等片刻再试。', 429);
  }
  if (status && status >= 400) {
    return new LlmError('PROVIDER_ERROR', `模型服务返回错误（HTTP ${status}）：${rawMessage.slice(0, 180)}`, status);
  }

  if (err instanceof TypeError || /fetch|network|ECONNREFUSED/i.test(rawMessage)) {
    const hint = isLocalUrl(config.baseUrl)
      ? '无法连接本地模型服务，请确认 Magpie / 本地接口已启动且端口地址正确。'
      : '网络连接失败，请检查接口地址与网络代理设置。';
    return new LlmError('NETWORK_ERROR', hint);
  }

  return new LlmError('PROVIDER_ERROR', rawMessage || '模型调用发生未知错误。');
}

export function createLlmClient(config: ProviderConfig) {
  const adapter = getAdapter(config);

  async function streamChat(messages: LlmMessage[], options: StreamOptions = {}): Promise<string> {
    validateConfig(config);
    try {
      return await adapter.streamChat(config, messages, options);
    } catch (err) {
      throw classifyError(err, config);
    }
  }

  async function chat(messages: LlmMessage[], options: Omit<StreamOptions, 'onDelta'> = {}): Promise<string> {
    return streamChat(messages, options);
  }

  async function testConnection(signal?: AbortSignal): Promise<{ ok: true; latencyMs: number }> {
    validateConfig(config);
    const start = Date.now();
    await streamChat([{ role: 'user', content: 'Reply with OK.' }], { signal, temperature: 0 });
    return { ok: true, latencyMs: Date.now() - start };
  }

  async function listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (!config.baseUrl?.trim()) {
      throw new LlmError('MISSING_CONFIG', '请先填写接口地址（Base URL）。');
    }
    if (!adapter.listModels) {
      return [];
    }
    try {
      return await adapter.listModels(config, signal);
    } catch (err) {
      throw classifyError(err, config);
    }
  }

  return { streamChat, chat, testConnection, listModels };
}
