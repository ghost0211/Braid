# WP-54：添加工作区菜单修复、Worktree 基线提示与 Windows 系统托盘

| 字段 | 值 |
|---|---|
| 编号 | WP-54 |
| 波次 | W6-D（M2.6 实机反馈迭代，与 WP-55、WP-56 并行） |
| 依赖 | WP-46、WP-47、WP-48、WP-53（已合并） |
| 目标分支 | `wp/54-menu-fix-and-windows-tray` |
| 协议变更 | 兼容追加 `Settings.close_to_tray: bool`（缺省 `true`）与 `app_exit` IPC 命令，无破坏性变更 |

## 1. 背景与目标
v0.1.0-alpha.3 实机体验中发现三项窗口与基础交互问题：
1. 侧栏点击「+ 添加工作区」弹出的菜单（「本地目录」/「SSH 远程目录」）过于紧凑，且鼠标悬停变成文本选择光标、可以直接选中两行文字（原因是 `Sidebar.tsx` 的两个 `DropdownMenu.Item` 漏写 `ui-menu-item`，且 `overlays.tsx` 未给菜单项默认挂载 `ui-menu-item`）。
2. 新建任务页打开 Worktree 开关时，左侧分支选择器仍只显示分支名（如 `main`），容易让人混淆「开启 Worktree」与「在分支选择器里创建并检出新分支」的区别。
3. 桌面端缺少 Windows 系统托盘常驻能力，关闭主窗口直接退出会中断后台运行的 Agent 会话。需要新增系统托盘图标与右键菜单，并在设置中配置右上角关闭窗口按钮行为（默认最小化到系统托盘，也可切换为直接退出应用）。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 协议与绑定：
  - `crates/braid-protocol/src/ipc.rs`（仅改 `Settings` 追加 `close_to_tray`；严禁改动 `ProviderConfig`、`ExternalSessionInfo`、`ImportExternalSessionInput`）
  - `packages/protocol-ts/src/generated/Settings.ts`（通过 `pnpm gen:types` 同步）
  - `docs/contracts/CHANGELOG.md`（追加兼容变更说明）
- 存储默认值：
  - `crates/braid-store/src/settings.rs`（`Settings` 默认值与兼容旧库反序列化测试，确认旧配置缺失 `closeToTray` 时缺省为 `true`）
- 桌面端 Tauri 托盘与退出拦截：
  - `Cargo.toml` / `apps/desktop/src-tauri/Cargo.toml`（仅为既有 `tauri` 依赖启用官方内置 `tray-icon` 及图标解码所需 feature，不引入无关第三方 crate）
  - `apps/desktop/src-tauri/src/main.rs`
  - `apps/desktop/src-tauri/src/tray.rs`（新建：系统托盘图标、左键恢复/聚焦、右键菜单与事件派发）
  - `apps/desktop/src-tauri/src/commands/app.rs`（新建：`app_exit` 显式退出命令）
  - `apps/desktop/src-tauri/src/commands/mod.rs`（注册 `app_exit`）
- 前端 IPC、状态与 UI：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` 与 `apps/desktop/src/lib/ipc/mock/seed.ts`（仅追加 `appExit` 与 `Settings.closeToTray: true`）
  - `apps/desktop/src/stores/settings.ts`（默认 `closeToTray: true`）
  - `apps/desktop/src/components/ui/overlays.tsx` 与 `apps/desktop/src/styles/ui.css`
  - `apps/desktop/src/features/sidebar/Sidebar.tsx`
  - `apps/desktop/src/features/composer/NewTaskView.tsx` 与 `apps/desktop/src/features/composer/BranchPicker.tsx`（仅增强 Worktree 开启时的「基于 `<branch>`」语义提示；严禁改动 `options.ts` 与 `ModelEffortPicker.tsx`）
  - `apps/desktop/src/features/settings/GeneralSection.tsx` 与 `apps/desktop/src/features/settings/SettingsView.test.tsx`
  - `apps/desktop/src/app/Titlebar.tsx`、`apps/desktop/src/app/Titlebar.test.tsx`、`apps/desktop/src/app/AppShell.tsx`（仅挂载托盘菜单前端事件监听，不要改动侧栏与 SettingsNav / ImportSessionsDialog 结构）

### 并行隔离红线（WP-55、WP-56 正在并行开发）
- 严禁修改 `crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-core/src/{provider.rs, registry.rs, session.rs}`、`apps/desktop/src-tauri/src/state.rs`、`apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, provider-meta.ts, settings.css}`、`apps/desktop/src/features/composer/{options.ts, ModelEffortPicker.tsx}`、`apps/desktop/src/features/import-sessions/**`、`apps/desktop/src/stores/providers.ts` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 修复「添加工作区」弹出菜单与全局下拉项规范（图 1）
- 在 `apps/desktop/src/components/ui/overlays.tsx` 中，为 `DropdownMenu.Item` 与 `ContextMenu.Item` 封装默认 `className={clsx("ui-menu-item", className)}`（`clsx` 已引入，兼容调用方传入的额外 className 不重复错乱），从根源杜绝遗漏 `.ui-menu-item` 导致的无样式、光标变文本选择、可拖拽选字与无悬浮高亮问题。
- 检查并微调 `apps/desktop/src/styles/ui.css` 中的 `.ui-menu` 与 `.ui-menu-item`：
  - `.ui-menu` 增加 `min-width: 172px; padding: 6px; user-select: none;`；
  - `.ui-menu-item` 项高舒展（`min-height: 30px; padding: 6px 10px; gap: 8px; font-size: 13px; cursor: pointer; user-select: none; white-space: nowrap;`），确保「本地目录」「SSH 远程目录」之间有清晰间距、鼠标指针为手型/指针而非文本 I 型光标、文字不可被选中、悬浮高亮清晰。
- 核对 `apps/desktop/src/features/sidebar/Sidebar.tsx` 中「添加工作区」下拉项，图标与文字布局整齐，同时在浅色与深色主题下核验。

### 3.2 新建任务页 Worktree 开启时的基线分支提示
- 在 `BranchPicker.tsx` / `NewTaskView.tsx` 中，当 Worktree 开关处于开启状态时，分支触发按钮的视觉展示清晰体现基线语义（例如 `基于 main`），浮层顶部副标题简要说明「将为新任务创建独立 Worktree 副本，不影响原目录当前分支」，关闭 Worktree 时恢复为当前分支名展示（如 `main`）。

### 3.3 Windows 系统托盘与关闭按钮行为设置
- **协议与持久化**：
  - `crates/braid-protocol/src/ipc.rs` 的 `Settings` 追加：
    ```rust
    #[serde(default = "default_close_to_tray")]
    pub close_to_tray: bool,
    ```
    其中 `default_close_to_tray() -> bool { true }`。
  - `crates/braid-store/src/settings.rs` 默认设置 `close_to_tray: true`，并确保读取存量无此字段的 JSON 时回退为 `true`。
  - 新增 IPC 命令 `app_exit`（前端 `api.appExit()`）：显式退出整个应用，跳过「关闭窗口最小化到托盘」拦截，走既有 `RunEvent::ExitRequested` 3 秒优雅关闭逻辑（释放子进程池与事件总线）。
- **Tauri 系统托盘（`apps/desktop/src-tauri/src/tray.rs` + `main.rs`）**：
  - 使用 Tauri 2 内置 `TrayIconBuilder` 与 `MenuBuilder` 在 `setup` 阶段初始化系统托盘图标（图标优先复用 `app.default_window_icon()`，悬停 tooltip 为 `"Braid"`）。
  - 左键单击（`MouseButton::Left` + `MouseButtonState::Up`）或双击：恢复主窗口（若隐藏则 `show()`，若最小化则 `unminimize()`，随后 `set_focus()`）。
  - 右键托盘菜单：
    - `显示主窗口`（恢复并聚焦主窗口）
    - `新建聊天`（恢复并聚焦主窗口，并向前端发射事件如 `braid://tray-action` payload `"newTask"`，前端切到 `newTask` 视图）
    - `检查更新…`（恢复并聚焦主窗口，发射 `"checkUpdates"`，前端触发 `useUpdaterStore.getState().checkForUpdates({ openDialog: true })`）
    - 分隔线
    - `退出 Braid`（标记显式退出并调用 `app_handle.exit(0)`，触发优雅停机）
- **主窗口关闭事件拦截（`WindowEvent::CloseRequested`）**：
  - 在 `main.rs` 注册 `on_window_event` 监听 `WindowEvent::CloseRequested`：
    - 若当前并非显式退出，且从 `AppState` 读取到最新 `close_to_tray == true`（用 `AtomicBool` 缓存并在 `settings_set` 更新时同步，避免在窗口事件线程阻塞 async runtime！）：调用 `api.prevent_close()` + `window.hide()`，应用转入后台托盘运行，活跃 Agent 会话不中断。
    - 若 `close_to_tray == false`（或正在显式退出）：放行关闭，走既有 `RunEvent::ExitRequested` 优雅退出。
  - 特别注意：`settings_set` 命令（`apps/desktop/src-tauri/src/commands/settings.rs` 可按需做 1 行同步，或让 `main.rs` 维护 `Arc<AtomicBool>` 经 `app.manage(TraySettings)` 供 `settings_set` 同步更新，避免修改 `state.rs`！）：这样用户切换「关闭窗口行为」后无需重启即刻生效。
- **前端设置与标题栏退出**：
  - `GeneralSection.tsx` 新增「关闭主窗口时」设置项（使用与「默认审批策略」一致的 `Select` 或双项单选卡，选项为「最小化到系统托盘（默认）」与「退出应用」），读写 `settings.closeToTray`，立即持久化。
  - `Titlebar.tsx`：
    - 窗口右上角关闭按钮 `×` 继续调用 `getCurrentWindow().close()`（触发 `CloseRequested`，受 `closeToTray` 控制）；
    - 菜单栏「文件 → 退出」改为调用 `api.appExit()`，确保用户明确点「退出」时真正退出而非最小化到托盘；Mock / 浏览器模式保持温和提示。
  - `AppShell.tsx` 挂载极简 `useEffect` 监听 `braid://tray-action`（仅在 `isTauri()` 时监听并在卸载时清理），响应 `"newTask"` 与 `"checkUpdates"`。

## 4. 验收标准
1. 「添加工作区」弹出菜单两项间距舒展、无文本选择光标、无法选中菜单文字、悬浮有明显背景高亮，且 `DropdownMenu.Item` / `ContextMenu.Item` 默认带 `ui-menu-item` 样式。
2. 新建任务页开启 Worktree 开关时，分支选择器明确体现基线语义（如「基于 main」），关闭时恢复为原分支名。
3. `Settings.closeToTray` 默认为 `true`，旧版 SQLite 设置反序列化自动兼容为 `true`；设置页「通用」可切换「最小化到系统托盘 / 退出应用」并持久化。
4. Rust 层系统托盘初始化、右键菜单构建、`CloseRequested` 根据 `close_to_tray` 切换拦截/放行、以及 `app_exit` 绕过拦截的逻辑有清晰单元测试覆盖；`Titlebar` 单元测试覆盖「文件 → 退出」调用 `api.appExit()` 且 `×` 按钮调用窗口 `close()`。
5. `pnpm check` 全绿，保存至少 3 张界面验收截图到 `docs/handoff/assets/wp54-*.png`（包含修复后的「添加工作区」弹出菜单浅/深色、Worktree 基线分支提示、通用设置「关闭主窗口时」选项）。
6. 写交接文档 `docs/handoff/WP-54.md`，明确列出对 `Cargo.toml` 启用的 `tauri` feature 及测试证据。
