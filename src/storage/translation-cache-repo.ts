import { getDb } from './db';

export const MAX_CACHE_ENTRIES = 2000;

export function normalizeSourceText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function djb2_32(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = (Math.imul(hash, 33) ^ input.charCodeAt(i)) >>> 0;
  }
  return hash >>> 0;
}

export function makeCacheKey(model: string, sourceText: string): string {
  const normModel = model.trim();
  const normText = normalizeSourceText(sourceText);
  const h1 = fnv1a32(`${normModel}\0${normText}`).toString(16).padStart(8, '0');
  const h2 = djb2_32(`${normText}\0${normModel}`).toString(16).padStart(8, '0');
  return `${normModel}:${normText.length}:${h1}${h2}`;
}

export async function getCachedTranslations(
  model: string,
  texts: string[],
  now: number = Date.now(),
): Promise<Record<number, string>> {
  if (texts.length === 0) return {};

  const normModel = model.trim();
  const db = await getDb();
  const tx = db.transaction('translationCache', 'readwrite');
  const store = tx.objectStore('translationCache');
  const result: Record<number, string> = {};

  for (let i = 0; i < texts.length; i++) {
    const normalized = normalizeSourceText(texts[i] ?? '');
    if (!normalized) continue;
    const key = makeCacheKey(normModel, normalized);
    const entry = await store.get(key);
    if (entry && entry.model === normModel && entry.sourceText === normalized) {
      result[i] = entry.translation;
      await store.put({ ...entry, lastUsedAt: now });
    }
  }

  await tx.done;
  return result;
}

export async function putCachedTranslations(
  model: string,
  entries: Array<{ sourceText: string; translation: string }>,
  maxEntries: number = MAX_CACHE_ENTRIES,
  now: number = Date.now(),
): Promise<void> {
  const normModel = model.trim();
  const normalizedEntries = entries
    .map((e) => ({
      sourceText: normalizeSourceText(e.sourceText),
      translation: e.translation.trim(),
    }))
    .filter((e) => e.sourceText.length > 0 && e.translation.length > 0);

  if (normalizedEntries.length === 0) return;

  const db = await getDb();
  const tx = db.transaction('translationCache', 'readwrite');
  const store = tx.objectStore('translationCache');

  for (const item of normalizedEntries) {
    const key = makeCacheKey(normModel, item.sourceText);
    const existing = await store.get(key);
    await store.put({
      key,
      model: normModel,
      sourceText: item.sourceText,
      translation: item.translation,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
    });
  }

  const total = await store.count();
  if (total > maxEntries) {
    let toDelete = total - Math.max(0, maxEntries);
    let cursor = await store.index('by-lastUsedAt').openCursor();
    while (cursor && toDelete > 0) {
      await cursor.delete();
      toDelete--;
      cursor = await cursor.continue();
    }
  }

  await tx.done;
}
