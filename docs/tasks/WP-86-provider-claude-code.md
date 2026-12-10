# WP-86 Claude Code Provider（原生双向 stream-json，支持官方订阅与 DeepSeek 等第三方网关）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 / M3 收口（原 WP-40 Claude 部分，与 WP-85 并行） |
| 类型 | Rust Provider 适配器 + 桌面端注册（零前端页面改造、零契约变更） |
| 依赖 | `main`（`apps/desktop/src-tauri/Cargo.toml` 已预挂载 `braid-provider-claude`，前端 `provider-meta.ts` / `ui.css` / `mock.ts` 已预留 `"claude"` 槽位） |
| 契约变更 | 无（零契约变更、零 SQLite 迁移） |
| 允许新增依赖 | 无（`crates/braid-provider-claude/Cargo.toml` 仅引用根 `Cargo.toml` 已锁定的 workspace 依赖：`async-trait`、`braid-core`、`braid-protocol`、`directories`、`parking_lot`、`serde`、`serde_json`、`thiserror`、`tokio`、`tracing`、`ulid`；dev 依赖 `tempfile`、`tracing-subscriber`） |
| 分支 | `wp/86-provider-claude-code` |
| Worktree | `d:\proj\Braid-wp86` |

## 背景与目标

本机已实测安装官方 Claude Code CLI（`C:\Users\chentao\.local\bin\claude.exe`，版本 `2.1.341 (Claude Code)`），其内置官方双向 JSONL 协议：
`claude -p --verbose --input-format stream-json --output-format stream-json --include-partial-messages --permission-prompts host`
并原生支持 `--permission-mode`（`default` / `acceptEdits` / `auto` / `plan` / `bypassPermissions`）、`--effort`（`low` / `medium` / `high` / `xhigh` / `max`）、`--model`、`--resume`、`--fork-session`、`claude auth status` 与 `claude update`。

本工作包交付生产级 `crates/braid-provider-claude`（模式与质量标杆对齐 WP-65 `crates/braid-provider-pi`），核心兼顾两类真实用户：
1. **官方 Anthropic / Claude 订阅用户（一等主路径）**：
   - 自动发现本机 `claude`（支持 `PATH` 以及 Windows `%USERPROFILE%\.local\bin\claude.exe`、`%APPDATA%\npm\claude.cmd`、`%LOCALAPPDATA%\Programs\claude\claude.exe`、`~/.bun/bin/claude.exe` 和 Unix `~/.local/bin/claude`、`/usr/local/bin/claude`、`/opt/homebrew/bin/claude`）；
   - 通过 `claude auth status` 判定官方订阅登录态，未登录时明确返回 `ProviderStatus::NotLoggedIn` 与含 `` `claude auth login` `` 的操作指引（自动对接设置页「复制登录命令」按钮）；
   - 完整支持标准模型（`default` / `sonnet` / `opus` / `haiku` 及初始化返回模型）、思考档位、审批交互（`Ask` / `AutoEdit` / `FullAuto` + `plan` 模式）、流式文本与思考块、工具调用与 `TodoWrite` 计划映射、会话恢复（`--resume`）、会话分支（`--fork-session`）、Token 与上下文窗口校准及 `claude update` 自更新。
2. **API Key 与第三方 Anthropic 兼容网关用户（如 DeepSeek、OpenRouter、LiteLLM）**：
   - 当 `claude auth status` 报告未登录官方订阅时，**绝不能粗暴判死为 `NotLoggedIn`**；
   - 通过零 Token 消耗的双向 `stream-json` 初始化探测（或识别 `ProviderConfig.env` / 进程环境中的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 及 `claude` 自身 `system/init` 握手返回的生效 `model` / `apiKeySource`）判定可用态（严禁直接读取 `~/.claude` 等凭据文件！）；
   - 自动将 `system/init` 返回的当前生效模型（如 `deepseek-chat` / `deepseek-reasoner`）或环境变量 `ANTHROPIC_MODEL` 置顶纳入可用模型列表，保证 DeepSeek 等第三方供应商开箱即用。
3. **底层远程 SSH 能力预留**：
   - 在 `ClaudeConfig` 中顺手提供 `with_ssh(ssh: Ssh)` 远程构造器与远程 `cd -P` 启动封装（参考 WP-83 `crates/braid-provider-pi/src/launch.rs`），并在离线测试中验证远程构造，方便后续一步挂载 `ssh:<host>:claude` 而无需返工核心 crate。

## 负责范围

### 专属目录（与 WP-85 100% 零交集）
- `crates/braid-provider-claude/Cargo.toml`
- `crates/braid-provider-claude/src/{lib.rs, launch.rs, probe.rs, transport.rs, mapper.rs, models.rs, types.rs, raw_log.rs}`
- `crates/braid-provider-claude/tests/{fake_claude/bin.rs, offline_integration.rs, real_claude_smoke.rs}`

### 共享文件（仅触碰本地 `claude` 相关独立区块，与 WP-85 严格错开）
- `crates/braid-core/src/updater.rs`：新增 `ReleaseSource::Claude`（`"claude"`，检测 `@anthropic-ai/claude-code` npm latest 或官方源，与 WP-85 仅新增的 `(_, "opencode")` 错开）
- `apps/desktop/src-tauri/src/state.rs`：仅注册本地 `claude_provider: Arc<ClaudeProvider>`（参照 `pi_provider` 在 `initialize`、`provider_config_set`、`provider_models`、`shutdown` 中接入，**严禁修改 `RemoteProviderKind` / `RemoteProviders` / `custom_acp_providers`**！）

### 红线（不得修改）
- **与 WP-85 严格隔离**：严禁修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`、`crates/braid-git/**`、`crates/braid-core/src/ssh.rs`、`crates/braid-acp/**`、`crates/braid-provider-opencode/**` 及任何 `apps/desktop/src/**` 前端文件！
- 零契约变更、零 SQLite 迁移、零新增第三方 Cargo/npm 依赖；严禁修改 `capabilities/main.json`、`tokens.css` 与 `docs/STATUS.md`；
- **严格禁止读取任何凭据文件**（严禁打开 `~/.claude.json`、`~/.claude/.credentials.json`、系统 Keychain 或打印 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` 值）；所有认证状态只能通过执行 `claude` CLI 子进程（`claude auth status` / `--no-session-persistence` 零 Token 握手）获取；
- Rust 常规测试不得依赖真实外部 `claude` CLI（使用 `tests/fake_claude/bin.rs` 离线全链路覆盖；针对本机真实 `claude.exe` 的冒烟测试标注 `#[ignore]`）；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 可执行文件发现与启动封装（`launch.rs`）

1. **Windows / Unix 发现顺序**（`find_claude_executable`）：
   - 若 `config.executable` 显式配置了路径或命令名，优先按配置解析（带路径分隔符/绝对路径直接校验文件，裸命令搜 `PATH`）；
   - 否则依次查 `PATH`（Windows 优先 `.exe` / `.cmd` / `.bat`）、Windows 常见路径（`%USERPROFILE%\.local\bin\claude.exe`、`%APPDATA%\npm\claude.cmd`、`%LOCALAPPDATA%\Programs\claude\claude.exe`、`%USERPROFILE%\.bun\bin\claude.exe`、`%LOCALAPPDATA%\pnpm\claude.cmd`）与 Unix 常见路径（`~/.local/bin/claude`、`~/.npm-global/bin/claude`、`~/.bun/bin/claude`、`/usr/local/bin/claude`、`/opt/homebrew/bin/claude`）；
   - Windows npm `.cmd` shim 沿用 `braid-provider-pi` 策略直接解包到 `node.exe` + `cli.js`，原生 `.exe` 直接启动；所有子进程在 Windows 设置 `CREATE_NO_WINDOW (0x0800_0000)` 严禁闪窗；
   - 剥离可能干扰嵌套运行的 `CLAUDECODE` 环境变量（避免从 Claude Code 内部拉起子进程报错）。
2. **会话启动参数构造**：
   - 标准双向流模式：`["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages"]`；
   - 权限模式映射：
     - `mode == "plan"` → `--permission-mode plan`
     - `approval_policy == FullAuto` → `--permission-mode bypassPermissions --allow-dangerously-skip-permissions`
     - `approval_policy == AutoEdit` → `--permission-mode acceptEdits --permission-prompts host`
     - `approval_policy == Ask`（默认）→ `--permission-mode default --permission-prompts host`（或按 CLI 支持的 `--permission-prompt-tool stdio` / `control_request` 桥接，先对本机 `claude 2.1.341` 实测确认确切控制协议字段！）
   - 思考档位：`--effort <low|medium|high|xhigh|max>`；
   - 模型：`--model <id>`（若非 `"default"` 且显式指定）；
   - 恢复与分支：恢复传 `--resume <session_id>`，分支传 `--resume <session_id> --fork-session`；
   - 探测模式务必传 `--no-session-persistence`，严禁在用户目录遗留垃圾探测会话！
   - 预留 `ClaudeConfig::with_ssh(ssh: Ssh)` 远程封装（本地用有效目录启动 `ssh.exe`，远端 `cd -P -- <quoted_cwd> || exit 44` + 安全环境变量导出）。

### 2. 兼容官方订阅与 DeepSeek 等第三方网关的零凭据探测（`probe.rs`）

1. 先运行 `claude --version` 解析版本号（如 `2.1.341`）；未找到返回 `ProviderStatus::NotInstalled` + 安装指引。
2. 零凭据认证与环境探测（不消费 API Token）：
   - 运行 `claude auth status`（兼容 JSON 或纯文本输出），解析是否已登录官方订阅；
   - 若已登录官方订阅 → 直接就绪，结合零 Token 初始化握手（或默认模型列表）填充模型目录；
   - 若 `claude auth status` 显示未登录官方订阅 → 执行一次短超时、零 Token 消耗的探测初始化（向 `claude -p --verbose --input-format stream-json --output-format stream-json --no-session-persistence` 发送 `{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize"}}` 或读取 `system/init` 握手帧，不发送任何 `user` prompt！），并结合进程/`config.env` 是否存在 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`：
     - 若握手返回 `apiKeySource` 非 `"none"` 或 `model` 已配置第三方网关（如 DeepSeek），或用户环境/`config.env` 已配置 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` → 判定为 **`ProviderStatus::Ready`**，并在模型目录中置顶纳入实际生效的模型（如 `deepseek-chat` / `deepseek-reasoner`）！
     - 若既未登录官方订阅也未检测到 API Key / 第三方网关 → 返回 **`ProviderStatus::NotLoggedIn`**，文案首条反引号命令保持 `` `claude auth login` ``（自动适配设置页复制登录命令按钮），同时说明也可配置 `ANTHROPIC_API_KEY` 或 DeepSeek 等第三方 Anthropic 兼容网关环境变量。
3. **本机实机协议验证（只读/零凭据，开发阶段先跑一次确认真实线格式）**：
   - 在实现 `types.rs` 与 `transport.rs` 前，先针对本机 `C:\Users\chentao\.local\bin\claude.exe` 用 `--no-session-persistence` 实测 `claude auth status` 与 `initialize` 控制请求/响应的真实 JSON 线格式，确保字段名 100% 与真实 `claude 2.1.341` 一致（严禁靠猜！）。

### 3. 双向 JSONL 传输、事件映射与会话生命周期（`transport.rs`、`mapper.rs`、`lib.rs`）

1. **传输层（`transport.rs`）**：
   - 严格 LF 分帧 JSONL 读写，支持并发接收 `system` / `stream_event` / `assistant` / `user` / `result` / `control_request` / `control_response`，并在原始日志开启时脱敏落盘到 `raw_log_path`。
2. **事件映射（`mapper.rs`）**：
   - `system` (`subtype == "init"`) → 提取 `session_id`、`model`、`slash_commands`，发射 `SessionStarted` 与 `CommandsAvailable`；
   - `stream_event`（Anthropic Messages API 流式块 `content_block_start` / `content_block_delta` / `content_block_stop`）：
     - `text_delta` → `MessageDelta` / `MessageDone`
     - `thinking_delta` → `ReasoningDelta` / `ReasoningDone`
     - `tool_use` → `ToolCallStarted`（按工具名精准分类 `Read`/`Edit`/`Write`/`Bash`/`Grep`/`Glob`/`WebFetch`/`Task`/`TodoWrite` 等）
   - `user`（`tool_result` 块）→ `ToolCallUpdated`（`Completed` / `Failed` 与输出文本）；若工具为 `TodoWrite`（或类似计划工具），同步解析 `todos` 发射 `TaskEvent::PlanUpdated`；
   - `assistant` 完整消息与 `result`（`subtype == "success" | "error_*"`）：
     - 避免与 `stream_event` 重复输出已流式推送过的文本（做好去重防重影！）；
     - 将 Claude `usage`（`input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`output_tokens`）按 Braid 统一口径归一化：`TokenUsage { input: input_tokens + cache_read + cache_creation, output: output_tokens, cached: cache_read, reasoning: None }`，并发射 `ContextUpdated` 与 `TurnCompleted`（自动汇入 WP-82 用量统计仪表盘！）；
   - `control_request`（`subtype == "can_use_tool"`）→ 桥接为 `TaskEvent::PermissionRequested`（选项 `allow` / `deny`），收到 `respond_permission` 后向 stdin 回写规范 `control_response`（允许带原 `updatedInput`，拒绝带 `message`）；
   - `cancel` → 发送 `control_request` `interrupt`（超时则优雅终止子进程），发射 `StopReason::Cancelled`；
   - 支持会话内 `set_model`、`set_mode`、`set_effort`、`resume`、`fork_session`（`--resume <id> --fork-session`）及 `update_cli`（`claude update`）。
3. **模型列表与思考档位（`models.rs`）**：
   - 合并标准官方模型（`default`、`sonnet`、`opus`、`haiku`）与握手探测/`ANTHROPIC_MODEL` 发现的自定义模型（如 `deepseek-chat`、`deepseek-reasoner`），去重并保留清晰中文/英文展示名与思考档位支持（`Low` / `Medium` / `High` / `Max`）。
4. **桌面注册（`apps/desktop/src-tauri/src/state.rs`）**：
   - 在 `AppState::initialize` 中加载 `"claude"` 的 `ProviderConfig` 并注册 `claude_provider`（与 `pi_provider` 完全对称），接入 `provider_config_set`、`provider_models(fresh)`、`provider_update` 与退出 `shutdown_all()`。

## 验收标准

1. **离线单元测试与集成测试（`crates/braid-provider-claude`）**：
   - `launch` 单测：Windows/Unix 可执行路径解析、npm `.cmd` 解包、`CLAUDECODE` 剥离、权限/思考/恢复/分支 CLI 参数构造，以及 `with_ssh` 远程安全 `cd -P` 启动参数；
   - `probe` 单测：覆盖未安装（`NotInstalled`）、官方订阅已登录（`Ready`）、未登录官方订阅但配置第三方网关如 DeepSeek（`Ready` 且模型列表含 `deepseek-chat`）、未登录且无网关（`NotLoggedIn` 且含 `` `claude auth login` ``）；
   - `mapper` 单测：覆盖 `system/init`、流式 `thinking_delta` + `text_delta`（且 `assistant` 汇总帧不重复输出）、`tool_use` + `tool_result`、`TodoWrite → PlanUpdated`、`can_use_tool` 审批往返、Token 含缓存统一口径归一化与 `ContextUpdated`、`result` 错误与取消映射；
   - `tests/offline_integration.rs`（配合 `tests/fake_claude/bin.rs`）：端到端跑通 `probe` → `list_models` / `refresh_models` → `start` + 流式问答 + 思考 + 工具 + `TodoWrite` 计划 + 权限审批允许/拒绝 + 取消 + `set_model`/`set_mode`/`set_effort` + `resume` + `fork_session` + `shutdown_all` 零残留进程；
   - `tests/real_claude_smoke.rs`：标 `#[ignore]` 的真机冒烟测试（可用本机 `claude.exe` 手工执行验证 `probe` 与模型发现，不消费过多 Token）。
2. **Core 与桌面注册单测**：
   - `crates/braid-core/src/updater.rs` 单测覆盖 `"claude"` 更新源路由；
   - `apps/desktop/src-tauri/src/state.rs` 单测验证 `"claude"` 启动注册、配置热更新、启停持久化与脱敏诊断导出（严禁泄露 `ANTHROPIC_API_KEY` 等环境变量值！）。
3. **全量门禁**：
   - 运行 `pnpm check` 全绿（含 Biome、tsc、Vitest、check:types、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），撰写 `docs/handoff/WP-86.md`（记录实测 `claude 2.1.341` 线格式核验结论与验收证据）。
