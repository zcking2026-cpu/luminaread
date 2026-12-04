# LuminaRead — REGRESSION_TEST_REPORT.md（10.0 全量回归与实机验收报告）

- **执行日期**：`2026-12-04`
- **评估分支**：`feat/v10-phase-1-translation-engine`（基线 `main` @ `b8d0b02`，涵盖 Phase 1–8 全部代码、CrossVerify Round 1 & Round 2 全部闭环修复与实机性能优化）
- **测试环境**：`win32` / `Node v24.20.0` / `Vitest v3.2.7`（V8 覆盖率）/ `Google Chrome 158.0.8127.108` / `Microsoft Edge 158.0.4370.45`

---

## 一、全量自动化门禁结果总览

| 检查项 | 执行命令 | 实测结果 | 详细数据 |
|---|---|---|---|
| TypeScript 类型检查 | `pnpm run typecheck` | **PASS** | `0` 编译错误；零 `any`、零 `@ts-ignore` / `@ts-expect-error` |
| 架构 DAG 与卫生门禁（源码） | `pnpm run check:arch` | **PASS** | **135** 个源码文件，0 层违规，0 循环依赖，0 卫生违规 |
| 5 个入口文件行数门禁 | `scripts/check-architecture.mjs` | **PASS** | `router.ts` **52/160**、`stream-handler.ts` **124/150**、`bilingual-translator.ts` **422/450**、`ContentApp.tsx` **380/400**、`SettingsView.tsx` **134/320** |
| 全量单元测试 + 集成测试 + 覆盖率 | `pnpm run test:coverage` | **PASS** | **73 / 73** 测试文件，**787 / 787** 用例通过（对比基线 `562` 用例新增 `+225` 回归用例），耗时 `30.47s` |
| 翻译质量基准（Tier 1 确定性 CI 门禁） | `pnpm run benchmark:translation -- --write-report` | **PASS** | 60 条合法参考译文 0 误报（`0.00% <= 2%`）；19 类 30 条合成退化 30/30 检出（`100%`）；**23/23** 原始输出用例 & **19/19** 必需 `(encoding, scenario)` 对同时通过 live `stream_parser` 与 RPC `batch_detailed` 生产验收路径；6/6 独立保留集校验通过；15 篇精简压缩率对照通过；Tier 2 复用生产 `buildSectionedBatchMessages` 并透传 `finish_reason`（本地 loopback 端点单测已覆盖 `stop` 与 `length`/`max_tokens` 截断）；Tier 2/3 诚实保持 `UNVERIFIED` |
| 生产 MV3 构建 | `pnpm run build` | **PASS** | `popup` `18.53 kB` / `study` `159.96 kB` / `usage` `166.11 kB` / `background.js` `766.24 kB` / `content.js` `506.81 kB` |
| 前端产物隔离检查 | `pnpm run check:arch -- --check-dist` | **PASS** | `dist/` 前端产物零 IDB / 密钥库符号泄漏 |
| MV3 Manifest 与产物完整性门禁 | `pnpm run check:manifest -- --check-dist` | **PASS** | Option A 4 项静态最小权限 + `optional_host_permissions`，产物资产完整 |
| 生产依赖安全审计 | `pnpm audit --prod --audit-level=high` | **PASS** | `No known vulnerabilities found`（`0` 高危/严重漏洞） |
| 真实浏览器双端 E2E + CDP 性能门禁（Chrome + Edge） | `node scripts/verify-release-browsers.mjs --browser=all` | **PASS** | Chrome `158.0.8127.108` (`12,195ms`) + Edge `158.0.4370.45` (`13,204ms`) 全绿，包含 `/named-slot-shadow`、`/perf-benchmark`（200 段 / 10,000 词 + 生产译文块 TTFT + 未卸载前同生命周期 10 次 SPA 堆增量 + 5 标签页并发）、0 未捕获异常、0 残留 |

---

## 二、V8 代码覆盖率实测明细（`coverage/coverage-summary.json`）

| 指标 | 实测覆盖率 | 覆盖 / 总数 | 基线（`b8d0b02`） | 说明 |
|---|---:|---:|---:|---|
| Statements | **88.20%** | `50,837 / 57,632` | `89.01%` (`30,823 / 34,628`) | 代码规模扩充 `+66.4%`，保持高覆盖并全部满足阈值 |
| Lines | **88.20%** | `50,837 / 57,632` | `89.01%` | 通过 Vitest 覆盖率门槛 |
| Functions | **91.02%** | `1,887 / 2,073` | `91.51%` | 核心逻辑与后台服务函数覆盖率超 `91%` |
| Branches | **77.27%** | `14,156 / 18,318` | `78.45%` | 涵盖故障回退、重试准入、边界保护与安全拒绝分支 |

---

## 三、分阶段与 CrossVerify 闭环回归矩阵（+225 项用例）

| 阶段 | 新增 / 核心测试文件 | 覆盖关键不变量与验收项 | 结果 |
|---|---|---|---:|
| **Phase 1.1 & Benchmark** | `tests/shared/translation-quality.test.ts` | 10 类语料确定性规则检查器、19 类合成退化、23 条生产解析器双路径用例（19/19 必需 `(encoding, scenario)` 对）、6 条独立保留集、Tier 2 生产 `buildSectionedBatchMessages` + `finish_reason` (`stop`/`length`/`max_tokens`) 本地端点回归、规则通过精细状态 + `semanticVerified === false` | **全绿** |
| **Phase 1.2 & 预算加固** | `tests/background/budget-guard.test.ts`、`tests/llm/sse-resilience-capabilities.test.ts`、`tests/content/DialogBubble.test.tsx` | 单 IDB 事务 `recordUsageAndSettleBudgetAttempt` 原子预留/结算、`unknownOutcome` 保守扣减 `Math.max(reserved, actual)`、重试前实时重载最新 `costBudget`/`customModelPricing`、被拒首轮尝试与最终尝试共用 `parentOperationId` + `retryAttempt` 持久化关联入账（429/503 重试与 OpenAI 400/422 回退全覆盖） | **全绿** |
| **Phase 1.3–1.4** | `tests/background/batch-recovery.test.ts`、`tests/background/router.test.ts`、`tests/shared/stream-parser.test.ts`、`tests/content/bilingual-translator.test.ts` | `evaluateSectionAcceptance` 全路径统一（含 `TRANSLATE_BATCH` RPC 全缓存与实时路径）、显式 ID 铁律、迟到重复标记冲突降级、`INV-6` 禁 `unknown_outcome` 自动重试、`faithful`/`plain` 模式 | **全绿** |
| **Phase 2 & 缓存/偏好围栏** | `tests/storage/idb-v5-migration.test.ts`、`tests/storage/glossary-repo.test.ts`、`tests/background/article-summary.test.ts`、`tests/background/glossary-cache-invalidation.test.ts`、`tests/background/model-router-and-scoped-prefs.test.ts` | IDB `v1–v4 -> v5` 原生迁移 + 生产 `getDb()` 向前修复演练；精确来源级（`protocol//host[:port]`）站点偏好隔离 + 独立持久化 `global`/`site`/`article` 偏好代际（含删除+重建）在 IDB 写事务内校验；`SYNC_INFERRED_REVISION` 推送至后台，过期快照在 IDB 查找前、IDB 提交前及内容端渲染/上下文播种前均被拦截并有界重排；确认术语 0-LLM 本地优先直达 | **全绿** |
| **Phase 3 & DOM 兼容矩阵** | `tests/content/shadow-dom-and-compatibility.test.ts`、`tests/integration/site-compatibility-matrix.test.ts`、`tests/integration/performance-budget.test.ts`、`tests/content/selection.test.ts` | 开放 Shadow DOM 扁平树 `assignedSlot` 隐藏保护 + 具名插槽兄弟 `slot` 镜像 + 未分配 Light DOM 排除；活 DOM `TreeWalker` 划词与包围段落上下文统一排除可见 `contenteditable` 编辑控件、扩展 UI 与隐藏节点；10 类兼容性夹具（显式区分 **7 组有据可查的文档化站点结构重构** + **3 组纯合成 W3C/ARIA 布局压力夹具**）全部满足硬阈值（召回 `>=95%` / 误译 `0%` / 恢复 `100%` / 残留 `0`） | **全绿** |
| **Phase 4 & 6** | `tests/shared/selection-and-revision-anchor.test.ts`、`tests/storage/revision-repo.test.ts`、`tests/content/annotated-and-revisions.test.ts`、`tests/content/dialog-bubble-5type-and-citations.test.ts` | `annotated`/`learning` 解锁、5 类划词、自由提问严格清零选区正文走 `excerptManifest`、规则通过独立 `未语义核验` 指示器、歧义重复组无手柄保底 `unapplied`、生产 `index.ts` 接入提交优先原子 `REBIND_TRANSLATION_REVISION`（校验目标描述符直接绑定所选实元素，目标失配返回 `stale_target` 分离提示）、`CREATE_ERROR_REPORT` 绝不从当前配置编造缺失 `model`/`providerFingerprint`（缺省存 `'unknown'`）、脱敏导出覆盖私网 IP + 单标签内网主机名 + `home.arpa`/局域网域名 | **全绿** |
| **Phase 5 & 7 & 安全** | `tests/storage/export-v3-and-concepts.test.ts`、`tests/study/glossary-reports-and-concepts.test.tsx`、`tests/content/proactive-assist-and-polish.test.tsx`、`tests/security/sender-permissions.test.ts` | V2 闭合 & V3 完整备份（统一 `MAX_DERIVED_SOURCE_ID_CHARS` URL/Key 上限）、6 要素 `concept` 卡片、Quiet Study 术语库/纠错视图/分层费率、零静默扣费主动辅助、键盘/触屏选区、`.lr-encounter-mark` `isTrusted`、同文档 SPA `history.pushState` 实时 `PING_CONTENT_READY` 安全重校验（兼顾 BFCache / 跨文档 / 重载 `STALE_DOCUMENT` 拒绝） | **全绿** |

---

## 四、真实浏览器双端 E2E 与 CDP 性能门禁实测明细（`verify-release-browsers.mjs --browser=all`）

### 4.1 功能、安全隔离与具名插槽 Shadow DOM（双端 100% PASS）

- **Google Chrome**（`Chrome/158.0.8127.108`，pipe CDP，总耗时 `12,195ms`）与 **Microsoft Edge**（`Edg/158.0.4370.45`，pipe CDP，总耗时 `13,204ms`）全部通过：
  - 未授权生产包：`initialOriginsCount = 0`，`storageAccessRestricted = true`，`plaintextInStorageLocal = false`，`apiKeyHint = "••••9876"`，`testBeforeGrantCode = "PERMISSION_DENIED"`，`llmRequestsBeforeGrant = 0`。
  - 授权运行时与恶意页：DNR 精确剥离扩展 `Origin` 并保留网页 `Origin`；Vault 鉴权头发送正确；双注入幂等 `rootAfterDoubleInject = 1`；动态自动挂载与 Popup 触发双语翻译成功；`/malicious` 页 `xssFired = false`、`injectedHtmlNodesInBlocks = 0`、诱饵节点存活；Content 隔离阻断 `storage.local`（`storageLocalBlocked = true`）与全部特权 RPC（`FORBIDDEN`）；`popup.html` 与 `study.html` 均 `uncaughtExceptions = 0`。
  - **`/named-slot-shadow` 真实渲染验证**：双语模式 `.lr-bilingual-block` 正确镜像 `slot="body"`（`assignedSlotName = "body"`，高度 `57.13px`），隐藏插槽未翻译且 `hiddenSlotLeakedToLlm = false`；纯中文模式源节点隐藏（`sourceHeightPx = 0`）而译文块在 `body` 插槽可见（`51.19px`）；卸载后 0 残留且源段落恢复 `51.19px`。

### 4.2 真实浏览器 CDP 性能与内存门禁实测（`/perf-benchmark`：200 段 / 10,000 词 + 生产译文块 TTFT + 未卸载前同生命周期 10 次 SPA 堆增量 + 5 标签页并发）

| 性能指标 | 门禁阈值 | Google Chrome `158.0.8127.108` 实测 | Microsoft Edge `158.0.4370.45` 实测 | 结论 |
|---|---:|---:|---:|---|
| 首次全页扫描耗时（200 段 / 10,000 词） | `<= 150 ms` | **`35.7 ms`** | **`16.1 ms`** | **PASS** |
| 首屏翻译渲染最长长任务（Long Task） | `<= 100 ms` | **`0 ms`**（首屏 5 块完成） | **`0 ms`**（首屏 5 块完成） | **PASS** |
| **生产译文块 TTFT 额外开销**（`production_.lr-bilingual-block_pipeline` 实测对比直连 loopback mock-LLM） | `<= 80 ms` | **`9.9 ms`**（`12.5ms` vs `2.6ms`） | **`9.5 ms`**（`12.1ms` vs `2.6ms`） | **PASS** |
| 10 次连续 SPA 导航增量最长长任务 | `<= 50 ms` | **`0 ms`**（`0` 次长任务） | **`0 ms`**（`0` 次长任务） | **PASS** |
| **10 次连续 SPA 导航实时会话 JS Heap 净增长**（`live_mounted_mode_off_before_teardown`，卸载前同生命周期测量） | `<= 15 MB` | **`0.327 MB`**（`343,160 B`） | **`0.319 MB`**（`334,668 B`） | **PASS** |
| 10 次 SPA 导航独立卸载后 DOM/样式残留 | `0` | **`0`**（5 类计数器全为 0） | **`0`**（5 类计数器全为 0） | **PASS** |
| 5 标签页并发翻译（每页 200 段） | 0 异常 / 0 残留 | **`[5,5,5,5,5]` 块完成，0 异常，0 残留** | **`[5,5,5,5,5]` 块完成，0 异常，0 残留** | **PASS** |

---

## 五、未执行项与验证边界声明（严禁虚构）

1. **翻译质量 Tier 2（真实外部模型多模型交叉评测）与 Tier 3（人工盲评对照）**：本离线工作区未配置付费外部模型 API Key 与人工评审样本，对应指标在 [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md) 中严格保持 **`UNVERIFIED`**（Tier 2 生产提示词、`finish_reason` 截断透传与 6 篇独立保留集已通过本地 loopback HTTP 端点单测验证，待外部异家族凭证接入后运行实测）。
2. **站点兼容性夹具分类与边界声明**：`tests/fixtures/site-snapshots/*.json`（Schema `2.0.0`）显式区分为：
   - **7 组 `documented_site_reconstruction`（基于公开平台文档化 DOM 结构的离线重构夹具）**：`github`、`wikipedia`、`mdn`、`medium`、`reddit`、`gitbook`、`tryhackme`，每组均标注具体公开参考页与保留的受保护/资格边界特征；
   - **3 组 `synthetic_stress_fixture`（纯合成 W3C/WHATWG/ARIA 布局压力夹具）**：`multicolumn-news`（CSS Multi-column Layout）、`dynamic-spa`（History API SPA 切换）、`virtual-aria-grid`（WAI-ARIA Grid Pattern），显式以 `synthetic://` 标识，不冒充第三方站点采集。
   - 针对外部公网第三方实时页面的在线实采遥测仍严格标记为 **`UNVERIFIED`**。
