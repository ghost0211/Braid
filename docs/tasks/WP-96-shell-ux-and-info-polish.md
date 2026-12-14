# WP-96：壳层命名入口去重、问卷收件箱连通与信息表达统一

- **分支**：`wp/96-shell-ux-and-info-polish`
- **工作区**：`d:\proj\Braid-wp96`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯前端壳层与交互收口）
- **并行隔离**：与 `WP-95`（Rust/`changes`/`artifacts`/`usage`/`settings`）和 `WP-97`（`styles/**`、`components/ui/**`、`compare/**`、`schedules/**`、`terminal/**`、`docs/02-03`）在全部业务代码文件 100% 零交集；任何新增的壳层样式写入 `apps/desktop/src/app/app-shell-polish.css`（严禁修改 `apps/desktop/src/styles/**`）；双语文件仅改/追加本包专属分区。

---

## 1. 背景与目标

针对审阅报告中成本最低、体感收益最直观的缺陷与交互噪音，统一壳层导航、收件箱链路、术语与信息表达：

1. **修复 B1（审批收件箱漏掉交互式问卷）与收件箱入口/锚点收敛**：
   - 现状：`ApprovalBadge.tsx` 全仓未渲染，导致 `useQuestionsStore.getState().connect()` 从未在应用运行期调用，收件箱始终看不到待回答的阻塞型问卷，且所有角标只统计审批数。同时收件箱存在 4 个入口（rail、侧栏铃铛、标题栏胶囊、命令面板），且 Popover 只锚定在左侧 rail，从右上角标题栏胶囊点开时会弹在窗口最左侧。
   - 目标：在 `AppShell.tsx` 生命周期内正确挂载 `useQuestionsStore.getState().connect()`；全部待办角标统一计入 `pendingApprovals + pendingBlockingQuestions`；移除侧栏头部冗余铃铛入口；标题栏右上角待办胶囊自带独立锚点（点击就近在右上角展开 `ApprovalInbox`），左侧 rail 按钮保持在左侧展开，消除跨屏弹出错位。
2. **命名与入口统一（含术语对齐与菜单去重）**：
   - 主侧栏中实际打开「创建定时任务」弹窗的按钮目前叫「新建任务」，与 `Ctrl+N` 撞名且视觉权重与「新聊天」持平：改为从主侧栏主操作区移除（左侧 rail 已有独立定时任务页），或在定时入口明确区分文案与权重（优先移除冗余同级大按钮，保持侧栏顶部清爽单一主按钮）。
   - 统一中文术语：同一动作统一为「新建聊天 / 新聊天」与「项目」（消除同屏「项目 / 工作区」混用）；右面板 tab（`RightPanelTabs.tsx`）接入 i18n（中文显示「变更 / 产物 / 计划 / 文件 / 终端 / 信息」，英文保持 `Changes / Artifacts / Plan / Files / Terminal / Info`）。
   - `Titlebar.tsx` 菜单去重：移除「文件」菜单中重复的「检查更新」（仅保留「帮助」菜单一处）；区分或去重「全局搜索」与「命令面板」重复条目；收拢多余的主题切换入口。
3. **信息表达优化**：
   - 消除重复的休眠提示：目前会话尾部（`ConversationView.tsx`）和输入框上方（`Composer.tsx`）重复展示同一句空闲回收提示，仅保留一处最自然的位置（如输入框上方状态条或会话尾部，去除重复）。
   - 对比任务（Compare）在侧栏列表里展示两条完全相同的截断标题无法分辨 Agent：在 `TaskRow.tsx` 为对比任务或不同 Agent 任务增加清晰的 Agent 色点/简称标识。
   - `NewTaskView.tsx` 空状态增强：在「要做点什么？」下方增加最近项目快捷选择与常用起步提示（轻量纯前端，不新增后端接口）。
   - `BranchPicker.tsx` 无障碍补全：为自绘下拉列表补齐上下方向键导航、`Enter`/`Escape` 与 `aria-controls` / `aria-activedescendant`。
4. **看板（Board）与宽视图响应式体验优化**：
   - `BoardView.tsx`：Provider 筛选器展示显示名（而非原始 id）；审批卡操作按钮（Allow / Deny）全部接入 i18n（中文为「允许 / 拒绝」）；筛选器「全部 Workspace / 全部 Provider」统一为中文术语；全部列为空时给出整体空状态引导（含快速新建任务按钮）；1540px / 1024px 窄窗下优化列宽，空列收窄或提供明显横向滚动提示/自动切换紧凑视图，避免第 5 列「失败」静默被裁切。
   - `AppShell.tsx` / `stores/ui.ts`：切到用量（`usage`）、看板（`board`）、对比（`compare`）等宽视图时，在中等/窄窗下自动收起聊天侧栏释放约 290px 横向空间（保留手动展开按钮且不影响用户切回主聊天页后的侧栏状态）；抽取共享桌面断点常量文件（如 `apps/desktop/src/app/breakpoints.ts`），收敛散落断点判断。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **壳层与全局导航（本包独占）**：
  - `apps/desktop/src/app/**`（`AppShell.tsx`、`Titlebar.tsx`、`RightPanelTabs.tsx`、`commands.ts`、新增 `breakpoints.ts` / `app-shell-polish.css`、`Titlebar.test.tsx`、`RightPanelTabs.test.tsx`）
  - `apps/desktop/src/stores/ui.ts`
  - `apps/desktop/src/App.test.tsx`
- **审批收件箱与侧栏（本包独占）**：
  - `apps/desktop/src/features/approvals/**`（`ApprovalInbox.tsx`、`ApprovalBadge.tsx`、`approvals.css`、`approvals.test.tsx`）
  - `apps/desktop/src/features/sidebar/**`（`Sidebar.tsx`、`TaskRow.tsx`、`Sidebar*.test.tsx`、`TaskRow.test.tsx`）
- **会话区、输入框与看板（本包独占）**：
  - `apps/desktop/src/features/conversation/**`（仅去重休眠提示及对应测试，严禁破坏 WP-81 滚动与 WP-93 悬浮滚动条）
  - `apps/desktop/src/features/composer/**`（`Composer.tsx`、`NewTaskView.tsx`、`BranchPicker.tsx`、`composer.css`、`composer.test.tsx`）
  - `apps/desktop/src/features/board/**`（`BoardView.tsx`、`board.css`、`BoardView.test.tsx`）
- **双语与无障碍测试（本包独占）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`（仅改/追加 `shell.*`/`titlebar.*`/`nav.*`/`rightPanel.*`/`sidebar.*`/`approvals.*`/`conversation.*`/`composer.*`/`board.*` 分区）
  - `apps/desktop/src/i18n/a11y.test.tsx`
- **交接文档**：
  - `docs/handoff/WP-96.md`

### 严格禁止修改的文件
- `docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`
- 任何 Rust 文件（`crates/**`、`apps/desktop/src-tauri/**`）、协议与依赖文件（`packages/protocol-ts/**`、`docs/contracts/**`、`Cargo.*`、`package.json`、`pnpm-lock.yaml`）、`apps/android/**`
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/settings.ts`
- `apps/desktop/src/styles/**`（`tokens.css`/`global.css`/`shell.css` 由 WP-97 独占！新增壳层样式请放入 `apps/desktop/src/app/app-shell-polish.css` 并严格使用 `tokens.css` 变量）
- `apps/desktop/src/components/ui/**`
- `apps/desktop/src/features/{changes,artifacts,usage,settings,compare,schedules,terminal}/**`

---

## 3. 验收标准

1. **B1 完整闭环**：在 `AppShell` 真实挂载场景下，`useQuestionsStore.connect()` 正常订阅，待回答的 `blockingRpc` 问卷会出现在 `ApprovalInbox` 且计入 rail 与标题栏胶囊角标；从标题栏右上角胶囊点开收件箱就近锚定在胶囊下方，从左侧 rail 点开锚定在 rail 右侧；侧栏冗余铃铛已移除。
2. **命名、i18n 与入口干净**：主侧栏无撞名「新建任务」的定时任务大按钮；`RightPanelTabs` 中文下显示中文标签、英文下显示英文标签（更新 `RightPanelTabs.test.tsx` 与 `App.test.tsx`）；`Titlebar` 菜单无重复「检查更新」与重复搜索入口；看板按钮与筛选器全走 i18n 且 Provider 显示可读名称。
3. **信息表达与响应式**：空闲休眠提示只出现一次；侧栏对比任务可一眼分辨 Agent；`NewTaskView` 提供最近项目快捷入口；`BranchPicker` 支持方向键与 `aria-controls`；宽视图（用量/看板/对比）在窄/中窗自动收起聊天侧栏，看板 1024px/1540px 不静默裁切列。
4. **全量门禁**：`pnpm check` 全部通过（含 `i18n.test.ts`、`a11y.test.tsx`、`App.test.tsx`、`RightPanelTabs.test.tsx`、`Titlebar.test.tsx`、`BoardView.test.tsx`、`approvals.test.tsx`、`composer.test.tsx`、`ConversationView.test.tsx`），并产出 `docs/handoff/WP-96.md`。
