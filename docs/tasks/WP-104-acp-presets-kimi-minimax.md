# WP-104：通用 ACP 预设底座升级 + Kimi Code 与 MiniMax Code 一等内置支持 + 自定义 ACP 快捷模板

- **分支**：`wp/104-acp-presets-kimi-minimax`
- **工作区**：`d:\proj\Braid-wp104`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增外部依赖**（不改动 `braid-protocol`、`packages/protocol-ts`、`commands/mod.rs`、`lib/ipc/*`）
- **并行隔离**：与 `WP-102`（`braid-git`、`braid-core/{project_config,github,worktree,core}`、`commands/{worktree,github}`、`features/changes/**`）和 `WP-103`（`braid-store/voice`、`braid-core/voice`、`commands/voice`、`features/composer/**`、`GeneralSection`/`VoiceSettingsSection`）在全部业务源码文件 100% 零交集。

---

## 1. 背景与目标

国产头部 Coding Agent（月之暗面 **Kimi Code CLI** `kimi acp`、MiniMax **MiniMax Code** `mcode acp`）均已原生支持标准 **Agent Client Protocol (ACP)**，且与 Braid 既有 `braid-acp` 架构高度契合。同时排查现有 [generic.rs](../../crates/braid-acp/src/generic.rs) 发现，通用 ACP 适配器目前仍停留在旧版 `session/set_model` / `session/set_mode` 配置链路，尚未走 `pool.rs` 已实现的现代 `configOptions` 与 `thought_level` 思考强度配置，也缺少 Windows npm `.cmd` shim 解包。

本工作包以「数据驱动轻量预设」而非「复制多个上千行独立 crate」的方式，一次性完成底座升级与国产双 Agent 一等接入：

1. **升级 `crates/braid-acp` 通用能力（惠及所有内置与自定义 ACP Agent）**：
   - 修复 `GenericAcpFlavor::configure_session`：改用 `conn.set_model_default` 与 `conn.set_mode_default`（优先现代 `session/set_config_option`，自动兼容回退旧方法，对 `-32601` 优雅忽略），并支持按 `configOptions` 中 `category == "thought_level"` / `"effort"` 自动应用 `spec.effort` 及运行时 `set_effort` 切换。
   - 补齐 Windows npm `.cmd` shim 解包工具（参考 `crates/braid-provider-opencode/src/probe.rs` 与 `launch.rs` 的安全解包模式：直接定位 `node.exe` + 目标 JS 入口，避免通过 `cmd.exe` 启动 stdio 子进程引起参数转义异常与孤儿进程残留），并在路径探测中补充常见安装位置（Windows `%APPDATA%\npm`、`%LOCALAPPDATA%\Programs`、`%USERPROFILE%\.local\bin` 等；Unix `~/.local/bin`、`~/.npm-global/bin`）。
   - 在 `crates/braid-acp/src/presets.rs` 新增数据驱动的 **`PresetAcpSpec` / `PresetAcpConfig` / `PresetAcpFlavor` / `PresetAcpProvider`** 抽象：
     - 轻探针策略：先执行 `<binary> --version`（确认已安装并解析版本号，零空会话残留），再按需通过 ACP `initialize` 探测能力与登录态；识别认证失败映射为 `ProviderStatus::NotLoggedIn` 并返回含反引号登录命令的引导文案（无缝衔接设置页一键复制登录命令）。
     - 自动从 ACP `session/new` 的 `configOptions` 缓存并刷新模型列表（`list_models` / `list_models_fresh`），原生继承 WP-91 的 `elicitation/create` 交互式问卷、共享/每任务进程池、斜杠命令与 `supports_external_sessions`（按预设开启）。
2. **一等内置注册 Kimi Code（`kimi`）与 MiniMax Code（`minimax`）**：
   - 在 `crates/braid-acp/src/presets.rs` 定义两个官方内置预设：
     - **`kimi`**（展示名 `Kimi Code`）：二进制 `kimi`，ACP 参数 `["acp"]`，版本 `["--version"]`，登录命令 `kimi`（文档注：在终端运行 `/login` 或 `kimi acp --login`），Windows 安装指引提示 PowerShell / `winget` / `npm i -g @moonshot-ai/kimi-code` 与 Git Bash 前置依赖。
     - **`minimax`**（展示名 `MiniMax Code`）：二进制 `mcode`，ACP 参数 `["acp"]`，版本 `["--version"]`，登录命令 `mcode login`，Windows 安装指引提示 PowerShell / `npm i -g @minimax-ai/code`。
   - 在 `apps/desktop/src-tauri/src/state.rs` 注册 `kimi_provider` 与 `minimax_provider`，完整支持 `ProviderConfig` 持久化与热重载（`processMode`、`executable`、`extraArgs`、`env`、`enabled`、`disabledModels`）、脱敏诊断摘要（`kimiConfigSummary`、`minimaxConfigSummary`，严禁暴露任何 env 键名与值）以及退出时 `shutdown_pool()`。
   - **对未安装用户零视觉干扰**：复用 WP-93 已实现的 `isBuiltinProviderVisible` 机制，本机未检测到 `kimi` 或 `mcode` 时默认折叠在设置页底部未检测微入口中，装好即自动显现。
3. **品牌视觉与自定义 ACP 一键快捷模板**：
   - 在 `styles/tokens.css` 与 `styles/ui.css` 为 `kimi`（靛蓝 `--p-kimi`：深色 `#6366f1` / 浅色 `#4f46e5`）与 `minimax`（玫红 `--p-minimax`：深色 `#f43f5e` / 浅色 `#e11d48`）添加区分度良好的品牌色点 token，匹配 `kimi` / `*:kimi` / `acp:kimi` 与 `minimax` / `*:minimax` / `acp:minimax`。
   - 在 `features/sidebar/TaskRow.tsx` 添加 `kimi` → `Kimi` 与 `minimax` → `MiniMax` 简称映射。
   - 在 `features/settings/provider-meta.ts` 添加 `kimi` 与 `minimax` 的内置安装/登录指引。
   - 在 `features/settings/CustomAcpSection.tsx` 的「添加自定义 ACP Agent」弹窗顶部增加紧凑的一键模板芯片（`Kimi Code`、`MiniMax Code`、`ZCode / GLM 社区桥接 (zcode-acp)`），点击自动预填展示名、slug、命令与参数（本地与 SSH 远端均适用，无需改 `SshHostConfig` 即可 1 键把远端 Kimi/MiniMax 或社区 GLM ACP 桥接绑进 SSH 主机！）。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **Rust ACP 底座与预设（本包独占）**：
  - `crates/braid-acp/src/presets.rs`（新增：数据驱动 `PresetAcpSpec`、`PresetAcpConfig`、`PresetAcpFlavor`、`PresetAcpProvider`、Windows `.cmd` shim 解包、内置 `kimi` & `minimax` 预设定义与工厂函数 + 完整 mock ACP 协议测试）
  - `crates/braid-acp/src/generic.rs`（升级 `configure_session` 走 `set_model_default` / `set_mode_default` + `effort` 配置与 `set_effort` 覆盖，复用 Windows `.cmd` shim 解包）
  - `crates/braid-acp/src/lib.rs`（导出 `presets` 模块与公开类型/构造函数）
- **Tauri 运行时注册（本包独占 `state.rs`）**：
  - `apps/desktop/src-tauri/src/state.rs`（注册 `kimi` 与 `minimax` 内置 `PresetAcpProvider`、配置存取/热重载、脱敏诊断摘要、退出关闭池及对应单测）
- **前端样式、设置页与侧栏（本包独占）**：
  - `apps/desktop/src/styles/{tokens.css, ui.css}`（仅追加 `--p-kimi`、`--p-minimax` token 与 `.ui-provider-dot` 规则）
  - `apps/desktop/src/features/settings/{provider-meta.ts, ProvidersSection.tsx, CustomAcpSection.tsx, CustomAcpSection.test.tsx, SettingsView.test.tsx, acp-presets.css}`
  - `apps/desktop/src/features/sidebar/{TaskRow.tsx, TaskRow.test.tsx}`
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `settings.providers.guide.{kimi*, minimax*}` 与 `settings.customAcp.presets.*`）
- **交接文档**：
  - `docs/handoff/WP-104.md`

### 严格禁止修改的文件
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`docs/STATUS.md`、`docs/02-05` 文档
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/**`
- `crates/braid-core/**`、`crates/braid-store/**`、`crates/braid-git/**`、`crates/braid-server/**`、`crates/braid-provider-*/**`
- `apps/desktop/src-tauri/src/commands/**`
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/app/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/components/**`
- `apps/desktop/src/features/settings/{GeneralSection.tsx, VoiceSettingsSection.*, RemoteGatewaySection.*, settings.css}`
- `apps/desktop/src/features/{changes,composer,conversation,preview,board,compare,schedules,terminal,usage,approvals,artifacts}/**`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 安全与工程细节

1. **零凭据读取与诊断脱敏**：
   - 不读取 `~/.kimi`、`~/.minimax` 等外部 Agent 凭据文件；状态探测仅基于可执行文件、`--version` 与 ACP `initialize` 协议握手结果。
   - `state.rs` 诊断导出仅输出 `kimiConfigSummary` / `minimaxConfigSummary`（`processMode`、`hasCustomExecutable`、`extraArgCount`、`envEntryCount`），绝不导出任何环境变量键值。
2. **不依赖真机安装通过测试**：
   - 所有单元测试使用假 ACP stdio 脚本/可执行桩（参照 `crates/braid-acp` 现有测试风格）验证 `kimi` / `minimax` 预设探测（未安装/未登录/就绪）、`configOptions` 模型与 `thought_level` 思考强度配置、Windows `.cmd` shim 解包、以及 `state.rs` 注册/热重载/脱敏诊断；如有真机验证测试必须标注 `#[ignore]`。
3. **不破坏既有 Provider 顺序与测试**：
   - `ProvidersSection` / `SettingsView.test.tsx` 需确认未安装时 `kimi` 与 `minimax` 自动归入底部未检测折叠入口，不破坏既有 WP-93 验收测试。

---

## 4. 验收标准

1. **Rust 协议与注册测试**：
   - `cargo test -p braid-acp` 覆盖 `GenericAcpFlavor` 现代 `configOptions` 模型/模式/思考强度配置、`PresetAcpFlavor` 探测三态（未安装/未登录/就绪）、模型发现与刷新、Windows `.cmd` shim 解包；
   - `cargo test -p braid-desktop` 覆盖 `kimi` 与 `minimax` 注册、配置持久化、热重载、禁用恢复与脱敏诊断导出。
2. **前端测试**：
   - `TaskRow.test.tsx` 验证 `kimi` → `Kimi`、`minimax` → `MiniMax` 标签与色点；
   - `CustomAcpSection.test.tsx` 验证新增弹窗的一键预设模板（Kimi Code、MiniMax Code、ZCode/GLM 桥接）点击预填并支持本地与 SSH 远端保存；
   - `SettingsView.test.tsx` 验证内置引导与 WP-93 未检测折叠兼容。
3. **全量门禁**：
   - `pnpm check` 全绿（含 `biome ci`、`tsc`、`vitest`、`i18n.test.ts`、`a11y.test.tsx`、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），并产出 `docs/handoff/WP-104.md`。
