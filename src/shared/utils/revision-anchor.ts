import type {
  BlockOccurrenceDescriptor,
  TranslationRevisionRecord,
  UnappliedRevisionEntry,
} from '../types/context';
import type { TranslationStyle } from '../types/settings';

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const CONTEXT_NEIGHBOR_CLIP_CHARS = 120;
const FIELD_SEPARATOR = '\u001f';

function fnv1a32(input: string): number {
  let hash = FNV_OFFSET_BASIS_32;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME_32);
  }
  return hash >>> 0;
}

function normalizeAnchorText(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function normalizeTagName(tagName: string): string {
  const normalized = tagName.trim().toLowerCase();
  return normalized || 'p';
}

function makeDuplicateGroupKey(
  sectionPathHash: string,
  tagName: string,
  sourceHash: string,
): string {
  return `${sectionPathHash}${FIELD_SEPARATOR}${normalizeTagName(tagName)}${FIELD_SEPARATOR}${sourceHash}`;
}

export function hashTextStable(input: string): string {
  return fnv1a32(input).toString(16).padStart(8, '0');
}

export function computeSourceRevisionHash(normalizedText: string): number {
  return fnv1a32(normalizedText);
}

export function computeSectionPathHash(sectionPath: string): string {
  return hashTextStable(normalizeAnchorText(sectionPath));
}

export function computeSourceHash(normalizedSourceText: string): string {
  return hashTextStable(normalizeAnchorText(normalizedSourceText));
}

export function computeAnchorContextHash(input: {
  sectionPath: string;
  prevText?: string;
  nextText?: string;
}): string {
  const section = normalizeAnchorText(input.sectionPath);
  const prev = normalizeAnchorText(input.prevText ?? '').slice(0, CONTEXT_NEIGHBOR_CLIP_CHARS);
  const next = normalizeAnchorText(input.nextText ?? '').slice(0, CONTEXT_NEIGHBOR_CLIP_CHARS);
  return hashTextStable(`${section}${FIELD_SEPARATOR}${prev}${FIELD_SEPARATOR}${next}`);
}

export function buildOccurrenceKey(input: {
  sectionPathHash: string;
  tagName: string;
  sourceHash: string;
  duplicateOccurrenceIndex: number;
}): string {
  const tag = normalizeTagName(input.tagName);
  const index = Math.max(0, Math.floor(input.duplicateOccurrenceIndex));
  return `${input.sectionPathHash}:${tag}:${input.sourceHash}:${index}`;
}

export function buildRevisionId(
  normalizedPageUrl: string,
  style: TranslationStyle,
  occurrenceKey: string,
): string {
  const trimmedUrl = normalizedPageUrl.trim();
  const h1 = hashTextStable(trimmedUrl);
  const h2 = hashTextStable(`${trimmedUrl}\u0000${trimmedUrl.length}`);
  return `rev:${h1}${h2}:${style}:${occurrenceKey.trim()}`;
}

export function buildOccurrenceDescriptors(
  items: ReadonlyArray<{
    id: string;
    sectionPath: string;
    tagName: string;
    sourceText: string;
  }>,
): Array<{ id: string; descriptor: BlockOccurrenceDescriptor }> {
  const normalizedItems = items.map((item) => {
    const normalizedSource = normalizeAnchorText(item.sourceText);
    const tagName = normalizeTagName(item.tagName);
    const sectionPathHash = computeSectionPathHash(item.sectionPath);
    const sourceHash = computeSourceHash(normalizedSource);
    const sourceRevision = computeSourceRevisionHash(normalizedSource);
    const groupKey = makeDuplicateGroupKey(sectionPathHash, tagName, sourceHash);
    return {
      id: item.id,
      sectionPath: item.sectionPath,
      sourceText: item.sourceText,
      normalizedSource,
      tagName,
      sectionPathHash,
      sourceHash,
      sourceRevision,
      groupKey,
    };
  });

  const groupSizes = new Map<string, number>();
  for (const item of normalizedItems) {
    groupSizes.set(item.groupKey, (groupSizes.get(item.groupKey) ?? 0) + 1);
  }

  const runningCounts = new Map<string, number>();
  return normalizedItems.map((item, idx) => {
    const duplicateOccurrenceIndex = runningCounts.get(item.groupKey) ?? 0;
    runningCounts.set(item.groupKey, duplicateOccurrenceIndex + 1);
    const duplicateGroupSize = groupSizes.get(item.groupKey) ?? 1;
    const prevText =
      idx > 0
        ? normalizedItems[idx - 1].normalizedSource.slice(0, CONTEXT_NEIGHBOR_CLIP_CHARS)
        : '';
    const nextText =
      idx + 1 < normalizedItems.length
        ? normalizedItems[idx + 1].normalizedSource.slice(0, CONTEXT_NEIGHBOR_CLIP_CHARS)
        : '';
    const anchorContextHash = computeAnchorContextHash({
      sectionPath: item.sectionPath,
      prevText,
      nextText,
    });
    const occurrenceKey = buildOccurrenceKey({
      sectionPathHash: item.sectionPathHash,
      tagName: item.tagName,
      sourceHash: item.sourceHash,
      duplicateOccurrenceIndex,
    });

    return {
      id: item.id,
      descriptor: {
        occurrenceKey,
        sectionPathHash: item.sectionPathHash,
        tagName: item.tagName,
        sourceHash: item.sourceHash,
        duplicateOccurrenceIndex,
        duplicateGroupSize,
        sourceRevision: item.sourceRevision,
        anchorContextHash,
        sourceText: item.sourceText,
      },
    };
  });
}

export function resolveRevisionReattachment<
  T extends { id: string; descriptor: BlockOccurrenceDescriptor },
>(
  revisions: readonly TranslationRevisionRecord[],
  liveItems: readonly T[],
  weakBoundRevisionByItemId?: ReadonlyMap<string, string>,
): {
  appliedByItemId: Map<string, TranslationRevisionRecord>;
  unapplied: UnappliedRevisionEntry[];
} {
  const appliedByItemId = new Map<string, TranslationRevisionRecord>();
  const unapplied: UnappliedRevisionEntry[] = [];
  const consumedRevisionIds = new Set<string>();

  const itemById = new Map<string, T>();
  const groupItemsByKey = new Map<string, T[]>();
  const itemsBySourceHash = new Map<string, T[]>();
  const itemsByAnchorContextHash = new Map<string, T[]>();

  for (const item of liveItems) {
    itemById.set(item.id, item);
    const d = item.descriptor;
    const gKey = makeDuplicateGroupKey(d.sectionPathHash, d.tagName, d.sourceHash);
    const existingGroup = groupItemsByKey.get(gKey);
    if (existingGroup) {
      existingGroup.push(item);
    } else {
      groupItemsByKey.set(gKey, [item]);
    }

    const bySource = itemsBySourceHash.get(d.sourceHash);
    if (bySource) {
      bySource.push(item);
    } else {
      itemsBySourceHash.set(d.sourceHash, [item]);
    }

    const byAnchor = itemsByAnchorContextHash.get(d.anchorContextHash);
    if (byAnchor) {
      byAnchor.push(item);
    } else {
      itemsByAnchorContextHash.set(d.anchorContextHash, [item]);
    }
  }

  const revisionById = new Map<string, TranslationRevisionRecord>();
  for (const rev of revisions) {
    if (!revisionById.has(rev.id)) {
      revisionById.set(rev.id, rev);
    }
  }

  // Step 1: Honor explicit in-memory WeakMap identity bindings first
  if (weakBoundRevisionByItemId) {
    for (const [itemId, revId] of weakBoundRevisionByItemId.entries()) {
      const item = itemById.get(itemId);
      const rev = revisionById.get(revId);
      if (!item || !rev) continue;
      if (appliedByItemId.has(item.id) || consumedRevisionIds.has(rev.id)) continue;
      if (item.descriptor.sourceRevision === rev.sourceRevision) {
        appliedByItemId.set(item.id, rev);
        consumedRevisionIds.add(rev.id);
      }
    }
  }

  // Step 2: Reattach remaining revisions strictly with F-011 Positive Continuity Evidence
  for (const rev of revisions) {
    if (consumedRevisionIds.has(rev.id)) continue;

    const revGroupKey = makeDuplicateGroupKey(
      rev.sectionPathHash,
      rev.tagName,
      rev.sourceHash,
    );
    const groupItems = groupItemsByKey.get(revGroupKey) ?? [];
    const liveGroupSize = groupItems.length;

    // F-011: When a duplicate group shrinks, NEVER transfer a revision to a surviving sibling
    if (rev.duplicateGroupSize > 1 && liveGroupSize > 0 && liveGroupSize < rev.duplicateGroupSize) {
      unapplied.push({ revision: rev, reason: 'duplicate_sibling_deleted' });
      continue;
    }

    // A3 F-006: Without an explicit WeakMap handle, if multiple live siblings in a duplicate group
    // share the exact same anchorContextHash, occurrence index alone cannot prove identity safely
    // (reordering or identical neighbors make occurrence-index matching ambiguous).
    if (liveGroupSize > 1) {
      let matchingAnchorCount = 0;
      for (const item of groupItems) {
        if (item.descriptor.anchorContextHash === rev.anchorContextHash) {
          matchingAnchorCount += 1;
        }
      }
      if (matchingAnchorCount > 1) {
        unapplied.push({ revision: rev, reason: 'anchor_context_mismatch' });
        continue;
      }
    }

    if (liveGroupSize > 0) {
      const exactMatch = groupItems.find(
        (item) =>
          !appliedByItemId.has(item.id) &&
          item.descriptor.occurrenceKey === rev.occurrenceKey &&
          item.descriptor.anchorContextHash === rev.anchorContextHash &&
          item.descriptor.sourceRevision === rev.sourceRevision,
      );

      if (exactMatch) {
        appliedByItemId.set(exactMatch.id, rev);
        consumedRevisionIds.add(rev.id);
        continue;
      }

      const sameOccurrence = groupItems.find(
        (item) => item.descriptor.occurrenceKey === rev.occurrenceKey,
      );
      if (sameOccurrence && sameOccurrence.descriptor.sourceRevision !== rev.sourceRevision) {
        unapplied.push({ revision: rev, reason: 'source_changed' });
        continue;
      }

      unapplied.push({ revision: rev, reason: 'anchor_context_mismatch' });
      continue;
    }

    // No live item in the same (sectionPathHash, tagName, sourceHash) group
    const anchorNeighbors = itemsByAnchorContextHash.get(rev.anchorContextHash);
    if (anchorNeighbors && anchorNeighbors.length > 0) {
      unapplied.push({ revision: rev, reason: 'source_changed' });
      continue;
    }

    const relocatedSameSource = itemsBySourceHash.get(rev.sourceHash);
    if (relocatedSameSource && relocatedSameSource.length > 0) {
      unapplied.push({ revision: rev, reason: 'anchor_context_mismatch' });
      continue;
    }

    unapplied.push({ revision: rev, reason: 'not_found' });
  }

  return { appliedByItemId, unapplied };
}
