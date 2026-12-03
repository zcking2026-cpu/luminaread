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
import type {
  StreamEvent,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
} from '../shared/types/messages';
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
import { makeProviderFingerprint } from '../shared/utils/url';
import { validateStreamRequest } from '../shared/validation/runtime-schemas';
import { sanitizeHttpUrl } from '../shared/validation/url-security';
import type { UsageLogEntry, UsageRequestKind } from '../shared/types/usage';
import { getPageScopedCachedTranslations } from '../storage/page-state-repo';
import { appendSentenceFollowUp, upsertSentence } from '../storage/sentence-repo';
import {
  loadPublicSettings,
  makePublicProviderFingerprint,
  resolveRuntimeProviderConfig,
} from '../storage/settings-store';
import { appendWordFollowUp, upsertWordSense } from '../storage/word-repo';
import { commitBatchCache, prepareBatchTranslation } from './batch-cache';
import { buildEffectiveBatchContext } from './batch-context';
import { acquireLlmSlot } from './concurrency';
import { ensureDnrReady } from './dnr';
import {
  classifySender,
  isDocumentCurrentForTab,
  issueFollowUpWriteToken,
  issueUndoToken,
  resolveAuthoritativePageUrl,
  resolveNotebookSourceUrl,
  verifyContentPageBinding,
  verifyFollowUpWriteToken,
} from './trust';
import {
  computeSavedEstimatedTokens,
  persistUsage,
  ZERO_API_USAGE,
} from './usage-accounting';

export const STREAM_PORT_NAME = 'luminaread-stream';

const TASK_CANCELLED_MESSAGE = '当前任务因权限变更或标签页状态变化已取消。';

interface ActivePortRequestState {
  token: number;
  callerCancelled: boolean;
  controller: AbortController;
}

export function attachStreamPort(port: chrome.runtime.Port): void {
  const sender = port.sender;
  const ctx = classifySender(sender);
  if (ctx.kind === 'untrusted') {
    try {
      port.postMessage({
        type: 'ERROR',
        code: 'FORBIDDEN',
        error: '无权连接流式通道。',
      } satisfies StreamEvent);
    } catch {
      // Ignore post failure on already-closed port
    }
    try {
      port.disconnect();
    } catch {
      // Ignore disconnect failure
    }
    return;
  }

  const isTrusted = ctx.kind === 'popup' || ctx.kind === 'study';
  const senderTabId = ctx.kind === 'popup' ? undefined : ctx.tabId;

  let activeRequestToken = 0;
  let activeRequestState: ActivePortRequestState | null = null;
  let slotRelease: (() => void) | null = null;
  let disconnected = false;

  const releaseActiveSlot = () => {
    if (slotRelease) {
      const fn = slotRelease;
      slotRelease = null;
      fn();
    }
  };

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
    if (activeRequestState) {
      activeRequestState.callerCancelled = true;
      activeRequestState.controller.abort();
    }
    releaseActiveSlot();
  });

  port.onMessage.addListener((rawMsg: unknown) => {
    if (activeRequestState) {
      activeRequestState.callerCancelled = true;
      activeRequestState.controller.abort();
      activeRequestState = null;
    }
    releaseActiveSlot();

    let validated: ReturnType<typeof validateStreamRequest>;
    try {
      validated = validateStreamRequest(rawMsg);
    } catch {
      safePost({
        type: 'ERROR',
        code: 'INVALID_PAYLOAD',
        error: '流式请求格式无效。',
      });
      return;
    }

    if (!validated.ok) {
      safePost({
        type: 'ERROR',
        code: validated.code,
        error: validated.error,
      });
      return;
    }

    const req = validated.value;
    const myRequestToken = ++activeRequestToken;
    const currentController = new AbortController();
    const myRequestState: ActivePortRequestState = {
      token: myRequestToken,
      callerCancelled: false,
      controller: currentController,
    };
    activeRequestState = myRequestState;
    const signal = currentController.signal;

    void (async () => {
      let activeKind: UsageRequestKind = req.kind;
      let activeProvider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> | null = null;
      let activeCustomPricing: Settings['customModelPricing'] = {};
      let activePageUrl = '';
      let activePageTitle = '';
      let activeCacheHitCount = 0;
      let activeSavedEstimatedTokens = 0;
      let settledUsage: { entry: UsageLogEntry; persisted: boolean } | null = null;
      let mySlotRelease: (() => void) | null = null;
      let terminalEmitted = false;

      const emitTerminal = (event: StreamEvent): void => {
        if (terminalEmitted) return;
        terminalEmitted = true;
        safePost(event);
      };

      const emitExternalCancelIfNeeded = (usageInfo?: {
        usage: UsageLogEntry;
        usagePersisted: boolean;
      }): void => {
        if (
          !disconnected &&
          !myRequestState.callerCancelled &&
          activeRequestState?.token === myRequestToken
        ) {
          emitTerminal({
            type: 'ERROR',
            code: 'TASK_CANCELLED',
            error: TASK_CANCELLED_MESSAGE,
            ...(usageInfo
              ? { usage: usageInfo.usage, usagePersisted: usageInfo.usagePersisted }
              : {}),
          });
        }
      };

      const abortEarly = (usageInfo?: {
        usage: UsageLogEntry;
        usagePersisted: boolean;
      }): boolean => {
        if (!disconnected && !signal.aborted) return false;
        if (signal.aborted) {
          emitExternalCancelIfNeeded(usageInfo);
        }
        return true;
      };

      const acquireStreamSlot = (provider: ProviderConfig): boolean => {
        if (abortEarly()) return false;
        const providerOrigin = new URL(provider.baseUrl).origin;
        const slot = acquireLlmSlot({
          kind: 'stream',
          tabId: senderTabId,
          origin: providerOrigin,
          controller: currentController,
        });
        if (!slot.ok) {
          emitTerminal({
            type: 'ERROR',
            code: slot.code,
            error: slot.error,
          });
          return false;
        }
        mySlotRelease = slot.release;
        if (activeRequestState?.token === myRequestToken) {
          slotRelease = slot.release;
        }
        return true;
      };

      const resolveLiveProvider = async (
        slotName: 'primary' | 'fast',
      ): Promise<ProviderConfig | null> => {
        const resolved = await resolveRuntimeProviderConfig(slotName);
        if (abortEarly()) return null;
        if (!resolved.ok) {
          emitTerminal({
            type: 'ERROR',
            code: resolved.code,
            error: resolved.error,
          });
          return null;
        }
        if (!resolved.provider) {
          emitTerminal({
            type: 'ERROR',
            code: 'MISSING_CONFIG',
            error: '请先在“安静书房 → 模型设置”中配置模型接口。',
          });
          return null;
        }
        return resolved.provider;
      };

      try {
        // 1. Surface permission checks
        if (
          (req.kind === 'GENERATE_PUZZLE' || req.kind === 'IMITATION_FEEDBACK') &&
          !isTrusted
        ) {
          emitTerminal({
            type: 'ERROR',
            code: 'FORBIDDEN',
            error: '无权从网页上下文调用书房出题或仿写接口。',
          });
          return;
        }

        // 2. Content-script document/page/capability-token guards BEFORE any branch or LLM work
        let contentBoundBatchUrl = '';
        if (ctx.kind === 'content') {
          if (req.kind === 'TRANSLATE_BATCH') {
            const binding = await verifyContentPageBinding(
              ctx,
              req.expectedPageUrl ?? req.pageUrl,
            );
            if (abortEarly()) return;
            if (!binding.ok) {
              emitTerminal({
                type: 'ERROR',
                code: binding.code,
                error: binding.error,
              });
              return;
            }
            contentBoundBatchUrl = binding.pageUrl;
          } else {
            const docCurrent = await isDocumentCurrentForTab(ctx.tabId, ctx.documentId);
            if (abortEarly()) return;
            if (!docCurrent) {
              emitTerminal({
                type: 'ERROR',
                code: 'STALE_DOCUMENT',
                error: '当前页面文档已过期，请刷新页面后重试。',
              });
              return;
            }
            if (req.kind === 'FOLLOW_UP' && (req.savedWordId || req.savedSentenceId)) {
              const tokenValid = await verifyFollowUpWriteToken(req.followUpWriteToken ?? '', {
                tabId: ctx.tabId,
                documentId: ctx.documentId,
                targetKind: req.savedWordId ? 'word' : 'sentence',
                targetId: (req.savedWordId ?? req.savedSentenceId)!,
                ...(req.savedWordId ? { senseId: req.savedSenseId } : {}),
              });
              if (abortEarly()) return;
              if (!tokenValid) {
                emitTerminal({
                  type: 'ERROR',
                  code: 'FORBIDDEN',
                  error: '缺少有效的追问写入凭证。',
                });
                return;
              }
            }
          }
        }

        // 3. Immediate short-circuit for empty TRANSLATE_BATCH before loading settings or creating any LLM client
        if (req.kind === 'TRANSLATE_BATCH' && req.texts.length === 0) {
          if (abortEarly()) return;
          emitTerminal({
            type: 'DONE',
            payload: { fullProse: '', translations: [] },
          });
          return;
        }

        const pub = await loadPublicSettings();
        if (abortEarly()) return;
        activeCustomPricing = pub.customModelPricing;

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

          const primaryProvider = await resolveLiveProvider('primary');
          if (!primaryProvider) return;
          activeProvider = primaryProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(primaryProvider)) return;

          const primaryClient = createLlmClient(primaryProvider);
          const messages = buildWordContextMessages({
            word: req.word,
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
            signal,
            temperature: 0.3,
            onDelta: emitProseDelta,
          });

          // Persist completed inference before notebook autosave so autosave errors never drop spent usage
          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: primaryProvider,
            customPricing: activeCustomPricing,
            kind: 'WORD_LOOKUP',
            usage,
          });
          settledUsage = persisted;
          const persistedUsageInfo = { usage: persisted.entry, usagePersisted: persisted.persisted };
          if (abortEarly(persistedUsageInfo)) return;

          const { prose, structured } = parseWordAnalysis(fullRaw, req.word);
          const shouldAutoSave = req.autoSave ?? pub.autoSaveLookups;

          let savedWord;
          let savedSense;
          let tabWordReceipt: TabWordSaveReceipt | undefined;
          let followUpWriteToken: string | undefined;
          let deduplicated = false;

          if (shouldAutoSave && structured) {
            const safeSourceUrl =
              sanitizeHttpUrl(resolveNotebookSourceUrl(req.sourceUrl, sender, activePageUrl)) ?? '';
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
              sourceUrl: safeSourceUrl,
              sourceTitle: req.sourceTitle,
            });
            deduplicated = res.deduplicated;
            if (ctx.kind === 'content') {
              const undoToken = !res.deduplicated
                ? await issueUndoToken({
                    tabId: ctx.tabId,
                    documentId: ctx.documentId,
                    targetKind: 'word',
                    targetId: res.word.id,
                    senseId: res.sense.senseId,
                  })
                : undefined;
              followUpWriteToken = await issueFollowUpWriteToken({
                tabId: ctx.tabId,
                documentId: ctx.documentId,
                targetKind: 'word',
                targetId: res.word.id,
                senseId: res.sense.senseId,
              });
              tabWordReceipt = {
                wordId: res.word.id,
                senseId: res.sense.senseId,
                displayWord: res.word.displayWord,
                contextMeaning: res.sense.contextMeaning,
                masteryLevel: res.sense.masteryLevel,
                deduplicated: res.deduplicated,
                ...(undoToken !== undefined ? { undoToken } : {}),
                followUpWriteToken,
              };
            } else {
              savedWord = res.word;
              savedSense = res.sense;
            }
          }

          if (abortEarly(persistedUsageInfo)) return;

          emitTerminal({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredWord: structured,
              ...(isTrusted ? { savedWord, savedSense } : {}),
              ...(tabWordReceipt !== undefined ? { tabWordReceipt } : {}),
              ...(followUpWriteToken !== undefined ? { followUpWriteToken } : {}),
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

          const primaryProvider = await resolveLiveProvider('primary');
          if (!primaryProvider) return;
          activeProvider = primaryProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(primaryProvider)) return;

          const primaryClient = createLlmClient(primaryProvider);
          const messages = buildSentenceDissectionMessages({
            sentence: req.sentence,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
          });
          const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
            signal,
            temperature: 0.3,
            onDelta: emitProseDelta,
          });

          const persisted = await persistUsage({
            pageUrl: activePageUrl,
            pageTitle: activePageTitle,
            provider: primaryProvider,
            customPricing: activeCustomPricing,
            kind: 'SENTENCE_DISSECT',
            usage,
          });
          settledUsage = persisted;
          const persistedUsageInfo = { usage: persisted.entry, usagePersisted: persisted.persisted };
          if (abortEarly(persistedUsageInfo)) return;

          const { prose, structured } = parseSentenceAnalysis(fullRaw);
          const shouldAutoSave = req.autoSave ?? pub.autoSaveLookups;

          let savedSentence;
          let tabSentenceReceipt: TabSentenceSaveReceipt | undefined;
          let followUpWriteToken: string | undefined;
          let deduplicated = false;

          if (shouldAutoSave && structured) {
            const safeSourceUrl =
              sanitizeHttpUrl(resolveNotebookSourceUrl(req.sourceUrl, sender, activePageUrl)) ?? '';
            const res = await upsertSentence({
              sentence: req.sentence,
              translation: structured.translation,
              surroundingParagraph: req.paragraph,
              sourceUrl: safeSourceUrl,
              sourceTitle: req.sourceTitle,
              dissection: structured.dissection,
              extensions: structured.extensions,
            });
            deduplicated = res.deduplicated;
            if (ctx.kind === 'content') {
              const undoToken = !res.deduplicated
                ? await issueUndoToken({
                    tabId: ctx.tabId,
                    documentId: ctx.documentId,
                    targetKind: 'sentence',
                    targetId: res.entry.id,
                  })
                : undefined;
              followUpWriteToken = await issueFollowUpWriteToken({
                tabId: ctx.tabId,
                documentId: ctx.documentId,
                targetKind: 'sentence',
                targetId: res.entry.id,
              });
              tabSentenceReceipt = {
                sentenceId: res.entry.id,
                deduplicated: res.deduplicated,
                ...(undoToken !== undefined ? { undoToken } : {}),
                followUpWriteToken,
              };
            } else {
              savedSentence = res.entry;
            }
          }

          if (abortEarly(persistedUsageInfo)) return;

          emitTerminal({
            type: 'DONE',
            payload: {
              fullProse: prose,
              structuredSentence: structured,
              ...(isTrusted ? { savedSentence } : {}),
              ...(tabSentenceReceipt !== undefined ? { tabSentenceReceipt } : {}),
              ...(followUpWriteToken !== undefined ? { followUpWriteToken } : {}),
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

          const primaryProvider = await resolveLiveProvider('primary');
          if (!primaryProvider) return;
          activeProvider = primaryProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(primaryProvider)) return;

          const primaryClient = createLlmClient(primaryProvider);
          const messages = buildFollowUpMessages({
            mode: req.mode,
            targetText: req.targetText,
            paragraph: req.paragraph,
            sourceTitle: req.sourceTitle,
            history: req.history,
            question: req.question,
          });
          let full = '';
          const { usage } = await primaryClient.streamChatWithUsage(messages, {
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
            provider: primaryProvider,
            customPricing: activeCustomPricing,
            kind: 'FOLLOW_UP',
            usage,
          });
          settledUsage = persisted;
          const persistedUsageInfo = { usage: persisted.entry, usagePersisted: persisted.persisted };
          if (abortEarly(persistedUsageInfo)) return;

          const now = Date.now();
          const pair = [
            { role: 'user' as const, content: req.question, createdAt: now },
            { role: 'assistant' as const, content: full, createdAt: now + 1 },
          ];
          if (req.savedWordId && req.savedSenseId) {
            await appendWordFollowUp(req.savedWordId, req.savedSenseId, pair).catch(() => {});
          } else if (!req.savedWordId && req.savedSentenceId) {
            await appendSentenceFollowUp(req.savedSentenceId, pair).catch(() => {});
          }

          if (abortEarly(persistedUsageInfo)) return;

          emitTerminal({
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

          const primaryProvider = await resolveLiveProvider('primary');
          if (!primaryProvider) return;
          activeProvider = primaryProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(primaryProvider)) return;

          const primaryClient = createLlmClient(primaryProvider);
          const messages = buildSentencePuzzleMessages(req.sentence, req.puzzleType);
          const { text: raw, usage } = await primaryClient.streamChatWithUsage(messages, {
            signal,
            temperature: 0.45,
          });
          const puzzle = parseSentencePuzzle(raw, req.sentence.id);
          if (!puzzle) {
            const persisted = await persistUsage({
              pageUrl: activePageUrl,
              pageTitle: activePageTitle,
              provider: primaryProvider,
              customPricing: activeCustomPricing,
              kind: 'GENERATE_PUZZLE',
              usage,
              partialOrFailed: true,
            });
            settledUsage = persisted;
            if (abortEarly({ usage: persisted.entry, usagePersisted: persisted.persisted })) {
              return;
            }
            emitTerminal({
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
            provider: primaryProvider,
            customPricing: activeCustomPricing,
            kind: 'GENERATE_PUZZLE',
            usage,
          });
          settledUsage = persisted;

          if (abortEarly({ usage: persisted.entry, usagePersisted: persisted.persisted })) {
            return;
          }

          emitTerminal({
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

          const primaryProvider = await resolveLiveProvider('primary');
          if (!primaryProvider) return;
          activeProvider = primaryProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(primaryProvider)) return;

          const primaryClient = createLlmClient(primaryProvider);
          const messages = buildImitationFeedbackMessages(req.sentence, req.userImitation);
          let full = '';
          const { usage } = await primaryClient.streamChatWithUsage(messages, {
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
            provider: primaryProvider,
            customPricing: activeCustomPricing,
            kind: 'IMITATION_FEEDBACK',
            usage,
          });
          settledUsage = persisted;

          if (abortEarly({ usage: persisted.entry, usagePersisted: persisted.persisted })) {
            return;
          }

          emitTerminal({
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
          const requestedStyle: TranslationStyle = req.translationStyle ?? pub.translationStyle;
          activeKind = 'TRANSLATE_BATCH';
          const strictPageBinding = req.expectedPageUrl !== undefined;
          activePageUrl =
            ctx.kind === 'content'
              ? contentBoundBatchUrl
              : resolveAuthoritativePageUrl(req.pageUrl, sender, strictPageBinding);
          activePageTitle = req.pageTitle;
          const pageUrl = activePageUrl;

          // Branch A: Worker-enforced 0-call auto-restore (no secret vault read, no LLM slot, no LLM client)
          if (req.cacheOnly) {
            const pubTranslationProvider = pub.fastTranslationProvider ?? pub.primaryProvider;
            activeProvider = pubTranslationProvider;

            if (
              req.expectedProviderFingerprint !== undefined ||
              req.expectedProfileGeneration !== undefined
            ) {
              const canonicalFp = makeProviderFingerprint(pubTranslationProvider);
              const publicFp = makePublicProviderFingerprint(pubTranslationProvider);
              const fpMatches =
                req.expectedProviderFingerprint === undefined ||
                req.expectedProviderFingerprint === canonicalFp ||
                req.expectedProviderFingerprint === publicFp;
              const genMatches =
                req.expectedProfileGeneration === undefined ||
                req.expectedProfileGeneration === pub.profileGeneration;
              if (!fpMatches || !genMatches) {
                emitTerminal({
                  type: 'ERROR',
                  code: 'PROFILE_MISMATCH',
                  error: '当前翻译配置已变更，请重试。',
                });
                return;
              }
            }

            const lookup = await getPageScopedCachedTranslations({
              pageUrl,
              provider: { ...pubTranslationProvider, translationStyle: requestedStyle },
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

            if (abortEarly()) return;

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
                provider: pubTranslationProvider,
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

            if (
              abortEarly(
                usage !== undefined && usagePersisted !== undefined
                  ? { usage, usagePersisted }
                  : undefined,
              )
            ) {
              return;
            }

            emitTerminal({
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
          const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
          const translationProvider = await resolveLiveProvider(slotName);
          if (!translationProvider) return;
          activeProvider = translationProvider;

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
          if (abortEarly()) return;
          if (!prepared) {
            emitExternalCancelIfNeeded();
            return;
          }

          if (prepared.rejectedCode) {
            emitTerminal({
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

          if (missingTexts.length === 0) {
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

            if (abortEarly({ usage: persisted.entry, usagePersisted: persisted.persisted })) {
              return;
            }

            emitTerminal({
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

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(translationProvider)) return;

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
          const persistedUsageInfo = { usage: persisted.entry, usagePersisted: persisted.persisted };
          if (abortEarly(persistedUsageInfo)) return;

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

          if (abortEarly(persistedUsageInfo)) return;

          emitTerminal({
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
          const translationStyle: TranslationStyle = req.translationStyle ?? pub.translationStyle;
          activeKind = 'QUICK_TRANSLATE';
          activePageUrl = resolveStreamPageUrl(req.sourceUrl);
          activePageTitle = req.sourceTitle;

          const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
          const translationProvider = await resolveLiveProvider(slotName);
          if (!translationProvider) return;
          activeProvider = translationProvider;

          await ensureDnrReady(loadPublicSettings);
          if (!acquireStreamSlot(translationProvider)) return;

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

          if (abortEarly({ usage: persisted.entry, usagePersisted: persisted.persisted })) {
            return;
          }

          emitTerminal({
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
          myRequestState.callerCancelled ||
          activeRequestState?.token !== myRequestToken
        ) {
          return;
        }

        const usageInfo =
          errorUsage !== undefined && errorUsagePersisted !== undefined
            ? { usage: errorUsage, usagePersisted: errorUsagePersisted }
            : undefined;

        if (signal.aborted || (err instanceof LlmError && err.code === 'ABORTED')) {
          emitExternalCancelIfNeeded(usageInfo);
          return;
        }

        const code =
          err instanceof LlmError
            ? err.code
            : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : 'PROVIDER_ERROR';
        const message = err instanceof Error ? err.message : String(err);
        emitTerminal({
          type: 'ERROR',
          error: message,
          code,
          ...(usageInfo ? usageInfo : {}),
        });
      } finally {
        if (activeRequestState?.token === myRequestToken) {
          activeRequestState = null;
        }
        if (mySlotRelease) {
          const fn = mySlotRelease;
          mySlotRelease = null;
          if (slotRelease === fn) {
            slotRelease = null;
          }
          fn();
        }
      }
    })();
  });
}
