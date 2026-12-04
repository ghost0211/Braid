# WP-42 转交与 fork

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / W6 |
| 类型 | Rust + 前端 |
| 依赖 | WP-30、WP-31 |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/42-handoff` |

## 目标
FR-HND-01 转交、FR-TSK-11 fork。

## 负责范围
`crates/braid-core/src/handoff.rs`（新增）、`apps/desktop/src/features/handoff/**`（新增）、对应 commands。

## 交付物
1. **转交**：会话头部"更多 → 转交给…"，选择目标 Provider / 模型，可编辑自动生成的交接说明后创建新任务：
   - 交接说明模板：原任务目标（首条提示）、已完成事项（最后一次计划与最后一条 agent 消息摘要）、改动文件列表与精简 diff（超过阈值只给文件列表）、用户补充说明。
   - 默认复用原任务 cwd / worktree（可选新建 worktree 基于当前改动）。
   - 新旧任务互相显示"转交自 / 已转交至"链接。
2. **fork**：在某轮分隔处"从此处 fork"，Provider 原生支持 fork 时使用原生能力，否则以该轮前的对话摘要新建会话。
3. 契约追加：`Task.parent { taskId, kind: "handoff"|"fork", turnId? }`（兼容变更，记录 CHANGELOG）。

## 验收标准
- [ ] agy 任务转交给 Codex 后，Codex 能基于交接说明继续工作并看到同一 worktree 的改动。
- [ ] fork 后原任务不受影响。

## 交接
`docs/handoff/WP-42.md`。
