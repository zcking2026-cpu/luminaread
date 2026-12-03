import type { FollowUpMessage, SentenceEntry } from '../shared/types/models';
import type { UpsertSentenceInput } from '../shared/types/messages';
import { advanceMastery, GENTLE_MISS_COOLDOWN_MS, MASTERY_MAX } from '../shared/utils/mastery';
import { getDb } from './db';

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function listSentences(): Promise<SentenceEntry[]> {
  const db = await getDb();
  const all = await db.getAll('sentences');
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSentenceById(id: string): Promise<SentenceEntry | undefined> {
  const db = await getDb();
  return db.get('sentences', id);
}

export async function getDueSentences(now: number = Date.now()): Promise<SentenceEntry[]> {
  const all = await listSentences();
  return all
    .filter((s) => !s.muted && s.masteryLevel < MASTERY_MAX && (s.nextEligibleAt == null || s.nextEligibleAt <= now))
    .sort((a, b) => {
      const aDue = a.nextEligibleAt ?? 0;
      const bDue = b.nextEligibleAt ?? 0;
      if (aDue !== bDue) return aDue - bDue;
      return a.masteryLevel - b.masteryLevel;
    });
}

function mergeFollowUpHistory(
  existing: SentenceEntry['followUpHistory'],
  incoming?: SentenceEntry['followUpHistory'],
): SentenceEntry['followUpHistory'] {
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

export async function upsertSentence(
  input: UpsertSentenceInput,
  now: number = Date.now(),
): Promise<{ entry: SentenceEntry; deduplicated: boolean }> {
  const db = await getDb();
  const trimmed = input.sentence.trim();
  const tx = db.transaction('sentences', 'readwrite');
  const store = tx.objectStore('sentences');
  const all = await store.getAll();
  const existing = all.find(
    (s) => s.sourceUrl === input.sourceUrl && s.sentence.trim() === trimmed,
  );

  if (existing) {
    const updated: SentenceEntry = {
      ...existing,
      translation: input.translation || existing.translation,
      surroundingParagraph: input.surroundingParagraph || existing.surroundingParagraph,
      sourceTitle: input.sourceTitle || existing.sourceTitle,
      dissection: input.dissection.coreTrunk ? input.dissection : existing.dissection,
      extensions:
        input.extensions.patterns.length > 0 || input.extensions.examples.length > 0
          ? input.extensions
          : existing.extensions,
      followUpHistory: mergeFollowUpHistory(existing.followUpHistory, input.followUpHistory),
      updatedAt: now,
    };
    await store.put(updated);
    await tx.done;
    return { entry: updated, deduplicated: true };
  }

  const entry: SentenceEntry = {
    id: makeId('sent'),
    sentence: trimmed,
    translation: input.translation,
    surroundingParagraph: input.surroundingParagraph,
    sourceUrl: input.sourceUrl,
    sourceTitle: input.sourceTitle,
    dissection: input.dissection,
    extensions: input.extensions,
    followUpHistory: input.followUpHistory ?? [],
    masteryLevel: 0,
    reviewCount: 0,
    nextEligibleAt: now,
    muted: false,
    createdAt: now,
    updatedAt: now,
  };
  await store.put(entry);
  await tx.done;
  return { entry, deduplicated: false };
}

export async function deleteSentence(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('sentences', id);
}

export async function appendSentenceFollowUp(
  id: string,
  messages: FollowUpMessage[],
): Promise<SentenceEntry> {
  const db = await getDb();
  const tx = db.transaction('sentences', 'readwrite');
  const store = tx.objectStore('sentences');
  const entry = await store.get(id);
  if (!entry) {
    await tx.done;
    throw new Error(`SentenceEntry not found: ${id}`);
  }
  entry.followUpHistory = mergeFollowUpHistory(entry.followUpHistory, messages);
  entry.updatedAt = Date.now();
  await store.put(entry);
  await tx.done;
  return entry;
}

export async function recordSentenceReview(
  id: string,
  solved: boolean,
  now: number = Date.now(),
): Promise<SentenceEntry> {
  const db = await getDb();
  const tx = db.transaction('sentences', 'readwrite');
  const store = tx.objectStore('sentences');
  const entry = await store.get(id);
  if (!entry) {
    await tx.done;
    throw new Error(`SentenceEntry not found: ${id}`);
  }
  entry.reviewCount += 1;
  entry.lastReviewedAt = now;

  if (solved) {
    const next = advanceMastery(entry.masteryLevel, now);
    entry.masteryLevel = next.masteryLevel;
    entry.nextEligibleAt = next.nextEligibleAt;
  } else {
    entry.nextEligibleAt = now + GENTLE_MISS_COOLDOWN_MS;
  }

  entry.updatedAt = now;
  await store.put(entry);
  await tx.done;
  return entry;
}

export async function setSentenceState(
  id: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('sentences', 'readwrite');
  const store = tx.objectStore('sentences');
  const entry = await store.get(id);
  if (!entry) {
    await tx.done;
    return;
  }
  if (patch.muted !== undefined) entry.muted = patch.muted;
  if (patch.masteryLevel !== undefined) {
    entry.masteryLevel = Math.max(0, Math.min(MASTERY_MAX, patch.masteryLevel));
    entry.nextEligibleAt = entry.masteryLevel >= MASTERY_MAX ? null : Date.now();
  }
  if (patch.userNote !== undefined) entry.userNote = patch.userNote;
  entry.updatedAt = Date.now();
  await store.put(entry);
  await tx.done;
}
