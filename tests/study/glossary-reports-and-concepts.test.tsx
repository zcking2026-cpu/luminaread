import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { handleRuntimeMessage } from '../../src/background/router';
import {
  DEFAULT_PUBLIC_SETTINGS,
  type AdminSettingsView,
  type PublicSettingsPatch,
} from '../../src/shared/types/settings';
import { makeProviderFingerprint } from '../../src/shared/utils/url';
import { resetDbForTest } from '../../src/storage/db';
import { upsertUserGlossaryEntry } from '../../src/storage/glossary-repo';
import { upsertConceptCard } from '../../src/storage/learning-repo';
import { createErrorReport, upsertTranslationRevision } from '../../src/storage/revision-repo';
import { resetSettingsStoreForTest, savePublicSettings, setScopedPreference } from '../../src/storage/settings-store';
import { upsertWordSense } from '../../src/storage/word-repo';
import { ErrorReportView } from '../../src/study/components/ErrorReportView';
import { NOTEBOOK_PAGE_SIZE, NotebookView } from '../../src/study/components/NotebookView';
import { SettingsView } from '../../src/study/components/SettingsView';
import { StudyApp } from '../../src/study/components/StudyApp';
import { UserGlossaryView } from '../../src/study/components/UserGlossaryView';
import {
  buildPriceDraft,
  parsePriceDraft,
} from '../../src/study/components/settings/PricingSettingsSection';

const EXT_ID = 'luminaread-test-ext-id';
const TRUSTED_STUDY_SENDER: chrome.runtime.MessageSender = {
  id: EXT_ID,
  url: `chrome-extension://${EXT_ID}/study.html`,
  frameId: 0,
  tab: { id: 910, url: `chrome-extension://${EXT_ID}/study.html` } as chrome.tabs.Tab,
};

function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Blob read failed'));
    reader.readAsText(blob);
  });
}

function stubChromeWithRouter() {
  const storageData: Record<string, unknown> = {};
  const sendMessageMock = vi.fn(async (req: unknown) =>
    handleRuntimeMessage(req, TRUSTED_STUDY_SENDER),
  );
  vi.stubGlobal('chrome', {
    runtime: {
      id: EXT_ID,
      getURL: (path: string) => `chrome-extension://${EXT_ID}/${path}`,
      sendMessage: sendMessageMock,
    },
    storage: {
      local: {
        get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
          if (keys == null) return { ...storageData };
          if (typeof keys === 'string') {
            return keys in storageData ? { [keys]: storageData[keys] } : {};
          }
          if (Array.isArray(keys)) {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (k in storageData) out[k] = storageData[k];
            }
            return out;
          }
          const out: Record<string, unknown> = {};
          for (const [k, defVal] of Object.entries(keys)) {
            out[k] = k in storageData ? storageData[k] : defVal;
          }
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            delete storageData[k];
          }
        }),
        setAccessLevel: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    permissions: {
      getAll: vi.fn(async () => ({ origins: [] })),
      contains: vi.fn(async () => true),
      request: vi.fn(async () => true),
    },
    commands: {
      getAll: vi.fn(async () => []),
    },
    tabs: {
      create: vi.fn(async () => ({})),
      sendMessage: vi.fn(async () => undefined),
    },
  });
  return sendMessageMock;
}

describe('Phase 5 & Phase 7 Wave 2 Quiet Study UI', () => {
  beforeEach(async () => {
    window.location.hash = '#puzzle';
    await resetDbForTest();
    resetSettingsStoreForTest();
    stubChromeWithRouter();
  });

  describe('StudyApp & StudyNav glossary/reports tabs', () => {
    it('routes #glossary and #reports hashes and switches tabs via StudyNav', async () => {
      window.location.hash = '#glossary';
      render(<StudyApp openStream={vi.fn()} />);

      await waitFor(() => {
        expect(screen.getByRole('tab', { name: '术语库' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByText(/生效优先级：用户文章级 > 用户站点级 > 用户全局/)).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('tab', { name: '纠错记录' }));
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: '纠错记录' })).toHaveAttribute('aria-selected', 'true');
        expect(
          screen.getByText(
            '所有翻译纠错记录仅存储于本地 IndexedDB，绝不自动外传。可按需手动导出脱敏回归集。',
          ),
        ).toBeInTheDocument();
      });
      expect(window.location.hash).toBe('#reports');
    });
  });

  describe('UserGlossaryView', () => {
    it('lists entries, adds confirmed term, highlights cross-scope precedence, filters by domain, and deletes term', async () => {
      await upsertUserGlossaryEntry({
        sourceTerm: 'Zero Trust',
        targetTranslation: '零信任',
        alternatives: ['零信任安全'],
        domain: 'cybersecurity',
        scope: 'global',
        confirmed: true,
        notes: '全局安全译法',
      });
      await upsertUserGlossaryEntry({
        sourceTerm: 'Zero Trust',
        targetTranslation: '零信任体系',
        domain: 'cybersecurity',
        scope: 'site',
        scopeKey: 'https://docs.example.com',
        confirmed: true,
      });

      const sendMessageMock = stubChromeWithRouter();
      render(<UserGlossaryView />);

      await waitFor(() => {
        expect(screen.getAllByText('Zero Trust')).toHaveLength(2);
        expect(screen.getByText(/高优先级生效（站点级优先）/)).toBeInTheDocument();
        expect(screen.getByText(/被更高优先级覆盖：优先使用「零信任体系」（站点级）/)).toBeInTheDocument();
      });

      // Add a new confirmed AI/ML term
      fireEvent.change(screen.getByLabelText('英文术语'), {
        target: { value: 'KV Cache' },
      });
      fireEvent.change(screen.getByLabelText('中文译法'), {
        target: { value: '键值缓存' },
      });
      fireEvent.change(screen.getByLabelText(/备选译法/), {
        target: { value: 'KV 缓存, 键值对缓存' },
      });
      fireEvent.change(screen.getByLabelText('所属领域'), {
        target: { value: 'ai_ml' },
      });
      fireEvent.click(screen.getByRole('button', { name: '添加术语' }));

      await waitFor(() => {
        expect(screen.getByText('KV Cache')).toBeInTheDocument();
        expect(screen.getByText('键值缓存')).toBeInTheDocument();
        expect(screen.getByText(/KV 缓存 \/ 键值对缓存/)).toBeInTheDocument();
      });
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'UPSERT_GLOSSARY_ENTRY',
          input: expect.objectContaining({
            sourceTerm: 'KV Cache',
            targetTranslation: '键值缓存',
            domain: 'ai_ml',
            scope: 'global',
            confirmed: true,
          }),
        }),
      );

      // Filter by domain = ai_ml
      fireEvent.change(screen.getByLabelText('按领域筛选'), {
        target: { value: 'ai_ml' },
      });
      expect(screen.getByText('KV Cache')).toBeInTheDocument();
      expect(screen.queryByText('Zero Trust')).not.toBeInTheDocument();

      // Delete the filtered KV Cache entry
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await waitFor(() => {
        expect(sendMessageMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'DELETE_GLOSSARY_ENTRY' }),
        );
        expect(screen.queryByText('KV Cache')).not.toBeInTheDocument();
      });
    });
  });

  describe('ErrorReportView', () => {
    it('lists reports, filters by category, exports sanitized JSON bundle, and deletes report', async () => {
      await createErrorReport({
        pageUrl: 'https://docs.example.com/security?token=secret',
        pageTitle: 'Security Guide',
        style: 'professional',
        category: 'negation_or_condition_flip',
        sourceText: 'Do not expose credentials to alice@example.com.',
        translatedText: '可以将凭据暴露给 alice@example.com。',
        expectedCorrection: '切勿将凭据暴露给 alice@example.com。',
        model: 'gpt-4o-mini',
        providerFingerprint: 'fp:openai-mini',
        qualityStatus: 'potential_ambiguity',
      });
      await createErrorReport({
        pageUrl: 'https://blog.example.org/perf',
        pageTitle: 'Performance Notes',
        style: 'standard',
        category: 'fact_or_number_loss',
        sourceText: 'Latency dropped by 42%.',
        translatedText: '延迟有所下降。',
        model: 'deepseek-chat',
        providerFingerprint: 'fp:deepseek',
      });

      const sendMessageMock = stubChromeWithRouter();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const capturedBlobs: Blob[] = [];
      Object.defineProperty(URL, 'createObjectURL', {
        value: vi.fn((blob: Blob) => {
          capturedBlobs.push(blob);
          return `blob:mock-report-${capturedBlobs.length}`;
        }),
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: vi.fn(),
        configurable: true,
        writable: true,
      });
      const anchorClickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => {});

      try {
        render(<ErrorReportView />);

        await waitFor(() => {
          expect(
            screen.getByText(
              '所有翻译纠错记录仅存储于本地 IndexedDB，绝不自动外传。可按需手动导出脱敏回归集。',
            ),
          ).toBeInTheDocument();
          expect(screen.getByText('Do not expose credentials to alice@example.com.')).toBeInTheDocument();
          expect(screen.getByText('Latency dropped by 42%.')).toBeInTheDocument();
          expect(screen.getByText('质检：potential_ambiguity')).toBeInTheDocument();
        });

        // Filter by category
        fireEvent.change(screen.getByLabelText('按错误类型筛选'), {
          target: { value: 'negation_or_condition_flip' },
        });
        expect(screen.getByText('Do not expose credentials to alice@example.com.')).toBeInTheDocument();
        expect(screen.queryByText('Latency dropped by 42%.')).not.toBeInTheDocument();

        // Click sanitized export
        fireEvent.click(screen.getByRole('button', { name: '导出脱敏回归集 (JSON)' }));
        await waitFor(() => {
          expect(sendMessageMock).toHaveBeenCalledWith({
            type: 'EXPORT_ERROR_REPORTS',
            sanitized: true,
          });
          expect(capturedBlobs).toHaveLength(1);
          expect(screen.getByText(/已导出脱敏回归集（共 2 条记录）/)).toBeInTheDocument();
        });

        const exported = JSON.parse(await readBlobAsText(capturedBlobs[0])) as {
          format: string;
          sanitized: boolean;
          reports: Array<{ pageUrl: string; sourceText: string }>;
        };
        expect(exported.format).toBe('luminaread-error-reports-v1');
        expect(exported.sanitized).toBe(true);
        const secReport = exported.reports.find((r) => r.sourceText.includes('Do not expose'));
        expect(secReport?.sourceText).toContain('[EMAIL]');
        expect(secReport?.pageUrl).toBe('https://docs.example.com/[redacted]');

        // Delete the visible filtered report
        fireEvent.click(screen.getByRole('button', { name: '删除' }));
        await waitFor(() => {
          expect(sendMessageMock).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DELETE_ERROR_REPORT' }),
          );
          expect(
            screen.queryByText('Do not expose credentials to alice@example.com.'),
          ).not.toBeInTheDocument();
        });
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          value: origCreateObjectURL,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(URL, 'revokeObjectURL', {
          value: origRevokeObjectURL,
          configurable: true,
          writable: true,
        });
        anchorClickSpy.mockRestore();
      }
    });
  });

  describe('NotebookView concepts, site filter, pagination, and V3 export/import', () => {
    it('renders 6-element concept cards, creates and deletes a concept card, filters by source site, and supports V3 export/import', async () => {
      await upsertWordSense({
        lemma: 'quorum',
        displayWord: 'quorum',
        wordForm: 'quorum',
        inflections: ['quorums'],
        partOfSpeech: 'n.',
        contextMeaning: '法定多数',
        nuanceNote: '分布式共识所需最小投票节点数',
        otherSenses: ['法定人数'],
        distractors: [],
        originalSentence: 'A write requires a quorum of replicas.',
        surroundingParagraph: 'In Raft, a write requires a quorum of replicas before committing.',
        sourceUrl: 'https://alpha.example.com/raft',
        sourceTitle: 'Raft Consensus',
      });
      await upsertWordSense({
        lemma: 'backpressure',
        displayWord: 'backpressure',
        wordForm: 'backpressure',
        inflections: [],
        partOfSpeech: 'n.',
        contextMeaning: '背压',
        nuanceNote: '下游消费慢于上游时的流控机制',
        otherSenses: [],
        distractors: [],
        originalSentence: 'Streams apply backpressure to prevent OOM.',
        surroundingParagraph: 'Streams apply backpressure to prevent OOM.',
        sourceUrl: 'https://beta.example.org/streams',
        sourceTitle: 'Reactive Streams',
      });
      await upsertConceptCard({
        conceptName: 'Idempotency Key',
        domain: 'systems_engineering',
        definition: '用于标识同一业务操作、防止网络重试导致重复执行的唯一令牌。',
        plainExplanation: '就像给转账请求贴上唯一编号，重发多次也只扣一次款。',
        practicalRole: '在分布式支付与异步队列重试中确保至多一次业务副作用。',
        examples: ['Stripe API 的 Idempotency-Key 请求头'],
        misconceptions: ['误以为前端防抖即可替代服务端幂等键'],
        relatedConcepts: ['At-Least-Once Delivery', 'Deduplication'],
        sourceUrl: 'https://alpha.example.com/idempotency',
        sourceTitle: 'Reliable APIs',
      });
      await upsertUserGlossaryEntry({
        sourceTerm: 'Idempotency',
        targetTranslation: '幂等性',
        domain: 'systems_engineering',
        scope: 'global',
        confirmed: true,
      });
      await upsertTranslationRevision({
        pageUrl: 'https://alpha.example.com/idempotency',
        style: 'standard',
        occurrenceKey: 'occ-1',
        sectionPathHash: 'sec-1',
        tagName: 'p',
        sourceHash: 'hash-1',
        duplicateOccurrenceIndex: 0,
        duplicateGroupSize: 1,
        sourceRevision: 1,
        anchorContextHash: 'ctx-1',
        sourceText: 'Idempotent retries are safe.',
        originalTranslation: '幂等重试是安全的。',
        revisedTranslation: '具备幂等性的重试操作是安全的。',
      });

      const sendMessageMock = stubChromeWithRouter();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const capturedBlobs: Blob[] = [];
      Object.defineProperty(URL, 'createObjectURL', {
        value: vi.fn((blob: Blob) => {
          capturedBlobs.push(blob);
          return `blob:mock-v3-${capturedBlobs.length}`;
        }),
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: vi.fn(),
        configurable: true,
        writable: true,
      });
      const anchorClickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => {});

      try {
        render(<NotebookView onPracticeSentence={vi.fn()} />);

        await waitFor(() => {
          expect(screen.getByText('quorum')).toBeInTheDocument();
          expect(screen.getByText('backpressure')).toBeInTheDocument();
          expect(screen.getByText(/专业概念卡 \(1\)/)).toBeInTheDocument();
        });

        // Source-site filter filters words to alpha.example.com only
        fireEvent.change(screen.getByLabelText('按来源站点筛选'), {
          target: { value: 'alpha.example.com' },
        });
        expect(screen.getByText('quorum')).toBeInTheDocument();
        expect(screen.queryByText('backpressure')).not.toBeInTheDocument();

        // Reset site filter and switch to Concepts tab
        fireEvent.change(screen.getByLabelText('按来源站点筛选'), {
          target: { value: 'all' },
        });
        fireEvent.click(screen.getByRole('button', { name: /专业概念卡 \(1\)/ }));

        // Verify all 6 elements rendered
        expect(screen.getByText('Idempotency Key')).toBeInTheDocument();
        expect(screen.getByText('系统工程')).toBeInTheDocument();
        expect(
          screen.getByText(/用于标识同一业务操作、防止网络重试导致重复执行的唯一令牌/),
        ).toBeInTheDocument();
        expect(screen.getByText(/就像给转账请求贴上唯一编号/)).toBeInTheDocument();
        expect(screen.getByText(/在分布式支付与异步队列重试中确保至多一次业务副作用/)).toBeInTheDocument();
        expect(screen.getByText('Stripe API 的 Idempotency-Key 请求头')).toBeInTheDocument();
        expect(screen.getByText('误以为前端防抖即可替代服务端幂等键')).toBeInTheDocument();
        expect(screen.getByText('At-Least-Once Delivery')).toBeInTheDocument();
        expect(screen.getByText('Deduplication')).toBeInTheDocument();

        // Add a concept card via inline form
        fireEvent.click(screen.getByRole('button', { name: '+ 新建概念卡' }));
        fireEvent.change(screen.getByLabelText('概念名称'), {
          target: { value: 'RAG' },
        });
        fireEvent.change(screen.getByLabelText('所属领域'), {
          target: { value: 'ai_ml' },
        });
        fireEvent.change(screen.getByLabelText('定义'), {
          target: { value: '检索增强生成架构。' },
        });
        fireEvent.change(screen.getByLabelText('通俗解释'), {
          target: { value: '先查资料再作答。' },
        });
        fireEvent.change(screen.getByLabelText('实际作用'), {
          target: { value: '降低大模型幻觉并接入实时知识。' },
        });
        fireEvent.change(screen.getByLabelText(/示例/), {
          target: { value: '企业内部文档问答' },
        });
        fireEvent.change(screen.getByLabelText(/常见误区/), {
          target: { value: '以为检索片段越多效果越好' },
        });
        fireEvent.change(screen.getByLabelText(/关联概念/), {
          target: { value: 'Embedding, Reranking' },
        });
        fireEvent.click(screen.getByRole('button', { name: '保存概念卡' }));

        await waitFor(() => {
          expect(screen.getByText('RAG')).toBeInTheDocument();
          expect(screen.getByText('企业内部文档问答')).toBeInTheDocument();
          expect(screen.getByText('Reranking')).toBeInTheDocument();
        });

        // Export V3 full backup
        fireEvent.click(screen.getByRole('button', { name: '导出完整备份 (V3)' }));
        await waitFor(() => {
          expect(sendMessageMock).toHaveBeenCalledWith({
            type: 'EXPORT_NOTEBOOK_BUNDLE',
            formatVersion: 3,
          });
          expect(capturedBlobs).toHaveLength(1);
          expect(screen.getByText(/已导出完整备份 \(V3\)/)).toBeInTheDocument();
        });

        const v3Json = await readBlobAsText(capturedBlobs[0]);
        const v3Parsed = JSON.parse(v3Json) as {
          version: number;
          userGlossary: unknown[];
          translationRevisions: unknown[];
          learningItems: Array<{ kind: string }>;
        };
        expect(v3Parsed.version).toBe(3);
        expect(v3Parsed.userGlossary).toHaveLength(1);
        expect(v3Parsed.translationRevisions).toHaveLength(1);
        expect(v3Parsed.learningItems.filter((i) => i.kind === 'concept')).toHaveLength(2);

        // Delete newly created RAG concept card
        const deleteButtons = screen.getAllByRole('button', { name: '删除' });
        fireEvent.click(deleteButtons[0]);
        await waitFor(() => {
          expect(sendMessageMock).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DELETE_CONCEPT_CARD' }),
          );
          expect(screen.getByRole('button', { name: /专业概念卡 \(1\)/ })).toBeInTheDocument();
        });

        // Reset DB and import the exported V3 JSON bundle cleanly
        await resetDbForTest();
        const fileInput = screen.getByLabelText(/导入 JSON 备份/);
        const v3File = new File([v3Json], 'backup-v3.json', { type: 'application/json' });
        fireEvent.change(fileInput, { target: { files: [v3File] } });

        await waitFor(() => {
          expect(
            screen.getByText(/新增 2 张概念卡.*合并 1 条术语.*合并 1 条译文修订/),
          ).toBeInTheDocument();
          expect(screen.getByRole('button', { name: /专业概念卡 \(2\)/ })).toBeInTheDocument();
        });
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          value: origCreateObjectURL,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(URL, 'revokeObjectURL', {
          value: origRevokeObjectURL,
          configurable: true,
          writable: true,
        });
        anchorClickSpy.mockRestore();
      }
    });

    it('paginates filtered items when list exceeds NOTEBOOK_PAGE_SIZE (30)', async () => {
      const totalWords = NOTEBOOK_PAGE_SIZE + 5;
      for (let i = 1; i <= totalWords; i += 1) {
        const padded = String(i).padStart(2, '0');
        await upsertWordSense({
          lemma: `term-${padded}`,
          displayWord: `term-${padded}`,
          wordForm: `term-${padded}`,
          inflections: [],
          contextMeaning: `含义 ${padded}`,
          nuanceNote: '',
          otherSenses: [],
          distractors: [],
          originalSentence: `Sentence for term-${padded}.`,
          surroundingParagraph: `Sentence for term-${padded}.`,
          sourceUrl: 'https://example.com/paging',
          sourceTitle: 'Paging Doc',
        });
      }

      render(<NotebookView onPracticeSentence={vi.fn()} />);

      await waitFor(() => {
        expect(
          screen.getByText(`第 1 / 2 页（共 ${totalWords} 条，当前显示 1–${NOTEBOOK_PAGE_SIZE}）`),
        ).toBeInTheDocument();
      });

      const page1Cards = document.querySelectorAll('article.study-card');
      expect(page1Cards).toHaveLength(NOTEBOOK_PAGE_SIZE);

      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      await waitFor(() => {
        expect(
          screen.getByText(
            `第 2 / 2 页（共 ${totalWords} 条，当前显示 ${NOTEBOOK_PAGE_SIZE + 1}–${totalWords}）`,
          ),
        ).toBeInTheDocument();
      });
      expect(document.querySelectorAll('article.study-card')).toHaveLength(5);

      fireEvent.click(screen.getByRole('button', { name: '上一页' }));
      await waitFor(() => {
        expect(
          screen.getByText(`第 1 / 2 页（共 ${totalWords} 条，当前显示 1–${NOTEBOOK_PAGE_SIZE}）`),
        ).toBeInTheDocument();
      });
    });
  });

  describe('PricingSettingsSection tiered rate parsing & saving', () => {
    it('builds and parses optional tiered rates cleanly and rejects negative tiered values', () => {
      const provider = {
        type: 'anthropic' as const,
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4',
      };
      const fp = makeProviderFingerprint(provider);
      const draft = buildPriceDraft(provider, {
        [fp]: {
          inputPerMillionUsd: 3,
          outputPerMillionUsd: 15,
          cachedInputPerMillionUsd: 0.3,
          cacheCreationPerMillionUsd: 3.75,
          reasoningPerMillionUsd: 15,
        },
      });
      expect(draft).toEqual({
        input: '3',
        output: '15',
        cachedInput: '0.3',
        cacheCreation: '3.75',
        reasoning: '15',
      });

      const parsed = parsePriceDraft(draft, '主模型');
      expect(parsed).toEqual({
        ok: true,
        price: {
          inputPerMillionUsd: 3,
          outputPerMillionUsd: 15,
          cachedInputPerMillionUsd: 0.3,
          cacheCreationPerMillionUsd: 3.75,
          reasoningPerMillionUsd: 15,
        },
      });

      // Backward compatibility: omitting optional fields works cleanly
      expect(parsePriceDraft({ input: '0.5', output: '2' }, '主模型')).toEqual({
        ok: true,
        price: { inputPerMillionUsd: 0.5, outputPerMillionUsd: 2 },
      });

      // Reject negative tiered rate
      const bad = parsePriceDraft(
        { input: '3', output: '15', cachedInput: '-0.1' },
        '主模型',
      );
      expect(bad.ok).toBe(false);
    });

    it('edits and saves tiered pricing rates in SettingsView', async () => {
      const sendMessageMock = stubChromeWithRouter();
      render(<SettingsView />);

      await waitFor(() => {
        expect(screen.getByDisplayValue('codex/gpt-6.2-sol')).toBeInTheDocument();
      });

      fireEvent.change(screen.getByLabelText(/模型服务预设/), { target: { value: 'anthropic' } });
      fireEvent.change(screen.getByLabelText(/输入单价/), { target: { value: '3' } });
      fireEvent.change(screen.getByLabelText(/输出单价/), { target: { value: '15' } });
      fireEvent.change(screen.getByLabelText(/缓存读取费率/), { target: { value: '0.3' } });
      fireEvent.change(screen.getByLabelText(/缓存写入费率/), { target: { value: '3.75' } });
      fireEvent.change(screen.getByLabelText(/推理输出费率/), { target: { value: '18' } });

      fireEvent.click(screen.getByRole('button', { name: /保存配置/ }));

      const expectedFp = makeProviderFingerprint({
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-3-5-sonnet-latest',
      });

      await waitFor(() => {
        const saveCall = sendMessageMock.mock.calls.find(
          (call) => (call[0] as { type?: string })?.type === 'SAVE_SETTINGS',
        );
        expect(saveCall).toBeDefined();
        const patch = (saveCall![0] as { patch: PublicSettingsPatch }).patch;
        expect(patch.customModelPricing?.[expectedFp]).toEqual({
          inputPerMillionUsd: 3,
          outputPerMillionUsd: 15,
          cachedInputPerMillionUsd: 0.3,
          cacheCreationPerMillionUsd: 3.75,
          reasoningPerMillionUsd: 18,
        });
      });
    });
  });

  describe('ReadingPreferencesSection scoped preferences & proactive assist opt-in', () => {
    it('toggles proactiveAssistEnabled, clears a saved site preference via SET_SCOPED_PREFERENCE, and disabling persistScopedPreferences clears remaining entries', async () => {
      const sendMessageMock = stubChromeWithRouter();
      await savePublicSettings({
        persistScopedPreferences: true,
        proactiveAssistEnabled: false,
      });
      await setScopedPreference({
        scope: 'site',
        scopeKey: 'docs.example.com',
        translationStyle: 'professional',
        preferredTranslationMode: 'bilingual',
      });
      await setScopedPreference({
        scope: 'article',
        scopeKey: 'https://blog.example.org/post-1',
        translationStyle: 'learning',
        preferredTranslationMode: 'annotated',
      });

      render(<SettingsView />);

      await waitFor(() => {
        expect(screen.getByText('docs.example.com')).toBeInTheDocument();
        expect(screen.getByText('https://blog.example.org/post-1')).toBeInTheDocument();
      });

      const persistCheckbox = screen.getByLabelText(
        /记住站点级与文章级翻译偏好/,
      ) as HTMLInputElement;
      const proactiveCheckbox = screen.getByLabelText(
        /启用克制型本地主动辅助/,
      ) as HTMLInputElement;
      expect(persistCheckbox.checked).toBe(true);
      expect(proactiveCheckbox.checked).toBe(false);

      // Clear single saved site preference
      fireEvent.click(screen.getByRole('button', { name: '清除站点偏好 docs.example.com' }));
      await waitFor(() => {
        expect(sendMessageMock).toHaveBeenCalledWith({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          scopeKey: 'docs.example.com',
          clear: true,
        });
        expect(screen.queryByText('docs.example.com')).not.toBeInTheDocument();
      });
      expect(screen.getByText('https://blog.example.org/post-1')).toBeInTheDocument();

      // Toggle proactiveAssistEnabled on and save
      fireEvent.click(proactiveCheckbox);
      expect(proactiveCheckbox.checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
      await waitFor(() => {
        expect(screen.getByText('配置已保存并同步到本地请求规则。')).toBeInTheDocument();
        const saveCall = sendMessageMock.mock.calls.find(
          (call) =>
            (call[0] as { type?: string; patch?: PublicSettingsPatch })?.type === 'SAVE_SETTINGS' &&
            (call[0] as { patch?: PublicSettingsPatch }).patch?.proactiveAssistEnabled === true,
        );
        expect(saveCall).toBeDefined();
      });

      // Disabling persistScopedPreferences immediately clears remaining scoped entries
      fireEvent.click(persistCheckbox);
      await waitFor(async () => {
        expect(persistCheckbox.checked).toBe(false);
        expect(screen.queryByText('https://blog.example.org/post-1')).not.toBeInTheDocument();
        expect(screen.getByText('暂无已保存的站点级或文章级偏好。')).toBeInTheDocument();
        expect(sendMessageMock).toHaveBeenCalledWith({
          type: 'SAVE_SETTINGS',
          patch: { persistScopedPreferences: false },
        });
        const persisted = (await handleRuntimeMessage(
          { type: 'GET_ADMIN_SETTINGS' },
          TRUSTED_STUDY_SENDER,
        )) as { ok: true; data: AdminSettingsView };
        expect(persisted.ok).toBe(true);
        expect(persisted.data.persistScopedPreferences).toBe(false);
      });

      // Confirm persisted admin settings reflect both changes
      const finalAdmin = (await handleRuntimeMessage(
        { type: 'GET_ADMIN_SETTINGS' },
        TRUSTED_STUDY_SENDER,
      )) as { ok: true; data: AdminSettingsView };
      expect(finalAdmin.ok).toBe(true);
      expect(finalAdmin.data.persistScopedPreferences).toBe(false);
      expect(finalAdmin.data.proactiveAssistEnabled).toBe(true);
      expect(finalAdmin.data.sitePreferences).toEqual({});
      expect(finalAdmin.data.articlePreferences).toEqual({});
      expect(DEFAULT_PUBLIC_SETTINGS.proactiveAssistEnabled).toBe(false);
    });
  });
});
