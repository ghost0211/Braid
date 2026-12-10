# WP-84 侧栏项目区与无项目会话专区上下隔离与弹性限高

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 体验打磨（与 WP-83 并行） |
| 类型 | 纯前端（侧栏上下双滚动隔离 + 可调弹性限高） |
| 依赖 | `main`（已含 WP-80 ~ WP-82，与 WP-83 文件零冲突并行） |
| 契约变更 | 无（零契约变更、零 SQLite 迁移、零 Rust 改动） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/84-sidebar-scratch-dock` |
| Worktree | `d:\proj\Braid-wp84` |

## 背景与目标

当前侧栏（`Sidebar.tsx`）把「置顶」、「项目列表」与「无项目会话」放在同一个 `<ScrollArea>` 内。随着项目数量增多（例如 10+ 个项目展开后），「无项目会话」会被撑到侧栏最底部屏幕视野之外，用户必须一路滚过所有项目才能访问自由会话。

本工作包将侧栏拆分为**上下隔离的独立双区**：
1. **上半区（置顶与项目列表）**：占据全部剩余高度（`flex: 1; min-height: 0`）并独立滚动，项目再多也不会把「无项目会话」挤出视野；
2. **下半区（贴底固定 + 弹性限高的「无项目会话」专区）**：
   - 折叠时自动收成一行紧凑标题栏（约 `34px`），不留空洞，把几乎全部高度还给项目列表；
   - 展开时按实际条目自然撑开（例如只有 1–2 条自由会话时绝不留大片空白），同时受弹性上限高度（默认 `220px`，且不超过可用侧栏高度的 `48%`）约束；条目超出上限或点击「展开更多」后，在无项目会话专区内部独立滚动，且标题栏固定不随内部列表滚走；
   - 顶部细分隔线支持鼠标拖拽（及键盘 `ArrowUp`/`ArrowDown` 微调、双击复位默认高度）调整上限高度，并持久化到 `layout-prefs.ts`，下次启动自动记忆。

## 负责范围

- `apps/desktop/src/features/sidebar/Sidebar.tsx`
- `apps/desktop/src/styles/shell.css`（仅 `.sidebar*` 与 `.sidebar-scratch-*` 样式，仅用 `tokens.css` 已有 token）
- `apps/desktop/src/stores/layout-prefs.ts`（兼容追加 `scratchPaneHeight` 及 `clampScratchPaneHeight`，并补充单测）
- `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`（末尾仅追加分隔线无障碍标签词条 `sidebar.resizeScratchPane`）
- `apps/desktop/src/features/sidebar/SidebarMultiSelect.test.tsx`（或新增 `apps/desktop/src/features/sidebar/SidebarScratchDock.test.tsx`）

### 红线（不得修改）
- **与 WP-83 严格隔离**：严禁修改任何 Rust 代码、契约文件、`SshHostsSection.tsx`、`ProvidersSection.tsx`、`provider-meta.ts`、`ui.css`、`mock.ts`、`capabilities/main.json`、`tokens.css` 与 `docs/STATUS.md`；在 `zh-CN.ts` / `en.ts` 仅在末尾做干净追加；
- 零新增 npm / Cargo 依赖；
- 严格保留全部既有侧栏功能（置顶、筛选条、多选批量操作栏 `.sidebar-batch`、项目右键菜单、默认显示最近 5 条与「展开更多 / 收起」、选中更早无项目会话时自动展开、窄屏抽屉模式）与 `i18n.test.ts` / `a11y.test.tsx` 门禁；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 布局持久化扩展（`apps/desktop/src/stores/layout-prefs.ts`）

- 新增常量与校验函数：
  - `DEFAULT_SCRATCH_PANE_HEIGHT = 220`
  - `MIN_SCRATCH_PANE_HEIGHT = 112`
  - `MAX_SCRATCH_PANE_HEIGHT = 420`
  - `clampScratchPaneHeight(value: unknown): number`（非法值回退 `220`，合法数值四舍五入夹紧至 `[112, 420]`）。
- `LayoutPrefs` 与 `DEFAULT_LAYOUT_PREFS` 追加 `scratchPaneHeight: number`，存量 `braid-layout-prefs-v1` 缺失该字段时自动回退默认值 `220`，零破坏旧缓存。

### 2. 侧栏上下双区隔离与弹性贴底（`Sidebar.tsx` & `shell.css`）

1. **上下分栏结构**：
   - 将原单一 `<ScrollArea className="sidebar-scroll">` 收敛为上半区（`.sidebar-projects-scroll`），仅包含 `pinnedGroup`、`项目` 标题栏、筛选横幅、`projectGroups` 及空态提示；CSS 保持 `flex: 1 1 auto; min-height: 0;`。
   - 当 `scratchGroup` 存在时，在 `.sidebar-projects-scroll` 之后、`.sidebar-batch` 之前渲染独立的下半区 `<section className="sidebar-scratch-dock" data-expanded={scratchExpanded} aria-label={scratchGroup.label}>`（`flex: none`），始终贴底停靠在侧栏底部。
   - **折叠态（`!scratchExpanded`）**：只显示一行紧凑标题按钮（`> 无项目会话 N`），高度自然收缩到约 `34px`，绝不占位留白。
   - **展开态（`scratchExpanded`）**：
     - 标题按钮固定在 `.sidebar-scratch-dock` 顶部不随列表滚动；
     - 下方自由会话条目与「展开更多 / 收起」按钮置于独立滚动容器 `<ScrollArea className="sidebar-scratch-scroll">`（或 `overflow-y: auto` 滚动容器）内，通过 CSS 自定义属性（如 `--scratch-pane-max-height: ${scratchPaneHeight}px`）配合 `max-height: min(var(--scratch-pane-max-height, 220px), 48vh)` 实现**按内容自适应高度 + 超过上限自动内部滚动**（条目少时不留白、条目多时不挤垮项目区）。
2. **顶部细分隔拖拽条（`.sidebar-scratch-resizer`）**：
   - 仅在 `scratchExpanded` 时渲染于 `.sidebar-scratch-dock` 顶部，采用 `role="separator"`、`aria-orientation="horizontal"`、`aria-label={t("sidebar.resizeScratchPane")}`、`aria-valuemin` / `aria-valuemax` / `aria-valuenow`、`tabIndex={0}`；
   - 支持指针拖拽（`onPointerDown` 捕获指针，向上拖增大高度、向下拖减小高度，实时夹紧到 `[112, 420]` 并在 `pointerup` / 变化时通过 `saveLayoutPrefs({ scratchPaneHeight })` 持久化）、键盘 `ArrowUp`（+16px）/ `ArrowDown`（-16px）微调、以及双击恢复默认 `220px`；
   - 视觉保持极简克制：常态 `1px solid var(--border)` 细线（命中热区 `6px` 便于拖动），悬停或拖动时呈现轻柔 `var(--accent)` 指示线。
3. **细节兜底**：
   - 若没有任何项目且仅有无项目会话（例如刚装好还没加项目），上半区空态不与无项目会话冲突，且无项目会话依然清晰可见；
   - 保留 `Ctrl` / `Shift` 多选与批量操作栏（`.sidebar-batch` 位于 `.sidebar-scratch-dock` 最下方不被遮挡）；
   - 新增双语词条 `sidebar.resizeScratchPane`（中文：`调整无项目会话区高度`，英文：`Resize project-free chats height`），通过 `i18n.test.ts` 与 `a11y.test.tsx`。

## 验收标准

1. **Vitest 单测**：
   - `layout-prefs` 单测：验证 `clampScratchPaneHeight` 边界夹紧、缺省回退 `220` 及旧版 `localStorage` 兼容读取；
   - `SidebarScratchDock.test.tsx`（或扩展现有侧栏测试）：
     - 验证项目列表与「无项目会话」处于两个独立滚动容器（`projectGroups` 在 `.sidebar-projects-scroll`，无项目会话在贴底 `.sidebar-scratch-dock` 的独立滚动区）；
     - 验证折叠「无项目会话」后隐藏分隔拖拽条与内部列表，仅保留标题栏；展开后显示分隔拖拽条与最近 5 条及「展开更多」；
     - 验证键盘 `ArrowUp` / `ArrowDown` 与双击分隔条正确更新 `--scratch-pane-max-height` 并持久化到 `localStorage`；
     - 验证 `i18n.test.ts`、`a11y.test.tsx` 与 `SidebarMultiSelect.test.tsx` 全部通过。
2. **Edge 实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 2 张验收截图保存至 `docs/handoff/assets/wp84-*.png`：
     1. 侧栏有多个展开项目（超出视口需滚动）时，项目区独立滚动、「无项目会话」稳固停靠在侧栏底部清晰可见（深色主题）；
     2. 「无项目会话」折叠成单行底栏或展开全部内部滚动的效果（浅色主题）。
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-84.md`。
