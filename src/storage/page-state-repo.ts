import type { IDBPObjectStore } from 'idb';
import type { PageTranslationMode } from '../shared/types/messages';
import type {
  ProviderConfig,
  PublicProviderConfig,
  PublicSettings,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../shared/types/settings';
import {
  makeProviderFingerprint,
  makeTranslationCacheProfile,
  normalizePageUrl,
} from '../shared/utils/url';
import {
  getDb,
  type CacheMetaRecord,
  type LuminaSchema,
  type PageTranslationState,
  type StyleCacheBucket,
} from './db';
import { loadPublicSettings, runSerializedProfileOp } from './settings-store';
import {
  MAX_CACHE_ENTRIES,
  makeCacheKey,
  makeLegacyCacheKey,
  normalizeSourceText,
  resolveLegacyIdentity,
  resolveWriteCacheKey,
} from './translation-cache-repo';

export const MAX_PAGE_STATES = 500;
export const MAX_CLEARED_EPOCH_RECORDS = 2000;

const CACHE_META_KEY = 'singleton';

export type ProviderKeyInfo = Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> & {
  translationStyle?: TranslationStyle;
};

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
  startStyleEpoch: number | null;
  startProfileGeneration: number;
  existingProviderFingerprint: string | null;
}

export interface ReconciledActiveProfile {
  settings: PublicSettings;
  provider: PublicProviderConfig;
  activeBaseFp: string;
  activeProfileFp: string;
  activeStyle: TranslationStyle;
  activeProfileGeneration: number;
}

export interface ClearPageCacheOptions {
  now?: number;
  maxPageStates?: number;
  maxClearedEpochRecords?: number;
  targetBaseProviderFp?: string;
  translationStyle?: TranslationStyle;
  expectedProfileGeneration?: number;
  expectedProfileFingerprint?: string;
}

function defaultCacheMeta(): CacheMetaRecord {
  return {
    id: CACHE_META_KEY,
    nextEpoch: 0,
    globalClearVersion: 0,
    clearedEpochsByUrl: {},
    evictedClearedEpochWatermark: 0,
    clearedEpochsByUrlAndStyle: {},
    evictedClearedStyleEpochWatermark: 0,
  };
}

function resolveStyle(provider?: ProviderKeyInfo): TranslationStyle {
  return provider?.translationStyle === 'concise' ? 'concise' : 'standard';
}

function makeStyleClearKey(normUrl: string, style: TranslationStyle): string {
  return `${normUrl}|${style}`;
}

function recordClearedEpoch(
  meta: CacheMetaRecord,
  pageUrl: string,
  epoch: number,
  maxClearedEpochRecords: number = MAX_CLEARED_EPOCH_RECORDS,
): void {
  const cap = Math.max(0, maxClearedEpochRecords);
  const map: Record<string, number> = { ...(meta.clearedEpochsByUrl ?? {}) };
  map[pageUrl] = Math.max(map[pageUrl] ?? 0, epoch);
  const entries = Object.entries(map);
  if (entries.length > cap) {
    entries.sort((a, b) => a[1] - b[1]);
    const excess = entries.length - cap;
    let watermark = meta.evictedClearedEpochWatermark ?? 0;
    for (let i = 0; i < excess; i++) {
      watermark = Math.max(watermark, entries[i][1]);
      delete map[entries[i][0]];
    }
    meta.evictedClearedEpochWatermark = watermark;
  }
  meta.clearedEpochsByUrl = map;
}

function recordClearedStyleEpoch(
  meta: CacheMetaRecord,
  styleKey: string,
  epoch: number,
  maxClearedEpochRecords: number = MAX_CLEARED_EPOCH_RECORDS,
): void {
  const cap = Math.max(0, maxClearedEpochRecords);
  const map: Record<string, number> = { ...(meta.clearedEpochsByUrlAndStyle ?? {}) };
  map[styleKey] = Math.max(map[styleKey] ?? 0, epoch);
  const entries = Object.entries(map);
  if (entries.length > cap) {
    entries.sort((a, b) => a[1] - b[1]);
    const excess = entries.length - cap;
    let watermark = meta.evictedClearedStyleEpochWatermark ?? 0;
    for (let i = 0; i < excess; i++) {
      watermark = Math.max(watermark, entries[i][1]);
      delete map[entries[i][0]];
    }
    meta.evictedClearedStyleEpochWatermark = watermark;
  }
  meta.clearedEpochsByUrlAndStyle = map;
}

/**
 * Shared style-bucket hydration helper used identically by BOTH getPageTranslationState
 * and getPageScopedCachedTranslations so pre-feature DB v3 rows restore losslessly.
 */
export function readStyleBucket(
  state: PageTranslationState,
  style: TranslationStyle,
): StyleCacheBucket {
  const existing = state.styleBuckets?.[style];
  if (existing) {
    return {
      cacheEpoch: existing.cacheEpoch,
      cachedKeys: [...(existing.cachedKeys ?? [])],
      pageOverrides: { ...(existing.pageOverrides ?? {}) },
      overrideMarkupFormats: existing.overrideMarkupFormats
        ? { ...existing.overrideMarkupFormats }
        : undefined,
      updatedAt: existing.updatedAt,
    };
  }
  if (style === 'standard' && state.providerFingerprint !== '') {
    return {
      cacheEpoch: state.cacheEpoch,
      cachedKeys: [...(state.cachedKeys ?? [])],
      pageOverrides: { ...(state.pageOverrides ?? {}) },
      overrideMarkupFormats: undefined,
      updatedAt: state.updatedAt,
    };
  }
  return {
    cacheEpoch: 0,
    cachedKeys: [],
    pageOverrides: {},
    overrideMarkupFormats: {},
    updatedAt: 0,
  };
}

function hydrateStyleBuckets(state: PageTranslationState): Partial<Record<TranslationStyle, StyleCacheBucket>> {
  const buckets: Partial<Record<TranslationStyle, StyleCacheBucket>> = {};
  if (state.styleBuckets?.standard) {
    buckets.standard = readStyleBucket(state, 'standard');
  } else if (
    state.providerFingerprint !== '' &&
    ((state.cachedKeys?.length ?? 0) > 0 || Object.keys(state.pageOverrides ?? {}).length > 0)
  ) {
    buckets.standard = readStyleBucket(state, 'standard');
  }
  if (state.styleBuckets?.concise) {
    buckets.concise = readStyleBucket(state, 'concise');
  }
  return buckets;
}

async function collectReferencedKeysByOtherPages(
  pageStore: IDBPObjectStore<
    LuminaSchema,
    Array<'cacheMeta' | 'pageTranslationStates' | 'translationCache'>,
    'pageTranslationStates',
    'readwrite'
  >,
  excludePageUrl: string,
): Promise<Set<string>> {
  const referenced = new Set<string>();
  let cursor = await pageStore.openCursor();
  while (cursor) {
    const other = cursor.value;
    if (other.pageUrl !== excludePageUrl) {
      for (const k of other.cachedKeys ?? []) {
        referenced.add(k);
      }
      for (const k of Object.keys(other.pageOverrides ?? {})) {
        referenced.add(k);
      }
      for (const bucket of Object.values(other.styleBuckets ?? {})) {
        if (!bucket) continue;
        for (const k of bucket.cachedKeys ?? []) {
          referenced.add(k);
        }
        for (const k of Object.keys(bucket.pageOverrides ?? {})) {
          referenced.add(k);
        }
      }
    }
    cursor = await cursor.continue();
  }
  return referenced;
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

/**
 * Re-reads committed settings from chrome.storage.local and reconciles IDB cacheMeta
 * monotonically. MUST be called while already holding `runSerializedProfileOp`.
 */
export async function reconcileActiveProfileMetaLocked(): Promise<ReconciledActiveProfile> {
  const settings = await loadPublicSettings();
  const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
  const activeStyle = settings.translationStyle;
  const activeBaseFp = makeProviderFingerprint(provider);
  const activeProfileFp = makeTranslationCacheProfile(provider, activeStyle);
  const committedGen = settings.profileGeneration;

  let activeProfileGeneration = committedGen;
  if (typeof indexedDB !== 'undefined') {
    const db = await getDb();
    const tx = db.transaction('cacheMeta', 'readwrite');
    const metaStore = tx.objectStore('cacheMeta');
    const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
    const existingGen = meta.activeProfileGeneration;
    let dirty = false;

    if (existingGen === undefined || committedGen > existingGen) {
      meta.activeProfileGeneration = committedGen;
      meta.activeProfileFingerprint = activeProfileFp;
      dirty = true;
    } else if (meta.activeProfileFingerprint !== activeProfileFp) {
      // Out-of-band storage change (e.g. test mutating chrome.storage.local directly)
      meta.activeProfileGeneration = existingGen + 1;
      meta.activeProfileFingerprint = activeProfileFp;
      dirty = true;
    }

    if (dirty) {
      await metaStore.put(meta);
    }
    activeProfileGeneration = meta.activeProfileGeneration ?? committedGen;
    await tx.done;
  }

  return {
    settings,
    provider,
    activeBaseFp,
    activeProfileFp,
    activeStyle,
    activeProfileGeneration,
  };
}

/**
 * Top-level serialized entry point for worker startup reconciliation.
 */
export function reconcileActiveProfileMetaFromCommitted(): Promise<ReconciledActiveProfile> {
  return runSerializedProfileOp(() => reconcileActiveProfileMetaLocked());
}

export async function getCacheEpochSnapshot(
  rawUrl: string,
  style: TranslationStyle = 'standard',
): Promise<CacheEpochSnapshot> {
  const pageUrl = normalizePageUrl(rawUrl);
  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'pageTranslationStates'], 'readonly');
  const meta = (await tx.objectStore('cacheMeta').get(CACHE_META_KEY)) ?? defaultCacheMeta();
  const pageState = pageUrl
    ? await tx.objectStore('pageTranslationStates').get(pageUrl)
    : undefined;
  await tx.done;

  let startStyleEpoch: number | null = null;
  if (pageState) {
    if (pageState.styleBuckets?.[style]) {
      startStyleEpoch = pageState.styleBuckets[style]!.cacheEpoch;
    } else if (style === 'standard' && pageState.providerFingerprint !== '') {
      startStyleEpoch = pageState.cacheEpoch;
    }
  }

  return {
    pageUrl,
    startGlobalClearVersion: meta.globalClearVersion,
    startNextEpoch: meta.nextEpoch,
    startPageEpoch: pageState ? pageState.cacheEpoch : null,
    startStyleEpoch,
    startProfileGeneration: meta.activeProfileGeneration ?? 0,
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

  const style = resolveStyle(activeProvider);
  const baseFp = activeProvider ? makeProviderFingerprint(activeProvider) : undefined;
  const profileFp = activeProvider
    ? makeTranslationCacheProfile(activeProvider, style)
    : style === 'concise'
      ? `style:concise|${state.providerFingerprint}`
      : state.providerFingerprint;

  const matchesActiveProvider = baseFp ? state.providerFingerprint === baseFp : true;
  const bucket = readStyleBucket(state, style);
  const overrides = bucket.pageOverrides;
  const uniqueKeys = Array.from(new Set(bucket.cachedKeys));
  let liveCacheCount = 0;

  for (const key of uniqueKeys) {
    if (Boolean(overrides[key])) {
      liveCacheCount += 1;
      continue;
    }
    const entry = await cacheStore.get(key);
    if (entry && entry.providerFingerprint === profileFp) {
      liveCacheCount += 1;
    }
  }

  await tx.done;

  return {
    ...state,
    cachedKeys: bucket.cachedKeys,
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
  expectedProfileGeneration?: number;
  expectedProfileFingerprint?: string;
  now?: number;
  maxPageStates?: number;
}): Promise<PageTranslationState> {
  const normUrl = normalizePageUrl(params.pageUrl);
  const baseFp = makeProviderFingerprint(params.provider);
  const modelName = params.provider.model.trim();
  const now = params.now ?? Date.now();
  const maxPageStates = params.maxPageStates ?? MAX_PAGE_STATES;

  if (!normUrl) {
    return {
      pageUrl: '',
      pageTitle: params.pageTitle.trim(),
      mode: params.mode,
      providerFingerprint: baseFp,
      model: modelName,
      cacheEpoch: 0,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets: {},
      updatedAt: now,
    };
  }

  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'pageTranslationStates'], 'readwrite');
  const metaStore = tx.objectStore('cacheMeta');
  const pageStore = tx.objectStore('pageTranslationStates');

  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  if (
    (params.expectedProfileGeneration !== undefined &&
      meta.activeProfileGeneration !== undefined &&
      meta.activeProfileGeneration !== params.expectedProfileGeneration) ||
    (params.expectedProfileFingerprint &&
      meta.activeProfileFingerprint &&
      meta.activeProfileFingerprint !== params.expectedProfileFingerprint)
  ) {
    await tx.done;
    const err = new Error('当前翻译配置已变更，请重试。') as Error & { code?: string };
    err.code = 'PROFILE_MISMATCH';
    throw err;
  }

  const existing = await pageStore.get(normUrl);

  let nextState: PageTranslationState;
  if (!existing) {
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    nextState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim(),
      mode: params.mode,
      providerFingerprint: baseFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets: {},
      updatedAt: now,
    };
  } else if (existing.providerFingerprint === '') {
    // Promote an unvisited clear marker in-place while preserving its post-clear epoch & marker buckets
    nextState = {
      ...existing,
      pageTitle: params.pageTitle.trim() || existing.pageTitle,
      mode: params.mode,
      providerFingerprint: baseFp,
      model: modelName,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets: existing.styleBuckets ? { ...existing.styleBuckets } : {},
      updatedAt: now,
    };
  } else if (existing.providerFingerprint !== baseFp) {
    // Real provider switch: explicitly reset styleBuckets so old-provider keys never leak
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    nextState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim() || existing.pageTitle,
      mode: params.mode,
      providerFingerprint: baseFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      migratedFromEpoch: existing.cacheEpoch,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets: {},
      updatedAt: now,
    };
  } else {
    nextState = {
      ...existing,
      pageTitle: params.pageTitle.trim() || existing.pageTitle,
      mode: params.mode,
      model: modelName,
      pageOverrides: existing.pageOverrides ?? {},
      styleBuckets: existing.styleBuckets,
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
  legacyTexts?: Array<string | undefined>;
  restrictToPageKeys: boolean;
  now?: number;
}): Promise<{
  translations: Record<number, string>;
  markupFormats: Record<number, TranslationMarkupFormat | undefined>;
  hitKeys: string[];
  hitCount: number;
  matchesActiveProvider: boolean;
}> {
  const normUrl = normalizePageUrl(params.pageUrl);
  const style = resolveStyle(params.provider);
  const baseFp = makeProviderFingerprint(params.provider);
  const profileFp = makeTranslationCacheProfile(params.provider, style);
  const now = params.now ?? Date.now();

  const db = await getDb();
  const tx = db.transaction(['pageTranslationStates', 'translationCache'], 'readwrite');
  const pageStore = tx.objectStore('pageTranslationStates');
  const cacheStore = tx.objectStore('translationCache');

  const pageState = normUrl ? await pageStore.get(normUrl) : undefined;

  if (params.restrictToPageKeys && (!pageState || pageState.providerFingerprint !== baseFp)) {
    await tx.done;
    return {
      translations: {},
      markupFormats: {},
      hitKeys: [],
      hitCount: 0,
      matchesActiveProvider: false,
    };
  }

  const matchesActiveProvider = pageState ? pageState.providerFingerprint === baseFp : true;
  const bucket =
    pageState && pageState.providerFingerprint === baseFp
      ? readStyleBucket(pageState, style)
      : null;
  const pageOverrides = bucket ? bucket.pageOverrides : null;
  const overrideMarkupFormats = bucket?.overrideMarkupFormats ?? null;
  const pageKeySet = new Set(bucket?.cachedKeys ?? []);
  const translations: Record<number, string> = {};
  const markupFormats: Record<number, TranslationMarkupFormat | undefined> = {};
  const hitKeySet = new Set<string>();
  let hitCount = 0;

  for (let i = 0; i < params.texts.length; i++) {
    const rawText = params.texts[i] ?? '';
    const norm = normalizeSourceText(rawText);
    if (!norm) continue;

    const { legacyNorm, hasDistinctLegacyIdentity } = resolveLegacyIdentity(
      rawText,
      params.legacyTexts?.[i],
      norm,
      style,
    );

    if (hasDistinctLegacyIdentity) {
      const modernReadKey = resolveWriteCacheKey({
        profileFp,
        normSourceText: norm,
        rawSourceText: rawText,
        legacyText: params.legacyTexts?.[i],
        style,
      });

      // 1. Check ONLY the exact identity-matched modern key with modern ('v1-hl') provenance
      // so neither a competing legacy record nor an ordinary paragraph's modern record at stdKey
      // can shadow this paragraph's own exact legacy hit.
      if (
        pageOverrides &&
        pageOverrides[modernReadKey] &&
        overrideMarkupFormats?.[modernReadKey] !== undefined
      ) {
        translations[i] = pageOverrides[modernReadKey];
        markupFormats[i] = overrideMarkupFormats[modernReadKey];
        hitKeySet.add(modernReadKey);
        hitCount += 1;
        continue;
      }

      if (!params.restrictToPageKeys || pageKeySet.has(modernReadKey)) {
        const entry = await cacheStore.get(modernReadKey);
        if (
          entry &&
          entry.providerFingerprint === profileFp &&
          entry.sourceText === norm &&
          entry.markupFormat !== undefined
        ) {
          translations[i] = entry.translation;
          markupFormats[i] = entry.markupFormat;
          hitKeySet.add(modernReadKey);
          hitCount += 1;
          await cacheStore.put({ ...entry, lastUsedAt: now });
          continue;
        }
      }

      // 2. Exact legacy key ONLY for legacy provenance (markupFormat === undefined).
      const legacyKey = makeLegacyCacheKey(profileFp, legacyNorm);
      if (
        pageOverrides &&
        pageOverrides[legacyKey] &&
        overrideMarkupFormats?.[legacyKey] === undefined
      ) {
        translations[i] = pageOverrides[legacyKey];
        markupFormats[i] = undefined;
        hitKeySet.add(legacyKey);
        hitCount += 1;
        continue;
      }

      if (!params.restrictToPageKeys || pageKeySet.has(legacyKey)) {
        const legacyEntry = await cacheStore.get(legacyKey);
        if (
          legacyEntry &&
          legacyEntry.providerFingerprint === profileFp &&
          legacyEntry.sourceText === legacyNorm &&
          legacyEntry.markupFormat === undefined
        ) {
          translations[i] = legacyEntry.translation;
          markupFormats[i] = undefined;
          hitKeySet.add(legacyKey);
          hitCount += 1;
          await cacheStore.put({ ...legacyEntry, lastUsedAt: now });
        }
      }
      continue;
    }

    const key = makeCacheKey(profileFp, norm);

    if (pageOverrides && pageOverrides[key]) {
      translations[i] = pageOverrides[key];
      markupFormats[i] = overrideMarkupFormats?.[key];
      hitKeySet.add(key);
      hitCount += 1;
      continue;
    }

    if (!params.restrictToPageKeys || pageKeySet.has(key)) {
      const entry = await cacheStore.get(key);
      if (entry && entry.providerFingerprint === profileFp && entry.sourceText === norm) {
        translations[i] = entry.translation;
        markupFormats[i] = entry.markupFormat;
        hitKeySet.add(key);
        hitCount += 1;
        await cacheStore.put({ ...entry, lastUsedAt: now });
      }
    }
  }

  await tx.done;
  return {
    translations,
    markupFormats,
    hitKeys: Array.from(hitKeySet),
    hitCount,
    matchesActiveProvider,
  };
}

export async function commitBatchTranslationsAtomic(params: {
  pageUrl: string;
  pageTitle: string;
  provider: ProviderKeyInfo;
  hitKeys: string[];
  newEntries: Array<{ sourceText: string; translation: string; legacyText?: string }>;
  bypassCache: boolean;
  startGlobalClearVersion: number;
  startNextEpoch: number;
  startPageEpoch: number | null;
  startStyleEpoch?: number | null;
  startProfileGeneration?: number;
  startProviderFingerprint?: string | null;
  markupFormat?: TranslationMarkupFormat;
  maxCacheEntries?: number;
  maxPageStates?: number;
  now?: number;
}): Promise<{ committed: boolean; cachedKeysCount: number }> {
  const normUrl = normalizePageUrl(params.pageUrl);
  if (!normUrl) {
    return { committed: false, cachedKeysCount: 0 };
  }
  const style = resolveStyle(params.provider);
  const baseFp = makeProviderFingerprint(params.provider);
  const profileFp = makeTranslationCacheProfile(params.provider, style);
  const modelName = params.provider.model.trim();
  const now = params.now ?? Date.now();
  const maxCacheEntries = params.maxCacheEntries ?? MAX_CACHE_ENTRIES;
  const maxPageStates = params.maxPageStates ?? MAX_PAGE_STATES;
  const entryMarkupFormat: TranslationMarkupFormat | undefined =
    params.markupFormat === undefined ? 'v1-hl' : params.markupFormat;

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

  // 1. Atomic version/generation/epoch/provider guards
  if (meta.globalClearVersion !== params.startGlobalClearVersion) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.startProfileGeneration !== undefined &&
    meta.activeProfileGeneration !== undefined &&
    meta.activeProfileGeneration !== params.startProfileGeneration
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (meta.activeProfileFingerprint && meta.activeProfileFingerprint !== profileFp) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  const pageClearedEpoch =
    meta.clearedEpochsByUrl?.[normUrl] ?? (meta.evictedClearedEpochWatermark ?? 0);
  const styleClearKey = makeStyleClearKey(normUrl, style);
  const styleClearedEpoch = Math.max(
    pageClearedEpoch,
    meta.clearedEpochsByUrlAndStyle?.[styleClearKey] ??
      (meta.evictedClearedStyleEpochWatermark ?? 0),
  );
  let migratingProvider = false;
  let epochMatchesConcurrentMigration = false;

  if (params.startPageEpoch !== null) {
    if (!pageState) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
    const epochMatchesDirectly = pageState.cacheEpoch === params.startPageEpoch;
    epochMatchesConcurrentMigration =
      pageState.providerFingerprint === baseFp &&
      pageState.migratedFromEpoch === params.startPageEpoch &&
      Boolean(params.startProviderFingerprint) &&
      params.startProviderFingerprint !== baseFp;

    if (!epochMatchesDirectly && !epochMatchesConcurrentMigration) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
    if (
      epochMatchesDirectly &&
      pageState.providerFingerprint !== baseFp &&
      pageState.providerFingerprint !== ''
    ) {
      if (
        params.startProviderFingerprint &&
        pageState.providerFingerprint === params.startProviderFingerprint
      ) {
        migratingProvider = true;
      } else {
        await tx.done;
        return { committed: false, cachedKeysCount: 0 };
      }
    }
  } else if (pageState) {
    const isConcurrentFirstRowSibling =
      pageState.providerFingerprint === baseFp &&
      pageState.migratedFromEpoch === undefined &&
      params.startNextEpoch >= styleClearedEpoch;
    if (!isConcurrentFirstRowSibling) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
  } else if (params.startNextEpoch < styleClearedEpoch) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  // Fence pre-clear provider migrations (both direct A->B and concurrent sibling A->B)
  if (
    (migratingProvider || epochMatchesConcurrentMigration) &&
    params.startNextEpoch < styleClearedEpoch
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  // Per-style bucket epoch fencing (protects against clearing an absent or existing style bucket mid-flight)
  if (
    !migratingProvider &&
    !epochMatchesConcurrentMigration &&
    params.startStyleEpoch !== undefined
  ) {
    const existingStyleBucket = pageState?.styleBuckets?.[style]
      ? pageState.styleBuckets[style]!
      : pageState && style === 'standard' && pageState.providerFingerprint !== ''
        ? readStyleBucket(pageState, 'standard')
        : null;

    if (params.startStyleEpoch !== null) {
      if (!existingStyleBucket || existingStyleBucket.cacheEpoch !== params.startStyleEpoch) {
        await tx.done;
        return { committed: false, cachedKeysCount: 0 };
      }
    } else if (params.startNextEpoch < styleClearedEpoch) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
  }

  // 2. Scan other pages (active & inactive style buckets) when bypassCache=true
  const referencedByOthers = params.bypassCache
    ? await collectReferencedKeysByOtherPages(pageStore, normUrl)
    : new Set<string>();

  // 3. Ensure pageState exists (or cleanly migrate provider / promote clear marker)
  let styleBuckets: Partial<Record<TranslationStyle, StyleCacheBucket>>;
  if (!pageState) {
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    styleBuckets = {};
    pageState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim(),
      mode: 'bilingual',
      providerFingerprint: baseFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets,
      updatedAt: now,
    };
  } else if (migratingProvider) {
    // Real provider switch: reset styleBuckets cleanly (never spread old-provider buckets)
    const previousEpoch = pageState.cacheEpoch;
    meta.nextEpoch += 1;
    await metaStore.put(meta);
    styleBuckets = {};
    pageState = {
      pageUrl: normUrl,
      pageTitle: params.pageTitle.trim() || pageState.pageTitle,
      mode: pageState.mode,
      providerFingerprint: baseFp,
      model: modelName,
      cacheEpoch: meta.nextEpoch,
      migratedFromEpoch: previousEpoch,
      cachedKeys: [],
      pageOverrides: {},
      styleBuckets,
      updatedAt: now,
    };
  } else {
    const isPromotedMarker = pageState.providerFingerprint === '';
    styleBuckets = hydrateStyleBuckets(pageState);
    pageState = {
      ...pageState,
      pageTitle: params.pageTitle.trim() || pageState.pageTitle,
      mode: isPromotedMarker ? 'bilingual' : pageState.mode,
      providerFingerprint: isPromotedMarker ? baseFp : pageState.providerFingerprint,
      model: modelName,
      styleBuckets,
      updatedAt: now,
    };
  }

  // 4. Select/initialize target style bucket (preserving opposite style untouched)
  const targetBucket: StyleCacheBucket = styleBuckets[style] ?? {
    cacheEpoch: pageState.cacheEpoch,
    cachedKeys: [],
    pageOverrides: {},
    overrideMarkupFormats: {},
    updatedAt: now,
  };
  const overrideMarkupFormats: Record<string, TranslationMarkupFormat> = {
    ...(targetBucket.overrideMarkupFormats ?? {}),
  };
  const cachedKeySet = new Set<string>(targetBucket.cachedKeys);
  for (const hitKey of params.hitKeys) {
    if (hitKey) cachedKeySet.add(hitKey);
  }

  for (const item of params.newEntries) {
    const normText = normalizeSourceText(item.sourceText);
    const trimmedTranslation = item.translation.trim();
    if (!normText || !trimmedTranslation) continue;

    const key = resolveWriteCacheKey({
      profileFp,
      normSourceText: normText,
      rawSourceText: item.sourceText,
      legacyText: item.legacyText,
      style,
    });
    if (params.bypassCache && referencedByOthers.has(key)) {
      targetBucket.pageOverrides[key] = trimmedTranslation;
      if (entryMarkupFormat) {
        overrideMarkupFormats[key] = entryMarkupFormat;
      } else {
        delete overrideMarkupFormats[key];
      }
      cachedKeySet.add(key);
    } else {
      const existing = await cacheStore.get(key);
      await cacheStore.put({
        key,
        model: modelName,
        providerFingerprint: profileFp,
        sourceText: normText,
        translation: trimmedTranslation,
        ...(entryMarkupFormat ? { markupFormat: entryMarkupFormat } : {}),
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      });
      delete targetBucket.pageOverrides[key];
      delete overrideMarkupFormats[key];
      cachedKeySet.add(key);
    }
  }

  targetBucket.cachedKeys = Array.from(cachedKeySet);
  targetBucket.overrideMarkupFormats = overrideMarkupFormats;
  targetBucket.updatedAt = now;
  styleBuckets[style] = targetBucket;
  pageState.styleBuckets = styleBuckets;

  // Keep legacy top-level arrays synced with standard bucket for backwards compatibility
  if (styleBuckets.standard) {
    pageState.cachedKeys = [...styleBuckets.standard.cachedKeys];
    pageState.pageOverrides = { ...styleBuckets.standard.pageOverrides };
  } else if (style === 'standard') {
    pageState.cachedKeys = [...targetBucket.cachedKeys];
    pageState.pageOverrides = { ...targetBucket.pageOverrides };
  }

  await pageStore.put(pageState);

  await enforceTranslationCacheCap(cacheStore, maxCacheEntries);
  await enforcePageStatesCap(pageStore, maxPageStates, normUrl);

  await tx.done;
  return {
    committed: true,
    cachedKeysCount: targetBucket.cachedKeys.length,
  };
}

export async function clearPageTranslationCache(
  rawUrl: string,
  nowOrOptions: number | ClearPageCacheOptions = Date.now(),
  maxPageStatesArg: number = MAX_PAGE_STATES,
  maxClearedEpochRecordsArg: number = MAX_CLEARED_EPOCH_RECORDS,
): Promise<{ clearedCount: number; newEpoch: number; aborted?: boolean }> {
  const opts: ClearPageCacheOptions =
    typeof nowOrOptions === 'number'
      ? {
          now: nowOrOptions,
          maxPageStates: maxPageStatesArg,
          maxClearedEpochRecords: maxClearedEpochRecordsArg,
        }
      : nowOrOptions;

  const now = opts.now ?? Date.now();
  const maxPageStates = opts.maxPageStates ?? MAX_PAGE_STATES;
  const maxClearedEpochRecords = opts.maxClearedEpochRecords ?? MAX_CLEARED_EPOCH_RECORDS;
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

  // In-transaction profile/generation guard (F-005)
  if (
    (opts.expectedProfileGeneration !== undefined &&
      meta.activeProfileGeneration !== undefined &&
      meta.activeProfileGeneration !== opts.expectedProfileGeneration) ||
    (opts.expectedProfileFingerprint &&
      meta.activeProfileFingerprint &&
      meta.activeProfileFingerprint !== opts.expectedProfileFingerprint)
  ) {
    await tx.done;
    return {
      clearedCount: 0,
      newEpoch: meta.nextEpoch,
      aborted: true,
    };
  }

  meta.nextEpoch += 1;
  const target = normUrl ? await pageStore.get(normUrl) : undefined;
  let keysToCheck: string[] = [];

  if (opts.translationStyle) {
    const style = opts.translationStyle;
    if (normUrl) {
      recordClearedStyleEpoch(
        meta,
        makeStyleClearKey(normUrl, style),
        meta.nextEpoch,
        maxClearedEpochRecords,
      );
    }
    await metaStore.put(meta);

    if (
      target &&
      (!opts.targetBaseProviderFp ||
        target.providerFingerprint === opts.targetBaseProviderFp ||
        target.providerFingerprint === '')
    ) {
      const styleBuckets = hydrateStyleBuckets(target);
      const bucketToClear = readStyleBucket(target, style);
      keysToCheck = Array.from(new Set(bucketToClear.cachedKeys));

      styleBuckets[style] = {
        cacheEpoch: meta.nextEpoch,
        cachedKeys: [],
        pageOverrides: {},
        overrideMarkupFormats: {},
        updatedAt: now,
      };

      const { migratedFromEpoch: _droppedMigration, ...restTarget } = target;
      const nextStandard = styleBuckets.standard;
      await pageStore.put({
        ...restTarget,
        cachedKeys: nextStandard ? [...nextStandard.cachedKeys] : [],
        pageOverrides: nextStandard ? { ...nextStandard.pageOverrides } : {},
        styleBuckets,
        updatedAt: now,
      });
    } else if (!target && normUrl) {
      // Absent row: write a marker row with a cleared bucket for ONLY this style
      // so pre-clear batches for (normUrl, style) are fenced without touching the opposite style.
      const styleBuckets: Partial<Record<TranslationStyle, StyleCacheBucket>> = {
        [style]: {
          cacheEpoch: meta.nextEpoch,
          cachedKeys: [],
          pageOverrides: {},
          overrideMarkupFormats: {},
          updatedAt: now,
        },
      };
      await pageStore.put({
        pageUrl: normUrl,
        pageTitle: '',
        mode: 'off',
        providerFingerprint: '',
        model: '',
        cacheEpoch: meta.nextEpoch,
        cachedKeys: [],
        pageOverrides: {},
        styleBuckets,
        updatedAt: now,
      });
      await enforcePageStatesCap(pageStore, maxPageStates, normUrl);
    }
    // Note: if target belongs to a DIFFERENT provider, NEVER delete its keys or overwrite its row!
  } else {
    // Legacy unscoped full-row clear (backwards-compatible with direct repository callers)
    if (normUrl) {
      recordClearedEpoch(meta, normUrl, meta.nextEpoch, maxClearedEpochRecords);
    }
    await metaStore.put(meta);

    const keySet = new Set<string>(target?.cachedKeys ?? []);
    for (const bucket of Object.values(target?.styleBuckets ?? {})) {
      if (!bucket) continue;
      for (const k of bucket.cachedKeys ?? []) {
        keySet.add(k);
      }
    }
    keysToCheck = Array.from(keySet);

    if (target) {
      const { migratedFromEpoch: _droppedMigration, ...restTarget } = target;
      await pageStore.put({
        ...restTarget,
        cacheEpoch: meta.nextEpoch,
        cachedKeys: [],
        pageOverrides: {},
        styleBuckets: {},
        updatedAt: now,
      });
    } else if (normUrl) {
      await pageStore.put({
        pageUrl: normUrl,
        pageTitle: '',
        mode: 'off',
        providerFingerprint: '',
        model: '',
        cacheEpoch: meta.nextEpoch,
        cachedKeys: [],
        pageOverrides: {},
        styleBuckets: {},
        updatedAt: now,
      });
      await enforcePageStatesCap(pageStore, maxPageStates, normUrl);
    }
  }

  const referencedByOthers = await collectReferencedKeysByOtherPages(pageStore, normUrl);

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
  meta.clearedEpochsByUrl = {};
  meta.evictedClearedEpochWatermark = 0;
  meta.clearedEpochsByUrlAndStyle = {};
  meta.evictedClearedStyleEpochWatermark = 0;
  await metaStore.put(meta);

  await tx.done;
  return count;
}

export async function getTranslationCacheCount(): Promise<number> {
  const db = await getDb();
  return db.count('translationCache');
}
