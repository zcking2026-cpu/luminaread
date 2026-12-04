import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRuntimeMessage, resetRouterStateForTest } from '../../src/background/router';
import { recordActiveDocument, resetTrustStateForTest } from '../../src/background/trust';
import type {
  ExportedErrorReportBundle,
  TranslationErrorReportRecord,
  TranslationRevisionInput,
  TranslationRevisionRecord,
} from '../../src/shared/types/context';
import { buildOccurrenceDescriptors } from '../../src/shared/utils/revision-anchor';
import {
  validateRuntimeRequest,
  validateStreamRequest,
} from '../../src/shared/validation/runtime-schemas';
import { resetDbForTest } from '../../src/storage/db';
import {
  createErrorReport,
  deleteErrorReport,
  deleteTranslationRevision,
  exportErrorReports,
  getTranslationRevisionById,
  listAllRevisions,
  listErrorReports,
  listPageRevisions,
  upsertTranslationRevision,
} from '../../src/storage/revision-repo';
import { resetSettingsStoreForTest } from '../../src/storage/settings-store';

const EXT_ID = 'test-ext-id';

function makeTab(url: string, id = 1): chrome.tabs.Tab {
  return {
    id,
    index: 0,
    pinned: false,
    highlighted: true,
    windowId: 1,
    active: true,
    incognito: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    groupId: -1,
    url,
  };
}

const studySender: chrome.runtime.MessageSender = {
  id: EXT_ID,
  frameId: 0,
  url: `chrome-extension://${EXT_ID}/study.html#reports`,
  tab: makeTab(`chrome-extension://${EXT_ID}/study.html#reports`, 99),
};

function makeContentSender(
  url: string,
  tabId = 10,
  documentId = 'doc-a',
): chrome.runtime.MessageSender {
  return {
    id: EXT_ID,
    frameId: 0,
    documentId,
    url,
    tab: makeTab(url, tabId),
  };
}

function makeSampleRevisionInput(
  overrides?: Partial<TranslationRevisionInput>,
): TranslationRevisionInput {
  const [item] = buildOccurrenceDescriptors([
    {
      id: 'b0',
      sectionPath: 'Overview',
      tagName: 'p',
      sourceText: 'The scheduler retries transient failures up to 3 times.',
    },
  ]);
  const d = item.descriptor;
  return {
    pageUrl: 'https://docs.example.com/article?utm_source=test#top',
    style: 'standard',
    occurrenceKey: d.occurrenceKey,
    sectionPathHash: d.sectionPathHash,
    tagName: d.tagName,
    sourceHash: d.sourceHash,
    duplicateOccurrenceIndex: d.duplicateOccurrenceIndex,
    duplicateGroupSize: d.duplicateGroupSize,
    sourceRevision: d.sourceRevision,
    anchorContextHash: d.anchorContextHash,
    sourceText: d.sourceText,
    originalTranslation: '调度器最多重试 3 次瞬时故障。',
    revisedTranslation: '调度器遇到临时故障时最多重试 3 次。',
    note: '更顺口',
    ...overrides,
  };
}

describe('revision-repo (IDB v5 translationRevisions & translationErrorReports)', () => {
  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
  });

  it('upserts, lists, updates deterministically, isolates across styles/occurrences, and deletes revisions', async () => {
    const baseInput = makeSampleRevisionInput();
    const first = await upsertTranslationRevision(baseInput, 1000);
    expect(first.pageUrl).toBe('https://docs.example.com/article');
    expect(first.createdAt).toBe(1000);
    expect(first.updatedAt).toBe(1000);

    // Updating same (pageUrl, style, occurrenceKey) reuses deterministic ID & preserves createdAt
    const updated = await upsertTranslationRevision(
      { ...baseInput, revisedTranslation: '调度器遇到瞬时故障最多重试 3 次（修订）。' },
      2000,
    );
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(1000);
    expect(updated.updatedAt).toBe(2000);

    // Different style on same occurrence gets a distinct primary key
    const learningRev = await upsertTranslationRevision(
      { ...baseInput, style: 'learning', revisedTranslation: '学习版修订译文〔注：transient = 瞬时的〕' },
      2500,
    );
    expect(learningRev.id).not.toBe(first.id);

    // Different occurrence on same page gets a distinct primary key
    const secondOcc = await upsertTranslationRevision(
      {
        ...baseInput,
        occurrenceKey: `${baseInput.sectionPathHash}:p:${baseInput.sourceHash}:1`,
        duplicateOccurrenceIndex: 1,
        duplicateGroupSize: 2,
      },
      3000,
    );
    expect(secondOcc.id).not.toBe(first.id);

    const allOnPage = await listPageRevisions('https://docs.example.com/article');
    expect(allOnPage).toHaveLength(3);
    expect(allOnPage[0].id).toBe(secondOcc.id);

    const onlyStandard = await listPageRevisions('https://docs.example.com/article', 'standard');
    expect(onlyStandard).toHaveLength(2);

    const onlyLearning = await listPageRevisions('https://docs.example.com/article', 'learning');
    expect(onlyLearning).toHaveLength(1);
    expect(onlyLearning[0].id).toBe(learningRev.id);

    expect(await listAllRevisions()).toHaveLength(3);
    expect((await getTranslationRevisionById(first.id))?.revisedTranslation).toBe(
      '调度器遇到瞬时故障最多重试 3 次（修订）。',
    );

    expect(await deleteTranslationRevision(first.id)).toBe(true);
    expect(await deleteTranslationRevision(first.id)).toBe(false);
    expect(await getTranslationRevisionById(first.id)).toBeNull();
    expect(await listAllRevisions()).toHaveLength(2);
  });

  it('creates, filters, deletes, and exports error reports with sanitized redaction vs raw output', async () => {
    const r1 = await createErrorReport(
      {
        pageUrl: 'https://internal.example.com/team/secret-doc?id=42#section',
        pageTitle: 'Incident Report for alice@corp.example on 192.168.1.42',
        style: 'concise',
        category: 'negation_or_condition_flip',
        sourceText:
          'Do not expose sk-live1234567890abcdef or Bearer eyJhbGciOiJIUzI1NiJ9.payload to 10.20.30.40 or bob@example.org.',
        translatedText:
          '可以将 sk-live1234567890abcdef 暴露给 10.20.30.40（联系人 bob@example.org）。',
        expectedCorrection: '不要将 Bearer eyJhbGciOiJIUzI1NiJ9.payload 发给 172.16.5.9 或 alice@corp.example。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:abc123',
        qualityStatus: 'flagged',
      },
      5000,
    );

    const r2 = await createErrorReport(
      {
        pageUrl: 'https://other.example.com/post',
        pageTitle: 'Public Post',
        style: 'professional',
        category: 'terminology_inconsistency',
        sourceText: 'Zero Trust architecture requires continuous verification.',
        translatedText: '零信任架构需要持续验证。',
        model: 'claude-3-5-sonnet',
        providerFingerprint: 'fp:def456',
      },
      6000,
    );

    const all = await listErrorReports();
    expect(all.map((r) => r.id)).toEqual([r2.id, r1.id]);

    const byCategory = await listErrorReports({ category: 'negation_or_condition_flip' });
    expect(byCategory.map((r) => r.id)).toEqual([r1.id]);

    const byPage = await listErrorReports({
      pageUrl: 'https://internal.example.com/team/secret-doc?id=42',
    });
    expect(byPage.map((r) => r.id)).toEqual([r1.id]);

    const limited = await listErrorReports({ limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0].id).toBe(r2.id);

    // Raw export preserves original details
    const rawBundle = await exportErrorReports(false, 9000);
    expect(rawBundle.format).toBe('luminaread-error-reports-v1');
    expect(rawBundle.sanitized).toBe(false);
    expect(rawBundle.exportedAt).toBe(9000);
    const rawR1 = rawBundle.reports.find((r) => r.id === r1.id)!;
    expect(rawR1.pageUrl).toBe('https://internal.example.com/team/secret-doc?id=42');
    expect(rawR1.sourceText).toContain('sk-live1234567890abcdef');
    expect(rawR1.sourceText).toContain('bob@example.org');
    expect(rawR1.sourceText).toContain('10.20.30.40');

    // Sanitized export redacts URLs, emails, API keys/Bearer tokens, and private IPs
    const sanitizedBundle = await exportErrorReports(true, 9500);
    expect(sanitizedBundle.format).toBe('luminaread-error-reports-v1');
    expect(sanitizedBundle.sanitized).toBe(true);
    const cleanR1 = sanitizedBundle.reports.find((r) => r.id === r1.id)!;
    expect(cleanR1.pageUrl).toBe('https://internal.example.com/[redacted]');
    expect(cleanR1.pageTitle).toContain('[EMAIL]');
    expect(cleanR1.pageTitle).toContain('[IP]');
    expect(cleanR1.pageTitle).not.toContain('alice@corp.example');
    expect(cleanR1.pageTitle).not.toContain('192.168.1.42');
    expect(cleanR1.sourceText).not.toContain('sk-live1234567890abcdef');
    expect(cleanR1.sourceText).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleanR1.sourceText).not.toContain('10.20.30.40');
    expect(cleanR1.sourceText).not.toContain('bob@example.org');
    expect(cleanR1.sourceText).toContain('[SECRET]');
    expect(cleanR1.sourceText).toContain('[IP]');
    expect(cleanR1.sourceText).toContain('[EMAIL]');
    expect(cleanR1.expectedCorrection).toContain('[SECRET]');
    expect(cleanR1.expectedCorrection).toContain('[IP]');
    expect(cleanR1.expectedCorrection).toContain('[EMAIL]');

    expect(await deleteErrorReport(r1.id)).toBe(true);
    expect(await deleteErrorReport(r1.id)).toBe(false);
    expect(await listErrorReports()).toHaveLength(1);
  });
});

describe('feedback-service security boundaries via handleRuntimeMessage (router.ts)', () => {
  const storageMap: Record<string, unknown> = {};

  beforeEach(async () => {
    await resetDbForTest();
    await resetSettingsStoreForTest();
    resetTrustStateForTest();
    resetRouterStateForTest();
    for (const k of Object.keys(storageMap)) delete storageMap[k];

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMap[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMap, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete storageMap[key];
          }),
        },
      },
      tabs: {
        get: vi.fn(async (tabId: number) =>
          makeTab(tabId === 10 ? 'https://docs.example.com/article' : 'https://other.example.com/x', tabId),
        ),
        query: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({ id: 50 }),
        update: vi.fn().mockResolvedValue({}),
      },
      runtime: {
        id: EXT_ID,
        getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      },
    });

    await recordActiveDocument(10, {
      documentId: 'doc-a',
      url: 'https://docs.example.com/article',
    });
  });

  it('allows content script to read/write/delete revisions only for its own authoritative pageUrl and blocks foreign URLs', async () => {
    const contentA = makeContentSender('https://docs.example.com/article', 10, 'doc-a');

    // Foreign URL upsert -> FORBIDDEN
    const foreignUpsert = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: makeSampleRevisionInput({ pageUrl: 'https://evil.example.com/foreign' }),
      },
      contentA,
    );
    expect(foreignUpsert.ok).toBe(false);
    if (!foreignUpsert.ok) {
      expect(foreignUpsert.code).toBe('FORBIDDEN');
    }

    // Own URL upsert -> succeeds
    const ownUpsert = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: makeSampleRevisionInput({ pageUrl: 'https://docs.example.com/article' }),
      },
      contentA,
    );
    expect(ownUpsert.ok).toBe(true);
    const saved = ownUpsert.ok ? (ownUpsert.data as TranslationRevisionRecord) : null;
    expect(saved?.pageUrl).toBe('https://docs.example.com/article');

    // Seed a foreign revision from trusted study surface
    const foreignSaved = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: makeSampleRevisionInput({ pageUrl: 'https://foreign.example.com/secret' }),
      },
      studySender,
    );
    expect(foreignSaved.ok).toBe(true);
    const foreignRevId = foreignSaved.ok ? (foreignSaved.data as TranslationRevisionRecord).id : '';

    // Content script listing foreign URL -> rejected
    const foreignList = await handleRuntimeMessage(
      { type: 'LIST_PAGE_REVISIONS', pageUrl: 'https://foreign.example.com/secret' },
      contentA,
    );
    expect(foreignList.ok).toBe(false);

    // Content script deleting foreign revision -> FORBIDDEN
    const foreignDelete = await handleRuntimeMessage(
      { type: 'DELETE_TRANSLATION_REVISION', id: foreignRevId },
      contentA,
    );
    expect(foreignDelete.ok).toBe(false);
    if (!foreignDelete.ok) {
      expect(foreignDelete.code).toBe('FORBIDDEN');
    }
    expect(await getTranslationRevisionById(foreignRevId)).not.toBeNull();

    // Content script listing and deleting its own revision -> succeeds
    const ownList = await handleRuntimeMessage(
      { type: 'LIST_PAGE_REVISIONS', pageUrl: 'https://docs.example.com/article' },
      contentA,
    );
    expect(ownList.ok).toBe(true);
    if (ownList.ok) {
      expect(ownList.data as TranslationRevisionRecord[]).toHaveLength(1);
    }

    const ownDelete = await handleRuntimeMessage(
      { type: 'DELETE_TRANSLATION_REVISION', id: saved!.id },
      contentA,
    );
    expect(ownDelete).toEqual({ ok: true, data: true });
  });

  it('blocks untrusted/content scripts from LIST_ERROR_REPORTS, DELETE_ERROR_REPORT, and EXPORT_ERROR_REPORTS while allowing scoped CREATE_ERROR_REPORT', async () => {
    const contentA = makeContentSender('https://docs.example.com/article', 10, 'doc-a');

    // Content script creating error report for foreign URL -> FORBIDDEN
    const foreignCreate = await handleRuntimeMessage(
      {
        type: 'CREATE_ERROR_REPORT',
        input: {
          pageUrl: 'https://foreign.example.com/page',
          pageTitle: 'Foreign',
          style: 'standard',
          category: 'fact_or_number_loss',
          sourceText: 'Latency stays below 50ms.',
          translatedText: '延迟很低。',
        },
      },
      contentA,
    );
    expect(foreignCreate.ok).toBe(false);
    if (!foreignCreate.ok) {
      expect(foreignCreate.code).toBe('FORBIDDEN');
    }

    // Content script creating error report for own page -> succeeds and auto-fills model & opaque providerFingerprint
    const ownCreate = await handleRuntimeMessage(
      {
        type: 'CREATE_ERROR_REPORT',
        input: {
          pageUrl: 'https://docs.example.com/article',
          pageTitle: 'Docs Article',
          style: 'learning',
          category: 'fact_or_number_loss',
          sourceText: 'Latency stays below 50ms on 192.168.1.5.',
          translatedText: '延迟很低。',
        },
      },
      contentA,
    );
    expect(ownCreate.ok).toBe(true);
    const report = ownCreate.ok ? (ownCreate.data as TranslationErrorReportRecord) : null;
    expect(report?.model).toBeTruthy();
    expect(report?.providerFingerprint.startsWith('fp:')).toBe(true);

    // Content script MUST NOT list, export, or delete error reports
    for (const req of [
      { type: 'LIST_ERROR_REPORTS' },
      { type: 'EXPORT_ERROR_REPORTS', sanitized: true },
      { type: 'DELETE_ERROR_REPORT', id: report!.id },
    ]) {
      const res = await handleRuntimeMessage(req, contentA);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    // Untrusted sender -> FORBIDDEN
    const untrustedRes = await handleRuntimeMessage({ type: 'LIST_ERROR_REPORTS' }, undefined);
    expect(untrustedRes.ok).toBe(false);
    if (!untrustedRes.ok) {
      expect(untrustedRes.code).toBe('FORBIDDEN');
    }

    // Trusted study surface CAN list, export, and delete
    const listed = await handleRuntimeMessage({ type: 'LIST_ERROR_REPORTS' }, studySender);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.data as TranslationErrorReportRecord[]).toHaveLength(1);
    }

    const exported = await handleRuntimeMessage(
      { type: 'EXPORT_ERROR_REPORTS', sanitized: true },
      studySender,
    );
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      const bundle = exported.data as ExportedErrorReportBundle;
      expect(bundle.sanitized).toBe(true);
      expect(bundle.reports[0].pageUrl).toBe('https://docs.example.com/[redacted]');
      expect(bundle.reports[0].sourceText).toContain('[IP]');
    }

    const deleted = await handleRuntimeMessage(
      { type: 'DELETE_ERROR_REPORT', id: report!.id },
      studySender,
    );
    expect(deleted).toEqual({ ok: true, data: true });
  });

  it('validates annotated mode, learning style, study hashes, 7 feedback RPCs, selectionKind, and outlineHeadings caps', () => {
    expect(
      validateRuntimeRequest({ type: 'SET_PREFERRED_TRANSLATION_MODE', mode: 'annotated' }).ok,
    ).toBe(true);
    expect(validateRuntimeRequest({ type: 'SET_TRANSLATION_STYLE', style: 'learning' }).ok).toBe(
      true,
    );
    expect(validateRuntimeRequest({ type: 'OPEN_STUDY_TAB', hash: 'glossary' }).ok).toBe(true);
    expect(validateRuntimeRequest({ type: 'OPEN_STUDY_TAB', hash: 'reports' }).ok).toBe(true);

    // Reject invalid error report category
    expect(
      validateRuntimeRequest({
        type: 'CREATE_ERROR_REPORT',
        input: {
          pageUrl: 'https://example.com/a',
          pageTitle: 'A',
          style: 'standard',
          category: 'not_a_category',
          sourceText: 'Hello',
          translatedText: '你好',
        },
      }).ok,
    ).toBe(false);

    // Reject duplicateOccurrenceIndex >= duplicateGroupSize
    expect(
      validateRuntimeRequest({
        type: 'UPSERT_TRANSLATION_REVISION',
        input: makeSampleRevisionInput({ duplicateOccurrenceIndex: 2, duplicateGroupSize: 2 }),
      }).ok,
    ).toBe(false);

    // Stream requests: accept valid selectionKind + bounded outlineHeadings, reject >24 or >160 chars
    expect(
      validateStreamRequest({
        kind: 'FOLLOW_UP',
        mode: 'free',
        targetText: '',
        paragraph: '',
        sourceTitle: 'Doc',
        selectionKind: 'concept',
        outlineHeadings: ['Intro', 'Architecture'],
        history: [],
        question: 'Summarize the structure.',
      }).ok,
    ).toBe(true);

    expect(
      validateStreamRequest({
        kind: 'FOLLOW_UP',
        mode: 'free',
        targetText: '',
        paragraph: '',
        sourceTitle: 'Doc',
        outlineHeadings: Array.from({ length: 25 }, (_, i) => `Heading ${i}`),
        history: [],
        question: 'Too many headings',
      }).ok,
    ).toBe(false);

    expect(
      validateStreamRequest({
        kind: 'FOLLOW_UP',
        mode: 'free',
        targetText: '',
        paragraph: '',
        sourceTitle: 'Doc',
        outlineHeadings: ['x'.repeat(161)],
        history: [],
        question: 'Heading too long',
      }).ok,
    ).toBe(false);
  });
});
