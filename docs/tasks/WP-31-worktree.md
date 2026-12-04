# WP-31 worktree 隔离与合并

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust + 前端 |
| 依赖 | WP-23 |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/31-worktree` |

## 目标
实现 FR-PAR 系列：任务可在独立 git worktree 中运行，完成后合并、提交或丢弃。

## 负责范围
- `crates/braid-git/src/worktree.rs`（新增模块）
- `crates/braid-core/src/worktree.rs`（新增模块，与 SessionManager 的接入点在 handoff 中列出）
- 前端：`features/changes/WorktreeBar.tsx`（新增）、`features/composer` 中打开 worktree 开关的 feature flag
- `src-tauri/src/commands/worktree.rs`（新增）

## 交付物
1. braid-git：`worktree_add(repo, path, branch, base)`、`worktree_remove`、`worktree_list`、`merge_into(source_dir, branch, strategy: NoFf|Squash)`、`commit_all(dir, message)`、冲突检测。
2. core：`create_task` 时若 `use_worktree`，按 [02-architecture.md 8.2](../02-architecture.md) 创建 worktree，`task.cwd` 指向它；`worktree_merge` / `worktree_commit` / `worktree_discard`；归档任务时可选清理。
3. 同目录多个运行中非 worktree 任务时，发 `Notice` 提醒（FR-PAR-02）。
4. 前端：NewTaskView 开关可用；Changes 面板底部 WorktreeBar（合并到 X、提交、丢弃，均二次确认，冲突时显示冲突文件列表与"在编辑器中处理"）；会话头部分支胶囊显示 worktree 信息。
5. 设置：合并策略、提交信息模板、worktree 根目录。

## 验收标准
- [ ] 同一仓库 3 个 worktree 任务并行修改同一文件，各自 diff 互不污染。
- [ ] 合并无冲突时成功；有冲突时停在安全状态并正确提示，源工作区不被破坏。
- [ ] 丢弃后 worktree 目录与分支都被清理。
- [ ] 路径含中文与空格时正常。

## 交接
`docs/handoff/WP-31.md`。
