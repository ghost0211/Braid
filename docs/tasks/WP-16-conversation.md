# WP-16 会话视图

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | 前端 |
| 依赖 | WP-02、WP-15 |
| 预估 | 3 会话·天 |
| 分支 | `wp/16-conversation` |

## 目标
实现 [03-ui-design.md 4.3、4.4 节](../03-ui-design.md) 的会话头部与会话流，这是用户停留时间最长的界面。

## 负责范围
- `apps/desktop/src/features/conversation/**`
- `apps/desktop/src/stores/transcript.ts` 及其测试
- `apps/desktop/src/components/markdown/**`（Markdown 渲染器，其他 feature 可复用）

## 交付物
1. **transcript store**：
   - 纯函数 `reduce(state, envelope) -> state`，把事件折叠为 `TranscriptItem[]`（user、agent、reasoning、tool、file、plan、permission、error、notice、turnSeparator）。
   - 每任务缓存；首次打开时 `taskEvents(taskId, 0)` 分页加载，之后订阅 `onTaskEvent` 增量更新；检测 seq 断档时补拉。
   - 派生选择器：`latestPlan(taskId)`、`availableCommands(taskId)`、`pendingPermissions(taskId)`、`currentModel/Mode(taskId)`、`lastActivityText(taskId)`（看板用）。
2. **ConversationHeader**：标题双击重命名、Provider·模型胶囊（切换模型）、模式胶囊、FullAuto 红色标识、分支胶囊、停止、在编辑器打开、更多菜单（查看原始日志、删除）。
3. **ConversationView**：
   - 各条目组件，样式按 UI 文档表格。
   - 连续 ≥3 个读取 / 搜索类工具合并显示。
   - 命令输出终端样式，>20 行折叠。
   - 审批条目渲染 `features/approvals` 导出的 `ApprovalCard`（WP-18 实现，先用占位）。
   - 文件路径点击调用 `openRightPanel("files", {path})`，文件改动点击调用 `openRightPanel("changes", {path})`；Ctrl+点击调用 `workspaceOpenExternal`。
   - 轮次分隔显示耗时与 token。
4. **Markdown 渲染器**：GFM、Shiki 高亮（懒加载、按语言按需）、代码块复制、Mermaid 懒加载、长代码块折叠。
5. **虚拟滚动**：`@tanstack/react-virtual` 动态高度；自动跟随与"回到底部"浮钮；切换任务时恢复各自滚动位置。
6. 空态、加载骨架、启动中、已断开提示条。

## 验收标准
- [ ] reducer 单测：用 fixtures 中每个场景跑一遍，快照断言 transcript；乱序与重复 seq 被正确处理。
- [ ] `long.jsonl` 场景（约 5000 item）滚动无明显掉帧（DevTools Performance 截图存 handoff）。
- [ ] 流式输出时，用户上翻后不被拉回底部；回到底部按钮显示新内容计数。
- [ ] 切换任务 < 100ms 且恢复滚动位置。
- [ ] 视觉与 mockup 主界面会话区一致，截图存 handoff。

## 交接
`docs/handoff/WP-16.md`：TranscriptItem 类型说明、选择器清单、Markdown 组件用法。
