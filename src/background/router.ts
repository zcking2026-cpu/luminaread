import { createLlmClient } from '../llm/client';
import { buildSectionedBatchMessages } from '../llm/prompts';
import { LlmError, type TokenUsage } from '../llm/types';
import type { RuntimeRequest, RuntimeResponse } from '../shared/types/messages';
import { finalizeSectionedTranslationStream } from '../shared/utils/stream-parser';
import {
  clearAllTranslationCache,
  clearPageTranslationCache,
  getPageTranslationState,
  getTranslationCacheCount,
  savePageTranslationState,
} from '../storage/page-state-repo';
import { addReviewLog } from '../storage/review-log-repo';
import {
  appendSentenceFollowUp,
  deleteSentence,
  getDueSentences,
  listSentences,
  recordSentenceReview,
  upsertSentence,
} from '../storage/sentence-repo';
import {
  loadSettings,
  saveSettings,
  setDockDomainHidden,
  setFloatingDockTopRatio,
  setShowFloatingDock,
} from '../storage/settings-store';
import {
  clearUsageLogs,
  getGlobalUsageSummary,
  getPageUsageSummary,
} from '../storage/usage-repo';
import {
  appendWordFollowUp,
  getDueWords,
  getWordByLemma,
  listWords,
  recordWordEncounter,
  removeWordSense,
  upsertWordSense,
} from '../storage/word-repo';
import { commitBatchCache, prepareBatchTranslation } from './batch-cache';
import { syncOriginStripRules } from './dnr';
import {
  isTrustedExtensionSurface,
  resolveAuthoritativePageUrl,
} from './trust';
import { persistUsage, ZERO_API_USAGE } from './usage-accounting';

export { isTrustedExtensionSurface, resolveAuthoritativePageUrl };

const FORBIDDEN_GLOBAL_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '无权从网页上下文访问全局统计或全局缓存操作。',
  code: 'FORBIDDEN',
};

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
  sender?: chrome.runtime.MessageSender,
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
        try {
          const res = await client.testConnection();
          await persistUsage({
            pageUrl: '',
            pageTitle: '连接测试',
            provider: message.provider,
            customPricing: settings.customModelPricing,
            kind: 'TEST_CONNECTION',
            usage: res.usage,
          });
          return {
            ok: true,
            data: { ok: true, latencyMs: res.latencyMs, usage: res.usage },
          };
        } catch (err) {
          if (err instanceof LlmError && err.partialUsage) {
            await persistUsage({
              pageUrl: '',
              pageTitle: '连接测试',
              provider: message.provider,
              customPricing: settings.customModelPricing,
              kind: 'TEST_CONNECTION',
              usage: err.partialUsage,
              partialOrFailed: true,
            });
          }
          throw err;
        }
      }

      case 'LIST_MODELS': {
        const settings = await loadSettings();
        await syncOriginStripRules({ ...settings, primaryProvider: message.provider });
        const client = createLlmClient(message.provider);
        const models = await client.listModels();
        return { ok: true, data: models };
      }

      case 'TRANSLATE_BATCH': {
        if (message.texts.length === 0) {
          return { ok: true, data: [] };
        }
        const settings = await loadSettings();
        const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, false);
        const bypassCache = Boolean(message.bypassCache);
        const prepared = (await prepareBatchTranslation({
          texts: message.texts,
          pageUrl,
          provider,
          bypassCache,
        }))!;

        if (prepared.missingTexts.length === 0) {
          if (prepared.hitCount > 0) {
            await commitBatchCache({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              hitKeys: prepared.hitKeys,
              newEntries: [],
              bypassCache: false,
              epochSnap: prepared.epochSnap,
            });
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              customPricing: settings.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: ZERO_API_USAGE,
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
            });
          }
          return { ok: true, data: prepared.finalTranslations };
        }

        const client = createLlmClient(provider);
        let raw: string;
        let usage: TokenUsage;
        try {
          const res = await client.chatWithUsage(
            buildSectionedBatchMessages(prepared.missingTexts, message.pageTitle),
            { temperature: 0.2 },
          );
          raw = res.text;
          usage = res.usage;
        } catch (err) {
          if (err instanceof LlmError && err.partialUsage) {
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              customPricing: settings.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: err.partialUsage,
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
              partialOrFailed: true,
            });
          } else if (prepared.hitCount > 0) {
            await persistUsage({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              customPricing: settings.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: ZERO_API_USAGE,
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
              partialOrFailed: true,
            });
          }
          throw err;
        }

        const finalMap = finalizeSectionedTranslationStream(raw, prepared.missingTexts.length);
        const newlyTranslated: Array<{ sourceText: string; translation: string }> = [];

        for (let localIdx = 0; localIdx < prepared.missingTexts.length; localIdx++) {
          const text = finalMap[localIdx];
          if (!text) continue;
          prepared.finalTranslations[prepared.missingIndices[localIdx]] = text;
          newlyTranslated.push({ sourceText: prepared.missingTexts[localIdx], translation: text });
        }

        await persistUsage({
          pageUrl,
          pageTitle: message.pageTitle,
          provider,
          customPricing: settings.customModelPricing,
          kind: 'TRANSLATE_BATCH',
          usage,
          cacheHitCount: prepared.hitCount,
          savedEstimatedTokens: prepared.savedEstimatedTokens,
        });

        await commitBatchCache({
          pageUrl,
          pageTitle: message.pageTitle,
          provider,
          hitKeys: prepared.hitKeys,
          newEntries: newlyTranslated,
          bypassCache,
          epochSnap: prepared.epochSnap,
        });

        return { ok: true, data: prepared.finalTranslations };
      }

      case 'OPEN_STUDY_TAB': {
        await openOrFocusStudyTab(message.hash);
        return { ok: true, data: true };
      }

      case 'GET_PAGE_TRANSLATION_STATE': {
        const settings = await loadSettings();
        const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, false);
        const state = pageUrl ? await getPageTranslationState(pageUrl, provider) : null;
        return { ok: true, data: state };
      }

      case 'SAVE_PAGE_TRANSLATION_STATE': {
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, true);
        if (!pageUrl) {
          return { ok: false, error: '无效的页面地址。', code: 'INVALID_PAGE_URL' };
        }
        const settings = await loadSettings();
        const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
        const saved = await savePageTranslationState({
          pageUrl,
          pageTitle: message.pageTitle,
          mode: message.mode,
          provider,
        });
        return { ok: true, data: saved };
      }

      case 'CLEAR_PAGE_TRANSLATION_CACHE': {
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, true);
        if (!pageUrl) {
          return { ok: false, error: '无效的页面地址。', code: 'INVALID_PAGE_URL' };
        }
        const cleared = await clearPageTranslationCache(pageUrl);
        return { ok: true, data: cleared };
      }

      case 'CLEAR_ALL_TRANSLATION_CACHE': {
        if (!isTrustedExtensionSurface(sender)) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const clearedCount = await clearAllTranslationCache();
        return { ok: true, data: { clearedCount } };
      }

      case 'GET_TRANSLATION_CACHE_STATS': {
        if (!isTrustedExtensionSurface(sender)) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const count = await getTranslationCacheCount();
        return { ok: true, data: { count } };
      }

      case 'GET_PAGE_USAGE': {
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, false);
        const summary = await getPageUsageSummary(pageUrl);
        return { ok: true, data: summary };
      }

      case 'GET_USAGE_SUMMARY': {
        if (!isTrustedExtensionSurface(sender)) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const summary = await getGlobalUsageSummary(message.limit);
        return { ok: true, data: summary };
      }

      case 'CLEAR_USAGE_LOGS': {
        if (!isTrustedExtensionSurface(sender)) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        await clearUsageLogs();
        return { ok: true, data: true };
      }

      case 'SET_DOCK_DOMAIN_HIDDEN': {
        const updated = await setDockDomainHidden(message.domain, message.hidden);
        return { ok: true, data: updated };
      }

      case 'SET_FLOATING_DOCK_TOP_RATIO': {
        const updated = await setFloatingDockTopRatio(message.ratio);
        return { ok: true, data: updated };
      }

      case 'SET_SHOW_FLOATING_DOCK': {
        const updated = await setShowFloatingDock(message.show);
        return { ok: true, data: updated };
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
