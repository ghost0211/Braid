# WP-91 全 Agent 交互式问卷补齐（OpenCode / 标准 ACP `elicitation/create` + Pi Agent + 通用 ACP）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W2（与 WP-88、WP-89 100% 零文件冲突并行） |
| 类型 | Rust Provider 与通用 ACP 协议适配器补齐（零契约变更、零前端改动、零 SQLite 迁移、零新增依赖） |
| 依赖 | `main`（复用 WP-90 已合入的 `TaskEvent::QuestionRequested` / `QuestionResolved` 与 `ProviderSession::respond_question`） |
| 契约变更 | 无（零 `braid-protocol` / `packages/protocol-ts` 改动、零前端 UI 改动、零 SQLite 迁移） |
| 允许新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/91-universal-agent-questionnaires` |
| Worktree | `d:\proj\Braid-wp91` |

## 背景与实测根因

WP-90 已完成跨 Agent 统一的交互式问卷协议（`v1.24`）、`QuestionBroker`、桌面端 `QuestionCard` 与 `agy` / `codex` / `claude` / `mock` 适配，但其余三大接入通道尚未补齐：

1. **OpenCode（`opencode` / `ssh:*:opencode`，已实机抓包与二进制源码核实根因）**：
   - OpenCode 2.5.1 的 `question` 工具在 ACP 模式下严格使用标准 **ACP `elicitation/create`（`mode: "form"`）** 协议；
   - OpenCode 在握手阶段检查客户端 `initialize.params.clientCapabilities.elicitation.form` 是否存在（非 `null`/非 `undefined`）；
   - 当前 `crates/braid-acp` 的 `ClientCapabilities` 仅发送 `fs` 与 `terminal`，未声明 `"elicitation": { "form": {} }`，导致 OpenCode 甚至不发请求就在 11ms 内直接报 `"The question couldn't be shown to the user in this client..."` 失败。
   - 一旦声明 `"elicitation": { "form": {} }`，OpenCode 会发送阻塞 JSON-RPC 请求 `method: "elicitation/create"`，params 含 `{ mode: "form", sessionId, toolCallId?, message, requestedSchema: { type: "object", properties, required } }`（其中单选为 `string + oneOf`，多选为 `array + items.anyOf`，自定义“其他”为伴生属性 `<key>_custom`，另支持 `boolean` / `number` / `integer` / 纯文本 `string`），并等待客户端回复 `{ action: "accept", content: { ... } }` 或 `{ action: "cancel" }`。
2. **通用自定义 ACP（`acp:*` / `ssh:*:acp:*`，如 Hermes / OpenClaw 等）**：
   - 通过在 `braid-acp` 原生实现 `elicitation/create`，所有遵循标准 ACP `elicitation/create` 规范的自定义 ACP Agent 自动零配置支持阻塞式问卷；
   - 对未实现 `elicitation/create`、但采用 `agy` 风格 `tool_call(name == "ask_question" | "AskUserQuestion")` + `rawInput.questions` 的自定义 ACP Agent，在 `GenericAcpFlavor` 补齐 `PromptReply` 兜底映射。
3. **Pi Agent（`pi` / `ssh:*:pi`，已实机复现两项严重缺陷并核实源码）**：
   - **缺陷 A（`FullAuto` 无限死循环 12,362 次 + 难以停止）**：`crates/braid-provider-pi/src/mapper.rs` 目前把 `extension_ui_request(select)` 错映射为 `PermissionRequested`，在 `FullAuto`（全自动）模式下触发 `ApprovalBroker` 无限自动点选第一项（Pi 的 `questionnaire` 扩展多选题通过循环 `ctx.ui.select()` 切换 `□ / ☑`，被自动反复点击上万次）；同时 `lib.rs::on_extension_ui_request` 未检查 `state.cancel_requested`，且 `cancel()` 先阻塞等待 `clear_queue` 再发 `abort`，导致死循环下几乎无法刹停。
   - **缺陷 B（`input` / `editor` 被直接跳过）**：目前 `input` / `editor` 直接回复 `cancelled: true` 丢弃。
   - **缺陷 C（内置 `/` 命令补全与 `/reload` / `/compact` 缺失）**：核实 Pi `rpc-mode.js`，`get_commands` 仅返回扩展命令/提示词模板/技能，不含 TUI 内置命令 `/reload` 与 `/compact`，且 RPC 模式未暴露 `reload` 指令，导致在 Braid 中输入 `/reload` 会被当普通文本发给模型，安装新插件后无法热重载。
   - 同步顺手补齐 OpenCode 冷启动 `/` 命令默认回退列表（当前 `OpenCodeFlavor::list_commands` 在首个活会话前返回空数组，导致新建任务输入 `/` 无补全）。

## 负责范围

### 允许修改 / 新增的文件（与 WP-88、WP-89 100% 零交集）
- `crates/braid-acp/src/{types.rs, pool.rs, mapper.rs, provider.rs, generic.rs, lib.rs}` 及 `crates/braid-acp/tests/**`
- `crates/braid-provider-opencode/tests/**`（及必要的 `src/` 最小调整，如不需要改动 `src/` 则仅补测试）
- `crates/braid-provider-pi/src/{mapper.rs, lib.rs}` 及 `crates/braid-provider-pi/tests/**`
- `crates/braid-provider-agy/tests/**`（如有握手断言需兼容新 `clientCapabilities.elicitation` 字段，仅调整断言，严禁破坏既有行为）
- `docs/handoff/WP-91.md`

### 红线（严禁修改，确保与 WP-88 / WP-89 零冲突）
- **严禁修改** 根 `Cargo.toml`、`Cargo.lock`、`crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`、`crates/braid-store/**`、`crates/braid-core/**`、`crates/braid-server/**`、`apps/desktop/**`、`apps/android/**`、`docs/STATUS.md`；
- 零契约变更、零 SQLite 迁移、零前端改动、零新增依赖；
- Rust 常规测试不得依赖真实外部 CLI（全部使用 `fake_agent` / 假 `opencode` / `fake_pi` 离线集成测试；真机 `opencode acp` 冒烟测试标 `#[ignore]`）；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 具体实现要求

### 1. 标准 ACP `elicitation/create`（`crates/braid-acp`）

1. **握手能力声明（`types.rs`、`pool.rs`）**：
   - `ClientCapabilities` 追加：
     ```rust
     #[serde(default, skip_serializing_if = "Option::is_none")]
     pub elicitation: Option<ElicitationCapabilities>,
     ```
     其中 `ElicitationCapabilities { #[serde(default, skip_serializing_if = "Option::is_none")] pub form: Option<serde_json::Value> }`；
   - `initialize` 默认发送 `"elicitation": { "form": {} }`（同时核对现有 `agy` 与 `spike_replay` 全部测试完全兼容不回归）。
2. **入站请求拦截与挂起（`types.rs`、`pool.rs`）**：
   - 新增 `ElicitationCreateParams { session_id, mode, tool_call_id?, message, requested_schema? }`；
   - 在 `pool.rs` `on_request` 中除 `"session/request_permission"` 外新增处理 `"elicitation/create"`：
     - 仅当 `mode` 为 `"form"`（或省略且含 `requestedSchema`）且 `requestedSchema` 能映射出至少 1 道 `QuestionItem` 时：
       - 生成 ULID `request_id`，挂起 `(wire_id, ElicitationMeta)` 到 `state.pending_elicitations`，发射 `TaskEvent::QuestionRequested { request_id, item_id: tool_call_id, title: Some(message), mode: QuestionReplyMode::BlockingRpc, questions }` 并返回 `InboundRequestAction::Deferred`；
     - 当 `mode == "url"` 或 schema 无有效字段时，立即返回 `InboundRequestAction::ReplyResult(json!({ "action": "decline" }))` 防阻塞；
     - 当 `session_id` 未注册时，立即返回 `InboundRequestAction::ReplyResult(json!({ "action": "cancel" }))`；
   - 会话 `cancel()` 或连接关闭时，对全部未决 `pending_elicitations` 回写 `{"action": "cancel"}` 并清空（防止服务端卡死）；
   - `on_notification` 若收到 `elicitation/complete` 静默忽略不报错。
3. **JSON Schema ↔ `QuestionItem` / `QuestionAnswer` 双向映射（`mapper.rs`）**：
   - 严格对齐 OpenCode 2.5.1 实测线格式（同时兼容标准 MCP/ACP JSON Schema）：
     - **伴生自定义字段合并**：当某选项字段 `<key>` 存在同前缀伴生字符串字段 `<key>_custom` 时，二者合并为**一道** `QuestionItem` 并设 `allow_other: true`，在 `ElicitationFieldMeta` 中记录 `custom_key: Some("<key>_custom")`（避免 UI 渲染出两道重复题！）；
     - **单选**：`type == "string"` 且存在 `oneOf`（`[{ const, title?, description? }]`）或 `enum`（`[...]`）→ `multi_select: false`，`options` 逐项映射（`id = const`，`label = title ?? const`，识别 `(Recommended)` 前缀置 `recommended: true`）；
     - **多选**：`type == "array"` 且 `items.anyOf` 或 `items.enum` → `multi_select: true`；
     - **布尔**：`type == "boolean"` → 2 项单选（`id: "true"` / `"false"`，标签 `"是"` / `"否"`）；
     - **自由文本 / 数值**：`type` 为 `"string"` / `"number"` / `"integer"` 且无枚举选项 → `options: []`、`allow_other: true`（若 `format == "password"` 或字段标识/标题明显为密钥类则 `is_secret: true`）；
     - 题干与标题：`header` 取 `prop.title`（无则省略），`prompt` 优先取 `prop.description`（若无则取 `prop.title` 或 `key`；与 OpenCode `question` 工具把 `header` 放 `title`、把 `question` 放 `description` 的映射精准吻合！）。
   - **回包构造（`build_elicitation_response`）**：
     - `dismissed == true` → `json!({ "action": "cancel" })`；
     - `dismissed == false` → `json!({ "action": "accept", "content": map })`：
       - 单选：用户选了预设项写入 `content[key] = selected_id`；用户填写了自定义“其他”时，若有 `custom_key`（如 OpenCode 的 `<key>_custom`）写入 `content[custom_key] = custom_text`（且不写冲突的 `content[key]`，让 OpenCode `fE` 直接采用 `custom_text`），无 `custom_key` 时写入 `content[key] = custom_text`；
       - 多选：写入 `content[key] = selected_ids`（数组）；若有 `custom_text`，存在 `custom_key` 时同步写入 `content[custom_key] = custom_text`，否则并入 `content[key]` 数组；
       - 布尔：写入 JSON `bool`；数值/整数：解析为 `i64`/`f64`（失败则保留字符串）；纯文本：写入字符串。
4. **`AcpSession::respond_question`（`provider.rs`、`pool.rs`）**：
   - 实现 `ProviderSession::respond_question(&self, request_id, answers, dismissed)`：从 `pending_elicitations` 取出挂起项并经 `conn.reply_elicitation(wire_id, payload)` 回复 JSON-RPC result；未找到返回 `BraidError::NOT_FOUND`。
5. **自定义 ACP Agent 兜底（`generic.rs`）**：
   - `GenericAcpFlavor` 自动继承标准 ACP `elicitation/create`；
   - 对未实现 `elicitation/create` 而通过 `tool_call`（`name` 为 `"ask_question"` 或 `"AskUserQuestion"` 且 `rawInput.questions` / `args.questions` 为有效题组数组）发起问卷的自定义 ACP Agent，补一层 `extra_mapper` 通用 `PromptReply` 兜底映射（与 `agy` 同口径，仅在 `sessionUpdate == "tool_call"` 时映射一次防重复）。

### 2. OpenCode 端到端离线验证与冷态 `/` 补全兜底（`crates/braid-provider-opencode`）

1. **冷态 `/` 命令默认兜底（`src/lib.rs`）**：
   - 当 `lookup_cached_commands(cwd)` 为空（尚未在本轮应用生命周期跑过活 OpenCode 会话）时，返回 OpenCode 2.5.1 实测标准内置命令列表（`init`、`review`、`compact`、`goal`、`automation`、`opencode`、`report`、`browser`），确保新建 OpenCode 会话时输入 `/` 立即可补全；一旦活会话推送 `available_commands_update`，缓存自动热覆盖为完整列表（含全部本地 skills）。
2. **离线集成测试（`crates/braid-provider-opencode/tests/acp_integration.rs`）**：
   - 断言 `initialize` 收到 `clientCapabilities.elicitation.form`；
   - 模拟 OpenCode 2.5.1 真实 `question` 工具发出的 `elicitation/create`（含单选 + `_custom`、多选 + `_custom`、流程单选共 3 题），验证 Braid 发出合并后的 3 题 `TaskEvent::QuestionRequested(BlockingRpc)`（无重复 `_custom` 题！）；
   - 调用 `session.respond_question(...)` 回填单选、多选与自定义“其他”文本，断言假 OpenCode 收到精确 `{ action: "accept", content: { ... } }` 并完成本轮；
   - 再验证 `dismissed = true` 时假 OpenCode 收到 `{ action: "cancel" }` 且会话不断链。
3. 可选补充 1 条 `#[ignore]` 真机 `opencode acp` 握手能力冒烟测试（不消耗 Token）。

### 3. Pi Agent 交互问卷、防死循环刹停与内置 `/reload` / `/compact`（`crates/braid-provider-pi`）

1. **`mapper.rs`（彻底根治 `FullAuto` 自动乱点死循环）**：
   - 新增 `ExtensionUiOutcome::PromptQuestion { request_id, pending, events }` 与 `PendingExtensionQuestion { wire_id, kind: ExtensionQuestionKind }`；
   - `"select"`：从 `PermissionRequested` 升级为 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, questions: [QuestionItem { multi_select: false, allow_other: false, options: ... }] }`（走 `QuestionBroker`，**`FullAuto` 审批策略绝不自动代答**，彻底杜绝多选循环插件被自动狂点！保留精确原选项值映射，回答时回写 `{"type":"extension_ui_response","id":wire_id,"value":exact_option}`，跳过回写 `cancelled: true`）；
   - `"input"` 与 `"editor"`：不再自动取消！映射为 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, questions: [QuestionItem { options: [], multi_select: false, allow_other: true, ... }] }`（回答时回写 `{"type":"extension_ui_response","id":wire_id,"value":custom_text}`，跳过回写 `cancelled: true`）；
   - `"confirm"` 保持现有 `PermissionRequested` 行为不变（维持既有审批单测与审批策略兼容）。
2. **取消刹停加固（`lib.rs`）**：
   - `SessionTransportHandler::on_extension_ui_request`：加锁检查 **`if state.cancel_requested`**，若正在取消中且为阻塞型弹窗（`confirm` / `select` / `input` / `editor`），**不发任何 `TaskEvent`、不入队 `pending_*`，直接立即回写 `{"type":"extension_ui_response","id":request.id,"cancelled":true}`**，彻底阻断扩展死循环在取消后继续刷屏！
   - `PiSession::cancel()`：先置 `cancel_requested = true`，立即清空并向全部挂起 `pending_dialogs` 与 `pending_questions` 回写 `cancelled: true`，**优先发送 `abort`**（`clear_queue` 改在 `abort` 之后或短超时 `<= 2s` 尽力执行，严禁因 `clear_queue` 卡住拖慢停止！）。
   - `agent_settled` 与连接关闭时同步清理 `pending_questions`。
3. **内置 `/` 命令补全与真实执行（`models.rs`、`lib.rs`）**：
   - `convert_pi_commands` / `list_commands` 自动合并 Pi 内置命令（若 `get_commands` 未包含则补齐，去重）：
     - `reload`（`"重新加载 Pi 扩展、技能、提示词模板与模型（保留当前会话）"`）
     - `compact`（`"压缩当前会话上下文"`, `input_hint: Some("[可选压缩指令]")`）
   - 在 `PiSession::prompt` 中识别纯文本斜杠命令（不消费 LLM Token）：
     - **`/compact [customInstructions]`**：调用 Pi 原生 RPC `{"type":"compact", ...}`，完成后发 `TaskEvent::Notice { level: Info, message: "上下文已压缩" }` 与 `TurnCompleted(EndTurn)`（若失败发错误提示并正常结束轮次）；
     - **`/reload`**：热重启当前 `PiSession` 的底层 `pi --mode rpc` 子进程（若已有 `session_file` 则带 `--session <session_file>` 无损保留全部上下文历史，并重放当前 `model` / `effort` / `mode` 配置），刷新 `transport_slot`，重新调用 `get_commands` + `get_available_models`，清空 `PiProvider` 命令/模型缓存，广播新的 `TaskEvent::CommandsAvailable` 与 `TaskEvent::Notice { level: Info, message: "已重新加载 Pi 扩展、技能与命令（共 N 条）" }`，最后发 `TurnCompleted(EndTurn)`！
4. **测试更新（`mapper.rs`、`models.rs`、`tests/fake_pi/bin.rs`、`tests/offline_integration.rs`）**：
   - 覆盖 `confirm`（审批）、`select` / `input` / `editor`（问卷回答与跳过）、`cancel_requested` 期间扩展连发 `select` 立马自动 `cancelled: true` 且秒级刹停、以及 `/compact` 与 `/reload`（热重启加载新增扩展命令并保留 `session_file`）。

## 验收标准

1. **ACP 与通用自定义 ACP 测试（`crates/braid-acp`）**：
   - `mapper` 单测覆盖 `oneOf` 单选、`items.anyOf` 多选、`<key>_custom` 伴生合并、`boolean` / `number` / `integer` / 纯文本 / `isSecret` 映射，以及 `accept` / `cancel` 双向回包构造；
   - `fake_agent_integration.rs` 覆盖 `elicitation/create` 阻塞往返、自定义其他文本、取消/dismiss、`mode: "url"` 安全 `decline` 及 `cancel()` 清理防死锁；
   - `generic_acp.rs` 验证自定义 ACP 的 `elicitation/create` 与 `ask_question` 兜底映射；
   - `spike_replay.rs` 等全部既有 ACP 测试零回归。
2. **OpenCode 测试（`crates/braid-provider-opencode`）**：
   - `acp_integration.rs` 验证 `initialize` 声明 `elicitation.form`、冷态 `list_commands` 返回默认内置命令列表且活会话推送后热覆盖、OpenCode 3 题单选/多选/`_custom` 问卷阻塞往返与 `dismissed` 取消。
3. **Pi Agent 测试（`crates/braid-provider-pi`）**：
   - `mapper.rs`、`models.rs` 与 `offline_integration.rs` 验证 `confirm`（审批）、`select`（单选问卷，在 `FullAuto` 下绝不自动点击）、`input` / `editor`（自由文本问卷）回答与取消、`cancel_requested` 期间新弹窗立即回 `cancelled: true` 防死循环，以及 `/compact` 与 `/reload`（重启底层子进程热加载新扩展命令并保留 `session_file`）全链路通过。
4. **全量门禁**：
   - 运行 `pnpm check` 全绿（含 Biome、tsc、Vitest、`check:types`、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），撰写 `docs/handoff/WP-91.md`。
