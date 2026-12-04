import { toRuntimeErrorResponse } from '../shared/errors';
import type { RuntimeResponse } from '../shared/types/messages';
import { validateRuntimeRequest } from '../shared/validation/runtime-schemas';
import { handleDiagnosticsMessage } from './services/diagnostics-service';
import { handleGlossaryMessage } from './services/glossary-service';
import { handleNotebookMessage } from './services/notebook-service';
import {
  FORBIDDEN_RESPONSE,
  isTrustedSender,
  type ServiceContext,
} from './services/page-scope';
import { handlePermissionMessage } from './services/permission-service';
import { handleSettingsMessage } from './services/settings-service';
import {
  clearStudyTabThrottle,
  handleStudyMessage,
  resetStudyTabThrottleForTest,
} from './services/study-service';
import { handleTranslationMessage } from './services/translation-service';
import { handleUsageMessage } from './services/usage-service';
import {
  classifySender,
  isTrustedExtensionSurface,
  resolveAuthoritativePageUrl,
} from './trust';

export { isTrustedExtensionSurface, resolveAuthoritativePageUrl };
export {
  clearStudyTabThrottle as clearRouterTabState,
  resetStudyTabThrottleForTest as resetRouterStateForTest,
};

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
    const scope: ServiceContext = {
      ctx,
      sender,
      isTrusted: isTrustedSender(ctx),
    };

    switch (message.type) {
      case 'GET_PUBLIC_SETTINGS':
      case 'GET_ADMIN_SETTINGS':
      case 'GET_SETTINGS':
      case 'SAVE_SETTINGS':
      case 'SET_SHOW_FLOATING_DOCK':
      case 'SET_DOCK_DOMAIN_HIDDEN':
      case 'SET_FLOATING_DOCK_TOP_RATIO':
      case 'SET_TRANSLATION_STYLE':
      case 'SET_HIGHLIGHT_KEY_POINTS':
      case 'SET_PREFERRED_TRANSLATION_MODE':
        return await handleSettingsMessage(message, scope);

      case 'SET_SITE_AUTO_ATTACH':
      case 'GET_PERMISSION_STATE':
        return await handlePermissionMessage(message, scope);

      case 'TEST_CONNECTION':
      case 'LIST_MODELS':
        return await handleDiagnosticsMessage(message, scope);

      case 'TRANSLATE_BATCH':
      case 'GET_PAGE_TRANSLATION_STATE':
      case 'SAVE_PAGE_TRANSLATION_STATE':
      case 'CLEAR_PAGE_TRANSLATION_CACHE':
      case 'CLEAR_ALL_TRANSLATION_CACHE':
      case 'GET_TRANSLATION_CACHE_STATS':
        return await handleTranslationMessage(message, scope);

      case 'GET_DUE_WORDS':
      case 'GET_WORD_BY_LEMMA':
      case 'LIST_WORDS':
      case 'LIST_SENTENCES':
      case 'GET_DUE_SENTENCES':
      case 'GET_STATS':
      case 'GET_SCAN_VOCABULARY':
      case 'GET_WORD_FOR_TAB':
      case 'UPSERT_WORD_SENSE':
      case 'REMOVE_WORD_SENSE':
      case 'DELETE_WORD':
      case 'SET_WORD_MUTED':
      case 'SET_SENSE_STATE':
      case 'UPSERT_SENTENCE':
      case 'DELETE_SENTENCE':
      case 'SET_SENTENCE_STATE':
      case 'UNDO_TAB_SAVE':
      case 'IMPORT_NOTEBOOK_BUNDLE':
      case 'EXPORT_NOTEBOOK_BUNDLE':
      case 'LIST_LEARNING_ITEMS':
      case 'GET_DUE_LEARNING_ITEMS':
      case 'RECORD_WORD_ENCOUNTER':
      case 'APPEND_WORD_FOLLOWUP':
      case 'APPEND_SENTENCE_FOLLOWUP':
      case 'RECORD_SENTENCE_REVIEW':
      case 'SAVE_SENTENCE_IMITATION':
        return await handleNotebookMessage(message, scope);

      case 'OPEN_STUDY_TAB':
        return await handleStudyMessage(message, scope);

      case 'GET_PAGE_USAGE':
      case 'GET_USAGE_SUMMARY':
      case 'CLEAR_USAGE_LOGS':
      case 'GET_BUDGET_STATUS':
      case 'RESET_BUDGET_COUNTER':
        return await handleUsageMessage(message, scope);

      case 'LIST_GLOSSARY_ENTRIES':
      case 'UPSERT_GLOSSARY_ENTRY':
      case 'DELETE_GLOSSARY_ENTRY':
      case 'GET_GLOSSARY_SNAPSHOT':
        return await handleGlossaryMessage(message, scope);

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
    return toRuntimeErrorResponse(err);
  }
}
