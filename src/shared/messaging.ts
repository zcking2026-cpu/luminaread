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

export async function sendBgMessage<T = unknown>(req: RuntimeRequest): Promise<T> {
  const res = (await chrome.runtime.sendMessage(req)) as RuntimeResponse<T> | undefined;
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
  let port: chrome.runtime.Port;
  let closed = false;

  try {
    port = chrome.runtime.connect({ name: STREAM_PORT_NAME });
  } catch (err) {
    closed = true;
    const message =
      err instanceof Error ? err.message : '无法连接插件后台，请刷新当前页面后重试。';
    handlers.onError({ message, code: 'NETWORK_ERROR' });
    return { abort() {} };
  }

  port.onMessage.addListener((raw: unknown) => {
    if (closed) return;
    const ev = raw as StreamEvent;
    if (ev.type === 'DELTA') {
      handlers.onDelta(ev.prose);
    } else if (ev.type === 'BATCH_PROGRESS') {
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
      handlers.onDone(ev.payload);
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    } else if (ev.type === 'ERROR') {
      closed = true;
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
      handlers.onError(errPayload);
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (closed) return;
    closed = true;
    const runtimeErr =
      typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : undefined;
    handlers.onError({
      message: runtimeErr || '后台连接意外断开，请点击重试。',
      code: 'NETWORK_ERROR',
    });
  });

  try {
    port.postMessage(req);
  } catch (err) {
    if (!closed) {
      closed = true;
      const message = err instanceof Error ? err.message : '发送请求失败，请刷新页面后重试。';
      handlers.onError({ message, code: 'NETWORK_ERROR' });
    }
  }

  return {
    abort() {
      if (closed) return;
      closed = true;
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    },
  };
};
