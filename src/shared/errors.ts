export const APP_ERROR_CODES = [
  'INVALID_REQUEST',
  'INVALID_PAYLOAD',
  'FORBIDDEN',
  'UNAUTHORIZED_SENDER',
  'STALE_DOCUMENT',
  'PAGE_MISMATCH',
  'INVALID_PAGE_URL',
  'PROFILE_MISMATCH',
  'CREDENTIAL_MISMATCH',
  'ORIGIN_PERMISSION_REQUIRED',
  'DNR_CONFLICT_BUSY',
  'CONCURRENCY_LIMIT',
  'RATE_LIMITED',
  'BUDGET_EXCEEDED',
  'TASK_CANCELLED',
  'TASK_TIMEOUT',
  'INVALID_TOKEN',
  'NOT_FOUND',
  'PARSE_ERROR',
  'DB_UPGRADE_BLOCKED',
  'MISSING_CONFIG',
  'INVALID_URL',
  'PERMISSION_DENIED',
  'RESPONSE_TOO_LARGE',
  'AUTH_ERROR',
  'FORBIDDEN_ORIGIN',
  'RATE_LIMIT',
  'NETWORK_ERROR',
  'TIMEOUT',
  'ABORTED',
  'PROVIDER_ERROR',
  'STORAGE_ERROR',
  'INTERNAL_ERROR',
] as const;

export type AppErrorCode = (typeof APP_ERROR_CODES)[number];

const APP_ERROR_CODE_SET: ReadonlySet<string> = new Set(APP_ERROR_CODES);

export function isAppErrorCode(value: unknown): value is AppErrorCode {
  return typeof value === 'string' && APP_ERROR_CODE_SET.has(value);
}

export interface AppErrorOptions {
  retryable?: boolean;
  status?: number;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;

  constructor(code: AppErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.details = options.details;
    this.cause = options.cause;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function extractErrorCode(
  err: unknown,
  fallback: AppErrorCode = 'INTERNAL_ERROR',
): AppErrorCode {
  if (err instanceof AppError) {
    return err.code;
  }
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const raw = (err as { code?: unknown }).code;
    if (isAppErrorCode(raw)) {
      return raw;
    }
  }
  return fallback;
}

export function toAppError(
  err: unknown,
  fallbackCode: AppErrorCode = 'INTERNAL_ERROR',
  fallbackMessage = '操作失败，请稍后重试。',
): AppError {
  if (err instanceof AppError) {
    return err;
  }
  const code = extractErrorCode(err, fallbackCode);
  const message =
    err instanceof Error && err.message
      ? err.message
      : typeof err === 'string' && err.trim().length > 0
        ? err
        : fallbackMessage;
  const status =
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : undefined;
  return new AppError(code, message, { status, cause: err });
}

export function toRuntimeErrorResponse(
  err: unknown,
  fallbackCode: AppErrorCode = 'INTERNAL_ERROR',
): { ok: false; error: string; code: AppErrorCode } {
  const appErr = toAppError(err, fallbackCode);
  return {
    ok: false,
    error: appErr.message,
    code: appErr.code,
  };
}
