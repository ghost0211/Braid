# WP-32 看板、全局状态、通知、搜索

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust + 前端 |
| 依赖 | WP-23 |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/32-board` |

## 目标
实现 FR-BRD 系列看板、FR-APR-05 系统通知、FR-TSK-12 全局搜索。

## 负责范围
- `apps/desktop/src/features/board/**`
- `apps/desktop/src/features/notifications/**`（新增）
- `crates/braid-store/src/search.rs`（新增，SQLite FTS5）与对应 migration
- `src-tauri/src/commands/search.rs`（新增）

## 交付物
1. **BoardView**：按 [03-ui-design.md 4.8](../03-ui-design.md)；列视图与紧凑表格视图；Workspace、Provider 筛选；卡片上停止、审批（复用 `ApprovalCard` 的紧凑变体）、打开。最新进度文本来自 transcript store 的 `lastActivityText`，未加载的任务由后端在 `Task` 中补一个 `lastActivity` 字段（契约兼容追加）。
2. **系统通知**：任务完成、需审批、失败时，窗口未聚焦则发通知；点击聚焦并打开任务；设置中可按类型关闭。
3. **全局搜索**：事件文本写入 FTS5 索引（消息、用户输入、标题）；命令面板 `#` 前缀下支持内容搜索并跳转到对应消息。
4. 快捷键 Ctrl+Shift+B。

## 验收标准
- [ ] mock 下看板正确反映所有状态，状态变化实时移动卡片。
- [ ] 通知点击可跳转到任务。
- [ ] 1 万条消息中搜索 < 100ms。

## 交接
`docs/handoff/WP-32.md`。
