import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetConcurrencyForTest } from '../../src/background/concurrency';
import { resetDnrStateForTest } from '../../src/background/dnr';
import { attachStreamPort, STREAM_PORT_NAME } from '../../src/background/stream-handler';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import { BilingualTranslator } from '../../src/content/bilingual-translator';
import { createTranslateBatchStreamBridge } from '../../src/content/translate-batch-bridge';
import * as llmClientModule from '../../src/llm/client';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { getDb, resetDbForTest } from '../../src/storage/db';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';
import { makeLegacyCacheKey } from '../../src/storage/translation-cache-repo';

const EXT_ID = 'test-id';

interface RecordedIO {
  callback: IntersectionObserverCallback;
  elements: Element[];
}

function createPairedPortFactory(options: {
  pageUrl: string;
  suppressBatchProgress?: boolean;
}) {
  let connectCount = 0;

  const connect = vi.fn((_connectInfo?: chrome.runtime.ConnectInfo): chrome.runtime.Port => {
    connectCount += 1;

    const clientMsgListeners: Array<(msg: unknown) => void> = [];
    const clientDisconnectListeners: Array<() => void> = [];
    const bgMsgListeners: Array<(msg: unknown) => void> = [];
    const bgDisconnectListeners: Array<() => void> = [];
    let closed = false;

    const clientPort = {
      name: STREAM_PORT_NAME,
      postMessage(msg: unknown) {
        if (closed) return;
        const cloned = JSON.parse(JSON.stringify(msg));
        queueMicrotask(() => {
          if (closed) return;
          for (const fn of [...bgMsgListeners]) fn(cloned);
        });
      },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of [...bgDisconnectListeners]) fn();
      },
      onMessage: {
        addListener(fn: (msg: unknown) => void) {
          clientMsgListeners.push(fn);
        },
        removeListener(fn: (msg: unknown) => void) {
          const idx = clientMsgListeners.indexOf(fn);
          if (idx >= 0) clientMsgListeners.splice(idx, 1);
        },
        hasListener(fn: (msg: unknown) => void) {
          return clientMsgListeners.includes(fn);
        },
        hasListeners() {
          return clientMsgListeners.length > 0;
        },
      },
      onDisconnect: {
        addListener(fn: () => void) {
          clientDisconnectListeners.push(fn);
        },
        removeListener(fn: () => void) {
          const idx = clientDisconnectListeners.indexOf(fn);
          if (idx >= 0) clientDisconnectListeners.splice(idx, 1);
        },
        hasListener(fn: () => void) {
          return clientDisconnectListeners.includes(fn);
        },
        hasListeners() {
          return clientDisconnectListeners.length > 0;
        },
      },
    } as unknown as chrome.runtime.Port;

    const bgPort = {
      name: STREAM_PORT_NAME,
      sender: {
        id: EXT_ID,
        frameId: 0,
        documentId: 'doc-legacy-1',
        url: options.pageUrl,
        tab: { id: 1, url: options.pageUrl },
      } as chrome.runtime.MessageSender,
      postMessage(msg: unknown) {
        if (closed) return;
        const serialized = JSON.parse(JSON.stringify(msg)) as { type?: string };
        if (options.suppressBatchProgress && serialized?.type === 'BATCH_PROGRESS') {
          return;
        }
        queueMicrotask(() => {
          if (closed) return;
          for (const fn of [...clientMsgListeners]) fn(serialized);
        });
      },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of [...clientDisconnectListeners]) fn();
      },
      onMessage: {
        addListener(fn: (msg: unknown) => void) {
          bgMsgListeners.push(fn);
        },
        removeListener(fn: (msg: unknown) => void) {
          const idx = bgMsgListeners.indexOf(fn);
          if (idx >= 0) bgMsgListeners.splice(idx, 1);
        },
        hasListener(fn: (msg: unknown) => void) {
          return bgMsgListeners.includes(fn);
        },
        hasListeners() {
          return bgMsgListeners.length > 0;
        },
      },
      onDisconnect: {
        addListener(fn: () => void) {
          bgDisconnectListeners.push(fn);
        },
        removeListener(fn: () => void) {
          const idx = bgDisconnectListeners.indexOf(fn);
          if (idx >= 0) bgDisconnectListeners.splice(idx, 1);
        },
        hasListener(fn: () => void) {
          return bgDisconnectListeners.includes(fn);
        },
        hasListeners() {
          return bgDisconnectListeners.length > 0;
        },
      },
    } as unknown as chrome.runtime.Port;

    attachStreamPort(bgPort);
    return clientPort;
  });

  return {
    connect,
    getConnectCount: () => connectCount,
  };
}

describe('Legacy DB v3 provenance end-to-end (F-005)', () => {
  const pageUrl = 'https://example.com/legacy-provenance-e2e';
  const legacyTranslation = '旧版保留 [[hl]]legacy[[/hl]] 文本';
  let observers: RecordedIO[] = [];

  beforeEach(async () => {
    observers = [];
    await resetDbForTest();
    await resetSettingsStoreForTest();
    await resetTrustStateForTest();
    await recordActiveDocument(1, { documentId: 'doc-legacy-1', url: pageUrl });
    resetConcurrencyForTest();
    resetDnrStateForTest();

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      private record: RecordedIO;
      constructor(cb: IntersectionObserverCallback) {
        this.record = { callback: cb, elements: [] };
        observers.push(this.record);
      }
      observe(el: Element) {
        this.record.elements.push(el);
      }
      unobserve(el: Element) {
        this.record.elements = this.record.elements.filter((e) => e !== el);
      }
      disconnect() {
        this.record.elements = [];
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIO);

    // Seed pre-feature DB v3 entry (no markupFormat property -> undefined)
    const provider = DEFAULT_SETTINGS.primaryProvider;
    const baseFp = makeProviderFingerprint(provider);
    const legacySourceText = 'First legacy sentence.Second legacy sentence.';
    const legacyKey = makeLegacyCacheKey(baseFp, legacySourceText);

    const db = await getDb();
    await db.put('translationCache', {
      key: legacyKey,
      model: provider.model,
      providerFingerprint: baseFp,
      sourceText: legacySourceText,
      translation: legacyTranslation,
      createdAt: 100,
      lastUsedAt: 100,
    });
    await db.put('pageTranslationStates', {
      pageUrl,
      pageTitle: 'Legacy Provenance E2E',
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: provider.model,
      cacheEpoch: 1,
      cachedKeys: [legacyKey],
      pageOverrides: {},
      updatedAt: 100,
    });

    document.body.innerHTML = `
      <article>
        <p id="p1">First legacy sentence.<br>Second legacy sentence.</p>
        <p id="p2">First legacy sentence.<br>Second legacy sentence.</p>
      </article>
    `;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetDbForTest();
  });

  it('preserves literal legacy [[hl]] text across BATCH_PROGRESS + DONE over real JSON-IPC bridge and reuses memory cache with 0 extra ports', async () => {
    const portFactory = createPairedPortFactory({ pageUrl, suppressBatchProgress: false });
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
        connect: portFactory.connect,
        lastError: undefined,
      },
    });
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');
    const settledPayloads: Array<{ usagePersisted?: boolean; hadError?: boolean }> = [];

    const translator = new BilingualTranslator({
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
      translateBatchStream: createTranslateBatchStreamBridge({
        getPageUrl: () => pageUrl,
        onBatchSettled: (info) => settledPayloads.push(info),
      }),
    });

    translator.restoreCachedMode('bilingual');
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const obs = observers[observers.length - 1];

    // Intersect paragraph #1 through real bridge -> openBgStream -> JSON port -> attachStreamPort -> fake-indexeddb
    obs.callback(
      [{ target: p1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block1 = p1.nextElementSibling as HTMLElement | null;
      expect(block1?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block1?.dataset.lrLoading).toBe('false');
      expect(settledPayloads).toHaveLength(1);
    });

    expect(createClientSpy).not.toHaveBeenCalled();
    expect(portFactory.getConnectCount()).toBe(1);
    expect(settledPayloads[0]).toEqual({ usagePersisted: true, hadError: false });

    const block1 = p1.nextElementSibling as HTMLElement;
    expect(block1.textContent).toBe(legacyTranslation);
    expect(block1.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    // Intersect identical paragraph #2 -> memory reuse with 0 additional port connections
    obs.callback(
      [{ target: p2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(p2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });

    expect(portFactory.getConnectCount()).toBe(1);
    expect(createClientSpy).not.toHaveBeenCalled();
    const block2 = p2.nextElementSibling as HTMLElement;
    expect(block2.textContent).toBe(legacyTranslation);
    expect(block2.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    translator.destroy();
  });

  it('preserves literal legacy [[hl]] text when BATCH_PROGRESS is suppressed (final-only DONE with JSON-null translationMarkupFormats) and reuses memory cache', async () => {
    const portFactory = createPairedPortFactory({ pageUrl, suppressBatchProgress: true });
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
        connect: portFactory.connect,
        lastError: undefined,
      },
    });
    const createClientSpy = vi.spyOn(llmClientModule, 'createLlmClient');
    const settledPayloads: Array<{ usagePersisted?: boolean; hadError?: boolean }> = [];

    const translator = new BilingualTranslator({
      style: 'subtle',
      translationStyle: 'standard',
      highlightKeyPoints: true,
      getPageUrl: () => pageUrl,
      translateBatchStream: createTranslateBatchStreamBridge({
        getPageUrl: () => pageUrl,
        onBatchSettled: (info) => settledPayloads.push(info),
      }),
    });

    translator.restoreCachedMode('bilingual');
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const obs = observers[observers.length - 1];

    obs.callback(
      [{ target: p1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      const block1 = p1.nextElementSibling as HTMLElement | null;
      expect(block1?.classList.contains('lr-bilingual-block')).toBe(true);
      expect(block1?.dataset.lrLoading).toBe('false');
      expect(settledPayloads).toHaveLength(1);
    });

    expect(createClientSpy).not.toHaveBeenCalled();
    expect(portFactory.getConnectCount()).toBe(1);

    const block1 = p1.nextElementSibling as HTMLElement;
    expect(block1.textContent).toBe(legacyTranslation);
    expect(block1.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    // Intersect staggered paragraph #2 -> memory reuse with 0 additional port connections
    obs.callback(
      [{ target: p2, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    await vi.waitFor(() => {
      expect(p2.nextElementSibling?.classList.contains('lr-bilingual-block')).toBe(true);
    });

    expect(portFactory.getConnectCount()).toBe(1);
    expect(createClientSpy).not.toHaveBeenCalled();
    const block2 = p2.nextElementSibling as HTMLElement;
    expect(block2.textContent).toBe(legacyTranslation);
    expect(block2.querySelectorAll('mark.lr-key-highlight')).toHaveLength(0);

    translator.destroy();
  });
});
