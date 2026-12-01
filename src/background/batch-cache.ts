import type { ProviderConfig } from '../shared/types/settings';
import { makeProviderFingerprint } from '../shared/utils/url';
import { getDb } from '../storage/db';
import { loadSettings } from '../storage/settings-store';
import {
  type CacheEpochSnapshot,
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
} from '../storage/page-state-repo';
import {
  MAX_CACHE_ENTRIES,
  makeCacheKey,
  normalizeSourceText,
} from '../storage/translation-cache-repo';
import { computeSavedEstimatedTokens } from './usage-accounting';

export interface PreparedBatchTranslation {
  epochSnap: CacheEpochSnapshot | null;
  cachedMap: Record<number, string>;
  hitKeys: string[];
  hitCount: number;
  savedEstimatedTokens: number;
  finalTranslations: string[];
  missingIndices: number[];
  missingTexts: string[];
}

/**
 * Fallback writer for un-attributed batch translations (empty pageUrl) that still
 * scopes translationCache entries by providerFingerprint, guards against globalClearVersion,
 * and enforces LRU eviction in one atomic transaction.
 */
export async function putProviderScopedCacheEntries(
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
  entries: Array<{ sourceText: string; translation: string }>,
  startGlobalClearVersion: number,
  now: number = Date.now(),
): Promise<boolean> {
  const activeFp = makeProviderFingerprint(provider);
  const modelName = provider.model.trim();
  const normalizedEntries = entries
    .map((e) => ({
      sourceText: normalizeSourceText(e.sourceText),
      translation: e.translation.trim(),
    }))
    .filter((e) => e.sourceText.length > 0 && e.translation.length > 0);

  if (normalizedEntries.length === 0) return false;

  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'translationCache'], 'readwrite');
  const metaStore = tx.objectStore('cacheMeta');
  const store = tx.objectStore('translationCache');

  const meta = await metaStore.get('singleton');
  const currentGlobalClearVersion = meta?.globalClearVersion ?? 0;
  if (currentGlobalClearVersion !== startGlobalClearVersion) {
    await tx.done;
    return false;
  }

  for (const item of normalizedEntries) {
    const key = makeCacheKey(activeFp, item.sourceText);
    const existing = await store.get(key);
    await store.put({
      key,
      model: modelName,
      providerFingerprint: activeFp,
      sourceText: item.sourceText,
      translation: item.translation,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
    });
  }

  const total = await store.count();
  if (total > MAX_CACHE_ENTRIES) {
    let toDelete = total - MAX_CACHE_ENTRIES;
    let cursor = await store.index('by-lastUsedAt').openCursor();
    while (cursor && toDelete > 0) {
      await cursor.delete();
      toDelete--;
      cursor = await cursor.continue();
    }
  }

  await tx.done;
  return true;
}

/**
 * Snapshots cache epoch metadata (including globalClearVersion for unattributed batches)
 * and resolves page-scoped cached hits before LLM translation.
 */
export async function prepareBatchTranslation(params: {
  texts: string[];
  pageUrl: string;
  provider: ProviderConfig;
  bypassCache: boolean;
  signal?: AbortSignal;
}): Promise<PreparedBatchTranslation | null> {
  const epochSnap = await getCacheEpochSnapshot(params.pageUrl).catch(() => null);
  if (params.signal?.aborted) return null;

  let cachedMap: Record<number, string> = {};
  let hitKeys: string[] = [];
  let hitCount = 0;

  if (!params.bypassCache) {
    const lookup = await getPageScopedCachedTranslations({
      pageUrl: params.pageUrl,
      provider: params.provider,
      texts: params.texts,
      restrictToPageKeys: false,
    }).catch(() => ({
      translations: {} as Record<number, string>,
      hitKeys: [] as string[],
      hitCount: 0,
      matchesActiveProvider: true,
    }));
    if (params.signal?.aborted) return null;
    cachedMap = lookup.translations;
    hitKeys = lookup.hitKeys;
    hitCount = lookup.hitCount;
  }

  const savedEstimatedTokens = computeSavedEstimatedTokens(params.texts, cachedMap);
  const finalTranslations: string[] = new Array(params.texts.length).fill('');
  const missingIndices: number[] = [];
  const missingTexts: string[] = [];

  for (let i = 0; i < params.texts.length; i++) {
    const cached = cachedMap[i];
    if (cached) {
      finalTranslations[i] = cached;
    } else {
      missingIndices.push(i);
      missingTexts.push(params.texts[i]);
    }
  }

  return {
    epochSnap,
    cachedMap,
    hitKeys,
    hitCount,
    savedEstimatedTokens,
    finalTranslations,
    missingIndices,
    missingTexts,
  };
}

/**
 * Atomically commits mixed-hit keys and newly translated entries when epochSnap exists.
 * Refuses unguarded cache writes whenever epochSnap is missing (snapshot failed).
 * Guards both page-scoped and unattributed writes against globalClearVersion.
 */
export async function commitBatchCache(params: {
  pageUrl: string;
  pageTitle: string;
  provider: ProviderConfig;
  hitKeys: string[];
  newEntries: Array<{ sourceText: string; translation: string }>;
  bypassCache: boolean;
  epochSnap: CacheEpochSnapshot | null;
}): Promise<void> {
  if (!params.epochSnap) {
    return;
  }

  // Verify the provider selected for this batch is still the active translation provider
  // so a stale pre-switch request can never migrate a page row back to an old provider.
  // Fail closed if settings cannot be read.
  const latestSettings = await loadSettings().catch(() => null);
  if (!latestSettings) {
    return;
  }
  const latestEffective =
    latestSettings.fastTranslationProvider ?? latestSettings.primaryProvider;
  if (makeProviderFingerprint(latestEffective) !== makeProviderFingerprint(params.provider)) {
    return;
  }

  if (params.pageUrl) {
    await commitBatchTranslationsAtomic({
      pageUrl: params.pageUrl,
      pageTitle: params.pageTitle,
      provider: params.provider,
      hitKeys: params.hitKeys,
      newEntries: params.newEntries,
      bypassCache: params.bypassCache,
      startGlobalClearVersion: params.epochSnap.startGlobalClearVersion,
      startNextEpoch: params.epochSnap.startNextEpoch,
      startPageEpoch: params.epochSnap.startPageEpoch,
      startProviderFingerprint: params.epochSnap.existingProviderFingerprint,
    }).catch(() => {});
    return;
  }

  if (params.newEntries.length > 0) {
    await putProviderScopedCacheEntries(
      params.provider,
      params.newEntries,
      params.epochSnap.startGlobalClearVersion,
    ).catch(() => {});
  }
}
