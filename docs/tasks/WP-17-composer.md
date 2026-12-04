# WP-17 输入框与新建任务页

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | 前端 |
| 依赖 | WP-02、WP-15 |
| 预估 | 2 会话·天 |
| 分支 | `wp/17-composer` |

## 目标
实现 [03-ui-design.md 4.5、4.7 节](../03-ui-design.md) 的 Composer 与新建任务首页。

## 负责范围
- `apps/desktop/src/features/composer/**`
- `apps/desktop/src/stores/drafts.ts`、`stores/queue.ts`

## 交付物
1. **Composer**：
   - 自适应高度 textarea（1–12 行），Enter / Shift+Enter 行为读取设置。
   - `@` 文件搜索浮层（调用 `workspaceSearchFiles`，防抖 80ms），选中后在文本中插入 `@相对路径`；发送时解析为 `FileRef` 内容块。
   - `/` 命令浮层，数据来自 transcript store 的 `availableCommands`（只读使用）。
   - 附件芯片：粘贴 / 拖入图片转为 `Image` 块（仅当 Provider capabilities.images 为 true，否则提示不支持）。
   - 底栏选择器：Provider（仅新任务）、模型 + 强度（来自 `providerModels`）、审批策略。
   - 运行中：发送按钮变停止；Enter 入队。队列条显示、编辑、删除；任务回到 Idle 时自动发送队首。
   - 每任务草稿（drafts store，持久化到 localStorage）。
   - Ctrl+L 聚焦。
2. **NewTaskView**：
   - 居中大输入框、标题、Provider 分段按钮（未安装 / 未登录置灰并 tooltip 原因）、Workspace 选择器、最近 Workspace。
   - 「独立 worktree」开关：M1 隐藏（feature flag），M2 由 WP-31 打开。
   - Enter 创建并跳转；Ctrl+Enter 创建后清空并留在本页。
   - 默认值来自设置与 Workspace 默认。

## 验收标准
- [ ] mock 下能新建任务并看到事件回放；Ctrl+Enter 连续建 3 个任务。
- [ ] @ 搜索、/ 命令、图片粘贴、队列在 mock 下可用。
- [ ] 切换任务草稿不丢失，刷新后仍在。
- [ ] 不支持图片的 Provider 粘贴图片时有明确提示。
- [ ] 单测：发送内容解析（文本 + @ 引用 + 图片）、队列行为。

## 交接
`docs/handoff/WP-17.md`：组件 props、队列与草稿 store API。
