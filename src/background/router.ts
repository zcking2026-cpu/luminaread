import { createLlmClient } from '../llm/client';
import { buildBilingualBatchMessages } from '../llm/prompts';
import { LlmError } from '../llm/types';
import type { RuntimeRequest, RuntimeResponse } from '../shared/types/messages';
import { parseBatchTranslations } from '../shared/utils/stream-parser';
import { addReviewLog } from '../storage/review-log-repo';
import {
  appendSentenceFollowUp,
  deleteSentence,
  getDueSentences,
  listSentences,
  recordSentenceReview,
  upsertSentence,
} from '../storage/sentence-repo';
import { loadSettings, saveSettings } from '../storage/settings-store';
import {
  appendWordFollowUp,
  getDueWords,
  getWordByLemma,
  listWords,
  recordWordEncounter,
  removeWordSense,
  upsertWordSense,
} from '../storage/word-repo';
import { syncOriginStripRules } from './dnr';

async function openOrFocusStudyTab(hash?: 'puzzle' | 'notebook' | 'settings'): Promise<void> {
  const baseUrl = chrome.runtime.getURL('study.html');
  const targetUrl = hash ? `${baseUrl}#${hash}` : baseUrl;
  const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
  if (existing.length > 0 && existing[0].id !== undefined) {
    await chrome.tabs.update(existing[0].id, { active: true, url: targetUrl });
    if (existing[0].windowId !== undefined && chrome.windows?.update) {
      await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
    }
    return;
  }
  await chrome.tabs.create({ url: targetUrl });
}

export async function handleRuntimeMessage(
  message: RuntimeRequest,
): Promise<RuntimeResponse> {
  try {
    switch (message.type) {
      case 'GET_SETTINGS': {
        return { ok: true, data: await loadSettings() };
      }

      case 'SAVE_SETTINGS': {
        const next = await saveSettings(message.patch);
        await syncOriginStripRules(next);
        return { ok: true, data: next };
      }

      case 'GET_DUE_WORDS': {
        return { ok: true, data: await getDueWords() };
      }

      case 'GET_WORD_BY_LEMMA': {
        return { ok: true, data: (await getWordByLemma(message.lemma)) ?? null };
      }

      case 'LIST_WORDS': {
        return { ok: true, data: await listWords() };
      }

      case 'LIST_SENTENCES': {
        return { ok: true, data: await listSentences() };
      }

      case 'GET_DUE_SENTENCES': {
        return { ok: true, data: await getDueSentences() };
      }

      case 'GET_STATS': {
        const [words, sentences, dueSentences] = await Promise.all([
          listWords(),
          listSentences(),
          getDueSentences(),
        ]);
        const totalSenses = words.reduce((acc, w) => acc + w.senses.length, 0);
        return {
          ok: true,
          data: {
            wordCount: words.length,
            senseCount: totalSenses,
            sentenceCount: sentences.length,
            dueSentenceCount: dueSentences.length,
          },
        };
      }

      case 'UPSERT_WORD_SENSE': {
        return { ok: true, data: await upsertWordSense(message.input) };
      }

      case 'REMOVE_WORD_SENSE': {
        await removeWordSense(message.wordId, message.senseId);
        return { ok: true, data: true };
      }

      case 'UPSERT_SENTENCE': {
        return { ok: true, data: await upsertSentence(message.input) };
      }

      case 'DELETE_SENTENCE': {
        await deleteSentence(message.id);
        return { ok: true, data: true };
      }

      case 'RECORD_WORD_ENCOUNTER': {
        const sense = await recordWordEncounter(message.wordId, message.senseId, message.solved);
        await addReviewLog({
          targetType: 'word',
          targetId: message.wordId,
          senseId: message.senseId,
          puzzleType: message.puzzleType ?? 'in-page-meaning',
          hintsUsed: 0,
          solved: message.solved,
          reviewedAt: Date.now(),
        });
        return { ok: true, data: sense };
      }

      case 'APPEND_WORD_FOLLOWUP': {
        const updated = await appendWordFollowUp(
          message.wordId,
          message.senseId,
          message.messages,
        );
        return { ok: true, data: updated };
      }

      case 'APPEND_SENTENCE_FOLLOWUP': {
        const updated = await appendSentenceFollowUp(message.sentenceId, message.messages);
        return { ok: true, data: updated };
      }

      case 'RECORD_SENTENCE_REVIEW': {
        const entry = await recordSentenceReview(message.sentenceId, message.solved);
        const log = await addReviewLog({
          targetType: 'sentence',
          targetId: message.sentenceId,
          puzzleType: message.puzzleType,
          hintsUsed: message.hintsUsed,
          solved: message.solved,
          reflection: message.reflection,
          reviewedAt: Date.now(),
        });
        return { ok: true, data: { entry, log } };
      }

      case 'TEST_CONNECTION': {
        // Ensure temporary DNR rule is synced if testing an unsaved local provider
        const settings = await loadSettings();
        await syncOriginStripRules({ ...settings, primaryProvider: message.provider });
        const client = createLlmClient(message.provider);
        const res = await client.testConnection();
        return { ok: true, data: res };
      }

      case 'LIST_MODELS': {
        const settings = await loadSettings();
        await syncOriginStripRules({ ...settings, primaryProvider: message.provider });
        const client = createLlmClient(message.provider);
        const models = await client.listModels();
        return { ok: true, data: models };
      }

      case 'TRANSLATE_BATCH': {
        const settings = await loadSettings();
        const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
        const client = createLlmClient(provider);
        const raw = await client.chat(
          buildBilingualBatchMessages(message.texts, message.pageTitle),
          { temperature: 0.2 },
        );
        const translations = parseBatchTranslations(raw, message.texts.length);
        return { ok: true, data: translations };
      }

      case 'OPEN_STUDY_TAB': {
        await openOrFocusStudyTab(message.hash);
        return { ok: true, data: true };
      }

      default:
        return { ok: false, error: '未知的请求类型。' };
    }
  } catch (err) {
    if (err instanceof LlmError) {
      return { ok: false, error: err.message, code: err.code };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
