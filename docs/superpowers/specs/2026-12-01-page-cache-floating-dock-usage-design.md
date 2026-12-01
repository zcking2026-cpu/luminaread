# 页面级缓存 + 常驻翻译悬浮按钮 + Token 与费用统计 — 设计文档

> 文档日期：2026-12-01  
> 工作规模：中等完整功能升级（零新增 npm 依赖，无损升级 IndexedDB v2 → v3）  
> 基线分支：`main` (`1d376a9`)

---

## 1. 意图与目标

### 背景与诉求
LuminaRead 已具备段落级 IndexedDB LRU 译文缓存与整块流式翻译，但在日常英文阅读中有三个高频痛点尚未打通：
1. **缺少页面级缓存闭环**：刷新或再次打开读过的网页时翻译状态会重置为原文；没有「查看本页缓存状态」或「清空本页缓存并重新翻译」的入口。
2. **缺少常驻翻译入口**：当前右下角切换条仅在开启翻译后出现，用户每次翻译新页面都要去点扩展图标或按 `Alt+T`。
3. **缺少 Token 与费用透明度**：三个模型适配器目前均未采集 `usage`，用户无法直观看到某个页面消耗了多少模型 Token、缓存省了多少、折合多少费用。

### 目标 (Goals)
- **页面级缓存与零花费自动恢复**：按规范化文档 URL 与服务商指纹持久化页面翻译模式与关联缓存键；再次打开/刷新曾翻译过的网页时，仅用本页绑定且匹配当前服务商的本地缓存以 **严格 0 次模型请求、0 token** 恢复已译段落（由后台 worker 强制执行 `cacheOnly` 约束，未缓存段保持英文原文，并在悬浮面板与 Popup 双入口提供显式「继续翻译剩余段」操作）。
- **常驻贴边浮动按钮**：页面右侧边缘常驻克制、可垂直拖动并记住高度的悬浮胶囊（Closed Shadow DOM 隔离 + 受信任用户激活校验），一键切换翻译，展开可切换三态模式、查看本页用量、重译本页或在本站隐藏。
- **精准优先、持久不丢的 Token 与费用统计**：全链路采集 OpenAI 兼容 / Gemini / Anthropic 原生 `usage`（含后台路由与连接测试），具备安全的 `stream_options` 400 兼容重试与字符估算兜底；通过独立持久汇总表（`usageRollups`）保证全局与所有付费页面的累计花费永不被零花费缓存事件或明细裁剪挤出。

### 非目标与红线 (Non-Goals & Anti-Goals)
- **绝不引入 `chrome.sidePanel`**：全部页内交互维持轻量 Shadow DOM 悬浮组件。
- **绝不破坏宿主页面 DOM / 绝不使用 `innerHTML`**：原有零侵入双语/纯中文渲染约束与深色站点适配保持不变。
- **绝不破坏已有学习数据**：IndexedDB `v2 -> v3` 升级必须完整保留 `words`、`sentences`、`reviewLogs`、`translationCache` 全部既有记录与索引。
- **绝不阻塞本地网关**：OpenAI 兼容适配器加 `stream_options: { include_usage: true }` 时，**仅在去掉该字段重试返回 HTTP 2xx (`res.ok`) 时**才缓存该端点降级标记，绝不因统计字段导致翻译失败或因无关 400/429 错误永久禁用 `usage`。
- **默认模型不变**：主模型保持本地 Magpie `codex/gpt-6.2-sol`（`http://127.0.0.1:3425/v1`，默认单价 `$0`，可自定义）。

---

## 2. 备选方案与选型 (Approaches)

| 维度 | 方案 1（已选定）：贴边可展开悬浮胶囊 + IndexedDB 页面状态与持久用量账本（v3） | 方案 2（未选用）：极简会话版（仅标签页内存计数 + `chrome.storage` 记模式） |
|---|---|---|
| 页面缓存闭环 | 按规范化文档键存 `pageTranslationStates`（含服务商指纹、全局单调 epoch、引用感知清理与页级覆写），支持后台强制 0-token 自动恢复与跨页共享保护 | 可自动恢复模式，但无法精准隔离单页缓存与防误删共享段 |
| Token / 费用持久性 | IndexedDB `usageRollups`（持久累计）+ `usageLogs`（近期明细）记录每页与全局账本，刷新/次日重开仍可查累计消耗与页面排行 | 关闭或刷新标签页后该页历史消耗清零，仅剩全局总数 |
| 实现复杂度 | 需安全升级 IndexedDB v2 → v3、扩展 3 个适配器 `usage` 采集与设置页统计面板 | 改动量少约 40%，但无法满足「查某个页面花过多少 Token 和费用」的核心诉求 |

**选型结论**：用户选定 **方案 1**（并确认重开页面采用自动恢复策略 A）。

---

## 3. 架构与数据契约

### 3.1 文档 URL 规范化、查询白名单与服务商指纹 (`src/shared/utils/url.ts`)
- `normalizePageUrl(rawUrl: string): string`（**显式结构化文档查询白名单 + Hash 路由识别**）：
  1. 使用 `new URL(rawUrl)` 解析（失败时回退 `rawUrl.trim()`）；
  2. **路径规范化**：原样保留 `origin + pathname`（**保留原始尾斜杠**，避免合并 `/guide` 与 `/guide/` 两个不同资源）；
  3. **显式安全文档查询参数白名单**：默认丢弃所有未知查询参数及搜索文本（如 `q`/`search`/`t` 或 `access_token_hint` 等敏感/凭据参数均不落盘），仅保留纯结构化文档标识键（忽略大小写精确匹配）：`id`, `v`, `p`, `page`, `chapter`, `lesson`, `section`, `article`, `doc`, `slug`, `room`, `tab`, `issue`, `pr`；且仅当参数值长度 `<= 128` 且不匹配 JWT 特征（`!/^eyJ[A-Za-z0-9_-]+\./`）时保留，按参数名排序拼接；
  4. **Hash 路由与页内锚点区分**：若 `url.hash` 以 `#/` 或 `#!` 开头（典型 Hash 路由 SPA，如 `/#/article-a` 与 `/#/article-b`），保留规范化后的 hash 路径（仅保留其白名单内查询串，原样保留尾斜杠）作为文档键组成部分；普通页内锚点（如 `#section-2`、`#top`）一律剥离。
- `makeProviderFingerprint(provider: ProviderConfig): string`：
  - 规范化生成 `${provider.type}|${normalizeBaseUrl(provider.baseUrl)}|${provider.model.trim()}`（绝不包含 `apiKey`），将缓存键、页面恢复态及自定义单价严格绑定至「协议 + 端点 + 模型」。

### 3.2 IndexedDB v3 数据模型与迁移安全 (`src/storage/db.ts`)
`DB_VERSION` 从 `2` 升级为 `3`，`upgrade(db)` 仅在缺失时新建四张表（`cacheMeta`、`pageTranslationStates`、`usageRollups`、`usageLogs`），完全保留既有的 `words`、`sentences`、`reviewLogs`、`translationCache` 表、记录与索引。

- **连接阻塞治理与迁移契约 (`src/storage/db.ts`, `src/background/index.ts`)**：
  - 针对已部署的 v2 旧版 `study.html` 标签页（其 v2 代码未注册 `blocking()` 回调）：
    1. `src/background/index.ts` 在 `chrome.runtime.onInstalled`（`reason === 'update'`）时，主动查询已打开的 `study.html*` 扩展标签页并调用 `chrome.tabs.reload(tab.id)`，自动释放旧 v2 连接；
    2. v3 `openDB` 同时注册 `blocking()`（供未来 v3→v4 升级时主动 `db.close()` 并置 `dbPromise = null`）与 `blocked()` + 有界打开超时（5000ms）：若升级被旧连接持续阻塞，立即将 `dbPromise` 置 `null` 并以具名错误 `DB_UPGRADE_BLOCKED`（提示「数据库升级中，请刷新已打开的安静书房标签页后重试」）拒绝当前调用，同时对已放弃的原始 `openDB` Promise 挂载 `.then((staleDb) => staleDb.close()).catch(() => {})` 自动回收迟到连接，绝不泄漏额外连接或破坏新连接；
  - 前向迁移说明：Chrome 扩展 IndexedDB 架构升级为标准单向前向迁移；不支持在保留 v3 数据库的情况下回退安装仅支持 v2 的旧版二进制（如需重置本地存储，现有 JSON 导出仅涵盖 `words` 与 `sentences`，不含 `reviewLogs` 与译文缓存）。

- **现有 `translationCache` 的服务商作用域策略 (`src/storage/translation-cache-repo.ts`)**：
  - `TranslationCacheEntry` 新增可选字段 `providerFingerprint?: string`；
  - v3 写入与读取均使用 `makeCacheKey(providerFingerprint, sourceText)`，读取时严格校验 `entry.providerFingerprint === providerFingerprint && entry.sourceText === normalized`；
  - 既有 v2 遗留条目（无 `providerFingerprint`、键为裸 `model:...`）在 v2→v3 升级后**原样保留在表中零删除**，但绝不被 v3 查询跨端点误用，彻底杜绝同模型名不同 `baseUrl` 的译文污染（既有 `makeCacheKey(scope, sourceText)` 函数签名保持兼容）。

新增四张表：

1. **`cacheMeta`**（全局单调版本计数器，`keyPath: 'id'`，固定单行 `{ id: 'singleton', nextEpoch: number, globalClearVersion: number }`）：
   - 永不被 `clearAllTranslationCache()` 或页面 LRU 淘汰删除；
   - 每次创建新页面状态、清空单页缓存或清空全部缓存时均在同一事务中递增 `nextEpoch`（清空全部缓存同时递增 `globalClearVersion`），保证新建/重建的页面 epoch **严格大于**历史任何 epoch，彻底消除删除或淘汰后 epoch 撞号复用的可能。

2. **`pageTranslationStates`**（`keyPath: 'pageUrl'`，索引 `'by-updatedAt'`，上限 `500` 条 LRU 淘汰）：
   ```ts
   export interface PageTranslationState {
     pageUrl: string;              // normalizePageUrl 后的文档键
     pageTitle: string;
     mode: PageTranslationMode;    // 'off' | 'bilingual' | 'chinese'
     providerFingerprint: string;  // makeProviderFingerprint(effectiveProvider)
     model: string;                // 展示用模型名
     cacheEpoch: number;           // 由 cacheMeta.nextEpoch 分配的单调版本号
     cachedKeys: string[];         // 本页在当前 providerFingerprint 下关联的 cache keys（去重）
     pageOverrides: Record<string, string>; // 强制重译命中跨页共享键时，本页独享的持久新译文
     updatedAt: number;
   }
   ```
   - 新建仓库 `src/storage/page-state-repo.ts`：
     - `getPageTranslationState(rawUrl, activeProvider?)` → 在单事务内读取 `pageTranslationStates` 与 `translationCache`，校验 `state.providerFingerprint === makeProviderFingerprint(activeProvider)`，统计 `state.cachedKeys` 中实际仍存活于 `state.pageOverrides` 或 `translationCache`（且 `providerFingerprint` 匹配）的条数 `liveCacheCount`（`hasLiveCache = liveCacheCount > 0`），并返回 `matchesActiveProvider`。
     - `savePageTranslationState({ pageUrl, pageTitle, mode, provider })`：
       - 单事务读取 `['cacheMeta', 'pageTranslationStates']`：若已有记录且 `providerFingerprint` 变化，分配新的 `cacheEpoch` 并清空旧 `cachedKeys` 与 `pageOverrides`；否则保留既有 `cachedKeys`、`pageOverrides`、`cacheEpoch` 并更新 `mode`/`pageTitle`/`updatedAt`；维护 500 条上限。
     - `getPageScopedCachedTranslations({ pageUrl, provider, texts, restrictToPageKeys })`：
       - 单事务读取 `['pageTranslationStates', 'translationCache']`，按顺序解析每段缓存：
         1. 若存在 `pageState` 且 `pageState.providerFingerprint === activeFingerprint` 且 `pageState.pageOverrides[key]` 存在 → 返回该页专属新译文；
         2. 否则，当 `restrictToPageKeys === true`（`cacheOnly` 自动恢复）时，**仅当 `pageState.cachedKeys.includes(key)`** 才查 `translationCache[key]`；普通模式直接查 `translationCache[key]`（均严格校验 `entry.providerFingerprint === activeFingerprint && entry.sourceText === normalized`），命中时刷新 `lastUsedAt`。
     - `commitBatchTranslationsAtomic({ pageUrl, pageTitle, provider, hitKeys, newEntries, bypassCache, startGlobalClearVersion, startNextEpoch, startPageEpoch, maxCacheEntries = 2000 })`（**单事务原子守卫 + 跨页共享保护 + 混合批次引用登记 + 持久化页级覆写**）：
       - 在**单个 `readwrite` 事务**（覆盖 `['cacheMeta', 'pageTranslationStates', 'translationCache']`）内完成全部检查与写入：
         1. 读取 `cacheMeta` 与目标 `pageState`：
            - 若 `cacheMeta.globalClearVersion !== startGlobalClearVersion` → 中止并返回 `{ committed: false }`；
            - 若 `startPageEpoch !== null`：要求 `pageState` 仍存在且 `pageState.cacheEpoch === startPageEpoch` 且 `pageState.providerFingerprint === activeFingerprint`，否则中止并返回 `{ committed: false }`；
            - 若 `startPageEpoch === null`（发起时本页尚无记录）：若此刻 `pageState` 已被并行创建，要求其 `pageState.cacheEpoch <= startNextEpoch`（即期间未被清空重建）且 `pageState.providerFingerprint === activeFingerprint`，否则中止并返回 `{ committed: false }`；
         2. 仅当 `bypassCache === true` 时，扫描其余 `pageTranslationStates`（最多 499 条）收集 `referencedByOthers = Set<string>`；
         3. 若 `pageState` 尚不存在，从 `cacheMeta.nextEpoch += 1` 分配新 `cacheEpoch` 并初始化本页记录；先把本批次已命中的 `hitKeys` 合并去重进 `pageState.cachedKeys`（确保混合批次中共享段 X 也被当前页登记引用！）；
         4. 对每条 `newEntries` 生成 `key = makeCacheKey(activeFingerprint, sourceText)`：
            - 若 `bypassCache === true && referencedByOthers.has(key)`：不覆写共享表 `translationCache[key]`（保护其他页面缓存不被篡改），将新译文持久化写入本页 `pageState.pageOverrides[key]`，并确保 `key` 在 `pageState.cachedKeys` 内（刷新本页后仍稳定恢复本页新译文！）；
            - 否则：写入 `translationCache[key]`（含 `providerFingerprint: activeFingerprint`），删除本页同 key 旧 override（若有），并将 `key` 合并去重进 `pageState.cachedKeys`；
         5. 在同一事务内执行 `translationCache`（2000 条 LRU）与 `pageTranslationStates`（500 条 LRU）上限裁剪，返回 `{ committed: true }`。
     - `clearPageTranslationCache(rawUrl)`（**引用感知原子清理**）：
       - 在单个 `readwrite` 事务（覆盖 `['cacheMeta', 'pageTranslationStates', 'translationCache']`）内原子执行：
         1. 自增 `cacheMeta.nextEpoch += 1`；
         2. 读取目标页记录 `target`，将 `target.cacheEpoch = nextEpoch`，暂存 `keysToCheck = target.cachedKeys`，将 `target.cachedKeys = []`、`target.pageOverrides = {}` 写回；
         3. 扫描其余 `pageTranslationStates` 收集 `referencedByOthers = Set<string>`；
         4. 仅从 `translationCache` 删除 `keysToCheck` 中不在 `referencedByOthers` 内的键，返回 `{ clearedCount, newEpoch }`。
     - `clearAllTranslationCache()`：单事务清空 `translationCache` 与 `pageTranslationStates`，同时自增 `cacheMeta.globalClearVersion += 1` 与 `cacheMeta.nextEpoch += 1`，返回清除条数。
     - `getTranslationCacheCount()`：返回 `translationCache` 总条数。

3. **`usageRollups`**（**持久累计汇总表**，`keyPath: 'key'`，索引 `'by-lastUpdatedAt'`）：
   ```ts
   export type PricingStatus = 'priced' | 'local-free' | 'unpriced';

   export interface UsageRollupRecord {
     key: string;                  // 全局为 '__global__'；单页为 'page:' + normalizedPageUrl
     scope: 'global' | 'page';
     pageUrl: string;              // global 时为 ''
     pageTitle: string;
     promptTokens: number;
     completionTokens: number;
     totalTokens: number;
     estimatedCostUsd: number;
     pricedRequestCount: number;
     localFreeRequestCount: number;
     unpricedRequestCount: number;
     apiUsageRequestCount: number;
     estimatedUsageRequestCount: number;
     unknownOutcomeCount: number;  // 记录流接受后在首帧前断开的未知结果估算次数
     requestCount: number;         // 实际发生推理请求次数（不含 0-token 纯缓存批）
     cacheHitCount: number;        // 持久化 IndexedDB 缓存命中段落总数
     savedEstimatedTokens: number; // 持久化缓存命中省下的估算 Token 总数
     lastModel: string;
     lastUpdatedAt: number;
   }
   ```
   - **持久保留与无损裁剪契约**：
     - 全局 `'__global__'` 永不自动淘汰；
     - **任何曾发生过实际推理消耗的页面 rollup（`totalTokens > 0 || estimatedCostUsd > 0 || requestCount > 0`）永久保留、永不自动淘汰**（仅在用户显式点击「清空统计记录」时清除；每条约 250B，即便 10,000 个付费页面也仅约 2.5MB）；
     - 仅对纯 0-token 缓存访问页（`totalTokens === 0 && requestCount === 0`）按最近访问时间保留上限 2,000 页，绝不淘汰任何有历史花费的页面记录。

4. **`usageLogs`**（近期事件滚动明细表，`keyPath: 'id'`，索引 `'by-pageUrl'`、`'by-createdAt'`，上限 `2000` 条）：
   ```ts
   export type UsageRequestKind =
     | 'TRANSLATE_BATCH'
     | 'QUICK_TRANSLATE'
     | 'WORD_LOOKUP'
     | 'SENTENCE_DISSECT'
     | 'FOLLOW_UP'
     | 'GENERATE_PUZZLE'
     | 'IMITATION_FEEDBACK'
     | 'TEST_CONNECTION';

   export interface UsageLogEntry {
     id: string;
     pageUrl: string;              // 规范化文档键；安静书房 / 连接测试为 ''
     pageTitle: string;
     model: string;
     kind: UsageRequestKind;
     promptTokens: number;
     completionTokens: number;
     totalTokens: number;
     usageSource: 'api' | 'estimated';
     estimatedCostUsd: number;
     pricingStatus: PricingStatus;
     cacheHitCount: number;        // 本次请求命中持久化缓存的段落数
     savedEstimatedTokens: number; // 本次持久化缓存命中省下的估算 Token
     partialOrFailed?: boolean;
     unknownOutcome?: boolean;     // 服务端已接受请求但在首帧前中断，仅估算了输入 token
     createdAt: number;
   }
   ```
   - 新建仓库 `src/storage/usage-repo.ts`：
     - `recordUsageEvent(entry)`：在单个 `readwrite` 事务内写入 `usageLogs`（超 2000 条仅裁剪旧明细行）并原地更新 `usageRollups['__global__']` 与 `usageRollups['page:' + entry.pageUrl]`（当 `entry.pageUrl !== ''`）。
     - `getPageUsageSummary(rawUrl)`：O(1) 读取 `usageRollups['page:' + normalizePageUrl(rawUrl)]` 并派生 `PageUsageSummary`（`pricingStatus: 'priced' | 'local-free' | 'unpriced' | 'mixed' | 'none'`，`usageSource: 'api' | 'estimated' | 'mixed' | 'none'`，`unknownOutcomeCount`）。
       - **`pricingStatus` 聚合优先级规则**（仅统计有实际推理消耗的请求计数）：三者皆 0 → `'none'`（显示 `$0`）；仅 `localFreeRequestCount > 0` → `'local-free'`（显示 `本地 $0`）；`pricedRequestCount > 0 && unpricedRequestCount === 0` → `'priced'`（显示 `$X.XXXX`）；`pricedRequestCount > 0 && unpricedRequestCount > 0` → `'mixed'`（显示 `$X.XXXX+（含未定价）`）；`pricedRequestCount === 0 && unpricedRequestCount > 0` → `'unpriced'`（显示 `未配置单价`）。
       - **`usageSource` 聚合规则**：两者皆 0 → `'none'`；仅 `apiUsageRequestCount > 0` → `'api'`；仅 `estimatedUsageRequestCount > 0` → `'estimated'`；两者均 > 0 → `'mixed'`。
     - `getGlobalUsageSummary(limit = 10)`：读取 `usageRollups['__global__']` + 按 `'by-lastUpdatedAt'` 倒序取最近活跃的前 `limit` 个 `scope === 'page'` 记录。
     - `clearUsageLogs()`：单事务清空 `usageLogs` 与 `usageRollups`。
   - **缓存命中指标口径**：严格统计**持久化 IndexedDB 缓存命中**（UI 标注「持久化缓存命中 N 段」），不包含同一标签页内开关翻译的内存复用。

### 3.3 LLM 用量采集、兼容重试与失败计费 (`src/llm/`)
- `src/llm/types.ts`：
  - 新增 `RawUsage = { promptTokens?: number; completionTokens?: number; thinkingTokens?: number; cacheCreationInputTokens?: number; cacheReadInputTokens?: number; totalTokens?: number }` 与 `TokenUsage = { promptTokens: number; completionTokens: number; totalTokens: number; source: 'api' | 'estimated'; unknownOutcome?: boolean }`。
  - `LlmError` 新增可选字段 `partialUsage?: TokenUsage`；`StreamOptions` 新增 `onUsage?: (usage: RawUsage) => void`（`streamChat` 原签名 100% 兼容）。
- 三个适配器更新（**尽早即时上报 `onUsage`，不等正常 EOF**）：
  - **`openai-compatible.ts`**：
    - 流式请求默认带 `stream_options: { include_usage: true }`（若 `baseUrl` 在 `endpointsWithoutStreamOptions` 中则省略）；
    - 当带 `stream_options` 返回 `HTTP 400` 时，自动去掉 `stream_options` 重试一次：**仅当该次重试返回 `res.ok`（HTTP 2xx）时**，才将 `baseUrl` 加入 `endpointsWithoutStreamOptions`；重试返回任意非 2xx（含 400/429/500）均不缓存降级标记并正常抛出错误；
    - 收到普通 JSON 或 SSE 块中的 `parsed.usage` 时立即调用 `options.onUsage`。
  - **`gemini.ts`**：
    - 解析 SSE 块中 `parsed.usageMetadata`（`promptTokenCount`、`candidatesTokenCount`、`thoughtsTokenCount`、`totalTokenCount`），**每帧出现 `usageMetadata` 即时调用 `options.onUsage`**（后者覆盖前者作为最新累计快照），确保流中途断开也能保留已上报的元数据。
  - **`anthropic.ts`**：
    - 收到 `message_start` 即时调用 `options.onUsage` 上报 `promptTokens`（`input_tokens`）、`cacheCreationInputTokens`（`cache_creation_input_tokens`）、`cacheReadInputTokens`（`cache_read_input_tokens`）；收到 `message_delta` 即时合并上报最新 `completionTokens`（`output_tokens`）。
- **`client.ts`（诚实规范化与失败保底）**：
  - 新增 `streamChatWithUsage(messages, options)` 与 `chatWithUsage(messages, options)` 返回 `{ text: string; usage: TokenUsage }`；
  - **严格一致的规范化规则（绝不凭空编造输出 Token）**：
    - 输入侧合计 `normPrompt = promptTokens + (cacheCreationInputTokens ?? 0) + (cacheReadInputTokens ?? 0)`（对 Anthropic 缓存读写输入按保守上限计入输入侧，避免漏计）；
    - 输出侧合计 `normCompletion = completionTokens + (thinkingTokens ?? 0)`（含 Gemini 显式上报的 `thoughtsTokenCount`）；
    - 设 `sum = normPrompt + normCompletion`：
      - 仅当 `raw` 同时提供有效非负整数 `normPrompt > 0`、`normCompletion >= 0`（当 `text.length > 0` 时要求 `normCompletion > 0`），**且** `reportedTotal === undefined || reportedTotal === sum` 时，才标记 `source: 'api'`，`totalTokens = sum`；
      - 若 `reportedTotal !== undefined && reportedTotal !== sum`（出现无法解释的总计差额，如网关未拆分隐藏字段或上报异常）：**绝不把未知差额强塞入 `completionTokens` 并谎称 `'api'`**，而是保留原 `normPrompt`、`normCompletion`，令 `totalTokens = Math.max(reportedTotal, sum)` 并诚实降级标记 `source: 'estimated'`；
      - 若原生 `usage` 缺失或残缺（仅上报一侧）：缺失侧由估算函数补齐并统一标记 `source: 'estimated'`。
  - **响应已接受但中途失败/断开计费**：
    - 适配器在收到 `res.ok` 进入流读取前标记响应已接受（通过 `options.onResponseAccepted?.()` 或内部标志）；若后续读取抛出异常或被中止：
      - 若已收到部分文本或已收到原生 `onUsage`：基于已有数据计算 `partialUsage` 附加到 `LlmError.partialUsage`；
      - 若 `res.ok` 已成立但在首帧 delta 与任何 `onUsage` 之前断开：构造 `partialUsage = { promptTokens: estimateMessagesTokens(messages), completionTokens: 0, totalTokens: estimateMessagesTokens(messages), source: 'estimated', unknownOutcome: true }` 附加到 `LlmError.partialUsage`；
      - 若在 `res.ok` 之前即失败（如 401/403/429/网络拒绝连接）：不附加 `partialUsage`，不记入账本。

### 3.4 模型单价（按服务商指纹隔离）、严格本地地址判断与防覆盖保存 (`src/shared/utils/pricing.ts`, `settings-store.ts`)
- `Settings` 新增字段（均在 `DEFAULT_SETTINGS` 与 `loadSettings` 合并默认值，100% 兼容老配置）：
  - `showFloatingDock: boolean`（默认 `true`）
  - `hiddenDockDomains: string[]`（默认 `[]`）
  - `floatingDockTopRatio: number`（默认 `0.72`，范围 `[0.08, 0.9]`）
  - `autoRestorePageTranslation: boolean`（默认 `true`）
  - `customModelPricing: Record<string, ModelPrice>`（默认 `{}`，**键为 `makeProviderFingerprint(provider)`**，确保同名模型在本地网关与云端接口上拥有完全独立的单价配置；读取时兼容旧裸模型名回退；保存时强制校验两项均为有限非负数 `Number.isFinite(v) && v >= 0`）
- **严格本地/局域网地址判断 `isLocalOrLanBaseUrl(rawUrl: string): boolean`**：
  - 使用 `new URL(rawUrl).hostname`，先剥离 IPv6 方括号 `[...]`；
  - 仅精确匹配 `localhost`、`::1`，或通过严格数值 IPv4 校验（4 段均为 `0..255` 整数）属于 `127.0.0.0/8`、`10.0.0.0/8`、`192.168.0.0/16`、`172.16.0.0/12` 时返回 `true`（`10.example.com` 严格判定为 `false`，`http://[::1]:3425/v1` 严格判定为 `true`）。
- 单价解析 `resolveModelPrice(provider, customPricing)` → `{ inputPerMillionUsd, outputPerMillionUsd, pricingStatus }`:
  1. 命中有效 `customPricing[makeProviderFingerprint(provider)]`（有限非负数）→ `'priced'`；
  2. `isLocalOrLanBaseUrl(provider.baseUrl)` → `{ 0, 0, pricingStatus: 'local-free' }`；
  3. 匹配内置主流云模型参考单价表 → `'priced'`；
  4. 未匹配 → `{ 0, 0, pricingStatus: 'unpriced' }`。
- **Token 估算与费用计算公式 (`src/shared/utils/pricing.ts`)**：
  - `estimateTextTokens(text)`：统计 CJK 字符数 `cjk` 与非 CJK 字符数 `other`，空串返回 `0`，否则 `Math.ceil(cjk * 1.1 + other / 4)`；
  - `estimateMessagesTokens(messages)`：`messages.reduce((sum, m) => sum + estimateTextTokens(m.content) + 4, 0) + 3`；
  - 缓存命中节省估算：`estimateTextTokens(sourceText) + estimateTextTokens(cachedTranslation) + 12`；
  - 费用公式：`costUsd = (promptTokens * inputPerMillionUsd + completionTokens * outputPerMillionUsd) / 1_000_000`（Anthropic `cache_creation_input_tokens` 与 `cache_read_input_tokens` 归入 `promptTokens` 按标准输入单价作保守参考估算，并在 UI 标明「参考估算」）。
- **并发与陈旧草稿防覆盖 (`src/storage/settings-store.ts`)**：
  - `saveSettings` 通过串行 promise 队列执行「读-合并-写」；
  - 新增原子路由 `SET_DOCK_DOMAIN_HIDDEN { domain, hidden }`、`SET_FLOATING_DOCK_TOP_RATIO { ratio }`、`SET_SHOW_FLOATING_DOCK { show }`；
  - `SettingsView.tsx` 订阅 `chrome.storage.onChanged` 同步外部改动，保存时仅提交设置页自身管理的字段集合，绝不覆写悬浮按钮拖动位置或他页刚修改的偏好。

### 3.5 后台信任边界、流式与路由接入 (`src/background/`)
- **信任边界与页面归属 (`src/background/index.ts`, `router.ts`, `stream-handler.ts`)**：
  - 将 `sender: chrome.runtime.MessageSender` 传入 `handleRuntimeMessage(message, sender)`，在 `attachStreamPort(port)` 中读取 `port.sender`；
  - **`isTrustedExtensionSurface(sender)`**：
    - `sender === undefined`（直接单测调用）返回 `true`；
    - 存在 `sender` 时要求：`sender.id === chrome.runtime.id` **且** `typeof sender.url === 'string'` **且** `sender.url.startsWith(chrome.runtime.getURL(''))`；
    - **重要**：该规则同时放行 `popup.html`（无 `sender.tab`）与在浏览器标签页打开的 `study.html`（带有 `sender.tab` 且 URL 以 `chrome-extension://<id>/` 开头），同时严格拦截所有网页内容脚本（`sender.url` 为 `http(s)://...`）调用全局路由（`GET_USAGE_SUMMARY`、`CLEAR_USAGE_LOGS`、`CLEAR_ALL_TRANSLATION_CACHE`、`GET_TRANSLATION_CACHE_STATS`）。
  - **内容脚本页面归属绑定 (`resolveAuthoritativePageUrl(payloadUrl, sender, strictTabBinding)`)**：
    - 若 `sender` 为内容脚本（非扩展自身页面）：必须存在 `sender.tab?.url`；
    - 对页面级**写入与清理路由**（`SAVE_PAGE_TRANSLATION_STATE`、`CLEAR_PAGE_TRANSLATION_CACHE`），`strictTabBinding = true`，强制使用 `normalizePageUrl(sender.tab.url)`，杜绝过期或篡改请求改写/误清同源其他页面；
    - 对读取与流式推理归属（`GET_PAGE_TRANSLATION_STATE`、`GET_PAGE_USAGE`、流式请求）：若 `payloadUrl` 与 `sender.tab.url` 同源，采用 `normalizePageUrl(payloadUrl)`（保留发起时刻 SPA 文档键）；否则回退 `normalizePageUrl(sender.tab.url)`。
- **流式与路由全路径记账 + 显式持久确认**：
  - 每次 `recordUsageEvent(entry)` 在发出 `DONE` 或 `ERROR` **之前 `await`**，用 `try/catch` 得到 `usagePersisted: boolean`（失败不静默伪造成功，通过 `usagePersisted: false` 通知 UI 提示统计可能滞后）；
  - `StreamDonePayload` 与 `StreamEvent` 的 `ERROR` 均附带可选 `usage?: UsageLogEntry; usagePersisted?: boolean`；
  - **`TRANSLATE_BATCH`**：
    1. 读取生效 `translationProvider = settings.fastTranslationProvider ?? settings.primaryProvider` 与 `activeFingerprint`；
    2. **`req.cacheOnly === true`（自动恢复专用通道）**：
       - 调用 `getPageScopedCachedTranslations({ pageUrl, provider: translationProvider, texts: req.texts, restrictToPageKeys: true })`（同时校验 `pageState.providerFingerprint === activeFingerprint`）；
       - 对命中段立即发 `BATCH_PROGRESS (done: true)`，未命中段为空串，**绝不调用 `createLlmClient` / `streamChat`**；若命中段 > 0 则 `await recordUsageEvent` 记持久化缓存命中，然后发 `DONE`；
    3. **正常或强制重译（`cacheOnly` 为 false）**：
       - 预先在单事务快照 `{ startGlobalClearVersion, startNextEpoch, startPageEpoch }`；
       - `bypassCache` 为 false 时先查 `getPageScopedCachedTranslations(..., restrictToPageKeys: false)`，收集本批 `hitKeys`；若 100% 命中则 0 次模型调用，调用 `commitBatchTranslationsAtomic({ ..., hitKeys, newEntries: [] })` 登记引用并 `await recordUsageEvent` 发 `DONE`；
       - 存在缺失段时调用 `streamChatWithUsage`，完成后：
         - 计算费用并 `await recordUsageEvent`（无论后续 epoch 是否变化，已消耗的 token 必须落账）；
         - 若 `!signal.aborted`，调用 `commitBatchTranslationsAtomic({ ..., hitKeys, newEntries, startGlobalClearVersion, startNextEpoch, startPageEpoch })` 在单事务内校验版本/指纹并安全落库（共享键走 `pageOverrides`，本批命中键同步登记到本页 `cachedKeys`）；
         - 发 `DONE`（附 `usage` 与 `usagePersisted`）。
  - 其余全部推理入口（`WORD_LOOKUP`、`SENTENCE_DISSECT`、`FOLLOW_UP`、`QUICK_TRANSLATE`、`GENERATE_PUZZLE` 含 `PARSE_ERROR`、`IMITATION_FEEDBACK`、以及 `router.ts` 的 `TRANSLATE_BATCH` 与 `TEST_CONNECTION`）均统一走 `streamChatWithUsage` / `chatWithUsage` 并在返回前 `await recordUsageEvent`（捕获含 `partialUsage` 的异常同样落账并附于 `ERROR`）；其中 `router.ts` 的 `TRANSLATE_BATCH` 同样复用 `commitBatchTranslationsAtomic` 写入缓存与关联键。

### 3.6 页面端常驻悬浮胶囊、严格 0-Token 自动恢复与 SPA 导航边界 (`src/content/`)
- **Closed Shadow DOM 隔离 (`src/content/index.ts`)**：
  - 将 `host.attachShadow({ mode: 'open' })` 改为 **`mode: 'closed'`**，防止宿主页面脚本访问悬浮面板 DOM 或读取模型/费用信息。
- **`BilingualTranslator` (`src/content/bilingual-translator.ts`)**：
  - **会话代次 `sessionGeneration`**：在每次 `cleanupActiveTranslation()`、`retranslateCurrentPage()`、`continueLiveTranslation()`、切 `'off'` 或 `resetForNavigation()` 时自增，守护所有 `onProgress` / resolve / catch / `finally`（含 `activeBatches` 递减）；
  - **`restoreCachedMode(mode: 'bilingual' | 'chinese')`**：进入 `restoreCacheOnly = true` 只读恢复态，向下游传 `{ cacheOnly: true }`；**`cacheOnly` 批次不预先渲染 `翻译中…` 占位节点**（避免未完成节点占住 `injectedBySource`），仅对命中的段落直接渲染译文，未命中段保持英文原文且不渲染报错，通过 `onCacheRestoreStatsChange({ isCacheOnlyRestored, uncachedCount })` 通知 UI；
  - **`continueLiveTranslation()`（解决并发 cacheOnly 批次交接与槽位复位）**：
    - 立即自增 `sessionGeneration`、中止全部尚未返回的 `cacheOnly` 批次、**将 `activeBatches` 重置为 `0`**、创建新 `AbortController`、将 `restoreCacheOnly` 置 `false`；
    - 仅保留已完成渲染的缓存 `injectedBySource` 节点不动（零闪烁，清除任何未完成占位块），清空 `observedSet` / `pendingSet` / `inFlightSet` / `uncachedRestoredSet`，重新调用 `observeReadableBlocks()` 扫描并实时流式翻译所有尚未翻译的可读块（包括此前仍在第二批 `cacheOnly` 队列中的段落！）；
  - **`clearMemoryCache()`**：清空标签页内内存 `this.cache`（当 `ContentApp` 通过 `chrome.storage.onChanged` 检测到生效翻译服务商指纹变化时立即调用，防止已打开标签页复用旧服务商内存译文）；
  - **`retranslateCurrentPage(targetMode: 'bilingual' | 'chinese')`**：清空内存缓存，自增 `sessionGeneration` 中止在途批次并重置 `activeBatches = 0`，移除已注入译文块，将当前所有可读块放入 `bypassElements: WeakSet<HTMLElement>`；`drainQueue` 拆批时将 `bypassElements` 独立成批并全部传 `{ bypassCache: true }`（覆盖跨多批整页重译）；
  - **`resetForNavigation()`**：SPA 文档键变化时中止旧页请求、重置 `activeBatches = 0`、清空内存缓存与旧页译文节点。
- **`FloatingDock` (`src/content/components/FloatingDock.tsx`)**：
  - 显示条件：`settings.showFloatingDock && !settings.hiddenDockDomains.includes(currentDomain)`；
  - **受信任用户激活**：翻译切换、三态切换、继续翻译、清缓存重译、本站隐藏回调均校验 `e.isTrusted`（支持可选 `requireTrustedEvents` prop，生产默认 `true`）；
  - **收起态**：贴右侧边缘可垂直拖拽（`> 6px` 拖拽松手走 `SET_FLOATING_DOCK_TOP_RATIO`；`<= 6px` 点击快速切换）；
  - **展开面板**：每次展开时主动刷新一次 `GET_PAGE_USAGE`（保证即便此前客户端主动取消过请求也能看到最新持久化用量）；展示三态切换、`继续翻译剩余 N 段`（当处于 `cacheOnly` 恢复且存在未缓存段）、本页用量与定价状态（含 `usagePersisted === false` 提示与 `unknownOutcomeCount > 0` 估算提示）、`清本页缓存并重译`、`本站隐藏`。
- **`ContentApp.tsx` 统一持久化、意图优先与完整 SPA 导航边界**：
  - `FloatingDock`、Popup `SET_TRANSLATION_MODE`、快捷键 `Alt+T` `TOGGLE_BILINGUAL` 全部走统一持久化逻辑并自增 `intentSeqRef`；
  - **初始挂载与 SPA 恢复的 `intentSeqRef` + `pageGenerationRef` 双守卫**：发起 `GET_PAGE_TRANSLATION_STATE` 前同时捕获 `startIntentSeq = intentSeqRef.current` 与 `startPageGen = pageGenerationRef.current`；响应返回时**必须同时满足 `intentSeqRef.current === startIntentSeq && pageGenerationRef.current === startPageGen`**（且 `autoRestorePageTranslation && state.mode !== 'off' && state.matchesActiveProvider && state.hasLiveCache`）才调用 `restoreCachedMode(state.mode)`，否则丢弃过期恢复结果；
  - **服务商变更同步**：在 `chrome.storage.onChanged` 检测到生效翻译服务商指纹变化时，调用 `translator.clearMemoryCache()`，若当前处于活跃翻译态则仅影响后续新段落（不破坏当前已读界面，重译或关闭再开即走新服务商）；
  - **完整 SPA 导航检测**：结合 `popstate`、`hashchange`、`MutationObserver` 节流以及页面可见时的 500ms 轻量 URL 轮询，并在任意用户操作/发请求前实时核对 `normalizePageUrl(window.location.href)`；一旦文档键变更：
    1. 自增 `pageGenerationRef` 与 `intentSeqRef`；
    2. 调用 `translator.resetForNavigation()`；
    3. 主动关闭打开的 `DialogBubble` / `SelectionTrigger` / `WordEncounterBubble`（阻断旧页上下文追问误记到新页）；
    4. 以新 `pageGenerationRef` 与 `intentSeqRef` 拉取新页状态与用量（过期回调一律丢弃）；
  - 无论是 `onDone`、`onError` 还是主动取消切回 `'off'` 后，只要 `pageGenerationRef` 未变即刷新本页用量摘要（含 `usagePersisted === false` 状态提示）。

### 3.7 Popup 与 设置页 (`src/popup/PopupApp.tsx` & `src/study/components/SettingsView.tsx`)
- **Popup（包含悬浮按钮关闭时的完整接续与恢复入口）**：
  - `PageStateResponse` 扩展 `pageUrl: string`（规范化文档键）、`isCacheOnlyRestored: boolean` 与 `uncachedRestoredCount: number`，新增 `CONTINUE_LIVE_TRANSLATION { expectedPageUrl: string }` 内容命令（内容脚本核对 `expectedPageUrl === normalizePageUrl(window.location.href)`，不匹配则拒绝，防弹窗停留期间切页误触付费）；
  - 当页面处于 `cacheOnly` 自动恢复且存在未缓存段时，Popup 直接展示「**继续翻译剩余 N 段**」按钮（即使全局关闭或单站隐藏了悬浮按钮也能一键续译！）；
  - 显示紧凑「本页消耗摘要」（总 Token、费用/定价状态、持久化缓存命中段数）；
  - 提供「本页悬浮按钮」恢复入口：若全局 `showFloatingDock` 已关闭则显示「全局已关闭 · 点此开启」（调用 `SET_SHOW_FLOATING_DOCK`）；否则切换当前站点隐藏（调用 `SET_DOCK_DOMAIN_HIDDEN`）。
- **SettingsView（`study.html#settings`，扩展同源标签页）**：
  - 主模型与快模型卡片均提供各自按 `providerFingerprint` 独立存储的「输入/输出单价（USD / 1M Tokens）」输入项（严格有限非负数校验）；
  - 新增「常驻悬浮按钮与页面缓存」卡片（开关 `showFloatingDock`、`autoRestorePageTranslation`、管理 `hiddenDockDomains`、展示缓存条数与「清空全部译文缓存」）；
  - 新增「Token 与费用统计」卡片（全局持久累计、最近 10 个页面明细表、「清空统计记录」）。

---

## 4. 留给实施者的细节 (Left to Builder)
- `FloatingDock` 的具体像素尺寸、圆角、过渡动效复用现有 `shadow.css` 变量体系，确保克制沉静、深浅主题自适应。
- `FloatingDock` 展开面板靠近视口底部/顶部时的自动上下翻折定位。

---

## 5. 可观测验收标准 (Observable Acceptance Criteria)

1. **零花费自动恢复与无缝续译（含并发 cacheOnly 交接）**：
   - 混合页（2 段已缓存 + 2 段未缓存）自动恢复 → `fetch`/LLM 调用严格为 **0**，2 段已缓存渲染、2 段未缓存保持原文且无报错；
   - 模拟 2 批 `cacheOnly` 并发在途时触发 `continueLiveTranslation()` → 旧 `cacheOnly` 批次被中止忽略，全部剩余未缓存段（含第二批中的段落）均进入实时流式翻译且不重复重译已渲染缓存段；
   - 禁用/隐藏 `FloatingDock` 时，通过 Popup 仍可看到并触发「继续翻译剩余 N 段」及重新开启全局悬浮按钮。
2. **服务商指纹隔离与共享键保护（含刷新持久化）**：
   - 同模型名切换 `baseUrl`（端点 A → 端点 B），不论自动恢复、手动开启还是 A 的延迟批次返回，均绝不将 A 的缓存译文误归 B；
   - 页面 A 与页面 B 共享段落 X、A 独有段落 Y：清空并多批次强制重译 A → Y 被删除、X 在 `translationCache` 中完好保留供 B 使用；A 获得新译文写入 `pageOverrides`，**重新加载 A 后仍恢复 A 的新译文**，重新加载 B 仍恢复 B 的旧译文；
   - 在 `commitBatchTranslationsAtomic` 与 `clearPageTranslationCache` / `clearAllTranslationCache` / 页面淘汰交错竞争时，旧批次无法回灌旧译文或旧关联键，且单调 `cacheMeta.nextEpoch` 不撞号。
3. **持久累计不退减、写入确认与失败记账**：
   - 先记 1 笔付费页面消耗 `$0.12`，再写入 `> 2000` 条 0-token 缓存命中事件与 `> 2000` 个其他 0-token 缓存页 → 该付费页与全局累计花费均精确维持 `$0.12`；
   - `DONE` 与 `ERROR` 回调时 `recordUsageEvent` 已落库（模拟写入失败时透传 `usagePersisted: false` 而不静默伪装成功）；
   - `GENERATE_PUZZLE` 解析失败、`TEST_CONNECTION`、router `TRANSLATE_BATCH`、以及 `res.ok` 后首帧前断开的流均准确记账且 UI 在 `ERROR` 后同步刷新。
4. **适配器兼容与计价精确**：
   - OpenAI 兼容端点 400→200 重试后缓存降级；400→400 或 400→429 **不**缓存降级；
   - Gemini `thoughtsTokenCount` 计入输出计价；Anthropic 含 `cache_creation_input_tokens`/`cache_read_input_tokens` 计入输入；遇到无法解释的 `reportedTotal !== sum` 时绝不塞进输出并诚实标为 `'estimated'`；
   - `isLocalOrLanBaseUrl('http://10.example.com/v1') === false`、`isLocalOrLanBaseUrl('http://[::1]:3425/v1') === true`；同模型名配置在主模型（云）与快模型（本地）上拥有互不覆盖的独立自定义单价。
5. **v2 → v3 无损迁移与阻塞恢复**：
   - 预置 4 张表均有数据的 v2 库升级至 v3 → 4 张老表记录与索引 100% 完整，4 张新表创建成功；
   - 模拟旧连接持锁触发 `blocked` → `getDb()` 超时/失败返回具名错误并重置 `dbPromise`，释放锁后后续调用成功打开。
6. **文档键隐私、Hash 路由 SPA 边界与权限隔离**：
   - `normalizePageUrl` 剥离 `?access_token_hint=xyz&sig=123` 等非白名单查询串，保留 `?page=2` 与 `/#/article-a` vs `/#/article-b` 区分；
   - 模拟无 DOM 变更的 `history.pushState` 跳转（或 hash 路由切换）→ 触发 `resetForNavigation()`、关闭已打开的 `DialogBubble`、旧页过期回调不覆盖新页用量；
   - `src/content/index.ts` 使用 `attachShadow({ mode: 'closed' })`，`FloatingDock` 拒绝 `isTrusted: false` 点击；`study.html`（含 `sender.tab` 且 URL 为 `chrome-extension://<id>/study.html`）可正常访问全局用量/清理路由，普通网页内容脚本调用上述全局路由被拒绝；`Alt+T` 关翻译持久化 `mode: 'off'`；并发/陈旧 `SettingsView` 保存不覆盖悬浮按钮位置。
