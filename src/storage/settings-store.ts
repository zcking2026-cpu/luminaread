import {
  DEFAULT_COST_BUDGET_CONFIG,
  DEFAULT_PUBLIC_SETTINGS,
  isValidTranslationStyle,
  LEGACY_SETTINGS_STORAGE_KEY,
  MAX_BUDGET_WARN_RATIO,
  MIN_BUDGET_WARN_RATIO,
  normalizeTranslationStyle,
  PUBLIC_SETTINGS_STORAGE_KEY,
  type AdminSettingsView,
  type ApiKeyAction,
  type BilingualStyle,
  type ContentPublicSettings,
  type CostBudgetConfig,
  type PreferenceScope,
  type PreferredPageTranslationMode,
  type ProviderConfig,
  type ProviderType,
  type PublicProviderConfig,
  type PublicProviderPatch,
  type PublicSettings,
  type PublicSettingsPatch,
  type ScopedTranslationPreference,
  type Settings,
  type SiteAutoAttachSettings,
  type ThemePreference,
  type TranslationStyle,
  type UnpricedBudgetPolicy,
} from '../shared/types/settings';
import { isValidModelPrice, type ModelPrice } from '../shared/utils/pricing';
import {
  makeProviderFingerprint,
  makeTranslationCacheProfile,
  normalizePageUrl,
} from '../shared/utils/url';
import {
  MAX_BUDGET_LIMIT_TOKENS,
  MAX_BUDGET_LIMIT_USD,
  MAX_CUSTOM_MODEL_PRICING,
  MAX_HIDDEN_DOCK_DOMAINS,
  MAX_MUTED_DOMAINS,
  MAX_SITE_AUTO_ATTACH_ORIGINS,
} from '../shared/validation/limits';
import {
  normalizeOriginPattern,
  sanitizeHttpUrl,
  validateLlmBaseUrl,
} from '../shared/validation/url-security';
import { getDb } from './db';
import {
  getLatestSecretRevision,
  getSecretRevision,
  maskApiKeyHint,
  migrateLegacySecretsStage,
  pruneSecretRevisions,
  resetSecretVaultForTest,
  stageSecretRevision,
  verifyAndReadSecret,
  type LegacySecretMigrationEntry,
  type SecretSlot,
  type StoredSecretRevision,
} from './secret-vault';

const MIN_DOCK_TOP_RATIO = 0.08;
const MAX_DOCK_TOP_RATIO = 0.9;
const MAX_DOMAIN_LENGTH = 253;
const MAX_SITE_PREFERENCES = 200;
const MAX_ARTICLE_PREFERENCES = 300;
const MAX_SITE_PREFERENCE_GENERATIONS = 400;
const MAX_ARTICLE_PREFERENCE_GENERATIONS = 600;
const MAX_SITE_KEY_LENGTH = 512;
const MAX_ARTICLE_KEY_LENGTH = 2048;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SCOPED_PREFERENCE_META_KEY = 'scoped_preferences';

export interface ScopedPreferenceMetaRecord {
  id: string;
  nextEpoch: number;
  globalClearVersion: number;
  globalPreferenceGeneration: number;
  scopedPreferenceClearEpoch: number;
  sitePreferenceGenerations: Record<string, number>;
  articlePreferenceGenerations: Record<string, number>;
}

const DEFAULT_FAST_PUBLIC_PROVIDER: PublicProviderConfig = {
  id: 'fast',
  name: '快速翻译模型',
  type: 'openai-compatible',
  baseUrl: '',
  model: '',
  stripOriginHeader: false,
  hasApiKey: false,
  apiKeyHint: '',
  credentialRevision: 0,
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

interface AccessLevelCapableStorage {
  setAccessLevel?: (accessOptions: {
    accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  }) => Promise<void>;
}

export type ResolveRuntimeProviderResult =
  | { ok: true; provider: ProviderConfig | null }
  | { ok: false; code: 'CREDENTIAL_MISMATCH' | 'INVALID_URL'; error: string };

export type ResolveDiagnosticProviderResult =
  | { ok: true; provider: ProviderConfig }
  | { ok: false; code: 'CREDENTIAL_MISMATCH' | 'INVALID_URL'; error: string };

let profileOpQueue: Promise<unknown> = Promise.resolve();
let initPromise: Promise<{ storageAccessRestricted: boolean }> | null = null;
let initializedStorageRef: chrome.storage.LocalStorageArea | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getChromeLocalStorage(): chrome.storage.LocalStorageArea | null {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return chrome.storage.local;
  }
  return null;
}

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Deterministic, opaque provider fingerprint that never exposes raw baseUrl
 * (e.g. internal LAN or private gateway URLs) to untrusted content scripts.
 */
export function makePublicProviderFingerprint(
  provider: Pick<PublicProviderConfig, 'type' | 'baseUrl' | 'model'>,
): string {
  const canonical = makeProviderFingerprint(provider);
  return `fp:${sha256HexSync(canonical).slice(0, 32)}`;
}

function deriveActiveModelLabel(
  provider: Pick<PublicProviderConfig, 'model' | 'name'>,
): string {
  return provider.model.trim() || provider.name.trim() || '未配置模型';
}

function deriveBoundOrigin(baseUrl: string): string {
  const validated = validateLlmBaseUrl(baseUrl);
  if (validated.ok) {
    return validated.origin;
  }
  try {
    const parsed = new URL(baseUrl.trim());
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function clampDockTopRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_PUBLIC_SETTINGS.floatingDockTopRatio;
  }
  return Math.min(MAX_DOCK_TOP_RATIO, Math.max(MIN_DOCK_TOP_RATIO, value));
}

function sanitizeNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function sanitizeTheme(value: unknown): ThemePreference {
  if (value === 'light' || value === 'dark' || value === 'system') {
    return value;
  }
  return DEFAULT_PUBLIC_SETTINGS.theme;
}

function sanitizeBilingualStyle(value: unknown): BilingualStyle {
  if (value === 'bordered' || value === 'subtle') {
    return value;
  }
  return DEFAULT_PUBLIC_SETTINGS.bilingualStyle;
}

function sanitizePreferredTranslationMode(value: unknown): PreferredPageTranslationMode {
  if (value === 'chinese' || value === 'bilingual' || value === 'annotated') {
    return value;
  }
  return DEFAULT_PUBLIC_SETTINGS.preferredTranslationMode;
}

function isValidPreferredTranslationMode(value: unknown): value is PreferredPageTranslationMode {
  return value === 'chinese' || value === 'bilingual' || value === 'annotated';
}

export function normalizeSitePreferenceKey(rawKey: string): string {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed) return '';

  if (trimmed.includes('://')) {
    const safeUrl = sanitizeHttpUrl(trimmed);
    if (!safeUrl) return '';
    try {
      const parsed = new URL(safeUrl);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin === 'null'
      ) {
        return '';
      }
      const origin = parsed.origin.toLowerCase();
      if (
        !origin ||
        origin.length > MAX_SITE_KEY_LENGTH ||
        FORBIDDEN_RECORD_KEYS.has(origin) ||
        FORBIDDEN_RECORD_KEYS.has(parsed.hostname.toLowerCase())
      ) {
        return '';
      }
      return origin;
    } catch {
      return '';
    }
  }

  // Legacy bare-hostname fallback (without scheme, port, path, query, or auth)
  if (
    trimmed.length > MAX_DOMAIN_LENGTH ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    trimmed.includes(':') ||
    /\s/.test(trimmed)
  ) {
    return '';
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    const host = parsed.hostname.trim().toLowerCase();
    if (
      !host ||
      host.length > MAX_DOMAIN_LENGTH ||
      FORBIDDEN_RECORD_KEYS.has(host) ||
      host !== trimmed.toLowerCase()
    ) {
      return '';
    }
    return host;
  } catch {
    return '';
  }
}

export function normalizeArticlePreferenceKey(rawKey: string): string {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed || trimmed.length > MAX_ARTICLE_KEY_LENGTH) return '';
  const safeUrl = sanitizeHttpUrl(trimmed);
  if (!safeUrl) return '';
  const normalized = normalizePageUrl(safeUrl);
  if (!normalized || normalized.length > MAX_ARTICLE_KEY_LENGTH || FORBIDDEN_RECORD_KEYS.has(normalized)) {
    return '';
  }
  return normalized;
}

export interface MatchedSitePreference {
  key: string;
  pref: ScopedTranslationPreference;
  originKey: string;
  legacyHostKey: string;
}

export function resolveMatchedSitePreference(
  sitePreferences: Record<string, ScopedTranslationPreference> | undefined,
  rawUrlOrHost?: string,
): MatchedSitePreference | null {
  if (!rawUrlOrHost) return null;
  const originKey = normalizeSitePreferenceKey(rawUrlOrHost);
  const legacyHostKey = extractHostnameForMatching(rawUrlOrHost);

  if (
    originKey &&
    sitePreferences &&
    Object.prototype.hasOwnProperty.call(sitePreferences, originKey)
  ) {
    const pref = sitePreferences[originKey];
    if (pref) {
      return { key: originKey, pref, originKey, legacyHostKey };
    }
  }

  if (
    legacyHostKey &&
    legacyHostKey !== originKey &&
    sitePreferences &&
    Object.prototype.hasOwnProperty.call(sitePreferences, legacyHostKey)
  ) {
    const pref = sitePreferences[legacyHostKey];
    if (pref) {
      return { key: legacyHostKey, pref, originKey, legacyHostKey };
    }
  }

  return null;
}

function boundPreferenceGenerationMap(
  map: Record<string, number>,
  activePrefs: Record<string, ScopedTranslationPreference> | undefined,
  maxEntries: number,
  priorityKeys?: ReadonlySet<string>,
): { bounded: Record<string, number>; prunedEvictions: boolean } {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) {
    return { bounded: map, prunedEvictions: false };
  }

  const activeSet = new Set(Object.keys(activePrefs ?? {}));
  const keptOrder: string[] = [];
  const tombstoneKeys: string[] = [];

  for (const key of keys) {
    if (activeSet.has(key) || priorityKeys?.has(key)) {
      keptOrder.push(key);
    } else {
      tombstoneKeys.push(key);
    }
  }

  const remainingSlots = Math.max(0, maxEntries - keptOrder.length);
  const droppedTombstones = Math.max(0, tombstoneKeys.length - remainingSlots);
  const keptTombstones = remainingSlots > 0 ? tombstoneKeys.slice(-remainingSlots) : [];
  const keepSet = new Set<string>([...keptOrder.slice(0, maxEntries), ...keptTombstones]);

  const bounded: Record<string, number> = {};
  for (const key of keys) {
    if (keepSet.has(key)) {
      bounded[key] = map[key];
    }
  }

  return { bounded, prunedEvictions: droppedTombstones > 0 };
}

function sanitizePreferenceGenerationMap(
  raw: unknown,
  kind: 'site' | 'article',
  activePrefs: Record<string, ScopedTranslationPreference> | undefined,
  maxEntries: number,
): Record<string, number> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const clean: Record<string, number> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) continue;
    const normalizedKey =
      kind === 'site'
        ? normalizeSitePreferenceKey(rawKey)
        : normalizeArticlePreferenceKey(rawKey);
    if (!normalizedKey) continue;
    clean[normalizedKey] = Math.max(clean[normalizedKey] ?? 0, Math.floor(rawVal));
  }
  return boundPreferenceGenerationMap(clean, activePrefs, maxEntries).bounded;
}

function advanceScopedPreferenceGenerations(params: {
  prevPrefs: Record<string, ScopedTranslationPreference> | undefined;
  nextPrefs: Record<string, ScopedTranslationPreference>;
  prevGens: Record<string, number>;
  maxEntries: number;
}): { generations: Record<string, number>; prunedEvictions: boolean; anyChanged: boolean } {
  const prevMap = params.prevPrefs ?? {};
  const nextMap = params.nextPrefs;
  const allKeys = new Set<string>([...Object.keys(prevMap), ...Object.keys(nextMap)]);
  const nextGens: Record<string, number> = { ...params.prevGens };
  let anyChanged = false;

  for (const key of allKeys) {
    const prevEntry = prevMap[key];
    const nextEntry = nextMap[key];
    const changed =
      (prevEntry === undefined) !== (nextEntry === undefined) ||
      prevEntry?.translationStyle !== nextEntry?.translationStyle ||
      prevEntry?.preferredTranslationMode !== nextEntry?.preferredTranslationMode;
    if (changed) {
      const nextVal = (nextGens[key] ?? 0) + 1;
      delete nextGens[key];
      nextGens[key] = nextVal;
      anyChanged = true;
    }
  }

  const { bounded, prunedEvictions } = boundPreferenceGenerationMap(
    nextGens,
    nextMap,
    params.maxEntries,
  );
  return { generations: bounded, prunedEvictions, anyChanged };
}

export function mergeScopedPreferenceMetaRecord(
  existing: Partial<ScopedPreferenceMetaRecord> | undefined,
  incoming: Pick<
    PublicSettings,
    | 'globalPreferenceGeneration'
    | 'scopedPreferenceClearEpoch'
    | 'sitePreferenceGenerations'
    | 'articlePreferenceGenerations'
  >,
): ScopedPreferenceMetaRecord {
  const mergedSite: Record<string, number> = {
    ...(existing?.sitePreferenceGenerations ?? {}),
  };
  const incomingSiteKeys = new Set<string>();
  for (const [key, val] of Object.entries(incoming.sitePreferenceGenerations ?? {})) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      const nextVal = Math.max(mergedSite[key] ?? 0, Math.floor(val));
      delete mergedSite[key];
      mergedSite[key] = nextVal;
      incomingSiteKeys.add(key);
    }
  }

  const mergedArticle: Record<string, number> = {
    ...(existing?.articlePreferenceGenerations ?? {}),
  };
  const incomingArticleKeys = new Set<string>();
  for (const [key, val] of Object.entries(incoming.articlePreferenceGenerations ?? {})) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      const nextVal = Math.max(mergedArticle[key] ?? 0, Math.floor(val));
      delete mergedArticle[key];
      mergedArticle[key] = nextVal;
      incomingArticleKeys.add(key);
    }
  }

  return {
    id: SCOPED_PREFERENCE_META_KEY,
    nextEpoch: existing?.nextEpoch ?? 0,
    globalClearVersion: existing?.globalClearVersion ?? 0,
    globalPreferenceGeneration: Math.max(
      existing?.globalPreferenceGeneration ?? 0,
      sanitizeNonNegativeInt(incoming.globalPreferenceGeneration, 0),
    ),
    scopedPreferenceClearEpoch: Math.max(
      existing?.scopedPreferenceClearEpoch ?? 0,
      sanitizeNonNegativeInt(incoming.scopedPreferenceClearEpoch, 0),
    ),
    sitePreferenceGenerations: boundPreferenceGenerationMap(
      mergedSite,
      undefined,
      MAX_SITE_PREFERENCE_GENERATIONS,
      incomingSiteKeys,
    ).bounded,
    articlePreferenceGenerations: boundPreferenceGenerationMap(
      mergedArticle,
      undefined,
      MAX_ARTICLE_PREFERENCE_GENERATIONS,
      incomingArticleKeys,
    ).bounded,
  };
}

function sanitizeScopedPreferenceMap(
  raw: unknown,
  kind: 'site' | 'article',
  maxEntries: number,
): Record<string, ScopedTranslationPreference> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const deduped = new Map<string, ScopedTranslationPreference>();
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (!isPlainRecord(rawVal)) continue;
    const normalizedKey =
      kind === 'site'
        ? normalizeSitePreferenceKey(rawKey)
        : normalizeArticlePreferenceKey(rawKey);
    if (!normalizedKey) continue;

    const translationStyle = isValidTranslationStyle(rawVal.translationStyle)
      ? rawVal.translationStyle
      : undefined;
    const preferredTranslationMode = isValidPreferredTranslationMode(rawVal.preferredTranslationMode)
      ? rawVal.preferredTranslationMode
      : undefined;
    if (translationStyle === undefined && preferredTranslationMode === undefined) continue;

    const updatedAt = sanitizeNonNegativeInt(rawVal.updatedAt, 0);
    const entry: ScopedTranslationPreference = {
      ...(translationStyle !== undefined ? { translationStyle } : {}),
      ...(preferredTranslationMode !== undefined ? { preferredTranslationMode } : {}),
      updatedAt,
    };

    const existing = deduped.get(normalizedKey);
    if (!existing || entry.updatedAt >= existing.updatedAt) {
      deduped.set(normalizedKey, entry);
    }
  }

  const entries = Array.from(deduped.entries());
  if (entries.length > maxEntries) {
    entries.sort((a, b) => {
      if (b[1].updatedAt !== a[1].updatedAt) {
        return b[1].updatedAt - a[1].updatedAt;
      }
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    entries.length = maxEntries;
  }

  const clean: Record<string, ScopedTranslationPreference> = {};
  for (const [key, entry] of entries) {
    clean[key] = entry;
  }
  return clean;
}

function areScopedPreferenceMapsEqual(
  a?: Record<string, ScopedTranslationPreference>,
  b?: Record<string, ScopedTranslationPreference>,
): boolean {
  const mapA = a ?? {};
  const mapB = b ?? {};
  const keysA = Object.keys(mapA);
  const keysB = Object.keys(mapB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(mapB, key)) return false;
    const entryA = mapA[key];
    const entryB = mapB[key];
    if (
      entryA?.translationStyle !== entryB?.translationStyle ||
      entryA?.preferredTranslationMode !== entryB?.preferredTranslationMode
    ) {
      return false;
    }
  }
  return true;
}

function sanitizeTranslationStyle(value: unknown): TranslationStyle {
  return isValidTranslationStyle(value) ? value : DEFAULT_PUBLIC_SETTINGS.translationStyle;
}

function sanitizeProviderType(value: unknown, fallback: ProviderType): ProviderType {
  if (value === 'openai-compatible' || value === 'gemini' || value === 'anthropic') {
    return value;
  }
  return fallback;
}

function sanitizeDomainList(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (seen.size >= maxItems) break;
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized && normalized.length <= MAX_DOMAIN_LENGTH) {
        seen.add(normalized);
      }
    }
  }
  return Array.from(seen);
}

function sanitizeCustomModelPricing(raw: unknown): Record<string, ModelPrice> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const clean: Record<string, ModelPrice> = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (count >= MAX_CUSTOM_MODEL_PRICING) break;
    const trimmedKey = key.trim();
    if (!trimmedKey || FORBIDDEN_RECORD_KEYS.has(trimmedKey)) continue;
    if (isValidModelPrice(val)) {
      clean[trimmedKey] = {
        inputPerMillionUsd: val.inputPerMillionUsd,
        outputPerMillionUsd: val.outputPerMillionUsd,
        ...(val.cachedInputPerMillionUsd !== undefined
          ? { cachedInputPerMillionUsd: val.cachedInputPerMillionUsd }
          : {}),
        ...(val.cacheCreationPerMillionUsd !== undefined
          ? { cacheCreationPerMillionUsd: val.cacheCreationPerMillionUsd }
          : {}),
        ...(val.reasoningPerMillionUsd !== undefined
          ? { reasoningPerMillionUsd: val.reasoningPerMillionUsd }
          : {}),
      };
      count += 1;
    }
  }
  return clean;
}

function sanitizeSiteAutoAttach(raw: unknown): SiteAutoAttachSettings {
  if (!isPlainRecord(raw)) {
    return { allSites: false, origins: [] };
  }
  const allSites = typeof raw.allSites === 'boolean' ? raw.allSites : false;
  const origins: string[] = [];
  if (Array.isArray(raw.origins)) {
    const seen = new Set<string>();
    for (const item of raw.origins) {
      if (seen.size >= MAX_SITE_AUTO_ATTACH_ORIGINS) break;
      if (typeof item !== 'string') continue;
      const pattern = normalizeOriginPattern(item);
      if (pattern && !seen.has(pattern)) {
        seen.add(pattern);
        origins.push(pattern);
      }
    }
  }
  return { allSites, origins };
}

function sanitizeBudgetUsdCap(value: unknown, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_BUDGET_LIMIT_USD
  ) {
    return value;
  }
  return null;
}

function sanitizeBudgetTokensCap(value: unknown, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_BUDGET_LIMIT_TOKENS
  ) {
    return value;
  }
  return null;
}

function sanitizeBudgetWarnRatio(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_BUDGET_WARN_RATIO, Math.max(MIN_BUDGET_WARN_RATIO, value));
}

function sanitizeUnpricedBudgetPolicy(
  value: unknown,
  fallback: UnpricedBudgetPolicy,
): UnpricedBudgetPolicy {
  if (value === 'allow_with_token_limit' || value === 'block_when_usd_cap_set') {
    return value;
  }
  return fallback;
}

function sanitizeBudgetConfig(
  raw: unknown,
  fallback: CostBudgetConfig = DEFAULT_COST_BUDGET_CONFIG,
): CostBudgetConfig {
  if (!isPlainRecord(raw)) {
    return { ...fallback };
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    dailyLimitUsd: sanitizeBudgetUsdCap(raw.dailyLimitUsd, fallback.dailyLimitUsd),
    perPageLimitUsd: sanitizeBudgetUsdCap(raw.perPageLimitUsd, fallback.perPageLimitUsd),
    dailyLimitTokens: sanitizeBudgetTokensCap(raw.dailyLimitTokens, fallback.dailyLimitTokens),
    perPageLimitTokens: sanitizeBudgetTokensCap(
      raw.perPageLimitTokens,
      fallback.perPageLimitTokens,
    ),
    warnRatio: sanitizeBudgetWarnRatio(raw.warnRatio, fallback.warnRatio),
    hardBlockOnExceed:
      typeof raw.hardBlockOnExceed === 'boolean'
        ? raw.hardBlockOnExceed
        : fallback.hardBlockOnExceed,
    unpricedPolicy: sanitizeUnpricedBudgetPolicy(raw.unpricedPolicy, fallback.unpricedPolicy),
  };
}

function applyLegacyMagpieMigration<T extends { id: string; name: string; baseUrl: string; model: string }>(
  provider: T,
): T {
  // Migrate initial placeholder local-magpie (8000 / sol6.2) to actual local Magpie (3425 / codex/gpt-6.2-sol)
  if (
    provider.id === 'local-magpie' &&
    provider.baseUrl === 'http://127.0.0.1:8000/v1' &&
    provider.model === 'sol6.2'
  ) {
    return {
      ...provider,
      baseUrl: DEFAULT_PUBLIC_SETTINGS.primaryProvider.baseUrl,
      model: DEFAULT_PUBLIC_SETTINGS.primaryProvider.model,
      name: DEFAULT_PUBLIC_SETTINGS.primaryProvider.name,
    };
  }
  return provider;
}

function sanitizePublicProvider(
  raw: unknown,
  fallback: PublicProviderConfig,
  isPrimary: boolean,
): PublicProviderConfig {
  const src = isPlainRecord(raw) ? raw : {};
  const id = typeof src.id === 'string' ? src.id.trim().slice(0, 128) : fallback.id;
  const name = typeof src.name === 'string' ? src.name.slice(0, 200) : fallback.name;
  const type = sanitizeProviderType(src.type, fallback.type);
  const baseUrl =
    typeof src.baseUrl === 'string' ? src.baseUrl.trim().slice(0, 2048) : fallback.baseUrl;
  const model = typeof src.model === 'string' ? src.model.trim().slice(0, 256) : fallback.model;
  const stripOriginHeader =
    typeof src.stripOriginHeader === 'boolean'
      ? src.stripOriginHeader
      : fallback.stripOriginHeader;
  const hasApiKey = typeof src.hasApiKey === 'boolean' ? src.hasApiKey : fallback.hasApiKey;
  const apiKeyHint =
    hasApiKey && typeof src.apiKeyHint === 'string' ? src.apiKeyHint.slice(0, 32) : '';
  const credentialRevision = sanitizeNonNegativeInt(
    src.credentialRevision,
    fallback.credentialRevision,
  );

  const sanitized: PublicProviderConfig = {
    id,
    name,
    type,
    baseUrl,
    model,
    stripOriginHeader,
    hasApiKey,
    apiKeyHint,
    credentialRevision,
  };

  return isPrimary ? applyLegacyMagpieMigration(sanitized) : sanitized;
}

function mergeProviderNonSecretPatch(
  base: PublicProviderConfig,
  patch: PublicProviderPatch,
  isPrimary: boolean,
): PublicProviderConfig {
  const merged: PublicProviderConfig = {
    id: typeof patch.id === 'string' ? patch.id.trim().slice(0, 128) : base.id,
    name: typeof patch.name === 'string' ? patch.name.slice(0, 200) : base.name,
    type: patch.type !== undefined ? sanitizeProviderType(patch.type, base.type) : base.type,
    baseUrl:
      typeof patch.baseUrl === 'string' ? patch.baseUrl.trim().slice(0, 2048) : base.baseUrl,
    model: typeof patch.model === 'string' ? patch.model.trim().slice(0, 256) : base.model,
    stripOriginHeader:
      typeof patch.stripOriginHeader === 'boolean'
        ? patch.stripOriginHeader
        : base.stripOriginHeader,
    hasApiKey: base.hasApiKey,
    apiKeyHint: base.apiKeyHint,
    credentialRevision: base.credentialRevision,
  };

  return isPrimary ? applyLegacyMagpieMigration(merged) : merged;
}

function sanitizePublicSettings(raw: unknown): PublicSettings {
  if (!isPlainRecord(raw)) {
    return structuredClone(DEFAULT_PUBLIC_SETTINGS);
  }

  const primaryProvider = sanitizePublicProvider(
    raw.primaryProvider,
    DEFAULT_PUBLIC_SETTINGS.primaryProvider,
    true,
  );
  const fastTranslationProvider = isPlainRecord(raw.fastTranslationProvider)
    ? sanitizePublicProvider(raw.fastTranslationProvider, DEFAULT_FAST_PUBLIC_PROVIDER, false)
    : null;

  const sitePreferences =
    raw.persistScopedPreferences === false
      ? {}
      : sanitizeScopedPreferenceMap(raw.sitePreferences, 'site', MAX_SITE_PREFERENCES);
  const articlePreferences =
    raw.persistScopedPreferences === false
      ? {}
      : sanitizeScopedPreferenceMap(raw.articlePreferences, 'article', MAX_ARTICLE_PREFERENCES);

  return {
    primaryProvider,
    fastTranslationProvider,
    autoSaveLookups:
      typeof raw.autoSaveLookups === 'boolean'
        ? raw.autoSaveLookups
        : DEFAULT_PUBLIC_SETTINGS.autoSaveLookups,
    showSelectionTrigger:
      typeof raw.showSelectionTrigger === 'boolean'
        ? raw.showSelectionTrigger
        : DEFAULT_PUBLIC_SETTINGS.showSelectionTrigger,
    globalDoNotDisturb:
      typeof raw.globalDoNotDisturb === 'boolean'
        ? raw.globalDoNotDisturb
        : DEFAULT_PUBLIC_SETTINGS.globalDoNotDisturb,
    mutedDomains: sanitizeDomainList(raw.mutedDomains, MAX_MUTED_DOMAINS),
    theme: sanitizeTheme(raw.theme),
    bilingualStyle: sanitizeBilingualStyle(raw.bilingualStyle),
    preferredTranslationMode: sanitizePreferredTranslationMode(raw.preferredTranslationMode),
    translationStyle: sanitizeTranslationStyle(raw.translationStyle),
    highlightKeyPoints:
      typeof raw.highlightKeyPoints === 'boolean'
        ? raw.highlightKeyPoints
        : DEFAULT_PUBLIC_SETTINGS.highlightKeyPoints,
    profileGeneration: sanitizeNonNegativeInt(
      raw.profileGeneration,
      DEFAULT_PUBLIC_SETTINGS.profileGeneration,
    ),
    providerConfigGeneration: sanitizeNonNegativeInt(
      raw.providerConfigGeneration,
      DEFAULT_PUBLIC_SETTINGS.providerConfigGeneration ?? 0,
    ),
    preferenceGeneration: sanitizeNonNegativeInt(
      raw.preferenceGeneration,
      DEFAULT_PUBLIC_SETTINGS.preferenceGeneration ?? 0,
    ),
    globalPreferenceGeneration: sanitizeNonNegativeInt(
      raw.globalPreferenceGeneration,
      DEFAULT_PUBLIC_SETTINGS.globalPreferenceGeneration ?? 0,
    ),
    scopedPreferenceClearEpoch: sanitizeNonNegativeInt(
      raw.scopedPreferenceClearEpoch,
      DEFAULT_PUBLIC_SETTINGS.scopedPreferenceClearEpoch ?? 0,
    ),
    sitePreferenceGenerations: sanitizePreferenceGenerationMap(
      raw.sitePreferenceGenerations,
      'site',
      sitePreferences,
      MAX_SITE_PREFERENCE_GENERATIONS,
    ),
    articlePreferenceGenerations: sanitizePreferenceGenerationMap(
      raw.articlePreferenceGenerations,
      'article',
      articlePreferences,
      MAX_ARTICLE_PREFERENCE_GENERATIONS,
    ),
    showFloatingDock:
      typeof raw.showFloatingDock === 'boolean'
        ? raw.showFloatingDock
        : DEFAULT_PUBLIC_SETTINGS.showFloatingDock,
    hiddenDockDomains: sanitizeDomainList(raw.hiddenDockDomains, MAX_HIDDEN_DOCK_DOMAINS),
    floatingDockTopRatio: clampDockTopRatio(raw.floatingDockTopRatio),
    autoRestorePageTranslation:
      typeof raw.autoRestorePageTranslation === 'boolean'
        ? raw.autoRestorePageTranslation
        : DEFAULT_PUBLIC_SETTINGS.autoRestorePageTranslation,
    customModelPricing: sanitizeCustomModelPricing(raw.customModelPricing),
    budgetConfig: sanitizeBudgetConfig(raw.budgetConfig),
    persistScopedPreferences:
      typeof raw.persistScopedPreferences === 'boolean'
        ? raw.persistScopedPreferences
        : (DEFAULT_PUBLIC_SETTINGS.persistScopedPreferences ?? true),
    sitePreferences,
    articlePreferences,
    proactiveAssistEnabled:
      typeof raw.proactiveAssistEnabled === 'boolean'
        ? raw.proactiveAssistEnabled
        : (DEFAULT_PUBLIC_SETTINGS.proactiveAssistEnabled ?? false),
    settingsSyncVersion: sanitizeNonNegativeInt(
      raw.settingsSyncVersion,
      DEFAULT_PUBLIC_SETTINGS.settingsSyncVersion,
    ),
    siteAutoAttach: sanitizeSiteAutoAttach(raw.siteAutoAttach),
  };
}

function derivePublicProviderWithVaultRecord(
  base: PublicProviderConfig,
  vaultRecord: StoredSecretRevision | null,
): PublicProviderConfig {
  if (!vaultRecord) {
    return {
      ...base,
      hasApiKey: false,
      apiKeyHint: '',
      credentialRevision: 0,
    };
  }
  const hasApiKey = vaultRecord.mode === 'present' && vaultRecord.apiKey.length > 0;
  return {
    ...base,
    hasApiKey,
    apiKeyHint: hasApiKey ? maskApiKeyHint(vaultRecord.apiKey) : '',
    credentialRevision: vaultRecord.revision,
  };
}

function buildPublicSettingsFromLegacy(
  rawLegacy: Record<string, unknown>,
  vaultRecords: {
    primary: StoredSecretRevision | null;
    fast: StoredSecretRevision | null;
  },
): PublicSettings {
  const sanitized = sanitizePublicSettings(rawLegacy);
  return {
    ...sanitized,
    primaryProvider: derivePublicProviderWithVaultRecord(
      sanitized.primaryProvider,
      vaultRecords.primary,
    ),
    fastTranslationProvider: sanitized.fastTranslationProvider
      ? derivePublicProviderWithVaultRecord(sanitized.fastTranslationProvider, vaultRecords.fast)
      : null,
  };
}

function buildLegacySecretMigrationEntry(
  slot: SecretSlot,
  rawProvider: unknown,
  migratedMeta: PublicProviderConfig,
): LegacySecretMigrationEntry {
  const rawRecord = isPlainRecord(rawProvider) ? rawProvider : {};
  const legacyApiKey = typeof rawRecord.apiKey === 'string' ? rawRecord.apiKey.trim() : '';
  const rawBaseUrl = typeof rawRecord.baseUrl === 'string' ? rawRecord.baseUrl : '';
  const rawValidation = rawBaseUrl ? validateLlmBaseUrl(rawBaseUrl) : null;
  const rawLegacyOrigin = rawValidation && rawValidation.ok ? rawValidation.origin : '';
  const migratedOrigin = deriveBoundOrigin(migratedMeta.baseUrl);
  const originUnchanged =
    rawLegacyOrigin !== '' && migratedOrigin !== '' && rawLegacyOrigin === migratedOrigin;

  return {
    slot,
    // Never bind a legacy key to a migrated/different origin or an empty/invalid legacy URL
    apiKey: originUnchanged ? legacyApiKey : '',
    boundOrigin: migratedOrigin,
  };
}

async function removeLegacyStorageKey(storage: chrome.storage.LocalStorageArea): Promise<void> {
  if (typeof storage.remove === 'function') {
    await storage.remove(LEGACY_SETTINGS_STORAGE_KEY);
  } else if (typeof storage.set === 'function') {
    await storage.set({ [LEGACY_SETTINGS_STORAGE_KEY]: undefined });
  }
}

async function runSettingsInitialization(
  storage: chrome.storage.LocalStorageArea | null,
): Promise<{ storageAccessRestricted: boolean }> {
  if (!storage) {
    return { storageAccessRestricted: false };
  }

  let storageAccessRestricted = false;
  try {
    const accessCapable = storage as unknown as AccessLevelCapableStorage;
    if (typeof accessCapable.setAccessLevel === 'function') {
      await accessCapable.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      storageAccessRestricted = true;
    }
  } catch {
    storageAccessRestricted = false;
  }

  const pubResult = await storage.get(PUBLIC_SETTINGS_STORAGE_KEY);
  const rawPublic = isPlainRecord(pubResult?.[PUBLIC_SETTINGS_STORAGE_KEY])
    ? (pubResult[PUBLIC_SETTINGS_STORAGE_KEY] as Record<string, unknown>)
    : undefined;

  let rawLegacy: Record<string, unknown> | undefined;
  if (isPlainRecord(pubResult?.[LEGACY_SETTINGS_STORAGE_KEY])) {
    rawLegacy = pubResult[LEGACY_SETTINGS_STORAGE_KEY] as Record<string, unknown>;
  } else {
    const legacyResult = await storage.get(LEGACY_SETTINGS_STORAGE_KEY);
    if (isPlainRecord(legacyResult?.[LEGACY_SETTINGS_STORAGE_KEY])) {
      rawLegacy = legacyResult[LEGACY_SETTINGS_STORAGE_KEY] as Record<string, unknown>;
    }
  }

  if (rawLegacy) {
    const migratedPrimaryMeta = sanitizePublicProvider(
      rawLegacy.primaryProvider,
      DEFAULT_PUBLIC_SETTINGS.primaryProvider,
      true,
    );

    const entries: LegacySecretMigrationEntry[] = [
      buildLegacySecretMigrationEntry('primary', rawLegacy.primaryProvider, migratedPrimaryMeta),
    ];

    const hasLegacyFast = isPlainRecord(rawLegacy.fastTranslationProvider);
    if (hasLegacyFast) {
      const migratedFastMeta = sanitizePublicProvider(
        rawLegacy.fastTranslationProvider,
        DEFAULT_FAST_PUBLIC_PROVIDER,
        false,
      );
      entries.push(
        buildLegacySecretMigrationEntry('fast', rawLegacy.fastTranslationProvider, migratedFastMeta),
      );
    }

    let primaryVaultRecord: StoredSecretRevision | null = null;
    let fastVaultRecord: StoredSecretRevision | null = null;

    if (typeof indexedDB !== 'undefined') {
      const migratedRevs = await migrateLegacySecretsStage(entries);
      if (migratedRevs.primaryRevision > 0) {
        primaryVaultRecord = await getSecretRevision('primary', migratedRevs.primaryRevision);
      }
      if (hasLegacyFast && migratedRevs.fastRevision > 0) {
        fastVaultRecord = await getSecretRevision('fast', migratedRevs.fastRevision);
      }
    }

    if (!rawPublic) {
      const migratedPublic = buildPublicSettingsFromLegacy(rawLegacy, {
        primary: primaryVaultRecord,
        fast: fastVaultRecord,
      });
      await storage.set({ [PUBLIC_SETTINGS_STORAGE_KEY]: migratedPublic });
    }

    await removeLegacyStorageKey(storage);
  }

  return { storageAccessRestricted };
}

export function ensureSettingsInitialized(): Promise<{ storageAccessRestricted: boolean }> {
  const storage = getChromeLocalStorage();
  if (initPromise && initializedStorageRef === storage) {
    return initPromise;
  }

  initializedStorageRef = storage;
  const run = runSettingsInitialization(storage).catch((err) => {
    if (initPromise === run) {
      initPromise = null;
      initializedStorageRef = null;
    }
    throw err;
  });
  initPromise = run;
  return run;
}

export async function resetSettingsStoreForTest(): Promise<void> {
  initPromise = null;
  initializedStorageRef = null;
  profileOpQueue = Promise.resolve();
  await resetSecretVaultForTest();
}

async function loadPublicSettingsInternal(): Promise<PublicSettings> {
  const storage = getChromeLocalStorage();
  if (!storage) {
    return structuredClone(DEFAULT_PUBLIC_SETTINGS);
  }

  const result = await storage.get(PUBLIC_SETTINGS_STORAGE_KEY);
  if (isPlainRecord(result?.[PUBLIC_SETTINGS_STORAGE_KEY])) {
    return sanitizePublicSettings(result[PUBLIC_SETTINGS_STORAGE_KEY]);
  }

  // Fallback for stateless read-only storage mocks that only return LEGACY_SETTINGS_STORAGE_KEY
  if (isPlainRecord(result?.[LEGACY_SETTINGS_STORAGE_KEY])) {
    const rawLegacy = result[LEGACY_SETTINGS_STORAGE_KEY] as Record<string, unknown>;
    const primaryVaultRecord =
      typeof indexedDB !== 'undefined' ? await getLatestSecretRevision('primary') : null;
    const fastVaultRecord =
      typeof indexedDB !== 'undefined' && isPlainRecord(rawLegacy.fastTranslationProvider)
        ? await getLatestSecretRevision('fast')
        : null;
    return buildPublicSettingsFromLegacy(rawLegacy, {
      primary: primaryVaultRecord,
      fast: fastVaultRecord,
    });
  }

  return structuredClone(DEFAULT_PUBLIC_SETTINGS);
}

export async function loadPublicSettings(): Promise<PublicSettings> {
  await ensureSettingsInitialized();
  return loadPublicSettingsInternal();
}

export async function loadAdminSettings(): Promise<AdminSettingsView> {
  const { storageAccessRestricted } = await ensureSettingsInitialized();
  const pub = await loadPublicSettingsInternal();
  const effective = pub.fastTranslationProvider ?? pub.primaryProvider;

  return {
    ...pub,
    activeProviderFingerprint: makePublicProviderFingerprint(effective),
    activeModelLabel: deriveActiveModelLabel(effective),
    storageAccessRestricted,
  };
}

function extractHostnameForMatching(currentUrlOrHostname?: string): string {
  if (typeof currentUrlOrHostname !== 'string') return '';
  const trimmed = currentUrlOrHostname.trim();
  if (!trimmed) return '';
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname.trim().toLowerCase();
    } catch {
      return '';
    }
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    return parsed.hostname.trim().toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export interface ResolvedScopedReadingPreference {
  translationStyle: TranslationStyle;
  preferredTranslationMode: PreferredPageTranslationMode;
  scope: PreferenceScope;
}

export function resolveScopedReadingPreference(
  settings: Pick<
    PublicSettings,
    | 'translationStyle'
    | 'preferredTranslationMode'
    | 'persistScopedPreferences'
    | 'sitePreferences'
    | 'articlePreferences'
  >,
  pageUrl?: string,
): ResolvedScopedReadingPreference {
  const globalStyle = sanitizeTranslationStyle(settings.translationStyle);
  const globalMode = sanitizePreferredTranslationMode(settings.preferredTranslationMode);

  if (settings.persistScopedPreferences === false || !pageUrl) {
    return {
      translationStyle: globalStyle,
      preferredTranslationMode: globalMode,
      scope: 'global',
    };
  }

  const articleKey = normalizeArticlePreferenceKey(pageUrl);
  const articlePref = articleKey ? settings.articlePreferences?.[articleKey] : undefined;
  const sitePref = resolveMatchedSitePreference(settings.sitePreferences, pageUrl)?.pref;

  const hasArticleStyle = Boolean(articlePref && isValidTranslationStyle(articlePref.translationStyle));
  const hasArticleMode = Boolean(
    articlePref && isValidPreferredTranslationMode(articlePref.preferredTranslationMode),
  );
  const hasSiteStyle = Boolean(sitePref && isValidTranslationStyle(sitePref.translationStyle));
  const hasSiteMode = Boolean(
    sitePref && isValidPreferredTranslationMode(sitePref.preferredTranslationMode),
  );

  const translationStyle: TranslationStyle = hasArticleStyle
    ? articlePref!.translationStyle!
    : hasSiteStyle
      ? sitePref!.translationStyle!
      : globalStyle;

  const preferredTranslationMode: PreferredPageTranslationMode = hasArticleMode
    ? articlePref!.preferredTranslationMode!
    : hasSiteMode
      ? sitePref!.preferredTranslationMode!
      : globalMode;

  const scope: PreferenceScope =
    hasArticleStyle || hasArticleMode
      ? 'article'
      : hasSiteStyle || hasSiteMode
        ? 'site'
        : 'global';

  return {
    translationStyle,
    preferredTranslationMode,
    scope,
  };
}

export function projectContentSettings(
  pub: PublicSettings,
  currentUrlOrHostname?: string,
): ContentPublicSettings {
  const effective = pub.fastTranslationProvider ?? pub.primaryProvider;
  const hostname = extractHostnameForMatching(currentUrlOrHostname);
  const scopedPref = resolveScopedReadingPreference(pub, currentUrlOrHostname);

  return {
    settingsSyncVersion: pub.settingsSyncVersion,
    profileGeneration: pub.profileGeneration,
    providerConfigGeneration: sanitizeNonNegativeInt(pub.providerConfigGeneration, 0),
    preferenceGeneration: sanitizeNonNegativeInt(pub.preferenceGeneration, 0),
    activeProviderFingerprint: makePublicProviderFingerprint(effective),
    activeModelLabel: deriveActiveModelLabel(effective),
    autoSaveLookups: pub.autoSaveLookups,
    showSelectionTrigger: pub.showSelectionTrigger,
    globalDoNotDisturb: pub.globalDoNotDisturb,
    theme: pub.theme,
    bilingualStyle: pub.bilingualStyle,
    preferredTranslationMode: scopedPref.preferredTranslationMode,
    translationStyle: scopedPref.translationStyle,
    highlightKeyPoints: pub.highlightKeyPoints,
    showFloatingDock: pub.showFloatingDock,
    floatingDockTopRatio: pub.floatingDockTopRatio,
    autoRestorePageTranslation: pub.autoRestorePageTranslation,
    isCurrentDomainMuted:
      hostname !== '' && pub.mutedDomains.some((d) => d.trim().toLowerCase() === hostname),
    isDockHiddenOnCurrentDomain:
      hostname !== '' && pub.hiddenDockDomains.some((d) => d.trim().toLowerCase() === hostname),
    persistScopedPreferences: pub.persistScopedPreferences ?? true,
    proactiveAssistEnabled: pub.proactiveAssistEnabled ?? false,
    effectivePreferenceScope: scopedPref.scope,
  };
}

export const toContentPublicSettings = projectContentSettings;

/**
 * Single background ordering boundary shared by settings publication, committed-profile
 * reconciliation, batch snapshot capture, and short profile-sensitive IDB writes.
 * Model HTTP/LLM inference NEVER runs inside this queue.
 */
export function runSerializedProfileOp<T>(task: () => Promise<T>): Promise<T> {
  const next = profileOpQueue.then(task, task);
  profileOpQueue = next.catch(() => {});
  return next;
}

async function mirrorActiveProfileMetaBestEffort(
  profileFp: string,
  profileGeneration: number,
  providerConfigGeneration: number,
  preferenceGeneration: number,
  scopedPrefSettings?: Pick<
    PublicSettings,
    | 'globalPreferenceGeneration'
    | 'scopedPreferenceClearEpoch'
    | 'sitePreferenceGenerations'
    | 'articlePreferenceGenerations'
  >,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await getDb();
    const tx = db.transaction('cacheMeta', 'readwrite');
    const store = tx.objectStore('cacheMeta');
    const meta = (await store.get('singleton')) ?? {
      id: 'singleton',
      nextEpoch: 0,
      globalClearVersion: 0,
    };
    const nextGen = Math.max(meta.activeProfileGeneration ?? 0, profileGeneration);
    meta.activeProfileFingerprint = profileFp;
    meta.activeProfileGeneration = nextGen;
    meta.activeProviderConfigGeneration = Math.max(
      meta.activeProviderConfigGeneration ?? 0,
      providerConfigGeneration,
    );
    meta.activePreferenceGeneration = Math.max(
      meta.activePreferenceGeneration ?? 0,
      preferenceGeneration,
    );
    await store.put(meta);
    if (scopedPrefSettings) {
      const existingScoped = (await store.get(SCOPED_PREFERENCE_META_KEY)) as
        | ScopedPreferenceMetaRecord
        | undefined;
      await store.put(mergeScopedPreferenceMetaRecord(existingScoped, scopedPrefSettings));
    }
    await tx.done;
  } catch {
    // Best-effort mirror after committed chrome.storage.local write:
    // next worker startup or serialized reconciliation automatically converges cacheMeta.
  }
}

function didProviderConfigChange(
  prev: PublicProviderConfig | null,
  next: PublicProviderConfig | null,
): boolean {
  if (prev === null || next === null) {
    return prev !== next;
  }
  return (
    prev.type !== next.type ||
    prev.baseUrl !== next.baseUrl ||
    prev.model !== next.model ||
    prev.stripOriginHeader !== next.stripOriginHeader ||
    prev.credentialRevision !== next.credentialRevision
  );
}

interface StagedSlotCommit {
  slot: SecretSlot;
  revision: number;
}

async function resolveAndStageSlotSecret(params: {
  slot: SecretSlot;
  providerTouched: boolean;
  currentProvider: PublicProviderConfig | null;
  nextProvider: PublicProviderConfig | null;
  explicitAction?: ApiKeyAction;
  inlineApiKey?: string;
}): Promise<{
  provider: PublicProviderConfig | null;
  staged: StagedSlotCommit | null;
}> {
  const { slot, providerTouched, currentProvider, nextProvider, explicitAction, inlineApiKey } =
    params;

  if (!providerTouched && explicitAction === undefined) {
    return { provider: nextProvider, staged: null };
  }

  const stageNextRevision = async (
    mode: 'present' | 'cleared',
    apiKey: string,
    boundOrigin: string,
  ): Promise<number> => {
    if (typeof indexedDB === 'undefined') {
      throw new Error('密钥库不可用，无法安全保存 API 密钥。');
    }
    const latestVault = await getLatestSecretRevision(slot);
    const currentRev = currentProvider?.credentialRevision ?? 0;
    const nextRev = Math.max(currentRev, latestVault?.revision ?? 0) + 1;
    await stageSecretRevision({
      slot,
      revision: nextRev,
      mode,
      apiKey,
      boundOrigin,
    });
    return nextRev;
  };

  // Disabling fastTranslationProvider -> stage cleared tombstone if it previously had a key/revision
  if (nextProvider === null) {
    if (
      currentProvider &&
      (currentProvider.hasApiKey || currentProvider.credentialRevision > 0)
    ) {
      const nextRev = await stageNextRevision('cleared', '', '');
      return {
        provider: null,
        staged: { slot, revision: nextRev },
      };
    }
    return { provider: null, staged: null };
  }

  // Determine effective ApiKeyAction
  let effectiveAction: ApiKeyAction;
  if (explicitAction !== undefined) {
    effectiveAction = explicitAction;
  } else if (inlineApiKey !== undefined) {
    const trimmedInline = inlineApiKey.trim();
    let currentVaultKey = '';
    if (
      currentProvider &&
      currentProvider.credentialRevision > 0 &&
      typeof indexedDB !== 'undefined'
    ) {
      const currentRecord = await getSecretRevision(slot, currentProvider.credentialRevision);
      if (currentRecord && currentRecord.mode === 'present') {
        currentVaultKey = currentRecord.apiKey;
      }
    }

    if (trimmedInline === '') {
      if (currentProvider?.hasApiKey || currentVaultKey !== '') {
        effectiveAction = { mode: 'clear' };
      } else {
        effectiveAction = { mode: 'keep' };
      }
    } else if (trimmedInline !== currentVaultKey || !currentProvider?.hasApiKey) {
      effectiveAction = { mode: 'replace', apiKey: trimmedInline };
    } else {
      effectiveAction = { mode: 'keep' };
    }
  } else {
    effectiveAction = { mode: 'keep' };
  }

  const prevOrigin = currentProvider ? deriveBoundOrigin(currentProvider.baseUrl) : '';
  const nextOrigin = deriveBoundOrigin(nextProvider.baseUrl);
  const originChanged =
    currentProvider !== null && (prevOrigin !== nextOrigin || nextOrigin === '');

  if (effectiveAction.mode === 'clear') {
    const nextRev = await stageNextRevision('cleared', '', nextOrigin);
    return {
      provider: {
        ...nextProvider,
        hasApiKey: false,
        apiKeyHint: '',
        credentialRevision: nextRev,
      },
      staged: { slot, revision: nextRev },
    };
  }

  if (effectiveAction.mode === 'replace') {
    const trimmedKey = effectiveAction.apiKey.trim();
    if (!trimmedKey) {
      const nextRev = await stageNextRevision('cleared', '', nextOrigin);
      return {
        provider: {
          ...nextProvider,
          hasApiKey: false,
          apiKeyHint: '',
          credentialRevision: nextRev,
        },
        staged: { slot, revision: nextRev },
      };
    }

    const nextRev = await stageNextRevision('present', trimmedKey, nextOrigin);
    return {
      provider: {
        ...nextProvider,
        hasApiKey: true,
        apiKeyHint: maskApiKeyHint(trimmedKey),
        credentialRevision: nextRev,
      },
      staged: { slot, revision: nextRev },
    };
  }

  // effectiveAction.mode === 'keep'
  if (originChanged && currentProvider.hasApiKey) {
    // F-003: NEVER rebind an existing secret to a different origin automatically
    const nextRev = await stageNextRevision('cleared', '', nextOrigin);
    return {
      provider: {
        ...nextProvider,
        hasApiKey: false,
        apiKeyHint: '',
        credentialRevision: nextRev,
      },
      staged: { slot, revision: nextRev },
    };
  }

  if (currentProvider === null) {
    return {
      provider: {
        ...nextProvider,
        hasApiKey: false,
        apiKeyHint: '',
        credentialRevision: 0,
      },
      staged: null,
    };
  }

  return {
    provider: {
      ...nextProvider,
      hasApiKey: currentProvider.hasApiKey,
      apiKeyHint: currentProvider.apiKeyHint,
      credentialRevision: currentProvider.credentialRevision,
    },
    staged: null,
  };
}

async function applyPublicSettingsPatch(
  buildPatch: (current: PublicSettings) => PublicSettingsPatch,
): Promise<PublicSettings> {
  await ensureSettingsInitialized();
  const current = await loadPublicSettingsInternal();
  const rawPatch = buildPatch(current);
  const patch: PublicSettingsPatch = isPlainRecord(rawPatch) ? rawPatch : {};

  const primaryTouched = patch.primaryProvider !== undefined;
  const nextPrimaryBase = primaryTouched && isPlainRecord(patch.primaryProvider)
    ? mergeProviderNonSecretPatch(current.primaryProvider, patch.primaryProvider, true)
    : { ...current.primaryProvider };

  const fastTouched = patch.fastTranslationProvider !== undefined;
  let nextFastBase: PublicProviderConfig | null;
  if (!fastTouched) {
    nextFastBase = current.fastTranslationProvider ? { ...current.fastTranslationProvider } : null;
  } else if (patch.fastTranslationProvider === null) {
    nextFastBase = null;
  } else if (isPlainRecord(patch.fastTranslationProvider)) {
    nextFastBase = mergeProviderNonSecretPatch(
      current.fastTranslationProvider ?? DEFAULT_FAST_PUBLIC_PROVIDER,
      patch.fastTranslationProvider,
      false,
    );
  } else {
    nextFastBase = current.fastTranslationProvider ? { ...current.fastTranslationProvider } : null;
  }

  const primaryInlineKey =
    isPlainRecord(patch.primaryProvider) && typeof patch.primaryProvider.apiKey === 'string'
      ? patch.primaryProvider.apiKey
      : undefined;
  const fastInlineKey =
    isPlainRecord(patch.fastTranslationProvider) &&
    typeof patch.fastTranslationProvider.apiKey === 'string'
      ? patch.fastTranslationProvider.apiKey
      : undefined;

  const stagedSlots: StagedSlotCommit[] = [];

  const primaryResolved = await resolveAndStageSlotSecret({
    slot: 'primary',
    providerTouched: primaryTouched,
    currentProvider: current.primaryProvider,
    nextProvider: nextPrimaryBase,
    explicitAction: patch.primaryApiKeyAction,
    inlineApiKey: primaryInlineKey,
  });
  if (primaryResolved.staged) {
    stagedSlots.push(primaryResolved.staged);
  }

  const fastResolved = await resolveAndStageSlotSecret({
    slot: 'fast',
    providerTouched: fastTouched,
    currentProvider: current.fastTranslationProvider,
    nextProvider: nextFastBase,
    explicitAction: patch.fastApiKeyAction,
    inlineApiKey: fastInlineKey,
  });
  if (fastResolved.staged) {
    stagedSlots.push(fastResolved.staged);
  }

  const nextSiteAutoAttach: SiteAutoAttachSettings =
    patch.siteAutoAttach !== undefined
      ? sanitizeSiteAutoAttach({
          allSites:
            typeof patch.siteAutoAttach.allSites === 'boolean'
              ? patch.siteAutoAttach.allSites
              : current.siteAutoAttach.allSites,
          origins:
            patch.siteAutoAttach.origins !== undefined
              ? patch.siteAutoAttach.origins
              : current.siteAutoAttach.origins,
        })
      : {
          allSites: current.siteAutoAttach.allSites,
          origins: [...current.siteAutoAttach.origins],
        };

  const nextBudgetConfig: CostBudgetConfig =
    patch.budgetConfig !== undefined
      ? sanitizeBudgetConfig(
          {
            ...current.budgetConfig,
            ...(isPlainRecord(patch.budgetConfig) ? patch.budgetConfig : {}),
          },
          current.budgetConfig,
        )
      : sanitizeBudgetConfig(current.budgetConfig, DEFAULT_COST_BUDGET_CONFIG);

  const prevProviderConfigGen = sanitizeNonNegativeInt(current.providerConfigGeneration, 0);
  const prevPreferenceGen = sanitizeNonNegativeInt(current.preferenceGeneration, 0);
  const prevGlobalPrefGen = sanitizeNonNegativeInt(current.globalPreferenceGeneration, 0);
  const prevClearEpoch = sanitizeNonNegativeInt(current.scopedPreferenceClearEpoch, 0);
  const prevSiteGens = sanitizePreferenceGenerationMap(
    current.sitePreferenceGenerations,
    'site',
    current.sitePreferences,
    MAX_SITE_PREFERENCE_GENERATIONS,
  );
  const prevArticleGens = sanitizePreferenceGenerationMap(
    current.articlePreferenceGenerations,
    'article',
    current.articlePreferences,
    MAX_ARTICLE_PREFERENCE_GENERATIONS,
  );
  const nextPersistScopedPreferences =
    typeof patch.persistScopedPreferences === 'boolean'
      ? patch.persistScopedPreferences
      : (current.persistScopedPreferences ?? true);
  const nextProactiveAssistEnabled =
    typeof patch.proactiveAssistEnabled === 'boolean'
      ? patch.proactiveAssistEnabled
      : (current.proactiveAssistEnabled ?? false);
  const nextSitePreferences = !nextPersistScopedPreferences
    ? {}
    : patch.sitePreferences !== undefined
      ? sanitizeScopedPreferenceMap(patch.sitePreferences, 'site', MAX_SITE_PREFERENCES)
      : sanitizeScopedPreferenceMap(current.sitePreferences, 'site', MAX_SITE_PREFERENCES);
  const nextArticlePreferences = !nextPersistScopedPreferences
    ? {}
    : patch.articlePreferences !== undefined
      ? sanitizeScopedPreferenceMap(patch.articlePreferences, 'article', MAX_ARTICLE_PREFERENCES)
      : sanitizeScopedPreferenceMap(current.articlePreferences, 'article', MAX_ARTICLE_PREFERENCES);

  const siteGenAdvance = advanceScopedPreferenceGenerations({
    prevPrefs: current.sitePreferences,
    nextPrefs: nextSitePreferences,
    prevGens: prevSiteGens,
    maxEntries: MAX_SITE_PREFERENCE_GENERATIONS,
  });
  const articleGenAdvance = advanceScopedPreferenceGenerations({
    prevPrefs: current.articlePreferences,
    nextPrefs: nextArticlePreferences,
    prevGens: prevArticleGens,
    maxEntries: MAX_ARTICLE_PREFERENCE_GENERATIONS,
  });

  const nextPublic: PublicSettings = {
    primaryProvider: primaryResolved.provider ?? nextPrimaryBase,
    fastTranslationProvider: fastResolved.provider,
    autoSaveLookups:
      typeof patch.autoSaveLookups === 'boolean' ? patch.autoSaveLookups : current.autoSaveLookups,
    showSelectionTrigger:
      typeof patch.showSelectionTrigger === 'boolean'
        ? patch.showSelectionTrigger
        : current.showSelectionTrigger,
    globalDoNotDisturb:
      typeof patch.globalDoNotDisturb === 'boolean'
        ? patch.globalDoNotDisturb
        : current.globalDoNotDisturb,
    mutedDomains:
      patch.mutedDomains !== undefined
        ? sanitizeDomainList(patch.mutedDomains, MAX_MUTED_DOMAINS)
        : [...current.mutedDomains],
    theme: patch.theme !== undefined ? sanitizeTheme(patch.theme) : current.theme,
    bilingualStyle:
      patch.bilingualStyle !== undefined
        ? sanitizeBilingualStyle(patch.bilingualStyle)
        : current.bilingualStyle,
    preferredTranslationMode:
      patch.preferredTranslationMode !== undefined
        ? sanitizePreferredTranslationMode(patch.preferredTranslationMode)
        : current.preferredTranslationMode,
    translationStyle:
      patch.translationStyle !== undefined
        ? sanitizeTranslationStyle(patch.translationStyle)
        : current.translationStyle,
    highlightKeyPoints:
      typeof patch.highlightKeyPoints === 'boolean'
        ? patch.highlightKeyPoints
        : current.highlightKeyPoints,
    profileGeneration: current.profileGeneration,
    providerConfigGeneration: prevProviderConfigGen,
    preferenceGeneration: prevPreferenceGen,
    globalPreferenceGeneration: prevGlobalPrefGen,
    scopedPreferenceClearEpoch: prevClearEpoch,
    sitePreferenceGenerations: siteGenAdvance.generations,
    articlePreferenceGenerations: articleGenAdvance.generations,
    showFloatingDock:
      typeof patch.showFloatingDock === 'boolean'
        ? patch.showFloatingDock
        : current.showFloatingDock,
    hiddenDockDomains:
      patch.hiddenDockDomains !== undefined
        ? sanitizeDomainList(patch.hiddenDockDomains, MAX_HIDDEN_DOCK_DOMAINS)
        : [...current.hiddenDockDomains],
    floatingDockTopRatio:
      patch.floatingDockTopRatio !== undefined
        ? clampDockTopRatio(patch.floatingDockTopRatio)
        : current.floatingDockTopRatio,
    autoRestorePageTranslation:
      typeof patch.autoRestorePageTranslation === 'boolean'
        ? patch.autoRestorePageTranslation
        : current.autoRestorePageTranslation,
    customModelPricing:
      patch.customModelPricing !== undefined
        ? sanitizeCustomModelPricing(patch.customModelPricing)
        : { ...current.customModelPricing },
    budgetConfig: nextBudgetConfig,
    persistScopedPreferences: nextPersistScopedPreferences,
    sitePreferences: nextSitePreferences,
    articlePreferences: nextArticlePreferences,
    proactiveAssistEnabled: nextProactiveAssistEnabled,
    settingsSyncVersion: current.settingsSyncVersion + 1,
    siteAutoAttach: nextSiteAutoAttach,
  };

  const prevEffective = current.fastTranslationProvider ?? current.primaryProvider;
  const nextEffective = nextPublic.fastTranslationProvider ?? nextPublic.primaryProvider;
  const prevProfileFp = makeTranslationCacheProfile(prevEffective, current.translationStyle);
  const nextProfileFp = makeTranslationCacheProfile(nextEffective, nextPublic.translationStyle);
  const profileChanged = nextProfileFp !== prevProfileFp;
  const providerConfigChanged =
    didProviderConfigChange(current.primaryProvider, nextPublic.primaryProvider) ||
    didProviderConfigChange(current.fastTranslationProvider, nextPublic.fastTranslationProvider);
  const globalPrefChanged =
    current.translationStyle !== nextPublic.translationStyle ||
    current.preferredTranslationMode !== nextPublic.preferredTranslationMode;
  const disabledScopedPersist =
    (current.persistScopedPreferences ?? true) && !nextPersistScopedPreferences;
  const hadAnyScopedPrefs =
    Object.keys(current.sitePreferences ?? {}).length > 0 ||
    Object.keys(current.articlePreferences ?? {}).length > 0;
  const bulkClearedAllScoped =
    patch.sitePreferences !== undefined &&
    patch.articlePreferences !== undefined &&
    hadAnyScopedPrefs &&
    Object.keys(nextSitePreferences).length === 0 &&
    Object.keys(nextArticlePreferences).length === 0;
  const scopedClearEpochChanged =
    disabledScopedPersist ||
    bulkClearedAllScoped ||
    siteGenAdvance.prunedEvictions ||
    articleGenAdvance.prunedEvictions;
  const preferenceChanged =
    globalPrefChanged ||
    scopedClearEpochChanged ||
    siteGenAdvance.anyChanged ||
    articleGenAdvance.anyChanged ||
    current.highlightKeyPoints !== nextPublic.highlightKeyPoints ||
    (current.persistScopedPreferences ?? true) !== nextPersistScopedPreferences ||
    (current.proactiveAssistEnabled ?? false) !== nextProactiveAssistEnabled ||
    !areScopedPreferenceMapsEqual(current.sitePreferences, nextSitePreferences) ||
    !areScopedPreferenceMapsEqual(current.articlePreferences, nextArticlePreferences);

  if (profileChanged) {
    nextPublic.profileGeneration = current.profileGeneration + 1;
  }
  if (providerConfigChanged) {
    nextPublic.providerConfigGeneration = prevProviderConfigGen + 1;
  }
  if (preferenceChanged) {
    nextPublic.preferenceGeneration = prevPreferenceGen + 1;
  }
  if (globalPrefChanged) {
    nextPublic.globalPreferenceGeneration = prevGlobalPrefGen + 1;
  }
  if (scopedClearEpochChanged) {
    nextPublic.scopedPreferenceClearEpoch = prevClearEpoch + 1;
  }

  const storage = getChromeLocalStorage();
  if (storage) {
    await storage.set({ [PUBLIC_SETTINGS_STORAGE_KEY]: nextPublic });
  }

  // Only prune superseded vault revisions AFTER chrome.storage.local.set succeeds
  for (const staged of stagedSlots) {
    try {
      await pruneSecretRevisions(staged.slot, staged.revision);
    } catch {
      // Best-effort cleanup; abandoned revisions remain inert and are pruned on subsequent commits.
    }
  }

  if (profileChanged || providerConfigChanged || preferenceChanged) {
    await mirrorActiveProfileMetaBestEffort(
      nextProfileFp,
      nextPublic.profileGeneration,
      nextPublic.providerConfigGeneration ?? prevProviderConfigGen,
      nextPublic.preferenceGeneration ?? prevPreferenceGen,
      nextPublic,
    );
  }

  return nextPublic;
}

export function savePublicSettings(patch: PublicSettingsPatch): Promise<PublicSettings> {
  return runSerializedProfileOp(() => applyPublicSettingsPatch(() => patch));
}

export async function resolveRuntimeProviderConfig(
  slot: SecretSlot,
): Promise<ResolveRuntimeProviderResult> {
  const pub = await loadPublicSettings();
  const target = slot === 'primary' ? pub.primaryProvider : pub.fastTranslationProvider;
  if (!target) {
    return { ok: true, provider: null };
  }

  const urlCheck = validateLlmBaseUrl(target.baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_URL',
      error: urlCheck.error,
    };
  }

  if (target.hasApiKey) {
    if (typeof indexedDB === 'undefined') {
      return {
        ok: false,
        code: 'CREDENTIAL_MISMATCH',
        error: '密钥库不可用，无法读取已保存的 API 密钥。',
      };
    }
    const secret = await verifyAndReadSecret({
      slot,
      expectedRevision: target.credentialRevision,
      expectedOrigin: urlCheck.origin,
      allowKeyless: false,
    });
    if (!secret.ok) {
      return secret;
    }
    if (!secret.hasApiKey) {
      return {
        ok: false,
        code: 'CREDENTIAL_MISMATCH',
        error: '当前配置缺少有效 API 密钥，请在设置中重新填写。',
      };
    }
    return {
      ok: true,
      provider: {
        id: target.id,
        name: target.name,
        type: target.type,
        baseUrl: urlCheck.normalizedBaseUrl,
        apiKey: secret.apiKey,
        model: target.model,
        stripOriginHeader: target.stripOriginHeader,
      },
    };
  }

  if (target.credentialRevision > 0 && typeof indexedDB !== 'undefined') {
    const secret = await verifyAndReadSecret({
      slot,
      expectedRevision: target.credentialRevision,
      expectedOrigin: urlCheck.origin,
      allowKeyless: true,
    });
    if (!secret.ok) {
      return secret;
    }
    if (secret.hasApiKey) {
      return {
        ok: false,
        code: 'CREDENTIAL_MISMATCH',
        error: 'API 密钥状态与配置元数据不一致，请在设置中重新保存。',
      };
    }
  }

  return {
    ok: true,
    provider: {
      id: target.id,
      name: target.name,
      type: target.type,
      baseUrl: urlCheck.normalizedBaseUrl,
      apiKey: '',
      model: target.model,
      stripOriginHeader: target.stripOriginHeader,
    },
  };
}

export async function resolveDiagnosticProviderConfig(params: {
  slot: SecretSlot;
  draft: Omit<ProviderConfig, 'apiKey'>;
  apiKeyAction?: ApiKeyAction;
  explicitApiKey?: string;
}): Promise<ResolveDiagnosticProviderResult> {
  const urlCheck = validateLlmBaseUrl(params.draft.baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_URL',
      error: urlCheck.error,
    };
  }

  const sanitizedDraft: Omit<ProviderConfig, 'apiKey'> = {
    id: typeof params.draft.id === 'string' ? params.draft.id.trim().slice(0, 128) : params.slot,
    name: typeof params.draft.name === 'string' ? params.draft.name.slice(0, 200) : '',
    type: sanitizeProviderType(params.draft.type, 'openai-compatible'),
    baseUrl: urlCheck.normalizedBaseUrl,
    model: typeof params.draft.model === 'string' ? params.draft.model.trim().slice(0, 256) : '',
    stripOriginHeader: Boolean(params.draft.stripOriginHeader),
  };

  let effectiveAction: ApiKeyAction;
  if (params.apiKeyAction !== undefined) {
    effectiveAction = params.apiKeyAction;
  } else if (params.explicitApiKey !== undefined) {
    const trimmed = params.explicitApiKey.trim();
    effectiveAction = trimmed ? { mode: 'replace', apiKey: trimmed } : { mode: 'clear' };
  } else {
    effectiveAction = { mode: 'keep' };
  }

  if (effectiveAction.mode === 'clear') {
    return {
      ok: true,
      provider: {
        ...sanitizedDraft,
        apiKey: '',
      },
    };
  }

  if (effectiveAction.mode === 'replace') {
    return {
      ok: true,
      provider: {
        ...sanitizedDraft,
        apiKey: effectiveAction.apiKey.trim(),
      },
    };
  }

  // effectiveAction.mode === 'keep': bind strictly to stored origin + verified vault secret
  const pub = await loadPublicSettings();
  const stored = params.slot === 'primary' ? pub.primaryProvider : pub.fastTranslationProvider;
  if (!stored || !stored.hasApiKey) {
    return {
      ok: true,
      provider: {
        ...sanitizedDraft,
        apiKey: '',
      },
    };
  }

  const storedOrigin = deriveBoundOrigin(stored.baseUrl);
  if (!storedOrigin || storedOrigin !== urlCheck.origin) {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '测试地址与已保存 API 密钥绑定的来源不一致，请重新填写新地址对应的 API Key 或先清除密钥。',
    };
  }

  if (typeof indexedDB === 'undefined') {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '密钥库不可用，无法读取已保存的 API 密钥。',
    };
  }

  const secret = await verifyAndReadSecret({
    slot: params.slot,
    expectedRevision: stored.credentialRevision,
    expectedOrigin: urlCheck.origin,
    allowKeyless: false,
  });
  if (!secret.ok) {
    return secret;
  }
  if (!secret.hasApiKey) {
    return {
      ok: false,
      code: 'CREDENTIAL_MISMATCH',
      error: '当前配置缺少有效 API 密钥，请在设置中重新填写。',
    };
  }

  return {
    ok: true,
    provider: {
      ...sanitizedDraft,
      apiKey: secret.apiKey,
    },
  };
}

async function resolveProviderForLegacySettings(
  slot: SecretSlot,
  pub: PublicProviderConfig,
): Promise<ProviderConfig> {
  let apiKey = '';
  if (pub.hasApiKey && pub.credentialRevision > 0 && typeof indexedDB !== 'undefined') {
    const res = await verifyAndReadSecret({
      slot,
      expectedRevision: pub.credentialRevision,
      expectedOrigin: deriveBoundOrigin(pub.baseUrl),
      allowKeyless: true,
    });
    if (res.ok) {
      apiKey = res.apiKey;
    }
  }

  return {
    id: pub.id,
    name: pub.name,
    type: pub.type,
    baseUrl: pub.baseUrl,
    apiKey,
    model: pub.model,
    stripOriginHeader: pub.stripOriginHeader,
  };
}

async function assembleFullSettings(pub: PublicSettings): Promise<Settings> {
  const [primaryProvider, fastTranslationProvider] = await Promise.all([
    resolveProviderForLegacySettings('primary', pub.primaryProvider),
    pub.fastTranslationProvider
      ? resolveProviderForLegacySettings('fast', pub.fastTranslationProvider)
      : Promise.resolve(null),
  ]);

  return {
    primaryProvider,
    fastTranslationProvider,
    autoSaveLookups: pub.autoSaveLookups,
    showSelectionTrigger: pub.showSelectionTrigger,
    globalDoNotDisturb: pub.globalDoNotDisturb,
    mutedDomains: [...pub.mutedDomains],
    theme: pub.theme,
    bilingualStyle: pub.bilingualStyle,
    preferredTranslationMode: pub.preferredTranslationMode,
    translationStyle: pub.translationStyle,
    highlightKeyPoints: pub.highlightKeyPoints,
    profileGeneration: pub.profileGeneration,
    providerConfigGeneration: sanitizeNonNegativeInt(pub.providerConfigGeneration, 0),
    preferenceGeneration: sanitizeNonNegativeInt(pub.preferenceGeneration, 0),
    globalPreferenceGeneration: sanitizeNonNegativeInt(pub.globalPreferenceGeneration, 0),
    scopedPreferenceClearEpoch: sanitizeNonNegativeInt(pub.scopedPreferenceClearEpoch, 0),
    sitePreferenceGenerations: { ...(pub.sitePreferenceGenerations ?? {}) },
    articlePreferenceGenerations: { ...(pub.articlePreferenceGenerations ?? {}) },
    showFloatingDock: pub.showFloatingDock,
    hiddenDockDomains: [...pub.hiddenDockDomains],
    floatingDockTopRatio: pub.floatingDockTopRatio,
    autoRestorePageTranslation: pub.autoRestorePageTranslation,
    customModelPricing: { ...pub.customModelPricing },
    budgetConfig: { ...pub.budgetConfig },
    persistScopedPreferences: pub.persistScopedPreferences ?? true,
    sitePreferences: { ...(pub.sitePreferences ?? {}) },
    articlePreferences: { ...(pub.articlePreferences ?? {}) },
    proactiveAssistEnabled: pub.proactiveAssistEnabled ?? false,
  };
}

/**
 * Background-only compatibility assembler: reads PublicSettings and attaches
 * origin-verified vault API keys for existing callers until later tasks switch
 * directly to resolveRuntimeProviderConfig().
 */
export async function loadSettings(): Promise<Settings> {
  const pub = await loadPublicSettings();
  return assembleFullSettings(pub);
}

/**
 * Compatibility save wrapper: delegates to savePublicSettings() (so apiKey is
 * NEVER written to chrome.storage.local) and returns the assembled Settings.
 */
export function saveSettings(
  patch: Partial<Settings> | PublicSettingsPatch,
): Promise<Settings> {
  return runSerializedProfileOp(async () => {
    const nextPublic = await applyPublicSettingsPatch(() => patch as PublicSettingsPatch);
    return assembleFullSettings(nextPublic);
  });
}

export function setPreferredTranslationMode(
  mode: PreferredPageTranslationMode,
): Promise<PublicSettings> {
  const normalized: PreferredPageTranslationMode = sanitizePreferredTranslationMode(mode);
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch(() => ({
      preferredTranslationMode: normalized,
    })),
  );
}

export function setSiteAutoAttach(
  patch: Partial<SiteAutoAttachSettings>,
): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch((current) => ({
      siteAutoAttach: {
        allSites:
          typeof patch.allSites === 'boolean' ? patch.allSites : current.siteAutoAttach.allSites,
        origins: patch.origins !== undefined ? patch.origins : current.siteAutoAttach.origins,
      },
    })),
  );
}

export function setDockDomainHidden(domain: string, hidden: boolean): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch((current) => {
      const normalized = domain.trim().toLowerCase();
      if (!normalized) return {};
      const nextSet = new Set(current.hiddenDockDomains);
      if (hidden) {
        nextSet.add(normalized);
      } else {
        nextSet.delete(normalized);
      }
      return { hiddenDockDomains: Array.from(nextSet) };
    }),
  );
}

export function setFloatingDockTopRatio(ratio: number): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch(() => ({
      floatingDockTopRatio: clampDockTopRatio(ratio),
    })),
  );
}

export function setShowFloatingDock(show: boolean): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch(() => ({
      showFloatingDock: Boolean(show),
    })),
  );
}

export function setTranslationStyle(style: TranslationStyle): Promise<PublicSettings> {
  const normalized: TranslationStyle = normalizeTranslationStyle(
    style,
    DEFAULT_PUBLIC_SETTINGS.translationStyle,
  );
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch(() => ({
      translationStyle: normalized,
    })),
  );
}

export function setHighlightKeyPoints(enabled: boolean): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch(() => ({
      highlightKeyPoints: Boolean(enabled),
    })),
  );
}

export interface SetScopedPreferenceInput {
  scope: PreferenceScope;
  scopeKey?: string;
  translationStyle?: TranslationStyle;
  preferredTranslationMode?: PreferredPageTranslationMode;
  clear?: boolean;
}

export function setScopedPreference(input: SetScopedPreferenceInput): Promise<PublicSettings> {
  return runSerializedProfileOp(() =>
    applyPublicSettingsPatch((current) => {
      if (input.scope === 'global') {
        const patch: PublicSettingsPatch = {};
        if (input.translationStyle !== undefined) {
          patch.translationStyle = normalizeTranslationStyle(
            input.translationStyle,
            current.translationStyle,
          );
        }
        if (input.preferredTranslationMode !== undefined) {
          patch.preferredTranslationMode = sanitizePreferredTranslationMode(
            input.preferredTranslationMode,
          );
        }
        return patch;
      }

      const isSite = input.scope === 'site';
      const normalizedKey = isSite
        ? normalizeSitePreferenceKey(input.scopeKey ?? '')
        : normalizeArticlePreferenceKey(input.scopeKey ?? '');
      if (!normalizedKey) {
        return {};
      }

      const currentMap: Record<string, ScopedTranslationPreference> = isSite
        ? { ...(current.sitePreferences ?? {}) }
        : { ...(current.articlePreferences ?? {}) };

      if (input.clear === true) {
        if (!Object.prototype.hasOwnProperty.call(currentMap, normalizedKey)) {
          return {};
        }
        delete currentMap[normalizedKey];
        return isSite ? { sitePreferences: currentMap } : { articlePreferences: currentMap };
      }

      if (current.persistScopedPreferences === false) {
        return {};
      }

      const existing = currentMap[normalizedKey];
      const nextStyle =
        input.translationStyle !== undefined
          ? normalizeTranslationStyle(input.translationStyle, current.translationStyle)
          : existing?.translationStyle;
      const nextMode =
        input.preferredTranslationMode !== undefined
          ? sanitizePreferredTranslationMode(input.preferredTranslationMode)
          : existing?.preferredTranslationMode;

      if (nextStyle === undefined && nextMode === undefined) {
        return {};
      }

      const maxExistingUpdatedAt = Object.values(currentMap).reduce(
        (max, entry) =>
          entry && typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? Math.max(max, entry.updatedAt)
            : max,
        0,
      );
      const now = Math.max(Date.now(), maxExistingUpdatedAt + 1);

      currentMap[normalizedKey] = {
        ...(nextStyle !== undefined ? { translationStyle: nextStyle } : {}),
        ...(nextMode !== undefined ? { preferredTranslationMode: nextMode } : {}),
        updatedAt: now,
      };

      return isSite ? { sitePreferences: currentMap } : { articlePreferences: currentMap };
    }),
  );
}
