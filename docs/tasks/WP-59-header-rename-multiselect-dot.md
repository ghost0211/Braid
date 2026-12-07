# WP-59：顶栏面包屑、双击重命名、Ctrl 多选批量操作、完成绿点/红停与对话快速跳转栏

| 字段 | 值 |
|---|---|
| 编号 | WP-59 |
| 波次 | W6-D（与 WP-60、WP-61 协同） |
| 依赖 | WP-48、WP-54、WP-58（均已合并至 main） |
| 目标分支 | `wp/59-header-rename-multiselect-dot` |
| 协议变更 | 契约 v1.8 兼容追加 IPC 命令 `task_fork(taskId, upToSeq?) -> Task`（不改动任何现有协议结构体，零 SQLite 迁移） |

## 1. 背景与目标
实机日常使用中发现七项高频效率与视觉交互优化：
1. 会话顶部标题栏当前仅显示文件夹图标加会话标题，缺少所属项目名；希望像 Antigravity 一样以 `项目名称 / 会话标题` 形式展示，一眼看清当前对话属于哪个项目。
2. 侧栏会话行当前需要点右键或 `...` 菜单才能重命名，希望直接支持双击会话行快速内联修改标题（顶部标题栏双击重命名同步保持）。
3. 批量清理会话与项目不便，需要支持按住 `Ctrl`（macOS 兼容 `Cmd`）及 `Shift` 多选多个会话实现批量归档/删除，同时也支持多选多个项目实现批量归档/移除。
4. 任务完成后的未读提示小圆点目前是蓝色（`--accent`），容易与运行中蓝色混淆，希望改为语义绿色（`--status-done`）。
5. 会话运行中的停止按钮目前是黑白反色，与空闲态发送按钮区分度不够，希望改为醒目红色（`--status-error`）。
6. 长对话来回翻找历史轮次成本高，需要在会话视图左侧增加 **Antigravity 桌面版风格的对话快速跳转栏**：昨天及之前的对话按自然日折叠为竖向圆角长条（悬停弹出当天轮次列表供选择跳转），今天的对话每轮为一个小圆点（悬停预览提问与回复摘要，点击直达该轮）。
7. 对话消息基础操作补齐：用户自己发出的消息支持一键复制；Agent 每条已完成的回复底部提供「复制」与「分支到新聊天（Fork Conversation）」按钮，从任意历史回复处无损分支出新会话继续探索，不影响原会话。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 会话顶部标题栏：
  - `apps/desktop/src/features/conversation/ConversationHeader.tsx`
  - `apps/desktop/src/features/conversation/conversation-header.css`（新建并由 `ConversationHeader.tsx` 引入，专门放置面包屑标题样式）
  - `apps/desktop/src/features/conversation/ConversationHeader.test.tsx`
- 会话左侧快速跳转栏与消息复制/分支：
  - `apps/desktop/src/features/conversation/turn-timeline.ts`（新建：纯函数提取轮次锚点、按本地日期划分「昨天之前长条 / 今天圆点」、根据可见首行计算当前高亮轮次）
  - `apps/desktop/src/features/conversation/TurnTimelineRail.tsx`（新建：左侧轨道、圆点悬停预览卡、长条悬停按天轮次选择浮层与键盘无障碍支持）
  - `apps/desktop/src/features/conversation/ConversationView.tsx`（挂载 `TurnTimelineRail`、跟踪当前可见轮次并暴露 `jumpToRow` 跳转回调；为用户消息补齐复制按钮；在 Agent 回复底部操作栏补齐复制、分支到新聊天按钮与时间戳）
  - `apps/desktop/src/features/conversation/conversation.css`（补充左侧快速跳转栏、圆点/长条、悬浮卡片以及用户/Agent 消息操作栏样式）
  - `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx`（新建：纯函数、时间轴交互与消息复制/分支按钮单测）
- 会话分支后端与 IPC 桥接（仅追加 `task_fork` 命令，零结构体改动）：
  - `crates/braid-core/src/session.rs`（实现 `fork_task(task_id, up_to_seq)` 及离线集成单测）
  - `crates/braid-core/src/core.rs`（仅在任务方法区块暴露 `BraidCore::task_fork`）
  - `apps/desktop/src-tauri/src/commands/task.rs`（新增 `task_fork` Tauri 命令）
  - `apps/desktop/src-tauri/src/main.rs`（仅在 `generate_handler!` 注册 `commands::task::task_fork`）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（仅追加 `taskFork(taskId, upToSeq?) -> Promise<Task>`，不要改动 `Settings` 或 `seed.ts`）
  - `docs/contracts/CHANGELOG.md`（记录 `task_fork` 兼容追加）
- 侧栏双击重命名与多选批量操作：
  - `apps/desktop/src/features/sidebar/multi-select.ts`（新建：纯函数多选切换、Shift 区间连选、互斥清理逻辑）
  - `apps/desktop/src/features/sidebar/TaskRow.tsx`（双击内联重命名、Ctrl/Shift 多选回调、多选高亮与右键多选批量菜单联动）
  - `apps/desktop/src/features/sidebar/WorkspaceRowMenu.tsx`（支持项目行 Ctrl/Shift 多选回调、多选高亮与右键多选批量菜单联动）
  - `apps/desktop/src/features/sidebar/Sidebar.tsx`（管理互斥的会话/项目多选态、批量操作栏、批量删除/移除二次确认弹窗与 `Escape` 退出多选；不要触碰顶部「新聊天」按钮区域，留给 WP-61 放置「新建任务」入口）
  - `apps/desktop/src/features/sidebar/SidebarMultiSelect.test.tsx`（新建：覆盖双击重命名与会话/项目多选批量归档/删除）
- 样式与完成绿点、红色停止按钮：
  - `apps/desktop/src/styles/tokens.css`（仅补充 `--text-on-error: #ffffff;` 语义 token，严禁改动既有色值）
  - `apps/desktop/src/styles/shell.css`（`.task-row-status-dot[data-kind="unread"] > span` 改为 `var(--status-done)`，补充多选高亮、内联重命名输入框与批量操作栏样式）
  - `apps/desktop/src/styles/ui.css`（仅修改 `.ui-status[data-status="unread"] > span` 的 `background: var(--status-done)`，不要触碰 `.ui-menu` / `.ui-menu-item` 区域）
  - `apps/desktop/src/features/composer/composer.css`（仅修改 `.prompt-send-btn--stop` 样式，严禁触碰 `composer/**` 其余 tsx/ts 文件）

### 并行隔离红线（WP-60、WP-61 同步并行开发中）
- 严禁修改 `Cargo.toml`、`crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-store/**`、`crates/braid-core/src/{worktree.rs, lifecycle.rs}`、`apps/desktop/src-tauri/src/commands/worktree.rs`、`apps/desktop/src/lib/ipc/mock/seed.ts`、`apps/desktop/src/components/ui/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/app/**`、`apps/desktop/src/features/{board/**, changes/**, settings/**, updater/**, usage/**, import-sessions/**, schedules/**}`、`apps/desktop/src/features/composer/*.{ts,tsx}` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 会话顶部标题改为「项目名称 / 会话标题」（`ConversationHeader.tsx`）
- 读取 `useWorkspacesStore` 中与 `task.workspaceId` 匹配的工作区名称：
  - **项目会话（非自由会话）**：顶部标题栏呈现为 `<项目名> / <会话标题>`（参照 Antigravity 风格：项目名使用 `--text-secondary`、`/` 分隔符使用 `--text-tertiary` 且两侧留适当间距、会话标题使用 `--text-primary`；若为 SSH 远程项目，在项目名前保留小巧克制的 `<Server size={13} />` 图标提示远程归属；本地项目去掉文件夹图标，直接清爽显示 `项目名 / 会话标题`）。
  - **无项目自由会话（`isScratch`）**：保持轻量消息图标 + 会话标题，不显示多余的 `/`。
- 空间不足时优先在项目名与会话标题各自做 `text-overflow: ellipsis` 合理收缩，确保 `/` 和右侧按钮不挤压错位。
- 双击 `<会话标题>` 仍原地进入内联重命名输入框，重命名时保留左侧 `<项目名> /` 不消失。

### 3.2 双击会话修改标题（`TaskRow.tsx` + `ConversationHeader.tsx`）
- 在侧栏 `TaskRow` 中，双击会话行（未按 `Ctrl`/`Meta`/`Shift` 且非多选操作时）原地切换为简洁内联 `<input>`（自动聚焦全选）：
  - `Enter` 提交保存（去除首尾空白，空字符串或未改动则还原取消）；
  - `Escape` 取消并还原原标题；
  - 失焦（`onBlur`）提交保存；
  - 阻止输入框内单击/按键冒泡到行选中或全局快捷键。
- 右键菜单 / `...` 菜单中的「重命名」保持可用，保存后侧栏与顶部标题栏即时同步更新。

### 3.3 按住 Ctrl 多选会话与项目进行批量归档或删除（`Sidebar.tsx` + `TaskRow.tsx` + `WorkspaceRowMenu.tsx`）
- **多选交互规则**：
  - **会话多选**：按住 `Ctrl`（macOS 兼容 `Meta/Cmd`）点击任意会话行，切换该会话的选中态（不跳转打开会话）；按住 `Shift` 点击同列表另一会话，区间连选两项之间的可见会话。
  - **项目多选**：按住 `Ctrl`（macOS 兼容 `Meta/Cmd`）点击任意项目行，切换该项目的选中态（不触发展开/收起）；按住 `Shift` 点击另一项目，区间连选两项之间的可见项目。
  - **互斥清晰**：多选会话时自动清空已选项目；多选项目时自动清空已选会话，避免误操作。
  - **退出多选**：普通左键单击（不按修饰键）正常打开会话/展开项目并自动退出多选；按 `Escape` 或点击批量栏「取消」退出多选；当列表数据变化（例如某项被删）时自动剔除无效 ID。
- **批量操作栏与右键菜单联动**：
  - 当已选数量 ≥ 1 时，在侧栏底部浮现紧凑清晰的批量操作条：
    - **已选 N 个会话**：显示计数、一键「归档」（若所选会话已全部归档则显示「取消归档」）、「删除」（危险按钮）与「取消」。
    - **已选 N 个项目**：显示计数、一键「归档」（若所选项目已全部归档则显示「取消归档」）、「移除」（危险按钮）与「取消」。
  - **右键联动**：在已多选状态下，右键点击任一**被选中的**会话或项目，右键菜单直接切换为批量操作项（「归档/取消归档所选 N 个…」「删除/移除所选 N 个…」「取消多选」）；右键点击未选中的项则仍按单条处理。
- **安全二次确认与边界处理**：
  - 批量归档/取消归档：调用既有 `useTasksStore.getState().update(id, { archived })` 或 `useWorkspacesStore.getState().update(id, { archived })`，完成后提示 toast 并清空多选；部分失败时给出清晰错误提示。
  - 批量删除会话：弹出二次确认框（显示将删除 N 个会话；若包含运行中/待审批会话，显式警示将一并终止），确认后调用 `useTasksStore.getState().remove(id)`，若当前选中任务被删除由既有 store/UI 回退安全切换视图。
  - 批量移除项目：弹出二次确认框，明确说明「仅从 Braid 移除这 N 个项目记录及其关联任务，不会删除硬盘上的文件」（若关联任务中有运行中任务给出提示），确认后调用 `useWorkspacesStore.getState().remove(id)`。

### 3.4 任务完成未读提示改用绿色小圆点
- 将 `apps/desktop/src/styles/shell.css` 中 `.task-row-status-dot[data-kind="unread"] > span` 的背景色从 `var(--accent)` 改为 `var(--status-done)`（暗色 `#3fb950` / 浅色 `#1f883d`）。
- 将 `apps/desktop/src/styles/ui.css` 中 `.ui-status[data-status="unread"] > span` 的背景色同步改为 `var(--status-done)`，保持全局完成未读视觉一致。

### 3.5 会话运行中的停止按钮改为红色（`composer.css` + `tokens.css`）
- 在 `apps/desktop/src/styles/tokens.css` 的深色与浅色主题下补充 `--text-on-error: #ffffff;`。
- 将 `apps/desktop/src/features/composer/composer.css` 中 `.prompt-send-btn--stop` 从黑白反色改为醒目语义红底白方块：`background: var(--status-error); color: var(--text-on-error);`（悬浮态保持清晰反馈），使运行中的「停止」与空闲态「发送」按钮一眼区分。

### 3.6 Antigravity 风格对话快速跳转栏（`turn-timeline.ts` + `TurnTimelineRail.tsx` + `ConversationView.tsx` + `conversation.css`）
参照 Antigravity 桌面版会话左侧的极简垂直时间轴，方便用户在多轮长对话中快速回看与定位：
- **轮次提取与日期分组（`turn-timeline.ts` 纯函数）**：
  - 从 `ConversationView` 经 `buildConversationRows(items, conversationDensity)` 生成的 `rows` 中，定位每个用户消息行（`row.kind === "item" && row.items[0].kind === "user"`），提取 `TurnAnchor`：`{ turnNumber (1-based), rowIndex, itemId, ts, userText, agentPreview }`（其中 `userText` 拼接用户消息中的文本块或附件简述；`agentPreview` 取该轮之后、下一轮之前首条非空 `agent` 消息的纯文本摘录，去除多余换行与 Markdown 标记）。
  - 按**本地日历天**（`YYYY-MM-DD`，可注入 `nowMs` 便于单测确定性断言）对比「今天」：
    - **昨天及之前的日期（`dayKey < todayKey`）**：同一自然日的所有轮次合并为 1 个 **长条节点**（`kind: "dayPill"`），按日期从早到晚排列，携带该天全部 `turns`、日期星期标题（如 `12月6日周日`；跨年带年份 `2025年12月6日周六`）、起止时间（如 `12:12 – 22:31`）与轮数（`N 轮`）。
    - **今天的轮次（`dayKey === todayKey`）**：每一轮独立渲染为 1 个 **圆点节点**（`kind: "dot"`），按时间顺序排在长条下方。
  - 仅当总轮次 `turns.length >= 2` 时展示跳转栏；少于 2 轮不渲染，保持新会话清爽。
  - 因为 `rowIndex` 直接从当前 `rows` 派生，用户在设置中切换 `compact` / `balanced` / `detailed` 会话密度时，跳转目标索引自动保持精确同步。
- **视觉形态与位置（`conversation.css`）**：
  - 定位在 `.conversation-view` 左侧内边距区域、垂直居中（`position: absolute; left: 8px; top: 50%; transform: translateY(-50%);`），`max-height: calc(100% - 48px)`，当圆点很多时支持隐藏滚动条的内部垂直微滚，且当前激活节点自动保持在轨道可视区内。
  - 在宽屏下 `.conversation-scroll` 内居中内容区 `max-width: 780px` 左侧留出安全间距（或通过容器查询/响应式规则在容器宽度 `< 860px` 时自动避让/隐藏，确保永不遮挡对话气泡或正文）。
  - **节点样式**（仅用 `tokens.css` 变量，深浅主题自适应）：
    - 未激活圆点：`6px × 6px` 圆形，柔和中性色（如 `var(--border-strong)` / `var(--text-tertiary)` 低透明度）；悬停时略微加深并放大点击热区（按钮热区至少 `18px × 14px` 方便瞄准）。
    - 未激活长条：`4px × 14px` 竖向圆角药丸（`border-radius: 999px`），柔和中性色；悬停时加深。
    - 当前可视位置对应的激活圆点或长条：以高对比主文本色（`var(--text-primary)`）高亮；当当前所在轮次落入某天长条内时，该天长条呈高亮态。
- **交互与悬浮浮层（`TurnTimelineRail.tsx`）**：
  - **悬停今天圆点（`dot`）**：在节点右侧浮现轻盈阴影预览卡片（`width: 280px` 左右，自动防超出容器上下边界）：
    - 顶部展示用户提问文本（主文本色，最多 2 行 `line-clamp`）；
    - 中间展示 Agent 回复摘要（次文本色，最多 3 行 `line-clamp`；无回复时省略）；
    - 底部左右两侧分别展示 `第 X / Y 轮`（或 `X / Y`）与该轮时间 `HH:MM`。
    - **点击圆点**：立即跳转定位到该轮用户消息。
  - **悬停昨天之前长条（`dayPill`）**：在长条右侧浮现当天的会话轮次列表卡片（`width: 300px` 左右，列表区 `max-height: 300px; overflow-y: auto`）：
    - 必须做**鼠标移入桥接**（例如 150ms 延迟关闭，鼠标移入浮层面板时取消关闭定时器），确保用户能顺畅将鼠标从细长条移到浮层里滚动并点选；
    - 顶部展示日期星期与时间范围、轮数（例：`12月6日周日，12:12 – 22:31 · 14 轮`）；
    - 列表每行显示 `HH:MM`（等宽数字 `font-variant-numeric: tabular-nums`、弱化色）+ 单行截断的用户提问，当前所在轮次带轻微高亮底色；
    - **点击列表内任意一轮**：立即跳转到该轮消息并关闭浮层。
  - **跳转定位实现（`ConversationView.tsx`）**：
    - 点击跳转时：先暂停自动滚底（`followingRef.current = false; setFollowing(false);`），调用 `virtualizer.scrollToIndex(rowIndex, { align: "start" })`，并在下一帧（`requestAnimationFrame`）按动态测高再校正一次 `scrollToIndex`，防止虚拟滚动预估高度误差导致长距离跳偏；同步更新 `taskScrollPositions` 与当前激活轮次。
    - 常规滚动时：根据 `virtualizer.getVirtualItems()` 中首个可见行索引（若处于 `following` 滚底态则默认高亮最后一轮），通过二分/逆向扫描确定 `activeTurnNumber`，实时更新左侧轨道高亮，零额外 DOM 查询开销。
  - **键盘与无障碍**：轨道容器加 `role="navigation" aria-label="对话轮次快速跳转"`；圆点与长条均为 `<button type="button">`；长条支持聚焦/点击展开当天列表，`Escape` 关闭当前浮层。

### 3.7 消息复制与会话分支（`task_fork` + `ConversationView.tsx`）
参照 Antigravity 桌面版与 Codex 桌面版的消息底部工具条，补齐每轮消息的复制与分支能力：
- **用户自己发的消息（`UserRow`）**：
  - 在用户消息气泡正下方右对齐放置轻巧克制的「复制」图标按钮（默认低透明度或悬浮/聚焦显现，不打断阅读节奏）；
  - 点击将用户消息纯文本内容写入剪贴板，图标短暂切换为勾号（900ms）并弹出 toast「已复制消息」。
- **Agent 回复消息（`AgentRow`）**：
  - 在每条已完成（`!item.streaming`）的 Agent 回复底部操作栏（`.conversation-message-actions`）中，以紧凑图标工具条呈现（参照 Antigravity / Codex 布局）：
    1. **复制**按钮（`Copy` / 勾号反馈，`aria-label="复制回复"`，Tooltip `"复制 Markdown"`）；
    2. **分支到新聊天**按钮（`GitFork` 图标，`aria-label="分支到新聊天"`，Tooltip `"从此处分支到新聊天"`；分支中禁用防连点）；
    3. 柔和时间戳（如 `14:14`）。
  - 点击「分支到新聊天」调用 `api.taskFork(task.id, item.seq)`，成功后调用 `useTasksStore.getState().upsert(forked)` 刷新侧栏并通过 `useUiStore.getState().selectTask(forked.id)` 立即切换进入新分支会话，同时 toast 提示「已分支到新聊天」。
- **后端 `task_fork(task_id: TaskId, up_to_seq: Option<u64>) -> Task`（`crates/braid-core/src/session.rs` + `core.rs` + `src-tauri`）**：
  - 校验源任务存在；读取源任务 `events` 中 `seq <= up_to_seq`（若 `up_to_seq` 为 `None` 则取全部历史事件）的完整事件流。
  - 创建新 `Task`（新 ULID `id`）：
    - 继承源任务的 `workspace_id`、`provider`、`model`、`mode`、`effort`、`approval_policy`、`cwd`；
    - 标题默认为 `"<源标题> · 分支"`（避免重复叠加 `· 分支`，若已带则保持简洁），记 `has_explicit_title = true` 避免被自动覆盖；
    - **`worktree: None`**（关键安全约束：分支任务只沿用当前目录 `cwd`，不接管原任务的隔离 worktree 句柄，防止删除分支任务时误删原任务 worktree！）；
    - **`provider_session_id: None`**，状态初始化为 **`TaskStatus::Disconnected`**（零 token 消耗、不立刻发起外部 Agent 进程，也不修改原任务任何状态或事件）。
  - 顺序将截断后的历史事件（跳过未完成的流式状态异常与未决 `PermissionRequested`，保留完整的用户提问、思考、工具、文件改动、Agent 回复、计划与已完成的 `TurnCompleted`）写入新任务的 SQLite `events` 表，并同步生成对应的 `turns` 记录，最后追加一条 `TaskEvent::Notice { level: NoticeLevel::Info, message: "已从「<源标题>」分支到此会话，发送消息将沿着此处上下文继续。" }`；更新新任务 `last_event_seq`、`last_activity`、`updated_at` 并广播 `CoreEvent::TaskUpdated`。
  - 用户在新分支会话发送第一条消息时，`BraidCore::task_prompt` 复用既有 `reconnect_session` + `SessionLifecycle::build_context_summary` 路径，自动把分支点之前的历史对话摘要注入新会话上下文并正常续聊——**一套实现通用于本地 `agy`、`codex`、SSH 远程 Agent、导入的桌面版/CLI 会话与 `mock`，且支持从任意历史中间轮次精确分支**！
  - 前端 `mock.ts` 实现同名 `taskFork(taskId, upToSeq?)`，在内存克隆 `eventsByTask` 截断至 `upToSeq`、追加 Notice、以 `disconnected` 状态创建新任务并返回，支持浏览器预览与单测完整体验。

## 4. 验收标准
1. `ConversationHeader.test.tsx` 验证项目会话渲染 `<项目名> / <会话标题>`、自由会话不显示 `/`、双击会话标题重命名保留项目名前缀。
2. `SidebarMultiSelect.test.tsx` 覆盖：
   - 双击侧栏会话行原地内联重命名（Enter 提交、Escape 取消、空标题拦截）；
   - Ctrl+点击与 Shift+点击多选会话，批量归档/取消归档、二次确认批量删除，普通点击与 Escape 退出多选；
   - Ctrl+点击多选项目（与会话多选互斥），批量归档/取消归档、二次确认批量移除（提示不删硬盘文件）；
   - 右键已选中项触发批量操作菜单。
3. `TurnTimelineRail.test.tsx` 覆盖：
   - 纯函数单测：少于 2 轮隐藏；跨多天（如前天、昨天、今天）准确划分为「按天合并的长条 + 今天逐轮圆点」；`findActiveTurnIndex` 准确映射可见行索引；
   - 组件与 `ConversationView` 集成单测：悬停今天圆点显示提问/回复预览与 `X / Y`、点击调用跳转到对应行；悬停昨天之前长条弹出当天轮次列表、鼠标移入点击某轮触发跳转并关闭浮层；切换 `conversationDensity` 后跳转目标索引仍精确对应；
   - 用户消息复制按钮与 Agent 回复底部复制/分支到新聊天按钮单测：点击复制写入剪贴板、点击「分支到新聊天」携带 `item.seq` 调用 `api.taskFork` 并切换到新分支任务。
4. Rust 离线集成单测（`crates/braid-core/src/session.rs`）：覆盖 `task_fork` 从多轮对话的**中间某轮** `up_to_seq` 精确截断克隆、新任务状态为 `Disconnected` 且带分支提示 Notice、原任务事件与状态零改动、分支任务 `worktree` 为 `None`、以及在分支任务发首条消息时自动注入截断前历史上下文摘要并正常完成一轮回复。
5. 未读完成态在浅色与深色主题下均显示 `var(--status-done)` 绿色小圆点；会话运行中输入框停止按钮在浅色与深色主题下均显示 `var(--status-error)` 红底白方块。
6. `pnpm check` 全绿，保存至少 5 张界面验收截图到 `docs/handoff/assets/wp59-*.png`（`项目名 / 会话标题` 顶栏与完成绿点及红色停止按钮、侧栏 Ctrl 多选会话及批量操作栏、侧栏 Ctrl 多选项目及批量操作栏、左侧对话快速跳转栏悬停今天圆点预览与悬停昨天之前长条展开当天轮次列表、用户消息复制与 Agent 回复底部复制/分支按钮及分支后的新会话）。
7. 写交接文档 `docs/handoff/WP-59.md`，列出完整验收证据与遗留问题。
