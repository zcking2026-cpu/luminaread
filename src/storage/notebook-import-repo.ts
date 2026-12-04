import { initializeFsrsFromLegacy } from '../shared/srs/fsrs';
import type {
  TranslationRevisionRecord,
  UserGlossaryEntry,
} from '../shared/types/context';
import {
  makeConceptDedupeKey,
  makeConceptItemId,
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type AnyExportBundle,
  type CachedSentencePuzzles,
  type ConceptLearningPayload,
  type FsrsCardState,
  type ImitationRecord,
  type LearningEvent,
  type LearningItem,
  type LearningSource,
  type SentenceLearningPayload,
  type WordSenseLearningPayload,
} from '../shared/types/learning';
import type { ImportNotebookResult } from '../shared/types/messages';
import type { FollowUpMessage } from '../shared/types/models';
import type { PuzzleType } from '../shared/types/puzzle';
import { normalizeGlossaryTerm } from '../shared/utils/glossary';
import { buildRevisionId } from '../shared/utils/revision-anchor';
import { normalizeLemma } from '../shared/utils/text';
import { normalizePageUrl } from '../shared/utils/url';
import {
  validateExportBundleJson,
  validateExportBundleObject,
} from '../shared/validation/runtime-schemas';
import { sanitizeHttpUrl } from '../shared/validation/url-security';
import { getDb, type CacheMetaRecord } from './db';
import { resolveLearningSourceId } from './learning-repo';

function makeImportId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

const PUZZLE_TYPE_KEYS: readonly PuzzleType[] = ['structure', 'nuance', 'pivot'];
const MAX_MERGED_IMITATIONS_PER_SENTENCE = 50;
const MAX_DETACHED_TARGET_ID_CHARS = 2048;
const CACHE_META_KEY = 'singleton';

function defaultCacheMetaForImport(): CacheMetaRecord {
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

function mergeFollowUpMessagesForImport(
  existing: FollowUpMessage[],
  incoming: FollowUpMessage[],
): FollowUpMessage[] {
  if (incoming.length === 0) return existing.map((m) => ({ ...m }));
  const seen = new Set(existing.map((m) => `${m.role}\u0000${m.createdAt}\u0000${m.content}`));
  const merged = existing.map((m) => ({ ...m }));
  for (const msg of incoming) {
    const key = `${msg.role}\u0000${msg.createdAt}\u0000${msg.content}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push({ ...msg });
    }
  }
  return merged;
}

function normalizeGlossaryScopeKeyForImport(
  scope: UserGlossaryEntry['scope'],
  rawScopeKey: string,
): string | null {
  if (scope === 'global') return '';
  const safe = sanitizeHttpUrl(rawScopeKey);
  if (!safe) return null;
  if (scope === 'site') {
    try {
      const parsed = new URL(safe);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
        return null;
      }
      return parsed.origin.toLowerCase();
    } catch {
      return null;
    }
  }
  const normalized = normalizePageUrl(safe);
  return normalized || null;
}

function glossaryEntriesEqual(a: UserGlossaryEntry, b: UserGlossaryEntry): boolean {
  if (
    a.sourceTerm !== b.sourceTerm ||
    a.normalizedSourceTerm !== b.normalizedSourceTerm ||
    a.targetTranslation !== b.targetTranslation ||
    a.domain !== b.domain ||
    a.scope !== b.scope ||
    a.scopeKey !== b.scopeKey ||
    a.source !== b.source ||
    a.confirmed !== b.confirmed ||
    (a.notes ?? '') !== (b.notes ?? '') ||
    a.updatedAt !== b.updatedAt
  ) {
    return false;
  }
  if (a.alternatives.length !== b.alternatives.length) return false;
  for (let i = 0; i < a.alternatives.length; i += 1) {
    if (a.alternatives[i] !== b.alternatives[i]) return false;
  }
  return true;
}

function fnv1a32Hex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function makeDetachedTargetSlug(rawTargetId: string): string {
  const safe = rawTargetId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  return safe || 'id';
}

function resolveCollisionFreeDetachedTargetId(
  evt: LearningEvent,
  liveLocalTargetIds: ReadonlySet<string>,
  liveLocalItemIds: ReadonlySet<string>,
  detachedTargetBySource: Map<string, string>,
  usedDetachedTargets: Set<string>,
): string {
  const sourceKey = `${evt.targetType}\u0000${evt.targetId}`;
  const deriveItemId = (targetId: string): string | null => {
    if (evt.itemId === null) return null;
    if (evt.targetType === 'sentence') {
      return makeSentenceItemId(targetId);
    }
    return makeWordSenseItemId(targetId, evt.senseId ?? 'detached');
  };

  const cached = detachedTargetBySource.get(sourceKey);
  if (cached) {
    const derived = deriveItemId(cached);
    if (!liveLocalTargetIds.has(cached) && (derived === null || !liveLocalItemIds.has(derived))) {
      return cached;
    }
  }

  const hashHex = `${fnv1a32Hex(sourceKey, 0x811c9dc5)}${fnv1a32Hex(sourceKey, 0x9e3779b9)}`;
  const slug = makeDetachedTargetSlug(evt.targetId);
  let counter = 0;
  while (true) {
    const rawCandidate =
      counter === 0
        ? `detached_target:${slug}:${hashHex}`
        : `detached_target:${slug}:${hashHex}:${counter}`;
    const candidate = rawCandidate.slice(0, MAX_DETACHED_TARGET_ID_CHARS);
    const derivedItemId = deriveItemId(candidate);
    const clashesWithOtherSource =
      usedDetachedTargets.has(candidate) && detachedTargetBySource.get(sourceKey) !== candidate;
    if (
      !clashesWithOtherSource &&
      !liveLocalTargetIds.has(candidate) &&
      (derivedItemId === null || !liveLocalItemIds.has(derivedItemId))
    ) {
      detachedTargetBySource.set(sourceKey, candidate);
      usedDetachedTargets.add(candidate);
      return candidate;
    }
    counter += 1;
  }
}

function rebindCachedPuzzlesSentenceId(
  cachedPuzzles: CachedSentencePuzzles | undefined,
  sentenceId: string,
): CachedSentencePuzzles | undefined {
  if (!cachedPuzzles) return undefined;
  const out: CachedSentencePuzzles = {};
  let hasAny = false;
  for (const key of PUZZLE_TYPE_KEYS) {
    const entry = cachedPuzzles[key];
    if (!entry) continue;
    hasAny = true;
    out[key] = {
      ...entry,
      puzzle: {
        ...entry.puzzle,
        sentenceId,
      },
    };
  }
  return hasAny ? out : undefined;
}

function mergeCachedPuzzlesForSentence(
  existing: CachedSentencePuzzles | undefined,
  incoming: CachedSentencePuzzles | undefined,
  resolvedSentenceId: string,
): { merged: CachedSentencePuzzles | undefined; changed: boolean } {
  const reboundExisting = rebindCachedPuzzlesSentenceId(existing, resolvedSentenceId);
  const reboundIncoming = rebindCachedPuzzlesSentenceId(incoming, resolvedSentenceId);
  if (!reboundExisting && !reboundIncoming) {
    return { merged: undefined, changed: false };
  }
  const merged: CachedSentencePuzzles = {};
  let changed = false;
  for (const key of PUZZLE_TYPE_KEYS) {
    const exEntry = reboundExisting?.[key];
    const inEntry = reboundIncoming?.[key];
    if (exEntry) {
      merged[key] = exEntry;
      if (existing?.[key]?.puzzle.sentenceId !== resolvedSentenceId) {
        changed = true;
      }
    } else if (inEntry) {
      merged[key] = inEntry;
      changed = true;
    }
  }
  return { merged, changed };
}

function mergeImitationsForSentence(
  existing: ImitationRecord[] | undefined,
  incoming: ImitationRecord[] | undefined,
): { merged: ImitationRecord[] | undefined; changed: boolean } {
  if (!incoming || incoming.length === 0) {
    return { merged: existing, changed: false };
  }
  const base = existing ? existing.map((rec) => ({ ...rec })) : [];
  const seenIds = new Set(base.map((rec) => rec.id));
  let changed = false;
  for (const rec of incoming) {
    if (!seenIds.has(rec.id)) {
      seenIds.add(rec.id);
      base.push({ ...rec });
      changed = true;
    }
  }
  if (!changed) {
    return { merged: existing, changed: false };
  }
  base.sort((a, b) => b.createdAt - a.createdAt);
  return {
    merged: base.slice(0, MAX_MERGED_IMITATIONS_PER_SENTENCE),
    changed: true,
  };
}

function mergeNormalizedInflections(
  existing: string[],
  incoming: string[],
  lemma: string,
): string[] {
  const set = new Set<string>();
  for (const item of [...existing, ...incoming, lemma]) {
    const norm = normalizeLemma(item);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

function allocateUniqueSenseId(
  preferredSenseId: string,
  targetWordId: string,
  usedSenseIds: Set<string>,
  existingDetachedItemIds: ReadonlySet<string>,
): string {
  let candidate = preferredSenseId;
  while (
    usedSenseIds.has(candidate) ||
    existingDetachedItemIds.has(makeWordSenseItemId(targetWordId, candidate))
  ) {
    candidate = makeImportId('sense');
  }
  usedSenseIds.add(candidate);
  return candidate;
}

/**
 * Atomically upgrades any pre-escaping legacy v4 `word_sense` items and matching word events
 * inside the active merge transaction before canonical writes run.
 */
async function normalizeLegacyV4StoreKeys(
  itemStore: {
    getAll(): Promise<LearningItem[]>;
    delete(key: string): Promise<void>;
    put(value: LearningItem): Promise<string>;
  },
  eventStore: {
    getAll(): Promise<LearningEvent[]>;
    put(value: LearningEvent): Promise<string>;
  },
): Promise<{ existingItems: LearningItem[]; existingEvents: LearningEvent[] }> {
  const rawExistingItems = await itemStore.getAll();
  const rawExistingEvents = await eventStore.getAll();

  const legacyItems: Array<{
    item: LearningItem;
    wordId: string;
    senseId: string;
    canonicalId: string;
  }> = [];
  const normalizedItemsMap = new Map<string, LearningItem>();

  for (const item of rawExistingItems) {
    if (item.kind === 'word_sense' && item.wordId && item.senseId) {
      const canonicalId = makeWordSenseItemId(item.wordId, item.senseId);
      if (item.id !== canonicalId) {
        legacyItems.push({ item, wordId: item.wordId, senseId: item.senseId, canonicalId });
        continue;
      }
    }
    normalizedItemsMap.set(item.id, item);
  }

  const legacySenseRemap = new Map<string, { senseId: string; itemId: string }>();
  if (legacyItems.length > 0) {
    const keysToDelete = new Set<string>(legacyItems.map((entry) => entry.item.id));
    const itemsToPut = new Map<string, LearningItem>();

    for (const { item, wordId, senseId, canonicalId } of legacyItems) {
      const existingAtCanonical = itemsToPut.get(canonicalId) ?? normalizedItemsMap.get(canonicalId);
      if (!existingAtCanonical) {
        const normalized: LearningItem = { ...item, id: canonicalId };
        itemsToPut.set(canonicalId, normalized);
        normalizedItemsMap.set(canonicalId, normalized);
      } else if (
        existingAtCanonical.kind === 'word_sense' &&
        existingAtCanonical.wordId === wordId &&
        existingAtCanonical.senseId === senseId
      ) {
        if (item.updatedAt > existingAtCanonical.updatedAt) {
          const normalized: LearningItem = { ...item, id: canonicalId };
          itemsToPut.set(canonicalId, normalized);
          normalizedItemsMap.set(canonicalId, normalized);
        }
      } else {
        let freshSenseId = makeImportId('sense');
        let freshCanonicalId = makeWordSenseItemId(wordId, freshSenseId);
        while (normalizedItemsMap.has(freshCanonicalId) || keysToDelete.has(freshCanonicalId)) {
          freshSenseId = makeImportId('sense');
          freshCanonicalId = makeWordSenseItemId(wordId, freshSenseId);
        }
        const normalized: LearningItem = {
          ...item,
          id: freshCanonicalId,
          senseId: freshSenseId,
        };
        itemsToPut.set(freshCanonicalId, normalized);
        normalizedItemsMap.set(freshCanonicalId, normalized);
        legacySenseRemap.set(`${wordId}\u0000${senseId}`, {
          senseId: freshSenseId,
          itemId: freshCanonicalId,
        });
      }
    }

    // Delete all legacy unescaped keys before putting canonical keys so cross-record collisions cannot clobber
    for (const oldKey of keysToDelete) {
      await itemStore.delete(oldKey);
    }
    for (const itemToPut of itemsToPut.values()) {
      await itemStore.put(itemToPut);
    }
  }

  const existingEvents: LearningEvent[] = [];
  for (const evt of rawExistingEvents) {
    if (evt.itemId !== null && evt.targetType === 'word' && evt.senseId !== null) {
      const legacyUnescapedId = `word_sense:${evt.targetId}:${evt.senseId}`;
      const canonicalEvtItemId = makeWordSenseItemId(evt.targetId, evt.senseId);
      const remapped = legacySenseRemap.get(`${evt.targetId}\u0000${evt.senseId}`);
      if (
        remapped &&
        (evt.itemId === legacyUnescapedId || evt.itemId === canonicalEvtItemId)
      ) {
        const normalizedEvt: LearningEvent = {
          ...evt,
          senseId: remapped.senseId,
          itemId: remapped.itemId,
        };
        await eventStore.put(normalizedEvt);
        existingEvents.push(normalizedEvt);
        continue;
      }
      if (evt.itemId !== canonicalEvtItemId && evt.itemId === legacyUnescapedId) {
        const normalizedEvt: LearningEvent = {
          ...evt,
          itemId: canonicalEvtItemId,
        };
        await eventStore.put(normalizedEvt);
        existingEvents.push(normalizedEvt);
        continue;
      }
    }
    existingEvents.push(evt);
  }

  return {
    existingItems: Array.from(normalizedItemsMap.values()),
    existingEvents,
  };
}

interface RestoreWordSenseInput {
  incomingItemId: string;
  senseId: string;
  senseOrder?: number;
  rawSourceUrl: string;
  sourceTitle: string;
  payload: WordSenseLearningPayload;
  fsrs: FsrsCardState;
  masteryLevel: number;
  dueAt: number | null;
  muted: boolean;
  reviewCount: number;
  lastReviewedAt?: number;
  createdAt: number;
  updatedAt: number;
}

interface RestoreWordGroupInput {
  incomingWordId: string;
  normalizedLemma: string;
  displayWord: string;
  inflections: string[];
  wordMuted: boolean;
  wordCreatedAt?: number;
  wordUpdatedAt: number;
  senses: RestoreWordSenseInput[];
}

interface RestoreSentenceInput {
  incomingItemId: string;
  incomingSentenceId: string;
  rawSourceUrl: string;
  sourceTitle: string;
  payload: SentenceLearningPayload;
  fsrs: FsrsCardState;
  masteryLevel: number;
  dueAt: number | null;
  muted: boolean;
  reviewCount: number;
  lastReviewedAt?: number;
  cachedPuzzles?: CachedSentencePuzzles;
  imitations?: ImitationRecord[];
  createdAt: number;
  updatedAt: number;
}

interface RestoreConceptInput {
  incomingItemId: string;
  rawSourceUrl: string;
  sourceTitle: string;
  payload: ConceptLearningPayload;
  fsrs: FsrsCardState;
  masteryLevel: number;
  dueAt: number | null;
  muted: boolean;
  reviewCount: number;
  lastReviewedAt?: number;
  createdAt: number;
  updatedAt: number;
}

function cloneConceptPayload(p: ConceptLearningPayload): ConceptLearningPayload {
  const conceptName = p.conceptName.trim().replace(/\s+/g, ' ');
  const normalizedName = (p.normalizedName || conceptName).trim().replace(/\s+/g, ' ').toLowerCase();
  return {
    kind: 'concept',
    conceptName,
    normalizedName,
    domain: p.domain,
    definition: p.definition,
    plainExplanation: p.plainExplanation,
    practicalRole: p.practicalRole,
    examples: [...p.examples],
    misconceptions: [...p.misconceptions],
    relatedConcepts: [...p.relatedConcepts],
    surroundingParagraph: p.surroundingParagraph,
    followUpHistory: p.followUpHistory.map((m) => ({ ...m })),
    ...(p.userNote !== undefined ? { userNote: p.userNote } : {}),
  };
}

function cloneWordSensePayload(p: WordSenseLearningPayload): WordSenseLearningPayload {
  return {
    kind: 'word_sense',
    wordForm: p.wordForm,
    ...(p.phonetic !== undefined ? { phonetic: p.phonetic } : {}),
    ...(p.partOfSpeech !== undefined ? { partOfSpeech: p.partOfSpeech } : {}),
    contextMeaning: p.contextMeaning,
    nuanceNote: p.nuanceNote,
    otherSenses: [...p.otherSenses],
    distractors: p.distractors.map((d) => ({ ...d })),
    originalSentence: p.originalSentence,
    surroundingParagraph: p.surroundingParagraph,
    followUpHistory: p.followUpHistory.map((m) => ({ ...m })),
    ...(p.userNote !== undefined ? { userNote: p.userNote } : {}),
  };
}

function cloneSentencePayload(
  p: SentenceLearningPayload,
  trimmedSentence: string,
): SentenceLearningPayload {
  return {
    kind: 'sentence',
    sentence: trimmedSentence,
    translation: p.translation,
    surroundingParagraph: p.surroundingParagraph,
    dissection: {
      coreTrunk: p.dissection.coreTrunk,
      clauses: p.dissection.clauses.map((c) => ({ ...c })),
      grammarPoints: [...p.dissection.grammarPoints],
    },
    extensions: {
      patterns: p.extensions.patterns.map((pat) => ({ ...pat })),
      examples: p.extensions.examples.map((ex) => ({ ...ex })),
      ...(p.extensions.nuanceNote !== undefined ? { nuanceNote: p.extensions.nuanceNote } : {}),
    },
    followUpHistory: p.followUpHistory.map((m) => ({ ...m })),
    ...(p.userNote !== undefined ? { userNote: p.userNote } : {}),
  };
}

function buildRestoreInputs(bundle: AnyExportBundle): {
  wordGroups: RestoreWordGroupInput[];
  sentences: RestoreSentenceInput[];
  concepts: RestoreConceptInput[];
} {
  // For v2 and v3 bundles, canonical learningItems is always the sole source of truth,
  // including when empty (never fall back to compatibility words/sentences projections).
  if (bundle.version === 2 || bundle.version === 3) {
    const wordGroupsMap = new Map<string, LearningItem[]>();
    const sentenceItems: LearningItem[] = [];
    const conceptItems: LearningItem[] = [];

    for (const item of bundle.learningItems) {
      if (item.kind === 'word_sense') {
        const groupKey = item.wordId || item.lemma || item.id;
        const arr = wordGroupsMap.get(groupKey);
        if (arr) {
          arr.push(item);
        } else {
          wordGroupsMap.set(groupKey, [item]);
        }
      } else if (item.kind === 'sentence') {
        sentenceItems.push(item);
      } else if (item.kind === 'concept' && bundle.version === 3) {
        conceptItems.push(item);
      }
    }

    const wordGroups: RestoreWordGroupInput[] = [];
    for (const [groupKey, groupItems] of wordGroupsMap.entries()) {
      groupItems.sort((a, b) => {
        const aOrder = a.senseOrder ?? Number.MAX_SAFE_INTEGER;
        const bOrder = b.senseOrder ?? Number.MAX_SAFE_INTEGER;
        if (aOrder !== bOrder) return aOrder - bOrder;
        return a.createdAt - b.createdAt;
      });
      const first = groupItems[0];
      const normalizedLemma = normalizeLemma(first.lemma ?? '');
      if (!normalizedLemma) continue;

      const incomingWordId = first.wordId ?? groupKey;
      const displayWord =
        groupItems.find((it) => Boolean(it.displayWord))?.displayWord || normalizedLemma;
      const inflections = mergeNormalizedInflections(
        [],
        groupItems.flatMap((it) => it.inflections ?? []),
        normalizedLemma,
      );
      const wordMuted = groupItems.some((it) => Boolean(it.wordMuted));

      let wordCreatedAt: number | undefined;
      let wordUpdatedAt = first.wordUpdatedAt ?? first.updatedAt;
      const senses: RestoreWordSenseInput[] = [];

      for (const it of groupItems) {
        if (it.wordCreatedAt !== undefined) {
          wordCreatedAt =
            wordCreatedAt === undefined
              ? it.wordCreatedAt
              : Math.min(wordCreatedAt, it.wordCreatedAt);
        }
        wordUpdatedAt = Math.max(wordUpdatedAt, it.wordUpdatedAt ?? it.updatedAt);

        const senseId = it.senseId ?? it.id;
        const payload = cloneWordSensePayload(it.payload as WordSenseLearningPayload);
        senses.push({
          incomingItemId: makeWordSenseItemId(incomingWordId, senseId),
          senseId,
          ...(it.senseOrder !== undefined ? { senseOrder: it.senseOrder } : {}),
          rawSourceUrl: sanitizeHttpUrl(it.rawSourceUrl) ?? '',
          sourceTitle: it.sourceTitle,
          payload,
          fsrs: { ...it.fsrs },
          masteryLevel: it.masteryLevel,
          dueAt: it.dueAt,
          muted: it.muted,
          reviewCount: it.reviewCount,
          ...(it.lastReviewedAt !== undefined ? { lastReviewedAt: it.lastReviewedAt } : {}),
          createdAt: it.createdAt,
          updatedAt: it.updatedAt,
        });
      }

      wordGroups.push({
        incomingWordId,
        normalizedLemma,
        displayWord,
        inflections,
        wordMuted,
        ...(wordCreatedAt !== undefined ? { wordCreatedAt } : {}),
        wordUpdatedAt,
        senses,
      });
    }

    const sentences: RestoreSentenceInput[] = sentenceItems.map((it) => {
      const incomingSentenceId = it.sentenceId ?? it.id;
      const rawPayload = it.payload as SentenceLearningPayload;
      const trimmedSentence = rawPayload.sentence.trim();
      return {
        incomingItemId: makeSentenceItemId(incomingSentenceId),
        incomingSentenceId,
        rawSourceUrl: sanitizeHttpUrl(it.rawSourceUrl) ?? '',
        sourceTitle: it.sourceTitle,
        payload: cloneSentencePayload(rawPayload, trimmedSentence),
        fsrs: { ...it.fsrs },
        masteryLevel: it.masteryLevel,
        dueAt: it.dueAt,
        muted: it.muted,
        reviewCount: it.reviewCount,
        ...(it.lastReviewedAt !== undefined ? { lastReviewedAt: it.lastReviewedAt } : {}),
        ...(it.cachedPuzzles !== undefined ? { cachedPuzzles: it.cachedPuzzles } : {}),
        ...(it.imitations !== undefined
          ? { imitations: it.imitations.map((rec) => ({ ...rec })) }
          : {}),
        createdAt: it.createdAt,
        updatedAt: it.updatedAt,
      };
    });

    const concepts: RestoreConceptInput[] = conceptItems.map((it) => {
      const payload = cloneConceptPayload(it.payload as ConceptLearningPayload);
      return {
        incomingItemId: it.id,
        rawSourceUrl: sanitizeHttpUrl(it.rawSourceUrl) ?? '',
        sourceTitle: it.sourceTitle,
        payload,
        fsrs: { ...it.fsrs },
        masteryLevel: it.masteryLevel,
        dueAt: it.dueAt,
        muted: it.muted,
        reviewCount: it.reviewCount,
        ...(it.lastReviewedAt !== undefined ? { lastReviewedAt: it.lastReviewedAt } : {}),
        createdAt: it.createdAt,
        updatedAt: it.updatedAt,
      };
    });

    return { wordGroups, sentences, concepts };
  }

  const wordGroups: RestoreWordGroupInput[] = [];
  for (const word of bundle.words) {
    const normalizedLemma = normalizeLemma(word.lemma);
    if (!normalizedLemma) continue;

    const inflections = mergeNormalizedInflections([], word.inflections, normalizedLemma);
    const senses: RestoreWordSenseInput[] = word.senses.map((s, idx) => {
      const safeSourceUrl = sanitizeHttpUrl(s.sourceUrl) ?? '';
      const fsrs =
        s.fsrs ??
        initializeFsrsFromLegacy({
          masteryLevel: s.masteryLevel,
          reviewCount: s.encounterCount,
          lastReviewedAt: s.lastEncounteredAt,
          nextEligibleAt: s.nextEligibleAt,
          createdAt: s.createdAt,
          now: s.updatedAt,
        });
      return {
        incomingItemId: makeWordSenseItemId(word.id, s.senseId),
        senseId: s.senseId,
        senseOrder: idx,
        rawSourceUrl: safeSourceUrl,
        sourceTitle: s.sourceTitle,
        payload: {
          kind: 'word_sense',
          wordForm: s.wordForm,
          ...(s.phonetic !== undefined ? { phonetic: s.phonetic } : {}),
          ...(s.partOfSpeech !== undefined ? { partOfSpeech: s.partOfSpeech } : {}),
          contextMeaning: s.contextMeaning,
          nuanceNote: s.nuanceNote,
          otherSenses: [...s.otherSenses],
          distractors: s.distractors.map((d) => ({ ...d })),
          originalSentence: s.originalSentence,
          surroundingParagraph: s.surroundingParagraph,
          followUpHistory: s.followUpHistory.map((m) => ({ ...m })),
          ...(s.userNote !== undefined ? { userNote: s.userNote } : {}),
        },
        fsrs,
        masteryLevel: s.masteryLevel,
        dueAt: fsrs.dueAt,
        muted: s.muted,
        reviewCount: s.encounterCount,
        ...(s.lastEncounteredAt !== undefined ? { lastReviewedAt: s.lastEncounteredAt } : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });

    wordGroups.push({
      incomingWordId: word.id,
      normalizedLemma,
      displayWord: word.displayWord,
      inflections,
      wordMuted: word.muted,
      wordCreatedAt: word.createdAt,
      wordUpdatedAt: word.updatedAt,
      senses,
    });
  }

  const sentences: RestoreSentenceInput[] = bundle.sentences.map((sentence) => {
    const safeSourceUrl = sanitizeHttpUrl(sentence.sourceUrl) ?? '';
    const trimmedSentence = sentence.sentence.trim();
    const fsrs =
      sentence.fsrs ??
      initializeFsrsFromLegacy({
        masteryLevel: sentence.masteryLevel,
        reviewCount: sentence.reviewCount,
        lastReviewedAt: sentence.lastReviewedAt,
        nextEligibleAt: sentence.nextEligibleAt,
        createdAt: sentence.createdAt,
        now: sentence.updatedAt,
      });
    return {
      incomingItemId: makeSentenceItemId(sentence.id),
      incomingSentenceId: sentence.id,
      rawSourceUrl: safeSourceUrl,
      sourceTitle: sentence.sourceTitle,
      payload: cloneSentencePayload(
        {
          kind: 'sentence',
          sentence: trimmedSentence,
          translation: sentence.translation,
          surroundingParagraph: sentence.surroundingParagraph,
          dissection: sentence.dissection,
          extensions: sentence.extensions,
          followUpHistory: sentence.followUpHistory,
          ...(sentence.userNote !== undefined ? { userNote: sentence.userNote } : {}),
        },
        trimmedSentence,
      ),
      fsrs,
      masteryLevel: sentence.masteryLevel,
      dueAt: fsrs.dueAt,
      muted: sentence.muted,
      reviewCount: sentence.reviewCount,
      ...(sentence.lastReviewedAt !== undefined ? { lastReviewedAt: sentence.lastReviewedAt } : {}),
      ...(sentence.cachedPuzzles !== undefined ? { cachedPuzzles: sentence.cachedPuzzles } : {}),
      ...(sentence.imitations !== undefined
        ? { imitations: sentence.imitations.map((rec) => ({ ...rec })) }
        : {}),
      createdAt: sentence.createdAt,
      updatedAt: sentence.updatedAt,
    };
  });

  return { wordGroups, sentences, concepts: [] };
}

async function importValidatedBundleAtomic(
  bundle: AnyExportBundle,
  sanitizedUrlsCount: number,
): Promise<ImportNotebookResult> {
  const db = await getDb();
  const tx = db.transaction(
    [
      'learningItems',
      'learningSources',
      'learningEvents',
      'userGlossary',
      'translationRevisions',
      'cacheMeta',
    ],
    'readwrite',
  );
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const eventStore = tx.objectStore('learningEvents');
  const glossaryStore = tx.objectStore('userGlossary');
  const revisionStore = tx.objectStore('translationRevisions');
  const metaStore = tx.objectStore('cacheMeta');

  let wordsAdded = 0;
  let wordsMerged = 0;
  let sentencesAdded = 0;
  let conceptsAdded = 0;
  let glossaryMerged = 0;
  let revisionsMerged = 0;

  try {
    const { existingItems, existingEvents } = await normalizeLegacyV4StoreKeys(
      itemStore,
      eventStore,
    );
    const existingWordByLemma = new Map<string, LearningItem[]>();
    const existingWordIds = new Set<string>();
    const existingSentenceByDedupe = new Map<string, LearningItem>();
    const existingSentenceIds = new Set<string>();
    const existingConceptByDedupe = new Map<string, LearningItem>();
    const liveLocalItemIds = new Set<string>();
    const liveLocalWordIds = new Set<string>();
    const liveLocalSentenceIds = new Set<string>();

    const trackLiveItem = (item: LearningItem): void => {
      liveLocalItemIds.add(item.id);
      if (item.kind === 'word_sense') {
        if (item.wordId) {
          liveLocalWordIds.add(item.wordId);
          if (item.senseId) {
            liveLocalItemIds.add(makeWordSenseItemId(item.wordId, item.senseId));
          }
        }
      } else if (item.kind === 'sentence' && item.sentenceId) {
        liveLocalSentenceIds.add(item.sentenceId);
        liveLocalItemIds.add(makeSentenceItemId(item.sentenceId));
      }
    };

    for (const item of existingItems) {
      trackLiveItem(item);
      if (item.kind === 'word_sense') {
        if (item.wordId) existingWordIds.add(item.wordId);
        if (item.lemma) {
          const arr = existingWordByLemma.get(item.lemma);
          if (arr) arr.push(item);
          else existingWordByLemma.set(item.lemma, [item]);
        }
      } else if (item.kind === 'sentence') {
        existingSentenceByDedupe.set(item.dedupeKey, item);
        if (item.sentenceId) existingSentenceIds.add(item.sentenceId);
      } else if (item.kind === 'concept') {
        existingConceptByDedupe.set(item.dedupeKey, item);
      }
    }

    // Reserve IDs referenced by existing detached history strictly by targetType so cross-type IDs never mask each other
    const existingDetachedItemIds = new Set<string>();
    for (const evt of existingEvents) {
      if (evt.targetType === 'word') {
        if (evt.itemId !== null && evt.senseId !== null) {
          const canonicalWordSenseId = makeWordSenseItemId(evt.targetId, evt.senseId);
          if (!liveLocalItemIds.has(canonicalWordSenseId)) {
            existingDetachedItemIds.add(canonicalWordSenseId);
            existingDetachedItemIds.add(evt.itemId);
            if (!liveLocalWordIds.has(evt.targetId)) {
              existingWordIds.add(evt.targetId);
            }
          }
        } else {
          const isDetached =
            evt.itemId === null
              ? !liveLocalWordIds.has(evt.targetId)
              : !liveLocalItemIds.has(evt.itemId) || !liveLocalWordIds.has(evt.targetId);
          if (isDetached) {
            if (evt.itemId !== null) {
              existingDetachedItemIds.add(evt.itemId);
            }
            existingWordIds.add(evt.targetId);
          }
        }
      } else if (evt.targetType === 'sentence') {
        const canonicalSentenceId = makeSentenceItemId(evt.targetId);
        const isDetached =
          !liveLocalSentenceIds.has(evt.targetId) ||
          !liveLocalItemIds.has(canonicalSentenceId) ||
          (evt.itemId !== null && !liveLocalItemIds.has(evt.itemId));
        if (isDetached) {
          existingSentenceIds.add(evt.targetId);
          existingDetachedItemIds.add(canonicalSentenceId);
          if (evt.itemId !== null) {
            existingDetachedItemIds.add(evt.itemId);
          }
        }
      }
    }

    const {
      wordGroups,
      sentences: restoreSentences,
      concepts: restoreConcepts,
    } = buildRestoreInputs(bundle);

    const incomingItemIdToResolved = new Map<
      string,
      { itemId: string; targetId: string; senseId?: string }
    >();
    const incomingWordIdToResolvedWordId = new Map<string, string>();
    const incomingSentenceIdToResolved = new Map<string, string>();

    for (const group of wordGroups) {
      const existingSiblings = existingWordByLemma.get(group.normalizedLemma);
      if (existingSiblings && existingSiblings.length > 0) {
        let targetWordId = existingSiblings[0].wordId;
        if (!targetWordId) {
          targetWordId = makeImportId('word');
          while (existingWordIds.has(targetWordId)) {
            targetWordId = makeImportId('word');
          }
          existingWordIds.add(targetWordId);
        }
        incomingWordIdToResolvedWordId.set(group.incomingWordId, targetWordId);
        const existingByDedupe = new Map(existingSiblings.map((s) => [s.dedupeKey, s]));
        const usedSenseIds = new Set(existingSiblings.map((s) => s.senseId ?? ''));
        const mergedInflections = mergeNormalizedInflections(
          existingSiblings.flatMap((s) => s.inflections ?? []),
          group.inflections,
          group.normalizedLemma,
        );
        const existingWordCreatedAt = existingSiblings.reduce<number | undefined>((min, s) => {
          if (s.wordCreatedAt === undefined) return min;
          return min === undefined ? s.wordCreatedAt : Math.min(min, s.wordCreatedAt);
        }, undefined);
        const mergedWordCreatedAt =
          existingWordCreatedAt !== undefined && group.wordCreatedAt !== undefined
            ? Math.min(existingWordCreatedAt, group.wordCreatedAt)
            : existingWordCreatedAt ?? group.wordCreatedAt;
        const mergedWordUpdatedAt = Math.max(
          ...existingSiblings.map((s) => s.wordUpdatedAt ?? s.updatedAt),
          group.wordUpdatedAt,
        );

        for (let idx = 0; idx < existingSiblings.length; idx += 1) {
          const sib = existingSiblings[idx];
          const updatedSib: LearningItem = {
            ...sib,
            inflections: mergedInflections,
            ...(mergedWordCreatedAt !== undefined ? { wordCreatedAt: mergedWordCreatedAt } : {}),
            wordUpdatedAt: mergedWordUpdatedAt,
          };
          await itemStore.put(updatedSib);
          existingSiblings[idx] = updatedSib;
        }

        let nextSenseOrder =
          existingSiblings.reduce((max, s, idx) => Math.max(max, s.senseOrder ?? idx), -1) + 1;
        for (const s of group.senses) {
          const dedupeKey = makeWordSenseDedupeKey(
            group.normalizedLemma,
            s.rawSourceUrl,
            s.payload.originalSentence,
          );
          const matchedExisting = existingByDedupe.get(dedupeKey);
          if (matchedExisting) {
            incomingItemIdToResolved.set(s.incomingItemId, {
              itemId: matchedExisting.id,
              targetId: matchedExisting.wordId ?? targetWordId,
              senseId: matchedExisting.senseId ?? s.senseId,
            });
            continue;
          }
          const uniqueSenseId = allocateUniqueSenseId(
            s.senseId,
            targetWordId,
            usedSenseIds,
            existingDetachedItemIds,
          );

          const sourceId = resolveLearningSourceId(s.rawSourceUrl);
          const resolvedItemId = makeWordSenseItemId(targetWordId, uniqueSenseId);
          incomingItemIdToResolved.set(s.incomingItemId, {
            itemId: resolvedItemId,
            targetId: targetWordId,
            senseId: uniqueSenseId,
          });
          const item: LearningItem = {
            id: resolvedItemId,
            kind: 'word_sense',
            wordId: targetWordId,
            senseId: uniqueSenseId,
            senseOrder: nextSenseOrder++,
            lemma: group.normalizedLemma,
            displayWord: existingSiblings[0].displayWord || group.displayWord,
            inflections: mergedInflections,
            wordMuted: Boolean(existingSiblings[0].wordMuted),
            ...(mergedWordCreatedAt !== undefined ? { wordCreatedAt: mergedWordCreatedAt } : {}),
            wordUpdatedAt: mergedWordUpdatedAt,
            sourceId,
            rawSourceUrl: s.rawSourceUrl,
            sourceTitle: s.sourceTitle,
            dedupeKey,
            payload: cloneWordSensePayload(s.payload),
            fsrs: { ...s.fsrs },
            masteryLevel: s.masteryLevel,
            dueAt: s.dueAt,
            muted: s.muted,
            reviewCount: s.reviewCount,
            ...(s.lastReviewedAt !== undefined ? { lastReviewedAt: s.lastReviewedAt } : {}),
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          };
          await itemStore.put(item);
          trackLiveItem(item);
          existingSiblings.push(item);
          existingByDedupe.set(dedupeKey, item);
        }
        wordsMerged += 1;
      } else {
        let targetWordId = group.incomingWordId;
        while (existingWordIds.has(targetWordId)) {
          targetWordId = makeImportId('word');
        }
        existingWordIds.add(targetWordId);
        incomingWordIdToResolvedWordId.set(group.incomingWordId, targetWordId);
        const usedSenseIds = new Set<string>();
        const usedSenseOrders = new Set<number>();
        const inserted: LearningItem[] = [];

        let fallbackSenseOrder = 0;
        for (const s of group.senses) {
          const uniqueSenseId = allocateUniqueSenseId(
            s.senseId,
            targetWordId,
            usedSenseIds,
            existingDetachedItemIds,
          );
          let resolvedSenseOrder: number;
          if (s.senseOrder !== undefined && !usedSenseOrders.has(s.senseOrder)) {
            resolvedSenseOrder = s.senseOrder;
          } else {
            while (usedSenseOrders.has(fallbackSenseOrder)) {
              fallbackSenseOrder += 1;
            }
            resolvedSenseOrder = fallbackSenseOrder;
          }
          usedSenseOrders.add(resolvedSenseOrder);
          if (resolvedSenseOrder >= fallbackSenseOrder) {
            fallbackSenseOrder = resolvedSenseOrder + 1;
          }

          const sourceId = resolveLearningSourceId(s.rawSourceUrl);
          const resolvedItemId = makeWordSenseItemId(targetWordId, uniqueSenseId);
          incomingItemIdToResolved.set(s.incomingItemId, {
            itemId: resolvedItemId,
            targetId: targetWordId,
            senseId: uniqueSenseId,
          });
          const item: LearningItem = {
            id: resolvedItemId,
            kind: 'word_sense',
            wordId: targetWordId,
            senseId: uniqueSenseId,
            senseOrder: resolvedSenseOrder,
            lemma: group.normalizedLemma,
            displayWord: group.displayWord,
            inflections: group.inflections,
            wordMuted: group.wordMuted,
            ...(group.wordCreatedAt !== undefined ? { wordCreatedAt: group.wordCreatedAt } : {}),
            wordUpdatedAt: group.wordUpdatedAt,
            sourceId,
            rawSourceUrl: s.rawSourceUrl,
            sourceTitle: s.sourceTitle,
            dedupeKey: makeWordSenseDedupeKey(
              group.normalizedLemma,
              s.rawSourceUrl,
              s.payload.originalSentence,
            ),
            payload: cloneWordSensePayload(s.payload),
            fsrs: { ...s.fsrs },
            masteryLevel: s.masteryLevel,
            dueAt: s.dueAt,
            muted: s.muted,
            reviewCount: s.reviewCount,
            ...(s.lastReviewedAt !== undefined ? { lastReviewedAt: s.lastReviewedAt } : {}),
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          };
          await itemStore.put(item);
          trackLiveItem(item);
          inserted.push(item);
        }
        existingWordByLemma.set(group.normalizedLemma, inserted);
        wordsAdded += 1;
      }
    }

    for (const sentence of restoreSentences) {
      const dedupeKey = makeSentenceDedupeKey(sentence.rawSourceUrl, sentence.payload.sentence);
      const existingMatch = existingSentenceByDedupe.get(dedupeKey);

      if (existingMatch) {
        const resolvedSentenceId = existingMatch.sentenceId ?? sentence.incomingSentenceId;
        incomingSentenceIdToResolved.set(sentence.incomingSentenceId, resolvedSentenceId);
        incomingItemIdToResolved.set(sentence.incomingItemId, {
          itemId: existingMatch.id,
          targetId: resolvedSentenceId,
        });

        const { merged: mergedPuzzles, changed: puzzlesChanged } = mergeCachedPuzzlesForSentence(
          existingMatch.cachedPuzzles,
          sentence.cachedPuzzles,
          resolvedSentenceId,
        );
        const { merged: mergedImitations, changed: imitationsChanged } =
          mergeImitationsForSentence(existingMatch.imitations, sentence.imitations);

        if (puzzlesChanged || imitationsChanged) {
          const updatedExisting: LearningItem = {
            ...existingMatch,
            ...(mergedPuzzles !== undefined ? { cachedPuzzles: mergedPuzzles } : {}),
            ...(mergedImitations !== undefined ? { imitations: mergedImitations } : {}),
            updatedAt: Math.max(existingMatch.updatedAt, sentence.updatedAt),
          };
          await itemStore.put(updatedExisting);
          existingSentenceByDedupe.set(dedupeKey, updatedExisting);
        }
        continue;
      }

      let targetId = sentence.incomingSentenceId;
      while (existingSentenceIds.has(targetId)) {
        targetId = makeImportId('sent');
      }
      incomingSentenceIdToResolved.set(sentence.incomingSentenceId, targetId);
      const resolvedItemId = makeSentenceItemId(targetId);
      incomingItemIdToResolved.set(sentence.incomingItemId, {
        itemId: resolvedItemId,
        targetId,
      });

      const sourceId = resolveLearningSourceId(sentence.rawSourceUrl);
      const resolvedSentenceId =
        incomingSentenceIdToResolved.get(sentence.incomingSentenceId) ?? targetId;
      const cachedPuzzles = rebindCachedPuzzlesSentenceId(
        sentence.cachedPuzzles,
        resolvedSentenceId,
      );
      const imitations = sentence.imitations?.map((rec) => ({ ...rec }));
      const item: LearningItem = {
        id: resolvedItemId,
        kind: 'sentence',
        sentenceId: resolvedSentenceId,
        sourceId,
        rawSourceUrl: sentence.rawSourceUrl,
        sourceTitle: sentence.sourceTitle,
        dedupeKey,
        payload: cloneSentencePayload(sentence.payload, sentence.payload.sentence),
        fsrs: { ...sentence.fsrs },
        masteryLevel: sentence.masteryLevel,
        dueAt: sentence.dueAt,
        muted: sentence.muted,
        reviewCount: sentence.reviewCount,
        ...(sentence.lastReviewedAt !== undefined ? { lastReviewedAt: sentence.lastReviewedAt } : {}),
        ...(cachedPuzzles !== undefined ? { cachedPuzzles } : {}),
        ...(imitations !== undefined ? { imitations } : {}),
        createdAt: sentence.createdAt,
        updatedAt: sentence.updatedAt,
      };
      await itemStore.put(item);
      trackLiveItem(item);
      existingSentenceByDedupe.set(dedupeKey, item);
      existingSentenceIds.add(resolvedSentenceId);
      sentencesAdded += 1;
    }

    for (const concept of restoreConcepts) {
      const dedupeKey = makeConceptDedupeKey(
        concept.payload.normalizedName,
        concept.rawSourceUrl,
      );
      const existingMatch = existingConceptByDedupe.get(dedupeKey);
      if (existingMatch) {
        if (concept.updatedAt > existingMatch.updatedAt) {
          const prevPayload = existingMatch.payload as ConceptLearningPayload;
          const mergedFollowUp = mergeFollowUpMessagesForImport(
            prevPayload.followUpHistory,
            concept.payload.followUpHistory,
          );
          const updatedConcept: LearningItem = {
            ...existingMatch,
            sourceTitle: concept.sourceTitle || existingMatch.sourceTitle,
            payload: {
              ...cloneConceptPayload(concept.payload),
              followUpHistory: mergedFollowUp,
            },
            fsrs: { ...concept.fsrs },
            masteryLevel: concept.masteryLevel,
            dueAt: concept.dueAt,
            muted: concept.muted,
            reviewCount: Math.max(existingMatch.reviewCount, concept.reviewCount),
            ...(concept.lastReviewedAt !== undefined
              ? { lastReviewedAt: concept.lastReviewedAt }
              : existingMatch.lastReviewedAt !== undefined
                ? { lastReviewedAt: existingMatch.lastReviewedAt }
                : {}),
            createdAt: Math.min(existingMatch.createdAt, concept.createdAt),
            updatedAt: concept.updatedAt,
          };
          await itemStore.put(updatedConcept);
          existingConceptByDedupe.set(dedupeKey, updatedConcept);
        }
        continue;
      }

      let targetItemId =
        concept.incomingItemId.startsWith('concept:') &&
        concept.incomingItemId.length > 'concept:'.length
          ? concept.incomingItemId
          : makeConceptItemId(makeImportId('concept'));
      while (liveLocalItemIds.has(targetItemId)) {
        targetItemId = makeConceptItemId(makeImportId('concept'));
      }
      const sourceId = resolveLearningSourceId(concept.rawSourceUrl);
      const item: LearningItem = {
        id: targetItemId,
        kind: 'concept',
        sourceId,
        rawSourceUrl: concept.rawSourceUrl,
        sourceTitle: concept.sourceTitle,
        dedupeKey,
        payload: cloneConceptPayload(concept.payload),
        fsrs: { ...concept.fsrs },
        masteryLevel: concept.masteryLevel,
        dueAt: concept.dueAt,
        muted: concept.muted,
        reviewCount: concept.reviewCount,
        ...(concept.lastReviewedAt !== undefined ? { lastReviewedAt: concept.lastReviewedAt } : {}),
        createdAt: concept.createdAt,
        updatedAt: concept.updatedAt,
      };
      await itemStore.put(item);
      trackLiveItem(item);
      existingConceptByDedupe.set(dedupeKey, item);
      conceptsAdded += 1;
    }

    // Merge existing, item-derived, and v2 learningSources metadata deterministically,
    // recomputing exact itemCount from final stored learningItems inside this transaction.
    const finalItems = await itemStore.getAll();
    const finalCountsBySourceId = new Map<string, number>();
    const itemDerivedBySourceId = new Map<
      string,
      { title: string; createdAt: number; updatedAt: number }
    >();
    for (const item of finalItems) {
      const sid = item.sourceId || UNKNOWN_LEARNING_SOURCE_ID;
      finalCountsBySourceId.set(sid, (finalCountsBySourceId.get(sid) ?? 0) + 1);
      const prev = itemDerivedBySourceId.get(sid);
      if (prev) {
        if (!prev.title && item.sourceTitle) prev.title = item.sourceTitle;
        prev.createdAt = Math.min(prev.createdAt, item.createdAt);
        prev.updatedAt = Math.max(prev.updatedAt, item.updatedAt);
      } else {
        itemDerivedBySourceId.set(sid, {
          title: item.sourceTitle,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        });
      }
    }

    const existingSources = await sourceStore.getAll();
    const existingSourceMap = new Map(existingSources.map((src) => [src.id, src]));
    const incomingSourceMap = new Map<string, LearningSource>();
    if (bundle.version === 2 || bundle.version === 3) {
      for (const src of bundle.learningSources) {
        if (src.id !== UNKNOWN_LEARNING_SOURCE_ID && !src.normalizedUrl) {
          continue;
        }
        incomingSourceMap.set(src.id, src);
      }
    }

    const allSourceIds = new Set<string>([
      ...existingSourceMap.keys(),
      ...itemDerivedBySourceId.keys(),
      ...incomingSourceMap.keys(),
    ]);

    for (const sourceId of allSourceIds) {
      const existing = existingSourceMap.get(sourceId);
      const incoming = incomingSourceMap.get(sourceId);
      const itemInfo = itemDerivedBySourceId.get(sourceId);
      const exactItemCount = finalCountsBySourceId.get(sourceId) ?? 0;

      const existingTitle = existing?.title.trim() ? existing.title : '';
      const incomingTitle = incoming?.title.trim() ? incoming.title : '';
      const itemTitle = itemInfo?.title.trim() ? itemInfo.title : '';

      let mergedTitle: string;
      if (existingTitle && incomingTitle && existing && incoming) {
        mergedTitle = incoming.updatedAt > existing.updatedAt ? incomingTitle : existingTitle;
      } else {
        mergedTitle =
          existingTitle ||
          incomingTitle ||
          itemTitle ||
          (sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '未记录来源' : sourceId);
      }

      const createdCandidates: number[] = [];
      if (existing) createdCandidates.push(existing.createdAt);
      if (incoming) createdCandidates.push(incoming.createdAt);
      if (itemInfo) createdCandidates.push(itemInfo.createdAt);

      const updatedCandidates: number[] = [];
      if (existing) updatedCandidates.push(existing.updatedAt);
      if (incoming) updatedCandidates.push(incoming.updatedAt);
      if (itemInfo) updatedCandidates.push(itemInfo.updatedAt);

      const mergedSource: LearningSource = {
        id: sourceId,
        normalizedUrl:
          sourceId === UNKNOWN_LEARNING_SOURCE_ID
            ? ''
            : existing?.normalizedUrl || incoming?.normalizedUrl || sourceId,
        title: mergedTitle,
        itemCount: exactItemCount,
        createdAt: Math.min(...createdCandidates),
        updatedAt: Math.max(...updatedCandidates),
      };
      await sourceStore.put(mergedSource);
    }

    // Restore non-conflicting v2/v3 learningEvents atomically, remapping linked item references
    // and isolating detached historical events whose stale IDs collide with live local items
    if ((bundle.version === 2 || bundle.version === 3) && bundle.learningEvents.length > 0) {
      const detachedTargetBySource = new Map<string, string>();
      const usedDetachedTargets = new Set<string>();
      for (const evt of bundle.learningEvents) {
        const existingEvt = await eventStore.get(evt.id);
        if (!existingEvt) {
          const lookupItemId =
            evt.itemId !== null &&
            evt.targetType === 'word' &&
            evt.senseId !== null &&
            evt.itemId === `word_sense:${evt.targetId}:${evt.senseId}`
              ? makeWordSenseItemId(evt.targetId, evt.senseId)
              : evt.itemId;
          const resolved =
            lookupItemId !== null ? incomingItemIdToResolved.get(lookupItemId) : undefined;
          const resolvedWordTargetId =
            evt.targetType === 'word' && evt.itemId === null && evt.senseId === null
              ? incomingWordIdToResolvedWordId.get(evt.targetId)
              : undefined;
          const resolvedSentenceTargetId =
            evt.targetType === 'sentence' && evt.itemId === null && evt.senseId === null
              ? incomingSentenceIdToResolved.get(evt.targetId)
              : undefined;
          let toPut: LearningEvent;
          if (resolved) {
            toPut = {
              ...evt,
              itemId: resolved.itemId,
              targetId: resolved.targetId,
              senseId: evt.targetType === 'word' ? (resolved.senseId ?? evt.senseId) : null,
            };
          } else if (resolvedWordTargetId !== undefined) {
            toPut = {
              ...evt,
              itemId: null,
              targetId: resolvedWordTargetId,
              senseId: null,
            };
          } else if (resolvedSentenceTargetId !== undefined) {
            toPut = {
              ...evt,
              itemId: null,
              targetId: resolvedSentenceTargetId,
              senseId: null,
            };
          } else {
            const typedLiveTargetIds =
              evt.targetType === 'sentence' ? liveLocalSentenceIds : liveLocalWordIds;
            const collidesWithLiveLocal =
              (lookupItemId !== null && liveLocalItemIds.has(lookupItemId)) ||
              typedLiveTargetIds.has(evt.targetId);
            if (collidesWithLiveLocal) {
              const detachedTargetId = resolveCollisionFreeDetachedTargetId(
                evt,
                typedLiveTargetIds,
                liveLocalItemIds,
                detachedTargetBySource,
                usedDetachedTargets,
              );
              const detachedSenseId =
                evt.targetType === 'word'
                  ? lookupItemId !== null
                    ? (evt.senseId ?? 'detached')
                    : evt.senseId
                  : null;
              const detachedItemId =
                lookupItemId === null
                  ? null
                  : evt.targetType === 'sentence'
                    ? makeSentenceItemId(detachedTargetId)
                    : makeWordSenseItemId(detachedTargetId, detachedSenseId ?? 'detached');
              toPut = {
                ...evt,
                itemId: detachedItemId,
                targetId: detachedTargetId,
                senseId: detachedSenseId,
              };
            } else {
              toPut =
                lookupItemId !== evt.itemId ? { ...evt, itemId: lookupItemId } : { ...evt };
            }
          }
          await eventStore.put(toPut);
        }
      }
    }

    // Restore/merge v3 userGlossary atomically (honoring confirmed user entries & newer updatedAt)
    if (bundle.version === 3 && bundle.userGlossary.length > 0) {
      const existingGlossary = await glossaryStore.getAll();
      const existingById = new Map<string, UserGlossaryEntry>();
      const existingBySemKey = new Map<string, UserGlossaryEntry>();
      for (const entry of existingGlossary) {
        existingById.set(entry.id, entry);
        existingBySemKey.set(
          `${entry.scope}\u0000${entry.scopeKey}\u0000${entry.normalizedSourceTerm}`,
          entry,
        );
      }

      let glossaryChanged = false;
      for (const incoming of bundle.userGlossary) {
        const scopeKey = normalizeGlossaryScopeKeyForImport(incoming.scope, incoming.scopeKey);
        if (scopeKey === null) {
          continue;
        }
        const sourceTerm = incoming.sourceTerm.trim().replace(/\s+/g, ' ');
        const normalizedSourceTerm = normalizeGlossaryTerm(
          incoming.normalizedSourceTerm || sourceTerm,
        );
        if (!sourceTerm || !normalizedSourceTerm) {
          continue;
        }
        const semKey = `${incoming.scope}\u0000${scopeKey}\u0000${normalizedSourceTerm}`;
        const normalizedIncoming: UserGlossaryEntry = {
          id: incoming.id,
          sourceTerm,
          normalizedSourceTerm,
          targetTranslation: incoming.targetTranslation.trim(),
          alternatives: incoming.alternatives.map((a) => a.trim()).filter(Boolean),
          domain: incoming.domain,
          scope: incoming.scope,
          scopeKey,
          source: incoming.source,
          confirmed: incoming.confirmed,
          ...(incoming.notes !== undefined && incoming.notes.trim()
            ? { notes: incoming.notes.trim() }
            : {}),
          createdAt: incoming.createdAt,
          updatedAt: incoming.updatedAt,
        };

        const existing = existingBySemKey.get(semKey);
        if (!existing) {
          let targetId = normalizedIncoming.id;
          while (existingById.has(targetId)) {
            targetId = makeImportId('gloss');
          }
          const toPut: UserGlossaryEntry = {
            ...normalizedIncoming,
            id: targetId,
          };
          await glossaryStore.put(toPut);
          existingById.set(toPut.id, toPut);
          existingBySemKey.set(semKey, toPut);
          glossaryMerged += 1;
          glossaryChanged = true;
          continue;
        }

        if (glossaryEntriesEqual(existing, { ...normalizedIncoming, id: existing.id })) {
          continue;
        }
        // Honor confirmed local user entry over unconfirmed incoming entry
        if (existing.confirmed && !normalizedIncoming.confirmed) {
          continue;
        }
        const shouldReplace =
          (!existing.confirmed && normalizedIncoming.confirmed) ||
          normalizedIncoming.updatedAt > existing.updatedAt;
        if (!shouldReplace) {
          continue;
        }

        const mergedEntry: UserGlossaryEntry = {
          ...normalizedIncoming,
          id: existing.id,
          createdAt: Math.min(existing.createdAt, normalizedIncoming.createdAt),
        };
        await glossaryStore.put(mergedEntry);
        existingById.set(mergedEntry.id, mergedEntry);
        existingBySemKey.set(semKey, mergedEntry);
        glossaryMerged += 1;
        glossaryChanged = true;
      }

      if (glossaryChanged) {
        const existingMeta = await metaStore.get(CACHE_META_KEY);
        const prevRev =
          typeof existingMeta?.glossaryRevision === 'number' &&
          Number.isFinite(existingMeta.glossaryRevision)
            ? existingMeta.glossaryRevision
            : 0;
        await metaStore.put({
          ...(existingMeta ?? defaultCacheMetaForImport()),
          glossaryRevision: prevRev + 1,
        });
      }
    }

    // Restore/merge v3 translationRevisions atomically by id / canonical occurrence key, keeping newer updatedAt
    if (bundle.version === 3 && bundle.translationRevisions.length > 0) {
      const existingRevisions = await revisionStore.getAll();
      const existingById = new Map<string, TranslationRevisionRecord>();
      const existingByCanonical = new Map<string, TranslationRevisionRecord>();
      for (const rev of existingRevisions) {
        existingById.set(rev.id, rev);
        const normUrl = normalizePageUrl(rev.pageUrl);
        if (normUrl) {
          existingByCanonical.set(buildRevisionId(normUrl, rev.style, rev.occurrenceKey), rev);
        }
      }

      for (const incoming of bundle.translationRevisions) {
        const safeUrl = sanitizeHttpUrl(incoming.pageUrl);
        const normalizedPageUrl = safeUrl ? normalizePageUrl(safeUrl) : '';
        if (!normalizedPageUrl) {
          continue;
        }
        const canonicalId = buildRevisionId(
          normalizedPageUrl,
          incoming.style,
          incoming.occurrenceKey,
        );
        const existing = existingById.get(incoming.id) ?? existingByCanonical.get(canonicalId);

        if (!existing) {
          let targetId = incoming.id;
          if (existingById.has(targetId)) {
            targetId = canonicalId;
          }
          const toPut: TranslationRevisionRecord = {
            ...incoming,
            id: targetId,
            pageUrl: normalizedPageUrl,
          };
          await revisionStore.put(toPut);
          existingById.set(toPut.id, toPut);
          existingByCanonical.set(canonicalId, toPut);
          revisionsMerged += 1;
          continue;
        }

        if (incoming.updatedAt > existing.updatedAt) {
          const updatedRev: TranslationRevisionRecord = {
            ...incoming,
            id: existing.id,
            pageUrl: normalizedPageUrl,
            createdAt: Math.min(existing.createdAt, incoming.createdAt),
          };
          await revisionStore.put(updatedRev);
          existingById.set(updatedRev.id, updatedRev);
          existingByCanonical.set(canonicalId, updatedRev);
          revisionsMerged += 1;
        }
      }
    }

    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }

  if (bundle.version === 3) {
    return {
      wordsAdded,
      wordsMerged,
      sentencesAdded,
      sanitizedUrlsCount,
      conceptsAdded,
      glossaryMerged,
      revisionsMerged,
      detectedVersion: 3,
    };
  }

  return {
    wordsAdded,
    wordsMerged,
    sentencesAdded,
    sanitizedUrlsCount,
  };
}

export async function importBundleFromJson(rawJson: string): Promise<ImportNotebookResult> {
  const res = validateExportBundleJson(rawJson);
  if (!res.ok) {
    throw new Error(res.error);
  }
  return importValidatedBundleAtomic(res.value.bundle, res.value.sanitizedUrlsCount);
}

export const importNotebookBundle = importBundleFromJson;

export async function importBundle(
  bundle: AnyExportBundle,
): Promise<{ wordsImported: number; sentencesImported: number }> {
  const res = validateExportBundleObject(bundle);
  if (!res.ok) {
    throw new Error(res.error);
  }
  const result = await importValidatedBundleAtomic(
    res.value.bundle,
    res.value.sanitizedUrlsCount,
  );
  return {
    wordsImported: result.wordsAdded + result.wordsMerged,
    sentencesImported: result.sentencesAdded,
  };
}
