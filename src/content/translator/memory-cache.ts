import { sendBgMessage } from '../../shared/messaging';
import type {
  GlossaryDomain,
  GlossarySnapshot,
  InferredTermSnapshot,
  UserGlossaryEntry,
} from '../../shared/types/context';
import type { TranslationStyle } from '../../shared/types/settings';
import {
  extractTermPairs,
  matchGlossaryTermInText,
  resolveEffectiveGlossaryForText,
  type TermPair,
} from '../../shared/utils/glossary';
import { normalizePageUrl } from '../../shared/utils/url';
import { MAX_INFERRED_TERMS_SNAPSHOT } from '../../shared/validation/limits';
import {
  MAX_PAGE_GLOSSARY_TERMS,
  type CachedTranslationEntry,
} from './types';

export const MAX_MEMORY_CACHE_ENTRIES = 600;

export interface InferredRevisionAdvanceEvent {
  pageUrl: string;
  navigationGeneration: number;
  inferredRevision: number;
}

export type InferredRevisionAdvanceHandler = (
  event: InferredRevisionAdvanceEvent,
) => void | Promise<void>;

export interface TranslationMemoryCacheOptions {
  maxEntries?: number;
  onInferredRevisionAdvance?: InferredRevisionAdvanceHandler;
}

export interface MemoryCacheGlossaryOptions {
  glossarySig?: string;
  glossaryRevision?: number;
  inferredRevision?: number;
}

export interface MemoryCacheSetEntry extends CachedTranslationEntry {
  capturedGlossaryRevision?: number;
  capturedInferredRevision?: number;
}

/**
 * Builds the composite in-memory cache key scoped by exact modern formatted text,
 * optional legacy identity, and optional non-empty effective glossary signature.
 */
export function makeMemoryCacheKey(
  formattedText: string,
  legacyIdentity: string | undefined,
  glossarySig?: string,
): string {
  const base = `K:${formattedText.length}:${formattedText}:${legacyIdentity ?? ''}`;
  const trimmedSig = glossarySig?.trim() ?? '';
  return trimmedSig ? `${base}:G:${trimmedSig}` : base;
}

function collectChangedGlossaryTerms(
  prevEntries: readonly UserGlossaryEntry[],
  nextEntries: readonly UserGlossaryEntry[],
): string[] {
  const prevById = new Map<string, UserGlossaryEntry>();
  for (const entry of prevEntries) {
    prevById.set(entry.id, entry);
  }
  const nextById = new Map<string, UserGlossaryEntry>();
  for (const entry of nextEntries) {
    nextById.set(entry.id, entry);
  }

  const changed = new Set<string>();
  for (const next of nextEntries) {
    const prev = prevById.get(next.id);
    if (
      !prev ||
      prev.sourceTerm !== next.sourceTerm ||
      prev.targetTranslation !== next.targetTranslation ||
      prev.scope !== next.scope ||
      prev.scopeKey !== next.scopeKey ||
      prev.confirmed !== next.confirmed
    ) {
      if (next.sourceTerm.trim()) changed.add(next.sourceTerm.trim());
      if (prev?.sourceTerm.trim()) changed.add(prev.sourceTerm.trim());
    }
  }
  for (const prev of prevEntries) {
    if (!nextById.has(prev.id) && prev.sourceTerm.trim()) {
      changed.add(prev.sourceTerm.trim());
    }
  }
  return Array.from(changed);
}

/**
 * Stores per-tab in-memory translations, authoritative glossary snapshot, and discovered page
 * terminology with epoch & glossary revision fencing so stale responses cannot pollute cache.
 */
export class TranslationMemoryCache {
  private readonly cache = new Map<string, CachedTranslationEntry>();
  private readonly pageGlossary = new Map<string, TermPair>();
  private readonly maxEntries: number;
  private cacheGeneration = 0;
  private glossaryRevision = 0;
  private inferredRevision = 0;
  private userGlossaryEntries: UserGlossaryEntry[] = [];
  private boundPageUrl = '';
  private boundNavigationGeneration = 0;
  private onInferredRevisionAdvance?: InferredRevisionAdvanceHandler;
  private lastInferredSyncPromise: Promise<void> | null = null;

  constructor(maxEntriesOrOptions: number | TranslationMemoryCacheOptions = MAX_MEMORY_CACHE_ENTRIES) {
    if (typeof maxEntriesOrOptions === 'number') {
      this.maxEntries = Math.max(1, Math.floor(maxEntriesOrOptions));
    } else {
      const requestedMax = maxEntriesOrOptions.maxEntries ?? MAX_MEMORY_CACHE_ENTRIES;
      this.maxEntries = Math.max(1, Math.floor(requestedMax));
      this.onInferredRevisionAdvance = maxEntriesOrOptions.onInferredRevisionAdvance;
    }
  }

  setDocumentContext(pageUrl: string, navigationGeneration: number): void {
    this.boundPageUrl = pageUrl ? normalizePageUrl(pageUrl) : '';
    this.boundNavigationGeneration =
      Number.isInteger(navigationGeneration) && navigationGeneration >= 0
        ? navigationGeneration
        : 0;
  }

  setOnInferredRevisionAdvance(handler?: InferredRevisionAdvanceHandler): void {
    this.onInferredRevisionAdvance = handler;
  }

  async waitForInferredSync(): Promise<void> {
    if (this.lastInferredSyncPromise) {
      await this.lastInferredSyncPromise;
    }
  }

  getGeneration(): number {
    return this.cacheGeneration;
  }

  getGlossaryRevision(): number {
    return this.glossaryRevision;
  }

  getInferredRevision(): number {
    return this.inferredRevision;
  }

  getInferredTermSnapshot(navigationGeneration: number): InferredTermSnapshot {
    return {
      navigationGeneration,
      inferredRevision: this.inferredRevision,
      terms: Array.from(this.pageGlossary.values()).slice(0, MAX_INFERRED_TERMS_SNAPSHOT),
    };
  }

  resolveGlossarySig(
    text: string,
    pageUrl: string,
    style: TranslationStyle,
    domain?: GlossaryDomain,
  ): string {
    const inferredTerms = Array.from(this.pageGlossary.values());
    if (
      this.userGlossaryEntries.length === 0 &&
      inferredTerms.length === 0 &&
      style !== 'professional'
    ) {
      return '';
    }
    return resolveEffectiveGlossaryForText({
      text,
      userEntries: this.userGlossaryEntries,
      inferredTerms,
      pageUrl,
      domain,
      includeBuiltinDomain: style === 'professional',
    }).glossarySig;
  }

  private evictMatchingEntries(terms: readonly string[]): void {
    const cleaned = terms.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    for (const [key, entry] of Array.from(this.cache.entries())) {
      const source = entry.sourceText ?? '';
      if (source && cleaned.some((term) => matchGlossaryTermInText(term, source))) {
        this.cache.delete(key);
      }
    }
  }

  applyGlossarySnapshot(snapshot: GlossarySnapshot): void {
    if (snapshot.glossaryRevision < this.glossaryRevision) {
      return;
    }
    if (snapshot.glossaryRevision > this.glossaryRevision) {
      const changedTerms = collectChangedGlossaryTerms(this.userGlossaryEntries, snapshot.entries);
      this.evictMatchingEntries(changedTerms);
      this.glossaryRevision = snapshot.glossaryRevision;
    }
    this.userGlossaryEntries = [...snapshot.entries];
  }

  handleGlossaryUpdated(glossaryRevision: number, affectedTerms: string[]): void {
    if (glossaryRevision <= this.glossaryRevision) {
      return;
    }
    this.glossaryRevision = glossaryRevision;
    this.evictMatchingEntries(affectedTerms);
  }

  get(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
    glossaryOptions?: MemoryCacheGlossaryOptions,
  ): CachedTranslationEntry | undefined {
    const expectedGlossarySig = glossaryOptions?.glossarySig?.trim() ?? '';
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
      expectedGlossarySig,
    );
    const entry = this.cache.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (
      entry.glossaryRevision !== this.glossaryRevision ||
      entry.inferredRevision !== this.inferredRevision ||
      (entry.glossarySig ?? '') !== expectedGlossarySig
    ) {
      this.cache.delete(key);
      return undefined;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  /**
   * Stores a translation entry when `expectedGeneration`, `glossaryRevision`, and
   * `inferredRevision` match the active tab document epoch and revisions.
   */
  set(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
    entry: MemoryCacheSetEntry,
    expectedGeneration?: number,
    glossaryOptions?: MemoryCacheGlossaryOptions,
  ): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.cacheGeneration) {
      return false;
    }
    const capturedGlossaryRev =
      entry.capturedGlossaryRevision ??
      glossaryOptions?.glossaryRevision ??
      entry.glossaryRevision;
    if (capturedGlossaryRev !== undefined && capturedGlossaryRev !== this.glossaryRevision) {
      return false;
    }
    const capturedInferredRev =
      entry.capturedInferredRevision ??
      glossaryOptions?.inferredRevision ??
      entry.inferredRevision;
    if (capturedInferredRev !== undefined && capturedInferredRev !== this.inferredRevision) {
      return false;
    }

    const effectiveSourceText = entry.sourceText ?? formattedText;
    const effectiveGlossarySig = (glossaryOptions?.glossarySig ?? entry.glossarySig)?.trim() ?? '';
    const {
      capturedGlossaryRevision: _ignoredCapturedGlossaryRev,
      capturedInferredRevision: _ignoredCapturedInferredRev,
      ...restEntry
    } = entry;
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
      effectiveGlossarySig,
    );
    this.cache.delete(key);
    this.cache.set(key, {
      ...restEntry,
      sourceText: effectiveSourceText,
      glossaryRevision: capturedGlossaryRev ?? this.glossaryRevision,
      inferredRevision: capturedInferredRev ?? this.inferredRevision,
      ...(effectiveGlossarySig ? { glossarySig: effectiveGlossarySig } : {}),
    });
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    return true;
  }

  delete(
    formattedText: string,
    legacyIdentity: string | undefined,
    translationStyle: TranslationStyle,
    glossaryOptions?: MemoryCacheGlossaryOptions,
  ): boolean {
    const key = makeMemoryCacheKey(
      formattedText,
      translationStyle === 'standard' ? legacyIdentity : undefined,
      glossaryOptions?.glossarySig,
    );
    return this.cache.delete(key);
  }

  clear(): number {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.pageGlossary.clear();
    this.inferredRevision = 0;
    this.boundNavigationGeneration = 0;
    return this.cacheGeneration;
  }

  getGlossary(): ReadonlyMap<string, TermPair> {
    return this.pageGlossary;
  }

  recordGlossaryTerms(zhText: string): void {
    if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) return;
    let added = false;
    for (const pair of extractTermPairs(zhText)) {
      const key = pair.en.toLowerCase();
      if (!this.pageGlossary.has(key)) {
        this.pageGlossary.set(key, pair);
        added = true;
        if (this.pageGlossary.size >= MAX_PAGE_GLOSSARY_TERMS) break;
      }
    }
    if (!added) return;

    this.inferredRevision += 1;
    const rawPageUrl =
      this.boundPageUrl || (typeof window !== 'undefined' ? window.location?.href ?? '' : '');
    const normalizedPageUrl = rawPageUrl ? normalizePageUrl(rawPageUrl) : '';
    const event: InferredRevisionAdvanceEvent = {
      pageUrl: normalizedPageUrl,
      navigationGeneration: this.boundNavigationGeneration,
      inferredRevision: this.inferredRevision,
    };

    if (this.onInferredRevisionAdvance) {
      try {
        void Promise.resolve(this.onInferredRevisionAdvance(event)).catch(() => {});
      } catch {
        // Best-effort hook notification
      }
    }

    if (
      normalizedPageUrl &&
      /^https?:\/\//i.test(normalizedPageUrl) &&
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.sendMessage === 'function'
    ) {
      this.lastInferredSyncPromise = sendBgMessage({
        type: 'SYNC_INFERRED_REVISION',
        pageUrl: event.pageUrl,
        navigationGeneration: event.navigationGeneration,
        inferredRevision: event.inferredRevision,
      }).then(
        () => undefined,
        () => undefined,
      );
    }
  }
}
