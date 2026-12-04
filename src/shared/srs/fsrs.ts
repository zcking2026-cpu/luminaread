import type { FsrsCardState, FsrsRating } from '../types/learning';
import { GENTLE_MISS_COOLDOWN_MS, MASTERY_MAX } from '../utils/mastery';

export const MS_PER_DAY = 86_400_000;
export const DEFAULT_REQUEST_RETENTION = 0.9;
export const DEFAULT_MAXIMUM_INTERVAL_DAYS = 36_500;

/**
 * Standard FSRS-5 default 19-parameter weights.
 * Reference: open-spaced-repetition/fsrs4anki FSRS-5 specification.
 */
export const FSRS5_DEFAULT_WEIGHTS: readonly number[] = [
  0.40255, 1.18385, 3.173, 15.69105, // w0..w3: initial stability S0(1..4)
  7.1949, 0.5345, // w4..w5: initial difficulty D0
  1.4604, 0.0046, // w6..w7: difficulty delta & mean reversion
  1.54575, 0.1192, 1.01925, // w8..w10: recall stability growth
  1.9395, 0.11, 0.29605, 2.2698, // w11..w14: forgetting stability
  0.2315, 2.9898, // w15..w16: hard penalty & easy bonus
  0.51655, 0.6621, // w17..w18: short-term stability
] as const;

const FSRS_FACTOR = 19 / 81;
const FSRS_DECAY = -0.5;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function roundMetric(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function createInitialFsrsCard(now: number = Date.now()): FsrsCardState {
  return {
    stability: 0,
    difficulty: 5,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    state: 'new',
    lastReviewAt: null,
    dueAt: now,
  };
}

/**
 * Deterministically initializes an FSRS-5 card from legacy v3 mastery fields
 * while preserving exact existing `nextEligibleAt` / mastered status.
 */
export function initializeFsrsFromLegacy(params: {
  masteryLevel: number;
  reviewCount: number;
  lastReviewedAt?: number;
  nextEligibleAt?: number | null;
  createdAt?: number;
  now?: number;
}): FsrsCardState {
  const level = clamp(Math.floor(params.masteryLevel || 0), 0, MASTERY_MAX);
  const reps = Math.max(0, Math.floor(params.reviewCount || 0));
  const fallbackNow = params.now ?? params.createdAt ?? Date.now();
  const lastReviewAt =
    typeof params.lastReviewedAt === 'number' && Number.isFinite(params.lastReviewedAt)
      ? params.lastReviewedAt
      : null;

  const dueAt =
    level >= MASTERY_MAX
      ? null
      : params.nextEligibleAt !== undefined
        ? params.nextEligibleAt
        : fallbackNow;

  if (level === 0 && reps === 0) {
    return {
      stability: 0,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 0,
      reps: 0,
      lapses: 0,
      state: 'new',
      lastReviewAt,
      dueAt,
    };
  }

  const stabilityByLevel = [0.4, 0.5, 3, 10, 30] as const;
  const stability = stabilityByLevel[level] ?? 0.5;
  const scheduledDays =
    lastReviewAt !== null && dueAt !== null && dueAt > lastReviewAt
      ? roundMetric((dueAt - lastReviewAt) / MS_PER_DAY)
      : stability;

  return {
    stability,
    difficulty: 5,
    elapsedDays: 0,
    scheduledDays,
    reps: Math.max(reps, level > 0 ? level : 0),
    lapses: 0,
    state: level === 0 ? 'learning' : 'review',
    lastReviewAt,
    dueAt,
  };
}

/**
 * Calm, non-punitive rating derivation combining solved status with progressive hints used.
 */
export function deriveGentleRating(solved: boolean, hintsUsed = 0): FsrsRating {
  if (!solved) return 1;
  const safeHints = Math.max(0, Math.floor(hintsUsed));
  if (safeHints >= 2) return 2; // Hard
  if (safeHints === 1) return 3; // Good
  return 4; // Easy (clean recall without hints)
}

export function computeRetrievability(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0;
  const safeElapsed = Math.max(0, elapsedDays);
  return clamp((1 + (FSRS_FACTOR * safeElapsed) / stability) ** FSRS_DECAY, 0, 1);
}

export function initialStability(
  rating: FsrsRating,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  return Math.max(0.1, w[rating - 1] ?? 0.4);
}

export function initialDifficulty(
  rating: FsrsRating,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  const d0 = w[4] - Math.exp(w[5] * (rating - 1)) + 1;
  return clamp(d0, 1, 10);
}

export function nextDifficulty(
  difficulty: number,
  rating: FsrsRating,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  const d0Easy = initialDifficulty(4, w);
  const delta = -w[6] * (rating - 3);
  const linear = difficulty + (delta * (10 - difficulty)) / 9;
  const meanReverted = w[7] * d0Easy + (1 - w[7]) * linear;
  return clamp(meanReverted, 1, 10);
}

export function nextRecallStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  rating: FsrsRating,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  const hardPenalty = rating === 2 ? w[15] : 1;
  const easyBonus = rating === 4 ? w[16] : 1;
  const growth =
    Math.exp(w[8]) *
    (11 - difficulty) *
    stability ** -w[9] *
    (Math.exp((1 - retrievability) * w[10]) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(0.1, stability * (1 + growth));
}

export function nextForgetStability(
  difficulty: number,
  stability: number,
  retrievability: number,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  const next =
    w[11] *
    difficulty ** -w[12] *
    ((stability + 1) ** w[13] - 1) *
    Math.exp((1 - retrievability) * w[14]);
  return Math.max(0.1, Math.min(stability, next));
}

export function nextShortTermStability(
  stability: number,
  rating: FsrsRating,
  w: readonly number[] = FSRS5_DEFAULT_WEIGHTS,
): number {
  return Math.max(0.1, stability * Math.exp(w[17] * (rating - 3 + w[18])));
}

export function computeNextIntervalDays(
  stability: number,
  requestRetention: number = DEFAULT_REQUEST_RETENTION,
  maximumIntervalDays: number = DEFAULT_MAXIMUM_INTERVAL_DAYS,
): number {
  const r = clamp(requestRetention, 0.7, 0.99);
  const raw = (stability / FSRS_FACTOR) * (r ** (1 / FSRS_DECAY) - 1);
  return clamp(raw, 0.5, maximumIntervalDays);
}

export interface FsrsScheduleOptions {
  weights?: readonly number[];
  requestRetention?: number;
  maximumIntervalDays?: number;
}

export function scheduleFsrsReview(
  prevCard: FsrsCardState,
  rating: FsrsRating,
  now: number = Date.now(),
  options: FsrsScheduleOptions = {},
): { card: FsrsCardState; intervalDays: number } {
  const w = options.weights ?? FSRS5_DEFAULT_WEIGHTS;
  const requestRetention = options.requestRetention ?? DEFAULT_REQUEST_RETENTION;
  const maximumIntervalDays = options.maximumIntervalDays ?? DEFAULT_MAXIMUM_INTERVAL_DAYS;

  const elapsedDays =
    prevCard.lastReviewAt !== null
      ? Math.max(0, (now - prevCard.lastReviewAt) / MS_PER_DAY)
      : 0;

  let nextS: number;
  let nextD: number;
  let nextState: FsrsCardState['state'];
  let lapses = prevCard.lapses;
  let intervalDays: number;
  let dueAt: number;

  if (prevCard.state === 'new' || prevCard.reps === 0 || prevCard.stability <= 0) {
    nextS = initialStability(rating, w);
    nextD = initialDifficulty(rating, w);
    if (rating === 1) {
      nextState = 'learning';
      lapses += 1;
      intervalDays = GENTLE_MISS_COOLDOWN_MS / MS_PER_DAY;
      dueAt = now + GENTLE_MISS_COOLDOWN_MS;
    } else {
      nextState = 'review';
      // Calm minimum 12h spacing on first solve so cards don't immediately pop back up
      intervalDays = Math.max(0.5, computeNextIntervalDays(nextS, requestRetention, maximumIntervalDays));
      dueAt = now + Math.round(intervalDays * MS_PER_DAY);
    }
  } else {
    const priorDifficulty = clamp(prevCard.difficulty, 1, 10);
    const retrievability = computeRetrievability(elapsedDays, prevCard.stability);
    nextD = nextDifficulty(priorDifficulty, rating, w);

    if (rating === 1) {
      nextS = nextForgetStability(priorDifficulty, prevCard.stability, retrievability, w);
      nextState = 'relearning';
      lapses += 1;
      intervalDays = GENTLE_MISS_COOLDOWN_MS / MS_PER_DAY;
      dueAt = now + GENTLE_MISS_COOLDOWN_MS;
    } else {
      nextS =
        elapsedDays < 1
          ? nextShortTermStability(prevCard.stability, rating, w)
          : nextRecallStability(priorDifficulty, prevCard.stability, retrievability, rating, w);
      nextState = 'review';
      intervalDays = computeNextIntervalDays(nextS, requestRetention, maximumIntervalDays);
      dueAt = now + Math.round(intervalDays * MS_PER_DAY);
    }
  }

  return {
    card: {
      stability: roundMetric(nextS),
      difficulty: roundMetric(nextD),
      elapsedDays: roundMetric(elapsedDays),
      scheduledDays: roundMetric(intervalDays),
      reps: prevCard.reps + 1,
      lapses,
      state: nextState,
      lastReviewAt: now,
      dueAt,
    },
    intervalDays: roundMetric(intervalDays),
  };
}

/**
 * Derives UI-compatible masteryLevel (0..4) from FSRS state without ever punishing misses.
 */
export function deriveMasteryLevelFromFsrs(
  prevMastery: number,
  card: FsrsCardState,
  solved: boolean,
): number {
  const clampedPrev = clamp(Math.floor(prevMastery || 0), 0, MASTERY_MAX);
  if (!solved) {
    // Non-punitive: never downgrade masteryLevel on a miss
    return clampedPrev;
  }
  const nextStep = Math.min(MASTERY_MAX, clampedPrev + 1);
  if (card.stability >= 30 && card.reps >= 4) {
    return MASTERY_MAX;
  }
  return nextStep;
}
