import { describe, expect, it } from 'vitest';
import {
  computeNextIntervalDays,
  computeRetrievability,
  createInitialFsrsCard,
  DEFAULT_MAXIMUM_INTERVAL_DAYS,
  DEFAULT_REQUEST_RETENTION,
  deriveGentleRating,
  deriveMasteryLevelFromFsrs,
  FSRS5_DEFAULT_WEIGHTS,
  initialDifficulty,
  initializeFsrsFromLegacy,
  initialStability,
  MS_PER_DAY,
  nextDifficulty,
  nextForgetStability,
  nextRecallStability,
  nextShortTermStability,
  scheduleFsrsReview,
} from '../../src/shared/srs/fsrs';
import type { FsrsCardState, FsrsRating } from '../../src/shared/types/learning';
import { GENTLE_MISS_COOLDOWN_MS, MASTERY_MAX } from '../../src/shared/utils/mastery';

describe('FSRS-5 scheduling engine (src/shared/srs/fsrs.ts)', () => {
  describe('createInitialFsrsCard & initializeFsrsFromLegacy', () => {
    it('creates a clean initial new card due at the provided timestamp', () => {
      const now = 1_700_000_000_000;
      const card = createInitialFsrsCard(now);

      expect(card).toEqual({
        stability: 0,
        difficulty: 5,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        state: 'new',
        lastReviewAt: null,
        dueAt: now,
      });
    });

    it('deterministically maps legacy mastery 0..4 to expected stability and preserves exact nextEligibleAt', () => {
      const baseCreated = 1_700_000_000_000;
      const lastReviewed = 1_700_010_000_000;
      const expectedByLevel: ReadonlyArray<{
        level: number;
        reviewCount: number;
        nextEligibleAt: number | null;
        expectedStability: number;
        expectedState: FsrsCardState['state'];
        expectedDueAt: number | null;
        expectedReps: number;
      }> = [
        {
          level: 0,
          reviewCount: 0,
          nextEligibleAt: baseCreated + 1_000,
          expectedStability: 0,
          expectedState: 'new',
          expectedDueAt: baseCreated + 1_000,
          expectedReps: 0,
        },
        {
          level: 0,
          reviewCount: 2,
          nextEligibleAt: lastReviewed + GENTLE_MISS_COOLDOWN_MS,
          expectedStability: 0.4,
          expectedState: 'learning',
          expectedDueAt: lastReviewed + GENTLE_MISS_COOLDOWN_MS,
          expectedReps: 2,
        },
        {
          level: 1,
          reviewCount: 1,
          nextEligibleAt: lastReviewed + 12 * 3_600_000,
          expectedStability: 0.5,
          expectedState: 'review',
          expectedDueAt: lastReviewed + 12 * 3_600_000,
          expectedReps: 1,
        },
        {
          level: 2,
          reviewCount: 2,
          nextEligibleAt: lastReviewed + 3 * MS_PER_DAY,
          expectedStability: 3,
          expectedState: 'review',
          expectedDueAt: lastReviewed + 3 * MS_PER_DAY,
          expectedReps: 2,
        },
        {
          level: 3,
          reviewCount: 1,
          nextEligibleAt: lastReviewed + 10 * MS_PER_DAY,
          expectedStability: 10,
          expectedState: 'review',
          expectedDueAt: lastReviewed + 10 * MS_PER_DAY,
          expectedReps: 3,
        },
        {
          level: 4,
          reviewCount: 5,
          nextEligibleAt: lastReviewed + 99 * MS_PER_DAY, // Must be forced to null at mastery 4
          expectedStability: 30,
          expectedState: 'review',
          expectedDueAt: null,
          expectedReps: 5,
        },
      ];

      for (const tc of expectedByLevel) {
        const params = {
          masteryLevel: tc.level,
          reviewCount: tc.reviewCount,
          lastReviewedAt: tc.reviewCount > 0 ? lastReviewed : undefined,
          nextEligibleAt: tc.nextEligibleAt,
          createdAt: baseCreated,
          now: baseCreated + 5_000,
        };

        const cardA = initializeFsrsFromLegacy(params);
        const cardB = initializeFsrsFromLegacy(params);

        // Strictly deterministic
        expect(cardA).toEqual(cardB);
        expect(cardA.stability).toBe(tc.expectedStability);
        expect(cardA.state).toBe(tc.expectedState);
        expect(cardA.dueAt).toBe(tc.expectedDueAt);
        expect(cardA.reps).toBe(tc.expectedReps);
        expect(cardA.difficulty).toBe(5);
        expect(cardA.lapses).toBe(0);
      }
    });

    it('preserves explicit null nextEligibleAt on unmastered legacy cards and clamps out-of-range mastery', () => {
      const now = 1_700_050_000_000;

      const nullEligible = initializeFsrsFromLegacy({
        masteryLevel: 1,
        reviewCount: 1,
        lastReviewedAt: now - MS_PER_DAY,
        nextEligibleAt: null,
        now,
      });
      expect(nullEligible.dueAt).toBeNull();
      expect(nullEligible.scheduledDays).toBe(0.5);

      const omittedEligible = initializeFsrsFromLegacy({
        masteryLevel: 2,
        reviewCount: 2,
        createdAt: now - 2 * MS_PER_DAY,
        now,
      });
      expect(omittedEligible.dueAt).toBe(now);
      expect(omittedEligible.lastReviewAt).toBeNull();

      const negativeMastery = initializeFsrsFromLegacy({
        masteryLevel: -3,
        reviewCount: -5,
        lastReviewedAt: Number.NaN,
        createdAt: now,
      });
      expect(negativeMastery.state).toBe('new');
      expect(negativeMastery.stability).toBe(0);
      expect(negativeMastery.reps).toBe(0);
      expect(negativeMastery.lastReviewAt).toBeNull();

      const overflowMastery = initializeFsrsFromLegacy({
        masteryLevel: 99,
        reviewCount: 2,
        nextEligibleAt: now + MS_PER_DAY,
        now,
      });
      expect(overflowMastery.stability).toBe(30);
      expect(overflowMastery.reps).toBe(MASTERY_MAX);
      expect(overflowMastery.dueAt).toBeNull();
    });
  });

  describe('deriveGentleRating', () => {
    it('maps solved status and progressive hints to calm FSRS ratings 1..4', () => {
      // Unsolved always maps to 1 (Again) regardless of hints used
      expect(deriveGentleRating(false)).toBe(1);
      expect(deriveGentleRating(false, 0)).toBe(1);
      expect(deriveGentleRating(false, 1)).toBe(1);
      expect(deriveGentleRating(false, 2)).toBe(1);
      expect(deriveGentleRating(false, 5)).toBe(1);

      // Solved with >= 2 hints -> 2 (Hard)
      expect(deriveGentleRating(true, 2)).toBe(2);
      expect(deriveGentleRating(true, 3)).toBe(2);
      expect(deriveGentleRating(true, 10)).toBe(2);

      // Solved with 1 hint -> 3 (Good)
      expect(deriveGentleRating(true, 1)).toBe(3);
      expect(deriveGentleRating(true, 1.9)).toBe(3);

      // Solved with 0 hints (or default / negative) -> 4 (Easy)
      expect(deriveGentleRating(true)).toBe(4);
      expect(deriveGentleRating(true, 0)).toBe(4);
      expect(deriveGentleRating(true, -2)).toBe(4);
    });
  });

  describe('computeRetrievability', () => {
    it('satisfies FSRS-5 power-law boundary and monotonicity properties', () => {
      // Zero or negative stability yields 0
      expect(computeRetrievability(0, 0)).toBe(0);
      expect(computeRetrievability(5, 0)).toBe(0);
      expect(computeRetrievability(5, -2)).toBe(0);

      // t = 0 (or negative elapsed clamped to 0) -> R = 1
      expect(computeRetrievability(0, 1)).toBe(1);
      expect(computeRetrievability(0, 15.5)).toBe(1);
      expect(computeRetrievability(-3, 5)).toBe(1);

      // t = S -> R = (1 + 19/81)^(-0.5) = 0.9 for any positive stability
      for (const stability of [0.5, 1, 3, 10, 30, 120]) {
        expect(computeRetrievability(stability, stability)).toBeCloseTo(
          DEFAULT_REQUEST_RETENTION,
          10,
        );
      }

      // Monotonically strictly decreasing as elapsed time increases
      const stability = 7;
      const sampleDays = [0, 0.25, 1, 3, 7, 14, 30, 90, 365];
      let prevR = Number.POSITIVE_INFINITY;
      for (const elapsed of sampleDays) {
        const r = computeRetrievability(elapsed, stability);
        expect(r).toBeGreaterThan(0);
        expect(r).toBeLessThanOrEqual(1);
        expect(r).toBeLessThan(prevR);
        prevR = r;
      }
    });
  });

  describe('scheduleFsrsReview', () => {
    it('orders first-review intervals strictly as Again < Hard <= Good < Easy', () => {
      const now = 1_700_000_000_000;
      const initial = createInitialFsrsCard(now);

      const again = scheduleFsrsReview(initial, 1, now);
      const hard = scheduleFsrsReview(initial, 2, now);
      const good = scheduleFsrsReview(initial, 3, now);
      const easy = scheduleFsrsReview(initial, 4, now);

      expect(again.intervalDays).toBeLessThan(hard.intervalDays);
      expect(hard.intervalDays).toBeLessThanOrEqual(good.intervalDays);
      expect(good.intervalDays).toBeLessThan(easy.intervalDays);

      // Calm minimum 12h spacing on first solve
      expect(hard.intervalDays).toBeGreaterThanOrEqual(0.5);
      expect(good.intervalDays).toBeGreaterThanOrEqual(0.5);
      expect(easy.intervalDays).toBeGreaterThanOrEqual(0.5);

      // States, reps, lapses, and dueAt consistency
      expect(again.card.state).toBe('learning');
      expect(again.card.lapses).toBe(1);
      expect(again.card.reps).toBe(1);
      expect(again.card.dueAt).toBe(now + GENTLE_MISS_COOLDOWN_MS);

      for (const res of [hard, good, easy]) {
        expect(res.card.state).toBe('review');
        expect(res.card.lapses).toBe(0);
        expect(res.card.reps).toBe(1);
        expect(res.card.lastReviewAt).toBe(now);
        expect(res.card.dueAt).not.toBeNull();
        expect(res.card.dueAt!).toBeGreaterThanOrEqual(now + 0.5 * MS_PER_DAY);
      }

      // Initial difficulty decreases with easier ratings and stays in [1, 10]
      expect(again.card.difficulty).toBeGreaterThan(hard.card.difficulty);
      expect(hard.card.difficulty).toBeGreaterThan(good.card.difficulty);
      expect(good.card.difficulty).toBeGreaterThan(easy.card.difficulty);
      for (const res of [again, hard, good, easy]) {
        expect(res.card.difficulty).toBeGreaterThanOrEqual(1);
        expect(res.card.difficulty).toBeLessThanOrEqual(10);
      }
    });

    it('grows stability and intervals monotonically across subsequent recalls', () => {
      let now = 1_700_000_000_000;
      let card = createInitialFsrsCard(now);

      // First solve with Good (3)
      const first = scheduleFsrsReview(card, 3, now);
      card = first.card;
      let prevStability = card.stability;
      let prevInterval = first.intervalDays;

      for (let step = 0; step < 5; step += 1) {
        expect(card.dueAt).not.toBeNull();
        now = card.dueAt!;
        const next = scheduleFsrsReview(card, 3, now);
        expect(next.card.state).toBe('review');
        expect(next.card.lapses).toBe(0);
        expect(next.card.reps).toBe(card.reps + 1);
        expect(next.card.stability).toBeGreaterThan(prevStability);
        expect(next.intervalDays).toBeGreaterThan(prevInterval);

        prevStability = next.card.stability;
        prevInterval = next.intervalDays;
        card = next.card;
      }
    });

    it('grows stability slower for high-difficulty cards than low-difficulty cards', () => {
      const t0 = 1_700_000_000_000;
      const tReview = t0 + 5 * MS_PER_DAY;
      const baseCard: Omit<FsrsCardState, 'difficulty'> = {
        stability: 5,
        elapsedDays: 0,
        scheduledDays: 5,
        reps: 2,
        lapses: 0,
        state: 'review',
        lastReviewAt: t0,
        dueAt: tReview,
      };

      const lowDiffCard: FsrsCardState = { ...baseCard, difficulty: 2 };
      const highDiffCard: FsrsCardState = { ...baseCard, difficulty: 9 };

      for (const rating of [2, 3, 4] as const satisfies readonly FsrsRating[]) {
        const lowRes = scheduleFsrsReview(lowDiffCard, rating, tReview);
        const highRes = scheduleFsrsReview(highDiffCard, rating, tReview);

        expect(highRes.card.stability).toBeGreaterThan(highDiffCard.stability);
        expect(lowRes.card.stability).toBeGreaterThan(lowDiffCard.stability);
        expect(highRes.card.stability).toBeLessThan(lowRes.card.stability);
        expect(highRes.intervalDays).toBeLessThan(lowRes.intervalDays);
      }
    });

    it('enters learning/relearning with gentle 1h cooldown on miss, increments lapses, and never downgrades masteryLevel', () => {
      const t0 = 1_700_000_000_000;

      // Miss on a brand-new card -> enters 'learning' with 1h cooldown
      const newCard = createInitialFsrsCard(t0);
      const firstMiss = scheduleFsrsReview(newCard, 1, t0);
      expect(firstMiss.card.state).toBe('learning');
      expect(firstMiss.card.lapses).toBe(1);
      expect(firstMiss.card.reps).toBe(1);
      expect(firstMiss.card.dueAt).toBe(t0 + GENTLE_MISS_COOLDOWN_MS);
      expect(firstMiss.intervalDays).toBeCloseTo(GENTLE_MISS_COOLDOWN_MS / MS_PER_DAY, 4);
      expect(deriveMasteryLevelFromFsrs(0, firstMiss.card, false)).toBe(0);

      // Build up a reviewed card, then miss -> enters 'relearning' with 1h cooldown
      let reviewCard = scheduleFsrsReview(createInitialFsrsCard(t0), 4, t0).card;
      const t1 = reviewCard.dueAt!;
      reviewCard = scheduleFsrsReview(reviewCard, 3, t1).card;
      const prevStability = reviewCard.stability;
      const prevLapses = reviewCard.lapses;

      const t2 = reviewCard.dueAt!;
      const reviewMiss = scheduleFsrsReview(reviewCard, 1, t2);
      expect(reviewMiss.card.state).toBe('relearning');
      expect(reviewMiss.card.lapses).toBe(prevLapses + 1);
      expect(reviewMiss.card.reps).toBe(reviewCard.reps + 1);
      expect(reviewMiss.card.dueAt).toBe(t2 + GENTLE_MISS_COOLDOWN_MS);
      expect(reviewMiss.intervalDays).toBeCloseTo(GENTLE_MISS_COOLDOWN_MS / MS_PER_DAY, 4);
      expect(reviewMiss.card.stability).toBeLessThanOrEqual(prevStability);
      expect(reviewMiss.card.stability).toBeGreaterThanOrEqual(0.1);

      // Second consecutive miss continues incrementing lapses and maintains 1h cooldown
      const t3 = reviewMiss.card.dueAt!;
      const secondMiss = scheduleFsrsReview(reviewMiss.card, 1, t3);
      expect(secondMiss.card.state).toBe('relearning');
      expect(secondMiss.card.lapses).toBe(prevLapses + 2);
      expect(secondMiss.card.dueAt).toBe(t3 + GENTLE_MISS_COOLDOWN_MS);

      // Non-punitive invariant: deriveMasteryLevelFromFsrs NEVER downgrades masteryLevel on a miss
      for (const prevMastery of [0, 1, 2, 3, 4]) {
        expect(deriveMasteryLevelFromFsrs(prevMastery, reviewMiss.card, false)).toBe(prevMastery);
        expect(deriveMasteryLevelFromFsrs(prevMastery, secondMiss.card, false)).toBe(prevMastery);
      }
    });

    it('handles short-term (<1d) recall, custom retention/max interval options, and mastery progression', () => {
      const t0 = 1_700_000_000_000;
      const afterFirst = scheduleFsrsReview(createInitialFsrsCard(t0), 3, t0).card;

      // Same-day review (elapsedDays < 1) uses short-term stability branch
      const tSameDay = t0 + 6 * 3_600_000;
      const shortTerm = scheduleFsrsReview(afterFirst, 3, tSameDay, {
        weights: FSRS5_DEFAULT_WEIGHTS,
      });
      expect(shortTerm.card.state).toBe('review');
      expect(shortTerm.card.elapsedDays).toBeCloseTo(0.25, 4);
      expect(shortTerm.card.stability).toBeGreaterThanOrEqual(0.1);

      // Higher requestRetention yields shorter intervals; maximumIntervalDays caps interval
      const tLater = t0 + 30 * MS_PER_DAY;
      const strongCard: FsrsCardState = {
        stability: 100,
        difficulty: 3,
        elapsedDays: 0,
        scheduledDays: 100,
        reps: 5,
        lapses: 0,
        state: 'review',
        lastReviewAt: t0,
        dueAt: t0 + 100 * MS_PER_DAY,
      };
      const highRetention = scheduleFsrsReview(strongCard, 3, tLater, {
        requestRetention: 0.95,
      });
      const lowRetention = scheduleFsrsReview(strongCard, 3, tLater, {
        requestRetention: 0.8,
      });
      expect(highRetention.intervalDays).toBeLessThan(lowRetention.intervalDays);

      const capped = scheduleFsrsReview(strongCard, 4, tLater, {
        maximumIntervalDays: 60,
      });
      expect(capped.intervalDays).toBeLessThanOrEqual(60);
      expect(capped.intervalDays).toBeLessThanOrEqual(DEFAULT_MAXIMUM_INTERVAL_DAYS);

      // deriveMasteryLevelFromFsrs advances by +1 on solve and promotes directly to MASTERY_MAX when S>=30 && reps>=4
      expect(deriveMasteryLevelFromFsrs(0, afterFirst, true)).toBe(1);
      expect(deriveMasteryLevelFromFsrs(3, afterFirst, true)).toBe(4);
      expect(deriveMasteryLevelFromFsrs(4, afterFirst, true)).toBe(4);
      expect(
        deriveMasteryLevelFromFsrs(
          2,
          { ...strongCard, stability: 30, reps: 4 },
          true,
        ),
      ).toBe(MASTERY_MAX);
    });
  });

  describe('FSRS-5 reference vectors & prior-difficulty stability transitions (F-005)', () => {
    it('matches exact 19-parameter FSRS-5 equations on pure transition helpers', () => {
      const w = FSRS5_DEFAULT_WEIGHTS;

      // Initial stability S0(1..4) = w[0..3]
      expect(initialStability(1, w)).toBeCloseTo(0.40255, 10);
      expect(initialStability(2, w)).toBeCloseTo(1.18385, 10);
      expect(initialStability(3, w)).toBeCloseTo(3.173, 10);
      expect(initialStability(4, w)).toBeCloseTo(15.69105, 10);

      // Initial difficulty D0(G) = clamp(w4 - exp(w5 * (G - 1)) + 1, 1, 10)
      expect(initialDifficulty(1, w)).toBeCloseTo(7.1949, 10);
      expect(initialDifficulty(2, w)).toBeCloseTo(6.4883052685, 10);
      expect(initialDifficulty(3, w)).toBeCloseTo(5.2824344223, 10);
      expect(initialDifficulty(4, w)).toBeCloseTo(3.2245015894, 10);

      // Next difficulty with linear damping and mean reversion toward D0(4)
      expect(nextDifficulty(5, 1, w)).toBeCloseTo(6.6070351073, 10);
      expect(nextDifficulty(5, 2, w)).toBeCloseTo(5.7994339073, 10);
      expect(nextDifficulty(5, 3, w)).toBeCloseTo(4.9918327073, 10);
      expect(nextDifficulty(5, 4, w)).toBeCloseTo(4.1842315073, 10);

      // Recall & forget stability transitions at D=5, S=10, R=0.9
      expect(nextForgetStability(5, 10, 0.9, w)).toBeCloseTo(2.1076962577, 10);
      expect(nextRecallStability(5, 10, 0.9, 2, w)).toBeCloseTo(15.3139121143, 10);
      expect(nextRecallStability(5, 10, 0.9, 3, w)).toBeCloseTo(32.9542639925, 10);
      expect(nextRecallStability(5, 10, 0.9, 4, w)).toBeCloseTo(78.6286584846, 10);

      // Same-day short-term stability S * exp(w17 * (G - 3 + w18))
      expect(nextShortTermStability(3.173, 2, w)).toBeCloseTo(2.6648166809, 10);
      expect(nextShortTermStability(3.173, 3, w)).toBeCloseTo(4.4668580644, 10);
      expect(nextShortTermStability(3.173, 4, w)).toBeCloseTo(7.4875022774, 10);

      // Interval formula at R=0.9 recovers S directly (when >= 0.5)
      expect(computeNextIntervalDays(10, DEFAULT_REQUEST_RETENTION)).toBeCloseTo(10, 10);
      // Calm 0.5d minimum clamp only affects intervalDays, not stability
      expect(computeNextIntervalDays(0.2, DEFAULT_REQUEST_RETENTION)).toBe(0.5);
    });

    it('uses prior prevCard.difficulty (not updated nextD) for recall (Hard/Good/Easy) and lapse (Again) stability in scheduleFsrsReview', () => {
      const t0 = 1_700_000_000_000;
      const tReview = t0 + 10 * MS_PER_DAY;
      const priorCard: FsrsCardState = {
        stability: 10,
        difficulty: 5,
        elapsedDays: 10,
        scheduledDays: 10,
        reps: 3,
        lapses: 0,
        state: 'review',
        lastReviewAt: t0,
        dueAt: tReview,
      };

      const expectedVectors: ReadonlyArray<{
        rating: FsrsRating;
        expectedStability: number;
        expectedDifficulty: number;
        buggyNextDStability: number;
        expectedState: FsrsCardState['state'];
      }> = [
        {
          rating: 1,
          expectedStability: 2.1077,
          expectedDifficulty: 6.607,
          buggyNextDStability: 2.0441,
          expectedState: 'relearning',
        },
        {
          rating: 2,
          expectedStability: 15.3139,
          expectedDifficulty: 5.7994,
          buggyNextDStability: 14.6059,
          expectedState: 'review',
        },
        {
          rating: 3,
          expectedStability: 32.9543,
          expectedDifficulty: 4.9918,
          buggyNextDStability: 32.9855,
          expectedState: 'review',
        },
        {
          rating: 4,
          expectedStability: 78.6287,
          expectedDifficulty: 4.1842,
          buggyNextDStability: 87.9595,
          expectedState: 'review',
        },
      ];

      for (const tc of expectedVectors) {
        const res = scheduleFsrsReview(priorCard, tc.rating, tReview);
        expect(res.card.state).toBe(tc.expectedState);
        expect(res.card.difficulty).toBe(tc.expectedDifficulty);
        expect(res.card.stability).toBe(tc.expectedStability);
        // Guard against regression where nextD was mistakenly fed into stability transition
        expect(res.card.stability).not.toBe(tc.buggyNextDStability);
      }
    });

    it('matches exact FSRS-5 stability and difficulty transitions across a multi-review sequence independently of calm interval clamping', () => {
      const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
      const t0 = 1_700_000_000_000;

      // Use custom weights with small S0(2)=0.2 to verify calm 0.5d interval floor does NOT corrupt stability
      const smallInitialWeights = [...FSRS5_DEFAULT_WEIGHTS];
      smallInitialWeights[1] = 0.2;

      const step1 = scheduleFsrsReview(createInitialFsrsCard(t0), 2, t0, {
        weights: smallInitialWeights,
      });
      expect(step1.card.stability).toBe(0.2);
      expect(step1.card.difficulty).toBe(6.4883);
      expect(step1.intervalDays).toBe(0.5); // calm 12h interval clamp applied to interval only

      // Step 2: same-day (<1d) Good review uses shortTermStability(0.2, 3) and updates D
      const tSameDay = t0 + 6 * 3_600_000;
      const step2 = scheduleFsrsReview(step1.card, 3, tSameDay, {
        weights: smallInitialWeights,
      });
      const expectedS2 = nextShortTermStability(step1.card.stability, 3, smallInitialWeights);
      const expectedD2 = nextDifficulty(step1.card.difficulty, 3, smallInitialWeights);
      expect(step2.card.stability).toBe(round4(expectedS2));
      expect(step2.card.difficulty).toBe(round4(expectedD2));

      // Step 3: 4-day delayed Easy recall must use step2.card.difficulty (prior D), not step3 D
      const tLater = tSameDay + 4 * MS_PER_DAY;
      const r3 = computeRetrievability(4, step2.card.stability);
      const expectedS3 = nextRecallStability(
        step2.card.difficulty,
        step2.card.stability,
        r3,
        4,
        smallInitialWeights,
      );
      const expectedD3 = nextDifficulty(step2.card.difficulty, 4, smallInitialWeights);
      const step3 = scheduleFsrsReview(step2.card, 4, tLater, {
        weights: smallInitialWeights,
      });
      expect(step3.card.stability).toBe(round4(expectedS3));
      expect(step3.card.difficulty).toBe(round4(expectedD3));

      // Step 4: lapse (Again) 2 days later must use step3.card.difficulty (prior D), not step4 D
      const tLapse = tLater + 2 * MS_PER_DAY;
      const r4 = computeRetrievability(2, step3.card.stability);
      const expectedS4 = nextForgetStability(
        step3.card.difficulty,
        step3.card.stability,
        r4,
        smallInitialWeights,
      );
      const expectedD4 = nextDifficulty(step3.card.difficulty, 1, smallInitialWeights);
      const step4 = scheduleFsrsReview(step3.card, 1, tLapse, {
        weights: smallInitialWeights,
      });
      expect(step4.card.stability).toBe(round4(expectedS4));
      expect(step4.card.difficulty).toBe(round4(expectedD4));
      expect(step4.intervalDays).toBeCloseTo(GENTLE_MISS_COOLDOWN_MS / MS_PER_DAY, 4);
    });
  });
});
