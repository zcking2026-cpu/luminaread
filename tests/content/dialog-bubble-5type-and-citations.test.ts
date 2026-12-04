import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  BlockFeedbackModal,
  ERROR_REPORT_CATEGORIES,
} from '../../src/content/components/BlockFeedbackModal';
import { DialogBubble } from '../../src/content/components/DialogBubble';
import {
  collectArticleAwareExcerptManifest,
  verifyExcerptStillValid,
  type SelectionSnapshot,
} from '../../src/content/selection';
import type {
  BlockFeedbackTarget,
  BlockOccurrenceDescriptor,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../../src/shared/types/context';
import type { StreamDonePayload, StreamRequest } from '../../src/shared/types/messages';
import { classifySelectionDetailed } from '../../src/shared/utils/text';
import {
  MAX_EXCERPT_MANIFEST_ITEMS,
  MAX_EXCERPT_MANIFEST_TOTAL_CHARS,
  MAX_FOLLOWUP_OUTLINE_HEADING_CHARS,
  MAX_FOLLOWUP_OUTLINE_HEADINGS,
} from '../../src/shared/validation/limits';

function makeSnapshot(text: string): SelectionSnapshot {
  return {
    text,
    rect: { top: 80, left: 100, bottom: 100, right: 240, width: 140, height: 20 },
    sentence: text,
    paragraph: `${text} Context surrounding this selection.`,
    sourceUrl: 'https://example.com/architecture',
    sourceTitle: 'Distributed Architecture Deep Dive',
  };
}

describe('Batch 4.1 / 4.2 / 4.3 — 5-type selection, cross-section citations & BlockFeedbackModal', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('auto-classifies all 5 selection kinds and allows one-click switching that forwards selectionKind to openStream', () => {
    expect(classifySelectionDetailed('ephemeral')).toBe('word');
    expect(classifySelectionDetailed('break down')).toBe('phrase');
    expect(classifySelectionDetailed('zero trust architecture')).toBe('concept');
    expect(
      classifySelectionDetailed(
        'Although the retry queue reduces transient failures, unbounded backpressure can starve workers.',
      ),
    ).toBe('sentence');
    expect(
      classifySelectionDetailed(
        'First sentence explains the distributed protocol carefully. Second sentence explains why bounded retries prevent cascading failures across every shard in the cluster.',
      ),
    ).toBe('paragraph');

    const openStream = vi.fn((_req: StreamRequest, _handlers) => ({ abort: vi.fn() }));
    const { unmount } = render(
      React.createElement(DialogBubble, {
        snapshot: makeSnapshot('zero trust'),
        initialMode: 'word',
        autoSave: false,
        existingWord: null,
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        openStream,
        onSaveWordSense: vi.fn(),
        onSaveSentence: vi.fn(),
        onUndoTabSave: vi.fn(),
      }),
    );

    // Auto-detected badge shows 识别：概念 and initial WORD_LOOKUP carries selectionKind: 'concept'
    expect(screen.getByText('识别：概念')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '概念' })).toHaveAttribute('aria-pressed', 'true');
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(openStream.mock.calls[0][0]).toMatchObject({
      kind: 'WORD_LOOKUP',
      word: 'zero trust',
      selectionKind: 'concept',
    });

    // One-click switch to 短语 ('phrase') re-runs WORD_LOOKUP with selectionKind: 'phrase'
    fireEvent.click(screen.getByRole('button', { name: '短语' }));
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(openStream.mock.calls[1][0]).toMatchObject({
      kind: 'WORD_LOOKUP',
      word: 'zero trust',
      selectionKind: 'phrase',
    });

    // One-click switch to 段 ('paragraph') switches to SENTENCE_DISSECT with selectionKind: 'paragraph'
    fireEvent.click(screen.getByRole('button', { name: '段' }));
    expect(openStream).toHaveBeenCalledTimes(3);
    expect(openStream.mock.calls[2][0]).toMatchObject({
      kind: 'SENTENCE_DISSECT',
      sentence: 'zero trust',
      selectionKind: 'paragraph',
    });

    // Follow-up in paragraph mode also forwards selectionKind: 'paragraph'
    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: '这段的核心论点是什么？' } });
    fireEvent.submit(input.closest('form')!);
    expect(openStream).toHaveBeenCalledTimes(4);
    expect(openStream.mock.calls[3][0]).toMatchObject({
      kind: 'FOLLOW_UP',
      mode: 'sentence',
      selectionKind: 'paragraph',
      question: '这段的核心论点是什么？',
    });

    unmount();
  });

  it('collectArticleAwareExcerptManifest gathers viewport + keyword-matched + cross-section blocks within strict caps and produces bounded outlineHeadings', () => {
    const sectionsHtml: string[] = [];
    for (let s = 1; s <= 6; s += 1) {
      sectionsHtml.push(`<h2 id="h-${s}">Section ${s}: Architecture Topic ${s}</h2>`);
      for (let p = 1; p <= 4; p += 1) {
        const extra =
          s === 5 && p === 3
            ? ' Special quantum-resistant handshake calibration parameter alpha-9.'
            : '';
        sectionsHtml.push(
          `<p id="p-${s}-${p}">Section ${s} paragraph ${p} discusses distributed replication, deterministic state transitions, and bounded memory usage across nodes.${extra}</p>`,
        );
      }
    }
    document.body.innerHTML = `<article>${sectionsHtml.join('\n')}</article>`;

    // Mark first two paragraphs in section 1 as intersecting the viewport; everything else offscreen below
    const allBlocks = Array.from(document.querySelectorAll('h2, p')) as HTMLElement[];
    for (const el of allBlocks) {
      if (el.id === 'p-1-1' || el.id === 'p-1-2') {
        el.getBoundingClientRect = () =>
          ({ top: 100, bottom: 180, left: 0, right: 600, width: 600, height: 80 }) as DOMRect;
      } else {
        el.getBoundingClientRect = () =>
          ({ top: 3200, bottom: 3280, left: 0, right: 600, width: 600, height: 80 }) as DOMRect;
      }
    }

    const result = collectArticleAwareExcerptManifest(
      document,
      'How does the quantum-resistant handshake calibration work?',
    );

    expect(result.outlineHeadings.length).toBe(6);
    expect(result.outlineHeadings.length).toBeLessThanOrEqual(MAX_FOLLOWUP_OUTLINE_HEADINGS);
    expect(result.outlineHeadings[0]).toBe('H2: Section 1: Architecture Topic 1');
    for (const heading of result.outlineHeadings) {
      expect(heading.length).toBeLessThanOrEqual(MAX_FOLLOWUP_OUTLINE_HEADING_CHARS);
    }

    expect(result.manifest.length).toBeLessThanOrEqual(MAX_EXCERPT_MANIFEST_ITEMS);
    expect(result.manifest.length).toBeGreaterThanOrEqual(6);
    const totalChars = result.manifest.reduce((sum, item) => sum + item.text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_EXCERPT_MANIFEST_TOTAL_CHARS);

    // Viewport blocks are Tier 1 (P1, P2)
    expect(result.elementsByExcerptId.get('P1')?.id).toBe('p-1-1');
    expect(result.elementsByExcerptId.get('P2')?.id).toBe('p-1-2');

    // Keyword-matched cross-section paragraph from section 5 is included even though far below viewport!
    const pickedIds = Array.from(result.elementsByExcerptId.values()).map((el) => el.id);
    expect(pickedIds).toContain('p-5-3');

    // Late section 6 representative block is also included for whole-article coverage
    expect(pickedIds.some((id) => id.startsWith('p-6-') || id === 'h-6')).toBe(true);

    // Every manifest item verifies cleanly against its live DOM element
    for (const item of result.manifest) {
      const el = result.elementsByExcerptId.get(item.excerptId);
      expect(verifyExcerptStillValid(el, item)).toBe(true);
    }
  });

  it('DialogBubble free-ask shows outline preview, sends excerptManifest + outlineHeadings with empty paragraph, flashes .lr-citation-flash on verified click, and degrades forged/mutated/post-nav citations', () => {
    vi.useFakeTimers();

    document.body.innerHTML = `
      <main>
        <h1 id="h1-title">Observability Pipeline</h1>
        <h2 id="h2-early">Ingestion Stage</h2>
        <p id="p-view">Viewport paragraph describing ingestion queue buffering.</p>
        <h2 id="h2-late">Alerting Stage</h2>
        <p id="p-late">Late section paragraph describing anomaly threshold calibration.</p>
      </main>
    `;

    const pView = document.getElementById('p-view') as HTMLElement;
    const pLate = document.getElementById('p-late') as HTMLElement;
    pView.getBoundingClientRect = () =>
      ({ top: 60, bottom: 140, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;
    pLate.getBoundingClientRect = () =>
      ({ top: 2600, bottom: 2680, left: 0, right: 500, width: 500, height: 80 }) as DOMRect;
    pView.scrollIntoView = vi.fn();
    pLate.scrollIntoView = vi.fn();

    let navGen = 3;
    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: vi.fn() };
    });

    const { unmount } = render(
      React.createElement(DialogBubble, {
        snapshot: {
          ...makeSnapshot(''),
          paragraph: 'SHOULD_NOT_BE_SENT_IN_FREE_MODE',
        },
        initialMode: 'free',
        autoSave: false,
        existingWord: null,
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        openStream,
        getNavigationGeneration: () => navGen,
        onSaveWordSense: vi.fn(),
        onSaveSentence: vi.fn(),
        onUndoTabSave: vi.fn(),
      }),
    );

    // Collapsible outline preview is rendered in free-ask mode
    expect(screen.getByText('大纲 (3 节)')).toBeInTheDocument();
    expect(screen.getByText('H2: Alerting Stage')).toBeInTheDocument();

    const input = screen.getByPlaceholderText(/继续追问/);
    fireEvent.change(input, { target: { value: 'How does anomaly threshold calibration work?' } });
    fireEvent.submit(input.closest('form')!);

    expect(openStream).toHaveBeenCalledTimes(1);
    const req = openStream.mock.calls[0][0];
    expect(req.kind).toBe('FOLLOW_UP');
    if (req.kind === 'FOLLOW_UP') {
      expect(req.paragraph).toBe('');
      expect(req.outlineHeadings).toEqual([
        'H1: Observability Pipeline',
        'H2: Ingestion Stage',
        'H2: Alerting Stage',
      ]);
      expect(req.excerptManifest?.length).toBeGreaterThanOrEqual(2);
      // P1 is viewport block (p-view), P2 is keyword-matched late block (p-late)
      expect(req.excerptManifest?.[0].text).toContain('ingestion queue buffering');
      expect(req.excerptManifest?.[1].text).toContain('anomaly threshold calibration');
    }

    act(() => {
      activeHandlers!.onDone({
        fullProse: '见入队缓存 [P1] 与告警阈值 [P2]，但 [P99] 不存在。',
      });
    });

    // Verified [P1] and [P2] are buttons; forged [P99] degrades to plain text
    const p1Btn = screen.getByRole('button', { name: '[P1]' });
    const p2Btn = screen.getByRole('button', { name: '[P2]' });
    expect(screen.queryByRole('button', { name: '[P99]' })).not.toBeInTheDocument();
    expect(screen.getByText(/\[P99\]/)).toBeInTheDocument();

    // Clicking [P2] scrolls late-section element into view and applies .lr-citation-flash for 1800ms
    fireEvent.click(p2Btn);
    expect(pLate.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(pLate.classList.contains('lr-citation-flash')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1850);
    });
    expect(pLate.classList.contains('lr-citation-flash')).toBe(false);

    // Mutate pLate in DOM -> clicking [P2] does NOT scroll/flash and degrades to plain text
    pLate.textContent = 'Mutated late paragraph text.';
    fireEvent.click(p2Btn);
    expect(pLate.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(pLate.classList.contains('lr-citation-flash')).toBe(false);
    expect(screen.queryByRole('button', { name: '[P2]' })).not.toBeInTheDocument();

    // Clicking [P1] flashes pView, then unmount cleans up .lr-citation-flash immediately
    fireEvent.click(p1Btn);
    expect(pView.classList.contains('lr-citation-flash')).toBe(true);

    // Bump navigationGeneration -> verify post-navigation degradation before unmount
    navGen = 4;
    fireEvent.click(p1Btn);
    expect(pView.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '[P1]' })).not.toBeInTheDocument();

    unmount();
    expect(pView.classList.contains('lr-citation-flash')).toBe(false);
  });

  it('BlockFeedbackModal submits UPSERT_TRANSLATION_REVISION, supports unapplied revision rebind/delete, and submits 6-category local CREATE_ERROR_REPORT', async () => {
    const descriptor: BlockOccurrenceDescriptor = {
      occurrenceKey: 'occ_1',
      sectionPathHash: 'sec_hash_1',
      tagName: 'P',
      sourceHash: 'src_hash_1',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 123456,
      anchorContextHash: 'ctx_hash_1',
      sourceText: 'Zero-trust networks verify every request explicitly.',
    };
    const existingRevision: TranslationRevisionRecord = {
      id: 'rev_existing_1',
      pageUrl: 'https://example.com/security',
      style: 'standard',
      ...descriptor,
      originalTranslation: '零信任网络验证所有请求。',
      revisedTranslation: '零信任网络会显式校验每一次请求。',
      note: '保留“显式校验”语气',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const unappliedEntries: UnappliedRevisionEntry[] = [
      {
        revision: {
          ...existingRevision,
          id: 'rev_orphan_1',
          occurrenceKey: 'occ_old',
          sourceText: 'Legacy moved block text.',
          revisedTranslation: '历史人工修订译文。',
        },
        reason: 'anchor_context_mismatch',
      },
    ];
    const target: BlockFeedbackTarget = {
      descriptor,
      currentTranslation: existingRevision.revisedTranslation,
      originalTranslation: existingRevision.originalTranslation,
      style: 'standard',
      providerFingerprint: 'fp:abc',
      qualityStatus: 'degraded',
      existingRevision,
    };

    const onSaveRevision = vi.fn().mockResolvedValue(existingRevision);
    const onDeleteRevision = vi.fn().mockResolvedValue(undefined);
    const onRebindUnappliedRevision = vi.fn().mockResolvedValue(existingRevision);
    const onSubmitErrorReport = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    // 1. Revision mode: save revision + unapplied rebind + revert
    const { rerender } = render(
      React.createElement(BlockFeedbackModal, {
        mode: 'revision',
        target,
        pageUrl: 'https://example.com/security',
        pageTitle: 'Security Guide',
        activeModelLabel: 'gpt-4o-mini',
        activeProviderFingerprint: 'fp:abc',
        unappliedRevisions: unappliedEntries,
        liveDescriptors: [descriptor],
        onClose,
        onSaveRevision,
        onDeleteRevision,
        onRebindUnappliedRevision,
        onSubmitErrorReport,
      }),
    );

    expect(screen.getByText('未自动重挂的历史修订 (1)')).toBeInTheDocument();
    expect(screen.getByText('上下文锚点变化')).toBeInTheDocument();

    // Rebind historical unapplied revision to live descriptor
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });
    expect(onRebindUnappliedRevision).toHaveBeenCalledWith('rev_orphan_1', 'occ_1');

    // Edit and save revision
    const revInput = screen.getByLabelText('修订后译文');
    fireEvent.change(revInput, {
      target: { value: '零信任网络对每次请求都执行显式验证。' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存修订' }));
    });
    expect(onSaveRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        pageUrl: 'https://example.com/security',
        style: 'standard',
        occurrenceKey: 'occ_1',
        originalTranslation: '零信任网络验证所有请求。',
        revisedTranslation: '零信任网络对每次请求都执行显式验证。',
        note: '保留“显式校验”语气',
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Local Error Report mode: verify all 6 structured categories + local-only privacy notice + submit
    rerender(
      React.createElement(BlockFeedbackModal, {
        mode: 'error_report',
        target,
        pageUrl: 'https://example.com/security',
        pageTitle: 'Security Guide',
        activeModelLabel: 'gpt-4o-mini',
        activeProviderFingerprint: 'fp:abc',
        unappliedRevisions: [],
        liveDescriptors: [descriptor],
        onClose,
        onSaveRevision,
        onDeleteRevision,
        onRebindUnappliedRevision,
        onSubmitErrorReport,
      }),
    );

    expect(ERROR_REPORT_CATEGORIES).toHaveLength(6);
    for (const cat of ERROR_REPORT_CATEGORIES) {
      expect(screen.getByText(cat.label)).toBeInTheDocument();
    }
    expect(
      screen.getByText('仅保存至本地数据库，绝不自动上传；可在静默学习页手动脱敏导出'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/否定或条件反转/));
    fireEvent.change(screen.getByLabelText('期望译文或说明（可选）'), {
      target: { value: '应保留显式校验语义，不得弱化条件。' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交本地反馈' }));
    });

    expect(onSubmitErrorReport).toHaveBeenCalledWith({
      pageUrl: 'https://example.com/security',
      pageTitle: 'Security Guide',
      style: 'standard',
      category: 'negation_or_condition_flip',
      sourceText: descriptor.sourceText,
      translatedText: target.currentTranslation,
      expectedCorrection: '应保留显式校验语义，不得弱化条件。',
      model: 'gpt-4o-mini',
      providerFingerprint: 'fp:abc',
      qualityStatus: 'degraded',
    });
    expect(screen.getByText(/已保存至本地错误反馈记录/)).toBeInTheDocument();
  });

  it('BlockFeedbackModal uses block effectiveStyle & providerFingerprint, maps unavailable provider to unknown, and surfaces rebind CONFLICT errors cleanly (A1 F-009, A3 F-007)', async () => {
    const descriptor: BlockOccurrenceDescriptor = {
      occurrenceKey: 'occ_prov',
      sectionPathHash: 'sec_prov',
      tagName: 'P',
      sourceHash: 'src_prov',
      duplicateOccurrenceIndex: 0,
      duplicateGroupSize: 1,
      sourceRevision: 99,
      anchorContextHash: 'ctx_prov',
      sourceText: 'Block provenance verification paragraph.',
    };
    const unappliedEntries: UnappliedRevisionEntry[] = [
      {
        revision: {
          id: 'rev_orphan_conflict',
          pageUrl: 'https://example.com/security',
          style: 'standard',
          ...descriptor,
          occurrenceKey: 'occ_old_conflict',
          originalTranslation: '旧原文。',
          revisedTranslation: '待重挂修订。',
          createdAt: 1000,
          updatedAt: 1000,
        },
        reason: 'not_found',
      },
    ];
    const onSubmitErrorReport = vi.fn().mockResolvedValue(undefined);
    const conflictErr = Object.assign(new Error('目标段落已存在人工修订，无法覆盖。'), {
      code: 'CONFLICT',
    });
    const onRebindUnappliedRevision = vi.fn().mockRejectedValue(conflictErr);

    // 1. Block with resolved effectiveStyle: 'standard' (concise fallback) and fast providerFingerprint
    const { rerender } = render(
      React.createElement(BlockFeedbackModal, {
        mode: 'error_report',
        target: {
          descriptor,
          currentTranslation: '块级溯源译文。',
          originalTranslation: '块级溯源译文。',
          style: 'concise',
          effectiveStyle: 'standard',
          providerFingerprint: 'fp:fast-provider-9',
          qualityStatus: 'completeness_passed',
        },
        pageUrl: 'https://example.com/security',
        pageTitle: 'Security Guide',
        activeModelLabel: 'gpt-4o',
        activeProviderFingerprint: 'fp:primary-provider-1',
        unappliedRevisions: [],
        liveDescriptors: [descriptor],
        onClose: vi.fn(),
        onSaveRevision: vi.fn(),
        onDeleteRevision: vi.fn(),
        onRebindUnappliedRevision,
        onSubmitErrorReport,
      }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交本地反馈' }));
    });
    expect(onSubmitErrorReport).toHaveBeenLastCalledWith({
      pageUrl: 'https://example.com/security',
      pageTitle: 'Security Guide',
      style: 'standard',
      category: 'semantic_mistranslation',
      sourceText: descriptor.sourceText,
      translatedText: '块级溯源译文。',
      model: 'unknown',
      providerFingerprint: 'fp:fast-provider-9',
      qualityStatus: 'completeness_passed',
    });

    // 2. Block WITHOUT providerFingerprint -> submits explicit 'unknown' instead of active primary fp
    rerender(
      React.createElement(BlockFeedbackModal, {
        mode: 'error_report',
        target: {
          descriptor,
          currentTranslation: '无溯源译文。',
          originalTranslation: '无溯源译文。',
          style: 'concise',
          qualityStatus: 'semantic_unverified',
        },
        pageUrl: 'https://example.com/security',
        pageTitle: 'Security Guide',
        activeModelLabel: 'gpt-4o',
        activeProviderFingerprint: 'fp:primary-provider-1',
        unappliedRevisions: [],
        liveDescriptors: [descriptor],
        onClose: vi.fn(),
        onSaveRevision: vi.fn(),
        onDeleteRevision: vi.fn(),
        onRebindUnappliedRevision,
        onSubmitErrorReport,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交本地反馈' }));
    });
    expect(onSubmitErrorReport).toHaveBeenLastCalledWith({
      pageUrl: 'https://example.com/security',
      pageTitle: 'Security Guide',
      style: 'concise',
      category: 'semantic_mistranslation',
      sourceText: descriptor.sourceText,
      translatedText: '无溯源译文。',
      model: 'unknown',
      providerFingerprint: 'unknown',
      qualityStatus: 'semantic_unverified',
    });

    // 3. Rebind CONFLICT surfaces error message cleanly and keeps unapplied revision visible
    rerender(
      React.createElement(BlockFeedbackModal, {
        mode: 'revision',
        target: null,
        pageUrl: 'https://example.com/security',
        pageTitle: 'Security Guide',
        activeModelLabel: 'gpt-4o',
        activeProviderFingerprint: 'fp:primary-provider-1',
        unappliedRevisions: unappliedEntries,
        liveDescriptors: [descriptor],
        onClose: vi.fn(),
        onSaveRevision: vi.fn(),
        onDeleteRevision: vi.fn(),
        onRebindUnappliedRevision,
        onSubmitErrorReport,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重挂到此段' }));
    });
    expect(screen.getByText('目标段落已存在人工修订，无法覆盖。')).toBeInTheDocument();
    expect(screen.getByText('未自动重挂的历史修订 (1)')).toBeInTheDocument();
  });
});
