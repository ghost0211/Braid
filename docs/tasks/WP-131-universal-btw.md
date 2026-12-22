# WP-131：全 Agent 通用 `/btw` 旁路提问（原生 + 隔离只读回退 + 输入框快捷触发）

- **分支**：`wp/131-universal-btw`
- **工作区**：`/home/chentao/projects/Braid-wp131`
- **契约版本**：兼容追加 **`v1.49`**（新增独立协议模块 `crates/braid-protocol/src/side_question.rs` + `bin/export-types.rs`，保留既有 `task_side_question(taskId, question) -> String` 完全兼容，新增 `task_side_question_v2(input: SideQuestionInput) -> SideQuestionResult`；零 SQLite 迁移、零新增依赖，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-129`、`WP-130`、`WP-132` 全部业务源码零冲突（独立 `crates/braid-core/src/side_question.rs` 与 `commands/side_question.rs`，不触碰 `skins/**`、`compare/**`、`workflows/**`、`AppShell.tsx`、`sidebar/**`）。

---

## 1. 背景与目标

目前 Braid 仅对 MiniMax 实现了原生 `mcode/session/btw` 旁路提问（WP-108）。当用户用 Antigravity、Codex、Claude Code、OpenCode、Pi、Kimi 或自定义 ACP 跑着一个耗时较长的任务时，如果想中途顺嘴问一句（如“你刚才为什么选方案 A 而不是 B？”、“这个接口在哪个文件里定义的？”），只能干等本轮结束或者另开新会话手动复制上下文。

本工作包将 `/btw` 旁路提问升级为**全 Agent 通用能力**，同时严格保护主任务不被打断、主上下文不被污染：

1. **独立协议模块（`crates/braid-protocol/src/side_question.rs`，契约 `v1.49`）**：
   - `SideQuestionMode`: `"native" | "isolated"`
   - `SideQuestionInput`: `{ taskId: TaskId, question: String, provider?: Option<ProviderId>, model?: Option<String> }`
   - `SideQuestionResult`: `{ answer: String, mode: SideQuestionMode, provider: ProviderId, model?: Option<String>, durationMs: u64 }`
   - 保留既有 `task_side_question(taskId, question) -> String` 内部直接委派，确保向后兼容；新增 `task_side_question_v2(input: SideQuestionInput) -> SideQuestionResult`。
2. **双轨旁路执行引擎（新建 `crates/braid-core/src/side_question.rs`）**：
   - **前置校验**：问题长度 `1..=4096` chars；任务存在且未归档；支持 `Idle`、`Running`、`AwaitingApproval`、`Disconnected` 状态（不再局限于已连热会话，休眠会话同样能问！）。
   - **轨 1（原生旁路通道 `mode = "native"`）**：
     - 当用户未指定切换其他 `provider` 且当前会话已连接活跃时，优先尝试调用 `session.side_question(question)`（如 MiniMax 原生 `mcode/session/btw`）；若成功则直接返回 `mode: "native"`。
   - **轨 2（全 Agent 隔离只读旁路通道 `mode = "isolated"`）**：
     - 当原生返回 `NOT_IMPLEMENTED`、会话休眠断开、或用户显式指定了其他答疑 `provider`/`model` 时，进入隔离只读执行路径：
       - **安全与隔离红线**：绝不持主任务锁、绝不打断或取消主轮次、绝不向 SQLite `tasks`/`turns`/`events` 写入任何记录、不进入主会话时间线；
       - **有界只读上下文构建**：从 SQLite 只读提取当前任务的上下文快照（任务标题与初始目标、最近 4 轮精简问答摘录、当前工作区名称与改动文件列表，总上下文严格封顶 `6,000` chars），拼接清晰的只读 `/btw` 提示词（明确告知 Agent 这是主任务之外的一次性只读旁路提问，禁止修改、创建、删除文件或执行破坏性命令，请简洁直接回答）；
       - **一次性受控临时会话**：解析目标 `provider`（校验已启用且与工作区主机兼容：本地项目用本地 Agent、SSH 项目用同主机 SSH Agent、无项目会话支持任意就绪本地/SSH Agent），通过 `provider.start(SessionSpec { approval_policy: ApprovalPolicy::Ask, ... }, ephemeral_sink)` 启动临时会话，单次 `prompt(...)` 收集 `MessageDelta`/`MessageDone` 文本直至 `TurnCompleted` / `Error`（带 `90s` 超时兜底，如意外弹出审批请求自动拒绝以守住只读红线！），结束或出错后**始终执行 `session.shutdown()` 清理临时进程**（严禁僵尸进程泄漏！）；
       - 保留原有 `task_side_question` 单元测试语义，并在 `side_question.rs` 中覆盖原生通道、隔离通道、运行中不阻塞主轮次、审批自动拒签、超时与进程清理、主机隔离校验等完整离线单测。
3. **前端全 Agent 入口与输入框 `/btw` 快捷触发**：
   - **顶栏按钮全量开放（`ConversationHeader.tsx`）**：对所有非归档会话展示 `<SideQuestion task={task} />`（不再仅限 MiniMax），包括运行中、待审批、空闲和休眠会话；
   - **输入框 `/btw <问题>` 快捷触发（`Composer.tsx`）**：
     - 用户在输入框输入 `/btw <问题>` 并发送时（即使当前任务正在运行中！），不写入主队列、不发主轮次、不打断正在执行的 Agent，而是直接拉起当前任务的旁路提问面板并立即提交该问题（输入纯 `/btw` 无正文时则打开旁路提问面板并聚焦输入框）；
   - **旁路提问面板升级（`SideQuestion.tsx` + `side-question.css`）**：
     - 支持外部打开/提交事件（供 Composer `/btw ` 联动）；
     - 面板内保留当前任务最近 10 条内存旁路问答历史（切换任务不丢、删除任务自动清理），回答支持完整 Markdown 渲染（复用 `Markdown` 组件）与一键复制；
     - 每条回答清晰标注执行模式徽章：「原生旁路」或「隔离只读（可能产生少量额外用量）」，并支持可选切换答疑 Agent/模型（默认跟随当前会话 Agent）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{side_question.rs, lib.rs, bin/export-types.rs}`
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.49`）
- **Rust 后端**：
  - `crates/braid-core/src/{side_question.rs, lib.rs, core.rs}`
  - `crates/braid-core/src/session.rs`（仅新增供 `side_question.rs` 读取活跃会话句柄的极简只读辅助方法与保持 `task_side_question` 兼容，**绝不改动主轮次/流式/审批核心逻辑**）
  - `apps/desktop/src-tauri/src/commands/{side_question.rs, mod.rs}`
- **前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/conversation/{SideQuestion.tsx, side-question.css, ConversationHeader.tsx（仅开放 <SideQuestion> 显示范围）, ConversationHeader.test.tsx}`
  - `apps/desktop/src/features/composer/Composer.tsx`（仅拦截 `/btw` 发送路由至旁路提问，不改排队/steering 主逻辑）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加/更新 `sideQuestion.*` 分区词条）
- **交接**：`docs/handoff/WP-131.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, skins.rs, workflow.rs}`、`crates/braid-store/**`
- `crates/braid-core/src/{skins.rs, compare.rs, workflow.rs}`
- `apps/desktop/src/features/{skins,compare,workflows,sidebar}/**`、`apps/desktop/src/app/AppShell.tsx`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core/src/side_question.rs` + `session.rs` 既有测试全绿）**：
   - 覆盖原生 `side_question` 命中返回 `mode = Native`；
   - 覆盖原生返回 `NOT_IMPLEMENTED` 或会话断开时无缝切入隔离只读通道返回 `mode = Isolated`，验证上下文快照包含目标与近轮摘要、审批请求自动拒绝、不污染主任务 `events`/`turns`、不中断运行中主任务、临时会话 `shutdown()` 必定被调用；
   - 覆盖问题空/超 4096 字符、归档任务、跨主机 SSH 校验拒绝；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`ConversationHeader.test.tsx` + `SideQuestion` / `/btw` 专项测试）**：
   - 覆盖任意 Agent（agy/Codex/Claude/MiniMax）会话显示 `/btw` 入口并成功展示「原生旁路」与「隔离只读」模式徽章、历史多条记录与复制/清空；
   - 覆盖在 `Composer` 中输入 `/btw 为什么选这个方案`（含任务运行中场景）自动打开旁路提问并提交，且绝不进入主队列或打断主轮次；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿（CSS 100% 仅用 `styles/tokens.css` 变量）。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-131.md`，在本分支提交，不推送、不合并 `main`。
