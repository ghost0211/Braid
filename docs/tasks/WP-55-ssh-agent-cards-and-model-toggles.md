# WP-55：SSH 远程 Agent 独立配置开关与全 Provider 模型开关过滤

| 字段 | 值 |
|---|---|
| 编号 | WP-55 |
| 波次 | W6-D（M2.6 实机反馈迭代，与 WP-54、WP-56 并行） |
| 依赖 | WP-44、WP-46、WP-53（已合并） |
| 目标分支 | `wp/55-ssh-agent-cards-and-model-toggles` |
| 协议变更 | 兼容追加 `ProviderConfig.disabled_models: Vec<String>`（缺省空数组），无破坏性变更 |

## 1. 背景与目标
v0.1.0-alpha.3 实机体验中，用户在设置页「Providers」提出两项强需求：
1. **SSH 远程主机下每个 Agent 独立管理**：当前添加 SSH 主机后，仅展示一张主机总卡片和两个静态状态徽章（`Antigravity > 可用`、`Codex > 可用`），无法像本地 Provider 一样单独启停某一个远程 Agent、单独重新检测、配置其进程模式、启动参数、环境变量或单独过滤其模型。
2. **全 Provider 模型级开关过滤**：无论是本地还是 SSH 远程的 Antigravity / Codex，CLI 返回的模型列表里常常包含用户平时用不到的模型。希望在每个 Provider 卡片下提供具体模型的独立开关，关闭后从新建任务页和已有会话输入框的模型选择器中隐藏，保持模型列表清爽。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 协议与绑定：
  - `crates/braid-protocol/src/ipc.rs`（仅改 `ProviderConfig` 追加 `disabled_models`；严禁改动 `Settings`、`ExternalSessionInfo`、`ImportExternalSessionInput`）
  - `crates/braid-protocol/tests/task_events.rs`（补充 `ProviderConfig.disabled_models` 兼容反序列化断言）
  - `packages/protocol-ts/src/generated/ProviderConfig.ts`（通过 `pnpm gen:types` 同步）
  - `docs/contracts/CHANGELOG.md`（追加兼容变更说明）
- 桌面后端远程 Provider 配置注入：
  - `apps/desktop/src-tauri/src/state.rs`（支持对 `ssh:<host_id>:agy` 与 `ssh:<host_id>:codex` 读写并实时应用完整的 `ProviderConfig`：独立启停、进程模式、自定义远端命令覆盖、额外参数、环境变量与 `disabled_models`；并与主机总开关 `host.enabled` 做有效逻辑与 `host.enabled && agent_config.enabled`）
- 前端设置页、状态与模型选择器：
  - `apps/desktop/src/lib/ipc/mock.ts`（`providerConfigGet` / `providerConfigSet` 支持 `disabledModels` 与远程 `ssh:*` providerId，停用单个远程 Agent 后更新对应远程 Provider 状态）
  - `apps/desktop/src/features/settings/provider-meta.ts`（`defaultProviderConfig` 补齐 `disabledModels: []`）
  - `apps/desktop/src/features/settings/ProvidersSection.tsx`（导出可复用的 `ProviderCard`，在每张本地与远程卡片中新增「可用模型」可展开模型开关列表）
  - `apps/desktop/src/features/settings/SshHostsSection.tsx`（每个 SSH 主机下直接内嵌渲染该主机的 `Antigravity` 与 `Codex` 两张独立 `ProviderCard`，与本地卡片体验统一）
  - `apps/desktop/src/features/settings/settings.css`（主机卡片 + 内嵌远程 Agent 卡片层级与模型开关列表样式，双主题全用 `tokens.css` 变量）
  - `apps/desktop/src/features/settings/SettingsView.test.tsx`（补齐远程单 Agent 启停/配置与模型开关持久化测试）
  - `apps/desktop/src/features/composer/options.ts`（`useProviderModels` 联动 `useProviderConfigsStore`，过滤 `disabledModels`，保留兜底逻辑）
  - `apps/desktop/src/features/composer/ModelEffortPicker.tsx`（妥善处理：若历史任务当前使用的模型已被禁用，触发按钮仍正常展示原模型名不报错，但下拉列表仅展示已启用的模型；若全部模型被停用则给出友好提示与跳转/引导）
  - `apps/desktop/src/features/composer/composer.test.tsx`（补齐模型过滤、历史任务保底展示与自动回落首个启用模型单测）

### 并行隔离红线（WP-54、WP-56 正在并行开发）
- 严禁修改 `Cargo.toml`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/src/{main.rs, tray.rs, commands/app.rs}`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-core/src/{provider.rs, registry.rs, session.rs}`、`apps/desktop/src/components/ui/overlays.tsx`、`apps/desktop/src/styles/ui.css`、`apps/desktop/src/features/sidebar/**`、`apps/desktop/src/features/settings/GeneralSection.tsx`、`apps/desktop/src/features/composer/{NewTaskView.tsx, BranchPicker.tsx}`、`apps/desktop/src/features/import-sessions/**`、`apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx}` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 契约兼容追加 `ProviderConfig.disabled_models`
- `crates/braid-protocol/src/ipc.rs` 中 `ProviderConfig` 追加：
  ```rust
  #[serde(default)]
  pub disabled_models: Vec<String>,
  ```
- 使用**停用黑名单**（`disabledModels`）而非白名单：
  - 存量 `provider_configs.config_json` 缺失该字段时反序列化为空列表，默认全部模型启用；
  - 未来 `agy` 或 `codex` 发布新模型时会自动默认开启出现，不会被旧配置静默藏掉。
- `sanitize_provider_config` 中对 `disabled_models` 做去首尾空白、去空项、保序去重。

### 3.2 SSH 远程主机下每个 Agent 独立配置与启停开关
- **后端（`apps/desktop/src-tauri/src/state.rs`）**：
  - 启动 `AppState::initialize` 与 `ssh_host_save` 注册每个 SSH 主机的 `ssh:<host_id>:agy` 与 `ssh:<host_id>:codex` 时，从 `provider_configs` 读取各自持久化的 `ProviderConfig`：
    - 有效启用状态为 `host.enabled && agent_config.enabled`；
    - 进程模式（`shared` / `perTask`）、额外参数（`extra_args`）、环境变量（`env`）同样注入到对应的远程 `AgyProvider` / `CodexProvider`；
    - 远端命令优先级：单 Agent `ProviderConfig.executable` 非空时优先覆盖，否则回退 `SshHostConfig.agy_command` / `codex_command`，再回退默认 `"agy"` / `"codex"`（注意不要覆盖掉 `with_ssh(ssh)` 传输层！检查 `AgyConfig::resolved_executable` / `CodexConfig` 的远程命令优先级，确保远程 Provider 仍走 SSH 而不是当本地可执行文件执行；若 `AgyConfig`/`CodexConfig` 在本任务隔离范围外，可先查看二者 `with_ssh` 逻辑并在 `state.rs` 中基于 `Ssh::new` 的 `agy_command`/`codex_command` 生效，或只让 `executable` 作为远端命令覆写并清晰标注）。
  - `provider_config_set` 同样支持 `ssh:<host_id>:agy` 与 `ssh:<host_id>:codex`：
    - 持久化到 SQLite `provider_configs`（key 即 `ssh:<host_id>:agy` / `ssh:<host_id>:codex`）；
    - 若主机已启用，实时更新该单个远程 Provider 的运行配置、进程池模式与启停状态（只停用/重建这一个远程 Agent，不影响同主机上的另一个远程 Agent）；
    - 若关闭单个远程 Agent 且无活跃任务，优雅排空其进程池；若该远程 Agent 仍有运行中任务，保留现有任务池不被强杀。
  - `ssh_host_save` 切换主机总开关 `host.enabled` 时：开启恢复为各自 `agent_config.enabled`（不会把用户单独关掉的远程 Agent 强行重新打开！），关闭则统一置为不可用。
- **前端（`SshHostsSection.tsx` + `ProvidersSection.tsx`）**：
  - 每个 SSH 主机作为一个分组容器：
    - 顶部主机头保留主机名、连接地址（`user@host:port`）、主机总开关「启用」、以及「测试连接」「编辑」「删除」按钮；
    - 下方直接内嵌渲染该主机对应的两张独立 `ProviderCard`（`Antigravity · <主机名>` 与 `Codex · <主机名>`），复用本地 `ProviderCard` 的完整能力：
      - 各自独立「启用」开关（当主机总开关关闭时禁用并显示「主机已停用」）；
      - 各自独立「重新检测」按钮（远程卡片不展示无意义的本机「复制登录命令」，或展示远端登录指引如 `ssh <host> agy --login` / `ssh <host> codex login`）；
      - 各自展示版本、模型数、进程模式、远端命令路径；
      - 各自可展开「可用模型」逐个开关模型；
      - 各自可展开「启动配置与进程模式」配置进程模式、远端命令、额外参数与环境变量。
  - 顶部「本地 Providers」区块只保留本地 `agy`、`codex`（及调试模式 `mock`），底部「SSH 远程主机与 Agent」按主机聚合展示其下独立远程 Agent 卡片，层次清晰、不重复展示。

### 3.3 全 Provider 具体模型开关与选择器联动过滤
- **设置页 `ProviderCard` 模型管理区块**：
  - 在「启动配置与进程模式」上方或并行提供可折叠区块：「可用模型（已启用 X / 共 Y）」（当 Provider 已启用且已加载到模型列表时可展开；未加载时展示轻量提示或点展开自动拉取 `api.providerModels(provider.id)`）。
  - 展开后列出全部模型（保持 CLI 返回顺序），每行包含：
    - 模型展示名（`displayName`）与紧凑 ID（`id`，如 `gemini-4-neon` / `gpt-5.3-codex`），若为默认模型显示柔和「默认」标签；
    - 右侧独立 `<Switch>` 开关（checked = `!disabledModels.includes(model.id)`），切换即时调用 `updateConfig(provider.id, { disabledModels })` 持久化到 SQLite；
  - 顶部提供轻量快捷操作「全部启用」（当存在已停用模型时显示），若全部模型都被停用则显示一行提醒「已停用全部模型，新建任务时将无法选择该 Agent 的模型」。
- **模型选择器联动过滤（`options.ts` + `ModelEffortPicker.tsx`）**：
  - `useProviderModels(providerId)` 在加载模型的同时确保对应 `providerId` 的 `ProviderConfig` 已加载（通过 `useProviderConfigsStore`），返回过滤后的 `enabledModels`（排除 `disabledModels`）。
  - 新建任务页默认模型自动跳过已停用模型，优先选已启用模型中的 `isDefault`，否则选第一个已启用模型。
  - 已有会话如果创建时使用的是后来被禁用的模型，顶部/输入框触发器仍显示该模型名称且可正常继续对话或调档位，但点开模型列表后仅展示已启用的模型，切到其他模型后该禁用模型不再出现。
  - 同步确保所有已注册 Provider 在打开设置或启动时都能正确读到 `disabledModels`，切换开关后回到新建任务页立即生效（无需刷新页面）。

## 4. 验收标准
1. 在设置页「Providers」中，已添加的 SSH 主机下直接展示独立的远程 `Antigravity` 与 `Codex` 卡片，支持分别开关其中一个而不影响另一个，主机总开关关闭再重新打开时能记住单 Agent 的独立停用状态。
2. 本地与 SSH 远程的每张 Provider 卡片均支持展开「可用模型」并逐个开关模型，关闭某个模型后持久化保存，回到新建任务页与已有会话输入框的模型选择器中该模型立即消失。
3. 历史任务若使用了后来被停用的模型，打开会话不报错、可继续工作；默认模型选择自动跳过已停用模型。
4. 后端 `state.rs` 单测覆盖远程 `ssh:<host>:agy` / `ssh:<host>:codex` 独立启停、重启持久化、主机总开关联动与 `disabled_models` 持久化。
5. `pnpm check` 全绿，保存至少 3 张验收截图到 `docs/handoff/assets/wp55-*.png`（SSH 主机下独立 Agent 卡片、Provider 展开模型开关列表、模型选择器过滤后的效果）。
6. 写交接文档 `docs/handoff/WP-55.md`，列出完整验收证据与遗留问题。
