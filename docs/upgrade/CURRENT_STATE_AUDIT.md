# LuminaRead — CURRENT_STATE_AUDIT.md（现状完整审计与 P0/P1/P2/P3 问题清单）

- **审计基线**：分支 `main` @ `b8d0b02`（`feat/phase-5-qa-cicd` @ `76ed87e` 的无变更树 `--no-ff` 合并提交；已验证 `git diff 76ed87e b8d0b02` 为空，文件树 100% 等价；所有结论基于源码、配置、测试与 CI 文件的直接核查，未将 `README.md` 或设计文档声称视为已完成实现）
- **自动化验证基线**（历史最近一次完整执行于 `2026-12-04`，评估提交 `76ed87e` [树等价于 `main` @ `b8d0b02`]，环境：`win32 / Node v24.20.0 / Google Chrome 158.0.8127.89 / Microsoft Edge 158.0.4370.45`；若后续合入代码须重跑刷新）：
  - `pnpm run typecheck`：PASS（0 错误；零 `any`、零 `@ts-ignore`/`@ts-expect-error`）
  - `pnpm run check:arch` / `--check-dist`：PASS（109 个源码文件，0 层违规，0 循环依赖，0 卫生违规，前端产物无 IDB/密钥库泄漏）
  - `pnpm run check:manifest -- --check-dist`：PASS（MV3 Option A 最小权限与产物完整性通过）
  - `pnpm run test:coverage`：PASS（55/55 文件，**562/562** 用例；V8 覆盖率：Lines/Stmts **89.01%** [30,823/34,628]，Functions **91.51%** [1,218/1,331]，Branches **78.45%** [8,882/11,321]，依据本地 `coverage/coverage-summary.json`）
  - `pnpm audit --prod --audit-level=high`：PASS（0 高危漏洞）
  - 实机 E2E（`scripts/verify-release-browsers.mjs`）：PASS（`Google Chrome 158.0.8127.89` + `Microsoft Edge 158.0.4370.45`，跨平台 `--remote-debugging-pipe`，覆盖 `/article`、独立归一化路径 `/article-autoattach?autoattach=1` 及 `/malicious` 三个本地合成路由，含 `viewport-scheduler.ts:703` 追踪节点诱饵卸载）
- **交叉审查状态（遵循第 2.4 节）**：已完成第一阶段（主开发 Agent 独立审计与方案）与第二阶段（CrossVerify 独立模型 `gpt-sol62` 审查 `aud_64b31049beb81b77`），所有裁决与修订详见 [CROSS_REVIEW_REPORT.md](file:///d:/Project/浏览器插件/页面翻译/docs/upgrade/CROSS_REVIEW_REPORT.md)。

---

## 一、文档与代码漂移审计（README & Specs vs Live Code）

本节核对所有“文档声称与真实实现不一致”或“仅停留在设计稿而未落地”的项目：

| 文档来源与行号 | 文档声称 | 源码真实状态 | 判定 |
|---|---|---|---|
| `README.md:24,70` | IndexedDB v3 存储与缓存仓库 | 线上已升级至 **IndexedDB v4**（`src/storage/db.ts:23`），新增 `learningItems` / `learningSources` / `learningEvents` 与 FSRS-5、V2 备份 | `DEPRECATED` |
| `README.md:45-46,79` | 数据仅在 IDB + `chrome.storage.local`，安装后直接生效 | 已升级 MV3 Option A 最小权限（`public/manifest.json:13-22` 零静态 `host_permissions`/`content_scripts`）；API Key 已隔离至独立 `luminaread-secrets-db`（`src/storage/secret-vault.ts:3-5`），`storage.local` 已限 `TRUSTED_CONTEXTS` | `PARTIAL` |
| `README.md:14` | “页面级已定型术语表，确保全文跨批次译法统一” | 实为**仅驻留单标签页内存的正则提取**（`src/shared/utils/glossary.ts:48` 仅捕获 `中文（English）`），硬上限 24 词（`types.ts:143`）、首次命中即锁死（无冲突解决/置信度/用户确认）、刷新即丢失、不参与缓存键版本；并发 2 批次互相看不到新术语 | `PARTIAL` |
| `README.md:10-11` | “精简版保留全部数字、命令、参数与否定结论” | **100% 依赖 Prompt 指令**（`src/llm/prompts.ts:309`），甚至未在 Prompt 中显式列出日期、URL 与条件从句；后台与解析层**零确定性事实核查**，漏数/反转否定后仍正常写入持久化缓存 | `PARTIAL` / `UNVERIFIED` |
| `README.md:20` | 安静书房含生词本、长难句本、解谜与仿写 | 实际还已实现 `WordReviewPanel`（生词复习）、按文章归档、V2 导入导出，但文档未更新 | `PARTIAL` |
| `README.md:48-59,72-73` | 仅列出 `pnpm test/typecheck/build` 与 `scripts/build.mjs` | 实际已具备 `check:arch`、`check:manifest`、`test:unit`、`test:integration`、`test:coverage`、`verify:browsers` 及 10 个测试目录 | `DEPRECATED` |
| `docs/superpowers/specs/2026-12-01-english-learning-translator-design.md:42,207,230` | 静态全站 `host_permissions`、前端直连 IDB、`storage.local` 存明文 `apiKey` | 已全部被 Phase 1–2 安全与架构重构推翻并由 `check:arch`/`check:manifest` 强制禁止 | `DEPRECATED` |
| `docs/superpowers/specs/2026-12-01-english-learning-translator-design.md:170-171` | 学习本支持“按来源站点筛选”、展示 `surroundingParagraph`/`grammarPoints`/`otherSenses` | `NotebookView.tsx:505-528` 仅有关键字与掌握度筛选，无来源站点筛选；卡片未渲染上下文段落、语法点列表与仿写正文 | `PARTIAL` / `MISSING` |
| `docs/superpowers/specs/2026-12-03-dock-cycle-coverage-highlights-concise-design.md:459-474` | 固定 3 篇精简模式评测基准（压缩率 <= 0.70x + 事实清单） | **纯设计稿**：仓库中无任何评测语料脚本、确定性检查器或 CI 任务 | `MISSING` |

---

## 二、现有 20 大子系统能力清单（Capability Inventory）

> 状态枚举：`IMPLEMENTED`（已实现且有自动化测试证据）｜`PARTIAL`（已有实现但存在明显能力缺口或缺陷）｜`UNVERIFIED`（代码存在但缺乏真实环境/质量验证）｜`MISSING`（尚未实现）｜`DEPRECATED`（已废弃或存在不应继续使用的死代码）

### 2.1 权限、后台、安全与基础设施（第 2.1 节第 1–3、18–20 项）

| 能力项 | 状态 | 对应代码位置 | 当前实现方式 | 依赖模块 | 存在的问题 | 是否需修改 | 破坏已有功能风险 |
|---|---|---|---|---|---|---|---|
| **1. README 与设计文档体系** | `DEPRECATED` | `README.md:1-81`, `docs/superpowers/specs/*` | 早期 v3/静态权限时代的描述与规范 | 无 | 与线上 IDB v4、Option A 最小权限、密钥库隔离、562 项测试与门禁严重漂移；夸大术语与精简事实保护实际深度 | 是（同步更新） | 低 |
| **2. Manifest V3 权限与按需站点授权** | `IMPLEMENTED` | `public/manifest.json:1-51`, `src/background/permissions.ts:119-470`, `src/background/services/permission-service.ts:1-152`, `scripts/check-manifest.mjs:1-378` | 仅 4 项最小权限 + `optional_host_permissions`；`siteAutoAttach` 与已授予源求交动态注册 `luminaread-site-content`（`allFrames: false`）；撤权时取消任务/撤 Token/卸载实例 | `trust.ts`, `dnr.ts`, `settings-store.ts`, `task-manager.ts` | 未声明显式 `content_security_policy`（依赖 MV3 默认值）；新用户对“按键才出现悬浮球”缺乏首次引导 | 局部增强（显式 CSP + 轻引导） | 中（必须守住 Option A 与 `check:manifest` 门禁） |
| **3. Background SW 路由、任务与生命周期** | `IMPLEMENTED` | `src/background/index.ts:1-115`, `router.ts:1-131`, `stream-handler.ts:1-122`, `port-session.ts:1-398`, `tasks/task-manager.ts:1-347`, `services/*.ts` | 瘦 Router/StreamHandler 分发至 7 个业务 Service；`TaskManager` 管并发槽（单标签 3 / 全局 6 / 诊断 1）与 92s 截止时间；SW 冷启自动恢复 DNR/档案元数据/监听 tab 生命周期 | `runtime-schemas.ts`, `trust.ts`, `storage/*`, `llm/client.ts` | `TaskManager` 仅管槽位与超时，无费用/预算钩子；旧非流式 `handleTranslateBatchRpc`（`translation-service.ts:156-376`）仍挂载但缺少 `legacyTexts`/`expectedProfileGeneration`/`cacheOnly` | 局部增强 | 中（核心消息链路） |
| **4. 安全边界（Trust / DNR / SSRF / Key Vault）** | `IMPLEMENTED` | `src/background/trust.ts:466-1033`, `dnr.ts:15-722`, `src/storage/secret-vault.ts:1-371`, `src/shared/validation/{runtime-schemas,url-security,limits}.ts`, `src/llm/http-safety.ts:1-93` | Fail-closed 发送方分类 + `chrome.storage.session` 活跃文档登记 + 能力令牌（`enc_`/`undo_`/`fup_`）；DNR 分区（1000..1007）+ `initiatorDomains` + 双向冲突排空；密钥两阶段提交 + Origin 绑定防外泄；SSRF/重定向/响应体字节上限防护 | `settings-store.ts`, `llm/client.ts` | ① `page-state-repo.ts:282` `reconcileActiveProfileMetaLocked` 无谓调用 `loadSettings()` 读取密钥库；② `port-session.ts:64-65` 非批流 `strictTabBinding=false` 允许同源路径归因伪造；③ `word-scanner.ts:503-523` 点击未验 `ev.isTrusted`；④ `secret-vault.ts:126` 5s 打开超时未限定在 `blocked()` | 是（定点安全加固） | 低–中 |
| **5. 单元/集成测试与真实浏览器 E2E** | `PARTIAL` | `tests/**/*`（55 文件 / 562 用例）, `scripts/verify-release-browsers.mjs:1-2479` | Vitest (jsdom + fake-indexeddb) 分 `test:unit`/`test:integration`/`test:coverage`；双浏览器管道 CDP E2E 验证未修改 `dist/` + 授权运行时 + `/malicious` XSS/诱饵 + 打包 `popup.html` 点击 | `vitest.config.ts`, `dist/*` | ① 无真实热门网站兼容性矩阵（GitHub/Wikipedia/MDN/Medium/Reddit/GitBook/TryHackMe 均 `UNVERIFIED`）；② 无翻译质量基准；③ 性能测试仅在 jsdom 跑 `<1500ms` 宽松计时，缺真实 Blink 长任务/CPU/堆内存/多标签压测；④ 真实浏览器未交互测试 Dock 拖拽、`DialogBubble`、`Study` 表单 | 是（核心 QA 升级） | 低 |
| **6. CI 流水线与发布门禁** | `PARTIAL` | `.github/workflows/ci.yml:1-77`, `scripts/check-architecture.mjs:1-620`, `scripts/build.mjs` | PR/push 跑 typecheck、arch、unit、coverage、integration、build、dist 隔离、audit、manifest、Linux Chromium E2E | `package.json`, `scripts/*` | ① CI 仅跑 Chromium，**Edge 从未在 CI 执行**；② `test:unit` + `test:coverage` + `test:integration` 把全部 562 项测试重复执行 2 遍；③ 无翻译质量门禁、无产物包体积预算、无 ESLint/格式化检查、无发布 zip 归档 | 是 | 低 |

### 2.2 AI 引擎、翻译质量、上下文与术语（第 2.1 节第 4–9 项）

| 能力项 | 状态 | 对应代码位置 | 当前实现方式 | 依赖模块 | 存在的问题 | 是否需修改 | 破坏已有功能风险 |
|---|---|---|---|---|---|---|---|
| **7. LLM 多模型适配层与能力声明** | `IMPLEMENTED`（能力声明 `PARTIAL`） | `src/llm/{types,capabilities,client,resilience,sse-reader}.ts`, `src/llm/adapters/{openai-compatible,anthropic,gemini}.ts` | 统一 `LlmProviderAdapter` 覆盖 OpenAI 兼容 / Anthropic / Gemini；付费安全重试（仅 `confirmed_unexecuted` 的 429/503/预发送断连，最多 2 次 / 8s）；SSE + JSON 双向兜底；终态确认追踪 | `http-safety.ts`, `url-security.ts`, `pricing.ts` | ① `openai-compatible.ts:810` 仅对 `400` 降级 `stream_options`，漏掉 FastAPI/vLLM/LiteLLM 常见 **HTTP 422**；② `openai-compatible.ts:560,909` `JSON.parse` 未 `try/catch`，损坏响应丢 `partialUsage`/`unknownOutcome`；③ `openai-compatible.ts:424-475` 对非思考模型也无条件剥离 `<think>`，会损坏讲 `<think>` 的技术文档；④ `capabilities.ts` 中 `supportsThinking`/`supportsStreaming`/`supportsListModels` 3 个字段为死字段未消费；⑤ `StreamOptions.idempotencyKey` 未使用；⑥ Anthropic/Gemini `listModels` 无分页；⑦ 仅思考内容中断时估算 `completionTokens=0`；⑧ 前轮遗留边缘项 `F-003`（引号前缀/回显） | 是（高优先稳定性修复 + 路由能力接线） | 中（需 100% 保留三家协议测试与付费安全不变量） |
| **8. 翻译 Prompt 系统与模式体系** | `PARTIAL` | `src/llm/prompts.ts:1-505`, `src/shared/types/settings.ts:42` | 7 个活跃 Builder + 1 个废弃 `buildBilingualBatchMessages`（`238-280`）；系统指令与 `<untrusted_*>` XML 严格分离并转义伪造标记；支持 `standard` / `concise` 双风格 | `stream-parser.ts`, `limits.ts` | ① 仅 `standard` / `concise`，**缺少 Faithful / Plain / Professional / Learning / Quick Understanding 分层体系**；② 精简模式“事实红线”**纯靠 Prompt**（且 `prompts.ts:309` 未显式列日期/URL/条件从句），零代码层校验与回退；③ 指代消解示例遗漏 `they/them/those`；④ `sanitizeUntrustedText` 未中和 `<think>` 标签；⑤ `buildQuickTranslateMessages` 未传 `[Terms]` 且忽略中译英 `concise`；⑥ `buildBilingualBatchMessages` 为死代码（`DEPRECATED`） | 是 | 中（须保持防注入与现有双风格兼容） |
| **9. 翻译质量评测基准（Benchmark）** | `MISSING` | *(无)* | 仓库内完全不存在固定翻译语料库、确定性事实核查器或跨模型评测脚本 | — | 无法量化评估语义准确性、事实保留率、否定/条件保留率、术语一致性与精简保真度，Prompt 与模型改动处于盲改状态 | 是（**P0 必建**） | 低（新增独立评测模块） |
| **10. 流式响应解析与结构化输出校验** | `IMPLEMENTED`（局部 `PARTIAL` / 含 `DEPRECATED`） | `src/llm/sse-reader.ts:1-277`, `src/shared/utils/{stream-parser,inline-markup}.ts`, `src/shared/validation/llm-output-schemas.ts:1-726` | O(N) 有限状态机增量解析 `<<<Pn>>>`；首见锁定防重复/越界注入；`truncated: true` 丢弃未闭合尾段；线性 `[[hl]]`/`**bold**` 词法器（零 `innerHTML`）；严格 Schema 校验 | `prompts.ts`, `dom-renderer.ts` | ① `stream-parser.ts:251-260` 无标记多段时退化为按空行/非空行 `.slice(0, expectedCount)` 切分，极易错位并写入正式缓存；② `<<<p1>>>` 小写不识别；③ 混合裸 `\r` 换行前标记（前轮遗留 `F-005`）；④ `inline-markup.ts:230-235` 流式未闭合 `[[hl]]` 忽略 120 字上限导致闪烁，双反引号代码块破坏不透明性；⑤ `parseWordAnalysis`/`parseSentenceAnalysis`/`parseSentencePuzzle` 未先限制 `MAX_META_JSON_CHARS`，且词句解析未过 `sanitizeBoundedProse`/`stripExecutablePatterns`；⑥ `FOLLOW_UP`/`IMITATION_FEEDBACK`/`QUICK_TRANSLATE` 未检查 `finishReason` 截断；⑦ 3 个死导出（`parseSectionedTranslationStream`/`stripStreamingOuterWrappers`/`validateBatchTranslationsArray`） | 是 | 中（须守住 O(N) 复杂度与防截断缓存不变量） |
| **11. 分块翻译、完整性保障与重试** | `PARTIAL` | `src/background/services/translation-service.ts:156-879`, `src/background/batch-cache.ts:1-362`, `src/content/translator/batch-executor.ts:1-1337` | 视口分批（18 段 / 3500 字 / 并发 2）+ 长块确定性拆分（>3500 字）；原子 epoch/generation 缓存围栏；截断时仅提交已闭合段落 | `dom-eligibility.ts`, `page-state-repo.ts`, `stream-parser.ts`, `llm/client.ts` | ① **中途断流丢弃已付费译文**：`translation-service.ts:856` 仅在整条流 resolve 后才调 `commitBatchCache`，中途超时/断网时已闭合且已扣费的 `P1..Pk` 未落盘 IDB；② **无缺失段落单独重试**：文案写着“该段译文暂缺，可重试”（`types.ts:145`），但无自动补译、无单段重试按钮、无重试预算；③ 拆分长块只要 1 个分片为空就整块判错，而兄弟分片却已写入 IDB（`batch-executor.ts:905-915`）；④ 无代码/命令/数字/否定篡改检测；⑤ 无模型路由降级/升级（`fast` 失败不回退 `primary`） | 是（**P0 核心整改**） | 高（直接触及核心翻译链路与并发状态机） |
| **12. 页面上下文传递与文章级理解** | `PARTIAL` | `src/content/translator/dom-eligibility.ts:756-867`, `src/background/batch-context.ts:46-176` | 构造 ≤900/950 字局部窗口：`[Heading]`（≤2 级）+ `[Prev]`（≤2 段，遇 H1/H2 截止）+ `[Prev ZH]`（≤1 段）+ 批内命中缓存锚点 `[Before Pk]` | `batch-executor.ts`, `translation-service.ts`, `glossary.ts` | ① 无文档级结构模型（无文章大纲/主题/领域/章节关系/稳定段落身份 ID）；② 并发 2 批导致 Batch 2 拿不到 Batch 1 的 `[Prev ZH]` 和新术语；③ 未排除折叠 `<details:not([open])>` 与 CSS 隐藏块，可能将隐藏文本带入 `contextBefore`；④ 自由对话模式下仅传 `document.title`（无文章正文上下文） | 是（Phase 2 重点升级） | 中（需复用现有 `batch-context`，禁止另起炉灶） |
| **13. 术语一致性与用户术语库** | `PARTIAL`（用户术语库 `MISSING`） | `src/shared/utils/glossary.ts:1-137`, `src/content/translator/memory-cache.ts:23-86` | 渲染完成后正则提取 `中文（English）` 存入标签页 RAM `Map`（上限 24 条），选 ≤8 条注入 `[Terms]` | `dom-renderer.ts`, `batch-context.ts` | ① 无持久化（刷新/导航/切风格即清空，无法跨页/跨会话复用）；② 首次写入即锁死（无冲突检测、置信度或人工确认）；③ 超过 24 条后硬截断丢弃后文新术语；④ `glossary.ts:105` 未做词边界匹配，`"port"` 误匹配 `"important"`；⑤ 无用户自定义术语库（CRUD/导入导出/领域分类）；⑥ 未与缓存版本耦合，修改术语无法触发局部失效 | 是（Phase 2 + Phase 5 重点） | 中（新增术语版本需谨慎设计缓存键兼容） |

### 2.3 存储、DOM、交互、学习与成本（第 2.1 节第 10–17 项）

| 能力项 | 状态 | 对应代码位置 | 当前实现方式 | 依赖模块 | 存在的问题 | 是否需修改 | 破坏已有功能风险 |
|---|---|---|---|---|---|---|---|
| **14. IndexedDB 缓存、页面状态与学习存储** | `IMPLEMENTED`（缓存增强 & 纠错库 `MISSING`） | `src/storage/{db,learning-repo,notebook-import-repo,page-state-repo,translation-cache-repo,usage-repo}.ts`, `src/shared/srs/fsrs.ts` | IDB v4 11 张表（含只读旧表快照 + v1/v2/v3→v4 原生无损迁移）；64 位 FNV+DJB2 缓存键按 `providerFingerprint + style + source` 隔离（上限 2000 条 LRU）；FSRS-5 调度与 V2 原子导入导出 | `idb`, `url.ts`, `runtime-schemas.ts`, `settings-store.ts` | ① 缓存无 TTL、无术语/Prompt 版本键、无语义质量门禁、无用户局部修订译文持久化、无按术语局部失效；② `translation-cache-repo.ts:101-194` 仍导出已废弃无 fingerprint 隔离的 `getCachedTranslations`/`putCachedTranslations`（`DEPRECATED`）；③ `learning-repo.ts` 缺 `by-wordId`/`by-dedupeKey` 索引导致多处 O(N) 扫描，手动改掌握度会重置 FSRS `difficulty/lapses`，V2 导出双份投影易逼近 10 MB 导入上限；④ 无用户术语表、专业概念知识表、翻译错误反馈表；⑤ 缓存表只认单一 `fast ?? primary` 有效配置，阻碍多级模型路由 | 是 | 高（严格禁止破坏既有用户 IDB 数据，须提供安全 v4→v5 增量迁移） |
| **15. DOM 识别与无损渲染** | `IMPLEMENTED`（特殊网页形态 `PARTIAL`/`MISSING`） | `src/content/translator/{dom-eligibility,dom-renderer}.ts`, `src/content/bilingual-translator.ts` | 18 类语义标签 + `<main>` 主体收敛 + 表单/代码/编辑区保护；无损兄弟/嵌套 `.lr-bilingual-block` 注入与纯 CSS 原文隐藏，原文节点零破坏；零 `innerHTML` | `text.ts`, `inline-markup.ts`, `glossary.ts` | ① **不穿透宿主 Shadow DOM**（Reddit 等 Web Components 页面漏翻，`MISSING`）；② **不支持 `iframe` / OCR / PDF**（`MISSING`）；③ **KaTeX / MathML** 数学公式未排除，可能误翻公式文本；④ 折叠 `<details:not([open])>` 与 `display:none`/`visibility:hidden` 面板未排除；⑤ ARIA 表格（`role="gridcell"`）与 CSS 多栏（`column-count`）未专门适配；⑥ 缺少单段重试、质量状态徽章、原文↔译文定位、纯中文窥视原文与局部人工修订 | 是（Phase 3 & Phase 6） | 高（不得破坏无损注入、原文 100% 恢复与现有 43 项 `bilingual-translator` 回归） |
| **16. IntersectionObserver 视口调度** | `IMPLEMENTED` | `src/content/translator/viewport-scheduler.ts:173-384` | `rootMargin: 240px` 懒加载、60ms 批量合流、滚出视口重退队列、并发 2 批 | `dom-eligibility.ts`, `memory-cache.ts`, `batch-executor.ts` | ① `root: null` 仅盯主视口，未适配独立滚动的虚拟列表容器；② 发现/排版期多次调用 `getComputedStyle`，真实大型页面存在潜在强制回流风险（`UNVERIFIED`）；③ `TranslationMemoryCache.cache`（`memory-cache.ts:24`）无容量上限/LRU，长会话无限滚页持续占内存 | 局部增强 | 中 |
| **17. MutationObserver 动态追踪与卸载** | `IMPLEMENTED`（有 3 处实锤缺陷） | `src/content/translator/viewport-scheduler.ts:291-738`, `src/content/word-scanner.ts:569-775`, `src/content/hooks/usePageNavigation.ts:53-74`, `src/content/index.ts:156-238` | 监听子树增删/文本变更/5 类控制属性；防宿主 `#luminaread-root` 诱饵逃逸；安全移除自持节点引用 | `dom-eligibility.ts`, `batch-executor.ts` | ① `bilingual-translator.ts:72-83` 漏传 `onTeardownIneligible`/`onRescheduleChanged`，残留 450ms 定时器；② `word-scanner.ts` 不清理因祖先移除而断开的 `.lr-encounter-mark`，且其 MO 无节流、不监听 `attributes`；③ 同页叠加 3 个 `document.body` 子树 MO + 1 个 500ms 轮询，每次外部变更均全页重扫 `collectReadableBlocks(document.body)`；④ MO `attributeFilter` 遗漏 `open`/`aria-expanded` | 是 | 中 |
| **18. 悬浮 Dock 与 Popup 交互入口** | `IMPLEMENTED`（分层扩展 `PARTIAL`） | `src/content/components/FloatingDock.tsx:1-548`, `src/popup/PopupApp.tsx:1-878` | Closed Shadow DOM 右侧可拖悬浮球（`原文/双语/纯中文`、`标准/精简`、重点标记、继续翻译、清缓存重译、本页用量）；Popup 同步控制与站点授权 | `usePageTranslationController.ts`, `usePublicSettingsSync.ts`, `browser.ts` | ① 缺少「注释阅读」展示模式与更多专业翻译模式入口；② Popup 缺少「清本页缓存并重译」按钮、缺少 `dueWordCount`、模型 tooltip 硬编码 `primaryProvider.baseUrl`、未展示 `usageSource`/`unknownOutcomeCount`、`handleToggleDomainMute`/`handleToggleGlobalDnd` 缺少 `try/catch` | 局部增强 | 低–中 |
| **19. 划词交互、对话气泡与主动辅助** | `PARTIAL` | `src/content/selection.ts:1-143`, `SelectionTrigger.tsx`, `DialogBubble.tsx:1-756`, `WordEncounterBubble.tsx`, `ContentApp.tsx:147-372` | 划词后自动分 `word`/`sentence`（≤3 词无标点按词），气泡支持 4 模式流式输出与多轮追问；旧词重遇零 LLM 4 选 1 回忆卡片 | `text.ts`, `study-service.ts`, `prompts.ts`, `useWordEncounter.ts` | ① 智能划词仅区分 `word`/`sentence`，**缺短语、整段、专业概念分类**；② **自由提问模式缺陷**：提示“可结合本页内容提问”（`DialogBubble.tsx:645`），但实际传空正文（仅传 `document.title`）；③ 上下文对话缺少文章结构关联、原文引用与段落定位；④ 后台已解析并计费的 `followUpMeta`（`keyTakeaway`/`relatedTerms`）在 `DialogBubble.tsx:528-536` 被完全丢弃，切模式未清理旧追问；⑤ 划词仅监听 `mouseup`（不支持键盘/触屏选择），`selection.ts` 未剔除选区内的隐藏/表单节点；⑥ 主动辅助仅有已学旧词重遇，无重要术语/长难句/风险提示 | 是（Phase 4 重点） | 中 |
| **20. Quiet Study、设置同步与成本控制** | `IMPLEMENTED`（预算 & 术语/反馈 UI `MISSING`） | `src/study/components/{StudyApp,StudyNav,NotebookView,PuzzleStudio,WordReviewPanel,SettingsView}.tsx`, `src/study/components/settings/*`, `src/storage/{settings-store,usage-repo}.ts`, `src/shared/utils/pricing.ts` | 安静书房三标签（长难句解谜+仿写+生词复习 / 学习档案 / 设置与用量）；`settingsSyncVersion` 单调同步；17 模型分级计价 + 持久化页面/全局用量汇总 | `learning-repo.ts`, `fsrs.ts`, `pricing.ts` | ① **零费用预算/消费上限**（无每日/单页/累计 USD 或 Token 熔断）；② **快模型设置缺陷**：`ProviderConfigSection.tsx:294-346` 无法选择协议（写死 `openai-compatible`），无连接测试/模型拉取；③ `PricingSettingsSection` 编辑保存基础单价时覆盖/无法配置精细费率（缓存读/写、推理 Token），且内置价格表缺 `gpt-5`/`o1`/`o3`/`o4`/`claude-3.7`/`opus-4` 及 `claude-3.5-*` 点号名；④ `WordReviewPanel.tsx:179` 切标签丢弃失败复习重试队列；⑤ 偏好缺少站点级/文章级模式与风格（Tab A 切风格触发全局 `profileGeneration` 递增打断 Tab B 翻译）；⑥ `usageBreakdown` 算完即丢未落盘、`TEST_CONNECTION` 漏传 `usageBreakdown`、账本无失败/重试/按任务类型汇总、`UsageAndCacheSection` 隐藏 `unknownOutcomeCount`、`pricing.ts` 本地免计费判定与 `url-security.ts` 漏掉 `*.localhost`/`*.local`/IPv6 ULA；⑦ 无用户术语库 UI、无纠错反馈日志 UI、`NotebookView` 无分页/无站点筛选/不展示 FSRS 计划 | 是 | 中 |

---

## 三、P0 / P1 / P2 / P3 问题与升级优先级清单

严格按第 2.3 节分级，避免将全部建议一股脑列为 P0：

### P0 — 必须实现（影响核心正确性、事实保真、成本安全与基础可验证性）

| ID | 问题 / 能力项 | 对应阶段 | 代码锚点与问题摘要 | 完成标准 |
|---|---|---|---|---|
| **P0-1** | **建立独立翻译质量评测基准（10 类语料 + 确定性事实核查器）** | Phase 1 (3.1) | 当前仓库零语料、零评测器。需构建 10 类固定英文语料（普通文章/技术文档/网络安全/AI-ML/学术/新闻/法律政策/高密度术语/复杂条件与否定/长段与复杂列表），附参考译文与结构化事实清单，实现纯确定性规则检查器（数字/日期/IP/URL/端口/命令/参数/版本/缩写/否定/条件/列表数）与多模型交叉评测脚本，严格区分自动结果与人工验证 | 固定语料库 + 确定性校验器入库并纳入测试；输出可复现基线报告（无实时 API 时明确标 `UNVERIFIED` 而非伪造） |
| **P0-2** | **翻译完整性验证、精简模式事实保护与防缓存污染** | Phase 1 (3.2, 3.4) | `translation-service.ts:808-865` 与 `stream-parser.ts:251-260` 允许未校验译文、启发式行切分错位、代码/命令/数字/否定丢失的精简译文直接入库；`prompts.ts:309` 漏列日期/URL/条件 | 上线批后完整性与事实保护校验器（段落对齐、代码/反引号/数字/IP/URL/端口/命令/否定/列表数）；高风险精简失败时安全回退完整译文；收紧无标记多段行切分防止错位入缓存 |
| **P0-3** | **中途断流已闭合译文抢救 + 缺失段落有界单独重试** | Phase 1 (3.2) | `translation-service.ts:856` 断流时丢弃已闭合付费段落 `P1..Pk`；`types.ts:145` 文案承诺“可重试”但无自动/手动单段重试；拆分长块单分片缺失导致整块失败且与已缓存兄弟分片割裂 | 流异常时安全提交已确认闭合段落；支持单段缺失有界补译（严控次数/时间/费用上限）与 `.lr-bilingual-block` 点击重试；失败保留原文并显式标错 |
| **P0-4** | **用户费用上限、预算熔断与失败/任务/精细用量持久化** | Phase 7 (9.2) | 全仓零消费上限与预算拦截，上线重试和文章上下文前存在失控扣费风险；`usageBreakdown` 未落盘、无失败/重试/按任务类型汇总、`UsageAndCacheSection` 隐瞒 `unknownOutcomeCount` | 新增每日/单页软预警与硬熔断配置（`PublicSettings` + 后台发请求前准入闸门）；账本记录 `usageBreakdown`、失败/重试成本与按任务汇总；修复 `TEST_CONNECTION` 与 `*.local`/IPv6 ULA 计价偏差 |
| **P0-5** | **修复本次审计发现的高影响源码缺陷与安全细节** | 横切 P0 | ① `openai-compatible.ts:810` 补 HTTP 422 `stream_options` 降级、`560/909` 加 `JSON.parse` 保护、`424-475` 仅对思考模型启用 `<think>` 剥离；② `bilingual-translator.ts:72-83` 接线 `onTeardownIneligible`/`onRescheduleChanged`；③ `dom-eligibility.ts`/`viewport-scheduler.ts` 排除并监听 `<details:not([open])>` 与 CSS 隐藏面板防上下文泄漏；④ `word-scanner.ts` 清理断开祖先的游离 mark；⑤ `DialogBubble.tsx:645` 修复无选区提问零页面上下文 & 消费 `followUpMeta`；⑥ `WordReviewPanel.tsx:179` 失败重试队列提升至 `StudyApp`；⑦ `ProviderConfigSection.tsx:294-346` 补快模型协议选择与连接测试；⑧ `page-state-repo.ts:282` 改用 `loadPublicSettings()` 免读密钥库、`port-session.ts:64-65` 收紧非批流同源绑定、统一 `FOLLOW_UP`/`IMITATION`/`QUICK_TRANSLATE` 截断检测与 `MAX_META_JSON_CHARS` | 全部缺陷定点闭环并补齐对应回归测试 |

### P1 — 强烈建议实现（直接决定专业 AI 翻译与阅读理解平台体验）

| ID | 问题 / 能力项 | 对应阶段 | 缺口与目标 |
|---|---|---|---|
| **P1-1** | **文章级结构模型、分层上下文与持久化术语体系** | Phase 2 (4.1–4.4) | 复用并演进现有 `dom-eligibility` + `batch-context` + `glossary`：建立页面/章节/段落/术语/用户 5 层有界上下文、稳定段落身份 ID、补全 `they/them/those` 指代消解、修复 24 词硬截断与未锚定子串误匹配、建立持久化术语表（置信度/领域/冲突检测/用户确认最高优先级）并与缓存版本联动 |
| **P1-2** | **翻译模式扩展（与展示模式完全解耦）与多级模型路由** | Phase 1 (3.3), Phase 7 (9.1) | 独立「展示模式」（原文/双语/纯中文/**注释阅读**）与「翻译模式」（`standard`/`concise` + 按需评估接入 Faithful/Plain/Professional/Learning/Quick Understanding，摘要绝不冒充完整译文）；重构单一 `fast ?? primary` 缓存假设，真正消费 `capabilities.ts` 能力字段，实现按任务（普通/专业/复杂句/摘要/术语）路由与受控降级 |
| **P1-3** | **真实网页兼容性矩阵、开放 Shadow DOM 与真实浏览器性能/Edge CI** | Phase 3 (5.1–5.3), Phase 8 (10.2) | 建立 GitHub/Wikipedia/MDN/Medium/Reddit/GitBook/TryHackMe 真实结构快照兼容矩阵；支持开放 Shadow DOM 穿透、KaTeX/MathML 排除、ARIA Grid 表格、CSS 多栏、`TranslationMemoryCache` LRU 上限、合并重复 `document.body` MO；补齐真实浏览器长任务/CPU/内存/多标签基准，在 CI 中接入 **Edge E2E** 并消除测试重复执行 |
| **P1-4** | **AI 交互升级：5 类智能划词 + 有引用定位的文章上下文对话** | Phase 4 (6.1–6.3) | 划词升级为 `单词 / 短语 / 长难句 / 整段 / 专业概念`（支持用户一键切换类型）；`DialogBubble` 对话支持关联文章章节与当前页内容，输出原文引用与段落定位跳转，禁止无依据脑补；整理阅读层/理解层/学习层入口避免弹窗堆叠 |
| **P1-5** | **可信度状态体系、原文↔译文联动、局部人工修订与结构化纠错** | Phase 6 (8.1–8.3) | 区分 8 类翻译质量状态（完整性/结构/数字参数/术语/未语义验证/潜在歧义/失败/用户修订）；支持原文与译文双向定位、纯中文窥视原文、单段人工改译文/改术语（作用域清晰，不破坏整篇缓存）；新增本地结构化错误反馈库（未经明确同意绝不外传） |
| **P1-6** | **全局 / 站点 / 文章三级偏好与文档/死代码治理** | Phase 5 (7.3), 工程卫生 | 支持站点级与文章级翻译模式/风格覆写（解耦 Tab A 切风格打断 Tab B 翻译的 `profileGeneration` 串扰）；同步更新 `README.md` 与架构文档；清理 5 处已废弃死导出（`buildBilingualBatchMessages`、`getCachedTranslations`/`putCachedTranslations`、`parseSectionedTranslationStream`、`stripStreamingOuterWrappers`、`validateBatchTranslationsArray`） |

### P2 — 增强功能（核心系统稳定与 P0/P1 验收后实施）

| ID | 问题 / 能力项 | 对应阶段 | 说明 |
|---|---|---|---|
| **P2-1** | **克制型主动辅助** | Phase 4 (6.4) | 基于已译/本地信号低打扰标注核心术语、高难句、风险警示与易误解表达；默认克制、支持开关与频率调节，不触发不可控自动付费请求 |
| **P2-2** | **专业概念知识卡（6 要素）与 Quiet Study / 账本深化** | Phase 5 (7.1–7.2), Phase 7 | 扩展 `LearningItem` 支持专业概念（定义/通俗解释/实际作用/示例/误区/关联概念）；用户术语库导入导出/搜索/领域管理 UI；`NotebookView` 虚拟化分页、站点筛选、FSRS 调度可视化、补建 `by-wordId`/`by-dedupeKey` 索引、优化 V2 备份去重避开 10 MB 上限；`PricingSettingsSection` 暴露缓存/推理费率并补全 `gpt-5`/`o3`/`o4`/`claude-3.7`/`opus-4` 内置价表；收尾前轮 3 项低优先级边缘项（`F-003` 引号前缀、`F-005` 裸 `\r`、`F-006` Chrome 品牌区分） |
| **P2-3** | **无障碍与细部体验打磨** | Phase 4 / 6 | 键盘 `Shift+Arrow` 与触屏选区触发 `SelectionTrigger`；Popup 补「清本页缓存并重译」与 `dueWordCount`；统一 `SettingsView` 保存交互语义；`.lr-encounter-mark` 增加 `ev.isTrusted` 校验；补齐 `selection.ts` 选区排除隐藏/表单子节点 |

### P3 — 远期探索（明确延后，禁止提前引入）

| ID | 能力项 | 原因与边界说明 |
|---|---|---|
| **P3-1** | **图片文字 OCR 翻译** | 依赖视觉模型或本地 WASM OCR 引擎，涉及高延迟、高费用与画布截屏隐私边界；当前应明确标注图片保持原样不支持 OCR |
| **P3-2** | **内置 PDF / PDF.js 阅读模式翻译** | 受浏览器原生 PDF Viewer 进程隔离及 `file://` 权限模型限制，需独立阅读器方案，明确标注为当前限制 |
| **P3-3** | **跨源 `iframe` 与闭源 Shadow DOM 穿透** | 需要放宽 `allFrames: true` 或侵入沙箱，显著扩大攻击面并与现行最小权限安全边界冲突，严禁为了覆盖率削弱安全隔离 |
| **P3-4** | **端到端加密云同步 / 外部评测上报** | 当前坚持纯本地存储与数据不出设备原则，远期仅在零知识加密与显式 opt-in 前提下评估 |

---

## 四、现有架构承载力初步评估（供下一步设计参考）

1. **可直接复用、严禁推倒重来的成熟底座**：
   - 7 层单向 DAG 架构与 AST 架构门禁（`scripts/check-architecture.mjs`）
   - MV3 Option A 最小权限 + DNR 分区 + 发送方信任 + 密钥库两阶段隔离
   - 统一 `LlmProviderAdapter` + 付费安全重试边界 + O(N) `SectionedTranslationStreamParser` + 安全 DOM 渲染
   - IndexedDB v4（`learningItems`/`learningSources`/`learningEvents` + FSRS-5）与 `batch-context`/`dom-eligibility` 骨架
2. **必须在升级前解决的 4 个结构性瓶颈**：
   - **单一有效 Provider 缓存耦合**：`cacheMeta`/`pageTranslationStates`/`settings-store` 硬编码 `fastTranslationProvider ?? primaryProvider`，引入按任务/按模式多级模型路由前须泛化为按 `(translationMode, providerFingerprint, glossaryVersion)` 隔离。
   - **RAM-only 局部术语与局部上下文**：`pageGlossary` 仅存标签页内存且上限 24 条；须增量下沉到轻量持久化层并与 `batch-context` 打通，同时避免无限累积上下文。
   - **无质量验证与局部修订通道**：`translation-service` 缺乏批后确定性校验钩子，`pageOverrides` 仅服务于整页 `bypassCache` 而未开放给单段人工修订与质量状态元数据。
   - **无预飞费用预算闸门**：`TaskManager` 仅限并发与时长，须在 `port-session`/服务层前置预算检查器后再开放单段自动补译与文章级交互能力。

---

*审计文档完成。按实施流程，在进入第二步/第四步（`PRODUCT_GAP_ANALYSIS.md`、`UPGRADE_ROADMAP.md`、`ARCHITECTURE_DESIGN.md` 及 CrossVerify 独立交叉审查 `CROSS_REVIEW_REPORT.md`）前，暂未对任何生产代码进行修改。*
