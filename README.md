# LuminaRead — AI 原生网页翻译、语境理解与静默学习平台

一款基于 **Manifest V3** 构建的 Chrome / Edge **AI 原生网页翻译、语境理解、知识辅助与交互式精读平台**。面向本地与云端大模型设计，在最小权限与严格本地隐私边界下，将高质量整页译学、5 类智能划词理解、人工修订闭环与静默间隔复习融合为一体。

---

## 核心能力

### 1. 多风格整页翻译与独立显示模式
- **6 种已解锁译文风格**：
  - `standard`（标准）：忠实自然完整翻译，兼顾准确度与可读性。
  - `concise`（精简）：去冗余、讲大白话，同时受事实红线严格保护（触发事实/数字/否定/代码/命令缺失时自动回退至 `standard`）。
  - `faithful`（忠实）：逐句精准还原逻辑、限定条件与术语精度，零省略。
  - `plain`（通俗）：将专业或长难句拆解为通俗中文，完整保留全部事实细节。
  - `professional`（专业）：结合内置领域术语表与用户确认术语表，严格保证全文专业术语一致。
  - `learning`（学习）：在精准翻译基础上附带高频词义、搭配与关键句型解析，适配精读与注释模式。
- **4 种独立页面显示模式**：`off`（原文）、`bilingual`（双语对照）、`chinese`（纯中文）、`annotated`（注释阅读）。模式切换与译文风格解耦，已译段落本地 0 Token 即时切换。
- **独立文章摘要流（`SUMMARIZE_ARTICLE` / `quick_summary`）**：独立于整页分批翻译，基于文章结构大纲执行跨章节均衡采样（显式标注 `full` 全文覆盖或 `sampled_partial` 抽样覆盖）并支持可验证引用定位。
- **三级偏好作用域**：支持 `global`（全局）/ `site`（本站）/ `article`（本页）三级风格与显示模式偏好，在侧边悬浮球与扩展弹窗均可一键固定或恢复跟随全局。

### 2. 确定性翻译质量校验、成本护栏与多级模型路由
- **10 领域 Tier 1 质量基准**：通过 `scripts/run-translation-benchmark.mjs` 对结构对齐、事实完整性、否定/条件逻辑与术语一致性开展确定性评测。
- **8 种质量可信状态**：`completeness_passed`、`structure_passed`、`facts_passed`、`terminology_passed`、`semantic_unverified`、`potential_ambiguity`、`failed`、`user_revised`，诚实区分已校验与未验证语义状态。
- **显式 ID 对齐与单轮有界恢复**：采用显式段落 ID 对齐（`section_marker` / `keyed_json` / `numbered_list`）防止错位串行；失败或精简回退段落执行至多 1 轮（`MAX_RECOVERY_ROUNDS_PER_OP = 1`，20 秒预算上限）有界恢复，杜绝无限重试。
- **单 IDB 事务成本与 Token 预算护栏**：支持按日 / 按页配置美元费用上限与 Token 上限，以及未定价模型策略（`allow_with_token_limit` / `block_when_usd_cap_set`）；页面与弹窗同步呈现 `实测` / `估算` / `混合` 用量来源与中断估算提示。
- **多级模型路由与能力适配**：`src/background/model-router.ts` + `src/llm/capabilities.ts` 按任务类型（普通翻译、高精度/专业/恢复翻译、深度语境理解、文章摘要、术语查询）在主模型与可选快速翻译槽位间自动路由，支持 OpenAI-Compatible、Google Gemini 原生与 Anthropic Claude 原生协议，并自动适配推理/思考模型参数（如 `max_completion_tokens`）。

### 3. 5 层有界上下文与持久化多作用域术语库
- **5 层有界批次上下文（`batch-context`）**：按 `Page → Section → Paragraph → Terminology → User Preference` 顺序拼接上下文（上限 `MAX_BATCH_CONTEXT_CHARS = 1300`），避免指代漂移与风格割裂。
- **持久化多作用域术语库（`userGlossary`）**：支持 `article > site > global` 与 5 个内置专业领域（`cybersecurity`、`ai_ml`、`systems_engineering`、`academic`、`legal_policy`）优先级合并；缓存查询前计算 `effectiveGlossarySig`，用户确认术语变更后自动精确失效受影响译文缓存。

### 4. 无损 DOM 注入与现代网页兼容
- **非破坏式排版注入**：完整保留列表圆点、表格语义、内嵌图片/音视频、`<details>/<summary>` 折叠交互与卡片样式；支持 **ARIA Grid**（`gridcell` / `rowheader` / `columnheader`）与 **CSS 多栏布局**（`column-count` / `column-width`）。
- **Open Shadow DOM 扁平树支持**：基于 `assignedSlot` 组合父链遍历 open Shadow DOM，并监听 `slotchange` 生命周期动态同步。
- **公式与代码安全排除**：自动跳过 `pre`/`code`/`kbd`/`samp` 以及 **KaTeX / MathJax / MathML** 数学公式容器，避免破坏公式与代码片段。
- **600 条 LRU 内存缓存 + IDB 持久化分页缓存**：支持刷新后 0 Token 缓存恢复（`restoreCachedMode`）、继续翻译剩余段落与一键清本页缓存重译。

### 5. 5 类智能划词、文章大纲引用、人工修订与零消耗主动提示
- **5 类智能划词与多输入方式**：自动识别 `word`（词）/ `phrase`（短语）/ `sentence`（句）/ `paragraph`（段）/ `concept`（概念）并支持一键切换；支持鼠标 `mouseup`、键盘 `keyup`（`Shift` / 方向键 / `Home` / `End` / `PageUp` / `PageDown`）与触屏 `touchend` 唤起快捷条，自动剔除选区内的隐藏节点与表单控件噪声。
- **文章大纲与已校验 `[P#]` 引用跳转**：全文自由提问时附带文章章节大纲与有界 `excerptManifest`，模型返回的 `[P#]` 引用在点击前重新校验 DOM 原文与导航代数，验证通过后高亮定位，失效或伪造引用自动降级为纯文本。
- **出现级人工修订（`F-011`）**：支持按块出现位置（`occurrenceKey` + 锚点上下文哈希）保存人工修订译文；页面结构变动导致未自动重挂的历史修订可手动重挂或删除。
- **纯本地 6 分类错误反馈**：内置语义误译、事实/数字缺失、否定/条件反转、术语不一致、遗漏/截断、对齐/排版异常 6 类结构化反馈，**仅存本地数据库，绝不自动上报**，支持手动脱敏导出。
- **克制型可选零消耗本地主动提示（Opt-In）**：默认关闭；仅当用户主动开启 `proactiveAssistEnabled` 且未开启全局勿扰/当前站点静音时生效，**严格零静默 LLM 请求**，仅基于本地已确认术语库匹配当前页面正文（最多展示 6 条），可一键折叠、关闭本次提示或跳转术语库。

### 6. 安静书房（Quiet Study，`study.html`）
- **IndexedDB v5（14 个对象存储）**：`words`、`sentences`、`reviewLogs`、`translationCache`、`cacheMeta`、`pageTranslationStates`、`usageRollups`、`usageLogs`、`learningItems`、`learningSources`、`learningEvents`、`userGlossary`、`translationRevisions`、`translationErrorReports`。
- **FSRS-5 间隔复习调度**：统一驱动生词重遇（页面内 `.lr-encounter-mark` 柔和标记）、长难句三层渐进式解谜练习与仿写反馈。
- **6 要素概念卡（`concept`）**：支持在对话气泡（概念模式）直接一键存为或微调包含 `核心定义 / 通俗解释 / 实际作用 / 例子 / 常见误区 / 相关概念` 的结构化概念卡，在安静书房集中沉淀。
- **独立管理视图与双版本备份**：内置术语库管理（`#glossary`）、本地错误反馈管理（`#reports`），支持 **V3 完整备份**（含词、句、概念卡、术语库、人工修订）以及**严格封闭的 V2 兼容备份**（仅 `word_sense` / `sentence`）。

---

## 架构与安全设计

### 7 层单向 DAG 架构（`scripts/check-architecture.mjs`）

```text
src/
├── shared/      # 公共类型、消息协议、FSRS-5、安全内联标记、术语匹配、质量校验与 Schema 校验
├── storage/     # IndexedDB v5 仓库（14 stores）、设置存储与独立密钥库 luminaread-secrets-db
├── llm/         # OpenAI / Gemini / Anthropic 适配器、能力矩阵与防提示词注入构造器
├── background/  # MV3 Service Worker：路由分发、多级模型路由、5 层上下文、单轮恢复、预算护栏与 DNR
├── content/     # 内容脚本：无损 DOM 翻译器、Open Shadow DOM 适配、Closed Shadow DOM UI 与重遇扫描器
├── popup/       # 扩展弹窗快捷控制面板（翻译模式/风格/用量/清缓存重译/本站偏好/站点权限）
└── study/       # Quiet Study 工作台（解谜复习、学习本/概念卡、术语库、错误反馈、设置与备份）
```

- **单向依赖约束**：`content` / `popup` / `study` 前端层仅允许依赖自身与 `shared`，严禁直接引入 `storage`、`background`、`llm` 或 `idb`（构建后同样校验 `dist/` 前端产物不含 IndexedDB 标记）。
- **代码卫生门禁**：强制零 `any`、零 `@ts-ignore` / `@ts-expect-error`、零 `innerHTML` / `dangerouslySetInnerHTML`，并对核心入口文件实施行数上限守卫。

### 最小权限与凭据隔离
- **MV3 Option A 最小静态权限**：`manifest.json` 仅声明 **4 个静态权限**（`storage`、`activeTab`、`scripting`、`declarativeNetRequestWithHostAccess`）与按需申请的 `optional_host_permissions`（`http://*/*`、`https://*/*`），动态内容脚本严格限定 `allFrames: false`。
- **独立密钥库隔离**：模型 API Key 仅存储在 Service Worker 侧的独立 IndexedDB `luminaread-secrets-db` 并绑定端点 Origin，`chrome.storage.local` 设为 `TRUSTED_CONTEXTS` 且绝不保存明文密钥，内容脚本永远无法读取密钥或原始内网端点地址。
- **受信任交互边界**：页面悬浮球与 `.lr-encounter-mark` 生产环境强制校验 `ev.isTrusted === true`，所有扩展浮层运行在 **Closed Shadow DOM** 中，全部译文与高亮均通过纯 DOM 节点安全构建。

---

## 当前已知限制（P3 非目标）

为保持架构清晰、可控与零额外隐私风险，当前版本明确不涵盖以下 P3 非目标能力：

- **不支持图片 OCR 翻译**：不提取或识别位图/Canvas/扫描图中的文字。
- **不支持内置 PDF 阅读器适配**：浏览器内置 PDF 查看器等受限页面仅支持进入安静书房复习与配置。
- **不穿透跨源 `iframe` 或闭源（closed）Shadow DOM**：恪守同源与文档边界（`allFrames: false`），不注入第三方跨源子框架或闭源 Shadow 根。
- **不做自动云同步或自动外部数据上报**：除你主动配置并触发的大模型 API 请求外，不向任何第三方服务器同步词本、修订记录、术语表或错误反馈。

---

## 快速开始

### 环境要求
- Node.js 20+
- [pnpm](https://pnpm.io/)

### 安装与构建

```bash
pnpm install
pnpm run build
```

构建产物输出至根目录 `dist/`。

### 在 Chrome / Edge 中加载
1. 打开 `chrome://extensions/`（或 `edge://extensions/`）。
2. 开启 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本项目的 `dist/` 目录。
4. 点击扩展图标进入 **模型设置**，配置本地或云端大模型端点与模型名称（默认预置本地 `http://127.0.0.1:3425/v1`，本地网关 API Key 可留空）。
5. 常用快捷键：`Alt+T` 开关当前页双语翻译，`Alt+Q` 唤出 AI 精读对话气泡。

---

## 开发与验证命令

```bash
# TypeScript 严格类型检查
pnpm run typecheck

# 7 层单向 DAG 架构、代码卫生与入口行数守卫检查
pnpm run check:arch

# Manifest V3 最小权限与清单完整性校验
pnpm run check:manifest

# 运行完整测试套件与覆盖率报告
pnpm run test:coverage

# 运行 10 领域 Tier 1 确定性翻译质量基准测试
pnpm run benchmark:translation

# 构建 MV3 生产包到 dist/
pnpm run build

# 浏览器真实环境发布校验
pnpm run verify:browsers
```
