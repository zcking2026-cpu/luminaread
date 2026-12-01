import type { ReviewLog } from '../shared/types/models';
import { getDb } from './db';

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `log_${crypto.randomUUID()}`;
  }
  return `log_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function addReviewLog(log: Omit<ReviewLog, 'id'>): Promise<ReviewLog> {
  const db = await getDb();
  const record: ReviewLog = { id: makeId(), ...log };
  await db.put('reviewLogs', record);
  return record;
}

export async function listReviewLogs(limit: number = 200): Promise<ReviewLog[]> {
  const db = await getDb();
  const all = await db.getAll('reviewLogs');
  return all.sort((a, b) => b.reviewedAt - a.reviewedAt).slice(0, limit);
}
