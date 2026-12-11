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
3. **Pi Agent（`pi` / `ssh:*:pi`）**：
   - `crates/braid-provider-pi/src/mapper.rs` 目前把 `extension_ui_request` 的 `select` 桥接成旧审批卡片，把 `input` / `editor` 直接自动回复 `cancelled: true` 跳过；
   - 改为将 `select` / `input` / `editor` 接入统一的 `TaskEvent::QuestionRequested(BlockingRpc)` + `ProviderSession::respond_question`，让 Pi 的选择与文本输入弹窗全部渲染为标准交互问卷卡片。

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

### 2. OpenCode 端到端离线验证（`crates/braid-provider-opencode`）

1. 在 `crates/braid-provider-opencode/tests/acp_integration.rs` 新增假 OpenCode ACP 集成测试：
   - 断言 `initialize` 收到 `clientCapabilities.elicitation.form`；
   - 模拟 OpenCode 2.5.1 真实 `question` 工具发出的 `elicitation/create`（含单选 + `_custom`、多选 + `_custom`、流程单选共 3 题），验证 Braid 发出合并后的 3 题 `TaskEvent::QuestionRequested(BlockingRpc)`（无重复 `_custom` 题！）；
   - 调用 `session.respond_question(...)` 回填单选、多选与自定义“其他”文本，断言假 OpenCode 收到精确 `{ action: "accept", content: { ... } }` 并完成本轮；
   - 再验证 `dismissed = true` 时假 OpenCode 收到 `{ action: "cancel" }` 且会话不断链。
2. 可选补充 1 条 `#[ignore]` 真机 `opencode acp` 握手能力冒烟测试（不消耗 Token）。

### 3. Pi Agent 扩展对话框升级为交互问卷（`crates/braid-provider-pi`）

1. **`mapper.rs`**：
   - 新增 `ExtensionUiOutcome::PromptQuestion { request_id, pending, events }` 与 `PendingExtensionQuestion { wire_id, kind: ExtensionQuestionKind }`；
   - `"select"`：映射为 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, questions: [QuestionItem { multi_select: false, allow_other: false, options: ... }] }`（保留精确原选项值映射，回答时回写 `{"type":"extension_ui_response","id":wire_id,"value":exact_option}`，跳过回写 `cancelled: true`）；
   - `"input"` 与 `"editor"`：不再自动取消！映射为 `TaskEvent::QuestionRequested { mode: QuestionReplyMode::BlockingRpc, questions: [QuestionItem { options: [], multi_select: false, allow_other: true, ... }] }`（回答时回写 `{"type":"extension_ui_response","id":wire_id,"value":custom_text}`，跳过回写 `cancelled: true`）；
   - `"confirm"` 保持现有 `PermissionRequested` 行为不变（维持既有审批单测与审批策略兼容）。
2. **`lib.rs`**：
   - `PiSessionState` 新增 `pending_questions: HashMap<String, PendingExtensionQuestion>`；
   - `PiSession` 实现 `ProviderSession::respond_question` 发送规范 `extension_ui_response`；
   - `cancel()` 与连接关闭时对所有挂起的 `pending_questions` 及时回复 `cancelled: true` 并清理。
3. **测试更新（`mapper.rs`、`tests/fake_pi/bin.rs`、`tests/offline_integration.rs`）**：
   - 更新/补充 `select`、`input`、`editor` 回答与取消的完整离线集成测试。

## 验收标准

1. **ACP 与通用自定义 ACP 测试（`crates/braid-acp`）**：
   - `mapper` 单测覆盖 `oneOf` 单选、`items.anyOf` 多选、`<key>_custom` 伴生合并、`boolean` / `number` / `integer` / 纯文本 / `isSecret` 映射，以及 `accept` / `cancel` 双向回包构造；
   - `fake_agent_integration.rs` 覆盖 `elicitation/create` 阻塞往返、自定义其他文本、取消/dismiss、`mode: "url"` 安全 `decline` 及 `cancel()` 清理防死锁；
   - `generic_acp.rs` 验证自定义 ACP 的 `elicitation/create` 与 `ask_question` 兜底映射；
   - `spike_replay.rs` 等全部既有 ACP 测试零回归。
2. **OpenCode 测试（`crates/braid-provider-opencode`）**：
   - `acp_integration.rs` 验证 `initialize` 声明 `elicitation.form`、OpenCode 3 题单选/多选/`_custom` 问卷阻塞往返与 `dismissed` 取消。
3. **Pi Agent 测试（`crates/braid-provider-pi`）**：
   - `mapper.rs` 与 `offline_integration.rs` 验证 `confirm`（审批）、`select`（单选问卷）、`input` / `editor`（自由文本问卷）回答与取消全链路通过。
4. **全量门禁**：
   - 运行 `pnpm check` 全绿（含 Biome、tsc、Vitest、`check:types`、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），撰写 `docs/handoff/WP-91.md`。
