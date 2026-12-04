# WP-10 SQLite 持久化

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W1 |
| 类型 | Rust |
| 依赖 | WP-01 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/10-store` |

## 目标
实现 [02-architecture.md 第 7 节](../02-architecture.md) 的存储层，提供类型安全、可并发访问的仓储接口。

## 负责范围
`crates/braid-store/**`

## 交付物
1. 选型二选一并在 handoff 中说明理由：`rusqlite`（bundled）+ 专用写线程，或 `sqlx`（sqlite）。要求 Windows 下无需额外安装 SQLite。
2. `paths.rs`：数据目录解析（`directories` crate），支持环境变量 `BRAID_DATA_DIR` 覆盖（测试与多实例用）。
3. `migrations/0001_init.sql` 等，启动时自动迁移，记录 schema 版本。
4. `Store` 对外 API（async）：
   - workspaces：`list`、`get`、`insert`、`delete`、`update_settings`
   - tasks：`list(filter)`、`get`、`insert`、`update(patch)`、`delete`（级联 turns、events）
   - turns：`insert`、`finish`、`list_by_task`、`set_trees`
   - events：`append(task_id, Vec<(Option<TurnId>, TaskEvent, ts)>) -> Vec<TaskEventEnvelope>`，在事务中分配连续 seq 并更新 `tasks.last_event_seq`；`after(task_id, after_seq, limit)`
   - settings：`get() -> Settings`（缺省值合并）、`set(Settings)`
   - provider_configs：`get`、`set`
5. WAL 模式、`busy_timeout`、外键开启。

## 验收标准
- [ ] 单测覆盖全部 API，使用临时目录。
- [ ] 并发测试：10 个任务各追加 1000 条事件，seq 每任务连续无重复，总耗时在 debug 构建下 < 3s（记录实测值）。
- [ ] 删除任务后其 events、turns 无残留。
- [ ] 迁移可重复执行；旧版本库能升级。
- [ ] 路径含中文与空格的数据目录可正常工作。

## 交接
`docs/handoff/WP-10.md`：选型理由、性能实测、API 用法示例。
