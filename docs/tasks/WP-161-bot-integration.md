# WP-161 · 端到端联调、升级回退与发布核验

W4 · 分支 `wp/161-bot-integration` · 前置 [WP-159](WP-159-bot-runner.md)、[WP-160](WP-160-bot-shell.md)。

从包含 154–160 的集成提交开始。逐项验证发布门槛 B1–B6，输出具备复现步骤的结论。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `e2e/bots*.spec.ts`、`crates/braid-core/tests/bots_integration*.rs`、`fixtures/bots/integration/**`、`docs/research/bots-validation.md`。
- 不修改产品实现和契约。发现问题提供复现并交回归属包，在修复基线上复测。不改版本号，不发版。
- 本包交接 `docs/handoff/WP-161.md` 与证据 `docs/handoff/assets/wp161-*`。

## 实现与下游接口

1. 以派工计划 §1 的交接检查员案例跑两次，保留可重复的 Mock 数据。Playwright 验证界面，独立 Rust 集成测试验证真实存储与调度。明确区分 mock 结果和真实桌面联调结果。
2. 测试临时 0008 库升级、停用、关停、恢复和从一致备份回退。覆盖确认竞争、重启中断、重复投递、问卷、预算耗尽、清空记忆与越权反例。核对已有 Task、Workflow、定时、CLI/MCP 与网关回归。
3. 在验证记录列出基线、系统、命令、通过数、跳过原因、证据路径和阻塞。对照 B1–B6 写明能否发布。跨平台或 SSH 未实测时写明限制，不把模拟运行当成真机证据。

## 验收

1. 两次委托复用同一记忆，跨项目未泄漏，零重复派发、零越权与零假验收。部分结果可查，原会话能接管，旧数据可恢复。
2. 记录首次配置时间、手工复制次数、实际派发数、各项结果和验收证据。附窄屏、桌面、双语和异常状态截图，日志与截图均脱敏。
3. 交接提供每个风险项对应的复现或测试名，列清残留 Worktree 和清理方式。发布阻塞项未关闭时明确标为暂缓。

专项运行 `pnpm e2e bots`、`cargo test -p braid-core --test bots_integration`（与测试文件同名）及全量回归。真实 Agent 用例标 `#[ignore]`。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
