# WP-155 · Bot 持久化与原子预留

W1 · 分支 `wp/155-bot-store` · 前置 [WP-154](WP-154-bot-contract.md)。

向执行层提供能抵抗重复操作和重启的事务接口。数据库只记录配置、关联和执行证据。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `crates/braid-store/migrations/<下一序号>_bots.sql`、`crates/braid-store/src/{db.rs,lib.rs,bots.rs,bots/**,tests.rs}`、`crates/braid-store/tests/bots*.rs`。
- 不改既有迁移、核心库、协议或文件记忆。
- 本包交接 `docs/handoff/WP-155.md` 与证据 `docs/handoff/assets/wp155-*`。

## 实现与下游接口

1. 按技术方案 §2 在 db.rs 注册迁移，增加 Store::bots()。配置保存和状态变化使用修订号。保留失效项目与已删 Task 的历史语义。
2. 提供创建或复用请求、确认并预留整批、单项抢占启动、设置取消意图、按 seq 推进、结算用量、验收、分页、恢复扫描和审计查询。写清可重试条件、并发失败与唯一约束的对应关系。
3. 确认事务同时核对计划版本、配额和活动状态，写入冻结配置、分项及预分配 ID。支持跨日重算和未启动释放。提供独立于运行时的测试时钟输入。交接附实际 Rust 签名，供 158/159 使用。

## 验收

1. 临时 0008 库含项目、任务、定时和历史数据，升级后逐项校验。空库重开、重复迁移、事务中途报错均不损坏已有数据。
2. 并发相同请求、不同请求争同 Bot、双确认、取消抢占、重复结算各自只有一次生效。重复请求内容冲突可区分。
3. 跨日、未知用量、取消释放、同毫秒分页和断链历史有测试。日志和审计不含提示或记忆原文。

专项运行 `cargo test -p braid-store`，记录迁移前后版本及关键索引。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
