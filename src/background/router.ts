import { createLlmClient } from '../llm/client';
import { buildSectionedBatchMessages } from '../llm/prompts';
import { LlmError, type TokenUsage } from '../llm/types';
import type {
  ContentPageTranslationStateView,
  PermissionStateSnapshot,
  RuntimeResponse,
  ScanVocabularyEntry,
  TabSentenceSaveReceipt,
  TabWordSaveReceipt,
  TabWordView,
} from '../shared/types/messages';
import type { ProviderConfig, PublicSettingsPatch } from '../shared/types/settings';
import { importBundleFromJson } from '../storage/notebook-import-repo';
import { isSenseDue, selectDueSense } from '../shared/utils/mastery';
import { finalizeSectionedTranslationStream } from '../shared/utils/stream-parser';
import { normalizePageUrl } from '../shared/utils/url';
import {
  validateExportBundleJson,
  validateRuntimeRequest,
} from '../shared/validation/runtime-schemas';
import {
  normalizeOriginPattern,
  sanitizeHttpUrl,
  validateLlmBaseUrl,
} from '../shared/validation/url-security';
import { getDb } from '../storage/db';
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
  loadAdminSettings,
  loadPublicSettings,
  makePublicProviderFingerprint,
  projectContentSettings,
  resolveDiagnosticProviderConfig,
  resolveRuntimeProviderConfig,
  runSerializedProfileOp,
  savePublicSettings,
  setDockDomainHidden,
  setFloatingDockTopRatio,
  setHighlightKeyPoints,
  setPreferredTranslationMode,
  setShowFloatingDock,
  setSiteAutoAttach,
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
import { acquireLlmSlot } from './concurrency';
import { ensureDnrReady, syncOriginStripRules, withTemporaryOriginStripRule } from './dnr';
import {
  broadcastPublicSettingsToTabs,
  getGrantedOrigins,
  hasHostPermission,
  reconcilePermissionsChange,
  syncRegisteredContentScripts,
} from './permissions';
import {
  classifySender,
  consumeUndoToken,
  isDocumentCurrentForTab,
  issueEncounterToken,
  issueFollowUpWriteToken,
  issueUndoToken,
  isTrustedExtensionSurface,
  resolveAuthoritativePageUrl,
  resolveNotebookSourceUrl,
  type SenderContext,
  verifyAndEnrollContentDocument,
  verifyContentPageBinding,
  verifyEncounterToken,
} from './trust';
import { persistUsage, ZERO_API_USAGE } from './usage-accounting';

export { isTrustedExtensionSurface, resolveAuthoritativePageUrl };

const FORBIDDEN_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '无权访问后台接口。',
  code: 'FORBIDDEN',
};

const FORBIDDEN_GLOBAL_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '无权从网页上下文访问全局统计或全局缓存操作。',
  code: 'FORBIDDEN',
};

const STALE_DOCUMENT_RESPONSE: RuntimeResponse = {
  ok: false,
  error: '当前页面文档已过期，请刷新页面后重试。',
  code: 'STALE_DOCUMENT',
};

const OPEN_STUDY_TAB_THROTTLE_MS = 1000;
const openStudyTabLastAtByTab = new Map<number, number>();

export function clearRouterTabState(tabId: number): void {
  openStudyTabLastAtByTab.delete(tabId);
}

export function resetRouterStateForTest(): void {
  openStudyTabLastAtByTab.clear();
}

async function resolveTrustedTargetPageUrl(
  payloadUrl: string | undefined,
  targetTabId?: number,
): Promise<string> {
  if (
    targetTabId !== undefined &&
    typeof chrome !== 'undefined' &&
    typeof chrome.tabs?.get === 'function'
  ) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      const safeTabUrl = sanitizeHttpUrl(tab?.url);
      if (safeTabUrl) {
        return normalizePageUrl(safeTabUrl);
      }
    } catch {
      // Fall back to payloadUrl below
    }
  }
  return payloadUrl ? normalizePageUrl(payloadUrl) : '';
}

async function resolveScopedReadPageUrl(
  ctx: Exclude<SenderContext, { kind: 'untrusted' }>,
  payloadUrl: string,
  targetTabId?: number,
): Promise<
  | { ok: true; pageUrl: string }
  | { ok: false; code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH'; error: string }
> {
  if (ctx.kind === 'content') {
    if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
      return {
        ok: false,
        code: 'STALE_DOCUMENT',
        error: '当前页面文档已过期，请刷新页面后重试。',
      };
    }
    if (payloadUrl.trim() !== '') {
      return verifyContentPageBinding(ctx, payloadUrl);
    }
    const safeTabUrl = sanitizeHttpUrl(ctx.tabUrl);
    return { ok: true, pageUrl: safeTabUrl ? normalizePageUrl(safeTabUrl) : '' };
  }
  const pageUrl = await resolveTrustedTargetPageUrl(payloadUrl, targetTabId);
  return { ok: true, pageUrl };
}

async function resolveScopedWritePageUrl(
  ctx: Exclude<SenderContext, { kind: 'untrusted' }>,
  payloadUrl: string,
  expectedPageUrl?: string,
  targetTabId?: number,
): Promise<
  | { ok: true; pageUrl: string }
  | {
      ok: false;
      code: 'STALE_DOCUMENT' | 'PAGE_MISMATCH' | 'INVALID_PAGE_URL';
      error: string;
    }
> {
  if (ctx.kind === 'content') {
    return verifyContentPageBinding(ctx, expectedPageUrl ?? payloadUrl);
  }
  const pageUrl = await resolveTrustedTargetPageUrl(payloadUrl, targetTabId);
  if (!pageUrl) {
    return { ok: false, code: 'INVALID_PAGE_URL', error: '无效的页面地址。' };
  }
  if (expectedPageUrl !== undefined) {
    const expectedNorm = normalizePageUrl(expectedPageUrl);
    if (!expectedNorm || expectedNorm !== pageUrl) {
      return { ok: false, code: 'PAGE_MISMATCH', error: '当前页面已切换，请重试。' };
    }
  }
  return { ok: true, pageUrl };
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
  rawMessage: unknown,
  sender?: chrome.runtime.MessageSender,
): Promise<RuntimeResponse> {
  try {
    const validated = validateRuntimeRequest(rawMessage);
    if (!validated.ok) {
      return { ok: false, error: validated.error, code: validated.code };
    }

    const ctx = classifySender(sender);
    if (ctx.kind === 'untrusted') {
      return FORBIDDEN_RESPONSE;
    }

    const message = validated.value;
    const isTrusted = ctx.kind === 'popup' || ctx.kind === 'study';

    switch (message.type) {
      case 'GET_PUBLIC_SETTINGS': {
        if (ctx.kind === 'content') {
          const enrolled = await verifyAndEnrollContentDocument(ctx);
          if (!enrolled.ok) {
            return { ok: false, error: enrolled.error, code: enrolled.code };
          }
          const pub = await loadPublicSettings();
          return { ok: true, data: projectContentSettings(pub, ctx.tabUrl) };
        }
        const pub = await loadPublicSettings();
        return { ok: true, data: projectContentSettings(pub) };
      }

      case 'GET_ADMIN_SETTINGS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: await loadAdminSettings() };
      }

      case 'GET_SETTINGS': {
        if (ctx.kind === 'content') {
          const enrolled = await verifyAndEnrollContentDocument(ctx);
          if (!enrolled.ok) {
            return { ok: false, error: enrolled.error, code: enrolled.code };
          }
          const pub = await loadPublicSettings();
          return { ok: true, data: projectContentSettings(pub, ctx.tabUrl) };
        }
        return { ok: true, data: await loadAdminSettings() };
      }

      case 'SAVE_SETTINGS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const nextPublic = await savePublicSettings(message.patch as PublicSettingsPatch);
        await syncOriginStripRules(nextPublic);
        await syncRegisteredContentScripts(nextPublic.siteAutoAttach);
        await broadcastPublicSettingsToTabs(nextPublic);
        return { ok: true, data: await loadAdminSettings() };
      }

      case 'SET_SHOW_FLOATING_DOCK': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const updated = await setShowFloatingDock(message.show);
        await broadcastPublicSettingsToTabs(updated);
        return { ok: true, data: updated };
      }

      case 'SET_SITE_AUTO_ATTACH': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const current = await loadPublicSettings();
        let nextAllSites = current.siteAutoAttach.allSites;
        const nextOriginSet = new Set(current.siteAutoAttach.origins);
        let normalizedOrigin: string | null = null;

        if (message.allSites !== undefined) {
          nextAllSites = message.allSites;
        }
        if (message.origin !== undefined && message.enabled !== undefined) {
          normalizedOrigin = normalizeOriginPattern(message.origin);
          if (!normalizedOrigin) {
            return {
              ok: false,
              error: '无效的站点来源地址。',
              code: 'INVALID_PAYLOAD',
            };
          }
          if (message.enabled) {
            nextOriginSet.add(normalizedOrigin);
          } else {
            nextOriginSet.delete(normalizedOrigin);
          }
        }

        const updated = await setSiteAutoAttach({
          allSites: nextAllSites,
          origins: Array.from(nextOriginSet),
        });
        if (message.enabled === false || message.allSites === false) {
          await reconcilePermissionsChange({
            pubSettings: updated,
            removedOrigins:
              message.allSites === false ? [] : normalizedOrigin ? [normalizedOrigin] : [],
          });
        } else {
          await syncRegisteredContentScripts(updated.siteAutoAttach);
        }
        return { ok: true, data: updated };
      }

      case 'GET_PERMISSION_STATE': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const pub = await loadPublicSettings();
        const grantedOrigins = await getGrantedOrigins();
        const normalizedGranted = grantedOrigins.map((g) => g.trim()).filter(Boolean);
        const allSitesGranted =
          normalizedGranted.includes('<all_urls>') ||
          normalizedGranted.includes('*://*/*') ||
          (normalizedGranted.includes('http://*/*') && normalizedGranted.includes('https://*/*'));

        let targetTab: chrome.tabs.Tab | undefined;
        if (typeof chrome !== 'undefined' && chrome.tabs) {
          if (message.targetTabId !== undefined && typeof chrome.tabs.get === 'function') {
            try {
              targetTab = await chrome.tabs.get(message.targetTabId);
            } catch {
              targetTab = undefined;
            }
          } else if (typeof chrome.tabs.query === 'function') {
            try {
              const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
              targetTab = active;
            } catch {
              targetTab = undefined;
            }
          }
        }

        const activeTabOrigin = targetTab?.url
          ? (normalizeOriginPattern(targetTab.url) ?? undefined)
          : undefined;
        const hasActiveTabSitePermission = activeTabOrigin
          ? await hasHostPermission(activeTabOrigin)
          : false;

        const primaryUrlCheck = validateLlmBaseUrl(pub.primaryProvider.baseUrl);
        const primaryProviderOrigin = primaryUrlCheck.ok
          ? primaryUrlCheck.originPattern
          : normalizeOriginPattern(pub.primaryProvider.baseUrl);
        const primaryProviderGranted = primaryProviderOrigin
          ? await hasHostPermission(primaryProviderOrigin)
          : false;

        const fastUrlCheck = pub.fastTranslationProvider
          ? validateLlmBaseUrl(pub.fastTranslationProvider.baseUrl)
          : null;
        const fastProviderOrigin = pub.fastTranslationProvider
          ? fastUrlCheck?.ok
            ? fastUrlCheck.originPattern
            : normalizeOriginPattern(pub.fastTranslationProvider.baseUrl)
          : null;
        const fastProviderGranted = fastProviderOrigin
          ? await hasHostPermission(fastProviderOrigin)
          : false;

        let hasStoredPageCache = (await getTranslationCacheCount()) > 0;
        if (!hasStoredPageCache && typeof indexedDB !== 'undefined') {
          const db = await getDb();
          hasStoredPageCache = (await db.count('pageTranslationStates')) > 0;
        }

        const snapshot: PermissionStateSnapshot = {
          hasActiveTabSitePermission,
          ...(activeTabOrigin !== undefined ? { activeTabOrigin } : {}),
          allSitesGranted,
          allSitesEnabled: pub.siteAutoAttach.allSites,
          enabledSiteOrigins: [...pub.siteAutoAttach.origins],
          primaryProviderOrigin,
          primaryProviderGranted,
          fastProviderOrigin,
          fastProviderGranted,
          hasStoredPageCache,
        };
        return { ok: true, data: snapshot };
      }

      case 'GET_DUE_WORDS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: await getDueWords() };
      }

      case 'GET_WORD_BY_LEMMA': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: (await getWordByLemma(message.lemma)) ?? null };
      }

      case 'LIST_WORDS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: await listWords() };
      }

      case 'LIST_SENTENCES': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: await listSentences() };
      }

      case 'GET_DUE_SENTENCES': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        return { ok: true, data: await getDueSentences() };
      }

      case 'GET_STATS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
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

      case 'GET_SCAN_VOCABULARY': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const dueWords = await getDueWords();
        const entries: ScanVocabularyEntry[] = dueWords.map((w) => ({
          lemma: w.lemma,
          inflections: [...w.inflections],
        }));
        return { ok: true, data: entries };
      }

      case 'GET_WORD_FOR_TAB': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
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
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const safeSourceUrl =
          sanitizeHttpUrl(resolveNotebookSourceUrl(message.input.sourceUrl, sender)) ?? '';
        const res = await upsertWordSense({ ...message.input, sourceUrl: safeSourceUrl });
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
          const followUpWriteToken = await issueFollowUpWriteToken({
            tabId: ctx.tabId,
            documentId: ctx.documentId,
            targetKind: 'word',
            targetId: res.word.id,
            senseId: res.sense.senseId,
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
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        await removeWordSense(message.wordId, message.senseId);
        return { ok: true, data: true };
      }

      case 'UPSERT_SENTENCE': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const safeSourceUrl =
          sanitizeHttpUrl(resolveNotebookSourceUrl(message.input.sourceUrl, sender)) ?? '';
        const res = await upsertSentence({ ...message.input, sourceUrl: safeSourceUrl });
        if (ctx.kind === 'content') {
          const undoToken = !res.deduplicated
            ? await issueUndoToken({
                tabId: ctx.tabId,
                documentId: ctx.documentId,
                targetKind: 'sentence',
                targetId: res.entry.id,
              })
            : undefined;
          const followUpWriteToken = await issueFollowUpWriteToken({
            tabId: ctx.tabId,
            documentId: ctx.documentId,
            targetKind: 'sentence',
            targetId: res.entry.id,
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
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        await deleteSentence(message.id);
        return { ok: true, data: true };
      }

      case 'UNDO_TAB_SAVE': {
        if (ctx.kind !== 'content') {
          return FORBIDDEN_RESPONSE;
        }
        if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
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
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const bundleCheck = validateExportBundleJson(message.rawJson);
        if (!bundleCheck.ok) {
          return { ok: false, error: bundleCheck.error, code: bundleCheck.code };
        }
        const result = await importBundleFromJson(message.rawJson);
        return { ok: true, data: result };
      }

      case 'RECORD_WORD_ENCOUNTER': {
        if (ctx.kind === 'content') {
          if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
            return STALE_DOCUMENT_RESPONSE;
          }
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
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const updated = await appendWordFollowUp(
          message.wordId,
          message.senseId,
          message.messages,
        );
        return { ok: true, data: updated };
      }

      case 'APPEND_SENTENCE_FOLLOWUP': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const updated = await appendSentenceFollowUp(message.sentenceId, message.messages);
        return { ok: true, data: updated };
      }

      case 'RECORD_SENTENCE_REVIEW': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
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
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const pub = await loadPublicSettings();
        const slotName = message.slot ?? 'primary';
        const fallbackPub =
          slotName === 'fast' && pub.fastTranslationProvider
            ? pub.fastTranslationProvider
            : pub.primaryProvider;
        const draft: Omit<ProviderConfig, 'apiKey'> = {
          id: message.provider.id ?? fallbackPub.id,
          name: message.provider.name ?? fallbackPub.name,
          type: message.provider.type ?? fallbackPub.type,
          baseUrl: message.provider.baseUrl ?? fallbackPub.baseUrl,
          model: message.provider.model ?? fallbackPub.model,
          stripOriginHeader: message.provider.stripOriginHeader ?? fallbackPub.stripOriginHeader,
        };
        const resolved = await resolveDiagnosticProviderConfig({
          slot: slotName,
          draft,
          apiKeyAction: message.apiKeyAction,
          explicitApiKey: 'apiKey' in message.provider ? message.provider.apiKey : undefined,
        });
        if (!resolved.ok) {
          return { ok: false, error: resolved.error, code: resolved.code };
        }
        const provider = resolved.provider;
        const providerOrigin = new URL(provider.baseUrl).origin;
        const controller = new AbortController();
        const slot = acquireLlmSlot({
          kind: 'diagnostic',
          tabId: ctx.kind === 'study' ? ctx.tabId : undefined,
          origin: providerOrigin,
          controller,
        });
        if (!slot.ok) {
          return { ok: false, error: slot.error, code: slot.code };
        }
        try {
          await ensureDnrReady(loadPublicSettings);
          return await withTemporaryOriginStripRule(provider, async () => {
            const client = createLlmClient(provider);
            try {
              const res = await client.testConnection(controller.signal);
              await persistUsage({
                pageUrl: '',
                pageTitle: '连接测试',
                provider,
                customPricing: pub.customModelPricing,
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
                  customPricing: pub.customModelPricing,
                  kind: 'TEST_CONNECTION',
                  usage: err.partialUsage,
                  partialOrFailed: true,
                });
              }
              throw err;
            }
          });
        } finally {
          slot.release();
        }
      }

      case 'LIST_MODELS': {
        if (!isTrusted) {
          return FORBIDDEN_RESPONSE;
        }
        const pub = await loadPublicSettings();
        const slotName = message.slot ?? 'primary';
        const fallbackPub =
          slotName === 'fast' && pub.fastTranslationProvider
            ? pub.fastTranslationProvider
            : pub.primaryProvider;
        const draft: Omit<ProviderConfig, 'apiKey'> = {
          id: message.provider.id ?? fallbackPub.id,
          name: message.provider.name ?? fallbackPub.name,
          type: message.provider.type ?? fallbackPub.type,
          baseUrl: message.provider.baseUrl ?? fallbackPub.baseUrl,
          model: message.provider.model ?? fallbackPub.model,
          stripOriginHeader: message.provider.stripOriginHeader ?? fallbackPub.stripOriginHeader,
        };
        const resolved = await resolveDiagnosticProviderConfig({
          slot: slotName,
          draft,
          apiKeyAction: message.apiKeyAction,
          explicitApiKey: 'apiKey' in message.provider ? message.provider.apiKey : undefined,
        });
        if (!resolved.ok) {
          return { ok: false, error: resolved.error, code: resolved.code };
        }
        const provider = resolved.provider;
        const providerOrigin = new URL(provider.baseUrl).origin;
        const controller = new AbortController();
        const slot = acquireLlmSlot({
          kind: 'diagnostic',
          tabId: ctx.kind === 'study' ? ctx.tabId : undefined,
          origin: providerOrigin,
          controller,
        });
        if (!slot.ok) {
          return { ok: false, error: slot.error, code: slot.code };
        }
        try {
          await ensureDnrReady(loadPublicSettings);
          return await withTemporaryOriginStripRule(provider, async () => {
            const client = createLlmClient(provider);
            const models = await client.listModels(controller.signal);
            return { ok: true, data: models };
          });
        } finally {
          slot.release();
        }
      }

      case 'TRANSLATE_BATCH': {
        let pageUrl: string;
        if (ctx.kind === 'content') {
          const binding = await verifyContentPageBinding(
            ctx,
            message.expectedPageUrl ?? message.pageUrl,
          );
          if (!binding.ok) {
            return { ok: false, error: binding.error, code: binding.code };
          }
          pageUrl = binding.pageUrl;
        } else {
          pageUrl = message.pageUrl ? normalizePageUrl(message.pageUrl) : '';
        }

        if (message.texts.length === 0) {
          return { ok: true, data: [] };
        }

        const pub = await loadPublicSettings();
        const slotName = pub.fastTranslationProvider ? 'fast' : 'primary';
        const resolved = await resolveRuntimeProviderConfig(slotName);
        if (!resolved.ok) {
          return { ok: false, error: resolved.error, code: resolved.code };
        }
        if (!resolved.provider) {
          return {
            ok: false,
            error: '请先在“安静书房 → 模型设置”中配置模型接口。',
            code: 'MISSING_CONFIG',
          };
        }
        const provider = resolved.provider;
        const translationStyle = message.translationStyle ?? pub.translationStyle;
        const bypassCache = Boolean(message.bypassCache);
        const prepared = (await prepareBatchTranslation({
          texts: message.texts,
          pageUrl,
          provider,
          translationStyle,
          bypassCache,
          expectedPageUrl: message.expectedPageUrl,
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
              customPricing: pub.customModelPricing,
              kind: 'TRANSLATE_BATCH',
              usage: ZERO_API_USAGE,
              cacheHitCount: prepared.hitCount,
              savedEstimatedTokens: prepared.savedEstimatedTokens,
            });
          }
          return { ok: true, data: prepared.finalTranslations };
        }

        await ensureDnrReady(loadPublicSettings);
        const providerOrigin = new URL(provider.baseUrl).origin;
        const controller = new AbortController();
        const slot = acquireLlmSlot({
          kind: 'batch',
          tabId: ctx.kind === 'content' || ctx.kind === 'study' ? ctx.tabId : undefined,
          origin: providerOrigin,
          controller,
        });
        if (!slot.ok) {
          return { ok: false, error: slot.error, code: slot.code };
        }

        let raw: string;
        let usage: TokenUsage;
        try {
          const client = createLlmClient(provider);
          const effectiveContextBefore = buildEffectiveBatchContext(
            message.contextBefore,
            message.texts,
            prepared.missingIndices,
            prepared.cachedMap,
          );
          try {
            const res = await client.chatWithUsage(
              buildSectionedBatchMessages(
                prepared.missingTexts,
                message.pageTitle,
                prepared.translationStyle,
                effectiveContextBefore,
              ),
              { temperature: 0.2, signal: controller.signal },
            );
            raw = res.text;
            usage = res.usage;
          } catch (err) {
            if (err instanceof LlmError && err.partialUsage) {
              await persistUsage({
                pageUrl,
                pageTitle: message.pageTitle,
                provider,
                customPricing: pub.customModelPricing,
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
                customPricing: pub.customModelPricing,
                kind: 'TRANSLATE_BATCH',
                usage: ZERO_API_USAGE,
                cacheHitCount: prepared.hitCount,
                savedEstimatedTokens: prepared.savedEstimatedTokens,
                partialOrFailed: true,
              });
            }
            throw err;
          }
        } finally {
          slot.release();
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
          customPricing: pub.customModelPricing,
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
        if (ctx.kind === 'content') {
          if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
            return STALE_DOCUMENT_RESPONSE;
          }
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

      case 'GET_PAGE_TRANSLATION_STATE': {
        const resolvedUrl = await resolveScopedReadPageUrl(ctx, message.pageUrl, message.targetTabId);
        if (!resolvedUrl.ok) {
          return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
        }
        const pub = await loadPublicSettings();
        const provider = pub.fastTranslationProvider ?? pub.primaryProvider;
        const translationStyle = message.translationStyle ?? pub.translationStyle;
        const state = resolvedUrl.pageUrl
          ? await getPageTranslationState(resolvedUrl.pageUrl, { ...provider, translationStyle })
          : null;
        if (ctx.kind === 'content') {
          const projected: ContentPageTranslationStateView | null = state
            ? {
                mode: state.mode,
                hasLiveCache: state.hasLiveCache,
                liveCacheCount: state.liveCacheCount,
                matchesActiveProvider: state.matchesActiveProvider,
                updatedAt: state.updatedAt,
              }
            : null;
          return { ok: true, data: projected };
        }
        return { ok: true, data: state };
      }

      case 'SAVE_PAGE_TRANSLATION_STATE': {
        const resolvedUrl = await resolveScopedWritePageUrl(
          ctx,
          message.pageUrl,
          message.expectedPageUrl,
          message.targetTabId,
        );
        if (!resolvedUrl.ok) {
          return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
        }
        const pageUrl = resolvedUrl.pageUrl;
        return runSerializedProfileOp<RuntimeResponse>(async () => {
          const reconciled = await reconcileActiveProfileMetaLocked();
          const hasScopedProfile =
            message.expectedProviderFingerprint !== undefined ||
            message.translationStyle !== undefined ||
            message.expectedProfileGeneration !== undefined;
          if (hasScopedProfile) {
            const publicFp = makePublicProviderFingerprint(reconciled.provider);
            const fpMismatch =
              message.expectedProviderFingerprint !== undefined &&
              message.expectedProviderFingerprint !== reconciled.activeBaseFp &&
              message.expectedProviderFingerprint !== publicFp;
            if (
              fpMismatch ||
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
          if (ctx.kind === 'content') {
            return {
              ok: true,
              data: { mode: saved.mode, updatedAt: saved.updatedAt },
            };
          }
          return { ok: true, data: saved };
        });
      }

      case 'CLEAR_PAGE_TRANSLATION_CACHE': {
        const resolvedUrl = await resolveScopedWritePageUrl(
          ctx,
          message.pageUrl,
          message.expectedPageUrl,
          message.targetTabId,
        );
        if (!resolvedUrl.ok) {
          return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
        }
        const pageUrl = resolvedUrl.pageUrl;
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
          const publicFp = makePublicProviderFingerprint(reconciled.provider);
          const fpMismatch =
            message.expectedProviderFingerprint !== undefined &&
            message.expectedProviderFingerprint !== reconciled.activeBaseFp &&
            message.expectedProviderFingerprint !== publicFp;
          if (
            fpMismatch ||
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
        if (!isTrusted) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const clearedCount = await clearAllTranslationCache();
        return { ok: true, data: { clearedCount } };
      }

      case 'GET_TRANSLATION_CACHE_STATS': {
        if (!isTrusted) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const count = await getTranslationCacheCount();
        return { ok: true, data: { count } };
      }

      case 'GET_PAGE_USAGE': {
        const resolvedUrl = await resolveScopedReadPageUrl(ctx, message.pageUrl, message.targetTabId);
        if (!resolvedUrl.ok) {
          return { ok: false, error: resolvedUrl.error, code: resolvedUrl.code };
        }
        const summary = await getPageUsageSummary(resolvedUrl.pageUrl);
        return { ok: true, data: summary };
      }

      case 'GET_USAGE_SUMMARY': {
        if (!isTrusted) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        const summary = await getGlobalUsageSummary(message.limit);
        return { ok: true, data: summary };
      }

      case 'CLEAR_USAGE_LOGS': {
        if (!isTrusted) {
          return FORBIDDEN_GLOBAL_RESPONSE;
        }
        await clearUsageLogs();
        return { ok: true, data: true };
      }

      case 'SET_DOCK_DOMAIN_HIDDEN': {
        let targetDomain = message.domain;
        if (ctx.kind === 'content') {
          if (!(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
            return STALE_DOCUMENT_RESPONSE;
          }
          const senderHost = new URL(ctx.origin).hostname.toLowerCase();
          if (message.domain.trim().toLowerCase() !== senderHost) {
            return {
              ok: false,
              error: '网页上下文只能修改当前站点的悬浮球显示状态。',
              code: 'FORBIDDEN',
            };
          }
          targetDomain = senderHost;
        } else if (
          message.targetTabId !== undefined &&
          typeof chrome !== 'undefined' &&
          typeof chrome.tabs?.get === 'function'
        ) {
          try {
            const tab = await chrome.tabs.get(message.targetTabId);
            const safeTabUrl = sanitizeHttpUrl(tab?.url);
            if (safeTabUrl) {
              targetDomain = new URL(safeTabUrl).hostname.toLowerCase();
            }
          } catch {
            // Fall back to message.domain
          }
        }
        const updated = await setDockDomainHidden(targetDomain, message.hidden);
        await broadcastPublicSettingsToTabs(updated);
        return {
          ok: true,
          data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
        };
      }

      case 'SET_FLOATING_DOCK_TOP_RATIO': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const updated = await setFloatingDockTopRatio(message.ratio);
        await broadcastPublicSettingsToTabs(updated);
        return {
          ok: true,
          data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
        };
      }

      case 'SET_TRANSLATION_STYLE': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const updated = await setTranslationStyle(message.style);
        await broadcastPublicSettingsToTabs(updated);
        return {
          ok: true,
          data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
        };
      }

      case 'SET_HIGHLIGHT_KEY_POINTS': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const updated = await setHighlightKeyPoints(message.enabled);
        await broadcastPublicSettingsToTabs(updated);
        return {
          ok: true,
          data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
        };
      }

      case 'SET_PREFERRED_TRANSLATION_MODE': {
        if (ctx.kind === 'content' && !(await isDocumentCurrentForTab(ctx.tabId, ctx.documentId))) {
          return STALE_DOCUMENT_RESPONSE;
        }
        const updated = await setPreferredTranslationMode(message.mode);
        await broadcastPublicSettingsToTabs(updated);
        return {
          ok: true,
          data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
        };
      }

      default: {
        const _exhaustive: never = message;
        return {
          ok: false,
          error: `未知的请求类型：${String((_exhaustive as { type?: unknown })?.type ?? '')}`,
          code: 'INVALID_PAYLOAD',
        };
      }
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
