import type { IDBPObjectStore } from 'idb';
import type { PageTranslationMode } from '../shared/types/messages';
import {
  ENABLED_TRANSLATION_STYLES,
  isValidTranslationStyle,
  normalizeTranslationStyle,
  type ProviderConfig,
  type PublicProviderConfig,
  type PublicSettings,
  type ResolvedTranslationIdentity,
  type TranslationMarkupFormat,
  type TranslationStyle,
} from '../shared/types/settings';
import {
  makeProviderFingerprint,
  makeResolvedCacheProfile,
  makeTranslationCacheProfile,
  normalizePageUrl,
} from '../shared/utils/url';
import {
  getDb,
  type CacheMetaRecord,
  type LuminaSchema,
  type PageTranslationState,
  type ResolvedBucketEntry,
  type StyleCacheBucket,
} from './db';
import {
  SCOPED_PREFERENCE_META_KEY,
  loadPublicSettings,
  mergeScopedPreferenceMetaRecord,
  normalizeArticlePreferenceKey,
  normalizeSitePreferenceKey,
  runSerializedProfileOp,
  type ScopedPreferenceMetaRecord,
} from './settings-store';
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
  startProviderConfigGeneration?: number;
  startPreferenceGeneration?: number;
  startGlobalPreferenceGeneration?: number;
  startScopedPreferenceClearEpoch?: number;
  startSitePreferenceKey?: string;
  startSitePreferenceGeneration?: number;
  startArticlePreferenceKey?: string;
  startArticlePreferenceGeneration?: number;
  startStyleScope?: 'article' | 'site' | 'global';
  startScopedStyle?: TranslationStyle;
  startScopedUpdatedAt?: number;
  staleRevisionObserved?: boolean;
  existingProviderFingerprint: string | null;
}

export interface ReconciledActiveProfile {
  settings: PublicSettings;
  provider: PublicProviderConfig;
  activeBaseFp: string;
  activeProfileFp: string;
  activeStyle: TranslationStyle;
  activeProfileGeneration: number;
  activeProviderConfigGeneration: number;
  activePreferenceGeneration: number;
  activeGlobalPreferenceGeneration: number;
  activeScopedPreferenceClearEpoch: number;
  sitePreferenceGenerations: Record<string, number>;
  articlePreferenceGenerations: Record<string, number>;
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
  return normalizeTranslationStyle(provider?.translationStyle);
}

function parseStyleFromProfileFingerprint(profileFp: string): {
  style: TranslationStyle;
  baseFp: string;
} {
  if (profileFp.startsWith('style:')) {
    const sepIdx = profileFp.indexOf('|');
    if (sepIdx > 'style:'.length) {
      const candidate = profileFp.slice('style:'.length, sepIdx);
      if (isValidTranslationStyle(candidate)) {
        return {
          style: candidate,
          baseFp: profileFp.slice(sepIdx + 1),
        };
      }
    }
  }
  return {
    style: 'standard',
    baseFp: profileFp,
  };
}

function extractModelFromProviderFingerprint(providerFp: string, fallbackModel: string): string {
  const firstPipe = providerFp.indexOf('|');
  if (firstPipe < 0) return fallbackModel;
  const secondPipe = providerFp.indexOf('|', firstPipe + 1);
  if (secondPipe < 0) return fallbackModel;
  const extracted = providerFp.slice(secondPipe + 1).trim();
  return extracted || fallbackModel;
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
      resolvedEntries: existing.resolvedEntries ? { ...existing.resolvedEntries } : undefined,
      updatedAt: existing.updatedAt,
    };
  }
  if (style === 'standard' && state.providerFingerprint !== '') {
    return {
      cacheEpoch: state.cacheEpoch,
      cachedKeys: [...(state.cachedKeys ?? [])],
      pageOverrides: { ...(state.pageOverrides ?? {}) },
      overrideMarkupFormats: undefined,
      resolvedEntries: undefined,
      updatedAt: state.updatedAt,
    };
  }
  return {
    cacheEpoch: 0,
    cachedKeys: [],
    pageOverrides: {},
    overrideMarkupFormats: {},
    resolvedEntries: {},
    updatedAt: 0,
  };
}

function hydrateStyleBuckets(
  state: PageTranslationState,
): Partial<Record<TranslationStyle, StyleCacheBucket>> {
  const buckets: Partial<Record<TranslationStyle, StyleCacheBucket>> = {};
  for (const style of ENABLED_TRANSLATION_STYLES) {
    if (state.styleBuckets?.[style]) {
      buckets[style] = readStyleBucket(state, style);
    } else if (
      style === 'standard' &&
      state.providerFingerprint !== '' &&
      ((state.cachedKeys?.length ?? 0) > 0 || Object.keys(state.pageOverrides ?? {}).length > 0)
    ) {
      buckets.standard = readStyleBucket(state, 'standard');
    }
  }
  return buckets;
}

function collectBucketReferencedKeys(bucket: StyleCacheBucket, into: Set<string>): void {
  for (const k of bucket.cachedKeys ?? []) {
    into.add(k);
  }
  for (const k of Object.keys(bucket.pageOverrides ?? {})) {
    into.add(k);
  }
  for (const entry of Object.values(bucket.resolvedEntries ?? {})) {
    if (entry?.key) {
      into.add(entry.key);
    }
  }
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
        collectBucketReferencedKeys(bucket, referenced);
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
  const activeStyle = normalizeTranslationStyle(settings.translationStyle);
  const activeBaseFp = makeProviderFingerprint(provider);
  const activeProfileFp = makeTranslationCacheProfile(provider, activeStyle);
  const committedGen = settings.profileGeneration;
  const committedProviderConfigGen = settings.providerConfigGeneration ?? 0;
  const committedPreferenceGen = settings.preferenceGeneration ?? 0;
  let activeGlobalPreferenceGeneration = settings.globalPreferenceGeneration ?? 0;
  let activeScopedPreferenceClearEpoch = settings.scopedPreferenceClearEpoch ?? 0;
  let sitePreferenceGenerations: Record<string, number> = {
    ...(settings.sitePreferenceGenerations ?? {}),
  };
  let articlePreferenceGenerations: Record<string, number> = {
    ...(settings.articlePreferenceGenerations ?? {}),
  };

  let activeProfileGeneration = committedGen;
  let activeProviderConfigGeneration = committedProviderConfigGen;
  let activePreferenceGeneration = committedPreferenceGen;
  if (typeof indexedDB !== 'undefined') {
    const db = await getDb();
    const tx = db.transaction('cacheMeta', 'readwrite');
    const metaStore = tx.objectStore('cacheMeta');
    const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
    const existingScoped = (await metaStore.get(SCOPED_PREFERENCE_META_KEY)) as
      | ScopedPreferenceMetaRecord
      | undefined;
    const mergedScoped = mergeScopedPreferenceMetaRecord(existingScoped, settings);
    const existingGen = meta.activeProfileGeneration;
    const existingProviderConfigGen = meta.activeProviderConfigGeneration;
    const existingPreferenceGen = meta.activePreferenceGeneration;
    let dirty = false;

    if (existingGen === undefined || committedGen > existingGen) {
      meta.activeProfileGeneration = committedGen;
      meta.activeProfileFingerprint = activeProfileFp;
      dirty = true;
    } else if (meta.activeProfileFingerprint !== activeProfileFp) {
      // Out-of-band storage change (e.g. test mutating chrome.storage.local directly)
      const prevProfile = meta.activeProfileFingerprint;
      meta.activeProfileGeneration = existingGen + 1;
      meta.activeProfileFingerprint = activeProfileFp;
      dirty = true;

      if (prevProfile) {
        const { style: prevStyle, baseFp: prevBaseFp } = parseStyleFromProfileFingerprint(prevProfile);
        if (prevBaseFp !== activeBaseFp) {
          meta.activeProviderConfigGeneration =
            Math.max(existingProviderConfigGen ?? 0, committedProviderConfigGen) + 1;
        }
        if (prevStyle !== activeStyle) {
          meta.activePreferenceGeneration =
            Math.max(existingPreferenceGen ?? 0, committedPreferenceGen) + 1;
          mergedScoped.globalPreferenceGeneration =
            Math.max(
              existingScoped?.globalPreferenceGeneration ?? 0,
              mergedScoped.globalPreferenceGeneration,
            ) + 1;
        }
      }
    }

    if (
      meta.activeProviderConfigGeneration === undefined ||
      committedProviderConfigGen > meta.activeProviderConfigGeneration
    ) {
      meta.activeProviderConfigGeneration = committedProviderConfigGen;
      dirty = true;
    }

    if (
      meta.activePreferenceGeneration === undefined ||
      committedPreferenceGen > meta.activePreferenceGeneration
    ) {
      meta.activePreferenceGeneration = committedPreferenceGen;
      dirty = true;
    }

    if (dirty) {
      await metaStore.put(meta);
    }

    const hasScopedData =
      mergedScoped.globalPreferenceGeneration > 0 ||
      mergedScoped.scopedPreferenceClearEpoch > 0 ||
      Object.keys(mergedScoped.sitePreferenceGenerations).length > 0 ||
      Object.keys(mergedScoped.articlePreferenceGenerations).length > 0;
    const scopedDirty = existingScoped
      ? mergedScoped.globalPreferenceGeneration !== existingScoped.globalPreferenceGeneration ||
        mergedScoped.scopedPreferenceClearEpoch !== existingScoped.scopedPreferenceClearEpoch ||
        JSON.stringify(mergedScoped.sitePreferenceGenerations) !==
          JSON.stringify(existingScoped.sitePreferenceGenerations) ||
        JSON.stringify(mergedScoped.articlePreferenceGenerations) !==
          JSON.stringify(existingScoped.articlePreferenceGenerations)
      : hasScopedData;
    if (scopedDirty) {
      await metaStore.put(mergedScoped);
    }

    activeProfileGeneration = meta.activeProfileGeneration ?? committedGen;
    activeProviderConfigGeneration =
      meta.activeProviderConfigGeneration ?? committedProviderConfigGen;
    activePreferenceGeneration = meta.activePreferenceGeneration ?? committedPreferenceGen;
    activeGlobalPreferenceGeneration = mergedScoped.globalPreferenceGeneration;
    activeScopedPreferenceClearEpoch = mergedScoped.scopedPreferenceClearEpoch;
    sitePreferenceGenerations = mergedScoped.sitePreferenceGenerations;
    articlePreferenceGenerations = mergedScoped.articlePreferenceGenerations;
    await tx.done;
  }

  return {
    settings,
    provider,
    activeBaseFp,
    activeProfileFp,
    activeStyle,
    activeProfileGeneration,
    activeProviderConfigGeneration,
    activePreferenceGeneration,
    activeGlobalPreferenceGeneration,
    activeScopedPreferenceClearEpoch,
    sitePreferenceGenerations,
    articlePreferenceGenerations,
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
  const resolvedStyle = normalizeTranslationStyle(style);
  const pageUrl = normalizePageUrl(rawUrl);
  const siteKey = rawUrl ? normalizeSitePreferenceKey(rawUrl) : '';
  const articleKey = rawUrl ? normalizeArticlePreferenceKey(rawUrl) : '';
  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'pageTranslationStates'], 'readonly');
  const metaStore = tx.objectStore('cacheMeta');
  const meta = (await metaStore.get(CACHE_META_KEY)) ?? defaultCacheMeta();
  const scopedMeta = (await metaStore.get(SCOPED_PREFERENCE_META_KEY)) as
    | ScopedPreferenceMetaRecord
    | undefined;
  const pageState = pageUrl
    ? await tx.objectStore('pageTranslationStates').get(pageUrl)
    : undefined;
  await tx.done;

  let startStyleEpoch: number | null = null;
  if (pageState) {
    if (pageState.styleBuckets?.[resolvedStyle]) {
      startStyleEpoch = pageState.styleBuckets[resolvedStyle]!.cacheEpoch;
    } else if (resolvedStyle === 'standard' && pageState.providerFingerprint !== '') {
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
    startProviderConfigGeneration: meta.activeProviderConfigGeneration ?? 0,
    startPreferenceGeneration: meta.activePreferenceGeneration ?? 0,
    startGlobalPreferenceGeneration: scopedMeta?.globalPreferenceGeneration ?? 0,
    startScopedPreferenceClearEpoch: scopedMeta?.scopedPreferenceClearEpoch ?? 0,
    ...(siteKey ? { startSitePreferenceKey: siteKey } : {}),
    startSitePreferenceGeneration: siteKey
      ? (scopedMeta?.sitePreferenceGenerations?.[siteKey] ?? 0)
      : 0,
    ...(articleKey ? { startArticlePreferenceKey: articleKey } : {}),
    startArticlePreferenceGeneration: articleKey
      ? (scopedMeta?.articlePreferenceGenerations?.[articleKey] ?? 0)
      : 0,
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
    : makeResolvedCacheProfile({
        providerFingerprint: state.providerFingerprint,
        effectiveStyle: style,
      });

  const matchesActiveProvider = baseFp ? state.providerFingerprint === baseFp : true;
  const bucket = readStyleBucket(state, style);
  const overrides = bucket.pageOverrides;
  const uniqueKeys = Array.from(new Set(bucket.cachedKeys));
  const allowedResolvedFpsByKey = new Map<string, Set<string>>();
  for (const resolvedEntry of Object.values(bucket.resolvedEntries ?? {})) {
    if (!resolvedEntry?.key) continue;
    const allowed = allowedResolvedFpsByKey.get(resolvedEntry.key) ?? new Set<string>();
    allowed.add(makeResolvedCacheProfile(resolvedEntry));
    allowedResolvedFpsByKey.set(resolvedEntry.key, allowed);
  }
  let liveCacheCount = 0;

  const expectedBaseFp = baseFp ?? state.providerFingerprint;
  for (const key of uniqueKeys) {
    if (Boolean(overrides[key])) {
      liveCacheCount += 1;
      continue;
    }
    const entry = await cacheStore.get(key);
    const matchesSameStyleGlossaryEntry =
      Boolean(entry?.glossarySig) &&
      entry?.baseProviderFingerprint === expectedBaseFp &&
      entry?.effectiveStyle === style &&
      entry?.providerFingerprint ===
        makeResolvedCacheProfile({
          providerFingerprint: expectedBaseFp,
          effectiveStyle: style,
          glossarySig: entry.glossarySig,
        });
    if (
      entry &&
      (entry.providerFingerprint === profileFp ||
        matchesSameStyleGlossaryEntry ||
        Boolean(allowedResolvedFpsByKey.get(key)?.has(entry.providerFingerprint ?? '')))
    ) {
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
  glossarySigs?: Record<number, string>;
  restrictToPageKeys: boolean;
  now?: number;
}): Promise<{
  translations: Record<number, string>;
  markupFormats: Record<number, TranslationMarkupFormat | undefined>;
  effectiveStyles: Record<number, TranslationStyle>;
  legacyFlags: Record<number, boolean>;
  resolvedIdentities: Record<number, ResolvedTranslationIdentity>;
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
      effectiveStyles: {},
      legacyFlags: {},
      resolvedIdentities: {},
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
  const effectiveStyles: Record<number, TranslationStyle> = {};
  const legacyFlags: Record<number, boolean> = {};
  const resolvedIdentities: Record<number, ResolvedTranslationIdentity> = {};
  const hitKeySet = new Set<string>();
  let hitCount = 0;

  const recordRegularHit = (
    index: number,
    key: string,
    translation: string,
    markupFormat: TranslationMarkupFormat | undefined,
    glossarySig: string = '',
  ): void => {
    translations[index] = translation;
    markupFormats[index] = markupFormat;
    effectiveStyles[index] = style;
    legacyFlags[index] = markupFormat === undefined;
    resolvedIdentities[index] = {
      effectiveStyle: style,
      providerFingerprint: baseFp,
      glossarySig,
    };
    hitKeySet.add(key);
    hitCount += 1;
  };

  for (let i = 0; i < params.texts.length; i++) {
    const rawText = params.texts[i] ?? '';
    const norm = normalizeSourceText(rawText);
    if (!norm) continue;

    const entryGlossarySig = params.glossarySigs?.[i]?.trim() ?? '';
    const slotProfileFp = entryGlossarySig
      ? makeResolvedCacheProfile({
          providerFingerprint: baseFp,
          effectiveStyle: style,
          glossarySig: entryGlossarySig,
        })
      : profileFp;

    const requestedKey = resolveWriteCacheKey({
      profileFp: slotProfileFp,
      normSourceText: norm,
      rawSourceText: rawText,
      legacyText: params.legacyTexts?.[i],
      style,
    });
    const resolvedRef = bucket?.resolvedEntries?.[requestedKey];
    if (resolvedRef) {
      const resolvedProfileFp = makeResolvedCacheProfile(resolvedRef);
      const resolvedIdentity: ResolvedTranslationIdentity = {
        effectiveStyle: resolvedRef.effectiveStyle,
        providerFingerprint: resolvedRef.providerFingerprint,
        glossarySig: resolvedRef.glossarySig,
      };

      if (pageOverrides && pageOverrides[resolvedRef.key]) {
        const overrideMarkup =
          overrideMarkupFormats &&
          Object.prototype.hasOwnProperty.call(overrideMarkupFormats, resolvedRef.key)
            ? overrideMarkupFormats[resolvedRef.key]
            : resolvedRef.markupFormat;
        translations[i] = pageOverrides[resolvedRef.key];
        markupFormats[i] = overrideMarkup;
        effectiveStyles[i] = resolvedRef.effectiveStyle;
        legacyFlags[i] = overrideMarkup === undefined;
        resolvedIdentities[i] = resolvedIdentity;
        hitKeySet.add(resolvedRef.key);
        hitCount += 1;
        continue;
      }

      if (!params.restrictToPageKeys || pageKeySet.has(resolvedRef.key)) {
        const resolvedEntry = await cacheStore.get(resolvedRef.key);
        if (
          resolvedEntry &&
          resolvedEntry.providerFingerprint === resolvedProfileFp &&
          resolvedEntry.sourceText === norm
        ) {
          translations[i] = resolvedEntry.translation;
          markupFormats[i] = resolvedEntry.markupFormat;
          effectiveStyles[i] = resolvedRef.effectiveStyle;
          legacyFlags[i] = resolvedEntry.markupFormat === undefined;
          resolvedIdentities[i] = resolvedIdentity;
          hitKeySet.add(resolvedRef.key);
          hitCount += 1;
          await cacheStore.put({ ...resolvedEntry, lastUsedAt: now });
          continue;
        }
      }
    }

    const { legacyNorm, hasDistinctLegacyIdentity } = resolveLegacyIdentity(
      rawText,
      params.legacyTexts?.[i],
      norm,
      style,
    );

    if (hasDistinctLegacyIdentity) {
      const modernReadKey = requestedKey;

      // 1. Check ONLY the exact identity-matched modern key with modern ('v1-hl') provenance
      // so neither a competing legacy record nor an ordinary paragraph's modern record at stdKey
      // can shadow this paragraph's own exact legacy hit.
      if (
        pageOverrides &&
        pageOverrides[modernReadKey] &&
        overrideMarkupFormats?.[modernReadKey] !== undefined
      ) {
        recordRegularHit(
          i,
          modernReadKey,
          pageOverrides[modernReadKey],
          overrideMarkupFormats[modernReadKey],
          entryGlossarySig,
        );
        continue;
      }

      if (!params.restrictToPageKeys || pageKeySet.has(modernReadKey)) {
        const entry = await cacheStore.get(modernReadKey);
        if (
          entry &&
          entry.providerFingerprint === slotProfileFp &&
          entry.sourceText === norm &&
          entry.markupFormat !== undefined
        ) {
          recordRegularHit(
            i,
            modernReadKey,
            entry.translation,
            entry.markupFormat,
            entryGlossarySig,
          );
          await cacheStore.put({ ...entry, lastUsedAt: now });
          continue;
        }
      }

      // 2. Exact legacy key ONLY for legacy provenance (markupFormat === undefined).
      const legacyKey = makeLegacyCacheKey(slotProfileFp, legacyNorm);
      if (
        pageOverrides &&
        pageOverrides[legacyKey] &&
        overrideMarkupFormats?.[legacyKey] === undefined
      ) {
        recordRegularHit(i, legacyKey, pageOverrides[legacyKey], undefined, entryGlossarySig);
        continue;
      }

      if (!params.restrictToPageKeys || pageKeySet.has(legacyKey)) {
        const legacyEntry = await cacheStore.get(legacyKey);
        if (
          legacyEntry &&
          legacyEntry.providerFingerprint === slotProfileFp &&
          legacyEntry.sourceText === legacyNorm &&
          legacyEntry.markupFormat === undefined
        ) {
          recordRegularHit(i, legacyKey, legacyEntry.translation, undefined, entryGlossarySig);
          await cacheStore.put({ ...legacyEntry, lastUsedAt: now });
        }
      }
      continue;
    }

    const key = makeCacheKey(slotProfileFp, norm);

    if (pageOverrides && pageOverrides[key]) {
      recordRegularHit(i, key, pageOverrides[key], overrideMarkupFormats?.[key], entryGlossarySig);
      continue;
    }

    if (!params.restrictToPageKeys || pageKeySet.has(key)) {
      const entry = await cacheStore.get(key);
      if (entry && entry.providerFingerprint === slotProfileFp && entry.sourceText === norm) {
        recordRegularHit(i, key, entry.translation, entry.markupFormat, entryGlossarySig);
        await cacheStore.put({ ...entry, lastUsedAt: now });
      }
    }
  }

  await tx.done;
  return {
    translations,
    markupFormats,
    effectiveStyles,
    legacyFlags,
    resolvedIdentities,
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
  newEntries: Array<{
    sourceText: string;
    translation: string;
    legacyText?: string;
    resolvedIdentity?: ResolvedTranslationIdentity;
    markupFormat?: TranslationMarkupFormat;
  }>;
  bypassCache: boolean;
  startGlobalClearVersion: number;
  startNextEpoch: number;
  startPageEpoch: number | null;
  startStyleEpoch?: number | null;
  startProfileGeneration?: number;
  expectedProviderConfigGeneration?: number;
  expectedScopedPreferenceClearEpoch?: number;
  expectedGlobalPreferenceGeneration?: number;
  expectedSitePreferenceKey?: string;
  expectedSitePreferenceGeneration?: number;
  expectedArticlePreferenceKey?: string;
  expectedArticlePreferenceGeneration?: number;
  startProviderFingerprint?: string | null;
  startGlossaryRevision?: number;
  reconcileGlossaryFence?: boolean;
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
  const scopedMeta = (await metaStore.get(SCOPED_PREFERENCE_META_KEY)) as
    | ScopedPreferenceMetaRecord
    | undefined;
  let pageState = await pageStore.get(normUrl);

  // 1. Atomic version/generation/epoch/provider guards
  if (meta.globalClearVersion !== params.startGlobalClearVersion) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.expectedProviderConfigGeneration !== undefined &&
    meta.activeProviderConfigGeneration !== undefined &&
    meta.activeProviderConfigGeneration !== params.expectedProviderConfigGeneration
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.expectedScopedPreferenceClearEpoch !== undefined &&
    (scopedMeta?.scopedPreferenceClearEpoch ?? 0) !== params.expectedScopedPreferenceClearEpoch
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.expectedGlobalPreferenceGeneration !== undefined &&
    (scopedMeta?.globalPreferenceGeneration ?? 0) !== params.expectedGlobalPreferenceGeneration
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.expectedSitePreferenceKey &&
    params.expectedSitePreferenceGeneration !== undefined &&
    (scopedMeta?.sitePreferenceGenerations?.[params.expectedSitePreferenceKey] ?? 0) !==
      params.expectedSitePreferenceGeneration
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  if (
    params.expectedArticlePreferenceKey &&
    params.expectedArticlePreferenceGeneration !== undefined &&
    (scopedMeta?.articlePreferenceGenerations?.[params.expectedArticlePreferenceKey] ?? 0) !==
      params.expectedArticlePreferenceGeneration
  ) {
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

  if (
    meta.activeProfileFingerprint &&
    parseStyleFromProfileFingerprint(meta.activeProfileFingerprint).baseFp !== baseFp
  ) {
    await tx.done;
    return { committed: false, cachedKeysCount: 0 };
  }

  const currentGlossaryRevision = meta.glossaryRevision ?? 0;
  let effectiveNewEntries = params.newEntries;
  if (
    params.startGlossaryRevision !== undefined &&
    currentGlossaryRevision !== params.startGlossaryRevision
  ) {
    if (!params.reconcileGlossaryFence) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
    effectiveNewEntries = params.newEntries.filter(
      (item) => (item.resolvedIdentity?.glossarySig ?? '').trim() === '',
    );
    if (effectiveNewEntries.length === 0 && params.hitKeys.length === 0) {
      await tx.done;
      return { committed: false, cachedKeysCount: 0 };
    }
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

  // 2. Scan other pages (and opposite-style buckets on same page) when bypassCache=true
  const referencedByOthers = params.bypassCache
    ? await collectReferencedKeysByOtherPages(pageStore, normUrl)
    : new Set<string>();
  if (params.bypassCache && pageState && pageState.providerFingerprint === baseFp) {
    const existingBuckets = hydrateStyleBuckets(pageState);
    for (const [bucketStyle, bucket] of Object.entries(existingBuckets)) {
      if (bucketStyle !== style && bucket) {
        collectBucketReferencedKeys(bucket, referencedByOthers);
      }
    }
  }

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
    resolvedEntries: {},
    updatedAt: now,
  };
  const overrideMarkupFormats: Record<string, TranslationMarkupFormat> = {
    ...(targetBucket.overrideMarkupFormats ?? {}),
  };
  const resolvedEntries: Record<string, ResolvedBucketEntry> = {
    ...(targetBucket.resolvedEntries ?? {}),
  };
  const cachedKeySet = new Set<string>(targetBucket.cachedKeys);
  for (const hitKey of params.hitKeys) {
    if (hitKey) cachedKeySet.add(hitKey);
  }

  for (const item of effectiveNewEntries) {
    const normText = normalizeSourceText(item.sourceText);
    const trimmedTranslation = item.translation.trim();
    if (!normText || !trimmedTranslation) continue;

    const itemMarkup = item.markupFormat !== undefined ? item.markupFormat : entryMarkupFormat;
    const resId = item.resolvedIdentity;
    const resEffectiveStyle = resId ? normalizeTranslationStyle(resId.effectiveStyle) : style;
    const resBaseFp = resId ? resId.providerFingerprint.trim() : baseFp;
    const resGlossarySig = resId ? resId.glossarySig.trim() : '';
    const slotProfileFp = resGlossarySig
      ? makeResolvedCacheProfile({
          providerFingerprint: baseFp,
          effectiveStyle: style,
          glossarySig: resGlossarySig,
        })
      : profileFp;
    const requestedKey = resolveWriteCacheKey({
      profileFp: slotProfileFp,
      normSourceText: normText,
      rawSourceText: item.sourceText,
      legacyText: item.legacyText,
      style,
    });
    const isMixedIdentity =
      resId !== undefined && (resEffectiveStyle !== style || resBaseFp !== baseFp);

    if (isMixedIdentity) {
      const resolvedIdentity: ResolvedTranslationIdentity = {
        effectiveStyle: resEffectiveStyle,
        providerFingerprint: resBaseFp,
        glossarySig: resGlossarySig,
      };
      const resolvedProfileFp = makeResolvedCacheProfile(resolvedIdentity);
      const resolvedKey = resolveWriteCacheKey({
        profileFp: resolvedProfileFp,
        normSourceText: normText,
        rawSourceText: item.sourceText,
        legacyText: item.legacyText,
        style: resEffectiveStyle,
      });

      if (params.bypassCache && referencedByOthers.has(resolvedKey)) {
        targetBucket.pageOverrides[resolvedKey] = trimmedTranslation;
        if (itemMarkup) {
          overrideMarkupFormats[resolvedKey] = itemMarkup;
        } else {
          delete overrideMarkupFormats[resolvedKey];
        }
      } else {
        const existing = await cacheStore.get(resolvedKey);
        await cacheStore.put({
          key: resolvedKey,
          model: extractModelFromProviderFingerprint(resBaseFp, modelName),
          providerFingerprint: resolvedProfileFp,
          effectiveStyle: resEffectiveStyle,
          baseProviderFingerprint: resBaseFp,
          glossarySig: resGlossarySig,
          sourceText: normText,
          translation: trimmedTranslation,
          ...(itemMarkup ? { markupFormat: itemMarkup } : {}),
          createdAt: existing?.createdAt ?? now,
          lastUsedAt: now,
        });
        delete targetBucket.pageOverrides[resolvedKey];
        delete overrideMarkupFormats[resolvedKey];
      }
      delete targetBucket.pageOverrides[requestedKey];
      delete overrideMarkupFormats[requestedKey];
      resolvedEntries[requestedKey] = {
        key: resolvedKey,
        providerFingerprint: resBaseFp,
        effectiveStyle: resEffectiveStyle,
        glossarySig: resGlossarySig,
        ...(itemMarkup ? { markupFormat: itemMarkup } : {}),
      };
      cachedKeySet.add(resolvedKey);
    } else {
      if (params.bypassCache && referencedByOthers.has(requestedKey)) {
        targetBucket.pageOverrides[requestedKey] = trimmedTranslation;
        if (itemMarkup) {
          overrideMarkupFormats[requestedKey] = itemMarkup;
        } else {
          delete overrideMarkupFormats[requestedKey];
        }
      } else {
        const existing = await cacheStore.get(requestedKey);
        await cacheStore.put({
          key: requestedKey,
          model: modelName,
          providerFingerprint: slotProfileFp,
          effectiveStyle: style,
          baseProviderFingerprint: baseFp,
          glossarySig: resGlossarySig,
          sourceText: normText,
          translation: trimmedTranslation,
          ...(itemMarkup ? { markupFormat: itemMarkup } : {}),
          createdAt: existing?.createdAt ?? now,
          lastUsedAt: now,
        });
        delete targetBucket.pageOverrides[requestedKey];
        delete overrideMarkupFormats[requestedKey];
      }
      delete resolvedEntries[requestedKey];
      cachedKeySet.add(requestedKey);
    }
  }

  targetBucket.cachedKeys = Array.from(cachedKeySet);
  targetBucket.overrideMarkupFormats = overrideMarkupFormats;
  targetBucket.resolvedEntries = resolvedEntries;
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
  const remainingSamePageBuckets: StyleCacheBucket[] = [];

  if (opts.translationStyle) {
    const style = normalizeTranslationStyle(opts.translationStyle);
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
      const keySet = new Set<string>(bucketToClear.cachedKeys);
      for (const entry of Object.values(bucketToClear.resolvedEntries ?? {})) {
        if (entry?.key) {
          keySet.add(entry.key);
        }
      }
      keysToCheck = Array.from(keySet);

      styleBuckets[style] = {
        cacheEpoch: meta.nextEpoch,
        cachedKeys: [],
        pageOverrides: {},
        overrideMarkupFormats: {},
        resolvedEntries: {},
        updatedAt: now,
      };
      for (const [bucketStyle, b] of Object.entries(styleBuckets)) {
        if (bucketStyle !== style && b) {
          remainingSamePageBuckets.push(b);
        }
      }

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
          resolvedEntries: {},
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
      for (const entry of Object.values(bucket.resolvedEntries ?? {})) {
        if (entry?.key) {
          keySet.add(entry.key);
        }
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
  for (const b of remainingSamePageBuckets) {
    collectBucketReferencedKeys(b, referencedByOthers);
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
