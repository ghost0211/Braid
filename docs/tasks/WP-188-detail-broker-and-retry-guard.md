# WP-188 · 委托详情实时 Broker 兼容与首次陈旧加载退避保护

W4 · 分支 `wp/188-detail-broker-and-retry-guard` · 基于 `main`（`29a8551`）。

修复 Astra 第十一轮复审发现的实时审批/提问同版本详情误判（**P2-29**）与首次详情加载持续收到陈旧快照绕过退避死循环（**P1-05**）两项缺陷。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限持久化版本判定/实时 Broker 叠加工具、`BotsState` 与初始状态中的 `runDetailStaleRejectedFingerprintById`、`applyRunSnapshot`、`loadRuns`、`loadRunDetail` 及底部选择器；严禁触碰 `clearInternalTracking`、记忆时钟/核实相关函数、`fetchSummariesInternal`、`loadBotDetail`、`loadMemory`、`saveMemory`）
- `apps/desktop/src/features/bots/BotChatTab.tsx`
- `apps/desktop/src/features/bots/BotRunsTab.tsx`
- `apps/desktop/src/features/bots/BotsView.tsx`
- `apps/desktop/src/stores/bots.test.ts`（P2-29 与 P1-05 Store 永久回归测试）
- `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx`（新建：P2-29 与 P1-05 真实组件永久回归测试）
- 本包任务卡 `docs/tasks/WP-188-detail-broker-and-retry-guard.md` 与交接 `docs/handoff/WP-188.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`apps/desktop/src/features/bots/bots.test.tsx`、`apps/desktop/src/features/bot-shell/sync.ts`、`apps/desktop/src/features/bot-shell/sync.test.ts`、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 问题根因

1. **P2-29（包含实时审批或提问的同版本详情被误判为旧快照）**：
   - Rust 侧 `BotRunner::bot_list`（`crates/braid-core/src/bot_runner/runner.rs:376-455`）会在步骤持久化落库之前，用内存态 `ApprovalBroker` / `QuestionBroker` 实时叠加活跃委托的 `summary.pending_actions`、`summary.pending_count`、`summary.pending_kind` 以及 `summary.current_run.{pending_count, pending_kind}`。
   - 同时 `bot_run_get` 返回 SQLite 中的持久化 `BotRun`，其 `revision`、`status`、`updatedAt`、`stepCount`、`completedStepCount`、`acceptedAt`、`taskIds`、`activeTaskIds` 完全一致，仅步骤状态仍为 `running`（因此 `buildRunSummaryFromRun(run)` 算出 `pendingCount = 0, pendingKind = undefined`）。
   - `isCachedRunStale` 与 `loadRunDetail` 将实时 `pendingCount`/`pendingKind` 差异误判为陈旧快照而拒收合法详情；且 `applyRunSnapshot` / `loadRuns` 回写同版本活跃摘要时会反向覆盖实时 Broker 计数。
2. **P1-05（首次加载详情时连续收到不满足摘要的响应会绕过重试退避）**：
   - 当 `runsById[id]` 为空且 `botRunGet` 在首次请求与单次内联补拉（`staleReprobeDepth >= 1`）均返回陈旧快照时，Store 仅将 `runLoadingById[id]` 清为 `false` 而不记录任何陈旧拒收状态或错误。
   - `BotChatTab`、`BotRunsTab` 与 `BotsView` 的自动水合 `useEffect` 监听 `runLoadingById`，在 `loading` 清零后立即重发首次加载并再次获得内联补拉机会，50ms 内形成紧密重拉死循环（13+ 次请求）。

## 实现要求

1. **区分持久化 Run 版本新鲜度与实时 Broker 待办叠加（P2-29）**：
   - 在 `apps/desktop/src/stores/bots.ts` 中新增 `isPersistedRunSummaryBehind` 与 `preserveLiveBrokerPending`，并提取共享 `pickFresherRunSummary`。
   - 对活跃委托（`isBotRunActiveStatus(summaryRun.status)`），当 `revision`、`status`、`updatedAt`、`stepCount`、`completedStepCount`、`acceptedAt`、`taskIds`、`activeTaskIds` 全部一致、仅 `pendingCount`/`pendingKind` 存在差异时，`isCachedRunStale` 与 `loadRunDetail` 均不再判陈旧或拒收；继续严格校验更高 `revision`、同版本更新的 `updatedAt`、状态变化、步骤与任务列表变化、已退出 `currentRun`、终态约束，以及非活跃委托（如 `review`）的 `pendingCount`/`pendingKind` 漂移。
   - 在 `applyRunSnapshot` 与 `loadRuns` 对账中，同 runId、同 `revision` 的活跃快照回写 `summaries[].currentRun` 与 `runsPagesByBot` 时保留已有的实时 Broker `pendingCount`/`pendingKind`（并保持 `summary.pendingActions`/`pendingCount`/`pendingKind` 不变）；进入更高 `revision` 或非活跃/终态时正常采用持久化计数，同时严格保留 WP-186 单调对账与 `reset` 分页边界。
2. **按权威指纹记录陈旧拒收状态并接入有界退避与手动重试（P1-05）**：
   - 在 `BotsState` 新增 `runDetailStaleRejectedFingerprintById: Record<BotRunId, string | undefined>`（初始化 `{}` 并在 `reset()` 中清空），并导出纯选择器 `selectAuthoritativeRunFingerprint(state, runId)`（跨 `summaries[].currentRun` 与 `runsPagesByBot[*].items` 取最新 `(revision, updatedAt)` 摘要计算指纹，缺失返回 `"exited"`）与 `selectIsRunDetailStaleRejected(state, runId)`。
   - 在 `loadRunDetail` 中：
     - 后台同指纹并发请求复用在途后台请求（不合并手动请求或新指纹请求，且不破坏 WP-183 手动后被后台取代的收敛路径）。
     - 手动重试（`!isBackground`）启动时清除 `runDetailStaleRejectedFingerprintById[runId]`。
     - 收到 `!satisfiesSummary` 时：若 `reprobeDepth < 1` 且尚未在当前权威指纹下被标记为陈旧拒收，在不闪烁 `runLoadingById = false` 的前提下执行至多 1 次内联补拉；否则原子清零 `runLoadingById` / `runLoadingTargetFingerprintById` 并写入 `runDetailStaleRejectedFingerprintById[runId] = rejectedFp`（保持 `runErrorById` 不变以兼容 `sync.ts` 第 2 次退避的摘要对账），使后台退避每拍仅发 1 次请求。
     - 成功应用快照（`applyRunSnapshot` 与 `loadRunDetail` 成功分支）时清除 `runDetailStaleRejectedFingerprintById[run.id]`；当摘要/历史指纹推进到新版本时 `selectIsRunDetailStaleRejected` 自动转 `false` 解除阻塞。
   - 在 `BotChatTab.tsx`、`BotRunsTab.tsx` 与 `BotsView.tsx` 的自动水合 `useEffect` 中统一读取实时 store 状态，命中 `runsById`、`runLoadingById`、`runErrorById`、`runDetailRetryExhaustedById` 或 `selectIsRunDetailStaleRejected` 任一条件时跳过自动重拉；在 `!selectedRun && !loading` 且命中陈旧拒收/退避耗尽时，`BotChatTab` 占位卡片与 `BotRunsTab` 空详情态均展示可手动点击的“重试刷新详情”恢复按钮。

## 验收标准

1. 临时应用 `/tmp/braid-review-29a8551/detail.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT188" --silent=false)` — 全部 9 项（`approval`、`question`、`plain`、`stale`、`staleOnce`、`storeOnly`、`runsApproval`、`runsStale`、`runsPlain`）100% 通过，`calls <= 3`，Broker 用例 `pending === 1`，并干净回滚。
2. 临时应用 `/tmp/braid-review-29a8551/prior.patch`（68 项）与 `navigation.patch`（6 项）100% 通过并干净回滚，确认 `git diff apps/desktop/src/features/bots/bots.test.tsx apps/desktop/src/features/bot-shell/sync.test.ts` 为空。
3. 在 `apps/desktop/src/stores/bots.test.ts` 与新文件 `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx` 固化 P2-29 与 P1-05 永久回归测试，所有改动/新增 TS/TSX 文件通过 `pnpm exec biome ci`（0 errors、0 warnings）。
4. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp188-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp188-target` 退出码 `0`，worktree 内零 `target/` 目录且临时目录已清理。
5. 完成本任务卡与 `docs/handoff/WP-188.md`，在分支 `wp/188-detail-broker-and-retry-guard` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
