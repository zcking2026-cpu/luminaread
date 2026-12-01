# Whole-Block Streaming Translation & Layout Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix TryHackMe inline glossary `<button>` skipped paragraphs and upgrade page translation to whole-section `<<<P1>>>` streaming with persistent IndexedDB LRU caching, safe `**bold**` preservation, and flex/grid-safe typography-inheriting layout integrity.

**Architecture:** Upgrades IndexedDB schema to v2 (`translationCache` LRU store), replaces 4-paragraph non-streaming JSON batching with compact `<<<P1>>>` whole-section streaming over `chrome.runtime.connect` (`BATCH_PROGRESS` events), fixes inline-button filtering in `BilingualTranslator`, and renders `**bold**` highlights safely via DOM nodes while keeping zero `innerHTML` and zero host `TextNode` mutation.

**Tech Stack:** TypeScript 5, React 18, `idb`, Vite 6, Vitest, jsdom, `fake-indexeddb`.

**Spec:** `docs/superpowers/specs/2026-12-01-whole-block-streaming-translation-design.md`

## Global Constraints
- Never mutate host-page original `TextNode`s or remove original elements; never use `innerHTML` / `dangerouslySetInnerHTML`.
- IndexedDB upgrade `v1 -> v2` must preserve existing `words`, `sentences`, and `reviewLogs` stores untouched.
- Default model remains `codex/gpt-6.2-sol` on `http://127.0.0.1:3425/v1` (`fastTranslationProvider: null` by default).
- Zero new npm dependencies.
- Windows git note: always invoke git as `git -c safe.directory=* ...`.

## Review Focus
1. **Inline `<button>` glossary paragraphs vs standalone button toolbars:** `<p>Now that <button>AI</button> is embedded...</p>` MUST be translated, while `<p><button>Open Agent</button></p>` or `<div><button>Submit</button></div>` MUST still be skipped. *(Pinned in Task 2)*
2. **Partial-hit IndexedDB cache remapping:** When a 6-paragraph request has paragraphs 0, 2, 5 cached in IndexedDB, only paragraphs 1, 3, 4 are sent to the LLM (`<<<P1>>>..<<<P3>>>`), and streamed `BATCH_PROGRESS` events remap accurately back to original indices 1, 3, 4 with zero index drift. *(Pinned in Task 1)*
3. **Streamed `<<<P1>>>` marker tolerance & XSS-safe `**bold**` rendering:** Trailing partial `<<<P` fragments never flash in DOM, missing/fenced markers fall back safely on finalize, and `<script>` / HTML inside LLM output renders strictly as escaped text while `**bold**` renders as `<strong>`. *(Pinned in Tasks 1 & 2)*
4. **No premature hiding in `'chinese'` mode while a paragraph is still streaming (`done: false`):** Original English stays visible while `done === false` and hides cleanly the moment that specific paragraph emits `done: true`. *(Pinned in Task 2)*
5. **Flex-row / grid parent layout safety:** Translating a block inside `display: flex; flex-direction: row` or `display: grid` never injects an extra sibling flex/grid column in bilingual mode. *(Pinned in Task 2)*

---

### Task 1: IndexedDB Translation LRU Cache, `<<<P1>>>` Streaming Parser/Prompt, & Streaming `TRANSLATE_BATCH` Handler
**Files:**
- Modify: `src/storage/db.ts`
- Create: `src/storage/translation-cache-repo.ts`
- Modify: `src/shared/types/messages.ts`
- Modify: `src/shared/utils/stream-parser.ts`
- Modify: `src/llm/prompts.ts`
- Modify: `src/background/stream-handler.ts`
- Modify: `src/background/router.ts`
- Test: `tests/storage/translation-cache-repo.test.ts`
- Test: `tests/shared/stream-parser.test.ts`
- Test: `tests/background/stream-handler.test.ts`

### Task 2: Fix Inline Glossary `<button>` Filtering, Whole-Section Streaming `BilingualTranslator`, Safe `**bold**` Rendering, & Flex/Grid Layout Guard
**Files:**
- Modify: `src/content/bilingual-translator.ts`
- Modify: `src/content/styles/page-markers.css`
- Test: `tests/content/bilingual-translator.test.ts`

### Task 3: Wire Streaming `BATCH_PROGRESS` in `messaging.ts` & `src/content/index.ts` + Full Verification & Build
**Files:**
- Modify: `src/shared/messaging.ts`
- Modify: `src/content/index.ts`
- Test: `tests/shared/messaging.test.ts`
