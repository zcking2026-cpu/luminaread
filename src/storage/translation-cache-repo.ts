import type { TranslationStyle } from '../shared/types/settings';
import { getDb } from './db';

export const MAX_CACHE_ENTRIES = 2000;

export function normalizeSourceText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeLegacySourceText(text: string): string {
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

function hashCacheKey(normModel: string, normText: string): string {
  const h1 = fnv1a32(`${normModel}\0${normText}`).toString(16).padStart(8, '0');
  const h2 = djb2_32(`${normText}\0${normModel}`).toString(16).padStart(8, '0');
  return `${normModel}:${normText.length}:${h1}${h2}`;
}

export function makeCacheKey(model: string, sourceText: string): string {
  return hashCacheKey(model.trim(), normalizeSourceText(sourceText));
}

export function makeLegacyCacheKey(model: string, sourceText: string): string {
  return hashCacheKey(model.trim(), normalizeLegacySourceText(sourceText));
}

/**
 * Collision-safe cache key for post-feature ('v1-hl') single-line entries whose modern
 * normalized sourceText diverges from their pre-feature legacy identity (e.g. stripped
 * leading/trailing newlines inside inline formatting), avoiding aliasing surviving DB v3 rows.
 */
export function makeModernCacheKey(profileFp: string, sourceText: string): string {
  return makeCacheKey(`v1-hl|${profileFp.trim()}`, sourceText);
}

export function resolveLegacyIdentity(
  rawSourceText: string,
  legacyText: string | undefined,
  normSourceText: string,
  style: TranslationStyle,
): { legacyNorm: string; hasDistinctLegacyIdentity: boolean } {
  if (style !== 'standard') {
    return { legacyNorm: '', hasDistinctLegacyIdentity: false };
  }
  const legacyNorm =
    typeof legacyText === 'string' && legacyText.length > 0
      ? normalizeLegacySourceText(legacyText)
      : normalizeLegacySourceText(rawSourceText);
  return {
    legacyNorm,
    hasDistinctLegacyIdentity: Boolean(legacyNorm && legacyNorm !== normSourceText),
  };
}

export function resolveWriteCacheKey(params: {
  profileFp: string;
  normSourceText: string;
  rawSourceText: string;
  legacyText?: string;
  style: TranslationStyle;
}): string {
  const stdKey = makeCacheKey(params.profileFp, params.normSourceText);
  if (params.style !== 'standard' || params.normSourceText.includes('\n')) {
    return stdKey;
  }
  const { hasDistinctLegacyIdentity } = resolveLegacyIdentity(
    params.rawSourceText,
    params.legacyText,
    params.normSourceText,
    params.style,
  );
  return hasDistinctLegacyIdentity
    ? makeModernCacheKey(params.profileFp, params.normSourceText)
    : stdKey;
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
    const rawText = texts[i] ?? '';
    const normalized = normalizeSourceText(rawText);
    if (!normalized) continue;
    const key = makeCacheKey(normModel, normalized);
    const entry = await store.get(key);
    if (entry && entry.model === normModel && entry.sourceText === normalized) {
      result[i] = entry.translation;
      await store.put({ ...entry, lastUsedAt: now });
      continue;
    }

    // Legacy DB v3 compatibility: pre-feature entries collapsed newlines to spaces
    // and omitted markupFormat (new entries carry 'v1-hl').
    const legacyNorm = normalizeLegacySourceText(rawText);
    if (legacyNorm && legacyNorm !== normalized) {
      const legacyKey = makeLegacyCacheKey(normModel, legacyNorm);
      const legacyEntry = await store.get(legacyKey);
      if (
        legacyEntry &&
        legacyEntry.model === normModel &&
        legacyEntry.sourceText === legacyNorm &&
        legacyEntry.markupFormat === undefined
      ) {
        result[i] = legacyEntry.translation;
        await store.put({ ...legacyEntry, lastUsedAt: now });
      }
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
      markupFormat: 'v1-hl',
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
