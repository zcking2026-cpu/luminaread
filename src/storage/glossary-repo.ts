import { AppError } from '../shared/errors';
import type {
  GlossaryDomain,
  GlossaryScope,
  GlossarySnapshot,
  UserGlossaryEntry,
  UserGlossaryEntryInput,
} from '../shared/types/context';
import { normalizeGlossaryTerm } from '../shared/utils/glossary';
import { normalizePageUrl } from '../shared/utils/url';
import { MAX_GLOSSARY_ENTRIES } from '../shared/validation/limits';
import { getDb, type CacheMetaRecord } from './db';

const CACHE_META_KEY = 'singleton';

function defaultCacheMeta(): CacheMetaRecord {
  return {
    id: CACHE_META_KEY,
    nextEpoch: 0,
    globalClearVersion: 0,
    clearedEpochsByUrl: {},
    evictedClearedEpochWatermark: 0,
    clearedEpochsByUrlAndStyle: {},
    evictedClearedStyleEpochWatermark: 0,
    glossaryRevision: 0,
  };
}

function readGlossaryRevisionFromMeta(meta: CacheMetaRecord | undefined): number {
  return typeof meta?.glossaryRevision === 'number' && Number.isFinite(meta.glossaryRevision)
    ? meta.glossaryRevision
    : 0;
}

function makeGlossaryEntryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `gloss_${crypto.randomUUID()}`;
  }
  return `gloss_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function compareStringsLex(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortGlossaryEntries(entries: UserGlossaryEntry[]): UserGlossaryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareStringsLex(a.id, b.id);
  });
}

function normalizeHttpPageUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return null;
    }
    const normalized = normalizePageUrl(trimmed);
    return normalized || null;
  } catch {
    return null;
  }
}

function normalizeSiteOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeGlossaryScopeKey(scope: GlossaryScope, rawScopeKey?: string): string {
  if (scope === 'global') {
    return '';
  }
  if (scope === 'site') {
    const origin = normalizeSiteOrigin(rawScopeKey ?? '');
    if (!origin) {
      throw new AppError('INVALID_PAYLOAD', '站点级术语必须提供有效的 http/https 站点 origin。');
    }
    return origin;
  }
  const pageUrl = normalizeHttpPageUrl(rawScopeKey ?? '');
  if (!pageUrl) {
    throw new AppError('INVALID_PAYLOAD', '文章级术语必须提供有效的 http/https 页面 URL。');
  }
  return pageUrl;
}

function isEntryApplicableToPage(
  entry: UserGlossaryEntry,
  normalizedPageUrl: string | null,
  siteOrigin: string | null,
): boolean {
  if (entry.scope === 'global') {
    return true;
  }
  if (entry.scope === 'site') {
    return siteOrigin !== null && entry.scopeKey.toLowerCase() === siteOrigin;
  }
  return normalizedPageUrl !== null && entry.scopeKey === normalizedPageUrl;
}

export async function getGlossaryRevision(): Promise<number> {
  const db = await getDb();
  const meta = await db.get('cacheMeta', CACHE_META_KEY);
  return readGlossaryRevisionFromMeta(meta);
}

export async function getUserGlossaryEntryById(
  id: string,
): Promise<UserGlossaryEntry | undefined> {
  const db = await getDb();
  return db.get('userGlossary', id);
}

export async function listUserGlossaryEntries(filter?: {
  scope?: GlossaryScope;
  domain?: GlossaryDomain;
  pageUrl?: string;
}): Promise<UserGlossaryEntry[]> {
  const db = await getDb();
  const rawEntries = filter?.domain
    ? await db.getAllFromIndex('userGlossary', 'by-domain', filter.domain)
    : await db.getAll('userGlossary');

  const rawPageUrl = filter?.pageUrl?.trim() ?? '';
  const hasPageFilter = rawPageUrl.length > 0;
  const normalizedPageUrl = hasPageFilter ? normalizeHttpPageUrl(rawPageUrl) : null;
  const siteOrigin = hasPageFilter ? normalizeSiteOrigin(rawPageUrl) : null;

  const filtered = rawEntries.filter((entry) => {
    if (filter?.scope && entry.scope !== filter.scope) return false;
    if (filter?.domain && entry.domain !== filter.domain) return false;
    if (hasPageFilter && !isEntryApplicableToPage(entry, normalizedPageUrl, siteOrigin)) {
      return false;
    }
    return true;
  });

  return sortGlossaryEntries(filtered);
}

export async function getGlossarySnapshotForPage(pageUrl?: string): Promise<GlossarySnapshot> {
  const db = await getDb();
  const tx = db.transaction(['userGlossary', 'cacheMeta'], 'readonly');
  const [meta, rawEntries] = await Promise.all([
    tx.objectStore('cacheMeta').get(CACHE_META_KEY),
    tx.objectStore('userGlossary').getAll(),
  ]);
  await tx.done;

  const glossaryRevision = readGlossaryRevisionFromMeta(meta);
  const rawPageUrl = pageUrl?.trim() ?? '';
  if (!rawPageUrl) {
    return {
      glossaryRevision,
      entries: sortGlossaryEntries(rawEntries),
    };
  }

  const normalizedPageUrl = normalizeHttpPageUrl(rawPageUrl);
  const siteOrigin = normalizeSiteOrigin(rawPageUrl);
  const applicable = rawEntries.filter((entry) =>
    isEntryApplicableToPage(entry, normalizedPageUrl, siteOrigin),
  );

  return {
    glossaryRevision,
    entries: sortGlossaryEntries(applicable),
  };
}

export async function upsertUserGlossaryEntry(
  input: UserGlossaryEntryInput,
  now: number = Date.now(),
  maxEntries: number = MAX_GLOSSARY_ENTRIES,
): Promise<{
  entry: UserGlossaryEntry;
  glossaryRevision: number;
  affectedTerms: string[];
}> {
  const sourceTerm = input.sourceTerm.trim().replace(/\s+/g, ' ');
  const normalizedSourceTerm = normalizeGlossaryTerm(sourceTerm);
  if (!normalizedSourceTerm) {
    throw new AppError('INVALID_PAYLOAD', '术语原文不能为空。');
  }

  const targetTranslation = input.targetTranslation.trim();
  if (!targetTranslation) {
    throw new AppError('INVALID_PAYLOAD', '术语译文不能为空。');
  }

  const seenAlts = new Set<string>([targetTranslation]);
  const alternatives: string[] = [];
  for (const rawAlt of input.alternatives ?? []) {
    const alt = rawAlt.trim();
    if (!alt || seenAlts.has(alt)) continue;
    seenAlts.add(alt);
    alternatives.push(alt);
  }

  const scope: GlossaryScope = input.scope ?? 'global';
  const scopeKey = normalizeGlossaryScopeKey(scope, input.scopeKey);
  const domain: GlossaryDomain = input.domain ?? 'general';
  const confirmed = input.confirmed ?? true;
  const trimmedNotes = input.notes?.trim();
  const notes = trimmedNotes ? trimmedNotes : undefined;
  const requestedId = input.id?.trim() ? input.id.trim() : undefined;

  const db = await getDb();
  const tx = db.transaction(['userGlossary', 'cacheMeta'], 'readwrite');
  tx.done.catch(() => {});
  const glossaryStore = tx.objectStore('userGlossary');
  const metaStore = tx.objectStore('cacheMeta');

  const existingById = requestedId ? await glossaryStore.get(requestedId) : undefined;
  const sameTermEntries = await glossaryStore
    .index('by-sourceTerm')
    .getAll(normalizedSourceTerm);
  const collision = sameTermEntries.find(
    (entry) =>
      entry.scope === scope && entry.scopeKey === scopeKey && entry.id !== requestedId,
  );

  const isNetNew = !existingById && !collision;
  if (isNetNew) {
    const count = await glossaryStore.count();
    if (count >= Math.max(1, maxEntries)) {
      try {
        tx.abort();
      } catch {
        // Ignore abort errors on already-closing transaction
      }
      throw new AppError('INVALID_PAYLOAD', `自定义术语表已达到上限（${maxEntries} 条）。`);
    }
  }

  if (requestedId && collision) {
    await glossaryStore.delete(collision.id);
  }

  const targetId = requestedId ?? collision?.id ?? makeGlossaryEntryId();
  const createdAt = existingById?.createdAt ?? collision?.createdAt ?? now;

  const entry: UserGlossaryEntry = {
    id: targetId,
    sourceTerm,
    normalizedSourceTerm,
    targetTranslation,
    alternatives,
    domain,
    scope,
    scopeKey,
    source: 'user',
    confirmed,
    ...(notes !== undefined ? { notes } : {}),
    createdAt,
    updatedAt: now,
  };

  await glossaryStore.put(entry);

  const existingMeta = await metaStore.get(CACHE_META_KEY);
  const nextRevision = readGlossaryRevisionFromMeta(existingMeta) + 1;
  await metaStore.put({
    ...(existingMeta ?? defaultCacheMeta()),
    glossaryRevision: nextRevision,
  });
  await tx.done;

  const affectedSet = new Set<string>();
  if (existingById && existingById.sourceTerm !== sourceTerm) {
    affectedSet.add(existingById.sourceTerm);
  }
  if (collision && collision.sourceTerm !== sourceTerm) {
    affectedSet.add(collision.sourceTerm);
  }
  affectedSet.add(sourceTerm);

  return {
    entry,
    glossaryRevision: nextRevision,
    affectedTerms: Array.from(affectedSet),
  };
}

export async function deleteUserGlossaryEntry(id: string): Promise<{
  deleted: boolean;
  glossaryRevision: number;
  affectedTerms: string[];
}> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return {
      deleted: false,
      glossaryRevision: await getGlossaryRevision(),
      affectedTerms: [],
    };
  }

  const db = await getDb();
  const tx = db.transaction(['userGlossary', 'cacheMeta'], 'readwrite');
  const glossaryStore = tx.objectStore('userGlossary');
  const metaStore = tx.objectStore('cacheMeta');

  const existing = await glossaryStore.get(trimmedId);
  const existingMeta = await metaStore.get(CACHE_META_KEY);
  const currentRevision = readGlossaryRevisionFromMeta(existingMeta);

  if (!existing) {
    await tx.done;
    return {
      deleted: false,
      glossaryRevision: currentRevision,
      affectedTerms: [],
    };
  }

  await glossaryStore.delete(trimmedId);
  const nextRevision = currentRevision + 1;
  await metaStore.put({
    ...(existingMeta ?? defaultCacheMeta()),
    glossaryRevision: nextRevision,
  });
  await tx.done;

  return {
    deleted: true,
    glossaryRevision: nextRevision,
    affectedTerms: [existing.sourceTerm],
  };
}
