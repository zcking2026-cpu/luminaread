import type { ContentCommand, RuntimeRequest } from '../shared/types/messages';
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

chrome.runtime.onInstalled.addListener(() => {
  void loadSettings().then((settings) => syncOriginStripRules(settings));
});

chrome.runtime.onStartup?.addListener(() => {
  void loadSettings().then((settings) => syncOriginStripRules(settings));
});

chrome.runtime.onMessage.addListener((message: RuntimeRequest, _sender, sendResponse) => {
  void handleRuntimeMessage(message).then(sendResponse);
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
