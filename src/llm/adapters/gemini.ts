import type { ProviderConfig } from '../../shared/types/settings';
import type { LlmAdapter, LlmMessage, RawUsage, StreamOptions } from '../types';

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}

function emitGeminiUsage(
  usage: GeminiUsageMetadata | null | undefined,
  onUsage?: StreamOptions['onUsage'],
): void {
  if (!usage || typeof usage !== 'object' || !onUsage) return;
  const raw: RawUsage = {};
  let hasAny = false;
  if (typeof usage.promptTokenCount === 'number') {
    raw.promptTokens = usage.promptTokenCount;
    hasAny = true;
  }
  if (typeof usage.candidatesTokenCount === 'number') {
    raw.completionTokens = usage.candidatesTokenCount;
    hasAny = true;
  }
  if (typeof usage.thoughtsTokenCount === 'number') {
    raw.thinkingTokens = usage.thoughtsTokenCount;
    hasAny = true;
  }
  if (typeof usage.totalTokenCount === 'number') {
    raw.totalTokens = usage.totalTokenCount;
    hasAny = true;
  }
  if (hasAny) {
    onUsage(raw);
  }
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export const geminiAdapter: LlmAdapter = {
  async streamChat(
    config: ProviderConfig,
    messages: LlmMessage[],
    options: StreamOptions,
  ): Promise<string> {
    const base = trimTrailingSlash(config.baseUrl);
    const model = encodeURIComponent(config.model.trim());
    const keyParam = config.apiKey.trim() ? `&key=${encodeURIComponent(config.apiKey.trim())}` : '';
    const endpoint = `${base}/models/${model}:streamGenerateContent?alt=sse${keyParam}`;

    const systemMsg = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: options.temperature ?? 0.3,
      },
    };
    if (systemMsg) {
      body.systemInstruction = { parts: [{ text: systemMsg }] };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options.signal,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const err = new Error(errBody || `HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    options.onResponseAccepted?.();

    let full = '';
    if (!res.body) {
      return full;
    }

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
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: GeminiUsageMetadata | null;
        };
        const text =
          parsed.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
        if (text) {
          full += text;
          options.onDelta?.(text);
        }
        emitGeminiUsage(parsed.usageMetadata, options.onUsage);
      } catch {
        // Ignore partial frames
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
    buffer += decoder.decode();
    if (buffer) buffer.split(/\r?\n/).forEach(handleLine);

    return full;
  },
};
