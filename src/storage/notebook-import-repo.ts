import { initializeFsrsFromLegacy } from '../shared/srs/fsrs';
import {
  makeSentenceDedupeKey,
  makeSentenceItemId,
  makeWordSenseDedupeKey,
  makeWordSenseItemId,
  UNKNOWN_LEARNING_SOURCE_ID,
  type AnyExportBundle,
  type LearningEvent,
  type LearningItem,
  type LearningSource,
} from '../shared/types/learning';
import type { ImportNotebookResult } from '../shared/types/messages';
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
    const existingSentenceByDedupe = new Set<string>();
    const existingSentenceIds = new Set<string>();

    for (const item of existingItems) {
      if (item.kind === 'word_sense') {
        if (item.wordId) existingWordIds.add(item.wordId);
        if (item.lemma) {
          const arr = existingWordByLemma.get(item.lemma);
          if (arr) arr.push(item);
          else existingWordByLemma.set(item.lemma, [item]);
        }
      } else if (item.kind === 'sentence') {
        existingSentenceByDedupe.add(item.dedupeKey);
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
          v2ItemsByWordSense.set(`${li.wordId}::${li.senseId}`, li);
        } else if (li.kind === 'sentence' && li.sentenceId) {
          v2ItemsBySentence.set(li.sentenceId, li);
        }
      }
    }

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
        const existingKeys = new Set(existingSiblings.map((s) => s.dedupeKey));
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
          const dedupeKey = makeWordSenseDedupeKey(
            normalizedLemma,
            s.sourceUrl,
            s.originalSentence,
          );
          if (existingKeys.has(dedupeKey)) continue;
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);
          existingKeys.add(dedupeKey);

          const v2Match = v2ItemsByWordSense.get(`${word.id}::${s.senseId}`);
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
          const item: LearningItem = {
            id: makeWordSenseItemId(targetWordId, uniqueSenseId),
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
          existingSiblings.push(item);
        }
        wordsMerged += 1;
      } else {
        const targetWordId = existingWordIds.has(word.id) ? makeImportId('word') : word.id;
        existingWordIds.add(targetWordId);
        const usedSenseIds = new Set<string>();
        const inserted: LearningItem[] = [];

        let freshSenseOrder = 0;
        for (const s of sanitizedSenses) {
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);
          const v2Match = v2ItemsByWordSense.get(`${word.id}::${s.senseId}`);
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
          const item: LearningItem = {
            id: makeWordSenseItemId(targetWordId, uniqueSenseId),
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
      if (existingSentenceByDedupe.has(dedupeKey)) {
        continue;
      }
      const targetId = existingSentenceIds.has(sentence.id)
        ? makeImportId('sent')
        : sentence.id;
      const v2Match = v2ItemsBySentence.get(sentence.id);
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
      const cachedPuzzles = v2Match?.cachedPuzzles ?? sentence.cachedPuzzles;
      const imitations = v2Match?.imitations ?? sentence.imitations;
      const item: LearningItem = {
        id: makeSentenceItemId(targetId),
        kind: 'sentence',
        sentenceId: targetId,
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
      existingSentenceByDedupe.add(dedupeKey);
      existingSentenceIds.add(targetId);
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

    // Restore non-conflicting v2 learningEvents atomically
    if (bundle.version === 2 && bundle.learningEvents.length > 0) {
      for (const evt of bundle.learningEvents) {
        const existingEvt = await eventStore.get(evt.id);
        if (!existingEvt) {
          const toPut: LearningEvent = { ...evt };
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
