# WP-65 Pi Agent Provider（`pi --mode rpc`）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-A |
| 类型 | Rust + 前端注册 |
| 依赖 | WP-11（`braid-core`）、WP-30（参考 `braid-provider-codex` 非 ACP 长驻进程池与流式映射架构） |
| 契约变更 | 无（`ProviderId` 为开放字符串 `"pi"`） |
| 新增依赖 | 无（全部复用 workspace 既有依赖，零新增外部 crate / npm 包） |
| 分支 | `wp/65-provider-pi` |
| Worktree | `d:\proj\Braid-wp65` |

## 本机实测基线与官方协议参考（2026-12-07 核验）

已在本机实测 `pi 1.8.0`（`@earendil-works/pi-coding-agent`，Windows npm 全局命令 `pi.cmd` / `pi.ps1`），其随包自带完整官方协议文档（可直接阅读参考，**严禁读取任何 `~/.pi` 下的凭据/密钥文件**）：
- `C:\Users\chentao\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\rpc.md`
- `C:\Users\chentao\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\rpc-commands.md`
- `C:\Users\chentao\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\json.md`
- `C:\Users\chentao\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\rpc-extension-ui.md`

本机实测关键发现（开发时必须遵守）：
1. **严格 LF 分帧与按 `id` 关联**：
   - `pi --mode rpc` 使用严格 JSONL（`\n` 分帧，剥离可选 `\r`；不得按 Unicode `U+2028`/`U+2029` 分行）。
   - 启动时与运行中用户扩展会异步推送 `extension_ui_request`（如 `setStatus`、`notify`、`setWidget`、`setTitle`、`set_editor_text`），它们会插队出现在任何 `response` 之前！客户端必须严格按命令 `id` 关联 `type: "response"`，绝不能依赖行顺序。
2. **元数据探测必须加 `--no-session`**：
   - `probe`、`list_models`、`list_commands` 派生临时 RPC 进程时必须传 `--mode rpc --no-session`，防止在 `~/.pi/agent/sessions` 制造垃圾会话文件。
   - 正常业务任务会话不传 `--no-session`（以 `cwd = spec.cwd` 启动），通过 `get_state` 获取 `sessionId` 与 `sessionFile`；恢复会话时传 `--mode rpc --session <sessionFile>`（或 `switch_session`）。
3. **模型 ID 内部可能包含 `/`**（极其重要）：
   - `get_available_models` 返回完整 `Model` 对象数组，含 `provider`、`id`、`name`、`reasoning`、`thinkingLevelMap`、`input`（含 `"image"`）、`contextWindow`、`maxTokens`。
   - 本机实测存在 `provider: "agy-router"`, `id: "codex/gpt-6-luna"` 这类 `id` 内含 `/` 的模型。
   - 统一编码为 Braid `ModelInfo.id = "{provider}/{id}"`，反解调用 `set_model` 时必须用 **`split_once('/')`** 拆回 `(provider, modelId)`（或查缓存表），绝不能按最后一个 `/` 拆分！
4. **运行终态以 `agent_settled` 为准**：
   - `prompt` 的 `response` 仅表示受理（`data.disposition`: `"started"` | `"queued"` | `"handled"`；若为 `"handled"` 说明扩展命令直接消费了输入且不会触发 `agent_settled`，应直接发出 `TurnCompleted`）。
   - 正常流式运行可能包含多轮工具调用、自动重试与上下文压缩，以 `agent_settled { aborted }` 作为整个 Braid 轮次结束的权威信号（`aborted: true` 映射为 `StopReason::Cancelled`）。

## 目标

为 Braid 接入一等公民本机 **Pi Agent** Provider（`provider_id = "pi"`），实现完整的长驻 JSONL RPC 客户端与事件映射，支持多提供商模型切换、思考强度切换、实时文本/思考/工具输出流、扩展弹窗审批、斜杠命令、上下文与 token 统计、中止取消、断点恢复与原生 fork。

## 负责范围

**新建独立 crate**：
- `crates/braid-provider-pi/**`（`Cargo.toml`、`src/{lib.rs, launch.rs, models.rs, probe.rs, transport.rs, mapper.rs, raw_log.rs, types.rs}` 及离线单测与 `#[ignore]` 真机测试）

**最小追加式注册改动（请控制在最小必要行数，便于与 WP-64 合并）**：
- `Cargo.toml`：在 `[workspace] members` 仅追加 `"crates/braid-provider-pi"`
- `apps/desktop/src-tauri/Cargo.toml`：仅追加 `braid-provider-pi = { path = "../../../crates/braid-provider-pi" }`
- `apps/desktop/src-tauri/src/state.rs`：加载 `pi` 持久化配置、构造并注册 `PiProvider`、支持 `provider_config_set` 热更新、在 `diagnostics_export` 与 `run_shutdown` 中纳入 `pi`
- `apps/desktop/src/styles/tokens.css`：在深/浅主题中仅追加 `--p-pi` token
- `apps/desktop/src/styles/ui.css`：仅追加 `.ui-provider-dot[data-provider="pi"]`
- `apps/desktop/src/features/settings/provider-meta.ts`：在 `builtinGuides` 仅追加 `pi` 项（登录命令 `pi auth`、安装与登录引导）
- `apps/desktop/src/features/conversation/ConversationHeader.tsx`：在 `providerLabel` 仅追加 `pi -> "Pi"`
- `apps/desktop/src/lib/ipc/mock.ts`（或既有 mock provider 列表）：可选补充 `pi` mock Provider（如新增请确保不破坏既有前端单测对 provider 数量/顺序的断言！）

**严格隔离红线（严禁修改）**：
- 严禁修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`；
- 严禁修改 `crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-store/**`；
- 严禁修改 `apps/desktop/src/features/conversation/{ConversationView.tsx, conversation.css}`、`apps/desktop/src/features/palette/**`、`apps/desktop/src/features/schedules/**`、`apps/desktop/src/features/onboarding/**`、`apps/desktop/src/features/import-sessions/**`；
- 严禁新增外部 Cargo / npm 依赖；严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

1. **进程与 JSONL RPC 传输层（`transport.rs` / `launch.rs` / `raw_log.rs`）**：
   - 使用 `braid_core::process`（Windows `CREATE_NO_WINDOW` + Job Object 进程树回收），彻底杜绝僵尸 `node`/`pi` 子进程。
   - Windows 可执行文件发现兼容 `pi.cmd`、`pi.exe`、`pi.bat` 及用户自定义路径，支持空格与中文目录。
   - 持续异步读取 stdout（按字节 `\n` 分帧），stderr 单独落诊断日志不混入协议解析。
   - 写每任务原始 JSONL 日志到 `spec.raw_log_path`（格式与既有 `agy`/`codex` 一致）。
   - 优雅退出：关闭 stdin 触发 Pi 有序退出，超时后再终止进程树。
2. **探测、模型与命令发现（`probe.rs` / `models.rs`）**：
   - `probe()`：
     - 发现 `pi` 可执行文件，缺失返回 `NotInstalled`；
     - 运行 `pi --version` 解析版本；
     - 用 `--mode rpc --no-session` 拉取 `get_state` 与 `get_available_models`：若存在可用模型则返回 `Ready`；若无可用模型/未配置提供商则返回 `NotLoggedIn` 并提示运行 `` `pi auth` `` 或配置 API Key 环境变量；
     - 填充 `ProviderCapabilities { load_session: true, set_model: true, set_mode: true, images: true, slash_commands: true, plan: false, usage: false }`。
   - `list_models()`：
     - 通过 `get_available_models` 获取模型，映射 `id = "{provider}/{id}"`、`display_name`（含清晰名称与来源区分）；
     - 根据 `model.reasoning` 与 `model.thinkingLevelMap` 映射 `efforts: Vec<Effort>`（支持 `low`/`medium`/`high`/`xhigh`/`max`），`is_default` 匹配 `get_state.model`；
     - 带 TTL 缓存避免高频重起进程。
   - `list_commands(cwd)`：
     - 通过 `--mode rpc --no-session`（在目标 `cwd` 下）调用 `get_commands`，将 extension/prompt/skill 命令映射为 `Vec<SlashCommand>`，带按 `cwd` 缓存。
3. **会话生命周期与流式事件映射（`lib.rs` / `mapper.rs`）**：
   - **启动与恢复**：
     - `start(spec, sink)`：在 `spec.cwd` 下启动 `pi --mode rpc`（如 `spec.mode` 为 `"read-only"` 可传 `--tools read,grep,find,ls`），调用 `get_state` 获取 `sessionFile`/`sessionId`，再按 `spec.model`（`set_model`）与 `spec.effort`（`set_thinking_level`）初始化，发出 `TaskEvent::SessionStarted`（附带模型、模式 `["default", "read-only"]` 与可用命令）。
     - `resume(spec, provider_session_id, sink)`：优先以 `--mode rpc --session <provider_session_id>` 启动恢复原会话文件。
     - `fork_session(spec, provider_session_id)`：启动 `--mode rpc --session <provider_session_id>`，发送 `{"type": "clone"}` 再调 `get_state` 返回新 `sessionFile`（原生末尾分支！）。
   - **提问与图片/文件引用**：
     - `prompt(turn_id, content)`：把 `ContentBlock::Text` 与 `ContentBlock::FileRef` 拼装为 `message`（**`ContentBlock::FileRef` 仅拼装为路径引用如 `@{path}`，严禁读取文件内容塞入上下文**），将 `ContentBlock::Image` 编码为 Pi `images: [{ type: "image", data, mimeType }]`，发送 `{"id": ..., "type": "prompt", ...}`。
     - `cancel()`：发送 `clear_queue` + `abort`。
     - `set_model` / `set_effort`：实时调用 `set_model` / `set_thinking_level`（`None` 映射回模型默认或 `"medium"`/`"off"`），并回传 `ModelChanged` 事件。
   - **流式事件映射（纯函数可单测）**：
     - `message_update.assistantMessageEvent`：
       - `text_delta` / `text_end` → `MessageDelta` / `MessageDone`
       - `thinking_delta` / `thinking_end` → `ReasoningDelta` / `ReasoningDone`
       - `toolcall_start` / `toolcall_end` → `ToolCallStarted`（按 `toolName` 精确分类：`read`/`grep`/`find`/`ls`→`Read`，`edit`/`write`→`Edit`，`bash`/`powershell`→`Execute`）
     - `tool_execution_start` / `tool_execution_update` / `tool_execution_end` → `ToolCallStarted` / `ToolCallUpdated`（将 `partialResult` / `result` 文本实时映射为 `ToolOutput::Terminal` 或 `ToolOutput::Text`，`isError: true` 映射为 `ToolStatus::Failed`）
     - `message_update.usage` 与轮次结束时的 `get_session_stats` → `TurnCompleted.usage`（含 `input_tokens`、`output_tokens`、`cache_read_tokens`、`context_used`、`context_size`）
     - `auto_retry_start` / `compaction_start` / `compaction_end` / `extension_error` → 柔和的 `TaskEvent::Notice`
     - `agent_settled { aborted }` → 刷出未闭合文本/思考块并发出 `TaskEvent::TurnCompleted`
   - **Extension UI 协议处理**：
     - 单向方法（`setStatus`、`setWidget`、`setTitle`、`set_editor_text`）：静默记录 debug 日志不阻断；`notify` 映射为 `TaskEvent::Notice`。
     - 阻塞对话框（`confirm`、`select`）：映射为 `TaskEvent::PermissionRequested`，在 `respond_permission` 中回发对应的 `extension_ui_response`（`confirmed: true/false` 或 `value: <option>` 或 `cancelled: true`）；`input` / `editor` 暂安全返回 `{ "type": "extension_ui_response", "id": ..., "cancelled": true }` 并提示 Notice，避免进程永久挂死。
4. **测试要求**：
   - 离线测试（**不依赖真实 `pi` 二进制**）：
     - JSONL LF 分帧测试（含 `U+2028`/`U+2029` 不误切行、CRLF 兼容）；
     - 异步 `extension_ui_request` 乱序插队时按 `id` 精确关联 `response` 测试；
     - 含 `/` 模型 ID（如 `agy-router/codex/gpt-6-luna`）编解码与 `thinkingLevelMap` 映射单测；
     - `mapper.rs` 全事件回放单测（文本、思考、工具局部流式输出、`confirm`/`select` 审批往返、`handled` 扩展命令、`agent_settled` 取消/完成、token 与上下文统计）；
     - 基于假脚本 / Mock RPC 子进程的端到端离线集成测试（含 Windows 8.3 短路径兼容与退出 0 残留进程验证）。
   - 真机测试：写 `#[ignore]` 集成测试，在验收时手动运行一次本机 `pi 1.8.0` 实测（`probe`、`list_models`、`list_commands`，如安全则验证一次轻量问答并清理测试会话），结果记录在 handoff 中。

## 验收标准

- [ ] `crates/braid-provider-pi` 编译通过，注册进 `AppState` 与前端设置页（含状态、版本、路径、模型列表开关、启停开关、自定义参数与环境变量）。
- [ ] 离线单测与假 RPC 集成测试全绿，不依赖真实 `pi` CLI。
- [ ] 本机 `#[ignore]` 真机冒烟测试实测通过（`probe`、`list_models`、`list_commands` 及会话启动），结果记录在 handoff 中。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace）。
- [ ] 保存至少 2 张验收截图到 `docs/handoff/assets/wp65-*.png`（设置页 Pi Provider 卡片、新建任务/对话选择 Pi 模型与思考强度）。
- [ ] 交接文档 `docs/handoff/WP-65.md` 完整记录验收证据、协议细节与改动清单。

## 交接

`docs/handoff/WP-65.md`。
