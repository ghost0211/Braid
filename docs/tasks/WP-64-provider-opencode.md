# WP-64 OpenCode Provider（`opencode acp`）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-A |
| 类型 | Rust + 前端注册 |
| 依赖 | WP-12（`braid-acp`）、WP-13（参考 `braid-provider-agy`）、WP-49/WP-56（外部会话导入） |
| 契约变更 | 无（`ProviderId` 为开放字符串 `"opencode"`） |
| 新增依赖 | 无（全部复用 workspace 既有依赖，零新增外部 crate / npm 包） |
| 分支 | `wp/64-provider-opencode` |
| Worktree | `d:\proj\Braid-wp64` |

## 本机实测基线（2026-12-07 核验）

已在本机实测 `opencode v2.4.5`（Windows npm 全局命令 `opencode.cmd` / `opencode.ps1`）：
- `opencode --version` 输出 `opencode v2.4.5`。
- `opencode acp` 启动标准 ACP v1 JSON-RPC 服务端：
  - `initialize` 返回：
    - `protocolVersion: 1`
    - `agentInfo: { name: "OpenCode", version: "2.4.5" }`
    - `agentCapabilities`: `loadSession: true`, `promptCapabilities: { embeddedContext: true, image: true }`, `sessionCapabilities: { additionalDirectories, close, delete, fork, list, resume }`
    - `authMethods`: `[{ id: "opencode-login", name: "Login with opencode", description: "Run \`opencode auth login\` in the terminal" }]`
  - `session/new` 返回 `sessionId`（如 `ses_...`）和 `configOptions`：
    - `id: "model"`, `category: "model"`, `options: [{ value: "opencode/deepseek-v4.1-flash-free", name: "OpenCode API / DeepSeek V4.1 Flash Free" }, ...]`
    - `id: "effort"`, `category: "thought_level"`, `options: [low, high, max, default]`
    - `id: "mode"`, `category: "mode"`, `options: [build, plan]`
  - `session/list` 返回 `{ sessions: [{ sessionId, cwd, title, updatedAt (RFC3339) }], nextCursor }`，与 `braid-acp` 的 `SessionListResult` 完全兼容。
- `opencode models` 快速输出每行一个 `provider/model`（如 `opencode/deepseek-v4.1-flash-free`），不产生任何空会话。
- 注意：`opencode acp` 子命令本身没有 `--auto` 标志，但权限审批通过 ACP 标准 `session/request_permission` 回调，已由 `braid-core::ApprovalBroker` 按 `Ask` / `AutoEdit` / `FullAuto` 自动处理。

## 目标

为 Braid 接入一等公民本机 **OpenCode** Provider（`provider_id = "opencode"`），复用 `crates/braid-acp` 全套进程池与协议映射能力，实现与 `agy` 同等级的问答、改文件、思考流、审批、模式/模型/思考强度切换、恢复、原生 fork 与本机历史会话导入。

## 负责范围

**新建独立 crate**：
- `crates/braid-provider-opencode/**`（`Cargo.toml`、`src/{lib.rs, launch.rs, models.rs, probe.rs}` 及离线单测与 `#[ignore]` 真机测试）
- `fixtures/raw/opencode-*.jsonl`（可选：用于离线协议回放测试的脱敏样本）

**最小追加式注册改动（请控制在最小必要行数，便于与 WP-65 合并）**：
- `Cargo.toml`：在 `[workspace] members` 仅追加 `"crates/braid-provider-opencode"`
- `apps/desktop/src-tauri/Cargo.toml`：仅追加 `braid-provider-opencode = { path = "../../../crates/braid-provider-opencode" }`
- `apps/desktop/src-tauri/src/state.rs`：加载 `opencode` 持久化配置、构造并注册 `OpenCodeProvider`、支持 `provider_config_set` 热更新、在 `diagnostics_export` 与 `run_shutdown` 中纳入 `opencode`
- `apps/desktop/src/styles/tokens.css`：在深/浅主题中仅追加 `--p-opencode` token
- `apps/desktop/src/styles/ui.css`：仅追加 `.ui-provider-dot[data-provider="opencode"]`
- `apps/desktop/src/features/settings/provider-meta.ts`：在 `builtinGuides` 仅追加 `opencode` 项（登录命令 `opencode auth login`、安装与登录引导）
- `apps/desktop/src/features/conversation/ConversationHeader.tsx`：在 `providerLabel` 仅追加 `opencode -> "OpenCode"`
- `apps/desktop/src/features/import-sessions/ImportSessionsDialog.tsx` 与 `import-sessions.css`：在来源筛选中新增 `opencode`（「OpenCode」）及对应状态点样式
- `apps/desktop/src/lib/ipc/mock.ts`（或既有 mock provider 列表）：可选补充 `opencode` mock Provider（如新增请确保不破坏既有前端单测对 provider 数量/顺序的断言！）

**严格隔离红线（严禁修改）**：
- 严禁修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`；
- 严禁修改 `crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-store/**`；
- 严禁修改 `apps/desktop/src/features/conversation/{ConversationView.tsx, conversation.css}`、`apps/desktop/src/features/palette/**`、`apps/desktop/src/features/schedules/**`、`apps/desktop/src/features/onboarding/**`；
- 严禁新增外部 Cargo / npm 依赖；严禁修改 `docs/STATUS.md`。
- 如发现 `crates/braid-acp` 在对接 `opencode acp` 时存在明确兼容性 bug（例如 `thought_level` 的 `"default"` 映射或 `session/set_config_option` 细节），可做最小向后兼容修复并在 handoff 中逐条说明，同时确保 `braid-acp` 与 `braid-provider-agy` 全部既有单测通过。

## 交付物与设计要求

1. **Crate 架构（`crates/braid-provider-opencode`）**：
   - `PROVIDER_ID = "opencode"`、`DISPLAY_NAME = "OpenCode"`。
   - `OpenCodeConfig { executable: Option<PathBuf>, extra_args: Vec<String>, env: Vec<(String, String)> }`，支持通过 `OpenCodeProvider::set_config` / `set_process_mode` 在设置页热更新。
   - 实现 `braid_acp::AcpFlavor`，导出 `pub type OpenCodeProvider = AcpProvider<OpenCodeFlavor>` 与 `opencode_provider_with_config`。
   - Windows 可执行文件发现须兼容 `opencode.cmd`、`opencode.exe`、`opencode.bat` 及用户自定义路径（参考 `braid-provider-agy` / `braid-provider-codex` 在 Windows 下通过 `which` / `PATHEXT` / `cmd.exe /c` 或直接执行 `.cmd` 的成熟做法，路径必须兼容空格与中文，禁止泄漏任何凭据文件）。
2. **探测与模型目录（`probe.rs` / `models.rs`）**：
   - `probe()`：
     - 检测 `opencode` 可执行文件，缺失返回 `NotInstalled` 与安装提示；
     - 运行 `opencode --version` 解析版本号（兼容 `opencode v2.4.5` 与纯 semver 格式）；
     - 结合 `opencode models`（优先，零空会话残留）探测可用模型，若明确报未认证/需要登录则映射为 `NotLoggedIn` 并提示运行 `` `opencode auth login` ``；
     - 正确填充 `ProviderCapabilities { load_session: true, set_model: true, set_mode: true, images: true, slash_commands: true, plan: true, usage: false }`。
   - `list_models()`：
     - 解析 `opencode models` 输出（每行 `provider/model`，过滤空行与日志杂音，生成清晰 `display_name`，并为模型附带 OpenCode 支持的思考档位 `[Low, High, Max]`；如在实时 `session/new` 的 `configOptions` 中拿到更完整的模型显示名/档位列表，可缓存更新以增强体验）；
     - 保持短 TTL 缓存并支持设置页禁用模型黑名单过滤（既有 `ProviderConfig.disabledModels` 自动生效）。
3. **会话配置、模式、思考强度与命令**：
   - `configure_session`：在 `session/new` / `session/load` / `session/resume` 后按 `spec.model`、`spec.effort`（`Low`→`"low"`、`Medium`→`"high"` 兜底或忽略、`High`→`"high"`、`XHigh`/`Max`→`"max"`，`None`→`"default"`）、`spec.mode`（默认 `"build"`，支持 `"plan"`）调用 `session/set_config_option`，失败时降级为 `TaskEvent::Notice` 不中断会话。
   - `set_effort`：支持会话进行中动态切换思考强度（通过 `session/set_config_option` 的 `thought_level` / `"effort"` 配置项）。
   - 审批策略：`ApprovalPolicy::Ask` / `AutoEdit` / `FullAuto` 由 `braid-core::ApprovalBroker` 对 `session/request_permission` 自动执行；如 `spec.mode` 为 `"plan"` 正确传递给 `opencode acp`。
   - 原生 `session/fork` 与外部历史会话导入：`supports_external_sessions() -> true`，复用 `braid-acp` 对 `session/list` 与 `session/load` 的支持，解析 OpenCode 的 RFC3339 `updatedAt` 时间戳；在 `ImportSessionsDialog` 中可筛选并导入 OpenCode 本机历史会话并续聊。
4. **测试要求**：
   - 离线测试（**不依赖真实 `opencode` 二进制**）：
     - 版本解析、模型列表解析、错误分类（未安装/未登录/超时）、Windows 路径与参数拼装单测；
     - 基于假脚本 / Mock ACP 子进程的完整端到端离线集成测试：验证 `probe`、`start`、`prompt` 流式文本/思考/工具调用、`request_permission` 审批、`set_model`/`set_mode`/`set_effort`、`cancel`、`resume`、`fork_session` 与 `list_external_sessions`；
     - **Windows 8.3 短路径兼容**：所有涉及临时目录路径比对的测试须兼容 `RUNNER~1` 8.3 短路径（用 `canonicalize` 或规范化后再比对）。
   - 真机测试：写 `#[ignore]` 集成测试，在验收时手动运行一次本机实测（探测 `opencode v2.4.5`、列模型、发一条简单提问验证完整闭环，测完清理临时测试会话）。

## 验收标准

- [ ] `crates/braid-provider-opencode` 编译通过，注册进 `AppState` 与前端设置页（含状态、版本、路径、模型列表开关、启停开关、进程模式、自定义参数与环境变量）。
- [ ] 离线单测与假 ACP 集成测试全绿，不依赖真实 `opencode` CLI。
- [ ] 本机 `#[ignore]` 真机冒烟测试实测通过（`probe`、`list_models`、一次问答闭环），结果记录在 handoff 中。
- [ ] `ImportSessionsDialog` 支持筛选并展示 OpenCode 来源历史会话。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace）。
- [ ] 保存至少 2 张验收截图到 `docs/handoff/assets/wp64-*.png`（设置页 OpenCode Provider 卡片、新建任务/对话选择 OpenCode 模型或导入列表）。
- [ ] 交接文档 `docs/handoff/WP-64.md` 完整记录验收证据、协议发现与改动清单。

## 交接

`docs/handoff/WP-64.md`。
