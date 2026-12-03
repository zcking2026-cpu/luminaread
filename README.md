# LuminaRead — 英语精读与译学助手

一款基于 **Manifest V3** 构建的 Chrome / Edge 英语阅读与学习扩展，支持本地与云端 AI 大模型，集按需整页翻译、划词语境精讲、长难句结构拆解与冷静解谜式复习于一体。

## 核心特性

### 整页智能翻译
- **三态悬浮球一键切换**：页面侧边可拖拽悬浮球支持 `关闭 → 双语对照 → 仅中文 → 关闭` 循环切换，同时支持快捷键 `Alt+T` 开关与扩展弹窗同步控制。
- **双翻译风格（标准版 / 精简版）**：
  - **标准版**：完整忠实翻译，保留原文细节与结构。
  - **精简版**：把冗长与抽象英文“咬碎了讲大白话”，删去客套铺垫并保留全部数字、命令、参数与否定结论，严禁生硬电报体缩写。
- **重点信息高亮**：自动标记核心结论与关键警示（`<mark>` 安全渲染），支持 0 Token 本地即时开关显示。
- **上下文消化与全文术语一致**：
  - 视口懒加载分批翻译时自动附带同章节标题、前文段落及已译中文上下文，直接点明 `this method` / `it` 等模糊指代。
  - 自动维护页面级已定型术语表，确保全文跨批次译法统一，并在核心专业概念首次出现时附注英文原文（如 `温度（Temperature）`、`上下文窗口（Context Window）`）。
- **宽覆盖与非破坏式排版**：支持正文段落、列表、表格（含单词表头/单元格并自动过滤纯代码/数值）、`<details>/<summary>`、`<aside>`、`<form>` 标签及内嵌图片段落，保持列表圆点、折叠交互与原页面样式完整。

### 精读与复习工作台（Quiet Study）
- **快捷键对话气泡（`Alt+Q`）**：支持选中单词查看语境释义/辨析、选中长难句进行主干与语法拆解、快速互译以及多轮追问。
- **安静书房（`study.html`）**：生词本、长难句本、渐进式三层提示解谜练习与仿写反馈，全部数据仅保存在本地 IndexedDB。

### 模型兼容、缓存与成本透明
- **多协议支持**：兼容 OpenAI Chat Completions、Anthropic Messages、Google Gemini 以及本地兼容网关（默认预置本地 `http://127.0.0.1:3425/v1`，支持按需剥离 `Origin` 请求头与可选独立快速翻译模型）。
- **本地分页缓存与用量统计**：IndexedDB v3 按页面、模型配置与翻译风格隔离缓存，支持刷新后 0 Token 恢复缓存译文、一键重新翻译，以及按页面/全局统计 Token 与估算费用。

## 快速开始

### 环境要求
- Node.js 20+
- [pnpm](https://pnpm.io/)

### 安装与构建

```bash
pnpm install
pnpm run build
```

构建完成后会在根目录生成 `dist/` 目录。

### 在 Chrome / Edge 中加载

1. 打开 `chrome://extensions/`（或 `edge://extensions/`）。
2. 开启右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本项目的 `dist/` 目录。
4. 点击扩展图标进入 **设置**，配置你的本地或云端大模型 API 地址、模型名称与密钥（本地网关可留空密钥）。

## 开发与验证

```bash
# 运行全部单元测试（Vitest）
pnpm test

# TypeScript 严格类型检查
pnpm run typecheck

# 构建 Manifest V3 生产包到 dist/
pnpm run build
```

## 项目结构

```text
src/
├── background/   # Service Worker：消息路由、流式翻译、缓存提交、DNR 与用量统计
├── content/      # 内容脚本：视口懒加载翻译器、Closed Shadow DOM 悬浮球与对话气泡
├── llm/          # 多模型适配器、流式客户端与防注入提示词构造器
├── popup/        # 扩展弹窗控制面板
├── shared/       # 类型定义、消息协议、安全内联标记解析、文本与术语提取工具
├── storage/      # IndexedDB v3 仓库（词本、句本、分页翻译缓存、用量日志）与设置存储
└── study/        # Quiet Study 学习工作台、生词/句本、解谜练习与设置页
tests/            # 覆盖 content / background / llm / storage / popup / study 的自动化测试
scripts/          # Vite 多入口 MV3 构建脚本（scripts/build.mjs）
public/           # manifest.json 与扩展图标资源
```

## 隐私与安全设计

- **数据本地化**：生词、长难句、翻译缓存与 Token 统计均仅存储在浏览器本地 IndexedDB 与 `chrome.storage.local`，除你主动配置的模型 API 外不向任何第三方服务器发送数据。
- **防提示词注入隔离**：网页标题、上下文与正文均通过独立边界标签与转义机制隔离，防止网页中的恶意指令劫持翻译输出。
- **安全 DOM 渲染**：译文与高亮标记均采用纯 DOM 节点构建，不使用 `innerHTML`；扩展悬浮 UI 运行在 Closed Shadow DOM 中，避免与宿主网页样式冲突。
