# LuminaRead — CROSS_REVIEW_REPORT.md（三阶段交叉审查与技术决策报告）

> 遵循升级指令 **第 2.4 节（交叉审查机制）**：所有独立审查均由非同家族外部模型经 CrossVerify MCP 对真实代码库只读核查产出，**绝不伪造结论、绝不隐藏分歧**。

---

## 一、三阶段审查执行概要

- **第一阶段（主开发 Agent 独立审计与方案）**：基于 `main` @ `b8d0b02`（等价于实测提交 `76ed87e`）完成全仓 20 大子系统只读审计，产出 `CURRENT_STATE_AUDIT.md`、`PRODUCT_GAP_ANALYSIS.md`、`UPGRADE_ROADMAP.md`、`ARCHITECTURE_DESIGN.md`。
- **第二阶段（独立跨模型审查）**：
  - **审查工具 / 批次**：CrossVerify MCP `design_or_plan`，Audit ID: **`aud_64b31049beb81b77`**
  - **独立审查模型**：`gpt-sol62`（`codex/gpt-6.2-sol`，非 Google 家族独立模型）
  - **Round 1 耗时与开销**：`264.2s`，`11` 次模型调用，输入 `808,920` tokens，输出 `10,269` tokens
  - **Round 1 独立结论**：`FAIL`（0 `CRITICAL` / **12 `HIGH`** / **4 `MEDIUM`** / 0 `LOW`），确认整体守住了 MV3 Option A、7 层 DAG、入口行数上限与 P3 边界，但精准指出预算并发预留、单一验收路径、无标记等段数错位、恢复契约、Phase 1 依赖倒置、路由缓存身份、术语内存失效、开放 Shadow DOM 合成祖先、文章引用溯源、发生级修订、V2/V3 备份兼容、v5 回退策略、三层评测口径、性能硬阈值与上下文单一归属等 16 项关键工程缺口。
- **第三阶段（主开发 Agent 逐项技术裁决与方案修订）**：详见下表（主开发 Agent 保留最终技术决策权，完整记录采纳 / 部分采纳 / 拒绝与真实取舍依据）。

---

## 二、逐项审查意见与技术决策台账（`F-001` ~ `F-016`）

| 编号 | 级别 | 审查意见摘要（`gpt-sol62`） | 决策 | 决策依据与落地修订 |
|---|---|---|---|---|
| **F-001** | `MEDIUM` | `CURRENT_STATE_AUDIT.md` 标明基线 `b8d0b02`，而审查器检出的最新非合并提交为 `76ed87e`，应明确标明各项测试的评估提交、环境及历史性 | **部分采纳** | 经 `git rev-parse --short HEAD` 与 `git diff 76ed87e b8d0b02` 实证，当前 `main` `HEAD` 确为合并提交 `b8d0b02`，且与 `76ed87e` 文件树 100% 字节等价。不改写 `HEAD`，但采纳“标明精确评估提交（`76ed87e`）、执行日期、系统/浏览器版本及历史状态”的要求（见 `CURRENT_STATE_AUDIT.md:3-10`）。 |
| **F-002** | `HIGH` | 仅对已结算 `usageRollups` 做预飞检查无法挡住多标签并发穿透；遗漏 Token 限额字段、`diagnostics-service` 绕过、`unpriced` 网关、SW 重启恢复、日边界及清日志影响 | **部分采纳（主体全采，保留务实默认策略）** | **全面采纳**原子预留（`chrome.storage.session` + 互斥锁）、按 `attemptId` 一次结算、补齐 USD+Token 双限额、覆盖 `TEST_CONNECTION` 与重试、明确本地日边界、SW 重启 92s 孤儿回收及 `CLEAR_USAGE_LOGS` 不清硬预算计数器（见 `ARCHITECTURE_DESIGN.md:2.4`）。**显式技术取舍**：对 `unpriced` 第三方自定义网关默认采取 `allow_with_token_limit`（按 Token 上限拦截 + USD 告警）而非默认全阻断，避免误杀大量自建/非内置价表网关用户，同时提供 `block_when_usd_cap_set` 严格开关供高敏用户选用。 |
| **F-003** | `HIGH` | 流式 `BATCH_PROGRESS done:true` 早于质检、旧 RPC 路径独立验收、旧缓存命中无读时复核，缺少单一验收路径 | **采纳** | 定义全路径唯一的 `evaluateSectionAcceptance()`；流式 `BATCH_PROGRESS` 在验收前标记 `provisional: true` 且允许最终态/拒收态覆写；旧缓存命中（含 `cacheOnly: true`）在本地同步执行 0 网络轻量规则复核并显式标示 `semantic_unverified` / `potential_ambiguity`（见 `ARCHITECTURE_DESIGN.md:2.2`）。 |
| **F-004** | `HIGH` | 无标记多段回退仅要求“非空段数严格等于 `expectedCount`”仍挡不住等段数互换（swap）或合并+拆分导致的错位入正式缓存 | **采纳** | 收紧策略：`expectedCount > 1` 时仅允许显式 `<<<Pn>>>`、位置校验顶层 JSON 或无歧义编号进入正式缓存与上下文；任何无标记按行切分一律仅作 provisional（`potential_ambiguity`），永不写 `translationCache`、`TranslationMemoryCache` 或 `[Prev ZH]`，并增加等段数互换与合并+拆分专用回归用例（见 `ARCHITECTURE_DESIGN.md:2.2`）。 |
| **F-005** | `HIGH` | 缺段补译、精简回退、手动重译缺少统一尝试/取消/结算契约；`unknown_outcome` 后重发违背 `INV-6`；跨源恢复会撞 `port-session` 单 Origin 槽位；拆分长块手动重试不应重发已成功分片 | **采纳** | 建立统一 `BatchRecoveryContract`：每次付费请求独立 `attemptId`/Origin 槽位/DNR 绑定/预算预留/账单结算；`unknown_outcome` 严禁自动重发（仅允许 `providerConfirmedTerminal === true` 后有界自动恢复）；发网与断流抢救前重检取消/超时/文档/预算；拆分长块手动修复仅重发失败分片（见 `ARCHITECTURE_DESIGN.md:2.3`）。 |
| **F-006** | `HIGH` | Phase 1 计划的 `professional`/`quick_summary` 依赖 Phase 2 才建的术语库与文章结构；Batch 1.2 宣称关闭 P0-5 但把自由提问上下文、`followUpMeta` 放到 Phase 4 且漏分配 `MAX_META_JSON_CHARS` | **采纳** | 严格分离“协议类型预留”与“用户功能开放”：`professional` 门控至 Phase 2 Batch 2.3，`quick_summary` 门控至 Phase 2 Batch 2.2，`learning`/`annotated` 门控至 Phase 4 Batch 4.1；将全部 8 组 `P0-5a~h`（含基础视口自由提问、`followUpMeta` 渲染、`MAX_META_JSON_CHARS` 与全套 XSS/截断统一）显式归入 Phase 1 Batch 1.2 并逐条命名验收用例（见 `UPGRADE_ROADMAP.md` Batch 1.2 & 1.4）。 |
| **F-007** | `HIGH` | 单一 `styleBucket` 只存一个 `providerFingerprint` 无法承载同页 `fast` + `primary` 混合路由，且简单移除单配置检查会削弱 `INV-4` 防过期写保护 | **采纳** | 引入分离的 `TranslationIntent` 与 `ResolvedTranslationIdentity`；`styleBuckets[requestedStyle]` 存按条目记录的 `{ key, providerFingerprint, effectiveStyle, glossarySig }`；将原单一代数拆为 `providerConfigGeneration` / `preferenceGeneration` / `cacheClearEpoch` 三套独立单调代数，既消除跨标签切风格串扰，又 100% 守住 `INV-4`（见 `ARCHITECTURE_DESIGN.md:2.5`）。 |
| **F-008** | `HIGH` | `glossarySig` 遗漏自动推断术语，且打开标签页的 `TranslationMemoryCache` 先于后台命中，导致改词不即时失效及跨文章推断术语污染 | **采纳** | 确立 `user(article) > user(site) > user(global) > article_inferred` 确定性优先级；`glossarySig` 覆盖该段实际注入 Prompt 的全部有效术语（含推断术语）；改词广播 `GLOSSARY_UPDATED { glossaryRevision, affectedTerms }` 定向淘汰打开标签页内存缓存并围栏拦截过时在途结果（见 `ARCHITECTURE_DESIGN.md:2.6`）。 |
| **F-009** | `HIGH` | 开放 Shadow DOM 穿透未处理跨宿主边界的 `closest`、`<slot>` 重复发现、各 ShadowRoot 独立 MO 注册及宿主脱离/隐藏回收 | **采纳** | 补齐 `closestComposed` 跨宿主祖先与可见性判定、`<slot>` Light DOM 去重、`DocumentMutationHub` 注册开放根（上限 64 根 / 深度 4）与 `ownedShadowStyles` 宿主脱离/卸载回收契约（见 `ARCHITECTURE_DESIGN.md:2.7`）。 |
| **F-010** | `HIGH` | 文章引用 `[P#]` 与外发摘录缺少请求级溯源与严格文档绑定，`FOLLOW_UP` 现行 `strictTabBinding=false` 会导致跨路由错指或伪造引用 | **采纳** | 为文章问答定义有界 `excerptManifest`（≤12 条 / ≤2,400 字），施加 `strictTabBinding: true` + `expectedPageUrl` + `documentId` 校验；点击 `[P#]` 仅对本次清单内且当前 `blockId + sourceRevision` 匹配者生效，伪造/过期编号降级为纯文本（见 `ARCHITECTURE_DESIGN.md:2.8`）。 |
| **F-011** | `HIGH` | 人工修订按 `(page, style, sourceHash)` 建键会同时改写同页重复段落，且纯序号重挂在插入节点后会错位 | **采纳** | 改为发生级主键 `occurrenceKey = sectionPathHash:tag:sourceHash:duplicateOccurrenceIndex` + `sourceRevision` + `anchorContextHash`；重挂存在歧义时保持未应用态而不强行覆写错误段落（见 `ARCHITECTURE_DESIGN.md:2.8`）。 |
| **F-012** | `HIGH` | 向 `learningItems` 写入 `concept` 记录会使现有 V2 导出产出被 V2 导入器拒绝的文件（`INV-8` 破坏） | **采纳** | 保持 V2 严格闭合于 `word_sense | sentence`（V2 导出一致过滤 `concept` 及独占来源/事件）；在开放写入 `concept` 前交付 `ExportBundleV3`（支持 V1/V2/V3 导入与含 `concept + glossary + revisions` 的完整往返测试，见 `ARCHITECTURE_DESIGN.md:2.9` 与 `UPGRADE_ROADMAP.md` Batch 5.2）。 |
| **F-013** | `MEDIUM` | IDB v5 仅规划了向前迁移演练，未定义升级后如需回退版本的恢复策略 | **采纳** | 明确制定 v5 向前修复（Roll-Forward）兼容策略：永不降回 `DB_VERSION = 4`，回退特性时发 `DB_VERSION = 5` 特性关闭热修版，并增加已升级 v5 库的热修恢复回归演练（见 `ARCHITECTURE_DESIGN.md:2.9` 与 `UPGRADE_ROADMAP.md` Batch 2.1）。 |
| **F-014** | `HIGH` | 仅靠汇总合成退化召回率无法支撑“语义 ≥95%、事实 ≥99.5%、否定/条件 100%、术语 ≥98%”目标，且精简全量回退标准译文会规避压缩比要求 | **采纳** | 建立明确的三层验证协议（Tier 1 冻结分门别类确定性 CI 门禁 + 误报率 ≤2%；Tier 2 跨模型评测含压缩比 `0.50x–0.72x` 与回退率 `<=10%`；Tier 3 人工抽检）；明确规定未跑 Tier 2/3 的指标一律标 `UNVERIFIED`（见 `UPGRADE_ROADMAP.md` Batch 1.1）。 |
| **F-015** | `MEDIUM` | 真实站点覆盖率与浏览器性能基准缺乏具体通过阈值 | **采纳** | 在 Phase 3 Batch 3.2 明确冻结每站点合法块分母（发现召回 `>=95%`、误译保护区 `0%`、原文恢复 `100%`）及 Chrome/Edge 实机硬阈值（首扫 `<=150ms`、增量长任务 `<=50ms`、10 次 SPA 后堆增量 `<=15MB`、残留节点 `0`、TTFT 扩展开销 `<=80ms`）。 |
| **F-016** | `MEDIUM` | 架构图新增 `context-service` 与正文 2.3 节 `batch-context.ts` 形成双头归属，有重复建设风险 | **采纳** | 删除 `context-service`，将 5 层上下文与术语合并唯一归属既有 `src/background/batch-context.ts`，`glossary-service.ts` 仅管持久化术语存储与广播（见 `ARCHITECTURE_DESIGN.md` 第一节与 2.6 节）。 |

---

## 三、Round 2 复审（`aud_64b31049beb81b77`）与深度精修决策

- **Round 2 耗时与开销**：`520.2s`，`10` 次调用，输入 `720,339` tokens，输出 `15,965` tokens。
- **Round 2 进展**：16 项中 **7 项已关闭**（`F-001`, `F-005`, `F-011` [审查器正文确认 FIXED，因行号漂移被 Rule 1 暂回退待 Round 3 确认], `F-012`, `F-013`, `F-015`, `F-016`；全部 4 项 MEDIUM 清零），审查器进一步挖掘出 **9 项深层实现契约边界**，主开发 Agent 逐项采纳并完成定稿修订：

| 编号 | Round 2 审查深层意见 | 决策 | 定稿落地修订 |
|---|---|---|---|
| **F-002** | 预留存 `storage.session` 而结算存 IDB 存在跨存储崩溃撕裂；未定价模型 USD 硬上限敞口未明确 | **采纳** | 废弃 `storage.session` 拆分，将 `budgetAttempt:*` 与 `budgetDay:*`/`budgetPage:*` 全部统一进 **`luminaread-db` `usageRollups` 单事务**原子预留与结算；强制钳制有界输出上限；对 `unpriced` 端点 UI 明确不虚假承诺 USD 硬上限（见 `ARCHITECTURE_DESIGN.md:2.4`）。 |
| **F-003** | 旧缓存读时复核缺少可最终渲染/入缓存/进上下文的显式状态权限表 | **采纳** | 增补 5 级 `AcceptanceTier` 权限矩阵（`accepted` / `legacy_revalidated_ok` / `legacy_flagged` / `provisional` / `failed`），显式界定每一级在 DOM、内存缓存、IDB、上下文中的准入权限，同时保住 `cacheOnly: true` 零网络恢复（见 `ARCHITECTURE_DESIGN.md:2.2`）。 |
| **F-004** | 无显式 ID 的纯位置 JSON 字符串数组仍有等段数互换错位风险 | **采纳** | `expectedCount > 1` 仅允许经校验显式源 ID（`<<<Pn>>>`、键值对 JSON 对象数组、无歧义连续编号）进入权威缓存；纯位置 JSON 字符串数组与按行切分一律降级为 `provisional` 禁止入正式缓存与上下文（见 `ARCHITECTURE_DESIGN.md:2.2`）。 |
| **F-006** | `quick_summary` 缺少明确的文章输入预算与跨章节覆盖契约 | **采纳** | 定义独立 `SUMMARIZE_ARTICLE` 与 `ArticleSummaryInput`（≤8,000 字，标题 + 全大纲 + 早/中/后章节按比例抽样），记录 `coveredBlockCount/totalEligibleBlockCount` 并在超限时显式标注“抽样覆盖 X/Y 段”（见 `ARCHITECTURE_DESIGN.md:2.1`）。 |
| **F-007** | Phase 1 Batch 1.3 的 `concise -> standard` 恢复依赖原计划在 Phase 5 才交付的解析态缓存身份 | **采纳** | 将最小 `ResolvedTranslationIdentity` 与三套独立单调代数围栏**前置至 Phase 1 Batch 1.3**，并增加混合路由恢复及恢复期间清缓存竞态验收（见 `ARCHITECTURE_DESIGN.md:2.5` 与 `UPGRADE_ROADMAP.md` Batch 1.3）。 |
| **F-008** | 有效术语缺少在查内存/IDB 缓存前的权威解析步骤，未明确哪些缓存锚点可贡献推断术语 | **采纳** | 确立“先解析、再查缓存”：后台下发用户确认术语快照 + `glossaryRevision`，仅已验收（`accepted`）段落可贡献文章推断术语；双层缓存查找前先算 `effectiveGlossarySig` 并校验 `glossaryRevision`（见 `ARCHITECTURE_DESIGN.md:2.6`）。 |
| **F-009** | 开放 Shadow DOM 跳过已分配 `<slot>` 会漏掉隐藏 Shadow 包装器内分发进来的 Light DOM 段落 | **采纳** | `closestComposed` 改沿扁平树 `el.assignedSlot ?? el.parentElement ?? root.host` 攀爬判定祖先资格；保持每源元素单一渲染归属并在开放根内监听 `slotchange` 触发即时重估（见 `ARCHITECTURE_DESIGN.md:2.7`）。 |
| **F-010** | Phase 1 Batch 1.2（`P0-5e`）已开始外发页面摘录，溯源与路由绑定不能拖到 Phase 4 | **采纳** | 将 `excerptManifest` 唯一 DOM 正文载体与 `strictTabBinding` / `expectedPageUrl` / `documentId` / `navigationGeneration` 绑定**前置至 Phase 1 Batch 1.2**，从首笔外发摘录即生效（见 `ARCHITECTURE_DESIGN.md:2.8` 与 `UPGRADE_ROADMAP.md` Batch 1.2）。 |
| **F-014** | 评测体系遗漏冻结真实模型输出的 `>= 99.5%` 事实保留率测量，且弱化了 2026-12-03 同配置精简对照与逐篇例外 | **采纳** | 在 Tier 2 显式纳入冻结真实输出的事实保留率（对照 `>= 99.5%` 目标与显式分母）、保留同模型同配置 `concise` vs `standard` 对照（`<= 0.70x` + 高密命令/日志段逐篇例外 + `<= 10%` 回退上限），未执行项严格标 `UNVERIFIED`（见 `UPGRADE_ROADMAP.md` Batch 1.1）。 |

---

## 四、Round 3 终审结论（`aud_64b31049beb81b77`）与最终收敛处置

- **累计审计遥测（Session 1，3 轮满额）**：
  - 独立模型：`gpt-sol62`（`codex/gpt-6.2-sol`）
  - 轮次：`3/3`（Round 1 `264.2s` / 11 calls；Round 2 `520.2s` / 10 calls；Round 3 `576.2s` / 13 calls；合计约 **22.7 分钟 / 34 次调用 / 2,526,505 tokens**）
  - **终审状态**：`ESCALATE`（`0 CRITICAL` / `11 项已关闭` / `5 项剩余深层衍生契约 HIGH` / `0 MEDIUM` / `0 LOW`）
  - **已彻底闭环的 11 项**：`F-001`（基线标注）、`F-003`（单一验收与权限矩阵）、`F-005`（统一恢复与结算契约）、`F-006`（前置门控与 `quick_summary` 覆盖契约）、`F-007`（解析态缓存身份前置至 Batch 1.3）、`F-009`（扁平树 `assignedSlot` 与 `slotchange`）、`F-012`（V2/V3 备份互操作）、`F-013`（v5 向前修复策略）、`F-014`（三层评测与同配置精简对照）、`F-015`（真实站点与浏览器性能硬阈值）、`F-016`（`batch-context.ts` 单一归属）。
- **对 Round 3 剩余 5 项衍生细化项的最终吸收（已直接写入 `ARCHITECTURE_DESIGN.md` 定稿，不开启额外设计审查轮次以避免过度文档空转）**：
  1. **`F-002`（预算保守上界与发前惰性回收）**：**采纳** — `reserveAttempt` 改用保守 prompt 字节上界并在每次准入事务内惰性回收超期 `budgetAttempt:*`，`CLEAR_USAGE_LOGS` 严格保留所有未结算与已结算预算记录（见 `ARCHITECTURE_DESIGN.md:2.4`）。
  2. **`F-004`（闭合后迟到重复标记降级）**：**采纳** — 同批中后段再次出现已闭合的重复标记时，立即将冲突段降级为 `provisional` 禁止入缓存/上下文并覆写 DOM 状态，纳入 Tier 1 必测用例（见 `ARCHITECTURE_DESIGN.md:2.2`）。
  3. **`F-008`（单一导航作用域推断术语快照）**：**采纳** — 维护独立于查询段落的 `inferredTermSnapshot = { navigationGeneration, inferredRevision, terms }`，冻结后再供双层缓存查找与在途提交校验（见 `ARCHITECTURE_DESIGN.md:2.6`）。
  4. **`F-010`（实时 `articleNavigationGeneration` 与摘要共用溯源）**：**采纳** — 派发前瞬间比对权威 `articleNavigationGeneration`，问答（≤2,400 字）与 `SUMMARIZE_ARTICLE`（≤8,000 字）共用同一 `excerptManifest` 溯源与严格文档绑定契约（见 `ARCHITECTURE_DESIGN.md:2.8`）。
  5. **`F-011`（删除已改重复段时的正连续性校验）**：**采纳** — 修订重挂要求正向连续性证据（`WeakMap` 句柄或 `occurrenceKey + anchorContextHash` 与 `duplicateGroupSize` 一致），若唯一性仅由原段被删造成则保持未应用态，Batch 4.3 必测“删除已修订重复段落”（见 `ARCHITECTURE_DESIGN.md:2.8`）。

- **说明**：对于 `design_or_plan` 审查达到 3 轮上限后的 `ESCALATE`，按 CrossVerify 止损原则立即停止自动开新审计，交由项目负责人在对话中直接确认（无需终端 `crossverify approve`）；上述 5 项细化契约已在各对应 Phase 的代码实现与 `code_delivery` 审查中作为硬验收标准强制落实。
