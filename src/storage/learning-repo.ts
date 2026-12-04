import { AppError } from '../shared/errors';
import {
  createInitialFsrsCard,
  deriveGentleRating,
  deriveMasteryLevelFromFsrs,
  initializeFsrsFromLegacy,
  scheduleFsrsReview,
} from '../shared/srs/fsrs';
import type {
  GlossaryDomain,
  TranslationRevisionRecord,
  UserGlossaryEntry,
} from '../shared/types/context';
import {
  makeConceptDedupeKey,
  makeConceptItemId,
  makeEventId,
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type ConceptLearningPayload,
  type ExportBundleV2,
  type ExportBundleV3,
  type FsrsCardState,
  type ImitationRecord,
  type LearningEvent,
  type LearningItem,
  type LearningItemKind,
  type LearningSource,
  type LegacyLearningItemKind,
  type LegacyLearningItemPayload,
  type SentenceLearningPayload,
  type UpsertConceptCardInput,
  type WordSenseLearningPayload,
} from '../shared/types/learning';
import type { UpsertSentenceInput, UpsertWordSenseInput } from '../shared/types/messages';
import type { FollowUpMessage, ReviewLog, SentenceEntry, WordEntry, WordSense } from '../shared/types/models';
import type { SentencePuzzle } from '../shared/types/puzzle';
import { MASTERY_MAX } from '../shared/utils/mastery';
import { normalizeLemma } from '../shared/utils/text';
import { normalizePageUrl } from '../shared/utils/url';
import { getDb } from './db';

const IDEMPOTENT_LOG_PREFIX = 'op:';
const MAX_STORED_IMITATIONS_PER_SENTENCE = 20;

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function compareStringsLex(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function cleanStringList(items?: readonly string[]): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function updateFsrsForManualMasteryEdit(
  existingFsrs: FsrsCardState | undefined,
  params: {
    masteryLevel: number;
    reviewCount: number;
    lastReviewedAt?: number;
    nextEligibleAt: number | null;
    createdAt: number;
    now: number;
  },
): FsrsCardState {
  const base = initializeFsrsFromLegacy(params);
  if (!existingFsrs) {
    return base;
  }
  const preservedDifficulty =
    typeof existingFsrs.difficulty === 'number' &&
    Number.isFinite(existingFsrs.difficulty) &&
    existingFsrs.difficulty >= 1 &&
    existingFsrs.difficulty <= 10
      ? existingFsrs.difficulty
      : base.difficulty;
  const preservedLapses =
    typeof existingFsrs.lapses === 'number' &&
    Number.isFinite(existingFsrs.lapses) &&
    existingFsrs.lapses >= 0
      ? Math.floor(existingFsrs.lapses)
      : base.lapses;
  return {
    ...base,
    difficulty: preservedDifficulty,
    lapses: preservedLapses,
  };
}

interface LearningItemIndexedStoreLike {
  indexNames: DOMStringList;
  getAll(): Promise<LearningItem[]>;
  index(name: 'by-wordId' | 'by-dedupeKey' | 'by-kind'): {
    getAll(query: string): Promise<LearningItem[]>;
  };
}

async function getWordItemsByWordIdInStore(
  itemStore: LearningItemIndexedStoreLike,
  wordId: string,
): Promise<LearningItem[]> {
  if (itemStore.indexNames.contains('by-wordId')) {
    const indexed = await itemStore.index('by-wordId').getAll(wordId);
    return indexed.filter((item) => item.kind === 'word_sense' && item.wordId === wordId);
  }
  const allWordItems = await itemStore.index('by-kind').getAll('word_sense');
  return allWordItems.filter((item) => item.wordId === wordId);
}

async function getItemsByDedupeKeyInStore(
  itemStore: LearningItemIndexedStoreLike,
  dedupeKey: string,
): Promise<LearningItem[]> {
  if (itemStore.indexNames.contains('by-dedupeKey')) {
    return itemStore.index('by-dedupeKey').getAll(dedupeKey);
  }
  const all = await itemStore.getAll();
  return all.filter((item) => item.dedupeKey === dedupeKey);
}

function getLegacyUnescapedWordSenseItemId(wordId: string, senseId: string): string | null {
  const canonical = makeWordSenseItemId(wordId, senseId);
  const legacy = `word_sense:${wordId}:${senseId}`;
  return legacy !== canonical ? legacy : null;
}

async function getWordSenseItemWithCompat(
  itemStore: {
    get(key: string): Promise<LearningItem | undefined>;
  },
  wordId: string,
  senseId: string,
): Promise<{ item: LearningItem; storageKey: string } | undefined> {
  const canonicalKey = makeWordSenseItemId(wordId, senseId);
  const canonicalItem = await itemStore.get(canonicalKey);
  if (
    canonicalItem?.kind === 'word_sense' &&
    canonicalItem.wordId === wordId &&
    canonicalItem.senseId === senseId
  ) {
    return { item: canonicalItem, storageKey: canonicalKey };
  }

  const legacyKey = getLegacyUnescapedWordSenseItemId(wordId, senseId);
  if (!legacyKey) {
    return undefined;
  }
  const legacyItem = await itemStore.get(legacyKey);
  if (
    legacyItem?.kind === 'word_sense' &&
    legacyItem.wordId === wordId &&
    legacyItem.senseId === senseId
  ) {
    return { item: legacyItem, storageKey: legacyKey };
  }
  return undefined;
}

export function resolveLearningSourceId(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return UNKNOWN_LEARNING_SOURCE_ID;
  const normalized = normalizePageUrl(trimmed);
  return normalized || UNKNOWN_LEARNING_SOURCE_ID;
}

function mergeInflections(
  existing: string[],
  incoming: string[],
  lemma: string,
  wordForm?: string,
): string[] {
  const set = new Set<string>();
  for (const item of [...existing, ...incoming, lemma, ...(wordForm ? [wordForm] : [])]) {
    const norm = normalizeLemma(item);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

function mergeFollowUpHistory(
  existing: FollowUpMessage[],
  incoming?: FollowUpMessage[],
): FollowUpMessage[] {
  if (!incoming || incoming.length === 0) return existing;
  const seen = new Set(existing.map((m) => `${m.role}\u0000${m.createdAt}\u0000${m.content}`));
  const merged = [...existing];
  for (const msg of incoming) {
    const key = `${msg.role}\u0000${msg.createdAt}\u0000${msg.content}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(msg);
    }
  }
  return merged;
}

export function projectWordSense(item: LearningItem): WordSense {
  const p = item.payload as WordSenseLearningPayload;
  return {
    senseId: item.senseId ?? item.id,
    wordForm: p.wordForm,
    ...(p.phonetic !== undefined ? { phonetic: p.phonetic } : {}),
    ...(p.partOfSpeech !== undefined ? { partOfSpeech: p.partOfSpeech } : {}),
    contextMeaning: p.contextMeaning,
    nuanceNote: p.nuanceNote,
    otherSenses: [...p.otherSenses],
    distractors: p.distractors.map((d) => ({ ...d })),
    originalSentence: p.originalSentence,
    surroundingParagraph: p.surroundingParagraph,
    sourceUrl: item.rawSourceUrl,
    sourceTitle: item.sourceTitle,
    followUpHistory: p.followUpHistory.map((m) => ({ ...m })),
    ...(p.userNote !== undefined ? { userNote: p.userNote } : {}),
    masteryLevel: item.masteryLevel,
    encounterCount: item.reviewCount,
    ...(item.lastReviewedAt !== undefined ? { lastEncounteredAt: item.lastReviewedAt } : {}),
    nextEligibleAt: item.dueAt,
    fsrs: { ...item.fsrs },
    muted: item.muted,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function projectWordEntries(items: LearningItem[]): WordEntry[] {
  const groups = new Map<string, LearningItem[]>();
  for (const item of items) {
    if (item.kind !== 'word_sense') continue;
    const key = item.wordId || item.lemma || item.id;
    const arr = groups.get(key);
    if (arr) {
      arr.push(item);
    } else {
      groups.set(key, [item]);
    }
  }

  const words: WordEntry[] = [];
  for (const [groupKey, groupItems] of groups.entries()) {
    groupItems.sort((a, b) => {
      const aOrder = a.senseOrder ?? Number.MAX_SAFE_INTEGER;
      const bOrder = b.senseOrder ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return a.createdAt - b.createdAt;
    });
    const first = groupItems[0];
    const lemma = first.lemma ?? '';
    let senseMinCreatedAt = first.createdAt;
    let senseMaxUpdatedAt = first.updatedAt;
    let explicitWordCreatedAt: number | undefined;
    let explicitWordUpdatedAt: number | undefined;
    let displayWord = first.displayWord || lemma;
    let wordMuted = false;
    const inflections = new Set<string>();

    for (const it of groupItems) {
      senseMinCreatedAt = Math.min(senseMinCreatedAt, it.createdAt);
      senseMaxUpdatedAt = Math.max(senseMaxUpdatedAt, it.updatedAt);
      if (it.wordCreatedAt !== undefined) {
        explicitWordCreatedAt =
          explicitWordCreatedAt === undefined
            ? it.wordCreatedAt
            : Math.min(explicitWordCreatedAt, it.wordCreatedAt);
      }
      if (it.wordUpdatedAt !== undefined) {
        explicitWordUpdatedAt =
          explicitWordUpdatedAt === undefined
            ? it.wordUpdatedAt
            : Math.max(explicitWordUpdatedAt, it.wordUpdatedAt);
      }
      if (it.displayWord) displayWord = it.displayWord;
      if (it.wordMuted) wordMuted = true;
      for (const inf of it.inflections ?? []) {
        inflections.add(inf);
      }
      if (it.lemma) inflections.add(it.lemma);
    }

    const createdAt = explicitWordCreatedAt ?? senseMinCreatedAt;
    const updatedAt = explicitWordUpdatedAt ?? senseMaxUpdatedAt;

    words.push({
      id: first.wordId ?? groupKey,
      lemma,
      displayWord,
      inflections: Array.from(inflections),
      senses: groupItems.map(projectWordSense),
      muted: wordMuted,
      createdAt,
      updatedAt,
    });
  }

  return words.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function projectSentenceEntry(item: LearningItem): SentenceEntry {
  const p = item.payload as SentenceLearningPayload;
  return {
    id: item.sentenceId ?? item.id,
    sentence: p.sentence,
    translation: p.translation,
    surroundingParagraph: p.surroundingParagraph,
    sourceUrl: item.rawSourceUrl,
    sourceTitle: item.sourceTitle,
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
    masteryLevel: item.masteryLevel,
    reviewCount: item.reviewCount,
    ...(item.lastReviewedAt !== undefined ? { lastReviewedAt: item.lastReviewedAt } : {}),
    nextEligibleAt: item.dueAt,
    fsrs: { ...item.fsrs },
    ...(item.cachedPuzzles !== undefined ? { cachedPuzzles: item.cachedPuzzles } : {}),
    ...(item.imitations !== undefined ? { imitations: item.imitations } : {}),
    muted: item.muted,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function projectReviewLog(event: LearningEvent): ReviewLog {
  return {
    id: event.id.startsWith('event:') ? event.id.slice('event:'.length) : event.id,
    targetType: event.targetType,
    targetId: event.targetId,
    ...(event.senseId !== null ? { senseId: event.senseId } : {}),
    puzzleType: event.puzzleType,
    hintsUsed: event.hintsUsed,
    solved: event.solved,
    ...(event.reflection !== undefined ? { reflection: event.reflection } : {}),
    reviewedAt: event.reviewedAt,
  };
}

async function upsertSourceInStore(
  sourceStore: {
    get(key: string): Promise<LearningSource | undefined>;
    put(value: LearningSource): Promise<string>;
    delete?: (key: string) => Promise<void>;
  },
  rawUrl: string,
  title: string,
  deltaCount: number,
  now: number,
  deleteIfZero = false,
): Promise<string> {
  const sourceId = resolveLearningSourceId(rawUrl);
  const existing = await sourceStore.get(sourceId);
  if (existing) {
    const nextCount = Math.max(0, existing.itemCount + deltaCount);
    if (deleteIfZero && nextCount === 0 && typeof sourceStore.delete === 'function') {
      await sourceStore.delete(sourceId);
      return sourceId;
    }
    const next: LearningSource = {
      ...existing,
      title: title || existing.title,
      itemCount: nextCount,
      updatedAt: Math.max(existing.updatedAt, now),
    };
    await sourceStore.put(next);
    return sourceId;
  }
  if (deleteIfZero && deltaCount <= 0) {
    return sourceId;
  }
  const created: LearningSource = {
    id: sourceId,
    normalizedUrl: sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '' : sourceId,
    title: title || (sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '未记录来源' : sourceId),
    itemCount: Math.max(0, deltaCount),
    createdAt: now,
    updatedAt: now,
  };
  await sourceStore.put(created);
  return sourceId;
}

export async function listItemsByWordId(wordId: string): Promise<LearningItem[]> {
  const trimmed = wordId.trim();
  if (!trimmed) return [];
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readonly');
  const items = await getWordItemsByWordIdInStore(tx.objectStore('learningItems'), trimmed);
  await tx.done;
  return items.sort((a, b) => {
    const aOrder = a.senseOrder ?? Number.MAX_SAFE_INTEGER;
    const bOrder = b.senseOrder ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.createdAt - b.createdAt;
  });
}

export async function listLearningItems(filter?: {
  kind?: LearningItemKind;
  sourceId?: string;
}): Promise<LearningItem[]> {
  const db = await getDb();
  let items: LearningItem[];
  if (filter?.kind) {
    items = await db.getAllFromIndex('learningItems', 'by-kind', filter.kind);
  } else if (filter?.sourceId) {
    items = await db.getAllFromIndex('learningItems', 'by-sourceId', filter.sourceId);
  } else {
    items = await db.getAll('learningItems');
  }
  if (filter?.kind && filter?.sourceId) {
    items = items.filter((item) => item.sourceId === filter.sourceId);
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getDueLearningItems(
  now: number = Date.now(),
  kind?: LearningItemKind,
): Promise<LearningItem[]> {
  const items = await listLearningItems(kind ? { kind } : undefined);
  return items
    .filter((item) => {
      if (item.muted || item.wordMuted) return false;
      if (item.masteryLevel >= MASTERY_MAX) return false;
      return item.dueAt == null || item.dueAt <= now;
    })
    .sort((a, b) => {
      const aDue = a.dueAt ?? 0;
      const bDue = b.dueAt ?? 0;
      if (aDue !== bDue) return aDue - bDue;
      if (a.masteryLevel !== b.masteryLevel) return a.masteryLevel - b.masteryLevel;
      return a.createdAt - b.createdAt;
    });
}

export async function listLearningSources(): Promise<LearningSource[]> {
  const db = await getDb();
  const all = await db.getAll('learningSources');
  return all.filter((s) => s.itemCount > 0).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function listLearningEvents(limit: number = 200): Promise<LearningEvent[]> {
  const db = await getDb();
  const all = await db.getAll('learningEvents');
  return all.sort((a, b) => b.reviewedAt - a.reviewedAt).slice(0, limit);
}

export async function addLearningEvent(log: Omit<ReviewLog, 'id'>): Promise<ReviewLog> {
  const db = await getDb();
  const id = makeId('log');
  const senseId = log.senseId ?? null;
  const itemId =
    log.targetType === 'sentence'
      ? makeSentenceItemId(log.targetId)
      : senseId !== null
        ? makeWordSenseItemId(log.targetId, senseId)
        : null;
  const evt: LearningEvent = {
    id,
    itemId,
    targetType: log.targetType,
    targetId: log.targetId,
    senseId,
    puzzleType: log.puzzleType,
    hintsUsed: log.hintsUsed,
    solved: log.solved,
    rating: deriveGentleRating(log.solved, log.hintsUsed),
    ...(log.reflection !== undefined ? { reflection: log.reflection } : {}),
    reviewedAt: log.reviewedAt,
  };
  await db.put('learningEvents', evt);
  return projectReviewLog(evt);
}

export async function getWordEntryByLemma(rawLemma: string): Promise<WordEntry | undefined> {
  const lemma = normalizeLemma(rawLemma);
  if (!lemma) return undefined;
  const db = await getDb();
  const direct = await db.getAllFromIndex('learningItems', 'by-lemma', lemma);
  if (direct.length > 0) {
    return projectWordEntries(direct)[0];
  }
  const allWordItems = await db.getAllFromIndex('learningItems', 'by-kind', 'word_sense');
  const matched = allWordItems.find((item) =>
    (item.inflections ?? []).some((f) => normalizeLemma(f) === lemma),
  );
  if (!matched) return undefined;
  const group = allWordItems.filter((item) => item.wordId === matched.wordId);
  return projectWordEntries(group)[0];
}

export async function listWordEntries(): Promise<WordEntry[]> {
  const items = await listLearningItems({ kind: 'word_sense' });
  return projectWordEntries(items);
}

export async function listSentenceEntries(): Promise<SentenceEntry[]> {
  const items = await listLearningItems({ kind: 'sentence' });
  return items.map(projectSentenceEntry).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSentenceEntryById(id: string): Promise<SentenceEntry | undefined> {
  const db = await getDb();
  const item = await db.get('learningItems', makeSentenceItemId(id));
  return item ? projectSentenceEntry(item) : undefined;
}

export async function upsertWordSenseItem(
  input: UpsertWordSenseInput,
  now: number = Date.now(),
): Promise<{ word: WordEntry; sense: WordSense; deduplicated: boolean }> {
  const db = await getDb();
  const lemma = normalizeLemma(input.lemma || input.displayWord || input.wordForm);
  const trimmedOriginal = input.originalSentence.trim();
  const dedupeKey = makeWordSenseDedupeKey(lemma, input.sourceUrl, trimmedOriginal);

  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const siblings = await itemStore.index('by-lemma').getAll(lemma);

  if (siblings.length > 0) {
    const wordId = siblings[0].wordId ?? makeId('word');
    const existingWordCreatedAt = siblings.reduce(
      (min, s) => Math.min(min, s.wordCreatedAt ?? s.createdAt),
      siblings[0].wordCreatedAt ?? siblings[0].createdAt,
    );
    const prevWordUpdatedAt = siblings.reduce(
      (max, s) => Math.max(max, s.wordUpdatedAt ?? s.updatedAt),
      siblings[0].wordUpdatedAt ?? siblings[0].updatedAt,
    );
    const nextWordUpdatedAt = Math.max(prevWordUpdatedAt, now);
    const mergedInflections = mergeInflections(
      siblings.flatMap((s) => s.inflections ?? []),
      input.inflections,
      lemma,
      input.wordForm,
    );
    const matched = siblings.find((s) => s.dedupeKey === dedupeKey);

    if (matched) {
      const prevPayload = matched.payload as WordSenseLearningPayload;
      const updatedItem: LearningItem = {
        ...matched,
        inflections: mergedInflections,
        wordCreatedAt: matched.wordCreatedAt ?? existingWordCreatedAt,
        wordUpdatedAt: nextWordUpdatedAt,
        sourceTitle: input.sourceTitle || matched.sourceTitle,
        payload: {
          ...prevPayload,
          wordForm: input.wordForm || prevPayload.wordForm,
          phonetic: input.phonetic ?? prevPayload.phonetic,
          partOfSpeech: input.partOfSpeech ?? prevPayload.partOfSpeech,
          contextMeaning: input.contextMeaning || prevPayload.contextMeaning,
          nuanceNote: input.nuanceNote || prevPayload.nuanceNote,
          otherSenses: input.otherSenses.length > 0 ? input.otherSenses : prevPayload.otherSenses,
          distractors: input.distractors.length > 0 ? input.distractors : prevPayload.distractors,
          surroundingParagraph: input.surroundingParagraph || prevPayload.surroundingParagraph,
          followUpHistory: mergeFollowUpHistory(prevPayload.followUpHistory, input.followUpHistory),
        },
        updatedAt: now,
      };
      await itemStore.put(updatedItem);
      const updatedSiblings: LearningItem[] = [];
      for (const sib of siblings) {
        if (sib.id === matched.id) {
          updatedSiblings.push(updatedItem);
          continue;
        }
        const nextSib: LearningItem = {
          ...sib,
          inflections: mergedInflections,
          wordCreatedAt: sib.wordCreatedAt ?? existingWordCreatedAt,
          wordUpdatedAt: nextWordUpdatedAt,
        };
        await itemStore.put(nextSib);
        updatedSiblings.push(nextSib);
      }
      await upsertSourceInStore(sourceStore, input.sourceUrl, input.sourceTitle, 0, now);
      await tx.done;

      return {
        word: projectWordEntries(updatedSiblings)[0],
        sense: projectWordSense(updatedItem),
        deduplicated: true,
      };
    }

    const senseId = makeId('sense');
    const nextSenseOrder =
      siblings.reduce((max, s, idx) => Math.max(max, s.senseOrder ?? idx), -1) + 1;
    const sourceId = await upsertSourceInStore(sourceStore, input.sourceUrl, input.sourceTitle, 1, now);
    const fsrs = createInitialFsrsCard(now);
    const newItem: LearningItem = {
      id: makeWordSenseItemId(wordId, senseId),
      kind: 'word_sense',
      wordId,
      senseId,
      senseOrder: nextSenseOrder,
      lemma,
      displayWord: siblings[0].displayWord || input.displayWord || lemma,
      inflections: mergedInflections,
      wordMuted: false,
      wordCreatedAt: existingWordCreatedAt,
      wordUpdatedAt: nextWordUpdatedAt,
      sourceId,
      rawSourceUrl: input.sourceUrl,
      sourceTitle: input.sourceTitle,
      dedupeKey,
      payload: {
        kind: 'word_sense',
        wordForm: input.wordForm || input.displayWord,
        ...(input.phonetic !== undefined ? { phonetic: input.phonetic } : {}),
        ...(input.partOfSpeech !== undefined ? { partOfSpeech: input.partOfSpeech } : {}),
        contextMeaning: input.contextMeaning,
        nuanceNote: input.nuanceNote,
        otherSenses: [...input.otherSenses],
        distractors: input.distractors.map((d) => ({ ...d })),
        originalSentence: trimmedOriginal,
        surroundingParagraph: input.surroundingParagraph,
        followUpHistory: input.followUpHistory ? [...input.followUpHistory] : [],
      },
      fsrs,
      masteryLevel: 0,
      dueAt: now,
      muted: false,
      reviewCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    await itemStore.put(newItem);
    const updatedSiblings: LearningItem[] = [];
    for (const sib of siblings) {
      const nextSib: LearningItem = {
        ...sib,
        inflections: mergedInflections,
        wordMuted: false,
        wordCreatedAt: sib.wordCreatedAt ?? existingWordCreatedAt,
        wordUpdatedAt: nextWordUpdatedAt,
      };
      await itemStore.put(nextSib);
      updatedSiblings.push(nextSib);
    }
    await tx.done;

    const allGroup = [...updatedSiblings, newItem];
    return {
      word: projectWordEntries(allGroup)[0],
      sense: projectWordSense(newItem),
      deduplicated: false,
    };
  }

  const wordId = makeId('word');
  const senseId = makeId('sense');
  const sourceId = await upsertSourceInStore(sourceStore, input.sourceUrl, input.sourceTitle, 1, now);
  const fsrs = createInitialFsrsCard(now);
  const firstItem: LearningItem = {
    id: makeWordSenseItemId(wordId, senseId),
    kind: 'word_sense',
    wordId,
    senseId,
    senseOrder: 0,
    lemma,
    displayWord: input.displayWord || lemma,
    inflections: mergeInflections([], input.inflections, lemma, input.wordForm),
    wordMuted: false,
    wordCreatedAt: now,
    wordUpdatedAt: now,
    sourceId,
    rawSourceUrl: input.sourceUrl,
    sourceTitle: input.sourceTitle,
    dedupeKey,
    payload: {
      kind: 'word_sense',
      wordForm: input.wordForm || input.displayWord,
      ...(input.phonetic !== undefined ? { phonetic: input.phonetic } : {}),
      ...(input.partOfSpeech !== undefined ? { partOfSpeech: input.partOfSpeech } : {}),
      contextMeaning: input.contextMeaning,
      nuanceNote: input.nuanceNote,
      otherSenses: [...input.otherSenses],
      distractors: input.distractors.map((d) => ({ ...d })),
      originalSentence: trimmedOriginal,
      surroundingParagraph: input.surroundingParagraph,
      followUpHistory: input.followUpHistory ? [...input.followUpHistory] : [],
    },
    fsrs,
    masteryLevel: 0,
    dueAt: now,
    muted: false,
    reviewCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  await itemStore.put(firstItem);
  await tx.done;

  return {
    word: projectWordEntries([firstItem])[0],
    sense: projectWordSense(firstItem),
    deduplicated: false,
  };
}

export async function removeWordSenseItem(wordId: string, senseId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const found = await getWordSenseItemWithCompat(itemStore, wordId, senseId);
  if (!found) {
    await tx.done;
    return;
  }
  const now = Date.now();
  const wordSiblings = await getWordItemsByWordIdInStore(itemStore, wordId);
  const prevWordCreatedAt = wordSiblings.reduce(
    (min, s) => Math.min(min, s.wordCreatedAt ?? s.createdAt),
    found.item.wordCreatedAt ?? found.item.createdAt,
  );
  const prevWordUpdatedAt = wordSiblings.reduce(
    (max, s) => Math.max(max, s.wordUpdatedAt ?? s.updatedAt),
    found.item.wordUpdatedAt ?? found.item.updatedAt,
  );
  const nextWordUpdatedAt = Math.max(prevWordUpdatedAt, now);

  await itemStore.delete(found.storageKey);
  await upsertSourceInStore(
    sourceStore,
    found.item.rawSourceUrl,
    found.item.sourceTitle,
    -1,
    now,
  );
  for (const sib of wordSiblings) {
    if (sib.id === found.storageKey) continue;
    await itemStore.put({
      ...sib,
      wordCreatedAt: sib.wordCreatedAt ?? prevWordCreatedAt,
      wordUpdatedAt: nextWordUpdatedAt,
    });
  }
  await tx.done;
}

export async function deleteWordItems(wordId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const matching = await getWordItemsByWordIdInStore(itemStore, wordId);
  const now = Date.now();
  for (const item of matching) {
    await itemStore.delete(item.id);
    await upsertSourceInStore(sourceStore, item.rawSourceUrl, item.sourceTitle, -1, now);
  }
  await tx.done;
}

export async function setWordItemsMuted(wordId: string, muted: boolean): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const matching = await getWordItemsByWordIdInStore(itemStore, wordId);
  if (matching.length > 0) {
    const now = Date.now();
    const wordCreatedAt = matching.reduce(
      (min, s) => Math.min(min, s.wordCreatedAt ?? s.createdAt),
      matching[0].wordCreatedAt ?? matching[0].createdAt,
    );
    const prevWordUpdatedAt = matching.reduce(
      (max, s) => Math.max(max, s.wordUpdatedAt ?? s.updatedAt),
      matching[0].wordUpdatedAt ?? matching[0].updatedAt,
    );
    const nextWordUpdatedAt = Math.max(prevWordUpdatedAt, now);
    for (const item of matching) {
      await itemStore.put({
        ...item,
        wordMuted: muted,
        wordCreatedAt: item.wordCreatedAt ?? wordCreatedAt,
        wordUpdatedAt: nextWordUpdatedAt,
      });
    }
  }
  await tx.done;
}

export async function setWordSenseItemState(
  wordId: string,
  senseId: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const found = await getWordSenseItemWithCompat(itemStore, wordId, senseId);
  if (!found) {
    await tx.done;
    return;
  }
  const item = found.item;
  const now = Date.now();
  const payload = item.payload as WordSenseLearningPayload;
  if (patch.muted !== undefined) item.muted = patch.muted;
  if (patch.masteryLevel !== undefined) {
    item.masteryLevel = Math.max(0, Math.min(MASTERY_MAX, patch.masteryLevel));
    item.dueAt = item.masteryLevel >= MASTERY_MAX ? null : now;
    item.fsrs = updateFsrsForManualMasteryEdit(item.fsrs, {
      masteryLevel: item.masteryLevel,
      reviewCount: item.reviewCount,
      lastReviewedAt: item.lastReviewedAt,
      nextEligibleAt: item.dueAt,
      createdAt: item.createdAt,
      now,
    });
  }
  if (patch.userNote !== undefined) {
    payload.userNote = patch.userNote;
  }
  item.updatedAt = now;
  item.wordUpdatedAt = Math.max(item.wordUpdatedAt ?? item.updatedAt, now);
  await itemStore.put(item);
  await tx.done;
}

export async function appendWordSenseFollowUp(
  wordId: string,
  senseId: string,
  messages: FollowUpMessage[],
): Promise<WordEntry> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const found = await getWordSenseItemWithCompat(itemStore, wordId, senseId);
  if (!found) {
    await tx.done;
    throw new Error(`WordSense not found: ${senseId}`);
  }
  const item = found.item;
  const now = Date.now();
  const payload = item.payload as WordSenseLearningPayload;
  payload.followUpHistory = mergeFollowUpHistory(payload.followUpHistory, messages);
  item.updatedAt = now;
  item.wordUpdatedAt = Math.max(item.wordUpdatedAt ?? item.updatedAt, now);
  await itemStore.put(item);
  const wordItems = await getWordItemsByWordIdInStore(itemStore, wordId);
  await tx.done;
  return projectWordEntries(wordItems)[0];
}

export async function upsertSentenceItem(
  input: UpsertSentenceInput,
  now: number = Date.now(),
): Promise<{ entry: SentenceEntry; deduplicated: boolean }> {
  const db = await getDb();
  const trimmed = input.sentence.trim();
  const dedupeKey = makeSentenceDedupeKey(input.sourceUrl, trimmed);
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const dedupeMatches = await getItemsByDedupeKeyInStore(itemStore, dedupeKey);
  const existing = dedupeMatches.find((item) => item.kind === 'sentence');

  if (existing) {
    const prevPayload = existing.payload as SentenceLearningPayload;
    const updated: LearningItem = {
      ...existing,
      sourceTitle: input.sourceTitle || existing.sourceTitle,
      payload: {
        ...prevPayload,
        translation: input.translation || prevPayload.translation,
        surroundingParagraph: input.surroundingParagraph || prevPayload.surroundingParagraph,
        dissection: input.dissection.coreTrunk ? input.dissection : prevPayload.dissection,
        extensions:
          input.extensions.patterns.length > 0 || input.extensions.examples.length > 0
            ? input.extensions
            : prevPayload.extensions,
        followUpHistory: mergeFollowUpHistory(prevPayload.followUpHistory, input.followUpHistory),
      },
      updatedAt: now,
    };
    await itemStore.put(updated);
    await upsertSourceInStore(sourceStore, input.sourceUrl, input.sourceTitle, 0, now);
    await tx.done;
    return { entry: projectSentenceEntry(updated), deduplicated: true };
  }

  const sentenceId = makeId('sent');
  const sourceId = await upsertSourceInStore(sourceStore, input.sourceUrl, input.sourceTitle, 1, now);
  const fsrs = createInitialFsrsCard(now);
  const created: LearningItem = {
    id: makeSentenceItemId(sentenceId),
    kind: 'sentence',
    sentenceId,
    sourceId,
    rawSourceUrl: input.sourceUrl,
    sourceTitle: input.sourceTitle,
    dedupeKey,
    payload: {
      kind: 'sentence',
      sentence: trimmed,
      translation: input.translation,
      surroundingParagraph: input.surroundingParagraph,
      dissection: input.dissection,
      extensions: input.extensions,
      followUpHistory: input.followUpHistory ? [...input.followUpHistory] : [],
    },
    fsrs,
    masteryLevel: 0,
    dueAt: now,
    muted: false,
    reviewCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  await itemStore.put(created);
  await tx.done;
  return { entry: projectSentenceEntry(created), deduplicated: false };
}

export async function deleteSentenceItem(id: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const itemId = makeSentenceItemId(id);
  const existing = await itemStore.get(itemId);
  if (!existing) {
    await tx.done;
    return;
  }
  await itemStore.delete(itemId);
  await upsertSourceInStore(sourceStore, existing.rawSourceUrl, existing.sourceTitle, -1, Date.now());
  await tx.done;
}

export async function appendSentenceItemFollowUp(
  id: string,
  messages: FollowUpMessage[],
): Promise<SentenceEntry> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const item = await itemStore.get(makeSentenceItemId(id));
  if (!item || item.kind !== 'sentence') {
    await tx.done;
    throw new Error(`SentenceEntry not found: ${id}`);
  }
  const payload = item.payload as SentenceLearningPayload;
  payload.followUpHistory = mergeFollowUpHistory(payload.followUpHistory, messages);
  item.updatedAt = Date.now();
  await itemStore.put(item);
  await tx.done;
  return projectSentenceEntry(item);
}

export async function setSentenceItemState(
  id: string,
  patch: { muted?: boolean; masteryLevel?: number; userNote?: string },
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const item = await itemStore.get(makeSentenceItemId(id));
  if (!item || item.kind !== 'sentence') {
    await tx.done;
    return;
  }
  const now = Date.now();
  const payload = item.payload as SentenceLearningPayload;
  if (patch.muted !== undefined) item.muted = patch.muted;
  if (patch.masteryLevel !== undefined) {
    item.masteryLevel = Math.max(0, Math.min(MASTERY_MAX, patch.masteryLevel));
    item.dueAt = item.masteryLevel >= MASTERY_MAX ? null : now;
    item.fsrs = updateFsrsForManualMasteryEdit(item.fsrs, {
      masteryLevel: item.masteryLevel,
      reviewCount: item.reviewCount,
      lastReviewedAt: item.lastReviewedAt,
      nextEligibleAt: item.dueAt,
      createdAt: item.createdAt,
      now,
    });
  }
  if (patch.userNote !== undefined) {
    payload.userNote = patch.userNote;
  }
  item.updatedAt = now;
  await itemStore.put(item);
  await tx.done;
}

export async function saveSentencePuzzle(
  sentenceId: string,
  puzzle: SentencePuzzle,
  now: number = Date.now(),
): Promise<boolean> {
  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  try {
    const item = await itemStore.get(makeSentenceItemId(sentenceId));
    if (!item || item.kind !== 'sentence') {
      await tx.done;
      return false;
    }
    const boundPuzzle: SentencePuzzle = {
      ...puzzle,
      sentenceId: item.sentenceId ?? sentenceId,
    };
    item.cachedPuzzles = {
      ...(item.cachedPuzzles ?? {}),
      [boundPuzzle.type]: {
        puzzle: boundPuzzle,
        generatedAt: now,
      },
    };
    item.updatedAt = Math.max(item.updatedAt, now);
    await itemStore.put(item);
    await tx.done;
    return true;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }
}

export async function saveSentenceImitation(
  sentenceId: string,
  draft: string,
  feedback: string,
  now: number = Date.now(),
): Promise<ImitationRecord | null> {
  const cleanDraft = draft.trim();
  const cleanFeedback = feedback.trim();
  if (!cleanDraft || !cleanFeedback) return null;

  const db = await getDb();
  const tx = db.transaction('learningItems', 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const item = await itemStore.get(makeSentenceItemId(sentenceId));
  if (!item || item.kind !== 'sentence') {
    await tx.done;
    return null;
  }

  const record: ImitationRecord = {
    id: makeId('imit'),
    draft: cleanDraft,
    feedback: cleanFeedback,
    createdAt: now,
  };
  const existing = item.imitations ?? [];
  item.imitations = [record, ...existing].slice(0, MAX_STORED_IMITATIONS_PER_SENTENCE);
  item.updatedAt = Math.max(item.updatedAt, now);
  await itemStore.put(item);
  await tx.done;
  return record;
}

export async function recordLearningReviewAtomic(params: {
  targetType: 'word' | 'sentence';
  targetId: string;
  senseId?: string;
  solved: boolean;
  puzzleType: string;
  hintsUsed: number;
  reflection?: string;
  clientOpId?: string;
  recordEvent?: boolean;
  now?: number;
}): Promise<{ item: LearningItem; event: LearningEvent; deduplicated: boolean }> {
  const now = params.now ?? Date.now();
  const shouldRecordEvent = params.recordEvent ?? true;
  const canonicalItemId =
    params.targetType === 'sentence'
      ? makeSentenceItemId(params.targetId)
      : makeWordSenseItemId(params.targetId, params.senseId ?? '');

  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningEvents'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const eventStore = tx.objectStore('learningEvents');

  const resolveTargetItem = async (): Promise<
    { item: LearningItem; storageKey: string } | undefined
  > => {
    if (params.targetType === 'sentence') {
      const sentKey = makeSentenceItemId(params.targetId);
      const sentItem = await itemStore.get(sentKey);
      if (!sentItem || sentItem.kind !== 'sentence') {
        return undefined;
      }
      return { item: sentItem, storageKey: sentKey };
    }
    return getWordSenseItemWithCompat(itemStore, params.targetId, params.senseId ?? '');
  };

  try {
    const trimmedOpId = params.clientOpId?.trim();
    const eventId = trimmedOpId ? `${IDEMPOTENT_LOG_PREFIX}${trimmedOpId}` : makeId('log');

    if (trimmedOpId && shouldRecordEvent) {
      const existingEvent =
        (await eventStore.get(eventId)) ?? (await eventStore.get(makeEventId(eventId)));
      if (existingEvent) {
        const expectedSenseId = params.targetType === 'word' ? (params.senseId ?? null) : null;
        if (
          existingEvent.targetType !== params.targetType ||
          existingEvent.targetId !== params.targetId ||
          existingEvent.senseId !== expectedSenseId
        ) {
          throw new AppError('INVALID_PAYLOAD', '幂等操作标识已用于其他复习记录。');
        }
        const existingFound = await resolveTargetItem();
        if (!existingFound) {
          throw new AppError('NOT_FOUND', `LearningItem not found: ${canonicalItemId}`);
        }
        await tx.done;
        return { item: existingFound.item, event: existingEvent, deduplicated: true };
      }
    }

    const foundTarget = await resolveTargetItem();
    if (!foundTarget) {
      const label =
        params.targetType === 'sentence'
          ? `SentenceEntry not found: ${params.targetId}`
          : `WordSense not found: ${params.senseId ?? params.targetId}`;
      throw new AppError('NOT_FOUND', label);
    }
    const { item, storageKey } = foundTarget;

    const rating = deriveGentleRating(params.solved, params.hintsUsed);
    const { card: nextCard } = scheduleFsrsReview(item.fsrs, rating, now);
    const nextMastery = deriveMasteryLevelFromFsrs(item.masteryLevel, nextCard, params.solved);
    const nextDueAt = nextMastery >= MASTERY_MAX ? null : nextCard.dueAt;

    item.reviewCount += 1;
    item.lastReviewedAt = now;
    item.masteryLevel = nextMastery;
    item.dueAt = nextDueAt;
    item.fsrs = { ...nextCard, dueAt: nextDueAt };
    item.updatedAt = now;
    if (item.kind === 'word_sense') {
      item.wordUpdatedAt = Math.max(item.wordUpdatedAt ?? item.updatedAt, now);
    }

    if (item.kind === 'sentence' && item.cachedPuzzles) {
      const puzzleKey = params.puzzleType as keyof typeof item.cachedPuzzles;
      const cached = item.cachedPuzzles[puzzleKey];
      if (cached) {
        item.cachedPuzzles = {
          ...item.cachedPuzzles,
          [puzzleKey]: { ...cached, lastAttemptedAt: now },
        };
      }
    }

    const event: LearningEvent = {
      id: eventId,
      itemId: storageKey,
      targetType: params.targetType,
      targetId: params.targetId,
      senseId: params.targetType === 'word' ? (params.senseId ?? null) : null,
      puzzleType: params.puzzleType,
      hintsUsed: Math.max(0, Math.floor(params.hintsUsed || 0)),
      solved: params.solved,
      rating,
      ...(params.reflection !== undefined ? { reflection: params.reflection } : {}),
      reviewedAt: now,
    };

    await itemStore.put(item);
    if (shouldRecordEvent) {
      await eventStore.put(event);
    }
    await tx.done;

    return { item, event, deduplicated: false };
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished
    }
    await tx.done.catch(() => {});
    throw err;
  }
}

export async function listConceptCards(): Promise<LearningItem[]> {
  const db = await getDb();
  const items = await db.getAllFromIndex('learningItems', 'by-kind', 'concept');
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function upsertConceptCard(
  input: UpsertConceptCardInput,
  now: number = Date.now(),
): Promise<{ item: LearningItem; deduplicated: boolean }> {
  const conceptName = input.conceptName.trim().replace(/\s+/g, ' ');
  const normalizedName = conceptName.toLowerCase();
  if (!normalizedName) {
    throw new AppError('INVALID_PAYLOAD', '概念名称不能为空。');
  }

  const definition = input.definition.trim();
  const plainExplanation = input.plainExplanation.trim();
  const practicalRole = input.practicalRole.trim();
  if (!definition || !plainExplanation || !practicalRole) {
    throw new AppError('INVALID_PAYLOAD', '概念卡核心定义、通俗解释与实际作用不能为空。');
  }

  const rawSourceUrl = input.sourceUrl.trim();
  const sourceTitle = input.sourceTitle.trim();
  const dedupeKey = makeConceptDedupeKey(normalizedName, rawSourceUrl);
  const requestedId = input.id?.trim() ? input.id.trim() : undefined;

  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');

  let existingById: LearningItem | undefined;
  if (requestedId) {
    const direct = await itemStore.get(requestedId);
    if (direct?.kind === 'concept') {
      existingById = direct;
    } else if (!requestedId.startsWith('concept:')) {
      const derived = await itemStore.get(makeConceptItemId(requestedId));
      if (derived?.kind === 'concept') {
        existingById = derived;
      }
    }
  }

  const dedupeMatches = await getItemsByDedupeKeyInStore(itemStore, dedupeKey);
  const existingByDedupe = dedupeMatches.find((item) => item.kind === 'concept');
  const matched = existingById ?? existingByDedupe;

  if (matched) {
    const prevPayload = matched.payload as ConceptLearningPayload;
    const nextSourceId = resolveLearningSourceId(rawSourceUrl);
    if (nextSourceId !== matched.sourceId) {
      await upsertSourceInStore(
        sourceStore,
        matched.rawSourceUrl,
        matched.sourceTitle,
        -1,
        now,
        true,
      );
      await upsertSourceInStore(sourceStore, rawSourceUrl, sourceTitle, 1, now);
    } else {
      await upsertSourceInStore(sourceStore, rawSourceUrl, sourceTitle, 0, now);
    }

    const nextUserNote =
      input.userNote !== undefined
        ? input.userNote.trim() || undefined
        : prevPayload.userNote;
    const nextPayload: ConceptLearningPayload = {
      kind: 'concept',
      conceptName,
      normalizedName,
      domain: input.domain ?? prevPayload.domain,
      definition,
      plainExplanation,
      practicalRole,
      examples:
        input.examples !== undefined ? cleanStringList(input.examples) : [...prevPayload.examples],
      misconceptions:
        input.misconceptions !== undefined
          ? cleanStringList(input.misconceptions)
          : [...prevPayload.misconceptions],
      relatedConcepts:
        input.relatedConcepts !== undefined
          ? cleanStringList(input.relatedConcepts)
          : [...prevPayload.relatedConcepts],
      surroundingParagraph:
        input.surroundingParagraph !== undefined
          ? input.surroundingParagraph.trim()
          : prevPayload.surroundingParagraph,
      followUpHistory: prevPayload.followUpHistory.map((m) => ({ ...m })),
      ...(nextUserNote !== undefined ? { userNote: nextUserNote } : {}),
    };

    const updated: LearningItem = {
      ...matched,
      sourceId: nextSourceId,
      rawSourceUrl,
      sourceTitle: sourceTitle || matched.sourceTitle,
      dedupeKey,
      payload: nextPayload,
      updatedAt: now,
    };
    await itemStore.put(updated);
    await tx.done;
    return { item: updated, deduplicated: true };
  }

  const resolvedItemId =
    requestedId && requestedId.startsWith('concept:') && requestedId.length > 'concept:'.length
      ? requestedId
      : makeConceptItemId(requestedId ?? makeId('concept'));
  const sourceId = await upsertSourceInStore(sourceStore, rawSourceUrl, sourceTitle, 1, now);
  const fsrs = createInitialFsrsCard(now);
  const domain: GlossaryDomain = input.domain ?? 'general';
  const trimmedNote = input.userNote?.trim();

  const created: LearningItem = {
    id: resolvedItemId,
    kind: 'concept',
    sourceId,
    rawSourceUrl,
    sourceTitle,
    dedupeKey,
    payload: {
      kind: 'concept',
      conceptName,
      normalizedName,
      domain,
      definition,
      plainExplanation,
      practicalRole,
      examples: cleanStringList(input.examples),
      misconceptions: cleanStringList(input.misconceptions),
      relatedConcepts: cleanStringList(input.relatedConcepts),
      surroundingParagraph: (input.surroundingParagraph ?? '').trim(),
      followUpHistory: [],
      ...(trimmedNote ? { userNote: trimmedNote } : {}),
    },
    fsrs,
    masteryLevel: 0,
    dueAt: now,
    muted: false,
    reviewCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  await itemStore.put(created);
  await tx.done;
  return { item: created, deduplicated: false };
}

export async function deleteConceptCard(id: string): Promise<boolean> {
  const trimmed = id.trim();
  if (!trimmed) return false;

  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');

  let existing = await itemStore.get(trimmed);
  if ((!existing || existing.kind !== 'concept') && !trimmed.startsWith('concept:')) {
    const derived = await itemStore.get(makeConceptItemId(trimmed));
    if (derived?.kind === 'concept') {
      existing = derived;
    }
  }
  if (!existing || existing.kind !== 'concept') {
    await tx.done;
    return false;
  }

  await itemStore.delete(existing.id);
  await upsertSourceInStore(
    sourceStore,
    existing.rawSourceUrl,
    existing.sourceTitle,
    -1,
    Date.now(),
    true,
  );
  await tx.done;
  return true;
}

type LegacyLearningItem = LearningItem & {
  kind: LegacyLearningItemKind;
  payload: LegacyLearningItemPayload;
};

function isLegacyLearningItem(item: LearningItem): item is LegacyLearningItem {
  return (
    (item.kind === 'word_sense' && item.payload.kind === 'word_sense') ||
    (item.kind === 'sentence' && item.payload.kind === 'sentence')
  );
}

function normalizeLearningRecordsForExport(
  learningItems: readonly LearningItem[],
  learningEvents: readonly LearningEvent[],
): {
  normalizedItems: LearningItem[];
  normalizedEvents: LearningEvent[];
} {
  const normalizedItemsById = new Map<string, LearningItem>();

  for (const rawItem of learningItems) {
    if (rawItem.kind === 'word_sense' && rawItem.wordId && rawItem.senseId) {
      const canonicalId = makeWordSenseItemId(rawItem.wordId, rawItem.senseId);
      const normalizedItem =
        rawItem.id === canonicalId ? rawItem : { ...rawItem, id: canonicalId };
      const existing = normalizedItemsById.get(canonicalId);
      if (
        !existing ||
        normalizedItem.updatedAt > existing.updatedAt ||
        (normalizedItem.updatedAt === existing.updatedAt && rawItem.id === canonicalId)
      ) {
        normalizedItemsById.set(canonicalId, normalizedItem);
      }
      continue;
    }
    normalizedItemsById.set(rawItem.id, rawItem);
  }

  const normalizedItems = Array.from(normalizedItemsById.values());
  const normalizedEvents = learningEvents.map((evt) => {
    if (evt.itemId === null) {
      return evt;
    }
    if (evt.targetType === 'word' && evt.senseId !== null) {
      const canonicalEvtItemId = makeWordSenseItemId(evt.targetId, evt.senseId);
      if (
        evt.itemId !== canonicalEvtItemId &&
        evt.itemId === `word_sense:${evt.targetId}:${evt.senseId}`
      ) {
        return { ...evt, itemId: canonicalEvtItemId };
      }
    }
    return evt;
  });

  return { normalizedItems, normalizedEvents };
}

function buildExportSourcesForItems(
  retainedItems: readonly LearningItem[],
  rawSources: readonly LearningSource[],
): LearningSource[] {
  const countsBySourceId = new Map<string, number>();
  const derivedBySourceId = new Map<
    string,
    { title: string; createdAt: number; updatedAt: number }
  >();

  for (const item of retainedItems) {
    const sid = item.sourceId || UNKNOWN_LEARNING_SOURCE_ID;
    countsBySourceId.set(sid, (countsBySourceId.get(sid) ?? 0) + 1);
    const prev = derivedBySourceId.get(sid);
    if (prev) {
      if (!prev.title && item.sourceTitle) prev.title = item.sourceTitle;
      prev.createdAt = Math.min(prev.createdAt, item.createdAt);
      prev.updatedAt = Math.max(prev.updatedAt, item.updatedAt);
    } else {
      derivedBySourceId.set(sid, {
        title: item.sourceTitle,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }
  }

  const sourceById = new Map(rawSources.map((src) => [src.id, src]));
  const result: LearningSource[] = [];
  for (const [sourceId, itemCount] of countsBySourceId.entries()) {
    if (itemCount <= 0) continue;
    const stored = sourceById.get(sourceId);
    const derived = derivedBySourceId.get(sourceId);
    if (stored) {
      result.push({
        ...stored,
        itemCount,
      });
    } else if (derived) {
      result.push({
        id: sourceId,
        normalizedUrl: sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '' : sourceId,
        title: derived.title || (sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '未记录来源' : sourceId),
        itemCount,
        createdAt: derived.createdAt,
        updatedAt: derived.updatedAt,
      });
    }
  }

  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function exportLearningBundleV2(now: number = Date.now()): Promise<ExportBundleV2> {
  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources', 'learningEvents'], 'readonly');
  const [learningItems, learningSources, learningEvents] = await Promise.all([
    tx.objectStore('learningItems').getAll(),
    tx.objectStore('learningSources').getAll(),
    tx.objectStore('learningEvents').getAll(),
  ]);
  await tx.done;

  const { normalizedItems, normalizedEvents } = normalizeLearningRecordsForExport(
    learningItems,
    learningEvents,
  );

  // F-012 / INV-8: ExportBundleV2 MUST remain strictly closed to 'word_sense' | 'sentence'
  const v2Items: LegacyLearningItem[] = [];
  const excludedNonV2ItemIds = new Set<string>();
  for (const item of normalizedItems) {
    if (isLegacyLearningItem(item)) {
      v2Items.push(item);
    } else {
      excludedNonV2ItemIds.add(item.id);
    }
  }

  const v2Events = normalizedEvents.filter((evt) => {
    if (evt.targetType !== 'word' && evt.targetType !== 'sentence') return false;
    if (evt.itemId === null) return true;
    return !excludedNonV2ItemIds.has(evt.itemId) && !evt.itemId.startsWith('concept:');
  });

  const v2Sources = buildExportSourcesForItems(v2Items, learningSources);
  const words = projectWordEntries(v2Items);
  const sentences = v2Items
    .filter((i) => i.kind === 'sentence')
    .map(projectSentenceEntry)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    version: 2,
    exportedAt: now,
    words,
    sentences,
    learningItems: v2Items.sort((a, b) => b.updatedAt - a.updatedAt),
    learningSources: v2Sources,
    learningEvents: v2Events.sort((a, b) => b.reviewedAt - a.reviewedAt),
  };
}

export async function exportLearningBundleV3(now: number = Date.now()): Promise<ExportBundleV3> {
  const db = await getDb();
  const tx = db.transaction(
    ['learningItems', 'learningSources', 'learningEvents', 'userGlossary', 'translationRevisions'],
    'readonly',
  );
  const [learningItems, learningSources, learningEvents, userGlossary, translationRevisions] =
    await Promise.all([
      tx.objectStore('learningItems').getAll(),
      tx.objectStore('learningSources').getAll(),
      tx.objectStore('learningEvents').getAll(),
      tx.objectStore('userGlossary').getAll(),
      tx.objectStore('translationRevisions').getAll(),
    ]);
  await tx.done;

  const { normalizedItems, normalizedEvents } = normalizeLearningRecordsForExport(
    learningItems,
    learningEvents,
  );
  const v3Sources = buildExportSourcesForItems(normalizedItems, learningSources);
  const words = projectWordEntries(normalizedItems);
  const sentences = normalizedItems
    .filter((i) => i.kind === 'sentence')
    .map(projectSentenceEntry)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const sortedGlossary: UserGlossaryEntry[] = [...userGlossary].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareStringsLex(a.id, b.id);
  });
  const sortedRevisions: TranslationRevisionRecord[] = [...translationRevisions].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareStringsLex(a.id, b.id);
  });

  return {
    version: 3,
    exportedAt: now,
    words,
    sentences,
    learningItems: normalizedItems.sort((a, b) => b.updatedAt - a.updatedAt),
    learningSources: v3Sources,
    learningEvents: normalizedEvents.sort((a, b) => b.reviewedAt - a.reviewedAt),
    userGlossary: sortedGlossary,
    translationRevisions: sortedRevisions,
  };
}

export const exportNotebookBundleV2 = exportLearningBundleV2;
export const exportNotebookBundleV3 = exportLearningBundleV3;

export async function exportNotebookBundle(
  formatVersion?: 2,
  now?: number,
): Promise<ExportBundleV2>;
export async function exportNotebookBundle(
  formatVersion: 3,
  now?: number,
): Promise<ExportBundleV3>;
export async function exportNotebookBundle(
  formatVersion?: 2 | 3,
  now?: number,
): Promise<ExportBundleV2 | ExportBundleV3>;
export async function exportNotebookBundle(
  formatVersion: 2 | 3 = 2,
  now: number = Date.now(),
): Promise<ExportBundleV2 | ExportBundleV3> {
  return formatVersion === 3 ? exportLearningBundleV3(now) : exportLearningBundleV2(now);
}
