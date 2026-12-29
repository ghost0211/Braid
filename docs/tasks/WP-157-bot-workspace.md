# WP-157 · 桌面 Bot 工作区和状态管理

W1 · 分支 `wp/157-bot-workspace` · 前置 [WP-154](WP-154-bot-contract.md)。

在 mockApi 下完成可独立挂载的 Bot 工作区，向 WP-160 提供稳定的入口和状态订阅。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `apps/desktop/src/features/bots/**`、`apps/desktop/src/stores/bots*.ts`、`apps/desktop/src/i18n/{zh-CN.ts,en.ts}` 内的工作区文案。
- 不改 AppShell、全局导航、IPC、其他业务 store。使用独立组件测试挂载，导航由 160 集成。
- 本包交接 `docs/handoff/WP-157.md` 与证据 `docs/handoff/assets/wp157-*`。

## 实现与下游接口

1. 导出 BotsView、BotEditorDialog、可复用的 Bot 列表和 useBotsStore。约定 botId、runId、onOpenTask、onSelectBot 等选择/导航接口。提供加载摘要、去重刷新、选中 Run 和停止全部的方法。
2. 按技术方案 §3 做聊天、任务、记忆、设置。支持创建、编辑、禁用、归档和恢复，显式选择项目和目标。提供“交接检查员”预填示例，避免写死 Provider。加载正文时显示接收方和隐私提示。
3. 显示确认前后差异、按项修订、限额和风险、取消进度、验收状态和原会话入口。失败保留草稿，发送超时保留 requestId。交接给 160 组件类型、摘要选择器和刷新规则。

## 验收

1. 测试从空态到两次委托，答案直接展示，确认前无执行项，计划可删改并防双击，拒答、部分失败、取消和待核实可理解。
2. 覆盖过期 revision、快速切换 Bot、过期响应、记忆冲突与停用。草稿不跨 Bot，清空需明确操作。
3. 中英文、浅深色、720px、Tab 与焦点返回符合 UI 规范，颜色用现有 token，i18n 测试通过。

使用 `pnpm dev:web` 的 mockApi 与 `pnpm --filter @braid/desktop test`，交接组件测试证据。完整浏览器路径由 160/161 补验。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
