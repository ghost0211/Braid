# Codex App-Server Protocol Mapping (`braid-provider-codex`)

本文档基于 `codex-cli 0.173.0` 导出的官方 JSON Schema（[schema/](schema/)）以及 Windows 真机实测行为，定义 Codex `app-server` v2 JSON-RPC 协议与 Braid `Provider` / `ProviderSession` / `TaskEvent` 契约之间的完整映射。

## 1. 版本基线与 Schema 来源

- **验证版本**：`codex-cli 0.173.0`（Windows `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`）
- **最低兼容版本门槛**：`0.173.0`（`MIN_CODEX_VERSION = (0, 173, 0)`）
  - `probe()` 执行 `codex --version` 解析语义化版本（忽略 `codex-cli`、`v` 前缀及预发布后缀）；若低于 `0.173.0`，直接返回 `ProviderStatus::Error` 并在 `status_detail` 提示升级。
- **Schema 生成命令**：
  ```powershell
  codex app-server generate-json-schema --out crates/braid-provider-codex/schema
  ```
- **协议传输约定**：
  - 换行分隔（NDJSON）JSON-RPC over stdio，启动命令 `codex app-server --stdio`。
  - 实测 `codex app-server` 0.173.0 在服务端发出的响应、请求和通知中**省略** `"jsonrpc": "2.0"` 字段，并在通知上附带可选 `"emittedAtMs"`；服务端入站请求 `id` 从 `0` 起递增（支持 `i64` 与 `String`）。传输层对 `"jsonrpc"` 字段做宽容解析，并将入站与出站 ID 空间彻底隔离。
  - 客户端在 `initialize` 后必须立即发送 `initialized` 通知，并声明 `capabilities.experimentalApi = true`（用于启用 `collaborationMode`、`thread/settings/update` 等实验能力）。

## 2. 探测、版本门槛与登录判定

`Provider::probe()` 严格不读取任何凭据文件（不触碰 `~/.codex/auth.json`，不调用暴露 bearer token 的 `config/read`），采用以下三步探测：

1. **可执行文件发现**：
   - 若 `CodexConfig.executable` 为绝对路径或含路径分隔符，直接检查文件存在性（不回退 `PATH`）；若为裸命令名，在 `PATH` 中查找。
   - 未配置时先查 `PATH`，再回退平台默认安装路径：
     - Windows：`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`、`%LOCALAPPDATA%\codex\codex.exe`、`%LOCALAPPDATA%\codex\bin\codex.exe`、`%APPDATA%\npm\codex.cmd`、`%USERPROFILE%\.cargo\bin\codex.exe`
     - Unix：`~/.local/bin/codex`、`/usr/local/bin/codex`、`/opt/homebrew/bin/codex`、`~/.cargo/bin/codex`
   - 未找到返回 `ProviderStatus::NotInstalled` 与安装指引。
2. **版本门槛**：运行 `codex --version`（Windows 启用 `CREATE_NO_WINDOW`），解析版本号并与 `0.173.0` 比较；低于门槛返回 `ProviderStatus::Error` 并提示升级。
3. **登录态、模型与配额探测**：通过 `braid_core::process::spawn_agent_with_options` 启动短生命周期 `codex app-server --stdio -c mcp_servers={}`（禁用 MCP 避免探测阶段拉起用户本地 MCP 服务）：
   - `initialize` → `initialized` → `account/read { "refreshToken": false }`
   - **登录判定规则**（基于 `GetAccountResponse`）：
     - `account == null && requiresOpenaiAuth == true` → `ProviderStatus::NotLoggedIn`，`status_detail` 给出 `` `codex login` `` 指引。
     - `account != null`（`chatgpt` / `apiKey` / `amazonBedrock` / `gcp`）或 `requiresOpenaiAuth == false`（自定义网关 / 私有模型提供方，此时 `codex login status` 会误报未登录但 `app-server` 完全可用）→ 继续调用 `model/list`（分页拉取非隐藏模型）并缓存；若 `account != null`，额外尝试 `account/rateLimits/read` 预热配额缓存（失败不阻塞 `Ready`）。
   - `model/list` 成功返回非空列表则判定 `ProviderStatus::Ready`；若报未授权错误（如 `-32600` / `unauthorized`）则判 `NotLoggedIn`，其余错误判 `Error`。
   - 探测结束立即关闭 stdin 并终止 Job Object 进程树。

## 3. 进程模型（ADR-001 共享进程池）

- 复用 `braid_core::process::spawn_agent_with_options`，Windows 强制 `CREATE_NO_WINDOW` 并绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object，确保 `codex app-server` 及其派生的 MCP server / shell 子进程树在关闭或崩溃时完整回收。
- 池键为 `(provider_id = "codex", launch_signature)`：
  - `ProcessMode::Shared`（默认）：同启动参数与环境变量的任务共享 1 个 `codex app-server` 进程，通过 `threadId` 路由实现多任务并行无串台；同键并发拉起采用 singleflight 锁保证仅初始化一次。
  - `ProcessMode::PerTask`：池键混入 `task_id`，退化为每任务独立进程。
  - `ApprovalPolicy::FullAuto` 在进程启动参数中显式附加 `-c approval_policy="never" -c sandbox_mode="danger-full-access"`，因此与 `Ask` / `AutoEdit` 自动隔离在不同进程中。
- 共享进程本身以非任务工作目录（系统临时目录）启动，避免 Windows 下共享进程空闲保活期间锁定任务 worktree 或临时仓库目录；每个 thread 的实际工作目录通过 `thread/start`、`thread/resume` 与 `turn/start` 的 `cwd` 字段指定。
- 进程内最后一个会话关闭（`thread/unsubscribe`）后，默认空闲 60 秒自动退出；应用退出调用 `CodexProvider::shutdown_pool().await` 立即清理全部进程树。
- 进程异常崩溃时，向该进程上全部活跃会话补齐流关闭事件并广播 `TaskEvent::Error { recoverable: true, .. }`，同时从池中驱逐失效连接。
- 原始 JSON-RPC 收发帧按 `{"dir":"in|out","ts":<epoch_ms>,"msg":<json>}` 写入 JSONL，按 `threadId` / `conversationId` / 请求关联分流至各任务的 `SessionSpec.raw_log_path`，进程级报文（`initialize`、`model/list` 等）写入进程级日志。

## 4. 审批策略、沙箱与协作模式映射

| Braid `ApprovalPolicy` | 进程启动参数 | `thread/start` & `thread/resume` | `turn/start` | 行为说明 |
|---|---|---|---|---|
| `Ask` | 默认（无特殊覆盖） | `approvalPolicy: "untrusted"`<br>`sandbox: "workspace-write"`<br>`approvalsReviewer: "user"` | `approvalPolicy: "untrusted"`<br>`sandboxPolicy: {"type":"workspaceWrite"}`<br>`approvalsReviewer: "user"` | 未信任命令（含 Windows 下大多数 PowerShell 命令）与文件改动均触发服务端审批请求，进入 Braid 审批 UI |
| `AutoEdit` | 默认（与 `Ask` 共享进程） | `approvalPolicy: "on-request"`<br>`sandbox: "workspace-write"`<br>`approvalsReviewer: "user"` | `approvalPolicy: "on-request"`<br>`sandboxPolicy: {"type":"workspaceWrite"}`<br>`approvalsReviewer: "user"` | 工作区内文件改动（`apply_patch`）与工作区沙箱内操作自动执行，不反复打断；越权、网络或工作区外写入仍弹出审批；若收到 `fileChange` 审批，Braid `ApprovalBroker` 也会按 `ToolKind::Edit` 自动放行 |
| `FullAuto` | `-c approval_policy="never"`<br>`-c sandbox_mode="danger-full-access"` | `approvalPolicy: "never"`<br>`sandbox: "danger-full-access"`<br>`approvalsReviewer: "user"` | `approvalPolicy: "never"`<br>`sandboxPolicy: {"type":"dangerFullAccess"}`<br>`approvalsReviewer: "user"` | 全自动不弹审批且无沙箱限制；因启动参数不同落在独立共享池进程（符合 ADR-001 与架构 5.3 节） |

**协作模式（`SessionStarted.modes` 与 `ProviderSession::set_mode`）**：

| Braid Mode ID | 显示名 | Codex 映射 | 说明 |
|---|---|---|---|
| `default` | Default | 常规模式（退出 `plan` 时下发 `collaborationMode: { mode: "default", settings: { model, reasoning_effort, developer_instructions: null } }`） | 按任务审批策略正常执行 |
| `plan` | Plan | `collaborationMode: { mode: "plan", settings: { model, reasoning_effort, developer_instructions: null } }` | 先输出结构化计划，不直接修改 |
| `accept-edits`（兼容别名） | — | 将当前会话策略切换为 `on-request` + `workspaceWrite` | 兼容前端或调用方传入 ACP 风格模式名 |
| `read-only`（兼容别名） | — | 将当前会话沙箱切换为 `readOnly` | 只读分析模式 |

> 注：始终显式设置 `approvalsReviewer: "user"`，避免 Codex 将审批路由给内部 guardian subagent 导致绕过 Braid 审批栏。

## 5. 客户端 → 服务端请求映射

| Braid 方法 | Codex `app-server` 方法 | 关键参数与处理说明 |
|---|---|---|
| 进程握手 | `initialize` + 通知 `initialized` | `clientInfo: { name: "braid", title: "Braid", version }`，`capabilities: { experimentalApi: true }` |
| `Provider::probe` | `account/read` → `model/list` →（可选）`account/rateLimits/read` | `account/read` 传 `refreshToken: false`；分页收集 `model/list` 非隐藏模型 |
| `Provider::list_models` | `model/list`（命中缓存时复用） | 将 `supportedReasoningEfforts` 映射至 Braid `Effort`（`low`/`medium`/`high`/`xhigh`/`max`，忽略 `none`/`minimal`/`ultra`/`persistent`） |
| `Provider::usage` | `account/rateLimits/read`（辅以运行期 `account/rateLimits/updated` 缓存） | 优先读取实时快照；若未登录 OpenAI 账户返回 `-32600` 或全部配额窗口为空，返回 `Ok(None)` |
| `Provider::start` | `thread/start` + 可选 `skills/list` | `ephemeral: false` 保证后续可 `resume`；传入 `cwd`、`model`、`approvalPolicy`、`sandbox`、`approvalsReviewer: "user"`；发出 `SessionStarted` 并尝试拉取启用技能发出 `CommandsAvailable` |
| `Provider::resume` | `thread/resume` | `threadId: provider_session_id`、`excludeTurns: true`（避免拉回巨量历史）、重新应用 `cwd`/`model`/`approvalPolicy`/`sandbox`/`effort`/`mode`；发出 `SessionStarted` |
| `ProviderSession::prompt` | `turn/start` | 先发 `TurnStarted { turn_id: braid_turn_id, content }`；将 `ContentBlock` 转为 `UserInput`（`Text`→`text`，`Image`→`image` data URL，`FileRef`→`@path[:start-end]` 文本）；记录 `braid_turn_id ↔ codex_turn_id` 与起始累计 token 快照；请求返回后立即 return，进度经通知流输出 |
| `ProviderSession::cancel` | `turn/interrupt` | 先对挂起审批回复 `"cancel"`/`"abort"`/空权限，再以当前 `codex_turn_id` 调用 `turn/interrupt`（若 `turn/start` 尚未返回则记录取消标记并在返回后立即补发） |
| `ProviderSession::set_model` | `thread/settings/update`（best-effort）+ 后续 `turn/start.model` | 更新会话内目标模型并尝试立即同步服务端，同时发出 `ModelChanged` |
| `ProviderSession::set_mode` | `thread/settings/update`（best-effort）+ 后续 `turn/start.collaborationMode` | 更新会话内协作模式/策略并尝试立即同步服务端，同时发出 `ModeChanged` |
| `ProviderSession::respond_permission` | 回复对应入站服务端请求 ID | 见第 7 节审批决策映射 |
| `ProviderSession::shutdown` | `thread/unsubscribe` | 取消挂起审批、调用 `thread/unsubscribe`、注销路由并释放进程池租约 |

## 6. 服务端 → 客户端通知映射

| Codex 通知方法 | Braid `TaskEvent` | 映射细节 |
|---|---|---|
| `turn/started` | （内部状态同步） | 记录 `codex_turn_id`（`TurnStarted` 已在 `prompt()` 时携带 Braid ULID `turn_id` 发出） |
| `turn/completed` | 关闭未结束的流 +（失败时）`Error` + `TurnCompleted` | `status`: `completed`→`EndTurn`，`interrupted`→`Cancelled`，`failed` 按 `codexErrorInfo` 映射 `MaxTokens`/`Refusal`/`Error`；`usage` 为本轮 `tokenUsage.total` 增量；`duration_ms` 优先取 `turn.durationMs` |
| `item/started` | 见下方 `ThreadItem` 子表 | 启动工具调用或记录推理/消息起点 |
| `item/completed` | 见下方 `ThreadItem` 子表 | 补发未流式传输的文本、关闭消息/推理流、更新工具终态与输出、产出 `FileChanged` |
| `item/agentMessage/delta` | `MessageDelta` | `item_id: itemId`，`text: delta` |
| `item/plan/delta` | `MessageDelta` | 计划模式下的正文流式输出 |
| `item/reasoning/summaryTextDelta` | `ReasoningDelta` | `item_id: itemId`，按 `summaryIndex` 拼接段落 |
| `item/reasoning/summaryPartAdded` | （内部状态） | 标记推理摘要分段边界 |
| `item/reasoning/textDelta` | `ReasoningDelta` | 仅在该 item 未收到 summary delta 时输出，避免重复 |
| `item/commandExecution/outputDelta` | `ToolCallUpdated` | 累积终端输出（单 item 上限 256KB），发 `status: InProgress` + `ToolOutput::Terminal` |
| `item/fileChange/patchUpdated` | （内部状态） | 刷新缓存的待审批/进行中补丁清单 |
| `item/fileChange/outputDelta` | （内部状态） | 累积补丁应用输出供完成态回退使用 |
| `item/mcpToolCall/progress` | `ToolCallUpdated` | `status: InProgress` + `ToolOutput::Text` |
| `turn/plan/updated` | `PlanUpdated` | `TurnPlanStep { step, status }` → `PlanEntry { content, status, priority: None }`，连续重复去重 |
| `thread/tokenUsage/updated` | （内部累计，汇总至 `TurnCompleted.usage`） | 记录最新 `tokenUsage.total`；每轮完成时与轮次起点做差，覆盖多步工具调用总消耗 |
| `thread/name/updated` | `TitleSuggested` | `threadName` 非空时触发 |
| `thread/settings/updated` | `ModelChanged` / `ModeChanged` | 仅在值实际变化时发出（去重） |
| `model/rerouted` | `ModelChanged` + `Notice(Info)` | 同步重路由后的目标模型并提示原因 |
| `account/rateLimits/updated` | `UsageUpdated` + 更新 `Provider::usage()` 缓存 | 见第 8 节；空配额快照不推送 |
| `error` | `willRetry=true` → `Notice(Warning)`；`willRetry=false` → `Error` | 瞬态重试不误伤任务为 `Failed` |
| `warning` | `Notice(Warning)` | 过滤与进程级 `configWarning` 重复的 `"Codex is ignoring ..."` 静态配置告警（仅记 tracing 日志） |
| `serverRequest/resolved` | （内部清理） | 清理已被服务端关闭或超时的挂起审批记录 |
| `turn/diff/updated`、`thread/status/changed`、`mcpServer/startupStatus/updated`、未知通知 | 忽略（不报错） | 保留在原始 JSONL 日志中便于排障 |

### `ThreadItem` 细分映射

| `ThreadItem.type` | `item/started` | `item/completed` |
|---|---|---|
| `agentMessage` | 关闭未完推理流；若 `text` 非空发 `MessageDelta` | 若未收到 delta 且 `text` 非空先补 `MessageDelta`；发 `MessageDone` |
| `plan` | 同 `agentMessage` | 同 `agentMessage` |
| `reasoning` | 记录 `startedAtMs` | 若未收到 delta 则回退合并 `summary`/`content` 发 `ReasoningDelta`；非空时发 `ReasoningDone { duration_ms }` |
| `commandExecution` | 按 `commandActions` 推导 `ToolKind`（`read`→`Read`，`search`/`listFiles`→`Search`，其余→`Execute`）；发 `ToolCallStarted` + `ToolCallUpdated(InProgress)` | `completed`→`Completed`，`failed`/`declined`→`Failed`；发 `ToolCallUpdated` 携带 `ToolOutput::Terminal { output, exit_code }` |
| `fileChange` | 缓存 `changes` 供审批展示；按变更类型推导 `Edit`/`Delete`/`Move`；发 `ToolCallStarted` + `ToolCallUpdated(InProgress)` | 发 `ToolCallUpdated`（单文件带 `ToolOutput::Diff`）；若 `status == completed`，对每个位于工作区内的变更发 `FileChanged`（多文件用 `"{id}:{idx}"` 避免前端 transcript key 冲突） |
| `mcpToolCall` | `ToolCallStarted(ToolKind::Mcp, "{server}/{tool}")` + `ToolCallUpdated(InProgress)` | 提取 `result.content` 或 `error.message` 发 `ToolCallUpdated` |
| `dynamicToolCall` | `ToolCallStarted(ToolKind::Other, tool)` + `ToolCallUpdated(InProgress)` | 提取 `contentItems` 发 `ToolCallUpdated` |
| `collabAgentToolCall` | `ToolCallStarted(ToolKind::Other, tool)` + `ToolCallUpdated(InProgress)` | 发 `ToolCallUpdated` |
| `webSearch` | `ToolCallStarted(Search/Fetch, query)` + `ToolCallUpdated(InProgress)` | 发 `ToolCallUpdated(Completed)` |
| `imageView` | `ToolCallStarted(Read, path)` + `ToolCallUpdated(InProgress)` | 发 `ToolCallUpdated(Completed)` |
| `contextCompaction` | 忽略 | `Notice(Info, "上下文已压缩。")` |
| `enteredReviewMode` / `exitedReviewMode` | 忽略 | `Notice(Info, ...)` |
| `userMessage` / `hookPrompt` / `sleep` / `subAgentActivity` / 未知类型 | 忽略 | 忽略 |

## 7. 服务端 → 客户端请求映射（审批往返）

所有审批请求到达时先将对应 `itemId` 置为 `ToolCallUpdated { status: Pending }`，再发出 `PermissionRequested`；用户选择允许后立即恢复 `ToolCallUpdated { status: InProgress }` 并按原入站 `RequestId`（整数或字符串）回传响应。

| Codex 服务端请求方法 | Braid `PermissionOption` | 回复载荷 |
|---|---|---|
| `item/commandExecution/requestApproval` | `accept`（AllowOnce）<br>`acceptForSession`（AllowAlways）<br>`decline`（RejectOnce）<br>`cancel`（RejectAlways） | `{"decision": "accept" \| "acceptForSession" \| "decline" \| "cancel"}` |
| `item/fileChange/requestApproval` | `accept`（AllowOnce）<br>`acceptForSession`（AllowAlways）<br>`decline`（RejectOnce）<br>`cancel`（RejectAlways） | `{"decision": "accept" \| "acceptForSession" \| "decline" \| "cancel"}`（标题与详情结合缓存的 `fileChange` item 展示文件路径与 diff 预览） |
| `item/permissions/requestApproval` | `grant_turn`（AllowOnce）<br>`grant_session`（AllowAlways）<br>`deny`（RejectOnce） | `{"permissions": <requested>, "scope": "turn" \| "session"}`；拒绝返回 `{"permissions": {}, "scope": "turn"}` |
| `execCommandApproval` / `applyPatchApproval`（v1 兼容） | `approved`（AllowOnce）<br>`approved_for_session`（AllowAlways）<br>`denied`（RejectOnce）<br>`abort`（RejectAlways） | `{"decision": "approved" \| "approved_for_session" \| {"denied":{"rejection":"User rejected"}} \| "abort"}` |
| 其他服务端请求（`item/tool/call`、`item/tool/requestUserInput`、`mcpServer/elicitation/request`、`account/chatgptAuthTokens/refresh`、`attestation/generate` 等） | 不弹 UI | 立即返回 JSON-RPC 错误 `-32601 Method not found`，防止服务端阻塞 |

## 8. 配额与 Rate Limit 映射（对接 WP-33）

`RateLimitSnapshot`（来自 `account/rateLimits/read` 或 `account/rateLimits/updated`）按以下规则归一化为 `ProviderUsage { items, fetched_at }`：

- `primary`（`RateLimitWindow`）→ `UsageItem`：
  - `label`：按 `limitName` 与 `windowDurationMins` 格式化（如 `5h 限额`、`7d 限额`、`24h 限额`，带前缀时为 `{limitName} · 5h`）
  - `used_percent`：`Some((usedPercent as f32).clamp(0.0, 100.0))`
  - `resets_at`：Codex 协议时间为 Unix 秒（10 位整数），自动归一化为 Braid 契约的 Unix 毫秒（`< 10_000_000_000` 时乘以 `1000`）
- `secondary`（`RateLimitWindow`）→ 同上（如 `7d 限额`）
- `credits`（`CreditsSnapshot`，当 `hasCredits || unlimited || balance.is_some()`）→ `UsageItem { label: "Credits", used_percent: None, resets_at: None, detail: Some("无限制" | balance) }`
- `individualLimit`（`SpendControlLimitSnapshot`）→ `UsageItem { label: "个人限额", used_percent: Some((100 - remainingPercent).clamp(0, 100) as f32), resets_at: ms, detail: Some("{used} / {limit}") }`
- 多桶响应 `rateLimitsByLimitId` 非空时，优先将 `codex` 桶排首位，其余按 key 字典序合并。
- 若所有桶均为空（如自定义模型网关仅推送全 null 占位通知），返回 `Ok(None)` 且不发送空 `UsageUpdated`。

## 9. `codex-cli 0.173.0` 实测行为备注

1. **自定义模型提供方认证**：当 `~/.codex/config.toml` 配置了 `requires_openai_auth = false` 的自定义 provider 时，`codex login status` 会打印 `Not logged in`（退出码 1），但 `app-server` 的 `account/read` 返回 `{"account": null, "requiresOpenaiAuth": false}` 且 `model/list` 与会话完全可用。因此登录探测以 `account/read` 为准。
2. **模型工具差异**：在自定义网关上，Codex 系列模型（如 `codex/gpt-6-luna`、`codex/gpt-6.2-sol`）具备原生 `apply_patch` 工具并产出 `fileChange` 事件与 `turn/diff/updated`；非 Codex 模型（如 `gemini/gemini-4-hydrogen`）仅暴露 shell 执行工具。
3. **Windows 进程树与目录锁**：`codex app-server` 在启动 thread 时会按用户配置派生本地 MCP server 子进程；若不挂载 Windows Job Object 且将进程 cwd 设在任务仓库内，退出后可能短时间占用临时目录。通过 `braid_core::process` Job Object + 共享进程使用独立临时 cwd 彻底规避。
4. **多步工具调用的 Token 统计**：一轮对话中若发生多次模型推理（如工具调用 + 最终回复），`thread/tokenUsage/updated` 的 `last` 仅包含最后一次请求，而 `total` 为线程累计值；本适配器通过记录轮次起点的 `total` 快照并作差，得到整轮准确的 `TokenUsage`。
