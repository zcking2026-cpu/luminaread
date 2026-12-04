import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import { handleDiagnosticsMessage } from './diagnostics-service';
import { handleFeedbackMessage } from './feedback-service';
import { handleGlossaryMessage } from './glossary-service';
import { handleNotebookMessage } from './notebook-service';
import type { ServiceContext } from './page-scope';
import { handlePermissionMessage } from './permission-service';
import { handleSettingsMessage } from './settings-service';
import { handleStudyMessage } from './study-service';
import { handleTranslationMessage } from './translation-service';
import { handleUsageMessage } from './usage-service';

export async function dispatchRuntimeRequest(
  message: RuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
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
    case 'SET_SCOPED_PREFERENCE':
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
    case 'UPSERT_CONCEPT_CARD':
    case 'DELETE_CONCEPT_CARD':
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
    case 'SYNC_INFERRED_REVISION':
      return await handleGlossaryMessage(message, scope);

    case 'LIST_PAGE_REVISIONS':
    case 'UPSERT_TRANSLATION_REVISION':
    case 'REBIND_TRANSLATION_REVISION':
    case 'DELETE_TRANSLATION_REVISION':
    case 'CREATE_ERROR_REPORT':
    case 'LIST_ERROR_REPORTS':
    case 'DELETE_ERROR_REPORT':
    case 'EXPORT_ERROR_REPORTS':
      return await handleFeedbackMessage(message, scope);

    default: {
      const _exhaustive: never = message;
      return {
        ok: false,
        error: `未知的请求类型：${String((_exhaustive as { type?: unknown })?.type ?? '')}`,
        code: 'INVALID_PAYLOAD',
      };
    }
  }
}
