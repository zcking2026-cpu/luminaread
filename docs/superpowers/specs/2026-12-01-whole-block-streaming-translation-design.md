# 整块流式精译 + 持久缓存 + 布局无损保真 — 简明设计文档

> 文档日期：2026-12-01  
> 工作规模：小型核心升级 + 真实站点缺陷修复（零新增依赖）

---

## 1. 意图与根因

用户实测 TryHackMe 深色教程页时反馈两个核心问题：
1. **部分正文段落漏翻**：截图里漏翻的 3 段正文（`AI`、`MITRE`、`training data`）均包含 TryHackMe 的行内术语提示 `<button>`，被 [bilingual-translator.ts](file:///d:/Project/浏览器插件/页面翻译/src/content/bilingual-translator.ts#L74) 的 `INTERACTIVE_CHILDREN` 宽泛过滤整段跳过；
2. **碎批非流式翻译消耗偏高、等待感强且缺乏整节上下文**：原实现按 4 段一小批发送非流式 JSON 数组，导致重复消耗系统提示词、局部上下文割裂且需等整批返回才出字。

用户期望同时满足三大目标：**翻译质量高 + Token 消耗少 + 严格保证网页布局完整性**，并保持主模型默认走本地 Magpie `codex/gpt-6.2-sol`（设置页保留可选快模型开关）。

---

## 2. 核心设计方案

1. **省 Token（降低 50%–75% 消耗）**：
   - **整块合并发送**：单次合并 18 段 / ~3500 字以内的可见正文，使用极简 ~55 token 系统提示词与超轻编号标记 `<<<P1>>>`、`<<<P2>>>`；
   - **IndexedDB 持久化 LRU 译文缓存**（`DB_VERSION = 2`，新增 `translationCache` store，上限 2000 条）：按 `(model, sourceText)` 哈希缓存，命中段 0ms / 0 token 秒出，仅将未命中段送给大模型；
   - **主内容区优先裁剪噪音**：当页面存在单一 `<main>` / `[role="main"]` 且涵盖 >= 50% 可读正文时优先限定其范围，避免误翻侧边栏/页脚。
2. **高质量 + 流式实时渲染**：
   - 整节共享完整上下文与术语；
   - 通过现有 `chrome.runtime.connect` 端口流式返回 `BATCH_PROGRESS` 事件，边解析 `<<<P1>>>` 边逐段实时渲染到页面（首段 1 秒内出字，单段完成即在「纯中文」态平滑隐藏对应英文原文，绝不因某段换行或漏翻错位）。
3. **严格保证网页布局完整（兼修 TryHackMe 漏翻）**：
   - **放行正文行内术语 `<button>`**：对 `<p>`、`<li>`、`<blockquote>`、`<td>`、`<th>`、`<h1>`–`<h6>` 仅跳过真正的表单控件（`form, input, textarea, select, [contenteditable]`）或纯按钮栏（非按钮文本 `< 8` 字符），彻底修好 TryHackMe 术语段落漏翻；
   - **安全保留 `**加粗**` 层次**：提取正文中的 `<strong>`/`<b>` 短重点为 `**...**`，译文渲染时通过纯 DOM `TextNode` + `<strong>` 安全重建（绝不使用 `innerHTML`）；
   - **Flex / Grid 横排防挤歪 + 排版继承**：位于横排 `flex` / `grid` 父容器中的块改为元素内嵌译文不改变父容器列数；纯中文态捕获并继承原元素的 `fontSize`、`fontWeight`、`lineHeight`。
