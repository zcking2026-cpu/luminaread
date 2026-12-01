# Page Cache, Persistent Floating Dock, & Token/Cost Usage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver page-level translation caching with worker-enforced 0-token auto-restore, a persistent draggable Closed-Shadow-DOM floating translation dock, and durable per-page/global LLM token & cost tracking across all inference entry points.

**Architecture:** Upgrades IndexedDB losslessly from `v2` to `v3` (`cacheMeta`, `pageTranslationStates`, `usageRollups`, `usageLogs`), captures native `usage` across all three LLM adapters with `res.ok`-gated `stream_options` fallback and honest estimation, enforces trust boundaries and `cacheOnly`/atomic commits in the MV3 background worker, upgrades `BilingualTranslator` + `ContentApp` with a draggable `FloatingDock` inside a closed shadow root, and surfaces page/global summaries, continuation, and per-provider pricing controls in Popup and Settings.

**Tech Stack:** TypeScript 5, React 18, `idb`, Vite 6, Vitest, jsdom, `fake-indexeddb`, `@testing-library/react`.

**Spec:** `docs/superpowers/specs/2026-12-01-page-cache-floating-dock-usage-design.md`

## Global Constraints
- Zero `chrome.sidePanel`; all in-page UI stays inside `#luminaread-root` Shadow DOM (upgraded to `mode: 'closed'`).
- Never mutate host-page original `TextNode`s or remove original elements; never use `innerHTML` / `dangerouslySetInnerHTML`.
- IndexedDB `v2 -> v3` upgrade MUST preserve all existing `words`, `sentences`, `reviewLogs`, and `translationCache` records and indexes untouched.
- Default model remains local Magpie `codex/gpt-6.2-sol` at `http://127.0.0.1:3425/v1` (`fastTranslationProvider: null`, default `local-free` `$0`, customizable).
- OpenAI-compatible `stream_options: { include_usage: true }` downgrade is cached ONLY when the retry without `stream_options` returns `res.ok` (HTTP 2xx).
- Zero new npm dependencies.
- Windows toolchain: always invoke git as `git -c safe.directory=* ...`, always use `pnpm` (never `npm`), and use PowerShell `;` instead of `&&`.

## Review Focus
1. **Worker-enforced 0-token auto-restore + concurrent `cacheOnly` continuation:** Mixed cached/uncached pages restore cached blocks with `0` provider calls (`fetch` count === 0), render zero `翻译中…` placeholders during `cacheOnly`, and `continueLiveTranslation()` resets `activeBatches = 0` while keeping finished cache hits and live-translating all remaining blocks (including blocks still in a second concurrent `cacheOnly` batch). *(Pinned in Tasks 3 & 4)*
2. **Atomic cross-page & cross-provider cache isolation:** Switching `baseUrl` with identical `model` clears in-tab memory cache and never adopts old provider cache; clearing Page A deletes only A's unshared keys while keeping shared key X for Page B; forced retranslation on A persists A's new wording in `pageOverrides` across reloads without altering B's shared entry; mixed batches record both `hitKeys` and `newEntries` under one atomic `cacheEpoch`/`globalClearVersion`/`providerFingerprint` transaction. *(Pinned in Tasks 1, 3, & 4)*
3. **Durable spend rollups & truthful usage accounting:** >2,000 zero-token cache hits and >2,000 cache-only pages never evict paid page/global spend; `usagePersisted` is explicitly surfaced on `DONE`/`ERROR` after awaiting IDB write; `GENERATE_PUZZLE` parse failures, `TEST_CONNECTION`, router `TRANSLATE_BATCH`, and post-`res.ok` disconnects are all accounted; unexplained `reportedTotal !== sum` never invents priced output tokens and downgrades to `'estimated'`. *(Pinned in Tasks 1, 2, & 3)*
4. **Trust boundary, closed Shadow DOM, & SPA navigation binding:** `study.html` (with `sender.tab` and `chrome-extension://` URL) and `popup.html` are authorized for global usage/cache routes while content scripts are rejected; content writes/clears bind strictly to `sender.tab.url`; `FloatingDock` rejects `isTrusted: false` clicks; `CONTINUE_LIVE_TRANSLATION` rejects mismatched `expectedPageUrl`; silent `history.pushState` / hash-route changes close dialogs and discard stale mount/SPA restore callbacks via `intentSeqRef` + `pageGenerationRef`. *(Pinned in Tasks 3, 4, & 5)*
5. **Concurrent/stale settings protection & v2→v3 blocked-upgrade recovery:** `SettingsView` saves never overwrite `floatingDockTopRatio` or another tab's `hiddenDockDomains`; `getDb()` 5s blocked timeout resets `dbPromise`, closes late stale connections on resolve, and succeeds on retry once the old lock releases. *(Pinned in Tasks 1 & 5)*

---

### Task 1: Shared URL/Pricing Utilities, Serialized Settings Schema, & IndexedDB v3 Storage Repos

**Files:**
- Create: `src/shared/utils/url.ts`
- Create: `src/shared/utils/pricing.ts`
- Modify: `src/shared/types/settings.ts`
- Modify: `src/storage/settings-store.ts`
- Modify: `src/storage/db.ts`
- Modify: `src/storage/translation-cache-repo.ts`
- Create: `src/storage/page-state-repo.ts`
- Create: `src/storage/usage-repo.ts`
- Test: `tests/shared/url-pricing.test.ts`
- Test: `tests/storage/page-state-repo.test.ts`
- Test: `tests/storage/usage-repo.test.ts`
- Test: `tests/storage/settings-store.test.ts`

**Interfaces:**
- Produces:
  - `src/shared/utils/url.ts`: `normalizeBaseUrl(url: string): string`, `normalizePageUrl(rawUrl: string): string`, `makeProviderFingerprint(provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>): string`
  - `src/shared/utils/pricing.ts`: `ModelPrice`, `PricingStatus`, `ResolvedModelPrice`, `isLocalOrLanBaseUrl(rawUrl: string): boolean`, `estimateTextTokens(text: string): number`, `estimateMessagesTokens(messages: Array<{ content: string }>): number`, `estimateSavedParagraphTokens(sourceText: string, translation: string): number`, `resolveModelPrice(provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>, customPricing?: Record<string, ModelPrice>): ResolvedModelPrice`, `calculateUsageCostUsd(promptTokens: number, completionTokens: number, price: ModelPrice): number`, `formatTokenCount(n: number): string`, `formatCostUsd(usd: number): string`, `formatPricingCostLabel(usd: number, pricingStatus: PageUsagePricingStatus): string`
  - `src/storage/db.ts`: `DB_VERSION = 3`, `CacheMetaRecord`, `PageTranslationState`, `UsageRollupRecord`, `UsageLogEntry`, `UsageRequestKind`, `TranslationCacheEntry` (with optional `providerFingerprint?: string`), `DB_UPGRADE_BLOCKED_CODE = 'DB_UPGRADE_BLOCKED'`, `getDb(options?: { openTimeoutMs?: number })`
  - `src/storage/settings-store.ts`: `loadSettings()`, `saveSettings(patch)` (serialized queue), `setDockDomainHidden(domain: string, hidden: boolean)`, `setFloatingDockTopRatio(ratio: number)`, `setShowFloatingDock(show: boolean)`
  - `src/storage/page-state-repo.ts`: `PageTranslationStateSnapshot`, `getCacheEpochSnapshot(rawUrl: string)`, `getPageTranslationState(rawUrl: string, activeProvider?: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>)`, `savePageTranslationState(...)`, `getPageScopedCachedTranslations(...)`, `commitBatchTranslationsAtomic(...)`, `clearPageTranslationCache(rawUrl: string)`, `clearAllTranslationCache()`, `getTranslationCacheCount()`
  - `src/storage/usage-repo.ts`: `PageUsageSummary`, `GlobalUsageSummary`, `createEmptyPageUsageSummary(pageUrl?: string)`, `recordUsageEvent(entry)`, `getPageUsageSummary(rawUrl: string)`, `getGlobalUsageSummary(limit?: number)`, `clearUsageLogs()`

- [ ] **Step 1: Write failing tests** in `tests/shared/url-pricing.test.ts`, `tests/storage/page-state-repo.test.ts`, `tests/storage/usage-repo.test.ts`, and `tests/storage/settings-store.test.ts` covering URL query allowlist/hash-routing/trailing-slash preservation, strict local IPv4/IPv6 detection (`10.example.com === false`, `[::1] === true`), provider-fingerprint price isolation, v2→v3 lossless upgrade & blocked-open timeout/disposal, atomic epoch/shared-key/pageOverrides semantics, durable paid rollup retention past 2,000 cache-only events/pages, and serialized settings updates.
- [ ] **Step 2: Run targeted tests** (`pnpm vitest run tests/shared/url-pricing.test.ts tests/storage/page-state-repo.test.ts tests/storage/usage-repo.test.ts tests/storage/settings-store.test.ts`) to confirm RED.
- [ ] **Step 3: Implement** all 8 source modules cleanly matching exact interfaces above and Spec Sections 3.1, 3.2, 3.4.
- [ ] **Step 4: Run full verification** (`pnpm test` and `pnpm run typecheck`) to confirm GREEN with 0 warnings.
- [ ] **Step 5: Commit** on `feat/page-cache-dock-usage`.

---

### Task 2: LLM Usage Capture Across 3 Adapters, Honest Normalization, & `streamChatWithUsage` / `chatWithUsage`

**Files:**
- Modify: `src/llm/types.ts`
- Modify: `src/llm/adapters/openai-compatible.ts`
- Modify: `src/llm/adapters/gemini.ts`
- Modify: `src/llm/adapters/anthropic.ts`
- Modify: `src/llm/client.ts`
- Test: `tests/llm/adapters.test.ts`
- Test: `tests/llm/client.test.ts`

**Interfaces:**
- Consumes: `isLocalOrLanBaseUrl`, `estimateTextTokens`, `estimateMessagesTokens` from `src/shared/utils/pricing.ts`
- Produces:
  - `src/llm/types.ts`: `RawUsage`, `TokenUsage`, `LlmError` (optional `partialUsage?: TokenUsage`), `StreamOptions` (`onUsage?: (usage: RawUsage) => void`, `onResponseAccepted?: () => void`)
  - `src/llm/adapters/openai-compatible.ts`: `resetStreamOptionsDowngradeCacheForTest()` (test helper)
  - `src/llm/client.ts`: `LlmClient` returning `streamChat`, `chat`, `streamChatWithUsage(messages, options): Promise<{ text: string; usage: TokenUsage }>`, `chatWithUsage(messages, options): Promise<{ text: string; usage: TokenUsage }>`, `testConnection(signal?): Promise<{ ok: true; latencyMs: number; usage: TokenUsage }>`, `listModels`

- [ ] **Step 1: Write failing tests** in `tests/llm/adapters.test.ts` and `tests/llm/client.test.ts` covering:
  - OpenAI-compatible SSE & plain-JSON `usage` capture, `stream_options: { include_usage: true }` 400→200 retry caching downgrade, and 400→400 / 400→429 NOT caching downgrade;
  - Gemini eager `usageMetadata` per-chunk reporting including `thoughtsTokenCount` added to `completionTokens`;
  - Anthropic eager `message_start` (`input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens`) and `message_delta` (`output_tokens`);
  - `streamChatWithUsage` honest normalization (exact match → `'api'`, unexplained `reportedTotal !== sum` → keeps breakdown & downgrades to `'estimated'`, missing usage → local estimate `'estimated'`);
  - Post-`res.ok` disconnect before first delta attaches `LlmError.partialUsage` with `unknownOutcome: true`; pre-`res.ok` HTTP 401/429 attaches no `partialUsage`.
- [ ] **Step 2: Run targeted tests** (`pnpm vitest run tests/llm/adapters.test.ts tests/llm/client.test.ts`) to confirm RED.
- [ ] **Step 3: Implement** changes in `types.ts`, the 3 adapters, and `client.ts`.
- [ ] **Step 4: Run full verification** (`pnpm test` and `pnpm run typecheck`) to confirm GREEN.
- [ ] **Step 5: Commit** on `feat/page-cache-dock-usage`.

---

### Task 3: Background Trust Boundaries, Worker-Enforced `cacheOnly` / Atomic Commit `stream-handler.ts`, `router.ts`, & `messaging.ts`

**Files:**
- Modify: `src/shared/types/messages.ts`
- Modify: `src/shared/messaging.ts`
- Modify: `src/background/index.ts`
- Modify: `src/background/router.ts`
- Modify: `src/background/stream-handler.ts`
- Test: `tests/background/router.test.ts`
- Test: `tests/background/stream-handler.test.ts`
- Test: `tests/shared/messaging.test.ts`

**Interfaces:**
- Consumes: Task 1 repos (`page-state-repo.ts`, `usage-repo.ts`, `settings-store.ts`, `url.ts`, `pricing.ts`) and Task 2 (`createLlmClient().streamChatWithUsage`, `chatWithUsage`, `testConnection`)
- Produces:
  - `src/shared/types/messages.ts`:
    - `RuntimeRequest` adds: `GET_PAGE_TRANSLATION_STATE { pageUrl: string }`, `SAVE_PAGE_TRANSLATION_STATE { pageUrl: string; pageTitle: string; mode: PageTranslationMode }`, `CLEAR_PAGE_TRANSLATION_CACHE { pageUrl: string }`, `CLEAR_ALL_TRANSLATION_CACHE`, `GET_TRANSLATION_CACHE_STATS`, `GET_PAGE_USAGE { pageUrl: string }`, `GET_USAGE_SUMMARY { limit?: number }`, `CLEAR_USAGE_LOGS`, `SET_DOCK_DOMAIN_HIDDEN { domain: string; hidden: boolean }`, `SET_FLOATING_DOCK_TOP_RATIO { ratio: number }`, `SET_SHOW_FLOATING_DOCK { show: boolean }`
    - `ContentCommand` adds: `CONTINUE_LIVE_TRANSLATION { expectedPageUrl: string }`
    - `PageStateResponse` adds: `pageUrl: string; isCacheOnlyRestored: boolean; uncachedRestoredCount: number`
    - `StreamRequest` `TRANSLATE_BATCH` adds optional `pageUrl?: string; cacheOnly?: boolean; bypassCache?: boolean`; `QUICK_TRANSLATE` & `FOLLOW_UP` add optional `sourceUrl?: string`
    - `StreamDonePayload` adds `usage?: UsageLogEntry; usagePersisted?: boolean`; `StreamEvent` `ERROR` adds `usage?: UsageLogEntry; usagePersisted?: boolean`
  - `src/shared/messaging.ts`: `BgStreamHandlers.onError` receives `{ message: string; code: string; usage?: UsageLogEntry; usagePersisted?: boolean }`
  - `src/background/router.ts`: `handleRuntimeMessage(message: RuntimeRequest, sender?: chrome.runtime.MessageSender)`

- [ ] **Step 1: Write failing tests** in `tests/background/router.test.ts`, `tests/background/stream-handler.test.ts`, and `tests/shared/messaging.test.ts` covering:
  - `isTrustedExtensionSurface`: allows `popup.html` (no `sender.tab`) AND `study.html` (WITH `sender.tab` + `chrome-extension://` URL), rejects host content scripts (`https://...`) for `GET_USAGE_SUMMARY`, `CLEAR_USAGE_LOGS`, `CLEAR_ALL_TRANSLATION_CACHE`, `GET_TRANSLATION_CACHE_STATS`;
  - Strict `sender.tab.url` binding on `SAVE_PAGE_TRANSLATION_STATE` & `CLEAR_PAGE_TRANSLATION_CACHE`;
  - Worker-enforced `cacheOnly: true` on mixed-hit page makes `0` LLM fetches and checks `providerFingerprint`;
  - Mixed-hit normal batch records both `hitKeys` and `newEntries` via `commitBatchTranslationsAtomic`; forced retranslate writes shared keys to `pageOverrides`;
  - Awaited `recordUsageEvent` before `DONE` & `ERROR`, explicit `usagePersisted: false` when storage fails, `GENERATE_PUZZLE` `PARSE_ERROR` accounting, `TEST_CONNECTION` accounting, router `TRANSLATE_BATCH` atomic commit + accounting, and post-`res.ok` stream disconnect `partialUsage` accounting.
- [ ] **Step 2: Run targeted tests** (`pnpm vitest run tests/background/router.test.ts tests/background/stream-handler.test.ts tests/shared/messaging.test.ts`) to confirm RED.
- [ ] **Step 3: Implement** updates across `messages.ts`, `messaging.ts`, `background/index.ts`, `router.ts`, and `stream-handler.ts`.
- [ ] **Step 4: Run full verification** (`pnpm test` and `pnpm run typecheck`) to confirm GREEN.
- [ ] **Step 5: Commit** on `feat/page-cache-dock-usage`.

---

### Task 4: `BilingualTranslator` Upgrade, Draggable Trusted `FloatingDock`, Closed Shadow DOM, & `ContentApp` SPA/Auto-Restore Integration

**Files:**
- Modify: `src/content/bilingual-translator.ts`
- Create: `src/content/components/FloatingDock.tsx`
- Modify: `src/content/components/DialogBubble.tsx`
- Modify: `src/content/components/ContentApp.tsx`
- Modify: `src/content/index.ts`
- Modify: `src/content/styles/shadow.css`
- Create: `tests/content/FloatingDock.test.tsx`
- Modify: `tests/content/bilingual-translator.test.ts`
- Modify: `tests/content/ContentApp.test.tsx`

**Interfaces:**
- Consumes: Task 1 (`normalizePageUrl`, `makeProviderFingerprint`, `formatTokenCount`, `formatPricingCostLabel`), Task 3 (`RuntimeRequest`, `ContentCommand`, `PageStateResponse`, `StreamEvent`, `PageUsageSummary`)
- Produces:
  - `BilingualTranslator`: `restoreCachedMode(mode: 'bilingual' | 'chinese')`, `continueLiveTranslation()`, `retranslateCurrentPage(targetMode: 'bilingual' | 'chinese')`, `clearMemoryCache()`, `resetForNavigation()`, `getRestoreState(): { isCacheOnlyRestored: boolean; uncachedCount: number }`
  - `FloatingDock` component rendered inside closed shadow root (`src/content/index.ts`: `host.attachShadow({ mode: 'closed' })`)

- [ ] **Step 1: Write failing tests** in `tests/content/FloatingDock.test.tsx`, `tests/content/bilingual-translator.test.ts`, and `tests/content/ContentApp.test.tsx` covering:
  - `BilingualTranslator`: `restoreCachedMode` passes `{ cacheOnly: true }`, creates zero `翻译中…` loading placeholders, keeps misses untranslated; `continueLiveTranslation()` while 2 `cacheOnly` batches are in flight resets `activeBatches = 0`, aborts stale batches, keeps rendered cached blocks, and live-translates all remaining blocks; `retranslateCurrentPage` passes `{ bypassCache: true }` across multiple batches; `clearMemoryCache()` forces refetch after provider change;
  - `FloatingDock`: collapsed/expanded toggle, vertical drag (>6px persists `floatingDockTopRatio`), quick click (<=6px toggles translation), rejects untrusted `isTrusted: false` clicks when `requireTrustedEvents={true}`, displays `本地 $0` / `$0.0024` / `未配置单价` / `usagePersisted === false` notice, calls refresh on expand;
  - `ContentApp`: mount auto-restore skipped when manual mode change increments `intentSeqRef` before response; `Alt+T` `TOGGLE_BILINGUAL` persists `'off'`; `CONTINUE_LIVE_TRANSLATION` rejects mismatched `expectedPageUrl`; provider change via `chrome.storage.onChanged` calls `onClearMemoryCache`; SPA URL change resets translator, closes open `DialogBubble`, and discards stale old-page usage/restore callbacks; refreshes usage on `DONE`, `ERROR`, and explicit off/abort.
- [ ] **Step 2: Run targeted tests** (`pnpm vitest run tests/content/FloatingDock.test.tsx tests/content/bilingual-translator.test.ts tests/content/ContentApp.test.tsx`) to confirm RED.
- [ ] **Step 3: Implement** all 6 content files cleanly (including calm light/dark `FloatingDock` CSS in `shadow.css` and `attachShadow({ mode: 'closed' })` in `src/content/index.ts`).
- [ ] **Step 4: Run full verification** (`pnpm test` and `pnpm run typecheck`) to confirm GREEN.
- [ ] **Step 5: Commit** on `feat/page-cache-dock-usage`.

---

### Task 5: Popup Usage/Continuation/Dock Recovery & SettingsView Per-Provider Pricing / Cache / Usage Ledger

**Files:**
- Modify: `src/popup/PopupApp.tsx`
- Modify: `src/popup/popup.css`
- Modify: `src/study/components/SettingsView.tsx`
- Modify: `src/study/styles/study.css`
- Test: `tests/popup/PopupApp.test.tsx`
- Test: `tests/study/SettingsView.test.tsx`

**Interfaces:**
- Consumes: Task 1 (`makeProviderFingerprint`, `resolveModelPrice`, `formatTokenCount`, `formatPricingCostLabel`), Task 3 (`GET_PAGE_USAGE`, `GET_USAGE_SUMMARY`, `GET_TRANSLATION_CACHE_STATS`, `CLEAR_ALL_TRANSLATION_CACHE`, `CLEAR_USAGE_LOGS`, `SET_DOCK_DOMAIN_HIDDEN`, `SET_SHOW_FLOATING_DOCK`, `CONTINUE_LIVE_TRANSLATION`), Task 4 (`PageStateResponse` with `pageUrl`, `isCacheOnlyRestored`, `uncachedRestoredCount`)

- [ ] **Step 1: Write failing tests** in `tests/popup/PopupApp.test.tsx` and `tests/study/SettingsView.test.tsx` covering:
  - Popup shows compact page usage summary (tokens, cost label, persistent cache hits), shows `继续翻译剩余 N 段` sending `CONTINUE_LIVE_TRANSLATION` with `expectedPageUrl: state.pageUrl`, and allows recovering both globally-disabled `showFloatingDock` and per-domain hidden dock;
  - `SettingsView` provides independent input/output USD/1M price editors for BOTH primary and fast providers keyed by `providerFingerprint` (rejecting negative/NaN values), syncs external `hiddenDockDomains`/`showFloatingDock` changes via `chrome.storage.onChanged`, saves scoped fields without clobbering `floatingDockTopRatio` or `preferredTranslationMode`, displays global totals + top pages table + cache count, and triggers `CLEAR_ALL_TRANSLATION_CACHE` / `CLEAR_USAGE_LOGS`.
- [ ] **Step 2: Run targeted tests** (`pnpm vitest run tests/popup/PopupApp.test.tsx tests/study/SettingsView.test.tsx`) to confirm RED.
- [ ] **Step 3: Implement** Popup and SettingsView UI & styles cleanly.
- [ ] **Step 4: Run full verification** (`pnpm test`, `pnpm run typecheck`, `pnpm run build`) to confirm 100% pass and clean `dist/` bundle.
- [ ] **Step 5: Commit** on `feat/page-cache-dock-usage`.
