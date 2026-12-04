# WP-18 审批卡片、收件箱、策略

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W3 |
| 类型 | 前端 |
| 依赖 | WP-16 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/18-approvals` |

## 目标
实现 [03-ui-design.md 4.4（审批条目）、4.9 节](../03-ui-design.md) 与 FR-APR 系列需求。

## 负责范围
- `apps/desktop/src/features/approvals/**`
- `apps/desktop/src/stores/approvals.ts`

## 交付物
1. **ApprovalCard**（由会话视图嵌入）：标题、详情（命令用等宽块；有 diff 时显示 +/- 摘要与"查看 diff"）、按 agent 给出的 options 渲染按钮，按钮上显示快捷键提示；已处理后折叠为一行"已允许（总是）/已拒绝 · 由策略自动"。
2. **键盘**：当前任务有待审批时自动滚动并聚焦最早一条；聚焦时 Y / A / N 映射到 AllowOnce / AllowAlways / RejectOnce（若 agent 未提供对应 option 则该键无效）。
3. **approvals store**：全局待审批列表，启动时 `approvalListPending`，之后由 `onTaskEvent` 的 `PermissionRequested` / `PermissionResolved` 增量维护。
4. **ApprovalBadge**（挂在标题栏）：显示数量，点击打开 **ApprovalInbox** 浮层，支持上下键与 Y/A/N。
5. 窗口内 toast：新审批到来且不在该任务时提示（使用 WP-15 的 Toast）。

## 验收标准
- [ ] mock `permission` 场景下卡片显示、按钮与键盘均可用，处理后回放继续。
- [ ] 两个任务同时待审批时收件箱显示 2 条，处理一条后计数变 1。
- [ ] 策略自动通过的审批以折叠行展示且标注"策略自动"。
- [ ] 单测：store 增量维护、快捷键映射。

## 交接
`docs/handoff/WP-18.md`：如需 WP-14 提供的 command。
