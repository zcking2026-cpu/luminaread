# LuminaRead — RELEASE_READINESS.md（10.0 发布就绪检查表）

- **评估日期**：`2026-12-04`
- **候选分支**：`feat/v10-phase-1-translation-engine`（基于 `main` @ `b8d0b02`）
- **发布结论**：**工程与本地门禁已就绪（CONDITIONALLY READY — 待 CrossVerify 终审通过及用户确认合入/推送；Tier 2 真实模型交叉评测与 Tier 3 人工盲评尚未在离线环境执行，标记为 `UNVERIFIED`）**

---

## 一、发布门禁检查清单

| 维度 | 检查项 | 结果 | 证据链接 / 备注 |
|---|---|---|---|
| **构建与类型** | `pnpm run typecheck` 零错误 | **PASS** | `tsc --noEmit` exit 0 |
| **构建与类型** | `pnpm run build` 产出完整 MV3 `dist/` | **PASS** | `popup` / `study` / `background.js` / `content.js` 均构建通过 |
| **架构不变量** | 7 层单向 DAG + 0 循环 + 5 入口行数上限 + `dist/` 隔离 | **PASS** | `check:arch --check-dist` PASS（135 文件）；5 入口均低于上限（52/160, 124/150, 401/450, 380/400, 134/320） |
| **权限与安全** | MV3 Option A 最小权限 + 零高危依赖漏洞 | **PASS** | `check:manifest --check-dist` PASS；`pnpm audit --prod --audit-level=high` 0 漏洞 |
| **自动化测试** | 全量单元 + 集成测试与 V8 覆盖率 | **PASS** | **73/73** 文件，**746/746** 用例通过；Lines 88.18% / Funcs 90.51% / Branches 76.99% |
| **翻译质量基线** | Tier 1 离线确定性评测门禁（10 领域 + 3 篇精简对照） | **PASS** | [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md)（0% FP / 100% Recall） |
| **翻译质量实测** | Tier 2 多模型交叉评测 / Tier 3 人工盲评 | **UNVERIFIED** | 需配置真实外部模型 API Key 与人工评审样本后运行 `run-translation-benchmark.mjs` 补齐 |
| **数据兼容与回滚** | IDB `v1–v4 -> v5` 纯增量无损迁移 + 向前修复演练 | **PASS** | `tests/storage/idb-v5-migration.test.ts` 全绿；永不降级版本号 |
| **备份互操作** | `ExportBundleV2` 严格闭合 + `ExportBundleV3` 完整往返 | **PASS** | `tests/storage/export-v3-and-concepts.test.ts` 全绿 |
| **双浏览器实机** | Google Chrome + Microsoft Edge 实机管道 CDP E2E | **PASS** | Chrome `158.0.8127.108` & Edge `158.0.4370.45` 全绿，0 未捕获异常 |
| **CI 覆盖** | GitHub Actions 集成 `benchmark:translation` 与 `verify-edge` | **PASS** | `.github/workflows/ci.yml` 已更新并去重重复 Vitest 执行 |
| **文档同步** | `README.md` 与 `docs/upgrade/` 10 份交付文档齐备 | **PASS** | `README.md` 与 10 份 `docs/upgrade/*.md` 已同步当前实现与 P3 限制 |
| **独立代码终审** | CrossVerify 独立模型 `code_delivery` 终审 | **PENDING -> 下一步执行** | 即将对 Phase 1–8 全量增量发起最终 CrossVerify 独立审核 |

---

## 二、版本升级与向前修复运行手册（Runbook）

1. **老用户平滑升级（IDB v1–v4 -> v5）**：
   - 插件更新后首次打开 `luminaread-db` 自动在单一原生 `versionchange` 事务中创建 `userGlossary`、`translationRevisions`、`translationErrorReports` 与 `learningItems` 的 `by-wordId`/`by-dedupeKey` 索引；既有词汇、长难句、FSRS 记录、翻译缓存与用量账本零丢失。
2. **向前修复策略（`F-013`）**：
   - 严禁将 `DB_VERSION` 回退至 `4`；若某个 v5 新能力需要紧急停用，应发布保持 `DB_VERSION = 5` 的特性关闭热修包，确保已写入 v5 数据的用户浏览器仍可正常打开数据库并降级运行。
3. **备份与恢复指引**：
   - Quiet Study `学习记录档案` 同时提供 **V3 完整备份**（含 `word_sense` + `sentence` + `concept` + `userGlossary` + `translationRevisions`）与 **V2 兼容备份**（仅含 `word_sense` + `sentence`，100% 兼容旧版导入器）。
4. **已知限制（P3 非目标，不构成回归阻塞）**：
   - 不支持图片文字 OCR 翻译、不支持内置 PDF 阅读器适配、不穿透跨源 `iframe` 或闭源 Shadow DOM、不做自动云同步与自动外部遥测上报。
