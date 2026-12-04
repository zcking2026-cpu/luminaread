import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageTranslationMode, StudyTabHash } from '../../shared/types/messages';
import {
  TRANSLATION_STYLE_OPTIONS,
  type PreferenceScope,
  type PreferredPageTranslationMode,
  type TranslationStyle,
} from '../../shared/types/settings';
import { formatPricingCostLabel, formatTokenCount } from '../../shared/utils/pricing';
import type { PageUsageSummary } from '../../shared/types/usage';

export interface FloatingDockProps {
  mode: PageTranslationMode;
  preferredMode: PreferredPageTranslationMode;
  translationStyle?: TranslationStyle;
  highlightKeyPoints?: boolean;
  persistScopedPreferences?: boolean;
  effectivePreferenceScope?: PreferenceScope;
  topRatio: number;
  hasCachedTranslations: boolean;
  isCacheOnlyRestored: boolean;
  uncachedRestoredCount: number;
  unappliedRevisionCount?: number;
  pageUsage: PageUsageSummary;
  usagePersistWarning: boolean;
  activeModelLabel: string;
  requireTrustedEvents?: boolean;
  onCycleMode?: () => void;
  onQuickToggle?: () => void;
  onSelectMode: (mode: PageTranslationMode) => void;
  onSelectTranslationStyle?: (style: TranslationStyle) => void;
  onToggleHighlightKeyPoints?: (enabled: boolean) => void;
  onSelectPreferenceScope?: (scope: PreferenceScope) => void;
  onContinueLive: () => void;
  onRetranslate: () => void;
  onOpenArticleSummary?: () => void;
  onOpenFreeAsk?: () => void;
  onOpenStudyTab?: (hash: StudyTabHash) => void;
  onOpenUnappliedRevisions?: () => void;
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
    case 'annotated':
      return '注';
    case 'off':
    default:
      return '译';
  }
}

function getCycleToggleTitle(mode: PageTranslationMode): string {
  switch (mode) {
    case 'bilingual':
      return '当前：双语 · 点击切换为纯中文（可上下拖动）';
    case 'chinese':
      return '当前：纯中文 · 点击恢复原文（可上下拖动）';
    case 'annotated':
      return '当前：注释 · 点击恢复原文（可上下拖动）';
    case 'off':
    default:
      return '当前：原文 · 点击切换为双语（可上下拖动）';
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
  preferredMode: _preferredMode,
  translationStyle = 'standard',
  highlightKeyPoints = true,
  persistScopedPreferences = true,
  effectivePreferenceScope = 'global',
  topRatio,
  hasCachedTranslations,
  isCacheOnlyRestored,
  uncachedRestoredCount,
  unappliedRevisionCount = 0,
  pageUsage,
  usagePersistWarning,
  activeModelLabel,
  requireTrustedEvents = true,
  onCycleMode,
  onQuickToggle,
  onSelectMode,
  onSelectTranslationStyle,
  onToggleHighlightKeyPoints,
  onSelectPreferenceScope,
  onContinueLive,
  onRetranslate,
  onOpenArticleSummary,
  onOpenFreeAsk,
  onOpenStudyTab,
  onOpenUnappliedRevisions,
  onHideOnSite,
  onDragCommit,
  onExpandChange,
}: FloatingDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const requireTrustedEventsRef = useRef(requireTrustedEvents);
  requireTrustedEventsRef.current = requireTrustedEvents;
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    };
  }, []);

  // Close expanded popover on trusted Escape or trusted outside click (works across Closed Shadow DOM)
  useEffect(() => {
    if (!expanded) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (!isAllowedEvent(e, requireTrustedEvents)) return;
      setExpandedWithNotify(false);
    };

    const rootNode = dockRef.current?.getRootNode();
    const shadowHost =
      typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode.host : null;

    const handleOutsideEvent = (e: MouseEvent, isRootListener: boolean) => {
      if (!isAllowedEvent(e, requireTrustedEvents)) return;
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
  }, [expanded, requireTrustedEvents, setExpandedWithNotify]);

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
      // Enforce trust before updating live drag position so untrusted moves cannot poison ratio (F-014)
      if (!isAllowedEvent(moveEvent, requireTrustedEventsRef.current)) return;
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
      if (!isAllowedEvent(endEvent, requireTrustedEventsRef.current)) {
        return;
      }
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

      if (endEvent.type !== 'pointercancel') {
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
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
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
    if (dragStateRef.current) return;
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    if (!Number.isFinite(e.clientY)) return;
    beginDrag('mouse', e.clientY);
  };

  const handleToggleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    e.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      if (suppressTimerRef.current) {
        clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
      return;
    }
    if (onCycleMode) {
      onCycleMode();
    } else {
      onQuickToggle?.();
    }
  };

  const handleExpandClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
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

  const handleSelectStyle = (
    e: React.MouseEvent<HTMLButtonElement>,
    style: TranslationStyle,
  ) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onSelectTranslationStyle?.(style);
  };

  const handleToggleHighlights = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onToggleHighlightKeyPoints?.(!highlightKeyPoints);
  };

  const handleSelectPreferenceScope = (
    e: React.MouseEvent<HTMLButtonElement>,
    scope: PreferenceScope,
  ) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onSelectPreferenceScope?.(scope);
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

  const handleOpenSummaryClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    setExpandedWithNotify(false);
    onOpenArticleSummary?.();
  };

  const handleOpenFreeAskClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    setExpandedWithNotify(false);
    onOpenFreeAsk?.();
  };

  const handleOpenStudyTabClick = (
    e: React.MouseEvent<HTMLButtonElement>,
    hash: StudyTabHash,
  ) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    setExpandedWithNotify(false);
    onOpenStudyTab?.(hash);
  };

  const handleOpenUnappliedClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    setExpandedWithNotify(false);
    onOpenUnappliedRevisions?.();
  };

  const handleHideClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!isAllowedEvent(e, requireTrustedEvents)) return;
    onHideOnSite();
  };

  const sourceLabel = getUsageSourceLabel(pageUsage.usageSource);
  const costLabel = formatPricingCostLabel(pageUsage.estimatedCostUsd, pageUsage.pricingStatus);
  const flipUp = effectiveTopRatio > 0.65;
  const toggleTitle = getCycleToggleTitle(mode);
  const activeStyleOption =
    TRANSLATION_STYLE_OPTIONS.find((item) => item.value === translationStyle) ??
    TRANSLATION_STYLE_OPTIONS[0];

  return (
    <div
      ref={dockRef}
      className={`lr-dock ${isDragging ? 'lr-dock--dragging' : ''}`}
      style={{ top: `${Math.round(effectiveTopRatio * 100)}%` }}
      data-mode={mode}
      data-style={translationStyle}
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
          {mode !== 'off' && activeStyleOption.dockTag !== null && (
            <span className="lr-dock-style-tag" title={`当前为${activeStyleOption.label}`}>
              {activeStyleOption.dockTag}
            </span>
          )}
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

          <div className="lr-dock-layer">
            <div className="lr-dock-layer-title">阅读层</div>
            <div className="lr-dock-segmented" role="group" aria-label="页面翻译模式切换">
              {(
                [
                  { value: 'off', label: '原文' },
                  { value: 'bilingual', label: '双语' },
                  { value: 'chinese', label: '纯中文' },
                  { value: 'annotated', label: '注释' },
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

            <div className="lr-dock-pref-row lr-dock-pref-row--wrap">
              <span className="lr-dock-pref-label">译文风格</span>
              <div className="lr-dock-mini-seg" role="group" aria-label="译文风格切换">
                {TRANSLATION_STYLE_OPTIONS.map((item) => {
                  const active = translationStyle === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      className={`lr-dock-mini-btn ${active ? 'lr-dock-mini-btn--active' : ''}`}
                      title={item.description}
                      aria-pressed={active}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => handleSelectStyle(e, item.value)}
                    >
                      {item.shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="lr-dock-pref-row">
              <span className="lr-dock-pref-label">重点标记</span>
              <button
                type="button"
                className={`lr-dock-hl-btn ${highlightKeyPoints ? 'lr-dock-hl-btn--on' : ''}`}
                aria-pressed={highlightKeyPoints}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleToggleHighlights}
              >
                {highlightKeyPoints ? '已开启' : '已关闭'}
              </button>
            </div>

            {persistScopedPreferences !== false && onSelectPreferenceScope && (
              <div className="lr-dock-pref-row">
                <span className="lr-dock-pref-label">偏好范围</span>
                <div className="lr-dock-mini-seg" role="group" aria-label="偏好作用域切换">
                  {(
                    [
                      { value: 'global', label: '全局', title: '恢复并跟随全局默认翻译偏好' },
                      { value: 'site', label: '本站', title: '将当前风格与模式固定到本站点' },
                      { value: 'article', label: '本页', title: '将当前风格与模式固定到当前页面' },
                    ] as const
                  ).map((item) => {
                    const active = effectivePreferenceScope === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        className={`lr-dock-mini-btn ${active ? 'lr-dock-mini-btn--active' : ''}`}
                        title={item.title}
                        aria-pressed={active}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => handleSelectPreferenceScope(e, item.value)}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {isCacheOnlyRestored && uncachedRestoredCount > 0 && (
              <button
                type="button"
                className="lr-dock-continue-btn"
                onClick={handleContinueClick}
              >
                继续翻译剩余 {uncachedRestoredCount} 段
              </button>
            )}

            {unappliedRevisionCount > 0 && onOpenUnappliedRevisions && (
              <button
                type="button"
                className="lr-dock-rebind-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleOpenUnappliedClick}
              >
                未重挂修订 ({unappliedRevisionCount})
              </button>
            )}
          </div>

          {(onOpenArticleSummary || onOpenFreeAsk) && (
            <div className="lr-dock-layer">
              <div className="lr-dock-layer-title">理解层</div>
              <div className="lr-dock-actions">
                {onOpenArticleSummary && (
                  <button
                    type="button"
                    className="lr-btn lr-dock-action-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleOpenSummaryClick}
                  >
                    快速摘要
                  </button>
                )}
                {onOpenFreeAsk && (
                  <button
                    type="button"
                    className="lr-btn lr-dock-action-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleOpenFreeAskClick}
                  >
                    划词提问
                  </button>
                )}
              </div>
            </div>
          )}

          {onOpenStudyTab && (
            <div className="lr-dock-layer">
              <div className="lr-dock-layer-title">学习层</div>
              <div className="lr-dock-actions">
                <button
                  type="button"
                  className="lr-btn lr-dock-action-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => handleOpenStudyTabClick(e, 'puzzle')}
                >
                  静默学习
                </button>
                <button
                  type="button"
                  className="lr-btn lr-dock-action-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => handleOpenStudyTabClick(e, 'glossary')}
                >
                  术语库
                </button>
              </div>
            </div>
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
