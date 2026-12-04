import { describe, expect, it } from 'vitest';
import type { TranslationRevisionRecord } from '../../src/shared/types/context';
import {
  buildOccurrenceDescriptors,
  buildOccurrenceKey,
  buildRevisionId,
  computeAnchorContextHash,
  computeSectionPathHash,
  computeSourceHash,
  computeSourceRevisionHash,
  hashTextStable,
  resolveRevisionReattachment,
} from '../../src/shared/utils/revision-anchor';
import { classifySelection, classifySelectionDetailed } from '../../src/shared/utils/text';

function makeRevisionFromDescriptor(
  descriptor: ReturnType<typeof buildOccurrenceDescriptors>[number]['descriptor'],
  overrides?: Partial<TranslationRevisionRecord>,
): TranslationRevisionRecord {
  const pageUrl = overrides?.pageUrl ?? 'https://docs.example.com/guide';
  const style = overrides?.style ?? 'standard';
  return {
    id: buildRevisionId(pageUrl, style, descriptor.occurrenceKey),
    pageUrl,
    style,
    occurrenceKey: descriptor.occurrenceKey,
    sectionPathHash: descriptor.sectionPathHash,
    tagName: descriptor.tagName,
    sourceHash: descriptor.sourceHash,
    duplicateOccurrenceIndex: descriptor.duplicateOccurrenceIndex,
    duplicateGroupSize: descriptor.duplicateGroupSize,
    sourceRevision: descriptor.sourceRevision,
    anchorContextHash: descriptor.anchorContextHash,
    sourceText: descriptor.sourceText,
    originalTranslation: '原始译文',
    revisedTranslation: '用户修订译文',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('classifySelectionDetailed (5-type selection classification) & backward-compatible classifySelection', () => {
  it('classifies ordinary single words as word', () => {
    expect(classifySelectionDetailed('')).toBe('word');
    expect(classifySelectionDetailed('   ')).toBe('word');
    expect(classifySelectionDetailed('resilient')).toBe('word');
    expect(classifySelectionDetailed('ephemeral')).toBe('word');
    expect(classifySelectionDetailed('mitigate')).toBe('word');
    expect(classifySelectionDetailed('Resilient')).toBe('word');
  });

  it('classifies 2-5 word non-technical phrases without clause punctuation as phrase', () => {
    expect(classifySelectionDetailed('take into account')).toBe('phrase');
    expect(classifySelectionDetailed('in terms of')).toBe('phrase');
    expect(classifySelectionDetailed('break down')).toBe('phrase');
    expect(classifySelectionDetailed('as a result')).toBe('phrase');
    expect(classifySelectionDetailed('Take into account')).toBe('phrase');
  });

  it('classifies technical acronyms, versioned terms, dotted frameworks, technical phrases, and Title-Case compounds as concept', () => {
    const concepts = [
      'CSRF',
      'RBAC',
      'OAuth',
      'JWT',
      'TLS',
      'DNSSEC',
      'RLHF',
      'LoRA',
      'API',
      'HTTP/2',
      'TCP/IP',
      'SQL',
      'OAuth 2.0',
      'TLS 1.3',
      'HTTP/3',
      'IPv6',
      'Node.js',
      'Vue.js',
      'B+ tree',
      'CAP theorem',
      'gradient descent',
      'SQL injection',
      'buffer overflow',
      'privilege escalation',
      'zero trust',
      'micro-frontend',
      'shadow DOM',
      'service worker',
      'event loop',
      'memory leak',
      'race condition',
      'side channel',
      'rate limiting',
      'circuit breaker',
      'idempotency',
      'Zero Trust',
      'Byzantine Fault Tolerance',
      'Supply Chain Attack',
    ];
    for (const term of concepts) {
      expect(classifySelectionDetailed(term), `expected "${term}" to be concept`).toBe('concept');
    }
  });

  it('classifies clauses, punctuated statements, and >5-word spans as sentence', () => {
    expect(classifySelectionDetailed('Although it seemed simple, the argument failed.')).toBe(
      'sentence',
    );
    expect(classifySelectionDetailed('wait, what?')).toBe('sentence');
    expect(classifySelectionDetailed('TLS 1.3 improves handshake latency significantly.')).toBe(
      'sentence',
    );
    expect(
      classifySelectionDetailed('The scheduler retries transient failures up to three times'),
    ).toBe('sentence');
  });

  it('classifies multi-line blocks, >220 char passages, and multi-sentence passages (>80 chars) as paragraph', () => {
    expect(classifySelectionDetailed('First line of notes.\nSecond line of notes.')).toBe(
      'paragraph',
    );
    expect(
      classifySelectionDetailed(
        'First sentence explains the architecture cleanly. Second sentence details the runtime failure modes and recovery path.',
      ),
    ).toBe('paragraph');
    expect(
      classifySelectionDetailed(
        'This single continuous clause extends well beyond two hundred twenty characters so that the reader clearly selected an entire explanatory paragraph rather than a compact single sentence when invoking selection analysis on the page.',
      ),
    ).toBe('paragraph');
  });

  it('keeps legacy classifySelection 100% backward compatible', () => {
    expect(classifySelection('')).toBe('word');
    expect(classifySelection('nuance')).toBe('word');
    expect(classifySelection('take into account')).toBe('word');
    expect(classifySelection('a phrase with four words')).toBe('sentence');
    expect(classifySelection('wait, what?')).toBe('sentence');
    expect(classifySelection('Although it seemed simple, the argument failed.')).toBe('sentence');
  });
});

describe('revision-anchor helpers & F-011 Positive Continuity Evidence', () => {
  it('produces stable deterministic FNV-1a hashes, occurrence keys, and revision IDs', () => {
    const h = hashTextStable('Hello world');
    expect(h).toMatch(/^[0-9a-f]{8}$/);
    expect(hashTextStable('Hello world')).toBe(h);
    expect(computeSourceRevisionHash('Hello world')).toBe(computeSourceRevisionHash('Hello world'));
    expect(computeSectionPathHash('Intro > Overview')).toBe(
      computeSectionPathHash('  Intro  >  Overview '),
    );
    expect(computeSourceHash('Repeated note.')).toBe(computeSourceHash('Repeated   note.'));

    const occKey = buildOccurrenceKey({
      sectionPathHash: computeSectionPathHash('Intro'),
      tagName: 'P',
      sourceHash: computeSourceHash('Repeated note.'),
      duplicateOccurrenceIndex: 1,
    });
    expect(occKey).toContain(':p:');
    expect(occKey.endsWith(':1')).toBe(true);

    const idA = buildRevisionId('https://example.com/doc', 'standard', occKey);
    const idB = buildRevisionId('https://example.com/doc', 'learning', occKey);
    const idC = buildRevisionId('https://example.com/other', 'standard', occKey);
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(idC);
    expect(idA).toBe(buildRevisionId('https://example.com/doc', 'standard', occKey));

    expect(
      computeAnchorContextHash({
        sectionPath: 'Sec 1',
        prevText: 'Prev',
        nextText: 'Next',
      }),
    ).not.toBe(
      computeAnchorContextHash({
        sectionPath: 'Sec 1',
        prevText: 'Different Prev',
        nextText: 'Next',
      }),
    );
  });

  it('reattaches exact unchanged occurrence cleanly', () => {
    const live = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Guide', tagName: 'p', sourceText: 'Intro paragraph.' },
      { id: 'b1', sectionPath: 'Guide', tagName: 'p', sourceText: 'Target paragraph.' },
      { id: 'b2', sectionPath: 'Guide', tagName: 'p', sourceText: 'Outro paragraph.' },
    ]);

    const rev = makeRevisionFromDescriptor(live[1].descriptor, {
      revisedTranslation: '目标段落的修订译文',
    });

    const result = resolveRevisionReattachment([rev], live);
    expect(result.appliedByItemId.size).toBe(1);
    expect(result.appliedByItemId.get('b1')?.id).toBe(rev.id);
    expect(result.unapplied).toEqual([]);
  });

  it('isolates revisions between two identical duplicate paragraphs (revising #1 leaves #0 untouched and vice versa)', () => {
    const live = buildOccurrenceDescriptors([
      { id: 'intro', sectionPath: 'Tips', tagName: 'p', sourceText: 'Before duplicates.' },
      { id: 'dup0', sectionPath: 'Tips', tagName: 'p', sourceText: 'Verify your configuration.' },
      { id: 'mid', sectionPath: 'Tips', tagName: 'p', sourceText: 'Middle context.' },
      { id: 'dup1', sectionPath: 'Tips', tagName: 'p', sourceText: 'Verify your configuration.' },
      { id: 'end', sectionPath: 'Tips', tagName: 'p', sourceText: 'After duplicates.' },
    ]);

    expect(live[1].descriptor.duplicateGroupSize).toBe(2);
    expect(live[1].descriptor.duplicateOccurrenceIndex).toBe(0);
    expect(live[3].descriptor.duplicateGroupSize).toBe(2);
    expect(live[3].descriptor.duplicateOccurrenceIndex).toBe(1);

    // Revise #1 -> leaves #0 untouched
    const rev1 = makeRevisionFromDescriptor(live[3].descriptor, {
      revisedTranslation: '第二处校验配置译文',
    });
    const res1 = resolveRevisionReattachment([rev1], live);
    expect(res1.appliedByItemId.get('dup1')?.revisedTranslation).toBe('第二处校验配置译文');
    expect(res1.appliedByItemId.has('dup0')).toBe(false);
    expect(res1.unapplied).toEqual([]);

    // Revise #0 -> leaves #1 untouched
    const rev0 = makeRevisionFromDescriptor(live[1].descriptor, {
      revisedTranslation: '第一处校验配置译文',
    });
    const res0 = resolveRevisionReattachment([rev0], live);
    expect(res0.appliedByItemId.get('dup0')?.revisedTranslation).toBe('第一处校验配置译文');
    expect(res0.appliedByItemId.has('dup1')).toBe(false);
    expect(res0.unapplied).toEqual([]);
  });

  it('F-011 regression: deleting the revised duplicate paragraph MUST NOT transfer revision to surviving identical sibling', () => {
    const initialLive = buildOccurrenceDescriptors([
      { id: 'header', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Step header.' },
      { id: 'dup0', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Run tests before merging.' },
      { id: 'dup1', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Run tests before merging.' },
      { id: 'footer', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Step footer.' },
    ]);

    // User revises dup0 (duplicateOccurrenceIndex = 0, duplicateGroupSize = 2)
    const revOnDup0 = makeRevisionFromDescriptor(initialLive[1].descriptor, {
      revisedTranslation: '仅限第一处的修订译文',
    });

    // Later, dup0 is deleted; dup1 survives and is now the ONLY occurrence (duplicateOccurrenceIndex = 0, duplicateGroupSize = 1)!
    const afterDeletionLive = buildOccurrenceDescriptors([
      { id: 'header', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Step header.' },
      { id: 'dup1', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Run tests before merging.' },
      { id: 'footer', sectionPath: 'Checklist', tagName: 'p', sourceText: 'Step footer.' },
    ]);
    expect(afterDeletionLive[1].descriptor.duplicateOccurrenceIndex).toBe(0);
    expect(afterDeletionLive[1].descriptor.duplicateGroupSize).toBe(1);
    expect(afterDeletionLive[1].descriptor.occurrenceKey).toBe(revOnDup0.occurrenceKey);

    const res = resolveRevisionReattachment([revOnDup0], afterDeletionLive);
    expect(res.appliedByItemId.size).toBe(0);
    expect(res.unapplied).toHaveLength(1);
    expect(res.unapplied[0]).toEqual({
      revision: revOnDup0,
      reason: 'duplicate_sibling_deleted',
    });
  });

  it('marks neighbor context changes as anchor_context_mismatch, while honoring WeakMap handle when bound', () => {
    const initialLive = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Sec', tagName: 'p', sourceText: 'Original prev paragraph.' },
      { id: 'b1', sectionPath: 'Sec', tagName: 'p', sourceText: 'Stable target paragraph.' },
      { id: 'b2', sectionPath: 'Sec', tagName: 'p', sourceText: 'Original next paragraph.' },
    ]);

    const rev = makeRevisionFromDescriptor(initialLive[1].descriptor, {
      revisedTranslation: '稳定段落修订译文',
    });

    const changedNeighborLive = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Sec', tagName: 'p', sourceText: 'Edited prev paragraph!' },
      { id: 'b1', sectionPath: 'Sec', tagName: 'p', sourceText: 'Stable target paragraph.' },
      { id: 'b2', sectionPath: 'Sec', tagName: 'p', sourceText: 'Original next paragraph.' },
    ]);

    // Without WeakMap binding -> anchor_context_mismatch
    const unBound = resolveRevisionReattachment([rev], changedNeighborLive);
    expect(unBound.appliedByItemId.size).toBe(0);
    expect(unBound.unapplied).toEqual([
      { revision: rev, reason: 'anchor_context_mismatch' },
    ]);

    // With WeakMap binding on the exact surviving DOM handle -> continuity preserved!
    const weakBound = new Map<string, string>([['b1', rev.id]]);
    const boundRes = resolveRevisionReattachment([rev], changedNeighborLive, weakBound);
    expect(boundRes.appliedByItemId.size).toBe(1);
    expect(boundRes.appliedByItemId.get('b1')?.id).toBe(rev.id);
    expect(boundRes.unapplied).toEqual([]);
  });

  it('classifies in-place edited source text as source_changed and deleted target as not_found', () => {
    const initialLive = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Sec', tagName: 'p', sourceText: 'Prev.' },
      { id: 'b1', sectionPath: 'Sec', tagName: 'p', sourceText: 'Original text.' },
      { id: 'b2', sectionPath: 'Sec', tagName: 'p', sourceText: 'Next.' },
    ]);
    const rev = makeRevisionFromDescriptor(initialLive[1].descriptor);

    const editedLive = buildOccurrenceDescriptors([
      { id: 'b0', sectionPath: 'Sec', tagName: 'p', sourceText: 'Prev.' },
      { id: 'b1', sectionPath: 'Sec', tagName: 'p', sourceText: 'Modified text.' },
      { id: 'b2', sectionPath: 'Sec', tagName: 'p', sourceText: 'Next.' },
    ]);
    const editedRes = resolveRevisionReattachment([rev], editedLive);
    expect(editedRes.appliedByItemId.size).toBe(0);
    expect(editedRes.unapplied).toEqual([{ revision: rev, reason: 'source_changed' }]);

    const removedLive = buildOccurrenceDescriptors([
      { id: 'other', sectionPath: 'Other', tagName: 'p', sourceText: 'Completely unrelated.' },
    ]);
    const removedRes = resolveRevisionReattachment([rev], removedLive);
    expect(removedRes.appliedByItemId.size).toBe(0);
    expect(removedRes.unapplied).toEqual([{ revision: rev, reason: 'not_found' }]);
  });

  it('A3 F-006: refuses auto-reattachment when duplicate siblings share identical anchorContextHash without a WeakMap handle, while honoring WeakMap handle', () => {
    // Both dup0 and dup1 have identical neighbors (prev = 'Separator.', next = 'Separator.')
    const live = buildOccurrenceDescriptors([
      { id: 'sep0', sectionPath: 'Repeated', tagName: 'p', sourceText: 'Separator.' },
      { id: 'dup0', sectionPath: 'Repeated', tagName: 'p', sourceText: 'Verify checksum.' },
      { id: 'sep1', sectionPath: 'Repeated', tagName: 'p', sourceText: 'Separator.' },
      { id: 'dup1', sectionPath: 'Repeated', tagName: 'p', sourceText: 'Verify checksum.' },
      { id: 'sep2', sectionPath: 'Repeated', tagName: 'p', sourceText: 'Separator.' },
    ]);

    expect(live[1].descriptor.duplicateGroupSize).toBe(2);
    expect(live[3].descriptor.duplicateGroupSize).toBe(2);
    expect(live[1].descriptor.anchorContextHash).toBe(live[3].descriptor.anchorContextHash);

    const revOnDup1 = makeRevisionFromDescriptor(live[3].descriptor, {
      revisedTranslation: '第二处校验和人工修订',
    });

    // Without WeakMap handle -> ambiguous duplicate context MUST remain unapplied
    const withoutWeakMap = resolveRevisionReattachment([revOnDup1], live);
    expect(withoutWeakMap.appliedByItemId.size).toBe(0);
    expect(withoutWeakMap.unapplied).toEqual([
      { revision: revOnDup1, reason: 'anchor_context_mismatch' },
    ]);

    // With surviving WeakMap handle -> binds deterministically to the exact DOM block
    const weakBound = new Map<string, string>([['dup1', revOnDup1.id]]);
    const withWeakMap = resolveRevisionReattachment([revOnDup1], live, weakBound);
    expect(withWeakMap.appliedByItemId.size).toBe(1);
    expect(withWeakMap.appliedByItemId.get('dup1')?.id).toBe(revOnDup1.id);
    expect(withWeakMap.appliedByItemId.has('dup0')).toBe(false);
    expect(withWeakMap.unapplied).toEqual([]);
  });
});
