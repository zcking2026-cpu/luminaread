import type { TranslationStyle } from '../shared/types/settings';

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
