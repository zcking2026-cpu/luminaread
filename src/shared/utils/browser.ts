export function isEdgeBrowser(userAgent?: string): boolean {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
      ? navigator.userAgent
      : '');
  return /\bEdg(?:A|iOS)?\/|\bEdge\//i.test(ua);
}

export function getExtensionsShortcutsUrl(userAgent?: string): string {
  return isEdgeBrowser(userAgent)
    ? 'edge://extensions/shortcuts'
    : 'chrome://extensions/shortcuts';
}

const EDGE_ADDONS_PATH_REGEX = /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?addons(?:\/|$)/i;

export function isRestrictedExtensionPageUrl(url?: string): boolean {
  if (!url) return true;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'chromewebstore.google.com') return true;
    if (host === 'chrome.google.com' && pathname.startsWith('/webstore')) return true;
    if (host === 'microsoftedge.microsoft.com' && EDGE_ADDONS_PATH_REGEX.test(pathname)) {
      return true;
    }
    if (host === 'edge.microsoft.com' && EDGE_ADDONS_PATH_REGEX.test(pathname)) {
      return true;
    }
    if (host === 'addons.mozilla.org') return true;
    return false;
  } catch {
    return true;
  }
}
