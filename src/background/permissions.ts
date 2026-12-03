import type { ContentCommand } from '../shared/types/messages';
import type { PublicSettings, SiteAutoAttachSettings } from '../shared/types/settings';
import {
  normalizeOriginPattern,
  sanitizeHttpUrl,
  validateLlmBaseUrl,
} from '../shared/validation/url-security';
import { projectContentSettings } from '../storage/settings-store';
import { cancelOriginTasks, cancelTabTasks } from './concurrency';
import { syncOriginStripRules } from './dnr';
import {
  clearActiveDocumentForTab,
  getTrackedActiveDocumentForTab,
  getTrackedActiveDocuments,
  recordActiveDocument,
  revokeTabTokens,
} from './trust';

export const SITE_CONTENT_SCRIPT_ID = 'luminaread-site-content';

const WILDCARD_SUBDOMAIN_PATTERN = /^(\*|https?):\/\/\*\.([^/*:?#]+)\/\*$/i;

function isInjectableWebUrl(rawUrl: string | undefined): string | null {
  const safeUrl = sanitizeHttpUrl(rawUrl);
  if (!safeUrl) return null;
  try {
    const parsed = new URL(safeUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'chromewebstore.google.com') return null;
    if (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) return null;
    if (host === 'microsoftedge.microsoft.com' && parsed.pathname.startsWith('/addons')) {
      return null;
    }
    return safeUrl;
  } catch {
    return null;
  }
}

export function originPatternMatchesUrl(pattern: string, rawUrl: string): boolean {
  const safeUrl = sanitizeHttpUrl(rawUrl);
  if (!safeUrl) return false;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(safeUrl);
  } catch {
    return false;
  }

  const trimmed = pattern.trim();
  if (!trimmed) return false;

  if (trimmed === '<all_urls>' || trimmed === '*://*/*') {
    return parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
  }
  if (trimmed === 'http://*/*') {
    return parsedUrl.protocol === 'http:';
  }
  if (trimmed === 'https://*/*') {
    return parsedUrl.protocol === 'https:';
  }

  const wildcardMatch = WILDCARD_SUBDOMAIN_PATTERN.exec(trimmed);
  if (wildcardMatch) {
    const scheme = wildcardMatch[1].toLowerCase();
    const baseDomain = wildcardMatch[2].toLowerCase();
    const schemeMatches =
      scheme === '*'
        ? parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:'
        : parsedUrl.protocol === `${scheme}:`;
    if (!schemeMatches) return false;
    const host = parsedUrl.hostname.toLowerCase();
    return host === baseDomain || host.endsWith(`.${baseDomain}`);
  }

  const stripped = trimmed.endsWith('/*')
    ? trimmed.slice(0, -2)
    : trimmed.replace(/\/+$/, '');
  const safePatternOrigin = sanitizeHttpUrl(stripped);
  if (!safePatternOrigin) return false;

  try {
    const parsedPattern = new URL(safePatternOrigin);
    return parsedPattern.origin === parsedUrl.origin;
  } catch {
    return false;
  }
}

export async function hasHostPermission(originPattern: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') {
    return true;
  }
  try {
    return await chrome.permissions.contains({ origins: [originPattern] });
  } catch {
    return false;
  }
}

export async function getGrantedOrigins(): Promise<string[]> {
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.getAll !== 'function') {
    return [];
  }
  try {
    const all = await chrome.permissions.getAll();
    if (!Array.isArray(all?.origins)) return [];
    return all.origins.filter((origin): origin is string => typeof origin === 'string');
  } catch {
    return [];
  }
}

function isOriginPatternGranted(originPattern: string, grantedOrigins: string[]): boolean {
  const probeUrl = originPattern.endsWith('/*')
    ? `${originPattern.slice(0, -2)}/`
    : `${originPattern.replace(/\/+$/, '')}/`;
  return grantedOrigins.some((granted) => originPatternMatchesUrl(granted, probeUrl));
}

/**
 * Computes the effective dynamic content-script match patterns by strictly intersecting
 * user-enabled `siteAutoAttach` settings with currently granted Chrome host permissions.
 *
 * Model-only origins (e.g. `https://api.openai.com/*`) that are granted for LLM API calls
 * but NOT opted into `siteAutoAttach` are NEVER included.
 */
export function computeEffectiveSiteScriptMatches(
  siteAutoAttach: SiteAutoAttachSettings,
  grantedOrigins: string[],
): string[] {
  if (grantedOrigins.length === 0) {
    return [];
  }

  const normalizedGranted = grantedOrigins.map((g) => g.trim()).filter(Boolean);
  const hasAllUrls =
    normalizedGranted.includes('<all_urls>') || normalizedGranted.includes('*://*/*');
  const hasHttpWildcard = hasAllUrls || normalizedGranted.includes('http://*/*');
  const hasHttpsWildcard = hasAllUrls || normalizedGranted.includes('https://*/*');

  const matches: string[] = [];
  const seen = new Set<string>();
  const addMatch = (pattern: string) => {
    if (!seen.has(pattern)) {
      seen.add(pattern);
      matches.push(pattern);
    }
  };

  if (siteAutoAttach.allSites) {
    if (hasHttpWildcard) addMatch('http://*/*');
    if (hasHttpsWildcard) addMatch('https://*/*');
  }

  if (Array.isArray(siteAutoAttach.origins)) {
    for (const rawOrigin of siteAutoAttach.origins) {
      const pattern = normalizeOriginPattern(rawOrigin);
      if (!pattern) continue;
      if (pattern.startsWith('http://') && seen.has('http://*/*')) continue;
      if (pattern.startsWith('https://') && seen.has('https://*/*')) continue;
      if (isOriginPatternGranted(pattern, normalizedGranted)) {
        addMatch(pattern);
      }
    }
  }

  return matches;
}

export async function syncRegisteredContentScripts(
  siteAutoAttach: SiteAutoAttachSettings,
): Promise<string[]> {
  const grantedOrigins = await getGrantedOrigins();
  const matches = computeEffectiveSiteScriptMatches(siteAutoAttach, grantedOrigins);

  if (typeof chrome === 'undefined' || !chrome.scripting) {
    return matches;
  }

  let exists = false;
  if (typeof chrome.scripting.getRegisteredContentScripts === 'function') {
    try {
      const existing = await chrome.scripting.getRegisteredContentScripts({
        ids: [SITE_CONTENT_SCRIPT_ID],
      });
      exists = Array.isArray(existing) && existing.some((s) => s.id === SITE_CONTENT_SCRIPT_ID);
    } catch {
      exists = false;
    }
  }

  if (matches.length === 0) {
    if (exists && typeof chrome.scripting.unregisterContentScripts === 'function') {
      await chrome.scripting.unregisterContentScripts({ ids: [SITE_CONTENT_SCRIPT_ID] });
    }
    return [];
  }

  const scriptDef: chrome.scripting.RegisteredContentScript = {
    id: SITE_CONTENT_SCRIPT_ID,
    js: ['content.js'],
    matches,
    runAt: 'document_idle',
    allFrames: false,
    persistAcrossSessions: true,
  };

  if (exists) {
    if (typeof chrome.scripting.updateContentScripts === 'function') {
      await chrome.scripting.updateContentScripts([scriptDef]);
    } else {
      if (typeof chrome.scripting.unregisterContentScripts === 'function') {
        await chrome.scripting.unregisterContentScripts({ ids: [SITE_CONTENT_SCRIPT_ID] });
      }
      if (typeof chrome.scripting.registerContentScripts === 'function') {
        await chrome.scripting.registerContentScripts([scriptDef]);
      }
    }
  } else if (typeof chrome.scripting.registerContentScripts === 'function') {
    await chrome.scripting.registerContentScripts([scriptDef]);
  }

  return matches;
}

function collectProviderOrigins(pubSettings: PublicSettings): string[] {
  const origins = new Set<string>();
  const providers = [pubSettings.primaryProvider, pubSettings.fastTranslationProvider];
  for (const provider of providers) {
    if (!provider?.baseUrl) continue;
    const checked = validateLlmBaseUrl(provider.baseUrl);
    if (checked.ok) {
      origins.add(checked.origin);
      continue;
    }
    const safe = sanitizeHttpUrl(provider.baseUrl);
    if (safe) {
      try {
        origins.add(new URL(safe).origin);
      } catch {
        // ignore invalid URL
      }
    }
  }
  return Array.from(origins);
}

export async function reconcilePermissionsChange(params: {
  pubSettings: PublicSettings;
  removedOrigins?: string[];
}): Promise<{ torndownTabs: number; cancelledModelTasks: number }> {
  const { pubSettings } = params;
  const removedOrigins = (params.removedOrigins ?? [])
    .map((o) => o.trim())
    .filter(Boolean);

  const trackedDocs = await getTrackedActiveDocuments();

  let effectiveMatches: string[];
  try {
    effectiveMatches = await syncRegisteredContentScripts(pubSettings.siteAutoAttach);
  } catch {
    const grantedOrigins = await getGrantedOrigins();
    effectiveMatches = computeEffectiveSiteScriptMatches(pubSettings.siteAutoAttach, grantedOrigins);
  }

  const candidateTabs = new Map<number, { url?: string; documentId?: string }>();
  for (const tracked of trackedDocs) {
    candidateTabs.set(tracked.tabId, {
      url: tracked.url,
      ...(tracked.documentId !== undefined ? { documentId: tracked.documentId } : {}),
    });
  }

  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.query === 'function') {
    let tabs: chrome.tabs.Tab[] = [];
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      tabs = [];
    }

    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      const existing = candidateTabs.get(tab.id);
      const liveTabUrl = typeof tab.url === 'string' && tab.url.length > 0 ? tab.url : undefined;
      const resolvedUrl = liveTabUrl ?? existing?.url;
      candidateTabs.set(tab.id, {
        ...(resolvedUrl !== undefined ? { url: resolvedUrl } : {}),
        ...(existing?.documentId !== undefined ? { documentId: existing.documentId } : {}),
      });
    }
  }

  let torndownTabs = 0;
  for (const [tabId, candidate] of candidateTabs.entries()) {
    const safeTabUrl = sanitizeHttpUrl(candidate.url);
    if (!safeTabUrl) continue;

    const stillCovered = effectiveMatches.some((pattern) =>
      originPatternMatchesUrl(pattern, safeTabUrl),
    );
    if (stillCovered) continue;

    const affectedByRemoval =
      removedOrigins.length === 0 ||
      removedOrigins.some((pattern) => originPatternMatchesUrl(pattern, safeTabUrl));
    if (!affectedByRemoval) continue;

    cancelTabTasks(tabId);
    await revokeTabTokens(tabId);
    await clearActiveDocumentForTab(tabId);

    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.sendMessage === 'function') {
      const teardownCmd: ContentCommand = {
        type: 'TEARDOWN_CONTENT_INSTANCE',
        reason: 'permission_revoked',
      };
      const targetOptions: chrome.tabs.MessageSendOptions = {
        frameId: 0,
        ...(candidate.documentId !== undefined ? { documentId: candidate.documentId } : {}),
      };
      try {
        await chrome.tabs.sendMessage(tabId, teardownCmd, targetOptions);
        torndownTabs += 1;
      } catch {
        // Tab may not have a mounted content script or already navigated
      }
    }
  }

  let cancelledModelTasks = 0;
  const cancelledOrigins = new Set<string>();
  const providerOrigins = collectProviderOrigins(pubSettings);
  let providerOriginAffected = false;

  for (const removed of removedOrigins) {
    const exactRemoved = normalizeOriginPattern(removed);
    if (exactRemoved) {
      const exactOrigin = exactRemoved.slice(0, -2).toLowerCase();
      if (!cancelledOrigins.has(exactOrigin)) {
        cancelledOrigins.add(exactOrigin);
        cancelledModelTasks += cancelOriginTasks(exactOrigin);
      }
    }

    for (const providerOrigin of providerOrigins) {
      if (originPatternMatchesUrl(removed, `${providerOrigin}/`)) {
        providerOriginAffected = true;
        const normalizedProviderOrigin = providerOrigin.toLowerCase();
        if (!cancelledOrigins.has(normalizedProviderOrigin)) {
          cancelledOrigins.add(normalizedProviderOrigin);
          cancelledModelTasks += cancelOriginTasks(normalizedProviderOrigin);
        }
      }
    }
  }

  if (providerOriginAffected || removedOrigins.length > 0) {
    try {
      await syncOriginStripRules(pubSettings);
    } catch {
      // Ignore DNR sync errors during permission cleanup
    }
  }

  return { torndownTabs, cancelledModelTasks };
}

function withExpectedUrl(cmd: ContentCommand, safeUrl: string): ContentCommand {
  switch (cmd.type) {
    case 'OPEN_DIALOG_BUBBLE':
    case 'TOGGLE_BILINGUAL':
    case 'SET_TRANSLATION_MODE':
    case 'CONTINUE_LIVE_TRANSLATION':
    case 'PING_CONTENT_READY':
      return { ...cmd, expectedUrl: cmd.expectedUrl ?? safeUrl };
    default:
      return cmd;
  }
}

export async function ensureAndDispatchTabCommand(
  tabId: number,
  cmd: ContentCommand,
): Promise<{ delivered: boolean; injected: boolean }> {
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.tabs?.get !== 'function' ||
    typeof chrome.tabs?.sendMessage !== 'function'
  ) {
    return { delivered: false, injected: false };
  }

  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { delivered: false, injected: false };
  }

  const safeUrl = isInjectableWebUrl(tab.url);
  if (!safeUrl) {
    return { delivered: false, injected: false };
  }

  let isMounted = false;
  let documentId: string | undefined;

  try {
    const pingResponse = (await chrome.tabs.sendMessage(
      tabId,
      { type: 'PING_CONTENT_READY', expectedUrl: safeUrl } satisfies ContentCommand,
      { frameId: 0 },
    )) as { ok?: boolean; ready?: boolean; documentId?: string } | undefined;

    if (pingResponse && (pingResponse.ok === true || pingResponse.ready === true)) {
      isMounted = true;
      if (typeof pingResponse.documentId === 'string' && pingResponse.documentId.length > 0) {
        documentId = pingResponse.documentId;
      }
    }
  } catch {
    isMounted = false;
  }

  let injected = false;
  if (!isMounted) {
    if (typeof chrome.scripting?.executeScript !== 'function') {
      return { delivered: false, injected: false };
    }
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ['content.js'],
      });
      injected = true;
      const first = Array.isArray(results) ? results[0] : undefined;
      if (first && typeof first.documentId === 'string' && first.documentId.length > 0) {
        documentId = first.documentId;
      }
    } catch {
      return { delivered: false, injected: false };
    }
  }

  let effectiveDocumentId = documentId;
  let shouldSkipRecord = false;

  if (isMounted && documentId === undefined) {
    const existingTracked = await getTrackedActiveDocumentForTab(tabId);
    if (existingTracked?.needsRevalidation === true) {
      shouldSkipRecord = true;
    } else {
      effectiveDocumentId = documentId ?? existingTracked?.documentId;
    }
  }

  if (!shouldSkipRecord) {
    await recordActiveDocument(tabId, {
      ...(effectiveDocumentId !== undefined ? { documentId: effectiveDocumentId } : {}),
      url: safeUrl,
      preserveDocumentIdIfMissing: isMounted,
    });
  }

  const targetOptions: chrome.tabs.MessageSendOptions = {
    frameId: 0,
    ...(effectiveDocumentId !== undefined ? { documentId: effectiveDocumentId } : {}),
  };

  try {
    await chrome.tabs.sendMessage(tabId, withExpectedUrl(cmd, safeUrl), targetOptions);
    return { delivered: true, injected };
  } catch {
    return { delivered: false, injected };
  }
}

export async function broadcastPublicSettingsToTabs(
  pubSettings: PublicSettings,
): Promise<void> {
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.tabs?.query !== 'function' ||
    typeof chrome.tabs?.sendMessage !== 'function'
  ) {
    return;
  }

  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }

  await Promise.allSettled(
    tabs.map(async (tab) => {
      if (tab.id === undefined || !tab.url) return;
      const safeUrl = sanitizeHttpUrl(tab.url);
      if (!safeUrl) return;
      const cmd: ContentCommand = {
        type: 'PUBLIC_SETTINGS_UPDATED',
        settings: projectContentSettings(pubSettings, safeUrl),
      };
      try {
        await chrome.tabs.sendMessage(tab.id, cmd, { frameId: 0 });
      } catch {
        // Ignore tabs without a mounted content script
      }
    }),
  );
}
