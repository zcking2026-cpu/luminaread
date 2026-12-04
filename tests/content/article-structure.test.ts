import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ArticleSummaryModal } from '../../src/content/components/ArticleSummaryModal';
import { verifyExcerptStillValid } from '../../src/content/selection';
import {
  buildArticleStructureSnapshot,
  buildArticleSummaryInput,
} from '../../src/content/translator/article-structure';
import type { StreamDonePayload, StreamRequest } from '../../src/shared/types/messages';
import {
  MAX_ARTICLE_SUMMARY_CHARS,
  MAX_ARTICLE_SUMMARY_EXCERPTS,
  MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS,
} from '../../src/shared/validation/limits';

describe('article-structure snapshot and F-006 cross-section summary sampler', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/articles/spec');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('extracts heading hierarchy, block roles, language/domain heuristics, and respects dom-eligibility exclusions', () => {
    document.title = 'Zero-Day Threat Modeling and TLS Hardening';
    document.body.innerHTML = `
      <nav><a href="/home">Navigation Link To Skip</a></nav>
      <main>
        <h1>Threat Model Overview</h1>
        <p id="p-intro">Modern distributed systems require strict authentication and TLS encryption to prevent privilege escalation vulnerabilities.</p>
        <h2>Attack Vectors</h2>
        <ul>
          <li id="li-1">Exploit chains targeting unpatched SSH services and XSS entrypoints.</li>
        </ul>
        <h3>Mitigation Controls</h3>
        <blockquote id="q-1">Defense in depth limits lateral movement across isolated sandboxes.</blockquote>
        <figure>
          <figcaption id="cap-1">Figure 1: Sandbox boundary enforcement diagram.</figcaption>
        </figure>
        <table>
          <thead><tr><th>Control</th><th>Priority</th></tr></thead>
          <tbody><tr><td>Enable mTLS</td><td>Required immediately</td></tr></tbody>
        </table>
        <pre><code>const ignored = "must not enter blocks";</code></pre>
        <p style="display: none">Hidden paragraph that must be excluded.</p>
        <div id="luminaread-root"><p>Extension UI paragraph that must be excluded.</p></div>
      </main>
    `;

    const snapshot = buildArticleStructureSnapshot(document, 'https://example.com/security');
    expect(snapshot.pageTitle).toBe('Zero-Day Threat Modeling and TLS Hardening');
    expect(snapshot.pageUrl).toBe('https://example.com/security');
    expect(snapshot.language).toBe('en');
    expect(snapshot.domain).toBe('cybersecurity');

    expect(snapshot.headings).toEqual([
      expect.objectContaining({ level: 1, text: 'Threat Model Overview', sectionPath: '1' }),
      expect.objectContaining({ level: 2, text: 'Attack Vectors', sectionPath: '1.1' }),
      expect.objectContaining({ level: 3, text: 'Mitigation Controls', sectionPath: '1.1.1' }),
    ]);

    const rolesByTag = snapshot.blocks.map((b) => ({ tag: b.tagName, role: b.role, path: b.sectionPath }));
    expect(rolesByTag).toContainEqual({ tag: 'H1', role: 'heading', path: '1' });
    expect(rolesByTag).toContainEqual({ tag: 'P', role: 'paragraph', path: '1' });
    expect(rolesByTag).toContainEqual({ tag: 'LI', role: 'list_item', path: '1.1' });
    expect(rolesByTag).toContainEqual({ tag: 'BLOCKQUOTE', role: 'quote', path: '1.1.1' });
    expect(rolesByTag).toContainEqual({ tag: 'FIGCAPTION', role: 'caption', path: '1.1.1' });
    expect(rolesByTag).toContainEqual({ tag: 'TD', role: 'table_cell', path: '1.1.1' });

    const allText = snapshot.blocks.map((b) => b.text).join('\n');
    expect(allText).not.toContain('Navigation Link To Skip');
    expect(allText).not.toContain('must not enter blocks');
    expect(allText).not.toContain('Hidden paragraph');
    expect(allText).not.toContain('Extension UI paragraph');
    expect(snapshot.totalEligibleBlockCount).toBe(snapshot.blocks.length);
  });

  it('produces coverageMode full for small articles and matches selection.ts verifyExcerptStillValid', () => {
    document.title = 'Short Essay on LLM Alignment';
    document.body.innerHTML = `
      <main>
        <h1>Introduction</h1>
        <p id="p1">First substantive paragraph introducing reinforcement learning from human feedback.</p>
        <h2>Conclusion</h2>
        <p id="p2">Final concluding paragraph summarizing empirical alignment evaluations.</p>
      </main>
    `;

    const collection = buildArticleSummaryInput(document, {
      pageUrl: 'https://example.com/short',
      navigationGeneration: 3,
    });
    const { input, elementsByExcerptId } = collection;

    expect(input.coverageMode).toBe('full');
    expect(input.totalEligibleBlockCount).toBe(4);
    expect(input.coveredBlockCount).toBe(4);
    expect(input.articleNavigationGeneration).toBe(3);
    expect(input.domain).toBe('ai_ml');
    expect(input.outlineHeadings).toEqual(['1 Introduction', '1.1 Conclusion']);
    expect(input.excerpts.map((e) => e.excerptId)).toEqual(['P1', 'P2', 'P3', 'P4']);

    for (const excerpt of input.excerpts) {
      const el = elementsByExcerptId.get(excerpt.excerptId);
      expect(el).toBeDefined();
      expect(verifyExcerptStillValid(el, excerpt)).toBe(true);
    }
  });

  it('samples a 60-paragraph multi-chapter article within 8,000 chars and 32 excerpts while ALWAYS representing final chapters', () => {
    document.title = 'Comprehensive Distributed Systems Treatise';
    const chapters: string[] = [];
    for (let ch = 1; ch <= 6; ch += 1) {
      const paras: string[] = [];
      for (let p = 1; p <= 10; p += 1) {
        const marker = `CH${ch}_PARA${p}`;
        const filler = `Distributed consensus and replication protocols preserve durability across fault domains in section ${ch} item ${p}. `.repeat(3);
        paras.push(`<p id="ch${ch}-p${p}">${marker}: ${filler}</p>`);
      }
      chapters.push(`<section><h2>Chapter ${ch}: Architecture Part ${ch}</h2>${paras.join('')}</section>`);
    }
    document.body.innerHTML = `<main>${chapters.join('')}</main>`;

    const { input, elementsByExcerptId } = buildArticleSummaryInput(document, {
      pageUrl: 'https://example.com/long-treatise',
      navigationGeneration: 2,
    });

    expect(input.coverageMode).toBe('sampled_partial');
    expect(input.totalEligibleBlockCount).toBe(66); // 6 headings + 60 paragraphs
    expect(input.excerpts.length).toBeLessThanOrEqual(MAX_ARTICLE_SUMMARY_EXCERPTS);
    expect(input.coveredBlockCount).toBe(input.excerpts.length);
    expect(input.outlineHeadings.length).toBeLessThanOrEqual(MAX_ARTICLE_SUMMARY_OUTLINE_HEADINGS);
    expect(input.outlineHeadings.some((h) => h.includes('Chapter 6'))).toBe(true);

    const totalExcerptChars = input.excerpts.reduce((sum, item) => sum + item.text.length, 0);
    expect(totalExcerptChars).toBeLessThanOrEqual(MAX_ARTICLE_SUMMARY_CHARS);
    for (const item of input.excerpts) {
      expect(item.text.length).toBeLessThanOrEqual(1_000);
      expect(item.text.length).toBeGreaterThan(0);
      expect(verifyExcerptStillValid(elementsByExcerptId.get(item.excerptId), item)).toBe(true);
    }

    // Sequential IDs P1..Pk
    expect(input.excerpts.map((e) => e.excerptId)).toEqual(
      input.excerpts.map((_, idx) => `P${idx + 1}`),
    );

    // Every chapter — especially the FINAL chapter (CH6) at the end of the article — MUST be represented!
    const joined = input.excerpts.map((e) => e.text).join('\n');
    for (let ch = 1; ch <= 6; ch += 1) {
      expect(joined).toContain(`CH${ch}_PARA`);
    }
    expect(joined).toContain('CH6_PARA');
  });

  it('samples early, middle, and late positional thirds when headings are sparse', () => {
    document.title = 'Long Headingless Essay';
    const paras: string[] = [];
    for (let i = 1; i <= 60; i += 1) {
      const filler = `Detailed engineering analysis paragraph number ${i} discussing backpressure, latency budgets, and fault isolation. `.repeat(3);
      paras.push(`<p id="flat-p${i}">FLAT_${i}: ${filler}</p>`);
    }
    document.body.innerHTML = `<main>${paras.join('')}</main>`;

    const { input } = buildArticleSummaryInput(document);
    expect(input.coverageMode).toBe('sampled_partial');
    expect(input.totalEligibleBlockCount).toBe(60);
    expect(input.excerpts.length).toBeLessThanOrEqual(MAX_ARTICLE_SUMMARY_EXCERPTS);
    const totalChars = input.excerpts.reduce((sum, e) => sum + e.text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_ARTICLE_SUMMARY_CHARS);

    const joined = input.excerpts.map((e) => e.text).join('\n');
    expect(joined).toMatch(/FLAT_(1|2|3|4|5|6|7|8|9|10):/);
    expect(joined).toMatch(/FLAT_(2\d|3\d):/);
    expect(joined).toMatch(/FLAT_(4\d|5\d|60):/);
  });

  it('renders ArticleSummaryModal with exact F-006 coverage badge, grounded [P#] citations, and Escape dismissal without hiding source text', async () => {
    const blocks: string[] = [];
    for (let i = 1; i <= 45; i += 1) {
      blocks.push(`<p id="m-p${i}">Paragraph ${i} ${'long detailed prose content '.repeat(10)}</p>`);
    }
    document.title = 'Modal Coverage Test';
    document.body.innerHTML = `<main><h1>Section One</h1>${blocks.join('')}</main>`;

    const firstEl = document.getElementById('m-p1') as HTMLElement;
    firstEl.scrollIntoView = vi.fn();

    let activeHandlers: {
      onDelta: (t: string) => void;
      onDone: (p: StreamDonePayload) => void;
      onError: (e: { message: string; code: string }) => void;
    } | null = null;
    const abortMock = vi.fn();
    const openStream = vi.fn((_req: StreamRequest, handlers) => {
      activeHandlers = handlers;
      return { abort: abortMock };
    });
    const onClose = vi.fn();
    let navGen = 5;

    render(
      React.createElement(ArticleSummaryModal, {
        openStream,
        isPageStillCurrent: () => true,
        getNavigationGeneration: () => navGen,
        onClose,
        onOpenSettings: vi.fn(),
      }),
    );

    expect(openStream).toHaveBeenCalledTimes(1);
    const sentReq = openStream.mock.calls[0][0];
    expect(sentReq.kind).toBe('SUMMARIZE_ARTICLE');
    if (sentReq.kind === 'SUMMARIZE_ARTICLE') {
      expect(sentReq.coverageMode).toBe('sampled_partial');
      expect(
        screen.getByText(
          `抽样覆盖（已覆盖 ${sentReq.coveredBlockCount} / 共 ${sentReq.totalEligibleBlockCount} 段，含后文各章节）`,
        ),
      ).toBeInTheDocument();
    }

    act(() => {
      activeHandlers!.onDone({
        fullProse: '摘要引用 [P1] 以及未提供编号 [P99]。',
        articleSummary: {
          summaryProse: '摘要引用 [P1] 以及未提供编号 [P99]。',
          keyPoints: ['第一要点见 [P1]'],
          coveredBlockCount: sentReq.kind === 'SUMMARIZE_ARTICLE' ? sentReq.coveredBlockCount : 0,
          totalEligibleBlockCount: 46,
          coverageMode: 'sampled_partial',
          sectionHeadingsCount: 1,
          citedExcerptIds: ['P1'],
        },
      });
    });

    const p1Buttons = screen.getAllByRole('button', { name: '[P1]' });
    expect(p1Buttons.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('button', { name: '[P99]' })).not.toBeInTheDocument();

    fireEvent.click(p1Buttons[0]);
    expect(firstEl.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });

    // Source text on page MUST NOT be hidden
    expect(firstEl.dataset.lrHiddenSource).toBeUndefined();

    // Mutate DOM text -> [P1] degrades cleanly to plain text and does not scroll
    firstEl.textContent = 'Mutated content after summary';
    fireEvent.click(p1Buttons[0]);
    expect(firstEl.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '[P1]' })).not.toBeInTheDocument();

    // Escape dismisses cleanly and aborts stream
    navGen = 6;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(abortMock).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
