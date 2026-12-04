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
  rebindTranslationRevision,
  upsertTranslationRevision,
} from '../../src/storage/revision-repo';
import {
  makePublicProviderFingerprint,
  resetSettingsStoreForTest,
  saveSettings,
} from '../../src/storage/settings-store';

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

  it('A2 F-005: sanitized export redacts private/LAN/IP hosts, scrubs model & qualityStatus, preserves valid fp:<hex> and redacts invalid providerFingerprint', async () => {
    const validFp32 = 'fp:0123456789abcdef0123456789abcdef';
    const validFp16 = 'fp:abcdef0123456789';

    const lanReport = await createErrorReport(
      {
        pageUrl: 'http://192.168.1.50/secret?token=abc',
        pageTitle: 'LAN Console',
        style: 'standard',
        category: 'semantic_mistranslation',
        sourceText: 'Restart gateway.',
        translatedText: '重启网关。',
        model: 'custom-gpt-sk-live1234567890abcd-192.168.1.50',
        providerFingerprint: validFp32,
        qualityStatus: 'status-for-ops@corp.example-Bearer eyJhbGciOiJIUzI1NiJ9',
      },
      7000,
    );

    const loopbackReport = await createErrorReport(
      {
        pageUrl: 'http://127.0.0.1:8080/a',
        pageTitle: 'Local Dev',
        style: 'concise',
        category: 'fact_or_number_loss',
        sourceText: 'Check local server.',
        translatedText: '检查本地服务。',
        model: 'local-10.0.0.5',
        providerFingerprint: 'fp:secret-token',
        qualityStatus: 'legacy_172.16.0.9',
      },
      7100,
    );

    const ipv6Report = await createErrorReport(
      {
        pageUrl: 'http://[::1]:3000/private',
        pageTitle: 'IPv6 Loopback',
        style: 'standard',
        category: 'omission_or_truncation',
        sourceText: 'Check IPv6.',
        translatedText: '检查 IPv6。',
        model: 'gpt-4o-mini',
        providerFingerprint: validFp16,
      },
      7200,
    );

    const metadataReport = await createErrorReport(
      {
        pageUrl: 'http://169.254.169.254/latest/meta-data',
        pageTitle: 'Metadata',
        style: 'standard',
        category: 'omission_or_truncation',
        sourceText: 'Metadata probe.',
        translatedText: '元数据探测。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'openai-compatible|http://192.168.1.50/v1|gpt-4o-mini',
      },
      7300,
    );

    const bundle = await exportErrorReports(true, 8000);
    const byId = new Map(bundle.reports.map((r) => [r.id, r]));

    const cleanLan = byId.get(lanReport.id)!;
    expect(cleanLan.pageUrl).toBe('[private-host]/[redacted]');
    expect(cleanLan.pageUrl).not.toContain('192.168.1.50');
    expect(cleanLan.model).not.toContain('sk-live1234567890abcd');
    expect(cleanLan.model).not.toContain('192.168.1.50');
    expect(cleanLan.model).toContain('[SECRET]');
    expect(cleanLan.model).toContain('[IP]');
    expect(cleanLan.qualityStatus).not.toContain('ops@corp.example');
    expect(cleanLan.qualityStatus).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleanLan.qualityStatus).toContain('[EMAIL]');
    expect(cleanLan.qualityStatus).toContain('[SECRET]');
    expect(cleanLan.providerFingerprint).toBe(validFp32);

    const cleanLoopback = byId.get(loopbackReport.id)!;
    expect(cleanLoopback.pageUrl).toBe('[private-host]/[redacted]');
    expect(cleanLoopback.pageUrl).not.toContain('127.0.0.1');
    expect(cleanLoopback.pageUrl).not.toContain('8080');
    expect(cleanLoopback.model).toContain('[IP]');
    expect(cleanLoopback.model).not.toContain('10.0.0.5');
    expect(cleanLoopback.qualityStatus).toContain('[IP]');
    expect(cleanLoopback.qualityStatus).not.toContain('172.16.0.9');
    expect(cleanLoopback.providerFingerprint).toBe('[redacted-fp]');

    const cleanIpv6 = byId.get(ipv6Report.id)!;
    expect(cleanIpv6.pageUrl).toBe('[private-host]/[redacted]');
    expect(cleanIpv6.providerFingerprint).toBe(validFp16);

    const cleanMeta = byId.get(metadataReport.id)!;
    expect(cleanMeta.pageUrl).toBe('[private-host]/[redacted]');
    expect(cleanMeta.providerFingerprint).toBe('[redacted-fp]');
  });

  it('A2 F-005: sanitized export redacts single-label intranet hostnames and local-only/private DNS suffixes (home.arpa, .internal, .corp, etc.) while preserving public HTTPS origins', async () => {
    const intranetSingleLabel = await createErrorReport(
      {
        pageUrl: 'http://intranet/wiki/secret?token=123',
        pageTitle: 'Intranet Wiki',
        style: 'standard',
        category: 'semantic_mistranslation',
        sourceText: 'Internal wiki page.',
        translatedText: '内网维基页面。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:0123456789abcdef',
      },
      8100,
    );

    const homeArpaHost = await createErrorReport(
      {
        pageUrl: 'https://nas.home.arpa/admin?tab=storage',
        pageTitle: 'NAS Admin',
        style: 'standard',
        category: 'fact_or_number_loss',
        sourceText: 'Storage pool degraded.',
        translatedText: '存储池降级。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:0123456789abcdef',
      },
      8200,
    );

    const corpDnsHost = await createErrorReport(
      {
        pageUrl: 'https://jenkins.internal/job/release-1',
        pageTitle: 'Jenkins Build',
        style: 'standard',
        category: 'omission_or_truncation',
        sourceText: 'Build failed.',
        translatedText: '构建失败。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:0123456789abcdef',
      },
      8300,
    );

    const publicHttpsHost = await createErrorReport(
      {
        pageUrl: 'https://docs.example.com/guide?a=1',
        pageTitle: 'Public Guide',
        style: 'standard',
        category: 'terminology_inconsistency',
        sourceText: 'Public documentation.',
        translatedText: '公开文档。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:0123456789abcdef',
      },
      8400,
    );

    const bundle = await exportErrorReports(true, 8500);
    const byId = new Map(bundle.reports.map((r) => [r.id, r]));

    expect(byId.get(intranetSingleLabel.id)?.pageUrl).toBe('[private-host]/[redacted]');
    expect(byId.get(homeArpaHost.id)?.pageUrl).toBe('[private-host]/[redacted]');
    expect(byId.get(corpDnsHost.id)?.pageUrl).toBe('[private-host]/[redacted]');
    expect(byId.get(publicHttpsHost.id)?.pageUrl).toBe('https://docs.example.com/[redacted]');
  });

  it('A3 F-007: rebindTranslationRevision moves a revision atomically and rejects occupied destination with CONFLICT leaving both untouched', async () => {
    const pageUrl = 'https://docs.example.com/rebind-article';
    const [blkA, blkB, blkC] = buildOccurrenceDescriptors([
      { id: 'a', sectionPath: 'Sec', tagName: 'p', sourceText: 'First paragraph text.' },
      { id: 'b', sectionPath: 'Sec', tagName: 'p', sourceText: 'Second paragraph text.' },
      { id: 'c', sectionPath: 'Sec', tagName: 'p', sourceText: 'Third paragraph text.' },
    ]);

    const revA = await upsertTranslationRevision(
      {
        pageUrl,
        style: 'standard',
        ...blkA.descriptor,
        originalTranslation: '第一段原译文。',
        revisedTranslation: '第一段人工修订。',
        note: '保留备注',
      },
      1000,
    );

    const revB = await upsertTranslationRevision(
      {
        pageUrl,
        style: 'standard',
        ...blkB.descriptor,
        originalTranslation: '第二段原译文。',
        revisedTranslation: '第二段既有修订。',
      },
      1500,
    );

    // 1. Rebinding revA onto occupied blkB -> CONFLICT, leaving BOTH revA and revB untouched
    const conflictRes = await rebindTranslationRevision(
      {
        sourceRevisionId: revA.id,
        pageUrl,
        style: 'standard',
        targetDescriptor: blkB.descriptor,
      },
      2000,
    );
    expect(conflictRes).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await getTranslationRevisionById(revA.id)).toEqual(revA);
    expect(await getTranslationRevisionById(revB.id)).toEqual(revB);

    // 2. Cross-page rebind -> FORBIDDEN
    const crossPageRes = await rebindTranslationRevision(
      {
        sourceRevisionId: revA.id,
        pageUrl: 'https://other.example.com/foreign',
        style: 'standard',
        targetDescriptor: blkC.descriptor,
      },
      2100,
    );
    expect(crossPageRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(await getTranslationRevisionById(revA.id)).toEqual(revA);

    // 3. Missing source -> NOT_FOUND
    const missingRes = await rebindTranslationRevision(
      {
        sourceRevisionId: 'rev:missing',
        pageUrl,
        style: 'standard',
        targetDescriptor: blkC.descriptor,
      },
      2200,
    );
    expect(missingRes).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // 4. Rebinding revA onto unoccupied blkC -> atomic move (old deleted, new created, revisedTranslation/note/createdAt preserved)
    const okRes = await rebindTranslationRevision(
      {
        sourceRevisionId: revA.id,
        pageUrl,
        style: 'standard',
        targetDescriptor: blkC.descriptor,
      },
      3000,
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.record.id).not.toBe(revA.id);
      expect(okRes.record.occurrenceKey).toBe(blkC.descriptor.occurrenceKey);
      expect(okRes.record.anchorContextHash).toBe(blkC.descriptor.anchorContextHash);
      expect(okRes.record.sourceText).toBe(blkC.descriptor.sourceText);
      expect(okRes.record.originalTranslation).toBe('第一段原译文。');
      expect(okRes.record.revisedTranslation).toBe('第一段人工修订。');
      expect(okRes.record.note).toBe('保留备注');
      expect(okRes.record.createdAt).toBe(1000);
      expect(okRes.record.updatedAt).toBe(3000);
      expect(await getTranslationRevisionById(revA.id)).toBeNull();
      expect(await getTranslationRevisionById(okRes.record.id)).toEqual(okRes.record);
    }
    expect(await listPageRevisions(pageUrl)).toHaveLength(2);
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

  it('enforces page scope & conflict atomicity on REBIND_TRANSLATION_REVISION RPC', async () => {
    const contentA = makeContentSender('https://docs.example.com/article', 10, 'doc-a');
    const [b0, b1, b2] = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Guide', tagName: 'p', sourceText: 'Paragraph one.' },
      { id: 'b1', sectionPath: 'Guide', tagName: 'p', sourceText: 'Paragraph two.' },
      { id: 'b2', sectionPath: 'Guide', tagName: 'p', sourceText: 'Paragraph three.' },
    ]);

    const saved0 = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: {
          pageUrl: 'https://docs.example.com/article',
          style: 'standard',
          ...b0.descriptor,
          originalTranslation: '第一段原译。',
          revisedTranslation: '第一段人工修订。',
        },
      },
      contentA,
    );
    expect(saved0.ok).toBe(true);
    const rev0 = (saved0 as { ok: true; data: TranslationRevisionRecord }).data;

    const saved1 = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: {
          pageUrl: 'https://docs.example.com/article',
          style: 'standard',
          ...b1.descriptor,
          originalTranslation: '第二段原译。',
          revisedTranslation: '第二段人工修订。',
        },
      },
      contentA,
    );
    expect(saved1.ok).toBe(true);

    // Seed a foreign revision from study surface
    const foreignSaved = await handleRuntimeMessage(
      {
        type: 'UPSERT_TRANSLATION_REVISION',
        input: makeSampleRevisionInput({ pageUrl: 'https://foreign.example.com/secret' }),
      },
      studySender,
    );
    const foreignRev = (foreignSaved as { ok: true; data: TranslationRevisionRecord }).data;

    // Cross-page pageUrl -> FORBIDDEN
    expect(
      await handleRuntimeMessage(
        {
          type: 'REBIND_TRANSLATION_REVISION',
          input: {
            sourceRevisionId: rev0.id,
            pageUrl: 'https://evil.example.com/other',
            style: 'standard',
            targetDescriptor: b2.descriptor,
          },
        },
        contentA,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Own pageUrl but foreign sourceRevisionId -> FORBIDDEN
    expect(
      await handleRuntimeMessage(
        {
          type: 'REBIND_TRANSLATION_REVISION',
          input: {
            sourceRevisionId: foreignRev.id,
            pageUrl: 'https://docs.example.com/article',
            style: 'standard',
            targetDescriptor: b2.descriptor,
          },
        },
        contentA,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Rebind onto occupied b1 -> CONFLICT
    expect(
      await handleRuntimeMessage(
        {
          type: 'REBIND_TRANSLATION_REVISION',
          input: {
            sourceRevisionId: rev0.id,
            pageUrl: 'https://docs.example.com/article',
            style: 'standard',
            targetDescriptor: b1.descriptor,
          },
        },
        contentA,
      ),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // Rebind onto free b2 -> succeeds atomically
    const rebound = await handleRuntimeMessage(
      {
        type: 'REBIND_TRANSLATION_REVISION',
        input: {
          sourceRevisionId: rev0.id,
          pageUrl: 'https://docs.example.com/article',
          style: 'standard',
          targetDescriptor: b2.descriptor,
        },
      },
      contentA,
    );
    expect(rebound.ok).toBe(true);
    if (rebound.ok) {
      const rec = rebound.data as TranslationRevisionRecord;
      expect(rec.occurrenceKey).toBe(b2.descriptor.occurrenceKey);
      expect(rec.revisedTranslation).toBe('第一段人工修订。');
    }
    expect(await getTranslationRevisionById(rev0.id)).toBeNull();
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

    // Content script creating error report with omitted provenance -> stores explicit 'unknown' without inventing from current settings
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
    expect(report?.model).toBe('unknown');
    expect(report?.providerFingerprint).toBe('unknown');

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

  it('A1 F-009: CREATE_ERROR_REPORT preserves supplied partial provenance and stores omitted/empty model or providerFingerprint as unknown instead of fabricating from active fast/primary settings', async () => {
    const primaryProvider = {
      id: 'primary',
      name: 'Primary OpenAI',
      type: 'openai-compatible' as const,
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-primary-secret',
      model: 'gpt-4o',
      stripOriginHeader: false,
    };
    const fastProvider = {
      id: 'fast',
      name: 'Fast Local',
      type: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
      model: 'qwen2.5:7b',
      stripOriginHeader: true,
    };
    await saveSettings({
      primaryProvider,
      fastTranslationProvider: fastProvider,
    });
    const primaryFp = makePublicProviderFingerprint(primaryProvider);
    const contentA = makeContentSender('https://docs.example.com/article', 10, 'doc-a');

    // Submit primary's opaque providerFingerprint with omitted model -> keeps primaryFp & stores model: 'unknown'
    const partialRes = await handleRuntimeMessage(
      {
        type: 'CREATE_ERROR_REPORT',
        input: {
          pageUrl: 'https://docs.example.com/article',
          pageTitle: 'Docs Article',
          style: 'standard',
          category: 'semantic_mistranslation',
          sourceText: 'Original paragraph text.',
          translatedText: '原始段落译文。',
          providerFingerprint: primaryFp,
        },
      },
      contentA,
    );
    expect(partialRes.ok).toBe(true);
    if (partialRes.ok) {
      const rec = partialRes.data as TranslationErrorReportRecord;
      expect(rec.providerFingerprint).toBe(primaryFp);
      expect(rec.model).toBe('unknown');
      expect(rec.style).toBe('standard');
    }

    // Submit whitespace-only model and omitted providerFingerprint -> both explicitly stored as 'unknown'
    const emptyRes = await handleRuntimeMessage(
      {
        type: 'CREATE_ERROR_REPORT',
        input: {
          pageUrl: 'https://docs.example.com/article',
          pageTitle: 'Docs Article',
          style: 'concise',
          category: 'omission_or_truncation',
          sourceText: 'Second paragraph text.',
          translatedText: '第二段译文。',
          model: '   ',
        },
      },
      contentA,
    );
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      const rec = emptyRes.data as TranslationErrorReportRecord;
      expect(rec.model).toBe('unknown');
      expect(rec.providerFingerprint).toBe('unknown');
      expect(rec.style).toBe('concise');
    }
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

    // REBIND_TRANSLATION_REVISION schema validation
    const [targetItem] = buildOccurrenceDescriptors([
      { id: 't0', sectionPath: 'Sec', tagName: 'p', sourceText: 'Rebind target.' },
    ]);
    expect(
      validateRuntimeRequest({
        type: 'REBIND_TRANSLATION_REVISION',
        input: {
          sourceRevisionId: 'rev:abc',
          pageUrl: 'https://docs.example.com/article',
          style: 'standard',
          targetDescriptor: targetItem.descriptor,
        },
      }).ok,
    ).toBe(true);
    expect(
      validateRuntimeRequest({
        type: 'REBIND_TRANSLATION_REVISION',
        input: {
          sourceRevisionId: 'rev:abc',
          pageUrl: 'https://docs.example.com/article',
          style: 'standard',
          targetDescriptor: {
            ...targetItem.descriptor,
            duplicateOccurrenceIndex: 1,
            duplicateGroupSize: 1,
          },
        },
      }).ok,
    ).toBe(false);

    // WORD_LOOKUP forceDeepExplain & TRANSLATE_BATCH navigationGeneration
    const wordLookupValid = validateStreamRequest({
      kind: 'WORD_LOOKUP',
      word: 'idempotent',
      sentence: 'This call is idempotent.',
      paragraph: 'This call is idempotent.',
      sourceUrl: 'https://docs.example.com/a',
      sourceTitle: 'Docs',
      forceDeepExplain: true,
    });
    expect(wordLookupValid.ok).toBe(true);
    if (wordLookupValid.ok && wordLookupValid.value.kind === 'WORD_LOOKUP') {
      expect(wordLookupValid.value.forceDeepExplain).toBe(true);
    }
    expect(
      validateStreamRequest({
        kind: 'WORD_LOOKUP',
        word: 'idempotent',
        sentence: 'This call is idempotent.',
        paragraph: 'This call is idempotent.',
        sourceUrl: 'https://docs.example.com/a',
        sourceTitle: 'Docs',
        forceDeepExplain: 'yes',
      }).ok,
    ).toBe(false);

    const batchValid = validateStreamRequest({
      kind: 'TRANSLATE_BATCH',
      texts: ['Hello world.'],
      pageTitle: 'Docs',
      navigationGeneration: 4,
    });
    expect(batchValid.ok).toBe(true);
    if (batchValid.ok && batchValid.value.kind === 'TRANSLATE_BATCH') {
      expect(batchValid.value.navigationGeneration).toBe(4);
    }
    expect(
      validateStreamRequest({
        kind: 'TRANSLATE_BATCH',
        texts: ['Hello world.'],
        pageTitle: 'Docs',
        navigationGeneration: -1,
      }).ok,
    ).toBe(false);
  });
});
