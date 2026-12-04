import type { UpsertSentenceInput } from '../shared/types/messages';
import type { FollowUpMessage, SentenceEntry } from '../shared/types/models';
import { MASTERY_MAX } from '../shared/utils/mastery';
import {
  appendSentenceItemFollowUp,
  deleteSentenceItem,
  getSentenceEntryById,
  listSentenceEntries,
  projectSentenceEntry,
  recordLearningReviewAtomic,
  setSentenceItemState,
  upsertSentenceItem,
} from './learning-repo';

export async function listSentences(): Promise<SentenceEntry[]> {
  return listSentenceEntries();
}

export async function getSentenceById(id: string): Promise<SentenceEntry | undefined> {
  return getSentenceEntryById(id);
}

export async function getDueSentences(now: number = Date.now()): Promise<SentenceEntry[]> {
  const all = await listSentences();
  return all
    .filter(
      (s) =>
        !s.muted &&
        s.masteryLevel < MASTERY_MAX &&
        (s.nextEligibleAt == null || s.nextEligibleAt <= now),
    )
    .sort((a, b) => {
      const aDue = a.nextEligibleAt ?? 0;
      const bDue = b.nextEligibleAt ?? 0;
      if (aDue !== bDue) return aDue - bDue;
      return a.masteryLevel - b.masteryLevel;
    });
}

export async function upsertSentence(
  input: UpsertSentenceInput,
  now: number = Date.now(),
): Promise<{ entry: SentenceEntry; deduplicated: boolean }> {
  return upsertSentenceItem(input, now);
}

export async function deleteSentence(id: string): Promise<void> {
  return deleteSentenceItem(id);
}

export async function appendSentenceFollowUp(
  id: string,
  messages: FollowUpMessage[],
): Promise<SentenceEntry> {
  return appendSentenceItemFollowUp(id, messages);
}

export async function recordSentenceReview(
  id: string,
  solved: boolean,
  now: number = Date.now(),
): Promise<SentenceEntry> {
  const { item } = await recordLearningReviewAtomic({
    targetType: 'sentence',
    targetId: id,
    solved,
    puzzleType: 'structure',
    hintsUsed: 0,
    recordEvent: false,
    now,
  });
  return projectSentenceEntry(item);
}

export async function setSentenceState(
  id: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  return setSentenceItemState(id, patch);
}
