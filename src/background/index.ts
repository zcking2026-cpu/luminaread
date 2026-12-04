import type { ContentCommand } from '../shared/types/messages';
import { reconcileActiveProfileMetaFromCommitted } from '../storage/page-state-repo';
import { ensureSettingsInitialized, loadPublicSettings } from '../storage/settings-store';
import { reconcileExpiredBudgetAttempts } from './budget-guard';
import { defaultTaskManager } from './tasks/task-manager';
import { ensureDnrReady, syncOriginStripRules } from './dnr';
import {
  ensureAndDispatchTabCommand,
  reconcilePermissionsChange,
  syncRegisteredContentScripts,
} from './permissions';
import { clearRouterTabState, handleRuntimeMessage } from './router';
import { attachStreamPort, STREAM_PORT_NAME } from './stream-handler';
import {
  clearActiveDocumentForTab,
  ensureTrustStateLoaded,
  markTabNavigated,
  revokeTabTokens,
} from './trust';

async function sendCommandToActiveTab(cmd: ContentCommand): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await ensureAndDispatchTabCommand(tab.id, cmd);
  } catch {
    // Gracefully ignore restricted pages (chrome://, edge://, Web Store) where content script cannot run
  }
}

async function reloadOpenStudyTabs(): Promise<void> {
  if (!chrome.tabs?.query || !chrome.tabs?.reload || !chrome.runtime?.getURL) {
    return;
  }
  try {
    const studyPrefix = chrome.runtime.getURL('study.html');
    const tabs = await chrome.tabs.query({ url: `${studyPrefix}*` });
    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) return;
        try {
          await chrome.tabs.reload(tab.id);
        } catch {
          // Ignore individual tab reload errors
        }
      }),
    );
  } catch {
    // Ignore query failures
  }
}

function reconcileStartupState(): void {
  void ensureTrustStateLoaded().catch(() => {});
  void ensureSettingsInitialized()
    .then(async () => {
      await ensureDnrReady(loadPublicSettings);
      const pub = await loadPublicSettings();
      await syncOriginStripRules(pub);
      await syncRegisteredContentScripts(pub.siteAutoAttach);
    })
    .catch(() => {});
  void reconcileActiveProfileMetaFromCommitted().catch(() => {});
  void reconcileExpiredBudgetAttempts().catch(() => {});
}

reconcileStartupState();

chrome.runtime.onInstalled.addListener((details) => {
  reconcileStartupState();
  if (details?.reason === 'update') {
    void reloadOpenStudyTabs();
  }
});

chrome.runtime.onStartup?.addListener(() => {
  reconcileStartupState();
});

chrome.permissions?.onAdded?.addListener(() => {
  void loadPublicSettings()
    .then(async (pub) => {
      await syncRegisteredContentScripts(pub.siteAutoAttach);
      await syncOriginStripRules(pub);
    })
    .catch(() => {});
});

chrome.permissions?.onRemoved?.addListener((perms) => {
  void loadPublicSettings()
    .then((pub) =>
      reconcilePermissionsChange({
        pubSettings: pub,
        removedOrigins: perms?.origins ?? [],
      }),
    )
    .catch(() => {});
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    defaultTaskManager.cancelTabTasks(tabId);
    void markTabNavigated(
      tabId,
      typeof changeInfo.url === 'string' ? { nextUrl: changeInfo.url } : undefined,
    ).catch(() => {});
  }
});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  defaultTaskManager.cancelTabTasks(tabId);
  void revokeTabTokens(tabId).catch(() => {});
  void clearActiveDocumentForTab(tabId).catch(() => {});
  clearRouterTabState(tabId);
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  void handleRuntimeMessage(message, sender).then(sendResponse);
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === STREAM_PORT_NAME) {
    attachStreamPort(port);
  } else {
    try {
      port.disconnect();
    } catch {
      // Ignore disconnect errors on already-closed port
    }
  }
});

chrome.commands?.onCommand.addListener((command) => {
  if (command === 'open-dialog-bubble') {
    void sendCommandToActiveTab({ type: 'OPEN_DIALOG_BUBBLE' });
  } else if (command === 'toggle-bilingual') {
    void sendCommandToActiveTab({ type: 'TOGGLE_BILINGUAL' });
  }
});
