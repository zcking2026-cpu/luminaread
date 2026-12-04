# LuminaRead — UPGRADE_ROADMAP.md（分阶段增量升级路线图 · 交叉审查定稿版）

- **总原则**：严禁一次性重写；严格按依赖前置顺序推进（上一 Phase 门禁未满足不得宣称进入下一 Phase 完成态）；将**协议/类型预留**与**用户可见功能开放**严格解耦；所有 P3 项明确排除在本次交付范围外。
- **交叉审查修订**：已完整吸收 `aud_64b31049beb81b77`（`gpt-sol62`）Round 1 + Round 2 全部有效建议：将最小解析翻译身份与三代数围栏前置到 Phase 1 Batch 1.3（`F-007`）、预算预留统一到 IDB 单事务（`F-002`）、显式 ID 权威验收与状态权限矩阵（`F-003`/`F-004`）、`quick_summary` 跨章节抽样覆盖契约（`F-006`）、预查找术语解析（`F-008`）、扁平树 `assignedSlot` 资格与 `slotchange`（`F-009`）、Phase 1 起即强制 `excerptManifest` 唯一正文与路由绑定（`F-010`）、以及 Tier 2 真实输出事实保留率与同配置精简对照基准（`F-014`）。

---

## 阶段依赖总览

```mermaid
flowchart LR
  S["Step 4-7: 设计与交叉审查<br/>GAP + ROADMAP + ARCH + CROSS_REVIEW"] --> P1A["Phase 1A: 三层质量基准 + IDB单事务预算闸门 + P0-5(含excerptManifest)<br/>(Batch 1.1, 1.2)"]
  P1A --> P1B["Phase 1B: 统一验收/显式ID + 统一恢复契约 + 解析态缓存身份/三代数 + 基础模式<br/>(Batch 1.3, 1.4)"]
  P1B --> P2["Phase 2: IDB v5(含向前修复) + 文章结构/batch-context/quick_summary + 持久化术语(预查找签名)/professional<br/>(Batch 2.1, 2.2, 2.3)"]
  P2 --> P3["Phase 3: 开放Shadow DOM(扁平树slot+slotchange) + 冻结站点矩阵(硬阈值) + 性能基准 & Edge CI<br/>(Batch 3.1, 3.2)"]
  P2 --> P4["Phase 4 & 6: annotated/learning + 5类划词 + 溯源引用定位 + 8类状态/发生级修订/本地纠错<br/>(Batch 4.1, 4.2, 4.3)"]
  P3 --> P5["Phase 5 & 7: 多级模型路由 + 三级偏好 + 术语库UI + V3备份与concept概念卡 + 克制主动辅助<br/>(Batch 5.1, 5.2)"]
  P4 --> P5
  P5 --> P8["Phase 8: 全量回归 + 三层质量验收 + Chrome/Edge实机验收 + 终审评分"]
```

---

## 各阶段实施细则与可验证完成门禁

### 阶段 0（前置设计闭环，当前阶段）
- **交付物**：`CURRENT_STATE_AUDIT.md`、`PRODUCT_GAP_ANALYSIS.md`、`UPGRADE_ROADMAP.md`、`ARCHITECTURE_DESIGN.md`、`CROSS_REVIEW_REPORT.md`。
- **完成条件**：CrossVerify 独立模型 `design_or_plan` 审查闭环，并获用户确认实施计划。

---

### Phase 1：翻译引擎专业化、单事务预算护栏、解析缓存身份与 P0-5 缺陷清零

#### Batch 1.1 — 翻译质量评测体系与三层验证协议（`P0-1`, `F-014`）
- 冻结 10 类英文评测语料（普通文章、技术文档、网络安全、AI/ML、学术论文、新闻报道、法律政策、高密度术语、复杂条件与否定、长段与复杂列表），附独立标注参考译文、事实清单、否定/条件逻辑关系、术语表及可接受变体；同时完整保留 2026-12-03 规范的 3 篇精简模式基准语料（含高密命令/日志段不强行压缩的逐篇例外规则）。
- 实现共享的确定性质量校验模块 `src/shared/validation/translation-quality.ts`。
- 落地 **三层验证协议**（`scripts/run-translation-benchmark.mjs`），明确每层分母与不可混淆的证明边界：
  1. **Tier 1（离线确定性 CI 门禁，0 网络调用）**：冻结合成退化集，**逐类**强制验收：
     - 缺段/截断/重复越界召回率 `= 100%`；
     - 所有接受编码下的结构错位（等段数互换、合并+拆分、缺失/重复 ID）检测召回率 `= 100%`；
     - 数字/日期/IP/URL/端口/反引号命令与参数/列表项数丢失召回率 `>= 99%`；
     - 显式否定词/强条件词丢失与已确认术语违背召回率 `>= 99%`；
     - 合法人工参考译文变体误报率（FP）`<= 2%`。
  2. **Tier 2（冻结真实模型输出交叉评测，需配置外部 API Key）**：
     - 在冻结留出集上运行真实模型与非同家族独立评审模型，显式给出分母并测量：① 真实输出**关键事实保留率**对照 `>= 99.5%` 目标；② 保留**同模型、同配置**下 `concise` vs `standard` 对照（普通散文段压缩比 `<= 0.70x` [目标 `0.50x–0.70x`]，遵守逐篇命令/日志高密段例外规则，精简回退完整译文触发率 `<= 10%`）；③ ID 合法前提下的语义错位率与否定/条件作用域错误率。
  3. **Tier 3（人工抽检与参考对照）**：宣称语义准确性 `>= 95%`、关键事实保留率 `>= 99.5%`、否定/条件关系 `100%`、术语一致性 `>= 98%` 前必须附带真实人工评审记录与分母；**任何未执行的 Tier 2/3 指标一律保持 `UNVERIFIED`**。

#### Batch 1.2 — IDB 单事务预算准入闸门 + P0-5 全部 8 组源码缺陷闭环（`P0-4`, `P0-5`, `F-002`, `F-006`, `F-010`）
- **单事务原子预算闸门（`F-002`）**：
  - `PublicSettings.budgetConfig` 支持 USD + Token 双限额（日级/单页）、`warnRatio`、`hardBlockOnExceed`、`unpricedPolicy`；
  - `src/background/budget-guard.ts` 将未结算预留 `budgetAttempt:<attemptId>` 与日/页累计 `budgetDay:<YYYY-MM-DD>:<resetEpoch>` 存入同一 IDB `usageRollups` 并在**单 `readwrite` 事务**中完成原子预留与一次性幂等结算；
  - 覆盖全部付费入口（含 `TEST_CONNECTION` 与重试），每次发送强制有界最大输出 Token，SW 重启回收 `>100s` 孤儿预留为 `unknownOutcome`，`CLEAR_USAGE_LOGS` 不清硬预算计数（独立 `RESET_BUDGET_COUNTER`），UI 对 `unpriced` 模型绝不虚假承诺 USD 硬上限生效；
  - 账本持久化 `usageBreakdown`、失败/重试成本与按任务汇总，`UsageAndCacheSection` 展示 `unknownOutcomeCount` 与预算状态，修复 `TEST_CONNECTION` 与 `*.localhost`/`*.local`/IPv6 ULA 计价。
- **P0-5 全量 8 组定点闭环（每项具名独立回归用例）**：
  1. `P0-5a`：`openai-compatible.ts` 补 HTTP `422` 降级、`JSON.parse` `try/catch`、按 `supportsThinking` 条件剥离 `<think>`；
  2. `P0-5b`：`bilingual-translator.ts` 接线 `onTeardownIneligible`/`onRescheduleChanged`；
  3. `P0-5c`：`dom-eligibility.ts`/`viewport-scheduler.ts` 排除并监听 `<details:not([open])>` 与 CSS 隐藏面板；
  4. `P0-5d`：`word-scanner.ts` 清理祖先移除后断开的 `.lr-encounter-mark`；
  5. `P0-5e`（含 `F-010` 溯源前置）：`DialogBubble.tsx` 无选区自由提问改走有界 `excerptManifest` 作为**唯一 DOM 正文载体**（采集当前视口合格正文，派发前二次校验，施加 `strictTabBinding: true` + `expectedPageUrl` + `documentId` + `navigationGeneration` 绑定），并渲染 `followUpMeta`；
  6. `P0-5f`：`WordReviewPanel.tsx` 失败复习重试队列提升至 `StudyApp`；
  7. `P0-5g`：`ProviderConfigSection.tsx` 快模型补协议选择器与连接/模型测试，`PricingSettingsSection.tsx` 保存保留精细费率；
  8. `P0-5h`：`page-state-repo.ts` 改用 `loadPublicSettings()` 免读密钥库；`port-session.ts` 收紧非批流同源+文档绑定；`stream-parser.ts` 对词/句/谜题统一施加 `MAX_META_JSON_CHARS` 与 `sanitizeBoundedProse`/`stripExecutablePatterns`；`FOLLOW_UP`/`IMITATION_FEEDBACK`/`QUICK_TRANSLATE` 统一检测 `finishReason` 截断并标记 `partialOrFailed`。

#### Batch 1.3 — 单一验收路径、解析态缓存身份/三代数围栏与统一恢复契约（`P0-2`, `P0-3`, `F-003`, `F-004`, `F-005`, `F-007`）
- 落地全路径唯一 `evaluateSectionAcceptance()` 与 5 级状态权限矩阵（`accepted` / `legacy_revalidated_ok` / `legacy_flagged` / `provisional` / `failed`）；流式 `BATCH_PROGRESS` 在验收前保持 `provisional: true` 且可覆写；旧缓存命中（含 `cacheOnly: true`）执行零网络本地复核。
- `expectedCount > 1` 强制要求经校验显式源 ID（`<<<Pn>>>` / 键值对 JSON / 无歧义连续编号）；**无显式 ID 的纯位置 JSON 数组与按行切分一律降级为 `provisional` 禁止入权威缓存与上下文**。
- **前置落地最小 `ResolvedTranslationIdentity` 与三套独立单调代数（`F-007`）**：`styleBuckets[requestedStyle]` 支持同页记录不同 `effectiveStyle` / `providerFingerprint` 条目（满足 `concise -> standard` 混合恢复与清缓存期间并发提交围栏），拆出 `providerConfigGeneration` / `preferenceGeneration` / `cacheClearEpoch`，验证混合路由恢复与恢复期间清缓存竞态。
- 落地统一 `BatchRecoveryContract`（`F-005`）：逐次发送独立 `attemptId`/Origin 槽位/DNR/预算/结算、`unknown_outcome` 禁自动重试（`INV-6`）、单操作 1 轮 / 缺失 ≤50% / 20s 预算、断流复核后抢救已验收闭合段、长块手动修复复用已验收分片。

#### Batch 1.4 — 模式协议解耦与基础模式开放（`P1-2` 基础，严格门控 `F-006`）
- 预留 `PageDisplayMode` 与 `TranslationStyle` 完整契约；Phase 1 仅开放 `standard`、`concise`、`faithful`、`plain`。
- `quick_summary` 门控至 Batch 2.2、`professional` 门控至 Batch 2.3、`learning`/`annotated` 门控至 Batch 4.1。

- **Phase 1 退出门禁**：Batch 1.1–1.4 全部具名验收用例、Tier 1 逐类召回/误报阈值、混合恢复与清缓存竞态、`typecheck`/`check:arch`/`check:manifest`/全量回归全绿；CrossVerify `code_delivery` 审查通过。

---

### Phase 2：IDB v5、文章结构、单一 `batch-context`、持久化术语与开放 `quick_summary`/`professional`

#### Batch 2.1 — IDB v5 纯增量迁移与向前修复策略（`F-013`）
- 原生无 `await` 升级 `v4 -> v5`：新增 `userGlossary`、`translationRevisions`、`translationErrorReports`，为 `learningItems` 补建 `by-wordId`/`by-dedupeKey` 索引；验证 `v1–v4 -> v5` 全路径升级及“v5 升级写新数据后由 v5 兼容热修降级配置安全打开”的向前修复演练。

#### Batch 2.2 — 文章结构模型、单一 `batch-context` 5 层合成与开放 `quick_summary`（`F-006`, `F-016`）
- 构建 `article-structure.ts`；唯一由 `src/background/batch-context.ts` 合成 5 层有界上下文（≤1,300 chars）；补全 `they/them/those` 指代消解与禁止编造测试。
- 落地 `SUMMARIZE_ARTICLE` 独立摘要契约（≤8,000 chars 跨全文章节均匀抽样、覆盖后文各节、超限显式标示“抽样覆盖 X/Y 段”、永不隐藏原文、独立缓存槽），开放 **`quick_summary`**。

#### Batch 2.3 — 持久化术语库、预查找权威解析、双层缓存失效与开放 `professional`（`F-006`, `F-008`）
- 落地 `glossary-repo.ts` + `glossary-service.ts`（确定性优先级 `user(article) > user(site) > user(global) > article_inferred`、词边界精确匹配、冲突记录与用户确认不可覆盖）。
- **先解析再查缓存（`F-008`）**：内容端与后台在查缓存前均按当前 `glossaryRevision` 快照 + 本页已验收推断锚点计算 `effectiveGlossarySig`；改词广播 `GLOSSARY_UPDATED` 定向淘汰打开标签页内存缓存并围栏旧在途请求；隔离不同文章推断术语。
- 依托领域术语库与专业领域评测集，开放 **`professional`**。

- **Phase 2 退出门禁**：IDB `v1–v4 -> v5` 与向前修复演练、`quick_summary` 后文覆盖与部分覆盖标注测试、预查找术语解析与双层缓存精准失效测试全绿；CrossVerify 审查通过。

---

### Phase 3：开放 Shadow DOM、真实站点兼容矩阵与性能/Edge CI（`F-009`, `F-015`）

#### Batch 3.1 — 开放 Shadow DOM 扁平树保护与观察器收敛（`F-009`）
- 实现 `closestComposed` 沿 `el.assignedSlot ?? el.parentElement ?? root.host` 扁平树判定祖先资格，单一渲染归属避免双译，在 `DocumentMutationHub` 注册合格开放根（≤64 根 / 深度 ≤4）并监听 `<slot>` `slotchange`，宿主隐藏/脱离/卸载时完整清理注入块与 `ownedShadowStyles`。
- 排除 KaTeX/MathML；适配 ARIA Grid 与 CSS 多栏；`TranslationMemoryCache` 加 600 条 LRU 上限；收敛多余 `document.body` MO 并减少重复 `getComputedStyle`。

#### Batch 3.2 — 冻结真实站点兼容矩阵、明确性能阈值与 Edge CI（`F-015`）
- 冻结脱敏站点快照（GitHub / Wikipedia / MDN / Medium / Reddit [含开放 Shadow DOM + `<slot>`] / GitBook / TryHackMe / 多栏新闻 / 动态 SPA / 虚拟与无限滚动）及各站点合法块真值清单，强制硬阈值：
  - 合法块发现召回率 `>= 95%`；受保护控件/代码/公式/隐藏与隐藏插槽误译率 `= 0%`；原文无损恢复率 `= 100%`；残留扩展节点/Shadow 样式 `= 0`。
- 冻结 Chrome + Edge 实机 CDP 性能基准（200 段 / 10,000 词 + 10 次 SPA 切换 + 5 标签并发）：首扫挂载 `<= 150ms`、增量长任务 `<= 50ms`（首屏最坏 `<= 100ms`）、10 次 SPA 后堆净增量 `<= 15MB`、TTFT 扩展开销 `<= 80ms`、残留节点 `= 0`。
- `.github/workflows/ci.yml` 增加 **Microsoft Edge E2E Job** 并去重重复执行的 Vitest 步骤。

- **Phase 3 退出门禁**：全部站点矩阵硬阈值、Shadow DOM 宿主变更/插槽切换/卸载、Chrome & Edge 实机性能基线与 CI 全绿；CrossVerify 审查通过。

---

### Phase 4 & Phase 6：三层交互、5 类划词、溯源引用定位与可信度/发生级修订/本地纠错（`F-010`, `F-011`）

#### Batch 4.1 — 三层交互整理、开放 `annotated` / `learning` 与 5 类划词
- 在 `ContentApp.tsx`（≤400 行）内按阅读/理解/学习三层整合交互入口，开放 **`annotated`** 展示与 **`learning`** 翻译模式；升级 `classifySelection` 支持 `word | phrase | sentence | paragraph | concept` 5 类自动识别 + 一键手动切换。

#### Batch 4.2 — 文章大纲 + `excerptManifest` 溯源引用定位（`F-010`）
- 沿用并扩展 Phase 1 Batch 1.2 建立的 `excerptManifest` 唯一正文与 `strictTabBinding` 路由契约，结合 Phase 2 文章结构大纲提供跨章节相关摘录；`DialogBubble` 仅对本次清单内且当前 `navigationGeneration` + `blockId` + `sourceRevision` 匹配者启用 `[P#]` 点击高亮定位，伪造或过期引用降级为纯文本。

#### Batch 4.3 — 8 类质量状态、发生级局部人工修订与本地纠错（`F-011`）
- 展示 8 类质量可信度状态、原文↔译文定位与纯中文临时窥视原文；落地发生级 `translationRevisions`（`occurrenceKey + sourceRevision + anchorContextHash`，同文多段互不串改，重挂歧义保持未应用态）；落地本地 6 类结构化纠错表 `translationErrorReports`（零自动外传）。

---

### Phase 5 & Phase 7：多级模型路由、三级偏好、术语库 UI、V3 备份与克制主动辅助（`F-007`, `F-012`）

#### Batch 5.1 — 多级模型路由与全局/站点/文章三级偏好
- 在 Phase 1 Batch 1.3 解析身份与三代数基础上落地 `model-router.ts`（全面消费 `capabilities.ts`）与全局/站点/文章三级偏好，支持用户关闭偏好持久化。

#### Batch 5.2 — 术语库 UI、V3 备份与 `concept` 概念卡、克制主动辅助与清理
- Quiet Study 新增用户术语库管理与纠错记录视图；优化 `NotebookView` 虚拟化、站点筛选与 FSRS 展示；`PricingSettingsSection` 补精细费率与新模型内置价表。
- 先交付 **`ExportBundleV3`**（V1/V2/V3 兼容导入、V2 保持 `word_sense | sentence` 严格闭合自洽、V3 覆盖 `concept + userGlossary + translationRevisions` 完整往返），再开放写入 6 要素 `concept` 专业概念卡。
- 落地可开关、零隐性自动扣费的克制型主动辅助；清理 5 处 `DEPRECATED` 死导出；补键盘/触屏选区、Popup 重译/`dueWordCount`、`.lr-encounter-mark` `isTrusted`；更新 `README.md`。

---

### Phase 8：全量回归、三层质量验收、跨浏览器实机验收与终审评分
- 执行全量测试、三层翻译质量基准（区分 Tier 1/2/3 与 `UNVERIFIED`）、Chrome + Edge 实机兼容与性能验收、安全复审；产出 `TRANSLATION_QUALITY_BENCHMARK.md`、`REGRESSION_TEST_REPORT.md`、`SECURITY_REVIEW.md`、`RELEASE_READINESS.md`、`FINAL_SCORECARD.md`。

---

## 明确非目标（P3，严禁提前引入）
- 图片文字 OCR 翻译、内置 PDF 阅读器适配、跨源 `iframe` / 闭源 Shadow DOM 穿透、端到端云同步与自动外部评测上报。
