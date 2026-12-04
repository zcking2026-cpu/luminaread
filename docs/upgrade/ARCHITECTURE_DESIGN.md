# LuminaRead — ARCHITECTURE_DESIGN.md（10.0 级增量升级架构设计 · 交叉审查定稿版）

- **设计约束（硬不变量，严禁破坏）**：
  1. **7 层单向 DAG**（`scripts/check-architecture.mjs:6-14`）：`content` / `popup` / `study` 仅可依赖自身与 `shared`，严禁引入 `storage`、`llm`、`background`、`idb`，前端产物严禁出现 IDB/密钥库符号（`INV-1`）。
  2. **5 个入口行数硬上限**（`scripts/check-architecture.mjs:19-25`）：`router.ts <= 160`、`stream-handler.ts <= 150`、`bilingual-translator.ts <= 450`、`ContentApp.tsx <= 400`、`SettingsView.tsx <= 320`（`INV-1`）。
  3. **MV3 Option A 最小权限与安全边界**（`scripts/check-manifest.mjs`）：保持 4 项静态权限 + `optional_host_permissions`、`allFrames: false`、API Key 仅存 `luminaread-secrets-db`、DOM 渲染零 `innerHTML`、网页内容永不视为系统指令（`INV-2`, `INV-3`）。
  4. **零重复建设**：由既有 `batch-context.ts`、`dom-eligibility.ts`、`glossary.ts`、`translation-service.ts`、`task-manager.ts`、`usage-repo.ts`、`learning-repo.ts` 增量演进，严禁平行复制框架（`F-016`）。
  5. **零数据破坏与备份互操作**：IDB `v4 -> v5` 原生无 `await` 增量升级，制定向前修复策略（`F-013`），且 V2/V3 备份生产端与导入端严格自洽（`INV-8`, `INV-9`, `F-012`）。

---

## 一、升级后整体分层架构（单一职责归属）

```mermaid
flowchart TB
  subgraph Frontend["前端隔离层（零 IDB / 零密钥 / 仅依赖 shared）"]
    Content["src/content<br/>DomEligibility(+FlatTreeShadow/Slot/Structure)<br/>DocumentMutationHub(+OpenShadowRoots+SlotChange)<br/>BatchExecutor(+UnifiedAcceptance/FragmentRepair)<br/>DomRenderer(+Annotated/Peek/OccurrenceEdit)<br/>ContentApp(Reading/Understanding/Learning)"]
    Popup["src/popup<br/>PopupApp(+Retranslate/DueWords/SitePrefs)"]
    Study["src/study<br/>Quiet Study(Puzzle/WordReview/Notebook)<br/>UserGlossaryView / ErrorReportView<br/>Settings(+BudgetCap/FastProto/SitePrefs)"]
  end

  subgraph Shared["src/shared（纯类型、协议、算法与校验，零 Chrome/IDB 依赖）"]
    SharedTypes["types: settings / messages / learning / usage / quality / context"]
    SharedVal["validation: runtime-schemas / llm-output-schemas<br/>translation-quality(统一验收与权限矩阵) / url-security / limits"]
    SharedUtil["utils: stream-parser / inline-markup / glossary(预查找快照+边界+签名)<br/>pricing / url / srs/fsrs"]
  end

  subgraph Background["src/background（MV3 Service Worker 控制面）"]
    Entry["router.ts(<=160) & stream-handler.ts(<=150) & port-session.ts"]
    Guard["trust.ts / permissions.ts / dnr.ts / tasks/task-manager.ts<br/>budget-guard.ts(IDB单事务原子预留与结算准入闸门)"]
    Composer["batch-context.ts(唯一5层上下文与预算合成入口)"]
    Services["services/<br/>translation-service(+UnifiedAccept/RecoveryContract/PartialCommit)<br/>glossary-service(术语库CRUD与快照广播) / feedback-service(修订与纠错)<br/>study-service(+ExcerptManifest) / notebook-service / settings-service / usage-service / diagnostics-service"]
    Router["model-router.ts(任务+模式+能力路由)"]
  end

  subgraph LLM["src/llm（统一多模型引擎）"]
    Client["client.ts + resilience.ts + sse-reader.ts + capabilities.ts"]
    Prompts["prompts.ts(多模式+5层上下文+溯源引用约束+防注入)"]
    Adapters["adapters: openai-compatible(+422/JSON保护/条件think) / anthropic / gemini"]
  end

  subgraph Storage["src/storage（仅 Background 访问）"]
    IDBv5["luminaread-db v5<br/>原有11表(usageRollups含预算账本与attempt预留) + userGlossary / translationRevisions / translationErrorReports<br/>+ learningItems(by-wordId, by-dedupeKey)"]
    Vault["luminaread-secrets-db v1(密钥隔离库)"]
    Local["chrome.storage.local(PublicSettings v2 + Budget + ScopedPrefs)"]
  end

  Content --> Shared
  Popup --> Shared
  Study --> Shared
  Content -.->|"Runtime RPC / Port Stream"| Entry
  Popup -.->|"Trusted RPC"| Entry
  Study -.->|"Trusted RPC"| Entry
  Entry --> Guard
  Entry --> Services
  Services --> Composer
  Services --> Router
  Router --> LLM
  Services --> Storage
  LLM --> Shared
  Storage --> Shared
```

---

## 二、核心子系统契约设计

### 2.1 翻译模式、展示模式与文章摘要覆盖契约（`F-006`）

```ts
export type PageDisplayMode = 'off' | 'bilingual' | 'chinese' | 'annotated';

export type TranslationStyle =
  | 'standard'       // Phase 1 开放：标准完整翻译
  | 'concise'        // Phase 1 开放：大白话高保真精简（受事实红线保护）
  | 'faithful'       // Phase 1 开放：严格忠实完整翻译
  | 'plain'          // Phase 1 开放：通俗易懂翻译（不丢事实）
  | 'professional'   // 门控于 Phase 2 Batch 2.3（领域术语库就绪后开放）
  | 'learning'       // 门控于 Phase 4 Batch 4.1（annotated 渲染器就绪后开放）
  | 'quick_summary'; // 门控于 Phase 2 Batch 2.2（文章结构与独立摘要覆盖契约就绪后开放）
```

- **`quick_summary` 独立文章覆盖契约（修复 `F-006`）**：
  - 走独立摘要请求 `SUMMARIZE_ARTICLE`（绝不走 `TRANSLATE_BATCH`，绝不写入全文翻译缓存，绝不隐藏原文）。
  - 输入构造 `ArticleSummaryInput` 设硬预算 `<= 8,000` chars：始终包含页面标题 + 完整章节标题大纲（最多 24 条）+ **跨全文章节均匀抽样代表段落**（按早/中/后章节比例分配配额，确保文章后半章节必被纳入，绝非只截首屏视口）。
  - 携带精确元数据 `{ coveredBlockCount, totalEligibleBlockCount, coverageMode: 'full' | 'sampled_partial' }`；当超预算采用抽样时，摘要卡片必须显式标注 **“抽样覆盖（已覆盖 X / 共 Y 段，含后文各章节）”**，严禁伪称覆盖全文。

---

### 2.2 单一翻译验收路径、状态权限矩阵与显式 ID 对齐铁律（`F-003`, `F-004`）

#### A. 单一验收函数 `evaluateSectionAcceptance()` 与权限矩阵（修复 `F-003`）
所有译文产出路径（流式 `handleTranslateBatchStream`、非流式 `handleTranslateBatchRpc`、断流抢救、恢复重译）在最终渲染固化或写入任何持久化缓存之前，**必须经过同一函数 `evaluateSectionAcceptance()`**；旧缓存命中（含 `cacheOnly: true` 零网络恢复）在读取时本地同步执行同一纯 CPU 复核（0 网络调用，严守 `INV-5`）。

| 验收态（`AcceptanceTier`） | 可在 DOM 最终渲染 | 允许写入 `TranslationMemoryCache` | 允许写入 IDB `translationCache` | 允许注入 `[Prev ZH]` / 术语提取 | UI 展示要求 |
|---|---|---|---|---|---|
| **`accepted`**（显式 ID 对齐 + 规则全通过） | 是 | 是（带 `glossaryRevision` + `glossarySig`） | 是 | 是 | 规则通过提示（仍显式区别于 `semantic_verified`） |
| **`legacy_revalidated_ok`**（历史旧缓存读时同步复核通过） | 是（0 网络） | 仅读时保留（不覆盖 IDB） | 保持原旧行不升级覆盖 | 是（仅限通过结构与事实检查者） | 显式标注 `semantic_unverified`（历史缓存） |
| **`legacy_flagged`**（历史旧缓存读时复核检出异常） | 是（0 网络，仅降级显示） | **禁止** | **禁止重写/升级** | **禁止** | 显式标注 `potential_ambiguity` + 一键重译按钮 |
| **`provisional`**（流式未闭合预览 / 无显式 ID 的位置猜测） | 仅临时预览（可被最终态覆写） | **禁止** | **禁止** | **禁止** | 标注“未确认/潜在对齐风险” |
| **`failed`**（缺失、截断未闭合、严重事实丢失） | 保留原文 + 错误提示 | **禁止** | **禁止** | **禁止** | 显式错误态 + 单段/分片重试按钮 |

- **流式两阶段语义**：传输中 `BATCH_PROGRESS` 恒带 `provisional: true`（仅作实时屏幕预览，绝不提前写入内存缓存）；仅当某段被后续有效首见标记闭合（或流 `providerConfirmedTerminal && finishReason === 'stop'` 收尾）并通过 `evaluateSectionAcceptance()` 后，才发 `provisional: false, tier: 'accepted'`；`BatchExecutor` 允许最终验收态或失败态覆写先前预览。

#### B. 多段权威验收的显式 ID 铁律（修复 `F-004`）
- 当 `expectedCount > 1` 时，**仅允许带经校验显式源 ID 的编码进入 `accepted` 态与权威缓存**：
  1. 规范 `<<<P1>>>..<<<Pn>>>` 标记（首见锁定、范围内校验）；
  2. 显式键值对 JSON 数组 `[{ id: "P1", text: "..." }, ...]`（校验 ID 集合合法、无重复、无越界）；
  3. 无歧义显式连续编号 `[1]..[n]` / `1. .. n.`（无重复序号且范围严格匹配 `1..expectedCount`）。
- **纯位置猜测一律降级为 `provisional`（`potential_ambiguity`）**：包括**无显式 ID 的纯字符串 JSON 数组 `["译1", "译2"]`** 以及**无标记空行/换行切分**——即便其长度恰好等于 `expectedCount`，也一律禁止写入 `translationCache`、`TranslationMemoryCache`、`[Prev ZH]` 或术语提取（单段 `expectedCount === 1` 不受影响）。
- **延迟重复标记冲突裁决（`F-004`）**：若同一批流中某段 `P1` 先前已被后续标记闭合，而流后段再次出现重复的 `<<<P1>>>`（冲突标记），则立即将受冲突的 `P1` 从 `accepted` 降级为 `provisional`（`potential_ambiguity`），**禁止写入 IDB/内存缓存或 `[Prev ZH]`**，并在 DOM 覆写其状态标示；测试须覆盖“闭合后迟到重复标记”在 DOM、缓存与上下文三处的行为。
- 测试要求：在 Tier 1 覆盖所有接受编码下的结构错位用例（等段数互换、合并+拆分、缺 ID、重复 ID 及闭合后迟到重复标记）；在 Tier 2/3 独立测量“ID 合法但语义错配”的语义级错位率。

---

### 2.3 单一每操作恢复、取消与结算契约（`F-005`）

针对缺失段自动补译、精简事实回退、快模型升级主模型、断流抢救与手动单段修复，实行唯一契约 `BatchRecoveryContract`：
1. **逐次发送独立绑定与结算**：每次实际付费上游请求生成独立 `attemptId`，独立执行：① `assertHostPermission(targetOrigin)` 与目标 `origin` 对应的 `TaskManager` 槽位及 DNR 端点使用计数绑定；② `BudgetGuard.reserveAttempt(attemptId, ...)`；③ 独立 `persistUsage` 结算（携带 `attemptId`, `parentOperationId`, `isRetry`, `retryAttempt`, `providerFingerprint`）。
2. **结果准入铁律（严守 `INV-6`）**：前次尝试为 `unknown_outcome`（未确认断连/超时/EOF）时**严格禁止自动发起二次付费重试**；仅在 `providerConfirmedTerminal === true`（模型明确完结但漏段或触发精简红线拒收）时允许有界自动恢复。
3. **共享配额与二次复核**：单操作硬上限 `MAX_RECOVERY_ROUNDS_PER_OP = 1`、`MAX_AUTO_RETRY_MISSING_RATIO = 0.5`、`MAX_RECOVERY_BUDGET_MS = 20_000`；每次新发送前与每次断流抢救提交前必须重检 `!signal.aborted`、截止时间、`ensureStreamDocCurrent()` 与 `BudgetGuard`。
4. **拆分长块手动修复复用已验收分片**：仅向模型重发失败/缺失分片，直接复用同块已验收通过的兄弟分片。

---

### 2.4 单一 IDB 事务原子预算准入与结算契约（`F-002`）

```ts
export interface CostBudgetConfig {
  enabled: boolean;
  dailyLimitUsd: number | null;       // null = 不限
  perPageLimitUsd: number | null;     // null = 不限
  dailyLimitTokens: number | null;    // null = 不限（同时约束 unpriced 端点）
  perPageLimitTokens: number | null;  // null = 不限
  warnRatio: number;                  // 默认 0.8 (0.1..0.99)
  hardBlockOnExceed: boolean;         // true 时超限拒绝（BUDGET_EXCEEDED）
  unpricedPolicy: 'allow_with_token_limit' | 'block_when_usd_cap_set'; // 默认 allow_with_token_limit
}
```

- **单一持久化存储 + 单事务原子性（修复 `F-002` 跨存储撕裂风险）**：
  - **废弃跨 `storage.session` + IDB 的双存储拆分**，将未结算预留（`budgetAttempt:<attemptId>`）与当日/当页预算累计（`budgetDay:<YYYY-MM-DD>:<resetEpoch>`、`budgetPage:<normUrl>:<resetEpoch>`）统一存入 **`luminaread-db` 的 `usageRollups` 同一对象库**，在**单个 IDB `readwrite` 事务**内完成原子准入预留（`reserveAttempt`）与按 `attemptId` 幂等一次性结算（`settleAttempt`），彻底消除 SW 在跨存储之间崩溃导致的重复扣减或预留泄漏！
- **有界敞口、发前惰性回收与全入口覆盖**：
  - 覆盖全仓每一笔付费发送（`translation-service`、`study-service`、`diagnostics-service` `TEST_CONNECTION` 及所有恢复/适配层重试）；
  - 预留敞口严格采用可强制执行的保守上界：`reservedTokens = conservativePromptUpperBound(messages) + resolveEffectiveMaxTokens(request, capabilities)`（prompt 上界按保守字节上界计算而非乐观均值估算，输出上限由 `capabilities.maxOutputTokens` 与每任务硬上限强制钳制）；`reservedUsd = calculateWorstCaseUsd(price, reservedTokens)`；
  - **UI 诚实硬上限承诺**：当 `hardBlockOnExceed: true && (dailyLimitUsd !== null || perPageLimitUsd !== null)` 且目标模型为 `unpriced`（非 `local-free`）时：若 `unpricedPolicy === 'block_when_usd_cap_set'` 则直接硬拦截并提示配置自定义单价；若为 `allow_with_token_limit`，UI 明确显示“未定价模型仅受 Token 上限硬拦截，USD 上限需先配置单价”，绝不在无法强制执行时对用户虚假承诺“USD 硬上限已生效”。
- **日边界、惰性过期回收与清日志隔离**：
  - 每次预留在创建时间锁定本地自然日 `dayKey` 与当前 `resetEpoch`，跨午夜结算时严格回冲原 `dayKey`（绝不扣错次日额度）；
  - **每次 `reserveAttempt` 准入前（不仅在 SW 启动时）**在同一 IDB 事务内惰性扫描并回收超过 `LLM_STREAM_TIMEOUT_MS + 10s`（100s）的过期 `budgetAttempt:*`（按保守估算结转为 `unknownOutcome: true` 并释放占位）；
  - `CLEAR_USAGE_LOGS` 仅清展示明细与历史汇总，**严格保留所有未结算 `budgetAttempt:*` 及 `budgetDay:*` / `budgetPage:*` 预算记录**；仅受信任 RPC `RESET_BUDGET_COUNTER` 递增 `resetEpoch` 重置硬预算计数。

---

### 2.5 解析态翻译身份、独立代数围栏与多级模型路由（`F-007` — 前置至 Phase 1 Batch 1.3）

> **调度前置（修复 `F-007`）**：为支撑 Phase 1 Batch 1.3 的 `concise -> standard` 跨风格回退与混合恢复，最小版 `ResolvedTranslationIdentity` 与独立三代数围栏**直接随 Phase 1 Batch 1.3 落地**，Phase 5 Batch 5.1 在该已验证身份契约上叠加多级任务路由规则与三级偏好 UI。

1. **分离请求意图与解析执行身份**：
   ```ts
   export interface TranslationIntent {
     requestedStyle: TranslationStyle;
     preferenceScope: 'global' | 'site' | 'article';
     preferenceGeneration: number;
   }

   export interface ResolvedTranslationIdentity {
     effectiveStyle: TranslationStyle;   // 如 concise 触发事实回退时为 standard
     providerFingerprint: string;        // 实际执行该段的模型指纹（fast 或 primary）
     glossarySig: string;                // Phase 1 为 ''；Phase 2 起为预查找解析术语签名
   }
   ```
2. **混合路由安全的页面状态与提交围栏**：
   - `translationCache` 键由 `(effectiveStyle, providerFingerprint, glossarySig, normText)` 决定（`standard` + `glossarySig === ''` 退化为现行裸 `baseFp`，100% 兼容历史 v3/v4 缓存）。
   - `pageTranslationStates.styleBuckets[requestedStyle]` 记录带完整身份的条目 `{ key, providerFingerprint, effectiveStyle, glossarySig }`，允许同一页面同一次请求中同时恢复 `fast` 译出的正常段与 `primary` 补译/回退的段落；
   - **三套独立单调代数（完整守住 `INV-4`）**：
     - `providerConfigGeneration`：仅在 Provider 的 URL/模型/协议/密钥变更时递增；
     - `preferenceGeneration`：按 `global` / `site:<origin>` / `article:<normUrl>` 独立维护，Tab A 切风格绝不递增 `providerConfigGeneration` 误杀 Tab B；
     - `globalClearVersion` / `cacheEpoch` / `clearedEpochsByUrl[AndStyle]`：恢复/回退提交同样在单事务内原子校验清缓存纪元，保证恢复期间若用户点击「清本页缓存」则延迟结果必被拒收。
3. **Phase 5 多级模型路由（`src/background/model-router.ts`）**：
   - `ordinary_translation` → `fast ?? primary`；`high_accuracy_translation`（`professional`/`faithful`/精简回退/缺失补译）→ `primary`；`complex_understanding` / `article_summary` → `primary`；`terminology_lookup` → 本地 `userGlossary` 优先；全面消费 `capabilities.ts`（`supportsThinking` / `supportsStreaming` / `supportsListModels`）。

---

### 2.6 单一 `batch-context` 5 层上下文与预查找术语解析（`F-008`, `F-016`）

- **唯一合成入口（`F-016`）**：`src/background/batch-context.ts` 唯一负责 5 层上下文（页面/章节/段落/术语/用户，总预算 `<= 1,300` chars）与术语合并；`glossary-service.ts` 仅负责持久化术语存储与快照广播。
- **缓存查找前的权威术语解析（修复 `F-008`）**：
  1. 后台维护单调 `glossaryRevision` 与按作用域预编译的精简**用户确认术语快照**（优先级 `user(article) > user(site) > user(global)`，同级按 `sourceTerm` 字典序确定性消解），随 `GET_PUBLIC_SETTINGS` 与 `GLOSSARY_UPDATED` 下发至打开标签页；
  2. **单一权威快照：先冻结快照、再查缓存**：页面维护独立于当前查询段落、按 `(normalizedPageUrl, navigationGeneration)` 绑定的唯一权威推断术语快照 `inferredTermSnapshot = { navigationGeneration, inferredRevision, terms }`（仅由本页已验收 `accepted` 段落单调更新）。无论是内容脚本查 `TranslationMemoryCache`，还是后台查 IDB `translationCache` 及在途写回围栏，均基于同一冻结的 `(glossaryRevision, inferredTermSnapshot)` 按词边界 `(?<![A-Za-z0-9_-])term(?![A-Za-z0-9_-])` 计算该段确定性 `effectiveGlossarySig`；
  3. **双层缓存精准命中与围栏**：
     - `TranslationMemoryCache` 仅当 `entry.glossaryRevision === currentGlossaryRevision && entry.inferredRevision === currentInferredRevision && entry.glossarySig === effectiveGlossarySig` 时命中；收到 `GLOSSARY_UPDATED { glossaryRevision, affectedTerms }` 时定向淘汰命中 `affectedTerms` 的条目并拦截旧 `glossaryRevision` 的在途回写；
     - IDB `translationCache` 与在途提交同样校验 `effectiveGlossarySig` 与 `inferredRevision`：未命中任何术语或仅命中全局确认术语的段落可安全跨页复用；包含文章推断术语的段落与不同推断术语的其他文章绝不串用，且快照变更时自动围栏拦截旧在途批次。

---

### 2.7 开放 Shadow DOM 扁平树资格判定与 `<slot>` 生命周期（`F-009`）

- **扁平/合成树（Flat Tree）祖先资格判定（修复 `F-009`）**：
  - `closestComposed(el, selector)` 严格沿扁平树向上攀爬：`const next = el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null)`！
  - 因此：若 Web Component 在其 Shadow DOM 内通过 `<div hidden><slot></slot></div>` 或 `<details><slot></slot></details>` 隐藏了分发进来的 Light DOM `<p>`，沿着 `el.assignedSlot` 即可准确识别其位于隐藏/受保护合成祖先之内并拒绝翻译或注入上下文！
- **单一渲染归属与 `slotchange` 监听**：
  - 每个源元素始终只由其自身所在树（Light DOM 或开放 Shadow DOM）拥有唯一渲染块，`<slot>` 仅在 `assignedNodes({ flatten: true }).length === 0` 时回退处理默认后备内容，杜绝双译；
  - `DocumentMutationHub`（上限 `MAX_OBSERVED_SHADOW_ROOTS = 64`, `maxShadowDepth = 4`）为每个合格开放 ShadowRoot 注册 MutationObserver 并监听该根内 `<slot>` 的 `slotchange` 事件，节点被重分配到隐藏或可见插槽时立即触发重估与卸载/重新发现；
  - 宿主脱离文档、变为隐藏/受保护或触发 `teardown()` 时，立即注销根观察器并精确移除该根的 `ownedShadowStyles` 与注入块。

---

### 2.8 请求级唯一正文溯源与发生级局部人工修订（`F-010`, `F-011`）

#### A. 全程请求级唯一正文溯源契约（修复 `F-010` — 自 Phase 1 Batch 1.2 立即生效，问答与摘要共用）
- 自 **Phase 1 Batch 1.2**（`P0-5e` 自由提问）起，**文章问答（上限 12 条 / `<= 2,400` chars）与文章摘要 `SUMMARIZE_ARTICLE`（上限 32 条 / `<= 8,000` chars）共用同一 `excerptManifest` 唯一 DOM 正文溯源契约**（禁止任何未校验 `paragraph` 旁路）：
  - 每条摘录 `{ excerptId, blockId, text, sourceRevision }`，外加 `{ expectedPageUrl, articleNavigationGeneration }`；
  - 维护权威实时 `articleNavigationGeneration`（每次路由/文章切换单调递增），并在**派发前瞬间**与实时 `articleNavigationGeneration`、块资格及 `sourceRevision` 再次比对；后台施加 `strictTabBinding: true` + `expectedPageUrl` + `documentId` 绑定；
  - `DialogBubble` 仅将命中本次 `excerptManifest` 且当前页面仍处于同一 `articleNavigationGeneration`、同一 `blockId` 与同一 `sourceRevision` 的 `[P#]` 渲染为可点击定位引用，任何未发送、过期或路由切换后的引用一律降级为不可点击纯文本。

#### B. 发生级人工修订与连续性重挂契约（`F-011`）
- `translationRevisions` 主键按单次段落发生锚定：`${normalizedPageUrl}|${style}|${occurrenceKey}`，其中 `occurrenceKey = ${sectionPathHash}:${tag}:${sourceHash}:${duplicateOccurrenceIndex}`，同时记录 `sourceRevision`、`anchorContextHash`（前后邻近块与所属标题指纹）及创建时的 `duplicateGroupSize`。
- **正连续性证据防删段误继承**：重挂时必须具备正向连续性证据——① 运行时 `WeakMap` 句柄仍指向原节点，或 ② `occurrenceKey` 与 `anchorContextHash` 同时一致且未发生“原段落被删除导致另一条同文兄弟成为唯一匹配”的情况。若唯一性仅因原被改段落被删除而产生（或重排存在歧义），**严格保持修订为未应用态**（在修订面板可见并允许手动重新绑定），绝不让幸存的同文兄弟继承已删段落的修订；Batch 4.3 必含“删除已修订重复段落”专用回归测试。
- 本地纠错（`translationErrorReports`）仅写本地 IDB，支持手动导出脱敏/原始回归集，未经明确同意绝不自动外传。

---

### 2.9 IDB v5 增量 Schema、向前修复策略与 V2/V3 备份互操作（`F-012`, `F-013`）

- **IDB `v4 -> v5` 纯增量升级**（沿用原生无 `await` `IDBRequest` 与 `blocked()` 5s 超时，`INV-9`）：
  1. 新增 `userGlossary`（`keyPath: 'id'`, indexes: `by-sourceTerm`, `by-scopeKey`, `by-domain`, `by-updatedAt`）；
  2. 新增 `translationRevisions`（`keyPath: 'id'`, indexes: `by-pageUrl`, `by-updatedAt`）；
  3. 新增 `translationErrorReports`（`keyPath: 'id'`, indexes: `by-pageUrl`, `by-category`, `by-createdAt`）；
  4. 为 `learningItems` 补建 `by-wordId` 与 `by-dedupeKey` 索引；
  5. `usageRollups` 兼容扩展 `budgetDay:*`、`budgetPage:*`、`budgetAttempt:*` 单事务原子预算记录及失败/重试/分类型统计字段。
- **升级后向前修复策略（`F-013`）**：永不降回 `DB_VERSION = 4`；如需回退某项 v5 新特性，发布 `DB_VERSION = 5` 的特性关闭热修版（保留 v1–v5 既有与新写入数据安全可读），并通过升级后热修回归演练验证。
- **V2/V3 备份严格互操作（`F-012`, `INV-8`）**：
  - `ExportBundleV2` 严格维持 `kind: 'word_sense' | 'sentence'` 闭合集合，V2 导出一致过滤 `concept` 及独占的 `learningSources` / `learningEvents`，保证 100% 兼容既有 V2 导入器；
  - 开放写入 `concept` 前交付 **`ExportBundleV3`**（导入器同时兼容 V1/V2/V3，完整往返测试覆盖 `word_sense + sentence + concept + userGlossary + translationRevisions`）。
