# WP-189 · 记忆核实并发竞态防护（避免回滚期间确认的新磁盘版本）

W4 · 分支 `wp/189-memory-reverify-race-guard` · 前置 [WP-185](../handoff/WP-185.md)（基线 `main` `29a8551`）。

修复 Astra 第十一轮复审发现的长期记忆（`MEMORY.md`）核实竞态回归（**P2-30**）：

1. 编辑器存在未保存草稿（基于 V1）。先发起的元数据请求 `old`（`botList` 或 `botGet`，时钟 2）读取 V1 后暂缓交付；外部写入 V2；用户点击“重新加载”发起 `loadMemory`（时钟 3）加载 V2 并打开冲突预览（`memoryConflictByBot = true`、`memoryConflictServerLoadedByBot = true`、`lastMemApplied = 3`）。
2. 随后发起另一条普通元数据查询 `newer`（`botGet` 或 `botList`，时钟 4），暂缓实际读盘；放行 `old`（时钟 2 < 3）返回 V1，因与已打开的 V2 冲突预览分歧，Store 立即锁止 `memoryConflictServerLoadedByBot = false` 并触发单次轻量 `reverifyMemoryRevisionOnDisagreement`（时钟 5），`reverify` 读到 V2 后暂缓交付。
3. 外部将磁盘更新为 V3；放行 `newer`（时钟 4 >= 3）读取并返回 V3，Store 确认摘要/详情已变为 V3 且置 `memoryStaleByBot = true`、`memoryConflictServerLoadedByBot = false`、`lastMemApplied = 4`。
4. 随后 `reverify`（时钟 5）返回此前读到的 V2。由于此前仅比较请求发起时钟 `verifyStartedAt (5) < lastMemApplied (4)`（为 `false`），`reverify` 误将已确认的 V3 回滚为 V2、清除 `memoryStale` 并重新解锁 `memoryConflictServerLoadedByBot = true`，导致用户点击“采用最新版本替换草稿”时以已过期的 V2 覆盖本地未保存草稿而磁盘实为 V3。

同时还需防护等价的在途污染场景：当另一条更早发起（`memStartedAt < lastMemApplied`）的重叠元数据请求在 `reverify`（由 V1 触发、持有 V2）在途期间观测到全新的第三版本（V3）时，`reverify` 同样不得在返回 V2 后重新解锁陈旧预览，且同版本重复分歧仍保持合并为至多 1 次轻量 `botGet` 核实。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `memoryRevApplySeq` / `inflightMemoryReverifications` 追踪与 `clearInternalTracking()`、`reverifyMemoryRevisionOnDisagreement()`、`fetchSummariesInternal()` 记忆版本追踪、`loadBotDetail()` 记忆版本追踪、`loadMemory()` / `saveMemory()` 观测序列递增；严禁改动 `isRunSummaryFresher`、`isCachedRunStale`、`BotsState`、`applyRunSnapshot`、`syncActiveAndStaleRunDetails`、`loadRuns`、`loadRunDetail`、`runDetailRetryExhaustedById` 或底部 selectors）
- `apps/desktop/src/features/bots/bots.test.tsx`（在文件末尾补充 P2-30 永久回归测试：覆盖 `newProfile`、`newList`、`unchanged`、`reload` 及在途未见第三版本污染与同版本分歧合并）
- 本包任务卡 `docs/tasks/WP-189-memory-reverify-race-guard.md` 与交接 `docs/handoff/WP-189.md`

严禁修改 `BotChatTab.tsx`、`BotRunsTab.tsx`、`BotsView.tsx`、`stores/bots.test.ts`、`sync.ts`、`sync.test.ts`、Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **基线快照与在途污染追踪（`apps/desktop/src/stores/bots.ts`）**：
   - 新增单调递增的每 Bot 记忆版本应用计数 `memoryRevApplySeq`（并在 `clearInternalTracking()` 中清空），通过统一辅助函数 `recordMemoryRevApplied(botId, appliedClock, appliedRev?, fromReverify?)` 在 `fetchSummariesInternal`、`loadBotDetail`、`loadMemory`、`saveMemory` 与 `reverifyMemoryRevisionOnDisagreement` 真正应用记忆版本观测时同步更新 `memoryRevAppliedAt` 与 `memoryRevApplySeq`，并在非自身核实路径应用不同于 `revAtStart` 的版本时标记在途核实为已污染。
   - 将 `inflightMemoryReverifications` 升级为结构化在途记录 `{ promise, revAtStart, triggeredByRevs, taintedByNewDisagreement }`。
   - 当 `memStartedAt < lastMemApplied` 的重叠 `botList` / `botGet` 观测到与 `preservedMemRev` 不同的 `incomingMemRev` 时：若 `memoryConflictServerLoadedByBot[botId]` 为真，原子锁止并传入 `incomingMemRev` 发起单次核实；若冲突预览已被锁止但存在在途核实，通过 `taintInflightMemoryReverification(botId, incomingMemRev)` 判断若 `incomingMemRev` 不在 `triggeredByRevs` 中则标记 `taintedByNewDisagreement = true`（同版本重复分歧不污染、不额外发 RPC）。
2. **核实交付前四分支校验（`reverifyMemoryRevisionOnDisagreement`）**：
   - 启动时捕获 `revAtStart`、`cachedRevAtStart`、`applySeqAtStart` 与 `verifyStartedAt = ++memoryRevClock`。
   - 响应交付时在 `set((state) => ...)` 内按序校验：
     - **Case A（`verifyStartedAt < lastMemApplied || cachedChangedDuringVerify`）**：已被更新操作或重载缓存取代，直接返回 `{}`。
     - **Case B（`summaryChangedDuringVerify`）**：在途期间已有观测确认磁盘版本偏离 `revAtStart`（如 `newProfile` / `newList` 的 V2 → V3），严禁回滚 `summaries` / `profilesById`、严禁清除 `memoryStaleByBot`、严禁解锁 `memoryConflictServerLoadedByBot`，直接返回 `{}`。
     - **Case C（`record.taintedByNewDisagreement` 且返回版本等于 `revAtStart` 或当前缓存版本）**：在途期间有未见新版本出现，拒绝推进时钟与解锁 `memoryConflictServerLoadedByBot`，保持锁止并置 `memoryStaleByBot[botId] = true` 提示显式重载。
     - **Case D（无取代、未偏离基线且未受污染）**：推进 `memoryRevAppliedAt` 与 `memoryRevApplySeq`，按 WP-185 规则同步 `summaries` / `profilesById`、`memoryStaleByBot`、`memoryConflictByBot` 与 `memoryConflictServerLoadedByBot`（`unchanged` / `AUDIT180` 正常解锁，磁盘变更则标陈旧并保持锁止）。
   - 保持 WP-185 全部边界保证：每个分歧至多 1 次轻量 `botGet`（无递归、不调 `botMemoryGet`、不改 `profileLoadingById`），同版本并发分歧合并为 1 次 `botGet`，核实 RPC 失败静默吞错并保持安全锁止。

## 验收标准

1. 临时应用 `/tmp/braid-review-29a8551/memory.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT188" --silent=false)`，确认全部 4/4 项（`newProfile`、`newList`、`unchanged`、`reload`）通过并干净回滚。
2. 临时应用 `/tmp/braid-review-29a8551/prior.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t '^(?!.*WP-170).* > AUDIT(169|172|174|176|178|180|182|185)' --silent=false)`，确认全部 68/68 项（其中 `bots.test.tsx` 31/31 项）通过并干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 末尾补充 P2-30 永久回归测试（覆盖 `newProfile`、`newList`、`unchanged`、`reload` 以及在途未见第三版本污染与同版本重复分歧合并），并验证 `biome ci` 0 errors / 0 warnings 及 `bots.test.tsx` + `stores/bots.test.ts` 全通过。
4. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp189-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp189-target` 退出码 `0`，确认工作树内无 `target/` 且 `/tmp/braid-wp189-target` 已删除。
5. 按模板编写 `docs/handoff/WP-189.md`，在独立 worktree `wp/189-memory-reverify-race-guard` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
