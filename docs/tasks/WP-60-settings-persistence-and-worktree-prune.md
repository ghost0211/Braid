# WP-60：缺失设置项补齐、视图与布局记忆及孤立 Worktree 清理

| 字段 | 值 |
|---|---|
| 编号 | WP-60 |
| 波次 | W6-D（与 WP-59 双路并行） |
| 依赖 | WP-54、WP-58（均已合并至 main） |
| 目标分支 | `wp/60-settings-persistence-and-worktree-prune` |
| 协议变更 | 契约 v1.8 兼容追加（`Settings` 末尾新增 5 个带缺省值字段、`BoardViewMode`、`DiffViewMode`、`WorktreePruneResult` 与 IPC 命令 `worktree_prune`） |

## 1. 背景与目标
实机使用中发现看板切换成紧凑表格后关闭重开又退回列视图；顺带全面审计全应用设置与临时状态后，将 6 项高频缺失配置与未持久化体验一次性补齐：
1. **看板默认视图设置 + 切换即记忆**：在「设置 → 外观」支持选择看板默认视图（列视图 / 紧凑表格），同时在看板内切换视图时自动记住。
2. **Diff 默认展示模式 + 切换即记忆**：在「设置 → 外观」支持选择 Diff 默认展示模式（统一 / 并排），右侧 Changes 面板与全屏审阅页同步读取并在切换时自动记住。
3. **Worktree 默认行为配置**：在「设置 → 通用」支持配置「新建 Git 任务默认启用 Worktree」（默认关）与「Worktree 默认合并策略」（默认保留历史 `noFf`，可选压缩合并 `squash`），分别作用到新建任务页和 Worktree 合并弹窗。
4. **应用自动更新控制与检查入口**：在「设置 → 高级」展示当前版本号、提供「启动时自动检查更新」开关（默认开）与一键「检查更新」按钮；关闭自动检查后启动不再静默联网检查。
5. **界面面板布局静默本地记忆**：将桌面侧栏折叠态、侧栏宽度、右面板宽度以及侧栏折叠的项目组静默持久化到 `localStorage`，重启应用后自动恢复上次布局。
6. **接入真实 `worktree_prune` 清理孤立 Worktree**：替换「设置 → 高级」中遗留的 M2 占位提示，接入真实 Rust 后端 `worktree_prune` 命令，安全清理 Braid 托管目录下的孤立 worktree 目录并执行 `git worktree prune`。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 协议层（契约 v1.8 兼容追加）：
  - `crates/braid-protocol/src/ipc.rs`（新增 `BoardViewMode`、`DiffViewMode`、`WorktreePruneResult`；给 `MergeStrategy` 派生 `Default` 且 `#[default] NoFf`；在 `Settings` 末尾追加 5 个均带 `#[serde(default)]` 的兼容字段）
  - `crates/braid-protocol/src/lib.rs`（导出新类型）
  - `crates/braid-protocol/src/bin/export-types.rs`（导出新 TS 类型）
  - `packages/protocol-ts/src/generated/**`（通过 `pnpm gen:types` 自动生成）
  - `docs/contracts/CHANGELOG.md`（追加 v1.8 兼容变更说明）
- 存储与核心后端：
  - `crates/braid-store/src/settings.rs`（补齐 5 个新增字段默认值，以及旧库/旧 JSON 缺省反序列化与持久化往返单测）
  - `crates/braid-core/src/lifecycle.rs`（仅补齐测试辅助函数 `sample_settings` 的新增字段）
  - `crates/braid-core/src/worktree.rs`（实现 `WorktreeService::prune_orphans(&self) -> Result<WorktreePruneResult>` 及离线集成单测）
  - `crates/braid-core/src/core.rs`（暴露 `BraidCore::worktree_prune(&self) -> Result<WorktreePruneResult>`）
- Tauri 桥接：
  - `apps/desktop/src-tauri/src/commands/worktree.rs`（新增 `worktree_prune` 命令）
  - `apps/desktop/src-tauri/src/main.rs`（注册 `commands::worktree::worktree_prune`）
- 前端 IPC 与 Store：
  - `apps/desktop/src/lib/ipc/types.ts`、`tauri.ts`、`mock.ts`、`mock/seed.ts`（接入 `worktreePrune()` 与 `Settings` 5 个新字段默认值）
  - `apps/desktop/src/stores/settings.ts`（补齐 `defaultSettings` 新字段与 mock 模式持久化支持）
  - `apps/desktop/src/stores/layout-prefs.ts`（新建：安全的 `localStorage` 布局偏好读写与钳位工具）
  - `apps/desktop/src/stores/ui.ts`（接入 `sidebarCollapsed` 与 `collapsedGroups` 的 `localStorage` 初始化与同步持久化）
- 前端视图与设置页：
  - `apps/desktop/src/app/AppShell.tsx`（接入 `sidebarWidth` 与 `panelWidth` 的 `localStorage` 初始化与拖拽持久化）
  - `apps/desktop/src/features/board/BoardView.tsx`（读取并同步持久化 `settings.defaultBoardView`）
  - `apps/desktop/src/features/changes/ChangesPanel.tsx` 与 `ReviewView.tsx`（读取并同步持久化 `settings.defaultDiffMode`）
  - `apps/desktop/src/features/changes/WorktreeBar.tsx`（合并弹窗默认策略读取 `settings.defaultMergeStrategy`）
  - `apps/desktop/src/features/composer/NewTaskView.tsx`（选定 Git 项目工作区时按 `settings.defaultUseWorktree` 初始化 Worktree 开关）
  - `apps/desktop/src/features/updater/UpdaterHost.tsx` 与 `store.ts`（尊重 `settings.autoCheckUpdates` 控制启动自动检查）
  - `apps/desktop/src/features/settings/{GeneralSection.tsx, AppearanceSection.tsx, AdvancedSection.tsx, SettingsNav.tsx, SettingsView.test.tsx}`（补充上述全部设置控件、接入真实 `worktreePrune()` 与补全设置搜索关键词）
  - 相关测试文件更新/补充：`BoardView.test.tsx`、`panels.test.tsx`、`review.test.tsx`、`WorktreeBar.test.tsx`、`updater.test.tsx`、`composer.test.tsx`、`layout-prefs.test.ts`（新建）。

### 并行隔离红线（WP-59 同步并行开发中）
- 严禁修改 `Cargo.toml`、`apps/desktop/src/features/conversation/**`、`apps/desktop/src/features/sidebar/**`、`apps/desktop/src/features/composer/composer.css`、`apps/desktop/src/styles/{tokens.css, shell.css, ui.css}`、`apps/desktop/src/components/ui/**` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 契约兼容追加（v1.8）
在 `crates/braid-protocol/src/ipc.rs` 中：
- 新增枚举（均 `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]`、`Default`、`Copy`、`Eq`、`TS`）：
  - `BoardViewMode { #[default] Columns, Table }`
  - `DiffViewMode { #[default] Unified, Split }`
- 给既有 `MergeStrategy` 派生 `Copy, Eq, Default` 并标记 `#[default] NoFf`（保持序列化值 `"noFf" | "squash"` 完全不变）。
- 新增结构体 `WorktreePruneResult`：
  ```rust
  #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
  #[serde(rename_all = "camelCase")]
  pub struct WorktreePruneResult {
      pub removed_worktrees: u32,
      pub pruned_repos: u32,
      pub errors: Vec<String>,
  }
  ```
- 在 `Settings` **末尾**依次追加 5 个字段（严禁重排或改动任何既有字段）：
  - `#[serde(default)] pub default_board_view: BoardViewMode`（默认 `Columns`）
  - `#[serde(default)] pub default_diff_mode: DiffViewMode`（默认 `Unified`）
  - `#[serde(default)] pub default_use_worktree: bool`（默认 `false`）
  - `#[serde(default)] pub default_merge_strategy: MergeStrategy`（默认 `MergeStrategy::NoFf`）
  - `#[serde(default = "default_auto_check_updates")] pub auto_check_updates: bool`（默认 `true`）
- 新增 IPC 命令 `worktree_prune() -> WorktreePruneResult`（TS 方法名 `worktreePrune()`）。
- 运行 `pnpm gen:types` 同步生成 TypeScript 类型，更新 `docs/contracts/CHANGELOG.md`。

### 3.2 看板默认视图与切换即记忆（`AppearanceSection.tsx` + `BoardView.tsx`）
- **设置页（「外观」）**：在「会话信息密度」下方新增「看板默认视图」分段单选卡：
  - `列视图（默认）`（`columns`）：按运行中、待审批、待查看、空闲、失败分列展示。
  - `紧凑表格`（`table`）：按行紧凑列表展示所有任务，适合大批量任务并行监控。
- **看板页（`BoardView.tsx`）**：
  - 将原先写死的 `useState<"columns" | "table">("columns")` 改为直接绑定 `useSettingsStore((s) => s.settings.defaultBoardView)`（或本地乐观值并在 `settings.defaultBoardView` 变化时同步）；
  - 点击「列视图 / 紧凑表格」按钮时同步调用 `useSettingsStore.getState().save({ defaultBoardView: next })`，切换其他页面后再打开看板或重启应用均保持用户上次视图。

### 3.3 Diff 默认展示模式与切换即记忆（`AppearanceSection.tsx` + `ChangesPanel.tsx` + `ReviewView.tsx`）
- **设置页（「外观」）**：新增「Diff 默认展示模式」分段单选卡：
  - `统一视图（默认）`（`unified`）：单栏内联增删行，适合窄侧栏快速浏览。
  - `并排视图`（`split`）：左右分栏对照新旧内容，适合大段代码审阅。
- **Changes 面板与全屏审阅页**：
  - `ChangesPanel.tsx` 与 `ReviewView.tsx` 均从 `useSettingsStore((s) => s.settings.defaultDiffMode)` 读取初始模式并响应设置变化；
  - 用户在任意一处切换「统一 / 并排」时同步调用 `useSettingsStore.getState().save({ defaultDiffMode: next })`，关闭重开或重启后自动延续。

### 3.4 Worktree 默认值（`GeneralSection.tsx` + `NewTaskView.tsx` + `WorktreeBar.tsx`）
- **设置页（「通用」）**：新增两项配置：
  - 「新建 Git 任务默认启用 Worktree」（`Switch`，默认关闭）：开启后，在新建聊天页选择 Git 项目工作区时默认打开隔离 Worktree 开关。
  - 「Worktree 默认合并策略」（`Select` 或分段单选，默认 `保留分支历史（--no-ff）`，可选 `压缩为单个提交（--squash）`）：控制合并弹窗打开时的默认策略。
- **新建任务页（`NewTaskView.tsx`）**：
  - 当选中的工作区为 Git 仓库（`workspace?.isGit`）且用户尚未在该工作区手动改过开关时，按 `settings.defaultUseWorktree` 自动初始化开关状态；切回无项目自由会话或非 Git 目录时强制保持 `false`；用户手动拨动开关后本轮尊重手动选择。
- **Worktree 合并弹窗（`WorktreeBar.tsx`）**：
  - 每次打开合并确认弹窗时将 `strategy` 初始化为 `settings.defaultMergeStrategy`（弹窗内仍可临时切换本次合并策略）。

### 3.5 自动更新设置与版本检查（`AdvancedSection.tsx` + `UpdaterHost.tsx` + `store.ts`）
- **设置页（「高级」）**：顶部新增「应用更新」设置组：
  - 「启动时自动检查更新」（`Switch`，默认开启），副标题展示当前版本号（如 `当前版本：v0.1.0-alpha.3`，调用 `useUpdaterStore` 读取真实版本）；
  - 右侧或同行附带「检查更新」按钮（点击触发 `useUpdaterStore.getState().checkForUpdates({ openDialog: true })`，检查中显示加载状态）。
- **启动自动检查联动（`UpdaterHost.tsx` / `store.ts`）**：
  - 在 `UpdaterHost` 触发启动自动检查前（或在延迟到期执行 `checkForUpdates({ openDialog: false })` 前），检查 `useSettingsStore.getState().settings.autoCheckUpdates`：若为 `false` 则跳过本次静默启动检查；若为 `true` 则保持既有 5 秒延迟静默检查逻辑。
  - 手动点击「帮助 → 检查更新」、命令面板「检查更新」、托盘「检查更新」或设置页「检查更新」按钮不受该开关限制，始终可用。

### 3.6 界面布局静默本地记忆（`layout-prefs.ts` + `stores/ui.ts` + `AppShell.tsx`）
- 新建 `apps/desktop/src/stores/layout-prefs.ts`，统一以单一 JSON key（如 `braid-layout-prefs-v1`）读写 `localStorage`（带 `try/catch` 容错与类型/范围校验）：
  - `sidebarCollapsed: boolean`（默认 `false`）
  - `sidebarWidth: number`（默认 `236`，钳位 `190..360`）
  - `panelWidth: number`（默认 `380`，钳位 `320..900`）
  - `collapsedGroups: string[]`（默认 `[]`，过滤非字符串项）
- 在 `stores/ui.ts` 中：初始化 `sidebarCollapsed` 与 `collapsedGroups` 时读取 `loadLayoutPrefs()`，在 `toggleSidebar`（非 narrow 模式）与 `toggleGroup` 后同步写回；提供测试辅助重置能力（若测试清理 `localStorage` 后能恢复默认）。
- 在 `AppShell.tsx` 中：初始化 `sidebarWidth` 与 `panelWidth` 时读取 `loadLayoutPrefs()`，在拖拽 `onResize` 更新宽度时同步写回（可轻度防抖或直接写入安全区间值）。

### 3.7 真实 `worktree_prune` 清理孤立 Worktree（`braid-core` + `src-tauri` + `AdvancedSection.tsx`）
- **后端实现（`crates/braid-core/src/worktree.rs` -> `BraidCore::worktree_prune`）**：
  1. 从 SQLite 读取全部任务（`store.tasks().list(None)`，**含已归档任务**），收集所有非空 `task.worktree.path` 并规范化路径作为**受保护集合**（`protected_paths`）。
  2. 获取托管根目录 `let root = self.worktree_root();`（Windows 为 `%LOCALAPPDATA%\Braid\worktrees`，测试与高级用户可通过 `BRAID_WORKTREE_DIR` / `worktree_root_override` 覆盖）。规范化 `root`。
  3. 遍历所有已注册的**本地 Git 工作区**（`workspace.ssh_host_id.is_none() && workspace.is_git` 且目录存在）：
     - 调用 `git.worktree_list(&ws_path)`：对于列表中非主工作树且规范化路径**严格位于 `root` 之下**、并且**不在 `protected_paths` 中**的 worktree，调用 `git.worktree_remove(&ws_path, &entry_path, true)`，成功则 `removed_worktrees += 1`，失败记录错误到 `errors` 并继续；
     - 调用 `git.worktree_prune(&ws_path)` 清理过期 Git worktree 管理元数据，成功则 `pruned_repos += 1`，失败记录到 `errors` 并继续。
  4. 若 `root` 目录存在，再扫描 `root` 下的二级子目录（`<root>/<repo_slug>/<task_dir>`）：对其中未在 `protected_paths` 中且仍遗留在硬盘上的目录（例如对应工作区之前已从 Braid 移除），执行 `tokio::fs::remove_dir_all` 并 `removed_worktrees += 1`；若 `<repo_slug>` 变空则一并 `remove_dir`。
  5. **安全红线**：严禁删除任何不在 `root` 目录下的路径（绝不误删用户手工创建的外部 worktree）；严禁删除任何仍被 SQLite 中任一任务引用的 worktree 目录。
- **Tauri 与前端接入**：
  - `apps/desktop/src-tauri/src/commands/worktree.rs` 新增 `worktree_prune` 命令并在 `main.rs` 注册；
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` 补齐 `worktreePrune(): Promise<WorktreePruneResult>`（mock 模式模拟清理 1 个孤立 worktree / 2 个仓库以便前端自测与截图）；
  - `AdvancedSection.tsx` 移除过时的「（M2）」字样和占位 toast，改为带禁用防重入加载态的真实调用，执行后按返回结果弹出清晰 toast：
    - 有清理：`已清理 ${removedWorktrees} 个孤立 worktree，整理 ${prunedRepos} 个仓库`（若有 `errors` 追加部分跳过提示）；
    - 无孤立：`未发现孤立 worktree，已整理 ${prunedRepos} 个仓库`。
- **设置搜索索引同步（`SettingsNav.tsx`）**：
  - 在 `general` 补录「关闭主窗口时 / 托盘」「新建 Git 任务默认启用 Worktree」「Worktree 默认合并策略」；
  - 在 `appearance` 补录「看板默认视图」「Diff 默认展示模式」；
  - 在 `advanced` 补录「应用更新 / 启动自动检查更新 / 检查更新 / 版本号」。

## 4. 验收标准
1. 契约与持久化单测（`crates/braid-store/src/settings.rs`）：覆盖旧库与旧 JSON 缺失全部 5 个新字段时的默认反序列化值（`Columns` / `Unified` / `false` / `NoFf` / `true`）及全部新字段读写往返。
2. 后端 `worktree_prune` 离线集成单测（`crates/braid-core/src/worktree.rs`）：在临时 Git 仓库与隔离 `worktree_root` 中验证：
   - 活跃任务与已归档任务引用的 worktree 绝不被删；
   - 已删除任务遗留于 `worktree_root` 下的孤立 worktree 被正确清理并计入 `removed_worktrees`；
   - 位于 `worktree_root` 之外的用户手工 worktree 绝不被删；
   - 已被手工删除目录的失效 Git 元数据被 `git worktree prune` 清理并计入 `pruned_repos`。
3. 前端单测覆盖：
   - `BoardView.test.tsx`：验证按 `settings.defaultBoardView` 渲染，切换列视图/紧凑表格时写回设置，卸载重挂载后仍保持上次视图；
   - `panels.test.tsx` / `review.test.tsx`：验证 `ChangesPanel` 与 `ReviewView` 读取并写回 `settings.defaultDiffMode`；
   - `composer.test.tsx` / `WorktreeBar.test.tsx`：验证 `defaultUseWorktree` 初始化新建 Git 任务开关、`defaultMergeStrategy` 初始化合并弹窗默认策略；
   - `updater.test.tsx`：验证 `autoCheckUpdates: false` 时 `UpdaterHost` 跳过启动自动检查，手动检查仍正常；
   - `layout-prefs.test.ts`：验证侧栏折叠态、宽度钳位、右面板宽度与折叠分组在 `localStorage` 的读写与异常降级；
   - `SettingsView.test.tsx`：验证全部新增设置控件、真实 `worktreePrune` 调用反馈 toast 与 `SettingsNav` 新增关键词搜索命中。
4. `pnpm check` 全绿，保存至少 3 张界面验收截图到 `docs/handoff/assets/wp60-*.png`（外观页新增看板与 Diff 默认模式、通用页 Worktree 默认值、高级页应用更新与真实清理孤立 Worktree）。
5. 写交接文档 `docs/handoff/WP-60.md`，列出完整验收证据与遗留问题。
