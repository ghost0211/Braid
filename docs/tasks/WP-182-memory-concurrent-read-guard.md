# WP-182 · 记忆正文并发读取与重叠元数据变更守卫

W4 · 分支 `wp/182-memory-concurrent-read-guard` · 前置 [WP-181](../handoff/WP-181.md)（基线 `main` `fd91c75`）。

修复 Astra 第九轮复审发现的长期记忆（`MEMORY.md`）并发读盘竞态回归（**P2-23**）：Rust 侧 `botList`、`botGet`、`botMemoryGet` 分别异步查库并读盘，请求发起顺序不等于实际磁盘读取顺序。当先发起的 `botList` / `botGet` 在外部更新为 V2 后才读盘并返回（将 `memoryRevAppliedAt` 写入较早的 `t=1`，同时将摘要推进至 V2 并标为 `memoryStale=true`、`memoryConflict=true`），而后发起但早读盘拿到旧 V1 的 `loadMemory`（`memStartedAt=2`）随后返回时，WP-181 仅判定 `memStartedAt < lastApplied`（`2 < 1` 为假），导致旧 V1 把已确认的 V2 摘要回退为 V1、清除陈旧标记并错误解锁“采用最新版本替换草稿”，使用户草稿被旧 V1 覆盖而磁盘仍为 V2。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `loadMemory()` 约第 1720–1785 行）
- `apps/desktop/src/features/bots/bots.test.tsx`（补充 P2-23 `list` / `profile` / `listFresh` / `profileFresh`、后续新鲜重载恢复 V2 预览，以及并发未变更 V1 `botList` 不误阻断 V2 重载与后续外部还原 `V2 -> V1` 对照永久回归测试）
- 本包任务卡 `docs/tasks/WP-182-memory-concurrent-read-guard.md` 与交接 `docs/handoff/WP-182.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.test.ts`、`stores/bots.ts` 非记忆代码（`loadRunDetail`、`stopAll` 等）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **在 `loadMemory(botId, options)` 发起 `client.botMemoryGet(botId)` 前同步记录起始已知版本**：
   - 保留 `const memStartedAt = ++memoryRevClock;`。
   - 读取 `const stateAtStart = get();` 与 `revAtStart = stateAtStart.summaries.find((item) => item.id === botId)?.memoryRevision ?? stateAtStart.profilesById[botId]?.memoryRevision ?? stateAtStart.memoryByBot[botId]?.revision`。
2. **在 `loadMemory` 应用响应时叠加“在途期间摘要版本发生变更”守卫**：
   - 计算 `summaryChangedDuringLoad = currentSummaryRev !== undefined && currentSummaryRev !== revAtStart`。
   - 更新判定：
     ```ts
     const isStaleBehindSummary =
       currentSummaryRev !== undefined &&
       memory.revision !== currentSummaryRev &&
       (memStartedAt < lastApplied || summaryChangedDuringLoad);
     ```
   - 当 `isStaleBehindSummary` 为真：拒绝回退 `summaries` / `profilesById`、保留草稿、不消费 `pendingMemoryExcerpts`、维持 `memoryStale=true` / `memoryConflict` / `memoryConflictServerLoaded=false` 并返回 `null`。
   - 当读回内容已匹配最新摘要（`listFresh` / `profileFresh` / `currentV2`），或期间未发生摘要变更且 `memStartedAt >= lastApplied`（合法外部还原 `V1 -> V2 -> V1` 的 `AUDIT180 undo`、并发未变更 V1 `botList` 与 V2 重载交叠、正常先于摘要的重载 `AUDIT180 control`）：正常接受并对齐摘要、清除陈旧标记、解锁冲突预览。

## 验收标准

1. 临时应用 `/tmp/braid-review-fd91c75/repro.patch` 中的 `bots.test.tsx` 变更，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t AUDIT182 --silent=false)`，确认全部 4 项（`list`、`profile`、`listFresh`、`profileFresh`）通过并干净回滚。
2. 临时应用 `/tmp/braid-review-fd91c75/prior.patch` 中的 `bots.test.tsx` 变更，运行 `AUDIT169|AUDIT172|AUDIT174|AUDIT176|AUDIT178|AUDIT180` 全部 20 项历史记忆/UI 复现用例（含 `AUDIT178 lateV1`/`currentV2` 与 `AUDIT180 list`/`profile`/`undo`/`control`）通过并干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化 P2-23 永久回归测试（覆盖 `list`、`profile`、`listFresh`、`profileFresh`、后续新鲜重载恢复 V2 预览，以及并发未变更 V1 `botList` 不误阻断 V2 重载与后续外部还原 `V2 -> V1`）。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp182-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3`，验证通过后清理 `/tmp/braid-wp182-target`）。
5. 按模板编写 `docs/handoff/WP-182.md`，在独立 worktree `wp/182-memory-concurrent-read-guard` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
