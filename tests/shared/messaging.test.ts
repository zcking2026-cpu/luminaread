import { describe, it, expect, vi } from 'vitest';
import { openBgStream } from '../../src/shared/messaging';

describe('openBgStream resilience', () => {
  it('calls onError when port disconnects unexpectedly before DONE/ERROR', () => {
    const disconnectListeners: Array<() => void> = [];
    vi.stubGlobal('chrome', {
      runtime: {
        lastError: { message: 'Service worker terminated' },
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
    });

    const onError = vi.fn();
    openBgStream(
      {
        kind: 'WORD_LOOKUP',
        word: 'test',
        sentence: 'A test.',
        paragraph: 'A test.',
        sourceUrl: 'https://a.com',
        sourceTitle: 'A',
      },
      { onDelta: vi.fn(), onDone: vi.fn(), onError },
    );

    disconnectListeners.forEach((fn) => fn());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'NETWORK_ERROR' }),
    );
  });

  it('calls onError safely when chrome.runtime.connect throws (extension context invalidated)', () => {
    vi.stubGlobal('chrome', {
      runtime: {
        connect: vi.fn(() => {
          throw new Error('Extension context invalidated.');
        }),
      },
    });

    const onError = vi.fn();
    openBgStream(
      {
        kind: 'WORD_LOOKUP',
        word: 'test',
        sentence: 'A test.',
        paragraph: 'A test.',
        sourceUrl: 'https://a.com',
        sourceTitle: 'A',
      },
      { onDelta: vi.fn(), onDone: vi.fn(), onError },
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toContain('Extension context invalidated');
  });
});
