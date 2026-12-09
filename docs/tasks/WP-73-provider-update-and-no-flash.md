# WP-73 消除 agy 自动更新闪窗与 Providers Agent 更新管理

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.3 体验打磨 |
| 类型 | 契约 + Rust + 前端 |
| 依赖 | `v0.1.2`（WP-55 SSH 分 Agent 卡片、WP-64 OpenCode、WP-65 Pi Agent、WP-67 模型主动刷新） |
| 契约变更 | 兼容追加 `v1.15`（需同步更新 `docs/contracts/CHANGELOG.md`、`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/{types,tauri,mock}.ts`） |
| 允许新增依赖 | 复用 `Cargo.lock` 既有锁定依赖 `reqwest = "=0.13.5"`（零新增外部 crate、零新增 npm 包） |
| 分支 | `wp/73-provider-update-and-no-flash` |
| Worktree | `d:\proj\Braid-wp73` |

## 背景与实机核验事实

### 1. agy 休眠唤醒与查看账号额度时前台闪现终端窗口

本机实测（Windows 11 + `agy.exe` 1.5.27）已完整定位并抓到现场证据：

1. Braid 所有生产态子进程（`process.rs`、`usage.rs`、`probe.rs`、`git.rs`、`ssh.rs`）均已正确设置 `CREATE_NO_WINDOW`（`0x0800_0000`），Codex、OpenCode、Git、SSH 均无闪窗。
2. 闪窗来自 `agy.exe` 内置后台自动更新器（`auto_updater_windows.go`）：每当距离上次检查超过 15 分钟冷却期，无论是休眠唤醒启动 `agy acp` 还是查看账号额度执行 `agy usage --json`，`agy.exe` 都会派生两层子进程 `agy.exe -> agy.exe -> agy.exe`（`--bg-updater`），内层子进程脱离了原隐藏控制台，导致 Windows 11 弹出前台 `WindowsTerminal.exe`（标题为 `C:\Users\chentao\AppData\Local\agy\bin\agy.exe`）约 330ms 后自动关闭。
3. 实机反汇编 `agy.exe` 1.5.27 的环境变量检查点（`0x4ca3f91`）确认：
   - 仅当 `os.Getenv("AGY_CLI_DISABLE_AUTO_UPDATE") == "true"`（严格 4 字节小写 `"true"`，传 `"1"` 无效且实测仍会闪窗）时，才会直接跳过整个后台更新器逻辑。
   - 显式运行 `agy update` 走前台更新路径，不依赖后台自动更新器。

### 2. Providers 页面 Agent 更新管理

由于禁用 `agy` 后台静默更新后用户需要统一感知版本更新，同时用户希望在 `设置 → Providers` 一站式管理所有已接入 Agent CLI 的版本升级：

- 进入 `设置 → Providers` 时，自动并发检测所有已启用且已安装的 Agent（含本地 `agy`、`codex`、`opencode`、`pi` 及已启用的 SSH 远端 `agy`、`codex`）是否有可用新版本；
- 检测到新版本时，在对应 Provider 卡片展示清晰的版本对比与「更新」按钮；
- 点击「更新」后由 Braid 后台安全完成无窗口更新、自动重新探测版本号并刷新卡片状态与模型列表。

本机已实测核验 4 个 Agent 的官方版本源与非交互更新命令：

| Provider | 官方最新版本检测端点（只读 HTTPS GET） | 更新执行命令（`CREATE_NO_WINDOW`） |
|---|---|---|
| Antigravity (`agy` / `ssh:*:agy`) | `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}.json`（本地按编译目标映射到 `windows_amd64` / `windows_arm64` / `darwin_arm64` / `darwin_amd64` / `linux_amd64` / `linux_arm64`；SSH 远端取 `linux_amd64`）→ JSON `.version` | `<agy_exe> update`（SSH 走远端 `agy update`） |
| Codex (`codex` / `ssh:*:codex`) | 主：`https://registry.npmjs.org/@openai/codex/latest` → `.version`（无 GitHub 60次/小时未认证限流）；备：`https://api.github.com/repos/openai/codex/releases/latest` → `.tag_name` 去除 `rust-v` / `v` 前缀 | `<codex_exe> update`（SSH 走远端 `codex update`） |
| OpenCode (`opencode`) | `https://registry.npmjs.org/@opencode/cli/latest` → `.version` | `<opencode_exe> upgrade` |
| Pi Agent (`pi`) | `https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest` → `.version` | 经 `resolve_spawn_target` 解包后执行 `update --self --no-approve` |

## 负责范围

- **契约与协议（兼容追加 v1.15）**：
  - `docs/contracts/CHANGELOG.md`（追加 `v1.15` 兼容条目）
  - `crates/braid-protocol/src/{entities.rs, ipc.rs, lib.rs}` 与 `crates/braid-protocol/tests/**`
  - `packages/protocol-ts/**`（运行生成脚本同步输出）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` 及对应测试
- **工作区依赖**：
  - 根 `Cargo.toml`：在 `[workspace.dependencies]` 声明既有锁定版本的 `reqwest = { version = "=0.13.5", default-features = false, features = ["json", "rustls", "system-proxy"] }`（确认 `Cargo.lock` 零新增外部 crate）
  - `crates/braid-core/Cargo.toml`：引入 `reqwest.workspace = true`
- **agy 闪窗修复与各 Provider 更新执行**：
  - `crates/braid-provider-agy/src/{launch.rs, probe.rs, usage.rs, lib.rs}`（默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` + 实现 `update_cli`）
  - `crates/braid-provider-codex/src/{lib.rs, probe.rs}`（实现 `update_cli`）
  - `crates/braid-provider-opencode/src/{lib.rs, probe.rs}`（实现 `update_cli`）
  - `crates/braid-provider-pi/src/{lib.rs, probe.rs}`（实现 `update_cli`）
  - `crates/braid-provider-mock/src/lib.rs`（实现确定性 mock `update_cli`）
  - `crates/braid-git/src/ssh.rs`（新增 `agent_output_with_timeout`，支持更新命令 180s 长超时）
- **核心更新检测与安全更新编排**：
  - `crates/braid-core/src/updater.rs`（新建：semver 比较、四端版本检测、支持测试自定义端点与本地 mock HTTP 服务）
  - `crates/braid-core/src/{lib.rs, provider.rs, core.rs, session.rs}`（`Provider::update_cli` trait 默认方法、`has_active_running_provider_tasks`、`hibernate_idle_provider_sessions`、`provider_check_update`）
  - `apps/desktop/src-tauri/src/{state.rs, commands/provider.rs, commands/mod.rs}`（注册 `provider_check_update` 与 `provider_update`，实现单 Provider 并发互斥、运行中任务拒绝、空闲会话休眠 + 进程池释放、更新后强制重探测）
- **前端 Providers 更新管理 UI**：
  - `apps/desktop/src/stores/providers.ts`
  - `apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, settings.css, SettingsView.test.tsx}`

### 红线（不得修改）
- 不得破坏性改动任何既有 `braid-protocol` 字段或 IPC 命令签名；
- 不得放开 `apps/desktop/src-tauri/capabilities/main.json` 权限；
- 不得读取或存储任何 Agent 凭据文件；
- 不得在默认 `cargo test` 中访问真实外网或执行真实 CLI 更新（真机只读检测测试必须标 `#[ignore]`，严禁自动化测试实际升级用户本机 CLI）；
- 不得修改 `docs/STATUS.md`；不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 消除 `agy` 后台自动更新闪窗（`crates/braid-provider-agy`）

1. 在 `crates/braid-provider-agy/src/launch.rs` 定义常量：
   - `pub const DISABLE_AUTO_UPDATE_ENV: (&str, &str) = ("AGY_CLI_DISABLE_AUTO_UPDATE", "true");`（值必须为严格小写 `"true"`，不可用 `"1"`）。
2. 在以下所有日常 `agy` 启动路径中，先移除宿主继承的 `AGY_*` / `ANTIGRAVITY_*` / `JETSKI_*`，再默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，最后合并用户显式配置的 `config.env` / `spec.env`（若用户在设置页显式配置了同名键，允许用户配置覆盖默认值）：
   - `build_launch_inner`（覆盖 `agy acp` 与 `--app-data-dir antigravity` 桌面历史会话）
   - `usage.rs::run_usage_command`（覆盖 `agy usage --json`）
   - `probe.rs::run_agy_cli`（覆盖 `agy --version` 与 `agy models`）
3. 在显式更新命令 `agy update` 中：同样剥离宿主 `AGY_*`，且不注入 `AGY_CLI_DISABLE_AUTO_UPDATE`（若用户 `config.env` 里手动加过该变量也从本次 `agy update` 进程环境中剥离，确保手动点击更新按钮不受影响），并强制设置 Windows `CREATE_NO_WINDOW`。
4. 补齐单测：断言 `build_launch`、`build_launch_with_app_data_dir`、probe/usage 构造的环境包含 `("AGY_CLI_DISABLE_AUTO_UPDATE", "true")`，且用户自定义覆盖生效、显式更新剥离该变量。

### 2. 兼容契约 v1.15（`crates/braid-protocol` → `@braid/protocol-ts`）

按 `docs/02-architecture.md` 第 10 节流程在 `docs/contracts/CHANGELOG.md` 追加 `v1.15`，新增 DTO 与 IPC：

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderUpdateStatus {
    UpToDate,
    UpdateAvailable,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateInfo {
    pub provider_id: ProviderId,
    pub status: ProviderUpdateStatus,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub can_auto_update: bool,
    pub error: Option<String>,
    pub checked_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateResult {
    pub provider: ProviderInfo,
    pub previous_version: Option<String>,
    pub new_version: Option<String>,
    pub updated: bool,
    pub output: Option<String>,
}
```

新增两条 IPC Commands：
- `provider_check_update(providerId: ProviderId) -> ProviderUpdateInfo`（TS：`providerCheckUpdate`）
- `provider_update(providerId: ProviderId) -> ProviderUpdateResult`（TS：`providerUpdate`）

同步重新生成 `packages/protocol-ts`（保证 `pnpm --filter @braid/protocol-ts check` 通过），并补齐 `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`。

### 3. 版本检测引擎（`crates/braid-core/src/updater.rs`）

1. **Semver 规范化与比较**：
   - `normalize_version(raw: &str) -> Option<String>`：清理空白、去掉 `rust-v` / `v` / `V` 前缀；
   - `is_newer_version(current: &str, latest: &str) -> Option<bool>`：解析 `MAJOR.MINOR.PATCH` 及可选 `-prerelease`（忽略 `+build`），严格判定 `latest > current`（稳定版大于同主次修订号的预发布版；无法解析时返回 `None`）。
2. **检测路由**：
   - 先获取当前 `ProviderInfo`（复用新鲜缓存或轻探测；若已停用、`status == NotInstalled` 或 `version` 缺失，直接返回 `Unsupported`，不发网络请求）。
   - 解析逻辑类型：`agy` / `ssh:*:agy`、`codex` / `ssh:*:codex`、`opencode`、`pi`；其余类型（如 `claude` 或未知）返回 `Unsupported`。
   - 构造共享 `reqwest::Client`（8 秒总超时，5 秒连接超时，`User-Agent: Braid/<CARGO_PKG_VERSION>`，启用 `system-proxy` 兼容企业代理环境）。
   - 按目标拉取最新版本号：
     - `agy`：GET `{agy_manifest_base}/manifests/{platform}.json`，解析 `version` 字符串（本地映射 `windows_amd64` / `windows_arm64` / `darwin_arm64` / `darwin_amd64` / `linux_amd64` / `linux_arm64`；SSH 远端映射 `linux_amd64`）。
     - `codex`：先 GET `{npm_registry_base}/@openai/codex/latest` 解析 `version`；若失败则回退 GET `{github_api_base}/repos/openai/codex/releases/latest` 解析 `tag_name`（去除 `rust-v`/`v`）。
     - `opencode`：GET `{npm_registry_base}/@opencode/cli/latest` 解析 `version`。
     - `pi`：GET `{npm_registry_base}/@earendil-works/pi-coding-agent/latest` 解析 `version`。
   - 网络超时、非 2xx 或 JSON 解析异常时，不抛出 IPC 致命错，而是返回 `ProviderUpdateInfo { status: Error, error: Some("检查更新失败：..."), can_auto_update: false, .. }`。
   - `ProviderUpdateEndpoints` 支持结构化注入（供离线单测指向本机 `tokio::net::TcpListener` 假 HTTP 服务）。

### 4. 安全一键更新执行（Provider Adapter + `braid-core` + `AppState`）

1. 在 `Provider` trait 新增默认方法：
   ```rust
   /// Runs the provider CLI's self-update command and returns a trimmed summary of output.
   async fn update_cli(&self) -> Result<Option<String>> {
       Err(BraidError::not_implemented("provider update"))
   }
   ```
2. 各 Adapter 实现（Windows 全程 `CREATE_NO_WINDOW`，`stdin(Stdio::null())`，超时 180 秒，失败时汇总 stderr/stdout 尾部可读信息）：
   - `braid-provider-agy`：本地运行 `<agy_exe> update`；SSH 远端调用 `ssh.agent_output_with_timeout(program, &["update"], Duration::from_secs(180))`。
   - `braid-provider-codex`：本地运行 `<codex_exe> update`；SSH 远端调用 `ssh.agent_output_with_timeout(program, &["update"], Duration::from_secs(180))`。
   - `braid-provider-opencode`：本地运行 `<opencode_exe> upgrade`（经 `resolve_runtime_executable` 解析后直接执行）。
   - `braid-provider-pi`：本地经 `resolve_spawn_target(executable, vec!["update", "--self", "--no-approve"])` 执行。
   - `braid-git/src/ssh.rs`：新增 `agent_output_with_timeout(&self, program: &str, args: &[&str], timeout: Duration) -> Result<Output, SshError>`（原 `agent_output` 保持 45s 默认行为不变）。
3. **更新前进程与文件锁保护（关键）**：
   - 在 `BraidCore` 新增：
     - `has_active_running_provider_tasks(&self, provider_id: &str) -> Result<bool>`：仅检查 `Starting | Running | AwaitingApproval` 状态的任务；
     - `hibernate_idle_provider_sessions(&self, provider_id: &str) -> Result<usize>`：将当前属于该 `provider_id` 且处于 `Idle` 的内存会话优雅关闭、落库标为 `Disconnected`、广播 `TaskUpdated` 并写入一条提示 `Notice`（`"因更新 Agent 已自动休眠，发送消息时将自动恢复。"`），避免 Windows 上空闲常驻子进程锁住 `.exe` 导致覆盖失败。
   - 在 `AppState::provider_update(&self, provider_id: &str) -> Result<ProviderUpdateResult>`：
     1. 校验 Provider 已注册且已启用；
     2. 按 `provider_id` 做单飞互斥（同一 Provider 正在更新时返回 `BraidError::CONFLICT` `"正在更新中，请稍候。"`）；
     3. 若 `has_active_running_provider_tasks(provider_id)` 为真，直接拒绝并返回 `BraidError::CONFLICT`（`"当前有运行中的 {display_name} 任务，请等待完成或停止后再更新。"`）；
     4. 调用 `hibernate_idle_provider_sessions(provider_id)` 并排空对应 Provider 的进程池（`shutdown_pool()` / `shutdown_all()`），确保本地 `.exe` 句柄全部释放；
     5. 记录更新前 `previous_version`，执行 `provider.update_cli().await`；
     6. 失效该 Provider 缓存并强制重新 `core.provider_probe(provider_id)`（同步广播 `braid://provider-updated` 刷新前端状态与版本号），同时清理该 Provider 的模型缓存；
     7. 计算 `new_version` 与 `updated`（`new_version != previous_version` 且新版本非空，或命令行成功返回），返回 `ProviderUpdateResult`。

### 5. 前端 Providers 页面自动检测与一键更新 UI

1. **`useProvidersStore`（`apps/desktop/src/stores/providers.ts`）**：
   - 新增状态：`updatesByProvider`、`checkingUpdates`、`updatingProviders`。
   - 新增动作：
     - `checkUpdate(id: ProviderId, force?: boolean): Promise<ProviderUpdateInfo | null>`（非强制模式下 2 分钟内命中缓存直接复用；同一 `id` 并发请求去重）；
     - `checkAllUpdates(ids: readonly ProviderId[], force?: boolean): Promise<void>`（并发检测，单卡失败不影响其它卡片）；
     - `updateProvider(id: ProviderId): Promise<ProviderUpdateResult>`（调用 `api.providerUpdate(id)`，成功后立即 `upsert(result.provider)`、将 `updatesByProvider[id]` 置为 `upToDate` 并把 `currentVersion`/`latestVersion` 同步为 `result.newVersion`、触发 `loadModels(id, true)` 刷新模型列表）。
2. **`ProvidersSection.tsx` 与 `SshHostsSection.tsx`**：
   - **进入 Providers 自动检测**：在 `ProvidersSection` 挂载以及已启用 Provider 配置加载完毕后，自动并发调用 `checkAllUpdates`，覆盖所有**已启用且 `status !== "notInstalled"`** 的本地 Provider 与已启用 SSH 主机下的远端 Provider。
   - 点击单卡「重新检测」或顶部「全部重新检测」后，同步触发 `checkUpdate(id, true)` 强制刷新更新状态。
   - **`ProviderCard` 展示与交互**：
     - 当 `updateInfo?.status === "updateAvailable"` 且 `updateInfo.canAutoUpdate`：
       - 在 `.provider-card-actions` 中「重新检测」左侧渲染醒目但克制的更新按钮（`variant="primary"`，含 `ArrowUpCircle` 图标，文案 `更新至 ${latestVersion}`，tooltip 显示 `当前 ${currentVersion}，点击直接更新至 ${latestVersion}`）；
       - 在元信息「版本」项中展示 `${provider.version} → ${latestVersion}` 的柔和徽标提示。
     - 点击更新按钮后进入 `updating` 态：
       - 按钮切换为旋转 `Loader2` + `更新中…` 并禁用，同卡「启用」开关与「重新检测」按钮同步禁用防竞态；其它卡片保持可操作；
       - 更新成功：按钮自动消失，版本更新为新版本，弹出 toast（如 `Codex 已更新至 0.175.0`，若版本未变则提示 `Codex 已是最新版本 0.175.0`）；
       - 更新失败：恢复可点击按钮并通过 `reportError` 弹出清晰中文错误提示。
     - 正在检测更新时：在「版本」旁以轻量 muted 文本展示 `检查更新中…`，绝不阻塞卡片交互；已是最新时保持清爽（版本旁展示轻量 `已是最新` 或无多余按钮）；检测失败时仅在版本旁展示带 tooltip 的轻量提示，不弹烦人错误 toast。
   - 严格使用 `apps/desktop/src/styles/tokens.css` 已有语义 token，深浅主题对比度自然协调。
3. **Mock 模式（`apps/desktop/src/lib/ipc/mock.ts`）**：
   - 默认让 `codex` 返回 `updateAvailable`（如 `0.174.0` → `0.175.0`）、`agy` 返回 `upToDate`（`1.5.27`）；
   - `mockApi.providerUpdate` 模拟短暂更新耗时后把目标 Provider 的 `version` 升级到 `latestVersion`、更新内部状态并返回 `ProviderUpdateResult`，支持 `pnpm dev:web` 端到端演示、Vitest 单测与截图验收。

## 验收标准

1. **agy 闪窗根治**：
   - `braid-provider-agy` 单测证明 `agy acp`、`agy acp --app-data-dir antigravity`、`agy usage --json`、`agy --version` / `agy models` 均默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（精确小写 `"true"`），且允许用户显式 `config.env` 覆盖；显式 `agy update` 不带该变量且强制 `CREATE_NO_WINDOW`。
2. **协议与依赖**：
   - `docs/contracts/CHANGELOG.md` 追加 `v1.15`，`packages/protocol-ts` 同步生成并通过一致性检查；
   - `Cargo.lock` 零新增外部 crate，无新增 npm 依赖。
3. **后端版本检测与安全更新（全离线可重复）**：
   - `crates/braid-core/src/updater.rs` 单测通过：覆盖 semver 比较（含 `rust-v` / `v` / prerelease）、本地 mock HTTP 服务验证 4 个 Provider（含 Codex npm 失败回退 GitHub）、停用/未安装返回 `Unsupported`、网络超时/500 返回 `Error`。
   - `AppState` / `BraidCore` 测试通过：运行中任务拦截返回 `CONFLICT`；仅存在空闲会话时自动休眠并排空进程池后再执行更新，更新后自动重探测并广播新版本号；同 Provider 并发重复点击返回 `CONFLICT`。
   - `braid-provider-{agy,codex,opencode,pi}` 各自有离线假可执行文件/命令构造单测验证更新命令参数、超时与失败输出透传；可选附 `#[ignore]` 只读真机版本端点冒烟测试（不得升级本机 CLI）。
4. **前端 Providers 更新管理**：
   - `SettingsView.test.tsx` 覆盖：进入 Providers 自动检测所有已启用已安装 Provider（本地 + SSH 远端）；仅 `updateAvailable` 的卡片展示更新按钮；点击更新展示 `更新中…` 并锁定该卡操作，完成后版本号更新、按钮消失、模型刷新并弹出成功 toast；更新失败恢复按钮并弹错误提示；点击「重新检测」重新检查更新。
   - 在 `pnpm dev:web` 下通过 Edge 抓取至少 2 张深浅主题验收截图保存至 `docs/handoff/assets/wp73-*.png`（清晰展示检测到可更新按钮与点击更新后状态）。
5. **全量质量门禁**：
   - `pnpm check` 全绿（lint、双包 typecheck、Vitest、`protocol-ts` 校验、`cargo fmt`、`cargo clippy -D warnings`、全仓 Rust 测试）。
   - 输出 `docs/handoff/WP-73.md`。
