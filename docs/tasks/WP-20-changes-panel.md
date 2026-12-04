# WP-20 右面板 Changes / Plan / Files / Info

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | 前端 |
| 依赖 | WP-02、WP-15 |
| 预估 | 2 会话·天 |
| 分支 | `wp/20-panels` |

## 目标
实现 [03-ui-design.md 4.6 节](../03-ui-design.md) 右面板的 Changes、Plan、Files、Info 四个 tab。

## 负责范围
- `apps/desktop/src/features/changes/**`（`ReviewView` 保持占位，WP-35 实现）
- `apps/desktop/src/features/plan/**`
- `apps/desktop/src/components/code/**`（CodeMirror 封装：只读查看器、diff 视图，供其他 feature 复用）

## 交付物
1. **CodeMirror 封装**：`<CodeViewer path text />`（按扩展名懒加载语言）、`<DiffViewer old new mode="unified|split" />`（@codemirror/merge），主题跟随 token。
2. **ChangesPanel**：
   - 范围切换：整个任务 / 第 N 轮（轮次列表来自 transcript store 的 turn 分隔）。
   - 汇总行、文件列表（状态字母着色、行数）、选中文件下方 diff。
   - 响应 `openRightPanel("changes", {path})` 自动选中该文件。
   - 文件行悬浮：在编辑器打开。回滚按钮先隐藏（WP-35）。
   - 任务 `TurnCompleted` 或 `FileChanged` 后自动刷新（节流 1s）。
   - 二进制、超大文件的降级展示。
3. **PlanPanel**：显示 `latestPlan`，空态"本任务还没有计划"。
4. **FilesPanel**：调用 `fileRead`，`CodeViewer` 展示，顶部路径面包屑与"在编辑器打开"。
5. **InfoPanel**：Provider、模型、会话 ID、cwd、创建时间、累计 token、原始日志路径（可复制、可在资源管理器中定位）。

## 验收标准
- [ ] mock `tool-heavy` 场景下 Changes 显示 3 个文件，diff 正确，统一 / 并排切换可用。
- [ ] 从会话中点击文件改动能联动选中。
- [ ] 1 万行文件 diff 打开 < 500ms（记录实测）。
- [ ] 深浅主题下 diff 颜色正确。

## 交接
`docs/handoff/WP-20.md`：CodeViewer / DiffViewer 用法。
