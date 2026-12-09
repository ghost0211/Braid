# WP-74 侧栏无项目会话专区下沉与折叠展开

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.3 体验打磨 |
| 类型 | 纯前端（React + CSS） |
| 依赖 | `main`（含 WP-59 多选、WP-60 折叠态记忆、WP-62 空项目展示） |
| 契约变更 | 无（严禁修改 `crates/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`、`docs/contracts/CHANGELOG.md`） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/74-sidebar-scratch-section` |
| Worktree | `d:\proj\Braid-wp74` |

## 背景与问题

当前左侧栏将无项目会话（`__scratch__` 工作区任务）直接裸露渲染在顶部「新建任务」正下方、「项目」标题上方，没有分区标题，也不能整体折叠或限制数量。当临时随手问过几条无项目对话后，它们会直接挤占侧栏最黄金的顶部空间，把所有正式项目整体往下顶，视觉层次与主次不合理。

## 目标

1. 移除「新建任务」下方、「项目」上方的无项目会话区块，让「项目」列表紧跟「新聊天 / 新建任务」展示。
2. 在**所有项目最下方**设立独立的「无项目会话」专区。
3. 专区支持**整体折叠/展开**（复用既有 `collapsedGroups` 持久化折叠态）。
4. 专区展开时**默认仅展示最近的 5 个会话**（按 `updatedAt` 倒序），超出 5 个的部分折叠收起，点击底部按钮可完全展开全部（并支持再次收起回最近 5 个）。

## 负责范围

- `apps/desktop/src/features/sidebar/task-groups.ts`
- `apps/desktop/src/features/sidebar/Sidebar.tsx`
- `apps/desktop/src/styles/shell.css`
- `apps/desktop/src/features/sidebar/SidebarMultiSelect.test.tsx`（或新增 `SidebarScratchSection.test.tsx`）

### 红线（不得修改）
- 不得修改任何 Rust 代码、`crates/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色与圆角只使用 `apps/desktop/src/styles/tokens.css` 已有 token；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 分组顺序同步（`apps/desktop/src/features/sidebar/task-groups.ts`）

1. 将 `scratch` 分组的 `label` 更新为 `"无项目会话"`。
2. 调整 `groupTasks` 返回数组的顺序，将 `scratch` 分组放到 `byWorkspace` 与 `unassigned` 之后（最末尾）：
   ```ts
   return [
     ...(pinned.tasks.length > 0 ? [pinned] : []),
     ...byWorkspace.values(),
     ...(unassigned.tasks.length > 0 ? [unassigned] : []),
     ...(scratch.tasks.length > 0 ? [scratch] : []),
   ];
   ```
   这样侧栏渲染顺序、多选范围顺序以及 `apps/desktop/src/app/shortcuts.ts` 的 `Alt+Up/Down` 会话切换顺序保持完全一致。
3. `scratch.tasks` 保持按 `b.updatedAt - a.updatedAt` 倒序排列，确保默认展示的前 5 条即为最近的 5 个无项目会话。

### 2. 无项目会话专区组件交互（`apps/desktop/src/features/sidebar/Sidebar.tsx`）

1. 定义常量 `const SCRATCH_DEFAULT_VISIBLE = 5;`。
2. **位置调整**：
   - 删除原位于 `pinnedGroup` 之后、「项目」标题之前的 `{scratchGroup && ...}` 渲染块；
   - 将无项目会话专区移至 `projectGroups.map(...)` **之后**渲染（即所有项目的最下方）；当 `scratchGroup` 不存在（无符合筛选条件的无项目会话）时不渲染该专区。
3. **整体折叠/展开**：
   - 复用 `useUiStore` 既有的 `collapsedGroups` 与 `toggleGroup(scratchGroupId)`：`const scratchExpanded = !collapsedGroups.includes(scratchGroupId);`（折叠状态自动沿用既有持久化逻辑，无需新增 store 字段）。
   - 专区顶部渲染可点击的完整标题行（`button`，`aria-expanded={scratchExpanded}`）：
     - 左侧显示折叠箭头图标（展开 `ChevronDown` / 折叠 `ChevronRight`，13px）与标题文字 `无项目会话`；
     - 右侧以柔和中性色显示总数量（例如 `{scratchGroup.tasks.length}`），折叠时一眼可见内含多少会话。
   - 点击标题行时清空当前多选（`if (!busy) setSelection(null)`）并调用 `toggleGroup(scratchGroupId)`。
4. **默认仅显示最近 5 个 + 点击完全展开/收起**：
   - 维护组件本地状态 `const [scratchShowAll, setScratchShowAll] = useState(false);`。
   - 当 `scratchExpanded` 为 `true` 时：
     - `const hiddenScratchCount = Math.max(0, scratchGroup.tasks.length - SCRATCH_DEFAULT_VISIBLE);`
     - `const visibleScratchTasks = scratchShowAll || hiddenScratchCount === 0 ? scratchGroup.tasks : scratchGroup.tasks.slice(0, SCRATCH_DEFAULT_VISIBLE);`
     - 渲染 `visibleScratchTasks`（使用与项目下会话一致的 `renderTask(task, true)` 缩进对齐，或清晰归属于该专区的层次）。
     - 当 `hiddenScratchCount > 0` 时，在列表底部渲染一个轻量的切换按钮：
       - 未完全展开时：显示 `展开其余 {hiddenScratchCount} 个会话`（配 `ChevronDown` 13px），点击将 `scratchShowAll` 设为 `true` 展示全部；
       - 已完全展开时：显示 `收起`（配 `ChevronUp` 13px），点击将 `scratchShowAll` 设回 `false` 恢复只显示最近 5 个。
   - **选中隐藏项自动展开**：当 `selectedTaskId` 变化且目标任务位于 `scratchGroup.tasks.slice(SCRATCH_DEFAULT_VISIBLE)` 中时，自动设置 `setScratchShowAll(true)`，避免通过命令面板/搜索/快捷键跳转到较早的无项目会话时在侧栏看不到选中高亮。
5. **多选可见集同步（`visibleIds`）**：
   - `visibleIds.task` 计算中：
     - 当 `group.kind === "scratch"` 且 `collapsedGroups.includes(scratchGroupId)` 时返回 `[]`；
     - 当 `group.kind === "scratch"` 且未完全展开（`!scratchShowAll`）时仅返回前 `SCRATCH_DEFAULT_VISIBLE` 个任务的 ID；
     - 这样 Shift 连续多选与折叠/收起时的 `pruneSidebarSelection` 不会误选屏幕上不可见的隐藏会话。

### 3. 视觉样式（`apps/desktop/src/styles/shell.css`）

1. 为无项目会话专区新增轻量样式（如 `.sidebar-scratch-section`、`.sidebar-scratch-toggle`、`.sidebar-scratch-count`、`.sidebar-scratch-more`）：
   - 顶部增加柔和分隔间距（如 `margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border);`），让「所有项目」与「无项目会话」分区边界清晰；
   - 标题行高度、字号、悬停态与 `.sidebar-project-toggle` / `.sidebar-section-header` 保持同系极简克制风格；
   - 「展开其余 N 个会话 / 收起」按钮采用柔和次级文字色（`var(--text-tertiary)`，悬停 `var(--text-primary)` 与 `var(--bg-hover)`），与任务行左边距自然对齐，深浅双主题均协调干净。

## 验收标准

1. **布局位置**：无项目会话不再出现在「新建任务」下方或「项目」标题上方，而是位于侧栏所有项目分组的最下方。
2. **整体折叠**：点击「无项目会话」专区标题可整体折叠/展开，折叠态通过 `collapsedGroups` 记忆；折叠后所有无项目会话及展开更多按钮均隐藏。
3. **默认 5 条与完全展开**：
   - 当无项目会话 `<= 5` 条时全部展示且不显示展开更多按钮；
   - 当无项目会话 `> 5` 条（如 8 条）时，默认仅展示按 `updatedAt` 倒序的最近 5 条，底部显示 `展开其余 3 个会话`；
   - 点击 `展开其余 3 个会话` 后展示全部 8 条并切换为 `收起`；点击 `收起` 恢复只展示最近 5 条；
   - 跳转到第 6 条及之后的无项目会话时自动展开以显示高亮。
4. **多选与排序一致**：
   - `groupTasks` 将 `scratch` 排在所有项目之后；
   - 折叠专区或收起至 5 条时，隐藏任务从 `visibleIds.task` 中排除并自动从当前多选中裁掉，不会误删隐藏会话。
5. **单测、截图与门禁**：
   - 补齐上述全部场景的 Vitest 单测；
   - 在 `pnpm dev:web` 下通过 Edge 抓取至少 2 张验收截图保存至 `docs/handoff/assets/wp74-*.png`（覆盖深浅主题下位于项目底部的无项目会话专区：默认 5 条 + 「展开其余 N 个会话」态、完全展开态或整体折叠态）；
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-74.md`。
