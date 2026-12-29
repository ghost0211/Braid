# WP-160 · 桌面入口、任务跳转与统一待办

W2 · 分支 `wp/160-bot-shell` · 前置 [WP-157](WP-157-bot-workspace.md)。

与 158 并行在 mock 下接入工作区。待 159 的真实命令可用后再集成到用户可见主线。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `apps/desktop/src/app/{AppShell.tsx,bootstrap.ts,actions.ts,commands.ts,app-shell-polish.css}`、`apps/desktop/src/stores/ui.ts`、`apps/desktop/src/features/sidebar/Sidebar.tsx`、`apps/desktop/src/features/approvals/**`。
- `apps/desktop/src/features/bot-shell/**`、上述模块同目录对应测试、`apps/desktop/src/i18n/{zh-CN.ts,en.ts,search-keywords.ts}` 的导航和待办词条。157 已完成的组件与 hooks 作为输入。
- 本包交接 `docs/handoff/WP-160.md` 与证据 `docs/handoff/assets/wp160-*`。

## 实现与下游接口

1. 任务侧栏增加可折叠“我的 Bots”和新建入口，显示运行状态和待处理数。按 157 的接口挂载工作区，支持指定 Bot 与 Run、跳转原任务和返回。空态不挤占原有项目区。
2. 全局收件箱聚合计划、待验收和原审批/问卷，避免同一请求多次提示。保持原快捷键语义，审批快捷键不得顺带批准整批计划。提供明确标注作用范围的“停止全部 Bot”。
3. 复用现有事件与 157 的刷新入口，活动时合并刷新，聚焦补查，卸载清理。入口和待办数据只读摘要。使用 token、双语文案和可访问标签。

## 验收

1. 在 pnpm dev:web 从侧栏创建 Bot、确认计划、处理问卷、跳转 Task/Diff、回到原 Run 并验收。验证刷新、切换和失效 Task 的退路。
2. 一项审批只出现一次，待办数与列表一致。重复事件、休眠恢复及服务报错不产生轮询泄漏，普通项目、自由聊天与原收件箱仍可用。
3. 留下 720px 和桌面宽屏、暗亮、双语截图及纯键盘走查结果。

专项执行 `pnpm --filter @braid/desktop test` 和 mock 浏览器走查。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
