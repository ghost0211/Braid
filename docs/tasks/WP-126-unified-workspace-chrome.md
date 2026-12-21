# WP-126：六大工作区视觉风格统一与看板表格排版修复

- **分支**：`wp/126-unified-workspace-chrome`
- **工作区**：`/home/chentao/projects/Braid-wp126`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（纯前端 UI 与 CSS 精修）
- **并行隔离**：与 `WP-123`、`WP-124`、`WP-125` 在全部业务源码文件 100% 零交集（**严禁修改 `QuotaCycleSections.tsx`、`quota-cycle-rollover.ts`、`ConversationView.tsx`、`ConversationHeader.tsx`、`Composer.tsx`、`PromptEditor.tsx`**）。

---

## 1. 背景与目标

左侧 8 个 Dock 栏入口中，除收件箱（浮层）与设置（专用分栏页）外，**聊天、看板、多 Agent 对比、跨 Agent 协作、定时任务、用量统计** 6 个主工作区是不同阶段逐步演进的，目前存在明显的视觉割裂与 2 处看板表格排版缺陷：

1. **侧边栏主操作按钮存在 3 套不同风格**：
   - 聊天（`Sidebar.tsx`）：34px 圆角柔和按钮（默认透明/悬停 `--bg-hover`/选中 `--bg-selected`）；
   - 对比与协作（`CompareSidebar` / `WorkflowSidebar`）：白底硬边框卡片按钮（`variant="elevated"`）+ 紫色 `+`；
   - 定时任务（`ScheduleSidebar`）：无边框无背景纯文字行（`variant="default"`）。
2. **主工作区顶栏存在 4 套不同形态**：
   - 聊天：44px（`--toolbar-height`）单行固定顶栏 + 1px 底部分割线；
   - 看板：有顶栏但无图标、非标准 44px 高度且使用原生 `<select>`；
   - 对比/协作发起页：无顶栏、直接滚动正文，且容器宽（780px vs 920px）与标题图标不一致；
   - 定时任务首页：无顶栏，居中 48px 超大图标 + 26px Splash Hero；
   - 用量统计页：无固定顶栏，标题与 5 个按钮挤在滚动正文顶部随内容一起滚走。
3. **看板紧凑表格存在 2 处实机排版 Bug**：
   - `状态` 列（`待查看`、`空闲`）未加 `white-space: nowrap` 与足够列宽，文字被挤成竖排三行（`待 / 查 / 看`）；
   - 表格宽度溢出时最右侧 `操作` 列标题被滚动条裁切一半。

本工作包在不改动任何功能逻辑、路由与测试交互语义的前提下，建立统一的视觉标准：

### A. 统一全部侧边栏头部与主操作条（`SecondarySidebar` + `shell.css`）
- 统一 `SecondarySidebar` 与主 `Sidebar` 的头部标题字号/字重/行高（统一 `height: var(--toolbar-height)`、`font-size: var(--text-lg)`、`font-weight: 600`、`letter-spacing: -0.01em`）；
- 统一侧边栏主创建操作按钮样式（`新聊天`、`新建对比`、`新建协作`、`新建任务`）：
  - 在 `SecondarySidebar.css` 与 `shell.css` 中统一为同一种**柔和 34px 主操作按钮**（默认轻底色 `var(--bg-subtle)` 或无硬边框透明底配合悬停 `var(--bg-hover)` + 选中 `var(--bg-selected)`，推荐统一采用清爽无硬边框的轻填充圆角条：`background: var(--bg-subtle)`、hover `var(--bg-hover)`、active `var(--bg-selected)`、`border: 1px solid transparent`、图标统一 `15px`、`color: var(--text-secondary)`，取消 `CompareSidebar`/`WorkflowSidebar` 突兀的白底硬边框卡片与紫色 `+` 差异）；
  - 保持所有按钮 `aria-label`、文案与选中状态（`data-active`）清晰可辨且符合 WCAG AA 对比度。

### B. 抽离共享 44px 工作区顶栏 `<WorkspaceHeader />`（`components/ui/WorkspaceHeader.{tsx,css}`）
- 严格对齐 `ConversationHeader`（聊天页）的高度与质感：
  - 固定不随正文滚动（`flex: none`、`min-height: var(--toolbar-height)` = 44px、`padding: 0 16px`、`border-bottom: 1px solid var(--border)`、`background: var(--bg-panel)`）；
  - 左侧槽位：统一的 `16px` 导航语义图标（柔和 `var(--text-secondary)`）+ `h1` 标题（`14px~15px` semibold、`var(--text-primary)`）+ 可选轻量副信息/状态徽标或返回按钮；
  - 右侧槽位：紧凑单行操作区（`gap: 6px`，窄宽允许优雅换行或收缩而不裁切）；
- 落地到其余 5 个主工作区：
  1. **看板（`BoardView.tsx` + `board.css`）**：接入 `<WorkspaceHeader />`（`LayoutGrid` 图标 + `看板` 标题，右侧放项目筛选、Agent 筛选与 `列视图`/`紧凑表格` 切换）；顺手将原生 `<select>` 风格打磨至与共享 `Select`/设计系统完全协调（或沿用测试兼容的 `select` 语义但统一高度/圆角/焦点态，确保既有 `BoardView.test.tsx` 零回归！）。
  2. **多 Agent 对比（`CompareLauncher.tsx` + `CompareView.tsx` + `compare.css`）**：发起页顶部接入 `<WorkspaceHeader />`（`Columns2` 图标 + `多 Agent 对比`），正文区统一为 `max-width: 840px`、`padding: 20px 24px 36px` 与精炼引导说明；详情页顶栏同步对齐 44px 视觉规范与底部分割线。
  3. **跨 Agent 协作（`WorkflowLauncher.tsx` + `WorkflowsView.tsx` + `workflows.css`）**：发起页顶部接入 `<WorkspaceHeader />`（`Workflow` 图标 + `跨 Agent 协作`），正文区同样统一为 `max-width: 840px`、`padding: 20px 24px 36px`（与对比页完全同宽同左对齐！）；详情页顶栏同步对齐 44px 视觉规范。
  4. **定时任务（`SchedulesView.tsx` + `schedules.css`）**：首页与详情页顶部均接入 `<WorkspaceHeader />`（`CalendarClock` 图标 + `定时任务`，右侧直接提供主按钮 `+ 新建定时任务`；详情页左侧提供返回与任务标题、右侧提供运行/编辑/删除）；下方模板区改为与对比/协作一致的左对齐 `max-width: 840px` 简洁说明 + 模板卡片网格，去掉与全站格格不入的居中 26px 超大 Hero。
  5. **用量统计（`UsageDashboardView.tsx` + `usage-dashboard.css`）**：将外层改为 `display: flex; flex-direction: column; height: 100%; overflow: hidden`（与其余 5 页一致），顶部固定 `<WorkspaceHeader />`（`BarChart3` 图标 + `用量统计与额度周期`，右侧收敛操作按钮并控制视觉层级，避免 5 按钮平铺拥挤），下方滚动区保留宽屏 `max-width: 1200px` 展示时间范围工具条、KPI 卡、图表与周期台账。

### C. 修复看板紧凑表格 2 个排版 Bug（`board.css` / `BoardView.tsx`）
- 给 `.board-row-status` 与状态列 `th:first-child, td:first-child` 增加 `white-space: nowrap` 与 `min-width: 84px`，彻底杜绝 `待查看`/`空闲` 折成竖排；
- 调整 `.board-table` 布局与各列宽策略（含 `padding-inline-end` 留白与最后一列 `操作` 显式最小宽度及右对齐/防裁切），保证 1280px~1920px 常见窗口下表头与内容均不被滚动条遮挡或截断。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/components/ui/{WorkspaceHeader.tsx, WorkspaceHeader.css, SecondarySidebar.tsx, SecondarySidebar.css, index.ts}`
- `apps/desktop/src/styles/shell.css`（仅侧栏头部与 `.sidebar-new-chat` 按钮样式对齐，绝不破坏布局骨架与主题/皮肤变量）
- `apps/desktop/src/features/board/{BoardView.tsx, board.css}`（及 `BoardView.test.tsx` 如需补充断言）
- `apps/desktop/src/features/compare/{CompareSidebar.tsx, CompareLauncher.tsx, CompareView.tsx, compare.css}`
- `apps/desktop/src/features/workflows/{WorkflowsView.tsx, WorkflowLauncher.tsx, workflows.css}`
- `apps/desktop/src/features/schedules/{ScheduleSidebar.tsx, SchedulesView.tsx, schedules.css}`
- `apps/desktop/src/features/usage/{UsageDashboardView.tsx, usage-dashboard.css}`
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（如确需极少量新增文案；优先复用现有标题词条）
- `docs/handoff/WP-126.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`package.json`、任何 Rust / 协议 / IPC 文件
- **`apps/desktop/src/features/usage/{QuotaCycleSections.tsx, quota-cycle-rollover.ts}`**（由 WP-124 独占，严禁触碰）
- **`apps/desktop/src/features/conversation/**`**、**`apps/desktop/src/features/composer/**`**、**`apps/desktop/src/stores/**`**
- `apps/desktop/src/styles/tokens.css`

---

## 3. 验收标准

1. **设计系统与无障碍门禁**：
   - 全部新增/修改 CSS 100% 仅使用 `styles/tokens.css` 变量（严禁任何硬编码 hex/rgb/rgba），深浅双主题与自定义皮肤透明/毛玻璃均自然兼容；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿；
   - 既有 `BoardView.test.tsx`、`compare.test.tsx`、`workflows.test.tsx`、`schedules.test.tsx`、`UsageDashboardView.test.tsx`、`App.test.tsx` 全绿。
2. **新增 UI 回归测试**：
   - 为 `WorkspaceHeader`（标题、图标、副标题/动作槽位、语义 `header`/`h1`）与看板表格防换行/防裁切样式及 6 页统一侧栏主操作条补齐单元测试。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-126.md`，在本分支提交，不推送、不合并 `main`。
