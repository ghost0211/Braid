# WP-183 · 委托详情跨来源权威版本校验

W4 · 分支 `wp/183-run-detail-cross-source-version` · 基于 `main`（`fd91c75`）。

修复 Astra 第九轮复审发现的委托详情单调收敛跨来源短路缺陷（**P2-24**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `loadRunDetail` 单调权威快照收敛段，严禁修改 `loadMemory`、`fetchSummariesInternal`、`sync.ts` 或任何 Rust / 协议文件）
- `apps/desktop/src/stores/bots.test.ts`（P2-24 永久回归测试）
- 本包任务卡 `docs/tasks/WP-183-run-detail-cross-source-version.md` 与交接 `docs/handoff/WP-183.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`apps/desktop/src/features/bot-shell/sync.ts`、`apps/desktop/src/features/bot-shell/sync.test.ts`、`apps/desktop/src/features/bots/bots.test.tsx`、`loadMemory()`、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 问题根因（P2-24）

在 `apps/desktop/src/stores/bots.ts` 的 `loadRunDetail` 单调快照收敛逻辑中，原本仅在 `botSummary?.currentRun?.id !== runId` 时才回退查询 `runsPagesByBot`：

```ts
const currentSummary =
  botSummary?.currentRun?.id === runId
    ? botSummary.currentRun
    : state.runsPagesByBot[run.botId]?.items.find((item) => item.id === runId);
```

当 `stopAll()` 成功且停止后的 `botList` 尚未落地时，`summaries[].currentRun` 仍停留在 `planning rev 1`；此时若用户刷新委托历史（`loadRuns(bot.id, true)`），`runsPagesByBot` 已更新为 `cancelled rev 3`。若用户再次打开该委托（新 `loadRunDetail` 挂起或失败），被取代的旧请求返回 `awaitingPlan rev 2` 时，因 `botSummary.currentRun.id === runId` 命中而被短路至 `planning rev 1`，忽略了 `runsPagesByBot` 中已知的 `cancelled rev 3`，误判 `satisfiesSummary === true` 并调用 `applyRunSnapshot(..., { invalidateInflightDetail: true })`，将 `runsById` 与 `summaries` 回退为 `awaitingPlan rev 2` 且清掉新请求的 `loading` / 错误状态。

## 实现要求

1. **`loadRunDetail` 跨来源权威摘要聚合**：
   - 同时收集同一 `runId` 在 `summaries[].currentRun` 与 `runsPagesByBot[run.botId].items` 中的全部已知摘要；
   - 按 `(revision, updatedAt)` 偏序选出最高已知版本集合 `authoritativeSummaries`（版本更高者严格胜出，同版本下 `updatedAt` 更大者胜出，完全并列时要求同时满足）；
   - 被取代的 `loadRunDetail` 响应必须满足 `(!exitedCurrentRun || !isBotRunActiveStatus(run.status))` 且满足 `authoritativeSummaries` 中的每一条权威摘要，才允许触发 `applyRunSnapshot(run, false, { invalidateInflightDetail: true })`；低于任一已知来源版本的快照严格返回 `null`，不改写 `runsById`/`summaries`，也不清除新请求的 `runLoadingById` 或 `runErrorById`。
2. 保持既有正向收敛行为不变：当被取代请求确实携带与最新来源一致的终态快照（如 `AUDIT180 manual` 或匹配 `runsPagesByBot` 的 `cancelled rev 3`）时，继续立即收敛并作废挂起的冗余请求。

## 验收标准

1. 临时应用 `/tmp/braid-review-fd91c75/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t "AUDIT182 obsolete detail vs refreshed history" --silent=false`，全部 3 项（`manualPending`、`manualFailed`、`summaryCurrent`）100% 通过，并干净回滚 `sync.test.ts`。
2. 临时应用 `/tmp/braid-review-fd91c75/prior.patch` 与 `navigation.patch` 中的 `sync.test.ts` 用例，确认 `AUDIT180` 与全部历史同步回归 100% 通过，并干净回滚 `sync.test.ts`。
3. 在 `apps/desktop/src/stores/bots.test.ts` 固化永久回归测试，覆盖 `manualPending`、`manualFailed`、`summaryCurrent`、正向对照组（被取代请求携带 `cancelled rev 3` 匹配 `runsPagesByBot`）、反向来源优先（`summaries[].currentRun` 新于 `runsPagesByBot`）及同版本 `updatedAt` 判定。
4. 全仓门禁 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp183-target` 并在验证后删除，worktree 内零 `target/` 目录）。
5. 完成 `docs/tasks/WP-183-run-detail-cross-source-version.md` 与 `docs/handoff/WP-183.md`，在分支 `wp/183-run-detail-cross-source-version` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
