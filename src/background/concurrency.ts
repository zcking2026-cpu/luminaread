import {
  MAX_CONCURRENT_DIAGNOSTIC_TASKS,
  MAX_CONCURRENT_LLM_TASKS_GLOBAL,
  MAX_CONCURRENT_STREAMS_PER_TAB,
} from '../shared/validation/limits';

export type LlmSlotKind = 'stream' | 'batch' | 'diagnostic';

export interface AcquireLlmSlotParams {
  kind: LlmSlotKind;
  tabId?: number;
  origin?: string;
  controller?: AbortController;
}

export type AcquireLlmSlotResult =
  | { ok: true; release: () => void }
  | { ok: false; code: 'CONCURRENCY_LIMIT'; error: string };

export interface ConcurrencySnapshot {
  globalActive: number;
  diagnosticActive: number;
  byTab: Record<number, number>;
  byOrigin: Record<string, number>;
}

interface ActiveSlot {
  id: number;
  kind: LlmSlotKind;
  tabId?: number;
  origin?: string;
  controller?: AbortController;
}

let nextSlotId = 1;
const activeSlots = new Set<ActiveSlot>();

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

function countDiagnosticSlots(): number {
  let count = 0;
  for (const slot of activeSlots) {
    if (slot.kind === 'diagnostic') count += 1;
  }
  return count;
}

function countTabSlots(tabId: number): number {
  let count = 0;
  for (const slot of activeSlots) {
    if (slot.kind !== 'diagnostic' && slot.tabId === tabId) count += 1;
  }
  return count;
}

function safeAbort(controller: AbortController | undefined): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort listener exceptions so remaining tasks are still cancelled
  }
}

export function acquireLlmSlot(params: AcquireLlmSlotParams): AcquireLlmSlotResult {
  if (params.kind === 'diagnostic') {
    if (countDiagnosticSlots() >= MAX_CONCURRENT_DIAGNOSTIC_TASKS) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: '当前已有连接测试或模型列表诊断任务正在运行，请稍后再试。',
      };
    }
  } else if (params.tabId !== undefined) {
    if (countTabSlots(params.tabId) >= MAX_CONCURRENT_STREAMS_PER_TAB) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: `当前标签页并发 AI 请求数已达上限（${MAX_CONCURRENT_STREAMS_PER_TAB}），请稍候重试。`,
      };
    }
  }

  if (activeSlots.size >= MAX_CONCURRENT_LLM_TASKS_GLOBAL) {
    return {
      ok: false,
      code: 'CONCURRENCY_LIMIT',
      error: `后台并发 AI 任务数已达上限（${MAX_CONCURRENT_LLM_TASKS_GLOBAL}），请稍候重试。`,
    };
  }

  const normalizedOrigin = normalizeOriginKey(params.origin);
  const slot: ActiveSlot = {
    id: nextSlotId++,
    kind: params.kind,
    ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
    ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
    ...(params.controller !== undefined ? { controller: params.controller } : {}),
  };

  activeSlots.add(slot);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    activeSlots.delete(slot);
  };

  return { ok: true, release };
}

export function cancelTabTasks(tabId: number): number {
  let cancelled = 0;
  for (const slot of Array.from(activeSlots)) {
    if (slot.tabId === tabId) {
      activeSlots.delete(slot);
      safeAbort(slot.controller);
      cancelled += 1;
    }
  }
  return cancelled;
}

export function cancelOriginTasks(origin: string): number {
  const target = normalizeOriginKey(origin);
  if (!target) return 0;

  let cancelled = 0;
  for (const slot of Array.from(activeSlots)) {
    if (slot.origin === target) {
      activeSlots.delete(slot);
      safeAbort(slot.controller);
      cancelled += 1;
    }
  }
  return cancelled;
}

export function getConcurrencySnapshot(): ConcurrencySnapshot {
  const byTab: Record<number, number> = {};
  const byOrigin: Record<string, number> = {};
  let diagnosticActive = 0;

  for (const slot of activeSlots) {
    if (slot.kind === 'diagnostic') {
      diagnosticActive += 1;
    }
    if (slot.tabId !== undefined) {
      byTab[slot.tabId] = (byTab[slot.tabId] ?? 0) + 1;
    }
    if (slot.origin !== undefined) {
      byOrigin[slot.origin] = (byOrigin[slot.origin] ?? 0) + 1;
    }
  }

  return {
    globalActive: activeSlots.size,
    diagnosticActive,
    byTab,
    byOrigin,
  };
}

export function resetConcurrencyForTest(): void {
  activeSlots.clear();
  nextSlotId = 1;
}
