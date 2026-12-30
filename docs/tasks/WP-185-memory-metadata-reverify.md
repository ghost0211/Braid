# WP-185 · 重叠记忆元数据版本分歧锁止与有界单次核实

W4 · 分支 `wp/185-memory-metadata-reverify` · 前置 [WP-182](../handoff/WP-182.md)（基线 `main` `5081dd1`）。

修复 Astra 第十轮复审发现的长期记忆（`MEMORY.md`）重叠元数据读盘竞态回归（**P2-26**）：当有未保存草稿、磁盘已从 V1 变为 V2 时，先发起的 `botList` / `botGet`（`memStartedAt = 1`）暂缓读盘；用户点击“重新加载”发起 `loadMemory`（`memStartedAt = 2`）加载 V2 并打开冲突预览（`memoryConflictServerLoadedByBot[id] = true`），解锁“采用最新版本替换草稿”和“保留当前草稿并覆盖保存”；随后外部将磁盘更新为 V3；此时先发起的 `botList` / `botGet` 才真正读盘并返回 V3。由于 `memStartedAt (1) < lastMemApplied (2)`，Store 此前直接忽略该元数据响应，仍保留 V2 预览与 `memoryStale = false`、`memoryConflictServerLoaded = true`，导致用户点击“采用最新版本替换草稿”时会用已过期的 V2 覆盖本地未保存草稿而磁盘实为 V3。

同时必须满足严格对称约束：在 `AUDIT180 list/profile` 场景下，相同的重叠时序中迟到的 `botList` / `botGet` 携带的是过期的 V1（磁盘实为 V2），因此既不能盲目信任迟到元数据（否则会回滚 V2），也不能在重叠元数据与已打开冲突预览产生分歧时静默放行采用。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `inflightMemoryReverifications` 追踪、`reverifyMemoryRevisionOnDisagreement()` 辅助函数、`fetchSummariesInternal()` 与 `loadBotDetail()`；严禁改动 `loadRuns()` / `loadRunDetail()`）
- `apps/desktop/src/features/bots/BotMemoryTab.tsx`（移除本地滞后状态 `reloadedForConflict`，使 `hasLatestServerPreview` 严格零帧延迟派生自 Store 的 `memory && !memoryStale && memoryConflictServerLoaded`）
- `apps/desktop/src/features/bots/bots.test.tsx`（补充 P2-26 永久回归测试：覆盖 `list`、`profile`、`listUnchanged`、`profileUnchanged`、在途零帧延迟锁止、核实失败保持锁止与手工重载恢复 V3、并发重叠分歧合并为有界单次核实且零无限循环）
- 本包任务卡 `docs/tasks/WP-185-memory-metadata-reverify.md` 与交接 `docs/handoff/WP-185.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.test.ts`、`stores/bots.ts` 中 `loadRuns()` / `loadRunDetail()`（第 1445–1700 行）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **有界单次在途追踪（`apps/desktop/src/stores/bots.ts`）**：
   - 在 `memoryRevAppliedAt` 旁新增 `const inflightMemoryReverifications = new Map<BotId, Promise<void>>();`，并在 `clearInternalTracking()` 中清空，保证每个 Bot 至多 1 个轻量元数据核实请求在途、绝不递归循环。
2. **轻量单次核实函数 `reverifyMemoryRevisionOnDisagreement(botId, epochAtStart)`**：
   - 若 `inflightMemoryReverifications.has(botId)` 直接复用在途 Promise。
   - 在调用 `client.botGet(botId)` 前分配新时钟 `const verifyStartedAt = ++memoryRevClock;`；仅调用轻量 `client.botGet(botId)`，不调用 `botMemoryGet`，不修改 `profileLoadingById`，绝不递归触发二次核实。
   - 响应返回且 `epochAtStart === storeEpoch` 时：若 `verifyStartedAt < lastMemApplied` 则直接返回 `{}`（已被更新的 `loadMemory`/`saveMemory`/元数据取代）；否则推进 `memoryRevAppliedAt` 并同步更新 `summaries` / `profilesById` 的 `memoryRevision`：
     - 若 `cachedMem.revision === verifiedProfile.memoryRevision`（证实磁盘仍为 V2，如 `AUDIT180` 迟到旧 V1 场景）：保持 `memoryStaleByBot[botId] = false`，若 `memoryConflictByBot[botId]` 仍为 `true` 则重新解锁 `memoryConflictServerLoadedByBot[botId] = true`。
     - 若 `cachedMem.revision !== verifiedProfile.memoryRevision`（证实磁盘已变更为 V3，如 `AUDIT185` 场景）：置 `memoryStaleByBot[botId] = true`，维持 `memoryConflictServerLoadedByBot[botId] = false`（保持采用/覆盖锁止）、保留 `memoryConflictByBot[botId]` 与用户未保存草稿。
   - 核实调用失败时静默吞掉后台错误，保持 `memoryConflictServerLoadedByBot[botId] = false` 安全锁止直至用户主动点击重新加载；`finally` 中清理 `inflightMemoryReverifications`。
3. **重叠元数据分歧检测（`fetchSummariesInternal` 与 `loadBotDetail`）**：
   - 当 `memStartedAt < lastMemApplied` 时，继续保留 `preservedMemRev`（不回滚元数据）。
   - 仅当 `incomingMemRev !== preservedMemRev` 且 `Boolean(state.memoryConflictServerLoadedByBot[botId])` 为真时，立即在同一 `set(...)` 中将 `memoryConflictServerLoadedByBot[botId]` 置为 `false`（原子锁止采用/覆盖），随后触发一次 `reverifyMemoryRevisionOnDisagreement(botId, epoch)`。
   - 若版本一致（`listUnchanged` / `profileUnchanged`）或当前无已打开冲突预览（如 `saveMemory` 之后），零额外请求，保持 WP-181 原有行为。
4. **零帧延迟 UI 锁止（`apps/desktop/src/features/bots/BotMemoryTab.tsx`）**：
   - 移除本地冗余状态 `reloadedForConflict`，改为严格派生 `const hasLatestServerPreview = Boolean(memory && !memoryStale && memoryConflictServerLoaded);`，确保冲突预览在 Store 锁止的同一渲染帧内即刻隐藏采用/覆盖按钮与旧预览，零帧滞后。

## 验收标准

1. 临时应用 `/tmp/braid-review-5081dd1/all-new.patch`（`bots.test.tsx` 部分），运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT185 newer disk observation" --silent=false)`，确认全部 4 项（`list`、`profile`、`listUnchanged`、`profileUnchanged`）通过并干净回滚。
2. 临时应用 `/tmp/braid-review-5081dd1/prior.patch`（`bots.test.tsx` 部分），运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "^(?!.*WP-170).*AUDIT(169|172|174|176|178|180|182)" --silent=false)`，确认全部 24 项历史记忆/UI 用例（含 `AUDIT180 list`/`profile`/`undo`/`control`、`AUDIT178 lateV1`/`currentV2`、`AUDIT182 list`/`profile`/`listFresh`/`profileFresh`）通过并干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化 P2-26 永久回归测试（覆盖 `list`、`profile`、`listUnchanged`、`profileUnchanged`、零帧延迟锁止、核实 RPC 报错保持安全锁止直至手工重载拉取 V3、并发重叠分歧合并为单次有界核实且零无限循环）。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR=/tmp/braid-wp185-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3`，验证通过后清理 `/tmp/braid-wp185-target`）。
5. 按模板编写 `docs/handoff/WP-185.md`，在独立 worktree `wp/185-memory-metadata-reverify` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
