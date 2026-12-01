import type { ProviderConfig } from '../../shared/types/settings';
import type { LlmAdapter, LlmMessage, StreamOptions } from '../types';

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export const anthropicAdapter: LlmAdapter = {
  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string> {
    const endpoint = `${trimTrailingSlash(config.baseUrl)}/messages`;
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
      body: JSON.stringify({
        model: config.model.trim(),
        max_tokens: 2048,
        temperature: options.temperature ?? 0.3,
        stream: true,
        ...(systemMsg ? { system: systemMsg } : {}),
        messages: chatMessages,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const err = new Error(errBody || `HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    let full = '';
    if (!res.body) return full;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (!payload) return;
      try {
        const parsed = JSON.parse(payload) as {
          type?: string;
          delta?: { type?: string; text?: string };
        };
        if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
          full += parsed.delta.text;
          options.onDelta?.(parsed.delta.text);
        }
      } catch {
        // Ignore keepalive frames
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      lines.forEach(handleLine);
    }
    if (buffer) handleLine(buffer);

    return full;
  },
};
