import type { ProviderConfig } from '../../shared/types/settings';
import { resolveAndValidateLlmEndpoint } from '../../shared/validation/url-security';
import { assertSafeStreamBytes, readBoundedErrorBody } from '../http-safety';
import {
  LlmError,
  type LlmAdapter,
  type LlmMessage,
  type RawUsage,
  type StreamOptions,
} from '../types';

interface AnthropicUsagePayload {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

function mergeAnthropicUsage(
  target: RawUsage,
  usage: AnthropicUsagePayload | null | undefined,
): boolean {
  if (!usage || typeof usage !== 'object') return false;
  let updated = false;
  if (typeof usage.input_tokens === 'number') {
    target.promptTokens = usage.input_tokens;
    updated = true;
  }
  if (typeof usage.cache_creation_input_tokens === 'number') {
    target.cacheCreationInputTokens = usage.cache_creation_input_tokens;
    updated = true;
  }
  if (typeof usage.cache_read_input_tokens === 'number') {
    target.cacheReadInputTokens = usage.cache_read_input_tokens;
    updated = true;
  }
  if (typeof usage.output_tokens === 'number') {
    target.completionTokens = usage.output_tokens;
    updated = true;
  }
  return updated;
}

export const anthropicAdapter: LlmAdapter = {
  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string> {
    const resolved = resolveAndValidateLlmEndpoint(config.baseUrl, '/messages');
    if (!resolved.ok) {
      throw new LlmError('INVALID_URL', resolved.error);
    }
    const endpoint = resolved.endpointUrl;

    const systemMsg = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const chatMessages = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: m.content,
      }));

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (config.apiKey.trim()) {
      headers['x-api-key'] = config.apiKey.trim();
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: options.signal,
      redirect: 'error',
      body: JSON.stringify({
        model: config.model.trim(),
        max_tokens: 4096,
        temperature: options.temperature ?? 0.3,
        stream: true,
        ...(systemMsg ? { system: systemMsg } : {}),
        messages: chatMessages,
      }),
    });

    if (!res.ok) {
      const errBody = await readBoundedErrorBody(res);
      const err = new Error(errBody || `HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    options.onResponseAccepted?.();

    let full = '';
    if (!res.body) return full;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalBytes = 0;
    const runningUsage: RawUsage = {};
    let streamError: Error | null = null;

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (!payload) return;
      let parsed: {
        type?: string;
        delta?: { type?: string; text?: string };
        message?: { usage?: AnthropicUsagePayload | null };
        usage?: AnthropicUsagePayload | null;
        error?: { type?: string; message?: string };
      };
      try {
        parsed = JSON.parse(payload);
      } catch {
        // Ignore keepalive frames
        return;
      }
      if (parsed.type === 'error') {
        const msg =
          parsed.error?.message ||
          parsed.error?.type ||
          'Anthropic stream error';
        streamError = new Error(msg);
        return;
      }
      if (parsed.type === 'message_start') {
        if (mergeAnthropicUsage(runningUsage, parsed.message?.usage)) {
          options.onUsage?.({ ...runningUsage });
        }
        return;
      }
      if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
        full += parsed.delta.text;
        options.onDelta?.(parsed.delta.text);
        return;
      }
      if (parsed.type === 'message_delta') {
        if (mergeAnthropicUsage(runningUsage, parsed.usage)) {
          options.onUsage?.({ ...runningUsage });
        }
      }
    };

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
          handleLine(line);
          if (streamError) {
            await reader.cancel().catch(() => {});
            throw streamError;
          }
        }
      }
      buffer += decoder.decode();
      if (buffer) {
        for (const line of buffer.split(/\r?\n/)) {
          handleLine(line);
          if (streamError) {
            throw streamError;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return full;
  },
};
