import type {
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
  onDone: (payload: StreamDonePayload) => void;
  onError: (err: { message: string; code: string }) => void;
}

export type OpenStreamFn = (req: StreamRequest, handlers: BgStreamHandlers) => { abort: () => void };

export const openBgStream: OpenStreamFn = (req, handlers) => {
  const port = chrome.runtime.connect({ name: STREAM_PORT_NAME });
  let closed = false;

  port.onMessage.addListener((raw: unknown) => {
    if (closed) return;
    const ev = raw as StreamEvent;
    if (ev.type === 'DELTA') {
      handlers.onDelta(ev.prose);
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
      handlers.onError({ message: ev.error, code: ev.code });
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (!closed) {
      closed = true;
    }
  });

  port.postMessage(req);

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
