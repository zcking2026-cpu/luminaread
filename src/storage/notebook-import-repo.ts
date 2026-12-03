import type { ImportNotebookResult } from '../shared/types/messages';
import type { SentenceEntry, WordEntry } from '../shared/types/models';
import type { ExportBundle } from '../shared/utils/export';
import { normalizeLemma } from '../shared/utils/text';
import {
  validateExportBundleJson,
  validateExportBundleObject,
} from '../shared/validation/runtime-schemas';
import { sanitizeHttpUrl } from '../shared/validation/url-security';
import { getDb } from './db';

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
  bundle: ExportBundle,
  sanitizedUrlsCount: number,
): Promise<ImportNotebookResult> {
  const db = await getDb();
  const tx = db.transaction(['words', 'sentences'], 'readwrite');
  const wordStore = tx.objectStore('words');
  const wordLemmaIndex = wordStore.index('by-lemma');
  const sentenceStore = tx.objectStore('sentences');

  let wordsAdded = 0;
  let wordsMerged = 0;
  let sentencesAdded = 0;

  try {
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

      const existing = await wordLemmaIndex.get(normalizedLemma);
      if (existing) {
        const existingKeys = new Set(
          existing.senses.map((s) => `${s.sourceUrl}::${s.originalSentence.trim()}`),
        );
        const usedSenseIds = new Set(existing.senses.map((s) => s.senseId));
        const mergedSenses = [...existing.senses];
        for (const s of sanitizedSenses) {
          const key = `${s.sourceUrl}::${s.originalSentence.trim()}`;
          if (!existingKeys.has(key)) {
            let uniqueSenseId = s.senseId;
            while (usedSenseIds.has(uniqueSenseId)) {
              uniqueSenseId = makeImportId('sense');
            }
            usedSenseIds.add(uniqueSenseId);
            mergedSenses.push(uniqueSenseId === s.senseId ? s : { ...s, senseId: uniqueSenseId });
            existingKeys.add(key);
          }
        }
        const mergedWord: WordEntry = {
          ...existing,
          senses: mergedSenses,
          inflections: mergeNormalizedInflections(
            existing.inflections,
            normalizedInflections,
            normalizedLemma,
          ),
          updatedAt: Math.max(existing.updatedAt, word.updatedAt),
        };
        await wordStore.put(mergedWord);
        wordsMerged += 1;
      } else {
        const conflictingById = await wordStore.get(word.id);
        const targetId = conflictingById ? makeImportId('word') : word.id;
        const usedSenseIds = new Set<string>();
        const uniqueSenses = sanitizedSenses.map((s) => {
          let uniqueSenseId = s.senseId;
          while (usedSenseIds.has(uniqueSenseId)) {
            uniqueSenseId = makeImportId('sense');
          }
          usedSenseIds.add(uniqueSenseId);
          return uniqueSenseId === s.senseId ? s : { ...s, senseId: uniqueSenseId };
        });
        const wordToPut: WordEntry = {
          ...word,
          id: targetId,
          lemma: normalizedLemma,
          inflections: normalizedInflections,
          senses: uniqueSenses,
        };
        await wordStore.put(wordToPut);
        wordsAdded += 1;
      }
    }

    const existingSentences = await sentenceStore.getAll();
    const existingSentenceKeys = new Set(
      existingSentences.map((s) => `${s.sourceUrl}::${s.sentence.trim()}`),
    );
    const existingSentenceIds = new Set(existingSentences.map((s) => s.id));

    for (const sentence of bundle.sentences) {
      const safeSourceUrl = sanitizeHttpUrl(sentence.sourceUrl) ?? '';
      const trimmedSentence = sentence.sentence.trim();
      const dedupeKey = `${safeSourceUrl}::${trimmedSentence}`;
      if (existingSentenceKeys.has(dedupeKey)) {
        continue;
      }
      const targetId = existingSentenceIds.has(sentence.id)
        ? makeImportId('sent')
        : sentence.id;
      const sentenceToPut: SentenceEntry = {
        ...sentence,
        id: targetId,
        sentence: trimmedSentence,
        sourceUrl: safeSourceUrl,
      };
      await sentenceStore.put(sentenceToPut);
      existingSentenceKeys.add(dedupeKey);
      existingSentenceIds.add(targetId);
      sentencesAdded += 1;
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
  bundle: ExportBundle,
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
