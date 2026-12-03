import {
  defaultTaskManager,
  type AcquireTaskParams,
  type TaskKind,
  type TaskManagerSnapshot,
} from './tasks/task-manager';

export type LlmSlotKind = TaskKind;
export type AcquireLlmSlotParams = Omit<AcquireTaskParams, 'timeoutMs'>;

export type AcquireLlmSlotResult =
  | { ok: true; release: () => void }
  | { ok: false; code: 'CONCURRENCY_LIMIT'; error: string };

export type ConcurrencySnapshot = TaskManagerSnapshot;

export function acquireLlmSlot(params: AcquireLlmSlotParams): AcquireLlmSlotResult {
  const res = defaultTaskManager.acquireTask(params);
  if (!res.ok) {
    return res;
  }
  return { ok: true, release: res.task.release };
}

export function cancelTabTasks(tabId: number): number {
  return defaultTaskManager.cancelTabTasks(tabId);
}

export function cancelOriginTasks(origin: string): number {
  return defaultTaskManager.cancelOriginTasks(origin);
}

export function getConcurrencySnapshot(): ConcurrencySnapshot {
  return defaultTaskManager.getSnapshot();
}

export function resetConcurrencyForTest(): void {
  defaultTaskManager.resetForTest();
}
