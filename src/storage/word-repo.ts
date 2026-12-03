import type { FollowUpMessage, WordEntry, WordSense } from '../shared/types/models';
import type { UpsertWordSenseInput } from '../shared/types/messages';
import {
  advanceMastery,
  GENTLE_MISS_COOLDOWN_MS,
  isWordDue,
  MASTERY_MAX,
} from '../shared/utils/mastery';
import { normalizeLemma } from '../shared/utils/text';
import { getDb } from './db';

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function mergeInflections(existing: string[], incoming: string[], lemma: string, wordForm: string): string[] {
  const set = new Set<string>();
  for (const item of [...existing, ...incoming, lemma, wordForm]) {
    const norm = normalizeLemma(item);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

export async function getWordByLemma(rawLemma: string): Promise<WordEntry | undefined> {
  const lemma = normalizeLemma(rawLemma);
  if (!lemma) return undefined;
  const db = await getDb();
  const direct = await db.getFromIndex('words', 'by-lemma', lemma);
  if (direct) return direct;

  const all = await db.getAll('words');
  return all.find((w) => w.inflections.some((f) => normalizeLemma(f) === lemma));
}

export async function listWords(): Promise<WordEntry[]> {
  const db = await getDb();
  const all = await db.getAll('words');
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getDueWords(now: number = Date.now()): Promise<WordEntry[]> {
  const words = await listWords();
  return words.filter((w) => isWordDue(w, now));
}

function mergeFollowUpHistory(
  existing: WordSense['followUpHistory'],
  incoming?: WordSense['followUpHistory'],
): WordSense['followUpHistory'] {
  if (!incoming || incoming.length === 0) {
    return existing;
  }
  const seen = new Set(existing.map((m) => `${m.role}\u0000${m.createdAt}\u0000${m.content}`));
  const merged = [...existing];
  for (const msg of incoming) {
    const key = `${msg.role}\u0000${msg.createdAt}\u0000${msg.content}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(msg);
    }
  }
  return merged;
}

export async function upsertWordSense(
  input: UpsertWordSenseInput,
  now: number = Date.now(),
): Promise<{ word: WordEntry; sense: WordSense; deduplicated: boolean }> {
  const db = await getDb();
  const lemma = normalizeLemma(input.lemma || input.displayWord || input.wordForm);
  const trimmedOriginal = input.originalSentence.trim();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const existing = await store.index('by-lemma').get(lemma);

  if (existing) {
    const matchIdx = existing.senses.findIndex(
      (s) => s.sourceUrl === input.sourceUrl && s.originalSentence.trim() === trimmedOriginal,
    );

    existing.inflections = mergeInflections(existing.inflections, input.inflections, lemma, input.wordForm);
    existing.updatedAt = now;

    if (matchIdx >= 0) {
      const prev = existing.senses[matchIdx];
      const updatedSense: WordSense = {
        ...prev,
        wordForm: input.wordForm || prev.wordForm,
        phonetic: input.phonetic ?? prev.phonetic,
        partOfSpeech: input.partOfSpeech ?? prev.partOfSpeech,
        contextMeaning: input.contextMeaning || prev.contextMeaning,
        nuanceNote: input.nuanceNote || prev.nuanceNote,
        otherSenses: input.otherSenses.length > 0 ? input.otherSenses : prev.otherSenses,
        distractors: input.distractors.length > 0 ? input.distractors : prev.distractors,
        surroundingParagraph: input.surroundingParagraph || prev.surroundingParagraph,
        sourceTitle: input.sourceTitle || prev.sourceTitle,
        followUpHistory: mergeFollowUpHistory(prev.followUpHistory, input.followUpHistory),
        updatedAt: now,
      };
      existing.senses[matchIdx] = updatedSense;
      await store.put(existing);
      await tx.done;
      return { word: existing, sense: updatedSense, deduplicated: true };
    }

    const newSense: WordSense = {
      senseId: makeId('sense'),
      wordForm: input.wordForm || input.displayWord,
      phonetic: input.phonetic,
      partOfSpeech: input.partOfSpeech,
      contextMeaning: input.contextMeaning,
      nuanceNote: input.nuanceNote,
      otherSenses: input.otherSenses,
      distractors: input.distractors,
      originalSentence: trimmedOriginal,
      surroundingParagraph: input.surroundingParagraph,
      sourceUrl: input.sourceUrl,
      sourceTitle: input.sourceTitle,
      followUpHistory: input.followUpHistory ?? [],
      masteryLevel: 0,
      encounterCount: 0,
      nextEligibleAt: now,
      muted: false,
      createdAt: now,
      updatedAt: now,
    };

    existing.senses.push(newSense);
    existing.muted = false;
    await store.put(existing);
    await tx.done;
    return { word: existing, sense: newSense, deduplicated: false };
  }

  const firstSense: WordSense = {
    senseId: makeId('sense'),
    wordForm: input.wordForm || input.displayWord,
    phonetic: input.phonetic,
    partOfSpeech: input.partOfSpeech,
    contextMeaning: input.contextMeaning,
    nuanceNote: input.nuanceNote,
    otherSenses: input.otherSenses,
    distractors: input.distractors,
    originalSentence: trimmedOriginal,
    surroundingParagraph: input.surroundingParagraph,
    sourceUrl: input.sourceUrl,
    sourceTitle: input.sourceTitle,
    followUpHistory: input.followUpHistory ?? [],
    masteryLevel: 0,
    encounterCount: 0,
    nextEligibleAt: now,
    muted: false,
    createdAt: now,
    updatedAt: now,
  };

  const word: WordEntry = {
    id: makeId('word'),
    lemma,
    displayWord: input.displayWord || lemma,
    inflections: mergeInflections([], input.inflections, lemma, input.wordForm),
    senses: [firstSense],
    muted: false,
    createdAt: now,
    updatedAt: now,
  };

  await store.put(word);
  await tx.done;
  return { word, sense: firstSense, deduplicated: false };
}

export async function removeWordSense(wordId: string, senseId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const word = await store.get(wordId);
  if (!word) {
    await tx.done;
    return;
  }
  const remaining = word.senses.filter((s) => s.senseId !== senseId);
  if (remaining.length === 0) {
    await store.delete(wordId);
    await tx.done;
    return;
  }
  word.senses = remaining;
  word.updatedAt = Date.now();
  await store.put(word);
  await tx.done;
}

export async function deleteWord(wordId: string): Promise<void> {
  const db = await getDb();
  await db.delete('words', wordId);
}

export async function appendWordFollowUp(
  wordId: string,
  senseId: string,
  messages: FollowUpMessage[],
): Promise<WordEntry> {
  const db = await getDb();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const word = await store.get(wordId);
  if (!word) {
    await tx.done;
    throw new Error(`WordEntry not found: ${wordId}`);
  }
  const sense = word.senses.find((s) => s.senseId === senseId);
  if (!sense) {
    await tx.done;
    throw new Error(`WordSense not found: ${senseId}`);
  }
  sense.followUpHistory = mergeFollowUpHistory(sense.followUpHistory, messages);
  sense.updatedAt = Date.now();
  word.updatedAt = sense.updatedAt;
  await store.put(word);
  await tx.done;
  return word;
}

export async function recordWordEncounter(
  wordId: string,
  senseId: string,
  solved: boolean,
  now: number = Date.now(),
): Promise<WordSense> {
  const db = await getDb();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const word = await store.get(wordId);
  if (!word) {
    await tx.done;
    throw new Error(`WordEntry not found: ${wordId}`);
  }
  const sense = word.senses.find((s) => s.senseId === senseId);
  if (!sense) {
    await tx.done;
    throw new Error(`WordSense not found: ${senseId}`);
  }

  sense.encounterCount += 1;
  sense.lastEncounteredAt = now;

  if (solved) {
    const next = advanceMastery(sense.masteryLevel, now);
    sense.masteryLevel = next.masteryLevel;
    sense.nextEligibleAt = next.nextEligibleAt;
  } else {
    // Calm & non-punitive: never downgrade mastery, just give gentle breathing room
    sense.nextEligibleAt = now + GENTLE_MISS_COOLDOWN_MS;
  }

  sense.updatedAt = now;
  word.updatedAt = now;
  await store.put(word);
  await tx.done;
  return sense;
}

export async function setWordMuted(wordId: string, muted: boolean): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const word = await store.get(wordId);
  if (!word) {
    await tx.done;
    return;
  }
  word.muted = muted;
  word.updatedAt = Date.now();
  await store.put(word);
  await tx.done;
}

export async function setSenseState(
  wordId: string,
  senseId: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('words', 'readwrite');
  const store = tx.objectStore('words');
  const word = await store.get(wordId);
  if (!word) {
    await tx.done;
    return;
  }
  const sense = word.senses.find((s) => s.senseId === senseId);
  if (!sense) {
    await tx.done;
    return;
  }

  if (patch.muted !== undefined) sense.muted = patch.muted;
  if (patch.masteryLevel !== undefined) {
    sense.masteryLevel = Math.max(0, Math.min(MASTERY_MAX, patch.masteryLevel));
    sense.nextEligibleAt = sense.masteryLevel >= MASTERY_MAX ? null : Date.now();
  }
  if (patch.userNote !== undefined) sense.userNote = patch.userNote;
  sense.updatedAt = Date.now();
  word.updatedAt = sense.updatedAt;
  await store.put(word);
  await tx.done;
}
