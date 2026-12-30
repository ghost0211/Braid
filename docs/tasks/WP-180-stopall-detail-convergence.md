# WP-180 · 摘要单调应用守卫、停止后兜底恢复与委托详情单调收敛

W4 · 分支 `wp/180-stopall-detail-convergence` · 基于 `main`（`3724e53`）。

修复 Astra 第八轮复审发现的两项 `stopAll()` 后置摘要与委托详情收敛缺陷（**P2-21**、**P2-22**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `fetchSummariesInternal` 应用守卫与 loading 清理、`loadRunDetail` 单调权威快照收敛、`stopAll` 统一兜底恢复；严禁触碰第 870–875 行、第 895–1025 行及 `loadBotDetail` / `loadMemory` / `saveMemory`）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-21、P2-22 永久回归测试）
- 本包任务卡 `docs/tasks/WP-180-stopall-detail-convergence.md` 与交接 `docs/handoff/WP-180.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、记忆相关 UI/Store 代码（`loadBotDetail` / `loadMemory` / `saveMemory` / `BotMemoryTab.tsx` / `bots.test.tsx`）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **P2-21（停止后的有效 `botList` 在较新 `botList` 发出且失败或挂起后被丢弃，导致受影响委托详情 120 秒内无法恢复）**：
   - **`fetchSummariesInternal` 单调应用守卫**：移除脆弱的 `seq !== summariesReqSeq` 丢弃逻辑，改为仅在以下四种情况拒绝响应：
     1. store 已重置（`epoch !== storeEpoch`）；
     2. 已有更新的 `botList` **实际应用**（`seq < latestAppliedSummariesSeq`）；
     3. 本地写操作晚于本次 `botList` 发起（`genAtStart < mutationGeneration`）；
     4. 用户已切换归档筛选条件（`includeArchived !== get().includeArchived`）。
   - 应用通过守卫的响应时推进 `latestAppliedSummariesSeq = seq`、清空 `summariesError: null`、仅当 `seq === summariesReqSeq` 时置 `summariesLoading: false`（否则保持 `state.summariesLoading` 以准确反映更新在途请求状态），并在 `!skipDetailSync` 时触发 `syncActiveAndStaleRunDetails()`。
   - **`stopAll()` 统一兜底恢复**：抽取局部辅助函数 `recoverUncoveredAffectedRuns(onlyMissingFromSummaries: boolean)`，在 `.then()` 与 `.catch()` 中统一区分“更新摘要已实际应用（`latestAppliedSummariesSeq >= expectedSummariesSeq`）”与“停止后摘要未实际应用（无论因被后续变更丢弃还是因请求报错）”：前者仅补漏不在 `summaries` 中的归档 Bot 缓存活动委托，后者为 `report.items` 中所有仍处活动态且无停止后在途请求的受影响委托触发一次后台 `loadRunDetail(id, { background: true })`。完整保留 `inflightStopAll`/`stoppingAll` 锁仅覆盖 `botStopAll()` 以及无关选中委托严格隔离。
2. **P2-22（停止报告返回后、停止后摘要返回前打开委托，手动详情请求被后续自动刷新作废导致详情卡在 `planning` + `loading: true`）**：
   - **`loadRunDetail` 单调权威快照收敛**：基于 `BotRun.revision` 单调递增不变量，当 `client.botRunGet(runId)` 返回时若 `runDetailReqSeq.get(runId) !== seq`：
     - 仅当返回快照严格新于本地缓存（`fresherThanCache`）**且**已满足或超越当前权威摘要（`satisfiesSummary`；对已退出 `currentRun` 的委托严格要求非活动终态 `!isBotRunActiveStatus(run.status)`），立即调用 `applyRunSnapshot(run, false, { invalidateInflightDetail: true })` 完成原子收敛（更新 `runsById`/`summaries`/`runsPagesByBot`、推进 `runDetailReqSeq` 作废挂起的冗余请求、清空 `runLoadingById`/`runErrorById`/`runDetailRetryExhaustedById`）并返回最新 `BotRun`。
     - 真正过时的旧版快照（如 `cancelled` rev 3 之后的 `awaitingPlan` rev 2，或已退出 `currentRun` 的活动态旧快照）以及被取代请求的迟到错误继续严格丢弃。

## 验收标准

1. 临时应用 Astra 第八轮 `/tmp/braid-review-3724e53/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t AUDIT180 --silent=false`，全部 6 项用例（`manual`、`listSuperseded`、`autoSuperseded`、`pendingList`、`listError`、`normal`）100% 通过，并干净回滚。
2. 临时应用 `/tmp/braid-review-3724e53/navigation.patch`（真实导航入口 `openBotWorkspace(bot.id, id, "chat")`），运行 `-t AUDIT180 --silent=false`，全部 6 项用例 100% 通过，并干净回滚。
3. 临时应用 `/tmp/braid-review-3724e53/prior.patch` 中的 `sync.test.ts` 用例，确认全部 16 项历史同步复审回归（`AUDIT169`、`AUDIT172`、`AUDIT174`、`AUDIT176`、`AUDIT178`）100% 通过，并干净回滚。
4. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化永久回归测试，覆盖 P2-21（`listSuperseded`、`autoSuperseded`、`pendingList`、`listError`、`mutationSuperseded`、`includeArchived` 切换及旧序号丢弃）与 P2-22（`loadRunDetail` 与 `openBotWorkspace` 两条入口均收敛且免疫挂起后迟到报错，同时验证旧版 `awaitingPlan` 与已退出活动态快照严格丢弃）。
5. 全仓门禁 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp180-target` 并在验证后删除，worktree 内零 `target/` 目录）。
6. 完成 `docs/tasks/WP-180-stopall-detail-convergence.md` 与 `docs/handoff/WP-180.md`，在分支 `wp/180-stopall-detail-convergence` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
