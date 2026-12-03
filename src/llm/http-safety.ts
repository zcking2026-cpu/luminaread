import {
  MAX_ERROR_BODY_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  MAX_STREAM_RESPONSE_BYTES,
} from '../shared/validation/limits';
import { LlmError } from './types';

export { MAX_ERROR_BODY_BYTES, MAX_JSON_RESPONSE_BYTES, MAX_STREAM_RESPONSE_BYTES };

export interface ReadBoundedTextOptions {
  truncateOnOverflow?: boolean;
}

export function assertSafeStreamBytes(
  accumulatedBytes: number,
  maxBytes: number = MAX_STREAM_RESPONSE_BYTES,
): void {
  if (accumulatedBytes > maxBytes) {
    throw new LlmError(
      'RESPONSE_TOO_LARGE',
      `模型响应体积超过安全上限（${Math.round(maxBytes / 1024)} KB），已中止读取。`,
    );
  }
}

export async function readBoundedText(
  res: Response,
  maxBytes: number,
  options?: ReadBoundedTextOptions,
): Promise<string> {
  const truncateOnOverflow = options?.truncateOnOverflow ?? false;

  if (!res.body) {
    const raw = await res.text();
    const encoded = new TextEncoder().encode(raw);
    if (encoded.byteLength > maxBytes) {
      if (truncateOnOverflow) {
        return new TextDecoder().decode(encoded.subarray(0, maxBytes));
      }
      throw new LlmError(
        'RESPONSE_TOO_LARGE',
        `模型响应体积超过安全上限（${Math.round(maxBytes / 1024)} KB），已中止读取。`,
      );
    }
    return raw;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let result = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (totalBytes + value.byteLength > maxBytes) {
        if (truncateOnOverflow) {
          const remaining = Math.max(0, maxBytes - totalBytes);
          if (remaining > 0) {
            result += decoder.decode(value.subarray(0, remaining), { stream: true });
          }
          result += decoder.decode();
          await reader.cancel().catch(() => {});
          return result;
        }
        await reader.cancel().catch(() => {});
        throw new LlmError(
          'RESPONSE_TOO_LARGE',
          `模型响应体积超过安全上限（${Math.round(maxBytes / 1024)} KB），已中止读取。`,
        );
      }

      totalBytes += value.byteLength;
      result += decoder.decode(value, { stream: true });
    }

    result += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

export async function readBoundedErrorBody(res: Response): Promise<string> {
  try {
    return await readBoundedText(res, MAX_ERROR_BODY_BYTES, { truncateOnOverflow: true });
  } catch {
    return '';
  }
}
