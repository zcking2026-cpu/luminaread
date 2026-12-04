# LuminaRead — SECURITY_REVIEW.md（10.0 安全架构与威胁模型复审报告）

- **复审日期**：`2026-12-04`
- **评估范围**：分支 `feat/v10-phase-1-translation-engine`（Phase 1–8 全部新增、修改与 CrossVerify 加固模块，135 个源码文件 + `dist/` 生产构建产物）

---

## 一、核心安全不变量验证矩阵

| 安全不变量 | 实现机制与代码锚点 | 实测验证证据 | 状态 |
|---|---|---|---|
| **MV3 Option A 最小权限** | `public/manifest.json` 仅声明 4 项静态权限（`storage`, `activeTab`, `scripting`, `declarativeNetRequestWithHostAccess`）+ `optional_host_permissions`，零静态 `host_permissions` / `content_scripts`，`allFrames: false`，无 `sandbox` | `pnpm run check:manifest -- --check-dist` **PASS**；Chrome & Edge E2E `productionDist.initialOriginsCount = 0`、`testBeforeGrantCode = "PERMISSION_DENIED"`、`llmRequestsBeforeGrant = 0` | **PASS** |
| **前端零 IDB / 密钥库隔离（7 层 DAG）** | `content` / `popup` / `study` 仅允许依赖自身与 `shared`；所有 IDB / 密钥访问仅在 Background Service Worker 执行 | `pnpm run check:arch -- --check-dist` **PASS**（135 文件 0 违规，`dist/` 前端产物零 IDB/密钥库符号）；Chrome & Edge E2E `contentIsolation.storageLocalBlocked = true`、`getAdminSettingsCode = "FORBIDDEN"`、`listWordsCode = "FORBIDDEN"`、`exportNotebookBundleCode = "FORBIDDEN"` | **PASS** |
| **API Key 独立隔离与最小读面** | API Key 仅存 `luminaread-secrets-db`；`page-state-repo.ts` 通过 `loadPublicSettings()` 免读密钥库；`storage.local` 设为 `TRUSTED_CONTEXTS` | Chrome & Edge 实机 E2E（`scripts/verify-release-browsers.mjs`）直接验证 `productionDist.storageAccessRestricted = true`、`productionDist.apiKeyHint = "••••9876"`、`productionDist.plaintextInStorageLocal = false`、`grantedRuntime.vaultAuthHeaderSent = true`、`contentIsolation.storageLocalBlocked = true`；全量 73 文件 Vitest 套件（含基线 `tests/security/secret-isolation.test.ts` 与 `tests/security/secret-vault.test.ts`）787/787 全绿 | **PASS** |
| **零 `innerHTML` / 防 XSS DOM 注入** | 全仓零 `innerHTML` / `dangerouslySetInnerHTML`；`dom-renderer.ts` 严格使用白名单安全节点构建（含 `annotated`、质量徽章、规则通过 `未语义核验` 指示器、窥视按钮仅用安全元素）；`inline-markup.ts` 线性 O(N) 解析 | `scripts/check-architecture.mjs` 卫生门禁 0 违规；Chrome & Edge `/malicious` 实机 E2E `xssFired = false`、`injectedHtmlNodesInBlocks = 0`、`renderedSafeLiteralText = true` | **PASS** |
| **Prompt 注入与网页内容隔离** | 所有网页正文、上下文、`outlineHeadings`、术语及 `excerptManifest` 均经 `sanitizeUntrustedText`（含中和 `<think>` 与伪造 XML 边界）包裹为 `<untrusted_*>` 数据；`llm-output-schemas.ts` 统一施加 `MAX_META_JSON_CHARS = 24,576` 与 `stripExecutablePatterns` | `tests/security/prompt-injection.test.ts`、`tests/llm/prompts.test.ts`、`tests/llm/protocol-and-schemas.test.ts` 全绿 | **PASS** |
| **发送方信任边界、文档活性与来源/页面范围绑定** | `feedback-service.ts` / `glossary-service.ts` / `notebook-service.ts` / `settings-service.ts` / `study-service.ts` 均对 content tab 强制校验权威 `pageUrl` / 精确来源 `ctx.origin`，拒绝跨页与跨端口/跨源读写（`FORBIDDEN` / `PAGE_MISMATCH`）；`SYNC_INFERRED_REVISION` 严格绑定 `senderDocKey` + 权威 `pageUrl` + `navigationGeneration`；`ensureContentDocumentCurrent` 仅允许同 `documentId` 同源 SPA 变更经实时 `chrome.tabs.get` + 精确 `documentId` `PING_CONTENT_READY` 重校验，严格拦截 BFCache / 跨文档 / 重载 `STALE_DOCUMENT`；特权 RPC 严格限定 `isTrusted` | `tests/security/sender-permissions.test.ts`（24/24 用例）、`tests/storage/revision-repo.test.ts`、`tests/background/model-router-and-scoped-prefs.test.ts`、`tests/background/glossary-cache-invalidation.test.ts`、`tests/storage/export-v3-and-concepts.test.ts` 及 Chrome/Edge E2E 全绿 | **PASS** |
| **不可信网页事件防护（`ev.isTrusted`）** | `FloatingDock`、重试按钮、纯中文临时窥视原文按钮、修订/纠错触发器、以及生产环境 `WordScanner` `.lr-encounter-mark` 点击/回车均校验 `ev.isTrusted` | `tests/content/FloatingDock.test.tsx`、`tests/content/annotated-and-revisions.test.ts`、`tests/content/proactive-assist-and-polish.test.tsx` 全绿 | **PASS** |
| **隐藏/闭合/未分配/可编辑 DOM 防数据泄漏（`F-009`, `F-010`）** | `dom-eligibility.ts` 沿扁平树 `assignedSlot ?? parentElement ?? host` 排除隐藏插槽、未分配 Light DOM 直接子文本、`<details:not([open])>`、`<dialog:not([open])>` 与 CSS 隐藏面板；`selection.ts` 在活 DOM 选区与包围段落上下文遍历中统一排除 `contenteditable` 编辑控件、扩展 UI、表单控件与隐藏节点（零 `cloneContents()`/`sel.toString()` 回退）；自由提问严格清空 `targetText`/`paragraph` 并单通道走 `excerptManifest` + 派发前重验 + `strictTabBinding: true` | `tests/content/shadow-dom-and-compatibility.test.ts`、`tests/content/selection.test.ts`、`tests/content/DialogBubble.test.tsx`、`tests/content/dialog-bubble-5type-and-citations.test.ts` 与 Chrome/Edge `/named-slot-shadow` E2E（`hiddenSlotTranslated = false`、`hiddenSlotLeakedToLlm = false`）全绿 | **PASS** |
| **费用安全与防失控扣费（`F-002`, `F-005`, `INV-6`）** | 单 IDB 事务 `recordUsageAndSettleBudgetAttempt`（`['usageLogs', 'usageRollups']`）原子预留与去重结算覆盖全部付费入口；`unknownOutcome` 保守按 `Math.max(reserved, actual)` 计入硬预算；每次重试前实时重载最新 `costBudget`/`customModelPricing`；被拒尝试与最终尝试均以共享 `parentOperationId` + `retryAttempt` 持久化关联入账；`>100s` 孤儿预留惰性回收；`CLEAR_USAGE_LOGS` 不清硬预算；`unknown_outcome` 严禁自动重试；主动辅助严格 opt-in 且 0 自动 LLM 请求；确认术语查询本地 0-LLM 优先直达 | `tests/background/budget-guard.test.ts`、`tests/llm/sse-resilience-capabilities.test.ts`、`tests/background/batch-recovery.test.ts`、`tests/content/proactive-assist-and-polish.test.tsx` 全绿 | **PASS** |
| **本地隐私、纠错脱敏与导入安全** | `translationErrorReports` 仅写本地 IDB，零自动外传；`CREATE_ERROR_REPORT` 绝不从当前配置编造缺失的 `model`/`providerFingerprint`（缺省显式存 `'unknown'`）；手动脱敏导出剥离路径/参数、将私网/LAN/IP 宿主、单标签内网主机名（如 `intranet`）及本地专用 DNS 域（如 `home.arpa`/`.local`/`.internal`/`.lan`）统一脱敏为 `[private-host]/[redacted]`、清空 `model`/`qualityStatus`、约束 `providerFingerprint` 仅允许 `/^fp:[0-9a-f]{16,64}$/i` 并屏蔽邮箱与凭证令牌；V3 导入校验 10MB 上限、统一 `MAX_DERIVED_SOURCE_ID_CHARS` URL/Key 长度上限并经 `sanitizeHttpUrl` 清洗危险协议 | `tests/storage/revision-repo.test.ts`、`tests/storage/export-v3-and-concepts.test.ts`、`tests/security/backup-and-schema-fixes.test.ts` 全绿 | **PASS** |
| **供应链依赖漏洞审计** | 实测执行 `pnpm audit --prod --audit-level=high`（2026-12-04，退出码 `0`） | 标准输出：`No known vulnerabilities found`（0 高危/严重生产依赖漏洞） | **PASS** |

---

## 二、本次升级新增攻击面与已落地缓解措施

1. **开放 Shadow DOM 穿透与具名 `<slot>` 投影**：仅遍历 `mode === 'open'` 根，硬上限 `MAX_OBSERVED_SHADOW_ROOTS = 64`、`MAX_SHADOW_DEPTH = 4`；绝不穿透闭源 Shadow DOM 或跨源 `iframe`；按扁平树拒绝隐藏插槽及未分配 Light DOM 子节点进入翻译或 `contextBefore`；具名插槽的 Light DOM 兄弟译文块镜像非空 `slot` 属性并随 `slotchange` 同步；卸载/宿主脱离时精确清除 `ownedShadowStyles` 与全部注入节点（Chrome/Edge 实机 0 残留）。
2. **用户修订、原子重挂与纠错写入 RPC**：`UPSERT_TRANSLATION_REVISION` / `REBIND_TRANSLATION_REVISION` / `DELETE_TRANSLATION_REVISION` / `CREATE_ERROR_REPORT` 均经 `runtime-schemas.ts` 长度/枚举白名单校验，并对 content tab 强制校验权威 `pageUrl`；`REBIND_TRANSLATION_REVISION` 在单 IDB 读写事务内原子检查目标键冲突（存在既有修订返回 `CONFLICT` 拒绝静默覆盖），内容端生产接线经描述符一致性校验后绑定指定实元素并在目标失效时显式报告 `stale_target`；`LIST_ERROR_REPORTS` / `EXPORT_ERROR_REPORTS` 仅允许 `isTrusted` 扩展页面调用。
3. **来源级三级偏好（`SET_SCOPED_PREFERENCE`）与双层缓存围栏**：对 content tab 严格校验站点作用域与权威 `ctx.origin`（含端口隔离）及文章作用域与权威页面 URL 一致，LRU 容量上限（站点 200 / 文章 300）；独立持久化 `global`/`site`/`article` 偏好代际（含删除/清空递增）并在 IDB 缓存写事务内与 `providerConfigGeneration`、`clearEpoch` 联合校验；术语推理版本号变更通过 `SYNC_INFERRED_REVISION` 实时同步后台并在 IDB 查找、IDB 提交及前端渲染/上下文播种前强制拦截过期快照。
4. **`ExportBundleV3` 与 `concept` 卡片**：严格保留 `MAX_EXPORT_BUNDLE_BYTES`（10MB）、记录上限（术语/修订各 ≤5,000 条）与归一化 URL/Key 上限（`MAX_DERIVED_SOURCE_ID_CHARS`），V2 导出保持严格闭合防未知类型污染旧版导入器，所有 URL 经 `sanitizeHttpUrl` 清洗。

---

## 三、残余风险与明确边界

- **恶意主机页面视觉欺骗**：网页 CSS 仍可尝试遮挡或伪造页面内 `.lr-bilingual-block` 样式，但无法访问 Closed Shadow DOM 内的 `#luminaread-root` 交互面板，且伪造合成事件会被 `ev.isTrusted` 拦截。
- **P3 显式排除项维持关闭**：未开启 `allFrames: true`、未引入图片 OCR / PDF 读取 / 云端同步 / 自动遥测上报，攻击面较基线未扩大。
