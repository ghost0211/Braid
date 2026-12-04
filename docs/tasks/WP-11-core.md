# WP-11 核心会话管理

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | Rust |
| 依赖 | WP-02、WP-10、WP-19 |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/11-core` |

## 目标
实现 Braid 的大脑：任务生命周期、事件总线、审批代理、Workspace 服务，并提供一个与 IPC 一一对应的 `BraidCore` 门面，让 WP-14 只做薄桥接。

## 负责范围
`crates/braid-core/**`，**除了** `provider.rs`、`error.rs`（WP-01 所有，只读）和 `process.rs`（WP-12 所有）。

## 交付物
1. **ProviderRegistry**：注册 `Arc<dyn Provider>`，缓存 probe 结果与模型列表（TTL 10 分钟，可强制刷新），状态变化广播。
2. **EventBus**：
   - 从所有 `EventSink` 汇集 `SinkMessage`。
   - Delta 合并：同一 item 的 `MessageDelta` / `ReasoningDelta` 在 40ms 窗口内拼接成一条。
   - 先 `Store::events.append` 得到 envelope，再通过 `tokio::sync::broadcast` 发给订阅者。
   - 根据事件驱动任务状态机（[02-architecture.md 4.2](../02-architecture.md)），状态变化写库并广播 `TaskUpdated`。
3. **SessionManager**：
   - `create_task(CreateTaskInput)`：写库 → 解析 cwd（M1 无 worktree，即 workspace 路径）→ `provider.start` → 发送首条提示。
   - `prompt`：创建 turn → `Git::snapshot` 记 baseline → `session.prompt`；`TurnCompleted` 时再 snapshot 记 end_tree，计算任务累计 `DiffStats` 并更新任务。
   - `cancel`、`set_model`、`set_mode`、`retry`、`delete`（先 shutdown 会话）。
   - 每任务一个会话，存于 `DashMap<TaskId, Box<dyn ProviderSession>>` 或等价结构。
   - 标题：收到 `TitleSuggested` 用之；否则首轮结束后取首条提示前 40 字。
   - 原始日志路径：`<data>/logs/raw/<taskId>.jsonl`。
4. **ApprovalBroker**：维护待审批列表；`ApprovalPolicy` 与"总是允许"记忆（按任务、按请求标题归一化）命中时自动响应并发出 `PermissionResolved{byPolicy:true}`；提供 `list_pending()`。
5. **WorkspaceService**：add（校验目录存在，识别 git）、list、remove、`search_files`（`ignore` crate 遍历，尊重 .gitignore，内存缓存 + 文件数上限 50k，模糊匹配返回前 N）、`open_external(editor|explorer|terminal)`。
6. **diff 服务**：`diff_task`、`diff_turn`、`diff_file`、`file_read`（路径校验在 cwd 内）。
7. **BraidCore 门面**：方法与 IPC 6.1 一一对应，以及 `subscribe() -> broadcast::Receiver<CoreEvent>`。

## 验收标准
- [ ] 用 mock provider 的集成测试：创建任务 → 事件落库 seq 连续 → 状态流转 Starting→Running→Idle；审批场景进入 AwaitingApproval 并在响应后继续；crash 场景进入 Failed，retry 后恢复。
- [ ] Delta 合并测试：100 条 delta 在 40ms 内到达只产生 ≤ 3 条落库事件，文本拼接正确。
- [ ] 策略测试：AutoEdit 下编辑类审批被自动通过，执行类仍进入待审批。
- [ ] 在临时 git 仓库中运行 tool-heavy 场景（mock 需真实写文件，可在测试里模拟）后 `diff_task` 返回正确文件列表。
- [ ] 路径越界（`..\`、绝对路径到 Workspace 外）请求返回 `invalid_path`。

## 交接
`docs/handoff/WP-11.md`：BraidCore API 清单、状态机实现说明、给 WP-14 的接入示例。
