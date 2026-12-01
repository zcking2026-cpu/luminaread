import { describe, it, expect } from 'vitest';
import {
  advanceMastery,
  selectDueSense,
  isWordDue,
  MASTERY_COOLDOWNS_MS,
} from '../../src/shared/utils/mastery';
import type { WordEntry, WordSense } from '../../src/shared/types/models';

const makeSense = (overrides: Partial<WordSense> = {}): WordSense => ({
  senseId: 's1',
  wordForm: 'address',
  contextMeaning: '处理；解决',
  nuanceNote: '',
  otherSenses: [],
  distractors: [],
  originalSentence: 'We must address this issue.',
  surroundingParagraph: 'We must address this issue immediately.',
  sourceUrl: 'https://example.com/a',
  sourceTitle: 'Article A',
  followUpHistory: [],
  masteryLevel: 0,
  encounterCount: 0,
  muted: false,
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

describe('mastery utilities', () => {
  it('advances mastery 0->1 with cooldown and sets nextEligibleAt null at level 4', () => {
    const now = 10_000;
    const step1 = advanceMastery(0, now);
    expect(step1.masteryLevel).toBe(1);
    expect(step1.nextEligibleAt).toBe(now + MASTERY_COOLDOWNS_MS[1]);

    const maxed = advanceMastery(3, now);
    expect(maxed.masteryLevel).toBe(4);
    expect(maxed.nextEligibleAt).toBeNull();
  });

  it('selects earliest-due non-muted sense and marks word not due when all senses mastered or word muted', () => {
    const now = 50_000;
    const word: WordEntry = {
      id: 'w1',
      lemma: 'address',
      displayWord: 'address',
      inflections: ['addressed', 'addressing'],
      muted: false,
      createdAt: 1000,
      updatedAt: 1000,
      senses: [
        makeSense({ senseId: 's-mastered', masteryLevel: 4, nextEligibleAt: null }),
        makeSense({ senseId: 's-future', masteryLevel: 1, nextEligibleAt: 99_000 }),
        makeSense({ senseId: 's-later', masteryLevel: 2, nextEligibleAt: 40_000 }),
        makeSense({ senseId: 's-earliest', masteryLevel: 1, nextEligibleAt: 20_000 }),
      ],
    };

    expect(selectDueSense(word, now)?.senseId).toBe('s-earliest');
    expect(isWordDue(word, now)).toBe(true);
    expect(isWordDue({ ...word, muted: true }, now)).toBe(false);
    expect(isWordDue({ ...word, senses: [makeSense({ masteryLevel: 4 })] }, now)).toBe(false);
    expect(isWordDue({ ...word, senses: [makeSense({ muted: true })] }, now)).toBe(false);
  });
});
