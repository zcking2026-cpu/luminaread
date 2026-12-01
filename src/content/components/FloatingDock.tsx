import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageTranslationMode } from '../../shared/types/messages';
import { formatPricingCostLabel, formatTokenCount } from '../../shared/utils/pricing';
import type { PageUsageSummary } from '../../storage/usage-repo';

export interface FloatingDockProps {
  mode: PageTranslationMode;
  preferredMode: 'bilingual' | 'chinese';
  topRatio: number;
  hasCachedTranslations: boolean;
  isCacheOnlyRestored: boolean;
  uncachedRestoredCount: number;
  pageUsage: PageUsageSummary;
  usagePersistWarning: boolean;
  activeModelLabel: string;
  requireTrustedEvents?: boolean;
  onQuickToggle: () => void;
  onSelectMode: (mode: PageTranslationMode) => void;
  onContinueLive: () => void;
  onRetranslate: () => void;
  onHideOnSite: () => void;
  onDragCommit: (topRatio: number) => void;
  onExpandChange?: (expanded: boolean) => void;
}

const MIN_TOP_RATIO = 0.08;
const MAX_TOP_RATIO = 0.9;
const DRAG_THRESHOLD_PX = 6;

function clampTopRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.72;
  return Math.min(MAX_TOP_RATIO, Math.max(MIN_TOP_RATIO, ratio));
}

export function isAllowedEvent(
  e: { isTrusted?: boolean; nativeEvent?: { isTrusted?: boolean } },
  requireTrustedEvents: boolean,
): boolean {
  if (!requireTrustedEvents) return true;
  return (e.nativeEvent?.isTrusted ?? e.isTrusted) === true;
}

function getModeBadge(mode: PageTranslationMode): string {
  switch (mode) {
    case 'bilingual':
      return '双';
    case 'chinese':
      return '中';
    case 'off':
    default:
      return '译';
  }
}

function getUsageSourceLabel(source: PageUsageSummary['usageSource']): string | null {
  switch (source) {
    case 'api':
      return '实测';
    case 'estimated':
      return '估算';
    case 'mixed':
      return '混合';
    case 'none':
    default:
      return null;
  }
}

export function FloatingDock({
  mode,
  preferredMode,
  topRatio,
  hasCachedTranslations,
  isCacheOnlyRestored,
  uncachedRestoredCount,
  pageUsage,
  usagePersistWarning,
  activeModelLabel,
  requireTrustedEvents = true,
  onQuickToggle,
  onSelectMode,
  onContinueLive,
  onRetranslate,
  onHideOnSite,
  onDragCommit,
  onExpandChange,
}: FloatingDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerRejectedRef = useRef(false);
  const pointerRejectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const dragStateRef = useRef<{
    kind: 'pointer' | 'mouse';
    startY: number;
    startRatio: number;
    currentRatio: number;
    moved: boolean;
  } | null>(null);

  const clampedTopRatio = clampTopRatio(topRatio);
  const effectiveTopRatio = dragRatio ?? clampedTopRatio;

  const setExpandedWithNotify = useCallback(
    (next: boolean) => {
      setExpanded(next);
      onExpandChange?.(next);
    },
    [onExpandChange],
  );

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
      if (pointerRejectTimerRef.current) clearTimeout(pointerRejectTimerRef.current);
    };
  }, []);

  // Close expanded popover on Escape or outside click (works across Closed Shadow DOM)
  useEffect(() => {
    if (!expanded) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExpandedWithNotify(false);
      }
    };

    const rootNode = dockRef.current?.getRootNode();
    const shadowHost =
      typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode.host : null;

    const handleOutsideEvent = (e: MouseEvent, isRootListener: boolean) => {
      const dockEl = dockRef.current;
      if (!dockEl) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (!isRootListener && shadowHost && (e.target === shadowHost || path.includes(shadowHost))) {
        return;
      }
      if (path.includes(dockEl) || dockEl.contains(e.target as Node)) {
        return;
      }
      setExpandedWithNotify(false);
    };

    const onDocumentMouseDown = (e: MouseEvent) => handleOutsideEvent(e, false);
    const onRootMouseDown = (e: Event) => handleOutsideEvent(e as MouseEvent, true);

    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onDocumentMouseDown);
    if (shadowHost && rootNode) {
      rootNode.addEventListener('mousedown', onRootMouseDown);
    }

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onDocumentMouseDown);
      if (shadowHost && rootNode) {
        rootNode.removeEventListener('mousedown', onRootMouseDown);
      }
    };
  }, [expanded, setExpandedWithNotify]);

  const beginDrag = (kind: 'pointer' | 'mouse', startY: number) => {
    dragCleanupRef.current?.();
    suppressNextClickRef.current = false;
    if (suppressTimerRef.current) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }

    dragStateRef.current = {
      kind,
      startY,
      startRatio: clampedTopRatio,
      currentRatio: clampedTopRatio,
      moved: false,
    };

    const moveEventName = kind === 'pointer' ? 'pointermove' : 'mousemove';
    const upEventName = kind === 'pointer' ? 'pointerup' : 'mouseup';

    const onMove = (moveEvent: Event) => {
      const state = dragStateRef.current;
      if (!state) return;
      const clientY = (moveEvent as MouseEvent).clientY;
      if (!Number.isFinite(clientY)) return;
      const deltaY = clientY - state.startY;
      if (!state.moved && Math.abs(deltaY) > DRAG_THRESHOLD_PX) {
        state.moved = true;
        setIsDragging(true);
      }
      if (state.moved) {
        const vh = window.innerHeight || 800;
        const nextRatio = clampTopRatio(state.startRatio + deltaY / vh);
        state.currentRatio = nextRatio;
        setDragRatio(nextRatio);
      }
    };

    const onEnd = (endEvent: Event) => {
      const state = dragStateRef.current;
      dragStateRef.current = null;
      cleanup();
      setIsDragging(false);
      setDragRatio(null);

      if (!state || !state.moved) return;
      suppressNextClickRef.current = true;
      suppressTimerRef.current = setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressTimerRef.current = null;
      }, 0);

      if (isAllowedEvent(endEvent, requireTrustedEvents)) {
        onDragCommit(state.currentRatio);
      }
    };

    const cleanup = () => {
      window.removeEventListener(moveEventName, onMove);
      window.removeEventListener(upEventName, onEnd);
      if (kind === 'pointer') {
        window.removeEventListener('pointercancel', onEnd);
      }
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener(moveEventName, onMove);
    window.addEventListener(upEventName, onEnd);
    if (kind === 'pointer') {
      window.addEventListener('pointercancel', onEnd);
    }
  };

  const handleTogglePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    if (!isAllowedEvent(e, requireTrustedEvents)) {
      pointerRejectedRef.current = true;
      if (pointerRejectTimerRef.current) clearTimeout(pointerRejectTimerRef.current);
      pointerRejectTimerRef.current = setTimeout(() => {
        pointerRejectedRef.current = false;
        pointerRejectTimerRef.current = null;
      }, 0);
      return;
    }
    pointerRejectedRef.current = false;
    if (!Number.isFinite(e.clientY)) return;
    if (typeof e.currentTarget.setPointerCapture === 'function') {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore in unsupported environments
      }
    }
    beginDrag('pointer', e.clientY);
  };

  const handleToggleMouseDown = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    if (dragStateRef.current || pointerRejectedRef.current) return;
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    if (!Number.isFinite(e.clientY)) return;
    beginDrag('mouse', e.clientY);
  };

  const handleToggleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      if (suppressTimerRef.current) {
        clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
      return;
    }
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onQuickToggle();
  };

  const handleExpandClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    setExpandedWithNotify(!expanded);
  };

  const handleSelectMode = (
    e: React.MouseEvent<HTMLButtonElement>,
    targetMode: PageTranslationMode,
  ) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onSelectMode(targetMode);
  };

  const handleContinueClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onContinueLive();
  };

  const handleRetranslateClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onRetranslate();
  };

  const handleHideClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onHideOnSite();
  };

  const sourceLabel = getUsageSourceLabel(pageUsage.usageSource);
  const costLabel = formatPricingCostLabel(pageUsage.estimatedCostUsd, pageUsage.pricingStatus);
  const flipUp = effectiveTopRatio > 0.65;
  const toggleTitle =
    mode === 'off'
      ? `点击开启${preferredMode === 'chinese' ? '纯中文' : '双语'}翻译（可上下拖动）`
      : '点击恢复原文（可上下拖动）';

  return (
    <div
      ref={dockRef}
      className={`lr-dock ${isDragging ? 'lr-dock--dragging' : ''}`}
      style={{ top: `${Math.round(effectiveTopRatio * 100)}%` }}
      data-mode={mode}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="lr-dock-tab">
        <button
          type="button"
          className={`lr-dock-toggle ${mode !== 'off' ? 'lr-dock-toggle--active' : ''}`}
          title={toggleTitle}
          aria-pressed={mode !== 'off'}
          onPointerDown={handleTogglePointerDown}
          onMouseDown={handleToggleMouseDown}
          onClick={handleToggleClick}
        >
          <span className="lr-dock-badge">{getModeBadge(mode)}</span>
          {hasCachedTranslations && (
            <span className="lr-dock-cache-dot" title="本页已有缓存译文" aria-hidden="true" />
          )}
          {pageUsage.totalTokens > 0 && (
            <span className="lr-dock-tokens">{formatTokenCount(pageUsage.totalTokens)}</span>
          )}
        </button>

        <button
          type="button"
          className="lr-dock-expand"
          aria-expanded={expanded}
          aria-label={expanded ? '收起翻译与用量面板' : '展开翻译与用量面板'}
          title={expanded ? '收起面板' : '展开翻译与用量面板'}
          onClick={handleExpandClick}
        >
          {expanded ? '›' : '‹'}
        </button>
      </div>

      {expanded && (
        <div
          className={`lr-dock-panel ${flipUp ? 'lr-dock-panel--up' : ''}`}
          role="dialog"
          aria-label="LuminaRead 页面翻译与用量面板"
        >
          <div className="lr-dock-panel-head">
            <span className="lr-brand">
              <span className="lr-trigger-dot" />
              <span>LuminaRead</span>
            </span>
            <span className="lr-muted">页面翻译</span>
          </div>

          <div className="lr-dock-segmented" role="group" aria-label="页面翻译模式切换">
            {(
              [
                { value: 'off', label: '原文' },
                { value: 'bilingual', label: '双语' },
                { value: 'chinese', label: '纯中文' },
              ] as const
            ).map((item) => {
              const active = mode === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  className={`lr-dock-seg-btn ${active ? 'lr-dock-seg-btn--active' : ''}`}
                  aria-pressed={active}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => handleSelectMode(e, item.value)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {isCacheOnlyRestored && uncachedRestoredCount > 0 && (
            <button
              type="button"
              className="lr-dock-continue-btn"
              onClick={handleContinueClick}
            >
              继续翻译剩余 {uncachedRestoredCount} 段
            </button>
          )}

          <div className="lr-dock-usage">
            <div className="lr-dock-usage-main">
              <span className="lr-dock-usage-total">
                {formatTokenCount(pageUsage.totalTokens)} tok
              </span>
              <span className="lr-dock-usage-cost">{costLabel}</span>
              {sourceLabel && <span className="lr-dock-source-badge">{sourceLabel}</span>}
            </div>
            <div className="lr-dock-usage-sub">
              输入 {formatTokenCount(pageUsage.promptTokens)} · 输出{' '}
              {formatTokenCount(pageUsage.completionTokens)}
            </div>
            <div className="lr-dock-usage-sub">
              持久化缓存命中 {pageUsage.cacheHitCount} 段
              {pageUsage.savedEstimatedTokens > 0
                ? ` · 省 ~${formatTokenCount(pageUsage.savedEstimatedTokens)} tok`
                : ''}
            </div>
            <div className="lr-dock-usage-sub">模型：{activeModelLabel}</div>
            {pageUsage.unknownOutcomeCount > 0 && (
              <div className="lr-dock-notice">
                含 {pageUsage.unknownOutcomeCount} 次中断估算
              </div>
            )}
            {usagePersistWarning && (
              <div className="lr-dock-notice lr-dock-notice--warn">
                用量写入失败，当前统计可能滞后
              </div>
            )}
          </div>

          <div className="lr-dock-actions">
            <button
              type="button"
              className="lr-btn lr-dock-action-btn"
              onClick={handleRetranslateClick}
            >
              清本页缓存并重译
            </button>
            <button
              type="button"
              className="lr-dock-hide-btn"
              onClick={handleHideClick}
            >
              本站隐藏
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
