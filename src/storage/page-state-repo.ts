import type { IDBPObjectStore } from 'idb';
import type { PageTranslationMode } from '../shared/types/messages';
import type { ProviderConfig } from '../shared/types/settings';
import { makeProviderFingerprint, normalizePageUrl } from '../shared/utils/url';
import {
  getDb,
  type CacheMetaRecord,
  type LuminaSchema,
  type PageTranslationState,
} from './db';
import {
  MAX_CACHE_ENTRIES,
  makeCacheKey,
  normalizeSourceText,
} from './translation-cache-repo';

export const MAX_PAGE_STATES = 500;

const CACHE_META_KEY = 'singleton';

export interface PageTranslationStateSnapshot extends PageTranslationState {
  hasLiveCache: boolean;
  liveCacheCount: number;
  matchesActiveProvider: boolean;
}

export interface CacheEpochSnapshot {
  pageUrl: string;
  startGlobalClearVersion: number;
  startNextEpoch: number;
  startPageEpoch: number | null;
  existingProviderFingerprint: string | null;
}

type ProviderKeyInfo = Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>;

function defaultCacheMeta(): CacheMetaRecord {
  return {
    id: CACHE_META_KEY,
    nextEpoch: 0,
    globalClearVersion: 0,
  };
}

async function enforcePageStatesCap(
  pageStore: IDBPObjectStore<
    LuminaSchema,
    Array<'cacheMeta' | 'pageTranslationStates'> | Array<'cacheMeta' | 'pageTranslationStates' | 'translationCache'>,
    'pageTranslationStates',
    'readwrite'
  >,
  maxPageStates: number,
  protectedPageUrl?: string,
): Promise<void> {
  const cap = Math.max(0, maxPageStates);
  const total = await pageStore.count();
  if (total <= cap) return;

  let toDelete = total - cap;
  let cursor = await pageStore.index('by-updatedAt').openCursor();
  while (cursor && toDelete > 0) {
    if (cursor.value.pageUrl !== protectedPageUrl) {
      await cursor.delete();
      toDelete--;
    }
    cursor = await cursor.continue();
  }
}

async function enforceTranslationCacheCap(
  cacheStore: IDBPObjectStore<
    LuminaSchema,
    Array<'cacheMeta' | 'pageTranslationStates' | 'translationCache'>,
    'translationCache',
    'readwrite'
  >,
  maxCacheEntries: number,
): Promise<void> {
  const cap = Math.max(0, maxCacheEntries);
  const total = await cacheStore.count();
  if (total <= cap) return;

  let toDelete = total - cap;
  let cursor = await cacheStore.index('by-lastUsedAt').openCursor();
  while (cursor && toDelete > 0) {
    await cursor.delete();
    toDelete--;
    cursor = await cursor.continue();
  }
}

export async function getCacheEpochSnapshot(rawUrl: string): Promise<CacheEpochSnapshot> {
  const pageUrl = normalizePageUrl(rawUrl);
  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'pageTranslationStates'], 'readonly');
  const meta = (await tx.objectStore('cacheMeta').get(CACHE_META_KEY)) ?? defaultCacheMeta();
  const pageState = pageUrl
    ? await tx.objectStore('pageTranslationStates').get(pageUrl)
    : undefined;
  await tx.done;

  return {
    pageUrl,
    startGlobalClearVersion: meta.globalClearVersion,
    startNextEpoch: meta.nextEpoch,
    startPageEpoch: pageState ? pageState.cacheEpoch : null,
    existingProviderFingerprint: pageState ? pageState.providerFingerprint : null,
  };
}

export async function getPageTranslationState(
  rawUrl: string,
  activeProvider?: ProviderKeyInfo,
): Promise<PageTranslationStateSnapshot | null> {
  const pageUrl = normalizePageUrl(rawUrl);
  if (!pageUrl) return null;

  const db = await getDb();
  const tx = db.transaction(['pageTranslationStates', 'translationCache'], 'readonly');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const state = await pageStore.get(pageUrl);
  if (!state) {
    await tx.done;
    return null;
  }

  const matchesActiveProvider = activeProvider
    ? state.providerFingerprint === makeProviderFingerprint(activeProvider)
    : true;

  const overrides = state.pageOverrides ?? {};
  const uniqueKeys = Array.from(new Set(state.cachedKeys ?? []));
  let liveCacheCount = 0;

  for (const key of uniqueKeys) {
    if (Boolean(overrides[key])) {
      liveCacheCount += 1;
      continue;
    }
    const entry = await cacheStore.get(key);
    if (entry && entry.providerFingerprint === state.providerFingerprint) {
      liveCacheCount += 1;
    }
  }

  await tx.done;

  return {
    ...state,
    pageOverrides: overrides,
    hasLiveCache: liveCacheCount > 0,
    liveCacheCount,
    matchesActiveProvider,
  };
}

export async function savePageTranslationState(params: {
  pageUrl: string;
  pageTitle: string;
  mode: PageTranslationMode;
  provider: ProviderKeyInfo;
  now?: number;
  maxPageStates?: number;
}): Promise<PageTranslationState> {
  const normUrl = normalizePageUrl(params.pageUrl);
  const activeFp = makeProviderFingerprint(params.provider);
  const modelName = params.provider.model.trim();
  const now = params.now ?? Date.now();
  const maxPageStates = params.maxPageStates ?? MAX_PAGE_STATES;

  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'pageTranslationStates'], 'readwrite');
  const metaStore = tx.objectStore('cacheMeta');
  const pageStore = tx.objectStore('pageTranslationStates');

  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  const existing = await pageStore.get(normUrl);

  let nextState: PageTranslationState;
  if (!existing || existing.providerFingerprint !== activeFp) {
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    nextState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim() || existing?.pageTitle || '',
      mode: params.mode,
      providerFingerprint: activeFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      cachedKeys: [],
      pageOverrides: {},
      updatedAt: now,
    };
  } else {
    nextState = {
      ...existing,
      pageTitle: params.pageTitle.trim() || existing.pageTitle,
      mode: params.mode,
      model: modelName,
      pageOverrides: existing.pageOverrides ?? {},
      updatedAt: now,
    };
  }

  await pageStore.put(nextState);
  await enforcePageStatesCap(pageStore, maxPageStates, normUrl);
  await tx.done;
  return nextState;
}

export async function getPageScopedCachedTranslations(params: {
  pageUrl: string;
  provider: ProviderKeyInfo;
  texts: string[];
  restrictToPageKeys: boolean;
  now?: number;
}): Promise<{
  translations: Record<number, string>;
  hitKeys: string[];
  matchesActiveProvider: boolean;
}> {
  const normUrl = normalizePageUrl(params.pageUrl);
  const activeFp = makeProviderFingerprint(params.provider);
  const now = params.now ?? Date.now();

  const db = await getDb();
  const tx = db.transaction(['pageTranslationStates', 'translationCache'], 'readwrite');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const pageState = normUrl ? await pageStore.get(normUrl) : undefined;

  if (params.restrictToPageKeys && (!pageState || pageState.providerFingerprint !== activeFp)) {
    await tx.done;
    return {
      translations: {},
      hitKeys: [],
      matchesActiveProvider: false,
    };
  }

  const matchesActiveProvider = pageState
    ? pageState.providerFingerprint === activeFp
    : true;
  const pageOverrides =
    pageState && pageState.providerFingerprint === activeFp
      ? (pageState.pageOverrides ?? {})
      : null;
  const pageKeySet = new Set(pageState?.cachedKeys ?? []);
  const translations: Record<number, string> = {};
  const hitKeySet = new Set<string>();

  for (let i = 0; i < params.texts.length; i++) {
    const norm = normalizeSourceText(params.texts[i] ?? '');
    if (!norm) continue;
    const key = makeCacheKey(activeFp, norm);

    if (pageOverrides && pageOverrides[key]) {
      translations[i] = pageOverrides[key];
      hitKeySet.add(key);
      continue;
    }

    if (params.restrictToPageKeys && !pageKeySet.has(key)) {
      continue;
    }

    const entry = await cacheStore.get(key);
    if (entry && entry.providerFingerprint === activeFp && entry.sourceText === norm) {
      translations[i] = entry.translation;
      hitKeySet.add(key);
      await cacheStore.put({ ...entry, lastUsedAt: now });
    }
  }

  await tx.done;
  return {
    translations,
    hitKeys: Array.from(hitKeySet),
    matchesActiveProvider,
  };
}

export async function commitBatchTranslationsAtomic(params: {
  pageUrl: string;
  pageTitle: string;
  provider: ProviderKeyInfo;
  hitKeys: string[];
  newEntries: Array<{ sourceText: string; translation: string }>;
  bypassCache: boolean;
  startGlobalClearVersion: number;
  startNextEpoch: number;
  startPageEpoch: number | null;
  maxCacheEntries?: number;
  maxPageStates?: number;
  now?: number;
}): Promise<{ committed: boolean; cachedKeysCount: number }> {
  const normUrl = normalizePageUrl(params.pageUrl);
  const activeFp = makeProviderFingerprint(params.provider);
  const modelName = params.provider.model.trim();
  const now = params.now ?? Date.now();
  const maxCacheEntries = params.maxCacheEntries ?? MAX_CACHE_ENTRIES;
  const maxPageStates = params.maxPageStates ?? MAX_PAGE_STATES;

  const db = await getDb();
  const tx = db.transaction(
    ['cacheMeta', 'pageTranslationStates', 'translationCache'],
    'readwrite',
  );
  const metaStore = tx.objectStore('cacheMeta');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  let pageState = await pageStore.get(normUrl);

  // 1. Atomic version/epoch/provider guards
  if (meta.globalClearVersion !== params.startGlobalClearVersion) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (params.startPageEpoch !== null) {
    if (
      !pageState ||
      pageState.cacheEpoch !== params.startPageEpoch ||
      pageState.providerFingerprint !== activeFp
    ) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
  } else if (pageState) {
    if (
      pageState.cacheEpoch > params.startNextEpoch ||
      pageState.providerFingerprint !== activeFp
    ) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
  }

  // 2. Scan other pages only when bypassCache=true so shared keys aren't overwritten for other pages
  const referencedByOthers = new Set<string>();
  if (params.bypassCache) {
    let cursor = await pageStore.openCursor();
    while (cursor) {
      const other = cursor.value;
      if (other.pageUrl !== normUrl) {
        for (const k of other.cachedKeys ?? []) {
          referencedByOthers.add(k);
        }
        for (const k of Object.keys(other.pageOverrides ?? {})) {
          referencedByOthers.add(k);
        }
      }
      cursor = await cursor.continue();
    }
  }

  // 3. Ensure pageState exists
  if (!pageState) {
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    pageState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim(),
      mode: 'bilingual',
      providerFingerprint: activeFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      cachedKeys: [],
      pageOverrides: {},
      updatedAt: now,
    };
  } else {
    pageState = {
      ...pageState,
      pageTitle: params.pageTitle.trim() || pageState.pageTitle,
      model: modelName,
      cachedKeys: [...(pageState.cachedKeys ?? [])],
      pageOverrides: { ...(pageState.pageOverrides ?? {}) },
      updatedAt: now,
    };
  }

  // 4. Merge hitKeys & write newEntries
  const cachedKeySet = new Set<string>(pageState.cachedKeys);
  for (const hitKey of params.hitKeys) {
    if (hitKey) cachedKeySet.add(hitKey);
  }

  for (const item of params.newEntries) {
    const normText = normalizeSourceText(item.sourceText);
    const trimmedTranslation = item.translation.trim();
    if (!normText || !trimmedTranslation) continue;

    const key = makeCacheKey(activeFp, normText);
    if (params.bypassCache && referencedByOthers.has(key)) {
      pageState.pageOverrides[key] = trimmedTranslation;
      cachedKeySet.add(key);
    } else {
      const existing = await cacheStore.get(key);
      await cacheStore.put({
        key,
        model: modelName,
        providerFingerprint: activeFp,
        sourceText: normText,
        translation: trimmedTranslation,
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      });
      delete pageState.pageOverrides[key];
      cachedKeySet.add(key);
    }
  }

  pageState.cachedKeys = Array.from(cachedKeySet);
  await pageStore.put(pageState);

  await enforceTranslationCacheCap(cacheStore, maxCacheEntries);
  await enforcePageStatesCap(pageStore, maxPageStates, normUrl);

  await tx.done;
  return {
    committed: true,
    cachedKeysCount: pageState.cachedKeys.length,
  };
}

export async function clearPageTranslationCache(
  rawUrl: string,
  now: number = Date.now(),
): Promise<{ clearedCount: number; newEpoch: number }> {
  const normUrl = normalizePageUrl(rawUrl);
  const db = await getDb();
  const tx = db.transaction(
    ['cacheMeta', 'pageTranslationStates', 'translationCache'],
    'readwrite',
  );
  const metaStore = tx.objectStore('cacheMeta');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  meta.nextEpoch += 1;
  await metaStore.put(meta);

  const target = normUrl ? await pageStore.get(normUrl) : undefined;
  const keysToCheck = Array.from(new Set(target?.cachedKeys ?? []));

  if (target) {
    await pageStore.put({
      ...target,
      cacheEpoch: meta.nextEpoch,
      cachedKeys: [],
      pageOverrides: {},
      updatedAt: now,
    });
  }

  const referencedByOthers = new Set<string>();
  let cursor = await pageStore.openCursor();
  while (cursor) {
    const other = cursor.value;
    if (other.pageUrl !== normUrl) {
      for (const k of other.cachedKeys ?? []) {
        referencedByOthers.add(k);
      }
      for (const k of Object.keys(other.pageOverrides ?? {})) {
        referencedByOthers.add(k);
      }
    }
    cursor = await cursor.continue();
  }

  let clearedCount = 0;
  for (const key of keysToCheck) {
    if (referencedByOthers.has(key)) continue;
    const existing = await cacheStore.get(key);
    if (existing) {
      await cacheStore.delete(key);
      clearedCount += 1;
    }
  }

  await tx.done;
  return {
    clearedCount,
    newEpoch: meta.nextEpoch,
  };
}

export async function clearAllTranslationCache(): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(
    ['cacheMeta', 'pageTranslationStates', 'translationCache'],
    'readwrite',
  );
  const metaStore = tx.objectStore('cacheMeta');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const count = await cacheStore.count();
  await cacheStore.clear();
  await pageStore.clear();

  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  meta.globalClearVersion += 1;
  meta.nextEpoch += 1;
  await metaStore.put(meta);

  await tx.done;
  return count;
}

export async function getTranslationCacheCount(): Promise<number> {
  const db = await getDb();
  return db.count('translationCache');
}
