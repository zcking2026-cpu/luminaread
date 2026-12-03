import type { RuntimeRequest, RuntimeResponse } from '../../shared/types/messages';
import type { PublicSettings, PublicSettingsPatch } from '../../shared/types/settings';
import { sanitizeHttpUrl } from '../../shared/validation/url-security';
import {
  loadAdminSettings,
  loadPublicSettings,
  projectContentSettings,
  savePublicSettings,
  setDockDomainHidden,
  setFloatingDockTopRatio,
  setHighlightKeyPoints,
  setPreferredTranslationMode,
  setShowFloatingDock,
  setTranslationStyle,
} from '../../storage/settings-store';
import { syncOriginStripRules } from '../dnr';
import { broadcastPublicSettingsToTabs, syncRegisteredContentScripts } from '../permissions';
import { verifyAndEnrollContentDocument } from '../trust';
import {
  FORBIDDEN_RESPONSE,
  requireContentDocCurrent,
  type ServiceContext,
} from './page-scope';

export type SettingsRuntimeRequest = Extract<
  RuntimeRequest,
  {
    type:
      | 'GET_PUBLIC_SETTINGS'
      | 'GET_ADMIN_SETTINGS'
      | 'GET_SETTINGS'
      | 'SAVE_SETTINGS'
      | 'SET_SHOW_FLOATING_DOCK'
      | 'SET_DOCK_DOMAIN_HIDDEN'
      | 'SET_FLOATING_DOCK_TOP_RATIO'
      | 'SET_TRANSLATION_STYLE'
      | 'SET_HIGHLIGHT_KEY_POINTS'
      | 'SET_PREFERRED_TRANSLATION_MODE';
  }
>;

async function loadSettingsForScope(scope: ServiceContext, adminOnly: boolean): Promise<RuntimeResponse> {
  if (scope.ctx.kind === 'content') {
    if (adminOnly) {
      return FORBIDDEN_RESPONSE;
    }
    const enrolled = await verifyAndEnrollContentDocument(scope.ctx);
    if (!enrolled.ok) {
      return { ok: false, error: enrolled.error, code: enrolled.code };
    }
    const pub = await loadPublicSettings();
    return { ok: true, data: projectContentSettings(pub, scope.ctx.tabUrl) };
  }
  if (adminOnly) {
    return { ok: true, data: await loadAdminSettings() };
  }
  return { ok: true, data: projectContentSettings(await loadPublicSettings()) };
}

async function updateBroadcastedSetting(
  scope: ServiceContext,
  updater: () => Promise<PublicSettings>,
): Promise<RuntimeResponse> {
  const stale = await requireContentDocCurrent(scope.ctx);
  if (stale) {
    return stale;
  }
  const updated = await updater();
  await broadcastPublicSettingsToTabs(updated);
  return {
    ok: true,
    data:
      scope.ctx.kind === 'content' ? projectContentSettings(updated, scope.ctx.tabUrl) : updated,
  };
}

export async function handleSettingsMessage(
  message: SettingsRuntimeRequest,
  scope: ServiceContext,
): Promise<RuntimeResponse> {
  const { ctx, isTrusted } = scope;

  switch (message.type) {
    case 'GET_PUBLIC_SETTINGS':
      return loadSettingsForScope(scope, false);

    case 'GET_ADMIN_SETTINGS':
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      return { ok: true, data: await loadAdminSettings() };

    case 'GET_SETTINGS':
      return loadSettingsForScope(scope, isTrusted);

    case 'SAVE_SETTINGS': {
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      const nextPublic = await savePublicSettings(message.patch as PublicSettingsPatch);
      await syncOriginStripRules(nextPublic);
      await syncRegisteredContentScripts(nextPublic.siteAutoAttach);
      await broadcastPublicSettingsToTabs(nextPublic);
      return { ok: true, data: await loadAdminSettings() };
    }

    case 'SET_SHOW_FLOATING_DOCK': {
      if (!isTrusted) {
        return FORBIDDEN_RESPONSE;
      }
      const updated = await setShowFloatingDock(message.show);
      await broadcastPublicSettingsToTabs(updated);
      return { ok: true, data: updated };
    }

    case 'SET_DOCK_DOMAIN_HIDDEN': {
      let targetDomain = message.domain;
      if (ctx.kind === 'content') {
        const stale = await requireContentDocCurrent(ctx);
        if (stale) {
          return stale;
        }
        const senderHost = new URL(ctx.origin).hostname.toLowerCase();
        if (message.domain.trim().toLowerCase() !== senderHost) {
          return {
            ok: false,
            error: '网页上下文只能修改当前站点的悬浮球显示状态。',
            code: 'FORBIDDEN',
          };
        }
        targetDomain = senderHost;
      } else if (
        message.targetTabId !== undefined &&
        typeof chrome !== 'undefined' &&
        typeof chrome.tabs?.get === 'function'
      ) {
        try {
          const tab = await chrome.tabs.get(message.targetTabId);
          const safeTabUrl = sanitizeHttpUrl(tab?.url);
          if (safeTabUrl) {
            targetDomain = new URL(safeTabUrl).hostname.toLowerCase();
          }
        } catch {
          // Fall back to message.domain
        }
      }
      const updated = await setDockDomainHidden(targetDomain, message.hidden);
      await broadcastPublicSettingsToTabs(updated);
      return {
        ok: true,
        data: ctx.kind === 'content' ? projectContentSettings(updated, ctx.tabUrl) : updated,
      };
    }

    case 'SET_FLOATING_DOCK_TOP_RATIO':
      return updateBroadcastedSetting(scope, () => setFloatingDockTopRatio(message.ratio));

    case 'SET_TRANSLATION_STYLE':
      return updateBroadcastedSetting(scope, () => setTranslationStyle(message.style));

    case 'SET_HIGHLIGHT_KEY_POINTS':
      return updateBroadcastedSetting(scope, () => setHighlightKeyPoints(message.enabled));

    case 'SET_PREFERRED_TRANSLATION_MODE':
      return updateBroadcastedSetting(scope, () => setPreferredTranslationMode(message.mode));
  }
}
