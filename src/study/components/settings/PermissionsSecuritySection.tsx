import type { PermissionStateSnapshot } from '../../../shared/types/messages';
import type { SettingsNotice } from './settings-sync-model';

export interface PermissionsSecuritySectionProps {
  permissionState: PermissionStateSnapshot | null;
  permissionNotice: SettingsNotice | null;
  displayedPrimaryOrigin: string | null;
  displayedFastOrigin: string | null;
  effectiveAllSitesChecked: boolean;
  enabledSiteOrigins: string[];
  storageAccessRestricted: boolean;
  onAuthorizeProviderOrigin: (originPattern: string, label: string) => void | Promise<void>;
  onToggleAllSitesAutoAttach: (enable: boolean) => void | Promise<void>;
  onRemoveSiteAutoAttachOrigin: (origin: string) => void | Promise<void>;
}

export function PermissionsSecuritySection({
  permissionState,
  permissionNotice,
  displayedPrimaryOrigin,
  displayedFastOrigin,
  effectiveAllSitesChecked,
  enabledSiteOrigins,
  storageAccessRestricted,
  onAuthorizeProviderOrigin,
  onToggleAllSitesAutoAttach,
  onRemoveSiteAutoAttachOrigin,
}: PermissionsSecuritySectionProps) {
  return (
    <section className="study-card">
      <div>
        <h2 className="study-card-title">权限与安全状态</h2>
        <p className="study-muted" style={{ margin: '4px 0 0' }}>
          最小权限模式：仅向你显式授权的模型接口和网页域名申请主机权限。
        </p>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {displayedPrimaryOrigin && (
          <div className="study-row study-row--between">
            <div className="study-row">
              <span className="study-label">主模型接口权限</span>
              <span className="study-muted">{displayedPrimaryOrigin}</span>
              <span
                className={`study-pill ${permissionState?.primaryProviderGranted ? 'study-pill--accent' : ''}`}
              >
                {permissionState?.primaryProviderGranted ? '已授权' : '未授权'}
              </span>
            </div>
            {permissionState && !permissionState.primaryProviderGranted && (
              <button
                type="button"
                className="study-btn study-btn--soft"
                onClick={() => void onAuthorizeProviderOrigin(displayedPrimaryOrigin, '主模型接口')}
              >
                授权主模型接口
              </button>
            )}
          </div>
        )}

        {displayedFastOrigin && (
          <div className="study-row study-row--between">
            <div className="study-row">
              <span className="study-label">快模型接口权限</span>
              <span className="study-muted">{displayedFastOrigin}</span>
              <span
                className={`study-pill ${permissionState?.fastProviderGranted ? 'study-pill--accent' : ''}`}
              >
                {permissionState?.fastProviderGranted ? '已授权' : '未授权'}
              </span>
            </div>
            {permissionState && !permissionState.fastProviderGranted && (
              <button
                type="button"
                className="study-btn study-btn--soft"
                onClick={() => void onAuthorizeProviderOrigin(displayedFastOrigin, '快模型接口')}
              >
                授权快模型接口
              </button>
            )}
          </div>
        )}
      </div>

      <div className="study-divider" />

      <label className="study-checkbox">
        <input
          type="checkbox"
          checked={effectiveAllSitesChecked}
          onChange={(e) => void onToggleAllSitesAutoAttach(e.target.checked)}
        />
        <span>在所有网页自动开启悬浮球、旧词重遇与 0-token 译文恢复</span>
      </label>

      {permissionState?.hasStoredPageCache &&
        !effectiveAllSitesChecked &&
        enabledSiteOrigins.length === 0 && (
          <div className="study-notice">
            检测到本地已有历史译文缓存：当前为按需激活模式，勾选上方选项可一键恢复所有网页的自动译文还原，或在弹窗中按站点单独授权。
          </div>
        )}

      <div className="study-field">
        <span className="study-label">已单独授权自动开启的站点</span>
        {enabledSiteOrigins.length > 0 ? (
          <div className="study-row">
            {enabledSiteOrigins.map((origin) => (
              <span key={origin} className="study-pill study-pill--accent">
                {origin}
                <button
                  type="button"
                  className="study-pill-remove"
                  onClick={() => void onRemoveSiteAutoAttachOrigin(origin)}
                  aria-label={`移除自动开启站点 ${origin}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : (
          <span className="study-muted">
            {effectiveAllSitesChecked
              ? '已对全部网页生效，无需逐站添加。'
              : '暂未单独授权站点（点击浏览器扩展图标或按快捷键即可按需激活当前标签页）。'}
          </span>
        )}
      </div>

      {storageAccessRestricted === false && (
        <div className="study-notice study-notice--warn">
          当前浏览器暂不支持将扩展本地存储限制为仅受信任上下文（storage.local accessLevel）。API Key
          已独立存放于后台密钥库，建议保持浏览器更新以获得更强隔离能力。
        </div>
      )}

      {permissionNotice && (
        <div
          className={`study-notice ${permissionNotice.kind === 'warn' ? 'study-notice--warn' : ''}`}
        >
          {permissionNotice.text}
        </div>
      )}
    </section>
  );
}
