import { describe, it, expect, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import {
  upsertSentence,
  listSentences,
  getDueSentences,
  recordSentenceReview,
  setSentenceState,
  deleteSentence,
  appendSentenceFollowUp,
} from '../../src/storage/sentence-repo';
import { addReviewLog, listReviewLogs } from '../../src/storage/review-log-repo';
import type { UpsertSentenceInput } from '../../src/shared/types/messages';

const makeSentence = (overrides: Partial<UpsertSentenceInput> = {}): UpsertSentenceInput => ({
  sentence: 'What makes the argument compelling is not its novelty, but its restraint.',
  translation: '让这一论点颇具说服力的并非其新颖性，而是它的克制。',
  surroundingParagraph: 'In the essay, what makes the argument compelling is not its novelty, but its restraint.',
  sourceUrl: 'https://example.com/essay',
  sourceTitle: 'On Clarity',
  dissection: {
    coreTrunk: 'What makes the argument compelling is not X, but Y.',
    clauses: [
      { text: 'What makes the argument compelling', role: '主语从句', explanation: '整句的主语' },
    ],
    grammarPoints: ['not A, but B 强调结构', 'what 引导主语从句'],
  },
  extensions: {
    patterns: [{ template: 'What makes X compelling is not A, but B.', explanation: '先抑后扬强调真正原因' }],
    examples: [{ en: 'What makes the film memorable is not its plot, but its silence.', zh: '让这部电影难忘的不是情节，而是它的留白。' }],
    nuanceNote: '比直接说 "X is compelling because of B" 更有节奏感。',
  },
  ...overrides,
});

describe('sentence-repo and review-log-repo', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('deduplicates same (sentence, sourceUrl) and tracks calm reviews and logs', async () => {
    const first = await upsertSentence(makeSentence());
    expect(first.deduplicated).toBe(false);

    const repeat = await upsertSentence(makeSentence({ translation: '更精炼的译文' }));
    expect(repeat.deduplicated).toBe(true);
    expect(await listSentences()).toHaveLength(1);
    expect(repeat.entry.translation).toBe('更精炼的译文');

    const now = 200_000;
    const reviewed = await recordSentenceReview(first.entry.id, true, now);
    expect(reviewed.masteryLevel).toBe(1);
    expect(reviewed.reviewCount).toBe(1);

    // Miss does not downgrade mastery
    const missed = await recordSentenceReview(first.entry.id, false, now + 1000);
    expect(missed.masteryLevel).toBe(1);

    await setSentenceState(first.entry.id, { userNote: '很优雅的强调句式' });
    await appendSentenceFollowUp(first.entry.id, [
      { role: 'user', content: 'restraint 这里怎么理解？', createdAt: 3000 },
    ]);

    const updated = (await listSentences())[0];
    expect(updated.userNote).toBe('很优雅的强调句式');
    expect(updated.followUpHistory).toHaveLength(1);

    await addReviewLog({
      targetType: 'sentence',
      targetId: first.entry.id,
      puzzleType: 'structure',
      hintsUsed: 1,
      solved: true,
      reviewedAt: now,
    });
    expect(await listReviewLogs()).toHaveLength(1);

    // Not due immediately right after solve cooldown
    expect(await getDueSentences(now + 1000)).toHaveLength(0);
    // Due once cooldown elapses
    expect(await getDueSentences(now + 15 * 3600_000)).toHaveLength(1);

    await deleteSentence(first.entry.id);
    expect(await listSentences()).toHaveLength(0);
  });
});
