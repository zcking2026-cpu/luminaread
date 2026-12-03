# Design Doc: 3-State Dock Cycle, Missed-Content Coverage, Key-Point Highlights & Concise Mode

- **Date:** 2026-12-03
- **Project:** LuminaRead (`d:\Project\浏览器插件\页面翻译`)
- **Status:** Approved by user (incorporating final `F-003`, `F-005`, `F-007` polish items before implementation)
- **Prerequisite Base:** Fold the 7 remaining narrow edge-case fixes (`F-003`, `F-004`, `F-009`, `F-014`, `F-015`, `F-016`, `F-017` from the staged layout/prompt-injection diff) cleanly into the baseline alongside the new capabilities.

---

## 1. Intent & Why

Real-world reading sessions (especially interactive cybersecurity/technical labs such as TryHackMe, multi-pane docs, and long-form articles) revealed four friction points with the current translation experience:

1. **Too many clicks to switch display modes:** Clicking the collapsed edge-dock button (`FloatingDock`) only toggles 2 states (`off ↔ preferredMode`), forcing users to open the popover just to switch between `双语` and `纯中文`.
2. **Visible English content still gets skipped:** Sidebars/question panels inside `<aside>` or `<form>`, substantive panels outside `<main>`, `<summary>`/`<dt>`/`<figcaption>`/`<label>`/`<legend>` elements, short 8–24 char English sentences/list items, and leaf `<div>` elements containing inline glossary `<button>`s are currently excluded.
3. **Hard to scan dense translated paragraphs:** Long technical translations read as uniform walls of text; users want the 1–2 most important takeaways, conclusions, warnings, or key concepts visually marked to speed up comprehension.
4. **Need a shorter, plain-language ("简洁易懂") option:** When skimming verbose documentation or multi-paragraph instructions, users want an optional concise version that uses simpler Chinese and cuts length noticeably without losing concrete factual details (IPs, ports, commands, negations, technical terms, list steps).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **One-click 3-state dock cycle:** Clicking the collapsed `FloatingDock` main button cycles `off → bilingual → chinese → off` (`原文 → 双语 → 纯中文 → 原文`).
- **Independent style & highlight controls (User-selected Approach A):** Expose `译文风格：标准 | 精简` (`translationStyle: 'standard' | 'concise'`) and `重点标记：开 | 关` (`highlightKeyPoints: boolean`, default `true`) in the expanded `FloatingDock` panel, `PopupApp`, and `SettingsView`, live-synced across all open extension surfaces.
- **Zero-token highlight toggle, lossless DB v3 upgrade, & isolated style caches:** Switching `highlightKeyPoints` ON/OFF updates visuals in 0ms with 0 LLM calls. Existing pre-feature DB v3 pages auto-restore at 0 tokens under default `'standard'` style. Switching `'standard' ↔ 'concise'` isolates entries via a collision-free prefix namespace and retains per-style page keys, overrides, and shared-key references in the existing DB v3 row (0 schema bump, 0 destructive clear on switch, 0-token reuse for all surviving cached entries and page overrides within the shared 2,000-entry LRU cache).
- **Safe, unambiguous key-point rendering:** Render LLM-emitted `[[hl]]重点[[/hl]]` spans into `<mark class="lr-key-highlight">` via pure DOM nodes (`document.createTextNode` / `document.createElement`) or safe React elements, preserving literal equality operators (`a == b && c == d`) and legacy pre-feature cached text verbatim across every transport and in-memory cache reuse hop, calm and legible on both light and dark host pages, distinct from `**bold**`.
- **Higher real-world DOM coverage without breaking host controls or HTML semantics:** Translate missed prose in `<aside>`, `<form>`, outside-`<main>` panels, `<summary>`/`<dt>`/`<figcaption>`/`<legend>`/`<label>`, short English phrases, and leaf `<div>`s with inline glossary `<button>`s, while strictly preserving main-less pages, form controls, inline interactive controls (including after dynamic DOM/attribute mutations), valid phrasing markup inside `<summary>`/`<legend>`/`<label>`, and native label/disclosure behavior.
- **Clean prerequisite wrap-up:** Complete the 7 narrow edge-case fixes (`F-003`, `F-004`, `F-009`, `F-014`, `F-015`, `F-016`, `F-017`) from the staged layout/prompt-injection bugfix.

### Non-Goals
- No `all_frames: true` cross-origin iframe injection in `public/manifest.json`.
- No IndexedDB schema upgrade (`DB_VERSION` remains `3`).
- No new npm dependencies.
- No changes to default model (`codex/gpt-6.2-sol` at `http://127.0.0.1:3425/v1`, blank API key, `fastTranslationProvider: null`).

### Anti-Goals (Hard Invariants)
- **Zero `innerHTML` / `dangerouslySetInnerHTML`** anywhere in content script or UI rendering (`INV-6`).
- **Zero `chrome.sidePanel`**; `#luminaread-root` stays `attachShadow({ mode: 'closed' })`; **every `FloatingDock` state-mutating action** (main button cycle, drag start/move/end, panel expand/collapse, Escape/outside-click dismissal, mode select, style select, highlight toggle, continue, retranslate, hide) enforces `isTrusted` when `requireTrustedEvents` is `true` (`INV-5`).
- **Never mutate host-page original `TextNode`s**, never hide form inputs/submit/reset controls, and never make inline interactive buttons or native `<label>`/`<summary>` controls inoperable in Chinese mode (`INV-4`).
- **Preserve 0-token auto-restore (`INV-1`)**: passive cross-tab style changes never trigger LLM calls in `cache-only` tabs; pre-feature DB v3 pages auto-restore at 0 tokens; evicted entries under LRU pressure stay visible in original English in `cache-only` restore with 0 LLM calls.
- **Preserve shared-key & page-override isolation (`INV-2`)** and **transactional cache epoch/profile fencing (`INV-3`)** with authoritative tab URLs and originating-intent verification (`INV-8`).
- **Preserve anti-prompt-injection `<untrusted_*>` boundaries (`INV-6`)** and **legacy cache literal fidelity (`INV-10`)** across all translation and rendering paths.
- **Preserve `makeProviderFingerprint(provider)` purity (`INV-7`)** for `customModelPricing` lookups so custom pricing stays identical across `'standard'` and `'concise'`.

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs | Verdict |
|---|---|---|---|
| **1. Single-Pass Style Profiles + Pure-CSS Highlight Toggle + Targeted DOM Relaxation** | 1 LLM call per batch; both `'standard'` and `'concise'` emit restrained `[[hl]]...[[/hl]]` markers toggled at 0ms/0-token via CSS; `'standard'` uses bare `baseFp` (lossless DB v3 upgrade) while `'concise'` uses reserved prefix `style:concise\|<baseFp>`; per-style buckets inside DB v3 row sharing the bounded 2,000-entry LRU cache; targeted DOM coverage fixes without `all_frames: true`. | Minimal tokens, instant highlight toggle, lossless upgrade, zero DB migration risk, collision-free cache namespaces; ordinary LRU eviction applies across the shared 2,000-entry store; does not translate cross-origin iframes. | **Selected by user** |
| **2. 4-State `(style × highlight)` Cache Matrix + `all_frames: true` + DB v4** | Separate prompts/cache keys for all 4 combinations; DB v4 composite key on `pageTranslationStates`; inject into all iframes. | Covers cross-origin iframes and omits highlight markers when off, but toggling highlights burns full re-translation tokens, accelerates 2,000-entry LRU churn, and adds DB upgrade lock risk + multi-frame complexity. | Rejected |
| **3. Two-Stage Pipeline (Translate → Rewrite/Annotate)** | Second LLM call condenses and annotates cached standard translation. | Reuses old cache, but doubles latency and ~2× token spend. | Rejected |

---

## 4. Detailed Architecture & Contracts

### 4.1 Settings, Atomic RPCs, & Live Multi-Surface Synchronization

#### `src/shared/types/settings.ts`
Add:
```ts
export type TranslationStyle = 'standard' | 'concise';
```
Extend `Settings` and `DEFAULT_SETTINGS`:
```ts
translationStyle: TranslationStyle; // default: 'standard'
highlightKeyPoints: boolean;        // default: true
profileGeneration: number;          // default: 0; monotonically incremented whenever effective (provider, translationStyle) changes
```
- `profileGeneration` lives inside the **same** atomic `chrome.storage.local` `Settings` record as `primaryProvider`, `fastTranslationProvider`, and `translationStyle`, so every settings surface (`ContentApp`, `PopupApp`, `SettingsView`) receives the exact committed generation via `GET_SETTINGS`, `chrome.storage.onChanged`, and settings RPC responses without extra round-trips.

#### `src/storage/settings-store.ts`
- In `mergeSettings(raw)`:
  - `translationStyle`: accept `'standard' | 'concise'`, fallback to `'standard'`.
  - `highlightKeyPoints`: accept `typeof raw.highlightKeyPoints === 'boolean'`, fallback to `true`.
  - `profileGeneration`: accept non-negative finite integer `Math.floor(raw.profileGeneration)`, fallback to `0`.
- Add serialized atomic helpers using `enqueueSettingsWrite`:
  - `setTranslationStyle(style: TranslationStyle): Promise<Settings>`
  - `setHighlightKeyPoints(enabled: boolean): Promise<Settings>`
- **Single background ordering boundary (`runSerializedProfileOp`):**
  - Export `runSerializedProfileOp<T>(task: () => Promise<T>): Promise<T>` sharing the exact same promise queue as `enqueueSettingsWrite`!
  - Inside `applySettingsPatch` (which runs on this queue):
    - Compute `prevProfileFp = makeTranslationCacheProfile(prevEffective, current.translationStyle)` and `nextProfileFp = makeTranslationCacheProfile(nextEffective, merged.translationStyle)`.
    - Always preserve/advance `profileGeneration`: never let a caller patch regress `profileGeneration` (`merged.profileGeneration = current.profileGeneration`); when `nextProfileFp !== prevProfileFp`, increment `merged.profileGeneration = current.profileGeneration + 1`.
    - Commit `chrome.storage.local.set({ [SETTINGS_KEY]: merged })` first (committed settings are the single source of truth), then immediately mirror `(nextProfileFp, merged.profileGeneration)` into IDB `cacheMeta` inside the **same** `runSerializedProfileOp` turn before releasing the queue (see §4.2.4)!

#### `src/shared/types/messages.ts` & `src/background/router.ts`
- Add runtime RPCs:
  - `{ type: 'SET_TRANSLATION_STYLE'; style: TranslationStyle }`
  - `{ type: 'SET_HIGHLIGHT_KEY_POINTS'; enabled: boolean }`
- Extend page/batch requests with captured originating intent (defaulting to current `settings` only when omitted by legacy callers):
  - `RuntimeRequest` `TRANSLATE_BATCH`: `translationStyle?: TranslationStyle`
  - `RuntimeRequest` `GET_PAGE_TRANSLATION_STATE`: `translationStyle?: TranslationStyle`
  - `RuntimeRequest` `SAVE_PAGE_TRANSLATION_STATE`: `expectedPageUrl?: string; translationStyle?: TranslationStyle; expectedProviderFingerprint?: string; expectedProfileGeneration?: number`
  - `RuntimeRequest` `CLEAR_PAGE_TRANSLATION_CACHE`: `expectedPageUrl?: string; translationStyle?: TranslationStyle; expectedProviderFingerprint?: string; expectedProfileGeneration?: number`
  - `StreamRequest` `TRANSLATE_BATCH`: `translationStyle?: TranslationStyle; expectedPageUrl?: string; expectedProviderFingerprint?: string; expectedProfileGeneration?: number`
  - `StreamRequest` `QUICK_TRANSLATE`: `translationStyle?: TranslationStyle`
- `ContentCommand` `TOGGLE_BILINGUAL` (`Alt+T` keyboard shortcut) keeps existing `off ↔ preferredTranslationMode` behavior; `SET_TRANSLATION_MODE` sets explicit mode.

#### Live Sync Across All 3 Surfaces (`ContentApp`, `PopupApp`, `SettingsView`)
- **`SettingsView.tsx`:** Add `默认译文风格（标准完整 / 精简易懂）` and `译文重点信息标记（柔和标出关键结论与核心术语）` inside the translation preferences card, following the exact dirty-ref + `chrome.storage.onChanged` diffing pattern used for `showFloatingDock` so untouched fields are omitted from ordinary `SAVE_SETTINGS` patches (and `profileGeneration` is never sent in user patches), preventing clobber of concurrent dock/popup toggles.
- **`PopupApp.tsx`:**
  - Add compact `译文风格：标准 | 精简` segmented control (`SET_TRANSLATION_STYLE`) and `译文重点标记：开启 / 关闭` toggle (`SET_HIGHLIGHT_KEY_POINTS`) inside `popup-controls`.
  - Subscribe to `chrome.storage.onChanged` (`local`, key `'luminaread_settings_v1'`) **before** firing the initial `GET_SETTINGS` load, maintaining a monotonic `settingsVersionRef` incremented on every observed storage update.
  - Guard **both** the initial mount `GET_SETTINGS` load **and every full `Settings` RPC response** (`SAVE_SETTINGS`, `SET_SHOW_FLOATING_DOCK`, `SET_DOCK_DOMAIN_HIDDEN`, `SET_TRANSLATION_STYLE`, `SET_HIGHLIGHT_KEY_POINTS`) by capturing `const reqVersion = settingsVersionRef.current` before awaiting and applying the response only if `settingsVersionRef.current === reqVersion`.
- **`ContentApp.tsx`:** Maintain a monotonic `settingsSyncVersionRef` incremented on every `chrome.storage.onChanged` event and guard every full `Settings` snapshot application (`GET_SETTINGS` refresh, initial refresh, and settings RPC responses) with `settingsSyncVersionRef` + unified `profileVersionRef` (see §4.3).

---

### 4.2 Collision-Free Cache Isolation, DB v3 Upgrade Compatibility, LRU Residency, & Transactional Profile Fencing

#### 4.2.1 `src/shared/utils/url.ts` (Collision-Free Namespace, `INV-7` Preserved)
- Keep `makeProviderFingerprint(provider)` **unchanged** (`${provider.type}|${normalizeBaseUrl(provider.baseUrl)}|${provider.model.trim()}`) so `settings.customModelPricing` lookups and provider equality checks remain 100% intact.
- Add `makeTranslationCacheProfile`:
  ```ts
  export function makeTranslationCacheProfile(
    provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'>,
    style: TranslationStyle = 'standard',
  ): string {
    const baseFp = makeProviderFingerprint(provider);
    return style === 'concise' ? `style:concise|${baseFp}` : baseFp;
  }
  ```
- **Why this is collision-free AND upgrade-lossless:**
  - Every `makeProviderFingerprint` starts with a `ProviderType` (`'openai-compatible|'`, `'anthropic|'`, or `'gemini|'`, per `src/shared/types/settings.ts:3`). The reserved prefix `'style:concise|'` lies strictly outside every supported provider type prefix, so model `model-a` in `'concise'` (`style:concise|openai-compatible|...|model-a`) can **never** collide with a user-configured model ID `model-a|style:concise` in `'standard'` (`openai-compatible|...|model-a|style:concise`).
  - `'standard'` uses bare `baseFp`, matching 100% of existing pre-feature DB v3 `translationCache` keys, `pageTranslationStates` rows, and `pageOverrides` without migration.

#### 4.2.2 DB v3 Record Extensions (`src/storage/db.ts` — `DB_VERSION = 3`, Zero Schema Bump)
All new fields are optional properties on existing DB v3 object stores (keyPaths and indexes are unchanged):
```ts
export type TranslationMarkupFormat = 'v1-hl';

export interface TranslationCacheEntry {
  key: string;
  model: string;
  providerFingerprint?: string; // stores makeTranslationCacheProfile(provider, style)
  sourceText: string;
  translation: string;
  markupFormat?: TranslationMarkupFormat; // undefined => legacy pre-highlight entry
  createdAt: number;
  lastUsedAt: number;
}

export interface StyleCacheBucket {
  cacheEpoch: number;
  cachedKeys: string[];
  pageOverrides: Record<string, string>;
  overrideMarkupFormats?: Record<string, TranslationMarkupFormat>; // undefined key => legacy override
  updatedAt: number;
}

export interface PageTranslationState {
  pageUrl: string;
  pageTitle: string;
  mode: PageTranslationMode;
  providerFingerprint: string; // base provider fingerprint: makeProviderFingerprint(provider)
  model: string;
  cacheEpoch: number;
  migratedFromEpoch?: number;
  cachedKeys: string[]; // legacy / standard mirror
  pageOverrides: Record<string, string>; // legacy / standard mirror
  styleBuckets?: Partial<Record<TranslationStyle, StyleCacheBucket>>;
  updatedAt: number;
}

export interface CacheMetaRecord {
  id: string;
  nextEpoch: number;
  globalClearVersion: number;
  clearedEpochsByUrl?: Record<string, number>;
  evictedClearedEpochWatermark?: number;
  clearedEpochsByUrlAndStyle?: Record<string, number>; // key: `${normUrl}|${style}`
  evictedClearedStyleEpochWatermark?: number;
  activeProfileFingerprint?: string; // makeTranslationCacheProfile(effectiveProvider, style)
  activeProfileGeneration?: number;  // strictly monotonic mirror of committed profile generation
}
```

#### 4.2.3 Per-Style Buckets, Shared LRU Residency Contract (`INV-9`), & Unified Reader Hydration (`src/storage/page-state-repo.ts`)
- Extend `ProviderKeyInfo`:
  ```ts
  export type ProviderKeyInfo = Pick<ProviderConfig, 'type' | 'baseUrl' | 'model'> & {
    translationStyle?: TranslationStyle; // defaults to 'standard'
  };
  ```
- **Single shared bucket reader (`readStyleBucket(state, style)`):**
  - If `state.styleBuckets?.[style]` exists, return it.
  - Else if `style === 'standard' && state.providerFingerprint !== ''`, hydrate from legacy top-level `{ cacheEpoch: state.cacheEpoch, cachedKeys: state.cachedKeys ?? [], pageOverrides: state.pageOverrides ?? {}, overrideMarkupFormats: undefined, updatedAt: state.updatedAt }`.
  - Else return an empty bucket `{ cacheEpoch: 0, cachedKeys: [], pageOverrides: {}, overrideMarkupFormats: {}, updatedAt: 0 }`.
  - **Both** `getPageTranslationState` **and** `getPageScopedCachedTranslations` call `readStyleBucket(state, style)` and check `state.providerFingerprint === baseFp` (verifying `entry.providerFingerprint === profileFp`). Pre-feature DB v3 pages (both cached entries and `pageOverrides`) consistently report `matchesActiveProvider = true`, `hasLiveCache = true`, and restore verbatim at **0 tokens**.
- **Retaining both styles & explicit LRU residency guarantee (`INV-9`):**
  - Switching `'standard' ↔ 'concise'` on the SAME base provider (`state.providerFingerprint === baseFp`) NEVER triggers provider migration and NEVER clears the other style's bucket.
  - Commits write into `state.styleBuckets[style]` (keeping top-level `state.cachedKeys` / `state.pageOverrides` mirrored to `styleBuckets.standard` for legacy parity, initializing `styleBuckets.standard` from legacy top-level fields on first write if not yet populated).
  - Switching to a genuinely DIFFERENT base provider (`existing.providerFingerprint !== baseFp && existing.providerFingerprint !== ''`) in **both** `savePageTranslationState` and `commitBatchTranslationsAtomic` explicitly resets `styleBuckets: {}`, `cachedKeys: []`, and `pageOverrides: {}` (never spreading old-provider buckets into the new provider row).
  - **Shared 2,000-entry LRU residency contract (`INV-9`):** Both styles share the existing bounded `translationCache` store (`MAX_CACHE_ENTRIES = 2000`, evicted by `by-lastUsedAt` LRU).
    - Every **surviving** `translationCache` entry and every page-local `pageOverrides` entry (stored on `pageTranslationStates`, unaffected by `translationCache` LRU) is reused at **0 tokens** upon switching back.
    - If capacity pressure evicts an inactive style's `translationCache` entry:
      - `getPageTranslationState` verifies live presence in `translationCache` (or `pageOverrides`) when computing `liveCacheCount` / `hasLiveCache`, so evicted keys are never counted as live.
      - In a **live session**, returning to that style reuses all surviving entries & overrides at 0 tokens and calls the LLM **only** for the evicted missing paragraph(s).
      - In a **passive `cache-only` restore**, evicted misses leave those paragraphs visible in original English, increment `uncachedRestoredCount` (showing `"继续翻译剩余 N 段"`), and make **0 LLM calls** (`INV-1`).
- **Shared-key ownership across active and inactive styles (`collectReferencedKeysByOtherPages`):**
  - Scans legacy top-level `other.cachedKeys` & `Object.keys(other.pageOverrides ?? {})` **AND** every bucket in `Object.values(other.styleBuckets ?? {})` (`bucket.cachedKeys`, `Object.keys(bucket.pageOverrides ?? {})`).
- **Markup provenance (`INV-10`):**
  - `getPageScopedCachedTranslations` returns `translations: Record<number, string>` and `markupFormats: Record<number, TranslationMarkupFormat | undefined>`.
  - Newly written `TranslationCacheEntry` records and new `pageOverrides` entries write `markupFormat: 'v1-hl'` (and `bucket.overrideMarkupFormats[key] = 'v1-hl'`). Legacy pre-feature entries/overrides have `undefined`.

#### 4.2.4 Single-Boundary Profile Publication & Transactional Fencing (`src/storage/settings-store.ts`, `src/background/batch-cache.ts`, `src/background/index.ts`, `src/storage/page-state-repo.ts`)
- **One shared background ordering boundary (`runSerializedProfileOp`):**
  - Model HTTP/LLM inference NEVER runs inside `runSerializedProfileOp` (zero head-of-line blocking on network latency).
  - Every short profile-sensitive metadata read/publish/commit runs inside `runSerializedProfileOp`:
    1. **Profile settings publication (`applySettingsPatch`):** Reads committed settings from `chrome.storage.local`, increments `profileGeneration` iff `nextProfileFp !== prevProfileFp`, commits `chrome.storage.local.set`, and immediately updates `cacheMeta` (`activeProfileFingerprint = nextProfileFp`, `activeProfileGeneration = Math.max(meta.activeProfileGeneration ?? 0, next.profileGeneration)`) **before** releasing the queue.
    2. **Idempotent reconciliation (`reconcileActiveProfileMetaFromCommitted()`):** Runs inside `runSerializedProfileOp` (called once on worker startup in `src/background/index.ts` and lazily inside every profile-sensitive background step). Always **re-reads** fresh committed `settings = await loadSettings()` inside the queue, computes `committedFp = makeTranslationCacheProfile(effective, settings.translationStyle)` and `committedGen = settings.profileGeneration`, and inside an IDB `readwrite` tx on `cacheMeta`:
       - If `meta.activeProfileGeneration === undefined || committedGen > meta.activeProfileGeneration`: sets `meta.activeProfileGeneration = committedGen` and `meta.activeProfileFingerprint = committedFp`.
       - Else if `meta.activeProfileFingerprint !== committedFp` (e.g., an out-of-band storage write in a test changed settings without bumping `profileGeneration`): bumps `meta.activeProfileGeneration = (meta.activeProfileGeneration ?? 0) + 1` and sets `meta.activeProfileFingerprint = committedFp`.
       - Returns `{ settings, activeBaseFp, activeProfileFp, activeProfileGeneration: meta.activeProfileGeneration }`.
       - **Crash & `A → B → A` safety:** If the worker crashes after `chrome.storage.local.set(B, gen=2)` before mirroring `cacheMeta`, and later switches `B → A` (`chrome.storage.local.set(A, gen=3)`), `settings.profileGeneration === 3 > cacheMeta.activeProfileGeneration (1)`, so reconciliation advances `cacheMeta` to generation `3` and rejects any obsolete generation-`1` `A` writer!
    3. **Batch snapshot capture (`prepareBatchTranslation`):** Runs its fast initial `reconcileActiveProfileMetaFromCommitted()` + `getCacheEpochSnapshot(pageUrl, style)` inside `runSerializedProfileOp`, capturing `startProfileGeneration`, `startGlobalClearVersion`, `startNextEpoch`, `startPageEpoch`, `startStyleEpoch`, and `existingProviderFingerprint`, then releases the queue before calling the LLM!
    4. **Final cache commit (`commitBatchCache`):** Runs inside `runSerializedProfileOp`:
       - Calls `reconcileActiveProfileMetaFromCommitted()` (fail-closed if `loadSettings()` throws).
       - Verifies `reconciled.activeProfileFp === batchProfileFp` AND `reconciled.activeProfileGeneration === epochSnap.startProfileGeneration`.
       - Runs `commitBatchTranslationsAtomic` or `putProviderScopedCacheEntries`, which re-validates `globalClearVersion`, `meta.activeProfileGeneration === startProfileGeneration`, `meta.activeProfileFingerprint === batchProfileFp`, page epoch / concurrent migration, and per-style cleared epoch inside the **same** IDB `readwrite` transaction!
       - Because settings publication (`chrome.storage.local.set` + `cacheMeta` mirror) AND final cache commits share `runSerializedProfileOp`, NO writer can slip into the window between `chrome.storage.local.set` and the `cacheMeta` update!
    5. **`SAVE_PAGE_TRANSLATION_STATE` (`router.ts`):** Runs inside `runSerializedProfileOp`: re-reads committed settings + reconciles `cacheMeta`, checks optional `expectedPageUrl` (rejecting mismatch against authoritative sender URL on scoped calls), checks optional `expectedProviderFingerprint` / `translationStyle` / `expectedProfileGeneration` against reconciled state, and validates `expectedProfileGeneration` + `expectedProfileFingerprint` inside `savePageTranslationState`'s IDB `readwrite` transaction so a delayed page-state save from an old provider/generation can never migrate a row back!

#### 4.2.5 Originating-Intent-Bound Page Clear (`CLEAR_PAGE_TRANSLATION_CACHE`, `F-005`)
- Before clicking/sending, `ContentApp.handleRetranslate()` captures from committed `settingsRef.current` and `activePageUrlRef.current`:
  - `expectedPageUrl = activePageUrlRef.current` (normalized)
  - `expectedProviderFingerprint = makeProviderFingerprint(effectiveProvider)`
  - `translationStyle = settingsRef.current.translationStyle`
  - `expectedProfileGeneration = settingsRef.current.profileGeneration`
- Sends `CLEAR_PAGE_TRANSLATION_CACHE` with `{ pageUrl: expectedPageUrl, expectedPageUrl, expectedProviderFingerprint, translationStyle, expectedProfileGeneration }`.
- In `router.ts` (inside `runSerializedProfileOp`):
  1. Compute `authoritativeUrl = resolveAuthoritativePageUrl(message.pageUrl, sender, true)`.
  2. **Scoped URL mismatch rejection:** Whenever `message.expectedPageUrl` is provided, verify `normalizePageUrl(message.expectedPageUrl) === authoritativeUrl`; if the tab navigated from page X to page Y while clear was delayed, reject with `{ ok: false, code: 'PAGE_MISMATCH', error: '当前页面已切换，请重试。' }` without touching IDB! (Legacy callers omitting `expectedPageUrl` keep existing strict tab-URL binding.)
  3. Run `reconcileActiveProfileMetaFromCommitted()` and verify every supplied expectation (`expectedProviderFingerprint === activeBaseFp`, `translationStyle === settings.translationStyle`, `expectedProfileGeneration === settings.profileGeneration`); on any mismatch (including delayed `standard → concise → standard` where generation advanced!), reject with `{ ok: false, code: 'PROFILE_MISMATCH', error: '当前翻译配置已变更，请重试。' }`.
  4. Run `clearPageTranslationCache(authoritativeUrl, { targetBaseProviderFp: activeBaseFp, translationStyle: activeStyle, expectedProfileGeneration: reconciled.activeProfileGeneration })`.
  5. Inside `clearPageTranslationCache`'s IDB `readwrite` tx: re-validate `meta.activeProfileGeneration === expectedProfileGeneration && meta.activeProfileFingerprint === expectedProfileFp`; if mismatched, abort (`{ clearedCount: 0, newEpoch: meta.nextEpoch, aborted: true }`) without deleting any keys.
  6. If `cleared.aborted === true`, `router.ts` returns `{ ok: false, code: 'PROFILE_MISMATCH', error: '当前翻译配置已变更，请重试。' }` so `sendBgMessage` **throws** in `ContentApp.handleRetranslate()`, ensuring paid retranslation NEVER starts after an aborted clear!
  7. Otherwise inside the clear tx: increment `meta.nextEpoch += 1`, record `clearedEpochsByUrlAndStyle[`${normUrl}|${activeStyle}`] = meta.nextEpoch` (bounded LRU with `evictedClearedStyleEpochWatermark`). If `target` exists under `targetBaseProviderFp`, clear ONLY `target.styleBuckets[activeStyle]` (mirroring empty top-level legacy arrays only if `activeStyle === 'standard'`), leave the opposite style's bucket/overrides untouched, and delete only unshared keys from that cleared bucket. If `target` is absent or belongs to another provider, never delete another provider's keys — only record the per-style cleared epoch (and marker bucket if absent) to fence pre-clear batches for `(normUrl, activeStyle)`.
- Back in `ContentApp.handleRetranslate()`: re-verify `!syncPageUrlIfChanged()`, `pageGenerationRef`, `intentSeqRef`, `profileVersionRef`, and `settingsRef.current.profileGeneration === expectedProfileGeneration` before calling `onRetranslatePage(targetMode, { translationStyle: capturedStyle, expectedPageUrl, expectedProviderFingerprint, expectedProfileGeneration })` and `SAVE_PAGE_TRANSLATION_STATE({ pageUrl: expectedPageUrl, expectedPageUrl, pageTitle, mode: targetMode, translationStyle: capturedStyle, expectedProviderFingerprint, expectedProfileGeneration })`.
- **Forced-retranslation admission check (`F-005`):** `BilingualTranslator.retranslateCurrentPage` stores the captured forced-session intent `{ expectedPageUrl, expectedProviderFingerprint, translationStyle, expectedProfileGeneration }` and forwards it on every `bypassCache: true` `TRANSLATE_BATCH` stream request (`src/content/index.ts` → `stream-handler.ts`). Inside `prepareBatchTranslation`'s serialized `runSerializedProfileOp` step, whenever any expected intent field (`expectedPageUrl`, `expectedProviderFingerprint`, `expectedProfileGeneration`) is supplied, validate it against the authoritative URL and reconciled committed profile **before** constructing an LLM client or calling the model — aborting cleanly with `PROFILE_MISMATCH` / `PAGE_MISMATCH` if the profile or page moved across an intervening round trip (`A → B → A`).

---

### 4.3 FloatingDock 3-State Cycle, Complete Trust Contract, & Content Session Synchronization

#### `src/content/components/FloatingDock.tsx`
- **Main button (`lr-dock-toggle`) click:**
  - Cycles through all 3 modes sequentially via `onCycleMode`: `off → bilingual → chinese → off`.
  - Drag threshold (`> 6px`) suppresses click and commits `topRatio`.
  - Collapsed badge shows:
    - `off`: `译`
    - `bilingual`: `双` (plus tiny `<span className="lr-dock-style-tag">简</span>` when `translationStyle === 'concise'`)
    - `chinese`: `中` (plus tiny `<span className="lr-dock-style-tag">简</span>` when `translationStyle === 'concise'`)
  - Tooltip (`title`) previews the exact next transition:
    - `off`: `当前：原文 · 点击切换为双语（可上下拖动）`
    - `bilingual`: `当前：双语 · 点击切换为纯中文（可上下拖动）`
    - `chinese`: `当前：纯中文 · 点击恢复原文（可上下拖动）`
- **Complete `isTrusted` enforcement (`INV-5`):**
  - Check `isAllowedEvent(e, requireTrustedEvents)` **before** mutating dock state on EVERY handler:
    - `handleToggleClick`, `handleTogglePointerDown`, `handleToggleMouseDown`
    - Window drag `onMove` (`pointermove` / `mousemove`) AND `onEnd` (`pointerup` / `mouseup`) — an injected untrusted `pointermove`/`mousemove` during a trusted drag MUST NOT mutate the live or committed `topRatio`
    - `handleExpandClick` (panel open/collapse + usage refresh)
    - Document `keydown` (`Escape`) and outside-click (`pointerdown` / `mousedown`) dismissal listeners
    - Mode select, style select (`标准 | 精简`), highlight toggle (`重点标记`), continue live translation, retranslate, and hide-on-site buttons.
- **Expanded `FloatingDock` panel layout:**
  ```
  ┌──────────────────────────────────────┐
  │ ● LuminaRead               页面翻译  │
  │ [  原文  |  双语  |  纯中文  ]        │
  │ 译文风格   [  标准  |  精简  ]        │
  │ 重点标记               [ 已开启 ]     │
  │ (继续翻译剩余 N 段 — 仅缓存恢复缺段时) │
  │ ┌ 本页用量 ────────────────────────┐ │
  │ │ 1.3k tok   $0.0024  [实测]       │ │
  │ │ 输入 800 · 输出 450              │ │
  │ │ 持久化缓存命中 5 段 · 省 ~420 tok │ │
  │ │ 模型：codex/gpt-6.2-sol          │ │
  │ └──────────────────────────────────┘ │
  │ [ 清本页缓存并重译 ]      [ 本站隐藏 ] │
  └──────────────────────────────────────┘
  ```

#### `src/content/index.ts`, `ContentApp.tsx`, & `BilingualTranslator` Style/Session Contract
- **Bootstrap & batch profile propagation (`src/content/index.ts`):**
  - Initialize `new BilingualTranslator({ style: initialSettings.bilingualStyle, translationStyle: initialSettings.translationStyle, highlightKeyPoints: initialSettings.highlightKeyPoints, ... })`.
  - Capture `sessionTranslationStyle = this.translationStyle` on session start (`startObservers` / `setMode` / `restoreCachedMode` / `retranslateCurrentPage`) and pass `translationStyle: sessionTranslationStyle` in `TranslateBatchOptions` on every `translateBatch` / `translateBatchStream` call, forwarded in `src/content/index.ts` to `openBgStream({ kind: 'TRANSLATE_BATCH', ..., translationStyle: options?.translationStyle })`.
- **Distinct style-change transitions (`BilingualTranslator.setTranslationStyle(style, options?: { allowLiveFromCacheOnly?: boolean })`):**
  - Early no-op guard: return early **only** when `this.translationStyle === style && !(options?.allowLiveFromCacheOnly && this.restoreCacheOnly && this.mode !== 'off')`.
  - Transition table:
    1. **`mode === 'off'`:** Update `this.translationStyle = style`, call `this.clearMemoryCache()`, stay `'off'` (**0 LLM calls**).
    2. **`mode !== 'off'` AND `restoreCacheOnly === true` AND `!options?.allowLiveFromCacheOnly` (passive external broadcast from another tab / Popup / Settings):**
       - Stay strictly **`cache-only`** (**0 LLM calls**, `INV-1`!).
       - Update `this.translationStyle = style`, clear memory cache, clean up active blocks, and restart `restoreCachedMode(prevMode)` under the new `style` — renders surviving cached entries & overrides at 0 tokens, leaves misses in English, and freshly recalculates `uncachedRestoredCount`.
    3. **`mode !== 'off'` AND (`restoreCacheOnly === false` OR `options?.allowLiveFromCacheOnly === true`):**
       - Update `this.translationStyle = style`, clear memory cache, clean up active blocks, clear `restoreCacheOnly = false` and `uncachedRestoredSet`, emit restore state, and restart live observers in `prevMode` under the new `style`.
- **Highlight toggle (`BilingualTranslator.setHighlightKeyPoints(enabled)`):**
  - Sets `this.highlightKeyPoints = enabled` and updates `block.dataset.lrHighlights = enabled ? 'on' : 'off'` on every injected block (**0ms, 0 LLM calls, 0 cache clear**).
- **Freshness guard & committed-first local dock authorization (`ContentApp.tsx`, `F-003`):**
  - Maintain `settingsSyncVersionRef` (incremented on every `chrome.storage.onChanged` event) and `profileVersionRef` (incremented whenever effective `(provider, translationStyle)` or `profileGeneration` changes).
  - Guard EVERY full `Settings` snapshot application (`GET_SETTINGS` refresh at `ContentApp.tsx:789` and settings RPC responses) by capturing `reqSyncVersion = settingsSyncVersionRef.current` before awaiting and discarding stale responses when `settingsSyncVersionRef.current !== reqSyncVersion` (or when `response.profileGeneration < settingsRef.current.profileGeneration`).
  - `loadPageStateAndUsage` captures `startProfileVersion` and passes `translationStyle: capturedStyle` in `GET_PAGE_TRANSLATION_STATE`; discards stale responses when `profileVersionRef.current !== startProfileVersion`. If an initial auto-restore lookup was pending when profile changed while still in `'off'` with unchanged `intentSeqRef`, immediately re-triggers `loadPageStateAndUsage` for the new profile.
  - **Committed-first local dock style switch (`handleSelectTranslationStyle(nextStyle)`):**
    - Capture `const reqSyncVersion = settingsSyncVersionRef.current` and monotonic `localStyleSeq`, then await `const committed = await sendBgMessage<Settings>({ type: 'SET_TRANSLATION_STYLE', style: nextStyle })` **before** dispatching live translation in `nextStyle`.
    - Inside `settings-store.ts`, after `chrome.storage.local.set` succeeds, the immediate `cacheMeta` mirror update is best-effort (never failing the RPC after committed storage write succeeded — any transient IDB mirror error is automatically reconciled on the next startup or serialized `reconcileActiveProfileMetaFromCommitted()` call).
    - If `SET_TRANSLATION_STYLE` **fails** (storage write rejected), do NOT start an uncommitted live session — keep committed settings & current translator state intact.
    - Once `SET_TRANSLATION_STYLE` **commits**, apply the **same freshness guard** to live authorization as to settings assignment: authorize live upgrade (`onSetTranslationStyle(committed.translationStyle, { allowLiveFromCacheOnly: true })`) **only if** this request is still the latest `localStyleSeq` on the same page AND `committed.profileGeneration >= settingsRef.current.profileGeneration` (and when `settingsSyncVersionRef.current !== reqSyncVersion`, only when `settingsRef.current.profileGeneration === committed.profileGeneration && settingsRef.current.translationStyle === committed.translationStyle`, i.e., a matching storage event arrived ahead of the RPC reply — never when a newer conflicting profile generation already superseded it!).

---

### 4.4 Key-Point Highlighting (`[[hl]]...[[/hl]]`), End-to-End Provenance, & Concise Prompts

#### Wire Format Revision & Prompt Rules (`src/llm/prompts.ts`)
- **Explicit wire format:** Key-point highlights use unambiguous paired delimiters **`[[hl]]...[[/hl]]`** (replacing `==...==` so programming/math equality operators `a == b && c == d`, `a==b`, `===` are never misparsed).
- **Reversible escaping coordinated with opaque backtick spans (`INV-6`, `F-008`):**
  - `sanitizeUntrustedText` neutralizes `<untrusted_*>` prompt-injection tags everywhere (including inside backticks).
  - For `[[hl]]` / `[[/hl]]` escaping, `sanitizeUntrustedText` splits on single-line backtick inline code spans `` `[^`\n]+` ``:
    - **Outside backtick spans:** escapes `\[[hl]]` → `\\[[hl]]`, `\[[/hl]]` → `\\[[/hl]]`, `[[hl]]` → `\[[hl]]`, and `[[/hl]]` → `\[[/hl]]`.
    - **Inside backtick spans `` `...` ``:** leaves `[[hl]]` / `[[/hl]]` **unescaped** so code spans match the parser's opaque backtick handling with **zero spurious backslashes** on round-trip!
  - Prompts instruct the model:
    - Preserve `\[[hl]]` / `\[[/hl]]` as escaped literal text outside backticks, and keep backtick inline code spans `` `...` `` verbatim.
    - Wrap ONLY the 1–2 most critical conclusions, key warnings, core concepts, or essential actions in each substantive section with `[[hl]]...[[/hl]]` (each highlight concise, ~4–18 Chinese chars; never wrap whole sentences or short headings/labels; never span line breaks or nest `[[hl]]` inside `[[hl]]`).
    - Preserve source `**bold**` markers, technical acronyms (`AI`, `API`, `SSH`, `UFW`, `IP`, `MITRE`, `ATT&CK`, `LLM`, etc.), line breaks (`\n`), and list prefixes (`- ` / `1. `).
- **Standard mode (`'standard'`):** Translate every section completely from first word to last word — never summarize, omit bullets, or truncate.
- **Concise mode (`'concise'`):** Rewrite into plain, easy-to-understand, concise Simplified Chinese ("说人话"): cut redundant phrasing and compress verbose multi-sentence paragraphs by ~40%–60% while retaining **every** concrete technical fact (numbers, IPs, ports, command flags, error codes, negations such as "no evidence of breach", acronyms, step instructions, security conclusions) and list structure. **Fact retention takes strict priority over compression** whenever a passage is already dense or short.
- Apply the same `style` and `[[hl]]...[[/hl]]` instructions across `buildSectionedBatchMessages`, `buildBilingualBatchMessages`, and `buildQuickTranslateMessages` (for EN→ZH direction), preserving all `<untrusted_title>` / `<untrusted_context>` / `<untrusted_source>` defenses.

#### End-to-End Provenance Transport & Memory Reuse (`INV-10`, `F-008`)
- Every cached/live translation carries `{ text: string; markupFormat?: TranslationMarkupFormat }` end-to-end across all streaming and client reuse boundaries:
  1. `getPageScopedCachedTranslations` returns `markupFormats: Record<number, TranslationMarkupFormat | undefined>` (`undefined` for pre-feature DB v3 entries and legacy `pageOverrides`; `'v1-hl'` for new entries/overrides).
  2. `StreamEvent` `BATCH_PROGRESS` carries `markupFormat?: TranslationMarkupFormat`; `StreamDonePayload` carries `translationMarkupFormats?: Array<TranslationMarkupFormat | undefined>` aligned with `translations`.
  3. `src/shared/messaging.ts` (`BgStreamHandlers.onBatchProgress` and `openBgStream`) explicitly forwards `markupFormat: ev.markupFormat`.
  4. `src/content/index.ts` (`translateBatchStream`) forwards `ev.markupFormat` to `onProgress(index, text, done, markupFormat)` and resolves structured batch items (`Array<{ text: string; markupFormat?: TranslationMarkupFormat }>` or parallel metadata, keeping plain `string[]` test mocks supported with default `'v1-hl'` for live outputs).
  5. `BilingualTranslator` stores `Map<string, { text: string; markupFormat?: TranslationMarkupFormat }>` in its in-memory cache so reusing a legacy entry on a second paragraph preserves `markupFormat: undefined` (`enableHighlights: false`)!
  6. **Legacy non-streaming `RuntimeRequest` `TRANSLATE_BATCH` (`router.ts`):** Explicitly remains a plain `string[]` compatibility RPC (not used by the content script's streaming renderer); legacy cached entries are returned as their raw stored string untouched, while newly translated items persist to IDB with `markupFormat: 'v1-hl'`.

#### Single Safe Inline Parser (`src/shared/utils/inline-markup.ts`)
```ts
export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'bold'; value: string; highlight?: boolean }
  | { type: 'highlight'; value: string; bold?: boolean };

export interface InlineMarkupOptions {
  enableHighlights?: boolean; // false for legacy pre-v1-hl cached entries
  streaming?: boolean;        // true during live streaming deltas
}

export function parseSafeInlineMarkup(text: string, options?: InlineMarkupOptions): InlineToken[];
export function stripSafeInlineMarkup(text: string, options?: Pick<InlineMarkupOptions, 'enableHighlights'>): string;
```
- **Linear, backtracking-free scanner used uniformly for streaming, final rendering, and plain-text copy:**
  1. **Opaque backtick spans:** Single-line `` `[^`\n]+` `` spans emit literal `{ type: 'text', value: '`...`' }` without interpreting `[[hl]]`, `\[[hl]]`, or `**` inside them (matching `sanitizeUntrustedText` leaving backtick spans unescaped).
  2. **Legacy compatibility (`enableHighlights: false`):** Legacy DB v3 cache entries and legacy `pageOverrides` (`markupFormat === undefined`) disable `[[hl]]` / `\[[hl]]` parsing completely — rendering only `**bold**` and preserving literal `[[hl]]example[[/hl]]` verbatim.
  3. **Reversible escapes (`enableHighlights: true`):** `\\[[hl]]` → literal `\[[hl]]`; `\\[[/hl]]` → literal `\[[/hl]]`; `\[[hl]]` → literal `[[hl]]`; `\[[/hl]]` → literal `[[/hl]]`.
  4. **Highlight & bold spans (`enableHighlights: true`):**
     - Closed single-line `[[hl]]...[[/hl]]` (non-empty, up to 120 chars, supporting `**bold**` inside or around) emits highlight tokens.
     - During `streaming: true`: suppresses incomplete trailing tag/escape prefixes (`[`, `[[`, `[[h`, `[[hl`, `[[hl]`, `[[/`, `[[/h`, `[[/hl`, `[[/hl]`, `\`, `\[`, `\[[`, `\[[/`, etc.) at the end of the buffer, and renders an active single-line open `[[hl]]...` as highlight tokens for zero raw-tag flicker.
     - During `streaming: false`: any malformed/truncated unclosed `[[hl]]` or stray `[[/hl]]` marker is stripped without deleting surrounding prose (while escaped `\[[hl]]` always renders literal `[[hl]]`).
  5. **Plain-text copy (`stripSafeInlineMarkup`):** Concatenates token `value`s from `parseSafeInlineMarkup(text, { enableHighlights, streaming: false })`. `DialogBubble.tsx` (`handleCopy`) copies `stripSafeInlineMarkup(displayText, { enableHighlights: true })`.
- **`src/content/bilingual-translator.ts` (`renderSafeFormattedText`)** & **`src/content/components/DialogBubble.tsx`**: construct pure DOM nodes (`document.createTextNode`, `<strong>`, `<mark class="lr-key-highlight">`) or safe React elements (zero `innerHTML` / `dangerouslySetInnerHTML`), setting `block.dataset.lrHighlights = this.highlightKeyPoints ? 'on' : 'off'`.
- **`src/content/styles/page-markers.css` & `src/content/styles/shadow.css`:**
  - Soft warm amber highlight (`background: rgba(234, 179, 8, 0.22); color: inherit; border-bottom: 1.5px solid rgba(217, 155, 38, 0.55); padding: 0.04em 0.22em; border-radius: 3px; box-decoration-break: clone;`).
  - `[data-lr-highlights="off"] mark.lr-key-highlight` strips background, border-bottom, and padding cleanly (0ms CSS-only toggle).

---

### 4.5 Expanded DOM Coverage, Control Preservation, Semantic Nesting, & Prerequisite Edge-Case Fixes

#### `src/shared/utils/text.ts`
- Keep `isEnglishText(text)` unchanged for backwards compatibility.
- Add `isTranslatableProseText(text: string, options?: { minChars?: number; minLatin?: number }): boolean`:
  - Default `minChars = 8`, `minLatin = 6` (for `<p>`, `<li>`, `<td>`, `<th>`, `<dd>`, `<blockquote>`, `<figcaption>`), and `{ minChars: 12, minLatin: 8 }` for leaf `<div>`.
  - Rejects pure numbers/timestamps/URLs/paths (`https://...`, `/var/log/...`, `10.0.0.5:22`) and Chinese-dominant text (`latinMatches.length / (latinMatches.length + cjkMatches.length) >= 0.45`).
  - For short strings (`< 12` Latin letters), requires `>= 2` English word tokens (`/[A-Za-z]{2,}/g`) OR 1 substantive word `>= 6` letters with sentence punctuation, so UI badges (`OK`, `v2.1`, `SSH`) stay skipped while real phrases (`"Log analysed."`, `"Port 22 SSH"`, `"Step 1: Go"`, `"Yes, it is"`) ARE translated.

#### `src/content/bilingual-translator.ts`
1. **Expanded `CANDIDATE_SELECTOR`:**
   `'p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, dd, dt, figcaption, summary, legend, label, div'`
2. **Relaxed `EXCLUDED_ANCESTORS` (remove blanket `aside` and `form`):**
   `'nav, header, footer, pre, code, kbd, samp, script, style, noscript, svg, button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), #luminaread-root, .lr-bilingual-block'`
3. **Single Native-Control Predicate & Complete Mutation Routing (`INV-4`, `F-007`):**
   - `isBlockingFormControl(el: Element): boolean`: returns `true` for `FORM`, `INPUT`, `TEXTAREA`, `SELECT`, `[contenteditable]:not([contenteditable="false"])`, or `<button>` whose effective HTML behavior submits/resets a form — explicit `type="submit"` or `type="reset"` (case-insensitive), OR omitted/invalid `type` when form-associated (`(el as HTMLButtonElement).form !== null || el.closest('form') !== null || el.hasAttribute('form')`).
   - `hasBlockingFormControlDescendant(el: HTMLElement): boolean`: used identically by **both** `collectReadableBlocksIn` (discovery) **and** `isEligibleReadableElement` (live mutation checks). Any block containing a nested `<form>` or blocking form control is excluded.
   - `hasOperableInlineControl(el: HTMLElement): boolean`: returns `true` when an eligible block contains any non-blocking inline `<button>` (e.g., inline glossary trigger inside `<p>` or leaf `<div>`).
   - **Leaf `<div>` with inline glossary `<button>`:** Remove `if (el.tagName === 'DIV') return false;` and allow leaf `<div>` containing non-blocking inline `<button>` whenever `extractTextExcludingButtons(el).length >= MIN_NON_BUTTON_TEXT_CHARS (8)` (still rejecting button-only containers like `<div><button>Start VM</button></div>`).
   - **Chinese-mode inline control preservation + attribute & child mutation routing (`F-007`):**
     - In `applyModeToBlock(sourceEl, block)`: when `this.mode === 'chinese'` AND `hasOperableInlineControl(sourceEl)` is `true`, retain the bilingual layout (`block.dataset.lrMode = 'bilingual'`, do NOT set `lrHiddenSource` or `lrHiddenNested`) so the inline button remains visible and operable.
     - Expand `MutationObserver` `attributeFilter` to `['contenteditable', 'type', 'form']`.
     - In `handleMutations`, when `mutation.type === 'attributes'` and `mutation.target instanceof HTMLElement`:
       1. Keep ancestor-to-descendant invalidation (`tracked === mutation.target || mutation.target.contains(tracked)`) so mutating `contenteditable` on an ancestor still invalidates every tracked descendant.
       2. **Route descendant attribute mutations to the tracked source ancestor:** call `const trackedAncestor = this.findTrackedSourceForNode(mutation.target);` — if found (e.g., a `<button>` inside a tracked `<p>` or `<div>` changed `type`, `form`, or `contenteditable`), add `trackedAncestor` to `updatedTrackedSources` so `recheckSingleSourceBlock(trackedAncestor)` runs!
       3. Also set `hasExternalAddition = true` on attribute mutations (`contenteditable`, `type`, `form`) so a previously excluded block whose control became non-blocking (e.g., `<button type="submit">` → `type="button"`, or `contenteditable="true"` → `"false"`) is newly discovered by `observeReadableBlocks()`!
     - In `recheckSingleSourceBlock(sourceEl)`:
       1. First check `!isEligibleReadableElement(sourceEl)` — immediately removes block, clears tracking, and unhides source if a blocking form control was inserted or a button mutated to submit/form-associated.
       2. Even when `nextText === prevText && !blockDetached`, if `existingBlock` is connected, re-run `this.applyModeToBlock(sourceEl, existingBlock)` so dynamically adding/removing an empty/icon-only inline `<button aria-label="...">` or changing control attributes immediately updates visibility!
4. **Valid Phrasing Nesting for `<summary>`, `<legend>`, `<label>`, & Heading-Based `<summary>` (`F-013`):**
   - Block-level nesting: `NEST_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DD', 'DT', 'FIGCAPTION'])` (renders `<div class="lr-bilingual-block">` inside `sourceEl`).
   - Phrasing-level nesting: `PHRASING_NEST_TAGS = new Set(['SUMMARY', 'LEGEND', 'LABEL'])` — plus heading elements whose direct parent is `<summary>` (`/^H[1-6]$/.test(sourceEl.tagName) && sourceEl.parentElement?.tagName === 'SUMMARY'`).
   - When `placement.phrasingNest` is `true`, `renderTranslation` creates `<span class="lr-bilingual-block">` nested inside `sourceEl` (valid HTML phrasing content inside `<summary>`, `<legend>`, `<label>`, and `<h2>` inside `<summary>`, never inserting a `<div>` inside `<summary>` or `<legend>`).
   - Clicking visible translated text inside `<label for="...">` or `<summary>` natively activates the associated input / toggles `<details>` in **both** `'bilingual'` and `'chinese'` modes.
5. **Dominant-`<main>` Precondition + Semantic Panel Qualification (`F-006`):**
   - Preserve the existing dominant-`<main>` gate: ONLY run main-vs-outside filtering when `isBodyRoot && mains.length === 1 && mainBlocks.length >= 2 && mainChars / allChars >= 0.5` (where `mains = findTopLevelMainElements(root)` matching `main, [role="main"]`). On pages with `0` or `>= 2` main landmarks or a non-dominant `<main>`, return **`allBlocks`** unchanged.
   - When a single dominant `<main>` IS present:
     - Keep all blocks inside `mainEl`.
     - For outside-`<main>` blocks inside a **semantic content container** (`aside, [role="complementary"], [role="dialog"], [aria-modal="true"], article, form`): keep whenever the container has **`>= 1` eligible readable block**.
     - For outside-`<main>` blocks inside a **generic non-semantic wrapper** (plain `<div>` or `<section>`): group by nearest top-level non-`body` wrapper and keep ONLY when substantive (**`>= 2` eligible blocks OR total English text `>= 60` chars**), keeping small promo widgets excluded.
6. **Short-label / heading tags (`h1`..`h6`, `summary`, `dt`, `legend`, `label`):**
   - Use `isTranslatableHeadingText(text)` (`>= 3` Latin letters, `>= 50%` Latin ratio).
7. **Leaf `<div>` children rule (`LEAF_DIV_FORBIDDEN_CHILDREN`):**
   - Keep forbidding nested block tags (`p, div, h1..h6, ul, ol, li, blockquote, table, pre, section, article, nav, header, footer, aside`).
8. **Prerequisite 7 edge-case fixes folded cleanly:**
   - **`F-003` (+ `F-009`):** In `stream-parser.ts` `parseBatchTranslations`, after handling `<<<P1>>>`, top-level JSON array, and bracketed `[k]` headers, check `hasAmbiguousRepeatedPlainSectionNumber(lines, expectedCount)` and return `[]` **before** BOTH the blank-line paragraph fallback AND the single-line fallback.
   - **`F-014`:** In `stream-parser.ts` `parseBatchTranslations` for `expectedCount === 1`, strip only a leading `[1] ` bracket wrapper (never stripping a real `1. ` ordered list item).
   - **`F-004` (+ `F-010`):** Use ONE shared cleaner `stripQuickTranslateWrappers(raw, { streaming })` for BOTH `QUICK_TRANSLATE` `DELTA` and `DONE`: removes closed `<untrusted_title>...</untrusted_title>` / `<untrusted_context>...</untrusted_context>` anywhere (preserving clean prose before and after closed echoes), strips outer code fences and `<untrusted_source>`/`</untrusted_source>`, truncates any unclosed `<untrusted_title>`/`<untrusted_context>` (leading or trailing), and strips trailing partial opening/closing wrapper tags.
   - **`F-009` (viewport):** In `bilingual-translator.ts` `isNearViewport(el)`, when `el.dataset.lrHiddenSource === 'true'`, measure the connected sibling `.lr-bilingual-block`'s `getBoundingClientRect()`.
   - **`F-015` (grid):** In `bilingual-translator.ts` `isMultiColumnOrHorizontalSelf`, strip `[named-line]` CSS grid line tokens (`cols.replace(/\[[^\]]*\]/g, ' ')`) before counting column tracks.
   - **`F-016` (bypass):** In `bilingual-translator.ts` `drainQueue`, preserve `this.bypassElements` membership when deferring an offscreen forced-retranslation block back to `IntersectionObserver`.
   - **`F-017` (+ `F-011`):** In `bilingual-translator.ts` `runBatch` `finally`, if `latestText` became empty or non-translatable while a live batch was in flight, call `removeBlockAndResetSource(el)`, `this.sourceTextByElement.delete(el)`, and prune `this.uncachedRestoredSet` (emitting restore state if changed) so identical source text can recover (`A → empty → A`).

---

## 5. Explicit Calls & Acceptance Testing Matrix

### Explicit Design Calls
- **`Alt+T` shortcut vs FloatingDock click:** Clicking the collapsed `FloatingDock` button cycles all 3 modes (`off → bilingual → chinese → off`), while `Alt+T` (`TOGGLE_BILINGUAL`) keeps toggling `off ↔ preferredTranslationMode`.
- **Quick-translate (`翻译` floating button) style awareness:** `DialogBubble` in `'translate'` mode forwards active `settings.translationStyle`, renders `[[hl]]...[[/hl]]` highlights when `settings.highlightKeyPoints` is on, and copies plain text via `stripSafeInlineMarkup`.
- **Existing test update note:** `tests/content/bilingual-translator.test.ts` currently asserts `<div id="short-div">Short leaf div text.</div>` (20 chars) is skipped under the old 25-char minimum. Under the improved 12-char leaf-div coverage rule, a 20-char English phrase is intentionally translated; update that fixture to test a genuinely non-prose UI badge (e.g. `OK 12` / `v2.1`) while adding positive coverage tests for 14–22 char English divs, `<aside>`, `<form>` prose/labels, `<summary>`, `<summary><h2>...</h2></summary>`, `<dt>`, `<figcaption>`, `<legend>`, and inline-button leaf `<div>`s.

### Verification & Testing Matrix
1. **Inline Markup, End-to-End Provenance, & Copy (`tests/shared/inline-markup.test.ts`, `tests/content/bilingual-translator.test.ts`, `DialogBubble.test.tsx`):**
   - `**bold**`, `[[hl]]highlight[[/hl]]`, 1-level nesting (`**[[hl]]...[[/hl]]**`, `[[hl]]**...**[[/hl]]`).
   - Literal repeated equality operators (`a == b && c == d`, `x==1 && y==2`, `===`) preserved untouched in streaming, final rendering, and copy.
   - Full round-trip tests through `sanitizeUntrustedText` → mock LLM → `parseSafeInlineMarkup` for BOTH:
     - Outside backticks: `Use [[hl]]example[[/hl]] here` → `\[[hl]]example\[[/hl]]` → renders literal `[[hl]]example[[/hl]]` (no fake `<mark>`, no extra backslash).
     - Inside backticks: `` Use `[[hl]]example[[/hl]]` here `` → stays unescaped in prompt → renders literal `` `[[hl]]example[[/hl]]` `` (no fake `<mark>`, no extra backslash).
   - End-to-end legacy provenance round-trip: seeded legacy DB v3 entry containing literal `[[hl]]legacy[[/hl]]` flows through `getPageScopedCachedTranslations` → `BATCH_PROGRESS` / `DONE` (`openBgStream` + `src/content/index.ts` bridge) → `BilingualTranslator` render #1 → `BilingualTranslator` in-memory cache reuse on paragraph #2, preserving literal `[[hl]]legacy[[/hl]]` on **both** paragraphs!
   - `DialogBubble` clipboard copy strips `[[hl]]`/`[[/hl]]` via `stripSafeInlineMarkup` while preserving literal `==` and escaped literal `[[hl]]`.
2. **Cache Isolation, DB v3 Upgrade, LRU Residency, & Transactional Fencing (`tests/storage/page-state-repo.test.ts`, `tests/background/router.test.ts`, `tests/background/stream-handler.test.ts`):**
   - Collision-free namespace test: `model-a` (`concise`) vs `model-a|style:concise` (`standard`) on the same endpoint never collide across `openai-compatible`, `anthropic`, and `gemini`.
   - Seeded pre-feature DB v3 row (both cached entries + `pageOverrides`, no `styleBuckets`, no `markupFormat`): verifies BOTH `getPageTranslationState` AND `getPageScopedCachedTranslations(restrictToPageKeys: true)` restore all cached & overridden text at 0 LLM calls.
   - Round-trip `standard (with pageOverride) → concise → standard` + capacity-pressure LRU test (`maxCacheEntries: 2`, `F-016`): verifies surviving entries & `pageOverrides` reuse at 0 tokens, evicted inactive entries report as misses in `cache-only` restore (0 LLM calls, `uncachedRestoredCount` incremented), live return re-translates only evicted misses, and Page B's inactive `standard` bucket protects shared keys when Page A clears `standard`.
   - Real provider switch (Provider A → Provider B): drops old-provider `styleBuckets` in both `savePageTranslationState` and `commitBatchTranslationsAtomic`.
   - Single-boundary publication & crash/interleaving tests (`F-004`):
     - Publication gap test: pause old `A` commit before `runSerializedProfileOp`, trigger `A → B` switch, verify `A` cannot commit during or after `chrome.storage.local.set(B)` + `cacheMeta` update.
     - Interrupted mirror + `A → B → A` test: simulate `settings.profileGeneration` advancing `1 → 2 → 3` (returning to `A` after interrupted mirror on `B`) and verify a generation-`1` `A` writer is rejected after reconciliation.
     - Paused `SAVE_PAGE_TRANSLATION_STATE` from old provider/generation is rejected inside the ordering boundary and IDB tx.
   - Originating-intent clear tests (`F-005`):
     - Delayed `standard` clear across `standard → concise → standard` fails with `PROFILE_MISMATCH` due to advanced `expectedProfileGeneration` (does not clear refreshed entries); ALSO test a `bypassCache: true` batch delayed after a successful clear across `A → B → A` is rejected in `prepareBatchTranslation` before any LLM fetch executes.
     - Delayed scoped clear from page X arriving after tab navigated to page Y fails with `PAGE_MISMATCH` (does not clear page Y), while legacy unscoped `CLEAR_PAGE_TRANSLATION_CACHE` without `expectedPageUrl` preserves strict tab-URL binding.
     - Transaction abort returns `{ ok: false, code: 'PROFILE_MISMATCH' }` so `ContentApp.handleRetranslate` surfaces the failure and never starts paid retranslation.
     - Clearing `concise` preserves `standard` bucket/overrides; clearing an absent `concise` bucket fences pre-clear `concise` batches without disturbing `standard`.
3. **Prompts, Stream Parser, & Fixed Concise Benchmark (`tests/llm/prompts.test.ts`, `tests/shared/stream-parser.test.ts`, `tests/background/stream-handler.test.ts`):**
   - Prompt variants (`standard` vs `concise`), `[[hl]]` instructions, backtick-aware source escaping, `<untrusted_*>` boundaries preserved.
   - `F-003`/`F-009`: repeated unindented `2.` rejected both with and without blank lines; `F-014`: `expectedCount === 1` strips `[1] ` only; `F-004`/`F-010`: `QUICK_TRANSLATE` suppresses leading/trailing closed & unclosed metadata and preserves clean prose before and after closed echoes across chunk boundaries in both `DELTA` and `DONE`.
   - **Fixed 3-Passage Concise Output Benchmark (live-gateway / QA evaluation using the exact same model configuration):**
     - **Passage 1 (Verbose multi-sentence prose):**
       > *"When a web browser connects to a server over HTTPS, the two endpoints first perform a TLS handshake before any application data is transmitted. During this exchange, the client verifies the server's X.509 digital certificate against trusted certificate authorities to prevent man-in-the-middle impersonation, and both sides negotiate a cipher suite and derive ephemeral session keys via ECDHE so that past traffic remains protected by forward secrecy even if the server's long-term private key is later compromised."*
       - *Required facts checklist:* (1) TLS handshake happens before application data, (2) client verifies server's X.509 certificate against trusted CAs to prevent MITM, (3) cipher suite negotiation + ephemeral session keys via ECDHE, (4) forward secrecy protects past traffic if long-term private key leaks.
       - *Compression criterion:* `stripSafeInlineMarkup(concise).length <= 0.70 * stripSafeInlineMarkup(standard).length`.
     - **Passage 2 (TryHackMe 4-bullet firewall log):**
       > *"Firewall log received. Analysing:*
       > *- The log shows an inbound connection attempt to port 22 (SSH) on your internal device (10.0.0.5) from an external IP (185.220.101.47).*
       > *- The connection was blocked by UFW (Uncomplicated Firewall), as indicated by "[UFW BLOCK]".*
       > *- Source IP 185.220.101.47 is known to be associated with Tor exit nodes, which are sometimes used to mask malicious activity.*
       > *- The target port 22 is commonly targeted by attackers attempting brute-force SSH attacks or reconnaissance.*
       > *Flagged as suspicious due to the use of a Tor exit node and targeting of SSH. No evidence of a successful breach in this log, but it's a clear attempted intrusion."*
       - *Required facts & structure checklist:* 4 bullet items preserved; `10.0.0.5`, `185.220.101.47`, `port 22`/`SSH`, `UFW` + `"[UFW BLOCK]"`, `Tor` exit node, brute-force/reconnaissance, negation ("no evidence of a successful breach"), and "attempted intrusion" conclusion all retained; visible text shorter than `standard`.
     - **Passage 3 (Dense 1-sentence instruction):**
       > *"Run `sudo ufw deny from 185.220.101.47 to any port 22 proto tcp` before Step 2."*
       - *Required facts checklist:* Exact command `` `sudo ufw deny from 185.220.101.47 to any port 22 proto tcp` `` and `Step 2` preserved verbatim (fact retention strictly overrides compression).
4. **BilingualTranslator DOM Coverage, Controls, & Edge Cases (`tests/content/bilingual-translator.test.ts`):**
   - Main-less page (two 45-char direct `<body>` `<p>`s) retains all blocks; dominant-`<main>` (`main` and `[role="main"]`) keeps `<main>`, keeps single short `<aside>`/`<form>` heading/prompt (`Question 2`), and skips standalone generic `<div class="promo-widget"><p>Short unrelated widget copy.</p></div>`.
   - Effective form controls & bidirectional attribute mutation (`F-007`):
     - Excludes `<p>...<button>Submit</button></p>` inside `<form>` (omitted type defaults to submit) and `<button form="f1">Go</button>`; allows inline glossary `<button>` outside `<form>` and keeps bilingual fallback in Chinese mode.
     - *Eligible → ineligible:* mutating inline `<button type="button">` inside an already-translated `<p>` to `type="submit"`, OR adding `form="f1"` to a `<button>` with an omitted `type`, routes to the tracked ancestor `<p>`, removes the block, and unhides the source; separately assert that an explicit `<button type="button">` stays eligible and operable even after gaining `form="f1"`.
     - *Ineligible → eligible:* mutating `<button type="submit">` inside a skipped `<p>` to `type="button"` triggers discovery and translates the `<p>` with bilingual fallback.
     - *Text-unchanged visibility toggle:* adding/removing an empty `<button aria-label="Info">` inside an already-translated Chinese-mode `<p>` toggles bilingual/Chinese visibility immediately without text change.
   - Semantic phrasing nesting (`F-013`): `<summary>`, `<summary><h2>Overview</h2></summary>`, `<legend>`, and `<label for="x">` render `<span class="lr-bilingual-block">` (valid phrasing inside heading for `<summary><h2>`), and clicking translated text toggles `<details>` / activates `<input id="x">` in both bilingual and Chinese modes.
   - Passive `cache-only` style switch (`F-003`) + `F-009`, `F-015`, `F-016`, `F-017`/`F-011` (`A → empty → A` full recovery).
5. **UI Surfaces & Trust Contract (`FloatingDock.test.tsx`, `ContentApp.test.tsx`, `PopupApp.test.tsx`, `SettingsView.test.tsx`):**
   - 3-state dock cycle `off → bilingual → chinese → off`, `简` badge, tooltips.
   - Complete `isTrusted` enforcement (`F-014`): untrusted toggle/expander/mode/style/highlight/continue/retranslate/hide, untrusted Escape/outside dismissal, and an untrusted `pointermove`/`mousemove` injected mid-trusted-drag are all rejected; native trusted interactions succeed.
   - `PopupApp` live sync (`F-012`): external `chrome.storage.onChanged` updates style/highlight live and wins over a delayed response from an unrelated dock-visibility RPC.
   - `ContentApp` freshness & committed-first local dock authorization (`F-003`): delayed `GET_SETTINGS` response cannot regress a newer storage update; failed `SET_TRANSLATION_STYLE` starts zero live translation; matching storage-before-RPC arrival authorizes live upgrade on commit, while a newer conflicting storage generation (`gen 3` arriving before `gen 2` dock reply) blocks stale live authorization; best-effort IDB mirror error after committed storage write does not fail `SET_TRANSLATION_STYLE`.
   - `SettingsView` preserves non-clobbering dirty-ref save semantics and never overwrites `profileGeneration`.
