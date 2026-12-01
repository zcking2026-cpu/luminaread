import { describe, it, expect, beforeEach } from 'vitest';
import { resetDbForTest } from '../../src/storage/db';
import {
  upsertWordSense,
  getWordByLemma,
  listWords,
  getDueWords,
  removeWordSense,
  recordWordEncounter,
  setWordMuted,
  setSenseState,
  appendWordFollowUp,
} from '../../src/storage/word-repo';
import type { UpsertWordSenseInput } from '../../src/shared/types/messages';

const makeInput = (overrides: Partial<UpsertWordSenseInput> = {}): UpsertWordSenseInput => ({
  lemma: 'Address',
  displayWord: 'address',
  wordForm: 'addressed',
  inflections: ['addressed', 'addressing', 'addresses'],
  phonetic: '/əˈdres/',
  partOfSpeech: 'v.',
  contextMeaning: '处理；解决（问题）',
  nuanceNote: '此处偏正式书面语，强调正面回应并采取行动。',
  otherSenses: ['演讲；致辞', '地址'],
  distractors: [
    { meaning: '回避；搁置', distinctionNote: '方向相反，address 强调正视处理。' },
    { meaning: '宣称；主张', distinctionNote: '侧重口头表态，而非解决问题。' },
    { meaning: '核实；查证', distinctionNote: '核实只是调查阶段，不涵盖解决动作。' },
  ],
  originalSentence: 'The committee must address these systemic concerns.',
  surroundingParagraph: 'The committee must address these systemic concerns before next quarter.',
  sourceUrl: 'https://example.com/article-1',
  sourceTitle: 'Policy Review',
  ...overrides,
});

describe('word-repo (multi-sense IndexedDB)', () => {
  beforeEach(async () => {
    await resetDbForTest();
  });

  it('deduplicates same (lemma, sourceUrl, originalSentence) and appends new sense for a different article', async () => {
    const first = await upsertWordSense(makeInput());
    expect(first.deduplicated).toBe(false);
    expect(first.word.lemma).toBe('address');
    expect(first.word.senses).toHaveLength(1);

    // Same lemma + URL + sentence -> deduplicate/update in place
    const repeat = await upsertWordSense(
      makeInput({ contextMeaning: '正面处理；着手解决' }),
    );
    expect(repeat.deduplicated).toBe(true);
    expect(repeat.word.senses).toHaveLength(1);
    expect(repeat.sense.contextMeaning).toBe('正面处理；着手解决');

    // Different article -> append second sense under same lemma
    const secondSense = await upsertWordSense(
      makeInput({
        wordForm: 'address',
        inflections: ['addresses', 'addressing'],
        partOfSpeech: 'n.',
        contextMeaning: '正式演讲；致辞',
        originalSentence: 'Her keynote address resonated with the audience.',
        sourceUrl: 'https://example.com/article-2',
        sourceTitle: 'Summit Recap',
      }),
    );
    expect(secondSense.deduplicated).toBe(false);
    expect(secondSense.word.senses).toHaveLength(2);
    expect(secondSense.word.inflections).toContain('addressed');
    expect(secondSense.word.inflections).toContain('addresses');

    const stored = await getWordByLemma('address');
    expect(stored?.senses).toHaveLength(2);
    // Looking up an inflected surface form must resolve the parent lemma record
    const byInflection = await getWordByLemma('addressed');
    expect(byInflection?.lemma).toBe('address');
    expect(byInflection?.senses).toHaveLength(2);
    expect(await listWords()).toHaveLength(1);
  });

  it('advances mastery calmly on solve without punishing on miss', async () => {
    const { word, sense } = await upsertWordSense(makeInput());
    const now = 100_000;

    const solved = await recordWordEncounter(word.id, sense.senseId, true, now);
    expect(solved.masteryLevel).toBe(1);
    expect(solved.encounterCount).toBe(1);
    expect(solved.nextEligibleAt).toBeGreaterThan(now);

    // Miss must NEVER downgrade masteryLevel
    const missed = await recordWordEncounter(word.id, sense.senseId, false, now + 5000);
    expect(missed.masteryLevel).toBe(1);
    expect(missed.encounterCount).toBe(2);
  });

  it('stays due while any sense is active and stops once all senses are mastered or word muted', async () => {
    const first = await upsertWordSense(makeInput());
    const second = await upsertWordSense(
      makeInput({
        contextMeaning: '演讲',
        originalSentence: 'An inspiring address.',
        sourceUrl: 'https://example.com/article-2',
      }),
    );

    // Master first sense -> word is still due because second sense is active
    await setSenseState(first.word.id, first.sense.senseId, { masteryLevel: 4, userNote: '记住了' });
    expect((await getDueWords()).map((w) => w.lemma)).toEqual(['address']);
    const loaded = await getWordByLemma('address');
    expect(loaded?.senses[0].userNote).toBe('记住了');

    // Master second sense -> word no longer due
    await setSenseState(second.word.id, second.sense.senseId, { masteryLevel: 4 });
    expect(await getDueWords()).toHaveLength(0);

    // Re-open second sense, then mute whole word -> not due
    await setSenseState(second.word.id, second.sense.senseId, { masteryLevel: 1 });
    expect(await getDueWords()).toHaveLength(1);
    await setWordMuted(second.word.id, true);
    expect(await getDueWords()).toHaveLength(0);
  });

  it('removes individual sense and deletes parent WordEntry when last sense is removed', async () => {
    const a = await upsertWordSense(makeInput());
    const b = await upsertWordSense(
      makeInput({ originalSentence: 'Another sentence.', sourceUrl: 'https://b.com' }),
    );
    await appendWordFollowUp(a.word.id, a.sense.senseId, [
      { role: 'user', content: '可以换成 tackle 吗？', createdAt: 2000 },
      { role: 'assistant', content: '可以，tackle 语气更偏积极攻克。', createdAt: 2001 },
    ]);

    const afterFollowUp = await getWordByLemma('address');
    expect(afterFollowUp?.senses[0].followUpHistory).toHaveLength(2);

    await removeWordSense(a.word.id, a.sense.senseId);
    expect((await getWordByLemma('address'))?.senses).toHaveLength(1);

    await removeWordSense(b.word.id, b.sense.senseId);
    expect(await getWordByLemma('address')).toBeUndefined();
  });
});
