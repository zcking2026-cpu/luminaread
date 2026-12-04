import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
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

  it('renders collapsed badges for off/bilingual/chinese/annotated, cache dot, and compact token count', () => {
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

    rerender(<FloatingDock {...props} mode="annotated" />);
    expect(screen.getByText('注')).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: '注释' })).toHaveAttribute('aria-pressed', 'false');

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
    const onExpandChange = vi.fn();
    const onSelectTranslationStyle = vi.fn();
    const onToggleHighlightKeyPoints = vi.fn();

    const dockProps = {
      mode: 'off' as const,
      preferredMode: 'bilingual' as const,
      topRatio: 0.72,
      hasCachedTranslations: false,
      isCacheOnlyRestored: true,
      uncachedRestoredCount: 2,
      pageUsage: createEmptyPageUsageSummary('https://example.com/article'),
      usagePersistWarning: false,
      activeModelLabel: 'gpt-5',
      onQuickToggle,
      onSelectMode,
      onSelectTranslationStyle,
      onToggleHighlightKeyPoints,
      onContinueLive,
      onRetranslate,
      onHideOnSite,
      onDragCommit,
      onExpandChange,
    };

    const { rerender } = render(<FloatingDock {...dockProps} />);

    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
    // Synthetic untrusted fireEvent.click -> rejected
    fireEvent.click(toggleBtn);
    expect(onQuickToggle).not.toHaveBeenCalled();

    // Synthetic untrusted expand -> rejected (F-014)
    const expandBtn = screen.getByRole('button', { name: /展开/ });
    fireEvent.click(expandBtn);
    expect(onExpandChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Synthetic untrusted drag -> rejected
    fireEvent.pointerDown(toggleBtn, { clientY: 500 });
    fireEvent.pointerMove(window, { clientY: 300 });
    fireEvent.pointerUp(window, { clientY: 300 });
    expect(onDragCommit).not.toHaveBeenCalled();

    // Mixed-trust drag: capture real window listeners installed by beginDrag and verify untrusted moves/ups are ignored while trusted moves/ups commit cleanly
    const windowListeners = new Map<string, Set<EventListener>>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, opts) => {
      if (typeof listener === 'function') {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(listener);
      }
      origAdd(type, listener, opts);
    });
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, opts) => {
      if (typeof listener === 'function') {
        windowListeners.get(type)?.delete(listener);
      }
      origRemove(type, listener, opts);
    });

    try {
      // Begin drag session, then enforce requireTrustedEvents=true for all subsequent move/up events
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={false} />);
      fireEvent.pointerDown(toggleBtn, { button: 0, clientY: 700, pointerId: 1 });
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={true} />);

      // Injected untrusted pointermove & pointerup MUST NOT move dock or commit ratio (F-014)
      fireEvent.pointerMove(window, { clientY: 200 });
      expect((document.querySelector('.lr-dock') as HTMLElement).style.top).toBe('72%');
      fireEvent.pointerUp(window, { clientY: 200 });
      expect(onDragCommit).not.toHaveBeenCalled();

      // Trusted pointermove to 500px (-200px on 1000px viewport -> 0.52), then trusted pointerup commits 0.52 (never 0.22!)
      act(() => {
        for (const fn of [...(windowListeners.get('pointermove') ?? [])]) {
          fn({ type: 'pointermove', clientY: 500, isTrusted: true } as unknown as Event);
        }
        for (const fn of [...(windowListeners.get('pointerup') ?? [])]) {
          fn({ type: 'pointerup', clientY: 500, isTrusted: true } as unknown as Event);
        }
      });
      expect(onDragCommit).toHaveBeenCalledTimes(1);
      expect(onDragCommit.mock.calls[0][0]).toBeCloseTo(0.52, 2);

      // Open panel cleanly, then re-enable requireTrustedEvents=true and verify untrusted Escape, outside click, and inner action clicks are ALL rejected (F-014)
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={false} />);
      fireEvent.click(expandBtn);
      expect(onExpandChange).toHaveBeenCalledWith(true);
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      rerender(<FloatingDock {...dockProps} requireTrustedEvents={true} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.mouseDown(document.body);
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '纯中文' }));
      fireEvent.click(screen.getByRole('button', { name: '精简' }));
      fireEvent.click(screen.getByRole('button', { name: '已开启' }));
      fireEvent.click(screen.getByRole('button', { name: '继续翻译剩余 2 段' }));
      fireEvent.click(screen.getByRole('button', { name: '清本页缓存并重译' }));
      fireEvent.click(screen.getByRole('button', { name: '本站隐藏' }));

      expect(onSelectMode).not.toHaveBeenCalled();
      expect(onSelectTranslationStyle).not.toHaveBeenCalled();
      expect(onToggleHighlightKeyPoints).not.toHaveBeenCalled();
      expect(onContinueLive).not.toHaveBeenCalled();
      expect(onRetranslate).not.toHaveBeenCalled();
      expect(onHideOnSite).not.toHaveBeenCalled();

      // Trusted Escape closes the panel cleanly
      act(() => {
        for (const fn of [...(windowListeners.get('keydown') ?? [])]) {
          fn({ type: 'keydown', key: 'Escape', isTrusted: true } as unknown as Event);
        }
      });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }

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

  it('shows 3-state cycle tooltips, concise 简 badge, and invokes onCycleMode, onSelectTranslationStyle, and onToggleHighlightKeyPoints', () => {
    const onCycleMode = vi.fn();
    const onSelectTranslationStyle = vi.fn();
    const onToggleHighlightKeyPoints = vi.fn();

    const { rerender } = renderDock({
      mode: 'off',
      translationStyle: 'concise',
      highlightKeyPoints: true,
      requireTrustedEvents: false,
      onCycleMode,
      onSelectTranslationStyle,
      onToggleHighlightKeyPoints,
    });

    const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
    expect(toggleBtn.title).toContain('当前：原文 · 点击切换为双语');
    expect(document.querySelector('.lr-dock-style-tag')).toBeNull();
    fireEvent.click(toggleBtn);
    expect(onCycleMode).toHaveBeenCalledTimes(1);

    rerender(
      <FloatingDock
        mode="bilingual"
        preferredMode="bilingual"
        translationStyle="concise"
        highlightKeyPoints={true}
        topRatio={0.72}
        hasCachedTranslations={false}
        isCacheOnlyRestored={false}
        uncachedRestoredCount={0}
        pageUsage={createEmptyPageUsageSummary()}
        usagePersistWarning={false}
        activeModelLabel="codex/gpt-6.2-sol"
        requireTrustedEvents={false}
        onCycleMode={onCycleMode}
        onSelectMode={vi.fn()}
        onSelectTranslationStyle={onSelectTranslationStyle}
        onToggleHighlightKeyPoints={onToggleHighlightKeyPoints}
        onContinueLive={vi.fn()}
        onRetranslate={vi.fn()}
        onHideOnSite={vi.fn()}
        onDragCommit={vi.fn()}
      />,
    );
    expect((document.querySelector('.lr-dock-toggle') as HTMLButtonElement).title).toContain(
      '当前：双语 · 点击切换为纯中文',
    );
    expect(document.querySelector('.lr-dock-style-tag')?.textContent).toBe('简');

    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    fireEvent.click(screen.getByRole('button', { name: '标准' }));
    expect(onSelectTranslationStyle).toHaveBeenCalledWith('standard');

    fireEvent.click(screen.getByRole('button', { name: '已开启' }));
    expect(onToggleHighlightKeyPoints).toHaveBeenCalledWith(false);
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

  it('enforces trusted-event boundary for pointercancel, post-drag click suppression, and untrusted pointerdown before mouse fallback (F-003)', () => {
    const onQuickToggle = vi.fn();
    const onDragCommit = vi.fn();
    const dockProps: FloatingDockProps = {
      mode: 'off',
      preferredMode: 'bilingual',
      topRatio: 0.72,
      hasCachedTranslations: false,
      isCacheOnlyRestored: false,
      uncachedRestoredCount: 0,
      pageUsage: createEmptyPageUsageSummary('https://example.com/article'),
      usagePersistWarning: false,
      activeModelLabel: 'gpt-5',
      requireTrustedEvents: true,
      onQuickToggle,
      onSelectMode: vi.fn(),
      onContinueLive: vi.fn(),
      onRetranslate: vi.fn(),
      onHideOnSite: vi.fn(),
      onDragCommit,
      onExpandChange: vi.fn(),
    };

    const windowListeners = new Map<string, Set<EventListener>>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, opts) => {
      if (typeof listener === 'function') {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(listener);
      }
      origAdd(type, listener, opts);
    });
    const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, opts) => {
      if (typeof listener === 'function') {
        windowListeners.get(type)?.delete(listener);
      }
      origRemove(type, listener, opts);
    });

    try {
      const { rerender } = render(<FloatingDock {...dockProps} requireTrustedEvents={false} />);
      const toggleBtn = document.querySelector('.lr-dock-toggle') as HTMLButtonElement;
      const dockEl = document.querySelector('.lr-dock') as HTMLElement;

      // 1. Untrusted pointercancel during an active trusted drag MUST be ignored completely
      fireEvent.pointerDown(toggleBtn, { button: 0, clientY: 700, pointerId: 1 });
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={true} />);

      act(() => {
        for (const fn of [...(windowListeners.get('pointermove') ?? [])]) {
          fn({ type: 'pointermove', clientY: 600, isTrusted: true } as unknown as Event);
        }
      });
      expect(dockEl.style.top).toBe('62%');
      expect(dockEl.classList.contains('lr-dock--dragging')).toBe(true);

      act(() => {
        window.dispatchEvent(new Event('pointercancel'));
        window.dispatchEvent(new MockPointerEvent('pointercancel'));
      });
      expect(dockEl.style.top).toBe('62%');
      expect(dockEl.classList.contains('lr-dock--dragging')).toBe(true);
      expect(windowListeners.get('pointermove')?.size ?? 0).toBeGreaterThan(0);
      expect(windowListeners.get('pointerup')?.size ?? 0).toBeGreaterThan(0);
      expect(windowListeners.get('pointercancel')?.size ?? 0).toBeGreaterThan(0);

      // Subsequent trusted pointermove + pointerup still commits 0.52 and removes drag listeners
      act(() => {
        for (const fn of [...(windowListeners.get('pointermove') ?? [])]) {
          fn({ type: 'pointermove', clientY: 500, isTrusted: true } as unknown as Event);
        }
        for (const fn of [...(windowListeners.get('pointerup') ?? [])]) {
          fn({ type: 'pointerup', clientY: 500, isTrusted: true } as unknown as Event);
        }
      });
      expect(onDragCommit).toHaveBeenCalledTimes(1);
      expect(onDragCommit.mock.calls[0][0]).toBeCloseTo(0.52, 2);
      expect(windowListeners.get('pointermove')?.size ?? 0).toBe(0);
      expect(windowListeners.get('pointerup')?.size ?? 0).toBe(0);
      expect(windowListeners.get('pointercancel')?.size ?? 0).toBe(0);

      // 2. Untrusted click right after drag MUST NOT consume suppressNextClickRef
      fireEvent.click(toggleBtn); // untrusted under requireTrustedEvents=true -> rejected, suppression stays armed
      expect(onQuickToggle).toHaveBeenCalledTimes(0);

      rerender(<FloatingDock {...dockProps} requireTrustedEvents={false} />);
      fireEvent.click(toggleBtn); // genuine post-drag click -> suppressed by intact suppressNextClickRef
      expect(onQuickToggle).toHaveBeenCalledTimes(0);

      fireEvent.click(toggleBtn); // subsequent click -> suppression cleared, fires cleanly once
      expect(onQuickToggle).toHaveBeenCalledTimes(1);

      // 3. Trusted pointercancel cleans up drag (resets style.top to 72%, removes listeners) without committing
      fireEvent.pointerDown(toggleBtn, { button: 0, clientY: 700, pointerId: 2 });
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={true} />);
      act(() => {
        for (const fn of [...(windowListeners.get('pointermove') ?? [])]) {
          fn({ type: 'pointermove', clientY: 500, isTrusted: true } as unknown as Event);
        }
      });
      expect(dockEl.style.top).toBe('52%');
      expect(dockEl.classList.contains('lr-dock--dragging')).toBe(true);

      act(() => {
        for (const fn of [...(windowListeners.get('pointercancel') ?? [])]) {
          fn({ type: 'pointercancel', isTrusted: true } as unknown as Event);
        }
      });
      expect(dockEl.style.top).toBe('72%');
      expect(dockEl.classList.contains('lr-dock--dragging')).toBe(false);
      expect(windowListeners.get('pointermove')?.size ?? 0).toBe(0);
      expect(windowListeners.get('pointerup')?.size ?? 0).toBe(0);
      expect(windowListeners.get('pointercancel')?.size ?? 0).toBe(0);
      expect(onDragCommit).toHaveBeenCalledTimes(1);

      // 4. Untrusted pointerdown MUST NOT mutate state or block an immediate trusted mousedown fallback
      fireEvent.pointerDown(toggleBtn, { button: 0, clientY: 700, pointerId: 3 });
      expect(windowListeners.get('pointermove')?.size ?? 0).toBe(0);

      // Untrusted mousedown under requireTrustedEvents=true is still independently rejected
      fireEvent.mouseDown(toggleBtn, { button: 0, clientY: 700 });
      expect(windowListeners.get('mousemove')?.size ?? 0).toBe(0);

      // Immediately following trusted mousedown fallback (synchronously, zero timer flush) starts mouse drag cleanly
      rerender(<FloatingDock {...dockProps} requireTrustedEvents={false} />);
      fireEvent.mouseDown(toggleBtn, { button: 0, clientY: 700 });
      expect(windowListeners.get('mousemove')?.size ?? 0).toBeGreaterThan(0);
      expect(windowListeners.get('mouseup')?.size ?? 0).toBeGreaterThan(0);

      rerender(<FloatingDock {...dockProps} requireTrustedEvents={true} />);
      act(() => {
        for (const fn of [...(windowListeners.get('mousemove') ?? [])]) {
          fn({ type: 'mousemove', clientY: 500, isTrusted: true } as unknown as Event);
        }
        for (const fn of [...(windowListeners.get('mouseup') ?? [])]) {
          fn({ type: 'mouseup', clientY: 500, isTrusted: true } as unknown as Event);
        }
      });
      expect(onDragCommit).toHaveBeenCalledTimes(2);
      expect(onDragCommit.mock.calls[1][0]).toBeCloseTo(0.52, 2);
      expect(windowListeners.get('mousemove')?.size ?? 0).toBe(0);
      expect(windowListeners.get('mouseup')?.size ?? 0).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('renders all 6 Phase 4 translation styles (including 学习) and annotated mode, shows 忠/俗/专/学 dock tags when active, and keeps quick_summary out of style switcher', () => {
    const onSelectTranslationStyle = vi.fn();
    const onSelectMode = vi.fn();
    const { rerender, props } = renderDock({
      mode: 'off',
      translationStyle: 'faithful',
      requireTrustedEvents: false,
      onSelectMode,
      onSelectTranslationStyle,
    });

    // Collapsed mode='off' hides style tag
    expect(document.querySelector('.lr-dock-style-tag')).toBeNull();

    // Active mode shows 忠 for faithful, 俗 for plain, 专 for professional, 学 for learning, and hides tag for standard
    rerender(<FloatingDock {...props} mode="bilingual" translationStyle="faithful" />);
    expect(document.querySelector('.lr-dock-style-tag')?.textContent).toBe('忠');

    rerender(<FloatingDock {...props} mode="chinese" translationStyle="plain" />);
    expect(document.querySelector('.lr-dock-style-tag')?.textContent).toBe('俗');

    rerender(<FloatingDock {...props} mode="bilingual" translationStyle="professional" />);
    expect(document.querySelector('.lr-dock-style-tag')?.textContent).toBe('专');

    rerender(<FloatingDock {...props} mode="annotated" translationStyle="learning" />);
    expect(screen.getByText('注')).toBeInTheDocument();
    expect(document.querySelector('.lr-dock-style-tag')?.textContent).toBe('学');

    rerender(<FloatingDock {...props} mode="bilingual" translationStyle="standard" />);
    expect(document.querySelector('.lr-dock-style-tag')).toBeNull();

    // Expand panel and verify all 6 unlocked styles and 4 display modes (with quick_summary kept separate)
    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    const modeGroup = screen.getByRole('group', { name: '页面翻译模式切换' });
    expect(Array.from(modeGroup.querySelectorAll('button')).map((btn) => btn.textContent)).toEqual([
      '原文',
      '双语',
      '纯中文',
      '注释',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '注释' }));
    expect(onSelectMode).toHaveBeenCalledWith('annotated');

    const styleGroup = screen.getByRole('group', { name: '译文风格切换' });
    const styleButtons = Array.from(styleGroup.querySelectorAll('button'));
    expect(styleButtons.map((btn) => btn.textContent)).toEqual([
      '标准',
      '精简',
      '忠实',
      '通俗',
      '专业',
      '学习',
    ]);
    expect(screen.getByRole('button', { name: '标准' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '忠实' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '通俗' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '专业' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '学习' })).toHaveAttribute('aria-pressed', 'false');

    // Dedicated SUMMARIZE_ARTICLE flow (quick_summary) must NOT be exposed in translation style switcher
    expect(styleGroup.textContent).not.toMatch(/速读|quick_summary/i);

    fireEvent.click(screen.getByRole('button', { name: '忠实' }));
    expect(onSelectTranslationStyle).toHaveBeenNthCalledWith(1, 'faithful');

    fireEvent.click(screen.getByRole('button', { name: '通俗' }));
    expect(onSelectTranslationStyle).toHaveBeenNthCalledWith(2, 'plain');

    fireEvent.click(screen.getByRole('button', { name: '专业' }));
    expect(onSelectTranslationStyle).toHaveBeenNthCalledWith(3, 'professional');

    fireEvent.click(screen.getByRole('button', { name: '学习' }));
    expect(onSelectTranslationStyle).toHaveBeenNthCalledWith(4, 'learning');

    rerender(<FloatingDock {...props} mode="annotated" translationStyle="learning" />);
    expect(screen.getByRole('button', { name: '学习' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '注释' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '标准' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('renders 快速摘要 button when onOpenArticleSummary is provided, enforces trusted events, and closes dock popover on click', () => {
    const onOpenArticleSummary = vi.fn();
    const { rerender, props } = renderDock({
      requireTrustedEvents: true,
      onOpenArticleSummary,
    });

    // Without onOpenArticleSummary, button is omitted
    const { unmount } = renderDock({ requireTrustedEvents: false });
    fireEvent.click(screen.getAllByRole('button', { name: /展开/ })[1]);
    expect(screen.queryByRole('button', { name: '快速摘要' })).not.toBeInTheDocument();
    unmount();

    // Open popover in permissible test mode, then re-enable requireTrustedEvents=true -> untrusted click rejected
    rerender(<FloatingDock {...props} requireTrustedEvents={false} />);
    fireEvent.click(screen.getByRole('button', { name: /展开/ }));
    expect(screen.getByRole('button', { name: '快速摘要' })).toBeInTheDocument();

    rerender(<FloatingDock {...props} requireTrustedEvents={true} />);
    fireEvent.click(screen.getByRole('button', { name: '快速摘要' }));
    expect(onOpenArticleSummary).not.toHaveBeenCalled();

    // Trusted / permitted click invokes onOpenArticleSummary and closes popover
    rerender(<FloatingDock {...props} requireTrustedEvents={false} />);
    fireEvent.click(screen.getByRole('button', { name: '快速摘要' }));
    expect(onOpenArticleSummary).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
