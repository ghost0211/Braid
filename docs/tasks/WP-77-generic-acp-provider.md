# WP-77 通用自定义 ACP Provider（FR-PRV-06）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.0 Wave 2（与 WP-76 并行，对应 PRD `FR-PRV-06` / 原 WP-40 通用 ACP 部分） |
| 类型 | 契约 + Rust（`braid-acp` / `braid-store` / `src-tauri`）+ 前端（设置页 Providers） |
| 依赖 | `main`（已合入 WP-75 多 Agent 对比；与正在并行的 WP-76 业务文件完全隔离） |
| 契约变更 | 兼容追加 `v1.19`（新增 `CustomAcpProviderConfig` 与 3 个 `custom_acp_provider_*` IPC 命令；**零 SQLite 迁移**，**不修改 `Settings` / `Workspace` / `Task`**，确保与 WP-76 合并零冲突） |
| 数据库迁移 | 无（零新增 SQLite migration；复用存量 `settings` 表独立 key `"custom_acp_providers"` 持久化） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/77-generic-acp-provider` |
| Worktree | `d:\proj\Braid-wp77` |

## 背景与目标

实现 PRD `FR-PRV-06`（通用自定义 ACP Provider）：允许用户在 `设置 → Providers` 中直接配置任意兼容 Agent Client Protocol（ACP stdio JSON-RPC）的外部 CLI 命令、启动参数、环境变量与进程池模式，无需修改 Rust 代码即可即时注册为 `acp:<id>` 并参与探测、新建会话、审批、Diff、转交与多 Agent 并排对比。

设计要点：
1. **复用既有 `braid-acp` 全栈基础设施**：直接基于 `AcpFlavor` + `AcpProvider` + `AcpProcessPool` + `AcpMapper` 实现 `GenericAcpFlavor`，自动获得 Windows Job Object 进程树回收、共享/独立进程池、原始 JSONL 协议日志、工具调用/Diff/审批/斜杠命令映射。
2. **与 WP-76 严格零业务冲突**：不触碰 `Settings`、`Workspace`、`WorkspacePatch`、`braid-store/src/{settings.rs, workspaces.rs}`、`NewTaskView`、`Composer`、`ShortcutsSection`、`AdvancedSection`、`ChangesPanel`、`braid-provider-pi`。契约与 IPC 仅做纯末尾追加。
3. **凭据安全红线**：不在 Braid 内存储或引导用户填写任何模型凭据；所有登录继续由各 CLI 自身管理；诊断导出脱敏不泄露任何自定义环境变量值。

## 负责范围

- **契约与类型生成（兼容追加 v1.19，纯末尾追加）**：
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.19` 兼容条目）
  - `crates/braid-protocol/src/ipc.rs`（末尾追加 `CustomAcpProviderConfig` 及 serde 往返单测）
  - `crates/braid-protocol/src/bin/export-types.rs`（注册 `CustomAcpProviderConfig`）
  - `packages/protocol-ts/src/generated/*`（运行 `pnpm gen:types` 同步生成）
- **持久化层（`braid-store`，零 SQLite 迁移）**：
  - `crates/braid-store/src/custom_acp.rs`（新增 `CustomAcpProviders` 仓库，读写 `settings` 表独立 key `"custom_acp_providers"`，附完整单测）
  - `crates/braid-store/src/lib.rs`（暴露 `Store::custom_acp_providers()`）
- **通用 ACP 适配器（`braid-acp`）**：
  - `crates/braid-acp/src/generic.rs`（新增 `GenericAcpConfig`、`GenericAcpFlavor`、`GenericAcpProvider`、`generic_acp_provider`、`generic_acp_provider_with_config` 及路径解析/能力推断/模型探测）
  - `crates/braid-acp/src/lib.rs`（导出 `generic` 模块与公共符号）
  - `crates/braid-acp/tests/generic_acp.rs`（新增集成测试：基于仓库自带 `fake_agent` 二进制完整验证探测、模型列表、流式问答、工具调用、审批、取消、进程池关闭及命令不存在时的 `NotInstalled`；另附 1 个 `#[ignore]` 真机测试以 `agy acp` 验证通用 ACP 兼容）
- **桌面端动态注册与 Tauri 命令（`apps/desktop/src-tauri`）**：
  - `apps/desktop/src-tauri/src/state.rs`（启动加载、动态保存热重载、删除前活跃任务保护与卸载、支持 `set_provider_config("acp:*")` 同步配置、应用退出时排空全部自定义 ACP 进程池）
  - `apps/desktop/src-tauri/src/commands/provider.rs`、`commands/mod.rs`（新增并注册 `custom_acp_provider_list`、`custom_acp_provider_save`、`custom_acp_provider_delete`）
- **前端 IPC 与设置 UI**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts, mock/mock.test.ts}`（新增 3 个 `customAcpProvider*` 方法与完整浏览器 Mock）
  - `apps/desktop/src/stores/custom-acp.ts`（新增自定义 ACP Provider Zustand store）
  - `apps/desktop/src/features/settings/CustomAcpSection.tsx`（新增「自定义 ACP Agent」区块与添加/编辑/删除弹窗）
  - `apps/desktop/src/features/settings/ProvidersSection.tsx`（挂载 `<CustomAcpSection />` 并区分内置本地 Provider 与 `acp:*` 自定义 Provider，避免重复渲染或错乱）
  - `apps/desktop/src/features/settings/provider-meta.ts`（识别 `acp:*` ID，提供清晰引导文案与标签）
  - `apps/desktop/src/features/settings/settings.css`（样式复用 `tokens.css`）
  - `apps/desktop/src/features/settings/SettingsNav.tsx`（在 Providers 搜索关键词中补充 `自定义 ACP`、`ACP`）
  - `apps/desktop/src/features/settings/CustomAcpSection.test.tsx`（新增独立测试文件，避免与 WP-76 修改 `SettingsView.test.tsx` 冲突）
  - `apps/desktop/src/styles/ui.css`（为 `.ui-provider-dot[data-provider^="acp:"]` 添加既有 token 配色）
  - `apps/desktop/src/app/Titlebar.tsx`、`apps/desktop/src/app/Titlebar.test.tsx`（从顶部「文件」菜单中移除冗余的「设置」项）

### 红线（不得修改）
- **禁止修改与 WP-76 共享的非必要文件**：不得改动 `Settings`、`Workspace`、`WorkspacePatch`、`crates/braid-store/src/{settings.rs, workspaces.rs}`、`apps/desktop/src/features/composer/*`、`apps/desktop/src/features/changes/*`、`apps/desktop/src/features/settings/{ShortcutsSection.tsx, AdvancedSection.tsx, SettingsView.test.tsx}`、`crates/braid-provider-pi/*`；
- 不得新增 SQLite migration；不得修改 `apps/desktop/src-tauri/capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色与圆角只使用 `apps/desktop/src/styles/tokens.css` 已有 token；零新增 npm / Cargo 依赖；
- Rust 常规测试不得依赖真实外部 CLI（真机测试必须标 `#[ignore]`）；不存储、不读取任何 agent 凭据文件；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 兼容契约 v1.19（`braid-protocol` → `@braid/protocol-ts`）

1. 在 `crates/braid-protocol/src/ipc.rs` 末尾追加：
   ```rust
   /// User-configured generic ACP-compatible CLI agent registered as `acp:<id>`.
   #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
   #[serde(rename_all = "camelCase")]
   pub struct CustomAcpProviderConfig {
       pub id: String,
       pub display_name: String,
       pub command: String,
       #[serde(default)]
       pub args: Vec<String>,
       #[serde(default)]
       pub env: Vec<ProviderEnvEntry>,
       #[serde(default)]
       pub process_mode: ProviderProcessMode,
       #[serde(default = "default_provider_enabled")]
       pub enabled: bool,
   }
   ```
2. 新增 3 个 IPC 命令：
   - `custom_acp_provider_list() -> Vec<CustomAcpProviderConfig>`（TS：`customAcpProviderList`）
   - `custom_acp_provider_save(config: CustomAcpProviderConfig) -> CustomAcpProviderConfig`（TS：`customAcpProviderSave`）
   - `custom_acp_provider_delete(id: String) -> ()`（TS：`customAcpProviderDelete`）
3. 在 `export-types.rs` 注册 `CustomAcpProviderConfig`，运行 `pnpm gen:types` 确认 `export-types --check` 通过，并在 `docs/contracts/CHANGELOG.md` 末尾追加 `v1.19` 条目。

### 2. 持久化与校验（`crates/braid-store/src/custom_acp.rs`）

1. 在既有 `settings` 表下使用独立 key `"custom_acp_providers"` 读写 `Vec<CustomAcpProviderConfig>`（不经过 `Settings` 结构体，旧库无此 key 时返回空数组）。
2. 提供 `list()`、`get(id)`、`upsert(config)`（按 `id` 保持稳定顺序更新或追加）、`delete(id)`。
3. 严格输入校验（由 `braid-acp` / `AppState` 在保存前执行）：
   - `id`：trim 后长度 1..=40，仅允许 `[a-z0-9]` 开头，字符集 `[a-z0-9_-]`，拒绝包含 `:`、空白或非法字符；
   - `display_name`：trim 后非空（最长 60 字符）；
   - `command`：trim 后非空，禁止 `\r`、`\n`、`\0`；
   - `args`：保留非空参数项，禁止 `\0`；
   - `env`：过滤空 key，禁止 key 含 `=` / `\r` / `\n` / `\0`。

### 3. 通用 ACP 适配器（`crates/braid-acp/src/generic.rs`）

1. **`GenericAcpConfig` 与 `GenericAcpFlavor`**：
   - `id()` 返回 `format!("acp:{}", self.id)`；`display_name()` 返回配置中的展示名称。
   - **可执行文件解析（兼容 Windows `.exe` / `.cmd` / `.bat`）**：
     - 若 `command` 含路径分隔符，检查该路径是否存在；
     - 否则在 `PATH`（配合 Windows `PATHEXT`）中解析实际可执行路径；Windows `.cmd`/`.bat` 脚本按既有进程启动约定安全执行且保持 `CREATE_NO_WINDOW`。
   - **`probe()`**：
     - 若可执行文件未找到 → 返回 `ProviderInfo { status: NotInstalled, status_detail: Some("未找到可执行文件「...」，请确认已安装并在 PATH 中，或在设置中填写完整路径。"), .. }`；
     - 若找到可执行文件 → 启动一次受超时保护（12 秒）的临时 ACP 连接完成 `initialize` 握手后干净关闭：
       - 握手成功 → `ProviderStatus::Ready`，`version` 取 `agent_info.version`，`capabilities` 从 `agent_capabilities` 推断（`load_session = caps.load_session`、`images = caps.prompt_capabilities.image`、`set_model = true`、`set_mode = true`、`slash_commands = true`、`plan = true`、`usage = false`）；
       - 握手失败且错误文本明显指向未认证/需登录（如 `auth`、`login`、`unauthorized`、`401`）→ `ProviderStatus::NotLoggedIn` 并展示摘要；其余错误 → `ProviderStatus::Error` 并附带可读错误信息。
   - **`list_models()` & `list_commands()`**：
     - 尝试复用池内连接发起一次短生命周期 `session/new`（在临时目录），通过现有 `extract_models_from_setup` 提取模型列表并缓存；若该 ACP Agent 未返回模型列表或不支持临时会话，优雅返回空列表（绝不阻塞会话启动）。
   - **`configure_session()`**：
     - 若用户指定了 `model` 或 `mode`，尽力通过标准 ACP `session/set_model` / `session/set_mode` 下发；若目标 Agent 返回 `METHOD_NOT_FOUND` 则记 debug 日志并跳过，确保极简 ACP Agent 也能顺畅对话。
   - **`GenericAcpProvider`**：
     - `pub type GenericAcpProvider = AcpProvider<GenericAcpFlavor>;`（提供 `set_config` 与 `shutdown_pool` 辅助，确保热更新与退出释放全部子进程）。

### 4. 动态注册生命周期（`apps/desktop/src-tauri/src/state.rs`）

1. 在 `AppState` 新增 `custom_acp_providers: Mutex<HashMap<String, Arc<GenericAcpProvider>>>`。
2. **`initialize`**：从 `store.custom_acp_providers().list()` 加载全部自定义定义，与 `provider_configs` 中该 `acp:<id>` 的 `disabledModels` / `extraArgs` / `env` 合并，构建 `GenericAcpProvider` 注册进 `BraidCore` 并应用 `enabled` 状态。
3. **`custom_acp_provider_save(config)`**：
   - 校验字段合法性；落盘到 `store.custom_acp_providers().upsert(&config)`；
   - 同步 `provider_configs` 中对应 `acp:<id>` 的 `enabled` 与 `process_mode`（保留已有的 `disabled_models`）；
   - 若已存在旧实例，先排空并关闭旧进程池（若存在运行中/待审批任务且变更了关键启动命令，则返回 `CONFLICT` 提示先停止运行中任务）；
   - 构建并注册新 `GenericAcpProvider`，若 `enabled == true` 则触发 `core.provider_probe(&provider_id)` 并广播最新状态，返回落盘后的 `CustomAcpProviderConfig`。
4. **`custom_acp_provider_delete(id)`**：
   - 检查是否存在活跃任务（`Starting` / `Running` / `AwaitingApproval`）正在使用 `acp:<id>`；若有则拒绝并返回 `CONFLICT`（「存在运行中的任务，请先停止后再删除该自定义 Agent。」）；
   - 关闭进程池、`core.unregister_provider(&provider_id)`、从 `store.custom_acp_providers().delete(&id)` 删除（历史已结束任务保留在数据库中，不被误删）。
5. **`set_provider_config("acp:*")`**：允许用户在统一 `ProviderCard` 切换模型开关（`disabledModels`）、启停开关或进程模式，自动同步回 `CustomAcpProviderConfig` 与运行中实例。
6. **`shutdown`**：将所有 `custom_acp_providers` 的 `shutdown_pool()` 纳入退出排空流程。
7. **诊断脱敏**：确认 `diagnostics_export` 仍只记录自定义 ACP 的 `id` / `command` / `env` 键名，**绝不输出任何 `env` 值**。

### 5. 前端设置 UI 与无缝接入（`CustomAcpSection.tsx`、`ProvidersSection.tsx`）

1. **`stores/custom-acp.ts`**：管理 `items: CustomAcpProviderConfig[]`、`loading`、`load()`、`save(config)`、`remove(id)`，保存或删除后自动刷新 `useProvidersStore.getState().load()` 与 `useProviderConfigsStore`。
2. **`CustomAcpSection.tsx`**：
   - 位于 `ProvidersSection` 中内置本地 Agent 列表下方、「SSH 远程主机」上方。
   - 头部显示标题「自定义 ACP Agent」、简短说明（「通过命令行接入任意兼容 ACP 协议的本地 Agent，例如 `agy acp`、`claude-code-acp` 等；Braid 不会保存任何模型凭据」）和「+ 添加自定义 Agent」按钮。
   - 空态展示简洁引导；已有自定义项时，每项复用标准 `ProviderCard` 视觉风格展示实时状态点、版本、`acp:<id>` 标识、命令预览、启用开关、模型开关展开面板，并在操作栏额外提供「编辑」与「删除」按钮（删除前二次确认）。
   - `ProvidersSection.tsx` 顶部的内置本地 Agent 列表过滤掉 `id.startsWith("acp:")`，避免同一自定义 Agent 重复出现两次。
   - 添加/编辑弹窗（`CustomAcpDialog`）：
     - 展示名称、标识 Slug（新建时可自动从名称生成小写 slug 且可手改，实时预览注册 ID `acp:<slug>`；编辑时只读）、可执行命令、启动参数（多行每行一个）、环境变量 KV（提示勿填凭据）、进程模式选择、启用开关；
     - 前端与后端双层校验（非法 slug、空命令给出行内提示），保存后立即触发探测并 toast 反馈。
3. **自动融入全应用**：
   - 确认新建会话页、看板筛选、多 Agent 对比（`CompareLauncher`）无需改代码即可自动识别已启用且就绪的 `acp:<id>` Provider；
   - `apps/desktop/src/styles/ui.css` 为 `.ui-provider-dot[data-provider^="acp:"]` 指定清晰可辨识的既有 token 色（如 `var(--info)` 或 `var(--accent)`）；
   - `mock.ts` 完整模拟 `customAcpProviderList/Save/Delete`：保存后自动向 mock `providers` 列表注入就绪的 `acp:<id>` 并支持即时探测与删除，方便 `pnpm dev:web` 端到端验收。
4. **顶部「文件」菜单精简（`Titlebar.tsx`）**：
   - 从顶部标题栏「文件」下拉菜单中移除「设置（Ctrl+,）」菜单项（保留最左侧图标栏的设置入口、`Ctrl+,` 全局快捷键，以及「文件」菜单中其余项如「新建聊天」「添加项目目录…」「导入历史会话…」「检查更新…」「导出诊断包」「退出」）。
   - 在 `Titlebar.test.tsx` 补充断言：打开「文件」菜单后不存在「设置」菜单项。

## 验收标准

1. **契约与存储**：
   - `docs/contracts/CHANGELOG.md` 追加 `v1.19`，`pnpm --filter @braid/protocol-ts check:types` 通过，零新增 SQLite migration；
   - `braid-store` 覆盖 `CustomAcpProviders` 列表/新增/更新/删除与旧库空表兼容单测；
   - 确认未触碰任何 WP-76 专属文件与红线文件。
2. **通用 ACP 后端与集成测试（`crates/braid-acp/tests/generic_acp.rs`）**：
   - 使用仓库自带 `fake_agent` 二进制验证：
     1. 合法 `GenericAcpFlavor` 完成 `probe()` 返回 `Ready` 及版本/能力；
     2. 完整执行一轮 `start()` + `prompt()` 流式文本、工具调用、权限审批、取消与 `shutdown_pool()` 干净退出；
     3. 命令不存在时 `probe()` 返回 `NotInstalled` 与清晰中文提示；
   - `apps/desktop/src-tauri` 单测覆盖 `AppState` 动态保存/热重载/删除校验（含活跃任务拒绝删除）及诊断导出不泄漏 `env` 值；
   - 包含 1 个 `#[ignore]` 真机冒烟测试（用 `agy acp` 配置为 `acp:agy-smoke` 验证真实 ACP CLI 兼容）。
3. **前端单测（`apps/desktop/src/features/settings/CustomAcpSection.test.tsx`、`Titlebar.test.tsx`）**：
   - 覆盖：空态渲染、点击「添加自定义 Agent」校验非法 slug/空命令、提交后调用 `customAcpProviderSave` 并立即在列表显示新 `acp:<id>` 卡片与状态、编辑已有配置、确认删除后调用 `customAcpProviderDelete` 并从列表移除；
   - `Titlebar.test.tsx` 验证「文件」菜单已移除「设置」项。
4. **实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 3 张验收截图保存至 `docs/handoff/assets/wp77-*.png`：
     1. `设置 → Providers` 页面展示「自定义 ACP Agent」区块（含至少 1 个已添加并探测就绪的自定义 ACP 卡片）；
     2. 「添加 / 编辑自定义 ACP Agent」弹窗表单态（清晰展示名称、`acp:<slug>` 预览、命令、多行参数、环境变量与进程模式）；
     3. 新建会话页或对比页 Provider 下拉菜单中直接选到新建的自定义 ACP Agent 态。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-77.md`。
