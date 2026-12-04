import { useCallback, useEffect, useRef } from 'react';
import type {
  ContentCommand,
  PageStateResponse,
  PageTranslationMode,
} from '../../shared/types/messages';
import type { BilingualStyle, ContentPublicSettings } from '../../shared/types/settings';
import { normalizePageUrl } from '../../shared/utils/url';

export type ContentCommandHandler = (
  msg: ContentCommand,
  sendResponse: (response?: unknown) => void,
) => boolean | void;

export interface UseContentCommandsOptions {
  registerCommandHandler?: (handler: ContentCommandHandler) => () => void;
  onPublicSettingsUpdated: (settings: ContentPublicSettings) => void;
  onGlossaryUpdated?: (glossaryRevision: number, affectedTerms: string[]) => void;
  onOpenDialogBubble: () => void;
  onSetTranslationMode: (mode: PageTranslationMode) => void;
  onToggleBilingual: () => PageTranslationMode;
  onContinueLiveTranslation: (expectedPageUrl: string) => boolean;
  onSetBilingualStyle: (style: BilingualStyle) => void;
  getPageState: () => PageStateResponse;
  onRefreshWordScan: () => Promise<boolean>;
  onTeardown?: (reason: 'permission_revoked' | 'disabled') => void;
}

function isExpectedUrlMismatched(msg: ContentCommand): boolean {
  if (
    'expectedUrl' in msg &&
    typeof msg.expectedUrl === 'string' &&
    msg.expectedUrl.length > 0
  ) {
    return normalizePageUrl(msg.expectedUrl) !== normalizePageUrl(window.location.href);
  }
  return false;
}

/**
 * Registers the content command handler (either into the single content runtime
 * dispatcher or the standalone `chrome.runtime.onMessage` fallback), enforces
 * `expectedUrl` binding, and routes all ContentCommand variants.
 */
export function useContentCommands({
  registerCommandHandler,
  onPublicSettingsUpdated,
  onGlossaryUpdated,
  onOpenDialogBubble,
  onSetTranslationMode,
  onToggleBilingual,
  onContinueLiveTranslation,
  onSetBilingualStyle,
  getPageState,
  onRefreshWordScan,
  onTeardown,
}: UseContentCommandsOptions) {
  const callbacksRef = useRef({
    onPublicSettingsUpdated,
    onGlossaryUpdated,
    onOpenDialogBubble,
    onSetTranslationMode,
    onToggleBilingual,
    onContinueLiveTranslation,
    onSetBilingualStyle,
    getPageState,
    onRefreshWordScan,
    onTeardown,
  });
  callbacksRef.current = {
    onPublicSettingsUpdated,
    onGlossaryUpdated,
    onOpenDialogBubble,
    onSetTranslationMode,
    onToggleBilingual,
    onContinueLiveTranslation,
    onSetBilingualStyle,
    getPageState,
    onRefreshWordScan,
    onTeardown,
  };

  const handleCommand = useCallback<ContentCommandHandler>((msg, sendResponse) => {
    const cbs = callbacksRef.current;

    if (msg.type === 'PING_CONTENT_READY') {
      if (isExpectedUrlMismatched(msg)) {
        sendResponse({ ok: false, ready: false });
        return false;
      }
      sendResponse({ ok: true, ready: true });
      return false;
    }

    if (msg.type === 'TEARDOWN_CONTENT_INSTANCE') {
      cbs.onTeardown?.(msg.reason);
      sendResponse({ ok: true });
      return false;
    }

    if (isExpectedUrlMismatched(msg)) {
      sendResponse({ ok: false, code: 'PAGE_MISMATCH' });
      return false;
    }

    switch (msg.type) {
      case 'PUBLIC_SETTINGS_UPDATED':
        if (msg.settings && typeof msg.settings === 'object') {
          cbs.onPublicSettingsUpdated(msg.settings);
        }
        sendResponse({ ok: true });
        return false;

      case 'GLOSSARY_UPDATED':
        cbs.onGlossaryUpdated?.(
          msg.glossaryRevision,
          Array.isArray(msg.affectedTerms) ? msg.affectedTerms : [],
        );
        sendResponse({ ok: true });
        return false;

      case 'OPEN_DIALOG_BUBBLE':
        cbs.onOpenDialogBubble();
        sendResponse({ ok: true });
        return false;

      case 'SET_TRANSLATION_MODE':
        cbs.onSetTranslationMode(msg.mode);
        sendResponse({ ok: true, mode: msg.mode });
        return false;

      case 'TOGGLE_BILINGUAL': {
        const nextMode = cbs.onToggleBilingual();
        sendResponse({ ok: true, enabled: nextMode !== 'off', mode: nextMode });
        return false;
      }

      case 'CONTINUE_LIVE_TRANSLATION': {
        const ok = cbs.onContinueLiveTranslation(normalizePageUrl(msg.expectedPageUrl));
        if (!ok) {
          sendResponse({ ok: false, error: 'PAGE_CHANGED' });
          return false;
        }
        sendResponse({ ok: true });
        return false;
      }

      case 'SET_BILINGUAL_STYLE':
        cbs.onSetBilingualStyle(msg.style);
        sendResponse({ ok: true });
        return false;

      case 'GET_PAGE_STATE':
        sendResponse(cbs.getPageState());
        return false;

      case 'REFRESH_WORD_SCAN':
        void cbs
          .onRefreshWordScan()
          .then((ok) => {
            sendResponse({ ok });
          })
          .catch(() => {
            sendResponse({ ok: false });
          });
        return true;

      default:
        return false;
    }
  }, []);

  const commandHandlerRef = useRef<ContentCommandHandler>(handleCommand);
  commandHandlerRef.current = handleCommand;

  // Wire into the single content runtime listener when provided, or fall back to chrome.runtime.onMessage in standalone tests
  useEffect(() => {
    const stableHandler: ContentCommandHandler = (msg, sendResponse) =>
      commandHandlerRef.current(msg, sendResponse);

    if (registerCommandHandler) {
      return registerCommandHandler(stableHandler);
    }

    if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage) return;

    const fallbackListener = (
      rawMsg: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      const ownExtId = typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined;
      if (ownExtId && sender?.id !== ownExtId) {
        return false;
      }
      if (
        !rawMsg ||
        typeof rawMsg !== 'object' ||
        typeof (rawMsg as { type?: unknown }).type !== 'string'
      ) {
        return false;
      }
      const msg = rawMsg as ContentCommand;
      if (msg.type !== 'PING_CONTENT_READY' && isExpectedUrlMismatched(msg)) {
        sendResponse({ ok: false, code: 'PAGE_MISMATCH' });
        return false;
      }
      return stableHandler(msg, sendResponse) === true;
    };

    chrome.runtime.onMessage.addListener(fallbackListener);
    return () => chrome.runtime.onMessage.removeListener(fallbackListener);
  }, [registerCommandHandler]);
}
