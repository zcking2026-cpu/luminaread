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
import type {
  ProviderConfig,
  Settings,
  TranslationMarkupFormat,
  TranslationStyle,
} from '../shared/types/settings';
import {
  finalizeSectionedTranslationStream,
  parseSectionedTranslationStream,
  parseSentenceAnalysis,
  parseSentencePuzzle,
  parseWordAnalysis,
  splitStreamOutput,
  stripQuickTranslateWrappers,
} from '../shared/utils/stream-parser';
import type { UsageLogEntry, UsageRequestKind } from '../storage/db';
import { getPageScopedCachedTranslations } from '../storage/page-state-repo';
import { appendSentenceFollowUp, upsertSentence } from '../storage/sentence-repo';
import { loadSettings } from '../storage/settings-store';
import { appendWordFollowUp, upsertWordSense } from '../storage/word-repo';
import { commitBatchCache, prepareBatchTranslation } from './batch-cache';
import { buildEffectiveBatchContext } from './batch-context';
import {
  resolveAuthoritativePageUrl,
  resolveNotebookSourceUrl,
} from './trust';
import {
  computeSavedEstimatedTokens,
  persistUsage,
  ZERO_API_USAGE,
} from './usage-accounting';

export const STREAM_PORT_NAME = 'luminaread-stream';

export function attachStreamPort(port: chrome.runtime.Port): void {
  let controller: AbortController | null = null;
  let disconnected = false;
  const sender = port.sender;

  const resolveStreamPageUrl = (payloadUrl?: string): string =>
    resolveAuthoritativePageUrl(payloadUrl, sender, false);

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
      let activeKind: UsageRequestKind = req.kind;
      let activeProvider: ProviderConfig | null = null;
      let activeCustomPricing: Settings['customModelPricing'] = {};
      let activePageUrl = '';
      let activePageTitle = '';
      let activeCacheHitCount = 0;
      let activeSavedEstimatedTokens = 0;
      let settledUsage: { entry: UsageLogEntry; persisted: boolean } | null = null;

      try {
        // Immediate short-circuit for empty TRANSLATE_BATCH before loading settings or creating any LLM client
        if (req.kind === 'TRANSLATE_BATCH' && req.texts.length === 0) {
          safePost({
            type: 'DONE',
            payload: { fullProse: '', translations: [] },
          });
          return;
        }

        const settings = await loadSettings();
        if (signal.aborted || disconnected) return;

        activeCustomPricing = settings.customModelPricing;
        activeProvider = settings.primaryProvider;

        let primaryClient: ReturnType<typeof createLlmClient> | null = null;
        const getPrimaryClient = () => {
          if (!primaryClient) {
            primaryClient = createLlmClient(settings.primaryProvider);
          }
          return primaryClient;
        };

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
          activeKind = 'WORD_LOOKUP';
          activePageUrl = resolveStreamPageUrl(req.sourceUrl);
          activePageTitle = req.sourceTitle;

          const messages = buildWordContextMessages({
            word: req.word,
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const { text: fullRaw, usage } = await getPrimaryClient().streamChatWithUsage(
            messages,
            {
              signal,
              temperature: 0.3,
              onDelta: emitProseDelta,
            },
          );

          // Persist completed inference before notebook autosave so autosave errors never drop spent usage
          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: activeProvider,
            customPricing: activeCustomPricing,
            kind: 'WORD_LOOKUP',
            usage,
          });
          settledUsage = persisted;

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
              sourceUrl: resolveNotebookSourceUrl(req.sourceUrl, sender, activePageUrl),
              sourceTitle: req.sourceTitle,
            });
            savedWord = res.word;
            savedSense = res.sense;
            deduplicated = res.deduplicated;
          }

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredWord: structured,
              savedWord,
              savedSense,
              deduplicated,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'SENTENCE_DISSECT') {
          activeKind = 'SENTENCE_DISSECT';
          activePageUrl = resolveStreamPageUrl(req.sourceUrl);
          activePageTitle = req.sourceTitle;

          const messages = buildSentenceDissectionMessages({
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const { text: fullRaw, usage } = await getPrimaryClient().streamChatWithUsage(
            messages,
            {
              signal,
              temperature: 0.3,
              onDelta: emitProseDelta,
            },
          );

          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: activeProvider,
            customPricing: activeCustomPricing,
            kind: 'SENTENCE_DISSECT',
            usage,
          });
          settledUsage = persisted;

          const { prose, structured } = parseSentenceAnalysis(fullRaw);
          const shouldAutoSave = req.autoSave ?? settings.autoSaveLookups;

          let savedSentence;
          let deduplicated = false;
          if (shouldAutoSave && structured) {
            const res = await upsertSentence({
              sentence: req.sentence,
              translation: structured.translation,
              surroundingParagraph: req.paragraph,
              sourceUrl: resolveNotebookSourceUrl(req.sourceUrl, sender, activePageUrl),
              sourceTitle: req.sourceTitle,
              dissection: structured.dissection,
              extensions: structured.extensions,
            });
            savedSentence = res.entry;
            deduplicated = res.deduplicated;
          }

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredSentence: structured,
              savedSentence,
              deduplicated,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'FOLLOW_UP') {
          activeKind = 'FOLLOW_UP';
          activePageUrl = resolveStreamPageUrl(req.sourceUrl);
          activePageTitle = req.sourceTitle;

          const messages = buildFollowUpMessages({
            mode: req.mode,
            targetText: req.targetText,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
            history: req.history,
            question: req.question,
          });
          let full = '';
          const { usage } = await getPrimaryClient().streamChatWithUsage(messages, {
            signal,
            temperature: 0.4,
            onDelta: (delta) => {
              full += delta;
              safePost({ type: 'DELTA', prose: full });
            },
          });

          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: activeProvider,
            customPricing: activeCustomPricing,
            kind: 'FOLLOW_UP',
            usage,
          });
          settledUsage = persisted;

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

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: full,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'GENERATE_PUZZLE') {
          activeKind = 'GENERATE_PUZZLE';
          activePageUrl = '';
          activePageTitle = '安静书房';

          const messages = buildSentencePuzzleMessages(req.sentence, req.puzzleType);
          const { text: raw, usage } = await getPrimaryClient().streamChatWithUsage(messages, {
            signal,
            temperature: 0.45,
          });
          const puzzle = parseSentencePuzzle(raw, req.sentence.id);
          if (!puzzle) {
            const persisted = await persistUsage({
              pageUrl: activePageUrl,
              pageTitle: activePageTitle,
              provider: activeProvider,
              customPricing: activeCustomPricing,
              kind: 'GENERATE_PUZZLE',
              usage,
              partialOrFailed: true,
            });
            settledUsage = persisted;
            if (disconnected || signal.aborted) return;
            safePost({
              type: 'ERROR',
              error: '本次生成的题目格式略有偏差，请点击“换一道题”重新生成。',
              code: 'PARSE_ERROR',
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            });
            return;
          }

          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: activeProvider,
            customPricing: activeCustomPricing,
            kind: 'GENERATE_PUZZLE',
            usage,
          });
          settledUsage = persisted;

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: raw,
              puzzle,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'IMITATION_FEEDBACK') {
          activeKind = 'IMITATION_FEEDBACK';
          activePageUrl = '';
          activePageTitle = '安静书房';

          const messages = buildImitationFeedbackMessages(req.sentence, req.userImitation);
          let full = '';
          const { usage } = await getPrimaryClient().streamChatWithUsage(messages, {
            signal,
            temperature: 0.4,
            onDelta: (delta) => {
              full += delta;
              safePost({ type: 'DELTA', prose: full });
            },
          });

          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: activeProvider,
            customPricing: activeCustomPricing,
            kind: 'IMITATION_FEEDBACK',
            usage,
          });
          settledUsage = persisted;

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: full,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'TRANSLATE_BATCH') {
          const translationProvider =
            settings.fastTranslationProvider ?? settings.primaryProvider;
          const requestedStyle: TranslationStyle =
            req.translationStyle ?? settings.translationStyle;
          activeKind = 'TRANSLATE_BATCH';
          activeProvider = translationProvider;
          const strictPageBinding = req.expectedPageUrl !== undefined;
          activePageUrl = resolveAuthoritativePageUrl(req.pageUrl, sender, strictPageBinding);
          activePageTitle = req.pageTitle;
          const pageUrl = activePageUrl;

          // Branch A: Worker-enforced 0-call auto-restore (constructs zero LLM clients)
          if (req.cacheOnly) {
            const lookup = await getPageScopedCachedTranslations({
              pageUrl,
              provider: { ...translationProvider, translationStyle: requestedStyle },
              texts: req.texts,
              legacyTexts: req.legacyTexts,
              restrictToPageKeys: true,
            }).catch(() => ({
              translations: {} as Record<number, string>,
              markupFormats: {} as Record<number, TranslationMarkupFormat | undefined>,
              hitKeys: [] as string[],
              hitCount: 0,
              matchesActiveProvider: false,
            }));

            if (signal.aborted || disconnected) return;

            const finalTranslations: string[] = new Array(req.texts.length).fill('');
            const finalMarkupFormats: Array<TranslationMarkupFormat | undefined> = new Array(
              req.texts.length,
            ).fill(undefined);
            for (let i = 0; i < req.texts.length; i++) {
              const cached = lookup.translations[i];
              if (cached) {
                const fmt = lookup.markupFormats[i];
                finalTranslations[i] = cached;
                finalMarkupFormats[i] = fmt;
                safePost({
                  type: 'BATCH_PROGRESS',
                  index: i,
                  text: cached,
                  done: true,
                  markupFormat: fmt,
                });
              }
            }

            let usage: UsageLogEntry | undefined;
            let usagePersisted: boolean | undefined;
            if (lookup.hitCount > 0) {
              const persisted = await persistUsage({
                pageUrl,
                pageTitle: req.pageTitle,
                provider: translationProvider,
                customPricing: activeCustomPricing,
                kind: 'TRANSLATE_BATCH',
                usage: ZERO_API_USAGE,
                cacheHitCount: lookup.hitCount,
                savedEstimatedTokens: computeSavedEstimatedTokens(
                  req.texts,
                  lookup.translations,
                ),
              });
              usage = persisted.entry;
              usagePersisted = persisted.persisted;
              settledUsage = persisted;
            }

            if (signal.aborted || disconnected) return;

            safePost({
              type: 'DONE',
              payload: {
                fullProse: '',
                translations: finalTranslations,
                translationMarkupFormats: finalMarkupFormats,
                ...(usage !== undefined ? { usage, usagePersisted } : {}),
              },
            });
            return;
          }

          // Branch B: Live / forced retranslate
          const prepared = await prepareBatchTranslation({
            texts: req.texts,
            legacyTexts: req.legacyTexts,
            pageUrl,
            provider: translationProvider,
            translationStyle: req.translationStyle,
            bypassCache: Boolean(req.bypassCache),
            expectedPageUrl: req.expectedPageUrl,
            expectedProviderFingerprint: req.expectedProviderFingerprint,
            expectedProfileGeneration: req.expectedProfileGeneration,
            signal,
          });
          if (!prepared || signal.aborted || disconnected) return;

          if (prepared.rejectedCode) {
            safePost({
              type: 'ERROR',
              code: prepared.rejectedCode,
              error: prepared.rejectedError ?? '当前翻译配置已变更，请重试。',
            });
            return;
          }

          const {
            epochSnap,
            translationStyle,
            cachedMap,
            markupFormats,
            hitKeys,
            hitCount,
            savedEstimatedTokens,
            finalTranslations,
            finalMarkupFormats,
            missingIndices,
            missingTexts,
            missingLegacyTexts,
          } = prepared;

          activeCacheHitCount = hitCount;
          activeSavedEstimatedTokens = savedEstimatedTokens;

          for (let i = 0; i < req.texts.length; i++) {
            const cached = cachedMap[i];
            if (cached) {
              safePost({
                type: 'BATCH_PROGRESS',
                index: i,
                text: cached,
                done: true,
                markupFormat: markupFormats[i],
              });
            }
          }

          if (missingTexts.length === 0) {
            if (hitKeys.length > 0) {
              await commitBatchCache({
                pageUrl,
                pageTitle: req.pageTitle,
                provider: translationProvider,
                translationStyle,
                hitKeys,
                newEntries: [],
                bypassCache: false,
                epochSnap,
              });
            }

            const persisted = await persistUsage({
              pageUrl,
              pageTitle: req.pageTitle,
              provider: translationProvider,
              customPricing: activeCustomPricing,
              kind: 'TRANSLATE_BATCH',
              usage: ZERO_API_USAGE,
              cacheHitCount: hitCount,
              savedEstimatedTokens: activeSavedEstimatedTokens,
            });
            settledUsage = persisted;

            if (signal.aborted || disconnected) return;

            safePost({
              type: 'DONE',
              payload: {
                fullProse: '',
                translations: finalTranslations,
                translationMarkupFormats: finalMarkupFormats,
                usage: persisted.entry,
                usagePersisted: persisted.persisted,
              },
            });
            return;
          }

          const translationClient = createLlmClient(translationProvider);
          const emittedCompleted = new Set<number>();
          const lastPartialByLocal = new Map<number, string>();
          let raw = '';
          const effectiveContextBefore = buildEffectiveBatchContext(
            req.contextBefore,
            req.texts,
            missingIndices,
            cachedMap,
          );

          const { text: fullRaw, usage } = await translationClient.streamChatWithUsage(
            buildSectionedBatchMessages(
              missingTexts,
              req.pageTitle,
              translationStyle,
              effectiveContextBefore,
            ),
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
                    finalMarkupFormats[origIdx] = 'v1-hl';
                    safePost({
                      type: 'BATCH_PROGRESS',
                      index: origIdx,
                      text,
                      done: true,
                      markupFormat: 'v1-hl',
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
                      markupFormat: 'v1-hl',
                    });
                  }
                }
              },
            },
          );

          const finalMap = finalizeSectionedTranslationStream(fullRaw, missingTexts.length);
          const newlyTranslated: Array<{
            sourceText: string;
            translation: string;
            legacyText?: string;
          }> = [];

          for (let localIdx = 0; localIdx < missingTexts.length; localIdx++) {
            const text = finalMap[localIdx];
            if (!text) continue;
            const origIdx = missingIndices[localIdx];
            finalTranslations[origIdx] = text;
            finalMarkupFormats[origIdx] = 'v1-hl';
            const legacyText = missingLegacyTexts?.[localIdx] ?? req.legacyTexts?.[origIdx];
            newlyTranslated.push({
              sourceText: missingTexts[localIdx],
              translation: text,
              ...(legacyText !== undefined ? { legacyText } : {}),
            });
            if (!emittedCompleted.has(localIdx)) {
              emittedCompleted.add(localIdx);
              safePost({
                type: 'BATCH_PROGRESS',
                index: origIdx,
                text,
                done: true,
                markupFormat: 'v1-hl',
              });
            }
          }

          // Always persist spent tokens before emitting DONE, even if epoch changed
          const persisted = await persistUsage({
            pageUrl,
            pageTitle: req.pageTitle,
            provider: translationProvider,
            customPricing: activeCustomPricing,
            kind: 'TRANSLATE_BATCH',
            usage,
            cacheHitCount: hitCount,
            savedEstimatedTokens: activeSavedEstimatedTokens,
          });
          settledUsage = persisted;

          if (!signal.aborted && !disconnected) {
            await commitBatchCache({
              pageUrl,
              pageTitle: req.pageTitle,
              provider: translationProvider,
              translationStyle,
              hitKeys,
              newEntries: newlyTranslated,
              bypassCache: Boolean(req.bypassCache),
              epochSnap,
            });
          }

          if (signal.aborted || disconnected) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: fullRaw,
              translations: finalTranslations,
              translationMarkupFormats: finalMarkupFormats,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }

        if (req.kind === 'QUICK_TRANSLATE') {
          const translationProvider =
            settings.fastTranslationProvider ?? settings.primaryProvider;
          const translationStyle: TranslationStyle =
            req.translationStyle ?? settings.translationStyle;
          activeKind = 'QUICK_TRANSLATE';
          activeProvider = translationProvider;
          activePageUrl = resolveStreamPageUrl(req.sourceUrl);
          activePageTitle = req.sourceTitle;

          const translationClient = createLlmClient(translationProvider);
          const messages = buildQuickTranslateMessages({
            text: req.text,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
            translationStyle,
          });
          let full = '';
          let lastEmittedQuick = '';
          const { usage } = await translationClient.streamChatWithUsage(messages, {
            signal,
            temperature: 0.2,
            onDelta: (delta) => {
              full += delta;
              const nextProse = stripQuickTranslateWrappers(full, { streaming: true });
              if (nextProse && nextProse !== lastEmittedQuick) {
                lastEmittedQuick = nextProse;
                safePost({ type: 'DELTA', prose: nextProse });
              }
            },
          });

          const cleanedProse = stripQuickTranslateWrappers(full, { streaming: false });
          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: translationProvider,
            customPricing: activeCustomPricing,
            kind: 'QUICK_TRANSLATE',
            usage,
          });
          settledUsage = persisted;

          if (disconnected || signal.aborted) return;

          safePost({
            type: 'DONE',
            payload: {
              fullProse: cleanedProse,
              usage: persisted.entry,
              usagePersisted: persisted.persisted,
            },
          });
          return;
        }
      } catch (err) {
        let errorUsage: UsageLogEntry | undefined = settledUsage?.entry;
        let errorUsagePersisted: boolean | undefined = settledUsage?.persisted;

        if (!settledUsage && activeProvider) {
          if (err instanceof LlmError && err.partialUsage) {
            const persisted = await persistUsage({
              pageUrl: activePageUrl,
              pageTitle: activePageTitle,
              provider: activeProvider,
              customPricing: activeCustomPricing,
              kind: activeKind,
              usage: err.partialUsage,
              cacheHitCount: activeCacheHitCount,
              savedEstimatedTokens: activeSavedEstimatedTokens,
              partialOrFailed: true,
            });
            errorUsage = persisted.entry;
            errorUsagePersisted = persisted.persisted;
          } else if (activeCacheHitCount > 0) {
            // Even if live inference failed pre-acceptance (e.g. 401/429), persist already-served cache hits
            const persisted = await persistUsage({
              pageUrl: activePageUrl,
              pageTitle: activePageTitle,
              provider: activeProvider,
              customPricing: activeCustomPricing,
              kind: activeKind,
              usage: ZERO_API_USAGE,
              cacheHitCount: activeCacheHitCount,
              savedEstimatedTokens: activeSavedEstimatedTokens,
              partialOrFailed: true,
            });
            errorUsage = persisted.entry;
            errorUsagePersisted = persisted.persisted;
          }
        }

        if (
          disconnected ||
          signal.aborted ||
          (err instanceof LlmError && err.code === 'ABORTED')
        ) {
          return;
        }

        const code = err instanceof LlmError ? err.code : 'PROVIDER_ERROR';
        const message = err instanceof Error ? err.message : String(err);
        safePost({
          type: 'ERROR',
          error: message,
          code,
          ...(errorUsage !== undefined
            ? { usage: errorUsage, usagePersisted: errorUsagePersisted }
            : {}),
        });
      }
    })();
  });
}
