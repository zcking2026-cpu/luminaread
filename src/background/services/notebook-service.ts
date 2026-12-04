import type {
  RuntimeRequest,
  RuntimeResponse,
  ScanVocabularyEntry,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../../shared/types/messages';
import { isSenseDue, selectDueSense } from '../../shared/utils/mastery';
import { validateExportBundleJson } from '../../shared/validation/runtime-schemas';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import { importBundleFromJson } from '../../storage/notebook-import-repo';
import {
  deleteConceptCard,
  exportLearningBundleV2,
  exportLearningBundleV3,
  getDueLearningItems,
  listConceptCards,
  listLearningItems,
  saveSentenceImitation,
  upsertConceptCard,
} from '../../storage/learning-repo';
import {
  recordSentenceReviewAtomic,
  recordWordEncounterAtomic,
} from '../../storage/review-repo';
import {
  appendSentenceFollowUp,
  deleteSentence,
  getDueSentences,
  listSentences,
  setSentenceState,
  upsertSentence,
} from '../../storage/sentence-repo';
import {
  appendWordFollowUp,
  deleteWord,
  getDueWords,
  getWordByLemma,
  listWords,
  removeWordSense,
  setSenseState,
  setWordMuted,
  upsertWordSense,
} from '../../storage/word-repo';
import {
  consumeUndoToken,
  issueEncounterToken,
  resolveNotebookSourceUrl,
  verifyEncounterToken,
} from '../trust';
import {
  FORBIDDEN_RESPONSE,
  issueContentSaveTokens,
  requireContentDocCurrent,
  type ServiceContext,
} from './page-scope';

export type NotebookRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'GET_DUE_WORDS'
      | 'GET_WORD_BY_LEMMA'
      | 'LIST_WORDS'
      | 'LIST_SENTENCES'
      | 'GET_DUE_SENTENCES'
      | 'GET_STATS'
      | 'GET_SCAN_VOCABULARY'
      | 'GET_WORD_FOR_TAB'
      | 'UPSERT_WORD_SENSE'
      | 'REMOVE_WORD_SENSE'
      | 'DELETE_WORD'
      | 'SET_WORD_MUTED'
      | 'SET_SENSE_STATE'
      | 'UPSERT_SENTENCE'
      | 'DELETE_SENTENCE'
      | 'SET_SENTENCE_STATE'
      | 'UNDO_TAB_SAVE'
      | 'IMPORT_NOTEBOOK_BUNDLE'
      | 'EXPORT_NOTEBOOK_BUNDLE'
      | 'UPSERT_CONCEPT_CARD'
      | 'DELETE_CONCEPT_CARD'
      | 'LIST_LEARNING_ITEMS'
      | 'GET_DUE_LEARNING_ITEMS'
      | 'RECORD_WORD_ENCOUNTER'
      | 'APPEND_WORD_FOLLOWUP'
      | 'APPEND_SENTENCE_FOLLOWUP'
      | 'RECORD_SENTENCE_REVIEW'
      | 'SAVE_SENTENCE_IMITATION';
  }
>;

export async function handleNotebookMessage(
  message: NotebookRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, sender, isTrusted } = scope;

  switch (message.type) {
    case 'GET_DUE_WORDS': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      return { ok: true, data: await getDueWords() };
    }

    case 'GET_WORD_BY_LEMMA': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      return { ok: true, data: (await getWordByLemma(message.lemma)) ?? null };
    }

    case 'LIST_WORDS': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      return { ok: true, data: await listWords() };
    }

    case 'LIST_SENTENCES': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      return { ok: true, data: await listSentences() };
    }

    case 'GET_DUE_SENTENCES': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      return { ok: true, data: await getDueSentences() };
    }

    case 'GET_STATS': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const [words, dueWords, sentences, dueSentences, concepts] = await Promise.all([
        listWords(),
        getDueWords(),
        listSentences(),
        getDueSentences(),
        listConceptCards(),
      ]);
      const senseCount = words.reduce((acc, w) => acc + w.senses.length, 0);
      return {
        ok: true,
        data: {
          wordCount: words.length,
          senseCount,
          sentenceCount: sentences.length,
          dueSentenceCount: dueSentences.length,
          dueWordCount: dueWords.length,
          conceptCount: concepts.length,
        },
      };
    }

    case 'GET_SCAN_VOCABULARY': {
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const dueWords = await getDueWords();
      const entries: ScanVocabularyEntry[] = dueWords.map((w) => ({
        lemma: w.lemma,
        inflections: [...w.inflections],
      }));
      return { ok: true, data: entries };
    }

    case 'GET_WORD_FOR_TAB': {
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const word = await getWordByLemma(message.lemma);
      if (!word || word.senses.length === 0) {
        return { ok: true, data: null };
      }
      const now = Date.now();
      const sense =
        selectDueSense(word, now) ??
        word.senses.find((s) => isSenseDue(s, now)) ??
        word.senses[0];

      let isSavedOnCurrentOrigin = false;
      if (ctx.kind === 'content') {
        const safeSenseUrl = sanitizeHttpUrl(sense.sourceUrl);
        if (safeSenseUrl) {
          try {
            isSavedOnCurrentOrigin = new URL(safeSenseUrl).origin === ctx.origin;
          } catch {
            isSavedOnCurrentOrigin = false;
          }
        }
      }

      const encounterToken =
        ctx.kind === 'content'
          ? await issueEncounterToken({
              tabId: ctx.tabId,
              documentId: ctx.documentId,
              wordId: word.id,
              senseId: sense.senseId,
            })
          : '';

      const view: TabWordView = {
        wordId: word.id,
        senseId: sense.senseId,
        displayWord: word.displayWord,
        ...(sense.phonetic !== undefined ? { phonetic: sense.phonetic } : {}),
        ...(sense.partOfSpeech !== undefined ? { partOfSpeech: sense.partOfSpeech } : {}),
        contextMeaning: sense.contextMeaning,
        nuanceNote: sense.nuanceNote,
        distractors: sense.distractors.map((d) => ({
          meaning: d.meaning,
          distinctionNote: d.distinctionNote,
        })),
        masteryLevel: sense.masteryLevel,
        isSavedOnCurrentOrigin,
        encounterToken,
      };
      return { ok: true, data: view };
    }

    case 'UPSERT_WORD_SENSE': {
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const safeSourceUrl =
        sanitizeHttpUrl(resolveNotebookSourceUrl(message.input.sourceUrl, sender)) ?? '';
      const res = await upsertWordSense({ ...message.input, sourceUrl: safeSourceUrl });
      if (ctx.kind === 'content') {
        const { undoToken, followUpWriteToken } = await issueContentSaveTokens({
          tabId: ctx.tabId,
          documentId: ctx.documentId,
          targetKind: 'word',
          targetId: res.word.id,
          senseId: res.sense.senseId,
          deduplicated: res.deduplicated,
        });
        const receipt: TabWordSaveReceipt = {
          wordId: res.word.id,
          senseId: res.sense.senseId,
          displayWord: res.word.displayWord,
          contextMeaning: res.sense.contextMeaning,
          masteryLevel: res.sense.masteryLevel,
          deduplicated: res.deduplicated,
          ...(undoToken !== undefined ? { undoToken } : {}),
          followUpWriteToken,
        };
        return { ok: true, data: receipt };
      }
      return { ok: true, data: res };
    }

    case 'REMOVE_WORD_SENSE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await removeWordSense(message.wordId, message.senseId);
      return { ok: true, data: true };
    }

    case 'DELETE_WORD': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await deleteWord(message.wordId);
      return { ok: true, data: true };
    }

    case 'SET_WORD_MUTED': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await setWordMuted(message.wordId, message.muted);
      return { ok: true, data: true };
    }

    case 'SET_SENSE_STATE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await setSenseState(message.wordId, message.senseId, message.patch);
      return { ok: true, data: true };
    }

    case 'UPSERT_SENTENCE': {
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const safeSourceUrl =
        sanitizeHttpUrl(resolveNotebookSourceUrl(message.input.sourceUrl, sender)) ?? '';
      const res = await upsertSentence({ ...message.input, sourceUrl: safeSourceUrl });
      if (ctx.kind === 'content') {
        const { undoToken, followUpWriteToken } = await issueContentSaveTokens({
          tabId: ctx.tabId,
          documentId: ctx.documentId,
          targetKind: 'sentence',
          targetId: res.entry.id,
          deduplicated: res.deduplicated,
        });
        const receipt: TabSentenceSaveReceipt = {
          sentenceId: res.entry.id,
          deduplicated: res.deduplicated,
          ...(undoToken !== undefined ? { undoToken } : {}),
          followUpWriteToken,
        };
        return { ok: true, data: receipt };
      }
      return { ok: true, data: res };
    }

    case 'DELETE_SENTENCE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await deleteSentence(message.id);
      return { ok: true, data: true };
    }

    case 'SET_SENTENCE_STATE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      await setSentenceState(message.id, message.patch);
      return { ok: true, data: true };
    }

    case 'UNDO_TAB_SAVE': {
      if (ctx.kind !== 'content') return FORBIDDEN_RESPONSE;
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const target = await consumeUndoToken(message.undoToken, {
        tabId: ctx.tabId,
        documentId: ctx.documentId,
      });
      if (!target) {
        return {
          ok: false,
          error: '撤销凭证无效、已过期或已被使用。',
          code: 'FORBIDDEN',
        };
      }
      if (target.targetKind === 'word' && target.senseId) {
        await removeWordSense(target.targetId, target.senseId);
      } else {
        await deleteSentence(target.targetId);
      }
      return { ok: true, data: true };
    }

    case 'IMPORT_NOTEBOOK_BUNDLE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const bundleCheck = validateExportBundleJson(message.rawJson);
      if (!bundleCheck.ok) {
        return { ok: false, error: bundleCheck.error, code: bundleCheck.code };
      }
      const result = await importBundleFromJson(message.rawJson);
      return { ok: true, data: result };
    }

    case 'EXPORT_NOTEBOOK_BUNDLE': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const bundle =
        message.formatVersion === 3
          ? await exportLearningBundleV3()
          : await exportLearningBundleV2();
      return { ok: true, data: bundle };
    }

    case 'UPSERT_CONCEPT_CARD': {
      const stale = await requireContentDocCurrent(ctx);
      if (stale) return stale;
      const safeSourceUrl =
        sanitizeHttpUrl(resolveNotebookSourceUrl(message.input.sourceUrl, sender)) ?? '';
      if (ctx.kind === 'content') {
        // Content tabs cannot overwrite arbitrary cards by ID and receive only a minimal scoped receipt.
        const { id: _ignoredId, ...contentInput } = message.input;
        const res = await upsertConceptCard({
          ...contentInput,
          sourceUrl: safeSourceUrl,
        });
        const conceptName =
          res.item.payload.kind === 'concept'
            ? res.item.payload.conceptName
            : message.input.conceptName;
        return {
          ok: true,
          data: {
            id: res.item.id,
            conceptName,
            deduplicated: res.deduplicated,
          },
        };
      }
      const res = await upsertConceptCard({
        ...message.input,
        sourceUrl: safeSourceUrl,
      });
      return { ok: true, data: res };
    }

    case 'DELETE_CONCEPT_CARD': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const deleted = await deleteConceptCard(message.id);
      return { ok: true, data: deleted };
    }

    case 'LIST_LEARNING_ITEMS': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const items = await listLearningItems(message.kind ? { kind: message.kind } : undefined);
      return { ok: true, data: items };
    }

    case 'GET_DUE_LEARNING_ITEMS': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const items = await getDueLearningItems(Date.now(), message.kind);
      return { ok: true, data: items };
    }

    case 'RECORD_WORD_ENCOUNTER': {
      if (ctx.kind === 'content') {
        const stale = await requireContentDocCurrent(ctx);
        if (stale) return stale;
        if (
          !message.encounterToken ||
          !(await verifyEncounterToken(message.encounterToken, {
            tabId: ctx.tabId,
            documentId: ctx.documentId,
            wordId: message.wordId,
            senseId: message.senseId,
          }))
        ) {
          return {
            ok: false,
            error: '缺少或无效的复习凭证，请刷新页面后重试。',
            code: 'FORBIDDEN',
          };
        }
      }
      const { sense } = await recordWordEncounterAtomic({
        wordId: message.wordId,
        senseId: message.senseId,
        solved: message.solved,
        puzzleType: message.puzzleType,
        hintsUsed: message.hintsUsed,
        clientOpId: message.clientOpId,
      });
      if (ctx.kind === 'content') {
        return {
          ok: true,
          data: {
            senseId: sense.senseId,
            masteryLevel: sense.masteryLevel,
            nextEligibleAt: sense.nextEligibleAt ?? null,
            encounterCount: sense.encounterCount,
          },
        };
      }
      return { ok: true, data: sense };
    }

    case 'APPEND_WORD_FOLLOWUP': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const updated = await appendWordFollowUp(
        message.wordId,
        message.senseId,
        message.messages,
      );
      return { ok: true, data: updated };
    }

    case 'APPEND_SENTENCE_FOLLOWUP': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const updated = await appendSentenceFollowUp(message.sentenceId, message.messages);
      return { ok: true, data: updated };
    }

    case 'RECORD_SENTENCE_REVIEW': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      const { entry, log } = await recordSentenceReviewAtomic({
        sentenceId: message.sentenceId,
        solved: message.solved,
        puzzleType: message.puzzleType,
        hintsUsed: message.hintsUsed,
        reflection: message.reflection,
        clientOpId: message.clientOpId,
      });
      return { ok: true, data: { entry, log } };
    }

    case 'SAVE_SENTENCE_IMITATION': {
      if (!isTrusted) return FORBIDDEN_RESPONSE;
      try {
        const record = await saveSentenceImitation(
          message.sentenceId,
          message.draft,
          message.feedback,
        );
        if (!record) {
          return {
            ok: false,
            error: '未找到对应的长难句记录，无法保存仿写。',
            code: 'NOT_FOUND',
          };
        }
        return { ok: true, data: record };
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error && err.message
              ? err.message
              : '保存仿写记录失败，请稍后重试。',
          code: 'STORAGE_ERROR',
        };
      }
    }
  }
}
