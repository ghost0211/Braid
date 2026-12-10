# WP-82 用量统计与订阅周期报销仪表盘

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 / v0.3.0 优先项（订阅报销刚需） |
| 类型 | 全栈（Rust SQLite 聚合 + 本机外部日志只读扫描 + 订阅配置持久化 + React 仪表盘） |
| 依赖 | `main`（已合入 WP-80；可与 WP-81 并行开发，共享注册/词典文件采用末尾追加避免冲突） |
| 契约变更 | **兼容追加 `v1.21`**（新增用量统计与订阅配置 DTO 及 4 个 IPC 命令，零 SQLite 表结构迁移） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖；图表采用纯轻量 SVG + `tokens.css` token 绘制，图标使用已有 `lucide-react`） |
| 分支 | `wp/82-usage-analytics-dashboard` |
| Worktree | `d:\proj\Braid-wp82` |

## 背景与目标

用户需要定期向公司报销大模型订阅费用（如 ChatGPT Plus/Pro、Google AI Pro/Ultra、OpenCode / API 套餐等），报销流程需要附上清晰、可信的大模型使用量截图与周期汇总。

本工作包交付完整的 **用量统计与订阅周期报销仪表盘（Usage Analytics & Reimbursement Dashboard）**，解决三项核心诉求：

1. **自动采集与汇总各 Agent 的模型用量（零凭据读取）**：
   - **层 1（Braid SQLite 全量轮次统计）**：直接聚合本地 `braid.db` 中的 `turns`、`events`（含 `turnCompleted`、`sessionStarted`、`modelChanged`）、`tasks` 与 `workspaces`，离线毫秒级算出各 Provider、各模型、各项目、按本地自然日的 Token（总输入/缓存/输出/推理）、缓存命中率、活跃天数与轮次，覆盖本地及 SSH 远程 Agent 以及所有已导入同步会话。
   - **层 2（本机外部 Agent 历史日志只读扫描 + 自动去重）**：当用户开启「含本机外部 Agent 记录」（默认开启）时，额外以严格只读方式扫描 OpenCode 本地库（`opencode.db`，`SQLITE_OPEN_READ_ONLY`）、Codex 本地会话日志（`~/.codex/sessions/**/*.jsonl`）与 Pi 本地会话日志（`~/.pi/agent/sessions/**/*.jsonl`），通过 `session_id` 与 Braid SQLite 已有 `provider_session_id`（兼容剥离 `desktop:` 前缀）精确去重，避免重复统计；严禁读取任何凭据文件。
   - **层 3（官方实时订阅额度联动）**：复用已有 `api.providerUsage(providerId)`，在仪表盘内支持一键同步 Antigravity（`agy`）、Codex（`codex`）及 SSH 远端同类的官方实时配额条，并联动展示到对应订阅卡片中。
2. **自定义配置每个订阅的计费周期与周期用量**：
   - 支持增删改查多个自定义订阅方案（持久化于 SQLite `settings` 表独立 key `"usage_subscriptions"`，零迁移）：订阅名称、关联 Provider（支持一键勾选「含 SSH 同类远程 Agent」）、可选模型关键词过滤、计费周期（按月/按季/按年/按周/自定义天数 + 账单起始日/基准日）、订阅费用与币种（USD / CNY / EUR 等）、可选周期 Token 额度或轮次额度，以及可选手动补充网页端用量（手动百分比 / 手动追加 Token / 备注）。
   - 自动依据所选参考日期（如「本月」或「上月」）计算每个订阅各自的独立账单起止周期，自动统计该周期内的真实消耗、进度条与等效单位成本（如 `$x.xx / 1M tokens`）。
3. **公司报销友好视图与一键导出**：
   - 快捷时间范围预设：`本月`、`上月`（报销上月账单高频场景）、`近 7 天`、`近 30 天`、`自定义起止日期`。
   - **报销截图模式（Clean Snapshot Mode）**：一键隐藏编辑/删除/配置等干扰按钮，自动收起无关操作杂项，呈现结构工整、高对比度的凭证抬头（统计周期、生成时间、可选本地报销备注/说明、费用与总用量摘要）+ 订阅周期卡 + 每日趋势图 + 模型与项目明细，深浅双主题均适合直接截图贴入报销单。
   - 一键 **复制报销摘要（Markdown）** 与 **导出 CSV 明细**。

## 负责范围

### 协议与持久化（兼容追加 `v1.21`，零迁移）
- `docs/contracts/CHANGELOG.md`（末尾追加 `v1.21 · WP-82`）
- `crates/braid-protocol/src/ipc.rs`、`crates/braid-protocol/src/lib.rs`、`crates/braid-protocol/src/bin/export-types.rs`
- `packages/protocol-ts/src/generated/*`（执行 `pnpm gen:types` 自动生成）
- `crates/braid-store/src/analytics.rs`（新增：Braid SQLite 轮次与模型归因查询）
- `crates/braid-store/src/subscriptions.rs`（新增：`"usage_subscriptions"` CRUD 持久化，参照 `custom_acp.rs`）
- `crates/braid-store/src/lib.rs`（挂载 `analytics` 与 `subscriptions`）

### Core 与 Tauri IPC
- `crates/braid-core/src/usage_analytics.rs`（新增：账单周期计算、OpenCode/Codex/Pi 只读日志扫描与去重、多维度汇总）
- `crates/braid-core/src/lib.rs`、`crates/braid-core/src/core.rs`（末尾追加 `usage_analytics`、`usage_subscription_list/save/delete`）
- `apps/desktop/src-tauri/src/commands/usage.rs`（新增 Tauri 命令）
- `apps/desktop/src-tauri/src/commands/mod.rs`（末尾注册 4 个命令）

### 前端 Store、IPC、导航与仪表盘 UI
- `apps/desktop/src/lib/ipc/types.ts`、`apps/desktop/src/lib/ipc/tauri.ts`、`apps/desktop/src/lib/ipc/mock.ts`（末尾追加 4 个方法及丰富拟真 mock 数据）
- `apps/desktop/src/stores/ui.ts`（`View` 增加 `"usage"`，补充导航快捷方法）
- `apps/desktop/src/stores/usage-analytics.ts`（新增：report + subscriptions 状态管理）
- `apps/desktop/src/app/AppShell.tsx`（左侧图标栏增 `BarChart3` 入口、命令面板注册 `usage.open`、`view === "usage"` 路由渲染）
- `apps/desktop/src/features/usage/ProviderUsageIndicator.tsx`（弹窗底部新增「查看完整用量仪表盘」跳转入口）
- `apps/desktop/src/features/usage/UsageDashboardView.tsx`（新增：主仪表盘、SVG 每日堆叠趋势图、订阅卡片网格、模型/项目明细表、报销截图模式、Markdown 复制与 CSV 导出）
- `apps/desktop/src/features/usage/SubscriptionDialog.tsx`（新增：订阅新增/编辑弹窗 + 常见 Agent 一键预设）
- `apps/desktop/src/features/usage/usage-dashboard.css`（新增：仪表盘与截图模式样式，仅用 `tokens.css` 已有 token）
- `apps/desktop/src/features/usage/UsageDashboardView.test.tsx`（新增：仪表盘交互、订阅 CRUD、报销截图模式与导出单测）
- `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`（末尾追加 `usage.dashboard.*` 与 `nav.usage` 双语词条）

### 红线（不得修改）
- **与 WP-81 严格隔离**：严禁修改 `ConversationView.tsx`、`stores/transcript.ts`、`crates/braid-git/src/ssh.rs`、`RemoteWorkspaceDialog.tsx`、`settings.css`、`commands/ssh.rs`；在共享注册/词典文件（`CHANGELOG.md`、`core.rs`、`commands/mod.rs`、`lib/ipc/*`、`i18n/*`）仅在末尾做干净追加；
- 严禁修改 `capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；零 SQLite 迁移；零新增 npm / Cargo 依赖；
- 严禁读取或打印任何外部 Agent 凭据文件（如 `auth.json`、`oauth_creds.json`、`.env`、`.ssh/*`）；
- Rust 常规测试不得读取开发者真实家目录（外部日志扫描器必须支持显式注入根目录，使用 `tempfile::tempdir()` 构造测试夹具）；
- 严格通过 `i18n.test.ts` 与 `a11y.test.tsx` 全部门禁；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 协议 DTO 与 IPC 命令（`v1.21`）

在 `crates/braid-protocol/src/ipc.rs` 兼容追加并导出到 `@braid/protocol-ts`：
- `SubscriptionBillingCycle`：`Monthly | Quarterly | Yearly | Weekly | CustomDays`
- `UsageSubscription`：`id`, `name`, `providers: Vec<String>`, `include_remote: bool`（默认 `true`）, `model_patterns: Vec<String>`（默认空）, `billing_cycle`, `cycle_anchor_day: u32`（`1..=31` 或周 `1..=7`）, `custom_cycle_days: Option<u32>`, `cycle_anchor_date: Option<String>`（`YYYY-MM-DD`）, `fee_amount: Option<f64>`, `currency: String`（默认 `"USD"`）, `token_quota: Option<u64>`, `turn_quota: Option<u64>`, `manual_used_percent: Option<f32>`, `manual_used_tokens: Option<u64>`, `manual_note: Option<String>`, `manual_updated_at: Option<i64>`, `enabled: bool`（默认 `true`）
- `UsageAnalyticsQuery`：`from_ms: Option<i64>`, `to_ms: Option<i64>`, `tz_offset_minutes: i32`, `include_external_logs: bool`（默认 `true`）, `merge_remote_providers: bool`（默认 `true`）, `provider_filter: Option<String>`, `workspace_id: Option<WorkspaceId>`
- `UsageTotals`：`input_tokens`, `cached_tokens`, `output_tokens`, `reasoning_tokens`, `total_tokens`（`input_tokens + output_tokens`，沿用 Braid 既有口径：`input_tokens` 为含缓存总输入）, `turn_count`, `task_count`, `active_days: u32`, `total_duration_ms`
- `UsageSourceSummary`：`source`, `turn_count`, `session_count`, `total_tokens`, `deduplicated_sessions`
- `UsageProviderBreakdown`、`UsageModelBreakdown`、`UsageWorkspaceBreakdown`、`UsageDailyPoint`（含 `date: "YYYY-MM-DD"` 与 `by_provider: BTreeMap<String, u64>`）、`SubscriptionUsageSummary`（含该订阅自身计费周期起止日期/时间戳、`auto_totals`、`effective_total_tokens`、`quota_used_percent`、`matched_models`）、`UsageAnalyticsReport`
- 4 个 IPC 命令：
  - `usage_analytics(query: UsageAnalyticsQuery) -> UsageAnalyticsReport`（TS：`usageAnalytics`）
  - `usage_subscription_list() -> Vec<UsageSubscription>`（TS：`usageSubscriptionList`）
  - `usage_subscription_save(subscription: UsageSubscription) -> UsageSubscription`（TS：`usageSubscriptionSave`）
  - `usage_subscription_delete(id: String) -> ()`（TS：`usageSubscriptionDelete`）

### 2. SQLite 轮次聚合与订阅持久化（`crates/braid-store`）

1. **`analytics.rs`**：
   - 查询所有任务元数据（`id`, `workspace_id`, `workspace_name`, `provider`, `model`, `provider_session_id`）及落入或参与订阅周期统计的轮次记录：
     - 从 `turns` 表取 `(id, task_id, started_at, ended_at, usage_json)`；
     - 结合 `events` 表中的 `turnCompleted`（补充 `duration_ms` 与若 `turns.usage_json` 为空时的回退 `usage`）以及 `sessionStarted` / `modelChanged` 序列号，为每一轮精准归因当轮实际使用的 `model`（若无事件记录则回退 `tasks.model`，仍空则 `"unknown"`）；
     - 同步返回 Braid SQLite 中已存在的 `(provider, provider_session_id)` 集合供外部日志去重。
2. **`subscriptions.rs`**：
   - 参照 `custom_acp.rs` 在 `settings` 表独立 key `"usage_subscriptions"` 读写 `Vec<UsageSubscription>`；
   - `save` 校验必填名称、有效 `cycle_anchor_day`（月/季/年 `1..=31`，周 `1..=7`）、`custom_cycle_days >= 1`、`fee_amount >= 0`、`manual_used_percent` 在 `0.0..=100.0`；若 `id` 为空则自动生成 ULID。

### 3. 外部 Agent 本机日志只读扫描、去重与账单周期计算（`crates/braid-core/src/usage_analytics.rs`）

1. **账单周期引擎**：
   - 依据 `tz_offset_minutes` 与参考时间点（优先使用 `query.to_ms` 前一毫秒，未指定则取当前时间）精准推算每个订阅的本地自然日计费周期 `[cycle_start_ms, cycle_end_ms]`：
     - `Monthly`：例如锚定日 `15`，若参考日期为 `2026-12-10` 则当期为 `2026-11-15 00:00 ~ 2026-12-14 23:59:59.999`；锚定日 `31` 遇 2 月自动夹紧为 `28/29` 日；
     - `Quarterly` / `Yearly` / `Weekly`（`1=周一..7=周日`） / `CustomDays`（按 `cycle_anchor_date` 每 `N` 天滚动）均有精确边界单测。
   - 当用户切到「上月」等历史区间时，每张订阅卡也自动切换到对应历史区间所在的账单周期，直接满足补报上月账单需求。
2. **只读外部日志扫描（默认开启，可切换关闭；失败静默降级绝不阻塞报告）**：
   - **OpenCode**（`opencode.db`，`SQLITE_OPEN_READ_ONLY` + `75ms` busy timeout）：读取 `message` 表已完成的 `assistant` 记录（`session_id`, `time_created`, `modelID`, `tokens.input/output/cache.read/cache.write/reasoning`），归一化 `input = raw_input + cache_read + cache_write`；跳过已在 Braid 中的 `session_id` 并计入 `deduplicated_sessions`。
   - **Codex**（`~/.codex/sessions/**/*.jsonl`）：单遍流式读取，提取 `session_meta.payload.id`、`turn_context.payload.model` 与 `token_count` 增量（优先取 `last_token_usage` 或对单调 `total_token_usage` 做相邻差分，防止重复累计）；跳过已在 Braid 中的 `session_id`。
   - **Pi Agent**（`~/.pi/agent/sessions/**/*.jsonl`）：单遍流式读取，提取 session `id` 与 assistant 消息中的 `model`、`usage`（`input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`）及时间戳；跳过已在 Braid 中的 `session_id`。
   - **Provider 归并规则**：当 `merge_remote_providers == true` 时，`ssh:<host>:agy` 归入 `agy`、`ssh:<host>:codex` 归入 `codex`（方便按订阅合并统计）；为 `false` 时保留独立 `ssh:<host>:*` 拆分视图。
   - **订阅匹配规则**：空 `providers` 匹配全部；`include_remote == true` 时 `"agy"` 自动匹配 `"ssh:*:agy"`、`"codex"` 自动匹配 `"ssh:*:codex"`；若配置了 `model_patterns`，按大小写不敏感子串过滤模型。

### 4. 前端仪表盘与报销截图模式（`apps/desktop/src/features/usage/`）

1. **导航入口**：
   - 左侧 `AppIconRail` 新增 `BarChart3` 图标按钮（在 `Schedules` 下方、`Approvals` 上方），Tooltip 为 `用量统计` / `Usage Analytics`；
   - 左下角 `AccountQuotaRing` 弹窗底部新增快捷按钮 `查看完整用量仪表盘`；
   - 命令面板注册 `usage.open`。
2. **顶部筛选与操作条**：
   - 时间范围快切：`本月`、`上月`、`近 7 天`、`近 30 天`、`自定义`（起止日期选择器）；
   - 复选/开关：`含本机外部日志`、`合并 SSH 同类 Agent`；
   - 操作按钮：`同步实时额度`、`添加订阅`、`复制报销摘要`（生成工整 Markdown 表格并 toast 提示）、`导出 CSV`、`报销截图模式`开关。
3. **仪表盘主体（纯 `tokens.css` token，深浅双主题均清晰）**：
   - **报销凭证抬头（报销截图模式突出显示，常规模式也可填写）**：展示统计周期、生成时间、数据口径说明，以及可选的本地报销说明输入（如「2026 年 11 月 AI 编程工具订阅报销凭证」，仅保存于 `localStorage`）；开启「报销截图模式」后隐藏订阅卡片的编辑/删除按钮与顶部杂项控件，保留退出截图模式按钮与干净版面。
   - **4 张核心 KPI 卡片**：总 Token 消耗（副标题标明输入 / 缓存 / 输出）、缓存命中率、完成轮次与活跃天数、当前启用订阅周期费用汇总（多币种分项清晰列出）。
   - **订阅周期用量卡片网格**：每张卡展示订阅名称、周期日期区间（如 `2026-11-15 ~ 2026-12-14`）、费用与周期标签、本周期自动统计 Token / 轮次 / 活跃天数、若有 `tokenQuota` / `turnQuota` / `manualUsedPercent` 则显示对应进度条与占比、若关联 Provider 已有实时官方配额快照（`useProvidersStore.usage`）则内联显示实时配额进度条、若填了手动补充 Token 或备注则清晰标注「含手动补充」；未配置订阅时展示友好引导与一键预设快捷入口（Antigravity、Codex、OpenCode、Pi、自定义）。
   - **每日用量趋势图（纯 SVG）**：按本地自然日绘制各 Provider 堆叠柱状图 + Provider 图例 + 悬停 Tooltip（当日日期、总 Token、分 Agent Token 与轮次），零第三方重图表库。
   - **模型分布明细表 & 项目使用分布表**：按总 Token 降序排列，显示占比条、输入/缓存/输出/总 Token、缓存命中率、轮次；底部附透明的数据来源脚注（列明 Braid 本地库与各外部日志的贡献轮次与去重会话数）。
4. **订阅配置弹窗（`SubscriptionDialog.tsx`）**：
   - 顶部一键预设（Antigravity / Codex / OpenCode / Pi / 自定义）；
   - 支持编辑名称、费用与币种、计费周期类型与锚定日/基准日、多选关联 Agent（含「包含 SSH 远程同类 Agent」开关）、可选模型关键词过滤、可选周期 Token 额度 / 轮次额度、以及可选「手动补充周期用量」（手动百分比、手动追加 Token、备注说明，用于补齐官网网页端用量）。

## 验收标准

1. **Rust 单测与集成测**：
   - `crates/braid-store` 单测：验证 `analytics` 正确聚合多任务/多轮次 `TokenUsage`、按 `ModelChanged` 精准归因模型、以及 `subscriptions` 增删改查与字段校验；
   - `crates/braid-core` 单测（`usage_analytics.rs`）：验证月/季/年/周/自定义天账单周期（含月末 2 月夹紧与本地时区偏移）、OpenCode SQLite / Codex JSONL / Pi JSONL 三类只读扫描与 `session_id`（含 `desktop:` 前缀）精确去重、以及 `merge_remote_providers` 与 `SubscriptionUsageSummary` 独立周期汇总；
   - `pnpm --filter @braid/protocol-ts check:types` 通过（`export-types` 同步生成无漂移）。
2. **前端 Vitest 单测（`UsageDashboardView.test.tsx`、`i18n.test.ts`、`a11y.test.tsx`）**：
   - 渲染仪表盘验证 KPI 汇总、每日趋势 SVG、模型/项目明细、数据源脚注、时间范围切换（本月/上月）与「含本机外部日志 / 合并 SSH」切换触发重查；
   - 订阅增删改查完整流程（预设填充 → 保存 → 卡片展示周期进度条 → 编辑手动补充用量 → 删除）；
   - 「报销截图模式」切换隐藏编辑/删除按钮并展示凭证抬头；「复制报销摘要」输出包含周期、订阅费用、Token 汇总与模型明细的 Markdown；
   - `i18n.test.ts` 与 `a11y.test.tsx` 全部通过（中英文零遗漏硬编码中文）。
3. **Edge 实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 4 张清晰截图保存至 `docs/handoff/assets/wp82-*.png`：
     1. 深色主题用量统计仪表盘全貌（KPI、订阅周期卡、每日堆叠柱状图、模型/项目明细）；
     2. 浅色主题「报销截图模式」视图（干净无干扰按钮，适合直接附入公司报销单）；
     3. 「新增/编辑订阅」配置弹窗（含预设与周期/手动补充配置）；
     4. 英文态仪表盘验证截图（或左下角额度弹窗跳转入口）。
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-82.md`。
