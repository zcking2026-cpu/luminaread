import { createLlmClient } from '../llm/client';
import { buildSectionedBatchMessages } from '../llm/prompts';
import { LlmError, type TokenUsage } from '../llm/types';
import type { RuntimeRequest, RuntimeResponse } from '../shared/types/messages';
import type { ProviderConfig, PublicProviderPatch } from '../shared/types/settings';
import { finalizeSectionedTranslationStream } from '../shared/utils/stream-parser';
import { normalizePageUrl } from '../shared/utils/url';
import {
  clearAllTranslationCache,
  clearPageTranslationCache,
  getPageTranslationState,
  getTranslationCacheCount,
  reconcileActiveProfileMetaLocked,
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
  runSerializedProfileOp,
  saveSettings,
  setDockDomainHidden,
  setFloatingDockTopRatio,
  setHighlightKeyPoints,
  setShowFloatingDock,
  setTranslationStyle,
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
import { buildEffectiveBatchContext } from './batch-context';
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

function coerceLegacyProviderConfig(
  provider: ProviderConfig | PublicProviderPatch,
  fallback: ProviderConfig,
): ProviderConfig {
  return {
    id: provider.id ?? fallback.id,
    name: provider.name ?? fallback.name,
    type: provider.type ?? fallback.type,
    baseUrl: provider.baseUrl ?? fallback.baseUrl,
    apiKey: provider.apiKey ?? fallback.apiKey,
    model: provider.model ?? fallback.model,
    stripOriginHeader: provider.stripOriginHeader ?? fallback.stripOriginHeader,
  };
}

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
        const provider = coerceLegacyProviderConfig(message.provider, settings.primaryProvider);
        await syncOriginStripRules({ ...settings, primaryProvider: provider });
        const client = createLlmClient(provider);
        try {
          const res = await client.testConnection();
          await persistUsage({
            pageUrl: '',
            pageTitle: '连接测试',
            provider,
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
              provider,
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
        const provider = coerceLegacyProviderConfig(message.provider, settings.primaryProvider);
        await syncOriginStripRules({ ...settings, primaryProvider: provider });
        const client = createLlmClient(provider);
        const models = await client.listModels();
        return { ok: true, data: models };
      }

      case 'TRANSLATE_BATCH': {
        if (message.texts.length === 0) {
          return { ok: true, data: [] };
        }
        const settings = await loadSettings();
        const provider = settings.fastTranslationProvider ?? settings.primaryProvider;
        const translationStyle = message.translationStyle ?? settings.translationStyle;
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, false);
        const bypassCache = Boolean(message.bypassCache);
        const prepared = (await prepareBatchTranslation({
          texts: message.texts,
          pageUrl,
          provider,
          translationStyle,
          bypassCache,
        }))!;

        if (prepared.rejectedCode) {
          return {
            ok: false,
            error: prepared.rejectedError ?? '当前翻译配置已变更，请重试。',
            code: prepared.rejectedCode,
          };
        }

        if (prepared.missingTexts.length === 0) {
          if (prepared.hitCount > 0) {
            await commitBatchCache({
              pageUrl,
              pageTitle: message.pageTitle,
              provider,
              translationStyle: prepared.translationStyle,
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
        const effectiveContextBefore = buildEffectiveBatchContext(
          message.contextBefore,
          message.texts,
          prepared.missingIndices,
          prepared.cachedMap,
        );
        let raw: string;
        let usage: TokenUsage;
        try {
          const res = await client.chatWithUsage(
            buildSectionedBatchMessages(
              prepared.missingTexts,
              message.pageTitle,
              prepared.translationStyle,
              effectiveContextBefore,
            ),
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
          translationStyle: prepared.translationStyle,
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
        const translationStyle = message.translationStyle ?? settings.translationStyle;
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, false);
        const state = pageUrl
          ? await getPageTranslationState(pageUrl, { ...provider, translationStyle })
          : null;
        return { ok: true, data: state };
      }

      case 'SAVE_PAGE_TRANSLATION_STATE': {
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, true);
        if (!pageUrl) {
          return { ok: false, error: '无效的页面地址。', code: 'INVALID_PAGE_URL' };
        }
        if (message.expectedPageUrl !== undefined) {
          const expectedNorm = normalizePageUrl(message.expectedPageUrl);
          if (!expectedNorm || expectedNorm !== pageUrl) {
            return { ok: false, error: '当前页面已切换，请重试。', code: 'PAGE_MISMATCH' };
          }
        }
        return runSerializedProfileOp<RuntimeResponse>(async () => {
          const reconciled = await reconcileActiveProfileMetaLocked();
          const hasScopedProfile =
            message.expectedProviderFingerprint !== undefined ||
            message.translationStyle !== undefined ||
            message.expectedProfileGeneration !== undefined;
          if (hasScopedProfile) {
            if (
              (message.expectedProviderFingerprint !== undefined &&
                message.expectedProviderFingerprint !== reconciled.activeBaseFp) ||
              (message.translationStyle !== undefined &&
                message.translationStyle !== reconciled.activeStyle) ||
              (message.expectedProfileGeneration !== undefined &&
                message.expectedProfileGeneration !== reconciled.settings.profileGeneration)
            ) {
              return {
                ok: false,
                error: '当前翻译配置已变更，请重试。',
                code: 'PROFILE_MISMATCH',
              };
            }
          }
          const saved = await savePageTranslationState({
            pageUrl,
            pageTitle: message.pageTitle,
            mode: message.mode,
            provider: {
              ...reconciled.provider,
              translationStyle: reconciled.activeStyle,
            },
            expectedProfileGeneration: reconciled.activeProfileGeneration,
            expectedProfileFingerprint: reconciled.activeProfileFp,
          });
          return { ok: true, data: saved };
        });
      }

      case 'CLEAR_PAGE_TRANSLATION_CACHE': {
        const pageUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, true);
        if (!pageUrl) {
          return { ok: false, error: '无效的页面地址。', code: 'INVALID_PAGE_URL' };
        }
        if (message.expectedPageUrl !== undefined) {
          const expectedNorm = normalizePageUrl(message.expectedPageUrl);
          if (!expectedNorm || expectedNorm !== pageUrl) {
            return { ok: false, error: '当前页面已切换，请重试。', code: 'PAGE_MISMATCH' };
          }
        }
        return runSerializedProfileOp<RuntimeResponse>(async () => {
          const hasScopedIntent =
            message.expectedPageUrl !== undefined ||
            message.translationStyle !== undefined ||
            message.expectedProviderFingerprint !== undefined ||
            message.expectedProfileGeneration !== undefined;

          if (!hasScopedIntent) {
            const cleared = await clearPageTranslationCache(pageUrl);
            return { ok: true, data: cleared };
          }

          const reconciled = await reconcileActiveProfileMetaLocked();
          if (
            (message.expectedProviderFingerprint !== undefined &&
              message.expectedProviderFingerprint !== reconciled.activeBaseFp) ||
            (message.translationStyle !== undefined &&
              message.translationStyle !== reconciled.activeStyle) ||
            (message.expectedProfileGeneration !== undefined &&
              message.expectedProfileGeneration !== reconciled.settings.profileGeneration)
          ) {
            return {
              ok: false,
              error: '当前翻译配置已变更，请重试。',
              code: 'PROFILE_MISMATCH',
            };
          }

          const cleared = await clearPageTranslationCache(pageUrl, {
            targetBaseProviderFp: reconciled.activeBaseFp,
            translationStyle: reconciled.activeStyle,
            expectedProfileGeneration: reconciled.activeProfileGeneration,
            expectedProfileFingerprint: reconciled.activeProfileFp,
          });
          if (cleared.aborted) {
            return {
              ok: false,
              error: '当前翻译配置已变更，请重试。',
              code: 'PROFILE_MISMATCH',
            };
          }
          return { ok: true, data: cleared };
        });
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

      case 'SET_TRANSLATION_STYLE': {
        const updated = await setTranslationStyle(message.style);
        return { ok: true, data: updated };
      }

      case 'SET_HIGHLIGHT_KEY_POINTS': {
        const updated = await setHighlightKeyPoints(message.enabled);
        return { ok: true, data: updated };
      }

      default:
        return { ok: false, error: '未知的请求类型。' };
    }
  } catch (err) {
    if (err instanceof LlmError) {
      return { ok: false, error: err.message, code: err.code };
    }
    const errCode =
      err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(errCode ? { code: errCode } : {}),
    };
  }
}
