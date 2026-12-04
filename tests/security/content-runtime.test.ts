import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from '@testing-library/react';
import {
  bootstrapContentRuntime,
  CONTENT_RUNTIME_KEY,
  DEFAULT_CONTENT_PUBLIC_SETTINGS,
  getContentRuntimeState,
  teardownContentRuntime,
} from '../../src/content/index';
import { openBgStream, sendBgMessage } from '../../src/shared/messaging';
import type { ContentCommand, PageStateResponse, StreamEvent } from '../../src/shared/types/messages';
import type { ContentPublicSettings } from '../../src/shared/types/settings';

const EXT_ID = 'luminaread-runtime-test-ext';

type OnMessageListener = (
  msg: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (res?: unknown) => void,
) => boolean | void;

describe('content runtime lifecycle & security (src/content/index.ts)', () => {
  let listeners: OnMessageListener[];
  let addListenerMock: ReturnType<typeof vi.fn>;
  let removeListenerMock: ReturnType<typeof vi.fn>;
  let sendMessageMock: ReturnType<typeof vi.fn>;

  const emitMessage = (
    msg: ContentCommand,
    sender: Partial<chrome.runtime.MessageSender> = { id: EXT_ID },
  ) => {
    const sendResponse = vi.fn();
    let keepAlive = false;
    for (const fn of [...listeners]) {
      const ret = fn(msg, sender as chrome.runtime.MessageSender, sendResponse);
      if (ret === true) keepAlive = true;
    }
    return { sendResponse, keepAlive };
  };

  beforeEach(() => {
    teardownContentRuntime();
    document.head.innerHTML = '';
    document.body.innerHTML = '<article><p id="p1">Calm reading content for runtime verification.</p></article>';
    document.getElementById('luminaread-root')?.remove();
    document.getElementById('luminaread-page-markers-style')?.remove();
    window.history.replaceState(null, '', '/runtime-page');

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIO);

    listeners = [];
    addListenerMock = vi.fn((fn: OnMessageListener) => {
      listeners.push(fn);
    });
    removeListenerMock = vi.fn((fn: OnMessageListener) => {
      listeners = listeners.filter((item) => item !== fn);
    });

    sendMessageMock = vi.fn(async (req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return {
          ok: true,
          data: {
            ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
            settingsSyncVersion: 1,
            activeProviderFingerprint: 'fp:11112222333344445555666677778888',
          } satisfies ContentPublicSettings,
        };
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'GET_PAGE_USAGE') return { ok: true, data: null };
      return { ok: true, data: true };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: EXT_ID,
        onMessage: {
          addListener: addListenerMock,
          removeListener: removeListenerMock,
        },
        sendMessage: sendMessageMock,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          postMessage: vi.fn(),
          disconnect: vi.fn(),
        })),
      },
    });
  });

  afterEach(() => {
    act(() => {
      teardownContentRuntime();
    });
    document.getElementById('luminaread-root')?.remove();
    document.getElementById('luminaread-page-markers-style')?.remove();
    vi.restoreAllMocks();
  });

  it('guards concurrent double bootstrapContentRuntime() atomically and mounts only ONE shadow host and ONE listener', async () => {
    let resolveSettings!: (val: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return new Promise((resolve) => {
          resolveSettings = resolve;
        });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({ ok: true, data: null });
    });

    // Launch two concurrent injections before GET_PUBLIC_SETTINGS resolves
    const boot1 = bootstrapContentRuntime();
    const boot2 = bootstrapContentRuntime();

    expect(getContentRuntimeState()?.phase).toBe('booting');
    expect(addListenerMock).toHaveBeenCalledTimes(1);
    expect(
      sendMessageMock.mock.calls.filter(([req]) => req.type === 'GET_PUBLIC_SETTINGS'),
    ).toHaveLength(1);

    await act(async () => {
      resolveSettings({
        ok: true,
        data: {
          ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
          settingsSyncVersion: 1,
        },
      });
      await Promise.all([boot1, boot2]);
    });

    // Third call after mount is also a no-op
    await act(async () => {
      await bootstrapContentRuntime();
    });

    expect(document.querySelectorAll('#luminaread-root')).toHaveLength(1);
    expect(document.querySelectorAll('#luminaread-page-markers-style')).toHaveLength(1);
    expect(addListenerMock).toHaveBeenCalledTimes(1);
    expect(getContentRuntimeState()?.phase).toBe('mounted');
    // Closed Shadow DOM: .shadowRoot is null from outside
    expect(document.getElementById('luminaread-root')?.shadowRoot).toBeNull();
  });

  it('queues commands arriving while phase === booting and executes them in FIFO order once mounted (zero dropped cold-start commands)', async () => {
    let resolveSettings!: (val: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return new Promise((resolve) => {
          resolveSettings = resolve;
        });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') return Promise.resolve({ ok: true, data: [] });
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({ ok: true, data: null });
    });

    const bootPromise = bootstrapContentRuntime();
    expect(getContentRuntimeState()?.phase).toBe('booting');

    // Push a newer PUBLIC_SETTINGS_UPDATED while booting (preferredTranslationMode: 'chinese', syncVersion: 5)
    const pushedRes = emitMessage({
      type: 'PUBLIC_SETTINGS_UPDATED',
      settings: {
        ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
        settingsSyncVersion: 5,
        preferredTranslationMode: 'chinese',
      },
    });
    expect(pushedRes.sendResponse).toHaveBeenCalledWith({ ok: true });

    // Send cold-start Alt+T (TOGGLE_BILINGUAL) followed by GET_PAGE_STATE while still booting
    const toggleEv = emitMessage({
      type: 'TOGGLE_BILINGUAL',
      expectedUrl: `${window.location.origin}/runtime-page`,
    });
    const stateEv = emitMessage({ type: 'GET_PAGE_STATE' });

    expect(toggleEv.keepAlive).toBe(true);
    expect(stateEv.keepAlive).toBe(true);
    expect(toggleEv.sendResponse).not.toHaveBeenCalled();
    expect(stateEv.sendResponse).not.toHaveBeenCalled();

    // Resolve GET_PUBLIC_SETTINGS with older syncVersion: 2 ('bilingual') -> pushed syncVersion: 5 ('chinese') MUST win!
    await act(async () => {
      resolveSettings({
        ok: true,
        data: {
          ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
          settingsSyncVersion: 2,
          preferredTranslationMode: 'bilingual',
        },
      });
      await bootPromise;
    });

    await vi.waitFor(() => {
      expect(getContentRuntimeState()?.phase).toBe('mounted');
      expect(toggleEv.sendResponse).toHaveBeenCalledTimes(1);
      expect(stateEv.sendResponse).toHaveBeenCalledTimes(1);
    });

    expect(toggleEv.sendResponse).toHaveBeenCalledWith({
      ok: true,
      enabled: true,
      mode: 'chinese',
    });
    const statePayload = stateEv.sendResponse.mock.calls[0][0] as PageStateResponse;
    expect(statePayload.bilingualEnabled).toBe(true);
    expect(statePayload.translationMode).toBe('chinese');
  });

  it('responds to PING_CONTENT_READY, enforces expectedUrl checks, and ignores foreign sender IDs', async () => {
    await act(async () => {
      await bootstrapContentRuntime();
    });

    // Foreign extension sender is ignored completely
    const foreignPing = emitMessage({ type: 'PING_CONTENT_READY' }, { id: 'malicious-ext-id' });
    expect(foreignPing.sendResponse).not.toHaveBeenCalled();

    // Matching PING_CONTENT_READY succeeds
    const okPing = emitMessage({
      type: 'PING_CONTENT_READY',
      expectedUrl: `${window.location.origin}/runtime-page?utm_source=abc#heading`,
    });
    expect(okPing.sendResponse).toHaveBeenCalledWith({ ok: true, ready: true });

    // Mismatched expectedUrl on PING_CONTENT_READY returns ready: false
    const badPing = emitMessage({
      type: 'PING_CONTENT_READY',
      expectedUrl: 'https://other.example.com/different',
    });
    expect(badPing.sendResponse).toHaveBeenCalledWith({ ok: false, ready: false });

    // Mismatched expectedUrl on command returns PAGE_MISMATCH without mutating state
    const badCmd = emitMessage({
      type: 'SET_TRANSLATION_MODE',
      mode: 'chinese',
      expectedUrl: 'https://other.example.com/different',
    });
    expect(badCmd.sendResponse).toHaveBeenCalledWith({ ok: false, code: 'PAGE_MISMATCH' });

    const pageState = emitMessage({ type: 'GET_PAGE_STATE' });
    expect(pageState.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ translationMode: 'off' }),
    );
  });

  it('tears down DOM, styles, listeners, and runtime symbol on TEARDOWN_CONTENT_INSTANCE and allows clean remount', async () => {
    await act(async () => {
      await bootstrapContentRuntime();
    });

    expect(document.getElementById('luminaread-root')).not.toBeNull();
    expect(document.getElementById('luminaread-page-markers-style')).not.toBeNull();
    expect((globalThis as Record<PropertyKey, unknown>)[CONTENT_RUNTIME_KEY]).toBeDefined();
    expect(listeners).toHaveLength(1);

    let teardownRes!: ReturnType<typeof vi.fn>;
    await act(async () => {
      teardownRes = emitMessage({
        type: 'TEARDOWN_CONTENT_INSTANCE',
        reason: 'permission_revoked',
      }).sendResponse;
    });

    expect(teardownRes).toHaveBeenCalledWith({ ok: true });
    expect(document.getElementById('luminaread-root')).toBeNull();
    expect(document.getElementById('luminaread-page-markers-style')).toBeNull();
    expect((globalThis as Record<PropertyKey, unknown>)[CONTENT_RUNTIME_KEY]).toBeUndefined();
    expect(removeListenerMock).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(0);

    // Subsequent bootstrapContentRuntime() remounts cleanly
    await act(async () => {
      await bootstrapContentRuntime();
    });
    expect(document.querySelectorAll('#luminaread-root')).toHaveLength(1);
    expect(document.querySelectorAll('#luminaread-page-markers-style')).toHaveLength(1);
    expect(getContentRuntimeState()?.phase).toBe('mounted');
    expect(listeners).toHaveLength(1);
  });

  it('aborts pending booting bootstrap cleanly if TEARDOWN_CONTENT_INSTANCE arrives before GET_PUBLIC_SETTINGS resolves', async () => {
    let resolveSettings!: (val: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return new Promise((resolve) => {
          resolveSettings = resolve;
        });
      }
      return Promise.resolve({ ok: true, data: null });
    });

    const bootPromise = bootstrapContentRuntime();
    expect(getContentRuntimeState()?.phase).toBe('booting');

    const queuedCmd = emitMessage({ type: 'TOGGLE_BILINGUAL' });
    expect(queuedCmd.keepAlive).toBe(true);

    const teardownEv = emitMessage({
      type: 'TEARDOWN_CONTENT_INSTANCE',
      reason: 'disabled',
    });
    expect(teardownEv.sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(queuedCmd.sendResponse).toHaveBeenCalledWith({ ok: false, code: 'TEARDOWN' });
    expect(getContentRuntimeState()).toBeUndefined();
    expect(listeners).toHaveLength(0);

    // Late GET_PUBLIC_SETTINGS resolution MUST NOT mount any DOM, styles, or listeners
    await act(async () => {
      resolveSettings({
        ok: true,
        data: { ...DEFAULT_CONTENT_PUBLIC_SETTINGS, settingsSyncVersion: 1 },
      });
      await bootPromise;
    });

    expect(document.getElementById('luminaread-root')).toBeNull();
    expect(document.getElementById('luminaread-page-markers-style')).toBeNull();
    expect(getContentRuntimeState()).toBeUndefined();
    expect(listeners).toHaveLength(0);
  });

  it('prevents pending GET_SCAN_VOCABULARY resolution from recreating .lr-encounter-mark nodes after TEARDOWN_CONTENT_INSTANCE (F-001)', async () => {
    let resolveScanVocab: ((val: unknown) => void) | null = null;
    let deferScanVocab = true;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        return Promise.resolve({
          ok: true,
          data: {
            ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
            settingsSyncVersion: 1,
            activeProviderFingerprint: 'fp:11112222333344445555666677778888',
          } satisfies ContentPublicSettings,
        });
      }
      if (req.type === 'GET_SCAN_VOCABULARY') {
        if (deferScanVocab) {
          return new Promise((resolve) => {
            resolveScanVocab = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          data: [{ lemma: 'calm', inflections: ['calm'] }],
        });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return Promise.resolve({ ok: true, data: null });
      if (req.type === 'GET_PAGE_USAGE') return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({ ok: true, data: true });
    });

    await act(async () => {
      await bootstrapContentRuntime();
    });

    await vi.waitFor(() => {
      expect(resolveScanVocab).not.toBeNull();
    });
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);

    // Tear down the mounted runtime while GET_SCAN_VOCABULARY is still in flight
    await act(async () => {
      const teardownEv = emitMessage({
        type: 'TEARDOWN_CONTENT_INSTANCE',
        reason: 'permission_revoked',
      });
      expect(teardownEv.sendResponse).toHaveBeenCalledWith({ ok: true });
    });

    expect(getContentRuntimeState()).toBeUndefined();
    expect(document.getElementById('luminaread-root')).toBeNull();

    // Now resolve the stale in-flight GET_SCAN_VOCABULARY with a word present in document.body ("Calm")
    await act(async () => {
      resolveScanVocab!({
        ok: true,
        data: [{ lemma: 'calm', inflections: ['calm'] }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // ZERO .lr-encounter-mark nodes may be recreated in document.body after teardown
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);

    // Non-vacuous check: the exact same vocabulary DOES mark "Calm" when mounted normally
    deferScanVocab = false;
    await act(async () => {
      await bootstrapContentRuntime();
    });
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(1);
    });
    expect(document.querySelector('.lr-encounter-mark')?.textContent).toBe('Calm');

    // Teardown clears those marks cleanly
    await act(async () => {
      emitMessage({
        type: 'TEARDOWN_CONTENT_INSTANCE',
        reason: 'disabled',
      });
    });
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);
  });

  it('re-enrolls on persisted pageshow (BFCache restore), forwards refreshed settings + word scan, ignores non-persisted pageshow, and removes listener on teardown (Batch 3 F-010)', async () => {
    let settingsCallCount = 0;
    let scanVocabCallCount = 0;

    sendMessageMock.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        settingsCallCount += 1;
        const isRestored = settingsCallCount >= 2;
        return {
          ok: true,
          data: {
            ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
            settingsSyncVersion: isRestored ? 7 : 1,
            preferredTranslationMode: isRestored ? 'chinese' : 'bilingual',
            theme: isRestored ? 'dark' : 'system',
            activeProviderFingerprint: 'fp:bfcache111122223333444455556666',
          } satisfies ContentPublicSettings,
        };
      }
      if (req.type === 'GET_SCAN_VOCABULARY') {
        scanVocabCallCount += 1;
        return {
          ok: true,
          data: scanVocabCallCount >= 2 ? [{ lemma: 'calm', inflections: ['calm'] }] : [],
        };
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
      if (req.type === 'GET_PAGE_USAGE') return { ok: true, data: null };
      return { ok: true, data: true };
    });

    await act(async () => {
      await bootstrapContentRuntime();
    });

    await vi.waitFor(() => {
      expect(getContentRuntimeState()?.phase).toBe('mounted');
      expect(settingsCallCount).toBe(1);
      expect(scanVocabCallCount).toBe(1);
    });

    const dispatchPageShow = (persisted: boolean): void => {
      const ev = new Event('pageshow');
      Object.defineProperty(ev, 'persisted', { value: persisted, configurable: true });
      window.dispatchEvent(ev);
    };

    // Non-persisted pageshow MUST be ignored
    await act(async () => {
      dispatchPageShow(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(settingsCallCount).toBe(1);
    expect(scanVocabCallCount).toBe(1);

    // Persisted pageshow (BFCache restore) triggers GET_PUBLIC_SETTINGS re-enrollment,
    // forwards PUBLIC_SETTINGS_UPDATED (preferredTranslationMode: 'chinese'), and refreshes word scan
    await act(async () => {
      dispatchPageShow(true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(settingsCallCount).toBeGreaterThanOrEqual(2);
      expect(scanVocabCallCount).toBeGreaterThanOrEqual(2);
      expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(1);
    });
    expect(document.querySelector('.lr-encounter-mark')?.textContent).toBe('Calm');

    // Verify refreshed settings were applied to ContentApp (preferredTranslationMode -> 'chinese')
    let toggleRes!: ReturnType<typeof vi.fn>;
    await act(async () => {
      toggleRes = emitMessage({ type: 'TOGGLE_BILINGUAL' }).sendResponse;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toggleRes).toHaveBeenCalledWith({
      ok: true,
      enabled: true,
      mode: 'chinese',
    });

    // Teardown MUST remove the pageshow listener cleanly (zero leaks)
    await act(async () => {
      const teardownEv = emitMessage({
        type: 'TEARDOWN_CONTENT_INSTANCE',
        reason: 'permission_revoked',
      });
      expect(teardownEv.sendResponse).toHaveBeenCalledWith({ ok: true });
    });

    const settingsCountAfterTeardown = settingsCallCount;
    const scanCountAfterTeardown = scanVocabCallCount;

    await act(async () => {
      dispatchPageShow(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(settingsCallCount).toBe(settingsCountAfterTeardown);
    expect(scanVocabCallCount).toBe(scanCountAfterTeardown);
    expect(document.querySelectorAll('.lr-encounter-mark')).toHaveLength(0);
  });

  it('auto-re-enrolls live content documents via coalesced GET_PUBLIC_SETTINGS on STALE_DOCUMENT for RPC and streams, while failing closed when re-enrollment fails or aborted', async () => {
    // 1. sendBgMessage recovers from STALE_DOCUMENT via a single coalesced GET_PUBLIC_SETTINGS
    let enrolled = false;
    let reEnrollCalls = 0;
    let stateCalls = 0;
    let resolveReEnroll!: (val: unknown) => void;

    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        reEnrollCalls += 1;
        return new Promise((resolve) => {
          resolveReEnroll = (val) => {
            enrolled = true;
            resolve(val);
          };
        });
      }
      if (req.type === 'GET_PAGE_TRANSLATION_STATE') {
        stateCalls += 1;
        if (!enrolled) {
          return Promise.resolve({
            ok: false,
            code: 'STALE_DOCUMENT',
            error: '当前页面文档已过期，请刷新页面后重试。',
          });
        }
        return Promise.resolve({ ok: true, data: { mode: 'bilingual' } });
      }
      return Promise.resolve({ ok: true, data: null });
    });

    const p1 = sendBgMessage<{ mode: string }>({
      type: 'GET_PAGE_TRANSLATION_STATE',
      pageUrl: window.location.href,
    });
    const p2 = sendBgMessage<{ mode: string }>({
      type: 'GET_PAGE_TRANSLATION_STATE',
      pageUrl: window.location.href,
    });

    await vi.waitFor(() => {
      expect(reEnrollCalls).toBe(1);
    });
    resolveReEnroll({ ok: true, data: DEFAULT_CONTENT_PUBLIC_SETTINGS });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ mode: 'bilingual' });
    expect(r2).toEqual({ mode: 'bilingual' });
    expect(reEnrollCalls).toBe(1);
    expect(stateCalls).toBe(4);

    // 2. openBgStream recovers from STALE_DOCUMENT before progress (single retry) and coalesces concurrent streams
    enrolled = false;
    reEnrollCalls = 0;
    let portConnectCount = 0;

    const connectMock = vi.fn(() => {
      portConnectCount += 1;
      const msgListeners: Array<(ev: StreamEvent) => void> = [];
      const disconnectListeners: Array<() => void> = [];
      const portObj = {
        onMessage: { addListener: (fn: (ev: StreamEvent) => void) => msgListeners.push(fn) },
        onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
        disconnect: vi.fn(),
        postMessage: vi.fn(() => {
          queueMicrotask(() => {
            if (!enrolled) {
              msgListeners.forEach((fn) =>
                fn({
                  type: 'ERROR',
                  code: 'STALE_DOCUMENT',
                  error: '当前页面文档已过期，请刷新页面后重试。',
                }),
              );
            } else {
              msgListeners.forEach((fn) =>
                fn({
                  type: 'DONE',
                  payload: { fullProse: '', translations: ['重校验成功'] },
                }),
              );
            }
          });
        }),
      };
      return portObj;
    });

    (chrome.runtime as unknown as { connect: typeof connectMock }).connect = connectMock;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        reEnrollCalls += 1;
        enrolled = true;
        return Promise.resolve({ ok: true, data: DEFAULT_CONTENT_PUBLIC_SETTINGS });
      }
      return Promise.resolve({ ok: true, data: null });
    });

    const streamDone = vi.fn();
    const streamErr = vi.fn();
    openBgStream(
      {
        kind: 'TRANSLATE_BATCH',
        texts: ['Hello world'],
        pageTitle: 'Test',
        pageUrl: window.location.href,
        expectedPageUrl: window.location.href,
      },
      {
        onDelta: () => {},
        onDone: streamDone,
        onError: streamErr,
      },
    );

    await vi.waitFor(() => {
      expect(streamDone).toHaveBeenCalledTimes(1);
    });
    expect(streamErr).not.toHaveBeenCalled();
    expect(reEnrollCalls).toBe(1);
    expect(portConnectCount).toBe(2);

    // 3. Truly stale / revoked document fails closed cleanly after 1 re-enroll attempt (no loop)
    enrolled = false;
    reEnrollCalls = 0;
    portConnectCount = 0;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        reEnrollCalls += 1;
        return Promise.resolve({
          ok: false,
          code: 'STALE_DOCUMENT',
          error: '当前页面文档已过期，请刷新页面后重试。',
        });
      }
      return Promise.resolve({
        ok: false,
        code: 'STALE_DOCUMENT',
        error: '当前页面文档已过期，请刷新页面后重试。',
      });
    });

    const staleStreamErr = vi.fn();
    openBgStream(
      {
        kind: 'TRANSLATE_BATCH',
        texts: ['Stale text'],
        pageTitle: 'Test',
        pageUrl: window.location.href,
        expectedPageUrl: window.location.href,
      },
      {
        onDelta: () => {},
        onDone: vi.fn(),
        onError: staleStreamErr,
      },
    );

    await vi.waitFor(() => {
      expect(staleStreamErr).toHaveBeenCalledTimes(1);
    });
    expect(staleStreamErr).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'STALE_DOCUMENT' }),
    );
    expect(reEnrollCalls).toBe(1);
    expect(portConnectCount).toBe(1);

    await expect(
      sendBgMessage({ type: 'GET_PAGE_TRANSLATION_STATE', pageUrl: window.location.href }),
    ).rejects.toMatchObject({ code: 'STALE_DOCUMENT' });
    expect(reEnrollCalls).toBe(2);

    // 4. Aborting a stream while re-enrollment is in flight neither reconnects nor fires onError
    reEnrollCalls = 0;
    portConnectCount = 0;
    let resolveAbortedReEnroll!: (val: unknown) => void;
    sendMessageMock.mockImplementation((req: { type: string }) => {
      if (req.type === 'GET_PUBLIC_SETTINGS') {
        reEnrollCalls += 1;
        return new Promise((resolve) => {
          resolveAbortedReEnroll = resolve;
        });
      }
      return Promise.resolve({ ok: true, data: null });
    });

    const abortedErr = vi.fn();
    const abortedDone = vi.fn();
    const handle = openBgStream(
      {
        kind: 'TRANSLATE_BATCH',
        texts: ['Will abort'],
        pageTitle: 'Test',
        pageUrl: window.location.href,
        expectedPageUrl: window.location.href,
      },
      {
        onDelta: () => {},
        onDone: abortedDone,
        onError: abortedErr,
      },
    );

    await vi.waitFor(() => {
      expect(reEnrollCalls).toBe(1);
    });
    handle.abort();
    resolveAbortedReEnroll({ ok: true, data: DEFAULT_CONTENT_PUBLIC_SETTINGS });
    await Promise.resolve();
    await Promise.resolve();

    expect(portConnectCount).toBe(1);
    expect(abortedErr).not.toHaveBeenCalled();
    expect(abortedDone).not.toHaveBeenCalled();
  });
});
