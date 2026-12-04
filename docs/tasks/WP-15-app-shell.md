# WP-15 应用壳、设计系统、侧栏、命令面板

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W1 |
| 类型 | 前端 |
| 依赖 | WP-01（开发时用 WP-02 的 mockApi；WP-02 未合并前可先用空数据） |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/15-shell` |

## 目标
搭好 [03-ui-design.md](../03-ui-design.md) 第 2、4.1、4.2、4.12、5、6 节描述的整体框架，给其他前端工作包提供基础组件、布局插槽、全局 store 与命令/快捷键注册机制。

## 负责范围
- `apps/desktop/src/app/**`
- `apps/desktop/src/components/ui/**`
- `apps/desktop/src/styles/**`
- `apps/desktop/src/stores/tasks.ts`、`stores/ui.ts`、`stores/settings.ts`、`stores/providers.ts`、`stores/workspaces.ts`
- `apps/desktop/src/features/sidebar/**`、`features/palette/**`
- `apps/desktop/src/main.tsx`、`App.tsx`、`index.html`

## 交付物
1. **tokens.css**：深浅两套 token，`data-theme` 切换，`data-density` 控制行高。
2. **基础组件**（`components/ui/`，基于 Radix）：Button、IconButton、Tooltip、Popover、DropdownMenu、ContextMenu、Tabs、Dialog、Input、Textarea、Switch、Select、Kbd、Chip、StatusIcon（7 种任务状态）、ProviderDot、ResizablePanels、ScrollArea、Toast、EmptyState、Skeleton。
3. **应用布局**：自绘标题栏（Tauri 下调用窗口 API，web 下显示占位按钮）、三栏可拖拽布局、响应式规则、折叠快捷键。标题栏右侧挂载 `ApprovalBadge`（来自 approvals feature）。
4. **视图路由**（`stores/ui.ts` 中的状态即可，不引入路由库）：`main | newTask | board | review | settings | onboarding`，分别挂载对应 feature 的固定导出。
5. **右面板插槽**：Tabs（Changes、Plan、Files、Terminal、Info），挂载对应 feature 导出；Terminal tab 在 M3 前隐藏。
6. **ui store 对外 API**（其他 feature 依赖，签名需稳定）：
   ```ts
   selectTask(id: string): void
   setView(v: View): void
   openRightPanel(tab: RightTab, payload?: { path?: string; turnId?: string }): void
   toggleSidebar(): void; toggleRightPanel(): void
   ```
7. **数据 store**：tasks（列表、选中、订阅 `onTaskUpdated`）、providers、workspaces、settings（加载、保存、应用主题与密度）。
8. **侧栏**：新建按钮、筛选（文本 + Provider + 状态 + 显示归档）、置顶分组、按 Workspace 分组折叠、TaskRow 全部状态、悬浮操作、右键菜单（重命名、置顶、归档、在编辑器打开、删除确认）、底部看板 / 设置入口与 Provider 状态点。
9. **命令与快捷键注册**：`app/commands.ts` 提供 `registerCommand({id,title,keywords,shortcut,run})`；`app/shortcuts.ts` 统一监听；第 6 节快捷键中属于全局导航的全部实现。
10. **命令面板**：基于 cmdk，支持 `>`、`#`、`@` 前缀。
11. Workspace 切换器与"添加文件夹"（Tauri 下用 dialog 插件，web 下 prompt 输入路径）。

## 验收标准
- [ ] `pnpm dev:web` 下布局与 [mockup.html](../ui/mockup.html) 主界面一致（结构、尺寸、颜色 token），截图存 `docs/handoff/assets/WP-15-*.png`。
- [ ] 深浅主题、两种密度切换生效，刷新后保持。
- [ ] 侧栏能显示 mock 中所有状态，选中、筛选、置顶、归档、重命名可用。
- [ ] 第 6 节全局快捷键可用；命令面板能搜到任务和命令并执行。
- [ ] 窗口宽度 1100、800 时响应式规则生效。
- [ ] 组件单测：StatusIcon、TaskRow、命令注册与匹配。

## 交接
`docs/handoff/WP-15.md`：组件清单与用法、store API、注册命令的示例。
