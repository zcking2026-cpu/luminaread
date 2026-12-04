import type { TranslationStyle } from '../../shared/types/settings';
import { extractTermPairs, type TermPair } from '../../shared/utils/glossary';
import {
  MAX_PAGE_GLOSSARY_TERMS,
  type CachedTranslationEntry,
} from './types';

/**
 * Builds the composite in-memory cache key scoped by exact modern formatted text
 * and optional legacy identity so legacy and modern entries never shadow each other.
 */
export function makeMemoryCacheKey(
  formattedText: string,
  legacyIdentity: string | undefined,
): string {
  return `K:${formattedText.length}:${formattedText}:${legacyIdentity ?? ''}`;
}

/**
 * Stores per-tab in-memory translations and discovered page terminology with epoch fencing
 * so delayed responses from invalidated sessions cannot refill a cleared cache.
 */
export class TranslationMemoryCache {
  private readonly cache = new Map<string, CachedTranslationEntry>();
  private readonly pageGlossary = new Map<string, TermPair>();
  private cacheGeneration = 0;

  getGeneration(): number {
    return this.cacheGeneration;
  }

  get(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
  ): CachedTranslationEntry | undefined {
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
    );
    return this.cache.get(key);
  }

  /**
   * Stores a translation entry when `expectedGeneration` (if provided) still matches the active epoch.
   */
  set(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
    entry: CachedTranslationEntry,
    expectedGeneration?: number,
  ): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.cacheGeneration) {
      return false;
    }
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
    );
    this.cache.set(key, entry);
    return true;
  }

  delete(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
  ): boolean {
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
    );
    return this.cache.delete(key);
  }

  clear(): number {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pageGlossary.clear();
    return this.cacheGeneration;
  }

  getGlossary(): ReadonlyMap<string, TermPair> {
    return this.pageGlossary;
  }

  recordGlossaryTerms(zhText: string): void {
    if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) return;
    for (const pair of extractTermPairs(zhText)) {
      const key = pair.en.toLowerCase();
      if (!this.pageGlossary.has(key)) {
        this.pageGlossary.set(key, pair);
        if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) break;
      }
    }
  }
}
