# 3-State Dock Cycle, Missed-Content Coverage, Key-Point Highlights & Concise Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver one-click 3-state FloatingDock cycling, independent standard/concise translation styles with lossless DB v3 cache isolation, safe `[[hl]]...[[/hl]]` key-point highlighting with 0ms CSS toggling, expanded DOM prose coverage preserving native controls/semantics, and the 7 remaining prerequisite edge-case fixes.

**Architecture:** Use single-pass style prompts (`'standard'` | `'concise'`) emitting unambiguous `[[hl]]...[[/hl]]` markers parsed by a shared linear tokenizer (`inline-markup.ts`) into safe DOM/React nodes with a CSS-only `data-lr-highlights` toggle. Isolate cache namespaces on existing DB v3 via bare `baseFp` (`'standard'`) vs reserved prefix `style:concise|<baseFp>` (`'concise'`), store per-style buckets inside `PageTranslationState`, and serialize profile publication (`settings.profileGeneration`) + reconciliation + short profile-sensitive IDB writes on one background queue (`runSerializedProfileOp`).

**Tech Stack:** TypeScript 5, React 18, Vite 5 (MV3 Chrome/Edge extension), IndexedDB (`idb`, DB v3), Vitest + Testing Library + fake-indexeddb.

**Spec:** [2026-12-03-dock-cycle-coverage-highlights-concise-design.md](file:///d:/Project/浏览器插件/页面翻译/docs/superpowers/specs/2026-12-03-dock-cycle-coverage-highlights-concise-design.md)

## Global Constraints
- `DB_VERSION` MUST stay `3` (zero IndexedDB schema upgrade; all new record fields are optional).
- Zero new npm dependencies; no `all_frames: true` in `public/manifest.json`; zero `chrome.sidePanel`; `#luminaread-root` stays `attachShadow({ mode: 'closed' })`.
- Zero `innerHTML` / `dangerouslySetInnerHTML` anywhere; all translation output renders via `document.createTextNode` / `document.createElement` or React elements.
- `makeProviderFingerprint(provider)` stays untouched (`${type}|${normalizeBaseUrl(baseUrl)}|${model.trim()}`) for `customModelPricing` lookups (`INV-7`).
- Default model remains `codex/gpt-6.2-sol` at `http://127.0.0.1:3425/v1` with blank API key, `stripOriginHeader: true`, `fastTranslationProvider: null`.
- Windows toolchain: always run git with `-c safe.directory=*`, use `pnpm` (never `npm`), and use PowerShell-safe `;` (never `&&`).

## Review Focus
- **Legacy DB v3 cache text containing literal `[[hl]]...[[/hl]]` reused across two paragraphs on the same page:** Must stay verbatim on BOTH the first IDB hit AND the second in-memory `BilingualTranslator` cache hit (`markupFormat: undefined` preserved through stream bridge and `Map`).
- **Backtick inline code span containing `[[hl]]` round-tripped through prompt sanitizer and renderer:** Must render with zero fake `<mark>` and zero spurious `\` backslash (`sanitizeUntrustedText` skips `[[hl]]` escaping inside single-line backticks).
- **Delayed `bypassCache: true` batch after a successful clear across `A → B → A`:** Must be rejected in `prepareBatchTranslation` on `expectedProfileGeneration` before constructing an LLM client or spending tokens.
- **Descendant `<button>` attribute mutation inside an already-translated block without text change:** Mutating `<button type="button">` to `type="submit"` or adding `form="f1"` to an omitted-type `<button>` must route to the tracked source ancestor and remove the translation; adding/removing an empty `<button aria-label="...">` must toggle bilingual/Chinese visibility even when text is unchanged.
- **Unrelated delayed RPC response racing with external `chrome.storage.onChanged` in `PopupApp` / `ContentApp`:** A newer observed storage update must never be overwritten by an older full `Settings` reply, and a superseded local dock style reply (`gen 2` arriving after `gen 3`) must not start a live session.

---

### Task 1: Shared Foundation — Types, Cache Profile, Safe Inline Markup (`[[hl]]`), Text Eligibility, Prompts, & Stream Parser Fixes

**Files:**
- Create: `src/shared/utils/inline-markup.ts`
- Modify: `src/shared/types/settings.ts`
- Modify: `src/shared/types/messages.ts`
- Modify: `src/shared/utils/url.ts`
- Modify: `src/shared/utils/text.ts`
- Modify: `src/llm/prompts.ts`
- Modify: `src/shared/utils/stream-parser.ts`
- Create: `tests/shared/inline-markup.test.ts`
- Modify: `tests/llm/prompts.test.ts`
- Modify: `tests/shared/stream-parser.test.ts`

**Interfaces:**
- Produces:
  - `TranslationStyle = 'standard' | 'concise'` + `Settings.{translationStyle, highlightKeyPoints, profileGeneration}` in `src/shared/types/settings.ts`
  - `TranslationMarkupFormat = 'v1-hl'` (re-exported or imported from `src/storage/db.ts` / `src/shared/types/messages.ts`)
  - Extended `RuntimeRequest` (`SET_TRANSLATION_STYLE`, `SET_HIGHLIGHT_KEY_POINTS`, scoped `GET_PAGE_TRANSLATION_STATE` / `SAVE_PAGE_TRANSLATION_STATE` / `CLEAR_PAGE_TRANSLATION_CACHE`, `TRANSLATE_BATCH.translationStyle`), `StreamRequest` (`TRANSLATE_BATCH.{translationStyle, expectedPageUrl, expectedProviderFingerprint, expectedProfileGeneration}`, `QUICK_TRANSLATE.translationStyle`), `StreamEvent` (`BATCH_PROGRESS.markupFormat`), `StreamDonePayload.translationMarkupFormats`
  - `makeTranslationCacheProfile(provider, style = 'standard'): string` in `src/shared/utils/url.ts`
  - `parseSafeInlineMarkup(text, { enableHighlights?, streaming? }): InlineToken[]` and `stripSafeInlineMarkup(text, { enableHighlights? }): string` in `src/shared/utils/inline-markup.ts`
  - `isTranslatableProseText(text, { minChars?, minLatin? }?): boolean` in `src/shared/utils/text.ts`
  - `sanitizeUntrustedText` (backtick-aware `[[hl]]` escaping) + style-aware `buildSectionedBatchMessages`, `buildBilingualBatchMessages`, `buildQuickTranslateMessages` in `src/llm/prompts.ts`
  - `stripQuickTranslateWrappers(raw, { streaming }): string` + hardened `parseBatchTranslations` (`F-003`/`F-009`/`F-014`) in `src/shared/utils/stream-parser.ts`

- [ ] **Step 1: Write failing unit tests**
  - Create `tests/shared/inline-markup.test.ts` covering: `**bold**`, `[[hl]]...[[/hl]]`, 1-level nesting (`**[[hl]]...[[/hl]]**` and `[[hl]]**...**[[/hl]]`), literal repeated equality operators (`a == b && c == d`, `x==1 && y==2`, `===`), reversible escapes (`\[[hl]]`, `\[[/hl]]`, `\\[[hl]]`), opaque backtick code spans (`` `[[hl]]foo[[/hl]]` ``), streaming partial-tag tail suppression + active open highlight, final orphaned tag stripping, legacy `enableHighlights: false` preserving literal `[[hl]]example[[/hl]]`, HTML injection string stayed literal, and `stripSafeInlineMarkup`.
  - Extend `tests/llm/prompts.test.ts` covering: `standard` vs `concise` prompt instructions, `[[hl]]` guidance, fact/negation/list retention priority, backtick-aware escaping round-trip (outside backticks `[[hl]]` → `\[[hl]]` → literal `[[hl]]`; inside backticks `` `[[hl]]` `` stays unescaped → literal `` `[[hl]]` ``), `<untrusted_*>` boundaries preserved.
  - Extend `tests/shared/stream-parser.test.ts` covering: `F-003`/`F-009` repeated unindented `2.` rejected both with and without blank lines; `F-014` `expectedCount === 1` strips `[1] ` only (preserving `1. First item`); `F-004`/`F-010` `stripQuickTranslateWrappers` suppressing leading & trailing closed/unclosed `<untrusted_title>`/`<untrusted_context>` and partial tags while preserving clean prose before AND after closed echoes across chunk boundaries.

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `pnpm vitest run tests/shared/inline-markup.test.ts tests/llm/prompts.test.ts tests/shared/stream-parser.test.ts`
  - Expected: FAIL (missing `inline-markup.ts`, missing `stripQuickTranslateWrappers`, failing new assertions).

- [ ] **Step 3: Implement Task 1 modules**
  - Update `src/shared/types/settings.ts`, `src/shared/types/messages.ts`, `src/shared/utils/url.ts`, `src/shared/utils/text.ts`.
  - Create `src/shared/utils/inline-markup.ts` with a single linear scanner (no backtracking regexes).
  - Update `src/llm/prompts.ts` and `src/shared/utils/stream-parser.ts`.

- [ ] **Step 4: Run tests to verify Task 1 passes**
  - Run: `pnpm vitest run tests/shared/inline-markup.test.ts tests/llm/prompts.test.ts tests/shared/stream-parser.test.ts tests/shared/url.test.ts tests/shared/text.test.ts`
  - Expected: PASS (all green).

---

### Task 2: Storage, Profile Publication Ordering, & Background Handlers (`router.ts`, `stream-handler.ts`, `batch-cache.ts`)

**Files:**
- Modify: `src/storage/db.ts`
- Modify: `src/storage/settings-store.ts`
- Modify: `src/storage/page-state-repo.ts`
- Modify: `src/background/batch-cache.ts`
- Modify: `src/background/router.ts`
- Modify: `src/background/stream-handler.ts`
- Modify: `src/background/index.ts`
- Modify: `src/shared/messaging.ts`
- Modify: `tests/storage/page-state-repo.test.ts`
- Modify: `tests/background/router.test.ts`
- Modify: `tests/background/stream-handler.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `makeTranslationCacheProfile`, `stripQuickTranslateWrappers`, style-aware prompts.
- Produces:
  - DB v3 optional fields on `TranslationCacheEntry` (`markupFormat?: 'v1-hl'`), `PageTranslationState` (`styleBuckets?: Partial<Record<TranslationStyle, StyleCacheBucket>>`), `CacheMetaRecord` (`clearedEpochsByUrlAndStyle`, `evictedClearedStyleEpochWatermark`, `activeProfileFingerprint`, `activeProfileGeneration`).
  - `settings-store.ts`: `setTranslationStyle`, `setHighlightKeyPoints`, `runSerializedProfileOp<T>`, automatic `profileGeneration` bump on effective profile change + best-effort `cacheMeta` mirror.
  - `page-state-repo.ts`: `reconcileActiveProfileMetaFromCommitted`, shared `readStyleBucket`, `getCacheEpochSnapshot(rawUrl, style)`, `getPageTranslationState(rawUrl, activeProvider)`, `getPageScopedCachedTranslations` (returning `markupFormats`), `savePageTranslationState` (with generation/profile fencing & real-provider bucket reset), `commitBatchTranslationsAtomic` (per-style bucket write + generation/style-epoch fencing + `markupFormat: 'v1-hl'`), `clearPageTranslationCache` (provider/style/generation-scoped clear with `aborted` flag + inactive-style shared-key preservation).
  - `batch-cache.ts`: `prepareBatchTranslation` (serialized admission validation of `expectedPageUrl`, `expectedProviderFingerprint`, `expectedProfileGeneration` before returning) & `commitBatchCache` (serialized re-read + reconcile + commit).
  - `router.ts`, `stream-handler.ts`, `index.ts`, `messaging.ts`: end-to-end `markupFormat` / `translationMarkupFormats`, `SET_TRANSLATION_STYLE`, `SET_HIGHLIGHT_KEY_POINTS`, scoped `CLEAR_PAGE_TRANSLATION_CACHE` (`PAGE_MISMATCH` / `PROFILE_MISMATCH`), `SAVE_PAGE_TRANSLATION_STATE` fencing, `QUICK_TRANSLATE` style & unified `stripQuickTranslateWrappers`.

- [ ] **Step 1: Write failing storage & background tests**
  - In `tests/storage/page-state-repo.test.ts`:
    - Collision-free namespace test (`model-a` concise vs `model-a|style:concise` standard across `openai-compatible`, `anthropic`, `gemini`).
    - Seeded pre-feature DB v3 row (cached entry + `pageOverrides`, no `styleBuckets`, no `markupFormat`): verifies BOTH `getPageTranslationState` AND `getPageScopedCachedTranslations(restrictToPageKeys: true)` restore all entries/overrides with `markupFormats[i] === undefined`.
    - `standard (with override) → concise → standard` round-trip + `maxCacheEntries: 2` LRU eviction test (`F-016`): surviving entries & `pageOverrides` reuse at 0 tokens, evicted inactive entry is excluded from `liveCacheCount` and misses cleanly; Page B's inactive `standard` bucket protects shared keys when Page A clears `standard`.
    - Real provider switch (Provider A → Provider B) drops old-provider `styleBuckets` in both `savePageTranslationState` and `commitBatchTranslationsAtomic`.
    - Style-scoped clear (`concise` clear keeps `standard` bucket/overrides; clearing absent `concise` bucket fences pre-clear `concise` batches without disturbing `standard`; mismatched generation/provider aborts with `aborted: true`).
  - In `tests/background/router.test.ts` & `tests/background/stream-handler.test.ts`:
    - `SET_TRANSLATION_STYLE` / `SET_HIGHLIGHT_KEY_POINTS` atomic writes & monotonic `profileGeneration`; best-effort IDB mirror error after committed storage write does not fail `SET_TRANSLATION_STYLE`.
    - `F-004` publication-gap test (paused `A` commit cannot commit during/after `A → B` publication), interrupted-mirror `A → B → A` test (`gen 1` rejected after `gen 3` reconciliation), paused `SAVE_PAGE_TRANSLATION_STATE` from old provider/generation rejected.
    - `F-005` delayed clear across `standard → concise → standard` fails `PROFILE_MISMATCH`; delayed scoped clear from page X on page Y fails `PAGE_MISMATCH` (existing unscoped clear test still passes); delayed `bypassCache: true` stream batch across `A → B → A` rejected BEFORE any LLM fetch runs.
    - `F-008` legacy DB v3 entry streams `markupFormat: undefined` in `BATCH_PROGRESS` and `DONE.translationMarkupFormats`; live translation streams `markupFormat: 'v1-hl'`.
    - `F-004`/`F-010` `QUICK_TRANSLATE` forwards `translationStyle` and suppresses trailing/unclosed metadata while preserving prose before and after closed echoes in both `DELTA` and `DONE`.

- [ ] **Step 2: Run storage & background tests to verify they fail**
  - Run: `pnpm vitest run tests/storage/page-state-repo.test.ts tests/background/router.test.ts tests/background/stream-handler.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement Task 2 storage & background changes**
  - Implement changes in `src/storage/db.ts`, `src/storage/settings-store.ts`, `src/storage/page-state-repo.ts`, `src/background/batch-cache.ts`, `src/background/router.ts`, `src/background/stream-handler.ts`, `src/background/index.ts`, and `src/shared/messaging.ts`.

- [ ] **Step 4: Run storage & background tests to verify Task 2 passes**
  - Run: `pnpm vitest run tests/storage/ tests/background/`
  - Expected: PASS (all green).

---

### Task 3: Content Translation Engine — Coverage, Control Preservation, Phrasing Nesting, Highlight Rendering, & Session Controls

**Files:**
- Modify: `src/content/bilingual-translator.ts`
- Modify: `src/content/styles/page-markers.css`
- Modify: `src/content/index.ts`
- Modify: `tests/content/bilingual-translator.test.ts`

**Interfaces:**
- Consumes: Task 1 `parseSafeInlineMarkup`, `isTranslatableProseText`, `TranslationStyle`; Task 2 `openBgStream` `markupFormat` & `translationMarkupFormats` & scoped `TRANSLATE_BATCH` intent fields.
- Produces:
  - `BilingualTranslator` constructor options: `translationStyle?: TranslationStyle`, `highlightKeyPoints?: boolean`.
  - `BilingualTranslator` methods: `setTranslationStyle(style: TranslationStyle, options?: { allowLiveFromCacheOnly?: boolean })`, `setHighlightKeyPoints(enabled: boolean)`, `retranslateCurrentPage(targetMode: 'bilingual' | 'chinese', intent?: ForcedRetranslateIntent)`.
  - `TranslateBatchOptions` carrying `translationStyle`, `expectedPageUrl`, `expectedProviderFingerprint`, `expectedProfileGeneration`, and `BatchProgress` callback receiving `markupFormat`.
  - Highlight CSS (`mark.lr-key-highlight` + `[data-lr-highlights="off"]`) in `src/content/styles/page-markers.css`.

- [ ] **Step 1: Write failing `BilingualTranslator` tests**
  - Update `<div id="short-div">` fixture in `tests/content/bilingual-translator.test.ts` to test a genuinely non-prose UI badge (`OK 12` / `v2.1`) and add positive coverage tests for: 14–22 char English divs, `<aside>`, `<form>` prose/labels, `<summary>`, `<summary><h2>Overview</h2></summary>`, `<dt>`, `<figcaption>`, `<legend>`, and leaf `<div>` with inline glossary `<button>`.
  - Add dominant-`<main>` tests (`F-006`): main-less page with two 45-char direct `<body>` `<p>`s translates both; dominant `main` / `[role="main"]` keeps `<main>`, keeps single short `<aside>`/`<form>` heading (`Question 2`), and still skips standalone generic `<div class="promo-widget"><p>Short unrelated widget copy.</p></div>`.
  - Add effective form-control & bidirectional mutation tests (`F-007`): excludes `<p>...<button>Submit</button></p>` inside `<form>` (omitted type) and `<button form="f1">Go</button>` (omitted type); keeps inline non-submit `<button>` visible/bilingual in Chinese mode; mutating `<button type="button">` → `type="submit"` OR adding `form="f1"` to omitted-type `<button>` routes to tracked ancestor and removes block; explicit `<button type="button">` stays eligible even with `form="f1"`; mutating `<button type="submit">` → `type="button"` triggers discovery; adding/removing empty `<button aria-label="Info">` inside an already-translated Chinese-mode `<p>` toggles bilingual/Chinese visibility with unchanged prose text.
  - Add phrasing nesting tests (`F-013`): `<summary>`, `<summary><h2>Overview</h2></summary>`, `<legend>`, `<label for="x">` render `<span class="lr-bilingual-block">` (valid phrasing, never `<div>` inside `<summary>`/`<legend>`), and clicking translated text toggles `<details>` / activates `<input id="x">` in both bilingual and Chinese modes.
  - Add highlight rendering & provenance tests (`F-008`): renders `<mark class="lr-key-highlight">` via DOM nodes (zero `innerHTML`), toggles `data-lr-highlights="on" | "off"` at 0 LLM calls, preserves literal `[[hl]]legacy[[/hl]]` across BOTH first cache hit AND second paragraph hitting in-memory cache (`markupFormat: undefined`).
  - Add passive `cache-only` style switch test (`F-003`): `setTranslationStyle('concise', { allowLiveFromCacheOnly: false })` stays cache-only (0 LLM calls) and recalculates `uncachedCount`; `allowLiveFromCacheOnly: true` upgrades to live even when style already matches; `retranslateCurrentPage` forwards captured intent (`expectedPageUrl`, `expectedProviderFingerprint`, `translationStyle`, `expectedProfileGeneration`) on forced batches (`F-005`).
  - Add prerequisite edge-case tests: `F-009` (viewport rect of hidden Chinese source via sibling block), `F-015` (named CSS grid lines `[main-start] 1fr [main-end]`), `F-016` (deferred offscreen forced-retranslation keeps `bypassElements`), `F-017`/`F-011` (`A → empty → A` full recovery).

- [ ] **Step 2: Run translator tests to verify they fail**
  - Run: `pnpm vitest run tests/content/bilingual-translator.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement Task 3 translator, CSS, and content bootstrap changes**
  - Update `src/content/bilingual-translator.ts`, `src/content/styles/page-markers.css`, and `src/content/index.ts`.

- [ ] **Step 4: Run translator tests to verify Task 3 passes**
  - Run: `pnpm vitest run tests/content/bilingual-translator.test.ts`
  - Expected: PASS (all green).

---

### Task 4: UI Surfaces — FloatingDock 3-State Cycle & Trust Contract, ContentApp, DialogBubble, PopupApp, & SettingsView

**Files:**
- Modify: `src/content/components/FloatingDock.tsx`
- Modify: `src/content/components/ContentApp.tsx`
- Modify: `src/content/components/DialogBubble.tsx`
- Modify: `src/content/styles/shadow.css`
- Modify: `src/popup/PopupApp.tsx`
- Modify: `src/popup/popup.css`
- Modify: `src/study/components/SettingsView.tsx`
- Modify: `tests/content/FloatingDock.test.tsx`
- Modify: `tests/content/ContentApp.test.tsx`
- Modify: `tests/content/DialogBubble.test.tsx`
- Modify: `tests/popup/PopupApp.test.tsx`
- Modify: `tests/study/SettingsView.test.tsx`

**Interfaces:**
- Consumes: Task 1–3 RPCs (`SET_TRANSLATION_STYLE`, `SET_HIGHLIGHT_KEY_POINTS`, scoped `CLEAR_PAGE_TRANSLATION_CACHE` / `SAVE_PAGE_TRANSLATION_STATE`), `parseSafeInlineMarkup` / `stripSafeInlineMarkup`, and `BilingualTranslator` style/highlight/forced-intent callbacks.
- Produces: Complete 3-surface UI controls, 3-state dock cycle, full `isTrusted` enforcement across all dock state mutations, committed-first style switching with freshness guards, and plain-text copy in `DialogBubble`.

- [ ] **Step 1: Write failing UI tests across all 5 component test suites**
  - `tests/content/FloatingDock.test.tsx`: 3-state cycle (`off → bilingual → chinese → off`), `简` badge, tooltips, style & highlight controls, and complete `isTrusted` enforcement (`F-014`: untrusted toggle/expander/mode/style/highlight/continue/retranslate/hide, untrusted Escape/outside dismissal, and injected untrusted `pointermove`/`mousemove` during trusted drag all rejected; trusted interactions succeed).
  - `tests/content/ContentApp.test.tsx`: 3-state dock cycle wired end-to-end while `TOGGLE_BILINGUAL` (`Alt+T`) stays 2-state; committed-first local style switch (`F-003`: failed `SET_TRANSLATION_STYLE` starts zero live translation; matching storage-before-RPC upgrades cache-only to live; newer conflicting `gen 3` storage event arriving before `gen 2` dock reply blocks stale live authorization; delayed `GET_SETTINGS` cannot regress newer storage); scoped clear passes `(expectedPageUrl, expectedProviderFingerprint, translationStyle, expectedProfileGeneration)` to clear, retranslate, and save (`F-005`), and aborted clear prevents retranslation.
  - `tests/content/DialogBubble.test.tsx`: `QUICK_TRANSLATE` forwards `translationStyle`, renders `<mark class="lr-key-highlight">` via safe React elements respecting `highlightKeyPoints`, and copies plain text via `stripSafeInlineMarkup` (preserving `a == b && c == d` and escaped literal `[[hl]]`).
  - `tests/popup/PopupApp.test.tsx`: style & highlight controls calling `SET_TRANSLATION_STYLE` / `SET_HIGHLIGHT_KEY_POINTS`, live inbound `chrome.storage.onChanged` updates beating a delayed unrelated dock-visibility RPC response (`F-012`).
  - `tests/study/SettingsView.test.tsx`: `translationStyle` & `highlightKeyPoints` controls, non-clobbering dirty-ref save (omitting untouched fields and never sending `profileGeneration`), live external storage sync.

- [ ] **Step 2: Run UI tests to verify they fail**
  - Run: `pnpm vitest run tests/content/FloatingDock.test.tsx tests/content/ContentApp.test.tsx tests/content/DialogBubble.test.tsx tests/popup/PopupApp.test.tsx tests/study/SettingsView.test.tsx`
  - Expected: FAIL.

- [ ] **Step 3: Implement Task 4 UI changes & CSS**
  - Update `FloatingDock.tsx`, `ContentApp.tsx`, `DialogBubble.tsx`, `shadow.css`, `PopupApp.tsx`, `popup.css`, and `SettingsView.tsx`.

- [ ] **Step 4: Run full verification suite**
  - Run: `pnpm test; if ($LASTEXITCODE -eq 0) { pnpm run typecheck }; if ($LASTEXITCODE -eq 0) { pnpm run build }`
  - Expected: All test files pass, 0 TypeScript errors, clean `dist/` production build.
