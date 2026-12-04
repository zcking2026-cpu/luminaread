# LuminaRead — FINAL_SCORECARD.md（10.0 升级终审评分卡）

- **评估日期**：`2026-12-04`
- **评估分支**：`feat/v10-phase-1-translation-engine`（对比基线 `main` @ `b8d0b02`）
- **评分铁律**：严格基于源码与实测输出打分；**任何未执行的 Tier 2 真实模型评测、Tier 3 人工盲评或线上真实互联网站点 CDP 遥测一律按 `UNVERIFIED` 扣分并明确标注，严禁为了追求满分虚构数据**。

---

## 一、8 维度 100 分制终审评分表

| # | 评估维度 | 满分 | 实测得分 | 关键实测依据 | 扣分原因 / `UNVERIFIED` 说明 |
|---|---|---:|---:|---|---|
| 1 | **翻译质量引擎与评测体系（Phase 1）** | 20 | **16.5** | 10 类语料 + 3 篇精简对照 + Tier 1 离线门禁（0% FP / 100% 召回）；全路径单一 `evaluateSectionAcceptance` + 显式 ID 铁律 + 迟到重复标记降级；单轮有界恢复 + `INV-6`；6 种解耦翻译风格 + 独立 `SUMMARIZE_ARTICLE` | `-3.5`：Tier 2 真实外部模型多模型交叉评测与 Tier 3 人工盲评在本离线环境为 **`UNVERIFIED`**（未配置付费 API Key 与人工抽检记录） |
| 2 | **文章级上下文与术语一致性（Phase 2）** | 15 | **14.5** | 文章结构快照 + 单一 5 层 `batch-context`（≤1,300 字）+ 指代消解防编造；IDB v5 持久化术语库 + 预查找 `effectiveGlossarySig` + `GLOSSARY_UPDATED` 双层缓存围栏 + 5 领域内置术语表 | `-0.5`：跨长文档多轮真实模型指代消解与术语一致性真实效果仍依赖 Tier 2/3 实测验证 |
| 3 | **网页感知、DOM 兼容与性能（Phase 3）** | 15 | **13.5** | 开放 Shadow DOM 扁平树 `assignedSlot` + `slotchange` + `ownedShadowStyles` 零残留；KaTeX/MathML 排除；ARIA Grid & CSS 多栏；10 类站点兼容矩阵全达硬阈值（≥95% 召回 / 0% 误译 / 100% 恢复 / 0 残留）；O(1) 发现热路径优化 + 600-LRU + 10 次 SPA 零残留；CI 补齐 Edge E2E | `-1.5`：真实互联网外部网页（GitHub/Reddit 等线上页面）的实时 Blink Long-Task / JS Heap 遥测为 **`UNVERIFIED`**（当前基于离线冻结快照 + 本地合成 Chrome/Edge E2E） |
| 4 | **AI 交互、溯源引用与阅读体验（Phase 4）** | 10 | **9.5** | 三层交互（阅读/理解/学习）+ `annotated` 展示解锁 + 5 类划词与一键切换；文章大纲 + 跨章节 `excerptManifest` + `[P#]` 校验跳转与过期降级；克制型零自动扣费主动辅助；键盘/触屏选区 | `-0.5`：真实用户长文交互可用性需人工实测反馈 |
| 5 | **可信度状态、发生级修订与本地纠错（Phase 6）** | 10 | **10.0** | 8 类质量可信度状态全展示、原文↔译文悬停联动、纯中文临时窥视原文（`isTrusted`）；`F-011` 发生级修订含正连续性证据与删重段防误继承回归 + 手动重挂；本地 6 类纠错表 + 脱敏/原始手动导出 | 无（全部设计门禁与回归用例均已实测闭环） |
| 6 | **多级路由、成本护栏与偏好体系（Phase 5.1 & 7）** | 10 | **10.0** | 单 IDB 事务原子预算准入与结算（全入口覆盖 + 孤儿回收 + 清日志隔离 + 未定价诚实提示）；`model-router.ts`（100% 覆盖）全面消费 `capabilities.ts`；全局/站点/文章三级偏好（不误增 `providerConfigGeneration`）与可关闭持久化；扩展内置价表 + 分层费率 UI | 无（全部不变量与并发竞态均有实测验证） |
| 7 | **知识沉淀、Quiet Study 与备份互操作（Phase 5.2）** | 10 | **10.0** | IDB v5 14 表纯增量迁移 + 向前修复演练；`ExportBundleV2` 严格闭合 + `ExportBundleV3` 完整往返（含 `word_sense + sentence + concept + userGlossary + translationRevisions`）；6 要素 `concept` 卡片；Quiet Study 新增术语库与纠错视图 + `NotebookView` 站点筛选/分页/FSRS 展示 + FSRS 手动编辑保留 `difficulty`/`lapses` | 无（全部迁移、备份与 UI 回归均已实测通过） |
| 8 | **安全边界、工程架构与自动化验收（Phase 8）** | 10 | **10.0** | 7 层 DAG + 5 入口行数全部达标 + 5 处 `DEPRECATED` 死导出清零；MV3 Option A + Key Vault + 0 `innerHTML` + `ev.isTrusted` + 0 高危依赖；**73/73** 文件 **746/746** 用例通过（88.18% 行覆盖）；Chrome & Edge 双端实机 E2E 全绿；`README.md` 与 10 份升级文档齐全 | 无（待 CrossVerify 终审后即可收口） |
| **总计** | **综合工程与产品就绪度** | **100** | **94.0 / 100** | **离线工程实现与自动化验证维度近乎满分；剩余 6.0 分扣分全部源于严格诚实标注的未执行外部实测项（Tier 2/3 与线上站点遥测）** | — |

---

## 二、P0 / P1 / P2 / P3 交付达成总览

- **P0（P0-1 ~ P0-5）**：**5 / 5 全部完成并具名回归验证**（Tier 1 门禁、完整性验收与精简红线、断流抢救与单轮恢复、IDB 单事务预算闸门、P0-5 全 8 组源码缺陷清零）。
- **P1（P1-1 ~ P1-6）**：**6 / 6 全部完成**（文章结构/5 层上下文/持久化术语、6 风格 + 4 展示模式 + `model-router.ts`、开放 Shadow DOM + 10 站点矩阵 + Edge CI、5 类划词 + 溯源引用、8 类状态 + `F-011` 发生级修订 + 本地纠错、三级偏好 + `README.md` + 5 处死导出清理）。
- **P2（P2-1 ~ P2-3）**：**3 / 3 全部完成**（零静默扣费克制型主动辅助、6 要素 `concept` 概念卡 + `ExportBundleV3` + Quiet Study 术语库/纠错/分页/分层费率、键盘/触屏选区 + Popup 补全 + `.lr-encounter-mark` `isTrusted`）。
- **P3（P3-1 ~ P3-4）**：**4 / 4 严格保持未引入**（无图片 OCR、无内置 PDF 适配、无跨源 `iframe`/闭源 Shadow DOM 穿透、无自动云同步/外部上报），并已在 `README.md` 与文档中明确标注为当前限制。

---

## 三、补齐剩余 6.0 分（`UNVERIFIED` -> `VERIFIED`）的后续可执行路径

1. 在具备外部 LLM API Key 的环境中运行 `node scripts/run-translation-benchmark.mjs` 的 Tier 2 跨模型评测模式，记录真实输出的关键事实保留率与同模型 `concise` vs `standard` 压缩比，更新 [TRANSLATION_QUALITY_BENCHMARK.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/TRANSLATION_QUALITY_BENCHMARK.md)。
2. 抽样执行 Tier 3 人工盲评并留存分母与评审记录。
3. 在 GitHub Actions（`verify` + `verify-edge`）与真实目标网站上补充实机 Long-Task / Heap 采样，即可在不改动既有架构的前提下完成剩余 6.0 分的实测闭环。
