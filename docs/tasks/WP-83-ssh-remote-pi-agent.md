# WP-83 SSH 远程主机支持 Pi Agent（`ssh:<host>:pi`）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 紧急补齐（发版前并入，解锁 Ubuntu 远程 Pi 开发流） |
| 类型 | 全栈（协议兼容追加 + SSH 探测/路径 + `braid-provider-pi` 远程模式 + `state.rs` 注册 + 前端设置与会话路由） |
| 依赖 | `main`（已含 WP-80 ~ WP-82） |
| 契约变更 | **兼容追加 `v1.22`**（`SshHostConfig.piCommand` 与 `SshTestResult.piVersion`，均带 `#[serde(default, skip_serializing_if = "Option::is_none")]` + `#[ts(optional = nullable)]`，零 SQLite 迁移） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖；`braid-core::ssh` 已重导出 `Ssh`、`posix_quote`、`valid_absolute_path` 等全部原语） |
| 分支 | `wp/83-ssh-remote-pi-agent` |
| Worktree | `d:\proj\Braid-wp83` |

## 背景与目标

用户希望通过本机 Braid 连接 Ubuntu 远程开发机上的 **Pi Agent（`pi --mode rpc`）** 执行远程开发任务，但在「设置 → Providers → SSH 远程主机与 Agent」中仅看到 `Antigravity` 与 `Codex`，未检测到 `Pi`。

原因核实：WP-46（SSH 远程 Agent）实现早于 WP-65（本地 Pi Agent），目前所有 SSH 远端注册、连接测试、身份路由、更新检测与设置页卡片都只硬编码了 `agy` 和 `codex` 两类（`braid_core::ssh::provider_host`、`Ssh::test`、`state.rs` 的 `RemoteProviders`、`SshHostsSection.tsx`、`provider-meta.ts`）。

本工作包为 SSH 远程主机补齐完整的一等 **远程 Pi Agent（`ssh:<host_id>:pi`）** 支持：
- 远端连接测试自动检测 `pi --version`（并扩充 SSH 默认 `PATH_SETUP` 包含 `$HOME/.bun/bin` 与 `$HOME/.volta/bin`，确保通过 npm / nvm / bun / volta / local 安装的 `pi` 都能自动发现）；
- SSH 主机编辑弹窗支持配置可选「远端 Pi 命令」（默认 `pi`，也支持绝对路径如 `/home/user/.npm-global/bin/pi`）；
- 每个 SSH 主机卡片内嵌独立的 **Pi · `<主机名>`（`ssh:pi`）** 卡片，支持独立启停开关、重新检测、复制远端登录命令、模型开关与刷新、启动配置覆盖及版本检查/更新；
- 远程工作区新建会话、续聊（`--session`）、克隆分支（`fork`）、跨 Agent 转交、多 Agent 对比及用量统计全面支持 `ssh:<host_id>:pi`。

## 负责范围

### 协议与文档（兼容追加 `v1.22`，零迁移）
- `docs/contracts/CHANGELOG.md`（末尾追加 `v1.22 · WP-83`）
- `crates/braid-protocol/src/ipc.rs`（`SshHostConfig` 追加 `pi_command: Option<String>`，`SshTestResult` 追加 `pi_version: Option<String>`）
- `packages/protocol-ts/src/generated/*`（执行 `pnpm gen:types` 更新 `SshHostConfig.ts` 与 `SshTestResult.ts`）

### Rust 后端
- `crates/braid-git/src/ssh.rs`：
  - `PATH_SETUP` 增加 `$HOME/.bun/bin:$HOME/.volta/bin`；
  - `validate(&host)` 按与 `agy_command` / `codex_command` 完全一致的安全规则校验 `host.pi_command`；
  - `Ssh::test()` 并行探测 `pi --version` 并写入 `pi_version`。
- `crates/braid-core/src/ssh.rs`：`provider_host` 放行 `"pi"`（`matches!(kind, "agy" | "codex" | "pi")`）。
- `crates/braid-core/src/updater.rs`：`ReleaseSource` 路由支持 `ssh:*:pi`（复用 `ReleaseSource::Pi`）。
- `crates/braid-provider-pi/src/{lib.rs, launch.rs, probe.rs}` 及单测：
  - `PiConfig` 新增 `remote: Option<Ssh>` 与 `with_ssh(ssh: Ssh)`、`ssh_program()`、`remote_id()`、`display_name()`；
  - `PiProvider` 支持远程身份（`id = "ssh:<host_id>:pi"`，`display_name = "Pi · <host_name>"`）；
  - 全链路支持远程执行：`probe_pi`、`fetch_pi_models`、`fetch_pi_models_fresh`、`fetch_pi_commands`、`launch_session`（`start_session` / `resume_session` / `fork_session`）与 `update_pi`。
- `apps/desktop/src-tauri/src/state.rs`：
  - `RemoteProviderKind` 新增 `Pi`；`RemoteProviders` 新增 `pi: Arc<PiProvider>`；
  - 完整接入启动注册、`ssh_host_save` / `ssh_host_delete`、`provider_config_set`（含可执行命令覆盖与启停）、`provider_models` 刷新、探测与退出时 `pi.shutdown_all()`。
- `crates/braid-core/tests/ssh_remote_integration.rs`（或新增 `crates/braid-provider-pi/tests/ssh_remote.rs`）：使用本地假 SSH 测试桩验证远程 Pi 的 `probe`、`list_models`、`start_session` + `prompt`、`resume_session`、`update` 全链路。

### 前端设置、UI 与 Mock
- `apps/desktop/src/features/settings/provider-meta.ts`（`parseRemoteProviderId`、`getProviderLoginCommand` 支持 `"pi"`）
- `apps/desktop/src/features/settings/ProvidersSection.tsx`（远端命令占位与 `sshHost.piCommand` 联动）
- `apps/desktop/src/features/settings/SshHostsSection.tsx`（编辑表单增加 `piCommand`、连接结果展示 `Pi` 版本、主机卡片内嵌 `["agy", "codex", "pi"]` 三张卡片）
- `apps/desktop/src/features/usage/ProviderUsageIndicator.tsx`（`stripHostSuffix` 识别 `:pi`）
- `apps/desktop/src/features/conversation/ConversationHeader.tsx`（`providerLabel` 若需兼容 `ssh:*:pi` 核验展示）
- `apps/desktop/src/styles/ui.css`（`.ui-provider-dot` 为 `[data-provider$=":agy"]`、`[data-provider$=":codex"]`、`[data-provider$=":pi"]` 补齐品牌色，仅用 `tokens.css` 已有 token）
- `apps/desktop/src/lib/ipc/mock.ts`（Mock SSH 主机同步注册/删除/探测/测试/配置 `ssh:<host>:pi` 及模型列表）
- `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`（更新 `settings.ssh.subtitle` 文案并新增 `settings.ssh.piCommand`）
- `apps/desktop/src/features/settings/SettingsView.test.tsx` 与 `apps/desktop/src/lib/ipc/mock/mock.test.ts`（补充远程 Pi 卡片、配置、测试与新建任务路由断言）

### 红线（不得修改）
- 零 SQLite 迁移（`ssh_hosts.config_json` 存 JSON，存量主机缺少 `piCommand` 时自动反序列化为 `None`）；零新增 npm / Cargo 依赖；
- 严禁修改 `capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 严禁读取或打印任何本机或远端 Agent 凭据文件；
- Rust 常规测试不得依赖真实外部 SSH 主机（全部使用本地假 SSH 桩验证）；
- 严禁把远程 POSIX `cwd`（如 `/home/user/proj`）直接传给 Windows 本地 `std::process::Command::current_dir`（必须改用本地有效目录如 `std::env::temp_dir()`，并把远端 `cd -P -- <quoted_cwd> || exit 44` 放进 SSH 远端 shell prelude！）；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 远端 Pi 进程启动与工作目录安全处理（关键！）

与 `agy` / `codex` 不同，`pi --mode rpc` 依赖子进程自身的工作目录（`cwd`）确定项目根路径。在 SSH 远程模式下务必严格遵循以下规范：

1. **本地 `SpawnOptions.cwd` 安全**：
   - 远程启动 `ssh.exe`（本地进程）时，`SpawnOptions.cwd` **绝不能**传入远程 POSIX 路径（Windows 下会直接 `ERROR_DIRECTORY` 启动失败），必须使用本地已存在的目录（如 `std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir())`）。
2. **远端 `cd` 与环境变量注入**：
   - 使用 `ssh.agent_argv_with_setup(program, &args, &setup)` 构造远端命令：
     - 若有远端工作目录（如 `launch_session` 的 `spec.cwd` 或 `fetch_pi_commands` 的 `cwd`）：先经 `braid_core::ssh::valid_absolute_path` 校验，再在 `setup` 中生成 `cd -P -- <posix_quote(remote_cwd)> || exit 44`；
     - 若有自定义环境变量（`config.env` / `spec.env`）：仅允许合法 POSIX 变量名 `[A-Za-z_][A-Za-z0-9_]*`（忽略非法键避免注入），逐条生成 `export KEY=<posix_quote(val)>`；
     - 切记不要对远端路径调用本地 `std::fs::canonicalize` 或 Windows `unwrap_windows_npm_cmd_shim` / 路径小写化：`normalize_cache_path` 在远程模式下改用 `braid_core::ssh::normalize_posix_path`。
3. **远端 `probe_pi`、`fetch_pi_models`、`fetch_pi_commands`、`update_pi`**：
   - `run_pi_version`：远程模式下调用 `ssh.agent_output_with_setup(program, &["--version"], &env_setup, timeout)`；
   - `probe_pi` / `fetch_pi_models` / `fetch_pi_commands`：远程模式下复用 `PiTransport` 通过 `ssh.executable()` + `ssh.agent_argv_with_setup(program, &["--mode", "rpc", "--no-session", ...], &setup)` 走标准 JSONL RPC 探测可用模型、版本与斜杠命令；若未找到命令（如退出码 127 或 stderr 含 `not found`）返回 `ProviderStatus::NotInstalled` 与清晰远端安装指引，若已安装但无可用模型返回 `ProviderStatus::NotLoggedIn` 与远端 `pi auth` 登录指引；
   - `update_pi`：远程模式下调用 `ssh.agent_output_with_setup(program, &["update", "--self", "--no-approve"], &env_setup, UPDATE_TIMEOUT)` 执行远端 CLI 升级并返回输出摘要；
   - `resume_session` / `fork_session`：透传远端 `sessionFile` 路径（`--session <remote_session_file>`），注意在远程模式下不做本地 `Path::is_file()` 预检查，直接交给远端 `pi --mode rpc --session ...` 处理。

### 2. 桌面 `AppState` 远端三 Agent 统一生命周期（`apps/desktop/src-tauri/src/state.rs`）

1. `RemoteProviderKind` 扩展为 `Agy | Codex | Pi`；`parse_remote_provider_id` 解析 `ssh:<host_id>:<agy|codex|pi>`；
2. `RemoteProviders` 新增 `pi: Arc<PiProvider>`：
   - 启动时、`ssh_host_save` 时同步加载 `provider_configs` 中 `ssh:<host_id>:pi` 的持久化配置并注册 `PiProvider`；
   - `apply_enabled` 同步管理 `agy` / `codex` / `pi` 三者（`host.enabled && agent_config.enabled`）；
   - `provider_config_set` 修改 `ssh:<host_id>:pi` 的 `executable` / `extra_args` / `env` / `enabled` / `disabled_models` 时热更新 `PiConfig`（含对应 `Ssh` 的 `pi_command` 覆盖）并清理缓存；
   - `provider_models(fresh=true)` 支持对 `ssh:<host_id>:pi` 调用 `pi.refresh_models()`；
   - `ssh_host_delete` 与应用退出 `shutdown()` 同步注销 `ssh:<host_id>:pi` 并调用 `self.pi.shutdown_all().await`。

### 3. 前端设置页与全流程适配

1. **`SshHostsSection.tsx`**：
   - `newHost()` 与 `HostEditor` 新增可选字段 `piCommand`（占位 `pi`）；
   - `ConnectionResult` 事实清单新增 `["Pi", result.piVersion]`；
   - `HostCard` 的 `agentIds` 与内嵌卡片数组升级为 `["agy", "codex", "pi"]`，`fallbackRemoteProvider` 补齐 `pi`；
2. **`provider-meta.ts` & `ProvidersSection.tsx`**：
   - `parseRemoteProviderId` 返回 `kind: "agy" | "codex" | "pi"`；
   - `getProviderLoginCommand` 对远程 `pi` 生成 `ssh [-p port] [user@]<host> <piCommand|pi> auth`；
   - `ProvidersSection` 展示远端 `pi` 命令路径默认取 `sshHost?.piCommand ?? "pi"`；
3. **品牌圆点与全视图兼容**：
   - `ui.css` 为 `.ui-provider-dot[data-provider$=":agy"]`、`[data-provider$=":codex"]`、`[data-provider$=":pi"]` 补齐对应 token 颜色；
   - 检查 `ProviderUsageIndicator.tsx`、`ConversationHeader.tsx`、`NewTaskView.tsx`、`CompareLauncher.tsx` 确保 `ssh:<host>:pi` 名称、筛选（仅匹配同 SSH 主机工作区）与模型/思考档位选择器完全正常；
   - `zh-CN.ts` 与 `en.ts` 更新 SSH 区块副标题与 `settings.ssh.piCommand`，完整通过 `i18n.test.ts` 与 `a11y.test.tsx`。

## 验收标准

1. **Rust 单测与假 SSH 集成测**：
   - `crates/braid-git/src/ssh.rs`：`validate` 接受合法 `pi_command`、拒绝非法字符/选项注入；`PATH_SETUP` 包含 `.bun/bin` 与 `.volta/bin`；
   - `crates/braid-core`：`provider_host("ssh:ubuntu-dev:pi") == Some("ubuntu-dev")`、`ensure_provider_target` 正常放行同主机工作区并拒绝本地/异主机工作区、`updater::ReleaseSource` 识别 `ssh:vm:pi`；
   - `crates/braid-provider-pi`：新增远程模式单测与假 SSH 集成测（验证 `build_session_spawn_options` 在远程模式下用本地有效 cwd + 远端 `cd -P`、safe env export、以及经假 SSH 桩跑通 `probe` → `list_models` → `start_session` + `prompt` → `resume_session`）；
   - `apps/desktop/src-tauri`：`state.rs` 单测覆盖 `ssh:<host>:pi` 注册、独立启停、`executable` 覆盖热更新与删除清理；
   - `pnpm --filter @braid/protocol-ts check:types` 通过（`SshHostConfig` 与 `SshTestResult` 绑定最新）。
2. **前端 Vitest 单测**：
   - `SettingsView.test.tsx`：验证 SSH 主机内嵌三张卡片（`Antigravity`、`Codex`、`Pi`）、编辑弹窗支持 `piCommand`、测试连接展示 `Pi` 版本、远程 Pi 独立开关与模型刷新正常；
   - `mock.test.ts`：验证 mock SSH 主机注册 `ssh:<host>:pi` 并可在对应远程工作区创建/运行任务；
   - `i18n.test.ts` 与 `a11y.test.tsx` 全绿。
3. **Edge 实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 2 张清晰截图保存至 `docs/handoff/assets/wp83-*.png`：
     1. 「设置 → Providers → SSH 远程主机」展示包含 `Antigravity`、`Codex`、`Pi` 三张独立卡片及「测试连接」显示 Pi 版本的结果；
     2. 选中远程项目后，「新建任务」页成功选择 `Pi · <SSH 主机>` 及其模型与思考档位。
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-83.md`。
