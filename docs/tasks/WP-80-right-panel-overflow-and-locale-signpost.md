# WP-80 右面板标签栏窄宽溢出收拢与双语语言设置标识

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 体验打磨 |
| 类型 | 纯前端（UI 布局 + i18n 微调） |
| 依赖 | `main`（v0.2.0 正式版，已含 WP-78 中英文 i18n） |
| 契约变更 | 无（零契约变更、零 SQLite 迁移、零 Rust 改动） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖，图标直接使用已有 `lucide-react` 的 `Ellipsis` / `MoreHorizontal` / `Globe`） |
| 分支 | `wp/80-right-panel-overflow-and-locale-signpost` |
| Worktree | `d:\proj\Braid-wp80` |

## 背景与目标

基于 `v0.2.0` 正式版实机使用反馈，精细打磨两项高频可用性细节：

1. **右侧面板标签栏窄宽溢出收拢（方案 A）**：
   - 当用户把右侧面板（`Changes / Artifacts / Plan / Files / Terminal / Info`）拉窄到 `320px ~ 410px` 区间时，当前标签列表无溢出处理，导致最右侧的 `Info` 标签和关闭按钮 `×` 被直接裁切出视野。
   - 优化方案：
     - **关闭按钮 `×` 永远固定钉在最右侧**（`flex-shrink: 0`），任何宽度下绝不被挤出或裁切；
     - **标签栏自适应可用宽度**：宽度足够时全部 6 个标签直接单行平铺（与当前宽屏视觉一致）；当可用宽度不足以容纳全部 6 个标签时，按顺序显示能完整放下的前 N 个标签，放不下的尾部标签自动收拢到紧挨 `×` 左侧的「更多标签（`···`）」下拉菜单中；
     - **激活项可见与高亮保障**：若当前激活的标签（例如通过快捷键、命令面板或点击菜单选中的 `Info` / `Terminal`）落在溢出收拢集合中，要么将其动态置于可见末尾（换出最后一个非激活标签至 `···` 菜单），要么明确高亮「更多」按钮并显示清晰激活状态；**推荐「激活项自动置入可见栏末尾 + 菜单中带勾选标记」**，用户一眼就知道自己当前处于 `Info` 等标签且视觉无违和；
     - 顺手给 `.right-toolbar` 内的标签适度微调紧凑内边距与间距，减少不必要换行/裁切。
2. **设置页「界面语言」防误切双语标识**：
   - 防止非中文用户误切到中文界面后找不到恢复英文的入口：
     - 在 `设置 → 通用` 的语言设置项标题左侧加入通用地球图标 `Globe`（`14px`，`aria-hidden="true"`）；
     - 标题升级为明确的双语锚点：中文态下显示 `界面语言 / Language`，英文态下显示 `Interface Language / 语言`；
     - 下拉选项保持母语自称（`简体中文`、`English`），同时 `SettingsNav` 左侧导航检索继续支持中英文双语命中。

## 负责范围

- **右侧面板标签栏溢出收拢**：
  - `apps/desktop/src/app/AppShell.tsx`（或抽离独立组件 `apps/desktop/src/app/RightPanelTabs.tsx` 供 `AppShell.tsx` 使用，逻辑清晰且便于单测）
  - `apps/desktop/src/styles/shell.css`（`.right-toolbar`、`.right-tabs-list`、`.right-toolbar-actions`、`.right-tabs-overflow-btn`）
  - `apps/desktop/src/App.test.tsx`（或新增 `apps/desktop/src/app/RightPanelTabs.test.tsx`）
- **语言设置项双语标识与地球图标**：
  - `apps/desktop/src/features/settings/GeneralSection.tsx`
  - `apps/desktop/src/features/settings/settings.css`（标题前 `Globe` 图标对齐样式）
  - `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`、`apps/desktop/src/i18n/i18n.test.ts`（新增右面板「更多面板标签」双语词条、更新 `settings.general.locale` 并在 `EN_CJK_AUTONYM_WHITELIST` 显式登记双语防迷路白名单）
  - `apps/desktop/src/features/settings/SettingsView.test.tsx`（同步/新增语言项双语标签与切换断言）

### 红线（不得修改）
- 严禁修改任何 Rust 代码、契约文件、`capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色与圆角只使用 `styles/tokens.css` 已有 token；零新增 npm / Cargo 依赖；
- 不得破坏 `apps/desktop/src/i18n/i18n.test.ts` 全部静态门禁与 `a11y.test.tsx` 无障碍测试；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 右面板标签栏自适应溢出收拢（方案 A）

1. **工具栏骨架（`.right-toolbar`）**：
   - 结构拆分为左侧弹性区（`flex: 1; min-width: 0; overflow: hidden;`）与右侧固定动作区（`flex: none; display: flex; align-items: center; gap: 2px;`）。
   - 关闭按钮 `<IconButton label={t("shell.closeRightPanel")} onClick={toggleRightPanel}>` 始终位于右侧固定动作区最末，永不收缩、永不被裁切。
2. **精确宽度测量与动态切分**：
   - 使用纯函数 `computeVisibleRightTabs(allTabs, widths, availableWidth, overflowButtonWidth, activeTab)` 计算 `{ visibleTabs, overflowTabs }`：
     - 若所有标签总宽（含 gap）`<= availableWidth` → 全部直接展示，`overflowTabs` 为空，不渲染 `···` 按钮；
     - 若超出 `availableWidth` → 预留 `overflowButtonWidth + gap` 空间，依次累加能放下的前缀标签；
     - **激活项保活策略**：若 `activeTab` 落在 `overflowTabs` 中，则在满足可用宽度的前提下优先替换掉可见区末尾的非激活标签（极端窄宽下至少保证 `activeTab` 自身可见），其余未放下的标签保持原有顺序进入 `overflowTabs`；
     - **隐藏测量镜像或实测宽度**：为避免收拢后丢失隐藏标签的真实宽度（导致拉宽时无法还原），在工具栏内使用 `aria-hidden="true"`、`visibility: hidden; position: absolute; pointer-events: none` 的不可见同字号测量行（或按字号变化缓存每个标签宽度），并监听 `.right-toolbar` 的 `ResizeObserver`（以及字体大小/语言变化）实时重算，拉宽时自动平滑展开回全部 6 个标签、拉窄时自动收拢，**零抖动、零闪屏**。
   - **jsdom / 首帧优雅兜底**：当容器宽度为 `0`（如未布局的测试环境或首帧测量前）时，默认展示全部 6 个标签，保证 `App.test.tsx`、`panels.test.tsx`、`a11y.test.tsx` 与键盘导航行为零回归。
3. **「更多标签（`···`）」下拉菜单**：
   - 使用既有 `DropdownMenu` 组件与 `IconButton`（`Ellipsis` 或 `MoreHorizontal`，14px，`aria-hidden="true"`），配本地化 `aria-label` 与 Tooltip（如 `更多面板标签` / `More panel tabs`）。
   - 菜单项列出 `overflowTabs`（可附带当前是否激活的 `Check` 图标），点击即调用 `openRightPanel(tab)`；同时保留所有可见标签的 `Tabs.Trigger` 键盘左右箭头切换与完整无障碍属性。

### 2. 「界面语言 / Language」防误切双语标识

1. **双语词条更新（`zh-CN.ts`、`en.ts`、`i18n.test.ts`）**：
   - `zh-CN.ts`：`settings.general.locale` 更新为 `"界面语言 / Language"`；新增右面板更多标签词条（如 `shell.moreRightTabs: "更多面板标签"`）。
   - `en.ts`：`settings.general.locale` 更新为 `"Interface Language / 语言"`；新增 `shell.moreRightTabs: "More panel tabs"`。
   - 在 `apps/desktop/src/i18n/i18n.test.ts` 的 `EN_CJK_AUTONYM_WHITELIST` 中显式加入 `"settings.general.locale"` 并附简明英文注释（说明该项为防迷路双语标识），确保全部 9 项 i18n 静态门禁全绿。
2. **`GeneralSection.tsx` 视觉增强**：
   - 在语言设置项的 `.settings-row-label` 内加入 `<Globe size={14} className="settings-row-label-icon" aria-hidden="true" />` 与 `{t("settings.general.locale")}`，水平居中对齐（`display: inline-flex; align-items: center; gap: 6px;`），保持与整页极简风格完全协调。
   - 保持 `<Select>` 选项仍使用母语自称（`简体中文`、`English`），`label` 同步使用 `{t("settings.general.locale")}`。

## 验收标准

1. **右面板标签栏单测（`RightPanelTabs.test.tsx` / `App.test.tsx`）**：
   - 覆盖 `computeVisibleRightTabs` 纯逻辑：宽屏全部 6 个展示且无 `···` 按钮；中等宽度（如 `340px`）自动将放不下的尾部标签（如 `Info`、`Terminal`）收进 `overflowTabs` 且 `×` 始终保留；激活被收拢的 `Info` 时 `Info` 保持可见且原末尾标签进入 `overflowTabs`；重新拉宽后完整恢复全部 6 个标签；
   - 组件交互测试：窄宽下点击 `···` 下拉菜单选择 `Info` 成功切换到 `InfoPanel`，且「关闭右面板」按钮始终存在可点击。
2. **语言双语标识单测（`SettingsView.test.tsx`、`i18n.test.ts`、`a11y.test.tsx`）**：
   - 中文态下可见 `界面语言 / Language` 与装饰性 `Globe` 图标，切换至英文后立即变为 `Interface Language / 语言`；
   - `i18n.test.ts` 与 `a11y.test.tsx` 全部通过。
3. **Edge 实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下用 Edge 抓取至少 3 张验收截图保存至 `docs/handoff/assets/wp80-*.png`：
     1. 右侧面板拉窄至 `320px ~ 340px` 时：关闭按钮 `×` 稳固可见、尾部溢出标签收进 `···` 且打开 `···` 菜单清晰展示 `Info`（深色主题）；
     2. 同一窄宽下从 `···` 选中 `Info` 后的效果（`Info` 在可见栏清晰高亮且 `×` 仍稳固可见）；
     3. `设置 → 通用` 页面清晰展示带地球图标的 `界面语言 / Language`（中文态）以及切到英文态的 `Interface Language / 语言`（可拼或单拍英文/中文关键态）。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-80.md`。
