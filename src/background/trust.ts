import { normalizePageUrl } from '../shared/utils/url';

function parseWebOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Checks whether a runtime sender belongs to a trusted extension surface
 * (such as popup.html or study.html running inside a browser tab).
 */
export function isTrustedExtensionSurface(
  sender?: chrome.runtime.MessageSender,
): boolean {
  if (sender === undefined) {
    return true;
  }
  if (
    typeof chrome === 'undefined' ||
    !chrome.runtime?.id ||
    !chrome.runtime?.getURL
  ) {
    return false;
  }
  const extensionBaseUrl = chrome.runtime.getURL('');
  return (
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(extensionBaseUrl)
  );
}

/**
 * Resolves the authoritative normalized page URL for background reads, writes, and attribution.
 * Content-script writes/clears enforce strict binding to sender.tab.url.
 */
export function resolveAuthoritativePageUrl(
  payloadUrl: string | undefined,
  sender?: chrome.runtime.MessageSender,
  strictTabBinding = false,
): string {
  if (sender === undefined || isTrustedExtensionSurface(sender)) {
    return payloadUrl ? normalizePageUrl(payloadUrl) : '';
  }

  const tabUrl = sender.tab?.url;
  if (!tabUrl) {
    return '';
  }

  if (strictTabBinding) {
    return normalizePageUrl(tabUrl);
  }

  const tabOrigin = parseWebOrigin(tabUrl);
  const payloadOrigin = parseWebOrigin(payloadUrl);
  if (tabOrigin && payloadOrigin && tabOrigin === payloadOrigin && payloadUrl) {
    const normalized = normalizePageUrl(payloadUrl);
    if (parseWebOrigin(normalized) === tabOrigin) {
      return normalized;
    }
  }

  return normalizePageUrl(tabUrl);
}

/**
 * Resolves the original sourceUrl stored in notebook word/sentence records.
 * Preserves original query/hash for exact deduplication and links when trusted or same-origin.
 */
export function resolveNotebookSourceUrl(
  rawSourceUrl: string,
  sender?: chrome.runtime.MessageSender,
  fallbackAuthoritativeUrl?: string,
): string {
  if (sender === undefined || isTrustedExtensionSurface(sender)) {
    return rawSourceUrl;
  }
  const tabOrigin = parseWebOrigin(sender.tab?.url);
  const sourceOrigin = parseWebOrigin(rawSourceUrl);
  if (tabOrigin && sourceOrigin && tabOrigin === sourceOrigin) {
    return rawSourceUrl;
  }
  return fallbackAuthoritativeUrl || sender.tab?.url || '';
}
