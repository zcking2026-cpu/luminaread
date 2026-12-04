# LuminaRead — RELEASE_READINESS.md（10.0 发布就绪检查表）

- **评估日期**：`2026-12-04`
- **候选分支**：`feat/v10-phase-1-translation-engine`（基于 `main` @ `b8d0b02`）
- **发布结论**：**工程、安全与双端实机 CDP 性能门禁已全部就绪（CONDITIONALLY READY — 待 CrossVerify Round 3 终审 `PASS` 及用户确认合入/推送；Tier 2 真实外部模型多模型交叉评测、Tier 3 人工盲评与公网第三方实时页面采集在离线环境诚实标记为 `UNVERIFIED`）**

---

## 一、发布门禁检查清单

| 维度 | 检查项 | 结果 | 证据链接 / 备注 |
|---|---|---|---|
| **构建与类型** | `pnpm run typecheck` 零错误 | **PASS** | `tsc --noEmit` exit 0 |
| **构建与类型** | `pnpm run build` 产出完整 MV3 `dist/` | **PASS** | `popup` `18.53 kB` / `study` `159.96 kB` / `usage` `166.11 kB` / `background.js` `766.24 kB` / `content.js` `506.81 kB` |
| **架构不变量** | 7 层单向 DAG + 0 循环 + 5 入口行数上限 + `dist/` 隔离 | **PASS** | `check:arch --check-dist` PASS（135 文件）；5 入口均低于上限（52/160, 124/150, 422/450, 380/400, 134/320） |
| **权限与安全** | MV3 Option A 最小权限 + 零高危依赖漏洞 | **PASS** | `check:manifest --check-dist` PASS；`pnpm audit --prod --audit-level=high` -> `No known vulnerabilities found` |
| **自动化测试** | 全量单元 + 集成测试与 V8 覆盖率 | **PASS** | **73/73** 文件，**787/787** 用例通过；Lines `88.20%` / Funcs `91.02%` / Branches `77.27%` |
| **翻译质量基线** | Tier 1 离线确定性评测门禁（10 领域 + 3 精简 + 23 双路径编码用例/19 必需对 + 6 保留集） | **PASS** | [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md)（0/60 FP / 30/30 Recall / 23/23 编码用例 & 19/19 必需对 / 6/6 Holdout） |
| **翻译质量实测** | Tier 2 多模型交叉评测 / Tier 3 人工盲评 | **UNVERIFIED** | 生产 `buildSectionedBatchMessages` + `finish_reason` 截断透传与 6 篇独立保留集已通过本地端点单测，需配置真实异家族 API Key 与人工评审样本后补齐实测 |
| **数据兼容与回滚** | IDB `v1–v4 -> v5` 纯增量无损迁移 + 生产 `getDb()` 向前修复演练 | **PASS** | `tests/storage/idb-v5-migration.test.ts` 全绿；永不降级版本号 |
| **备份互操作** | `ExportBundleV2` 严格闭合 + `ExportBundleV3` 完整往返 | **PASS** | `tests/storage/export-v3-and-concepts.test.ts` 全绿 |
| **双浏览器实机与 CDP 性能** | Google Chrome + Microsoft Edge 实机管道 CDP E2E + `/named-slot-shadow` + `/perf-benchmark`（200 段/10,000 词 + 生产译文块 TTFT + 未卸载前实时堆增量 + 5 并发标签页） | **PASS** | Chrome `158.0.8127.108` & Edge `158.0.4370.45` 全绿：首扫 `35.7/16.1ms <= 150ms`、首屏/增量长任务 `0ms`、生产译文块 TTFT 开销 `9.9/9.5ms <= 80ms`、未卸载前 10 次 SPA 堆增量 `0.327/0.319 MB <= 15MB`、独立卸载 0 残留、5 并发标签页 0 异常/0 残留 |
| **CI 覆盖** | GitHub Actions 集成 `benchmark:translation` 与 `verify-edge` | **PASS** | `.github/workflows/ci.yml` 已更新并去重重复 Vitest 执行 |
| **文档同步** | `README.md` 与 `docs/upgrade/` 10 份交付文档齐备 | **PASS** | `README.md` 与 10 份 `docs/upgrade/*.md` 已同步实测指标、夹具分类与 P3 限制 |
| **独立代码终审** | CrossVerify 独立模型 3 路并行 `code_delivery` 终审 | **IN PROGRESS -> 提交 Round 3 终审复验** | 已闭环 Round 1 & Round 2 全部对齐项并完成 4 组并行修复，即将提交 Round 3 最终复验 |

---

## 二、版本升级与向前修复运行手册（Runbook）

1. **老用户平滑升级（IDB v1–v4 -> v5）**：
   - 插件更新后首次打开 `luminaread-db` 自动在单一原生 `versionchange` 事务中创建 `userGlossary`、`translationRevisions`、`translationErrorReports` 与 `learningItems` 的 `by-wordId`/`by-dedupeKey` 索引；既有词汇、长难句、FSRS 记录、翻译缓存与用量账本零丢失。
2. **向前修复策略（`F-013`）**：
   - 严禁将 `DB_VERSION` 回退至 `4`；若某个 v5 新能力需要紧急停用，应发布保持 `DB_VERSION = 5` 的特性关闭热修包，确保已写入 v5 数据的用户浏览器仍可正常打开数据库并降级运行（已在 `tests/storage/idb-v5-migration.test.ts` 中通过真实 `getDb()` 完整演练验证）。
3. **备份与恢复指引**：
   - Quiet Study `学习记录档案` 同时提供 **V3 完整备份**（含 `word_sense` + `sentence` + `concept` + `userGlossary` + `translationRevisions`）与 **V2 兼容备份**（仅含 `word_sense` + `sentence`，100% 兼容旧版导入器）。
4. **已知限制（P3 非目标，不构成回归阻塞）**：
   - 不支持图片文字 OCR 翻译、不支持内置 PDF 阅读器适配、不穿透跨源 `iframe` 或闭源 Shadow DOM、不做自动云同步与自动外部遥测上报。
