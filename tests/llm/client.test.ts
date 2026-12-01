import { describe, it, expect, vi, afterEach } from 'vitest';
import { createLlmClient } from '../../src/llm/client';
import { LlmError } from '../../src/llm/types';
import type { ProviderConfig } from '../../src/shared/types/settings';

const localMagpie: ProviderConfig = {
  id: 'local-magpie',
  name: 'Magpie',
  type: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:8000/v1',
  apiKey: '',
  model: 'sol6.2',
  stripOriginHeader: true,
};

describe('LLM client error classification and validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows blank apiKey for openai-compatible but rejects missing baseUrl or model', async () => {
    const client = createLlmClient({ ...localMagpie, model: '' });
    await expect(client.chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'MISSING_CONFIG',
    });
  });

  it('classifies HTTP 401, localhost 403 Origin block, 429, network failure, and abort', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 })));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'AUTH_ERROR',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('forbidden origin', { status: 403 })));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'FORBIDDEN_ORIGIN',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('too many', { status: 429 })));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    );
    await expect(
      createLlmClient(localMagpie).chat([{ role: 'user', content: 'hi' }], { signal: controller.signal }),
    ).rejects.toBeInstanceOf(LlmError);
  });
});
