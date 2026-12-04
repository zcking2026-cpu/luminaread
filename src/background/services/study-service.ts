import { createLlmClient, extractUsageBreakdown } from '../../llm/client';
import {
  buildArticleSummaryMessages,
  buildFollowUpMessages,
  buildImitationFeedbackMessages,
  buildSentenceDissectionMessages,
  buildSentencePuzzleMessages,
  buildWordContextMessages,
} from '../../llm/prompts';
import type { LlmAttemptLifecycle, LlmFinishReason, RawUsage } from '../../llm/types';
import type {
  GlossaryDomain,
  GlossaryScope,
  UserGlossaryEntry,
} from '../../shared/types/context';
import type { ImitationRecord } from '../../shared/types/learning';
import type {
  ArticleExcerptManifestItem,
  ParsedWordPayload,
  RuntimeRequest,
  RuntimeResponse,
  StreamRequest,
  StudyTabHash,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
} from '../../shared/types/messages';
import type { PublicSettings } from '../../shared/types/settings';
import type { SentencePuzzle } from '../../shared/types/puzzle';
import { normalizeGlossaryTerm } from '../../shared/utils/glossary';
import {
  MAX_META_JSON_CHARS,
  parseFollowUpMeta,
  parseImitationFeedbackMeta,
  parseSentenceAnalysis,
  parseSentencePuzzle,
  parseWordAnalysis,
  splitStreamProseAndMeta,
} from '../../shared/utils/stream-parser';
import { normalizeLemma } from '../../shared/utils/text';
import { MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS } from '../../shared/validation/limits';
import { sanitizeBoundedProse } from '../../shared/validation/llm-output-schemas';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import { listUserGlossaryEntries } from '../../storage/glossary-repo';
import { saveSentenceImitation, saveSentencePuzzle } from '../../storage/learning-repo';
import { appendSentenceFollowUp, upsertSentence } from '../../storage/sentence-repo';
import { loadPublicSettings } from '../../storage/settings-store';
import { appendWordFollowUp, upsertWordSense } from '../../storage/word-repo';
import { resolveAttemptPersistMeta } from '../budget-guard';
import { ensureDnrReady } from '../dnr';
import { routeModelForTask } from '../model-router';
import { resolveNotebookSourceUrl, verifyContentPageBinding } from '../trust';
import { persistUsage } from '../usage-accounting';
import {
  issueContentSaveTokens,
  requireContentDocCurrent,
  type ServiceContext,
  type StreamSessionContext,
} from './page-scope';

export type StudyRuntimeRequest = Extract<RuntimeRequest, { type: 'OPEN_STUDY_TAB' }>;

export type StudyStreamRequest = Extract<
  StreamRequest,
  {
    kind:
      | 'WORD_LOOKUP'
      | 'SENTENCE_DISSECT'
      | 'FOLLOW_UP'
      | 'SUMMARIZE_ARTICLE'
      | 'GENERATE_PUZZLE'
      | 'IMITATION_FEEDBACK';
  }
>;

const OPEN_STUDY_TAB_THROTTLE_MS = 1000;
const openStudyTabLastAtByTab = new Map<number, number>();

export function clearStudyTabThrottle(tabId: number): void {
  openStudyTabLastAtByTab.delete(tabId);
}

export function resetStudyTabThrottleForTest(): void {
  openStudyTabLastAtByTab.clear();
}

async function openOrFocusStudyTab(hash?: StudyTabHash): Promise<void> {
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

export async function handleStudyMessage(
  message: StudyRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx } = scope;
  if (ctx.kind === 'content') {
    const stale = await requireContentDocCurrent(ctx);
    if (stale) return stale;
    const now = Date.now();
    const prev = openStudyTabLastAtByTab.get(ctx.tabId);
    if (prev !== undefined && now - prev < OPEN_STUDY_TAB_THROTTLE_MS) {
      return {
        ok: false,
        error: '操作过于频繁，请稍后再试。',
        code: 'RATE_LIMITED',
      };
    }
    openStudyTabLastAtByTab.set(ctx.tabId, now);
    if (openStudyTabLastAtByTab.size > 500) {
      for (const [tid, ts] of openStudyTabLastAtByTab.entries()) {
        if (now - ts >= OPEN_STUDY_TAB_THROTTLE_MS) {
          openStudyTabLastAtByTab.delete(tid);
        }
      }
    }
  }
  await openOrFocusStudyTab(message.hash);
  return { ok: true, data: true };
}

const MAX_FOLLOWUP_PROSE_CHARS = MAX_MANUAL_SAVE_FOLLOWUP_TURN_CHARS;
const MAX_IMITATION_PROSE_CHARS = 16_000;
const MAX_ARTICLE_SUMMARY_PROSE_CHARS = 16_000;
const MAX_SUMMARY_KEY_POINTS = 8;
const MAX_SUMMARY_KEY_POINT_CHARS = 300;

function parseArticleSummaryMeta(metaJson: string): { keyPoints: string[] } {
  const trimmed = metaJson.trim();
  if (!trimmed || trimmed.length > MAX_META_JSON_CHARS) {
    return { keyPoints: [] };
  }
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        parsed = JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        return { keyPoints: [] };
      }
    } else {
      return { keyPoints: [] };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { keyPoints: [] };
  }
  const proto: unknown = Object.getPrototypeOf(parsed);
  if (proto !== Object.prototype && proto !== null) {
    return { keyPoints: [] };
  }
  const rawList = Object.prototype.hasOwnProperty.call(parsed, 'keyPoints')
    ? (parsed as { keyPoints?: unknown }).keyPoints
    : undefined;
  if (!Array.isArray(rawList)) {
    return { keyPoints: [] };
  }
  const keyPoints: string[] = [];
  const scanLimit = Math.min(rawList.length, 64);
  for (let i = 0; i < scanLimit && keyPoints.length < MAX_SUMMARY_KEY_POINTS; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'string') continue;
    const sanitized = sanitizeBoundedProse(item, MAX_SUMMARY_KEY_POINT_CHARS);
    if (sanitized) {
      keyPoints.push(sanitized);
    }
  }
  return { keyPoints };
}

function extractCitedExcerptIds(
  prose: string,
  keyPoints: readonly string[],
  excerpts: readonly ArticleExcerptManifestItem[],
): string[] {
  if (excerpts.length === 0) return [];
  const validIds = new Set(excerpts.map((e) => e.excerptId));
  const cited = new Set<string>();
  const scan = (text: string) => {
    for (const match of text.matchAll(/\[([^\[\]\s]{1,32})\]/g)) {
      const id = match[1];
      if (validIds.has(id)) {
        cited.add(id);
      }
    }
  };
  scan(prose);
  for (const kp of keyPoints) {
    scan(kp);
  }
  return Array.from(cited);
}

function isTruncatedFinish(reason: LlmFinishReason): boolean {
  return reason !== 'stop';
}

type AdmittedBudgetWithLifecycle = {
  attemptId: string;
  maxOutputTokens: number;
  attemptLifecycle?: LlmAttemptLifecycle;
};

function getAdmittedAttemptLifecycle(
  admitted: AdmittedBudgetWithLifecycle,
): LlmAttemptLifecycle | undefined {
  return admitted.attemptLifecycle;
}

const GLOSSARY_SCOPE_RANK: Readonly<Record<GlossaryScope, number>> = {
  article: 3,
  site: 2,
  global: 1,
};

const GLOSSARY_SCOPE_LABELS: Readonly<Record<GlossaryScope, string>> = {
  article: '文章级',
  site: '站点级',
  global: '全局',
};

const GLOSSARY_DOMAIN_LABELS: Readonly<Record<GlossaryDomain, string>> = {
  general: '通用',
  cybersecurity: '网络安全',
  ai_ml: '人工智能与机器学习',
  systems_engineering: '系统工程',
  academic: '学术研究',
  legal_policy: '法律与合规',
};

function selectExactConfirmedGlossaryMatch(
  rawWord: string,
  entries: readonly UserGlossaryEntry[],
): UserGlossaryEntry | null {
  const glossaryTarget = normalizeGlossaryTerm(rawWord);
  const lemmaTarget = normalizeLemma(rawWord);
  if (!glossaryTarget && !lemmaTarget) return null;

  const ranked: Array<{ entry: UserGlossaryEntry; exactMatch: boolean }> = [];
  for (const entry of entries) {
    if (entry.confirmed !== true) continue;
    const entryNorm = normalizeGlossaryTerm(entry.normalizedSourceTerm || entry.sourceTerm);
    const exactMatch =
      glossaryTarget.length > 0 &&
      (entry.normalizedSourceTerm === glossaryTarget || entryNorm === glossaryTarget);
    const lemmaMatch =
      !exactMatch &&
      lemmaTarget.length > 0 &&
      (entry.normalizedSourceTerm === lemmaTarget ||
        normalizeLemma(entry.sourceTerm) === lemmaTarget);
    if (exactMatch || lemmaMatch) {
      ranked.push({ entry, exactMatch });
    }
  }
  if (ranked.length === 0) return null;

  ranked.sort((a, b) => {
    if (a.exactMatch !== b.exactMatch) {
      return a.exactMatch ? -1 : 1;
    }
    const scopeDiff = GLOSSARY_SCOPE_RANK[b.entry.scope] - GLOSSARY_SCOPE_RANK[a.entry.scope];
    if (scopeDiff !== 0) return scopeDiff;
    if (b.entry.updatedAt !== a.entry.updatedAt) {
      return b.entry.updatedAt - a.entry.updatedAt;
    }
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });

  return ranked[0].entry;
}

function buildLocalGlossaryWordResponse(
  rawWord: string,
  entry: UserGlossaryEntry,
): { prose: string; structuredWord: ParsedWordPayload } {
  const scopeLabel = GLOSSARY_SCOPE_LABELS[entry.scope];
  const domainLabel = GLOSSARY_DOMAIN_LABELS[entry.domain];
  const lines = [`本地确认术语（${scopeLabel} · ${domainLabel}）：${entry.targetTranslation}`];
  if (entry.alternatives.length > 0) {
    lines.push(`可选译法：${entry.alternatives.join('、')}`);
  }
  if (entry.notes) {
    lines.push(`说明：${entry.notes}`);
  }
  const prose = lines.join('\n');
  const cleanWord = rawWord.trim();
  const inflections =
    cleanWord && cleanWord !== entry.sourceTerm
      ? [entry.sourceTerm, cleanWord]
      : [entry.sourceTerm];
  const nuanceParts = [`来源：${scopeLabel}已确认术语 · ${domainLabel}`];
  if (entry.notes) {
    nuanceParts.unshift(entry.notes);
  }

  return {
    prose,
    structuredWord: {
      lemma: entry.normalizedSourceTerm || normalizeLemma(entry.sourceTerm) || entry.sourceTerm,
      displayWord: entry.sourceTerm,
      inflections,
      partOfSpeech: `术语（${domainLabel}）`,
      contextMeaning: entry.targetTranslation,
      nuanceNote: nuanceParts.join('；'),
      otherSenses: [...entry.alternatives],
      distractors: [],
    },
  };
}

function createSplitProseEmitter(safePost: StreamSessionContext['safePost']): (chunk: string) => void {
  let rawAccumulated = '';
  let lastEmittedProse = '';
  let delimiterSeen = false;
  return (chunk: string) => {
    if (delimiterSeen || !chunk) return;
    rawAccumulated += chunk;
    const { prose, hasDelimiter } = splitStreamProseAndMeta(rawAccumulated, { streaming: true });
    if (hasDelimiter) {
      delimiterSeen = true;
    }
    if (prose !== lastEmittedProse) {
      lastEmittedProse = prose;
      safePost({ type: 'DELTA', prose });
    }
  };
}

export async function handleStudyStream(
  req: StudyStreamRequest,
  pub: PublicSettings,
  session: StreamSessionContext,
): Promise<void> {
  const { ctx, sender, isTrusted, signal } = session;

  switch (req.kind) {
    case 'WORD_LOOKUP': {
      const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
      session.setUsageMeta({
        kind: 'WORD_LOOKUP',
        pageUrl,
        pageTitle: req.sourceTitle,
      });

      if (req.selectionKind === 'concept' && !req.forceDeepExplain) {
        const terminologyRoute = routeModelForTask(pub, 'terminology_lookup');
        if (terminologyRoute.localFirst) {
          const entries = await listUserGlossaryEntries({ pageUrl: pageUrl || undefined });
          if (session.abortEarly()) return;
          if (ctx.kind === 'content') {
            const stale = await requireContentDocCurrent(ctx);
            if (session.abortEarly()) return;
            if (stale && !stale.ok) {
              session.emitTerminal({
                type: 'ERROR',
                code: stale.code ?? 'STALE_DOCUMENT',
                error: stale.error,
              });
              return;
            }
          }
          const localMatch = selectExactConfirmedGlossaryMatch(req.word, entries);
          if (localMatch) {
            const { prose, structuredWord } = buildLocalGlossaryWordResponse(req.word, localMatch);
            session.safePost({ type: 'DELTA', prose });
            if (session.abortEarly()) return;
            session.emitTerminal({
              type: 'DONE',
              payload: {
                fullProse: prose,
                structuredWord,
                localGlossaryMatch: true,
              },
            });
            return;
          }
        }
      }

      const route = routeModelForTask(pub, 'complex_understanding');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildWordContextMessages({
        word: req.word,
        sentence: req.sentence,
        paragraph: req.paragraph,
        sourceTitle: req.sourceTitle,
        ...(req.selectionKind !== undefined ? { selectionKind: req.selectionKind } : {}),
      });
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'WORD_LOOKUP',
        pageUrl,
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
        signal,
        temperature: 0.3,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
        onDelta: createSplitProseEmitter(session.safePost),
      });

      const { prose, structured } = parseWordAnalysis(fullRaw, req.word);
      const isTruncated = isTruncatedFinish(finishReason);

      // Persist completed inference before notebook autosave so autosave errors never drop spent usage
      const wordPersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const persisted = await persistUsage({
        pageUrl,
        pageTitle: req.sourceTitle,
        provider: primaryProvider,
        kind: 'WORD_LOOKUP',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...wordPersistMeta,
        ...(isTruncated && !structured ? { partialOrFailed: true } : {}),
      });
      const persistedUsageInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedUsageInfo)) return;

      const shouldAutoSave = req.autoSave ?? pub.autoSaveLookups;

      let savedWord;
      let savedSense;
      let tabWordReceipt: TabWordSaveReceipt | undefined;
      let followUpWriteToken: string | undefined;
      let deduplicated = false;

      if (shouldAutoSave && structured) {
        const safeSourceUrl =
          sanitizeHttpUrl(resolveNotebookSourceUrl(req.sourceUrl, sender, pageUrl)) ?? '';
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
          const tokens = await issueContentSaveTokens({
            tabId: ctx.tabId,
            documentId: ctx.documentId,
            targetKind: 'word',
            targetId: res.word.id,
            senseId: res.sense.senseId,
            deduplicated: res.deduplicated,
          });
          followUpWriteToken = tokens.followUpWriteToken;
          tabWordReceipt = {
            wordId: res.word.id,
            senseId: res.sense.senseId,
            displayWord: res.word.displayWord,
            contextMeaning: res.sense.contextMeaning,
            masteryLevel: res.sense.masteryLevel,
            deduplicated: res.deduplicated,
            ...(tokens.undoToken !== undefined ? { undoToken: tokens.undoToken } : {}),
            followUpWriteToken,
          };
        } else {
          savedWord = res.word;
          savedSense = res.sense;
        }
      }

      if (session.abortEarly(persistedUsageInfo)) return;

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: prose,
          structuredWord: structured,
          ...(isTrusted ? { savedWord, savedSense } : {}),
          ...(tabWordReceipt !== undefined ? { tabWordReceipt } : {}),
          ...(followUpWriteToken !== undefined ? { followUpWriteToken } : {}),
          deduplicated,
          usage: persistedUsageInfo.usage,
          usagePersisted: persistedUsageInfo.usagePersisted,
        },
      });
      return;
    }

    case 'SENTENCE_DISSECT': {
      const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
      session.setUsageMeta({
        kind: 'SENTENCE_DISSECT',
        pageUrl,
        pageTitle: req.sourceTitle,
      });

      const route = routeModelForTask(pub, 'complex_understanding');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildSentenceDissectionMessages({
        sentence: req.sentence,
        paragraph: req.paragraph,
        sourceTitle: req.sourceTitle,
        ...(req.selectionKind !== undefined ? { selectionKind: req.selectionKind } : {}),
      });
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'SENTENCE_DISSECT',
        pageUrl,
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
        signal,
        temperature: 0.3,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
        onDelta: createSplitProseEmitter(session.safePost),
      });

      const { prose, structured } = parseSentenceAnalysis(fullRaw);
      const isTruncated = isTruncatedFinish(finishReason);

      const sentencePersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const persisted = await persistUsage({
        pageUrl,
        pageTitle: req.sourceTitle,
        provider: primaryProvider,
        kind: 'SENTENCE_DISSECT',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...sentencePersistMeta,
        ...(isTruncated && !structured ? { partialOrFailed: true } : {}),
      });
      const persistedUsageInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedUsageInfo)) return;

      const shouldAutoSave = req.autoSave ?? pub.autoSaveLookups;

      let savedSentence;
      let tabSentenceReceipt: TabSentenceSaveReceipt | undefined;
      let followUpWriteToken: string | undefined;
      let deduplicated = false;

      if (shouldAutoSave && structured) {
        const safeSourceUrl =
          sanitizeHttpUrl(resolveNotebookSourceUrl(req.sourceUrl, sender, pageUrl)) ?? '';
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
          const tokens = await issueContentSaveTokens({
            tabId: ctx.tabId,
            documentId: ctx.documentId,
            targetKind: 'sentence',
            targetId: res.entry.id,
            deduplicated: res.deduplicated,
          });
          followUpWriteToken = tokens.followUpWriteToken;
          tabSentenceReceipt = {
            sentenceId: res.entry.id,
            deduplicated: res.deduplicated,
            ...(tokens.undoToken !== undefined ? { undoToken: tokens.undoToken } : {}),
            followUpWriteToken,
          };
        } else {
          savedSentence = res.entry;
        }
      }

      if (session.abortEarly(persistedUsageInfo)) return;

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: prose,
          structuredSentence: structured,
          ...(isTrusted ? { savedSentence } : {}),
          ...(tabSentenceReceipt !== undefined ? { tabSentenceReceipt } : {}),
          ...(followUpWriteToken !== undefined ? { followUpWriteToken } : {}),
          deduplicated,
          usage: persistedUsageInfo.usage,
          usagePersisted: persistedUsageInfo.usagePersisted,
        },
      });
      return;
    }

    case 'FOLLOW_UP': {
      const isFreeMode = req.mode === 'free';
      if (
        ctx.kind === 'content' &&
        (isFreeMode || req.excerptManifest !== undefined || req.expectedPageUrl !== undefined)
      ) {
        const expectedUrl = isFreeMode ? req.expectedPageUrl : (req.expectedPageUrl ?? req.sourceUrl);
        const binding = await verifyContentPageBinding(ctx, expectedUrl);
        if (session.abortEarly()) return;
        if (!binding.ok) {
          session.emitTerminal({
            type: 'ERROR',
            code: binding.code,
            error: binding.error,
          });
          return;
        }
      }

      const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
      session.setUsageMeta({
        kind: 'FOLLOW_UP',
        pageUrl,
        pageTitle: req.sourceTitle,
      });

      const route = routeModelForTask(pub, 'complex_understanding');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildFollowUpMessages({
        mode: req.mode,
        targetText: isFreeMode ? '' : req.targetText,
        paragraph: isFreeMode ? '' : req.paragraph,
        sourceTitle: req.sourceTitle,
        history: req.history,
        question: req.question,
        ...(req.excerptManifest !== undefined ? { excerptManifest: req.excerptManifest } : {}),
        ...(req.outlineHeadings !== undefined ? { outlineHeadings: req.outlineHeadings } : {}),
        ...(!isFreeMode && req.selectionKind !== undefined
          ? { selectionKind: req.selectionKind }
          : {}),
      });
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'FOLLOW_UP',
        pageUrl,
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
        signal,
        temperature: 0.4,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
        onDelta: createSplitProseEmitter(session.safePost),
      });

      const { prose: rawProse, metaJson } = splitStreamProseAndMeta(fullRaw, { streaming: false });
      const cleanProse = sanitizeBoundedProse(rawProse, MAX_FOLLOWUP_PROSE_CHARS);
      const followUpMeta = metaJson ? parseFollowUpMeta(metaJson) : null;

      const followUpPersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const persisted = await persistUsage({
        pageUrl,
        pageTitle: req.sourceTitle,
        provider: primaryProvider,
        kind: 'FOLLOW_UP',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...followUpPersistMeta,
        ...(isTruncatedFinish(finishReason) ? { partialOrFailed: true } : {}),
      });
      const persistedUsageInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedUsageInfo)) return;

      if (cleanProse) {
        const now = Date.now();
        const pair = [
          { role: 'user' as const, content: req.question, createdAt: now },
          { role: 'assistant' as const, content: cleanProse, createdAt: now + 1 },
        ];
        if (req.savedWordId && req.savedSenseId) {
          await appendWordFollowUp(req.savedWordId, req.savedSenseId, pair).catch(() => {});
        } else if (!req.savedWordId && req.savedSentenceId) {
          await appendSentenceFollowUp(req.savedSentenceId, pair).catch(() => {});
        }
      }

      if (session.abortEarly(persistedUsageInfo)) return;

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: cleanProse,
          ...(followUpMeta ? { followUpMeta } : {}),
          usage: persistedUsageInfo.usage,
          usagePersisted: persistedUsageInfo.usagePersisted,
        },
      });
      return;
    }

    case 'SUMMARIZE_ARTICLE': {
      if (ctx.kind === 'content') {
        const binding = await verifyContentPageBinding(ctx, req.expectedPageUrl ?? req.sourceUrl);
        if (session.abortEarly()) return;
        if (!binding.ok) {
          session.emitTerminal({
            type: 'ERROR',
            code: binding.code,
            error: binding.error,
          });
          return;
        }
      }

      const pageUrl = session.resolveStreamPageUrl(req.sourceUrl);
      session.setUsageMeta({
        kind: 'SUMMARIZE_ARTICLE',
        pageUrl,
        pageTitle: req.pageTitle,
      });

      const route = routeModelForTask(pub, 'article_summary');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildArticleSummaryMessages(req);
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'SUMMARIZE_ARTICLE',
        pageUrl,
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
        signal,
        temperature: 0.25,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
        onDelta: createSplitProseEmitter(session.safePost),
      });

      const { prose: rawProse, metaJson } = splitStreamProseAndMeta(fullRaw, { streaming: false });
      const cleanProse = sanitizeBoundedProse(rawProse, MAX_ARTICLE_SUMMARY_PROSE_CHARS);
      const { keyPoints } = metaJson ? parseArticleSummaryMeta(metaJson) : { keyPoints: [] };
      const citedExcerptIds = extractCitedExcerptIds(cleanProse, keyPoints, req.excerpts);

      const summaryPersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const persisted = await persistUsage({
        pageUrl,
        pageTitle: req.pageTitle,
        provider: primaryProvider,
        kind: 'SUMMARIZE_ARTICLE',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...summaryPersistMeta,
        ...(isTruncatedFinish(finishReason) ? { partialOrFailed: true } : {}),
      });
      const persistedUsageInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedUsageInfo)) return;

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: cleanProse,
          articleSummary: {
            summaryProse: cleanProse,
            keyPoints,
            coveredBlockCount: req.coveredBlockCount,
            totalEligibleBlockCount: req.totalEligibleBlockCount,
            coverageMode: req.coverageMode,
            sectionHeadingsCount: req.outlineHeadings.length,
            citedExcerptIds,
          },
          usage: persistedUsageInfo.usage,
          usagePersisted: persistedUsageInfo.usagePersisted,
        },
      });
      return;
    }

    case 'GENERATE_PUZZLE': {
      session.setUsageMeta({
        kind: 'GENERATE_PUZZLE',
        pageUrl: '',
        pageTitle: '安静书房',
      });

      const route = routeModelForTask(pub, 'complex_understanding');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildSentencePuzzleMessages(req.sentence, req.puzzleType);
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'GENERATE_PUZZLE',
        pageUrl: '',
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: raw, usage } = await primaryClient.chatWithUsage(messages, {
        signal,
        temperature: 0.45,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
      });
      const puzzlePersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const puzzle = parseSentencePuzzle(raw, req.sentence.id);
      if (!puzzle) {
        const persisted = await persistUsage({
          pageUrl: '',
          pageTitle: '安静书房',
          provider: primaryProvider,
          kind: 'GENERATE_PUZZLE',
          usage,
          usageBreakdown: extractUsageBreakdown(rawUsage),
          ...puzzlePersistMeta,
          partialOrFailed: true,
        });
        const persistedInfo = session.setSettledUsage(persisted);
        if (session.abortEarly(persistedInfo)) return;
        session.emitTerminal({
          type: 'ERROR',
          error: '本次生成的题目格式略有偏差，请点击“换一道题”重新生成。',
          code: 'PARSE_ERROR',
          usage: persistedInfo.usage,
          usagePersisted: persistedInfo.usagePersisted,
        });
        return;
      }
      const boundPuzzle: SentencePuzzle = { ...puzzle, sentenceId: req.sentence.id };

      const persisted = await persistUsage({
        pageUrl: '',
        pageTitle: '安静书房',
        provider: primaryProvider,
        kind: 'GENERATE_PUZZLE',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...puzzlePersistMeta,
        ...(isTruncatedFinish(finishReason) ? { partialOrFailed: true } : {}),
      });
      const persistedInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedInfo)) return;

      let puzzlePersisted = false;
      try {
        puzzlePersisted = Boolean(await saveSentencePuzzle(req.sentence.id, boundPuzzle));
      } catch {
        puzzlePersisted = false;
      }

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: raw,
          puzzle: boundPuzzle,
          puzzlePersisted,
          usage: persistedInfo.usage,
          usagePersisted: persistedInfo.usagePersisted,
        },
      });
      return;
    }

    case 'IMITATION_FEEDBACK': {
      session.setUsageMeta({
        kind: 'IMITATION_FEEDBACK',
        pageUrl: '',
        pageTitle: '安静书房',
      });

      const route = routeModelForTask(pub, 'complex_understanding');
      const primaryProvider = await session.resolveLiveProvider(route.slot);
      if (!primaryProvider) return;
      session.setUsageMeta({ provider: primaryProvider });

      await ensureDnrReady(loadPublicSettings);
      if (session.abortEarly()) return;
      if (!session.acquireStreamSlot(primaryProvider)) return;

      const messages = buildImitationFeedbackMessages(req.sentence, req.userImitation);
      const admitted = await session.admitBudget({
        config: pub.budgetConfig,
        provider: primaryProvider,
        customPricing: pub.customModelPricing,
        kind: 'IMITATION_FEEDBACK',
        pageUrl: '',
        messages,
      });
      if (!admitted) return;

      const attemptLifecycle = getAdmittedAttemptLifecycle(admitted);
      const primaryClient = createLlmClient(primaryProvider);
      let rawUsage: RawUsage | null = null;
      let finishReason: LlmFinishReason = 'unknown';
      const { text: fullRaw, usage } = await primaryClient.streamChatWithUsage(messages, {
        signal,
        temperature: 0.4,
        maxTokens: admitted.maxOutputTokens,
        ...(attemptLifecycle ? { attemptLifecycle } : {}),
        onUsage: (u) => {
          rawUsage = u;
        },
        onFinish: (r) => {
          finishReason = r;
        },
        onDelta: createSplitProseEmitter(session.safePost),
      });

      const { prose: rawProse, metaJson } = splitStreamProseAndMeta(fullRaw, { streaming: false });
      const cleanProse = sanitizeBoundedProse(rawProse, MAX_IMITATION_PROSE_CHARS);
      const imitationMeta = metaJson ? parseImitationFeedbackMeta(metaJson) : null;

      const imitationPersistMeta = await resolveAttemptPersistMeta({
        attemptLifecycle,
        fallbackAttemptId: admitted.attemptId,
        fallbackCustomPricing: pub.customModelPricing,
        preferLiveSettings: true,
      });
      const persisted = await persistUsage({
        pageUrl: '',
        pageTitle: '安静书房',
        provider: primaryProvider,
        kind: 'IMITATION_FEEDBACK',
        usage,
        usageBreakdown: extractUsageBreakdown(rawUsage),
        ...imitationPersistMeta,
        ...(isTruncatedFinish(finishReason) ? { partialOrFailed: true } : {}),
      });
      const persistedInfo = session.setSettledUsage(persisted);
      if (session.abortEarly(persistedInfo)) return;

      let persistedImitation: ImitationRecord | null = null;
      let imitationPersisted = false;
      try {
        persistedImitation = await saveSentenceImitation(
          req.sentence.id,
          req.userImitation,
          cleanProse,
        );
        imitationPersisted = persistedImitation !== null;
      } catch {
        imitationPersisted = false;
      }

      if (session.abortEarly(persistedInfo)) return;

      session.emitTerminal({
        type: 'DONE',
        payload: {
          fullProse: cleanProse,
          ...(imitationMeta ? { imitationMeta } : {}),
          imitationPersisted,
          ...(persistedImitation ? { persistedImitation } : {}),
          usage: persistedInfo.usage,
          usagePersisted: persistedInfo.usagePersisted,
        },
      });
      return;
    }
  }
}
