import { AppError } from '../../shared/errors';
import {
  MAX_CONCURRENT_DIAGNOSTIC_TASKS,
  MAX_CONCURRENT_LLM_TASKS_GLOBAL,
  MAX_CONCURRENT_STREAMS_PER_TAB,
} from '../../shared/validation/limits';

export type TaskKind = 'stream' | 'batch' | 'diagnostic';

export const TASK_DEADLINE_GRACE_MS = 2_000;

export interface AcquireTaskParams {
  kind: TaskKind;
  tabId?: number;
  origin?: string;
  controller?: AbortController;
  timeoutMs?: number;
  onTimeout?: (err: AppError) => void;
}

export interface ManagedTaskHandle {
  readonly id: number;
  readonly kind: TaskKind;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly release: () => void;
}

export type AcquireTaskResult =
  | { ok: true; task: ManagedTaskHandle }
  | { ok: false; code: 'CONCURRENCY_LIMIT'; error: string };

export interface TaskManagerSnapshot {
  globalActive: number;
  diagnosticActive: number;
  byTab: Record<number, number>;
  byOrigin: Record<string, number>;
}

interface ActiveTaskRecord {
  id: number;
  kind: TaskKind;
  tabId?: number;
  origin?: string;
  controller: AbortController;
  timeoutId?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  released: boolean;
  onTimeout?: (err: AppError) => void;
}

function normalizeOriginKey(rawOrigin: string | undefined): string | undefined {
  if (typeof rawOrigin !== 'string') return undefined;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return undefined;
  const withoutWildcard = trimmed.endsWith('/*') ? trimmed.slice(0, -2) : trimmed;
  try {
    const parsed = new URL(withoutWildcard);
    if (parsed.origin && parsed.origin !== 'null') {
      return parsed.origin.toLowerCase();
    }
  } catch {
    // Fall back to normalized string below
  }
  return withoutWildcard.replace(/\/+$/, '').toLowerCase();
}

function safeAbort(controller: AbortController, reason?: unknown): void {
  try {
    controller.abort(reason);
  } catch {
    // Ignore abort listener exceptions so remaining tasks still cancel cleanly
  }
}

export class TaskManager {
  private nextTaskId = 1;
  private readonly activeTasks = new Set<ActiveTaskRecord>();

  private countDiagnosticTasks(): number {
    let count = 0;
    for (const task of this.activeTasks) {
      if (task.kind === 'diagnostic') count += 1;
    }
    return count;
  }

  private countTabTasks(tabId: number): number {
    let count = 0;
    for (const task of this.activeTasks) {
      if (task.tabId === tabId) count += 1;
    }
    return count;
  }

  private cleanupRecord(record: ActiveTaskRecord): void {
    if (record.released) return;
    record.released = true;
    if (record.timeoutId !== undefined) {
      clearTimeout(record.timeoutId);
      record.timeoutId = undefined;
    }
    record.onTimeout = undefined;
    this.activeTasks.delete(record);
  }

  acquireTask(params: AcquireTaskParams): AcquireTaskResult {
    return this.acquireTaskInternal(params, params.onTimeout);
  }

  private acquireTaskInternal(
    params: AcquireTaskParams,
    onTimeout?: (err: AppError) => void,
  ): AcquireTaskResult {
    if (params.kind === 'diagnostic' && this.countDiagnosticTasks() >= MAX_CONCURRENT_DIAGNOSTIC_TASKS) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: '当前已有连接测试或模型列表诊断任务正在运行，请稍后再试。',
      };
    }

    if (params.tabId !== undefined && this.countTabTasks(params.tabId) >= MAX_CONCURRENT_STREAMS_PER_TAB) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: `当前标签页并发 AI 请求数已达上限（${MAX_CONCURRENT_STREAMS_PER_TAB}），请稍候重试。`,
      };
    }

    if (this.activeTasks.size >= MAX_CONCURRENT_LLM_TASKS_GLOBAL) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: `后台并发 AI 任务数已达上限（${MAX_CONCURRENT_LLM_TASKS_GLOBAL}），请稍候重试。`,
      };
    }

    const controller = params.controller ?? new AbortController();
    const normalizedOrigin = normalizeOriginKey(params.origin);
    const record: ActiveTaskRecord = {
      id: this.nextTaskId++,
      kind: params.kind,
      ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
      ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
      controller,
      timedOut: false,
      released: false,
      ...(onTimeout !== undefined ? { onTimeout } : {}),
    };

    if (typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
      record.timeoutId = setTimeout(() => {
        if (record.released) return;
        const timeoutErr = new AppError('TASK_TIMEOUT', '后台任务执行超时，请稍后重试。', {
          retryable: true,
        });
        const timeoutCallback = record.onTimeout;
        record.timedOut = true;
        this.cleanupRecord(record);
        safeAbort(record.controller, timeoutErr);
        timeoutCallback?.(timeoutErr);
      }, params.timeoutMs);
    }

    this.activeTasks.add(record);

    const release = (): void => {
      this.cleanupRecord(record);
    };

    return {
      ok: true,
      task: {
        id: record.id,
        kind: record.kind,
        controller,
        signal: controller.signal,
        timedOut: () => record.timedOut,
        release,
      },
    };
  }

  runManagedTask<T>(
    params: AcquireTaskParams,
    fn: (task: ManagedTaskHandle) => Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let taskHandle: ManagedTaskHandle | undefined;

      const onTimeout = (timeoutErr: AppError): void => {
        if (settled) return;
        settled = true;
        taskHandle?.release();
        try {
          params.onTimeout?.(timeoutErr);
        } catch {
          // Ignore caller hook errors so timeout rejection always settles
        }
        reject(timeoutErr);
      };

      const acquired = this.acquireTaskInternal(params, onTimeout);
      if (!acquired.ok) {
        settled = true;
        reject(new AppError(acquired.code, acquired.error, { retryable: true }));
        return;
      }

      const { task } = acquired;
      taskHandle = task;

      let taskPromise: Promise<T>;
      try {
        taskPromise = Promise.resolve(fn(task));
      } catch (err) {
        task.release();
        if (!settled) {
          settled = true;
          if (task.timedOut()) {
            reject(
              new AppError('TASK_TIMEOUT', '后台任务执行超时，请稍后重试。', {
                retryable: true,
                cause: err,
              }),
            );
          } else {
            reject(err);
          }
        }
        return;
      }

      taskPromise.then(
        (value) => {
          task.release();
          if (settled) return;
          settled = true;
          if (task.timedOut()) {
            reject(
              new AppError('TASK_TIMEOUT', '后台任务执行超时，请稍后重试。', {
                retryable: true,
              }),
            );
            return;
          }
          resolve(value);
        },
        (err) => {
          task.release();
          if (settled) return;
          settled = true;
          if (task.timedOut()) {
            reject(
              new AppError('TASK_TIMEOUT', '后台任务执行超时，请稍后重试。', {
                retryable: true,
                cause: err,
              }),
            );
            return;
          }
          reject(err);
        },
      );
    });
  }

  cancelTask(taskId: number): boolean {
    for (const record of Array.from(this.activeTasks)) {
      if (record.id === taskId) {
        this.cleanupRecord(record);
        safeAbort(record.controller);
        return true;
      }
    }
    return false;
  }

  cancelTabTasks(tabId: number): number {
    let cancelled = 0;
    for (const record of Array.from(this.activeTasks)) {
      if (record.tabId === tabId) {
        this.cleanupRecord(record);
        safeAbort(record.controller);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancelOriginTasks(origin: string): number {
    const target = normalizeOriginKey(origin);
    if (!target) return 0;

    let cancelled = 0;
    for (const record of Array.from(this.activeTasks)) {
      if (record.origin === target) {
        this.cleanupRecord(record);
        safeAbort(record.controller);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  getSnapshot(): TaskManagerSnapshot {
    const byTab: Record<number, number> = {};
    const byOrigin: Record<string, number> = {};
    let diagnosticActive = 0;

    for (const task of this.activeTasks) {
      if (task.kind === 'diagnostic') {
        diagnosticActive += 1;
      }
      if (task.tabId !== undefined) {
        byTab[task.tabId] = (byTab[task.tabId] ?? 0) + 1;
      }
      if (task.origin !== undefined) {
        byOrigin[task.origin] = (byOrigin[task.origin] ?? 0) + 1;
      }
    }

    return {
      globalActive: this.activeTasks.size,
      diagnosticActive,
      byTab,
      byOrigin,
    };
  }

  resetForTest(): void {
    for (const record of Array.from(this.activeTasks)) {
      if (record.timeoutId !== undefined) {
        clearTimeout(record.timeoutId);
      }
      record.released = true;
      record.onTimeout = undefined;
    }
    this.activeTasks.clear();
    this.nextTaskId = 1;
  }
}

export const defaultTaskManager = new TaskManager();
