import type { ProviderConfig } from '../../shared/types/settings';
import { normalizeBaseUrl } from '../../shared/utils/url';
import { resolveAndValidateLlmEndpoint } from '../../shared/validation/url-security';
import {
  assertSafeStreamBytes,
  MAX_JSON_RESPONSE_BYTES,
  MAX_STREAM_RESPONSE_BYTES,
  readBoundedErrorBody,
  readBoundedText,
} from '../http-safety';
import {
  LlmError,
  type LlmAdapter,
  type LlmMessage,
  type ModelInfo,
  type RawUsage,
  type StreamOptions,
} from '../types';

const endpointsWithoutStreamOptions = new Set<string>();

export function resetStreamOptionsDowngradeCacheForTest(): void {
  endpointsWithoutStreamOptions.clear();
}

interface OpenAiUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function emitOpenAiUsage(
  usage: OpenAiUsagePayload | null | undefined,
  onUsage?: StreamOptions['onUsage'],
): void {
  if (!usage || typeof usage !== 'object' || !onUsage) return;
  const raw: RawUsage = {};
  let hasAny = false;
  if (typeof usage.prompt_tokens === 'number') {
    raw.promptTokens = usage.prompt_tokens;
    hasAny = true;
  }
  if (typeof usage.completion_tokens === 'number') {
    raw.completionTokens = usage.completion_tokens;
    hasAny = true;
  }
  if (typeof usage.total_tokens === 'number') {
    raw.totalTokens = usage.total_tokens;
    hasAny = true;
  }
  if (hasAny) {
    onUsage(raw);
  }
}

async function consumeSseLines(
  response: Response,
  onData: (data: string) => void,
): Promise<void> {
  if (!response.body) {
    const text = await readBoundedText(response, MAX_STREAM_RESPONSE_BYTES);
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) {
        onData(trimmed.slice(5).trim());
      }
    }
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        try {
          assertSafeStreamBytes(totalBytes);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        }
        buffer += decoder.decode(value, { stream: true });
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:')) {
          onData(trimmed.slice(5).trim());
        }
      }
    }

    buffer += decoder.decode();
    for (const line of buffer.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) {
        onData(trimmed.slice(5).trim());
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export const openAiCompatibleAdapter = {
  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/chat/completions');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;
    const normBase = normalizeBaseUrl(config.baseUrl);
    const includeStreamOptions = !normBase || !endpointsWithoutStreamOptions.has(normBase);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const apiKey = config.apiKey?.trim();
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const buildBody = (withStreamOptions: boolean): string =>
      JSON.stringify({
        model: config.model.trim(),
        messages,
        temperature: options.temperature ?? 0.3,
        stream: true,
        ...(withStreamOptions ? { stream_options: { include_usage: true } } : {}),
      });

    let res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: options.signal,
      redirect: 'error',
      body: buildBody(includeStreamOptions),
    });

    if (includeStreamOptions && res.status === 400) {
      await res.body?.cancel().catch(() => {});
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: options.signal,
        redirect: 'error',
        body: buildBody(false),
      });
      if (res.ok && normBase) {
        endpointsWithoutStreamOptions.add(normBase);
      }
    }

    if (!res.ok) {
      const errBody = await readBoundedErrorBody(res);
      const err = new Error(errBody || `HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    options.onResponseAccepted?.();

    const contentType = res.headers.get('content-type') ?? '';
    // Graceful fallback if local gateway ignores stream=true and returns plain JSON
    if (contentType.includes('application/json')) {
      const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
      const data = JSON.parse(jsonText) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: OpenAiUsagePayload | null;
      };
      const text = data.choices?.[0]?.message?.content ?? '';
      if (text) options.onDelta?.(text);
      emitOpenAiUsage(data.usage, options.onUsage);
      return text;
    }

    let full = '';
    await consumeSseLines(res, (data) => {
      if (!data || data === '[DONE]') return;
      try {
        const parsed = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
          usage?: OpenAiUsagePayload | null;
        };
        const delta =
          parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? '';
        if (delta) {
          full += delta;
          options.onDelta?.(delta);
        }
        emitOpenAiUsage(parsed.usage, options.onUsage);
      } catch {
        // Ignore non-JSON keepalive lines
      }
    });

    return full;
  },

  async listModels(config: ProviderConfig, signal?: AbortSignal): Promise<ModelInfo[]> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/models');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;
    const headers: Record<string, string> = {};
    const apiKey = config.apiKey?.trim();
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
    const res = await fetch(endpoint, { method: 'GET', headers, signal, redirect: 'error' });
    if (!res.ok) {
      const errBody = await readBoundedErrorBody(res);
      const err = new Error(errBody || `HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const jsonText = await readBoundedText(res, MAX_JSON_RESPONSE_BYTES);
    const json = JSON.parse(jsonText) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(json.data)) return [];
    return json.data
      .filter((m): m is { id: string } => typeof m?.id === 'string' && m.id.length > 0)
      .map((m) => ({ id: m.id }));
  },
} satisfies LlmAdapter;
