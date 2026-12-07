# WP-53 设置页 Codex 风格布局重排与圆角内框统一

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-C（待 WP-46 合并后，与 WP-48、WP-49 三路并行启动） |
| 类型 | 前端 UI / 壳层布局 |
| 依赖 | WP-46、WP-47 已合并 |
| 预估 | 0.4 会话·天 |
| 分支 | `wp/53-settings-codex-layout` |

## 背景与目标
目前在 `v0.1.0-alpha.2` 进入「设置」页时，左侧仍然保留着 236px 项目任务侧栏，同时右侧主圆角内框里又再切出一列 200px 的「设置导航」，造成「双侧栏嵌套」且把灰色设置导航塞进了白色圆角内框中，破坏了圆角卡片的整体感。

参照 `docs/ui/ref-codex-settings.png`（Codex 桌面端设置页），重构设置页壳层布局：
1. **替换项目侧栏为设置导航**：进入设置视图（`view === "settings"`）时，最左侧 48px 图标轨保持不动，紧邻的 236px 侧栏槽位从「项目任务列表」无缝切换为「设置导航侧栏」，彻底消除双侧栏。
2. **右侧设置内容区独享圆角内框**：主内容区 `.shell-main` 中只放当前设置分类的内容页面，直接贴合 WP-47 的 12px 圆角内框卡片（`--bg-panel`、`1px solid var(--border)`、`--radius-frame`），与主聊天页的视觉语言完全统一。

## 负责范围
- `apps/desktop/src/features/settings/{SettingsNav.tsx（新增）, SettingsView.tsx, index.ts, settings.css, SettingsView.test.tsx}`
- `apps/desktop/src/app/AppShell.tsx`（仅当 `view === "settings"` 时，将侧栏槽位内容切换为 `<SettingsNav />`；保留 `Sidebar`、`<UpdaterHost />` 与其他视图逻辑不变）
- `apps/desktop/src/App.test.tsx`（若因设置页导航结构变化需更新选择器断言）
- `docs/handoff/WP-53.md` 与界面验收截图 `docs/handoff/assets/wp53-*.png`

### 严禁修改（与 WP-48、WP-49 三路并行隔离边界）
- 严禁修改 `crates/**`、`packages/protocol-ts/**`、`apps/desktop/src-tauri/**`、`apps/desktop/src/lib/ipc/**`。
- 严禁修改 `apps/desktop/src/features/{sidebar/**, composer/**, usage/**, import-sessions/**}`、`apps/desktop/src/app/Titlebar.tsx`、`docs/STATUS.md`。
- 不要改动 `GeneralSection.tsx`、`AppearanceSection.tsx`、`ProvidersSection.tsx`、`SshHostsSection.tsx`、`ShortcutsSection.tsx`、`AdvancedSection.tsx` 的业务表单逻辑（仅优化外层容器与卡片排版风格以贴合圆角内框）。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 交付物与设计细则

### 1. 设置导航侧栏（`SettingsNav.tsx` + `AppShell.tsx`）
- 参照 `docs/ui/ref-codex-settings.png`：
  - 当 `view === "settings"` 时，`AppShell.tsx` 在原有的 `.sidebar-frame`（桌面端可调宽、窄屏 `< 860px` 为侧栏抽屉）中渲染 `<SettingsNav />`，不再渲染项目 `<Sidebar />`。
  - `<SettingsNav />` 样式与壳层融为一体（使用 `--bg-sidebar` / 柔和壳层背景，无冗余硬边框，顶部对齐标题栏）：
    - 顶部标题行：「设置」标题 + 轻量「← 返回」返回按钮（返回上一个任务或新聊天页，兼容标题栏后退 `<` 导航）；
    - 轻量搜索框（`搜索设置…`）：实时按分类名与设置项关键词（如「主题」「并发」「SSH」「快捷键」「日志」「代理」「Provider」等）过滤左侧分类高亮或快速直达对应分类；
    - 清晰的分组导航（按 Braid 实际设置项分组，简洁不空泛）：
      - **应用**：通用、外观、快捷键
      - **Agent 与连接**：Providers（含本地与 SSH 远程主机）
      - **数据与系统**：高级（数据目录、日志保留与脱敏诊断导出）
    - 选中状态与左侧项目侧栏选中项保持一致的圆角药丸高亮（`--bg-selected`），读写 `useUiStore` 中的 `settingsCategory`（确保标题栏「帮助 → 快捷键一览」调用 `openSettings("shortcuts")` 仍精准跳到快捷键分类！）。
  - 窄屏（`< 860px`）兼容：当侧栏收起时，设置页顶部提供轻巧的分类切换入口（或点击左上角侧栏按钮滑出 `<SettingsNav />` 抽屉），避免窄屏下无法切换设置分类。

### 2. 右侧设置内容圆角内框与视觉统一（`SettingsView.tsx` + `settings.css`）
- `SettingsView` 移除内部左侧 `.settings-nav` 栏，直接作为纯内容滚动页填满 `.shell-main` 的 12px 圆角内框：
  - 居中舒适阅读宽度（如 `max-width: 740px–780px`，充足留白，参照 Codex 图 2 的舒展留白比例）；
  - 顶部清晰的分类大标题与一行弱化副标题说明；
  - 内部表单区块与分隔线克制轻量（浅色白底卡片配极淡分隔线，深色沿用 `--bg-panel` / `--border`），去掉多余的双层套娃边框；
  - 确保浅色与深色主题下，左侧设置导航与右侧圆角白/深卡片的层级对比、外边距呼吸感与主聊天视图 100% 一致；所有色值严格使用 `styles/tokens.css` 变量。
  - 若 `SettingsView` 在单元测试中独立渲染（脱离 `AppShell`），保留优雅降级或同步更新 `SettingsView.test.tsx` 通过 `AppShell` 或显式 `SettingsNav + SettingsView` 覆盖分类切换与搜索过滤！

## 验收标准
- [ ] 进入设置页时左侧不再出现「项目侧栏 + 设置导航」双侧栏，而是由设置导航侧栏平滑替换项目侧栏；点击图标轨「聊天」或设置侧栏「← 返回」即可恢复项目侧栏。
- [ ] 右侧设置内容区独享与主界面完全一致的 12px 圆角内框卡片，浅色与深色主题风格统一、无双层套框或滚动条顶出圆角问题。
- [ ] 标题栏「帮助 → 快捷键一览」（`openSettings("shortcuts")`）与设置导航搜索过滤均正常工作；窄屏（`< 860px`）可正常切换全部设置分类。
- [ ] 保存至少 2 张界面验收截图到 `docs/handoff/assets/wp53-*.png`（浅色设置页整体效果、深色设置页 Providers/通用效果）。
- [ ] `pnpm check` 全绿，未触碰 WP-48 / WP-49 独占文件与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-53.md`。
