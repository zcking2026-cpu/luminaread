import {
  assertSafeStreamBytes,
  MAX_STREAM_RESPONSE_BYTES,
  readBoundedText,
} from './http-safety';
import { LlmError, markTransportDisconnectError } from './types';

export interface SseFrame {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

export interface ReadSseStreamOptions {
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  maxBytes?: number;
  onFrame: (frame: SseFrame) => void;
}

class SseLineDecoder {
  private eventType = 'message';
  private dataLines: string[] = [];
  private lastEventId: string | undefined;
  private retryMs: number | undefined;
  private seenFirstChunk = false;
  private pendingLine = '';
  private trailingCr = false;

  constructor(private readonly onFrame: (frame: SseFrame) => void) {}

  push(chunk: string): void {
    if (!chunk) return;
    let text = chunk;
    if (!this.seenFirstChunk) {
      this.seenFirstChunk = true;
      if (text.startsWith('\uFEFF')) {
        text = text.slice(1);
      }
    }

    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      if (this.trailingCr) {
        this.trailingCr = false;
        if (ch === 10) {
          start = i + 1;
          continue;
        }
      }
      if (ch === 13 || ch === 10) {
        this.pendingLine += text.slice(start, i);
        this.processLine(this.pendingLine);
        this.pendingLine = '';
        if (ch === 13) {
          if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
            i += 1;
          } else if (i + 1 === text.length) {
            this.trailingCr = true;
          }
        }
        start = i + 1;
      }
    }

    if (start < text.length) {
      this.pendingLine += text.slice(start);
    }
  }

  finish(): void {
    // Per WHATWG EventSource spec, events are only dispatched on a blank line.
    // Discard any unterminated trailing line or buffered fields at EOF.
    this.pendingLine = '';
    this.trailingCr = false;
    this.eventType = 'message';
    this.dataLines = [];
  }

  private processLine(line: string): void {
    if (line === '') {
      this.dispatchFrame();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }

    const colonIdx = line.indexOf(':');
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case 'event':
        this.eventType = value || 'message';
        break;
      case 'data':
        this.dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) {
          this.lastEventId = value;
        }
        break;
      case 'retry':
        if (/^\d+$/.test(value)) {
          this.retryMs = Number(value);
        }
        break;
      default:
        break;
    }
  }

  private dispatchFrame(): void {
    if (this.dataLines.length === 0) {
      this.eventType = 'message';
      return;
    }
    const frame: SseFrame = {
      event: this.eventType || 'message',
      data: this.dataLines.join('\n'),
      ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
      ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
    };
    this.eventType = 'message';
    this.dataLines = [];
    this.onFrame(frame);
  }
}

async function readChunkWithGuards(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    throw Object.assign(new Error('Stream aborted'), { name: 'AbortError' });
  }

  const hasIdle = typeof idleTimeoutMs === 'number' && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
  if (!hasIdle && !signal) {
    return reader.read();
  }

  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => {});
      const reason = signal?.reason;
      if (reason instanceof Error) {
        reject(reason);
      } else {
        reject(Object.assign(new Error('Stream aborted'), { name: 'AbortError' }));
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (hasIdle) {
      idleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        reject(new LlmError('TIMEOUT', '模型流式响应长时间无数据返回（空闲超时），请稍后重试。'));
      }, idleTimeoutMs);
    }

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export async function readSseStream(
  response: Response,
  options: ReadSseStreamOptions,
): Promise<void> {
  const maxBytes = options.maxBytes ?? MAX_STREAM_RESPONSE_BYTES;
  const lineDecoder = new SseLineDecoder(options.onFrame);

  if (!response.body) {
    const text = await readBoundedText(response, maxBytes);
    lineDecoder.push(text);
    lineDecoder.finish();
    return;
  }

  const reader = response.body.getReader();
  const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let totalBytes = 0;

  try {
    while (true) {
      let chunkResult: ReadableStreamReadResult<Uint8Array>;
      try {
        chunkResult = await readChunkWithGuards(
          reader,
          options.signal,
          options.idleTimeoutMs,
        );
      } catch (readErr) {
        const isAbort =
          typeof readErr === 'object' &&
          readErr !== null &&
          (readErr as { name?: unknown }).name === 'AbortError';
        if (!(readErr instanceof LlmError) && !isAbort) {
          markTransportDisconnectError(readErr);
        }
        throw readErr;
      }
      const { done, value } = chunkResult;
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        try {
          assertSafeStreamBytes(totalBytes, maxBytes);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        }
        lineDecoder.push(textDecoder.decode(value, { stream: true }));
      }
    }
    const tail = textDecoder.decode();
    if (tail) {
      lineDecoder.push(tail);
    }
    lineDecoder.finish();
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}
