import type {
  GlossaryDomain,
  GlossarySnapshot,
  InferredTermSnapshot,
} from '../shared/types/context';
import type { ConfirmedTermExpectation } from '../shared/types/quality';
import {
  isValidTranslationStyle,
  normalizeTranslationStyle,
  type ProviderConfig,
  type PublicSettings,
  type ResolvedTranslationIdentity,
  type TranslationMarkupFormat,
  type TranslationStyle,
} from '../shared/types/settings';
import { detectArticleDomain } from '../shared/utils/domain-glossary';
import {
  resolveEffectiveGlossaryForText,
  type TermPair,
} from '../shared/utils/glossary';
import {
  makeProviderFingerprint,
  makeResolvedCacheProfile,
  makeTranslationCacheProfile,
  normalizePageUrl,
} from '../shared/utils/url';
import { getDb } from '../storage/db';
import { getGlossarySnapshotForPage } from '../storage/glossary-repo';
import {
  SCOPED_PREFERENCE_META_KEY,
  makePublicProviderFingerprint,
  normalizeArticlePreferenceKey,
  normalizeSitePreferenceKey,
  resolveMatchedSitePreference,
  runSerializedProfileOp,
  type ScopedPreferenceMetaRecord,
} from '../storage/settings-store';
import {
  type CacheEpochSnapshot,
  type ProviderKeyInfo,
  commitBatchTranslationsAtomic,
  getCacheEpochSnapshot,
  getPageScopedCachedTranslations,
  reconcileActiveProfileMetaLocked,
} from '../storage/page-state-repo';
import {
  MAX_CACHE_ENTRIES,
  normalizeSourceText,
  resolveWriteCacheKey,
} from '../storage/translation-cache-repo';
import { computeSavedEstimatedTokens } from './usage-accounting';

export interface BatchGlossaryMetadata {
  glossaryRevision: number;
  glossarySnapshot: GlossarySnapshot;
  articleDomain: GlossaryDomain;
  glossarySigs: Record<number, string>;
  confirmedTermsByIndex: Record<number, readonly ConfirmedTermExpectation[]>;
  matchedTerms: TermPair[];
}

export interface PreparedBatchTranslation {
  epochSnap: CacheEpochSnapshot | null;
  translationStyle: TranslationStyle;
  cachedMap: Record<number, string>;
  markupFormats: Record<number, TranslationMarkupFormat | undefined>;
  effectiveStyles: Record<number, TranslationStyle>;
  legacyFlags: Record<number, boolean>;
  resolvedIdentities: Record<number, ResolvedTranslationIdentity>;
  hitKeys: string[];
  hitCount: number;
  savedEstimatedTokens: number;
  finalTranslations: string[];
  finalMarkupFormats: Array<TranslationMarkupFormat | undefined>;
  missingIndices: number[];
  missingTexts: string[];
  missingLegacyTexts?: Array<string | undefined>;
  glossaryRevision: number;
  glossarySigs: Record<number, string>;
  confirmedTermsByIndex: Record<number, readonly ConfirmedTermExpectation[]>;
  matchedTerms: TermPair[];
  articleDomain: GlossaryDomain;
  rejectedCode?: 'PAGE_MISMATCH' | 'PROFILE_MISMATCH';
  rejectedError?: string;
}

const MAX_INFERRED_REVISION_REGISTRY_ENTRIES = 1000;

interface ObservedDocRevisions {
  inferredRevision: number;
  glossaryRevision: number;
}

const inferredRevisionRegistry = new Map<string, ObservedDocRevisions>();

export function resetInferredRevisionRegistryForTest(): void {
  inferredRevisionRegistry.clear();
}

export function syncObservedInferredRevision(params: {
  senderDocKey?: string;
  pageUrl: string;
  navigationGeneration: number;
  inferredRevision: number;
}): ObservedDocRevisions {
  const revKey = makeRevisionRegistryKey(
    params.senderDocKey,
    params.pageUrl,
    params.navigationGeneration,
  );
  const prev = getObservedDocRevisions(revKey);
  return recordObservedDocRevisions(revKey, {
    inferredRevision: Math.max(prev?.inferredRevision ?? 0, params.inferredRevision),
    glossaryRevision: prev?.glossaryRevision ?? 0,
  });
}

function makeRevisionRegistryKey(
  senderDocKey: string | undefined,
  pageUrl: string,
  navigationGeneration: number,
): string {
  const docKey = senderDocKey?.trim() || 'default';
  const normUrl = pageUrl ? normalizePageUrl(pageUrl) : '';
  const navGen =
    Number.isInteger(navigationGeneration) && navigationGeneration >= 0
      ? navigationGeneration
      : 0;
  return `${docKey}\0${normUrl}\0${navGen}`;
}

function getObservedDocRevisions(key: string): ObservedDocRevisions | undefined {
  const existing = inferredRevisionRegistry.get(key);
  if (!existing) return undefined;
  inferredRevisionRegistry.delete(key);
  inferredRevisionRegistry.set(key, existing);
  return existing;
}

function recordObservedDocRevisions(
  key: string,
  next: ObservedDocRevisions,
): ObservedDocRevisions {
  const existing = inferredRevisionRegistry.get(key);
  const merged: ObservedDocRevisions = {
    inferredRevision: Math.max(existing?.inferredRevision ?? 0, next.inferredRevision),
    glossaryRevision: Math.max(existing?.glossaryRevision ?? 0, next.glossaryRevision),
  };
  inferredRevisionRegistry.delete(key);
  inferredRevisionRegistry.set(key, merged);
  while (inferredRevisionRegistry.size > MAX_INFERRED_REVISION_REGISTRY_ENTRIES) {
    const oldestKey = inferredRevisionRegistry.keys().next().value;
    if (oldestKey === undefined) break;
    inferredRevisionRegistry.delete(oldestKey);
  }
  return merged;
}

interface ResolvedPageStyleBinding {
  style: TranslationStyle;
  styleScope: 'article' | 'site' | 'global';
  updatedAt: number;
  siteKey: string;
  articleKey: string;
}

function resolvePageStyleBinding(
  settings: Pick<
    PublicSettings,
    | 'translationStyle'
    | 'persistScopedPreferences'
    | 'sitePreferences'
    | 'articlePreferences'
  >,
  pageUrl?: string,
): ResolvedPageStyleBinding {
  const globalStyle = normalizeTranslationStyle(settings.translationStyle);
  if (!pageUrl) {
    return {
      style: globalStyle,
      styleScope: 'global',
      updatedAt: 0,
      siteKey: '',
      articleKey: '',
    };
  }
  const articleKey = normalizeArticlePreferenceKey(pageUrl);
  const matchedSite = resolveMatchedSitePreference(settings.sitePreferences, pageUrl);
  const siteKey = matchedSite?.key ?? normalizeSitePreferenceKey(pageUrl);

  if (settings.persistScopedPreferences === false) {
    return { style: globalStyle, styleScope: 'global', updatedAt: 0, siteKey, articleKey };
  }
  const articlePref = articleKey ? settings.articlePreferences?.[articleKey] : undefined;
  if (articlePref && isValidTranslationStyle(articlePref.translationStyle)) {
    return {
      style: articlePref.translationStyle,
      styleScope: 'article',
      updatedAt: articlePref.updatedAt ?? 0,
      siteKey,
      articleKey,
    };
  }
  if (matchedSite && isValidTranslationStyle(matchedSite.pref.translationStyle)) {
    return {
      style: matchedSite.pref.translationStyle,
      styleScope: 'site',
      updatedAt: matchedSite.pref.updatedAt ?? 0,
      siteKey: matchedSite.key,
      articleKey,
    };
  }
  return { style: globalStyle, styleScope: 'global', updatedAt: 0, siteKey, articleKey };
}

function parseBaseFpFromProfileFingerprint(profileFp: string): string {
  if (profileFp.startsWith('style:')) {
    const sepIdx = profileFp.indexOf('|');
    if (sepIdx > 'style:'.length) {
      const candidate = profileFp.slice('style:'.length, sepIdx);
      if (isValidTranslationStyle(candidate)) {
        return profileFp.slice(sepIdx + 1);
      }
    }
  }
  return profileFp;
}

export function resolveHttpSiteOrigin(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return undefined;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Resolves per-paragraph effective glossary signatures, confirmed expectations, matched prompt terms,
 * and article domain BEFORE any IDB cache lookup or LLM invocation (`F-008`).
 */
export async function resolveBatchGlossaryMetadata(params: {
  texts: readonly string[];
  pageUrl: string;
  pageTitle?: string;
  style: TranslationStyle;
  inferredTermSnapshot?: InferredTermSnapshot;
  articleDomain?: GlossaryDomain;
}): Promise<BatchGlossaryMetadata> {
  const glossarySnapshot = await getGlossarySnapshotForPage(params.pageUrl || undefined).catch(
    () => ({ glossaryRevision: 0, entries: [] }),
  );
  const siteOrigin = resolveHttpSiteOrigin(params.pageUrl);
  const articleDomain: GlossaryDomain =
    params.articleDomain ??
    detectArticleDomain(params.pageTitle ?? '', params.texts.slice(0, 4).join('\n'));
  const includeBuiltinDomain = params.style === 'professional';

  const glossarySigs: Record<number, string> = {};
  const confirmedTermsByIndex: Record<number, readonly ConfirmedTermExpectation[]> = {};
  const matchedTermsMap = new Map<string, TermPair>();

  for (let i = 0; i < params.texts.length; i += 1) {
    const resolved = resolveEffectiveGlossaryForText({
      text: params.texts[i] ?? '',
      userEntries: glossarySnapshot.entries,
      inferredTerms: params.inferredTermSnapshot?.terms,
      pageUrl: params.pageUrl,
      siteOrigin,
      domain: articleDomain,
      includeBuiltinDomain,
    });
    glossarySigs[i] = resolved.glossarySig;
    if (resolved.confirmedExpectations.length > 0) {
      confirmedTermsByIndex[i] = resolved.confirmedExpectations;
    }
    for (const pair of resolved.matchedTerms) {
      const key = pair.en.trim().replace(/\s+/g, ' ').toLowerCase();
      if (!matchedTermsMap.has(key)) {
        matchedTermsMap.set(key, pair);
      }
    }
  }

  return {
    glossaryRevision: glossarySnapshot.glossaryRevision,
    glossarySnapshot,
    articleDomain,
    glossarySigs,
    confirmedTermsByIndex,
    matchedTerms: Array.from(matchedTermsMap.values()),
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

/**
 * Fallback writer for un-attributed batch translations (empty pageUrl) that still
 * scopes translationCache entries by collision-free cache profile, guards against
 * globalClearVersion + activeProfileGeneration, and enforces LRU eviction in one atomic transaction.
 */
export async function putProviderScopedCacheEntries(
  provider: ProviderKeyInfo,
  entries: Array<{
    sourceText: string;
    translation: string;
    legacyText?: string;
    resolvedIdentity?: ResolvedTranslationIdentity;
    markupFormat?: TranslationMarkupFormat;
  }>,
  startGlobalClearVersion: number,
  now: number = Date.now(),
  options?: {
    startProfileGeneration?: number;
    expectedProviderConfigGeneration?: number;
    expectedScopedPreferenceClearEpoch?: number;
    expectedGlobalPreferenceGeneration?: number;
    startGlossaryRevision?: number;
    markupFormat?: TranslationMarkupFormat;
  },
): Promise<boolean> {
  const style: TranslationStyle = normalizeTranslationStyle(provider.translationStyle);
  const baseFp = makeProviderFingerprint(provider);
  const profileFp = makeTranslationCacheProfile(provider, style);
  const modelName = provider.model.trim();
  const entryMarkupFormat: TranslationMarkupFormat | undefined =
    options?.markupFormat === undefined ? 'v1-hl' : options.markupFormat;
  const normalizedEntries = entries
    .map((e) => ({
      rawSourceText: e.sourceText,
      sourceText: normalizeSourceText(e.sourceText),
      translation: e.translation.trim(),
      legacyText: e.legacyText,
      resolvedIdentity: e.resolvedIdentity,
      markupFormat: e.markupFormat,
    }))
    .filter((e) => e.sourceText.length > 0 && e.translation.length > 0);

  if (normalizedEntries.length === 0) return false;

  const db = await getDb();
  const tx = db.transaction(['cacheMeta', 'translationCache'], 'readwrite');
  const metaStore = tx.objectStore('cacheMeta');
  const store = tx.objectStore('translationCache');

  const meta = await metaStore.get('singleton');
  const scopedMeta = (await metaStore.get(SCOPED_PREFERENCE_META_KEY)) as
    | ScopedPreferenceMetaRecord
    | undefined;
  const currentGlobalClearVersion = meta?.globalClearVersion ?? 0;
  if (currentGlobalClearVersion !== startGlobalClearVersion) {
    await tx.done;
    return false;
  }

  if (
    options?.expectedProviderConfigGeneration !== undefined &&
    meta?.activeProviderConfigGeneration !== undefined &&
    meta.activeProviderConfigGeneration !== options.expectedProviderConfigGeneration
  ) {
    await tx.done;
    return false;
  }

  if (
    options?.expectedScopedPreferenceClearEpoch !== undefined &&
    (scopedMeta?.scopedPreferenceClearEpoch ?? 0) !== options.expectedScopedPreferenceClearEpoch
  ) {
    await tx.done;
    return false;
  }

  if (
    options?.expectedGlobalPreferenceGeneration !== undefined &&
    (scopedMeta?.globalPreferenceGeneration ?? 0) !== options.expectedGlobalPreferenceGeneration
  ) {
    await tx.done;
    return false;
  }

  if (
    options?.startProfileGeneration !== undefined &&
    meta?.activeProfileGeneration !== undefined &&
    meta.activeProfileGeneration !== options.startProfileGeneration
  ) {
    await tx.done;
    return false;
  }

  if (
    meta?.activeProfileFingerprint &&
    parseBaseFpFromProfileFingerprint(meta.activeProfileFingerprint) !== baseFp
  ) {
    await tx.done;
    return false;
  }

  if (
    options?.startGlossaryRevision !== undefined &&
    (meta?.glossaryRevision ?? 0) !== options.startGlossaryRevision
  ) {
    await tx.done;
    return false;
  }

  for (const item of normalizedEntries) {
    const resId = item.resolvedIdentity;
    const itemStyle: TranslationStyle = resId
      ? normalizeTranslationStyle(resId.effectiveStyle)
      : style;
    const itemBaseFp = resId ? resId.providerFingerprint.trim() : baseFp;
    const itemGlossarySig = resId ? resId.glossarySig.trim() : '';
    const itemProfileFp = resId
      ? makeResolvedCacheProfile({
          effectiveStyle: itemStyle,
          providerFingerprint: itemBaseFp,
          glossarySig: itemGlossarySig,
        })
      : profileFp;
    const itemMarkup = item.markupFormat !== undefined ? item.markupFormat : entryMarkupFormat;
    const key = resolveWriteCacheKey({
      profileFp: itemProfileFp,
      normSourceText: item.sourceText,
      rawSourceText: item.rawSourceText,
      legacyText: item.legacyText,
      style: itemStyle,
    });
    const existing = await store.get(key);
    await store.put({
      key,
      model: extractModelFromProviderFingerprint(itemBaseFp, modelName),
      providerFingerprint: itemProfileFp,
      effectiveStyle: itemStyle,
      baseProviderFingerprint: itemBaseFp,
      glossarySig: itemGlossarySig,
      sourceText: item.sourceText,
      translation: item.translation,
      ...(itemMarkup ? { markupFormat: itemMarkup } : {}),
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
 * Serialized preparation step (runs inside `runSerializedProfileOp`; model HTTP calls stay OUTSIDE):
 * 1. Re-reads committed settings and reconciles cacheMeta monotonically.
 * 2. Validates optional originating-intent expectations (`expectedPageUrl`, `expectedProviderFingerprint`,
 *    `expectedProfileGeneration`, `translationStyle`) BEFORE admitting paid inference (`F-005`).
 * 3. Captures epoch/generation snapshot and resolves page-scoped cache hits + markup provenance.
 */
export async function prepareBatchTranslation(params: {
  texts: string[];
  legacyTexts?: Array<string | undefined>;
  pageUrl: string;
  pageTitle?: string;
  provider: ProviderConfig;
  translationStyle?: TranslationStyle;
  bypassCache: boolean;
  expectedPageUrl?: string;
  expectedProviderFingerprint?: string;
  expectedProfileGeneration?: number;
  glossaryRevision?: number;
  inferredTermSnapshot?: InferredTermSnapshot;
  articleDomain?: GlossaryDomain;
  navigationGeneration?: number;
  senderDocKey?: string;
  signal?: AbortSignal;
}): Promise<PreparedBatchTranslation | null> {
  return runSerializedProfileOp(async () => {
    if (params.signal?.aborted) return null;

    const reconciled = await reconcileActiveProfileMetaLocked().catch(() => null);
    if (params.signal?.aborted) return null;

    const pageStyleBinding: ResolvedPageStyleBinding = reconciled
      ? resolvePageStyleBinding(reconciled.settings, params.pageUrl)
      : {
          style: normalizeTranslationStyle(params.translationStyle),
          styleScope: 'global',
          updatedAt: 0,
          siteKey: params.pageUrl ? normalizeSitePreferenceKey(params.pageUrl) : '',
          articleKey: params.pageUrl ? normalizeArticlePreferenceKey(params.pageUrl) : '',
        };
    const resolvedStyle: TranslationStyle = normalizeTranslationStyle(
      params.translationStyle ?? pageStyleBinding.style,
    );
    const hasScopedIntent =
      params.expectedPageUrl !== undefined ||
      params.expectedProviderFingerprint !== undefined ||
      params.expectedProfileGeneration !== undefined;

    if (hasScopedIntent) {
      const makeRejectedResult = (
        rejectedCode: 'PAGE_MISMATCH' | 'PROFILE_MISMATCH',
        rejectedError: string,
      ): PreparedBatchTranslation => ({
        epochSnap: null,
        translationStyle: resolvedStyle,
        cachedMap: {},
        markupFormats: {},
        effectiveStyles: {},
        legacyFlags: {},
        resolvedIdentities: {},
        hitKeys: [],
        hitCount: 0,
        savedEstimatedTokens: 0,
        finalTranslations: new Array(params.texts.length).fill(''),
        finalMarkupFormats: new Array(params.texts.length).fill(undefined),
        missingIndices: [],
        missingTexts: [],
        missingLegacyTexts: [],
        glossaryRevision: 0,
        glossarySigs: {},
        confirmedTermsByIndex: {},
        matchedTerms: [],
        articleDomain: params.articleDomain ?? 'general',
        rejectedCode,
        rejectedError,
      });

      if (params.expectedPageUrl !== undefined) {
        const expectedNorm = normalizePageUrl(params.expectedPageUrl);
        const authoritativeNorm = normalizePageUrl(params.pageUrl);
        if (!expectedNorm || expectedNorm !== authoritativeNorm) {
          return makeRejectedResult('PAGE_MISMATCH', '当前页面已切换，请重试。');
        }
      }

      if (!reconciled) {
        return makeRejectedResult('PROFILE_MISMATCH', '当前翻译配置已变更，请重试。');
      }

      const styleMatches =
        params.translationStyle === undefined ||
        params.translationStyle === pageStyleBinding.style;
      const publicFp = makePublicProviderFingerprint(reconciled.provider);
      const providerMatches =
        params.expectedProviderFingerprint === undefined ||
        params.expectedProviderFingerprint === reconciled.activeBaseFp ||
        params.expectedProviderFingerprint === publicFp;
      const genMatches =
        params.expectedProfileGeneration === undefined ||
        params.expectedProfileGeneration === reconciled.settings.profileGeneration;

      if (!styleMatches || !providerMatches || !genMatches) {
        return makeRejectedResult('PROFILE_MISMATCH', '当前翻译配置已变更，请重试。');
      }
    }

    const rawEpochSnap = await getCacheEpochSnapshot(params.pageUrl, resolvedStyle).catch(() => null);
    if (params.signal?.aborted) return null;

    const glossaryMeta = await resolveBatchGlossaryMetadata({
      texts: params.texts,
      pageUrl: params.pageUrl,
      pageTitle: params.pageTitle,
      style: resolvedStyle,
      inferredTermSnapshot: params.inferredTermSnapshot,
      articleDomain: params.articleDomain,
    });
    if (params.signal?.aborted) return null;

    const navGen =
      params.navigationGeneration ?? params.inferredTermSnapshot?.navigationGeneration ?? 0;
    const revKey = makeRevisionRegistryKey(params.senderDocKey, params.pageUrl, navGen);
    const prevObserved = getObservedDocRevisions(revKey);
    const submittedInferredRev = params.inferredTermSnapshot?.inferredRevision;
    const submittedGlossaryRev = params.glossaryRevision;
    const latestGlossaryRev = Math.max(
      prevObserved?.glossaryRevision ?? 0,
      glossaryMeta.glossaryRevision,
    );
    const staleRevisionObserved = Boolean(
      (prevObserved &&
        submittedInferredRev !== undefined &&
        submittedInferredRev < prevObserved.inferredRevision) ||
        (submittedGlossaryRev !== undefined && submittedGlossaryRev < latestGlossaryRev),
    );
    recordObservedDocRevisions(revKey, {
      inferredRevision: submittedInferredRev ?? 0,
      glossaryRevision: Math.max(glossaryMeta.glossaryRevision, submittedGlossaryRev ?? 0),
    });

    const epochSnap: CacheEpochSnapshot | null = rawEpochSnap
      ? {
          ...rawEpochSnap,
          ...(reconciled
            ? {
                startProviderConfigGeneration: reconciled.activeProviderConfigGeneration,
                startPreferenceGeneration: reconciled.activePreferenceGeneration,
                startGlobalPreferenceGeneration: reconciled.activeGlobalPreferenceGeneration,
                startScopedPreferenceClearEpoch: reconciled.activeScopedPreferenceClearEpoch,
                ...(pageStyleBinding.siteKey
                  ? {
                      startSitePreferenceKey: pageStyleBinding.siteKey,
                      startSitePreferenceGeneration:
                        reconciled.sitePreferenceGenerations[pageStyleBinding.siteKey] ?? 0,
                    }
                  : {}),
                ...(pageStyleBinding.articleKey
                  ? {
                      startArticlePreferenceKey: pageStyleBinding.articleKey,
                      startArticlePreferenceGeneration:
                        reconciled.articlePreferenceGenerations[pageStyleBinding.articleKey] ?? 0,
                    }
                  : {}),
              }
            : {}),
          startStyleScope: pageStyleBinding.styleScope,
          startScopedStyle: resolvedStyle,
          startScopedUpdatedAt: pageStyleBinding.updatedAt,
          ...(staleRevisionObserved ? { staleRevisionObserved: true } : {}),
        }
      : null;

    let cachedMap: Record<number, string> = {};
    let markupFormats: Record<number, TranslationMarkupFormat | undefined> = {};
    let effectiveStyles: Record<number, TranslationStyle> = {};
    let legacyFlags: Record<number, boolean> = {};
    let resolvedIdentities: Record<number, ResolvedTranslationIdentity> = {};
    let hitKeys: string[] = [];
    let hitCount = 0;

    if (!params.bypassCache && !staleRevisionObserved) {
      const providerWithStyle: ProviderKeyInfo = {
        ...params.provider,
        translationStyle: resolvedStyle,
      };
      const lookup = await getPageScopedCachedTranslations({
        pageUrl: params.pageUrl,
        provider: providerWithStyle,
        texts: params.texts,
        legacyTexts: params.legacyTexts,
        glossarySigs: glossaryMeta.glossarySigs,
        restrictToPageKeys: false,
      }).catch(() => ({
        translations: {} as Record<number, string>,
        markupFormats: {} as Record<number, TranslationMarkupFormat | undefined>,
        effectiveStyles: {} as Record<number, TranslationStyle>,
        legacyFlags: {} as Record<number, boolean>,
        resolvedIdentities: {} as Record<number, ResolvedTranslationIdentity>,
        hitKeys: [] as string[],
        hitCount: 0,
        matchesActiveProvider: true,
      }));
      if (params.signal?.aborted) return null;
      cachedMap = lookup.translations;
      markupFormats = lookup.markupFormats;
      effectiveStyles = lookup.effectiveStyles;
      legacyFlags = lookup.legacyFlags;
      resolvedIdentities = lookup.resolvedIdentities;
      hitKeys = lookup.hitKeys;
      hitCount = lookup.hitCount;
    }

    const savedEstimatedTokens = computeSavedEstimatedTokens(params.texts, cachedMap);
    const finalTranslations: string[] = new Array(params.texts.length).fill('');
    const finalMarkupFormats: Array<TranslationMarkupFormat | undefined> = new Array(
      params.texts.length,
    ).fill(undefined);
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];
    const missingLegacyTexts: Array<string | undefined> = [];

    for (let i = 0; i < params.texts.length; i++) {
      const cached = cachedMap[i];
      if (cached) {
        finalTranslations[i] = cached;
        finalMarkupFormats[i] = markupFormats[i];
      } else {
        missingIndices.push(i);
        missingTexts.push(params.texts[i]);
        missingLegacyTexts.push(params.legacyTexts?.[i]);
      }
    }

    return {
      epochSnap,
      translationStyle: resolvedStyle,
      cachedMap,
      markupFormats,
      effectiveStyles,
      legacyFlags,
      resolvedIdentities,
      hitKeys,
      hitCount,
      savedEstimatedTokens,
      finalTranslations,
      finalMarkupFormats,
      missingIndices,
      missingTexts,
      missingLegacyTexts,
      glossaryRevision: glossaryMeta.glossaryRevision,
      glossarySigs: glossaryMeta.glossarySigs,
      confirmedTermsByIndex: glossaryMeta.confirmedTermsByIndex,
      matchedTerms: glossaryMeta.matchedTerms,
      articleDomain: glossaryMeta.articleDomain,
    };
  });
}

/**
 * Serialized final cache commit (`runSerializedProfileOp`):
 * Re-reads committed settings, reconciles cacheMeta monotonically, verifies profile + generation,
 * enforces per-entry glossary fencing when `glossaryRevision` changed mid-flight,
 * and commits atomically inside IDB. Refuses writes fail-closed whenever snapshot or settings read fails.
 */
export async function commitBatchCache(params: {
  pageUrl: string;
  pageTitle: string;
  provider: ProviderConfig;
  translationStyle?: TranslationStyle;
  hitKeys: string[];
  newEntries: Array<{
    sourceText: string;
    translation: string;
    legacyText?: string;
    resolvedIdentity?: ResolvedTranslationIdentity;
    markupFormat?: TranslationMarkupFormat;
  }>;
  bypassCache: boolean;
  epochSnap: CacheEpochSnapshot | null;
  startGlossaryRevision?: number;
  clientGlossaryRevision?: number;
  inferredTermSnapshot?: InferredTermSnapshot;
  articleDomain?: GlossaryDomain;
  navigationGeneration?: number;
  senderDocKey?: string;
}): Promise<boolean> {
  if (!params.epochSnap || params.epochSnap.staleRevisionObserved) {
    return false;
  }

  const style: TranslationStyle = normalizeTranslationStyle(params.translationStyle);
  const batchBaseFp = makeProviderFingerprint(params.provider);
  const providerWithStyle: ProviderKeyInfo = {
    ...params.provider,
    translationStyle: style,
  };

  return runSerializedProfileOp(async () => {
    const reconciled = await reconcileActiveProfileMetaLocked().catch(() => null);
    if (!reconciled) {
      return false;
    }

    if (reconciled.activeBaseFp !== batchBaseFp) {
      return false;
    }

    if (
      params.epochSnap!.startProviderConfigGeneration !== undefined &&
      reconciled.activeProviderConfigGeneration !== params.epochSnap!.startProviderConfigGeneration
    ) {
      return false;
    }

    if (
      params.epochSnap!.startScopedPreferenceClearEpoch !== undefined &&
      reconciled.activeScopedPreferenceClearEpoch !==
        params.epochSnap!.startScopedPreferenceClearEpoch
    ) {
      return false;
    }

    if (
      params.epochSnap!.startArticlePreferenceKey &&
      params.epochSnap!.startArticlePreferenceGeneration !== undefined &&
      (reconciled.articlePreferenceGenerations[params.epochSnap!.startArticlePreferenceKey] ??
        0) !== params.epochSnap!.startArticlePreferenceGeneration
    ) {
      return false;
    }

    const currentBinding = resolvePageStyleBinding(reconciled.settings, params.pageUrl);
    const startScope = params.epochSnap!.startStyleScope;
    const isGlobalScoped = startScope !== 'article' && startScope !== 'site';

    if (
      startScope !== 'article' &&
      params.epochSnap!.startSitePreferenceKey &&
      params.epochSnap!.startSitePreferenceGeneration !== undefined &&
      (currentBinding.siteKey !== params.epochSnap!.startSitePreferenceKey ||
        (reconciled.sitePreferenceGenerations[params.epochSnap!.startSitePreferenceKey] ?? 0) !==
          params.epochSnap!.startSitePreferenceGeneration)
    ) {
      return false;
    }

    if (
      isGlobalScoped &&
      params.epochSnap!.startGlobalPreferenceGeneration !== undefined &&
      reconciled.activeGlobalPreferenceGeneration !==
        params.epochSnap!.startGlobalPreferenceGeneration
    ) {
      return false;
    }

    if (startScope === 'article' || startScope === 'site') {
      if (
        currentBinding.styleScope !== startScope ||
        currentBinding.style !== style ||
        (params.epochSnap!.startScopedUpdatedAt !== undefined &&
          currentBinding.updatedAt !== params.epochSnap!.startScopedUpdatedAt)
      ) {
        return false;
      }
    } else {
      if (startScope === 'global' && currentBinding.styleScope !== 'global') {
        return false;
      }
      if (
        reconciled.activeProfileGeneration !== params.epochSnap!.startProfileGeneration ||
        reconciled.activeStyle !== style
      ) {
        return false;
      }
    }

    const navGen =
      params.navigationGeneration ?? params.inferredTermSnapshot?.navigationGeneration ?? 0;
    const revKey = makeRevisionRegistryKey(params.senderDocKey, params.pageUrl, navGen);
    const prevObserved = getObservedDocRevisions(revKey);
    const submittedInferredRev = params.inferredTermSnapshot?.inferredRevision;
    const submittedGlossaryRev = params.clientGlossaryRevision ?? params.startGlossaryRevision;
    if (prevObserved) {
      if (
        submittedInferredRev !== undefined &&
        submittedInferredRev < prevObserved.inferredRevision
      ) {
        return false;
      }
      if (
        submittedGlossaryRev !== undefined &&
        submittedGlossaryRev < prevObserved.glossaryRevision
      ) {
        return false;
      }
    }

    let effectiveEntries = params.newEntries;
    let effectiveGlossaryRevision = params.startGlossaryRevision;
    if (params.startGlossaryRevision !== undefined) {
      const latestSnapshot = await getGlossarySnapshotForPage(params.pageUrl || undefined).catch(
        () => null,
      );
      if (!latestSnapshot) {
        return false;
      }
      if (latestSnapshot.glossaryRevision !== params.startGlossaryRevision) {
        const siteOrigin = resolveHttpSiteOrigin(params.pageUrl);
        effectiveEntries = params.newEntries.filter((entry) => {
          const entryStyle = entry.resolvedIdentity
            ? normalizeTranslationStyle(entry.resolvedIdentity.effectiveStyle)
            : style;
          const latestSig = resolveEffectiveGlossaryForText({
            text: entry.sourceText,
            userEntries: latestSnapshot.entries,
            inferredTerms: params.inferredTermSnapshot?.terms,
            pageUrl: params.pageUrl,
            siteOrigin,
            domain: params.articleDomain,
            includeBuiltinDomain: entryStyle === 'professional',
          }).glossarySig;
          return latestSig === (entry.resolvedIdentity?.glossarySig ?? '');
        });
        effectiveGlossaryRevision = latestSnapshot.glossaryRevision;
        if (effectiveEntries.length === 0 && params.hitKeys.length === 0) {
          return false;
        }
      }
    }

    recordObservedDocRevisions(revKey, {
      inferredRevision: submittedInferredRev ?? 0,
      glossaryRevision: Math.max(effectiveGlossaryRevision ?? 0, submittedGlossaryRev ?? 0),
    });

    if (params.pageUrl) {
      const atomicRes = await commitBatchTranslationsAtomic({
        pageUrl: params.pageUrl,
        pageTitle: params.pageTitle,
        provider: providerWithStyle,
        hitKeys: params.hitKeys,
        newEntries: effectiveEntries,
        bypassCache: params.bypassCache,
        startGlobalClearVersion: params.epochSnap!.startGlobalClearVersion,
        startNextEpoch: params.epochSnap!.startNextEpoch,
        startPageEpoch: params.epochSnap!.startPageEpoch,
        startStyleEpoch: params.epochSnap!.startStyleEpoch,
        ...(isGlobalScoped
          ? { startProfileGeneration: params.epochSnap!.startProfileGeneration }
          : {}),
        ...(params.epochSnap!.startProviderConfigGeneration !== undefined
          ? {
              expectedProviderConfigGeneration: params.epochSnap!.startProviderConfigGeneration,
            }
          : {}),
        ...(params.epochSnap!.startScopedPreferenceClearEpoch !== undefined
          ? {
              expectedScopedPreferenceClearEpoch:
                params.epochSnap!.startScopedPreferenceClearEpoch,
            }
          : {}),
        ...(isGlobalScoped && params.epochSnap!.startGlobalPreferenceGeneration !== undefined
          ? {
              expectedGlobalPreferenceGeneration:
                params.epochSnap!.startGlobalPreferenceGeneration,
            }
          : {}),
        ...(startScope !== 'article' &&
        params.epochSnap!.startSitePreferenceKey &&
        params.epochSnap!.startSitePreferenceGeneration !== undefined
          ? {
              expectedSitePreferenceKey: params.epochSnap!.startSitePreferenceKey,
              expectedSitePreferenceGeneration: params.epochSnap!.startSitePreferenceGeneration,
            }
          : {}),
        ...(params.epochSnap!.startArticlePreferenceKey &&
        params.epochSnap!.startArticlePreferenceGeneration !== undefined
          ? {
              expectedArticlePreferenceKey: params.epochSnap!.startArticlePreferenceKey,
              expectedArticlePreferenceGeneration:
                params.epochSnap!.startArticlePreferenceGeneration,
            }
          : {}),
        startProviderFingerprint: params.epochSnap!.existingProviderFingerprint,
        ...(effectiveGlossaryRevision !== undefined
          ? { startGlossaryRevision: effectiveGlossaryRevision }
          : {}),
        reconcileGlossaryFence:
          effectiveGlossaryRevision !== undefined &&
          effectiveGlossaryRevision !== params.startGlossaryRevision,
        markupFormat: 'v1-hl',
      }).catch(() => ({ committed: false, cachedKeysCount: 0 }));
      return atomicRes.committed;
    }

    if (effectiveEntries.length > 0) {
      return putProviderScopedCacheEntries(
        providerWithStyle,
        effectiveEntries,
        params.epochSnap!.startGlobalClearVersion,
        Date.now(),
        {
          ...(isGlobalScoped
            ? { startProfileGeneration: params.epochSnap!.startProfileGeneration }
            : {}),
          ...(params.epochSnap!.startProviderConfigGeneration !== undefined
            ? {
                expectedProviderConfigGeneration: params.epochSnap!.startProviderConfigGeneration,
              }
            : {}),
          ...(params.epochSnap!.startScopedPreferenceClearEpoch !== undefined
            ? {
                expectedScopedPreferenceClearEpoch:
                  params.epochSnap!.startScopedPreferenceClearEpoch,
              }
            : {}),
          ...(isGlobalScoped && params.epochSnap!.startGlobalPreferenceGeneration !== undefined
            ? {
                expectedGlobalPreferenceGeneration:
                  params.epochSnap!.startGlobalPreferenceGeneration,
              }
            : {}),
          ...(effectiveGlossaryRevision !== undefined
            ? { startGlossaryRevision: effectiveGlossaryRevision }
            : {}),
          markupFormat: 'v1-hl',
        },
      ).catch(() => false);
    }
    return false;
  });
}

export { makeProviderFingerprint };
