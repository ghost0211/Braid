# WP-90 交互式问卷（Interactive Questionnaire）全链路支持与带附件防损修复

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W1（与 WP-87、WP-89 三路 100% 零文件冲突并行，高优先级体验修复） |
| 类型 | 兼容追加契约 `v1.24` + Core + 多 Provider 适配器 + 桌面端交互式问卷 UI |
| 依赖 | `main`（零 SQLite 迁移、零新增第三方 Cargo / npm 依赖） |
| 契约变更 | 兼容追加 `v1.24`（`TaskEvent::QuestionRequested` / `QuestionResolved`、`QuestionReplyMode`、`QuestionItem`、`QuestionOption`、`QuestionAnswer`、`PendingQuestion` 及 2 个 IPC 命令 `question_list_pending`、`question_respond`；仅向后兼容追加，不改动任何既有字段或枚举语义） |
| 允许新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/90-interactive-questionnaire` |
| Worktree | `d:\proj\Braid-wp90` |

## 背景与根因

实机使用中暴露出两个紧密关联的高痛点问题：
1. **缺少交互式问卷 UI**：当 Antigravity（`agy acp`）调用 `ask_question`、Codex（`codex app-server`）发起 `item/tool/requestUserInput` 或 Claude Code 发起 `can_use_tool(AskUserQuestion)` 时：
   - `agy acp` 发送了结构化 `tool_call` / `tool_call_update`（`name: "ask_question"`, `status: "pending"`, `rawInput.questions: [{ question, options, is_multi_select }]`）并附带纯文本回退列表后以 `stopReason: "end_turn"` 结束本轮，Braid 只渲染了一个普通的 `Run ask_question` 工具折叠条与纯文本，**没有任何单选/多选/其他输入/提交按钮交互**；
   - `codex` 对 `item/tool/requestUserInput` 直接回复 `-32601 Method not found` 导致问卷功能不可用；
   - `claude` 将 `AskUserQuestion` 误当作普通 `can_use_tool` 权限审批按钮（仅“允许一次/拒绝”），用户无法选择答案。
2. **回复问卷附带图片导致会话损坏（已实测抓取原始报文根因）**：
   - 在 `agy acp` 存在未答复的 `ask_question`（`status: "pending"`）时，若用户通过输入框同时附带图片与文字回复，会发出含 `image` 块的 `session/prompt`；
   - `agy acp` 立即返回 JSON-RPC 错误 `-32602`: `"Media attachments can't answer the agent's pending question; reply in text"`；
   - 随后 `braid-acp/src/provider.rs` 发射 `Error` + `TurnCompleted(Error)`，`event_bus.rs::handle_error` 直接移除活会话并将任务标为 `Failed`，导致原会话报错中断甚至难以恢复！

本工作包一次性根治上述两类问题：落地跨 Agent 统一的交互式问卷协议与高颜值桌面交互卡片，并彻底杜绝“待答问卷 + 媒体附件”触发 `-32602` 损坏会话。

## 负责范围

### 允许修改 / 新增的文件（与 WP-87、WP-89 100% 零交集）
- 契约与类型生成：
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.24 · WP-90`）
  - `crates/braid-protocol/src/{events.rs, ipc.rs, lib.rs, bin/export-types.rs}`
  - `crates/braid-protocol/tests/**`
  - `packages/protocol-ts/**`（经 `pnpm gen:types` 生成）
- Store 搜索兼容（零迁移）：
  - `crates/braid-store/src/search.rs`（补全 `TaskEvent::QuestionRequested` / `QuestionResolved` 文本提取）
- Core 编排与防损：
  - `crates/braid-core/src/{lib.rs, provider.rs, question.rs（新增）, event_bus.rs, session.rs, core.rs}`
- Provider 适配：
  - `crates/braid-acp/src/{provider.rs, pool.rs, mapper.rs, types.rs}` 及相关测试
  - `crates/braid-provider-agy/src/mapping.rs` 及测试
  - `crates/braid-provider-codex/src/{pool.rs, mapper.rs, types.rs, lib.rs}` 及测试
  - `crates/braid-provider-claude/src/{mapper.rs, lib.rs}` 及测试
  - `crates/braid-provider-mock/src/lib.rs` 及测试
- 桌面端 Tauri 桥接与前端 UI：
  - `apps/desktop/src-tauri/src/{lib.rs, commands/mod.rs, commands/approval.rs（或新增 commands/question.rs）}`
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/{transcript.ts, approvals.ts（或新增 questions.ts）}`
  - `apps/desktop/src/features/conversation/{ConversationView.tsx, rows.ts, QuestionCard.tsx（新增）, conversation.css}` 及对应单测
  - `apps/desktop/src/features/approvals/{ApprovalInbox.tsx, ApprovalBadge.tsx}`（如将阻塞型问卷纳入待处理角标/收件箱）
  - `apps/desktop/src/features/composer/{Composer.tsx, composer.css}`（待答 `promptReply` 问卷时的图片附件防错提示与拦截）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`
  - `docs/handoff/WP-90.md` 与 `docs/handoff/assets/wp90-*.png`

### 红线（严禁修改，确保与 WP-87 / WP-89 零冲突）
- **严禁修改** 根 `Cargo.toml`、`Cargo.lock`、`crates/braid-server/**`、`apps/android/**`、`apps/desktop/src-tauri/Cargo.toml`、`capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 零 SQLite 表结构迁移、零新增第三方 Cargo / npm 依赖；
- 严禁修改 `TaskStatus` 既有变体或删除/修改任何既有契约字段语义；
- Rust 常规测试不得依赖真实外部 CLI（全部使用离线单测、假 Agent / fake_codex / fake_claude 集成测试）；
- 严格通过 `i18n.test.ts` 与 `a11y.test.tsx` 全量门禁；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 具体实现要求

### 1. 兼容契约 `v1.24`（`braid-protocol` → `@braid/protocol-ts`）

1. **新增领域类型（`events.rs`、`ipc.rs`，全部 `#[serde(rename_all = "camelCase")]` + `TS`）**：
   - `QuestionReplyMode`：`BlockingRpc`（服务端阻塞等待回答，如 Codex / Claude）、`PromptReply`（本轮结束后通过下一条纯文本提示回答，如 Antigravity `agy`）。
   - `QuestionOption { id: String, label: String, #[serde(default, skip_serializing_if = "Option::is_none")] #[ts(optional = nullable)] description: Option<String>, #[serde(default)] recommended: bool }`
   - `QuestionItem { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] #[ts(optional = nullable)] header: Option<String>, prompt: String, options: Vec<QuestionOption>, #[serde(default)] multi_select: bool, #[serde(default)] allow_other: bool, #[serde(default)] is_secret: bool }`
   - `QuestionAnswer { question_id: String, #[serde(default)] selected_option_ids: Vec<String>, #[serde(default)] selected_labels: Vec<String>, #[serde(default, skip_serializing_if = "Option::is_none")] #[ts(optional = nullable)] custom_text: Option<String> }`
   - `TaskEvent` 末尾兼容追加 2 个变体：
     - `QuestionRequested { request_id: String, item_id: Option<ItemId>, #[serde(default, skip_serializing_if = "Option::is_none")] #[ts(optional = nullable)] title: Option<String>, mode: QuestionReplyMode, questions: Vec<QuestionItem> }`
     - `QuestionResolved { request_id: String, answers: Vec<QuestionAnswer>, #[serde(default)] dismissed: bool }`
   - `PendingQuestion { task_id: TaskId, task_title: String, provider: ProviderId, request_id: String, item_id: Option<ItemId>, title: Option<String>, mode: QuestionReplyMode, questions: Vec<QuestionItem>, requested_at: i64 }`
2. **新增 IPC 命令**：
   - `question_list_pending() -> Vec<PendingQuestion>`（TS：`questionListPending`）
   - `question_respond(task_id: TaskId, request_id: String, answers: Vec<QuestionAnswer>, dismissed?: bool) -> ()`（TS：`questionRespond`）
3. 更新 `export-types.rs` 并运行 `pnpm gen:types`，更新 `docs/contracts/CHANGELOG.md` 登记 `v1.24`。

### 2. Core 问卷协调与 `-32602` 防损机制（`braid-core`、`braid-acp`）

1. **`ProviderSession::respond_question`**：
   - 在 `crates/braid-core/src/provider.rs` 追加带默认实现的方法 `async fn respond_question(&self, _request_id: &str, _answers: Vec<QuestionAnswer>, _dismissed: bool) -> Result<()>`，不破坏既有第三方或 mock 实现。
2. **`QuestionBroker` 与事件流状态机（`question.rs`、`event_bus.rs`、`session.rs`、`core.rs`）**：
   - 收到 `TaskEvent::QuestionRequested`：
     - 若 `mode == BlockingRpc`：入队 `QuestionBroker`，将任务置为 `TaskStatus::AwaitingApproval`（复用既有状态，零破坏性变更，侧栏/看板/通知即刻联动！），并发送桌面通知 `Notification { kind: "approval", ... }`；
     - 若 `mode == PromptReply`：入队 `QuestionBroker`，不强制将任务锁死在 `AwaitingApproval`（允许本轮正常 `end_turn` 回到 `Idle`，且 **`TurnCompleted` 时不得清除 `PromptReply` 类型的待答问卷**！）；同时在用户发送通知时提示任务在等待问卷回答。
   - 调用 `BraidCore::question_respond(task_id, request_id, answers, dismissed)`：
     - **`BlockingRpc` 路径**：校验并移出 `QuestionBroker`，调用活会话的 `session.respond_question(request_id, answers, dismissed)`，持久化并广播 `TaskEvent::QuestionResolved`；若该任务已无其他待处理审批或阻塞问卷，恢复任务状态为 `TaskStatus::Running`。
     - **`PromptReply` 路径**：
       - 允许 `dismissed == true`（仅标记 `QuestionResolved { dismissed: true }` 折叠卡片，不发消息）或提交有效答案；
       - 将用户所选答案格式化为清晰、无歧义的纯文本（单题直接给出所选选项编号与文本/自定义文本；多题按 `1. <问题>\n-> [序号] <选项文本>` 逐题列出，自定义“其他”原样附带）；
       - 移出 `QuestionBroker`，持久化并广播 `TaskEvent::QuestionResolved`；
       - 调用 `SessionManager::prompt(task_id, vec![ContentBlock::Text { text }])` 纯文本续聊！
   - **重启恢复与手动纯文本回复联动**：
     - 若用户未点卡片而是直接在输入框发送**纯文本**消息回答 `PromptReply` 问卷，`SessionManager::prompt_locked` 自动将当前待答的 `PromptReply` 问卷标记为已回答（发射 `QuestionResolved`），防止旧问卷永久卡在待答态；
     - 若应用重启后内存 `QuestionBroker` 为空，通过检查最近持久化事件（存在未配对的 `QuestionRequested(PromptReply)` 且其后没有新的 `TurnStarted` 或 `QuestionResolved`）仍可识别任务处于待答 `PromptReply` 问卷状态，保证重启后点击历史未答问卷卡片仍能直接提交回答！
3. **彻底根治 `-32602` 带图回复损坏会话（双保险）**：
   - **第一道保险（发送前拦截，`SessionManager::prompt_locked`）**：当任务存在未回答的 `PromptReply` 问卷（内存或持久化状态）且本次 `content` 包含 `ContentBlock::Image` 时，**在写入 `TurnStarted` 与改变任务状态之前立即返回友好错误**（`BraidError::new("invalid_input", ...)`），保持任务 `Idle`、活会话不关闭、问卷卡片可继续提交！
   - **第二道保险（协议层兜底，`braid-acp/src/provider.rs` + `event_bus.rs`）**：若远端 ACP 仍返回 JSON-RPC `-32602` 且错误文案包含 `"pending question"` 或 `"Media attachments"`：
     - 识别为可恢复参数拒绝而非连接崩溃：**保留活 ACP 会话不断开**，将当前轮标记错误结束并恢复为可继续发送的状态（同时发射清晰的中文/可读提示告知用户“当前有待回答问卷，请移除图片附件后以纯文本回复”），**绝不销毁活会话或让原会话无法继续**！

### 3. 四大 Provider 精准适配

1. **Antigravity（`crates/braid-provider-agy/src/mapping.rs`）**：
   - 基于实测原始报文（`01M9832BSJACN5XABQM2ESQV2H.jsonl`）：
     `sessionUpdate: "tool_call"`（后续还会跟一条 `tool_call_update` `status: "pending"`），`name == "ask_question"`，`rawInput.questions`（兜底 `args.questions`）为 `{ question, options: string[], is_multi_select?: bool }` 数组；
   - 仅在 `sessionUpdate == "tool_call"` 时映射一次（避免 `tool_call_update` 重复发射），提取每个问题生成 `QuestionItem`（自动识别选项前缀 `"(Recommended)"` 置 `recommended = true` 并清理重复前缀、自动开启 `allow_other = true`、分配稳定 `id` 如 `q1`/`q2` 与 `opt_1`/`opt_2`），发射 `TaskEvent::QuestionRequested { request_id: tool_call_id, item_id: Some(tool_call_id), mode: QuestionReplyMode::PromptReply, questions }`。
2. **OpenAI Codex（`crates/braid-provider-codex`）**：
   - 在 `pool.rs` `on_request` 接入 `"item/tool/requestUserInput"`（严格按仓库已有 `schema/ToolRequestUserInputParams.json` 与 `schema/ToolRequestUserInputResponse.json`）：
     - 映射 `ToolRequestUserInputQuestion`（`id`、`header`、`question`、`isOther`、`isSecret`、`options: [{ label, description }]`）为 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, ... }`；
     - 挂起 JSON-RPC 请求至 `pending_questions`，实现 `ProviderSession::respond_question` 回复 `ToolRequestUserInputResponse { answers: HashMap<String, { answers: Vec<String> }> }`；取消或 `dismissed` 时返回空答案对象防止服务端挂死。
3. **Claude Code（`crates/braid-provider-claude`）**：
   - 在 `mapper.rs::map_can_use_tool` 识别 `tool_name == "AskUserQuestion"` 且 `input.questions` 为有效数组时，发射 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, ... }`（不再错映射成普通 `PermissionRequested`），保留原 `input` 与 `control_request.request_id`；
   - 实现 `ProviderSession::respond_question`：非 `dismissed` 时按 Claude Code 协议回写 `control_response`（`behavior: "allow"`，`updatedInput` 保留原 `questions` 并写入 `answers: { "<question>": "<label_or_comma_joined>" }`）；`dismissed` 时回写 `behavior: "deny"`。
4. **Mock Provider 与前端 Mock（`braid-provider-mock`、`apps/desktop/src/lib/ipc/mock.ts`）**：
   - 在 `mock.ts` 与 `braid-provider-mock` 内置确定性问卷演示场景（含单选含推荐标签、多选、自定义“其他”输入，以及 `PromptReply` 与 `BlockingRpc` 两种模式），便于 Vitest 与 Edge 实机截图验收。

### 4. 桌面端交互式问卷 UI 与防错体验（`apps/desktop/src`）

1. **Transcript 归约与去重（`stores/transcript.ts`、`features/conversation/rows.ts`）**：
   - 新增 `TranscriptQuestionItem`（`kind: "question"`）与 `TranscriptState.pendingQuestions`；
   - 正确归约 `questionRequested`、`questionResolved` 以及 `promptReply` 问卷后出现新 `turnStarted` 的隐式已答状态；
   - 未回答的问卷卡片绝不折叠进 `compact` 活动分组；
   - **去重 `agy` 纯文本回退列表**：当同一轮中 `question` 项紧邻的 `agent` 文本项仅为 `agy` 自动生成的 `- [1] ...` 题目复述时，自动折叠或抑制该重复纯文本行（避免同一份问卷在界面上显示两遍！仅隐藏精确匹配的纯文本回退，保留 Agent 问卷前的引导说明文字）。
2. **`QuestionCard.tsx`（交互式问卷卡片）**：
   - 仅使用 `styles/tokens.css` 既有 token，深浅双主题高对比度（WCAG AA ≥ 4.5:1），完整 ARIA 语义（`radiogroup` / `group` / `aria-checked` / `aria-label`）；
   - 待答态：
     - 展示卡片标题（如「需要你的确认 · 2 个问题」）、Provider 圆点；
     - 逐题渲染可选分组标签（`header`）、题干、带编号（`1`、`2`…）的选项卡片（单选用 radio 风格、多选用 checkbox 风格）、推荐徽章（`推荐` / `Recommended`）与选项说明（`description`）；
     - 当 `allowOther` 为真时，提供内联「其他」可选项与输入框（`isSecret` 为真时使用密码掩码输入）；
     - 底部操作栏：主按钮「提交回答」（全部题目均有选择或填写时可用，提交中展示 loading）+ 次按钮「跳过 / 取消」；
   - 已答态：收拢为紧凑清晰的已答摘要卡片，逐题展示用户选择的答案文本（刷新/重开任务依然完整回显）。
3. **Composer 图片防错拦截（`features/composer/Composer.tsx`）**：
   - 当当前任务存在未回答的 `promptReply` 问卷时，在输入框上方展示轻量提示条说明「当前有待回答问卷，可直接点击上方问卷提交，或纯文本回复（暂不支持附带图片）」；
   - 若用户草稿中包含图片附件，禁用/阻止直接发送并给出清晰提示，杜绝误触发 `-32602`。
4. **待处理提醒联动**：
   - `BlockingRpc` 类型的待答问卷同步纳入待处理角标/收件箱提示，切去别的任务时不会漏答。
5. **双语国际化（`zh-CN.ts` / `en.ts`）**：补齐全部中英文词条并通过 `i18n.test.ts` 与 `a11y.test.tsx`。

## 验收标准

1. **协议与 Rust 自动化测试**：
   - `braid-protocol`：新事件与 DTO 序列化往返测试 + `pnpm --filter @braid/protocol-ts check:types` 通过；
   - `braid-provider-agy`：用实测 `ask_question` 原始 JSON 样本验证 `tool_call`→`QuestionRequested`、`(Recommended)` 识别与 `tool_call_update` 去重；
   - `braid-provider-codex`：假 Codex 集成测试验证 `item/tool/requestUserInput` 阻塞往返（含回答与取消/dismiss）；
   - `braid-provider-claude`：假 Claude 集成测试验证 `can_use_tool(AskUserQuestion)` 往返与 `updatedInput.answers` 组装；
   - `braid-core` & `braid-acp`：验证 `BlockingRpc` 状态流转（`Running → AwaitingApproval → Running`）、`PromptReply` 跨 `TurnCompleted` 保活与纯文本格式化发送、带图回答被前置拦截且任务保持 `Idle` 不损坏会话、以及 `-32602 pending question` 协议兜底不销毁活会话。
2. **前端测试与实机 Edge 截图验收**：
   - Vitest 覆盖 `QuestionCard`（单选/多选/推荐标签/其他输入/密码输入/提交/已答回显/无障碍）、`transcript.ts` 归约与 `agy` 回退文本去重、`Composer` 待答问卷带图拦截、`i18n.test.ts` 与 `a11y.test.tsx` 全绿；
   - 至少 3 张 Edge 实测截图存入 `docs/handoff/assets/wp90-*.png`（深浅主题待答问卷卡片、多选/其他输入交互与已答摘要态、Composer 待答问卷带图提示态）。
3. **全量门禁**：
   - 运行 `pnpm check` 全绿，撰写完整 `docs/handoff/WP-90.md`。
