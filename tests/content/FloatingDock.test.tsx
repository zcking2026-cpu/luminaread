import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FloatingDock, isAllowedEvent, type FloatingDockProps } from '../../src/content/components/FloatingDock';
import { createEmptyPageUsageSummary, type PageUsageSummary } from '../../src/storage/usage-repo';

class MockPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, params: PointerEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 1;
  }
}

function makeUsage(overrides: Partial<PageUsageSummary> = {}): PageUsageSummary {
  return {
    ...createEmptyPageUsageSummary('https://example.com/article'),
    promptTokens: 800,
    completionTokens: 450,
    totalTokens: 1250,
    estimatedCostUsd: 0.0024,
    pricingStatus: 'priced',
    requestCount: 2,
    cacheHitCount: 5,
    savedEstimatedTokens: 420,
    usageSource: 'api',
    lastModel: 'gpt-4o-mini',
    ...overrides,
  };
}

function renderDock(overrides: Partial<FloatingDockProps> = {}) {
  const props: FloatingDockProps = {
    mode: 'off',
    preferredMode: 'bilingual',
    topRatio: 0.72,
    hasCachedTranslations: false,
    isCacheOnlyRestored: false,
    uncachedRestoredCount: 0,
    pageUsage: createEmptyPageUsageSummary('https://example.com/article'),
    usagePersistWarning: false,
    activeModelLabel: 'codex/gpt-6.2-sol',
    requireTrustedEvents: false,
    onQuickToggle: vi.fn(),
    onSelectMode: vi.fn(),
    onContinueLive: vi.fn(),
    onRetranslate: vi.fn(),
    onHideOnSite: vi.fn(),
    onDragCommit: vi.fn(),
    onExpandChange: vi.fn(),
    ...overrides,
  };
  return {
    ...render(<FloatingDock {...props} />),
    props,
  };
}

describe('FloatingDock', () => {
  const originalPointerEvent = globalThis.PointerEvent;

  beforeEach(() => {
    vi.stubGlobal('PointerEvent', MockPointerEvent);
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
  });

  afterEach(() => {
    if (originalPointerEvent) {
      vi.stubGlobal('PointerEvent', originalPointerEvent);
    } else {
      delete (globalThis as { PointerEvent?: unknown }).PointerEvent;
    }
  });

  it('renders collapsed badges for off/bilingual/chinese, cache dot, and compact token count', () => {
    const { rerender, props } = renderDock({
      mode: 'off',
      hasCachedTranslations: true,
      pageUsage: makeUsage({ totalTokens: 1250 }),
    });

    expect(screen.getByText('译')).toBeInTheDocument();
    expect(screen.getByText('1.3k')).toBeInTheDocument();
    expect(document.querySelector('.lr-dock-cache-dot')).not.toBeNull();
    expect(screen.getByRole('button', { name: /展开/ })).toHaveAttribute('aria-expanded', 'false');

    rerender(<FloatingDock {...props} mode="bilingual" hasCachedTranslations={false} />);
    expect(screen.getByText('双')).toBeInTheDocument();
    expect(document.querySelector('.lr-dock-cache-dot')).toBeNull();

    rerender(<FloatingDock {...props} mode="chinese" />);
    expect(screen.getByText('中')).toBeInTheDocument();
  });

  it('expands popover panel, invokes onExpandChange(true), flips upward when topRatio > 0.65, and displays pricing/usage notices', () => {
    const onExpandChange = vi.fn();
    const { rerender, props } = renderDock({
      mode: 'bilingual',
      topRatio: 0.75,
      isCacheOnlyRestored: true,
      uncachedRestoredCount: 4,
      usagePersistWarning: true,
      activeModelLabel: 'gpt-4o-mini',
      pageUsage: makeUsage({
        pricingStatus: 'priced',
        estimatedCostUsd: 0.0024,
        usageSource: 'api',
        unknownOutcomeCount: 2,
      }),
      onExpandChange,
    });

    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    expect(onExpandChange).toHaveBeenCalledWith(true);

    const panel = document.querySelector('.lr-dock-panel') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.classList.contains('lr-dock-panel--up')).toBe(true);

    expect(screen.getByRole('group', { name: '页面翻译模式切换' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '原文' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '双语' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '纯中文' })).toHaveAttribute('aria-pressed', 'false');

    expect(screen.getByRole('button', { name: '继续翻译剩余 4 段' })).toBeInTheDocument();
    expect(screen.getByText(/1\.3k tok/)).toBeInTheDocument();
    expect(screen.getByText('$0.0024')).toBeInTheDocument();
    expect(screen.getByText('实测')).toBeInTheDocument();
    expect(screen.getByText(/输入 800 · 输出 450/)).toBeInTheDocument();
    expect(screen.getByText(/持久化缓存命中 5 段 · 省 ~420 tok/)).toBeInTheDocument();
    expect(screen.getByText(/模型：gpt-4o-mini/)).toBeInTheDocument();
    expect(screen.getByText(/含 2 次中断估算/)).toBeInTheDocument();
    expect(screen.getByText(/用量写入失败，当前统计可能滞后/)).toBeInTheDocument();

    // Check local-free and unpriced labels as well as downward orientation when topRatio <= 0.65
    rerender(
      <FloatingDock
        {...props}
        topRatio={0.3}
        pageUsage={makeUsage({
          pricingStatus: 'local-free',
          estimatedCostUsd: 0,
          usageSource: 'estimated',
          unknownOutcomeCount: 0,
        })}
      />,
    );
    expect(panel.classList.contains('lr-dock-panel--up')).toBe(false);
    expect(screen.getByText('本地 $0')).toBeInTheDocument();
    expect(screen.getByText('估算')).toBeInTheDocument();

    rerender(
      <FloatingDock
        {...props}
        topRatio={0.3}
        pageUsage={makeUsage({
          pricingStatus: 'unpriced',
          estimatedCostUsd: 0,
          usageSource: 'mixed',
        })}
      />,
    );
    expect(screen.getByText('未配置单价')).toBeInTheDocument();
    expect(screen.getByText('混合')).toBeInTheDocument();
  });

  it('invokes mode, continue, retranslate, hide actions and closes on Escape or outside click', () => {
    const onSelectMode = vi.fn();
    const onContinueLive = vi.fn();
    const onRetranslate = vi.fn();
    const onHideOnSite = vi.fn();
    const onExpandChange = vi.fn();

    renderDock({
      mode: 'chinese',
      isCacheOnlyRestored: true,
      uncachedRestoredCount: 3,
      onSelectMode,
      onContinueLive,
      onRetranslate,
      onHideOnSite,
      onExpandChange,
    });

    fireEvent.click(screen.getByRole('button', { name: /展开/ }));

    fireEvent.click(screen.getByRole('button', { name: '双语' }));
    expect(onSelectMode).toHaveBeenCalledWith('bilingual');
    // Panel stays open when switching modes
    expect(screen.getByRole('group', { name: '页面翻译模式切换' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '继续翻译剩余 3 段' }));
    expect(onContinueLive).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
    expect(onRetranslate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '本站隐藏' }));
    expect(onHideOnSite).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();
    expect(onExpandChange).toHaveBeenLastCalledWith(false);

    // Re-open and close on outside click
    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    expect(screen.getByRole('group', { name: '页面翻译模式切换' })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('group', { name: '页面翻译模式切换' })).not.toBeInTheDocument();
  });

  it('rejects untrusted (isTrusted: false) events by default when requireTrustedEvents is true and accepts trusted events', () => {
    const onQuickToggle = vi.fn();
    const onSelectMode = vi.fn();
    const onContinueLive = vi.fn();
    const onRetranslate = vi.fn();
    const onHideOnSite = vi.fn();
    const onDragCommit = vi.fn();

    renderDock({
      requireTrustedEvents: undefined, // default true
      isCacheOnlyRestored: true,
      uncachedRestoredCount: 2,
      onQuickToggle,
      onSelectMode,
      onContinueLive,
      onRetranslate,
      onHideOnSite,
      onDragCommit,
    });

    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
    // Synthetic untrusted fireEvent.click -> rejected
    fireEvent.click(toggleBtn);
    expect(onQuickToggle).not.toHaveBeenCalled();

    // Synthetic untrusted drag -> rejected
    fireEvent.pointerDown(toggleBtn, { clientY: 500 });
    fireEvent.pointerMove(window, { clientY: 300 });
    fireEvent.pointerUp(window, { clientY: 300 });
    expect(onDragCommit).not.toHaveBeenCalled();

    // Open panel and verify untrusted clicks on action buttons are rejected
    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    fireEvent.click(screen.getByRole('button', { name: '纯中文' }));
    fireEvent.click(screen.getByRole('button', { name: '继续翻译剩余 2 段' }));
    fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
    fireEvent.click(screen.getByRole('button', { name: '本站隐藏' }));

    expect(onSelectMode).not.toHaveBeenCalled();
    expect(onContinueLive).not.toHaveBeenCalled();
    expect(onRetranslate).not.toHaveBeenCalled();
    expect(onHideOnSite).not.toHaveBeenCalled();

    // Trusted nativeEvent / event is allowed, untrusted is rejected when requireTrustedEvents=true
    expect(isAllowedEvent({ isTrusted: true }, true)).toBe(true);
    expect(isAllowedEvent({ nativeEvent: { isTrusted: true }, isTrusted: false }, true)).toBe(true);
    expect(isAllowedEvent({ isTrusted: false }, true)).toBe(false);
    expect(isAllowedEvent({ nativeEvent: { isTrusted: false }, isTrusted: true }, true)).toBe(false);
    expect(isAllowedEvent({ isTrusted: false }, false)).toBe(true);

    // When requireTrustedEvents is false (test mode), synthetic clicks fire callbacks cleanly
    const { unmount } = renderDock({
      requireTrustedEvents: false,
      onQuickToggle,
      onSelectMode,
    });
    const permissiveToggles = document.querySelectorAll('.lr-dock-toggle');
    fireEvent.click(permissiveToggles[permissiveToggles.length - 1]);
    expect(onQuickToggle).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('commits new topRatio on vertical drag (>6px) without toggling, and triggers onQuickToggle on short click (<=6px)', () => {
    const onQuickToggle = vi.fn();
    const onDragCommit = vi.fn();

    renderDock({
      topRatio: 0.7,
      requireTrustedEvents: false,
      onQuickToggle,
      onDragCommit,
    });

    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;

    // Short movement (3px <= 6px) -> treated as click, not drag
    fireEvent.pointerDown(toggleBtn, { clientY: 700 });
    fireEvent.pointerMove(window, { clientY: 703 });
    fireEvent.pointerUp(window, { clientY: 703 });
    fireEvent.click(toggleBtn);
    expect(onDragCommit).not.toHaveBeenCalled();
    expect(onQuickToggle).toHaveBeenCalledTimes(1);

    // Real vertical drag (-200px > 6px on 1000px viewport -> 0.7 - 0.2 = 0.5)
    fireEvent.pointerDown(toggleBtn, { clientY: 700 });
    fireEvent.pointerMove(window, { clientY: 500 });
    fireEvent.pointerUp(window, { clientY: 500 });
    fireEvent.click(toggleBtn);
    expect(onDragCommit).toHaveBeenCalledTimes(1);
    expect(onDragCommit.mock.calls[0][0]).toBeCloseTo(0.5, 2);
    expect(onQuickToggle).toHaveBeenCalledTimes(1);
  });
});
