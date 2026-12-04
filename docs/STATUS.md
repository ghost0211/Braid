# Braid 进度看板

> 由合并者（用户或协调会话）统一更新，开发会话不要修改本文件。
> 状态：未开始 / 进行中 / 待合并 / 已合并 / 阻塞

## 当前阶段
W0、W1 已合并（2026-12-04）。W2 已合并 5 个（WP-11、WP-13、WP-17、WP-20、WP-21），剩余 WP-16 进行中；WP-14 上游已就绪，可提前启动。

W2 合并集成记录：`apps/desktop/src/app/bootstrap.ts` 接入 WP-21 导出的 `shouldShowOnboarding()`；WP-20 显式声明已在锁文件中的 `@codemirror/language` 与 `@lezer/highlight`；五个分支全部零冲突合入。

SP-01 结论已同步：ADR-001 改为默认共享进程池；WP-12、WP-13 任务卡按实测修订。

## 工作包状态

| WP | 名称 | 波次 | 状态 | 会话 / 分支 | 备注 |
|---|---|---|---|---|---|
| WP-00 | 工程脚手架与骨架占位 | W0 | 已合并 | wp/00-01-foundation | |
| WP-01 | 领域模型与接口契约 | W0 | 已合并 | wp/00-01-foundation | 契约 v1 冻结 |
| SP-01 | agy ACP 侦察 | W0 | 已合并 | sp/01-agy-acp | 未登录报错样本待 WP-13 补测 |
| WP-02 | Mock Provider、fixtures、mockApi | W1 | 已合并 | wp/02-mock | |
| WP-10 | SQLite 持久化 | W1 | 已合并 | wp/10-store | rusqlite bundled |
| WP-12 | 通用 ACP 客户端与共享进程池 | W1 | 已合并 | wp/12-acp | 自写 ACP 类型，参考 schema v1.22.0 |
| WP-15 | 应用壳、设计系统、侧栏、命令面板 | W1 | 已合并 | wp/15-shell | |
| WP-19 | git 状态、轮次快照与 diff | W1 | 已合并 | wp/19-git | |
| WP-11 | 核心会话管理 | W2 | 已合并 | wp/11-core | BraidCore 门面、40ms delta 合并、路径安全校验 |
| WP-13 | agy Provider | W2 | 已合并 | wp/13-agy | 真机 5 项测试通过（含共享池与 FullAuto 隔离），agy 1.5.24 |
| WP-16 | 会话视图 | W2 | 进行中 | wp/16-conversation | |
| WP-17 | 输入框与新建任务页 | W2 | 已合并 | wp/17-composer | 暂用 transcript-shim，待 WP-16 合并后替换 |
| WP-20 | 右面板 | W2 | 已合并 | wp/20-panels | CodeViewer/DiffViewer 封装完成，暂用 transcript-shim 待 WP-16 合并后替换 |
| WP-21 | 设置与首次启动引导 | W2 | 已合并 | wp/21-settings | shouldShowOnboarding 已接入 bootstrap |
| WP-14 | Tauri 桥接与真实 API | W3 | 未开始 | wp/14-bridge | 上游已就绪，worktree 已备好可提前开 |
| WP-18 | 审批 | W3 | 未开始 | | |
| WP-23 | M1 联调与验收 | W4 | 未开始 | | |
| WP-30 | Codex Provider | W5 | 未开始 | | |
| WP-31 | worktree 隔离与合并 | W5 | 未开始 | | |
| WP-32 | 看板、全局状态、通知、搜索 | W5 | 未开始 | | |
| WP-33 | 配额与用量 | W5 | 未开始 | | |
| WP-34 | 会话恢复、崩溃恢复、并发上限 | W5 | 未开始 | | |
| WP-35 | 全屏审阅与按文件回滚 | W5 | 未开始 | | |
| WP-40 | Claude Code 与通用 ACP | W6 | 未开始 | | |
| WP-41 | 集成终端 | W6 | 未开始 | | |
| WP-42 | 转交与 fork | W6 | 未开始 | | |
| WP-43 | 产物面板 | W6 | 未开始 | | |
| WP-50 | 打包、签名、自动更新 | W7 | 未开始 | | |
| WP-51 | E2E 与性能 | W7 | 未开始 | | |
| WP-52 | 多语言、无障碍、macOS | W7 | 未开始 | | |

## Backlog
（联调中发现、暂不处理的问题）
- WP-15 的临时演示数据 `app/dev-fixtures.ts` 与 `app/DemoPanels.tsx` 在 WP-16、WP-20 合并后删除。
- WP-17 的 `features/composer/transcript-shim.ts`（以及 WP-20 的同名 shim）在 WP-16 合并后替换为 `stores/transcript.ts` 正式 hook。
- WP-21 提出的 `provider_config_get/set`、`diagnostics_paths/open_dir/export` 属于契约兼容追加，由 WP-14 实现并记 CHANGELOG。
- WP-13 未登录态精确错误码待在干净未登录环境中补测一次并固化。
- WP-12 的 Unix/macOS 子进程回收只做了编译支持，待 WP-52 实机验证。
