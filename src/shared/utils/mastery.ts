import type { WordEntry, WordSense } from '../types/models';

export const MASTERY_MAX = 4;

// Calm spacing intervals: 0 -> immediate, 1 -> 12h, 2 -> 3d, 3 -> 10d, 4 -> mastered
export const MASTERY_COOLDOWNS_MS: readonly number[] = [
  0,
  12 * 3600_000,
  3 * 86400_000,
  10 * 86400_000,
  Number.POSITIVE_INFINITY,
] as const;

export const GENTLE_MISS_COOLDOWN_MS = 60 * 60_000; // 1 hour gentle breathing room

export const MASTERY_LABELS: readonly string[] = [
  '初遇',
  '有印象',
  '熟悉',
  '牢固',
  '已掌握',
] as const;

export function advanceMastery(
  currentLevel: number,
  now: number = Date.now(),
): { masteryLevel: number; nextEligibleAt: number | null } {
  const clamped = Math.max(0, Math.min(MASTERY_MAX, Math.floor(currentLevel)));
  const nextLevel = Math.min(MASTERY_MAX, clamped + 1);
  if (nextLevel >= MASTERY_MAX) {
    return { masteryLevel: MASTERY_MAX, nextEligibleAt: null };
  }
  return {
    masteryLevel: nextLevel,
    nextEligibleAt: now + MASTERY_COOLDOWNS_MS[nextLevel],
  };
}

export function isSenseDue(sense: WordSense, now: number = Date.now()): boolean {
  if (sense.muted || sense.masteryLevel >= MASTERY_MAX) {
    return false;
  }
  if (sense.nextEligibleAt == null) {
    return true;
  }
  return sense.nextEligibleAt <= now;
}

export function selectDueSense(word: WordEntry, now: number = Date.now()): WordSense | null {
  if (word.muted) return null;
  const dueSenses = word.senses.filter((s) => isSenseDue(s, now));
  if (dueSenses.length === 0) return null;

  dueSenses.sort((a, b) => {
    const aDue = a.nextEligibleAt ?? 0;
    const bDue = b.nextEligibleAt ?? 0;
    if (aDue !== bDue) return aDue - bDue;
    if (a.masteryLevel !== b.masteryLevel) return a.masteryLevel - b.masteryLevel;
    return a.createdAt - b.createdAt;
  });

  return dueSenses[0];
}

export function isWordDue(word: WordEntry, now: number = Date.now()): boolean {
  return selectDueSense(word, now) !== null;
}
