import type {
  PermissionStateSnapshot,
  RuntimeRequest,
  RuntimeResponse,
} from '../../shared/types/messages';
import { normalizeOriginPattern, validateLlmBaseUrl } from '../../shared/validation/url-security';
import { getDb } from '../../storage/db';
import { getTranslationCacheCount } from '../../storage/page-state-repo';
import { loadPublicSettings, setSiteAutoAttach } from '../../storage/settings-store';
import {
  getGrantedOrigins,
  hasHostPermission,
  reconcilePermissionsChange,
  syncRegisteredContentScripts,
} from '../permissions';
import { FORBIDDEN_RESPONSE, type ServiceContext } from './page-scope';

export type PermissionRuntimeRequest = Extract<
  RuntimeRequest,
  { type: 'SET_SITE_AUTO_ATTACH' | 'GET_PERMISSION_STATE' }
>;

async function resolveTargetTabForPermissionState(
  targetTabId?: number,
): Promise<chrome.tabs.Tab | undefined> {
  if (typeof chrome === 'undefined' || !chrome.tabs) {
    return undefined;
  }
  if (targetTabId !== undefined && typeof chrome.tabs.get === 'function') {
    try {
      return await chrome.tabs.get(targetTabId);
    } catch {
      return undefined;
    }
  }
  if (typeof chrome.tabs.query === 'function') {
    try {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      return active;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveProviderOriginPattern(baseUrl: string): string | null {
  const urlCheck = validateLlmBaseUrl(baseUrl);
  return urlCheck.ok ? urlCheck.originPattern : normalizeOriginPattern(baseUrl);
}

export async function handlePermissionMessage(
  message: PermissionRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  if (!scope.isTrusted) {
    return FORBIDDEN_RESPONSE;
  }

  switch (message.type) {
    case 'SET_SITE_AUTO_ATTACH': {
      const current = await loadPublicSettings();
      let nextAllSites = current.siteAutoAttach.allSites;
      const nextOriginSet = new Set(current.siteAutoAttach.origins);
      let normalizedOrigin: string | null = null;

      if (message.allSites !== undefined) {
        nextAllSites = message.allSites;
      }
      if (message.origin !== undefined && message.enabled !== undefined) {
        normalizedOrigin = normalizeOriginPattern(message.origin);
        if (!normalizedOrigin) {
          return {
            ok: false,
            error: '无效的站点来源地址。',
            code: 'INVALID_PAYLOAD',
          };
        }
        if (message.enabled) {
          nextOriginSet.add(normalizedOrigin);
        } else {
          nextOriginSet.delete(normalizedOrigin);
        }
      }

      const updated = await setSiteAutoAttach({
        allSites: nextAllSites,
        origins: Array.from(nextOriginSet),
      });
      if (message.enabled === false || message.allSites === false) {
        await reconcilePermissionsChange({
          pubSettings: updated,
          removedOrigins:
            message.allSites === false ? [] : normalizedOrigin ? [normalizedOrigin] : [],
        });
      } else {
        await syncRegisteredContentScripts(updated.siteAutoAttach);
      }
      return { ok: true, data: updated };
    }

    case 'GET_PERMISSION_STATE': {
      const pub = await loadPublicSettings();
      const grantedOrigins = await getGrantedOrigins();
      const normalizedGranted = grantedOrigins.map((g) => g.trim()).filter(Boolean);
      const allSitesGranted =
        normalizedGranted.includes('<all_urls>') ||
        normalizedGranted.includes('*://*/*') ||
        (normalizedGranted.includes('http://*/*') && normalizedGranted.includes('https://*/*'));

      const targetTab = await resolveTargetTabForPermissionState(message.targetTabId);
      const activeTabOrigin = targetTab?.url
        ? (normalizeOriginPattern(targetTab.url) ?? undefined)
        : undefined;
      const hasActiveTabSitePermission = activeTabOrigin
        ? await hasHostPermission(activeTabOrigin)
        : false;

      const primaryProviderOrigin = resolveProviderOriginPattern(pub.primaryProvider.baseUrl);
      const primaryProviderGranted = primaryProviderOrigin
        ? await hasHostPermission(primaryProviderOrigin)
        : false;

      const fastProviderOrigin = pub.fastTranslationProvider
        ? resolveProviderOriginPattern(pub.fastTranslationProvider.baseUrl)
        : null;
      const fastProviderGranted = fastProviderOrigin
        ? await hasHostPermission(fastProviderOrigin)
        : false;

      let hasStoredPageCache = (await getTranslationCacheCount()) > 0;
      if (!hasStoredPageCache && typeof indexedDB !== 'undefined') {
        const db = await getDb();
        hasStoredPageCache = (await db.count('pageTranslationStates')) > 0;
      }

      const snapshot: PermissionStateSnapshot = {
        hasActiveTabSitePermission,
        ...(activeTabOrigin !== undefined ? { activeTabOrigin } : {}),
        allSitesGranted,
        allSitesEnabled: pub.siteAutoAttach.allSites,
        enabledSiteOrigins: [...pub.siteAutoAttach.origins],
        primaryProviderOrigin,
        primaryProviderGranted,
        fastProviderOrigin,
        fastProviderGranted,
        hasStoredPageCache,
      };
      return { ok: true, data: snapshot };
    }
  }
}
