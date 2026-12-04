# WP-34 会话恢复、崩溃恢复、并发上限

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust |
| 依赖 | WP-23 |
| 预估 | 2 会话·天 |
| 分支 | `wp/34-resume` |

## 目标
实现 FR-TSK-09、FR-TSK-10、FR-PRV-07：应用重启、进程崩溃、空闲回收后会话可继续，且并发可控。

## 负责范围
`crates/braid-core/src/lifecycle.rs`、`crates/braid-core/src/scheduler.rs`（新增），以及 SessionManager 中与恢复相关的接入（在 handoff 中列出改动点）。

## 交付物
1. **启动恢复**：应用启动时把上次处于 Running / Starting / AwaitingApproval 的任务标记为 Disconnected，并插入 Notice"应用重启，上一轮可能未完成"。
2. **懒恢复**：Disconnected 任务收到 prompt 时，`provider.resume(provider_session_id)`；Provider 不支持恢复时新建会话并在首条提示前注入简短上下文摘要（最近 N 条消息），同时提示用户。
3. **崩溃恢复**：会话进程意外退出时，若处于空闲直接 Disconnected；若在运行中标记 Failed 并提供 retry；连续崩溃 3 次停止自动重试。
4. **空闲回收**：超过设置的分钟数无活动则 shutdown 会话进入 Disconnected。
5. **并发调度**：全局与每 Provider 上限，超出时任务进入排队（复用 Starting 状态 + Notice"排队中，前面还有 N 个"）。

## 验收标准
- [ ] 运行中强制结束 Braid 进程，重启后任务为 Disconnected，发送消息后 agy 与 Codex 均能接着上下文继续。
- [ ] 手动结束 agent 进程，任务状态与提示正确，retry 可恢复。
- [ ] 上限设为 2 时启动 4 个任务，后 2 个排队并按序启动。

## 交接
`docs/handoff/WP-34.md`。
