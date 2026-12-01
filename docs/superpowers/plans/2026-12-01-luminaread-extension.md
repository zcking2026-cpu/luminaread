# LuminaRead — 英语学习向 AI 页面翻译插件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Manifest V3 Chrome/Edge browser extension for personal local sideloading that combines on-demand bilingual page translation, a keyboard-shortcut-triggered in-page Shadow DOM Dialog Bubble (contextual word guidance, complex sentence dissection/extension, follow-up chat), local IndexedDB learning records (multi-sense words + sentences + MD/JSON export), and calm non-competitive puzzle consolidation (zero-LLM in-page word re-encounters with similar-meaning choices + AI-generated complex sentence thinking puzzles), with first-class support for local OpenAI-compatible gateways such as Magpie (`sol6.2`).

**Architecture:** TypeScript + React + Vite MV3 extension built via a deterministic 3-target Vite build script (`dist/popup.html`, `dist/study.html`, ESM `dist/background.js`, self-contained IIFE `dist/content.js`). All injected in-page UI renders inside an isolated Shadow DOM (never using `chrome.sidePanel`), all LLM HTTP/SSE calls and IndexedDB writes from content scripts proxy through the Background Service Worker (using `chrome.runtime.connect` ports for streaming + `AbortController`, and `declarativeNetRequest` dynamic rules to strip `Origin` headers on local endpoints).

**Tech Stack:** TypeScript 5, React 18, Vite 6, `idb`, `lucide-react`, Vitest, jsdom, `@testing-library/react`, `fake-indexeddb`, `pnpm` (Node 24+).

**Spec:** `docs/superpowers/specs/2026-12-01-english-learning-translator-design.md`

## Global Constraints

- Platform: Desktop Chrome / Edge Manifest V3 for personal Developer Mode sideloading (`pnpm run build` outputs loadable `dist/`).
- No `chrome.sidePanel`: never declare `sidePanel` permission or `side_panel` manifest key.
- Calm non-competitive UX: zero countdown timers, zero combo counters, zero HP bars, zero score penalties, zero nagging red badge counts.
- Default bilingual translation OFF on page load; viewport-lazy via `IntersectionObserver`; in-memory page cache on toggle off/on.
- All LLM network calls execute exclusively in the Background Service Worker via `chrome.runtime.connect` (streaming) or `chrome.runtime.sendMessage` (non-streaming); API keys never enter content scripts or host DOM.
- Static `host_permissions: ["http://*/*", "https://*/*"]` + `declarativeNetRequestWithHostAccess` dynamic rules stripping `Origin` on configured local/custom hosts (default ON for `localhost`/`127.0.0.1`/local custom endpoints).
- OpenAI-compatible adapter allows empty/omitted `apiKey` (first-class support for local Magpie `sol6.2` and Ollama).
- Shortcuts managed strictly via Chrome `chrome.commands` (default `Alt+Q` dialog bubble, `Alt+T` bilingual toggle); Settings displays live bindings read-only via `chrome.commands.getAll()` + link to `chrome://extensions/shortcuts`.
- Zero LLM calls during page load, word re-encounter scanning, or opening the basic word re-encounter puzzle bubble (similar-meaning distractors are pre-generated during initial word lookup).
- All rendered LLM content must be sanitized (React text/structured rendering only; never `dangerouslySetInnerHTML` on LLM output).
- On Windows, run `pnpm install` / `pnpm add` outside sandbox (`BypassSandbox: true`); run `pnpm run`, `pnpm test`, `pnpm exec` inside sandbox.

## Review Focus

1. **Local Magpie (`sol6.2`) / Ollama `Origin` 403 & blank API key:** Requests with empty `apiKey` must omit the `Authorization` header cleanly, and saving a local/custom provider with `stripOriginHeader: true` must register a `declarativeNetRequest` dynamic rule removing `Origin` for that exact host. *(Pinned in Tasks 3 & 4)*
2. **Malformed or truncated LLM output from local models:** Markdown code-fenced JSON, missing optional keys, or mid-stream truncation must never crash the parser or blank the Dialog Bubble; partial prose remains visible with safe structured fallback and retry. *(Pinned in Tasks 3 & 6)*
3. **Host-page DOM safety during scanning and bilingual toggling:** Word scanning must never mutate `<code>`, `<pre>`, `<input>`, `<textarea>`, `contenteditable`, or `.lr-bilingual-block` / `.lr-encounter-mark` nodes, and caps highlights to first occurrence per lemma + viewport density limit; toggling bilingual translation off removes all injected blocks cleanly and toggling back on serves from page cache with zero LLM calls. *(Pinned in Task 5)*
4. **Multi-sense word deduplication & zero-LLM re-encounter resolution:** Repeat lookup with identical `(lemma, sourceUrl, originalSentence)` updates in place rather than duplicating, while a new article appends a `WordSense`; clicking a multi-sense word on a 3rd page picks the most-due sense with zero LLM calls, lets the user switch between saved senses, and only stops scanning the lemma once every sense is mastered/muted or the word is muted. *(Pinned in Tasks 2 & 7)*
5. **Restricted pages (`chrome://`, `edge://`, Web Store) & stream abort on bubble close:** Dispatching commands or popup actions on restricted pages fails gracefully with a calm notice while keeping "安静书房" accessible; closing the Dialog Bubble mid-stream disconnects the port and triggers `AbortController.abort()` in the Service Worker immediately. *(Pinned in Tasks 4 & 8)*

---

## File Map

| Area | Files | Responsibility |
| :--- | :--- | :--- |
| Build & Manifest | `package.json`, `tsconfig.json`, `vitest.config.ts`, `scripts/build.mjs`, `public/manifest.json`, `public/icons/*.png`, `popup.html`, `study.html` | Toolchain, MV3 manifest, 3-target Vite bundler -> `dist/` |
| Shared Domain | `src/shared/types/{models,settings,messages,puzzle}.ts`, `src/shared/utils/{mastery,text,export,stream-parser}.ts`, `src/shared/messaging.ts` | All cross-context TypeScript contracts, Chrome runtime messaging/port client, mastery curves, text helpers, MD/JSON export, tolerant streaming parser |
| Storage | `src/storage/{db,word-repo,sentence-repo,review-log-repo,settings-store}.ts` | IndexedDB repositories (multi-sense `words`, `sentences`, `reviewLogs`) + `chrome.storage.local` settings |
| LLM Layer | `src/llm/{types,prompts,client}.ts`, `src/llm/adapters/{openai-compatible,gemini,anthropic}.ts` | Provider adapters (SSE streaming, optional blank key, `/models`), prompt builders, error classification |
| Background SW | `src/background/{dnr,router,stream-handler,index}.ts` | DNR Origin-strip rules, runtime RPC router, streaming port handler with abort + auto-save, `chrome.commands` dispatcher |
| Content Core | `src/content/{selection,bilingual-translator,word-scanner,index}.ts`, `src/content/styles/{shadow,page-markers}.css` | Selection/context capture, lazy bilingual injector, zero-LLM word scanner, Shadow DOM mount |
| Content UI | `src/content/components/{SelectionTrigger,DialogBubble,WordCard,SentenceCard,WordEncounterBubble,ContentApp}.tsx` | Draggable/pinnable Dialog Bubble, follow-up chat, untimed 4-choice word re-encounter puzzle |
| Popup | `src/popup/{PopupApp,index}.tsx`, `src/popup/popup.css` | Compact toolbar switchboard (bilingual toggle, DND, counts, Quiet Study launcher) |
| Quiet Study | `src/study/components/{StudyNav,SettingsView,NotebookView,PuzzleStudio,StudyApp}.tsx`, `src/study/styles/study.css`, `src/study/index.tsx` | Full-tab Quiet Study: Settings (Magpie `sol6.2` preset), Learning Notebook, AI Sentence Puzzle Studio |

---

### Task 1: Project Scaffolding, MV3 Build Pipeline, & Shared Core Utilities

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `scripts/build.mjs`
- Create: `public/manifest.json`
- Create: `public/icons/icon-16.png`, `public/icons/icon-32.png`, `public/icons/icon-48.png`, `public/icons/icon-128.png`
- Create: `popup.html`, `study.html`
- Create: `src/shared/types/models.ts`
- Create: `src/shared/types/settings.ts`
- Create: `src/shared/types/messages.ts`
- Create: `src/shared/types/puzzle.ts`
- Create: `src/shared/utils/mastery.ts`
- Create: `src/shared/utils/text.ts`
- Test: `tests/shared/mastery.test.ts`
- Test: `tests/shared/text.test.ts`

**Interfaces:**
- Consumes: none (foundation task).
- Produces:
  - `src/shared/types/models.ts`: `FollowUpMessage`, `Distractor`, `WordSense`, `WordEntry`, `ClauseNode`, `SentenceDissection`, `SentencePattern`, `SentenceExample`, `SentenceExtensions`, `SentenceEntry`, `ReviewLog`
  - `src/shared/types/settings.ts`: `ProviderType` (`'openai-compatible' | 'gemini' | 'anthropic'`), `ProviderConfig` (`{ id, name, type, baseUrl, apiKey, model, stripOriginHeader }`), `Settings`, `DEFAULT_SETTINGS`, `PROVIDER_PRESETS` (first preset: `'local-magpie'` with `baseUrl: 'http://127.0.0.1:8000/v1'`, `apiKey: ''`, `model: 'sol6.2'`, `stripOriginHeader: true`)
  - `src/shared/types/messages.ts`: `RuntimeRequest` / `RuntimeResponse` discriminated union, `StreamRequest` / `StreamEvent` discriminated union, `ContentCommand` (`'OPEN_DIALOG_BUBBLE' | 'TOGGLE_BILINGUAL' | 'GET_PAGE_STATE' | 'REFRESH_WORD_SCAN'`)
  - `src/shared/types/puzzle.ts`: `PuzzleType` (`'structure' | 'nuance' | 'pivot'`), `PuzzleOption`, `SentencePuzzle`, `WordEncounterChoice`
  - `src/shared/utils/mastery.ts`: `MASTERY_MAX = 4`, `MASTERY_COOLDOWNS_MS: readonly number[]`, `advanceMastery(level: number, now?: number): { masteryLevel: number; nextEligibleAt: number | null }`, `isSenseDue(sense: WordSense, now?: number): boolean`, `selectDueSense(word: WordEntry, now?: number): WordSense | null`, `isWordDue(word: WordEntry, now?: number): boolean`
  - `src/shared/utils/text.ts`: `classifySelection(text: string): 'word' | 'sentence'`, `normalizeLemma(raw: string): string`, `isEnglishText(text: string): boolean`, `truncateContextAround(paragraph: string, target: string, maxChars?: number): string`

- [ ] **Step 1: Initialize git repo and install dependencies**
  Initialize git (`git init`) if `.git` does not exist; create `package.json` with scripts `dev`, `build` (`node scripts/build.mjs`), `test` (`vitest run`), `typecheck` (`tsc --noEmit`); dependencies `react`, `react-dom`, `idb`, `lucide-react`; devDependencies `typescript`, `vite`, `@vitejs/plugin-react`, `@types/react`, `@types/react-dom`, `@types/chrome`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/jest-dom`, `@testing-library/user-event`, `fake-indexeddb`. Run `pnpm install` (on Windows: `BypassSandbox: true`). Create `tsconfig.json`, `vitest.config.ts` (`environment: 'jsdom'`, `globals: true`, path alias `@` -> `src`), minimal `.gitignore` (`node_modules`, `dist`), and generate crisp calm paper-and-ink PNG icons (`16/32/48/128`) in `public/icons/`.

- [ ] **Step 2: Create `public/manifest.json`, `popup.html`, `study.html`, and `scripts/build.mjs`**
  - `public/manifest.json` pins: `manifest_version: 3`, `name: "LuminaRead"`, `permissions: ["storage", "activeTab", "declarativeNetRequestWithHostAccess"]`, `host_permissions: ["http://*/*", "https://*/*"]`, `background: { service_worker: "background.js", type: "module" }`, `action: { default_popup: "popup.html" }`, `content_scripts: [{ matches: ["http://*/*", "https://*/*"], js: ["content.js"], run_at: "document_idle" }]`, `commands`: `open-dialog-bubble` (`Alt+Q`) and `toggle-bilingual` (`Alt+T`). Explicitly NO `sidePanel` / `side_panel`.
  - `scripts/build.mjs` runs 3 programmatic Vite builds into `dist/`: (1) HTML pages (`popup.html`, `study.html`, `emptyOutDir: true`), (2) Background SW (`src/background/index.ts`, ESM single bundle -> `dist/background.js`), (3) Content Script (`src/content/index.ts`, IIFE single bundle -> `dist/content.js`, `cssCodeSplit: false`), plus stub entries if Tasks 4/7/8/10 aren't built yet so `pnpm run build` works from Task 1 onward.

- [ ] **Step 3: Define all shared domain types in `src/shared/types/{models,settings,messages,puzzle}.ts`**
  Implement exact types matching Spec §6.2 & §5.1, including `WordEntry` with unique `lemma` and nested `senses: WordSense[]`, `Settings` with `primaryProvider` defaulting to local Magpie (`sol6.2`, `stripOriginHeader: true`, blank `apiKey`), optional `fastTranslationProvider`, `autoSaveLookups: true`, `showSelectionTrigger: true`, `globalDoNotDisturb: false`, `mutedDomains: []`, `theme: 'system'`, `bilingualStyle: 'subtle'`.

- [ ] **Step 4: Write failing tests for `mastery.ts` and `text.ts`**
  Create `tests/shared/mastery.test.ts`:
  ```ts
  import { describe, it, expect } from 'vitest';
  import { advanceMastery, selectDueSense, isWordDue, MASTERY_COOLDOWNS_MS } from '../../src/shared/utils/mastery';
  import type { WordEntry, WordSense } from '../../src/shared/types/models';

  const makeSense = (overrides: Partial<WordSense> = {}): WordSense => ({
    senseId: 's1', wordForm: 'address', contextMeaning: '处理；解决', nuanceNote: '',
    otherSenses: [], distractors: [], originalSentence: 'We must address this.',
    surroundingParagraph: 'We must address this.', sourceUrl: 'https://a.com', sourceTitle: 'A',
    followUpHistory: [], masteryLevel: 0, encounterCount: 0, muted: false,
    createdAt: 1000, updatedAt: 1000, ...overrides,
  });

  describe('mastery', () => {
    it('advances mastery 0->1 with cooldown and sets nextEligibleAt null at level 4', () => {
      const now = 10_000;
      const step1 = advanceMastery(0, now);
      expect(step1.masteryLevel).toBe(1);
      expect(step1.nextEligibleAt).toBe(now + MASTERY_COOLDOWNS_MS[1]);
      const maxed = advanceMastery(3, now);
      expect(maxed.masteryLevel).toBe(4);
      expect(maxed.nextEligibleAt).toBeNull();
    });

    it('selects earliest-due non-muted sense and marks word not due when all senses mastered or word muted', () => {
      const now = 50_000;
      const word: WordEntry = {
        id: 'w1', lemma: 'address', displayWord: 'address', inflections: ['addressed'],
        muted: false, createdAt: 1000, updatedAt: 1000,
        senses: [
          makeSense({ senseId: 's-mastered', masteryLevel: 4, nextEligibleAt: null }),
          makeSense({ senseId: 's-later', masteryLevel: 2, nextEligibleAt: 40_000 }),
          makeSense({ senseId: 's-earliest', masteryLevel: 1, nextEligibleAt: 20_000 }),
        ],
      };
      expect(selectDueSense(word, now)?.senseId).toBe('s-earliest');
      expect(isWordDue(word, now)).toBe(true);
      expect(isWordDue({ ...word, muted: true }, now)).toBe(false);
      expect(isWordDue({ ...word, senses: [makeSense({ masteryLevel: 4 })] }, now)).toBe(false);
    });
  });
  ```
  Create `tests/shared/text.test.ts`:
  ```ts
  import { describe, it, expect } from 'vitest';
  import { classifySelection, normalizeLemma, isEnglishText, truncateContextAround } from '../../src/shared/utils/text';

  describe('text utils', () => {
    it('classifies 1-3 words without clause punctuation as word, longer or punctuated clauses as sentence', () => {
      expect(classifySelection('nuance')).toBe('word');
      expect(classifySelection('take into account')).toBe('word');
      expect(classifySelection('Although it seemed simple, the argument failed.')).toBe('sentence');
      expect(classifySelection('a phrase with four words')).toBe('sentence');
      expect(classifySelection('wait, what?')).toBe('sentence');
    });

    it('normalizes lemmas and detects English vs Chinese paragraphs', () => {
      expect(normalizeLemma('  "Addressing," ')).toBe('addressing');
      expect(isEnglishText('This paragraph explains how browsers isolate extensions.')).toBe(true);
      expect(isEnglishText('这是一段纯中文内容，不需要翻译。')).toBe(false);
    });

    it('truncates long context centered around the selected target within maxChars', () => {
      const longPara = 'A'.repeat(500) + 'TARGET_PHRASE' + 'B'.repeat(500);
      const ctx = truncateContextAround(longPara, 'TARGET_PHRASE', 200);
      expect(ctx.length).toBeLessThanOrEqual(210);
      expect(ctx).toContain('TARGET_PHRASE');
    });
  });
  ```

- [ ] **Step 5: Run tests to verify failure**
  Run: `pnpm test tests/shared/mastery.test.ts tests/shared/text.test.ts`
  Expected: FAIL (modules not found).

- [ ] **Step 6: Implement `src/shared/utils/mastery.ts` and `src/shared/utils/text.ts`**
  - `MASTERY_COOLDOWNS_MS = [0, 12 * 3600_000, 3 * 86400_000, 10 * 86400_000, Infinity] as const` (0 -> immediate, 1 -> 12h, 2 -> 3d, 3 -> 10d, 4 -> mastered/null).
  - `classifySelection`: trims, splits on whitespace; returns `'word'` iff 1–3 words AND contains no clause punctuation (`[,;:?!.\u3002]`) AND length `<= 40`; otherwise `'sentence'`.
  - `isEnglishText`: returns true when Latin letter count `>= 12` and Latin letters account for `>= 45%` of non-whitespace letters (skips pure CJK/numbers/code-like symbols).

- [ ] **Step 7: Run tests and verify build**
  Run: `pnpm test && pnpm exec tsc --noEmit && pnpm run build`
  Expected: All tests PASS, zero TS errors, `dist/manifest.json`, `dist/background.js`, `dist/content.js`, `dist/popup.html`, `dist/study.html` exist.

- [ ] **Step 8: Commit**
  ```bash
  git add .
  git commit -m "chore: scaffold MV3 extension build, shared types, and core utilities"
  ```

---

### Task 2: Local Storage Layer (IndexedDB Repositories, Settings Store, & Export/Import)

**Files:**
- Create: `src/storage/db.ts`
- Create: `src/storage/word-repo.ts`
- Create: `src/storage/sentence-repo.ts`
- Create: `src/storage/review-log-repo.ts`
- Create: `src/storage/settings-store.ts`
- Create: `src/shared/utils/export.ts`
- Test: `tests/storage/word-repo.test.ts`
- Test: `tests/storage/sentence-repo.test.ts`
- Test: `tests/shared/export.test.ts`

**Interfaces:**
- Consumes: `src/shared/types/{models,settings}.ts`, `src/shared/utils/{mastery,text}.ts`.
- Produces:
  - `src/storage/db.ts`: `DB_NAME = 'luminaread-db'`, `DB_VERSION = 1`, `getDb(): Promise<IDBPDatabase<LuminaSchema>>`, `resetDbForTest(): Promise<void>`
  - `src/storage/word-repo.ts`:
    - `upsertWordSense(input: UpsertWordSenseInput): Promise<{ word: WordEntry; sense: WordSense; deduplicated: boolean }>`
    - `getWordByLemma(lemma: string): Promise<WordEntry | undefined>`
    - `listWords(): Promise<WordEntry[]>`
    - `getDueWords(now?: number): Promise<WordEntry[]>`
    - `removeWordSense(wordId: string, senseId: string): Promise<void>` (deletes parent `WordEntry` if last sense removed)
    - `deleteWord(wordId: string): Promise<void>`
    - `appendWordFollowUp(wordId: string, senseId: string, messages: FollowUpMessage[]): Promise<WordEntry>`
    - `recordWordEncounter(wordId: string, senseId: string, solved: boolean, now?: number): Promise<WordSense>` (calm: solved advances mastery; unsolved keeps current level without penalty, sets short gentle cooldown 1h so it doesn't spam same session)
    - `setWordMuted(wordId: string, muted: boolean): Promise<void>`
    - `setSenseState(wordId: string, senseId: string, patch: { muted?: boolean; masteryLevel?: number; userNote?: string }): Promise<void>`
  - `src/storage/sentence-repo.ts`:
    - `upsertSentence(input: UpsertSentenceInput): Promise<{ entry: SentenceEntry; deduplicated: boolean }>` (dedupes on `(sentence, sourceUrl)`)
    - `listSentences(): Promise<SentenceEntry[]>`
    - `getDueSentences(now?: number): Promise<SentenceEntry[]>`
    - `deleteSentence(id: string): Promise<void>`
    - `appendSentenceFollowUp(id: string, messages: FollowUpMessage[]): Promise<SentenceEntry>`
    - `recordSentenceReview(id: string, solved: boolean, now?: number): Promise<SentenceEntry>`
    - `setSentenceState(id: string, patch: { muted?: boolean; masteryLevel?: number; userNote?: string }): Promise<void>`
  - `src/storage/review-log-repo.ts`: `addReviewLog(log: Omit<ReviewLog, 'id'>): Promise<ReviewLog>`, `listReviewLogs(limit?: number): Promise<ReviewLog[]>`
  - `src/storage/settings-store.ts`: `loadSettings(): Promise<Settings>`, `saveSettings(patch: Partial<Settings>): Promise<Settings>`
  - `src/shared/utils/export.ts`: `exportToMarkdown(words: WordEntry[], sentences: SentenceEntry[]): string`, `exportToJson(data: ExportBundle): string`, `parseImportJson(raw: string): ExportBundle`, `importBundle(bundle: ExportBundle): Promise<{ wordsImported: number; sentencesImported: number }>`

- [ ] **Step 1: Write failing tests in `tests/storage/word-repo.test.ts`, `tests/storage/sentence-repo.test.ts`, `tests/shared/export.test.ts`**
  Include Review Focus #4 tests:
  - `upsertWordSense`: same `(lemma, sourceUrl, originalSentence)` returns `deduplicated: true` and updates existing sense instead of creating a second sense; same `lemma` on a different `sourceUrl` or different `originalSentence` appends a second `WordSense` under the single `WordEntry` and merges `inflections[]`.
  - `recordWordEncounter`: `solved: true` advances `masteryLevel` 0→1 and sets `nextEligibleAt`; `solved: false` does NOT decrease `masteryLevel` (no punishment!).
  - `getDueWords`: stays due when 1 of 2 senses is mastered; stops appearing once both senses reach level 4 or word is muted.
  - `removeWordSense`: removing 1 of 2 senses keeps parent; removing last sense deletes parent.
  - `upsertSentence` deduplication & `recordSentenceReview` calm progression.
  - `exportToMarkdown` includes word senses, original sentences, source URLs, sentence dissection trunk & extensions; `exportToJson` -> `parseImportJson` round-trips cleanly and rejects invalid JSON with a descriptive error.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/storage tests/shared/export.test.ts`
  Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `db.ts`, `word-repo.ts`, `sentence-repo.ts`, `review-log-repo.ts`, `settings-store.ts`, and `export.ts`**
  Use `idb` (`openDB`) with object stores `words` (keyPath `'id'`, unique index `'by-lemma'` on `'lemma'`), `sentences` (keyPath `'id'`, index `'by-updatedAt'`), `reviewLogs` (keyPath `'id'`, index `'by-reviewedAt'`). In `settings-store.ts`, deep-merge stored values onto `DEFAULT_SETTINGS` so newly added setting keys always have defaults.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm test`
  Expected: All storage and export tests PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/storage src/shared/utils/export.ts tests/storage tests/shared/export.test.ts
  git commit -m "feat: add IndexedDB multi-sense repositories, settings store, and MD/JSON export"
  ```

---

### Task 3: Unified LLM Adapter Layer, Prompts, & Tolerant Streaming Parser

**Files:**
- Create: `src/llm/types.ts`
- Create: `src/shared/utils/stream-parser.ts`
- Create: `src/llm/prompts.ts`
- Create: `src/llm/adapters/openai-compatible.ts`
- Create: `src/llm/adapters/gemini.ts`
- Create: `src/llm/adapters/anthropic.ts`
- Create: `src/llm/client.ts`
- Test: `tests/shared/stream-parser.test.ts`
- Test: `tests/llm/adapters.test.ts`
- Test: `tests/llm/client.test.ts`

**Interfaces:**
- Consumes: `src/shared/types/{models,settings,puzzle}.ts`.
- Produces:
  - `src/llm/types.ts`: `LlmMessage` (`{ role: 'system' | 'user' | 'assistant'; content: string }`), `LlmErrorCode` (`'MISSING_CONFIG' | 'AUTH_ERROR' | 'FORBIDDEN_ORIGIN' | 'RATE_LIMIT' | 'NETWORK_ERROR' | 'TIMEOUT' | 'ABORTED' | 'PROVIDER_ERROR'`), `LlmError extends Error`, `LlmAdapter`, `ModelInfo` (`{ id: string; label?: string }`)
  - `src/shared/utils/stream-parser.ts`:
    - `META_DELIMITER = '<<<LUMINAREAD_JSON>>>'`
    - `splitStreamOutput(raw: string): { prose: string; jsonText: string | null }` (hides delimiter & trailing JSON block from live prose display while streaming)
    - `parseWordAnalysis(raw: string, fallbackWord: string): { prose: string; structured: ParsedWordPayload | null }` (extracts fenced or raw JSON after delimiter; tolerates markdown fences/missing optional fields; returns `structured: null` without throwing on malformed output)
    - `parseSentenceAnalysis(raw: string): { prose: string; structured: ParsedSentencePayload | null }`
    - `parseBatchTranslations(raw: string, expectedCount: number): string[]` (supports JSON array or numbered `[1]` fallback lines)
    - `parseSentencePuzzle(raw: string, sentenceId: string): SentencePuzzle | null`
  - `src/llm/prompts.ts`: `buildWordContextMessages(...)`, `buildSentenceDissectionMessages(...)`, `buildFollowUpMessages(...)`, `buildBilingualBatchMessages(...)`, `buildSentencePuzzleMessages(...)`, `buildImitationFeedbackMessages(...)`
  - `src/llm/client.ts`: `createLlmClient(config: ProviderConfig): { streamChat(messages, opts): Promise<string>; chat(messages, opts): Promise<string>; testConnection(signal?): Promise<{ ok: true; latencyMs: number }>; listModels(signal?): Promise<ModelInfo[]> }`

- [ ] **Step 1: Write failing tests in `tests/shared/stream-parser.test.ts`, `tests/llm/adapters.test.ts`, and `tests/llm/client.test.ts`**
  Include Review Focus #1 and #2 tests:
  - `stream-parser.test.ts`:
    - Streaming chunks before `<<<LUMINAREAD_JSON>>>` expose clean prose; once delimiter starts, `prose` stops showing raw JSON.
    - Parses valid JSON wrapped in ```` ```json ... ``` ```` after delimiter into `ParsedWordPayload` (including `lemma`, `inflections`, `contextMeaning`, 3 `distractors`).
    - Truncated/malformed JSON after delimiter returns `{ prose: <full readable prose>, structured: null }` without throwing.
    - `parseBatchTranslations` handles both clean JSON string array and fallback numbered lines.
    - `parseSentencePuzzle` validates 3 progressive hints and option indices; returns `null` safely on broken JSON.
  - `adapters.test.ts`:
    - `OpenAICompatibleAdapter` with `apiKey: ''` (Magpie `sol6.2` local endpoint `http://127.0.0.1:8000/v1`) sends POST to `http://127.0.0.1:8000/v1/chat/completions` WITHOUT an `Authorization` header, streams SSE `data: {...}` deltas, and handles `[DONE]`.
    - `OpenAICompatibleAdapter.listModels` parses `/models` response `{ data: [{ id: 'sol6.2' }] }`.
    - `GeminiAdapter` streams SSE from `streamGenerateContent?alt=sse` and maps system instruction + contents.
    - `AnthropicAdapter` sends `x-api-key` and `anthropic-version`, parses `content_block_delta` SSE events.
  - `client.test.ts`:
    - Classifies 401 -> `AUTH_ERROR`, 403 on localhost -> `FORBIDDEN_ORIGIN` (with helpful hint mentioning Origin-strip / local service), 429 -> `RATE_LIMIT`, `TypeError` fetch failure -> `NETWORK_ERROR`, `AbortError` -> `ABORTED`.
    - Allows blank `apiKey` for `openai-compatible` while rejecting empty `baseUrl` or `model` with `MISSING_CONFIG`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/shared/stream-parser.test.ts tests/llm`
  Expected: FAIL.

- [ ] **Step 3: Implement `stream-parser.ts`, `types.ts`, `prompts.ts`, all 3 adapters, and `client.ts`**
  - Prompt design strategy (keeps Dialog Bubble snappy even on local models): instruct LLM to output clean readable Markdown sections first (for immediate token-by-token streaming), followed by `\n<<<LUMINAREAD_JSON>>>\n` and a compact JSON object containing machine fields (`lemma`, `inflections`, `contextMeaning`, `distractors`, etc. for words; `translation`, `dissection`, `extensions` for sentences).
  - Prompts for `sentencePuzzle` explicitly enforce calm, thoughtful non-competitive tone and 3-layer progressive hints.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm test`
  Expected: All parser, adapter, and client tests PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/llm src/shared/utils/stream-parser.ts tests/llm tests/shared/stream-parser.test.ts
  git commit -m "feat: add unified LLM adapters (Magpie/OpenAI/Gemini/Anthropic), prompts, and tolerant stream parser"
  ```

---

### Task 4: Background Service Worker (DNR Origin-Strip, Router, Stream Handler, & Commands)

**Files:**
- Create: `src/background/dnr.ts`
- Create: `src/background/router.ts`
- Create: `src/background/stream-handler.ts`
- Create: `src/background/index.ts`
- Test: `tests/background/dnr.test.ts`
- Test: `tests/background/router.test.ts`
- Test: `tests/background/stream-handler.test.ts`

**Interfaces:**
- Consumes: `src/storage/*`, `src/llm/client.ts`, `src/llm/prompts.ts`, `src/shared/utils/stream-parser.ts`, `src/shared/types/messages.ts`.
- Produces:
  - `src/background/dnr.ts`: `DNR_RULE_ID_BASE = 1000`, `extractHostFilter(baseUrl: string): string | null`, `syncOriginStripRules(settings: Settings): Promise<void>`
  - `src/background/router.ts`: `handleRuntimeMessage(message: RuntimeRequest, sender: chrome.runtime.MessageSender): Promise<RuntimeResponse>`
  - `src/background/stream-handler.ts`: `attachStreamPort(port: chrome.runtime.Port): void` (handles `'WORD_LOOKUP' | 'SENTENCE_DISSECT' | 'FOLLOW_UP' | 'TRANSLATE_BATCH' | 'GENERATE_PUZZLE' | 'IMITATION_FEEDBACK'`)
  - `src/background/index.ts`: Registers `chrome.runtime.onInstalled` (initializes defaults + syncs DNR), `chrome.runtime.onMessage`, `chrome.runtime.onConnect`, `chrome.commands.onCommand` (forwards `open-dialog-bubble` -> `OPEN_DIALOG_BUBBLE`, `toggle-bilingual` -> `TOGGLE_BILINGUAL` to active tab, catching restricted-page errors quietly).

- [ ] **Step 1: Write failing tests in `tests/background/{dnr,router,stream-handler}.test.ts`**
  Include Review Focus #1 and #5 tests:
  - `dnr.test.ts`:
    - `syncOriginStripRules` with `primaryProvider: { baseUrl: 'http://127.0.0.1:8000/v1', stripOriginHeader: true }` calls `chrome.declarativeNetRequest.updateDynamicRules` removing only our managed rule IDs (`>= 1000 && < 1010`) and adding a `modifyHeaders` rule removing `Origin` for `urlFilter: '||127.0.0.1:8000'` (or `http://127.0.0.1:8000/*`) with `resourceTypes: ['xmlhttprequest', 'other']`.
    - When `stripOriginHeader: false`, removes our managed rule and adds none.
  - `router.test.ts`:
    - Proxies `GET_DUE_WORDS`, `UPSERT_WORD_SENSE`, `RECORD_WORD_ENCOUNTER`, `GET_WORD_BY_LEMMA`, `SAVE_SETTINGS` (also invokes `syncOriginStripRules`), `TEST_CONNECTION`, `LIST_MODELS`, `OPEN_STUDY_TAB` (focuses existing `study.html` tab or opens new one).
  - `stream-handler.test.ts`:
    - On `'WORD_LOOKUP'` request over port: streams `DELTA` prose chunks, parses structured payload on completion, auto-saves to IndexedDB when `settings.autoSaveLookups === true`, and posts `DONE` with `{ savedRecordId, savedSenseId, structured }`.
    - When port disconnects mid-stream (`onDisconnect` fires), triggers `AbortController.abort()` immediately so the in-flight `fetch` is cancelled.
    - On `'TRANSLATE_BATCH'`, uses `fastTranslationProvider` if configured, otherwise falls back to `primaryProvider`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/background`
  Expected: FAIL.

- [ ] **Step 3: Implement `dnr.ts`, `router.ts`, `stream-handler.ts`, and `index.ts`**
  Ensure `handleRuntimeMessage` never throws unhandled rejections; return `{ ok: false, error, code }` cleanly. In `index.ts`, guard `chrome.tabs.sendMessage` with `.catch()` so restricted pages (`chrome://`, `edge://`, Web Store) never produce uncaught SW errors.

- [ ] **Step 4: Run tests and verify build**
  Run: `pnpm test && pnpm run build`
  Expected: All tests PASS and `dist/background.js` builds cleanly.

- [ ] **Step 5: Commit**
  ```bash
  git add src/background tests/background
  git commit -m "feat: add MV3 background service worker with DNR Origin-strip, storage RPC, and streaming proxy"
  ```

---

### Task 5: Content Script Core — Selection Capture, Bilingual Page Translator, & Zero-LLM Word Scanner

**Files:**
- Create: `src/content/selection.ts`
- Create: `src/content/bilingual-translator.ts`
- Create: `src/content/word-scanner.ts`
- Create: `src/content/styles/page-markers.css`
- Test: `tests/content/selection.test.ts`
- Test: `tests/content/bilingual-translator.test.ts`
- Test: `tests/content/word-scanner.test.ts`

**Interfaces:**
- Consumes: `src/shared/types/models.ts`, `src/shared/utils/{text,mastery}.ts`.
- Produces:
  - `src/content/selection.ts`: `SelectionSnapshot` (`{ text, rect: { top, left, bottom, right, width, height }, sentence, paragraph, sourceUrl, sourceTitle }`), `captureSelectionSnapshot(doc?: Document): SelectionSnapshot | null`
  - `src/content/bilingual-translator.ts`: `BilingualTranslator` class with `enable(): void`, `disable(): void`, `toggle(): boolean`, `isEnabled(): boolean`, `destroy(): void`; constructor accepts `{ translateBatch: (texts: string[], pageTitle: string, signal: AbortSignal) => Promise<string[]>; style: 'subtle' | 'bordered' }`
  - `src/content/word-scanner.ts`: `WordScanner` class with `scan(dueWords: WordEntry[], root?: HTMLElement): number` (returns highlighted count), `clear(): void`, `markSolved(lemma: string): void`, `onMarkClick(cb: (payload: { lemma: string; wordForm: string; sentence: string; rect: DOMRect; el: HTMLElement }) => void): void`

- [ ] **Step 1: Write failing tests in `tests/content/{selection,bilingual-translator,word-scanner}.test.ts`**
  Include Review Focus #3 tests:
  - `selection.test.ts`: extracts selected text, enclosing sentence, surrounding paragraph (truncated cleanly via `truncateContextAround`), and ignores selections inside inputs/passwords or our own Shadow DOM host (`#luminaread-root`).
  - `bilingual-translator.test.ts`:
    - Finds readable English block elements (`p`, `h2`, `li`, `blockquote`), skips `pre`, `code`, `nav`, `footer`, Chinese paragraphs, and `< 15` char labels.
    - Translates only paragraphs intersecting the viewport (mocked `IntersectionObserver`), batching up to 4 paragraphs per `translateBatch` call, inserting `.lr-bilingual-block` immediately after each source block without mutating the source element's text nodes.
    - Calling `disable()` removes all `.lr-bilingual-block` elements cleanly; calling `enable()` again re-inserts translations from the in-memory page cache with **zero** additional `translateBatch` calls.
  - `word-scanner.test.ts`:
    - Matches both `lemma` and `inflections` case-insensitively on whole word boundaries (`\b`).
    - Skips text inside `<code>`, `<pre>`, `<textarea>`, `<input>`, `[contenteditable="true"]`, `<script>`, `<style>`, `.lr-bilingual-block`, and existing `.lr-encounter-mark`.
    - Marks at most the **first occurrence** of each lemma on the page, and respects the per-page calm density cap (`MAX_MARKS_PER_PAGE = 15`).
    - Clicking a `.lr-encounter-mark` fires `onMarkClick` with the lemma, surface `wordForm`, surrounding sentence text, and element rect; `clear()` restores original text nodes seamlessly.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/content/selection.test.ts tests/content/bilingual-translator.test.ts tests/content/word-scanner.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `selection.ts`, `bilingual-translator.ts`, `word-scanner.ts`, and `page-markers.css`**
  - In `page-markers.css`: `.lr-bilingual-block` uses muted editorial ink color, subtle `2px` left rule (in `'bordered'` mode) or airy top spacing (in `'subtle'` mode), `user-select: text`, and zero layout jank. `.lr-encounter-mark` uses a soft dotted underline (`border-bottom: 1.5px dotted rgba(91, 124, 108, 0.7)`) + subtle inline dot `::after`, `cursor: pointer`, zero neon background.
  - In `word-scanner.ts`: compile a single boundary-anchored regex from all due lemmas + inflections sorted longest-first so scanning runs in one fast TreeWalker pass.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm test`
  Expected: All content core tests PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/content/selection.ts src/content/bilingual-translator.ts src/content/word-scanner.ts src/content/styles/page-markers.css tests/content
  git commit -m "feat: add selection extractor, lazy bilingual translator, and safe zero-LLM word scanner"
  ```

---

### Task 6: In-Page Shadow DOM Dialog Bubble (Word Mode, Sentence Dissection Mode, & Follow-Up Chat)

**Files:**
- Create: `src/shared/messaging.ts`
- Create: `src/content/styles/shadow.css`
- Create: `src/content/components/SelectionTrigger.tsx`
- Create: `src/content/components/WordCard.tsx`
- Create: `src/content/components/SentenceCard.tsx`
- Create: `src/content/components/DialogBubble.tsx`
- Test: `tests/content/DialogBubble.test.tsx`

**Interfaces:**
- Consumes: `src/shared/types/{models,messages}.ts`, `src/shared/utils/{text,stream-parser}.ts`, `src/content/selection.ts`.
- Produces:
  - `src/shared/messaging.ts`: `sendBgMessage<T>(req: RuntimeRequest): Promise<T>`, `openBgStream(req: StreamRequest, handlers: { onDelta: (text: string) => void; onDone: (payload: StreamDonePayload) => void; onError: (err: { message: string; code: string }) => void }): { abort: () => void }`
  - `src/content/components/SelectionTrigger.tsx`: `<SelectionTrigger rect={...} onActivate={...} />`
  - `src/content/components/DialogBubble.tsx`: `<DialogBubble snapshot={...} initialMode={'word' | 'sentence' | 'free'} autoSave={boolean} existingWord={WordEntry | null} onClose={...} onOpenSettings={...} streamClient={...} storageClient={...} />`

- [ ] **Step 1: Write failing tests in `tests/content/DialogBubble.test.tsx`**
  Include Review Focus #2 and UX requirements:
  - Renders contextual Word Mode when `initialMode="word"`, displays collapsible "曾收录过该词的 N 个语境义项" badge when `existingWord` is provided, streams prose incrementally, renders structured sections when `onDone` provides `structured`, and shows `已收录 ✓` with working one-click undo (`removeWordSense`).
  - Renders Sentence Mode with core trunk, clause breakdown, grammar points, reusable patterns, and examples; switching mode (`按生词讲解` <-> `按长难句拆解`) aborts previous stream and starts new stream.
  - Malformed/null `structured` payload from `onDone` still renders the streamed readable prose cleanly with a gentle fallback notice and "重试" button (no crash, no blank UI).
  - Submitting a follow-up question in the bottom chat box streams an AI answer anchored to the current word/sentence context and appends it to the conversation thread.
  - Pressing `Escape` calls `onClose` and aborts any active stream; dragging the header updates position and pins the bubble so outside clicks do not dismiss it.
  - Missing config error displays calm notice with "前往模型设置" button invoking `onOpenSettings`.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test tests/content/DialogBubble.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `messaging.ts`, `shadow.css`, `SelectionTrigger.tsx`, `WordCard.tsx`, `SentenceCard.tsx`, and `DialogBubble.tsx`**
  - Design aesthetic in `shadow.css`: warm editorial paper palette (`--lr-bg: #faf8f4`, `--lr-surface: #ffffff`, `--lr-ink: #24221f`, `--lr-muted: #6e6a63`, `--lr-accent: #4c6b5d` calm sage-slate, dark mode via `@media (prefers-color-scheme: dark)` / `[data-theme="dark"]`), subtle border & soft shadow, generous line-height (`1.65`), zero distracting animations.
  - Clamp bubble coordinates inside `window.innerWidth x window.innerHeight` with `12px` margin; auto-flip above selection if near bottom edge.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm test tests/content/DialogBubble.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/shared/messaging.ts src/content/styles/shadow.css src/content/components/SelectionTrigger.tsx src/content/components/WordCard.tsx src/content/components/SentenceCard.tsx src/content/components/DialogBubble.tsx tests/content/DialogBubble.test.tsx
  git commit -m "feat: build Shadow DOM Dialog Bubble with word/sentence streaming and follow-up chat"
  ```

---

### Task 7: In-Page Calm Word Re-encounter Puzzle & Content Script Wiring

**Files:**
- Create: `src/content/components/WordEncounterBubble.tsx`
- Create: `src/content/components/ContentApp.tsx`
- Modify: `src/content/index.ts`
- Test: `tests/content/WordEncounterBubble.test.tsx`
- Test: `tests/content/ContentApp.test.tsx`

**Interfaces:**
- Consumes: `src/shared/messaging.ts`, `src/content/{selection,bilingual-translator,word-scanner}.ts`, `src/content/components/{SelectionTrigger,DialogBubble}.tsx`, `src/shared/utils/mastery.ts`.
- Produces:
  - `src/content/components/WordEncounterBubble.tsx`: `<WordEncounterBubble word={WordEntry} initialSense={WordSense} encounterSentence={string} wordForm={string} anchorRect={DOMRect} onSolved={...} onMissed={...} onReExplainWithAi={...} onClose={...} />`
  - `src/content/components/ContentApp.tsx`: Top-level Shadow DOM app mounted in `src/content/index.ts` handling Chrome messages (`OPEN_DIALOG_BUBBLE`, `TOGGLE_BILINGUAL`, `GET_PAGE_STATE`, `REFRESH_WORD_SCAN`), selection trigger, Dialog Bubble, and Word Encounter Bubble.

- [ ] **Step 1: Write failing tests in `tests/content/WordEncounterBubble.test.tsx` and `tests/content/ContentApp.test.tsx`**
  Include Review Focus #4 tests:
  - `WordEncounterBubble.test.tsx`:
    - Renders the new sentence with target word bolded, calm prompt ("结合这句语境，回想一下它在这里最贴近的意思"), and 4 shuffled options (1 correct `contextMeaning` + 3 `distractors`), with ZERO timer or combo text.
    - Selecting the correct option shows calm "想起来了" confirmation, reveals collapsible "初次相遇卡片" (`originalSentence` + `sourceTitle` link), and calls `onSolved(word.id, sense.senseId)`.
    - Selecting a distractor shows its calm `distinctionNote` contrasting with the true meaning + original sentence cue, and calls `onMissed(word.id, sense.senseId)` with zero penalty wording.
    - Multi-sense word (`word.senses.length > 1`) displays "已收录 2 个语境义项" switcher allowing inspection of the other saved sense with **zero** LLM calls; clicking "这句里的意思好像不同？让 AI 按当前语境重讲" invokes `onReExplainWithAi`.
  - `ContentApp.test.tsx`:
    - Receiving `OPEN_DIALOG_BUBBLE` command with active selection opens `DialogBubble` directly; without selection opens free-ask bubble.
    - Respects `globalDoNotDisturb` and `mutedDomains` (does not run word scanner when muted).

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/content/WordEncounterBubble.test.tsx tests/content/ContentApp.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `WordEncounterBubble.tsx`, `ContentApp.tsx`, and wire `src/content/index.ts`**
  - In `src/content/index.ts`: create host `<div id="luminaread-root">` attached to `document.documentElement`, attach Shadow Root (`mode: 'open'`), inject `shadow.css?inline` into Shadow Root and `page-markers.css?inline` once into document `<head>`, mount React `ContentApp`, and wire `BilingualTranslator` + `WordScanner`. Guard against double-injection.

- [ ] **Step 4: Run tests and verify build**
  Run: `pnpm test && pnpm run build`
  Expected: All tests PASS and `dist/content.js` builds as a single self-contained IIFE bundle.

- [ ] **Step 5: Commit**
  ```bash
  git add src/content tests/content
  git commit -m "feat: add calm in-page word re-encounter puzzle and wire Shadow DOM content script"
  ```

---

### Task 8: Toolbar Popup & Quiet Study Settings View (Magpie `sol6.2` First-Class Config)

**Files:**
- Create: `src/popup/PopupApp.tsx`
- Create: `src/popup/popup.css`
- Modify: `src/popup/index.tsx`
- Create: `src/study/styles/study.css`
- Create: `src/study/components/StudyNav.tsx`
- Create: `src/study/components/SettingsView.tsx`
- Test: `tests/popup/PopupApp.test.tsx`
- Test: `tests/study/SettingsView.test.tsx`

**Interfaces:**
- Consumes: `src/shared/types/{settings,messages}.ts`, `src/storage/settings-store.ts`.
- Produces:
  - `src/popup/PopupApp.tsx`: Compact control hub (bilingual toggle for active tab, page/global DND toggles, calm stats: words / sentences / due sentences, "打开安静书房" primary button, direct links to `#settings` and `chrome://extensions/shortcuts`).
  - `src/study/components/StudyNav.tsx`: `<StudyNav activeTab={'puzzle' | 'notebook' | 'settings'} onSelect={...} dueSentenceCount={number} />`
  - `src/study/components/SettingsView.tsx`: Full provider config UI (first-class **本地模型服务 Magpie / Ollama (`sol6.2`)** preset with optional blank API Key + `/models` pull + Test Connection + local `Origin` header strip toggle + cloud presets + optional Fast Translation Model + read-only `chrome.commands.getAll()` shortcut display & `chrome://extensions/shortcuts` jump button + auto-save / selection-trigger / theme / DND domains).

- [ ] **Step 1: Write failing tests in `tests/popup/PopupApp.test.tsx` and `tests/study/SettingsView.test.tsx`**
  Include Review Focus #5 test:
  - `PopupApp.test.tsx`:
    - Toggles bilingual translation and site DND via active tab messages and displays calm counts.
    - When active tab is a restricted page (`chrome://extensions`), shows a calm notice ("当前浏览器内置页面暂不支持划词和翻译，可直接进入安静书房复习") while keeping the "打开安静书房" button fully functional.
  - `SettingsView.test.tsx`:
    - Selects local Magpie preset, allows saving with empty `apiKey`, `baseUrl: 'http://127.0.0.1:8000/v1'`, `model: 'sol6.2'`, `stripOriginHeader: true`, and calls `saveSettings`.
    - Clicking "拉取模型列表" populates selectable model suggestions including `sol6.2`; clicking "测试连接" displays latency on success or clear error message on failure.
    - Displays live shortcut bindings returned by `chrome.commands.getAll()` read-only and calls `chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })` on click.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test tests/popup/PopupApp.test.tsx tests/study/SettingsView.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `PopupApp.tsx`, `popup.css`, `src/popup/index.tsx`, `study.css`, `StudyNav.tsx`, and `SettingsView.tsx`**
  Keep Popup compact (`320px` wide), airy, warm editorial styling matching the Shadow DOM bubble.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm test tests/popup tests/study/SettingsView.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/popup src/study/styles src/study/components/StudyNav.tsx src/study/components/SettingsView.tsx tests/popup tests/study/SettingsView.test.tsx
  git commit -m "feat: add toolbar popup and Quiet Study settings UI with local Magpie preset"
  ```

---

### Task 9: Quiet Study — Learning Notebook (Multi-Sense Grouping, Article View, Export & Import)

**Files:**
- Create: `src/study/components/NotebookView.tsx`
- Test: `tests/study/NotebookView.test.tsx`

**Interfaces:**
- Consumes: `src/storage/{word-repo,sentence-repo}.ts`, `src/shared/utils/export.ts`, `src/shared/types/models.ts`.
- Produces:
  - `src/study/components/NotebookView.tsx`: `<NotebookView onPracticeSentence={(sentenceId: string) => void} />` with 3 sub-views (`生词本` grouped by `lemma` showing nested `senses[]`, `长难句本` showing dissection + extensions + "去解谜复习" action, `按文章浏览` grouped by `sourceUrl`), keyword search, mastery/domain filter, per-sense/whole-word mastery, mute, & `userNote` inline editing, delete with confirmation, Markdown export download, JSON export download, and JSON restore file picker.

- [ ] **Step 1: Write failing tests in `tests/study/NotebookView.test.tsx`**
  - Renders `生词本` grouping multiple senses under one `lemma` header; expanding shows each sense's `contextMeaning`, `originalSentence`, clickable `sourceUrl`, `followUpHistory`, and mastery stage control.
  - Switches to `长难句本`, displays `coreTrunk`, clauses, grammar points, extensions, and triggers `onPracticeSentence(entry.id)` when clicking "针对此句出题复习".
  - Switches to `按文章浏览`, aggregates words and sentences sharing the same `sourceUrl` under one article card.
  - Search filters across word/meaning/sentence/title; JSON import validates and imports records while surfacing clear error on invalid JSON.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test tests/study/NotebookView.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `src/study/components/NotebookView.tsx`**
  Clean, scannable editorial cards; mastery indicator rendered as 5 subtle dots (0–4) with calm labels (`初遇` / `有印象` / `熟悉` / `牢固` / `已掌握`), never aggressive progress bars.

- [ ] **Step 4: Run test to verify pass**
  Run: `pnpm test tests/study/NotebookView.test.tsx`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/study/components/NotebookView.tsx tests/study/NotebookView.test.tsx
  git commit -m "feat: build Quiet Study learning notebook with multi-sense view, article grouping, and MD/JSON export"
  ```

---

### Task 10: Quiet Study — AI Sentence Puzzle Studio, Full Wiring, & End-to-End Verification

**Files:**
- Create: `src/study/components/PuzzleStudio.tsx`
- Create: `src/study/components/StudyApp.tsx`
- Modify: `src/study/index.tsx`
- Test: `tests/study/PuzzleStudio.test.tsx`

**Interfaces:**
- Consumes: `src/storage/{sentence-repo,review-log-repo}.ts`, `src/study/components/{StudyNav,NotebookView,SettingsView}.tsx`, `src/shared/messaging.ts`, `src/shared/types/puzzle.ts`.
- Produces:
  - `src/study/components/PuzzleStudio.tsx`: `<PuzzleStudio focusedSentenceId?: string | null; onClearFocus?: () => void; onOpenSettings: () => void />`
  - `src/study/components/StudyApp.tsx`: Full Quiet Study tab shell syncing hash route (`#puzzle`, `#notebook`, `#settings`), theme preference, and cross-tab jump from Notebook "针对此句出题复习" into Puzzle Studio.

- [ ] **Step 1: Write failing tests in `tests/study/PuzzleStudio.test.tsx`**
  - Empty state when no saved complex sentences exist guides user calmly to select a sentence on any English webpage with `Alt+Q`.
  - Requests AI puzzle generation via background stream/message, rotating through `'structure' | 'nuance' | 'pivot'` without any timer, combo counter, or red error penalty UI.
  - Progressive 3-level hint button ("给一点线索"):
    - Click 1 reveals `hints[0]` (structural observation direction);
    - Click 2 reveals `hints[1]` (original dissection outline / article context);
    - Click 3 reveals `hints[2]` (full calm walkthrough).
  - Answering correctly records calm review (`recordSentenceReview(id, true)` + `addReviewLog`), shows gentle explanation, and exposes the collapsed optional "顺手试写一句（可选）" imitation sandbox; expanding and submitting sends `IMITATION_FEEDBACK` and renders AI's calm ungraded feedback.
  - Answering incorrectly explains why calmly without penalizing mastery and lets the user rethink or view clues.
  - Caches the generated puzzle in session state so switching tabs and returning does not lose the active puzzle.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test tests/study/PuzzleStudio.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `PuzzleStudio.tsx`, `StudyApp.tsx`, and `src/study/index.tsx`**
  Ensure theme (`system` / `light` / `dark`) applies cleanly via `data-theme` on `document.documentElement`.

- [ ] **Step 4: Full Verification Suite**
  Run:
  1. `pnpm test` — Expected: 100% test suites PASS.
  2. `pnpm exec tsc --noEmit` — Expected: 0 TypeScript errors.
  3. `pnpm run build` — Expected: Clean build generating `dist/manifest.json`, `dist/background.js`, `dist/content.js`, `dist/popup.html`, `dist/study.html`, `dist/icons/*.png`.
  4. Verify `dist/manifest.json` contains NO `sidePanel` / `side_panel`, contains `declarativeNetRequestWithHostAccess`, `host_permissions`, `Alt+Q`, `Alt+T`, and all referenced files exist in `dist/`.

- [ ] **Step 5: Commit**
  ```bash
  git add src/study tests/study
  git commit -m "feat: add AI sentence puzzle studio and complete Quiet Study Quiet-tab app"
  ```
