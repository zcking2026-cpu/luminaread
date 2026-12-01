import { createLlmClient } from '../llm/client';
import {
  buildBilingualBatchMessages,
  buildFollowUpMessages,
  buildImitationFeedbackMessages,
  buildQuickTranslateMessages,
  buildSentenceDissectionMessages,
  buildSentencePuzzleMessages,
  buildWordContextMessages,
} from '../llm/prompts';
import { LlmError } from '../llm/types';
import type { StreamEvent, StreamRequest } from '../shared/types/messages';
import {
  parseBatchTranslations,
  parseSentenceAnalysis,
  parseSentencePuzzle,
  parseWordAnalysis,
  splitStreamOutput,
} from '../shared/utils/stream-parser';
import { appendSentenceFollowUp, upsertSentence } from '../storage/sentence-repo';
import { loadSettings } from '../storage/settings-store';
import { appendWordFollowUp, upsertWordSense } from '../storage/word-repo';

export const STREAM_PORT_NAME = 'luminaread-stream';

export function attachStreamPort(port: chrome.runtime.Port): void {
  let controller: AbortController | null = null;
  let disconnected = false;

  const safePost = (event: StreamEvent) => {
    if (disconnected) return;
    try {
      port.postMessage(event);
    } catch {
      disconnected = true;
    }
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    controller?.abort();
  });

  port.onMessage.addListener((rawMsg: unknown) => {
    const req = rawMsg as StreamRequest;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;

    void (async () => {
      try {
        const settings = await loadSettings();
        const client = createLlmClient(settings.primaryProvider);

        let rawAccumulated = '';
        let lastEmittedProse = '';

        const emitProseDelta = (chunk: string) => {
          rawAccumulated += chunk;
          const { prose } = splitStreamOutput(rawAccumulated);
          if (prose !== lastEmittedProse) {
            lastEmittedProse = prose;
            safePost({ type: 'DELTA', prose });
          }
        };

        if (req.kind === 'WORD_LOOKUP') {
          const messages = buildWordContextMessages({
            word: req.word,
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const fullRaw = await client.streamChat(messages, {
            signal,
            temperature: 0.3,
            onDelta: emitProseDelta,
          });
          const { prose, structured } = parseWordAnalysis(fullRaw, req.word);
          const shouldAutoSave = req.autoSave ?? settings.autoSaveLookups;

          let savedWord;
          let savedSense;
          let deduplicated = false;

          if (shouldAutoSave && structured) {
            const res = await upsertWordSense({
              lemma: structured.lemma,
              displayWord: structured.displayWord,
              wordForm: req.word,
              inflections: structured.inflections,
              phonetic: structured.phonetic,
              partOfSpeech: structured.partOfSpeech,
              contextMeaning: structured.contextMeaning,
              nuanceNote: structured.nuanceNote,
              otherSenses: structured.otherSenses,
              distractors: structured.distractors,
              originalSentence: req.sentence,
              surroundingParagraph: req.paragraph,
              sourceUrl: req.sourceUrl,
              sourceTitle: req.sourceTitle,
            });
            savedWord = res.word;
            savedSense = res.sense;
            deduplicated = res.deduplicated;
          }

          safePost({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredWord: structured,
              savedWord,
              savedSense,
              deduplicated,
            },
          });
          return;
        }

        if (req.kind === 'SENTENCE_DISSECT') {
          const messages = buildSentenceDissectionMessages({
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const fullRaw = await client.streamChat(messages, {
            signal,
            temperature: 0.3,
            onDelta: emitProseDelta,
          });
          const { prose, structured } = parseSentenceAnalysis(fullRaw);
          const shouldAutoSave = req.autoSave ?? settings.autoSaveLookups;

          let savedSentence;
          let deduplicated = false;
          if (shouldAutoSave && structured) {
            const res = await upsertSentence({
              sentence: req.sentence,
              translation: structured.translation,
              surroundingParagraph: req.paragraph,
              sourceUrl: req.sourceUrl,
              sourceTitle: req.sourceTitle,
              dissection: structured.dissection,
              extensions: structured.extensions,
            });
            savedSentence = res.entry;
            deduplicated = res.deduplicated;
          }

          safePost({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredSentence: structured,
              savedSentence,
              deduplicated,
            },
          });
          return;
        }

        if (req.kind === 'FOLLOW_UP') {
          const messages = buildFollowUpMessages({
            mode: req.mode,
            targetText: req.targetText,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
            history: req.history,
            question: req.question,
          });
          let full = '';
          await client.streamChat(messages, {
            signal,
            temperature: 0.4,
            onDelta: (delta) => {
              full += delta;
              safePost({ type: 'DELTA', prose: full });
            },
          });

          const now = Date.now();
          const pair = [
            { role: 'user' as const, content: req.question, createdAt: now },
            { role: 'assistant' as const, content: full, createdAt: now + 1 },
          ];
          if (req.savedWordId && req.savedSenseId) {
            await appendWordFollowUp(req.savedWordId, req.savedSenseId, pair).catch(() => {});
          } else if (req.savedSentenceId) {
            await appendSentenceFollowUp(req.savedSentenceId, pair).catch(() => {});
          }

          safePost({ type: 'DONE', payload: { fullProse: full } });
          return;
        }

        if (req.kind === 'GENERATE_PUZZLE') {
          const messages = buildSentencePuzzleMessages(req.sentence, req.puzzleType);
          const raw = await client.streamChat(messages, {
            signal,
            temperature: 0.45,
          });
          const puzzle = parseSentencePuzzle(raw, req.sentence.id);
          if (!puzzle) {
            safePost({
              type: 'ERROR',
              error: '本次生成的题目格式略有偏差，请点击“换一道题”重新生成。',
              code: 'PARSE_ERROR',
            });
            return;
          }
          safePost({
            type: 'DONE',
            payload: { fullProse: raw, puzzle },
          });
          return;
        }

        if (req.kind === 'IMITATION_FEEDBACK') {
          const messages = buildImitationFeedbackMessages(req.sentence, req.userImitation);
          let full = '';
          await client.streamChat(messages, {
            signal,
            temperature: 0.4,
            onDelta: (delta) => {
              full += delta;
              safePost({ type: 'DELTA', prose: full });
            },
          });
          safePost({ type: 'DONE', payload: { fullProse: full } });
          return;
        }

        if (req.kind === 'TRANSLATE_BATCH') {
          const translationProvider =
            settings.fastTranslationProvider ?? settings.primaryProvider;
          const translationClient = createLlmClient(translationProvider);
          const raw = await translationClient.chat(
            buildBilingualBatchMessages(req.texts, req.pageTitle),
            { signal, temperature: 0.2 },
          );
          const translations = parseBatchTranslations(raw, req.texts.length);
          safePost({
            type: 'DONE',
            payload: { fullProse: raw, translations },
          });
          return;
        }

        if (req.kind === 'QUICK_TRANSLATE') {
          const translationProvider =
            settings.fastTranslationProvider ?? settings.primaryProvider;
          const translationClient = createLlmClient(translationProvider);
          const messages = buildQuickTranslateMessages({
            text: req.text,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          let full = '';
          await translationClient.streamChat(messages, {
            signal,
            temperature: 0.2,
            onDelta: (delta) => {
              full += delta;
              safePost({ type: 'DELTA', prose: full });
            },
          });
          safePost({ type: 'DONE', payload: { fullProse: full } });
        }
      } catch (err) {
        if (disconnected || (err instanceof LlmError && err.code === 'ABORTED')) {
          return;
        }
        const code = err instanceof LlmError ? err.code : 'PROVIDER_ERROR';
        const message = err instanceof Error ? err.message : String(err);
        safePost({ type: 'ERROR', error: message, code });
      }
    })();
  });
}
