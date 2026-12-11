# WP-92：用量统计页去报销化与订阅额度周期台账

- **分支**：`wp/92-usage-quota-cycles`
- **工作区**：`d:\proj\Braid-wp92`
- **契约版本**：`v1.26`（向后兼容追加；**预留 `v1.25` 给 WP-88**，零 SQLite 迁移，零新增 Cargo / npm 依赖）
- **并行隔离**：与 `WP-89`（Ubuntu 原生 Android）、`WP-91`（全 Agent 交互式问卷）100% 零文件交集；与 `WP-88`（远控设置页）在全部业务目录零交集，公共注册点严格按本卡约定局部追加。

---

## 1. 背景与目标

WP-82 上线了用量统计页，但页面整体被包装成了「公司订阅报销凭证」（含报销凭证框、报销截图模式、报销说明、周期费用汇总），并不符合通用桌面开发工具的定位。

用户实际需要的是**纯粹、直观的用量与订阅额度周期追踪**：
1. **彻底移除报销相关 UI 与文案**：不再出现「报销 / 报销凭证 / 报销截图模式 / 报销说明 / 复制报销摘要 / 启用订阅周期费用」等报销语境，回归纯净的「用量统计与额度周期」（Usage & Quota Cycles）。
2. **订阅额度周期台账（核心功能）**：支持录入与管理某个订阅在每个额度周期内的**使用率百分比**与 **Token 信息**（含总 Tokens 与可选有效成本 Tokens），分为「**当前额度周期**」和「**历史周期**」两张清晰表格：
   - **当前额度周期**：展示供应商、账号、周期标（如 `5h` / `周` / `月`）、周期区间、总 Tokens、额度成本、SVG 环形使用率进度图（如 `95%`）、重置时间与倒计时，以及快捷编辑/归档结算操作。
   - **历史周期**：记录已结束或手动补录的各期额度使用情况，包含结束时间与原因徽章（`自然刷新` / `提前重置` / `订阅结束` / `手动归档`），支持按订阅与原因筛选、分页查看、随时手动新增/编辑/删除。
   - **录入超顺手**：弹出「录入 / 编辑额度周期」弹窗，用户既可以纯手填使用率百分比与 Token，也可以一键「从本地日志填充该区间 Token」（复用 Braid 本地库 + 外部日志去重聚合自动计算总 Token 与非缓存额度成本 Token）或一键带入关联 Provider 的实时额度百分比，填完后仍可自由手工微调。
3. **保留全局趋势与分布分析**：继续保留全局时间筛选（本月 / 上月 / 近 7 天 / 近 30 天 / 自定义）、外部日志/合并 SSH 开关、顶部 4 张核心 KPI、每日 Token 堆叠趋势图、模型分布明细、项目使用分布、数据来源说明，以及纯净的「复制统计摘要」和「导出 CSV」。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **协议与契约（兼容追加 `v1.26`）**：
  - `crates/braid-protocol/src/ipc.rs`（仅扩展 `SubscriptionBillingCycle` / `UsageSubscription` 末尾可选字段，并在文件末尾追加 `UsageCycleStatus`、`UsageCycleRecord`、`UsageCycleTokenEstimateQuery` 与单测）
  - `crates/braid-protocol/src/bin/export-types.rs`（追加导出新类型）
  - `packages/protocol-ts/src/generated/**`（通过 `pnpm gen:types` 自动生成）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `## v1.26 · ... · WP-92（兼容追加）`，**严禁使用 `v1.25`**）
- **存储层（零 SQLite 迁移）**：
  - `crates/braid-store/src/lib.rs`（导出 `UsageCycles` 与 `Store::usage_cycles()`）
  - `crates/braid-store/src/subscriptions.rs`（兼容规范化 `account_label`、`cycle_short_label`、`custom_cycle_hours` 与 `CustomHours`；可复用内部 `generate_ulid` 给 `usage_cycles.rs`）
  - `crates/braid-store/src/usage_cycles.rs`（新增：基于现有 `settings` 表独立 key `"usage_cycle_records"` 持久化 `Vec<UsageCycleRecord>`，含完整校验与单测）
- **核心汇总层**：
  - `crates/braid-core/src/usage_analytics.rs`（补齐 `CustomHours` 周期计算 + 新增 `list_usage_cycles`、`save_usage_cycle`、`delete_usage_cycle`、`estimate_usage_cycle_tokens` 及单测）
  - `crates/braid-core/src/core.rs`（在既有 `usage_subscription_*` 方法紧邻处追加 4 个 `usage_cycle_*` 门面方法）
- **Tauri 命令桥接**：
  - `apps/desktop/src-tauri/src/commands/usage.rs`（追加 4 个 `usage_cycle_*` 命令）
  - `apps/desktop/src-tauri/src/commands/mod.rs`（在既有 `usage::usage_subscription_*` 注册行紧邻处追加 4 行 `usage::usage_cycle_*`）
- **前端 IPC / Store / UI / i18n / 测试**：
  - `apps/desktop/src/lib/ipc/types.ts`（在 `usageSubscription*` 紧邻处追加 4 个 `usageCycle*` 方法签名）
  - `apps/desktop/src/lib/ipc/tauri.ts`（在 `usageSubscription*` 紧邻处追加 4 个 `invoke("usage_cycle_*", ...)`）
  - `apps/desktop/src/lib/ipc/mock.ts`（在 usage 区块追加 4 个 `usageCycle*` mock 实现及丰富的默认订阅/当前周期/历史周期演示种子数据）
  - `apps/desktop/src/stores/usage-analytics.ts`（增加 `cycles` 状态与 `loadCycles`、`saveCycle`、`deleteCycle`、`estimateCycleTokens` 方法）
  - `apps/desktop/src/features/usage/**`（重构 `UsageDashboardView.tsx`、`SubscriptionDialog.tsx`、`usage-dashboard.css`、`UsageDashboardView.test.tsx`，新增 `QuotaUsageDonut.tsx`、`QuotaCycleDialog.tsx` 等组件）
  - `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`、`apps/desktop/src/i18n/search-keywords.ts`（仅改写与追加 WP-82/WP-92 `usage.*` 与 `command.usageOpen` 区块词条，不动文件末尾其他功能词条）
- **交接与截图证据**：
  - `docs/handoff/WP-92.md`
  - `docs/handoff/assets/wp92-*.png`（至少 3 张 Edge 实机验收截图）

### 严格禁止修改的文件
- `docs/STATUS.md`（由合并者统一更新）
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`（零新增依赖）
- `apps/desktop/src/styles/tokens.css`（严格复用既有主题 token）
- `apps/desktop/src-tauri/capabilities/main.json`
- `crates/braid-server/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`、`apps/android/**`
- `apps/desktop/src/features/settings/**`、`apps/desktop/src/features/composer/**`、`apps/desktop/src/features/conversation/**`

---

## 3. 详细设计与实现要求

### 3.1 协议契约 `v1.26`（严格向后兼容）

1. **`SubscriptionBillingCycle`**（`crates/braid-protocol/src/ipc.rs`）：
   - 保留既有 `Monthly | Quarterly | Yearly | Weekly | CustomDays` 全部不变，末尾追加 `CustomHours`（用于 5 小时 / 24 小时等高频额度窗口）。
2. **`UsageSubscription`**：
   - **严禁删除或重命名任何既有字段**（`fee_amount`、`currency`、`manual_*` 全部保持反序列化兼容，确保旧用户数据库零迁移无缝加载）。
   - 末尾兼容追加 3 个可选字段（均带 `#[serde(default, skip_serializing_if = "Option::is_none")]` 与 `#[ts(optional = nullable)]`）：
     - `account_label: Option<String>`：账号标识（如 `chatgpt1`、`personal`）。
     - `cycle_short_label: Option<String>`：周期短标（如 `5h`、`周`、`月`；缺省由前端按周期自动显示）。
     - `custom_cycle_hours: Option<u32>`：`billing_cycle == CustomHours` 时的小时数（如 `5`）。
3. **新增额度周期记录 DTO**（全部 `#[serde(rename_all = "camelCase")]` + `TS`）：
   ```rust
   /// Lifecycle / close reason of a tracked subscription quota cycle record.
   #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
   #[serde(rename_all = "camelCase")]
   pub enum UsageCycleStatus {
       #[default]
       Active,
       NaturalRefresh,
       EarlyReset,
       SubscriptionEnded,
       Manual,
   }

   /// One quota-cycle usage snapshot (current or archived) for a subscription/account.
   #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
   #[serde(rename_all = "camelCase")]
   pub struct UsageCycleRecord {
       pub id: String,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub subscription_id: Option<String>,
       pub provider_label: String,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub account_label: Option<String>,
       pub cycle_label: String,
       pub period_start_ms: i64,
       pub period_end_ms: i64,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub used_percent: Option<f32>,
       #[serde(default)]
       pub tokens_total: u64,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub tokens_effective: Option<u64>,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub tokens_input: Option<u64>,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub tokens_cached: Option<u64>,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub tokens_output: Option<u64>,
       #[serde(default)]
       pub status: UsageCycleStatus,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub ended_at_ms: Option<i64>,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       #[ts(optional = nullable)]
       pub note: Option<String>,
       #[serde(default)]
       pub created_at: i64,
       #[serde(default)]
       pub updated_at: i64,
   }

   /// Query parameters for estimating local deduplicated tokens inside a custom cycle window.
   #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
   #[serde(rename_all = "camelCase")]
   pub struct UsageCycleTokenEstimateQuery {
       pub subscription_id: String,
       pub from_ms: i64,
       pub to_ms: i64,
       #[serde(default = "default_true")]
       pub include_external_logs: bool,
   }
   ```
4. **新增 4 个 IPC 命令**：
   - `usage_cycle_list(subscription_id: Option<String>) -> Vec<UsageCycleRecord>`（TS：`usageCycleList(subscriptionId?: string | null)`）
   - `usage_cycle_save(record: UsageCycleRecord) -> UsageCycleRecord`（TS：`usageCycleSave(record)`）
   - `usage_cycle_delete(id: String) -> ()`（TS：`usageCycleDelete(id)`）
   - `usage_cycle_estimate_tokens(query: UsageCycleTokenEstimateQuery) -> UsageTotals`（TS：`usageCycleEstimateTokens(query)`）

### 3.2 存储与核心聚合要求

1. **`crates/braid-store/src/usage_cycles.rs`**：
   - 存储在既有 `settings` 表，key 为 `"usage_cycle_records"`，独立于 `"usage_subscriptions"` 与用户偏好设置，零 SQLite schema 迁移。
   - `save` 规范化与校验：
     - `provider_label` 去除首尾空白后不能为空；
     - `cycle_label` 去除首尾空白后若为空回退为 `"周期"`（或前端默认传入）；
     - `period_end_ms < period_start_ms` 拒绝并返回 `StoreError::InvalidInput`；
     - `used_percent` 若为 `Some(p)`，必须有限且 `0.0..=100.0`，否则返回 `StoreError::InvalidInput`；
     - `id` 为空时生成 26 位 Crockford Base32 ULID（复用 `subscriptions.rs` 的 `pub(crate) fn generate_ulid()`）；
     - 新增时自动填充 `created_at` 与 `updated_at`（若调用方传 0）；更新时保留原有 `created_at` 并刷新 `updated_at`；
     - 当 `status != UsageCycleStatus::Active` 且 `ended_at_ms.is_none()` 时，自动兜底写入 `Some(updated_at)`。
   - `list(subscription_id: Option<&str>)`：可选按 `subscription_id` 过滤，按 `period_start_ms` 降序（同起始按 `updated_at` 降序）排序返回。
2. **`crates/braid-core/src/usage_analytics.rs`**：
   - `compute_billing_cycle_window` 补齐 `SubscriptionBillingCycle::CustomHours` 分支（按 `custom_cycle_hours.unwrap_or(5).max(1)` 小时计算窗口，锚定基准日期或当日零点）。
   - 新增 `estimate_usage_cycle_tokens`（及可注入 `ExternalLogRoots` 的 `_with_roots` 测试版本）：
     - 查找对应 `UsageSubscription`（找不到返回 `NotFound`），校验 `to_ms >= from_ms`；
     - 复用现有 Braid SQLite + 只读外部日志去重扫描逻辑，只纳入 `[from_ms, to_ms]` 内且命中该订阅 `providers` / `include_remote` / `model_patterns` 的记录，汇总返回 `UsageTotals`（前端据此计算 `tokensTotal = totals.totalTokens`、`tokensEffective = Math.max(0, totals.inputTokens - totals.cachedTokens) + totals.outputTokens`）。
   - 安全边界保持不变：外部日志只读，严禁触碰任何凭据文件。

### 3.3 前端 UI 改造与去报销化

1. **彻底移除报销概念**：
   - 移除 `VOUCHER_NOTE_STORAGE_KEY`、`voucherNote`、`snapshotMode`、整块 `usage-voucher-frame`（`AI 编程工具订阅与用量报销凭证` 与 `报销说明` 输入框）以及顶栏「报销截图模式」按钮。
   - 重命名导出的 Markdown 汇总函数为 `buildUsageSummaryMarkdown`（不再含报销字样，汇总全局总览 + 当前/历史订阅额度周期表 + 模型分布 + 项目分布 + 数据来源）。
   - 同步清理 `zh-CN.ts`、`en.ts`、`search-keywords.ts` 中所有「报销 / reimbursement / voucher」文案与搜索词，确保全局 `git grep -i "报销\|reimburse\|voucher" apps/desktop/src/` 在前端业务代码中清零。
   - 顶栏按钮收敛为简洁 5 个：`同步实时额度`、`+ 录入周期`、`+ 添加订阅`、`复制统计摘要`、`导出 CSV`。
   - 第 4 张 KPI 卡片从「启用订阅周期费用」改为「**追踪订阅与周期**」（显示已启用订阅数 + 当前活跃周期数 / 已归档历史周期数）。

2. **SVG 使用率圆环组件 `QuotaUsageDonut.tsx`**：
   - 简洁紧凑的环形进度图（36–40px），使用 `tokens.css` 语义颜色变量（严禁硬编码裸色值）：
     - 剩余弧段与已用弧段高对比度区分（`< 60%` 用 `var(--success)`、`60% ~ 84%` 用 `var(--warning)`、`>= 85%` 用 `var(--danger)`，底轨用 `var(--border-subtle)` 或低饱和度对应轨色）；
     - 圆环中心使用 `tabular-nums` 显示整数百分比（如 `95%`、`81%`、`50%`、`14%`），未填使用率时显示 `—`；
     - 附带无障碍 `role="img"` 与 `aria-label`（中英文双语，如 `使用率 95%` / `Usage 95%`）。

3. **「当前额度周期」区块（主推核心，参考图 2 上半区）**：
   - 区块顶部含标题「当前额度周期」、订阅管理 chips/按钮（可展开/快捷编辑或删除已配置订阅）与「+ 录入周期」按钮。
   - 表格列：
     - `供应商`（供应商/订阅名称 + 可选 Agent 圆点）
     - `账号`（如 `chatgpt1`，为空显示 `—`）
     - `名称`（小圆胶囊徽章，如 `周`、`5h`、`月`）
     - `周期区间`（`YYYY/M/D HH:mm → YYYY/M/D HH:mm`，等宽数字）
     - `TOKENS`（千分位完整数字，如 `27,879,525`；悬停提示输入/缓存/输出明细或简写）
     - `额度成本`（有效/非缓存 Token，如 `7,718,117`；为空显示 `—`）
     - `使用率`（`QuotaUsageDonut` 圆环）
     - `重置`（主行 `重置: YYYY/M/D HH:mm`，次行倒计时如 `3d 3h 后重置` / `5h 12m 后重置` / `已到期`）
     - `操作`：
       - **编辑**（打开 `QuotaCycleDialog` 快速修改使用率 `%` / Token / 区间）
       - **归档到历史**（快捷操作弹窗或下拉菜单，选择归档原因：`自然刷新` / `提前重置` / `订阅结束`，可选勾选「归档后顺便开启下一个周期」，自动把当前记录转为历史并创建下一期初始记录）
       - **删除**
   - 当存在实时额度数据（点击「同步实时额度」后），如果当前活跃周期绑定了该订阅对应的 Provider 且存在匹配的额度窗口，提供显式的一键「同步当前使用率」动作或更新提示，绝不静默覆盖用户刚手填的数值。
   - 空态（尚无活跃周期）：若已有订阅，列出快捷「为 `<订阅名>` 录入当前周期」按钮；若尚无订阅，给出简洁引导与「+ 录入周期」「+ 添加订阅」按钮（完全不提报销）。

4. **「历史周期」区块（参考图 2 下半区）**：
   - 标题：`历史周期`
   - 说明文案：`记录已结束或手动归档的额度周期：到期切换记为自然刷新，未到期重置记为提前重置，订阅停用记为订阅结束。`
   - 筛选与操作栏：按供应商/订阅筛选 + 按原因筛选（全部 / 自然刷新 / 提前重置 / 订阅结束 / 手动归档） + 「+ 补录历史周期」按钮。
   - 表格列：`供应商`、`账号`、`名称`、`周期区间`、`TOKENS`、`额度成本`、`使用率`（`QuotaUsageDonut` 圆环）、`结束时间`、`原因`（语义胶囊徽章：`自然刷新` 绿、`提前重置` 橙、`订阅结束` 灰、`手动归档` 蓝）、`操作`（编辑 / 删除）。
   - 分页条：底部显示 `第 X / Y 页 · 显示 A-B 条，共 N 条`，支持每页 `10 / 20 / 50 条` 切换与 `首页 / 上一页 / 下一页 / 末页` 按钮。

5. **「录入 / 编辑额度周期」弹窗 `QuotaCycleDialog.tsx`**：
   - 表单简洁直接，一次就能录完一条周期记录：
     - **关联订阅**（可选下拉：选择已有订阅自动填充供应商名、账号、周期标与推荐起止时间；或选「不关联订阅 / 自定义」）
     - **供应商名称**（必填）、**账号**（可选）、**周期名称**（快捷选项 `5h` / `周` / `月` + 自由输入）
     - **周期开始时间** 与 **周期结束 / 重置时间**（`datetime-local` 输入，并提供快捷跨度按钮 `+5h` / `+7d` / `+30d` 根据开始时间一键计算结束时间）
     - **使用率 `%`**（`0–100` 数值输入，旁侧实时渲染 `QuotaUsageDonut` 预览圆环）
     - **总 Tokens**（支持输入纯数字 `27879525` 或简写 `27.88M` / `533K`，实时显示解析后的千分位数字）
     - **额度成本 Tokens**（可选，同上支持数字或 `K/M` 简写）
     - **一键辅助填充**：
       - 「从本地日志填充 Token」按钮（绑定订阅且时间区间合法时启用，调用 `api.usageCycleEstimateTokens`，自动回填总 Tokens、输入/缓存/输出分项，并将有效非缓存 Token 填入额度成本，同时允许用户继续手动修改）
       - 若关联订阅匹配到当前 Provider 实时额度窗口，显示快捷芯片按钮（如「带入实时使用率 22%」），点击即填入使用率 `%` 与对应重置时间
     - **周期状态 / 归档原因**（`当前周期` / `自然刷新` / `提前重置` / `订阅结束` / `手动归档`）；非当前周期时展示「结束时间」输入（缺省取当前时间或周期结束时间）
     - **备注**（可选）

6. **精简订阅配置弹窗 `SubscriptionDialog.tsx`**：
   - 移除「周期费用」「币种」显式表单项与报销语境，新增「**账号标识**」（可选，如 `chatgpt1`）与「**周期短标**」（如 `5h`、`周`、`月`），在周期下拉中支持 `自定义小时（如 5h）`。
   - 保留关联 Agent、含 SSH 远程同类 Agent 开关、模型关键词过滤与启用开关；预设按钮涵盖 `Codex / ChatGPT`、`Antigravity`、`Claude Code`、`OpenCode`、`Pi Agent`、`自定义`。

7. **保留既有统计区与纯净导出**：
   - 下半区继续保留「每日 Token 消耗趋势」SVG 堆叠柱状图、「模型分布明细」、「项目使用分布」、「数据来源与去重说明」。
   - 「导出 CSV」同步包含当前/历史订阅额度周期明细（无报销列）；「复制统计摘要」生成不含报销字样的干净 Markdown。

---

## 4. 验收标准

1. **协议与持久化（Rust 单测）**：
   - `braid-protocol` 单测：旧版 WP-82 `UsageSubscription` JSON（不含 `accountLabel` / `cycleShortLabel` / `customCycleHours`）100% 兼容反序列化；`UsageCycleStatus`、`UsageCycleRecord`、`UsageCycleTokenEstimateQuery` 往返与默认值测试通过；`pnpm gen:types` 输出与 `packages/protocol-ts` 同步无漂移。
   - `braid-store` 单测：`usage_cycles` CRUD、ULID 生成、字段校验（空供应商、结束早于开始、使用率越界 `<0` 或 `>100`）、按 `subscription_id` 筛选与倒序排序、非 `Active` 默认 `ended_at_ms` 填充，且完全不影响既有 `settings` 和 `usage_subscriptions`。
   - `braid-core` 单测：`CustomHours` 周期窗口计算正确；`estimate_usage_cycle_tokens_with_roots` 按精确 `[from_ms, to_ms]` 时间窗与订阅 `providers` / `model_patterns` 过滤并正确去重计算总 Token 与缓存分项。
2. **前端功能与交互（Vitest 单测）**：
   - `UsageDashboardView.test.tsx` 全面覆盖：
     - 页面彻底不存在任何「报销 / 报销凭证 / 报销截图模式 / 报销说明 / 启用订阅周期费用」文案或控件；
     - 正确渲染「当前额度周期」表与「历史周期」表、SVG 圆环 `QuotaUsageDonut`、重置倒计时、原因徽章与分页控件；
     - 完整走通「+ 录入周期」流程（选择订阅 → 点「从本地日志填充 Token」→ 手动调整使用率 `%` 与 Token → 保存后出现在当前周期表）；
     - 走通「归档到历史」（选择 `提前重置` / `自然刷新` 并勾选开启下一周期）→ 原记录进入历史周期表带对应徽章、新记录出现在当前周期表；
     - 走通历史周期按订阅/原因筛选、编辑与删除、分页切换；
     - 走通订阅管理增删改（含 `accountLabel` 与 `cycleShortLabel`）及纯净 Markdown / CSV 导出。
   - 严格通过 `i18n.test.ts`（双语键对齐 + 无硬编码扫描）与 `a11y.test.tsx`。
3. **Edge 实机视觉验收截图（`docs/handoff/assets/wp92-*.png`，至少 3 张）**：
   - `wp92-01-dark-quota-cycles.png`：深色主题下的完整用量统计页，清晰展示去报销后的顶栏/KPI、当前额度周期表（含 SVG 环形使用率、重置倒计时）与历史周期表（含多条 `提前重置` / `自然刷新` / `订阅结束` 徽章与分页条）。
   - `wp92-02-light-quota-cycles.png`：浅色主题下的当前额度周期与历史周期台账对照图，验证对比度与呼吸感。
   - `wp92-03-dark-cycle-dialog.png`：打开「录入 / 编辑额度周期」弹窗，展示实时 SVG 使用率预览圆环、Token 输入与「从本地日志填充 Token」按钮。
4. **全量门禁**：
   - `pnpm check` 全绿（Rust fmt / clippy `-D warnings` / test + TypeScript typecheck / Biome / Vitest / Vite build）。
   - 写完 `docs/handoff/WP-92.md`（按模板逐条列出验收证据与截图说明），在本分支提交，不推送、不合并、不改 `docs/STATUS.md`。
