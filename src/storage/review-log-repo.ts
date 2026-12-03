import type { ReviewLog } from '../shared/types/models';
import { addLearningEvent, listLearningEvents, projectReviewLog } from './learning-repo';

export async function addReviewLog(log: Omit<ReviewLog, 'id'>): Promise<ReviewLog> {
  return addLearningEvent(log);
}

export async function listReviewLogs(limit: number = 200): Promise<ReviewLog[]> {
  const events = await listLearningEvents(limit);
  return events.map(projectReviewLog);
}
