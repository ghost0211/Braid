# WP-192 · stopAll 已打开计划确认守卫

W4 · 分支 `wp/192-stopall-plan-confirm-guard` · 基于 `main`（`d82f28c`）。

修复 Astra 第十三轮复审发现的 **P2-33**：当一个 `plan` 委托已缓存在 `runsById[id]` 且处于 `awaitingPlan` 状态并完整呈现“待确认执行计划”卡片后，用户点击“停止全部 Bot”（`stopAll()`），即便 `botStopAll()` 的停止报告已权威确认该委托进入终态 `cancelled`，在停止后的 `botRunGet` 或 `botList` 尚未完成或失败（`slowDetail`、`errorDetail`、`listError`、`slowList`）期间，Chat 页、Runs 历史页、`BotPlanConfirmCard` 与 `confirmPlan()` 仍将旧缓存视为可操作，允许继续点击“确认并派发”并发出无效的 `botPlanConfirm` IPC 请求。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `BotsState`、`initialStateData()`、`stopConfirmedNonActiveStatus` 清理与 `clearInternalTracking()` / `applyRunSnapshot()`、`loadRunDetail()`、`confirmPlan()`、`stopAll()` 及底部纯 selector `selectIsRunPlanActionBlocked`；严禁触碰 `loadMemory()`、`saveMemory()`、`reverifyMemoryRevisionOnDisagreement()`、`fetchSummariesInternal()`、`loadBotDetail()`）
- `apps/desktop/src/features/bots/BotChatTab.tsx`
- `apps/desktop/src/features/bots/BotRunsTab.tsx`
- `apps/desktop/src/features/bots/BotPlanConfirmCard.tsx`
- `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx`（新增 P2-33 永久回归测试）
- 本包任务卡 `docs/tasks/WP-192-stopall-plan-confirm-guard.md` 与交接 `docs/handoff/WP-192.md`

严禁修改 `apps/desktop/src/features/bots/bots.test.tsx`（临时补丁验证必须用 `git apply -R` 彻底回滚）、`BotMemoryTab.tsx`、`sync.ts`、`sync.test.ts`、Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 问题根因

1. `stopConfirmedNonActiveStatus` 此前仅作为非响应式闭包 `Map` 存在于 `useBotsStore` 内部，只在**新** `botRunGet` 响应返回时参与 `evaluateIncomingRunDetail` 判断。
2. 当 `stopAll()` 收到后端 `BotStopReport`（`report.items` 已权威确认 `status: "cancelled"`）时，若停止后补拉 `botRunGet` 挂起/失败（`slowDetail` / `errorDetail`）或 `botList` 失败/挂起（`listError` / `slowList`），此前已缓存于 `runsById[id]` 的 `awaitingPlan` 仍被 `BotChatTab`、`BotRunsTab`、`BotPlanConfirmCard` 和 `confirmPlan()` 视为可确认计划，导致“确认并派发”保持可点击并触发 1 次无效 `botPlanConfirm`（后端返回 `invalidStateTransition`）。

## 实现要求

1. **将停止报告确认的非活跃状态提升为响应式 Zustand 状态**（`apps/desktop/src/stores/bots.ts`）：
   - 在 `BotsState` 新增 `stopConfirmedNonActiveStatusByRunId: Record<BotRunId, BotRunStatus | undefined>`，并在 `initialStateData()` 中初始化为 `{}`（确保 `reset()` 与 `setApi()` 自动清空）。
   - 移除旧闭包 `stopConfirmedNonActiveStatus` 保持单一数据源；`stopAll()` 仅针对 `!isBotRunActiveStatus(item.status)` 的条目（如 `cancelled`、`interrupted`、`failed`、`review`、`accepted`——绝不包含 `reconciling`、`cancelling`、`planning`、`awaitingPlan`、`executing`）按 `runId` **合并写入** `stopConfirmedNonActiveStatusByRunId`（绝不覆盖先前 `stopAll()` 为其他委托记录的条目，也不依赖可被后续停止覆盖的 `lastStopReport`）。
   - `applyRunSnapshot(run)` 在非活跃 `BotRun` 快照（`!isBotRunActiveStatus(run.status)`）成功落地时从 `stopConfirmedNonActiveStatusByRunId` 移除 `run.id`。
   - `loadRunDetail()` 的 `evaluateIncomingRunDetail` 改为读取 `state.stopConfirmedNonActiveStatusByRunId[targetRunId] !== undefined`，100% 保留 WP-190 的迟到活动快照拒收语义。
   - 不在 `stopAll()` 中人为篡改 `runsById[id].status` 为 `"cancelled"`，完整保留真实详情补拉、revision 追踪、陈旧详情检测与有限退避重试。
2. **导出纯 Selector `selectIsRunPlanActionBlocked(state: BotsState, runId: BotRunId): boolean`**（`apps/desktop/src/stores/bots.ts` 底部）：
   - 只要任一权威来源确认 `runId` 不再处于 `awaitingPlan` 即返回 `true`：
     - `state.stopConfirmedNonActiveStatusByRunId[runId] !== undefined`；或
     - `cached = state.runsById[runId]` 存在且 `cached.status !== "awaitingPlan"`；或
     - `state.summaries`（`summary.currentRun?.id === runId`）与 `state.runsPagesByBot`（`item.id === runId`）中最新的权威摘要满足 `revision >= (cached?.revision ?? 0)` 且 `status !== "awaitingPlan"`。
   - 对其他仍真实处于 `awaitingPlan` 的无关委托返回 `false`；对 `stopAll()` 返回 `reconciling` 的委托不写入 `stopConfirmedNonActiveStatusByRunId`，也不强制改成 `cancelled`。
3. **Store 级 `confirmPlan` 守卫**（`apps/desktop/src/stores/bots.ts`）：
   - 在设置 `confirmingRunIds` 或调用 `client.botPlanConfirm(...)` 之前检查 `selectIsRunPlanActionBlocked(get(), runId)`：若为 `true`，构造 `parseBotError({ code: "conflict", message: "[invalidStateTransition] Bot run is no longer awaiting plan confirmation" })`，写入 `runActionErrorById[runId]` 并直接 `return Promise.reject(err)`（发出 `0` 次 `botPlanConfirm` IPC）。
4. **Chat、Runs 与 Plan Confirm Card 三处 UI 纵深防护**：
   - `BotChatTab.tsx`：订阅 `selectIsRunPlanActionBlocked(state, run.id)`，渲染条件改为 `run.status === "awaitingPlan" && run.plan && !isPlanActionBlocked`，并在卡片隐藏后正确展示 `actionError`。
   - `BotRunsTab.tsx`：订阅 `selectIsRunPlanActionBlocked(state, effectiveRunId)`，在被阻断时收起交互式 `BotPlanConfirmCard` 并回落到只读“执行计划快照”展示。
   - `BotPlanConfirmCard.tsx`：纵深防御，订阅 `selectIsRunPlanActionBlocked(state, run.id)`，在被阻断时禁用确认按钮并在 `handleConfirm()` 中结合 `isPlanActionBlocked || selectIsRunPlanActionBlocked(useBotsStore.getState(), run.id)` 提前返回。

## 验收标准

1. 临时应用 `/tmp/braid-review-d82f28c/stopall.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT192" --silent=false)` — 全部 5/5 项（`slowDetail`、`errorDetail`、`listError`、`slowList`、`normal`）通过（`calls === 0` 且 `canSend === false`），并用 `git apply -R` 干净回滚。
2. 临时应用 `/tmp/braid-review-d82f28c/prior.patch`（95/95）与 `navigation.patch`（6/6）全部通过并干净回滚，确认 `git diff apps/desktop/src/features/bots/bots.test.tsx apps/desktop/src/features/bot-shell/sync.test.ts` 完全为空。
3. 在 `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx` 固化永久回归测试（覆盖 Chat 与 Runs 页签全部 5 种停止时序、Store 直调 `confirmPlan` 0 IPC 拒收、后续 `stopAll()` 覆盖 `lastStopReport` 不解除阻断、无关 Bot `awaitingPlan` 保持可确认、`reconciling` 不被强制改写为 `cancelled`、以及独立 `BotPlanConfirmCard` 按钮禁用纵深防御），所有修改 TS/TSX 文件通过 `pnpm exec biome ci`（0 errors、0 warnings）。
4. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp192-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp192-target` 退出码 `0`，worktree 内零 `target/` 目录且临时目录已删除。
5. 完成本任务卡与 `docs/handoff/WP-192.md`，在分支 `wp/192-stopall-plan-confirm-guard` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
