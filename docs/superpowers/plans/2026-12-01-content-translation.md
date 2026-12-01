# Content Translation Enhancement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade LuminaRead's page translation into a 3-state non-destructive system (`原文 | 双语 | 纯中文`) that works cleanly on dark-themed dynamic SPA pages like TryHackMe, add an unobtrusive in-page floating mode switcher pill while active, and add a lightweight non-saving「快速翻译」mode to the selection trigger and Dialog Bubble.

**Architecture:** Extends the existing MV3 Content Script (`BilingualTranslator`, `page-markers.css`, Shadow DOM `ContentApp`/`DialogBubble`/`SelectionTrigger`), Background Service Worker (`stream-handler.ts`), and Toolbar Popup (`PopupApp.tsx`) with zero new runtime dependencies. Pure Chinese mode hides original blocks strictly via CSS data attributes after translation succeeds, never mutating host page text nodes.

**Tech Stack:** TypeScript 5, React 18, Vite 6, Vitest, jsdom, `@testing-library/react`.

**Spec:** `docs/superpowers/specs/2026-12-01-content-translation-design.md`

## Global Constraints

- Never mutate host-page original `TextNode`s or remove original elements (React SPA safe on TryHackMe / GitHub / Notion).
- Never use `chrome.sidePanel` or competitive/gamified UI.
- All LLM calls stay in Background Service Worker via `chrome.runtime.connect` (`openBgStream`) with `AbortController`.
- `QUICK_TRANSLATE` MUST NEVER auto-save to IndexedDB learning records (even when `autoSaveLookups === true`).
- Adaptive typography (`color: inherit`) so bilingual and pure-Chinese translations are crisp on both light and dark websites regardless of OS theme.
- Zero new npm dependencies.

## Review Focus

1. **No vanished paragraphs during loading or error in `'chinese'` mode:** Original English blocks stay visible until translation succeeds; loading or failed paragraphs never receive `data-lr-hidden-source` / `data-lr-hidden-nested`. *(Pinned in Task 2)*
2. **Zero DOM residue and zero extra LLM calls across mode switches (`off` ↔ `bilingual` ↔ `chinese`):** Repeatedly switching modes leaves zero stale `data-lr-hidden-*` attributes on `off`, keeps `<li>`/`<td>` HTML nesting valid, and reuses the in-memory page cache. *(Pinned in Task 2)*
3. **Short headings & dynamic SPA task expansion (TryHackMe):** Headings like `"Your Objective"` (`h1`-`h6` with `>= 3` Latin letters) are translated, and paragraphs inserted dynamically after enabling translation are automatically discovered via `MutationObserver` without infinite re-scan loops. *(Pinned in Task 2)*
4. **Quick Translate never pollutes IndexedDB notebook:** `QUICK_TRANSLATE` streams via `fastTranslationProvider ?? primaryProvider`, never writes to `words`/`sentences`, and hides the notebook save button in `DialogBubble`. *(Pinned in Tasks 1 & 3)*
5. **`MutationObserver` self-mutation guard:** Inserting `.lr-bilingual-block` elements does not trigger recursive `MutationObserver` translation loops or duplicate blocks. *(Pinned in Task 2)*

---

### Task 1: Shared Types, Settings Preference, & `QUICK_TRANSLATE` Backend Streaming

**Files:**
- Modify: `src/shared/types/messages.ts`
- Modify: `src/shared/types/settings.ts`
- Modify: `src/llm/prompts.ts`
- Modify: `src/background/stream-handler.ts`
- Test: `tests/llm/prompts.test.ts`
- Test: `tests/background/stream-handler.test.ts`

**Interfaces:**
- Consumes: `src/llm/client.ts`, `src/storage/settings-store.ts`.
- Produces:
  - `src/shared/types/messages.ts`: `PageTranslationMode = 'off' | 'bilingual' | 'chinese'`, `ContentCommand` adds `{ type: 'SET_TRANSLATION_MODE'; mode: PageTranslationMode }`, `PageStateResponse` includes `translationMode: PageTranslationMode` (keeping `bilingualEnabled: boolean` derived for compatibility), `StreamRequest` adds `{ kind: 'QUICK_TRANSLATE'; text: string; paragraph: string; sourceTitle: string }`.
  - `src/shared/types/settings.ts`: `Settings.preferredTranslationMode: 'bilingual' | 'chinese'` (default `'bilingual'`).
  - `src/llm/prompts.ts`: `buildQuickTranslateMessages(params: { text: string; paragraph: string; sourceTitle: string }): LlmMessage[]`.
  - `src/background/stream-handler.ts`: handles `QUICK_TRANSLATE` using `settings.fastTranslationProvider ?? settings.primaryProvider`, streaming `DELTA` prose and `DONE` with zero IndexedDB writes.

- [ ] **Step 1: Write failing tests**
  Add to `tests/llm/prompts.test.ts`: verify `buildQuickTranslateMessages` includes `text`, `paragraph`, and auto-direction instruction (English→Chinese / Chinese→English) with clean translation output only.
  Add to `tests/background/stream-handler.test.ts`: verify `QUICK_TRANSLATE` streams deltas using `fastTranslationProvider ?? primaryProvider`, emits `DONE`, and writes **0** entries to `listWords()` and `listSentences()` even when `autoSaveLookups: true`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/llm/prompts.test.ts tests/background/stream-handler.test.ts`
  Expected: FAIL (`buildQuickTranslateMessages` missing / `QUICK_TRANSLATE` unhandled).

- [ ] **Step 3: Implement shared types, `buildQuickTranslateMessages`, and `QUICK_TRANSLATE` handler**
  Update `messages.ts`, `settings.ts`, `prompts.ts`, and `stream-handler.ts`.

- [ ] **Step 4: Run full test suite & typecheck**
  Run: `pnpm test && pnpm run typecheck`
  Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit**
  ```bash
  git -c safe.directory=* add src/shared/types/ src/llm/prompts.ts src/background/stream-handler.ts tests/llm/prompts.test.ts tests/background/stream-handler.test.ts
  git -c safe.directory=* commit -m "feat: add PageTranslationMode types and non-saving QUICK_TRANSLATE backend stream"
  ```

---

### Task 2: 3-State Non-Destructive Page Translator, Adaptive Dark-Site CSS, Short Headings, & SPA `MutationObserver`

**Files:**
- Modify: `src/content/bilingual-translator.ts`
- Modify: `src/content/styles/page-markers.css`
- Test: `tests/content/bilingual-translator.test.ts`

**Interfaces:**
- Consumes: `PageTranslationMode` from `src/shared/types/messages.ts`, `isEnglishText` from `src/shared/utils/text.ts`.
- Produces:
  - `BilingualTranslator`: `setMode(mode: PageTranslationMode): void`, `getMode(): PageTranslationMode`, `toggle(preferred?: 'bilingual' | 'chinese'): PageTranslationMode`, `isEnabled(): boolean` (returns `mode !== 'off'`), `enable(): void` (delegates to `setMode('bilingual')`), `disable(): void` (delegates to `setMode('off')`).

- [ ] **Step 1: Write failing tests in `tests/content/bilingual-translator.test.ts`**
  Test cases covering Review Focus #1, #2, #3, #5:
  1. `setMode('chinese')` translates short English headings (`<h2>Your Objective</h2>`, `<h2>How to Approach It</h2>`) and paragraphs; while in-flight (`loading`), `data-lr-hidden-source` is NOT set; once resolved, `<p>`/`<h2>` get `data-lr-hidden-source="true"`, `<li>`/`<td>` get `data-lr-hidden-nested="true"`, and `.lr-bilingual-block` gets `data-lr-mode="chinese"` (plus `data-lr-tag="h2"` for headings).
  2. Failed translation leaves original English element visible (no `data-lr-hidden-source`).
  3. Switching `'chinese'` → `'bilingual'` removes `data-lr-hidden-*` and switches blocks to `data-lr-mode="bilingual"` with **0** extra `translateBatch` calls; switching to `'off'` removes all `.lr-bilingual-block` and clears all `data-lr-hidden-*` attributes cleanly.
  4. Dynamically appending a new `<div class="task-panel"><p>New dynamic TryHackMe task paragraph.</p></div>` after `setMode('chinese')` is picked up by `MutationObserver` and translated automatically, while inserting `.lr-bilingual-block` itself does not trigger duplicate blocks or extra batches.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test tests/content/bilingual-translator.test.ts`
  Expected: FAIL (`setMode` not defined / short headings skipped / dynamic block missed).

- [ ] **Step 3: Implement 3-state `BilingualTranslator` and adaptive `page-markers.css`**
  - In `bilingual-translator.ts`:
    - `isTranslatableHeading(el, text)`: for `H1`–`H6`, accepts `>= 3` Latin letters and Latin >= 50% of total letters (so `"Your Objective"` translates cleanly).
    - Leaf `div` support: also allow leaf `div` blocks containing direct text nodes (`text.length >= 25` and `isEnglishText(text)` and no child block elements), while excluding `nav, header, footer, aside, pre, code, script, style, noscript, svg, button, form, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block`.
    - Attach a debounced `MutationObserver` (`childList: true, subtree: true`) on `document.body` while `mode !== 'off'`, ignoring mutations whose added nodes are solely `.lr-bilingual-block` or inside `#luminaread-root`.
    - Apply/clear `data-lr-hidden-source="true"` (normal blocks) and `data-lr-hidden-nested="true"` (`LI`/`TD`/`TH`/`DD`) strictly when `mode === 'chinese'` AND block is neither loading nor error.
  - In `page-markers.css`:
    - `.lr-bilingual-block` uses `color: inherit` (bilingual `opacity: 0.84`; chinese `opacity: 1`, `border-left: none`, `padding: 0`, `background: transparent`, `font-size: inherit`, heading scale rules for `[data-lr-tag="h1".."h6"]`).
    - `[data-lr-hidden-source="true"] { display: none !important; }`
    - `[data-lr-hidden-nested="true"] { font-size: 0 !important; line-height: 0 !important; }`, `[data-lr-hidden-nested="true"] > :not(.lr-bilingual-block) { display: none !important; }`, `[data-lr-hidden-nested="true"] > .lr-bilingual-block { font-size: 1rem; line-height: 1.65; }`.

- [ ] **Step 4: Run full test suite & typecheck**
  Run: `pnpm test && pnpm run typecheck`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git -c safe.directory=* add src/content/bilingual-translator.ts src/content/styles/page-markers.css tests/content/bilingual-translator.test.ts
  git -c safe.directory=* commit -m "feat: add 3-state non-destructive page translation, adaptive dark-site styles, and SPA observer"
  ```

---

### Task 3: In-Page Floating Mode Pill, Bubble「快速翻译」Mode, & Popup 3-State Selector

**Files:**
- Modify: `src/content/components/SelectionTrigger.tsx`
- Modify: `src/content/components/DialogBubble.tsx`
- Modify: `src/content/components/ContentApp.tsx`
- Modify: `src/content/index.ts`
- Modify: `src/content/styles/shadow.css`
- Modify: `src/popup/PopupApp.tsx`
- Modify: `src/popup/popup.css`
- Test: `tests/content/DialogBubble.test.tsx`
- Test: `tests/content/ContentApp.test.tsx`
- Test: `tests/popup/PopupApp.test.tsx`

**Interfaces:**
- Consumes: `PageTranslationMode`, `QUICK_TRANSLATE`, `BilingualTranslator.setMode/getMode`, `Settings.preferredTranslationMode`.
- Produces:
  - `SelectionTrigger`: two compact buttons (`精读` -> `onActivate()`, `翻译` -> `onQuickTranslate()`).
  - `DialogBubble`: `BubbleMode = 'word' | 'sentence' | 'translate' | 'free'`; `快速翻译` mode streams `QUICK_TRANSLATE`, hides save button, renders clean copyable translation + one-click「复制译文」button.
  - `ContentApp`: unobtrusive bottom-right Shadow DOM pill (`纯中文 | 双语 | 原文`) shown ONLY when `translationMode !== 'off'`, wired to `SET_TRANSLATION_MODE` and `TOGGLE_BILINGUAL`.
  - `PopupApp`: 3-segment page translation bar (`原文 | 双语 | 纯中文`) sending `SET_TRANSLATION_MODE` and saving `preferredTranslationMode`.

- [ ] **Step 1: Write failing tests**
  - `tests/content/DialogBubble.test.tsx`: `initialMode="translate"` sends `QUICK_TRANSLATE`, renders streamed Chinese translation +「复制译文」button, does NOT render `+ 收录` / `已收录 ✓`, and never calls `onSaveWordSense` or `onSaveSentence`.
  - `tests/content/ContentApp.test.tsx`: receiving `SET_TRANSLATION_MODE` with `'chinese'` reveals the floating corner pill (`纯中文 | 双语 | 原文`), and clicking `原文` resets mode to `'off'` and hides the pill.
  - `tests/popup/PopupApp.test.tsx`: clicking `纯中文` sends `{ type: 'SET_TRANSLATION_MODE', mode: 'chinese' }` to active tab and saves `preferredTranslationMode: 'chinese'`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/content/DialogBubble.test.tsx tests/content/ContentApp.test.tsx tests/popup/PopupApp.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement UI updates across `SelectionTrigger`, `DialogBubble`, `ContentApp`, `content/index.ts`, `shadow.css`, `PopupApp`, and `popup.css`**
  Keep floating corner pill calm, semi-translucent warm paper/ink matching Shadow DOM tokens (`bottom: 18px; right: 18px`), zero nagging badges.

- [ ] **Step 4: Full Verification Suite & Build**
  Run: `pnpm test && pnpm run typecheck && pnpm run build`
  Expected: 100% tests PASS, 0 TS errors, fresh `dist/` built cleanly.

- [ ] **Step 5: Commit**
  ```bash
  git -c safe.directory=* add src/ tests/
  git -c safe.directory=* commit -m "feat: add quick-translate bubble mode, floating translation pill, and popup 3-state selector"
  ```
