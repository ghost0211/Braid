# WP-42 跨 Agent 任务转交（Handoff）与谱系链接

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-B |
| 类型 | Rust + 前端 |
| 依赖 | WP-30、WP-31、WP-59、WP-62、WP-64、WP-65 |
| 契约变更 | v1.12 兼容追加：`TaskParent` / `TaskParentKind`、`Task.parent`、`HandoffPreview`、`HandoffWorktreeMode`、`HandoffTaskInput`、`task_handoff_preview`、`task_handoff`；SQLite 新增迁移 `0007_task_parent.sql` |
| 新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/42-handoff` |
| Worktree | `d:\proj\Braid-wp42` |

## 目标

落地 FR-HND-01（原 WP-42 中的 `fork` 已在 WP-59 与 WP-62 完成，本次聚焦**跨 Provider 转交**与**任务谱系双向跳转**，同时放开 `fork_at` 让 OpenCode / Pi 也能触发原生 `fork_session`）：

1. 允许把任意进行完阶段工作的任务（例如 agy 写完方案、Codex 做完实现、OpenCode / Pi 查完问题）一键**转交给另一个 Provider / 模型**继续执行；
2. 自动生成结构化、可编辑的交接说明（原任务目标、最后一次计划与最近回复摘要、改动文件清单与精简 diff、用户补充说明）；
3. 支持默认复用原任务 cwd / worktree，或基于当前工作区/改动新建独立 worktree；
4. 在 `Task.parent` 持久化任务谱系（`handoff` 与 `fork` 均记录！），新旧任务互相显示可点击的「转交自 / 已转交至 / 分支自」跳转链接。

## 负责范围（严格隔离）

**可修改文件**：
- 契约与类型生成（v1.12 兼容追加）：
  - `crates/braid-protocol/src/{entities.rs, ipc.rs, lib.rs, bin/export-types.rs}`（**严禁修改 `FileReadResult`**，留给 WP-43）
  - `packages/protocol-ts/src/generated/**`（运行 `pnpm gen:types` 同步生成）
  - `docs/contracts/CHANGELOG.md`（登记 v1.12 Handoff 兼容变更）
- 数据库与核心转交引擎：
  - `crates/braid-store/migrations/0007_task_parent.sql`（新建：给 `tasks` 表新增 `parent_json TEXT` 列）
  - `crates/braid-store/src/{db.rs, tasks.rs, tests.rs}`（接入迁移 v7 与 `Task.parent` 读写，旧库升级默认 `None`）
  - `crates/braid-core/src/handoff.rs`（新建：交接摘要生成、精简 diff 截断控制、复用/新建 worktree 与转交创建逻辑）
  - `crates/braid-core/src/{lib.rs, core.rs, session.rs}`（暴露 `task_handoff_preview` / `task_handoff`；同步让 `fork_at` 写入 `Task.parent = Some(TaskParent { task_id, kind: Fork, turn_id })`，并移除 `fork_at` 中硬编码的 `agy`-only 限制，使任何实现了 `Provider::fork_session` 的 Provider（`agy`、`opencode`、`pi`）均可受益）
  - `crates/braid-core/tests/handoff_integration.rs`（新建离线集成测试）
- Tauri 命令桥接：
  - `apps/desktop/src-tauri/src/commands/{task.rs, mod.rs}`（新增 `task_handoff_preview`、`task_handoff`；注意不要触碰 `task_delete` 内其他无关逻辑）
- 前端转交弹窗、IPC 与谱系链接：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（仅追加 `taskHandoffPreview`、`taskHandoff`，**不要改动 `terminal*` 或 `fileRead`**）
  - `apps/desktop/src/features/handoff/**`（新建 `HandoffDialog.tsx`、`handoff.css`、`handoff.test.tsx`、`index.ts`）
  - `apps/desktop/src/features/conversation/ConversationHeader.tsx`（在「更多」菜单增加「转交给…」入口；在头部或标题旁展示紧凑可点击的「转交自 <任务> / 分支自 <任务>」与「已转交至 <任务>」跳转芯片）
  - `apps/desktop/src/features/conversation/conversation-header.css`
  - `apps/desktop/src/features/changes/InfoPanel.tsx`（可选：在任务信息区展示关联父/子任务谱系链接，点击直达）

**与 WP-41 / WP-43 的严格隔离红线（严禁修改）**：
- 严禁修改根 `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/src/state.rs`、`apps/desktop/src-tauri/src/commands/terminal.rs`；
- 严禁修改 `crates/braid-pty/**`、`crates/braid-core/src/diff.rs`、`crates/braid-protocol/src/ipc.rs` 中的 `FileReadResult`；
- 严禁修改 `apps/desktop/src/app/AppShell.tsx`、`apps/desktop/src/stores/ui.ts`、`apps/desktop/src/features/terminal/**`、`apps/desktop/src/features/artifacts/**`；
- 严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

### 1. 协议契约 v1.12 与 SQLite 迁移 0007

- `crates/braid-protocol/src/entities.rs`：
  - 新增 `TaskParentKind`（`Handoff`, `Fork`，`camelCase`）与 `TaskParent { task_id: TaskId, kind: TaskParentKind, turn_id: Option<TurnId> }`；
  - 在 `Task` 末尾追加兼容字段：
    ```rust
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub parent: Option<TaskParent>,
    ```
- `crates/braid-protocol/src/ipc.rs`：
  - `HandoffWorktreeMode`（`Reuse`, `NewWorktree`，默认 `Reuse`）；
  - `HandoffPreview { title: String, summary: String, changed_files: Vec<String>, has_worktree: bool, can_create_worktree: bool }`；
  - `HandoffTaskInput { source_task_id: TaskId, target_provider: ProviderId, model: Option<String>, mode: Option<String>, effort: Option<Effort>, approval_policy: ApprovalPolicy, worktree_mode: HandoffWorktreeMode, title: Option<String>, handoff_prompt: String }`；
- IPC 命令：
  - `task_handoff_preview(task_id: TaskId) -> HandoffPreview`
  - `task_handoff(input: HandoffTaskInput) -> Task`
- SQLite 迁移 `0007_task_parent.sql`：
  - `ALTER TABLE tasks ADD COLUMN parent_json TEXT;`
  - 保证从 v6（及更早版本）幂等升级，既有任务反序列化 `parent: None`。

### 2. 交接摘要生成与转交核心（`crates/braid-core/src/handoff.rs`）

- **`task_handoff_preview(task_id)`**：
  - 读取原任务事件与 diff，组装一份清晰、可直接由用户编辑的 Markdown 交接说明：
    1. **原任务目标**：首条用户消息摘要；
    2. **已完成进展**：最新一次 `PlanUpdated` 条目（含完成状态）与最后一条 Agent 回复摘要（合理截断防过长）；
    3. **当前代码改动**：改动文件列表（增删行数），若总 diff 较小（例如 ≤ 12 KB）附带精简 unified diff；超过阈值仅列文件清单并提示目标 Agent 按需查看；
    4. **补充说明占位**：预留清晰分段方便用户补充下一步指令。
  - 若原任务为无项目自由聊天（`__scratch__`），省略代码改动段并设置 `can_create_worktree: false`。
  - 若原任务为 SSH 远程工作区，正确筛选只允许转交给同 SSH 主机的可用 Provider（或由前端过滤同域 Provider）。
- **`task_handoff(input)`**：
  - 校验目标 Provider 已启用且非运行冲突（若原任务正在运行中，提示先停止或等待当前轮次结束再转交，避免并发写同一目录）；
  - **目录与 Worktree 策略**：
    - `Reuse`（默认）：新任务直接复用原任务的 `cwd` 与 `worktree` 引用信息（注：如复用原任务 `worktree`，删除其中一个任务时应注意仅在没有其他未删除任务共享同一 worktree 路径时才物理清理该 worktree 目录，避免误删另一任务的活跃工作树！这是一条非常关键的安全保护！）；
    - `NewWorktree`：在本地 Git 工作区上创建新独立 worktree；若原目录有未提交改动，安全说明或将变更复制到新 worktree（如未提交补丁应用失败则给出明确错误并清理临时目录，不留脏状态）。
  - 创建新任务：设置 `parent: Some(TaskParent { task_id: source.id, kind: TaskParentKind::Handoff, turn_id: last_turn_id })`，将用户编辑后的 `handoff_prompt` 作为首条提示词立即发送启动目标 Provider，并向原任务写入一条 `TaskEvent::Notice` 记录「已转交给 <目标 Provider>：<新任务标题>」。
- **`fork_at` 顺带完善**：
  - 所有 `task_fork` 创建的新任务均落盘 `parent: Some(TaskParent { task_id: source.id, kind: TaskParentKind::Fork, turn_id })`；
  - 移除 `session.rs` 中 `fork_at` 对 `source.provider == "agy"` 的硬编码限制，只要非活跃且位于已完成末尾轮次，直接调用 `provider.fork_session(&spec, id)`（`codex`/`mock` 默认返回 `Ok(None)` 无副作用，`agy`/`opencode`/`pi` 自动启用原生 fork！）。

### 3. 前端转交弹窗与双向谱系跳转

- **`HandoffDialog.tsx`**：
  - 从 `ConversationHeader` 的「更多（`...`）」菜单点击「转交给…」打开（支持所有已启用本地 Provider：Antigravity、Codex、OpenCode、Pi、Mock；SSH 任务仅列出同主机远端 Provider）；
  - 自动拉取 `api.taskHandoffPreview(task.id)` 填充可编辑的标题与交接说明文本框（支持重新生成/自定义补充）；
  - 提供目标 Provider 选择器、模型与思考档位选择器（复用 `useProviderModels` 与禁用模型过滤）、审批策略选择器，以及 Worktree 策略切换（复用当前目录/Worktree vs 新建 Worktree，无项目时自动隐藏）；
  - 提交后调用 `api.taskHandoff(input)`，将新任务写入 `useTasksStore` 并自动切换到新任务开始对话。
- **双向谱系跳转芯片（`ConversationHeader.tsx` & `InfoPanel.tsx`）**：
  - 若当前任务存在 `task.parent`，在标题栏（或紧邻分支信息处）显示克制的可点击芯片「转交自 <父任务标题>」或「分支自 <父任务标题>」，点击直接 `selectTask(parent.taskId)`；
  - 若 `useTasksStore` 中存在其他任务以当前任务为 `parent`（`kind === "handoff"`），显示「已转交至 <子任务标题>」（多个时显示下拉列表），点击直达对应子任务；
  - `InfoPanel` 同步列出关联的父/子任务谱系链接，确保在窄屏下也能清晰查看与跳转。

## 验收标准

- [ ] SQLite 0007 迁移幂等通过，旧库升级无损，新创建/转交/分支的任务均正确持久化与读取 `Task.parent`。
- [ ] Rust 离线集成测试验证：MockProvider A 任务生成改动与回复后，调用 `task_handoff_preview` 返回含目标/计划/回复/改动文件的结构化摘要；调用 `task_handoff` 转交给 MockProvider B 后，新任务携带 `parent(kind=Handoff)`、复用同一 `cwd`/worktree 并收到交接说明启动执行；同时验证共享 worktree 删除保护（删除其中一个任务不误删另一任务正在使用的 worktree 目录）。
- [ ] 验证 `task_fork` 写入 `parent(kind=Fork)` 且非 `agy` Provider 实现 `fork_session` 时可触发原生 fork。
- [ ] 前端测试验证：打开「转交给…」弹窗自动加载预览、可切换 Provider/模型/思考档位/权限并编辑交接说明提交、创建后自动跳转新任务、新旧任务头部均可双向点击跳转。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace、`pnpm build --debug`）。
- [ ] 保存至少 3 张验收截图到 `docs/handoff/assets/wp42-*.png`（转交给弹窗含自动摘要与多 Provider 选择、新任务头部「转交自」链接、原任务头部「已转交至」链接）。
- [ ] 交接文档 `docs/handoff/WP-42.md` 完整记录验收证据与改动清单。

## 交接

`docs/handoff/WP-42.md`。
