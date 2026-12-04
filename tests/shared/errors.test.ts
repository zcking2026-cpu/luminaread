import { describe, expect, it } from 'vitest';
import { DnrConflictBusyError } from '../../src/background/dnr';
import { LlmError } from '../../src/llm/types';
import {
  AppError,
  extractErrorCode,
  isAppError,
  isAppErrorCode,
  toAppError,
  toRuntimeErrorResponse,
} from '../../src/shared/errors';

describe('shared/errors unified AppError hierarchy', () => {
  it('constructs AppError with structured code, retryable, status, and details', () => {
    const cause = new Error('root cause');
    const err = new AppError('TASK_TIMEOUT', '请求超时', {
      retryable: true,
      status: 504,
      details: { timeoutMs: 20_000 },
      cause,
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
    expect(isAppError(err)).toBe(true);
    expect(err.code).toBe('TASK_TIMEOUT');
    expect(err.retryable).toBe(true);
    expect(err.status).toBe(504);
    expect(err.details).toEqual({ timeoutMs: 20_000 });
    expect(err.cause).toBe(cause);
  });

  it('unifies LlmError and DnrConflictBusyError as AppError subclasses', () => {
    const llmErr = new LlmError('RATE_LIMIT', 'Too many requests', 429);
    expect(llmErr).toBeInstanceOf(LlmError);
    expect(llmErr).toBeInstanceOf(AppError);
    expect(llmErr.code).toBe('RATE_LIMIT');
    expect(llmErr.retryable).toBe(true);
    expect(llmErr.status).toBe(429);

    const authErr = new LlmError('AUTH_ERROR', 'Invalid key', 401);
    expect(authErr.retryable).toBe(false);

    const dnrErr = new DnrConflictBusyError();
    expect(dnrErr).toBeInstanceOf(DnrConflictBusyError);
    expect(dnrErr).toBeInstanceOf(AppError);
    expect(dnrErr.code).toBe('DNR_CONFLICT_BUSY');
    expect(dnrErr.retryable).toBe(true);
  });

  it('extracts only validated AppErrorCode values and falls back safely for unknown codes', () => {
    expect(isAppErrorCode('STALE_DOCUMENT')).toBe(true);
    expect(isAppErrorCode('ENOENT')).toBe(false);

    const dbBlocked = Object.assign(new Error('blocked'), { code: 'DB_UPGRADE_BLOCKED' });
    expect(extractErrorCode(dbBlocked)).toBe('DB_UPGRADE_BLOCKED');

    const unknownCoded = Object.assign(new Error('fs fail'), { code: 'ENOENT' });
    expect(extractErrorCode(unknownCoded)).toBe('INTERNAL_ERROR');
    expect(extractErrorCode(unknownCoded, 'STORAGE_ERROR')).toBe('STORAGE_ERROR');
  });

  it('normalizes arbitrary errors into AppError and RuntimeResponse failures', () => {
    const res1 = toRuntimeErrorResponse(new AppError('UNAUTHORIZED_SENDER', '拒绝访问'));
    expect(res1).toEqual({ ok: false, error: '拒绝访问', code: 'UNAUTHORIZED_SENDER' });

    const wrapped = toAppError(new Error('unexpected failure'), 'STORAGE_ERROR');
    expect(wrapped).toBeInstanceOf(AppError);
    expect(wrapped.code).toBe('STORAGE_ERROR');
    expect(wrapped.message).toBe('unexpected failure');

    const res2 = toRuntimeErrorResponse(null, 'INTERNAL_ERROR');
    expect(res2.ok).toBe(false);
    expect(res2.code).toBe('INTERNAL_ERROR');
    expect(res2.error.length).toBeGreaterThan(0);
  });
});
