import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskManager } from '../../src/background/tasks/task-manager';
import { AppError, isAppError } from '../../src/shared/errors';

describe('TaskManager', () => {
  let manager: TaskManager;

  beforeEach(() => {
    manager = new TaskManager();
  });

  afterEach(() => {
    vi.useRealTimers();
    manager.resetForTest();
  });

  it('enforces per-tab (<=3), global (<=6), and diagnostic (<=1) quotas with idempotent release', () => {
    // Per-tab cap = 3
    const t1a = manager.acquireTask({ kind: 'stream', tabId: 1 });
    const t1b = manager.acquireTask({ kind: 'stream', tabId: 1 });
    const t1c = manager.acquireTask({ kind: 'batch', tabId: 1 });
    expect(t1a.ok && t1b.ok && t1c.ok).toBe(true);

    const t1d = manager.acquireTask({ kind: 'stream', tabId: 1 });
    expect(t1d).toMatchObject({ ok: false, code: 'CONCURRENCY_LIMIT' });

    // Other tab can reach global cap = 6
    const t2a = manager.acquireTask({ kind: 'stream', tabId: 2 });
    const t2b = manager.acquireTask({ kind: 'batch', tabId: 2 });
    const t2c = manager.acquireTask({ kind: 'stream', tabId: 2 });
    expect(t2a.ok && t2b.ok && t2c.ok).toBe(true);
    expect(manager.getSnapshot()).toMatchObject({
      globalActive: 6,
      diagnosticActive: 0,
      byTab: { 1: 3, 2: 3 },
    });

    const t3a = manager.acquireTask({ kind: 'stream', tabId: 3 });
    expect(t3a).toMatchObject({ ok: false, code: 'CONCURRENCY_LIMIT' });

    // Idempotent release frees exactly 1 slot
    if (t1a.ok) {
      t1a.task.release();
      t1a.task.release();
    }
    expect(manager.getSnapshot()).toMatchObject({
      globalActive: 5,
      byTab: { 1: 2, 2: 3 },
    });

    // Diagnostic cap = 1
    const d1 = manager.acquireTask({ kind: 'diagnostic' });
    expect(d1.ok).toBe(true);
    expect(manager.getSnapshot().diagnosticActive).toBe(1);
    expect(manager.acquireTask({ kind: 'diagnostic' })).toMatchObject({
      ok: false,
      code: 'CONCURRENCY_LIMIT',
    });

    if (d1.ok) d1.task.release();
    expect(manager.getSnapshot().diagnosticActive).toBe(0);

    const d2 = manager.acquireTask({ kind: 'diagnostic' });
    expect(d2.ok).toBe(true);
  });

  it('runManagedTask releases slots on resolve and reject and rejects with CONCURRENCY_LIMIT when full', async () => {
    const result = await manager.runManagedTask(
      { kind: 'batch', tabId: 10, origin: 'https://api.openai.com/v1' },
      async (task) => {
        expect(task.signal.aborted).toBe(false);
        expect(manager.getSnapshot()).toEqual({
          globalActive: 1,
          diagnosticActive: 0,
          byTab: { 10: 1 },
          byOrigin: { 'https://api.openai.com': 1 },
        });
        return 'ok-value';
      },
    );
    expect(result).toBe('ok-value');
    expect(manager.getSnapshot().globalActive).toBe(0);

    await expect(
      manager.runManagedTask({ kind: 'diagnostic', tabId: 10 }, async () => {
        expect(manager.getSnapshot().diagnosticActive).toBe(1);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(manager.getSnapshot()).toEqual({
      globalActive: 0,
      diagnosticActive: 0,
      byTab: {},
      byOrigin: {},
    });

    const held = manager.acquireTask({ kind: 'diagnostic' });
    expect(held.ok).toBe(true);

    let rejectedErr: unknown;
    try {
      await manager.runManagedTask({ kind: 'diagnostic' }, async () => 'unreachable');
    } catch (err) {
      rejectedErr = err;
    }
    expect(isAppError(rejectedErr)).toBe(true);
    expect((rejectedErr as AppError).code).toBe('CONCURRENCY_LIMIT');
  });

  it('fires TASK_TIMEOUT on timeoutMs, aborts signal, and frees slot immediately', async () => {
    vi.useFakeTimers();

    let capturedSignal: AbortSignal | undefined;
    const pendingPromise = manager.runManagedTask(
      { kind: 'batch', tabId: 5, origin: 'https://api.example.com', timeoutMs: 250 },
      (task) => {
        capturedSignal = task.signal;
        return new Promise<string>((_resolve, reject) => {
          task.signal.addEventListener('abort', () => {
            reject(new Error('underlying aborted'));
          });
        });
      },
    );

    expect(manager.getSnapshot().globalActive).toBe(1);
    expect(capturedSignal?.aborted).toBe(false);

    vi.advanceTimersByTime(250);

    // Slot is freed immediately when the timeout fires and signal is aborted with TASK_TIMEOUT
    expect(manager.getSnapshot().globalActive).toBe(0);
    expect(capturedSignal?.aborted).toBe(true);
    expect(isAppError(capturedSignal?.reason)).toBe(true);
    expect((capturedSignal?.reason as AppError).code).toBe('TASK_TIMEOUT');

    let caught: unknown;
    try {
      await pendingPromise;
    } catch (err) {
      caught = err;
    }
    expect(isAppError(caught)).toBe(true);
    expect((caught as AppError).code).toBe('TASK_TIMEOUT');
    expect((caught as AppError).retryable).toBe(true);
  });

  it('rejects immediately at deadline when callback ignores signal and never settles', async () => {
    vi.useFakeTimers();

    let capturedSignal: AbortSignal | undefined;
    const pendingPromise = manager.runManagedTask(
      { kind: 'batch', timeoutMs: 25 },
      (task) => {
        capturedSignal = task.signal;
        return new Promise<string>(() => {});
      },
    );

    expect(manager.getSnapshot().globalActive).toBe(1);
    expect(capturedSignal?.aborted).toBe(false);

    vi.advanceTimersByTime(25);

    expect(capturedSignal?.aborted).toBe(true);
    expect(manager.getSnapshot().globalActive).toBe(0);

    let caught: unknown;
    try {
      await pendingPromise;
    } catch (err) {
      caught = err;
    }
    expect(isAppError(caught)).toBe(true);
    expect((caught as AppError).code).toBe('TASK_TIMEOUT');
    expect((caught as AppError).retryable).toBe(true);
  });

  it('still rejects with TASK_TIMEOUT when callback resolves late after timeoutMs without unhandled rejections', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    try {
      let lateResolved = false;
      const pendingPromise = manager.runManagedTask({ kind: 'batch', timeoutMs: 25 }, () => {
        return new Promise<string>((resolve) => {
          setTimeout(() => {
            lateResolved = true;
            resolve('late-success');
          }, 45);
        });
      });

      let caught: unknown;
      let resolvedValue: string | undefined;
      try {
        resolvedValue = await pendingPromise;
      } catch (err) {
        caught = err;
      }

      expect(resolvedValue).toBeUndefined();
      expect(isAppError(caught)).toBe(true);
      expect((caught as AppError).code).toBe('TASK_TIMEOUT');
      expect(manager.getSnapshot().globalActive).toBe(0);

      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(lateResolved).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('swallows late rejection after timeoutMs with zero unhandled rejections', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    try {
      let lateRejected = false;
      const pendingPromise = manager.runManagedTask({ kind: 'batch', timeoutMs: 25 }, () => {
        return new Promise<string>((_resolve, reject) => {
          setTimeout(() => {
            lateRejected = true;
            reject(new Error('late-failure'));
          }, 45);
        });
      });

      let caught: unknown;
      try {
        await pendingPromise;
      } catch (err) {
        caught = err;
      }

      expect(isAppError(caught)).toBe(true);
      expect((caught as AppError).code).toBe('TASK_TIMEOUT');
      expect(manager.getSnapshot().globalActive).toBe(0);

      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(lateRejected).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('cancels individual tasks, tab tasks, and normalized origin tasks', () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const c4 = new AbortController();

    const r1 = manager.acquireTask({
      kind: 'stream',
      tabId: 11,
      origin: 'https://api.openai.com/v1',
      controller: c1,
    });
    const r2 = manager.acquireTask({
      kind: 'batch',
      tabId: 11,
      origin: 'https://api.deepseek.com',
      controller: c2,
    });
    const r3 = manager.acquireTask({
      kind: 'stream',
      tabId: 22,
      origin: 'HTTPS://API.OPENAI.COM/*',
      controller: c3,
    });
    const r4 = manager.acquireTask({
      kind: 'stream',
      tabId: 33,
      origin: 'https://api.anthropic.com',
      controller: c4,
    });
    expect(r1.ok && r2.ok && r3.ok && r4.ok).toBe(true);

    // Cancel a single task by id
    if (r2.ok) {
      expect(manager.cancelTask(r2.task.id)).toBe(true);
      expect(manager.cancelTask(r2.task.id)).toBe(false);
    }
    expect(c2.signal.aborted).toBe(true);
    expect(c1.signal.aborted).toBe(false);
    expect(manager.cancelTask(999_999)).toBe(false);

    // Cancel remaining tasks on tab 11
    expect(manager.cancelTabTasks(11)).toBe(1);
    expect(c1.signal.aborted).toBe(true);
    expect(c3.signal.aborted).toBe(false);

    // Cancel by origin pattern (case-insensitive, wildcard stripped)
    expect(manager.cancelOriginTasks('https://api.openai.com/*')).toBe(1);
    expect(c3.signal.aborted).toBe(true);
    expect(c4.signal.aborted).toBe(false);
    expect(manager.cancelOriginTasks('')).toBe(0);

    expect(manager.getSnapshot()).toEqual({
      globalActive: 1,
      diagnosticActive: 0,
      byTab: { 33: 1 },
      byOrigin: { 'https://api.anthropic.com': 1 },
    });
  });
});
