# WP-69 冷启动与休眠会话发消息即刻上屏与后台异步恢复

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.1 体验打磨 |
| 类型 | Rust + 前端（以 Rust 核心会话管理为主） |
| 依赖 | `v0.1.0`（WP-66 新建会话异步启动机制） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/69-instant-prompt-dispatch` |
| Worktree | `d:\proj\Braid-wp69` |

## 背景与实机现象

在 `v0.1.0` 正式版实机使用中，当应用冷启动刚打开，或已有会话休眠超过 30 分钟处于 `Disconnected` 态时，用户在输入框输入内容（含粘贴截图）并按发送：

- 输入框右侧红色停止按钮立即亮起（因为后端广播了 `TaskStatus::Starting`），
- 但输入框中的文字和图片迟迟没有清空，也没有立刻出现在上方对话记录中，需等待数秒甚至十几秒才上屏。

### 根因核实

- WP-66 仅对**新建会话**（`SessionManager::create_task`）实现了 `PreparedStart`「先落库 `TurnStarted` 立即返回，再后台异步启动 Provider 与首轮派发」。
- **老会话发消息**走 `SessionManager::prompt` -> `prompt_locked`（`crates/braid-core/src/session.rs` 约 1186～1262 行）：在 `AcquireOutcome::Acquired` 分支里同步 `await` 了 `connect_and_dispatch_prompt`，依次串行阻塞在：
  1. `registry.cached_or_probe(&provider)`（冷启动尚未缓存探测结果时触发冷探测）；
  2. `provider.resume(spec, session_id, sink)`（拉起 `agy acp` / `codex app-server` / `opencode` / `pi` 进程并执行 `initialize` + `session/resume` / `session/load`）；
  3. `git.snapshot(cwd)`（为本轮 Diff 建立基线树快照）；
  4. `session.prompt(turn_id, content)`（向子进程写入并派发本轮提示词，最后才发出 `TurnStarted` 事件）。
- 前端 `Composer.tsx`（210～214 行）必须等待 `await store.sendDirect(...)`（即 `task_prompt` IPC）返回后才清空草稿，且对话流等待 `TurnStarted` 落库广播后才渲染用户消息气泡，因此冷启动或休眠恢复期间整个发送体感被完全阻塞。

## 负责范围

- **Rust 核心会话异步派发**：
  - `crates/braid-core/src/session.rs`（`prompt` / `prompt_with_cursor` / `prompt_locked` / `execute_queued_task` / `connect_and_dispatch_prompt` / `reconnect_session` / `dispatch_prompt_with_turn_id` / `cancel` / `edit_and_resend` / `retry` 相关链路）
  - `crates/braid-core/src/event_bus.rs`（确认/补齐 `persisted_start` 在取消或失败时的清理，防止后续轮次误抑制）
  - `crates/braid-core/src/lifecycle.rs`（确认 `build_context_summary` 排除当前尚未完成/刚预写入的 `turn_id`，防止 `resume` 失败回退新建会话时把当前轮次提示词重复注入摘要）
  - `crates/braid-core/src/core.rs`（如需同步 `self.sessions.prompt(...)` 调用签名）
  - `crates/braid-core/tests/instant_prompt.rs`（新增集成测试，验证冷启动/休眠/慢 `resume` / 慢 `git.snapshot` 场景下 `prompt` 立即返回、用户消息立即可见、不重复出现、恢复阶段取消生效、恢复失败正确落到错误态而非卡死 `Starting`）
- **前端体验核验与微调（按需最小改动）**：
  - `apps/desktop/src/features/composer/{Composer.tsx, queue.ts}` 及 `ConversationView.tsx`（仅当发消息后存在自动滚底、输入清空时序、或 `starting` 态提示衔接问题时做最小补齐，并补充对应 Vitest 单测）

### 红线（不得修改）
- 不得修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`、`docs/contracts/CHANGELOG.md`；
- 不得放开 `apps/desktop/src-tauri/capabilities/main.json` 权限；
- 不得修改 `docs/STATUS.md`；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. `SessionManager::prompt` 复用 `PreparedStart` 实现即刻落库、即刻返回与后台派发

1. **前置快速同步校验（保持既有快速失败语义）**：
   - 保持 `task_is_active(&task.status)` 返回 `CONFLICT`；
   - 同步校验 `self.registry.get(&task.provider)?`（无效或未注册 Provider 仍同步报错返回，不落库脏轮次）；
   - 记录 `after_seq = task.last_event_seq`（位于写入新 `TurnStarted` 之前，确保 `schedules.rs` 的 `prompt_with_cursor` 游标语义 100% 不变）；
   - 若 `task.status == TaskStatus::Failed`，先执行 `reset_session_for_prompt` 将旧坏会话清理并置为 `Disconnected`（尽量避免在锁内阻塞过久；若旧会话已死直接摘除）。
2. **即刻预写入用户消息与 `Starting` 状态（目标 < 20 ms 返回 IPC）**：
   - 在获得调度器名额（`AcquireOutcome::Acquired`）或进入排队（`AcquireOutcome::Queued`）后，**立即**执行：
     - `maybe_apply_prompt_fallback_title(&mut task, &content)`；
     - `self.event_bus.flush().await`（确保此前所有增量事件已落库，序号严格单调）；
     - 写入 `turns` 表记录 `let turn = self.store.turns().insert(&task.id, &turn_id, now).await?`；
     - 持久化 `TaskEvent::TurnStarted { turn_id, content }`（通过 `append_history` 或等价持久化路径），立即 `note_turn_started(&task.id, turn_id, turn.idx, fallback_title)` 与 `broadcast_prepared_turn(envelope, turn_id)`；
     - 将任务状态更新为 `TaskStatus::Starting`、`unread = false` 并广播 `task_updated`；
     - 在 `self.prepared_starts` 中登记 `PreparedStart { turn_id, cancelled: AtomicBool::new(false) }`；
   - **当 `AcquireOutcome::Acquired` 时**：不再在 `prompt_locked` 内同步 `await connect_and_dispatch_prompt`，改为 `let sessions = Arc::clone(self); tokio::spawn(async move { sessions.execute_queued_task(queued).await });` 后**立即返回 `Ok((turn_id, after_seq))`**！（需要将 `prompt` / `prompt_with_cursor` / `prompt_locked` 等改为 `self: &Arc<Self>`，所有调用方 `core.rs`、`schedules.rs`、`session.rs` 均持有 `Arc<SessionManager>`）。
   - **当 `AcquireOutcome::Queued { ahead }` 时**：用户消息同样即刻落库上屏，并紧跟排队提示 `Notice`；待调度器后续出队调用 `execute_queued_task` 时复用同一个 `prepared_starts` 与 `turn_id`，绝不重复写 `TurnStarted` 或重复插 `turns` 行！
   - 注意：`edit_and_resend` / `retry` 如有复用 `prompt_locked` 或 `connect_and_dispatch_prompt`，需确保同样享受即刻上屏且无重复 `TurnStarted` 或遗漏 `prepared_starts` 清理。

### 2. 后台恢复、并行 Git 快照、取消与失败兜底（杜绝竞态与卡死）

1. **恢复会话与 `git.snapshot` 并发执行**：
   - 当任务属于 Git 工作区或 Worktree，且当前无热会话需要 `reconnect_session` 时，在后台异步任务中用 `tokio::join!` 并发执行 `reconnect_session` 与 `git.snapshot(cwd)`，避免先等数秒恢复 Agent 再串行跑 Git 快照；拿到快照后正常写入 `turns.set_trees(&turn_id, Some(&baseline), None)`。
   - 已有热会话（`Idle` 且 `sessions` 中存在连接）时，也因 `prompt` 已在后台执行，不会因为大型仓库的 `git.snapshot` 拖慢前端输入框清空与消息上屏！
2. **恢复阶段取消（`cancel`）完全响应**：
   - 在 `reconnect_session` 内外（`cached_or_probe` 前后、`provider.resume` 后、回退 `provider.start` 前后、`git.snapshot` 后）检查 `prepared.cancelled.load(Ordering::Acquire)`：一旦用户在恢复中途点击红色停止按钮，立即中止后续派发并安全关闭刚连上的会话（如果已建连），不向子进程发幽灵 prompt。
   - 取消后确保清理 `prepared_starts`、`event_bus` 的 `persisted_start` 与 `active_turn`，并将已插入的 `turns` 行按 `StopReason::Cancelled` 收尾（已有 `cancel` 发布 `TurnCompleted { stop_reason: Cancelled }` 时确认 `turns.finish` 与状态落回 `Cancelled` / `Idle` 正确）。
3. **后台恢复 / 派发失败绝不卡死在 `Starting`**：
   - 无论 `is_new_task` 还是老会话续聊，在 `execute_queued_task` 失败分支都必须：
     - 移除 `self.prepared_starts`；
     - 清理 `event_bus` 的 `persisted_start` 与 `active_turn`；
     - 释放调度器名额 `self.scheduler.release(&task_id)`；
     - 结束该 `turn_id`（`turns.finish(..., StopReason::Error, ...)`）并发布 `TaskEvent::Error`（或确保任务转为 `Failed` 并广播 `task_updated`），让界面立即解除停止按钮并允许用户重试或再次发消息！
4. **防上下文摘要重复注入当前消息**：
   - 检查 `crates/braid-core/src/lifecycle.rs` 中 `build_context_summary`：当 `provider.resume` 失败降级为新建会话并构造历史摘要时，由于当前轮次的 `TurnStarted` 已提前落库，**必须排除当前正在启动的 `turn_id`（或未完成的末尾 `TurnStarted`）**，避免把用户刚发出的这一句又塞进历史摘要重复发给模型两遍！

### 3. 前端配合验证（如已有完善行为则补测固化）

- 验证用户在冷启动/休眠会话点击发送后：
  1. `api.taskPrompt` 立即返回，输入框文字与图片芯片立刻清空；
  2. `TurnStarted` 事件驱动用户消息（含文字和图片）立刻渲染在对话底部，同时滚动跟底；
  3. 休眠提示条“会话已休眠，发送消息将自动恢复。”在切换为 `starting` 后立即消失；
  4. 恢复期间点击停止按钮可立即中断，不会残留 `starting` 态。
- 如发现 `Composer.tsx` / `queue.ts` / `ConversationView.tsx` 在上述链路存在小毛刺（如发送后未滚底、图片预览闪烁或重连中状态提示不清晰），做最小化精修并补前端 Vitest 用例。

## 验收标准

- [ ] 休眠（`Disconnected`）与冷启动会话发送消息（含纯文本与图文混合）时，`SessionManager::prompt` 不再等待 `cached_or_probe`、`provider.resume`、`git.snapshot` 或 `session.prompt` 完成，在落库 `TurnStarted` 并广播后立即返回（集成测试用 400ms+ 慢 `resume` 与慢 `snapshot` 断言 `prompt()` 返回耗时 `< 150ms` 且数据库已立即可查到 `TurnStarted` 事件）。
- [ ] Provider 实际发出自己的 `TurnStarted` 时不会产生重复用户气泡，且 `turns` 表仅有一条该轮记录、`turn.idx` 连续正确。
- [ ] 并发排队（`AcquireOutcome::Queued`）与直接获取名额（`AcquireOutcome::Acquired`）均支持即刻上屏，出队执行后不重复写 `TurnStarted`。
- [ ] 慢 `resume` 中途调用 `cancel()` 可立刻取消、关闭迟到的会话、发出 `Cancelled` 终态且不向 Provider 派发 prompt。
- [ ] 后台 `resume` + `start` 均失败时，任务不会卡死在 `Starting`，正确转入错误/失败态并释放调度名额，之后再次发送可正常恢复。
- [ ] `resume` 失败降级新建会话并注入历史上下文摘要时，不会把当前刚预落库的这轮用户输入重复编入历史摘要。
- [ ] 并发执行 `reconnect_session` 与 `git.snapshot` 正常工作，基线树 `baseline_tree` 正常落库，不破坏 `schedules.rs` 的 `prompt_with_cursor` 与既有全部 `braid-core` 测试。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-69.md`。

## 交接

`docs/handoff/WP-69.md`。
