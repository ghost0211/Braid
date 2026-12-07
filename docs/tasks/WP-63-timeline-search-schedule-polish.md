# WP-63 体验精修与高频遗留项（圆点间距、搜索跳转定位、定时任务终态追踪与引导跳过）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-A |
| 类型 | Rust + 前端 |
| 依赖 | WP-32、WP-36、WP-59、WP-61 |
| 契约变更 | 无（零协议字段变更，零 SQLite 迁移） |
| 新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/63-timeline-search-schedule-polish` |
| Worktree | `d:\proj\Braid-wp63` |

## 目标

一次性收口用户反馈与既有 Backlog 中的四项高频体验问题，并与 WP-64（OpenCode）、WP-65（Pi Agent）保持严格文件隔离：

1. **对话快速跳转栏圆点间距收紧**：修复 WP-59 中圆点间距过大导致多轮对话纵向溢出并顶掉往日长条的问题，使密度贴近 Antigravity 桌面版。
2. **全局搜索命中消息级定位（WP-32 遗留）**：在命令面板搜索消息并点击命中项时，复用 `SearchHit.seq` 自动滚动到目标消息行并给予短暂柔和定位高亮。
3. **定时任务运行历史异步终态追踪（WP-61 遗留）**：定时任务派发后保持 `running` 状态并监听任务事件总线，待真实 `TurnCompleted` 或终端失败/取消/断开时异步回写 `succeeded` / `failed` / `cancelled` 与实际 `finished_at`，同时清理应用重启遗留的卡死 `running` 记录。
4. **首次启动引导支持跳过添加工作区（WP-36 遗留）**：引导第 2 步提供「跳过，先自由对话」入口，零项目即可进入第 3 步并开始自由会话。

## 负责范围（严格隔离）

**可修改文件**：
- 前端对话快速跳转与消息定位：
  - `apps/desktop/src/features/conversation/conversation.css`
  - `apps/desktop/src/features/conversation/ConversationView.tsx`
  - `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx`（如需补充断言）
  - `apps/desktop/src/features/conversation/ConversationView.test.tsx`
- 全局搜索跳转：
  - `apps/desktop/src/stores/ui.ts`
  - `apps/desktop/src/features/palette/CommandPalette.tsx`
  - `apps/desktop/src/features/palette/CommandPalette.test.tsx`（如不存在可新增）
- 定时任务终态追踪与运行态展示：
  - `crates/braid-store/src/schedules.rs`
  - `crates/braid-core/src/schedules.rs`
  - `crates/braid-core/src/core.rs`（仅限启动时对遗留 `running` 运行记录做一次恢复清理，以及 `ScheduleRunner` 构造/生命周期衔接）
  - `apps/desktop/src/features/schedules/SchedulesView.tsx`
  - `apps/desktop/src/features/schedules/SchedulesView.test.tsx`（或既有 schedules 测试文件）
- 首次启动引导：
  - `apps/desktop/src/features/onboarding/OnboardingView.tsx`
  - `apps/desktop/src/features/onboarding/OnboardingView.test.tsx`（或既有 onboarding 测试文件）

**与 WP-64 / WP-65 的严格隔离红线（严禁修改）**：
- 严禁修改根 `Cargo.toml`、`Cargo.lock`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/src/state.rs`、`package.json`、`pnpm-lock.yaml`；
- 严禁修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`；
- 严禁修改 `apps/desktop/src/styles/{tokens.css, ui.css}`、`apps/desktop/src/features/settings/**`、`apps/desktop/src/features/conversation/ConversationHeader.tsx`、`apps/desktop/src/features/import-sessions/**`；
- 严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

### 1. 对话快速跳转圆点间距收紧

核对 `apps/desktop/src/features/conversation/conversation.css` 中 `.turn-timeline-track` 与 `.turn-timeline-node`：
- 当前 `.turn-timeline-track` 为 `gap: 3px`，`.turn-timeline-node` 为 `height: 15px`、`span` 为 `6px`，导致中心距 18px、纯空白间隔 12px。
- 调整为：
  - `.turn-timeline-track`：`gap: 0;`
  - `.turn-timeline-node`：`width: 16px; height: 9px;`（保持按钮上下热区连续无断层，鼠标顺滑滑过不丢 hover）
  - `.turn-timeline-node > span`：`width: 5px; height: 5px;`（中心距 9px，纯空白间隔 4px，贴近 Antigravity 桌面版）
  - `.turn-timeline-node[data-kind="dayPill"]`：`height: 16px;`
  - `.turn-timeline-node[data-kind="dayPill"] > span`：`width: 4px; height: 12px;`
- 确认深浅主题下悬浮预览卡片定位（`placePanel`）、键盘焦点轮廓与当前轮次高亮不受影响。

### 2. 全局搜索命中消息级定位（复用 `SearchHit.seq`）

- 在 `apps/desktop/src/stores/ui.ts` 中增加一次性跳转目标状态（例如 `pendingScrollTarget: { taskId: string; seq: number; nonce: number } | null`、`selectTaskAtSeq(taskId: string, seq: number)`、`clearPendingScrollTarget()`）。
- `CommandPalette.tsx` 点击消息搜索结果（`message:${hit.taskId}:${hit.seq}`）时调用 `selectTaskAtSeq(hit.taskId, hit.seq)`。
- `ConversationView.tsx` 监听 `pendingScrollTarget`：
  - 当 `task?.id === target.taskId` 且该任务的 transcript 加载完毕、虚拟列表 `rows` 就绪时，查找包含目标 `seq` 的行（精确匹配 item `seq` 或覆盖该 `seq` 的聚合行；若目标项被折叠在步骤组中，则同步展开对应步骤组）；
  - 复用 `jumpToIndex` 关闭自动跟随并二次帧对齐滚动到目标行；
  - 对目标行附加短暂高亮态（如 `data-search-hit="true"` + 约 1.8s 柔和淡出背景动画，全部使用 `tokens.css` 语义色），然后清理 `pendingScrollTarget`。
- 兼容切换任务首次加载历史与同一任务内多次点击不同搜索命中项两种场景。

### 3. 定时任务运行历史异步终态追踪

- 在 `crates/braid-store/src/schedules.rs` 新增：
  - `attach_run_task(schedule_id, run_id, task_id)`：把已 `running` 的运行记录关联到 `task_id`，并更新主表 `last_task_id`（保持 `status = 'running'`、`finished_at = NULL`）。
  - `fail_stale_running_runs(finished_at, error_message)`：启动恢复时将上次进程异常退出残留的 `status = 'running'` 记录置为 `failed` 并回写主表 `last_run_status`。
- 在 `crates/braid-core/src/schedules.rs`：
  - `dispatch_schedule_execution` 成功后返回 `task_id`（且在派发前先订阅 `event_bus`，避免极快完成时丢事件）。
  - 立即调用 `attach_run_task` 落库并广播 `schedule_updated`（此时 `run_now` 返回的 `ScheduledTaskRun` 为 `status: "running"` 且携带 `task_id`，不阻塞 IPC 调用！）。
  - 在后台 spawn 轻量监听任务（接收全局 `shutdown_rx` 以便应用优雅退出时不悬挂）：等待对应 `task_id` 的终态事件：
    - 收到 `TaskEvent::TurnCompleted { stop_reason, .. }`：按 `stop_reason` 映射为 `succeeded`（`EndTurn` / `MaxTokens`）或 `cancelled`（`Cancelled`）或 `failed`（`Error`）；
    - 或收到 `TaskUpdated` 进入 `TaskStatus::Failed` / `Cancelled` / `Disconnected`（含派发后在排队/启动期失败的场景）；
    - 回写 `finish_run(schedule_id, run_id, Some(task_id), final_status, error_opt, now_ms())`，广播 `schedule_updated`，并按 `notify_mode`（`all` / `onError`）发送完成或失败通知。
  - 若派发本身失败（如 Provider 不可用、工作区不存在），立即 `finish_run(..., "failed", Some(err), now_ms())`。
- 在 `crates/braid-core/src/core.rs` 启动恢复流程中调用 `fail_stale_running_runs`，并确保 `ScheduleRunner` 在 `shutdown` 时干净退出监听任务。
- 前端 `SchedulesView.tsx`：当选中定时任务处于 `running` 或收到 `schedule_updated` 事件时，自动刷新 `scheduleRuns` 列表，让「运行中 → 已完成 / 失败」与真实耗时实时可见（无需手动切换重进）。

### 4. 首次启动引导允许跳过工作区

- 在 `apps/desktop/src/features/onboarding/OnboardingView.tsx`：
  - 第 2 步（添加工作区）在底部操作栏新增次要按钮「跳过，先自由对话」，允许在 `workspaces.length === 0` 时直接进入第 3 步，并在第 2 步说明中提示「稍后随时可在侧栏添加项目，跳过将先进入自由对话」。
  - 第 3 步完成引导后：若有工作区则按原逻辑选中默认工作区，若无工作区则直接进入 `newTask` 自由对话页并把 `settings.onboarded` 持久化为 `true`。
  - 顺带将 `OnboardingView.tsx` 中的 `providerOrder` 预留为 `{ agy: 0, codex: 1, opencode: 2, pi: 3, claude: 4, mock: 5 }`（兼容本波次 WP-64 与 WP-65 新增的内置 Provider，避免跨包改同一文件）。

## 验收标准

- [ ] 对话快速跳转栏在 40+ 轮对话下圆点中心距为 9px、间距紧凑贴近 Antigravity 桌面版，悬停预览与往日长条列表定位准确，深浅主题视觉正常。
- [ ] 在命令面板搜索历史消息并选中命中项后，切换到目标任务并自动滚动定位到对应 `seq` 消息行（含折叠步骤内命中项）并显示短暂高亮。
- [ ] Rust 离线集成测试验证：定时任务触发后运行记录先处于 `running`（关联 `task_id`），待 MockProvider 实际 `TurnCompleted` 后异步回写 `succeeded`/`failed`/`cancelled` 及真实 `finished_at`；进程重启恢复可清理遗留 `running` 记录。
- [ ] 前端测试验证：`SchedulesView` 在定时任务终态更新后自动刷新历史记录；`OnboardingView` 在零工作区时可点击跳过完成引导并落盘 `onboarded: true`。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace）。
- [ ] 保存至少 3 张验收截图到 `docs/handoff/assets/wp63-*.png`（紧凑跳转圆点栏、搜索命中消息定位高亮、定时任务历史真实状态或引导跳过第 2 步）。
- [ ] 交接文档 `docs/handoff/WP-63.md` 完整记录验收证据与改动清单。

## 交接

`docs/handoff/WP-63.md`。
