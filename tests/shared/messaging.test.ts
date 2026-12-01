import { afterEach, describe, it, expect, vi } from 'vitest';
import { openBgStream } from '../../src/shared/messaging';

function stubChromeStreamPort() {
  const messageListeners: Array<(msg: unknown) => void> = [];
  const disconnectListeners: Array<() => void> = [];
  const disconnectMock = vi.fn();
  vi.stubGlobal('chrome', {
    runtime: {
      lastError: { message: 'Service worker terminated' },
      connect: vi.fn(() => ({
        onMessage: { addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn) },
        onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
        postMessage: vi.fn(),
        disconnect: disconnectMock,
      })),
    },
  });
  return {
    disconnectMock,
    emitMessage: (msg: unknown) => messageListeners.forEach((fn) => fn(msg)),
    emitDisconnect: () => disconnectListeners.forEach((fn) => fn()),
  };
}

describe('openBgStream resilience', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls onError when port disconnects unexpectedly before DONE/ERROR', () => {
    const port = stubChromeStreamPort();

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

    port.emitDisconnect();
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

  it('forwards BATCH_PROGRESS events without closing the port, then forwards DONE and disconnects', () => {
    const port = stubChromeStreamPort();

    const onDelta = vi.fn();
    const onBatchProgress = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    openBgStream(
      { kind: 'TRANSLATE_BATCH', texts: ['Hello', 'World'], pageTitle: 'Test' },
      { onDelta, onBatchProgress, onDone, onError },
    );

    port.emitMessage({ type: 'BATCH_PROGRESS', index: 0, text: '你', done: false });
    port.emitMessage({ type: 'BATCH_PROGRESS', index: 0, text: '你好', done: true });

    expect(onBatchProgress).toHaveBeenNthCalledWith(1, { index: 0, text: '你', done: false });
    expect(onBatchProgress).toHaveBeenNthCalledWith(2, { index: 0, text: '你好', done: true });
    expect(port.disconnectMock).not.toHaveBeenCalled();

    const payload = { fullProse: '', translations: ['你好', '世界'] };
    port.emitMessage({ type: 'DONE', payload });

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith(payload);
    expect(onError).not.toHaveBeenCalled();
    expect(port.disconnectMock).toHaveBeenCalledTimes(1);
  });

  it('does not throw when BATCH_PROGRESS arrives and onBatchProgress is omitted', () => {
    const port = stubChromeStreamPort();

    const onDone = vi.fn();
    const onError = vi.fn();

    openBgStream(
      { kind: 'TRANSLATE_BATCH', texts: ['Hello'], pageTitle: 'Test' },
      { onDelta: vi.fn(), onDone, onError },
    );

    expect(() => {
      port.emitMessage({ type: 'BATCH_PROGRESS', index: 0, text: '你好', done: true });
    }).not.toThrow();

    port.emitMessage({ type: 'DONE', payload: { fullProse: '', translations: ['你好'] } });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('prevents late BATCH_PROGRESS, DONE, and ERROR messages after abort()', () => {
    const port = stubChromeStreamPort();

    const onDelta = vi.fn();
    const onBatchProgress = vi.fn();
    const onDone = vi.fn();
    const onError = vi.fn();

    const handle = openBgStream(
      { kind: 'TRANSLATE_BATCH', texts: ['Hello'], pageTitle: 'Test' },
      { onDelta, onBatchProgress, onDone, onError },
    );

    handle.abort();
    expect(port.disconnectMock).toHaveBeenCalledTimes(1);

    port.emitMessage({ type: 'BATCH_PROGRESS', index: 0, text: '你好', done: true });
    port.emitMessage({ type: 'DONE', payload: { fullProse: '', translations: ['你好'] } });
    port.emitMessage({ type: 'ERROR', error: 'Late error', code: 'NETWORK_ERROR' });

    expect(onBatchProgress).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onDelta).not.toHaveBeenCalled();
  });

  it('forwards optional usage and usagePersisted on ERROR events to onError', () => {
    const port = stubChromeStreamPort();
    const onError = vi.fn();

    openBgStream(
      {
        kind: 'GENERATE_PUZZLE',
        sentence: {
          id: 's1',
          sentence: 'Clarity matters.',
          translation: '清晰很重要。',
          surroundingParagraph: 'Clarity matters.',
          sourceUrl: 'https://example.com',
          sourceTitle: 'Example',
          dissection: { coreTrunk: 'Clarity matters.', clauses: [], grammarPoints: [] },
          extensions: { patterns: [], examples: [] },
          followUpHistory: [],
          masteryLevel: 0,
          reviewCount: 0,
          muted: false,
          createdAt: 1,
          updatedAt: 1,
        },
        puzzleType: 'structure',
      },
      { onDelta: vi.fn(), onDone: vi.fn(), onError },
    );

    const sampleUsage = {
      id: 'usage_1',
      pageUrl: '',
      pageTitle: '安静书房',
      model: 'codex/gpt-6.2-sol',
      kind: 'GENERATE_PUZZLE' as const,
      promptTokens: 32,
      completionTokens: 18,
      totalTokens: 50,
      usageSource: 'api' as const,
      estimatedCostUsd: 0,
      pricingStatus: 'local-free' as const,
      cacheHitCount: 0,
      savedEstimatedTokens: 0,
      partialOrFailed: true,
      createdAt: 1000,
    };

    port.emitMessage({
      type: 'ERROR',
      error: 'Parse failed',
      code: 'PARSE_ERROR',
      usage: sampleUsage,
      usagePersisted: false,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith({
      message: 'Parse failed',
      code: 'PARSE_ERROR',
      usage: sampleUsage,
      usagePersisted: false,
    });
    expect(port.disconnectMock).toHaveBeenCalledTimes(1);
  });
});
