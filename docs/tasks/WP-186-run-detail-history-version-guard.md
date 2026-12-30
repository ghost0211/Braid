# WP-186 · 委托详情与历史分页统一单调版本校验

W4 · 分支 `wp/186-run-detail-history-version-guard` · 基于 `main`（`5081dd1`）。

修复 Astra 第十轮复审发现的未取代委托详情回退（**P2-27**）与迟到历史第一页回退（**P2-28**）两项缺陷。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `loadRuns` 与 `loadRunDetail` 实现段；严禁修改 `fetchSummariesInternal`、`loadBotDetail`、`loadMemory`、`saveMemory`、`sync.ts`、`BotMemoryTab.tsx` 或任何 Rust / 协议契约文件）
- `apps/desktop/src/stores/bots.test.ts`（P2-27 与 P2-28 永久回归测试）
- 本包任务卡 `docs/tasks/WP-186-run-detail-history-version-guard.md` 与交接 `docs/handoff/WP-186.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`apps/desktop/src/features/bot-shell/sync.ts`、`apps/desktop/src/features/bot-shell/sync.test.ts`、`apps/desktop/src/features/bots/BotMemoryTab.tsx`、`apps/desktop/src/features/bots/bots.test.tsx`、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 问题根因

1. **P2-27（未取代的 `loadRunDetail` 跳过跨来源版本校验）**：
   - WP-183 仅在被取代分支（`runDetailReqSeq.get(runId) !== seq`）内检查 `summaries[].currentRun` 与 `runsPagesByBot` 的最高已知版本。
   - 当只有一条 `loadRunDetail(id)` 读到 `awaitingPlan rev 2` 并暂缓交付，随后 `stopAll()` 完成（停止后 `botList` 暂缓）、用户仅刷新任务页历史使 `runsPagesByBot` 确认 `cancelled rev 3` 且未重新点击该行时，`runDetailReqSeq.get(runId) === seq` 成立，旧详情直接调用 `applyRunSnapshot(awaitingPlan rev 2)`，将 `runsById` 与 `summaries` 回退为 `awaitingPlan`，导致聊天页对已取消委托展示待确认计划与启用的“确认并派发”按钮。
2. **P2-28（迟到的 `loadRuns(botId, true)` 直接替换历史行导致空闲状态永久回退）**：
   - 当 `loadRuns(botId, true)` 捕获 `awaitingPlan rev 2` 并延迟返回，期间 `stopAll()` 完成使 `summaries`、`runsById`、`runsPagesByBot` 全部更新为 `cancelled rev 3` 且活跃轮询停止后，迟到的第一页 `reset` 分支直接执行 `sortRunSummariesDesc(page.items)`，将历史行回退为 `awaitingPlan rev 2` 且空闲时不再有轮询纠正。

## 实现要求

1. **统一 `loadRunDetail` 跨来源单调版本校验（P2-27）**：
   - 在 `loadRunDetail` 内部提取统一评估逻辑，对**所有**返回（无论是否被取代）同时汇总 `summaries[].currentRun`（当 `.id === runId`）与 `runsPagesByBot[run.botId].items` 中的已知摘要，按 `(revision, updatedAt)` 偏序求取 `authoritativeSummaries`，计算 `exitedCurrentRun`、`fresherThanCache` 与 `satisfiesSummary`。
   - **被取代分支（`runDetailReqSeq.get(runId) !== seq`）**：保持 WP-183 精确行为——仅当 `fresherThanCache && satisfiesSummary` 时调用 `applyRunSnapshot(run, false, { invalidateInflightDetail: true })`，否则返回 `null` 且不清除新请求的 `loading` / 错误状态。
   - **未取代分支（`runDetailReqSeq.get(runId) === seq`）**：若 `!satisfiesSummary`，绝不调用 `applyRunSnapshot`；清理当前请求的 `runLoadingById`、`runLoadingTargetFingerprintById`、`inflightRunDetails` 与 `inflightSyncDetails`，并按最新已知摘要指纹触发**至多一次**有界后台补拉（`staleReprobeDepth < 1`），防止卡在旧缓存且绝不死循环，返回 `null`；若 `satisfiesSummary` 为 `true`，按既有逻辑应用快照并清理加载/错误/耗尽状态。
2. **历史分页按行跨来源单调对账并保持分页边界（P2-28）**：
   - 在 `loadRuns` 中对 `page.items` 每一行按 `runId` 与 `runsPagesByBot[botId]`、`summaries[].currentRun`、`runsById[id]` 做单调版本比较（严格优先更高 `revision`，同 `revision` 按 `updatedAt`、终态优先、已接受优先、完成步数与总步数等单调偏序），保留更新版本。
   - `reset === true` 时严格保持第一页成员边界、`nextCursor` 与 `hasMore`（绝不把旧页缓存并入重置后的第一页）；`reset === false` 时对对账后的页项执行 `mergeRunSummaryList`。

## 验收标准

1. 临时应用 `/tmp/braid-review-5081dd1/all-new.patch`，运行：
   - `(cd apps/desktop && pnpm exec vitest run src/features/bot-shell/sync.test.ts -t "AUDIT185 (refreshed history|late history page)" --silent=false)` — 全部 5 项（`manual`、`background`、`current`、`reset`、`current`）100% 通过；
   - `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT185UI" --silent=false)` — 全部 3 项真实组件测试（`detail`、`page`、`settled`）100% 通过；
   - 干净回滚补丁，`git diff --stat apps/desktop/src/features/bot-shell/sync.test.ts apps/desktop/src/features/bots/bots.test.tsx` 为空。
2. 临时应用 `/tmp/braid-review-5081dd1/prior.patch` 与 `navigation.patch`，确认全部 29 项历史同步用例与 6 项 `AUDIT180` 导航用例 100% 通过，并干净回滚。
3. 在 `apps/desktop/src/stores/bots.test.ts` 固化 P2-27（`manual` / `background` / `current` + 持续旧快照单次补拉有界停止与补拉失败处理）与 P2-28（`reset` / `current` + 重置第一页分页边界/游标保留与跨来源对账）永久回归测试。
4. 全仓门禁 `pnpm check` 退出码 `0`（使用 `CARGO_TARGET_DIR=/tmp/braid-wp186-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3`，验证后删除临时目录，worktree 内零 `target/` 目录）。
5. 完成 `docs/tasks/WP-186-run-detail-history-version-guard.md` 与 `docs/handoff/WP-186.md`，在分支 `wp/186-run-detail-history-version-guard` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
