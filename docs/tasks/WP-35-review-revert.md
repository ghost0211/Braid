# WP-35 全屏审阅与按文件回滚

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust + 前端 |
| 依赖 | WP-23 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/35-review` |

## 目标
实现 FR-DIF-04、FR-DIF-05。

## 负责范围
- `apps/desktop/src/features/changes/ReviewView.tsx` 及 `features/changes/review/**`
- `file_revert` command 的 core 与 bridge 实现（在 handoff 中列出改动点）

## 交付物
1. **ReviewView**：左侧文件树（按目录折叠，显示状态与行数），右侧大尺寸 diff；J/K 切文件，`[`/`]` 切轮次范围；顶部"整个任务 / 第 N 轮"；Esc 返回主界面。
2. **回滚**：文件行与 ReviewView 中提供"回滚此文件"，二次确认弹窗显示将丢失的改动行数；调用 `file_revert`（core 用任务首轮 baseline_tree + `Git::restore_file`）；运行中的任务禁止回滚。
3. 回滚后发出 `Notice` 事件记录在会话中。

## 验收标准
- [ ] 回滚新增文件会删除它，回滚修改文件恢复原内容，diff 列表同步刷新。
- [ ] 键盘可完成全部审阅操作。

## 交接
`docs/handoff/WP-35.md`。
