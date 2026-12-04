import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContentApp } from '../../src/content/components/ContentApp';
import { DialogBubble } from '../../src/content/components/DialogBubble';
import { FloatingDock } from '../../src/content/components/FloatingDock';
import { ProactiveAssistHint } from '../../src/content/components/ProactiveAssistHint';
import { DEFAULT_CONTENT_PUBLIC_SETTINGS } from '../../src/content/index';
import { captureSelectionSnapshot, type SelectionSnapshot } from '../../src/content/selection';
import { WordScanner } from '../../src/content/word-scanner';
import { PopupApp } from '../../src/popup/PopupApp';
import type { UserGlossaryEntry } from '../../src/shared/types/context';
import type {
  ContentCommand,
  PermissionStateSnapshot,
  StreamDonePayload,
  StreamRequest,
} from '../../src/shared/types/messages';
import {
  DEFAULT_PUBLIC_SETTINGS,
  type AdminSettingsView,
  type ContentPublicSettings,
} from '../../src/shared/types/settings';
import { createEmptyPageUsageSummary } from '../../src/shared/types/usage';

function makeGlossaryEntry(
  id: string,
  sourceTerm: string,
  targetTranslation: string,
  overrides: Partial<UserGlossaryEntry> = {},
): UserGlossaryEntry {
  return {
    id,
    sourceTerm,
    normalizedSourceTerm: sourceTerm.trim().toLowerCase(),
    targetTranslation,
    alternatives: [],
    domain: 'systems_engineering',
    scope: 'global',
    scopeKey: '',
    source: 'user',
    confirmed: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makePermissionSnapshot(
  overrides: Partial<PermissionStateSnapshot> = {},
): PermissionStateSnapshot {
  return {
    hasActiveTabSitePermission: true,
    activeTabOrigin: 'https://example.com/*',
    allSitesGranted: false,
    allSitesEnabled: false,
    enabledSiteOrigins: ['https://example.com/*'],
    primaryProviderOrigin: 'http://127.0.0.1:3425/*',
    primaryProviderGranted: true,
    fastProviderOrigin: 'https://fast.example.ai/*',
    fastProviderGranted: true,
    hasStoredPageCache: false,
    ...overrides,
  };
}

describe('Phase 5 & 7 Wave 2 — Part D: Proactive Assist, Input/Trust Hardening, Concept Save, Scoped Prefs & Popup Polish', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('1. Opt-in zero-spend local ProactiveAssistHint', () => {
    it('renders nothing when opt-in is false, DND is enabled, or current domain is muted', () => {
      document.body.innerHTML = `
        <article>
          <p>Modern distributed systems rely on backpressure and idempotency to stay resilient.</p>
        </article>
      `;
      const entries = [
        makeGlossaryEntry('g1', 'backpressure', '背压'),
        makeGlossaryEntry('g2', 'idempotency', '幂等性'),
      ];

      const { rerender } = render(
        <ProactiveAssistHint
          settings={{
            proactiveAssistEnabled: false,
            globalDoNotDisturb: false,
            isCurrentDomainMuted: false,
          }}
          glossaryEntries={entries}
          navigationKey="https://example.com/a#0"
          onOpenGlossary={vi.fn()}
        />,
      );
      expect(screen.queryByRole('region', { name: '本地术语提示' })).not.toBeInTheDocument();

      rerender(
        <ProactiveAssistHint
          settings={{
            proactiveAssistEnabled: true,
            globalDoNotDisturb: true,
            isCurrentDomainMuted: false,
          }}
          glossaryEntries={entries}
          navigationKey="https://example.com/a#0"
          onOpenGlossary={vi.fn()}
        />,
      );
      expect(screen.queryByRole('region', { name: '本地术语提示' })).not.toBeInTheDocument();

      rerender(
        <ProactiveAssistHint
          settings={{
            proactiveAssistEnabled: true,
            globalDoNotDisturb: false,
            isCurrentDomainMuted: true,
          }}
          glossaryEntries={entries}
          navigationKey="https://example.com/a#0"
          onOpenGlossary={vi.fn()}
        />,
      );
      expect(screen.queryByRole('region', { name: '本地术语提示' })).not.toBeInTheDocument();
    });

    it('matches only confirmed local glossary terms (capped at 6) with 0 LLM calls, expands, opens glossary, and dismisses per navigation', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const connectMock = vi.fn();
      vi.stubGlobal('chrome', {
        runtime: { connect: connectMock, sendMessage: vi.fn() },
      });

      document.body.innerHTML = `
        <article>
          <p>
            This guide explains backpressure, idempotency, quorum, sharding, circuit breaker,
            consensus, and telemetry in production. Unconfirmed jargon should be ignored.
          </p>
        </article>
      `;

      const entries: UserGlossaryEntry[] = [
        makeGlossaryEntry('g1', 'backpressure', '背压'),
        makeGlossaryEntry('g2', 'idempotency', '幂等性'),
        makeGlossaryEntry('g3', 'quorum', '法定人数'),
        makeGlossaryEntry('g4', 'sharding', '分片'),
        makeGlossaryEntry('g5', 'circuit breaker', '熔断器'),
        makeGlossaryEntry('g6', 'consensus', '共识机制'),
        makeGlossaryEntry('g7', 'telemetry', '遥测数据'),
        makeGlossaryEntry('g8', 'jargon', '未确认术语', { confirmed: false }),
        makeGlossaryEntry('g9', 'absent term', '未出现术语'),
      ];

      const onOpenGlossary = vi.fn();
      const { rerender } = render(
        <ProactiveAssistHint
          settings={{
            proactiveAssistEnabled: true,
            globalDoNotDisturb: false,
            isCurrentDomainMuted: false,
          }}
          glossaryEntries={entries}
          navigationKey="https://example.com/post-1#0"
          onOpenGlossary={onOpenGlossary}
        />,
      );

      // Strictly 0 LLM / network / stream calls
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(connectMock).not.toHaveBeenCalled();

      const pill = screen.getByRole('button', {
        name: '本地术语提示 · 本页匹配 6 个已确认术语',
      });
      expect(pill).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(pill);
      expect(pill).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('backpressure')).toBeInTheDocument();
      expect(screen.getByText('背压')).toBeInTheDocument();
      expect(screen.getByText('circuit breaker')).toBeInTheDocument();
      expect(screen.getByText('熔断器')).toBeInTheDocument();
      // Capped at 6 and excludes unconfirmed/absent entries
      expect(screen.queryByText('telemetry')).not.toBeInTheDocument();
      expect(screen.queryByText('jargon')).not.toBeInTheDocument();
      expect(screen.queryByText('absent term')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '管理术语库' }));
      expect(onOpenGlossary).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '关闭本次提示' }));
      expect(screen.queryByRole('region', { name: '本地术语提示' })).not.toBeInTheDocument();

      // Re-appears on new navigation
      rerender(
        <ProactiveAssistHint
          settings={{
            proactiveAssistEnabled: true,
            globalDoNotDisturb: false,
            isCurrentDomainMuted: false,
          }}
          glossaryEntries={entries}
          navigationKey="https://example.com/post-2#1"
          onOpenGlossary={onOpenGlossary}
        />,
      );
      expect(
        screen.getByRole('button', { name: '本地术语提示 · 本页匹配 6 个已确认术语' }),
      ).toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(connectMock).not.toHaveBeenCalled();
    });
  });

  describe('2. Keyboard & touch selection triggers + hidden/form range scrubbing', () => {
    it('excludes hidden elements and form controls from captured selection text and paragraph', () => {
      document.title = 'Resilience Guide';
      document.body.innerHTML = `
        <p id="mixed">
          Distributed consensus
          <span hidden>SECRET_HIDDEN</span>
          <span aria-hidden="true">ARIA_NOISE</span>
          <span style="display: none">DISPLAY_NONE_NOISE</span>
          <span style="visibility: hidden">VIS_HIDDEN_NOISE</span>
          <button type="button">CopyBtn</button>
          <select><option>OptNoise</option></select>
          <textarea>TextareaNoise</textarea>
          <input value="InputNoise" />
          ensures durability across replicas.
        </p>
      `;

      const p = document.getElementById('mixed')!;
      const range = document.createRange();
      range.selectNodeContents(p);
      range.getBoundingClientRect = () =>
        ({ top: 30, left: 40, bottom: 50, right: 240, width: 200, height: 20 }) as DOMRect;

      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      const snap = captureSelectionSnapshot(document);
      expect(snap).not.toBeNull();
      expect(snap?.text).toBe('Distributed consensus ensures durability across replicas.');
      expect(snap?.paragraph).toBe('Distributed consensus ensures durability across replicas.');
      expect(snap?.text).not.toContain('SECRET_HIDDEN');
      expect(snap?.text).not.toContain('ARIA_NOISE');
      expect(snap?.text).not.toContain('DISPLAY_NONE_NOISE');
      expect(snap?.text).not.toContain('VIS_HIDDEN_NOISE');
      expect(snap?.text).not.toContain('CopyBtn');
      expect(snap?.text).not.toContain('OptNoise');
      expect(snap?.text).not.toContain('TextareaNoise');

      // Selection entirely inside a hidden element or button returns null
      const btn = p.querySelector('button')!;
      const btnRange = document.createRange();
      btnRange.selectNodeContents(btn);
      sel.removeAllRanges();
      sel.addRange(btnRange);
      expect(captureSelectionSnapshot(document)).toBeNull();
    });

    it('shows SelectionTrigger on keyboard Shift+ArrowRight keyup and touch touchend in ContentApp', async () => {
      vi.useFakeTimers();
      window.history.replaceState(null, '', '/keyboard-touch');
      document.body.innerHTML = '<p id="sel-p">Backpressure stabilizes worker queues cleanly.</p>';
      const p = document.getElementById('sel-p')!;
      const textNode = p.firstChild!;

      const getSelectionSpy = vi.spyOn(document, 'getSelection').mockReturnValue({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => 'Backpressure stabilizes',
        getRangeAt: () =>
          ({
            commonAncestorContainer: textNode,
            getBoundingClientRect: () => ({
              top: 50,
              left: 60,
              bottom: 70,
              right: 220,
              width: 160,
              height: 20,
            }),
          }) as unknown as Range,
      } as unknown as Selection);

      vi.stubGlobal('chrome', {
        runtime: {
          id: 'test-ext-id',
          onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
          sendMessage: vi.fn(async (req: { type: string; pageUrl?: string }) => {
            if (req.type === 'GET_PAGE_USAGE') {
              return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
            }
            if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
            if (req.type === 'GET_GLOSSARY_SNAPSHOT') {
              return { ok: true, data: { glossaryRevision: 0, entries: [] } };
            }
            if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
            return { ok: true, data: DEFAULT_CONTENT_PUBLIC_SETTINGS };
          }),
          connect: vi.fn(() => ({
            onMessage: { addListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            postMessage: vi.fn(),
            disconnect: vi.fn(),
          })),
        },
        storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
      });

      const { unmount } = await act(async () =>
        render(
          <ContentApp
            initialSettings={{
              ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
              showSelectionTrigger: true,
            }}
            onToggleBilingual={vi.fn().mockReturnValue(false)}
            isBilingualEnabled={() => false}
            onRunWordScan={vi.fn().mockReturnValue(0)}
            onClearWordScan={vi.fn()}
            onWordSolvedOnPage={vi.fn()}
            registerMarkClickHandler={vi.fn()}
          />,
        ),
      );

      // Keyboard selection via Shift+ArrowRight keyup
      await act(async () => {
        fireEvent.keyUp(p, { key: 'ArrowRight', shiftKey: true });
      });
      expect(screen.getByRole('button', { name: '精读' })).toBeInTheDocument();

      // Collapse selection via ArrowDown keyup -> dismisses trigger
      getSelectionSpy.mockReturnValueOnce({
        isCollapsed: true,
        rangeCount: 0,
        toString: () => '',
      } as unknown as Selection);
      await act(async () => {
        fireEvent.keyUp(p, { key: 'ArrowDown' });
      });
      expect(screen.queryByRole('button', { name: '精读' })).not.toBeInTheDocument();

      // Touch selection via touchend -> appears after ~60ms timer
      await act(async () => {
        fireEvent.touchEnd(p);
      });
      expect(screen.queryByRole('button', { name: '精读' })).not.toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(65);
      });
      expect(screen.getByRole('button', { name: '精读' })).toBeInTheDocument();

      unmount();
    });
  });

  describe('3. WordScanner requireTrustedEvents hardening', () => {
    it('ignores untrusted synthetic click/keydown when requireTrustedEvents is true, while allowing them when false', () => {
      document.body.innerHTML = '<article><p>A resilient architecture recovers quickly.</p></article>';

      const strictScanner = new WordScanner({ requireTrustedEvents: true });
      const strictClick = vi.fn();
      strictScanner.onMarkClick(strictClick);
      expect(strictScanner.scan([{ lemma: 'resilient', inflections: [] }])).toBe(1);

      const strictMark = document.querySelector<HTMLElement>('.lr-encounter-mark')!;
      expect(strictMark).not.toBeNull();
      // Synthetic JSDOM click & keydown have isTrusted === false -> must be ignored
      strictMark.click();
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
      strictMark.dispatchEvent(enterEvent);
      expect(strictClick).not.toHaveBeenCalled();
      expect(enterEvent.defaultPrevented).toBe(false);
      strictScanner.clear();

      // Standalone default (requireTrustedEvents: false) handles synthetic events cleanly
      const permissiveScanner = new WordScanner({ requireTrustedEvents: false });
      const permissiveClick = vi.fn();
      permissiveScanner.onMarkClick(permissiveClick);
      expect(permissiveScanner.scan([{ lemma: 'resilient', inflections: [] }])).toBe(1);

      const permissiveMark = document.querySelector<HTMLElement>('.lr-encounter-mark')!;
      permissiveMark.click();
      expect(permissiveClick).toHaveBeenCalledTimes(1);
      expect(permissiveClick.mock.calls[0][0].lemma).toBe('resilient');
      permissiveScanner.clear();
    });
  });

  describe('4. DialogBubble 6-element concept card save', () => {
    it('offers 存为概念卡 after concept stream finishes, dispatches structured UPSERT_CONCEPT_CARD, and displays 已存入概念卡', async () => {
      let activeHandlers: {
        onDelta: (t: string) => void;
        onDone: (p: StreamDonePayload) => void;
        onError: (e: { message: string; code: string }) => void;
      } | null = null;
      const openStream = vi.fn((_req: StreamRequest, handlers) => {
        activeHandlers = handlers;
        return { abort: vi.fn() };
      });
      const onSaveConceptCard = vi.fn().mockResolvedValue({
        id: 'concept:zero-trust',
        conceptName: 'Zero Trust Architecture',
        deduplicated: false,
      });

      const snap: SelectionSnapshot = {
        text: 'Zero Trust Architecture',
        rect: { top: 80, left: 100, bottom: 100, right: 260, width: 160, height: 20 },
        sentence: 'Zero Trust Architecture verifies every request regardless of network perimeter.',
        paragraph:
          'Zero Trust Architecture verifies every request regardless of network perimeter.',
        sourceUrl: 'https://example.com/security',
        sourceTitle: 'Zero Trust Guide',
      };

      render(
        <DialogBubble
          snapshot={snap}
          initialMode="word"
          initialSelectionKind="concept"
          autoSave={false}
          existingWord={null}
          onClose={vi.fn()}
          onOpenSettings={vi.fn()}
          openStream={openStream}
          onSaveWordSense={vi.fn()}
          onSaveSentence={vi.fn()}
          onSaveConceptCard={onSaveConceptCard}
          onUndoTabSave={vi.fn()}
        />,
      );

      // Not shown while still streaming
      expect(screen.queryByRole('button', { name: '存为概念卡' })).not.toBeInTheDocument();

      act(() => {
        activeHandlers!.onDone({
          fullProse: [
            '核心定义：默认不信任内外网边界，对每次访问都执行显式身份与权限验证的安全架构。',
            '通俗解释：哪怕进了公司内网，也要每次刷卡核验身份和权限。',
            '实际作用：限制攻击者横向移动并缩小凭据泄露后的爆炸半径。',
            '示例：微服务之间强制双向 TLS 与短期令牌鉴权。',
            '常见误区：零信任等于买一款防火墙产品。',
            '相关概念：最小权限原则，微分段，mTLS',
          ].join('\n'),
          structuredWord: {
            lemma: 'zero trust architecture',
            displayWord: 'Zero Trust Architecture',
            inflections: [],
            contextMeaning: '零信任架构',
            nuanceNote: '强调持续显式校验与最小权限。',
            otherSenses: ['零信任网络'],
            distractors: [{ meaning: '边界防护', distinctionNote: '依赖内外网隔离，与零信任理念相反' }],
          },
        });
      });

      const saveBtn = screen.getByRole('button', { name: '存为概念卡' });
      expect(saveBtn).toBeInTheDocument();
      // Existing word save button remains intact
      expect(screen.getByRole('button', { name: '+ 收录' })).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(saveBtn);
      });

      expect(onSaveConceptCard).toHaveBeenCalledTimes(1);
      expect(onSaveConceptCard).toHaveBeenCalledWith(
        expect.objectContaining({
          conceptName: 'Zero Trust Architecture',
          definition: '默认不信任内外网边界，对每次访问都执行显式身份与权限验证的安全架构。',
          plainExplanation: '哪怕进了公司内网，也要每次刷卡核验身份和权限。',
          practicalRole: '限制攻击者横向移动并缩小凭据泄露后的爆炸半径。',
          examples: ['微服务之间强制双向 TLS 与短期令牌鉴权。'],
          misconceptions: ['零信任等于买一款防火墙产品。'],
          relatedConcepts: expect.arrayContaining(['最小权限原则', '微分段', 'mTLS']),
          sourceUrl: 'https://example.com/security',
          sourceTitle: 'Zero Trust Guide',
        }),
      );
      expect(screen.getByText('已存入概念卡')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /已存入概念卡/ })).toBeInTheDocument();
    });
  });

  describe('5. Scoped preference controls in FloatingDock & ContentApp', () => {
    it('renders scope pills (全局 | 本站 | 本页) when persistScopedPreferences !== false and dispatches SET_SCOPED_PREFERENCE', async () => {
      const onSelectPreferenceScope = vi.fn();
      const { rerender } = render(
        <FloatingDock
          mode="bilingual"
          preferredMode="bilingual"
          translationStyle="professional"
          persistScopedPreferences={true}
          effectivePreferenceScope="site"
          topRatio={0.5}
          hasCachedTranslations={false}
          isCacheOnlyRestored={false}
          uncachedRestoredCount={0}
          pageUsage={createEmptyPageUsageSummary('https://example.com/a')}
          usagePersistWarning={false}
          activeModelLabel="gpt-4o-mini"
          requireTrustedEvents={false}
          onSelectMode={vi.fn()}
          onSelectPreferenceScope={onSelectPreferenceScope}
          onContinueLive={vi.fn()}
          onRetranslate={vi.fn()}
          onHideOnSite={vi.fn()}
          onDragCommit={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /展开/ }));
      expect(screen.getByRole('group', { name: '偏好作用域切换' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '本站' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: '全局' })).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(screen.getByRole('button', { name: '本页' }));
      expect(onSelectPreferenceScope).toHaveBeenCalledWith('article');

      // Hidden when persistScopedPreferences is false
      rerender(
        <FloatingDock
          mode="bilingual"
          preferredMode="bilingual"
          translationStyle="professional"
          persistScopedPreferences={false}
          effectivePreferenceScope="global"
          topRatio={0.5}
          hasCachedTranslations={false}
          isCacheOnlyRestored={false}
          uncachedRestoredCount={0}
          pageUsage={createEmptyPageUsageSummary('https://example.com/a')}
          usagePersistWarning={false}
          activeModelLabel="gpt-4o-mini"
          requireTrustedEvents={false}
          onSelectMode={vi.fn()}
          onSelectPreferenceScope={onSelectPreferenceScope}
          onContinueLive={vi.fn()}
          onRetranslate={vi.fn()}
          onHideOnSite={vi.fn()}
          onDragCommit={vi.fn()}
        />,
      );
      expect(screen.queryByRole('group', { name: '偏好作用域切换' })).not.toBeInTheDocument();
    });

    it('syncs scoped preference & proactiveAssist settings via PUBLIC_SETTINGS_UPDATED and commits SET_SCOPED_PREFERENCE from ContentApp', async () => {
      window.history.replaceState(null, '', '/scoped-article');
      let commandListener:
        | ((
            msg: ContentCommand,
            sender: { id?: string },
            sendResponse: (res: unknown) => void,
          ) => void)
        | null = null;
      const sendMessageMock = vi.fn(async (req: { type: string; scope?: string; pageUrl?: string }) => {
        if (req.type === 'GET_PAGE_USAGE') {
          return { ok: true, data: createEmptyPageUsageSummary(req.pageUrl ?? '') };
        }
        if (req.type === 'GET_SCAN_VOCABULARY') return { ok: true, data: [] };
        if (req.type === 'GET_GLOSSARY_SNAPSHOT') {
          return { ok: true, data: { glossaryRevision: 0, entries: [] } };
        }
        if (req.type === 'GET_PAGE_TRANSLATION_STATE') return { ok: true, data: null };
        if (req.type === 'SET_SCOPED_PREFERENCE') {
          return {
            ok: true,
            data: {
              ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
              settingsSyncVersion: 2,
              effectivePreferenceScope: req.scope ?? 'global',
            },
          };
        }
        return { ok: true, data: DEFAULT_CONTENT_PUBLIC_SETTINGS };
      });

      vi.stubGlobal('chrome', {
        runtime: {
          id: 'ext-scoped',
          onMessage: {
            addListener: vi.fn((fn) => {
              commandListener = fn;
            }),
            removeListener: vi.fn(),
          },
          sendMessage: sendMessageMock,
          connect: vi.fn(),
        },
        storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
      });

      const initial: ContentPublicSettings = {
        ...DEFAULT_CONTENT_PUBLIC_SETTINGS,
        settingsSyncVersion: 1,
        persistScopedPreferences: true,
        effectivePreferenceScope: 'global',
      };

      await act(async () => {
        render(
          <ContentApp
            initialSettings={initial}
            requireTrustedDockEvents={false}
            onToggleBilingual={vi.fn().mockReturnValue(false)}
            isBilingualEnabled={() => false}
            onRunWordScan={vi.fn().mockReturnValue(0)}
            onClearWordScan={vi.fn()}
            onWordSolvedOnPage={vi.fn()}
            registerMarkClickHandler={vi.fn()}
          />,
        );
      });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /展开/ }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '本站' }));
      });

      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          translationStyle: 'standard',
          preferredTranslationMode: 'bilingual',
        }),
      );
      expect(screen.getByRole('button', { name: '本站' })).toHaveAttribute('aria-pressed', 'true');

      // Live push of persistScopedPreferences: false hides scope row
      await act(async () => {
        commandListener?.(
          {
            type: 'PUBLIC_SETTINGS_UPDATED',
            settings: {
              ...initial,
              settingsSyncVersion: 3,
              persistScopedPreferences: false,
            },
          },
          { id: 'ext-scoped' },
          vi.fn(),
        );
      });
      expect(screen.queryByRole('group', { name: '偏好作用域切换' })).not.toBeInTheDocument();
    });
  });

  describe('6. PopupApp polish', () => {
    let sendMessageMock: ReturnType<typeof vi.fn>;
    let tabsSendMessageMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      const adminSettings: AdminSettingsView = {
        ...DEFAULT_PUBLIC_SETTINGS,
        primaryProvider: {
          ...DEFAULT_PUBLIC_SETTINGS.primaryProvider,
          baseUrl: 'https://primary.example.ai/v1',
          model: 'primary-pro',
        },
        fastTranslationProvider: {
          id: 'fast',
          name: 'Fast Translator',
          type: 'openai-compatible',
          baseUrl: 'https://fast.example.ai/v1',
          model: 'fast-mini',
          stripOriginHeader: false,
          hasApiKey: true,
          apiKeyHint: 'sk-***1234',
          credentialRevision: 1,
        },
        activeProviderFingerprint: 'fp:fast123',
        activeModelLabel: 'fast-mini',
        storageAccessRestricted: true,
        persistScopedPreferences: true,
        sitePreferences: {},
      };

      sendMessageMock = vi.fn(async (req: { type: string; patch?: Record<string, unknown> }) => {
        if (req.type === 'GET_ADMIN_SETTINGS') return { ok: true, data: adminSettings };
        if (req.type === 'GET_PERMISSION_STATE') return { ok: true, data: makePermissionSnapshot() };
        if (req.type === 'GET_STATS') {
          return {
            ok: true,
            data: {
              wordCount: 12,
              senseCount: 16,
              sentenceCount: 6,
              dueSentenceCount: 2,
              dueWordCount: 5,
              conceptCount: 3,
            },
          };
        }
        if (req.type === 'GET_PAGE_USAGE') {
          return {
            ok: true,
            data: {
              pageUrl: 'https://example.com/article',
              pageTitle: 'Example',
              promptTokens: 600,
              completionTokens: 300,
              totalTokens: 900,
              estimatedCostUsd: 0.0018,
              pricingStatus: 'priced',
              requestCount: 3,
              cacheHitCount: 4,
              savedEstimatedTokens: 200,
              usageSource: 'mixed',
              unknownOutcomeCount: 3,
              lastModel: 'fast-mini',
              lastUpdatedAt: 1700000000000,
            },
          };
        }
        if (req.type === 'CLEAR_PAGE_TRANSLATION_CACHE') {
          return { ok: true, data: { clearedCount: 4, newEpoch: 2 } };
        }
        if (req.type === 'SET_SCOPED_PREFERENCE') {
          return {
            ok: true,
            data: {
              ...adminSettings,
              sitePreferences: {
                'example.com': {
                  translationStyle: 'standard',
                  preferredTranslationMode: 'bilingual',
                  updatedAt: 1700000001000,
                },
              },
            },
          };
        }
        if (req.type === 'SAVE_SETTINGS') {
          return { ok: false, error: '存储写入失败', code: 'STORAGE_ERROR' };
        }
        return { ok: true, data: true };
      });

      tabsSendMessageMock = vi.fn(async (_tabId: number, cmd: { type: string; mode?: string }) => {
        if (cmd.type === 'GET_PAGE_STATE') {
          return {
            bilingualEnabled: true,
            translationMode: 'bilingual',
            scannedCount: 2,
            domain: 'example.com',
            pageUrl: 'https://example.com/article',
            isCacheOnlyRestored: false,
            uncachedRestoredCount: 0,
          };
        }
        if (cmd.type === 'SET_TRANSLATION_MODE') {
          return { ok: true, mode: cmd.mode };
        }
        return { ok: true };
      });

      vi.stubGlobal('chrome', {
        runtime: { sendMessage: sendMessageMock },
        storage: {
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
        tabs: {
          query: vi.fn().mockResolvedValue([{ id: 77, url: 'https://example.com/article' }]),
          sendMessage: tabsSendMessageMock,
          create: vi.fn().mockResolvedValue({}),
        },
        scripting: { executeScript: vi.fn().mockResolvedValue([{ frameId: 0 }]) },
        permissions: { request: vi.fn().mockResolvedValue(true) },
        commands: { getAll: vi.fn().mockResolvedValue([]) },
      });
    });

    it('shows dueWordCount, conceptCount, active fast provider baseUrl tooltip, usageSource badge, unknownOutcomeCount warning, retranslate & site preference actions, and catches mute/DND rejections gracefully', async () => {
      render(<PopupApp />);

      // Wait for async data load
      await waitFor(() => {
        expect(screen.getByText('待复习：2 句 · 5 词')).toBeInTheDocument();
        expect(screen.getByText('概念卡 3 张')).toBeInTheDocument();
      });

      // Model pill tooltip uses active fastTranslationProvider.baseUrl (not primaryProvider.baseUrl)
      const modelPill = screen.getByText('fast-mini');
      expect(modelPill).toHaveAttribute('title', 'https://fast.example.ai/v1');

      // Usage source badge + unknownOutcomeCount warning
      expect(screen.getByText('混合')).toBeInTheDocument();
      expect(screen.getByText('含 3 次中断估算')).toBeInTheDocument();

      // Clear page cache & retranslate
      fireEvent.click(screen.getByRole('button', { name: /清本页缓存并重译/ }));
      await waitFor(() => {
        expect(sendMessageMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'CLEAR_PAGE_TRANSLATION_CACHE',
            pageUrl: 'https://example.com/article',
            expectedPageUrl: 'https://example.com/article',
            translationStyle: 'standard',
            expectedProviderFingerprint: 'fp:fast123',
            targetTabId: 77,
          }),
        );
        expect(tabsSendMessageMock).toHaveBeenCalledWith(77, {
          type: 'SET_TRANSLATION_MODE',
          mode: 'off',
        });
        expect(tabsSendMessageMock).toHaveBeenCalledWith(77, {
          type: 'SET_TRANSLATION_MODE',
          mode: 'bilingual',
        });
        expect(screen.getByText('已清除本页缓存并重新开始翻译。')).toBeInTheDocument();
      });

      // Quick site preference button
      fireEvent.click(screen.getByRole('button', { name: /本站偏好/ }));
      await waitFor(() => {
        expect(sendMessageMock).toHaveBeenCalledWith({
          type: 'SET_SCOPED_PREFERENCE',
          scope: 'site',
          scopeKey: 'example.com',
          translationStyle: 'standard',
          preferredTranslationMode: 'bilingual',
        });
        expect(screen.getByText(/已将当前风格与模式固定为 example\.com 的本站偏好/)).toBeInTheDocument();
      });

      // Mute domain & global DND RPC failures show actionNotice cleanly without unhandled rejection
      fireEvent.click(screen.getByRole('button', { name: /本页旧词重遇/ }));
      await waitFor(() => {
        expect(screen.getByText('更新本站点旧词重遇静音状态失败，请重试。')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /全局安静勿扰/ }));
      await waitFor(() => {
        expect(screen.getByText('更新全局安静勿扰状态失败，请重试。')).toBeInTheDocument();
      });
    });
  });
});
