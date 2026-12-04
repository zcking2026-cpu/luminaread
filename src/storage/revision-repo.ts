import { AppError } from '../shared/errors';
import type {
  ExportedErrorReportBundle,
  RebindTranslationRevisionInput,
  TranslationErrorCategory,
  TranslationErrorReportInput,
  TranslationErrorReportRecord,
  TranslationRevisionInput,
  TranslationRevisionRecord,
} from '../shared/types/context';
import type { TranslationStyle } from '../shared/types/settings';
import { buildRevisionId } from '../shared/utils/revision-anchor';
import { normalizePageUrl } from '../shared/utils/url';
import {
  isBlockedMetadataOrUnspecifiedHost,
  isLocalOrPrivateHostname,
  isPrivateOrIntranetDnsHostname,
} from '../shared/validation/url-security';
import { getDb } from './db';

const DEFAULT_ERROR_REPORT_LIMIT = 200;
const MAX_ERROR_REPORT_LIMIT = 1000;

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_SECRET_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi;
const API_KEY_SECRET_REGEX =
  /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const PRIVATE_IPV4_REGEX =
  /(?<![\d.])(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|169\.254\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?!(?:\d|\.\d))/g;
const BARE_IPV4_HOST_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const VALID_OPAQUE_PROVIDER_FP_REGEX = /^fp:[0-9a-f]{16,64}$/i;

export type RebindTranslationRevisionResult =
  | { ok: true; record: TranslationRevisionRecord }
  | { ok: false; code: 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN'; error: string };

function compareStringsLex(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortRevisions(records: TranslationRevisionRecord[]): TranslationRevisionRecord[] {
  return [...records].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareStringsLex(a.id, b.id);
  });
}

function sortErrorReports(records: TranslationErrorReportRecord[]): TranslationErrorReportRecord[] {
  return [...records].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return compareStringsLex(a.id, b.id);
  });
}

function makeErrorReportId(now: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `err_${now}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `err_${now}_${Math.random().toString(36).slice(2, 10)}`;
}

function isPrivateOrIpHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return true;
  if (
    isLocalOrPrivateHostname(host) ||
    isBlockedMetadataOrUnspecifiedHost(host) ||
    isPrivateOrIntranetDnsHostname(host)
  ) {
    return true;
  }
  const unbracketed = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (BARE_IPV4_HOST_REGEX.test(unbracketed) || unbracketed.includes(':')) {
    return true;
  }
  return false;
}

function redactUrlForExport(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '[redacted-url]';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      return '[redacted-url]';
    }
    if (isPrivateOrIpHostname(parsed.hostname)) {
      return '[private-host]/[redacted]';
    }
    return `${parsed.origin}/[redacted]`;
  } catch {
    return '[redacted-url]';
  }
}

function scrubSensitiveText(text: string): string {
  return text
    .replace(EMAIL_REGEX, '[EMAIL]')
    .replace(BEARER_SECRET_REGEX, '[SECRET]')
    .replace(PRIVATE_IPV4_REGEX, '[IP]')
    .replace(API_KEY_SECRET_REGEX, '[SECRET]');
}

function sanitizeProviderFingerprint(rawFp: string): string {
  const trimmed = rawFp.trim();
  return VALID_OPAQUE_PROVIDER_FP_REGEX.test(trimmed) ? trimmed : '[redacted-fp]';
}

function sanitizeErrorReportForExport(
  record: TranslationErrorReportRecord,
): TranslationErrorReportRecord {
  return {
    ...record,
    pageUrl: redactUrlForExport(record.pageUrl),
    pageTitle: scrubSensitiveText(record.pageTitle),
    sourceText: scrubSensitiveText(record.sourceText),
    translatedText: scrubSensitiveText(record.translatedText),
    ...(record.expectedCorrection !== undefined
      ? { expectedCorrection: scrubSensitiveText(record.expectedCorrection) }
      : {}),
    model: scrubSensitiveText(record.model),
    providerFingerprint: sanitizeProviderFingerprint(record.providerFingerprint),
    ...(record.qualityStatus !== undefined
      ? { qualityStatus: scrubSensitiveText(record.qualityStatus) }
      : {}),
  };
}

export async function listPageRevisions(
  pageUrl: string,
  style?: TranslationStyle,
): Promise<TranslationRevisionRecord[]> {
  const normalizedUrl = normalizePageUrl(pageUrl);
  if (!normalizedUrl) return [];

  const db = await getDb();
  const records = await db.getAllFromIndex('translationRevisions', 'by-pageUrl', normalizedUrl);
  const filtered = style ? records.filter((rec) => rec.style === style) : records;
  return sortRevisions(filtered);
}

export async function listAllRevisions(): Promise<TranslationRevisionRecord[]> {
  const db = await getDb();
  const records = await db.getAll('translationRevisions');
  return sortRevisions(records);
}

export async function getTranslationRevisionById(
  id: string,
): Promise<TranslationRevisionRecord | null> {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const db = await getDb();
  const record = await db.get('translationRevisions', trimmed);
  return record ?? null;
}

export async function upsertTranslationRevision(
  input: TranslationRevisionInput,
  now: number = Date.now(),
): Promise<TranslationRevisionRecord> {
  const normalizedUrl = normalizePageUrl(input.pageUrl);
  if (!normalizedUrl) {
    throw new AppError('INVALID_PAYLOAD', '页面地址无效。');
  }
  const occurrenceKey = input.occurrenceKey.trim();
  if (!occurrenceKey) {
    throw new AppError('INVALID_PAYLOAD', '修订锚点键不能为空。');
  }
  const revisedTranslation = input.revisedTranslation;
  if (!revisedTranslation.trim()) {
    throw new AppError('INVALID_PAYLOAD', '修订后的译文不能为空。');
  }

  const id = buildRevisionId(normalizedUrl, input.style, occurrenceKey);
  const trimmedNote = input.note?.trim();

  const db = await getDb();
  const tx = db.transaction('translationRevisions', 'readwrite');
  const store = tx.objectStore('translationRevisions');
  const existing = await store.get(id);

  const record: TranslationRevisionRecord = {
    id,
    pageUrl: normalizedUrl,
    style: input.style,
    occurrenceKey,
    sectionPathHash: input.sectionPathHash.trim(),
    tagName: input.tagName.trim().toLowerCase() || 'p',
    sourceHash: input.sourceHash.trim(),
    duplicateOccurrenceIndex: Math.max(0, Math.floor(input.duplicateOccurrenceIndex)),
    duplicateGroupSize: Math.max(1, Math.floor(input.duplicateGroupSize)),
    sourceRevision: Math.max(0, Math.floor(input.sourceRevision)),
    anchorContextHash: input.anchorContextHash.trim(),
    sourceText: input.sourceText,
    originalTranslation: input.originalTranslation,
    revisedTranslation,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await store.put(record);
  await tx.done;
  return record;
}

export async function rebindTranslationRevision(
  input: RebindTranslationRevisionInput,
  now: number = Date.now(),
): Promise<RebindTranslationRevisionResult> {
  const sourceRevisionId = input.sourceRevisionId.trim();
  if (!sourceRevisionId) {
    return { ok: false, code: 'NOT_FOUND', error: '原修订记录不存在' };
  }
  const normalizedPageUrl = normalizePageUrl(input.pageUrl);
  if (!normalizedPageUrl) {
    throw new AppError('INVALID_PAYLOAD', '页面地址无效。');
  }
  const occurrenceKey = input.targetDescriptor.occurrenceKey.trim();
  if (!occurrenceKey) {
    throw new AppError('INVALID_PAYLOAD', '修订锚点键不能为空。');
  }

  const db = await getDb();
  const tx = db.transaction('translationRevisions', 'readwrite');
  const store = tx.objectStore('translationRevisions');

  const existing = await store.get(sourceRevisionId);
  if (!existing) {
    await tx.done;
    return { ok: false, code: 'NOT_FOUND', error: '原修订记录不存在' };
  }

  if (existing.pageUrl !== normalizedPageUrl) {
    await tx.done;
    return { ok: false, code: 'FORBIDDEN', error: '禁止跨页面重挂修订' };
  }

  const targetId = buildRevisionId(normalizedPageUrl, input.style, occurrenceKey);
  if (targetId !== existing.id) {
    const occupied = await store.get(targetId);
    if (occupied) {
      await tx.done;
      return {
        ok: false,
        code: 'CONFLICT',
        error: '目标段落已存在人工修订，无法覆盖',
      };
    }
  }

  const target = input.targetDescriptor;
  const rebound: TranslationRevisionRecord = {
    id: targetId,
    pageUrl: normalizedPageUrl,
    style: input.style,
    occurrenceKey,
    sectionPathHash: target.sectionPathHash.trim(),
    tagName: target.tagName.trim().toLowerCase() || 'p',
    sourceHash: target.sourceHash.trim(),
    duplicateOccurrenceIndex: Math.max(0, Math.floor(target.duplicateOccurrenceIndex)),
    duplicateGroupSize: Math.max(1, Math.floor(target.duplicateGroupSize)),
    sourceRevision: Math.max(0, Math.floor(target.sourceRevision)),
    anchorContextHash: target.anchorContextHash.trim(),
    sourceText: target.sourceText,
    originalTranslation: existing.originalTranslation,
    revisedTranslation: existing.revisedTranslation,
    ...(existing.note !== undefined ? { note: existing.note } : {}),
    createdAt: existing.createdAt,
    updatedAt: now,
  };

  if (targetId !== existing.id) {
    await store.delete(existing.id);
  }
  await store.put(rebound);
  await tx.done;
  return { ok: true, record: rebound };
}

export async function deleteTranslationRevision(id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!trimmed) return false;

  const db = await getDb();
  const tx = db.transaction('translationRevisions', 'readwrite');
  const store = tx.objectStore('translationRevisions');
  const existing = await store.get(trimmed);
  if (!existing) {
    await tx.done;
    return false;
  }
  await store.delete(trimmed);
  await tx.done;
  return true;
}

export async function createErrorReport(
  input: TranslationErrorReportInput,
  now: number = Date.now(),
): Promise<TranslationErrorReportRecord> {
  const normalizedUrl = normalizePageUrl(input.pageUrl);
  if (!normalizedUrl) {
    throw new AppError('INVALID_PAYLOAD', '页面地址无效。');
  }
  if (!input.sourceText.trim()) {
    throw new AppError('INVALID_PAYLOAD', '误译上报原文不能为空。');
  }

  const expectedCorrection = input.expectedCorrection?.trim();
  const qualityStatus = input.qualityStatus?.trim();

  const record: TranslationErrorReportRecord = {
    id: makeErrorReportId(now),
    pageUrl: normalizedUrl,
    pageTitle: input.pageTitle.trim(),
    style: input.style,
    category: input.category,
    sourceText: input.sourceText,
    translatedText: input.translatedText,
    ...(expectedCorrection ? { expectedCorrection } : {}),
    model: (input.model ?? '').trim(),
    providerFingerprint: (input.providerFingerprint ?? '').trim(),
    ...(qualityStatus ? { qualityStatus } : {}),
    createdAt: now,
  };

  const db = await getDb();
  const tx = db.transaction('translationErrorReports', 'readwrite');
  await tx.objectStore('translationErrorReports').put(record);
  await tx.done;
  return record;
}

export async function listErrorReports(filter?: {
  pageUrl?: string;
  category?: TranslationErrorCategory;
  limit?: number;
}): Promise<TranslationErrorReportRecord[]> {
  const db = await getDb();
  const rawPageUrl = filter?.pageUrl?.trim() ?? '';
  const normalizedPageUrl = rawPageUrl ? normalizePageUrl(rawPageUrl) : '';

  let records: TranslationErrorReportRecord[];
  if (normalizedPageUrl) {
    records = await db.getAllFromIndex('translationErrorReports', 'by-pageUrl', normalizedPageUrl);
  } else if (filter?.category) {
    records = await db.getAllFromIndex('translationErrorReports', 'by-category', filter.category);
  } else {
    records = await db.getAll('translationErrorReports');
  }

  const filtered = records.filter((rec) => {
    if (normalizedPageUrl && rec.pageUrl !== normalizedPageUrl) return false;
    if (filter?.category && rec.category !== filter.category) return false;
    return true;
  });

  const limit = Math.min(
    MAX_ERROR_REPORT_LIMIT,
    Math.max(1, Math.floor(filter?.limit ?? DEFAULT_ERROR_REPORT_LIMIT)),
  );
  return sortErrorReports(filtered).slice(0, limit);
}

export async function deleteErrorReport(id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!trimmed) return false;

  const db = await getDb();
  const tx = db.transaction('translationErrorReports', 'readwrite');
  const store = tx.objectStore('translationErrorReports');
  const existing = await store.get(trimmed);
  if (!existing) {
    await tx.done;
    return false;
  }
  await store.delete(trimmed);
  await tx.done;
  return true;
}

export async function exportErrorReports(
  sanitized: boolean = false,
  now: number = Date.now(),
): Promise<ExportedErrorReportBundle> {
  const db = await getDb();
  const all = sortErrorReports(await db.getAll('translationErrorReports'));
  const reports = sanitized ? all.map(sanitizeErrorReportForExport) : all;
  return {
    format: 'luminaread-error-reports-v1',
    sanitized: Boolean(sanitized),
    exportedAt: now,
    reports,
  };
}
