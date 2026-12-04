# LuminaRead — REGRESSION_TEST_REPORT.md（10.0 全量回归与实机验收报告）

- **执行日期**：`2026-12-04`
- **评估分支**：`feat/v10-phase-1-translation-engine`（基线 `main` @ `b8d0b02`，涵盖 Phase 1–8 全部代码、CrossVerify 修复与实机性能优化）
- **测试环境**：`win32` / `Node v24.20.0` / `Vitest v3.2.7`（V8 覆盖率）/ `Google Chrome 158.0.8127.108` / `Microsoft Edge 158.0.4370.45`

---

## 一、全量自动化门禁结果总览

| 检查项 | 执行命令 | 实测结果 | 详细数据 |
|---|---|---|---|
| TypeScript 类型检查 | `pnpm run typecheck` | **PASS** | `0` 编译错误；零 `any`、零 `@ts-ignore` / `@ts-expect-error` |
| 架构 DAG 与卫生门禁（源码） | `pnpm run check:arch` | **PASS** | **135** 个源码文件，0 层违规，0 循环依赖，0 卫生违规 |
| 5 个入口文件行数门禁 | `scripts/check-architecture.mjs` | **PASS** | `router.ts` **52/160**、`stream-handler.ts` **124/150**、`bilingual-translator.ts` **411/450**、`ContentApp.tsx` **380/400**、`SettingsView.tsx` **134/320** |
| 全量单元测试 + 集成测试 + 覆盖率 | `pnpm run test:coverage` | **PASS** | **73 / 73** 测试文件，**772 / 772** 用例通过（对比基线 `562` 用例新增 `+210` 回归用例），耗时 `26.36s` |
| 翻译质量基准（Tier 1 确定性 CI 门禁） | `pnpm run benchmark:translation -- --write-report` | **PASS** | 60 条合法参考译文 0 误报（`0.00% <= 2%`）；19 类 30 条合成退化 30/30 检出（`100%`）；21/21 条原始模型输出经生产解析器编码矩阵（`section_marker`/`keyed_json`/`numbered_list`/`positional_json`/`line_split`/截断/迟到重复）全部通过；6/6 独立保留集（Holdout）校验通过；15 篇精简压缩率对照通过；Tier 2/3 诚实标记 `UNVERIFIED` |
| 生产 MV3 构建 | `pnpm run build` | **PASS** | `popup` `18.53 kB` / `study` `159.96 kB` / `usage` `165.99 kB` / `background.js` `746.84 kB` / `content.js` `498.75 kB` |
| 前端产物隔离检查 | `pnpm run check:arch -- --check-dist` | **PASS** | `dist/` 前端产物零 IDB / 密钥库符号泄漏 |
| MV3 Manifest 与产物完整性门禁 | `pnpm run check:manifest -- --check-dist` | **PASS** | Option A 4 项静态最小权限 + `optional_host_permissions`，产物资产完整 |
| 生产依赖安全审计 | `pnpm audit --prod --audit-level=high` | **PASS** | `No known vulnerabilities found`（`0` 高危/严重漏洞） |
| 真实浏览器双端 E2E + CDP 性能门禁（Chrome + Edge） | `node scripts/verify-release-browsers.mjs --browser=all` | **PASS** | Chrome `158.0.8127.108` (`9,513ms`) + Edge `158.0.4370.45` (`10,008ms`) 全绿，包含 `/named-slot-shadow`、`/perf-benchmark`（200 段 / 10,000 词 + 10 次 SPA 导航 + 5 标签页并发）、0 未捕获异常、0 残留 |

---

## 二、V8 代码覆盖率实测明细（`coverage/coverage-summary.json`）

| 指标 | 实测覆盖率 | 覆盖 / 总数 | 基线（`b8d0b02`） | 说明 |
|---|---:|---:|---:|---|
| Statements | **88.21%** | `49,758 / 56,405` | `89.01%` (`30,823 / 34,628`) | 代码规模扩充 `+62.9%`，保持高覆盖并全部满足阈值 |
| Lines | **88.21%** | `49,758 / 56,405` | `89.01%` | 通过 Vitest 覆盖率门槛 |
| Functions | **90.72%** | `1,858 / 2,048` | `91.51%` | 核心逻辑与后台服务均 `>= 90%` |
| Branches | **77.20%** | `13,785 / 17,855` | `78.45%` | 涵盖故障回退、重试准入、边界保护与安全拒绝分支 |

关键新增/核心模块实测行覆盖率：
- `src/background/model-router.ts`：**100.00%**（分支 `100.00%`）
- `src/background/router.ts`：**100.00%**（分支 `100.00%`）
- `src/llm/capabilities.ts`：**100.00%**（分支 `100.00%`）
- `src/shared/srs/fsrs.ts`：**100.00%**（分支 `94.80%`）
- `src/background/services/usage-service.ts`：**100.00%**（分支 `95.83%`）
- `src/content/components/ProactiveAssistHint.tsx`：**100.00%**
- `src/llm/prompts.ts`：**98.56%**
- `src/content/components/ContentApp.tsx`：**98.43%**
- `src/shared/utils/pricing.ts`：**98.20%**
- `src/shared/utils/revision-anchor.ts`：**97.52%**
- `src/background/batch-context.ts`：**97.45%**
- `src/storage/usage-repo.ts`：**96.80%**
- `src/content/bilingual-translator.ts`：**96.16%**
- `src/content/translator/dom-eligibility.ts`：**93.15%**
- `src/storage/revision-repo.ts`：**90.99%**
- `src/background/trust.ts`：**88.97%**
- `src/content/selection.ts`：**86.81%**

---

## 三、分阶段与 CrossVerify 闭环回归矩阵（+210 项用例）

| 阶段 | 新增 / 核心测试文件 | 覆盖关键不变量与验收项 | 结果 |
|---|---|---|---:|
| **Phase 1.1** | `tests/shared/translation-quality.test.ts` | 10 类语料确定性规则检查器、19 类合成退化、21 条生产解析器编码用例、6 条保留集校验、精简事实保护、`semanticVerified === false` 与规则通过精细状态（`terminology_passed`/`facts_passed`/`structure_passed`/`completeness_passed`） | **全绿** |
| **Phase 1.2 & 预算加固** | `tests/background/budget-guard.test.ts`、`tests/llm/sse-resilience-capabilities.test.ts`、`tests/content/DialogBubble.test.tsx` | 单 IDB 事务 `recordUsageAndSettleBudgetAttempt`（`['usageLogs', 'usageRollups']`）原子预留/结算、`unknownOutcome` 保守扣减 `Math.max(reserved, actual)`、每次重试与 OpenAI 400/422 `stream_options` 回退的逐次 `LlmAttemptLifecycle` 准入与结算、P0-5 全 8 组缺陷闭环 | **全绿** |
| **Phase 1.3–1.4** | `tests/background/batch-recovery.test.ts`、`tests/background/router.test.ts`、`tests/shared/stream-parser.test.ts`、`tests/content/bilingual-translator.test.ts` | `evaluateSectionAcceptance` 全路径统一（含 `TRANSLATE_BATCH` RPC 全缓存命中与实时路径）、显式 ID 铁律、迟到重复标记冲突降级、`INV-6` 禁 `unknown_outcome` 自动重试、`faithful`/`plain` 模式 | **全绿** |
| **Phase 2 & 缓存围栏** | `tests/storage/idb-v5-migration.test.ts`、`tests/storage/glossary-repo.test.ts`、`tests/background/article-summary.test.ts`、`tests/background/glossary-cache-invalidation.test.ts` | IDB `v1–v4 -> v5` 原生无 `await` 迁移 + 真实 `getDb()` 向前修复演练、`SUMMARIZE_ARTICLE` 跨章节抽样覆盖、5 层 `batch-context`、`F-008` 预查找 `effectiveGlossarySig` + 作用域偏好绑定 + 后台/前台严格 `inferredRevision`/`glossaryRevision` 围栏、确认术语 0-LLM 本地优先直达、`professional` 模式 | **全绿** |
| **Phase 3 & 性能/DOM** | `tests/content/shadow-dom-and-compatibility.test.ts`、`tests/integration/site-compatibility-matrix.test.ts`、`tests/integration/performance-budget.test.ts`、`tests/content/selection.test.ts` | 开放 Shadow DOM 扁平树 `assignedSlot` 隐藏保护 + 具名插槽兄弟 `.lr-bilingual-block` `slot` 属性镜像与 `slotchange` 同步 + 未分配 Light DOM 子文本排除、活 DOM `TreeWalker` 划词过滤隐藏/表单节点、10 类带溯源元数据脱敏结构站点快照硬阈值（召回 `>=95%` / 误译 `0%` / 恢复 `100%` / 残留 `0`）、O(1) 发现热路径 + 600-LRU | **全绿** |
| **Phase 4 & 6** | `tests/shared/selection-and-revision-anchor.test.ts`、`tests/storage/revision-repo.test.ts`、`tests/content/annotated-and-revisions.test.ts`、`tests/content/dialog-bubble-5type-and-citations.test.ts` | `annotated`/`learning` 解锁、5 类划词与一键切换、自由提问严格清零 `targetText`/`paragraph` 并单通道走 `excerptManifest`、规则通过状态独立渲染 `未语义核验` 指示器、歧义重复组无手柄保底 `unapplied`、提交优先原子 `REBIND_TRANSLATION_REVISION`（`CONFLICT` 拒绝）、本地 6 类纠错脱敏（含内网/LAN/IP 宿主脱敏与 `fp:<hex>` 约束） | **全绿** |
| **Phase 5 & 7 & 安全** | `tests/background/model-router-and-scoped-prefs.test.ts`、`tests/storage/export-v3-and-concepts.test.ts`、`tests/study/glossary-reports-and-concepts.test.tsx`、`tests/content/proactive-assist-and-polish.test.tsx`、`tests/security/sender-permissions.test.ts` | `model-router.ts` 与 `capabilities.ts`、三级偏好、V2 闭合 & V3 完整备份（含 URL/Key 长度统一上限）、6 要素 `concept` 卡片、Quiet Study 术语库/纠错视图/分层费率、零静默扣费主动辅助、键盘/触屏选区、`.lr-encounter-mark` `isTrusted`、同文档 SPA `history.pushState` 实时 `PING_CONTENT_READY` 安全重校验（兼顾 BFCache / 跨文档 / 重载 `STALE_DOCUMENT` 拒绝） | **全绿** |

---

## 四、真实浏览器双端 E2E 与 CDP 性能门禁实测明细（`verify-release-browsers.mjs --browser=all`）

### 4.1 功能、安全隔离与具名插槽 Shadow DOM（双端 100% PASS）

- **Google Chrome**（`Chrome/158.0.8127.108`，pipe CDP，总耗时 `9,513ms`）与 **Microsoft Edge**（`Edg/158.0.4370.45`，pipe CDP，总耗时 `10,008ms`）全部通过：
  - 未授权生产包：`initialOriginsCount = 0`，`storageAccessRestricted = true`，`plaintextInStorageLocal = false`，`apiKeyHint = "••••9876"`，`testBeforeGrantCode = "PERMISSION_DENIED"`，`llmRequestsBeforeGrant = 0`。
  - 授权运行时与恶意页：DNR 精确剥离扩展 `Origin` 并保留网页 `Origin`；Vault 鉴权头正确发送；双注入幂等 `rootAfterDoubleInject = 1`；动态自动挂载与 Popup 触发双语翻译成功；`/malicious` 页 `xssFired = false`、`injectedHtmlNodesInBlocks = 0`、诱饵节点存活；Content 隔离阻断 `storage.local`（`storageLocalBlocked = true`）与全部特权 RPC（`GET_ADMIN_SETTINGS` / `LIST_WORDS` / `EXPORT_NOTEBOOK_BUNDLE` 均返回 `FORBIDDEN`）；`popup.html` 与 `study.html` 均 `uncaughtExceptions = 0`。
  - **`/named-slot-shadow` 真实渲染验证**：双语模式 `.lr-bilingual-block` 正确镜像 `slot="body"`（`assignedSlotName = "body"`，实测渲染高度 `57.13px`），隐藏插槽未翻译且 `hiddenSlotLeakedToLlm = false`；纯中文模式源节点隐藏（`sourceHeightPx = 0`）而译文块保持分配在 `body` 插槽可见（`51.19px`）；卸载后 `roots = 0`、`lightBlocks = 0`、`shadowBlocks = 0`、`shadowStyles = 0`、`hiddenSources = 0`，源段落恢复 `51.19px`，`uncaughtExceptions = 0`。

### 4.2 真实浏览器 CDP 性能与内存门禁实测（`/perf-benchmark`：200 段 / 10,000 词 + 10 次 SPA 导航 + 5 标签页并发）

| 性能指标 | 门禁阈值 | Google Chrome `158.0.8127.108` 实测 | Microsoft Edge `158.0.4370.45` 实测 | 结论 |
|---|---:|---:|---:|---|
| 首次全页扫描耗时（200 段 / 10,000 词） | `<= 150 ms` | **`25.4 ms`** | **`24.9 ms`** | **PASS** |
| 首屏翻译渲染最长长任务（Long Task） | `<= 100 ms` | **`0 ms`**（首屏 5 块完成） | **`0 ms`**（首屏 5 块完成） | **PASS** |
| 扩展流式 TTFT 额外开销（对比直连 loopback mock-LLM） | `<= 80 ms` | **`4.9 ms`**（`6.4ms` vs `1.5ms`） | **`6.5 ms`**（`8.5ms` vs `2.0ms`） | **PASS** |
| 10 次连续 SPA 导航增量最长长任务 | `<= 50 ms` | **`0 ms`**（`0` 次长任务） | **`0 ms`**（`0` 次长任务） | **PASS** |
| 10 次连续 SPA 导航 JS Heap 净增长（GC 后实测） | `<= 15 MB` | **`0.660 MB`**（`691,776 B`） | **`0.661 MB`**（`692,624 B`） | **PASS** |
| 10 次 SPA 导航卸载后 DOM/样式残留 | `0` | **`0`**（5 类计数器全为 0） | **`0`**（5 类计数器全为 0） | **PASS** |
| 5 标签页并发翻译（每页 200 段） | 0 异常 / 0 残留 | **`[5,5,5,5,5]` 块完成，0 异常，0 残留** | **`[5,5,5,5,5]` 块完成，0 异常，0 残留** | **PASS** |

---

## 五、未执行项与验证边界声明（严禁虚构）

1. **翻译质量 Tier 2（真实模型输出多模型交叉评测）与 Tier 3（人工盲评对照）**：本离线工作区未配置付费外部模型 API Key 与人工评审样本，对应指标在 [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md) 中严格保持 **`UNVERIFIED`**（Tier 2 异家族评审运行器与 6 篇独立保留集已就绪，待外部凭证接入后执行）。
2. **站点兼容性夹具边界声明**：`tests/fixtures/site-snapshots/*.json` 为按 10 类站点结构特征构建的离线脱敏结构重构夹具（`sanitizationMethod: "anonymized_structural_reconstruction"`，保留完整溯源元数据与受保护/隐藏/插槽边界），结合本地真实 Chrome/Edge CDP E2E 已充分验证渲染、隔离与性能门禁；针对外部公网实时页面（如实时抓取 github.com / reddit.com 线上动态页）的在线实测遥测仍标记为 **`UNVERIFIED`**。
