import { createLlmClient } from '../llm/client';
import {
  buildFollowUpMessages,
  buildImitationFeedbackMessages,
  buildQuickTranslateMessages,
  buildSectionedBatchMessages,
  buildSentenceDissectionMessages,
  buildSentencePuzzleMessages,
  buildWordContextMessages,
} from '../llm/prompts';
import { LlmError } from '../llm/types';
import type { StreamEvent, StreamRequest } from '../shared/types/messages';
import {
  finalizeSectionedTranslationStream,
  parseSectionedTranslationStream,
  parseSentenceAnalysis,
  parseSentencePuzzle,
  parseWordAnalysis,
  splitStreamOutput,
} from '../shared/utils/stream-parser';
import { appendSentenceFollowUp, upsertSentence } from '../storage/sentence-repo';
import { loadSettings } from '../storage/settings-store';
import {
  getCachedTranslations,
  putCachedTranslations,
} from '../storage/translation-cache-repo';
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
          if (req.texts.length === 0) {
            safePost({
              type: 'DONE',
              payload: { fullProse: '', translations: [] },
            });
            return;
          }

          const translationProvider =
            settings.fastTranslationProvider ?? settings.primaryProvider;
          const cachedMap = await getCachedTranslations(
            translationProvider.model,
            req.texts,
          ).catch(() => ({} as Record<number, string>));

          const finalTranslations: string[] = new Array(req.texts.length).fill('');
          const missingIndices: number[] = [];
          const missingTexts: string[] = [];

          for (let i = 0; i < req.texts.length; i++) {
            const cached = cachedMap[i];
            if (cached) {
              finalTranslations[i] = cached;
              safePost({
                type: 'BATCH_PROGRESS',
                index: i,
                text: cached,
                done: true,
              });
            } else {
              missingIndices.push(i);
              missingTexts.push(req.texts[i]);
            }
          }

          if (missingTexts.length === 0) {
            safePost({
              type: 'DONE',
              payload: { fullProse: '', translations: finalTranslations },
            });
            return;
          }

          const translationClient = createLlmClient(translationProvider);
          const emittedCompleted = new Set<number>();
          const lastPartialByLocal = new Map<number, string>();
          let raw = '';

          const fullRaw = await translationClient.streamChat(
            buildSectionedBatchMessages(missingTexts, req.pageTitle),
            {
              signal,
              temperature: 0.2,
              onDelta: (chunk) => {
                raw += chunk;
                const parsed = parseSectionedTranslationStream(raw, missingTexts.length);

                for (const [localKey, text] of Object.entries(parsed.completed)) {
                  const localIdx = Number(localKey);
                  if (!emittedCompleted.has(localIdx)) {
                    emittedCompleted.add(localIdx);
                    const origIdx = missingIndices[localIdx];
                    finalTranslations[origIdx] = text;
                    safePost({
                      type: 'BATCH_PROGRESS',
                      index: origIdx,
                      text,
                      done: true,
                    });
                  }
                }

                if (parsed.partial && !emittedCompleted.has(parsed.partial.index)) {
                  const prevPartial = lastPartialByLocal.get(parsed.partial.index);
                  if (prevPartial !== parsed.partial.text) {
                    lastPartialByLocal.set(parsed.partial.index, parsed.partial.text);
                    safePost({
                      type: 'BATCH_PROGRESS',
                      index: missingIndices[parsed.partial.index],
                      text: parsed.partial.text,
                      done: false,
                    });
                  }
                }
              },
            },
          );

          const finalMap = finalizeSectionedTranslationStream(fullRaw, missingTexts.length);
          const newlyTranslated: Array<{ sourceText: string; translation: string }> = [];

          for (let localIdx = 0; localIdx < missingTexts.length; localIdx++) {
            const text = finalMap[localIdx];
            if (!text) continue;
            const origIdx = missingIndices[localIdx];
            finalTranslations[origIdx] = text;
            newlyTranslated.push({ sourceText: missingTexts[localIdx], translation: text });
            if (!emittedCompleted.has(localIdx)) {
              emittedCompleted.add(localIdx);
              safePost({
                type: 'BATCH_PROGRESS',
                index: origIdx,
                text,
                done: true,
              });
            }
          }

          await putCachedTranslations(translationProvider.model, newlyTranslated).catch(() => {});

          safePost({
            type: 'DONE',
            payload: { fullProse: fullRaw, translations: finalTranslations },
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
          return;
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
