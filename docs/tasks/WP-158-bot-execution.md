# WP-158 · 托管 Task 执行与结果判定

W2 · 分支 `wp/158-bot-execution` · 前置 [WP-155](WP-155-bot-store.md)、[WP-156](WP-156-bot-context.md)。

封装一个已预留 Step 的执行。向 WP-159 提供可取消、可核对的首轮调用，避免再造 Provider 进程管理。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `crates/braid-core/src/{lib.rs,bot_execution.rs,bot_execution/**,session.rs,worktree.rs,event_bus.rs,lifecycle.rs,scheduler.rs}`，只改托管首轮需要的路径。
- `crates/braid-core/tests/bot_execution*.rs`、`fixtures/bots/execution/**`。不改共享 DTO、协作流、定时器或外部命令注册。
- 本包交接 `docs/handoff/WP-158.md` 与证据 `docs/handoff/assets/wp158-*`。

## 实现与下游接口

1. 在 SessionManager 内复用 create_task 的公共逻辑。给核心库增加内部预分配 ID 路径，普通调用保持原样。启动前匹配已预留记录，锁定首轮 ID，按技术方案 §4、§6 核对目标和启动资格。
2. 协调与 Worker 使用独立 Git Worktree、固定 baseCommit、Ask 和不含附加目录的 SessionSpec。禁止从配置静默复制额外文件。主机不匹配、基线不存在或准备失败时关闭派发，不回退原目录。真实仓库不用于自动测试。
3. 提供运行、按回合取消、判断是否仍在运行、提取持久化结果的接口。按实际 taskId/turnId 过滤，处理审批、问卷、未落盘 Diff、延迟和丢事件。阻止托管首轮隐式重试。向 159 交付调用时序及错误分类。

## 验收

1. 临时 Git 仓库验证相同基线、不同分支和目录、主目录不变。用录制/模拟传输覆盖 SSH 错配、空格中文及断线。检查附加路径、复制和默认 FullAuto 均未透传。
2. 在排队、准备中、待审批和运行中请求取消，确认无后来复活。旧取消请求不得误伤同任务后续回合、普通任务或共享进程内的其他任务。
3. 逐项测试所有 StopReason、空答复、Task 消失、重放、重复启动、DB 插入失败、恢复读取与未知状态。无证据不标通过。普通 create_task、重试、队列和 Worktree 回归通过。

专项运行 `cargo test -p braid-core`。使用 mock 与临时目录，真实 Agent 用例标 `#[ignore]`。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
