import { useCallback, useState } from 'react';
import { sendBgMessage } from '../../../shared/messaging';
import type { ModelInfo } from '../../../shared/types/llm';
import type { PermissionStateSnapshot } from '../../../shared/types/messages';
import type {
  PublicProviderConfig,
  PublicSettings,
  SiteAutoAttachSettings,
} from '../../../shared/types/settings';
import {
  createEmptyPageUsageSummary,
  type GlobalUsageSummary,
} from '../../../shared/types/usage';
import {
  computeApiKeyAction,
  ensureProviderOriginPermission,
  isPermissionStateSnapshot,
  toPublicProviderPatch,
  type CommandShortcutInfo,
  type ProviderSlot,
  type SettingsNotice,
} from './settings-sync-model';

export interface UseSettingsOpsParams {
  primaryProvider: PublicProviderConfig;
  primaryApiKeyInput: string;
  primaryApiKeyClearRequested: boolean;
  fastDraft: PublicProviderConfig;
  fastApiKeyInput: string;
  fastApiKeyClearRequested: boolean;
  setStatusMessage: (notice: SettingsNotice | null) => void;
  onSiteAutoAttachUpdated: (siteAutoAttach: SiteAutoAttachSettings) => void;
}

export function useSettingsOps({
  primaryProvider,
  primaryApiKeyInput,
  primaryApiKeyClearRequested,
  fastDraft,
  fastApiKeyInput,
  fastApiKeyClearRequested,
  setStatusMessage,
  onSiteAutoAttachUpdated,
}: UseSettingsOpsParams) {
  const [permissionState, setPermissionState] = useState<PermissionStateSnapshot | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<SettingsNotice | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fastModels, setFastModels] = useState<ModelInfo[]>([]);
  const [loadingFastModels, setLoadingFastModels] = useState(false);
  const [testingFast, setTestingFast] = useState(false);
  const [fastStatusMessage, setFastStatusMessage] = useState<SettingsNotice | null>(null);
  const [cacheCount, setCacheCount] = useState(0);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<SettingsNotice | null>(null);
  const [usageSummary, setUsageSummary] = useState<GlobalUsageSummary>(() => ({
    totals: createEmptyPageUsageSummary(''),
    pages: [],
  }));
  const [clearingUsage, setClearingUsage] = useState(false);
  const [usageNotice, setUsageNotice] = useState<SettingsNotice | null>(null);
  const [commands, setCommands] = useState<CommandShortcutInfo[]>([]);

  const refreshPermissionState = useCallback(async () => {
    try {
      const snap = await sendBgMessage<PermissionStateSnapshot>({
        type: 'GET_PERMISSION_STATE',
      });
      if (isPermissionStateSnapshot(snap)) {
        setPermissionState(snap);
      }
    } catch {
      // Gracefully keep previous snapshot
    }
  }, []);

  const loadAuxiliaryState = useCallback(async (isCancelled: () => boolean) => {
    try {
      const [summary, cacheStats, permSnap] = await Promise.all([
        sendBgMessage<GlobalUsageSummary>({ type: 'GET_USAGE_SUMMARY', limit: 10 }),
        sendBgMessage<{ count: number }>({ type: 'GET_TRANSLATION_CACHE_STATS' }),
        sendBgMessage<PermissionStateSnapshot>({ type: 'GET_PERMISSION_STATE' }).catch(() => null),
      ]);
      if (isCancelled()) return;
      if (summary) {
        setUsageSummary(summary);
      }
      if (typeof cacheStats?.count === 'number') {
        setCacheCount(cacheStats.count);
      }
      if (isPermissionStateSnapshot(permSnap)) {
        setPermissionState(permSnap);
      }
    } catch {
      // Gracefully keep empty summary / 0 cache count
    }

    if (typeof chrome !== 'undefined' && chrome.commands?.getAll) {
      try {
        const all = await chrome.commands.getAll();
        if (isCancelled()) return;
        setCommands(
          all
            .filter((c) => c.name === 'open-dialog-bubble' || c.name === 'toggle-bilingual')
            .map((c) => ({
              name: c.name ?? '',
              shortcut: c.shortcut || '未设置',
              description: c.description || c.name || '',
            })),
        );
      } catch {
        // ignore
      }
    }
  }, []);

  const getSlotDiagnosticContext = (slot: ProviderSlot) =>
    slot === 'fast'
      ? {
          provider: fastDraft,
          apiKeyInput: fastApiKeyInput,
          apiKeyClearRequested: fastApiKeyClearRequested,
          permissionLabel: '快模型接口',
          listErrorFallback: '拉取快模型列表失败',
          testErrorFallback: '快模型连接测试失败',
          successPrefix: '快模型连接成功',
          setModels: setFastModels,
          setLoadingModels: setLoadingFastModels,
          setTesting: setTestingFast,
          setNotice: setFastStatusMessage,
        }
      : {
          provider: primaryProvider,
          apiKeyInput: primaryApiKeyInput,
          apiKeyClearRequested: primaryApiKeyClearRequested,
          permissionLabel: '主模型接口',
          listErrorFallback: '拉取模型列表失败',
          testErrorFallback: '连接测试失败',
          successPrefix: '连接成功',
          setModels,
          setLoadingModels,
          setTesting,
          setNotice: setStatusMessage,
        };

  const handleListModels = async (slot: ProviderSlot = 'primary') => {
    const ctx = getSlotDiagnosticContext(slot);
    ctx.setNotice(null);
    const perm = await ensureProviderOriginPermission(ctx.provider.baseUrl, ctx.permissionLabel);
    if (!perm.ok) {
      ctx.setNotice({ kind: 'warn', text: perm.error });
      return;
    }

    ctx.setLoadingModels(true);
    try {
      const apiKeyAction = computeApiKeyAction(ctx.apiKeyInput, ctx.apiKeyClearRequested);
      const list = await sendBgMessage<ModelInfo[]>({
        type: 'LIST_MODELS',
        provider: toPublicProviderPatch(ctx.provider),
        slot,
        apiKeyAction,
      });
      ctx.setModels(list);
      if (list.length === 0) {
        ctx.setNotice({
          kind: 'calm',
          text: '接口未返回模型列表（部分服务不支持 /models），直接手动输入模型名即可。',
        });
      }
      void refreshPermissionState();
    } catch (err) {
      ctx.setNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : ctx.listErrorFallback,
      });
    } finally {
      ctx.setLoadingModels(false);
    }
  };

  const handleTestConnection = async (slot: ProviderSlot = 'primary') => {
    const ctx = getSlotDiagnosticContext(slot);
    ctx.setNotice(null);
    const perm = await ensureProviderOriginPermission(ctx.provider.baseUrl, ctx.permissionLabel);
    if (!perm.ok) {
      ctx.setNotice({ kind: 'warn', text: perm.error });
      return;
    }

    ctx.setTesting(true);
    try {
      const apiKeyAction = computeApiKeyAction(ctx.apiKeyInput, ctx.apiKeyClearRequested);
      const res = await sendBgMessage<{ ok: true; latencyMs: number }>({
        type: 'TEST_CONNECTION',
        provider: toPublicProviderPatch(ctx.provider),
        slot,
        apiKeyAction,
      });
      ctx.setNotice({
        kind: 'calm',
        text: `${ctx.successPrefix}，响应耗时 ${res.latencyMs} ms（模型：${ctx.provider.model}）`,
      });
      void refreshPermissionState();
    } catch (err) {
      ctx.setNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : ctx.testErrorFallback,
      });
    } finally {
      ctx.setTesting(false);
    }
  };

  const handleAuthorizeProviderOrigin = async (originPattern: string, label: string) => {
    setPermissionNotice(null);
    if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
      try {
        const granted = await chrome.permissions.request({ origins: [originPattern] });
        if (!granted) {
          setPermissionNotice({
            kind: 'warn',
            text: `未授予 ${label}（${originPattern}）访问权限。`,
          });
          return;
        }
      } catch {
        setPermissionNotice({
          kind: 'warn',
          text: `申请 ${label}（${originPattern}）访问权限失败。`,
        });
        return;
      }
    }
    setPermissionNotice({
      kind: 'calm',
      text: `已授权访问 ${label}（${originPattern}）。`,
    });
    await refreshPermissionState();
  };

  const handleToggleAllSitesAutoAttach = async (enable: boolean) => {
    setPermissionNotice(null);
    if (enable) {
      if (typeof chrome !== 'undefined' && typeof chrome.permissions?.request === 'function') {
        try {
          const granted = await chrome.permissions.request({
            origins: ['http://*/*', 'https://*/*'],
          });
          if (!granted) {
            setPermissionNotice({
              kind: 'warn',
              text: '未授予全部网页权限，当前仍保持按需授权模式。',
            });
            return;
          }
        } catch {
          setPermissionNotice({
            kind: 'warn',
            text: '申请全部网页权限失败，请重试。',
          });
          return;
        }
      }
    }

    try {
      const updated = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        allSites: enable,
      });
      if (updated?.siteAutoAttach) {
        onSiteAutoAttachUpdated(updated.siteAutoAttach);
      }
      setPermissionNotice({
        kind: 'calm',
        text: enable
          ? '已开启全部网页自动挂载悬浮球与历史译文恢复。'
          : '已切换回按需激活模式（仍可按单个站点开启）。',
      });
      await refreshPermissionState();
    } catch (err) {
      setPermissionNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '更新站点自动开启模式失败',
      });
    }
  };

  const handleRemoveSiteAutoAttachOrigin = async (origin: string) => {
    setPermissionNotice(null);
    try {
      const updated = await sendBgMessage<PublicSettings>({
        type: 'SET_SITE_AUTO_ATTACH',
        origin,
        enabled: false,
      });
      if (updated?.siteAutoAttach) {
        onSiteAutoAttachUpdated(updated.siteAutoAttach);
      }
      await refreshPermissionState();
    } catch (err) {
      setPermissionNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '移除站点授权失败',
      });
    }
  };

  const handleClearCache = async () => {
    setCacheNotice(null);
    setClearingCache(true);
    try {
      const res = await sendBgMessage<{ clearedCount: number }>({
        type: 'CLEAR_ALL_TRANSLATION_CACHE',
      });
      let nextCount = 0;
      try {
        const stats = await sendBgMessage<{ count: number }>({
          type: 'GET_TRANSLATION_CACHE_STATS',
        });
        nextCount = stats?.count ?? 0;
      } catch {
        nextCount = 0;
      }
      setCacheCount(nextCount);
      setCacheNotice({
        kind: 'calm',
        text: `已清空全部持久化译文缓存（共清理 ${res?.clearedCount ?? 0} 条）。`,
      });
    } catch (err) {
      setCacheNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '清空译文缓存失败',
      });
    } finally {
      setClearingCache(false);
    }
  };

  const handleClearUsageLogs = async () => {
    setUsageNotice(null);
    setClearingUsage(true);
    try {
      await sendBgMessage({ type: 'CLEAR_USAGE_LOGS' });
      setUsageSummary({
        totals: createEmptyPageUsageSummary(''),
        pages: [],
      });
      setUsageNotice({ kind: 'calm', text: '已清空 Token 与费用统计记录。' });
    } catch (err) {
      setUsageNotice({
        kind: 'warn',
        text: err instanceof Error ? err.message : '清空统计记录失败',
      });
    } finally {
      setClearingUsage(false);
    }
  };

  const clearFastDiagnostics = useCallback(() => {
    setFastModels([]);
    setFastStatusMessage(null);
  }, []);

  return {
    permissionState,
    permissionNotice,
    refreshPermissionState,
    loadAuxiliaryState,
    models,
    loadingModels,
    testing,
    fastModels,
    loadingFastModels,
    testingFast,
    fastStatusMessage,
    clearFastDiagnostics,
    handleListModels,
    handleTestConnection,
    handleAuthorizeProviderOrigin,
    handleToggleAllSitesAutoAttach,
    handleRemoveSiteAutoAttachOrigin,
    cacheCount,
    clearingCache,
    cacheNotice,
    handleClearCache,
    usageSummary,
    clearingUsage,
    usageNotice,
    handleClearUsageLogs,
    commands,
  };
}
