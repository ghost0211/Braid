# WP-61：定时任务（Scheduled Tasks / Automations）

| 字段 | 值 |
|---|---|
| 编号 | WP-61 |
| 波次 | W6-D（独立会话，支持在后台与 Windows 托盘协同自动运行） |
| 依赖 | WP-54（Windows 托盘）、WP-55（模型过滤） |
| 目标分支 | `wp/61-scheduled-tasks` |
| 协议变更 | 契约 v1.9 兼容追加（新增定时任务 DTO、事件与 CRUD/立即运行 IPC 命令）+ SQLite 迁移 `0006_scheduled_tasks.sql` |

## 1. 背景与目标
Braid 现已具备 Windows 系统托盘最小化常驻能力（WP-54）与多 Agent / SSH 远程驱动能力，需要补齐像 Codex 桌面版一样的**定时任务（Scheduled Tasks）**完整闭环：
1. **双入口直达**：
   - 左侧 Dock 导航栏（`AppIconRail`）新增「定时任务」图标按钮，点击进入专属「定时任务」工作区（左栏为定时任务列表与筛选/搜索/`+ 新建任务`，右侧为「安排任务」模板页或已选定时任务的详情与运行历史）；
   - 聊天侧栏（`Sidebar`）的「新聊天」按钮正下方新增「新建任务」按钮，点击直接弹出「设置定时任务」对话框。
2. **Codex 风格体验**：
   - 空态/未选任务时展示简洁的「安排任务」首页与 6 张贴合开发/日常工作流的快捷模板卡片（点击任意卡片预填弹窗）；
   - 「设置定时任务」弹窗结构清爽：顶部多行说明输入、核心重复周期与时间卡片（每天 / 工作日 / 每周 / 每小时 / 仅一次）、可折叠「高级」配置区（启用开关、通知策略、每次运行都开启新聊天、项目工作区、Provider、模型、思考强度、审批策略）。
3. **真实 Rust 后台调度引擎**：
   - 新增 SQLite 迁移 `0006_scheduled_tasks.sql` 持久化定时任务与每次运行记录；
   - `BraidCore` 内置 Tokio 后台调度循环，零新增 Cargo 依赖（纯 Gregorian 日历算法 + 本地时区偏移计算下次触发时间戳），支持应用常驻托盘自动到期触发、单次触发防重入、复用旧会话或每次新建会话、「立即运行」手动测试与关联会话一键跳转。

## 2. 负责范围
仅修改或新增以下文件（以及对应测试、交接文档与验收截图）：
- 协议层（契约 v1.9 兼容追加，不触碰 `Settings`、`ProviderConfig`、`ExternalSessionInfo`）：
  - `crates/braid-protocol/src/ipc.rs`（末尾追加 `ScheduleRepeatKind`、`ScheduleNotifyMode`、`ScheduledTask`、`ScheduledTaskRun`、`CreateScheduleInput`、`UpdateSchedulePatch`）
  - `crates/braid-protocol/src/events.rs`（在 `CoreEvent` 追加 `ScheduleUpdated { schedule: ScheduledTask }`、`ScheduleDeleted { schedule_id: String }`，或在前端通过 `schedule_list` 与 `CoreEvent::ScheduleUpdated` 实时同步）
  - `crates/braid-protocol/src/lib.rs`、`crates/braid-protocol/src/bin/export-types.rs`
  - `packages/protocol-ts/src/generated/**`（通过 `pnpm gen:types` 生成）
  - `docs/contracts/CHANGELOG.md`（追加 v1.9 兼容记录）
- 存储层（SQLite 迁移 `0006`）：
  - `crates/braid-store/migrations/0006_scheduled_tasks.sql`（新建 `scheduled_tasks` 与 `scheduled_task_runs` 两张表及索引）
  - `crates/braid-store/src/migrations.rs`（注册 `0006` 迁移）
  - `crates/braid-store/src/schedules.rs`（新建 CRUD + 历史运行记录查询仓储与单测）
  - `crates/braid-store/src/lib.rs`（挂载 `store.schedules()`）
- 核心调度层：
  - `crates/braid-core/src/schedules.rs`（新建：纯函数日历与下次运行时间计算器 `compute_next_run_at`、后台调度器 `ScheduleRunner`、到期触发逻辑与完整离线单测）
  - `crates/braid-core/src/core.rs`（启动与停机挂载 `ScheduleRunner`，末尾暴露 `schedule_list` / `schedule_create` / `schedule_update` / `schedule_delete` / `schedule_run_now` / `schedule_runs`）
  - `crates/braid-core/src/lib.rs`
- Tauri 桥接：
  - `apps/desktop/src-tauri/src/commands/schedules.rs`（新建 Tauri 命令模块）
  - `apps/desktop/src-tauri/src/commands/mod.rs`、`apps/desktop/src-tauri/src/main.rs`（注册 6 个 `schedule_*` 命令）
  - `apps/desktop/src-tauri/src/events.rs`（转发 `CoreEvent::ScheduleUpdated` / `ScheduleDeleted` 若新增）
- 前端 IPC、Store 与界面：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（追加 6 个 `schedule*` API；mock 模式内置演示定时任务与运行记录、支持新建/编辑/启停/删除/立即运行）
  - `apps/desktop/src/stores/schedules.ts`（新建定时任务 Zustand store）
  - `apps/desktop/src/stores/ui.ts`（仅在 `View` 联合类型追加 `"schedules"`，新增 `selectedScheduleId`、`scheduleDialogOpen`、`scheduleDialogInitial`、`openSchedules`、`openCreateScheduleDialog` 等极简方法；不要触碰 `layout-prefs` 或侧栏折叠逻辑）
  - `apps/desktop/src/app/AppShell.tsx`（在 `AppIconRail` 增加「定时任务」图标按钮；当 `view === "schedules"` 时左侧切换为 `ScheduleSidebar`、主区渲染 `SchedulesView`；全局挂载 `ScheduleFormDialog` 以便从任意页面点「新建任务」直接弹出；不要触碰 `sidebarWidth`/`panelWidth`）
  - `apps/desktop/src/features/sidebar/Sidebar.tsx`（仅在顶部「新聊天」按钮正下方新增「新建任务」按钮，点击打开 `ScheduleFormDialog`；不要触碰项目组、任务行、右键菜单或底部区域，留给 WP-59）
  - `apps/desktop/src/features/schedules/**`（新建完整定时任务模块：`ScheduleSidebar.tsx`、`SchedulesView.tsx`、`ScheduleFormDialog.tsx`、`templates.ts`、`schedules.css`、`index.ts`、`schedules.test.tsx`）

### 并行隔离红线（WP-59、WP-60 同步并行开发中）
- **零新增 Cargo / npm 依赖**（严禁修改根 `Cargo.toml`、`package.json`、`pnpm-lock.yaml`、`Cargo.lock`）。
- 严禁修改 `Settings` / `ProviderConfig` / `ExternalSessionInfo` 字段、`crates/braid-store/src/settings.rs`、`crates/braid-core/src/{session.rs, worktree.rs, lifecycle.rs}`、`apps/desktop/src/features/{conversation/**, board/**, changes/**, settings/**, updater/**, composer/**}`、`apps/desktop/src/styles/{tokens.css, ui.css}`、`apps/desktop/src/components/ui/**` 与 `docs/STATUS.md`。
- 如需在 `Sidebar.tsx` 补齐「新建任务」按钮的极简样式，直接放在 `apps/desktop/src/features/schedules/schedules.css`（或复用 `.sidebar-new-chat` 同款类），避免与 WP-59 冲突 `shell.css`。

## 3. 详细需求

### 3.1 协议与 SQLite 持久化（`0006_scheduled_tasks.sql`）
- 调度规则数据结构（`crates/braid-protocol/src/ipc.rs`）：
  - `ScheduleRepeatKind`: `"daily" | "weekdays" | "weekly" | "hourly" | "intervalMinutes" | "once"`
  - `ScheduleNotifyMode`: `"all" | "important" | "silent"`（默认 `"important"`）
  - `ScheduledTask`:
    - `id: String`
    - `title: String`（留空时后端自动从 `prompt` 首行截断生成）
    - `prompt: String`
    - `workspace_id: Option<WorkspaceId>`（`None` 表示无项目自由会话）
    - `provider: Option<ProviderId>`（`None` 表示按默认可用 Provider 选择）
    - `model: Option<String>`
    - `effort: Option<Effort>`
    - `approval_policy: ApprovalPolicy`（默认 `ApprovalPolicy::Ask`）
    - `repeat_kind: ScheduleRepeatKind`
    - `time_of_day: String`（`"HH:MM"`，24 小时制，例如 `"09:00"`）
    - `days_of_week: Vec<u8>`（1=周一 … 7=周日，供 `weekly` 使用）
    - `interval_minutes: Option<u32>`（供 `hourly` / `intervalMinutes` 使用，最小 5 分钟）
    - `run_at: Option<i64>`（供 `once` 一次性任务使用的毫秒时间戳）
    - `timezone_offset_minutes: i32`（前端传入 `-new Date().getTimezoneOffset()`，例如中国时间 `+480`）
    - `enabled: bool`（默认 `true`）
    - `notify_mode: ScheduleNotifyMode`（默认 `Important`）
    - `new_chat_each_run: bool`（默认 `true`）
    - `last_task_id: Option<TaskId>`
    - `last_run_at: Option<i64>`
    - `last_run_status: Option<String>`（`"succeeded" | "failed" | "running"`）
    - `next_run_at: Option<i64>`
    - `created_at: i64`
    - `updated_at: i64`
  - `ScheduledTaskRun`: `{ id, schedule_id, task_id: Option<TaskId>, triggered_by: String ("schedule"|"manual"), status: String, error: Option<String>, started_at: i64, finished_at: Option<i64> }`
  - `CreateScheduleInput`、`UpdateSchedulePatch`（可选局部更新）
  - 6 个 IPC 命令：
    - `schedule_list() -> ScheduledTask[]`
    - `schedule_create(input: CreateScheduleInput) -> ScheduledTask`
    - `schedule_update(scheduleId: String, patch: UpdateSchedulePatch) -> ScheduledTask`
    - `schedule_delete(scheduleId: String) -> ()`
    - `schedule_run_now(scheduleId: String) -> ScheduledTaskRun`
    - `schedule_runs(scheduleId: String, limit?: number | null) -> ScheduledTaskRun[]`
- SQLite 迁移 `0006_scheduled_tasks.sql`：
  - `scheduled_tasks` 表 + `scheduled_task_runs` 表（带 `ON DELETE CASCADE` 外键与按 `(schedule_id, started_at DESC)` 索引）。

### 3.2 纯函数日历计算与后台调度引擎（`crates/braid-core/src/schedules.rs`）
- **零外部依赖精准日历计算（`compute_next_run_at(schedule, now_ms) -> Option<i64>`）**：
  - 使用 Howard Hinnant 纯整数 Gregorian 日历算法（`days_from_civil` / `civil_from_days`），结合 `timezone_offset_minutes` 将 UTC 毫秒转换为用户本地日期、星期（1=周一…7=周日）与时分秒：
    - `daily`：若今天 `time_of_day` 晚于 `now` 则取今天，否则取明天；
    - `weekdays`：跳过周六（6）与周日（7），取下一个工作日对应 `time_of_day`；
    - `weekly`：在 `days_of_week`（为空时兜底取创建当天星期）中找到严格晚于 `now` 的最近一天对应 `time_of_day`；
    - `hourly`：按 `now` 往后推 1 小时（或对齐整点/间隔）；
    - `intervalMinutes`：`now + max(5, interval_minutes) * 60_000`；
    - `once`：若 `run_at > now` 则返回 `Some(run_at)`，已执行过或已过期返回 `None`（执行完成后自动将 `enabled` 置为 `false`）。
  - 当 `enabled == false` 时 `next_run_at = None`。
- **后台 Tokio 调度循环（`ScheduleRunner`）**：
  - 随 `BraidCore` 启动（测试可通过 `BraidCore` 配置跳过或加速 tick 间隔），在 `core.shutdown()` 时通过 `CancellationToken` / `watch` 优雅停止，零泄漏。
  - 默认每 15 秒扫描一次已启用且 `next_run_at <= now_ms` 的到期任务：
    - **防重入**：先原子更新 SQLite 中该任务的 `next_run_at` 到下一周期（一次性任务置 `enabled = false, next_run_at = None`）并写入一条 `running` 态 `scheduled_task_runs` 记录，再触发实际执行；
    - **触发执行**：
      - 若 `new_chat_each_run == false` 且 `last_task_id` 对应的任务在 SQLite 中仍然存在且未归档，则调用既有 `BraidCore::task_prompt(&last_task_id, prompt)` 在原会话中继续发问；
      - 否则调用既有 `BraidCore::task_create(...)` 创建新任务并发送 `prompt`（若 `workspace_id` 为 `None` 自动使用自由会话 `__scratch__`；若 `provider` 为 `None` 选取设置默认 Provider 或首个已启用且可用 Provider），并将新任务 ID 写回 `last_task_id`；
    - **状态与通知**：更新 `last_run_at`、`last_run_status`、运行记录 `task_id`/`status`/`error`/`finished_at`；按 `notify_mode` 决定是否通过 `EventBus` 发送桌面通知（`silent` 不发通知，`important` 在失败或任务完成时发，`all` 每次触发与结果均通知）。
  - `schedule_run_now(id)` 手动触发时不改变常规 `next_run_at` 节奏，标记 `triggered_by = "manual"` 并立即返回运行记录。

### 3.3 前端入口与 Codex 风格界面（`features/schedules/**` + `AppShell.tsx` + `Sidebar.tsx`）
- **左侧 Dock 导航栏（`AppShell.tsx`）**：
  - 在「聊天」或「看板」下方增加「定时任务」图标按钮（`CalendarClock` 图标，Tooltip `"定时任务"`），处于 `view === "schedules"` 时高亮激活；
  - 当 `view === "schedules"` 时：左侧边栏插槽切换为 `<ScheduleSidebar />`（与设置页切换 `<SettingsNav />` 的体验完全一致，支持响应式窄屏抽屉），右侧圆角主内框渲染 `<SchedulesView />`。
- **聊天侧栏「新建任务」快捷入口（`Sidebar.tsx`）**：
  - 在「新聊天」按钮正下方新增「新建任务」按钮（`CalendarClock` 图标 + 文案「新建任务」，样式与「新聊天」统一协调），点击直接打开「设置定时任务」弹窗（`<ScheduleFormDialog />`），创建成功后自动跳转到「定时任务」页并选中新建的任务。
- **定时任务侧栏（`ScheduleSidebar.tsx`，参照 Codex 截图 3）**：
  - 顶部标题「定时任务」+ 右侧筛选（全部 / 已启用 / 已暂停）与搜索图标（展开搜索框过滤标题与说明）；
  - 下方清晰的主操作行 `+ 新建任务`；
  - 列表区展示全部定时任务（空态显示「暂无任何定时任务」）：每项显示标题、启用状态指示点、下次运行时间或重复规则简述（如 `每天 09:00`）、悬浮/右键可快速切换启停、立即运行、编辑或删除；点击选中进入右侧详情，点击空白或返回按钮回到「安排任务」模板首页。
- **主内容区（`SchedulesView.tsx`，参照 Codex 截图 3）**：
  - **未选中具体定时任务（或点击「新建/模板」首页）**：
    - 居中图标 + 标题「安排任务」+ 副标题「Braid 可按计划自动驱动 Agent 处理周期性检查与汇总，最小化到托盘后仍持续生效。」
    - 2 列卡片网格展示 6 张精选模板卡片（每张带轻量图标、标题与 2 行说明），例如：
      1. 每日代码变更汇总（每天 18:30，总结当天仓库改动与风险点）
      2. 定时回归测试巡检（每个工作日 09:00，运行测试并报告失败项）
      3. 依赖与安全检查（每周一 10:00，扫描过期依赖与高危漏洞）
      4. 待办与 TODO 整理（每周五 17:00，梳理代码库新增 TODO 与未闭环文档）
      5. PR / 分支状态周报（每周五 18:00，整理活跃分支与未合并改动）
      6. 每日资讯 / 自由助手定时简报（每天 09:00，自由会话模式）
    - 点击任意模板卡片直接打开「设置定时任务」弹窗并自动预填标题、提示词、默认重复规则与时间。
  - **选中某个定时任务时**：
    - 顶部卡片展示标题、启停 `Switch`、重复规则与下次运行时间、所属项目/Provider/模型/思考强度标签，以及「立即运行」「编辑」「删除（带二次确认）」按钮；
    - 提示词预览区（完整展示定时指令）；
    - 「运行历史」列表：展示历次触发时间、触发方式（定时 / 手动）、状态徽标与错误信息，点击已生成的会话条目一键跳转到该对话（`useUiStore.getState().selectTask(run.taskId)`）。
- **「设置定时任务」弹窗（`ScheduleFormDialog.tsx`，参照 Codex 截图 4）**：
  - 居中圆角弹窗，标题「设置定时任务」（编辑态「编辑定时任务」）；
  - 可选标题输入（placeholder「任务名称（留空自动生成）」）+ 多行提示词输入（placeholder「说明…」）；
  - **计划分组卡片**（浅底圆角容器，横线分隔每行）：
    - 「项目」下拉（自由会话或任意已注册本地/SSH 工作区）；
    - 「重复」下拉（`每天` / `工作日` / `每周` / `每小时` / `自定义间隔` / `仅一次`）；
    - 若选 `每周` 展示周一至周日多选胶囊；若选 `自定义间隔` 展示分钟数输入；若选 `仅一次` 展示日期时间输入；其余展示「时间」选择器（标注本地时区，如 `本地时间 09:00`）；
  - **可折叠「高级」区**（点击「高级 ^ / v」展开/收起，每项放清爽圆角胶囊行，贴合图 4 风格）：
    - 「在此电脑上运行（启用）」（`Switch`，默认开启）；
    - 「通知」（`重要更新或失败` / `全部结果` / `静音`）；
    - 「每次运行都开启新聊天」（`Switch`，默认开启）；
    - 「Agent / Provider」（自动默认 / 已启用的本地与 SSH Agent）；
    - 「模型」（自动过滤该 Provider 的 `disabledModels`）；
    - 「思考强度」（联动所选模型支持的档位）；
    - 「审批策略」（每次询问 / 自动接受编辑 / 全自动）。
  - 底部「取消」+「创建 / 保存」按钮（提示词为空时禁用提交）。

## 4. 验收标准
1. Rust 单元测试（`crates/braid-core/src/schedules.rs`）：覆盖 `compute_next_run_at` 全 6 种重复类型（`daily`、`weekdays` 跨周末、`weekly` 跨周、`hourly`、`intervalMinutes`、`once` 过去/未来、跨闰年与时区偏移 `+480` / `-300`）。
2. Rust 存储与集成测试（`crates/braid-store/src/schedules.rs` + `crates/braid-core/src/schedules.rs`）：
   - 验证 SQLite `0006_scheduled_tasks.sql` 迁移幂等、CRUD 与级联删除运行历史；
   - 使用 `MockProvider` 离线集成测试：到期自动触发创建新任务并写入运行记录、`next_run_at` 原子推进不重复触发、`new_chat_each_run = false` 复用同一会话追加轮次、`once` 运行后自动停用、`schedule_run_now` 手动立即运行不影响下次定时计划。
3. 前端单测（`apps/desktop/src/features/schedules/schedules.test.tsx`）：
   - 验证左侧 Dock 栏「定时任务」图标切换至 `ScheduleSidebar` + `SchedulesView`，以及聊天侧栏「新聊天」下方「新建任务」按钮弹出「设置定时任务」弹窗；
   - 验证点击模板卡片预填弹窗、展开/折叠高级区、创建定时任务后出现在侧栏列表；
   - 验证启停开关、立即运行、点击运行历史跳转至对应对话、编辑与带确认的删除。
4. `pnpm check` 全绿，保存至少 3 张界面验收截图到 `docs/handoff/assets/wp61-*.png`（定时任务空态与「安排任务」模板页、「设置定时任务」弹窗含展开高级区、已创建定时任务详情与运行历史）。
5. 写交接文档 `docs/handoff/WP-61.md`，列出完整验收证据与遗留问题。
