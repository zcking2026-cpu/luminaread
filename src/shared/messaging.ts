import type { UsageLogEntry } from './types/usage';
import type { TranslationMarkupFormat } from './types/settings';
import type {
  BatchProgressEventMeta,
  RuntimeRequest,
  RuntimeResponse,
  StreamDonePayload,
  StreamEvent,
  StreamRequest,
} from './types/messages';

export const STREAM_PORT_NAME = 'luminaread-stream';

let inFlightReEnroll: Promise<boolean> | null = null;

function isWebContentContext(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.location?.protocol === 'http:' || window.location?.protocol === 'https:') &&
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime?.sendMessage === 'function'
  );
}

/**
 * Performs a single coalesced `GET_PUBLIC_SETTINGS` handshake from a live web
 * content script so the background worker can fail-closed revalidate the active
 * `documentId` via `chrome.tabs.get` + `PING_CONTENT_READY` (e.g. after an
 * iframe load, `history.replaceState`, or SW restart marked `needsRevalidation`).
 */
function reEnrollLiveContentDocument(): Promise<boolean> {
  if (!isWebContentContext()) {
    return Promise.resolve(false);
  }
  if (inFlightReEnroll) {
    return inFlightReEnroll;
  }
  const run = (async (): Promise<boolean> => {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'GET_PUBLIC_SETTINGS',
      } satisfies RuntimeRequest)) as RuntimeResponse | undefined;
      return Boolean(res && res.ok === true);
    } catch {
      return false;
    }
  })();
  inFlightReEnroll = run;
  void run.finally(() => {
    if (inFlightReEnroll === run) {
      inFlightReEnroll = null;
    }
  });
  return run;
}

export async function sendBgMessage<T = unknown>(req: RuntimeRequest): Promise<T> {
  let res = (await chrome.runtime.sendMessage(req)) as RuntimeResponse<T> | undefined;
  if (
    res &&
    !res.ok &&
    res.code === 'STALE_DOCUMENT' &&
    req.type !== 'GET_PUBLIC_SETTINGS' &&
    req.type !== 'GET_SETTINGS' &&
    isWebContentContext()
  ) {
    const reEnrolled = await reEnrollLiveContentDocument();
    if (reEnrolled) {
      res = (await chrome.runtime.sendMessage(req)) as RuntimeResponse<T> | undefined;
    }
  }
  if (!res) {
    throw new Error('插件后台暂未响应，请刷新页面后重试。');
  }
  if (!res.ok) {
    const err = new Error(res.error);
    (err as Error & { code?: string }).code = res.code;
    throw err;
  }
  return res.data;
}

export interface BgStreamHandlers {
  onDelta: (prose: string) => void;
  onBatchProgress?: (
    ev: {
      index: number;
      text: string;
      done: boolean;
      markupFormat?: TranslationMarkupFormat;
    } & BatchProgressEventMeta,
  ) => void;
  onDone: (payload: StreamDonePayload) => void;
  onError: (err: {
    message: string;
    code: string;
    usage?: UsageLogEntry;
    usagePersisted?: boolean;
  }) => void;
}

export type OpenStreamFn = (req: StreamRequest, handlers: BgStreamHandlers) => { abort: () => void };

export const openBgStream: OpenStreamFn = (req, handlers) => {
  let activePort: chrome.runtime.Port | null = null;
  let closed = false;
  let receivedProgress = false;
  let retriedAfterStale = false;

  const disconnectPort = (port: chrome.runtime.Port | null): void => {
    if (!port) return;
    try {
      port.disconnect();
    } catch {
      // ignore
    }
  };

  const connectAndSend = (): void => {
    if (closed) return;

    let currentPort: chrome.runtime.Port;
    try {
      currentPort = chrome.runtime.connect({ name: STREAM_PORT_NAME });
    } catch (err) {
      closed = true;
      const message =
        err instanceof Error ? err.message : '无法连接插件后台，请刷新当前页面后重试。';
      handlers.onError({ message, code: 'NETWORK_ERROR' });
      return;
    }
    activePort = currentPort;

    currentPort.onMessage.addListener((raw: unknown) => {
      if (closed || currentPort !== activePort) return;
      const ev = raw as StreamEvent;
      if (ev.type === 'DELTA') {
        receivedProgress = true;
        handlers.onDelta(ev.prose);
      } else if (ev.type === 'BATCH_PROGRESS') {
        receivedProgress = true;
        handlers.onBatchProgress?.({
          index: ev.index,
          text: ev.text,
          done: ev.done,
          markupFormat: ev.markupFormat,
          ...(ev.provisional !== undefined ? { provisional: ev.provisional } : {}),
          ...(ev.acceptanceTier !== undefined ? { acceptanceTier: ev.acceptanceTier } : {}),
          ...(ev.qualityStatus !== undefined ? { qualityStatus: ev.qualityStatus } : {}),
          ...(ev.effectiveStyle !== undefined ? { effectiveStyle: ev.effectiveStyle } : {}),
          ...(ev.providerFingerprint !== undefined
            ? { providerFingerprint: ev.providerFingerprint }
            : {}),
          ...(ev.conciseFallback !== undefined ? { conciseFallback: ev.conciseFallback } : {}),
        });
      } else if (ev.type === 'DONE') {
        closed = true;
        activePort = null;
        handlers.onDone(ev.payload);
        disconnectPort(currentPort);
      } else if (ev.type === 'ERROR') {
        const errPayload: {
          message: string;
          code: string;
          usage?: UsageLogEntry;
          usagePersisted?: boolean;
        } = {
          message: ev.error,
          code: ev.code,
        };
        if (ev.usage !== undefined) {
          errPayload.usage = ev.usage;
        }
        if (ev.usagePersisted !== undefined) {
          errPayload.usagePersisted = ev.usagePersisted;
        }

        if (
          ev.code === 'STALE_DOCUMENT' &&
          !retriedAfterStale &&
          !receivedProgress &&
          isWebContentContext()
        ) {
          retriedAfterStale = true;
          activePort = null;
          disconnectPort(currentPort);
          void reEnrollLiveContentDocument().then((reEnrolled) => {
            if (closed) return;
            if (reEnrolled) {
              connectAndSend();
              return;
            }
            closed = true;
            handlers.onError(errPayload);
          });
          return;
        }

        closed = true;
        activePort = null;
        handlers.onError(errPayload);
        disconnectPort(currentPort);
      }
    });

    currentPort.onDisconnect.addListener(() => {
      if (closed || currentPort !== activePort) return;
      closed = true;
      activePort = null;
      const runtimeErr =
        typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : undefined;
      handlers.onError({
        message: runtimeErr || '后台连接意外断开，请点击重试。',
        code: 'NETWORK_ERROR',
      });
    });

    try {
      currentPort.postMessage(req);
    } catch (err) {
      if (!closed && currentPort === activePort) {
        closed = true;
        activePort = null;
        const message = err instanceof Error ? err.message : '发送请求失败，请刷新页面后重试。';
        handlers.onError({ message, code: 'NETWORK_ERROR' });
      }
    }
  };

  connectAndSend();

  return {
    abort() {
      if (closed) return;
      closed = true;
      const portToClose = activePort;
      activePort = null;
      disconnectPort(portToClose);
    },
  };
};
