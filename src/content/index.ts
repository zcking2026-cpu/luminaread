import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { sendBgMessage } from '../shared/messaging';
import type { ContentCommand } from '../shared/types/messages';
import {
  DEFAULT_PUBLIC_SETTINGS,
  type ContentPublicSettings,
} from '../shared/types/settings';
import { normalizePageUrl } from '../shared/utils/url';
import { BilingualTranslator } from './bilingual-translator';
import { ContentApp, type ContentCommandHandler } from './components/ContentApp';
import pageMarkersCss from './styles/page-markers.css?inline';
import shadowCss from './styles/shadow.css?inline';
import { createTranslateBatchStreamBridge } from './translate-batch-bridge';
import type { TranslatorCallbackProps, TranslatorCallbacks } from './translator-port';
import { WordScanner } from './word-scanner';

const ROOT_ID = 'luminaread-root';
const MARKER_STYLE_ID = 'luminaread-page-markers-style';
const MAX_PENDING_COMMANDS = 50;

export const CONTENT_RUNTIME_KEY = Symbol.for('luminaread.content.runtime.v1');

export const DEFAULT_CONTENT_PUBLIC_SETTINGS: ContentPublicSettings = {
  settingsSyncVersion: DEFAULT_PUBLIC_SETTINGS.settingsSyncVersion,
  profileGeneration: DEFAULT_PUBLIC_SETTINGS.profileGeneration,
  activeProviderFingerprint: '',
  activeModelLabel:
    DEFAULT_PUBLIC_SETTINGS.primaryProvider.model.trim() ||
    DEFAULT_PUBLIC_SETTINGS.primaryProvider.name ||
    '未配置模型',
  autoSaveLookups: DEFAULT_PUBLIC_SETTINGS.autoSaveLookups,
  showSelectionTrigger: DEFAULT_PUBLIC_SETTINGS.showSelectionTrigger,
  globalDoNotDisturb: DEFAULT_PUBLIC_SETTINGS.globalDoNotDisturb,
  theme: DEFAULT_PUBLIC_SETTINGS.theme,
  bilingualStyle: DEFAULT_PUBLIC_SETTINGS.bilingualStyle,
  preferredTranslationMode: DEFAULT_PUBLIC_SETTINGS.preferredTranslationMode,
  translationStyle: DEFAULT_PUBLIC_SETTINGS.translationStyle,
  highlightKeyPoints: DEFAULT_PUBLIC_SETTINGS.highlightKeyPoints,
  showFloatingDock: DEFAULT_PUBLIC_SETTINGS.showFloatingDock,
  floatingDockTopRatio: DEFAULT_PUBLIC_SETTINGS.floatingDockTopRatio,
  autoRestorePageTranslation: DEFAULT_PUBLIC_SETTINGS.autoRestorePageTranslation,
  isCurrentDomainMuted: false,
  isDockHiddenOnCurrentDomain: false,
  persistScopedPreferences: DEFAULT_PUBLIC_SETTINGS.persistScopedPreferences ?? true,
  proactiveAssistEnabled: DEFAULT_PUBLIC_SETTINGS.proactiveAssistEnabled ?? false,
  effectivePreferenceScope: 'global',
};

const QUEUEABLE_COMMANDS = new Set<ContentCommand['type']>([
  'OPEN_DIALOG_BUBBLE',
  'TOGGLE_BILINGUAL',
  'SET_TRANSLATION_MODE',
  'CONTINUE_LIVE_TRANSLATION',
  'GET_PAGE_STATE',
  'REFRESH_WORD_SCAN',
  'SET_BILINGUAL_STYLE',
  'GLOSSARY_UPDATED',
]);

interface QueuedCommand {
  msg: ContentCommand;
  sendResponse: (response?: unknown) => void;
}

export interface ContentRuntimeState {
  phase: 'booting' | 'mounted';
  aborted: boolean;
  pendingCommands: QueuedCommand[];
  latestPushedSettings: ContentPublicSettings | null;
  mountedHandler: ContentCommandHandler | null;
  teardown: () => void;
}

function getRuntimeStore(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

export function getContentRuntimeState(): ContentRuntimeState | undefined {
  return getRuntimeStore()[CONTENT_RUNTIME_KEY] as ContentRuntimeState | undefined;
}

function isValidContentPublicSettings(val: unknown): val is ContentPublicSettings {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as ContentPublicSettings).settingsSyncVersion === 'number' &&
    typeof (val as ContentPublicSettings).theme === 'string' &&
    typeof (val as ContentPublicSettings).bilingualStyle === 'string'
  );
}

function getSyncVersion(settings: ContentPublicSettings | null): number {
  if (!settings || typeof settings.settingsSyncVersion !== 'number') return -1;
  return Number.isFinite(settings.settingsSyncVersion)
    ? Math.floor(settings.settingsSyncVersion)
    : -1;
}

function pickNewerSettings(
  fetched: ContentPublicSettings | null,
  pushed: ContentPublicSettings | null,
): ContentPublicSettings {
  if (fetched && pushed) {
    return getSyncVersion(pushed) >= getSyncVersion(fetched) ? pushed : fetched;
  }
  return pushed ?? fetched ?? DEFAULT_CONTENT_PUBLIC_SETTINGS;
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

function injectPageMarkerStyles(): HTMLStyleElement {
  const style = document.createElement('style');
  style.id = MARKER_STYLE_ID;
  style.textContent = pageMarkersCss;
  (document.head ?? document.documentElement).appendChild(style);
  return style;
}

export function createProductionTranslatorCallbackProps(
  activeTranslator: BilingualTranslator,
  isRuntimeActive: () => boolean,
  registerTranslatorCallbacks: (cbs: TranslatorCallbacks) => () => void,
): TranslatorCallbackProps {
  return {
    onToggleBilingual: (preferred) =>
      isRuntimeActive() ? activeTranslator.toggle(preferred) !== 'off' : false,
    isBilingualEnabled: () => activeTranslator.isEnabled(),
    onSetTranslationMode: (mode) => {
      if (!isRuntimeActive()) return;
      activeTranslator.setMode(mode);
    },
    getTranslationMode: () => activeTranslator.getMode(),
    onSetBilingualStyle: (style) => {
      if (!isRuntimeActive()) return;
      activeTranslator.setStyle(style);
    },
    onSetTranslationStyle: (style, opts) => {
      if (!isRuntimeActive()) return;
      activeTranslator.setTranslationStyle(style, opts);
    },
    onSetHighlightKeyPoints: (enabled) => {
      if (!isRuntimeActive()) return;
      activeTranslator.setHighlightKeyPoints(enabled);
    },
    onRestoreCachedMode: (mode) => {
      if (!isRuntimeActive()) return;
      activeTranslator.restoreCachedMode(mode);
    },
    onContinueLiveTranslation: () => {
      if (!isRuntimeActive()) return;
      activeTranslator.continueLiveTranslation();
    },
    onRetranslatePage: (mode, intent) => {
      if (!isRuntimeActive()) return;
      activeTranslator.retranslateCurrentPage(mode, intent);
    },
    onClearMemoryCache: () => {
      if (!isRuntimeActive()) return;
      activeTranslator.clearMemoryCache();
    },
    onApplyGlossarySnapshot: (snapshot) => {
      if (!isRuntimeActive()) return;
      activeTranslator.applyGlossarySnapshot(snapshot);
    },
    onGlossaryUpdated: (glossaryRevision, affectedTerms) => {
      if (!isRuntimeActive()) return;
      activeTranslator.handleGlossaryUpdated(glossaryRevision, affectedTerms);
    },
    onApplyPageRevisions: (revisions) =>
      isRuntimeActive() ? activeTranslator.applyPageRevisions(revisions) : [],
    onApplyRevisionUpdate: (revision) =>
      isRuntimeActive() ? activeTranslator.applyRevisionUpdate(revision) : false,
    onRemoveRevisionById: (revisionId) =>
      isRuntimeActive() ? activeTranslator.removeRevisionById(revisionId) : false,
    onRebindUnappliedRevision: (revisionId, targetOccurrenceKey) =>
      isRuntimeActive()
        ? activeTranslator.rebindUnappliedRevision(revisionId, targetOccurrenceKey)
        : null,
    onApplyCommittedRebind: (sourceRevisionId, committed, targetElement) =>
      isRuntimeActive()
        ? activeTranslator.applyCommittedRebind(sourceRevisionId, committed, targetElement)
        : { applied: false, reason: 'stale_target' },
    getUnappliedRevisions: () =>
      isRuntimeActive() ? activeTranslator.getUnappliedRevisions() : [],
    getLiveBlockDescriptors: () =>
      isRuntimeActive() ? activeTranslator.getLiveBlockDescriptors() : [],
    getManualRebindCandidates: () =>
      isRuntimeActive() ? activeTranslator.getManualRebindCandidates() : [],
    onResetForNavigation: () => {
      if (!isRuntimeActive()) return;
      activeTranslator.resetForNavigation();
    },
    getRestoreState: () => activeTranslator.getRestoreState(),
    registerTranslatorCallbacks,
  };
}

export async function bootstrapContentRuntime(): Promise<void> {
  const existing = getContentRuntimeState();
  if (existing && (existing.phase === 'booting' || existing.phase === 'mounted')) {
    return;
  }

  let root: Root | null = null;
  let ownedHostEl: HTMLDivElement | null = null;
  let ownedMarkerStyleEl: HTMLStyleElement | null = null;
  let translator: BilingualTranslator | null = null;
  let scanner: WordScanner | null = null;
  let registeredListener:
    | ((
        rawMsg: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void)
    | null = null;
  let registeredPageShowListener: ((event: PageTransitionEvent) => void) | null = null;

  const runtimeState: ContentRuntimeState = {
    phase: 'booting',
    aborted: false,
    pendingCommands: [],
    latestPushedSettings: null,
    mountedHandler: null,
    teardown: () => {},
  };

  const isRuntimeActive = (): boolean =>
    !runtimeState.aborted && getContentRuntimeState() === runtimeState;

  const teardown = (): void => {
    runtimeState.aborted = true;

    if (
      registeredListener &&
      typeof chrome !== 'undefined' &&
      chrome.runtime?.onMessage?.removeListener
    ) {
      try {
        chrome.runtime.onMessage.removeListener(registeredListener);
      } catch {
        // ignore listener removal error
      }
      registeredListener = null;
    }

    if (
      registeredPageShowListener &&
      typeof window !== 'undefined' &&
      window.removeEventListener
    ) {
      try {
        window.removeEventListener('pageshow', registeredPageShowListener);
      } catch {
        // ignore listener removal error
      }
      registeredPageShowListener = null;
    }

    const pending = runtimeState.pendingCommands.splice(0, runtimeState.pendingCommands.length);
    for (const item of pending) {
      try {
        item.sendResponse({ ok: false, code: 'TEARDOWN' });
      } catch {
        // ignore response callback error
      }
    }

    runtimeState.mountedHandler = null;

    if (root) {
      try {
        root.unmount();
      } catch {
        // ignore unmount error
      }
      root = null;
    }

    if (translator) {
      try {
        translator.setMode('off');
        translator.resetForNavigation();
        translator.destroy();
      } catch {
        // ignore translator teardown error
      }
      translator = null;
    }

    if (scanner) {
      try {
        scanner.clear();
      } catch {
        // ignore scanner clear error
      }
      scanner = null;
    }

    if (ownedHostEl) {
      ownedHostEl.remove();
      ownedHostEl = null;
    }
    if (ownedMarkerStyleEl) {
      ownedMarkerStyleEl.remove();
      ownedMarkerStyleEl = null;
    }

    const store = getRuntimeStore();
    if (store[CONTENT_RUNTIME_KEY] === runtimeState) {
      delete store[CONTENT_RUNTIME_KEY];
    }
  };

  runtimeState.teardown = teardown;
  getRuntimeStore()[CONTENT_RUNTIME_KEY] = runtimeState;

  const messageListener = (
    rawMsg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | void => {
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

    if (msg.type === 'PING_CONTENT_READY') {
      if (isExpectedUrlMismatched(msg)) {
        sendResponse({ ok: false, ready: false });
        return false;
      }
      sendResponse({ ok: true, ready: true });
      return false;
    }

    if (msg.type === 'TEARDOWN_CONTENT_INSTANCE') {
      teardown();
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'PUBLIC_SETTINGS_UPDATED') {
      if (isValidContentPublicSettings(msg.settings)) {
        if (getSyncVersion(msg.settings) >= getSyncVersion(runtimeState.latestPushedSettings)) {
          runtimeState.latestPushedSettings = msg.settings;
        }
      }
      if (runtimeState.phase === 'mounted' && runtimeState.mountedHandler) {
        return runtimeState.mountedHandler(msg, sendResponse) === true;
      }
      sendResponse({ ok: true });
      return false;
    }

    if (!QUEUEABLE_COMMANDS.has(msg.type)) {
      return false;
    }

    if (isExpectedUrlMismatched(msg)) {
      sendResponse({ ok: false, code: 'PAGE_MISMATCH' });
      return false;
    }

    if (runtimeState.phase === 'booting' || !runtimeState.mountedHandler) {
      if (runtimeState.pendingCommands.length >= MAX_PENDING_COMMANDS) {
        sendResponse({ ok: false, code: 'QUEUE_FULL' });
        return false;
      }
      runtimeState.pendingCommands.push({ msg, sendResponse });
      return true;
    }

    return runtimeState.mountedHandler(msg, sendResponse) === true;
  };

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
    registeredListener = messageListener;
    chrome.runtime.onMessage.addListener(messageListener);
  }

  const onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted || !isRuntimeActive()) {
      return;
    }
    void sendBgMessage<ContentPublicSettings>({ type: 'GET_PUBLIC_SETTINGS' })
      .then((refreshed) => {
        if (!isRuntimeActive()) return;
        if (isValidContentPublicSettings(refreshed)) {
          if (getSyncVersion(refreshed) >= getSyncVersion(runtimeState.latestPushedSettings)) {
            runtimeState.latestPushedSettings = refreshed;
          }
          if (runtimeState.phase === 'mounted' && runtimeState.mountedHandler) {
            runtimeState.mountedHandler(
              { type: 'PUBLIC_SETTINGS_UPDATED', settings: refreshed },
              () => {},
            );
          }
        }
        if (isRuntimeActive() && runtimeState.phase === 'mounted' && runtimeState.mountedHandler) {
          runtimeState.mountedHandler({ type: 'REFRESH_WORD_SCAN' }, () => {});
        }
      })
      .catch(() => {
        // Ignore transient background errors during BFCache restore
      });
  };

  if (typeof window !== 'undefined' && window.addEventListener) {
    registeredPageShowListener = onPageShow;
    window.addEventListener('pageshow', onPageShow);
  }

  let fetchedSettings: ContentPublicSettings | null = null;
  try {
    const res = await sendBgMessage<ContentPublicSettings>({ type: 'GET_PUBLIC_SETTINGS' });
    if (isValidContentPublicSettings(res)) {
      fetchedSettings = res;
    }
  } catch {
    // Keep defaults if background is still waking
  }

  if (runtimeState.aborted || getContentRuntimeState() !== runtimeState) {
    return;
  }

  const initialSettings = pickNewerSettings(fetchedSettings, runtimeState.latestPushedSettings);

  ownedMarkerStyleEl = injectPageMarkerStyles();

  let translatorCallbacks: TranslatorCallbacks | null = null;

  translator = new BilingualTranslator({
    style: initialSettings.bilingualStyle,
    translationStyle: initialSettings.translationStyle,
    highlightKeyPoints: initialSettings.highlightKeyPoints,
    getPageUrl: () => window.location.href,
    onRestoreStateChange: (state) => {
      if (!isRuntimeActive()) return;
      translatorCallbacks?.onRestoreStateChange(state);
    },
    onRequestBlockRevision: (target) => {
      if (!isRuntimeActive()) return;
      translatorCallbacks?.onRequestBlockRevision?.(target);
    },
    onRequestBlockErrorReport: (target) => {
      if (!isRuntimeActive()) return;
      translatorCallbacks?.onRequestBlockErrorReport?.(target);
    },
    onUnappliedRevisionsChange: (entries) => {
      if (!isRuntimeActive()) return;
      translatorCallbacks?.onUnappliedRevisionsChange?.(entries);
    },
    translateBatchStream: createTranslateBatchStreamBridge({
      getPageUrl: () => window.location.href,
      onBatchSettled: (info) => {
        if (!isRuntimeActive()) return;
        translatorCallbacks?.onBatchSettled(info);
      },
    }),
  });

  scanner = new WordScanner({ requireTrustedEvents: true });

  const activeTranslator = translator;
  const activeScanner = scanner;

  ownedHostEl = document.createElement('div');
  ownedHostEl.id = ROOT_ID;
  document.documentElement.appendChild(ownedHostEl);

  const shadowRoot = ownedHostEl.attachShadow({ mode: 'closed' });
  const styleEl = document.createElement('style');
  styleEl.textContent = shadowCss;
  shadowRoot.appendChild(styleEl);

  const mountEl = document.createElement('div');
  shadowRoot.appendChild(mountEl);

  const registerCommandHandler = (handler: ContentCommandHandler): (() => void) => {
    if (runtimeState.aborted || getContentRuntimeState() !== runtimeState) {
      return () => {};
    }
    runtimeState.mountedHandler = handler;

    if (runtimeState.phase === 'booting') {
      runtimeState.phase = 'mounted';

      if (
        runtimeState.latestPushedSettings &&
        getSyncVersion(runtimeState.latestPushedSettings) > getSyncVersion(initialSettings)
      ) {
        handler(
          { type: 'PUBLIC_SETTINGS_UPDATED', settings: runtimeState.latestPushedSettings },
          () => {},
        );
      }

      const queued = runtimeState.pendingCommands.splice(0, runtimeState.pendingCommands.length);
      for (const item of queued) {
        if (runtimeState.aborted || getContentRuntimeState() !== runtimeState) {
          item.sendResponse({ ok: false, code: 'TEARDOWN' });
          continue;
        }
        if (isExpectedUrlMismatched(item.msg)) {
          item.sendResponse({ ok: false, code: 'PAGE_MISMATCH' });
          continue;
        }
        handler(item.msg, item.sendResponse);
      }
    }

    return () => {
      if (runtimeState.mountedHandler === handler) {
        runtimeState.mountedHandler = null;
      }
    };
  };

  const registerTranslatorCallbacks = (cbs: TranslatorCallbacks): (() => void) => {
    if (!isRuntimeActive()) return () => {};
    translatorCallbacks = cbs;
    return () => {
      if (translatorCallbacks === cbs) {
        translatorCallbacks = null;
      }
    };
  };

  root = createRoot(mountEl);
  root.render(
    createElement(ContentApp, {
      initialSettings,
      registerCommandHandler,
      ...createProductionTranslatorCallbackProps(
        activeTranslator,
        isRuntimeActive,
        registerTranslatorCallbacks,
      ),
      onRunWordScan: (vocab) => {
        if (!isRuntimeActive()) return 0;
        return activeScanner.scan(vocab, document.body);
      },
      onClearWordScan: () => {
        if (!isRuntimeActive()) return;
        activeScanner.clear();
      },
      onWordSolvedOnPage: (lemma) => {
        if (!isRuntimeActive()) return;
        activeScanner.markSolved(lemma);
      },
      registerMarkClickHandler: (cb) => {
        if (!isRuntimeActive()) return;
        activeScanner.onMarkClick(cb);
      },
    }),
  );
}

export function teardownContentRuntime(): void {
  getContentRuntimeState()?.teardown();
}

const isTestRuntime =
  (typeof import.meta !== 'undefined' && import.meta.env?.MODE === 'test') ||
  (typeof process !== 'undefined' && Boolean(process.env?.VITEST));

if (!isTestRuntime) {
  void bootstrapContentRuntime();
}
