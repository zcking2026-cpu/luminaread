import type { UpsertWordSenseInput } from '../shared/types/messages';
import type { FollowUpMessage, WordEntry, WordSense } from '../shared/types/models';
import { isWordDue } from '../shared/utils/mastery';
import {
  appendWordSenseFollowUp,
  deleteWordItems,
  getWordEntryByLemma,
  listWordEntries,
  projectWordSense,
  recordLearningReviewAtomic,
  removeWordSenseItem,
  setWordItemsMuted,
  setWordSenseItemState,
  upsertWordSenseItem,
} from './learning-repo';

export async function getWordByLemma(rawLemma: string): Promise<WordEntry | undefined> {
  return getWordEntryByLemma(rawLemma);
}

export async function listWords(): Promise<WordEntry[]> {
  return listWordEntries();
}

export async function getDueWords(now: number = Date.now()): Promise<WordEntry[]> {
  const words = await listWords();
  return words.filter((w) => isWordDue(w, now));
}

export async function upsertWordSense(
  input: UpsertWordSenseInput,
  now: number = Date.now(),
): Promise<{ word: WordEntry; sense: WordSense; deduplicated: boolean }> {
  return upsertWordSenseItem(input, now);
}

export async function removeWordSense(wordId: string, senseId: string): Promise<void> {
  return removeWordSenseItem(wordId, senseId);
}

export async function deleteWord(wordId: string): Promise<void> {
  return deleteWordItems(wordId);
}

export async function appendWordFollowUp(
  wordId: string,
  senseId: string,
  messages: FollowUpMessage[],
): Promise<WordEntry> {
  return appendWordSenseFollowUp(wordId, senseId, messages);
}

export async function recordWordEncounter(
  wordId: string,
  senseId: string,
  solved: boolean,
  now: number = Date.now(),
): Promise<WordSense> {
  const { item } = await recordLearningReviewAtomic({
    targetType: 'word',
    targetId: wordId,
    senseId,
    solved,
    puzzleType: 'in-page-meaning',
    hintsUsed: 0,
    recordEvent: false,
    now,
  });
  return projectWordSense(item);
}

export async function setWordMuted(wordId: string, muted: boolean): Promise<void> {
  return setWordItemsMuted(wordId, muted);
}

export async function setSenseState(
  wordId: string,
  senseId: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  return setWordSenseItemState(wordId, senseId, patch);
}
