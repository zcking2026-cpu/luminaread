# LuminaRead — REGRESSION_TEST_REPORT.md（10.0 全量回归与实机验收报告）

- **执行日期**：`2026-12-04`
- **评估分支**：`feat/v10-phase-1-translation-engine`（基线 `main` @ `b8d0b02`，涵盖 Phase 1–7 全部代码与优化）
- **测试环境**：`win32` / `Node v24.20.0` / `Vitest v3.2.7`（V8 覆盖率）/ `Google Chrome 158.0.8127.108` / `Microsoft Edge 158.0.4370.45`

---

## 一、全量自动化门禁结果总览

| 检查项 | 执行命令 | 实测结果 | 详细数据 |
|---|---|---|---|
| TypeScript 类型检查 | `pnpm run typecheck` | **PASS** | `0` 编译错误；零 `any`、零 `@ts-ignore` / `@ts-expect-error` |
| 架构 DAG 与卫生门禁（源码） | `pnpm run check:arch` | **PASS** | **135** 个源码文件，0 层违规，0 循环依赖，0 卫生违规 |
| 5 个入口文件行数门禁 | `scripts/check-architecture.mjs` | **PASS** | `router.ts` **52/160**、`stream-handler.ts` **124/150**、`bilingual-translator.ts` **401/450**、`ContentApp.tsx` **380/400**、`SettingsView.tsx` **134/320** |
| 全量单元测试 + 集成测试 + 覆盖率 | `pnpm run test:coverage` | **PASS** | **73 / 73** 测试文件，**746 / 746** 用例通过（对比基线 `562` 用例新增 `+184` 回归用例），耗时 `26.43s` |
| 翻译质量基准（Tier 1 确定性 CI 门禁） | `pnpm run benchmark:translation -- --write-report` | **PASS** | 60 条合法参考译文 0 误报（`0.00% <= 2%`）；19 类 30 条合成退化 30/30 检出（`100%`）；15 篇精简压缩率对照全部通过 |
| 生产 MV3 构建 | `pnpm run build` | **PASS** | `popup` `18.53 kB` / `study` `159.96 kB` / `usage` `165.91 kB` / `background.js` `717.79 kB` / `content.js` `487.40 kB` |
| 前端产物隔离检查 | `pnpm run check:arch -- --check-dist` | **PASS** | `dist/` 前端产物零 IDB / 密钥库符号泄漏 |
| MV3 Manifest 与产物完整性门禁 | `pnpm run check:manifest -- --check-dist` | **PASS** | Option A 4 项静态最小权限 + `optional_host_permissions`，产物资产完整 |
| 生产依赖安全审计 | `pnpm audit --prod --audit-level=high` | **PASS** | `0` 高危/严重漏洞 |
| 真实浏览器双端 E2E（Chrome + Edge） | `node scripts/verify-release-browsers.mjs --browser=all` | **PASS** | Chrome `158.0.8127.108` (`5297ms`) + Edge `158.0.4370.45` (`6075ms`) 全绿，0 未捕获异常 |

---

## 二、V8 代码覆盖率实测明细（`coverage/coverage-summary.json`）

| 指标 | 实测覆盖率 | 覆盖 / 总数 | 基线（`b8d0b02`） | 说明 |
|---|---:|---:|---:|---|
| Statements | **88.18%** | `48,172 / 54,625` | `89.01%` (`30,823 / 34,628`) | 代码规模扩充 `+57.7%`，仍保持高覆盖率并满足阈值 |
| Lines | **88.18%** | `48,172 / 54,625` | `89.01%` | 通过 Vitest 覆盖率门槛 |
| Functions | **90.51%** | `1,803 / 1,992` | `91.51%` | 核心逻辑与后台服务均 `>= 90%` |
| Branches | **76.99%** | `13,130 / 17,053` | `78.45%` | 涵盖故障回退、边界保护与安全拒绝分支 |

关键新增/核心模块实测行覆盖率：
- `src/background/model-router.ts`：**100.00%**（分支 100%）
- `src/background/router.ts`：**100.00%**（分支 100%）
- `src/llm/capabilities.ts`：**100.00%**（分支 100%）
- `src/shared/srs/fsrs.ts`：**100.00%**
- `src/background/services/usage-service.ts`：**100.00%**
- `src/content/components/ProactiveAssistHint.tsx`：**100.00%**
- `src/llm/prompts.ts`：**98.56%**
- `src/content/components/ContentApp.tsx`：**98.43%**
- `src/shared/utils/pricing.ts`：**98.20%**
- `src/storage/usage-repo.ts`：**97.76%**
- `src/background/batch-context.ts`：**97.45%**
- `src/background/budget-guard.ts`：**97.29%**
- `src/shared/utils/revision-anchor.ts`：**96.95%**
- `src/content/bilingual-translator.ts`：**96.05%**
- `src/content/translator/dom-eligibility.ts`：**93.25%**

---

## 三、分阶段新增核心回归矩阵（+184 项用例）

| 阶段 | 新增 / 核心测试文件 | 覆盖关键不变量与验收项 | 结果 |
|---|---|---|---:|
| **Phase 1.1** | `tests/shared/translation-quality.test.ts` | 10 类语料确定性规则检查器、19 类合成退化、精简事实保护、`semanticVerified === false` | **15 / 15 PASS** |
| **Phase 1.2** | `tests/background/budget-guard.test.ts`、`tests/content/DialogBubble.test.tsx` 等 | 单 IDB 事务原子预留/结算、`>100s` 孤儿回收、`CLEAR_USAGE_LOGS` 隔离、P0-5 全 8 组缺陷闭环、`excerptManifest` 唯一正文 | **全绿** |
| **Phase 1.3–1.4** | `tests/background/batch-recovery.test.ts`、`tests/shared/stream-parser.test.ts`、`tests/content/bilingual-translator.test.ts` | `evaluateSectionAcceptance` 5 级权限矩阵、显式 ID 铁律、迟到重复标记冲突降级、`INV-6` 禁 `unknown_outcome` 自动重试、`faithful`/`plain` 模式 | **全绿** |
| **Phase 2** | `tests/storage/idb-v5-migration.test.ts`、`tests/storage/glossary-repo.test.ts`、`tests/background/article-summary.test.ts`、`tests/background/glossary-cache-invalidation.test.ts` | IDB `v1–v4 -> v5` 原生无 `await` 迁移与向前修复演练、`SUMMARIZE_ARTICLE` 跨章节抽样覆盖、5 层 `batch-context`、`F-008` 预查找 `effectiveGlossarySig` 精准双层缓存失效、`professional` 模式 | **全绿** |
| **Phase 3** | `tests/content/shadow-dom-and-compatibility.test.ts`、`tests/integration/site-compatibility-matrix.test.ts`、`tests/integration/performance-budget.test.ts` | 开放 Shadow DOM 扁平树 `assignedSlot` 隐藏保护与 `slotchange`、MathML/KaTeX 排除、ARIA Grid & CSS 多栏、10 类冻结站点快照硬阈值（召回 `>=95%` / 误译 `0%` / 恢复 `100%` / 残留 `0`）、10 次 200 段 SPA 导航零残留 + 600-LRU 缓存 | **全绿** |
| **Phase 4 & 6** | `tests/shared/selection-and-revision-anchor.test.ts`、`tests/storage/revision-repo.test.ts`、`tests/content/annotated-and-revisions.test.ts`、`tests/content/dialog-bubble-5type-and-citations.test.ts` | `annotated` / `learning` 解锁、5 类划词与一键切换、大纲 + 跨章节 `[P#]` 溯源引用跳转与过期降级、8 类质量状态、纯中文临时窥视原文、`F-011` 删重段不误继承回归、本地 6 类纠错脱敏导出 | **全绿** |
| **Phase 5 & 7** | `tests/background/model-router-and-scoped-prefs.test.ts`、`tests/storage/export-v3-and-concepts.test.ts`、`tests/study/glossary-reports-and-concepts.test.tsx`、`tests/content/proactive-assist-and-polish.test.tsx` | `model-router.ts` 与 `capabilities.ts` 消费、全局/站点/文章三级偏好（不误增 `providerConfigGeneration`）、V2 严格闭合 & V3 完整往返备份、6 要素 `concept` 概念卡、Quiet Study 术语库/纠错视图、零静默扣费主动辅助、键盘/触屏选区、`.lr-encounter-mark` `isTrusted`、5 处死导出清零 | **全绿** |

---

## 四、真实浏览器 E2E 实测明细（`verify-release-browsers.mjs --browser=all`）

- **Google Chrome**（`Chrome/158.0.8127.108`，耗时 `5,297ms`）：
  - 未授权生产包：`initialOriginsCount = 0`，`storageAccessRestricted = true`，`plaintextInStorageLocal = false`，`testBeforeGrantCode = "PERMISSION_DENIED"`，`llmRequestsBeforeGrant = 0`。
  - 授权运行时：DNR 精确剥离扩展 `Origin` 并保留网页 `Origin`；Vault 鉴权头发送正确；双注入幂等 `rootAfterDoubleInject = 1`；卸载归零 `afterTeardown: { roots: 0, styles: 0 }`；动态自动挂载与 Popup 触发双语翻译成功；`/malicious` 恶意页面 `xssFired = false`、`injectedHtmlNodesInBlocks = 0`、诱饵节点存活且扩展节点完全卸载；Content 隔离阻断 `storage.local` 与特权 RPC；`popup.html` 与 `study.html` 均 `uncaughtExceptions = 0`。
- **Microsoft Edge**（`Edg/158.0.4370.45`，耗时 `6,075ms`）：全部断言与 Chrome 一致，**100% PASS**。

---

## 五、未执行项与验证边界声明（严禁虚构）

1. **翻译质量 Tier 2（真实模型输出多模型交叉评测）与 Tier 3（人工盲评对照）**：本离线工作区未配置付费外部模型 API Key 与人工评审样本，对应指标在 [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md) 中严格保持 **`UNVERIFIED`**。
2. **线上真实互联网网页（如实时访问 github.com / reddit.com）的实机 CDP 性能遥测**：本次 10 类站点兼容矩阵与 10 次 200 段 SPA 导航基准运行于冻结离线 DOM 快照 + Vitest JSDOM，Chrome + Edge 实机 E2E 运行于本地合成路由（`/article`、`/article-autoattach`、`/malicious`、打包 `popup.html` / `study.html`）。真实外部站点上的实时 Blink Long-Task / JS Heap 遥测标记为 **`UNVERIFIED`**（已在 `.github/workflows/ci.yml` 补充 `verify-edge` 与 `benchmark:translation` 门禁供后续 CI/实机扩展）。
