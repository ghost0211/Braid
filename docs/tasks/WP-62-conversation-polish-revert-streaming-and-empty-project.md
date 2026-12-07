# WP-62：会话体验精修、编辑撤回重发、终端实时流、等待任务可视化、失败态修复与空项目展示

| 字段 | 值 |
|---|---|
| 编号 | WP-62 |
| 波次 | W6-E（基于最新 main，含 WP-54 ~ WP-61） |
| 依赖 | WP-58、WP-59、WP-60、WP-61（均已合并至 main） |
| 目标分支 | `wp/62-conversation-polish-revert-streaming` |
| 协议变更 | 契约 v1.10 兼容追加（新增 `EditAndResendInput` 与 IPC 命令 `task_edit_and_resend(input) -> Task`） |

## 1. 背景与目标
实机连续高强度使用 Braid 跑完多批任务后，集中发现六项高频体验与缺陷问题，本包一次性收口修复：
1. **用户消息气泡排版与折叠**：用户发出的消息目前靠左且无最大高度限制，长提示词会直接撑满整屏；改为靠右对齐（类 Antigravity 桌面版），默认限制最大高度（约 5–6 行），超出部分柔和渐隐并支持点击展开/收起。
2. **撤回 / 编辑消息并从此处重跑**：Codex 原生支持 `thread/revert`，支持编辑任意历史用户消息并在原会话原地回退重发；`agy`（ACP 1.5.25 实测不支持原生 undo，但支持 `session/fork`）采用「在该消息之前 fork 新会话 + 自动归档原会话」的无损撤回重发方案，且对 Git 工作区均提供可选「按该轮快照回滚文件改动」；同时对 `agy` 从最新一轮末尾发起的普通分支优先复用原生 `session/fork`。
3. **终端输出实时流式滚动与运行耗时**：Codex 已逐行推送 `item/commandExecution/outputDelta`，修复后端节流防写放大与前端 `TerminalOutput` 默认卡死在前 20 行不跟随尾部的问题；对 `agy` 等不推中间行流的命令在运行中展示实时耗时计时。
4. **大模型等待任务（`schedule` / `manage_task`）与后台任务状态条**：识别 `agy` 模型调用的 `schedule`（`DurationSeconds`、`Prompt`、`CronExpression`）与后台 `run_command`，呈现专用等待文案、前端实时倒计时与输入框上方克制的后台任务汇总条。
5. **修复任务失败（`failed`）态的卡死 Bug**：当 Codex 额度耗尽或任务异常进入 `failed` 态时，消除工具行永远转圈的问题，并放开模型/思考强度选择与直接输入新消息自动恢复会话（不再强迫必须点原样「重试」）。
6. **空项目支持正常展开并显示「暂无聊天」**：参照 Codex 桌面版样式，新建空项目点击可正常展开/收起并在下方缩进显示弱化的「暂无聊天」，不再点击无反应。

## 2. 负责范围
仅修改或新增以下文件（以及对应测试、交接文档与验收截图）：
- 协议层（契约 v1.10 兼容追加）：
  - `crates/braid-protocol/src/ipc.rs`（末尾追加 `EditAndResendInput`）
  - `crates/braid-protocol/src/lib.rs`、`crates/braid-protocol/src/bin/export-types.rs`
  - `packages/protocol-ts/src/generated/**`（通过 `pnpm gen:types` 生成）
  - `docs/contracts/CHANGELOG.md`（追加 v1.10 记录）
- 后端存储、Provider 与核心会话：
  - `crates/braid-store/src/events.rs`、`crates/braid-store/src/turns.rs`（新增安全截断某任务指定 `seq` / `turn_id` 之后记录的仓储方法与单测，供 Codex 原生 `thread/revert` 原地回退使用）
  - `crates/braid-core/src/provider.rs`（在 `Provider` trait 追加带默认实现的 `revert_thread_to_turn_index` 与 `fork_session` 可选方法）
  - `crates/braid-acp/src/provider.rs`、`crates/braid-acp/src/types.rs`（实现 `AcpProvider::fork_session` 调用实测可用的 ACP `session/fork`）
  - `crates/braid-provider-codex/src/pool.rs`、`crates/braid-provider-codex/src/lib.rs`、`crates/braid-provider-codex/src/mapper.rs`（实现 `CodexProvider::revert_thread_to_turn_index` 调用 `thread/read(includeTurns: true)` + `thread/revert(beforeTurnId)`；对高频 `item/commandExecution/outputDelta` 增加约 100ms 节流合并防 SQLite 写放大并在命令结束前冲刷）
  - `crates/braid-core/src/session.rs`、`crates/braid-core/src/core.rs`、`crates/braid-core/src/diff.rs`（或 `worktree.rs`）：
    - 实现 `BraidCore::task_edit_and_resend(input)`（Codex 优先原生 `thread/revert` 原地截断重发；agy 及其他 Provider 在该消息前截断 fork 新会话 + 自动归档原会话 + 立即发新消息；可选按目标轮次 `baseline_tree` 回滚 Git 工作区改动）；
    - `task_fork` 从 `agy` 最新末尾分叉且支持原生 `fork_session` 时优先保留原生上下文；
    - 修复 `TaskStatus::Failed` 下允许 `set_model` / `set_effort` 以及直接 `prompt()` 自动清理失效进程、重置连续崩溃计数并按 `Disconnected` 路径启动新一轮。
- Tauri 桥接：
  - `apps/desktop/src-tauri/src/commands/task.rs`、`apps/desktop/src-tauri/src/commands/mod.rs`（新增并注册 `task_edit_and_resend`）
- 前端 IPC、Store 与界面：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（接入 `taskEditAndResend`）
  - `apps/desktop/src/stores/transcript.ts`（`finalizeStreaming` 在 `error` 与异常 `turnCompleted` 时把残留 `inProgress` / `pending` 工具项同步置为 `failed`；保留/支持回退后重新加载事件）
  - `apps/desktop/src/stores/queue.ts`、`apps/desktop/src/features/composer/Composer.tsx`（对 `failed` 状态放开模型/思考强度切换与直接输入发消息恢复）
  - `apps/desktop/src/features/conversation/{ConversationView.tsx, rows.ts, conversation.css}`（用户气泡靠右+最大高度折叠展开、用户消息「编辑并重发」内联/确认交互、运行中终端 tail 实时滚动与耗时计时、`schedule`/`manage_task` 专用等待行与实时倒计时、输入框上方后台任务汇总条）
  - `apps/desktop/src/features/sidebar/{Sidebar.tsx, WorkspaceRowMenu.tsx}` 与 `apps/desktop/src/styles/shell.css`（空项目点击可正常展开/收起并在下方显示弱化的「暂无聊天」/「无匹配会话」）
  - 配套前后端测试文件（`transcript.test.ts`、`composer.test.tsx`、`ConversationView.test.tsx`、`WorkspaceRowMenu.test.tsx` / `SidebarMultiSelect.test.tsx`、`braid-core` / `braid-provider-codex` / `braid-acp` 离线单测）。

### 约束红线
- **零新增 Cargo / npm 依赖**（严禁修改根 `Cargo.toml`、`package.json`、`pnpm-lock.yaml`、`Cargo.lock`）。
- 不要修改 `docs/STATUS.md`；不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 3. 详细需求

### 3.1 用户消息气泡靠右与默认限高折叠（`ConversationView.tsx` + `conversation.css`）
- **靠右对齐**：用户消息气泡（`.conversation-user`）在居中内容列内靠右对齐（`margin-left: auto; max-width: min(82%, 620px);`），下方的消息操作栏（复制、编辑并重发）同步靠右对齐。
- **默认限高与点击展开**：
  - 用户消息正文默认限制最大高度（如 `max-height: 140px`，约 5–6 行）；
  - 挂载后检测实际 `scrollHeight > clientHeight + 4`（或结合行数/ResizeObserver）：仅当内容确实溢出时显示底部柔和渐变遮罩与轻盈的「展开全部」按钮（点击按钮或点击截断态气泡正文即可切换展开/收起，且不影响用户拖选复制文字）；
  - 展开/收起状态切换后及时触发 `virtualizer.measure()` 重新测高，避免与下方行重叠。

### 3.2 统一「撤回 / 编辑此消息重发」与原生 `session/fork`
- **协议契约 v1.10**：
  ```rust
  #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
  #[serde(rename_all = "camelCase")]
  pub struct EditAndResendInput {
      pub task_id: TaskId,
      /// Sequence number of the target `TurnStarted` (user message) event to replace.
      pub target_seq: u64,
      /// Replacement prompt content blocks.
      pub content: Vec<ContentBlock>,
      /// When true and the target turn recorded a Git `baseline_tree`, restore the working tree to that baseline first.
      #[serde(default)]
      pub revert_files: bool,
  }
  ```
  - 新增 IPC 命令 `task_edit_and_resend(input: EditAndResendInput) -> Task`（TS `taskEditAndResend`）。
- **后端分 Provider 精准实现**：
  - 校验任务不在运行中/待审批态（若处于活动态返回 `conflict` 提示先停止）；定位 `target_seq` 对应的目标轮次及其在任务中的 0-based 轮次索引 `turn_index`（以及该消息之前的最大序号 `prev_seq`）。
  - 若 `revert_files == true` 且目标轮次在 SQLite `turns` 表有 `baseline_tree` 且工作区为本地 Git 仓库：安全恢复该轮次及之后改动的文件到 `baseline_tree`（严禁丢失未追踪无关文件，只恢复从 `baseline_tree` 到当前快照变更集或用既有 Git 恢复能力）。
  - **路径 A — 原生支持回退（Codex）**：
    - `CodexProvider::revert_thread_to_turn_index(thread_id, cwd, turn_index)` 先通过 `thread/read(includeTurns: true)` 找到 `beforeTurnId = thread.turns[turn_index].id`，再调用 `thread/revert({ threadId, beforeTurnId })`；
    - 成功后关闭内存旧会话句柄（若有），在 SQLite 中截断该任务 `seq >= target_seq` 的事件与 `turn_index` 及之后的 `turns` 记录，更新 `last_event_seq`，随后直接在**原任务**发起 `prompt(task_id, content)` 并返回更新后的原 `Task`。
    - 若原生回退不可用（例如历史较旧或线程未落盘），自动平稳降级至路径 B。
  - **路径 B — 无原生 Undo 的 Provider（`agy` 等）**：
    - 在 `prev_seq` 处截断克隆出一个全新分支任务（沿用 WP-59 的 `fork_task` 机制：若 `turn_index == 0` 即撤回首条消息，则新建空白配置继承任务；`worktree: None` 继承 `cwd`），**自动将原任务更新为 `archived = true`（归档保留完整历史，随时可从已归档查看）**；
    - 在新任务上立即调用 `prompt(new_task.id, content)` 发送编辑后的新消息，并返回新 `Task`（注意原任务历史零破坏）。
  - **增强普通末尾 `task_fork`**：当调用 `task_fork(task_id, up_to_seq)` 且 `up_to_seq` 为 `None` 或等于该任务最后一个已完成轮次末尾、且源任务为 `agy` 并有 `provider_session_id` 时，优先尝试调用 `AcpProvider::fork_session` 获取原生新 `provider_session_id` 写入分支任务（失败时静默降级为无 `provider_session_id` + 上下文摘要）。
- **前端交互（`ConversationView.tsx`）**：
  - 悬停用户消息气泡下方操作条（与复制按钮并列）增加「编辑并重发」图标按钮（`Pencil` 图标，运行中/已归档禁用）；
  - 点击后在该消息处打开清爽的编辑弹框或内联编辑卡（预填原用户消息文本，若是 Git 项目且当前轮次可回滚文件，展示默认未勾选的复选框「同时回滚该轮及之后的文件改动」；对 agy 温和标注「将从此处创建新会话并自动归档原会话」，对 Codex 标注「将在当前会话回退并重新生成」）；
  - 提交后调用 `api.taskEditAndResend(...)`：若返回新任务 ID 则 `upsert` + 同步标记原任务归档并 `selectTask(next.id)`；若返回原任务 ID 则重置该任务 transcript 缓存重新拉取事件并刷新视图。

### 3.3 终端流式输出实时滚动与耗时显示
- **Codex 后端节流（`crates/braid-provider-codex/src/mapper.rs` / session loop）**：
  - 对连续 `item/commandExecution/outputDelta` 增加约 100ms 节流合并（或合并同一批次内的增量），显著降低高频命令输出下的 SQLite 写入与 IPC 广播开销，同时在收到 `item/completed` 或错误时保证最终输出完整落盘。
- **前端运行中尾部跟随（`ConversationView.tsx` + `conversation.css`）**：
  - `TerminalOutput` 接收 `streaming?: boolean`（当工具状态为 `inProgress` 时为 `true`）：
    - 在 `streaming` 态下不再固定截取 `lines.slice(0, 20)`，而是展示**最新尾部行**（例如折叠态显示最后 16 行带「实时输出」提示，展开态显示全部并自动滚到底部；若用户手动往上滚则暂停自动滚底）；
    - 在「标准 / 详细」密度或用户点开运行中命令时，可实时看到最新日志逐行滚出。
  - **非流式命令（如 `agy`）实时耗时**：
    - 对 `status === "inProgress"` 的 `execute` 工具行，在右侧以等宽数字每秒刷新已运行耗时（如 `00:42`），直观体现仍在执行而非卡死。

### 3.4 模型等待任务（`schedule` / `manage_task`）与后台任务汇总条
- **专用识别与可视化（`rows.ts` + `ConversationView.tsx`）**：
  - 识别工具调用名称/标题为 `schedule`（`item.title === "Run schedule"` 或 `input` 含 `DurationSeconds` / `CronExpression`）的条目：
    - 摘要文案提取 `Prompt`（截断至约 44 字）与时长（如 `4m` / `Cron`），替代干巴巴的 `Run schedule`；
    - 当 `status === "inProgress"` 且含 `DurationSeconds` 时，基于 `item.ts` 前端每秒刷新剩余倒计时或已等待时间（如 `定时等待 · 剩余 02:15 / 04:00 · 检查 pnpm check 进度`）；结束后显示 `定时等待完成 · 检查 pnpm check 进度`。
  - 识别 `manage_task`（如 `Action: "status" / "kill" / "list"`）给出更友好的单行中文摘要（如 `查看后台任务状态`、`终止后台任务`）。
- **后台任务汇总条（`ConversationView.tsx` + `conversation.css`）**：
  - 当当前会话存在处于 `inProgress` 的 `execute` 命令或 `schedule` 等待任务时，在对话底部（紧贴输入框上方，位于「回到底部」按钮同层不遮挡正文）展示一条轻盈克制的汇总提示条（如 `1 个后台任务运行中 · 已耗时 01:12` 或 `1 个定时等待 · 剩余 02:15`）；
  - 点击提示条可直接滚到并展开该进行中步骤，任务结束后自动淡出消失。

### 3.5 修复任务失败（`failed`）态的卡死 Bug
- **停止残留工具转圈（`apps/desktop/src/stores/transcript.ts`）**：
  - 在 `finalizeStreaming(state, settleToolsStatus)` 中，当收到 `error` 事件或 `turnCompleted`（`stopReason` 为 `"error"` / `"cancelled"`）时，除停止 `agent` / `reasoning` 流式态外，同步将所有仍处于 `inProgress` 或 `pending` 状态的 `tool` 项置为 `"failed"`（或对正常 `turnCompleted` 兜底置为 `"completed"`），彻底消除任务已停但命令行仍无限转圈的问题。
- **放开 `failed` 态换模型与直接发送新消息（`session.rs` + `queue.ts` + `Composer.tsx`）**：
  - 后端 `crates/braid-core/src/session.rs`：
    - `prompt()` 不再对 `TaskStatus::Failed` 直接报错拒绝，而是自动清理可能残留的失效进程句柄、重置该任务的连续崩溃熔断计数（`lifecycle.record_turn_success` 或重置计数），走与 `Disconnected` 相同的恢复/重建流程并立即执行新消息；
    - `set_model()` / `set_effort()` 允许在 `TaskStatus::Failed` 状态下直接更新 SQLite 持久化字段（若进程未存活则留待下一次发消息/重试时应用）。
  - 前端 `apps/desktop/src/stores/queue.ts` 与 `Composer.tsx`：
    - `canPrompt(status)` 包含 `"failed"`；
    - `editable` 与 `pickerDisabled` 对 `"failed"` 放开（仅 `!task.archived` 且非运行/切换中即可操作）；用户在额度耗尽或单轮报错后，可直接切换模型/档位并在输入框发新消息无缝继续，同时错误卡片中的「重试」与「查看日志」按钮继续保留可用。

### 3.6 空项目支持正常展开并显示「暂无聊天」（`Sidebar.tsx` + `WorkspaceRowMenu.tsx` + `shell.css`）
- 在 `Sidebar.tsx` 与 `WorkspaceRowMenu.tsx` 中：
  - 项目行展开图标直接依据 `expanded` 切换 `FolderOpen` / `Folder`（不再要求 `group.tasks.length > 0`）；
  - 当 `expanded === true` 且 `group.tasks.length === 0` 时，渲染 `<div className="sidebar-project-tasks"><div className="sidebar-project-empty">{hasActiveFilter ? "无匹配会话" : "暂无聊天"}</div></div>`；
  - `.sidebar-project-empty` 与会话行标题左对齐、字号 `12px`、颜色 `var(--text-tertiary)`、`user-select: none`，视觉清爽自然（参照 Codex 桌面版）；点击项目行可正常折叠与展开。

## 4. 验收标准
1. Rust 离线单测覆盖：
   - `braid-store`：事件与 turns 截断仓储单测；
   - `braid-provider-codex`：`revert_thread_to_turn_index` 离线 fake RPC 单测（验证先 `thread/read` 映射 `beforeTurnId` 再发 `thread/revert`）与 `outputDelta` 节流冲刷单测；
   - `braid-acp`：`fork_session` 调用 `session/fork` 离线单测；
   - `braid-core`：`task_edit_and_resend` 分别覆盖 Codex 原地回退重发、agy 截断 fork + 自动归档原会话重发、可选 `revert_files` 恢复工作区，以及 `TaskStatus::Failed` 下直接 `set_model` / `set_effort` 和 `prompt()` 恢复成功的完整集成单测。
2. 前端单测覆盖：
   - `transcript.test.ts`：收到 `error` 与异常 `turnCompleted` 后，残留 `inProgress`/`pending` 工具自动停转变为 `failed`；
   - `composer.test.tsx`：`failed` 状态任务允许切换模型/思考强度并直接输入发送新消息；
   - `ConversationView.test.tsx`：用户气泡靠右与超长折叠/点击展开、`schedule` 专用等待行与实时倒计时、后台任务汇总条、运行中终端 tail 尾部输出预览、「编辑并重发」弹窗/提交联动；
   - `WorkspaceRowMenu.test.tsx`（或 `SidebarMultiSelect.test.tsx`）：空项目点击可正常展开显示「暂无聊天」并可再次折叠，启用筛选无命中时显示「无匹配会话」。
3. `pnpm check` 全绿，保存至少 4 张验收截图到 `docs/handoff/assets/wp62-*.png`（用户气泡靠右与长文本折叠/展开态、编辑重发确认与 agy 归档分支体验、运行中终端尾部流式输出与等待任务汇总条、失败态可换模型发消息与空项目展开「暂无聊天」）。
4. 写交接文档 `docs/handoff/WP-62.md`，列出完整验收证据与遗留问题。
