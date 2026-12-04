import {
  isPreRetryRejectionError,
  LlmError,
  type LlmAttemptLifecycle,
} from './types';

export const DEFAULT_LLM_MAX_RETRIES = 2;
export const DEFAULT_LLM_RETRY_BUDGET_MS = 8_000;
export const MAX_RETRY_ATTEMPTS = DEFAULT_LLM_MAX_RETRIES;
export const MAX_RETRY_BUDGET_MS = DEFAULT_LLM_RETRY_BUDGET_MS;
export const DEFAULT_LLM_BASE_BACKOFF_MS = 400;
export const DEFAULT_LLM_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_LLM_IDLE_TIMEOUT_MS = 30_000;

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
  if (value === Number.POSITIVE_INFINITY) return max;
  if (value === Number.NEGATIVE_INFINITY) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function clampNumber(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
  if (value === Number.POSITIVE_INFINITY) return max;
  if (value === Number.NEGATIVE_INFINITY) return min;
  return Math.min(max, Math.max(min, value));
}

export type AttemptOutcomeClass =
  | 'confirmed_unexecuted'
  | 'unknown_outcome'
  | 'confirmed_accepted';

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.ceil(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.max(0, parsedDate - nowMs);
}

export function extractRetryAfterMsFromError(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'retryAfterMs' in err) {
    const val = (err as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

export function isConfirmedPreSendNetworkError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && (err as { preSend?: unknown }).preSend === true) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /ECONNREFUSED|ENOTFOUND|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED/i.test(msg);
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof LlmError && err.code === 'ABORTED') ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { name?: unknown }).name === 'AbortError')
  );
}

export function classifyAttemptFailure(params: {
  error: unknown;
  status?: number;
  responseAccepted: boolean;
  isIdempotentMethod: boolean;
  timedOut: boolean;
  abortedByCaller: boolean;
  requestDispatched?: boolean;
  providerConfirmedTerminal?: boolean;
}): AttemptOutcomeClass {
  if (params.responseAccepted) {
    return 'confirmed_accepted';
  }
  if (isPreRetryRejectionError(params.error)) {
    return 'confirmed_unexecuted';
  }
  if (params.abortedByCaller) {
    if (params.requestDispatched && !params.providerConfirmedTerminal) {
      return 'unknown_outcome';
    }
    return 'confirmed_unexecuted';
  }

  const status = params.status;
  // Explicit pre-execution rejections from upstream (rate limit / overloaded)
  if (status === 429 || status === 503) {
    return 'confirmed_unexecuted';
  }
  // Other 4xx client errors are terminal and never retried, but also did not execute paid inference
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return 'confirmed_unexecuted';
  }
  // 502 / 504 gateway timeouts or bad gateways cannot prove upstream did not execute a paid POST
  if (status === 502 || status === 504) {
    return params.isIdempotentMethod ? 'confirmed_unexecuted' : 'unknown_outcome';
  }
  // Other 5xx responses (e.g., 500) cannot safely prove non-execution on paid POST
  if (typeof status === 'number' && status >= 500) {
    return params.isIdempotentMethod ? 'confirmed_unexecuted' : 'unknown_outcome';
  }

  if (params.timedOut) {
    return params.isIdempotentMethod ? 'confirmed_unexecuted' : 'unknown_outcome';
  }

  if (isConfirmedPreSendNetworkError(params.error)) {
    return 'confirmed_unexecuted';
  }

  // Generic post-send network/fetch error on a non-idempotent paid POST has unknown upstream outcome
  if (params.isIdempotentMethod) {
    return 'confirmed_unexecuted';
  }
  return 'unknown_outcome';
}

export function canSafelyAutoRetry(params: {
  outcome: AttemptOutcomeClass;
  error: unknown;
  status?: number;
  isIdempotentMethod: boolean;
  timedOut: boolean;
  abortedByCaller: boolean;
}): boolean {
  if (params.abortedByCaller || isAbortError(params.error)) return false;
  if (isPreRetryRejectionError(params.error)) return false;
  if (params.outcome !== 'confirmed_unexecuted') return false;

  if (params.status === 429 || params.status === 503) {
    return true;
  }
  if (typeof params.status === 'number' && params.status >= 400 && params.status < 500) {
    return false;
  }
  if (params.isIdempotentMethod) {
    if (params.status === 502 || params.status === 504 || params.timedOut) {
      return true;
    }
    if (params.error instanceof TypeError || isConfirmedPreSendNetworkError(params.error)) {
      return true;
    }
  }
  return isConfirmedPreSendNetworkError(params.error);
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted
      ? Promise.reject(new LlmError('ABORTED', '请求已取消。'))
      : Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmError('ABORTED', '请求已取消。'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmError('ABORTED', '请求已取消。'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface AttemptContext {
  attempt: number;
  signal: AbortSignal;
  markRequestDispatched: () => void;
  markResponseAccepted: () => void;
  markProviderTerminalConfirmed: () => void;
  didConnectTimeout: () => boolean;
  consumeRetryAttempt: () => boolean;
  getRetriesUsed: () => number;
}

export interface RunWithResilienceOptions<T> {
  externalSignal?: AbortSignal;
  totalTimeoutMs: number;
  connectTimeoutMs?: number;
  maxRetries?: number;
  retryBudgetMs?: number;
  baseBackoffMs?: number;
  isIdempotentMethod: boolean;
  attemptLifecycle?: LlmAttemptLifecycle;
  onBeforeRetry?: (info: {
    retryIndex: number;
    reason: string;
    error: unknown;
    outcome: AttemptOutcomeClass;
  }) => Promise<void> | void;
  execute: (ctx: AttemptContext) => Promise<T>;
  onAttemptFailure?: (info: {
    attempt: number;
    error: unknown;
    outcome: AttemptOutcomeClass;
    willRetry: boolean;
  }) => void;
}

function resolveRetryReason(status: number | undefined, error: unknown, timedOut: boolean): string {
  if (status === 429) return 'rate_limit_429';
  if (status === 503) return 'service_unavailable_503';
  if (isConfirmedPreSendNetworkError(error)) return 'pre_send_network_error';
  if (typeof status === 'number') return `http_${status}`;
  if (timedOut) return 'timeout';
  return 'retry';
}

export interface ResilientFailure {
  error: unknown;
  outcome: AttemptOutcomeClass;
  timedOut: boolean;
  requestDispatched: boolean;
  responseAccepted: boolean;
  providerConfirmedTerminal: boolean;
  attempts: number;
}

export async function runWithResilience<T>(
  options: RunWithResilienceOptions<T>,
): Promise<T> {
  const maxRetries = clampInt(
    options.maxRetries,
    0,
    MAX_RETRY_ATTEMPTS,
    DEFAULT_LLM_MAX_RETRIES,
  );
  const retryBudgetMs = clampNumber(
    options.retryBudgetMs,
    0,
    MAX_RETRY_BUDGET_MS,
    DEFAULT_LLM_RETRY_BUDGET_MS,
  );
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_LLM_BASE_BACKOFF_MS);
  const totalDeadlineAt = Date.now() + Math.max(0, options.totalTimeoutMs);

  const totalController = new AbortController();
  let totalTimedOut = false;

  const onExternalAbort = () => {
    totalController.abort(options.externalSignal?.reason);
  };
  if (options.externalSignal) {
    if (options.externalSignal.aborted) {
      totalController.abort(options.externalSignal.reason);
    } else {
      options.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const totalTimer =
    !totalController.signal.aborted && options.totalTimeoutMs > 0
      ? setTimeout(() => {
          totalTimedOut = true;
          totalController.abort(new LlmError('TIMEOUT', '模型请求超时，请检查网络或稍后重试。'));
        }, options.totalTimeoutMs)
      : null;

  let backoffSpentMs = 0;
  let retriesUsed = 0;

  const consumeRetryAttempt = (): boolean => {
    if (retriesUsed >= maxRetries) {
      return false;
    }
    retriesUsed += 1;
    return true;
  };

  try {
    for (let attempt = 0; ; attempt += 1) {
      const attemptController = new AbortController();
      let requestDispatched = false;
      let responseAccepted = false;
      let providerConfirmedTerminal = false;
      let connectTimedOut = false;
      let connectTimer: ReturnType<typeof setTimeout> | null = null;

      const onTotalAbort = () => {
        attemptController.abort(totalController.signal.reason);
      };
      if (totalController.signal.aborted) {
        attemptController.abort(totalController.signal.reason);
      } else {
        totalController.signal.addEventListener('abort', onTotalAbort, { once: true });
      }

      const effectiveConnectTimeout =
        typeof options.connectTimeoutMs === 'number' &&
        Number.isFinite(options.connectTimeoutMs) &&
        options.connectTimeoutMs > 0
          ? Math.min(options.connectTimeoutMs, options.totalTimeoutMs)
          : 0;

      if (!attemptController.signal.aborted && effectiveConnectTimeout > 0) {
        connectTimer = setTimeout(() => {
          if (!responseAccepted) {
            connectTimedOut = true;
            attemptController.abort(
              new LlmError('TIMEOUT', '模型接口连接超时（未收到响应头），请稍后重试。'),
            );
          }
        }, effectiveConnectTimeout);
      }

      const clearConnectTimer = () => {
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      try {
        return await options.execute({
          attempt: retriesUsed,
          signal: attemptController.signal,
          markRequestDispatched: () => {
            requestDispatched = true;
            providerConfirmedTerminal = false;
          },
          markResponseAccepted: () => {
            responseAccepted = true;
            clearConnectTimer();
          },
          markProviderTerminalConfirmed: () => {
            providerConfirmedTerminal = true;
          },
          didConnectTimeout: () => connectTimedOut,
          consumeRetryAttempt,
          getRetriesUsed: () => retriesUsed,
        });
      } catch (err) {
        clearConnectTimer();
        const status =
          typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number'
            ? (err as { status: number }).status
            : undefined;
        const timedOut =
          totalTimedOut ||
          connectTimedOut ||
          (err instanceof LlmError && err.code === 'TIMEOUT');
        const abortedByCaller = Boolean(options.externalSignal?.aborted);
        const outcome = classifyAttemptFailure({
          error: err,
          status,
          responseAccepted,
          isIdempotentMethod: options.isIdempotentMethod,
          timedOut,
          abortedByCaller,
          requestDispatched,
          providerConfirmedTerminal,
        });

        const retryable =
          retriesUsed < maxRetries &&
          canSafelyAutoRetry({
            outcome,
            error: err,
            status,
            isIdempotentMethod: options.isIdempotentMethod,
            timedOut,
            abortedByCaller,
          });

        if (retryable) {
          const retryAfterMs = extractRetryAfterMsFromError(err);
          const expDelay = baseBackoffMs * 2 ** retriesUsed;
          const desiredDelay = retryAfterMs !== undefined ? retryAfterMs : expDelay;
          const remainingBudget = retryBudgetMs - backoffSpentMs;
          const remainingTotal = Math.max(0, totalDeadlineAt - Date.now() - 250);

          if (desiredDelay <= remainingBudget && desiredDelay <= remainingTotal) {
            options.onAttemptFailure?.({ attempt: retriesUsed, error: err, outcome, willRetry: true });
            retriesUsed += 1;
            backoffSpentMs += desiredDelay;
            await sleepWithAbort(desiredDelay, totalController.signal);
            const reason = resolveRetryReason(status, err, timedOut);
            if (options.attemptLifecycle) {
              await options.attemptLifecycle.beforeRetrySend({
                priorAttemptId: options.attemptLifecycle.getActiveAttemptId(),
                reason,
                retryIndex: retriesUsed,
              });
            }
            if (options.onBeforeRetry) {
              await options.onBeforeRetry({
                retryIndex: retriesUsed,
                reason,
                error: err,
                outcome,
              });
            }
            if (totalController.signal.aborted) {
              const abortReason = totalController.signal.reason;
              if (abortReason instanceof LlmError) {
                throw abortReason;
              }
              throw new LlmError('ABORTED', '请求已取消。', undefined, undefined, {
                cause: abortReason,
              });
            }
            continue;
          }
        }

        options.onAttemptFailure?.({ attempt: retriesUsed, error: err, outcome, willRetry: false });
        const failure: ResilientFailure = {
          error: err,
          outcome,
          timedOut,
          requestDispatched,
          responseAccepted,
          providerConfirmedTerminal,
          attempts: 1 + retriesUsed,
        };
        throw failure;
      } finally {
        clearConnectTimer();
        totalController.signal.removeEventListener('abort', onTotalAbort);
      }
    }
  } finally {
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
    }
    if (options.externalSignal) {
      options.externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function isResilientFailure(value: unknown): value is ResilientFailure {
  return (
    typeof value === 'object' &&
    value !== null &&
    'outcome' in value &&
    'timedOut' in value &&
    'requestDispatched' in value &&
    'responseAccepted' in value &&
    'attempts' in value
  );
}
