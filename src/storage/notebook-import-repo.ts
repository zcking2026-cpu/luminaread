import { initializeFsrsFromLegacy } from '../shared/srs/fsrs';
import {
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type AnyExportBundle,
  type CachedSentencePuzzles,
  type ImitationRecord,
  type LearningEvent,
  type LearningItem,
  type LearningSource,
} from '../shared/types/learning';
import type { ImportNotebookResult } from '../shared/types/messages';
import type { PuzzleType } from '../shared/types/puzzle';
import { normalizeLemma } from '../shared/utils/text';
import {
  validateExportBundleJson,
  validateExportBundleObject,
} from '../shared/validation/runtime-schemas';
import { sanitizeHttpUrl } from '../shared/validation/url-security';
import { getDb } from './db';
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

async function importValidatedBundleAtomic(
  bundle: AnyExportBundle,
  sanitizedUrlsCount: number,
): Promise<ImportNotebookResult> {
  const db = await getDb();
  const tx = db.transaction(['learningItems', 'learningSources', 'learningEvents'], 'readwrite');
  const itemStore = tx.objectStore('learningItems');
  const sourceStore = tx.objectStore('learningSources');
  const eventStore = tx.objectStore('learningEvents');

  let wordsAdded = 0;
  let wordsMerged = 0;
  let sentencesAdded = 0;

  try {
    const existingItems = await itemStore.getAll();
    const existingWordByLemma = new Map<string, LearningItem[]>();
    const existingWordIds = new Set<string>();
    const existingSentenceByDedupe = new Map<string, LearningItem>();
    const existingSentenceIds = new Set<string>();
    const liveLocalItemIds = new Set<string>();
    const liveLocalTargetIds = new Set<string>();

    const trackLiveItem = (item: LearningItem): void => {
      liveLocalItemIds.add(item.id);
      if (item.kind === 'word_sense') {
        if (item.wordId) {
          liveLocalTargetIds.add(item.wordId);
          if (item.senseId) {
            liveLocalItemIds.add(makeWordSenseItemId(item.wordId, item.senseId));
          }
        }
      } else if (item.kind === 'sentence' && item.sentenceId) {
        liveLocalTargetIds.add(item.sentenceId);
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
      }
    }

    const sourceTally = new Map<string, { title: string; delta: number; createdAt: number; updatedAt: number }>();
    const trackSource = (rawUrl: string, title: string, createdAt: number, updatedAt: number) => {
      const sourceId = resolveLearningSourceId(rawUrl);
      const prev = sourceTally.get(sourceId);
      if (prev) {
        prev.delta += 1;
        if (!prev.title && title) prev.title = title;
        prev.createdAt = Math.min(prev.createdAt, createdAt);
        prev.updatedAt = Math.max(prev.updatedAt, updatedAt);
      } else {
        sourceTally.set(sourceId, {
          title,
          delta: 1,
          createdAt,
          updatedAt,
        });
      }
      return sourceId;
    };

    // Index v2 learningItems by original key so v2 restores preserve exact FSRS, cachedPuzzles & imitations
    const v2ItemsByWordSense = new Map<string, LearningItem>();
    const v2ItemsBySentence = new Map<string, LearningItem>();
    if (bundle.version === 2) {
      for (const li of bundle.learningItems) {
        if (li.kind === 'word_sense' && li.wordId && li.senseId) {
          v2ItemsByWordSense.set(makeWordSenseItemId(li.wordId, li.senseId), li);
        } else if (li.kind === 'sentence' && li.sentenceId) {
          v2ItemsBySentence.set(li.sentenceId, li);
        }
      }
    }

    const incomingItemIdToResolved = new Map<
      string,
      { itemId: string; targetId: string; senseId?: string }
    >();
    const incomingSentenceIdToResolved = new Map<string, string>();

    for (const word of bundle.words) {
      const normalizedLemma = normalizeLemma(word.lemma);
      if (!normalizedLemma) continue;

      const sanitizedSenses = word.senses.map((s) => ({
        ...s,
        sourceUrl: sanitizeHttpUrl(s.sourceUrl) ?? '',
      }));
      const normalizedInflections = mergeNormalizedInflections(
        [],
        word.inflections,
        normalizedLemma,
      );

      const existingSiblings = existingWordByLemma.get(normalizedLemma);
      if (existingSiblings && existingSiblings.length > 0) {
        const targetWordId = existingSiblings[0].wordId ?? makeImportId('word');
        const existingByDedupe = new Map(existingSiblings.map((s) => [s.dedupeKey, s]));
        const usedSenseIds = new Set(existingSiblings.map((s) => s.senseId ?? ''));
        const mergedInflections = mergeNormalizedInflections(
          existingSiblings.flatMap((s) => s.inflections ?? []),
          normalizedInflections,
          normalizedLemma,
        );
        const mergedUpdatedAt = Math.max(
          ...existingSiblings.map((s) => s.updatedAt),
          word.updatedAt,
        );

        for (const sib of existingSiblings) {
          const updatedSib: LearningItem = {
            ...sib,
            inflections: mergedInflections,
            updatedAt: mergedUpdatedAt,
          };
          await itemStore.put(updatedSib);
        }

        let nextSenseOrder =
          existingSiblings.reduce((max, s, idx) => Math.max(max, s.senseOrder ?? idx), -1) + 1;
        for (const s of sanitizedSenses) {
          const incomingItemId = makeWordSenseItemId(word.id, s.senseId);
          const dedupeKey = makeWordSenseDedupeKey(
            normalizedLemma,
            s.sourceUrl,
            s.originalSentence,
          );
          const matchedExisting = existingByDedupe.get(dedupeKey);
          if (matchedExisting) {
            incomingItemIdToResolved.set(incomingItemId, {
              itemId: matchedExisting.id,
              targetId: matchedExisting.wordId ?? targetWordId,
              senseId: matchedExisting.senseId ?? s.senseId,
            });
            continue;
          }
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);

          const v2Match = v2ItemsByWordSense.get(incomingItemId);
          const sourceId = trackSource(s.sourceUrl, s.sourceTitle, s.createdAt, s.updatedAt);
          const fsrs =
            v2Match?.fsrs ??
            s.fsrs ??
            initializeFsrsFromLegacy({
              masteryLevel: s.masteryLevel,
              reviewCount: s.encounterCount,
              lastReviewedAt: s.lastEncounteredAt,
              nextEligibleAt: s.nextEligibleAt,
              createdAt: s.createdAt,
              now: s.updatedAt,
            });
          const resolvedItemId = makeWordSenseItemId(targetWordId, uniqueSenseId);
          incomingItemIdToResolved.set(incomingItemId, {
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
            lemma: normalizedLemma,
            displayWord: existingSiblings[0].displayWord || word.displayWord,
            inflections: mergedInflections,
            wordMuted: Boolean(existingSiblings[0].wordMuted),
            sourceId,
            rawSourceUrl: s.sourceUrl,
            sourceTitle: s.sourceTitle,
            dedupeKey,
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
          await itemStore.put(item);
          trackLiveItem(item);
          existingSiblings.push(item);
          existingByDedupe.set(dedupeKey, item);
        }
        wordsMerged += 1;
      } else {
        const targetWordId = existingWordIds.has(word.id) ? makeImportId('word') : word.id;
        existingWordIds.add(targetWordId);
        const usedSenseIds = new Set<string>();
        const inserted: LearningItem[] = [];

        let freshSenseOrder = 0;
        for (const s of sanitizedSenses) {
          const incomingItemId = makeWordSenseItemId(word.id, s.senseId);
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);
          const v2Match = v2ItemsByWordSense.get(incomingItemId);
          const sourceId = trackSource(s.sourceUrl, s.sourceTitle, s.createdAt, s.updatedAt);
          const fsrs =
            v2Match?.fsrs ??
            s.fsrs ??
            initializeFsrsFromLegacy({
              masteryLevel: s.masteryLevel,
              reviewCount: s.encounterCount,
              lastReviewedAt: s.lastEncounteredAt,
              nextEligibleAt: s.nextEligibleAt,
              createdAt: s.createdAt,
              now: s.updatedAt,
            });
          const resolvedItemId = makeWordSenseItemId(targetWordId, uniqueSenseId);
          incomingItemIdToResolved.set(incomingItemId, {
            itemId: resolvedItemId,
            targetId: targetWordId,
            senseId: uniqueSenseId,
          });
          const item: LearningItem = {
            id: resolvedItemId,
            kind: 'word_sense',
            wordId: targetWordId,
            senseId: uniqueSenseId,
            senseOrder: freshSenseOrder++,
            lemma: normalizedLemma,
            displayWord: word.displayWord,
            inflections: normalizedInflections,
            wordMuted: word.muted,
            sourceId,
            rawSourceUrl: s.sourceUrl,
            sourceTitle: s.sourceTitle,
            dedupeKey: makeWordSenseDedupeKey(normalizedLemma, s.sourceUrl, s.originalSentence),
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
          await itemStore.put(item);
          trackLiveItem(item);
          inserted.push(item);
        }
        existingWordByLemma.set(normalizedLemma, inserted);
        wordsAdded += 1;
      }
    }

    for (const sentence of bundle.sentences) {
      const safeSourceUrl = sanitizeHttpUrl(sentence.sourceUrl) ?? '';
      const trimmedSentence = sentence.sentence.trim();
      const dedupeKey = makeSentenceDedupeKey(safeSourceUrl, trimmedSentence);
      const incomingItemId = makeSentenceItemId(sentence.id);
      const v2Match = v2ItemsBySentence.get(sentence.id);
      const existingMatch = existingSentenceByDedupe.get(dedupeKey);

      if (existingMatch) {
        const resolvedSentenceId = existingMatch.sentenceId ?? sentence.id;
        incomingSentenceIdToResolved.set(sentence.id, resolvedSentenceId);
        incomingItemIdToResolved.set(incomingItemId, {
          itemId: existingMatch.id,
          targetId: resolvedSentenceId,
        });

        const { merged: mergedPuzzles, changed: puzzlesChanged } = mergeCachedPuzzlesForSentence(
          existingMatch.cachedPuzzles,
          v2Match?.cachedPuzzles ?? sentence.cachedPuzzles,
          resolvedSentenceId,
        );
        const { merged: mergedImitations, changed: imitationsChanged } =
          mergeImitationsForSentence(
            existingMatch.imitations,
            v2Match?.imitations ?? sentence.imitations,
          );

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

      const targetId = existingSentenceIds.has(sentence.id)
        ? makeImportId('sent')
        : sentence.id;
      incomingSentenceIdToResolved.set(sentence.id, targetId);
      const resolvedItemId = makeSentenceItemId(targetId);
      incomingItemIdToResolved.set(incomingItemId, {
        itemId: resolvedItemId,
        targetId,
      });

      const sourceId = trackSource(
        safeSourceUrl,
        sentence.sourceTitle,
        sentence.createdAt,
        sentence.updatedAt,
      );
      const fsrs =
        v2Match?.fsrs ??
        sentence.fsrs ??
        initializeFsrsFromLegacy({
          masteryLevel: sentence.masteryLevel,
          reviewCount: sentence.reviewCount,
          lastReviewedAt: sentence.lastReviewedAt,
          nextEligibleAt: sentence.nextEligibleAt,
          createdAt: sentence.createdAt,
          now: sentence.updatedAt,
        });
      const resolvedSentenceId = incomingSentenceIdToResolved.get(sentence.id) ?? targetId;
      const cachedPuzzles = rebindCachedPuzzlesSentenceId(
        v2Match?.cachedPuzzles ?? sentence.cachedPuzzles,
        resolvedSentenceId,
      );
      const imitations = v2Match?.imitations ?? sentence.imitations;
      const item: LearningItem = {
        id: resolvedItemId,
        kind: 'sentence',
        sentenceId: resolvedSentenceId,
        sourceId,
        rawSourceUrl: safeSourceUrl,
        sourceTitle: sentence.sourceTitle,
        dedupeKey,
        payload: {
          kind: 'sentence',
          sentence: trimmedSentence,
          translation: sentence.translation,
          surroundingParagraph: sentence.surroundingParagraph,
          dissection: sentence.dissection,
          extensions: sentence.extensions,
          followUpHistory: sentence.followUpHistory.map((m) => ({ ...m })),
          ...(sentence.userNote !== undefined ? { userNote: sentence.userNote } : {}),
        },
        fsrs,
        masteryLevel: sentence.masteryLevel,
        dueAt: fsrs.dueAt,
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

    // Update LearningSource counts atomically inside the same transaction
    for (const [sourceId, info] of sourceTally.entries()) {
      const existingSource = await sourceStore.get(sourceId);
      if (existingSource) {
        await sourceStore.put({
          ...existingSource,
          title: existingSource.title || info.title,
          itemCount: existingSource.itemCount + info.delta,
          createdAt: Math.min(existingSource.createdAt, info.createdAt),
          updatedAt: Math.max(existingSource.updatedAt, info.updatedAt),
        });
      } else {
        const createdSource: LearningSource = {
          id: sourceId,
          normalizedUrl: sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '' : sourceId,
          title: info.title || (sourceId === UNKNOWN_LEARNING_SOURCE_ID ? '未记录来源' : sourceId),
          itemCount: info.delta,
          createdAt: info.createdAt,
          updatedAt: info.updatedAt,
        };
        await sourceStore.put(createdSource);
      }
    }

    // Restore non-conflicting v2 learningEvents atomically, remapping linked item references
    // and isolating detached historical events whose stale IDs collide with live local items
    if (bundle.version === 2 && bundle.learningEvents.length > 0) {
      const detachedTargetBySource = new Map<string, string>();
      const usedDetachedTargets = new Set<string>();
      for (const evt of bundle.learningEvents) {
        const existingEvt = await eventStore.get(evt.id);
        if (!existingEvt) {
          const resolved =
            evt.itemId !== null ? incomingItemIdToResolved.get(evt.itemId) : undefined;
          let toPut: LearningEvent;
          if (resolved) {
            toPut = {
              ...evt,
              itemId: resolved.itemId,
              targetId: resolved.targetId,
              senseId: evt.targetType === 'word' ? (resolved.senseId ?? evt.senseId) : null,
            };
          } else {
            const collidesWithLiveLocal =
              (evt.itemId !== null && liveLocalItemIds.has(evt.itemId)) ||
              liveLocalTargetIds.has(evt.targetId);
            if (collidesWithLiveLocal) {
              const detachedTargetId = resolveCollisionFreeDetachedTargetId(
                evt,
                liveLocalTargetIds,
                liveLocalItemIds,
                detachedTargetBySource,
                usedDetachedTargets,
              );
              const detachedSenseId =
                evt.targetType === 'word'
                  ? evt.itemId !== null
                    ? (evt.senseId ?? 'detached')
                    : evt.senseId
                  : null;
              const detachedItemId =
                evt.itemId === null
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
              toPut = { ...evt };
            }
          }
          await eventStore.put(toPut);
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
