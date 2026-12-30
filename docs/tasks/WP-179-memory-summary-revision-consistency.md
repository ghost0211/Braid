# WP-179 · 记忆正文与摘要跨请求版本一致性

W4 · 分支 `wp/179-memory-summary-revision-consistency` · 前置 [WP-177](../handoff/WP-177.md)（基线 `main` `49f0854`）。

修复 Astra 第七轮复审发现的长期记忆（`MEMORY.md`）跨请求版本一致性缺陷（**P2-17**）：在 `loadMemory` 在途期间若 `summaries`（或 `profilesById`）已推进到更新版本（如 V2），迟到的旧正文（如 V1）不得将摘要/Profile 版本号回写为 V1、不得清除陈旧标志，也不得将旧 V1 误标为最新冲突预览从而提前解锁“采用最新版本替换草稿”或“保留当前草稿并覆盖保存”。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `loadMemory()`）
- `apps/desktop/src/features/bots/bots.test.tsx`（P2-17 与清空期双摘录并发读取永久回归测试）
- 本包任务卡 `docs/tasks/WP-179-memory-summary-revision-consistency.md` 与交接 `docs/handoff/WP-179.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.ts` 非记忆函数（`stopAll`、`applyRunSnapshot`、`syncActiveAndStaleRunDetails`、`loadRunDetail` 等）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **请求发起时记录已知记忆版本**：
   - 在 `loadMemory(botId, options)` 发起 `client.botMemoryGet(botId)` 之前，按 `summaries[botId]?.memoryRevision ?? profilesById[botId]?.memoryRevision ?? memoryByBot[botId]?.revision` 记录 `knownRevAtStart`。
2. **响应到达后校验是否落后于最新摘要版本**：
   - 通过 `epoch === storeEpoch && memoryReqSeq.get(botId) === seq` 守卫后，在确认响应未落后于最新摘要之前**不消费** `pendingMemoryExcerpts`。
   - 在 `set((state) => ...)` 中读取当前 `currentSummaryRev = summaries[botId]?.memoryRevision ?? profilesById[botId]?.memoryRevision`，计算：
     - `summaryChangedDuringLoad = currentSummaryRev !== undefined && knownRevAtStart !== undefined && currentSummaryRev !== knownRevAtStart`
     - `isStaleBehindSummary = currentSummaryRev !== undefined && memory.revision !== currentSummaryRev && (summaryChangedDuringLoad || (prevMemory !== undefined && memory.revision === prevMemory.revision && Boolean(state.memoryStaleByBot[botId])))`
   - 当 `isStaleBehindSummary === true` 时：
     - 不覆盖 `summaries`、`profilesById`、`memoryByBot`、`memoryDraftByBot` 与 `memoryBaseRevisionByBot`，也不消费 `pendingMemoryExcerpts`。
     - 结束加载态（`memoryLoadingByBot[botId] = false`），保持 `memoryStaleByBot[botId] = true` 与 `memoryConflictServerLoadedByBot[botId] = false`（保持采用/覆盖按钮锁定，直至后续新鲜 `loadMemory` 确认新版本），并保留未保存草稿冲突标志（`Boolean(state.memoryConflictByBot[botId]) || hasUnsavedDraft`）。
     - `loadMemory` 返回 `null`（与 `seq` 失效守卫语义一致）。
   - 当 `isStaleBehindSummary === false` 时：
     - 消费 `pendingMemoryExcerpts` 并沿用既有 WP-172 / WP-175 / WP-177 逻辑：
       - 若在途读取实际返回与新摘要一致的 V2（`currentV2`），正常更新预览并解锁采用/覆盖。
       - 若摘要尚未推进（仍为 V1）而磁盘已是 V2，正常重新加载仍推进 `summaries` / `profilesById` 至 V2 并开放 V2 预览。

## 验收标准

1. 临时应用 `/tmp/braid-review-49f0854/repro.patch` 中的 `bots.test.tsx` 变更，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t AUDIT178 --silent=false)`，确认全部 4 个用例（`lateV1`、`currentV2`、`two excerpts during clear` `success` / `conflict`）通过并干净回滚。
2. 临时应用 `/tmp/braid-review-49f0854/prior.patch` 中的 `bots.test.tsx` 变更，运行 `AUDIT169|AUDIT172|AUDIT174|AUDIT176` 全部历史记忆/UI 复现用例通过并干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化永久回归测试：覆盖 P2-17（`lateV1` 拒绝回写并保持锁定直至再次重载取得 V2、已陈旧状态下迟到 V1 再次拒绝、先于摘要的正常重载发现 V3、`currentV2` 正向对照、丢弃迟到 V1 不消费待合并摘录）及清空期间双摘录并发读取（`success` / `conflict`）。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp179-target` 并在验证后彻底清理）。
5. 按模板编写 `docs/handoff/WP-179.md`，在独立 worktree `wp/179-memory-summary-revision-consistency` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
