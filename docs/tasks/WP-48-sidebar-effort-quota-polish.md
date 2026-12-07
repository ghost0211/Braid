# WP-48 思考档位瘦身、侧栏项目管理菜单、额度点开自动刷新与 Worktree 提示

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-C（待 WP-46 合并后与 WP-49 并行启动） |
| 类型 | 全栈（Workspace 元信息持久化 + React UI 精修） |
| 依赖 | WP-46 已合并 |
| 预估 | 0.6 会话·天 |
| 分支 | `wp/48-sidebar-effort-quota-polish` |

## 背景与目标
根据 `v0.1.0-alpha.2` 实机自举体验反馈，集中完成四项高频细节优化：
1. **思考档位弹层瘦身**：当前弹层偏宽偏厚（296px 宽、19px 档位字号、30px 高滑条、26px 圆球），调整为紧凑克制的比例（弹层约 228–240px、档位标题 14–15px、模型名 12px、滑条轨道 18–20px、圆球 14–16px）。
2. **侧栏项目行右键菜单与 `...` 更多按钮**：补齐项目管理闭环——新建任务、置顶/取消置顶、编辑（重命名与默认 Provider）、在资源管理器/外部编辑器/终端中打开（兼容远程 SSH 工作区隐藏不适用本地打开项并改为复制远端路径）、归档/取消归档（归档项目默认折叠隐藏，开启筛选「显示归档」可见）以及移除项目（二次确认明确不删除硬盘代码）。
3. **左下角额度改为「点击展开浮层即自动刷新」**：点击左下角额度图标打开浮层时立刻自动触发一次 `refreshAll()`（加 3–5 秒短防抖避免连点重复发请求，依然**不做后台定时轮询**）；浮层内保留手动「刷新」按钮供展开期间再次刷新。
4. **Worktree 开关悬停 Tooltip**：为 `NewTaskView` 中的 `Worktree` 开关补充清晰的一句话悬停提示，说明其用于隔离并行修改目录，避免不熟悉 Git Worktree 的用户困惑。

## 负责范围
- 协议与持久化（兼容追加 `Workspace` 元信息更新）：
  - `crates/braid-protocol/src/{entities.rs, ipc.rs}`（`Workspace` 兼容追加 `#[serde(default)] pub pinned: bool`、`#[serde(default)] pub archived: bool`；新增 `WorkspacePatch { name?, default_provider?, pinned?, archived? }`；严禁改动 `ExternalSession*`）
  - `crates/braid-store`（新增轻量迁移给 `workspaces` 表补 `pinned INTEGER NOT NULL DEFAULT 0` 与 `archived INTEGER NOT NULL DEFAULT 0`，并实现 `workspaces().update(id, patch)`）
  - `crates/braid-core/src/{workspace.rs, core.rs}`（实现 `workspace_update(workspace_id, patch) -> Workspace`）
  - `apps/desktop/src-tauri/src/commands/{workspace.rs, mod.rs}`（注册 `workspace_update`）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` & `apps/desktop/src/stores/workspaces.ts`（同步 `workspaceUpdate`）
- 前端 UI 精修：
  - `apps/desktop/src/features/composer/{composer.css, ModelEffortPicker.tsx, NewTaskView.tsx}`（思考档位瘦身 + Worktree 开关 Tooltip）
  - `apps/desktop/src/features/usage/{ProviderUsageIndicator.tsx, usage.test.tsx}`（点开即自动刷新 + 短防抖）
  - `apps/desktop/src/features/sidebar/{Sidebar.tsx, WorkspaceRowMenu.tsx（新增）, task-groups.ts, ...}` 与 `apps/desktop/src/styles/shell.css`（项目行右键 `ContextMenu` + 悬浮 `...` 菜单、编辑项目弹窗、移除二次确认弹窗、置顶项目排序与归档项目筛选）
- `docs/handoff/WP-48.md` 与界面验收截图 `docs/handoff/assets/wp48-*.png`

### 严禁修改（与 WP-49 并行隔离边界）
- 严禁修改 `crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-core/src/{provider.rs, registry.rs, session.rs}`、`apps/desktop/src/features/import-sessions/**`、`apps/desktop/src/app/Titlebar.tsx`、`docs/STATUS.md`。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 交付物与设计细则

### 1. 思考档位选择弹层瘦身（`composer.css` + `ModelEffortPicker.tsx`）
- `.composer-model-popover`（滑条态）：宽度收敛至 `228px–240px`（模型列表态可保持合理宽度或同宽不截断常见模型名），内边距缩至 `10px 12px`。
- `.effort-slider-panel`：垂直间距收敛至 `10px–12px`。
- `.effort-slider-title`：字号从 `19px` 调小为 `14px–15px`（加粗保持清晰辨识）。
- `.effort-slider-model-btn` / `.effort-slider-model-static`：字号调为 `12px`。
- `.effort-slider-track`：高度从 `30px` 压细到 `18px–20px`；`.effort-slider-thumb` 从 `26px` 调为 `14px–16px`；刻度圆点调整为 `3px–3.5px`，确保点击与拖拽命中区域仍足够舒适（`.effort-slider-stop` 保持足够点击高度）。
- 核对浅色与深色主题下的视觉平衡。

### 2. 侧栏项目右键菜单与 `...` 更多按钮（`Sidebar.tsx` + `WorkspaceRowMenu.tsx` + 后端 `workspace_update`）
- **后端 `workspace_update`**：
  - 数据库迁移编号为 `0005`（WP-46 已合入 `0004_ssh_workspaces.sql`，请新增 `crates/braid-store/migrations/0005_workspace_pinned_archived.sql` 并将 `user_version` 升至 `5`），兼容存量 `braid.db`（`ALTER TABLE workspaces ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`、`archived INTEGER NOT NULL DEFAULT 0`，同步更新 `braid-store/src/tests.rs` 中的 schema 版本断言与幂等迁移测试）。
  - `WorkspacePatch` 支持修改 `name`（去除首尾空白、非空校验）、`default_provider`（`Option<Option<ProviderId>>` 或清空支持）、`pinned`、`archived`。
  - `workspace_list` 按 `pinned DESC, created_at DESC`（或前端 `groupTasks` 按置顶优先）排序。
- **侧栏交互**：
  - 项目行（`.sidebar-project-row`）同时支持**鼠标右键弹出 `ContextMenu`** 和 **悬浮显示 `...` 按钮（位于 `+` 左侧或右侧）弹出 `DropdownMenu`**，两者共享同一套菜单项：
    1. 新建任务（`newTask(ws.id)`）
    2. 置顶项目 / 取消置顶（置顶项目在「项目」分组内排在最前面并带轻巧图钉标记）
    3. 编辑项目…（轻量弹窗：可修改显示名称与默认 Provider）
    4. 本地打开组（仅本地工作区显示）：
       - 在资源管理器中打开（`api.workspaceOpenExternal(ws.id, "explorer")`）
       - 在外部编辑器中打开（`api.workspaceOpenExternal(ws.id, "editor")`）
       - 在终端中打开（`api.workspaceOpenExternal(ws.id, "terminal")`）
       （若是 WP-46 的 SSH 远程工作区，则改为「复制远端路径」）
    5. 归档项目 / 取消归档（归档后默认隐藏该项目及其普通任务；开启侧栏筛选「显示归档」时以弱化样式露出并可取消归档）
    6. 分隔线 + 移除项目（危险红字，弹出二次确认对话框，明确提示「仅从 Braid 侧栏移除项目记录，不会删除硬盘上的代码文件；该项目下若仍有运行中任务请先停止」）
  - 兼容已有侧栏测试与 WP-46 远程工作区徽标。

### 3. 左下角额度点击展开即自动刷新（`ProviderUsageIndicator.tsx`）
- 在 `AccountQuotaRing` 的 `Popover.Root` `onOpenChange(nextOpen)` 中：
  - 当 `nextOpen === true` 且存在可查询的已启用 Provider，且当前非 `refreshing` 状态且距离上次刷新超过短防抖窗口（如 `3000ms`）时，自动调用 `void refreshAll()`；
  - 依然严禁任何 `setInterval` 后台轮询或启动自动查询；
  - 保留浮层右上角「刷新」按钮，刷新中图标旋转且按钮禁用。
- 同步更新 `apps/desktop/src/features/usage/usage.test.tsx` 验证点击图标打开即自动触发查询、短防抖内重复开关不轰炸请求、关闭态绝不后台轮询。

### 4. Worktree 开关悬停说明（`NewTaskView.tsx`）
- 给 `NewTaskView` 中的 `.prompt-worktree` 包裹现有 `<Tooltip>`：
  `开启后将在独立 Git Worktree 副本与临时分支中运行，不污染主项目目录，适合多任务并行修改同一仓库。`

## 验收标准
- [ ] 思考档位弹层与滑条已瘦身，在浅色与深色主题下精致协调且点击/拖拽切换档位正常。
- [ ] 侧栏项目行支持右键菜单与 `...` 菜单，置顶、编辑重命名、打开资源管理器/编辑器/终端、归档/取消归档与移除项目全部闭环并持久化到 SQLite（含旧数据库升级兼容测试）。
- [ ] 点击左下角额度图标展开浮层时自动发起一次刷新（带短防抖），无后台定时轮询。
- [ ] `NewTaskView` 的 Worktree 开关带有清晰的悬停说明 Tooltip。
- [ ] 保存至少 3 张界面验收截图到 `docs/handoff/assets/wp48-*.png`（瘦身后的思考档位滑条、项目右键/`...` 菜单与编辑弹窗、Worktree Tooltip）。
- [ ] `pnpm check` 全绿，未触碰 WP-49 独占文件与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-48.md`。
