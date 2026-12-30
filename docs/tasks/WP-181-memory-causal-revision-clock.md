# WP-181 · 记忆正文与元数据跨请求统一因果逻辑时钟

W4 · 分支 `wp/181-memory-causal-revision-clock` · 前置 [WP-179](../handoff/WP-179.md)（基线 `main` `3724e53`）。

修复 Astra 第八轮复审发现的长期记忆（`MEMORY.md`）跨请求因果排序缺陷（**P2-20**）：`botList`、`botGet`、`botMemoryGet`、`botMemorySave` 四条链路均读写非单调的 SHA-256 `memoryRevision`，缺乏统一因果偏序，导致：（1）先发起的迟到 `botList` / `botGet`（携带旧 V1）在 `loadMemory` 已落地 V2 后将摘要/Profile 回写为 V1 并误标 `memoryStale: true`；（2）WP-179 的内容哈希相等启发式（`memory.revision === prevMemory.revision && memoryStaleByBot[botId]`）把迟到元数据后的 V2 重复重载，以及外部文件还原（`V1 -> V2 -> V1`）后的新鲜重载持续误判为过期，导致冲突预览无法通过“重新加载”恢复。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `memoryRevClock` / `memoryRevAppliedAt` 闭包追踪、`clearInternalTracking()`、`fetchSummariesInternal()` 内存版本协调、`loadBotDetail()`、`loadMemory()`、`saveMemory()`）
- `apps/desktop/src/features/bots/bots.test.tsx`（修正 WP-179 反向假设子断言，补充 P2-20 `list` / `profile` / `undo` / `control` 及 `saveMemory` 并发迟到元数据永久回归测试）
- 本包任务卡 `docs/tasks/WP-181-memory-causal-revision-clock.md` 与交接 `docs/handoff/WP-181.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.ts` 非记忆逻辑（`fetchSummariesInternal` 序号取代与 `syncActiveAndStaleRunDetails` 调用、`loadRunDetail`、`syncActiveAndStaleRunDetails`、`stopAll`）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **统一单调因果逻辑时钟**：
   - 在 `useBotsStore` 闭包内新增 `let memoryRevClock = 0;` 与 `const memoryRevAppliedAt = new Map<BotId, number>();`，并在 `clearInternalTracking()` 中复位。
2. **四类记忆版本操作统一打点与因果守卫**：
   - `fetchSummariesInternal`（`botList`）：发起 RPC 前打点 `const memStartedAt = ++memoryRevClock`。逐 Bot 协调时，若 `memStartedAt < (memoryRevAppliedAt.get(summary.id) ?? 0)`，保留现有更新鲜的 `memoryRevision` 并跳过对 `profilesById[id].memoryRevision`、`memoryStaleByBot`、`memoryConflictByBot`、`memoryConflictServerLoadedByBot` 的回写；否则记录 `memoryRevAppliedAt.set(summary.id, memStartedAt)` 并正常应用。
   - `loadBotDetail`（`botGet`）：发起 RPC 前打点 `const memStartedAt = ++memoryRevClock`。若 `memStartedAt < (memoryRevAppliedAt.get(botId) ?? 0)`，保留现有更新鲜的 `memoryRevision` 写入 `profilesById[botId]`，不修改 `summaries` 与任何记忆陈旧/冲突状态；否则记录 `memoryRevAppliedAt.set(botId, memStartedAt)` 并正常应用。
   - `saveMemory`（`botMemorySave`）：RPC 保存成功、RPC 返回 `memoryConflict` 错误以及本地冲突前置守卫抛出 `memoryConflict` 时，均记录 `memoryRevAppliedAt.set(botId, ++memoryRevClock)`，防止更早发起的 `botList` / `botGet` 回滚已保存版本或掩盖冲突状态。
   - `loadMemory`（`botMemoryGet`）：发起 RPC 前打点 `const memStartedAt = ++memoryRevClock`。以精确因果判定替代 WP-179 的哈希相等猜测：
     `isStaleBehindSummary = memStartedAt < lastApplied && currentSummaryRev !== undefined && memory.revision !== currentSummaryRev`。
     - 若为真（真实早发迟到旧响应，如 `AUDIT178 lateV1`）：返回 `null`、保留更新摘要、不消费 `pendingMemoryExcerpts`、保持采用/覆盖锁定。
     - 若为假（包含 `AUDIT178 currentV2`、外部还原 `V1 -> V2 -> V1` 的新鲜重载 `AUDIT180 undo`、先于摘要的正常重载 `AUDIT180 control`）：更新 `memoryRevAppliedAt.set(botId, Math.max(lastApplied, memStartedAt))`，对齐 `summaries` / `profilesById` / `memoryByBot`，清除 `memoryStale` 并按草稿/冲突状态解锁预览。

## 验收标准

1. 临时应用 `/tmp/braid-review-3724e53/repro.patch` 中的 `bots.test.tsx` 变更，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t AUDIT180 --silent=false)`，确认全部 4 个用例（`list`、`profile`、`undo`、`control`）通过并干净回滚。
2. 临时应用 `/tmp/braid-review-3724e53/prior.patch` 中的 `bots.test.tsx` 变更，运行 `AUDIT169|AUDIT172|AUDIT174|AUDIT176|AUDIT178` 全部 16 个历史记忆/UI 复现用例（含 `AUDIT178 lateV1` 与 `currentV2`）通过并干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 修正 WP-179 中反向假设子断言并固化 P2-20 永久回归测试（覆盖 `list`、`profile`、`undo`、`control` 以及 `saveMemory` 成功/冲突与迟到 `botList`/`botGet` 并发）。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp181-target` 并在验证后彻底清理）。
5. 按模板编写 `docs/handoff/WP-181.md`，在独立 worktree `wp/181-memory-causal-revision-clock` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
