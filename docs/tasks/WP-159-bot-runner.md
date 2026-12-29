# WP-159 · Bot 调度、恢复与真实 Tauri 命令

W3 · 分支 `wp/159-bot-runner` · 前置 [WP-158](WP-158-bot-execution.md)。

将资料、记忆、执行、计划和配额组装为桌面端完整服务。读取 154、155、156、158 的交接，不依赖 React 已挂载。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `crates/braid-core/src/{lib.rs,core.rs,bot_runner.rs,bot_runner/**}`、`crates/braid-core/tests/bot_runner*.rs`。
- `apps/desktop/src-tauri/src/commands/{bots.rs,mod.rs}`、`apps/desktop/src-tauri/src/state.rs` 的启动恢复及关停。仅实现和注册 154 已冻结接口。
- 本包交接 `docs/handoff/WP-159.md` 与证据 `docs/handoff/assets/wp159-*`。

## 实现与下游接口

1. BraidCore 管理 BotRunner，调用 Store::bots、bot_context、bot_execution。Tauri 按现有 SSH 路由锁惯例校验，不跨模型运行长时间持锁。按技术方案 §3 实现所有命令，校验来源、项目、状态与版本。
2. 用户发起协调首轮。只有用户明确确认的计划可预留并运行 Worker。复核当天 Step 和 Token 限额、目标、版本与取消意图。用现有 Task 调度器、Broker 及事件流，按事务结算，聚合结果并支持显式验收。
3. 实现停止全部、按 Run 停止、超时和恢复。启动接在已有 recover_interrupted_tasks 之后，处理 lagged 和关停。记录可追溯但无正文的审计。禁止新增外部监听端口、自动调用 workflow_advance 或修改网关。

## 验收

1. 对应 154 的每个 invoke 都有注册与同名参数。用 mock 驱动真实 Rust 服务完成直接回答、拆分、删改、两项执行、部分失败、用户验收和归档恢复。
2. 双击、客户端超时重试、过期配置、计划被替换、并发确认取消、停用、并行上限和跨日超限均按预期。确认前零 Worker，每项最多一次启动。
3. 覆盖技术方案 §7 的故障点。重启仅补读，不隐式重发。等待审批不阻塞独立 Worker，退出无悬挂监听，停止全部保留普通会话。

专项运行 `cargo test -p braid-core`、`cargo test -p braid-desktop`，真实 Agent 用例标 `#[ignore]`。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
