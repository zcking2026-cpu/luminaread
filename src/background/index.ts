import type { ContentCommand, RuntimeRequest } from '../shared/types/messages';
import { reconcileActiveProfileMetaFromCommitted } from '../storage/page-state-repo';
import { loadSettings } from '../storage/settings-store';
import { syncOriginStripRules } from './dnr';
import { handleRuntimeMessage } from './router';
import { attachStreamPort, STREAM_PORT_NAME } from './stream-handler';

async function sendCommandToActiveTab(cmd: ContentCommand): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await chrome.tabs.sendMessage(tab.id, cmd);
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
  void loadSettings().then((settings) => syncOriginStripRules(settings));
  void reconcileActiveProfileMetaFromCommitted().catch(() => {});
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

chrome.runtime.onMessage.addListener((message: RuntimeRequest, sender, sendResponse) => {
  void handleRuntimeMessage(message, sender).then(sendResponse);
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === STREAM_PORT_NAME) {
    attachStreamPort(port);
  }
});

chrome.commands?.onCommand.addListener((command) => {
  if (command === 'open-dialog-bubble') {
    void sendCommandToActiveTab({ type: 'OPEN_DIALOG_BUBBLE' });
  } else if (command === 'toggle-bilingual') {
    void sendCommandToActiveTab({ type: 'TOGGLE_BILINGUAL' });
  }
});
