# WP-85 SSH 远程 OpenCode 与自定义远程 ACP Agent（Hermes / OpenClaw 等）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 收口（与 WP-86 并行） |
| 类型 | 全栈（协议兼容追加 + OpenCode SSH 远程模式 + GenericAcp SSH 远程模式 + 前端设置 UI） |
| 依赖 | `main`（已含 WP-83 SSH 远程 Pi Agent 与 WP-84） |
| 契约变更 | **兼容追加 `v1.23`**（`SshHostConfig.opencodeCommand`、`SshTestResult.opencodeVersion`、`CustomAcpProviderConfig.sshHostId`，均带 `#[serde(default, skip_serializing_if = "Option::is_none")]` + `#[ts(optional = nullable)]`，零 SQLite 迁移） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖；完全复用 `braid-acp` 既有远程进程池与 `braid-core::ssh::Ssh`） |
| 分支 | `wp/85-ssh-remote-opencode-and-custom-acp` |
| Worktree | `d:\proj\Braid-wp85` |

## 背景与目标

WP-83 已补齐 SSH 远程 Pi Agent，用户进一步希望在 Ubuntu 等 SSH 远程开发机上获得与 Windows 本机一致的全量 Agent 能力：
1. **内置 SSH 远程 OpenCode（`ssh:<host_id>:opencode`）**：与 Antigravity、Codex、Pi 并列成为 SSH 主机的 4 大内置 Agent，实现本地与远程完全对齐。
2. **自定义 ACP Agent 支持绑定 SSH 远程主机（`ssh:<host_id>:acp:<slug>`）**：让现有「设置 → Providers → 自定义 ACP Agent」（WP-77）支持选择运行位置（本机或任意已配置的 SSH 主机），从而无需再逐个改代码，即可直接接入远端 Ubuntu 上任何支持标准 ACP stdio 协议的 CLI（如 Hermes、OpenClaw ACP 模式、Goose 等）。

## 负责范围

### 协议与文档（兼容追加 `v1.23`，零迁移）
- `docs/contracts/CHANGELOG.md`（末尾追加 `v1.23 · WP-85`）
- `crates/braid-protocol/src/ipc.rs`：
  - `SshHostConfig` 追加 `opencode_command: Option<String>`
  - `SshTestResult` 追加 `opencode_version: Option<String>`
  - `CustomAcpProviderConfig` 追加 `ssh_host_id: Option<String>`
- `crates/braid-protocol/tests/task_events.rs`（补充 `v1.23` 可选字段往返兼容单测）
- `packages/protocol-ts/src/generated/*`（执行 `pnpm gen:types` 更新）

### Rust 后端
- `crates/braid-git/src/ssh.rs`：
  - `validate(&host)` 校验 `host.opencode_command`（与 `agy_command` / `codex_command` / `pi_command` 同规则）；
  - `Ssh::test()` 并行探测 `opencode --version` 写入 `opencode_version`。
- `crates/braid-core/src/ssh.rs`：
  - `provider_host(id: &str)` 扩展支持：
    - `ssh:<host_id>:agy` / `ssh:<host_id>:codex` / `ssh:<host_id>:opencode` / `ssh:<host_id>:pi`
    - **`ssh:<host_id>:acp:<slug>`**（其中 `<slug>` 非空且符合自定义 ACP slug 规则 `[a-z0-9][a-z0-9_-]{0,39}`）
  - 保证 `ensure_provider_target`、远程工作区路由、Handoff、Compare、UsageAnalytics 自动识别 `ssh:<host>:opencode` 与 `ssh:<host>:acp:<slug>`。
- `crates/braid-core/src/updater.rs`：`ReleaseSource::for_provider` 追加 `(_, "opencode") => Some(Self::OpenCode)`。
- `crates/braid-provider-opencode/src/{lib.rs, launch.rs, probe.rs}` 及远程假 SSH 集成测试：
  - `OpenCodeConfig` 新增 `remote: Option<Ssh>`、`with_ssh(ssh)`、`ssh_program()`、`remote_id()`、`display_name()`；
  - 远程模式 `OpenCodeFlavor::id()` 返回 `ssh:<host_id>:opencode`、`display_name()` 返回 `OpenCode · <host_name>`；
  - `build_launch` 在远程模式下经 `ssh.agent_argv_with_setup(program, &args, &env_setup)` 启动 `opencode acp`（不解包 Windows `.cmd` shim、`braid-acp` 进程池已自动使用本地 temp cwd）；
  - 远程 `probe_opencode`、`fetch_opencode_models`、`update_opencode` 走 `ssh.agent_output_with_setup`；远程模式跳过本地 `opencode.db` SQLite 临时上下文回退（仅本地模式读取本地 `opencode.db`）。
- `crates/braid-acp/src/generic.rs` & `crates/braid-acp/tests/generic_acp.rs`：
  - `GenericAcpConfig` 支持绑定可选 `remote: Option<Ssh>`（如 `GenericAcpConfig::with_ssh(self, ssh: Ssh)`）；
  - 当绑定 SSH 时：
    - `GenericAcpFlavor::id()` 返回 `ssh:<host_id>:acp:<slug>`（展示名仍尊重用户填写的 `display_name`，或前端附带 `SSH · <host_name>` 徽标）；
    - `launch_for` / `launch` 通过 `ssh.agent_argv_with_setup(&command, &args, &env_setup)` 构造远端 ACP 启动参数（仅导出合法 POSIX 变量名 `[A-Za-z_][A-Za-z0-9_]*`，用 `posix_quote` 转义值）；
    - `probe()` 在远程模式下不走本机 `resolve_command`（直接通过 `ssh.agent_output` 或短生命周期 `AcpConnection` 握手判定 `Ready` / `NotInstalled` / `NotLoggedIn` / `Error`，且 `session_new` 使用远端 `default_remote_root` 或 `ssh.canonical_dir(None)` 绝不传 Windows `env::temp_dir()`！）；
    - `discover_models()` 在远程模式下同样使用远端合法 POSIX 目录（`default_remote_root` 或 `ssh.canonical_dir(None)`）发起 `session_new` 探测模型，并在完成后优雅 `session_close`；
    - 校验 `ssh_host_id` 若非空则去空白，校验远端 `command` 遵循安全命令名或 POSIX 绝对路径（拒绝控制字符、换行与 `..`）。
- `apps/desktop/src-tauri/src/state.rs`（仅修改 SSH 远程与自定义 ACP 相关区域，不碰本地 `claude`）：
  - `RemoteProviderKind` 新增 `OpenCode`；`RemoteProviders` 新增 `opencode: Arc<OpenCodeProvider>`（完整接入启动、save/delete、config、models 刷新、probe、shutdown）；
  - `custom_acp_providers` 支持读取 `definition.ssh_host_id`：
    - `None` → 本机注册为 `acp:<id>`（保持 100% 兼容）；
    - `Some(host_id)` → 查找对应 `SshHostConfig` 构造 `Ssh` 并注册为 `ssh:<host_id>:acp:<id>`，启用态同时受 `host.enabled && definition.enabled` 控制；若 `custom_acp_provider_save` 指定了不存在的 `ssh_host_id` 返回清晰错误；
    - 当 `ssh_host_save` 更新或启停主机时，同步热重载该主机关联的远程自定义 ACP Provider；当 `ssh_host_delete` 删除主机时，若存在该主机上正在运行的自定义 ACP 活跃任务则按 `ensure_host_idle` 拦截，删除成功后同步关闭并卸载关联远程自定义 ACP 实例（保留配置记录或提示宿主机已移除）；
    - `custom_acp_provider_delete`、活跃任务删除保护、`provider_config_set`（针对 `ssh:<host>:acp:<slug>` 的 `disabled_models` / `enabled` 等）及应用退出 `shutdown_pool` 全部统一按实际注册 ID（`acp:<id>` 或 `ssh:<host>:acp:<id>`）正确处理。

### 前端设置、UI 与 Mock
- `apps/desktop/src/features/settings/provider-meta.ts`（`parseRemoteProviderId` 支持 `"opencode"` 及可选 `acp:<slug>` 识别；`getProviderLoginCommand` 支持远程 `opencode`）
- `apps/desktop/src/features/settings/ProvidersSection.tsx`（远端命令占位联动 `sshHost.opencodeCommand`；主内置列表过滤掉 `ssh:*:acp:*` 防重复展示）
- `apps/desktop/src/features/settings/SshHostsSection.tsx`（编辑表单增加 `opencodeCommand`、连接结果展示 `OpenCode` 版本、主机卡片内嵌 `["agy", "codex", "opencode", "pi"]` 四张内置卡片）
- `apps/desktop/src/features/settings/CustomAcpSection.tsx` & `CustomAcpSection.test.tsx`：
  - 新增/编辑弹窗增加「运行位置 / Target Host」下拉框（默认「本机（Local）」，列出所有已保存 SSH 主机）；
  - 实时预览最终注册的 Provider ID（本机为 `acp:<slug>`，远程为 `ssh:<host_id>:acp:<slug>`）；
  - 列表卡片展示对应运行位置徽标（本机 / `SSH · <主机名>`），点击编辑/删除/检测/刷新模型均按实际注册 ID 联动，新建任务页与对比页选择对应 SSH 远程工作区时自动出现该远程自定义 ACP Agent！
- `apps/desktop/src/features/usage/ProviderUsageIndicator.tsx`（`stripHostSuffix` 识别 `:opencode`）
- `apps/desktop/src/features/conversation/ConversationHeader.tsx`（`providerLabel` 识别 `ssh:*:opencode` 与 `ssh:*:acp:<slug>`）
- `apps/desktop/src/styles/ui.css`（`.ui-provider-dot` 为 `[data-provider$=":opencode"]` 及 `[data-provider*=":acp:"]` 补齐既有 token 品牌色）
- `apps/desktop/src/lib/ipc/mock.ts` & `apps/desktop/src/lib/ipc/mock/mock.test.ts`（Mock 支持 `ssh:<host>:opencode` 与远程 `CustomAcpProviderConfig.sshHostId` 全链路）
- `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`（更新 `settings.ssh.subtitle`、新增 `settings.ssh.opencodeCommand` 与自定义 ACP 运行主机双语词条）
- `apps/desktop/src/features/settings/SettingsView.test.tsx`

### 红线（不得修改）
- **与 WP-86 严格隔离**：严禁修改 `crates/braid-provider-claude/**` 与本地 `claude` 注册逻辑；
- 零 SQLite 迁移、零新增 npm / Cargo 依赖；严禁修改 `capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 严禁读取或打印任何凭据/环境变量值；Rust 常规测试不得依赖真实外部 SSH 主机（全部使用本地假 SSH 测试桩验证）；
- 严禁将 Windows `env::temp_dir()` 传给远端 SSH `session/new` 的 `cwd` 参数；
- 严格通过 `i18n.test.ts` 与 `a11y.test.tsx`；不得推送远端、不得打 tag、不得合并 `main`。

## 验收标准

1. **Rust 单测与假 SSH 集成测**：
   - `braid-protocol`：`v1.23` 可选字段向后兼容往返测试通过，`pnpm --filter @braid/protocol-ts check:types` 通过；
   - `braid-git`：`validate` 校验 `opencode_command`，`Ssh::test` 探测 `opencode_version`；
   - `braid-core`：`provider_host` 与 `ensure_provider_target` 准确识别 `ssh:<host>:opencode` 与 `ssh:<host>:acp:hermes` 并拦截异主机/非法 slug；`updater` 支持 `ssh:*:opencode`；
   - `braid-provider-opencode`：远程模式单测与假 SSH 集成测试（`probe` / `list_models` / `start` + `prompt` / `update`）；
   - `braid-acp`：`generic_acp` 测试覆盖远程 SSH 自定义 ACP（验证 `ssh:<host>:acp:<slug>` 注册 ID、远端 POSIX cwd `session_new` 模型探测、对话流与安全环境变量导出）；
   - `apps/desktop/src-tauri`：`state.rs` 单测覆盖 `ssh:<host>:opencode` 与远程自定义 ACP 的启动加载、热重载、主机启停联动、活跃任务删除保护与脱敏诊断。
2. **前端 Vitest 单测**：
   - `SettingsView.test.tsx`：SSH 主机内嵌 4 张内置卡片（`Antigravity`、`Codex`、`OpenCode`、`Pi`）、`opencodeCommand` 编辑与连接结果展示 `OpenCode` 版本；
   - `CustomAcpSection.test.tsx`：新建绑定 SSH 主机的自定义 ACP（例如 `Hermes`，预览 `ssh:<host>:acp:hermes`）、卡片显示远程主机标识、检测与删除联动、并在对应远程工作区新建任务可见；
   - `mock.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **Edge 实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 3 张清晰截图保存至 `docs/handoff/assets/wp85-*.png`：
     1. 「设置 → Providers → SSH 远程主机」展示 4 张内置远程卡片（含 `OpenCode`）与连接测试结果；
     2. 「自定义 ACP Agent」添加弹窗选择 SSH 远程主机并预览 `ssh:<host>:acp:hermes`；
     3. 保存后的自定义 ACP 列表清晰区分本机与远程卡片，且新建任务页选中远程项目时可选 `OpenCode · <主机>` 或 `Hermes`。
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-85.md`。
