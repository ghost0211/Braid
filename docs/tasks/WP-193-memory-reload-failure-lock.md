# WP-193 · 记忆冲突重载失败失效锁止（防止失败后旧预览保持解锁与前序核实误解锁）

W4 · 分支 `wp/193-memory-reload-failure-lock` · 前置 [WP-191](../handoff/WP-191.md)（基线 `main` `d82f28c`）。

修复 Astra 第十三轮复审发现的长期记忆（`MEMORY.md`）冲突重载失败漏洞（**P2-34**）：

1. 用户在 V1 基础上编辑记忆并保留未保存草稿；磁盘被外部更新为 V2，用户重新加载后打开可用的 V2 冲突预览（`memoryConflictByBot = true`、`memoryConflictServerLoadedByBot = true`、`memoryStaleByBot = false`）。
2. 磁盘再次被外部更新为 V3，此时下一次 `botMemoryGet` 失败一次。
3. 用户通过顶部“重新加载”（`error`）、冲突面板“加载最新版本（保留当前草稿）”（`panel`）或切换到“设置”再切回“记忆”触发重新挂载（`remount`）发起重载。此前 `loadMemory` 的 `catch` 分支仅重置 `memoryLoadingByBot[botId] = false` 并记录 `memoryErrorByBot[botId]`，既未清除 `memoryConflictServerLoadedByBot[botId]`，也未将 `memoryStaleByBot[botId]` 置为 `true`；结果“采用最新版本替换草稿”与“保留当前草稿并覆盖保存”按钮仍停留在已过期的 V2 预览上保持可用。点击“采用最新版本替换草稿”会直接丢弃未保存草稿并将编辑器替换为旧 V2，而磁盘已是 V3。
4. 在 `pendingVerify` / `pendingFollowUp` 时序中，上述失败重载之前由旧元数据分歧触发的第 1 次（depth-0）或第 2 次（depth-1）轻量 `botGet` 核实已在磁盘变更到 V3 之前读出 V2，并延迟至用户重载失败后才交付。若仅在 `loadMemory` 的 `catch` 分支中清除 `memoryConflictServerLoadedByBot[botId]`，而未推进统一逻辑时钟 `memoryRevAppliedAt` / `memoryRevApplySeq` 与污染在途核实，延迟交付的旧核实仍满足 `verifyStartedAt >= lastMemApplied`，会重新将过期 V2 预览解锁。

本包在 Store 层单一事实源完成修复（不改 `BotMemoryTab.tsx`），继续保持成功重载（`success` / `retry` / `unchanged`）后的同步采用契约。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（**仅限** `loadMemory()` 的 `catch (error)` 分支；严禁改动 `BotsState`、`initialStateData`、`clearInternalTracking`、`applyRunSnapshot`、`loadRunDetail`、`confirmPlan`、`stopAll` 及底部选择器，确保与并行工作包 WP-192 零合并冲突）
- `apps/desktop/src/features/bots/bots.test.tsx`（在文件末尾补充 P2-34 永久回归测试）
- 本包任务卡 `docs/tasks/WP-193-memory-reload-failure-lock.md` 与交接 `docs/handoff/WP-193.md`

严禁修改 `BotChatTab.tsx`、`BotRunsTab.tsx`、`BotPlanConfirmCard.tsx`、`BotMemoryTab.tsx`、`bots-detail-hydration.test.tsx`、`sync.ts`、`sync.test.ts`、`stores/bots.test.ts`、Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **冲突重载失败使旧预览失效并阻断更早核实（`apps/desktop/src/stores/bots.ts` `loadMemory` `catch` 分支）**：
   - 在既有守卫 `if (epoch === storeEpoch && memoryReqSeq.get(botId) === seq)` 内判断当前 Bot 是否处于有效冲突预览、冲突态或存在在途核实：
     ```ts
     const shouldInvalidateConflictPreview = Boolean(
       state.memoryConflictByBot[botId] ||
         state.memoryConflictServerLoadedByBot[botId] ||
         inflightMemoryReverifications.has(botId),
     );
     ```
   - 当 `shouldInvalidateConflictPreview` 为 `true` 时：
     1. 调用 `recordMemoryRevApplied(botId, ++memoryRevClock)`，将统一逻辑时钟与 `memoryRevApplySeq` 严格推进至大于本轮 `memStartedAt` 以及任何更早发起的 depth-0 核实或 depth-1 跟进确认的 `verifyStartedAt`，使它们稍后交付时立即命中 **Case A**（`verifyStartedAt < lastMemApplied`）并无副作用返回（既不重新解锁旧 V2，也不再派生 depth-1 跟进确认）。
     2. 若 `inflightMemoryReverifications.get(botId)` 存在，同步将其 `taintedByNewDisagreement` 置为 `true` 作为双保险。
     3. 在 `set((state) => ...)` 返回中：
        - 置 `memoryLoadingByBot[botId] = false`、`memoryErrorByBot[botId] = parseBotError(error)`；
        - 置 `memoryConflictServerLoadedByBot[botId] = false`（使 `BotMemoryTab` 立即隐藏采用/覆盖按钮，并使 `saveMemory(..., { allowOverwriteConflict: true })` 直接按 `memoryConflict` 拒收且 0 次 `botMemorySave` IPC）；
        - 若 `state.memoryByBot[botId]` 已存在，置 `memoryStaleByBot[botId] = true`；
        - 完整保留 `memoryDraftByBot[botId]` 与 `memoryConflictByBot[botId]`。
   - 当 `shouldInvalidateConflictPreview` 为 `false`（例如首次加载失败 `WP-172 P2-05` 或无冲突重载失败）时，保持原有行为不变。

## 验收标准

1. 临时应用 `/tmp/braid-review-d82f28c/memory.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT192" --silent=false)`，确认全部 8/8 项（`error`、`panel`、`remount`、`pendingVerify`、`pendingFollowUp`、`retry`、`success`、`unchanged`）通过，并 `git apply -R` 干净回滚。
2. 临时应用 `/tmp/braid-review-d82f28c/prior.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t '^(?!.*WP-170).* > AUDIT(169|172|174|176|178|180|182|185|188|190)' --silent=false)`，确认全部 95/95 项历史用例通过并 `git apply -R` 干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 末尾补充永久回归测试：
   - `WP-193 P2-34` 参数化 8 场景（`error`、`panel`、`remount`、`pendingVerify`、`pendingFollowUp`、`retry`、`success`、`unchanged`），覆盖全部 5 种失败路径的按钮锁止、`memoryStale = true`、`memoryConflict = true`、`memoryError`、草稿保留、直接调用 `saveMemory(..., { allowOverwriteConflict: true })` 被 `memoryConflict` 拒收（0 次 `botMemorySave` IPC）、depth-0/depth-1 迟到核实不解锁旧 V2，以及后续重载（`retry`、`success`、`unchanged` 及失败后重试）干净恢复与同步采用。
   - 补充 `follow-up suppression` 回归测试：验证 depth-0 核实在途已收到重复分歧时发生重载失败，不仅保持预览锁止，且抑制无意义的 depth-1 跟进 `botGet`（总计保持 1 次）。
4. `pnpm exec biome ci apps/desktop/src/stores/bots.ts apps/desktop/src/features/bots/bots.test.tsx` 0 errors / 0 warnings，`vitest run src/features/bots/bots.test.tsx src/stores/bots.test.ts` 全绿。
5. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp193-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp193-target` 退出码 `0`，确认工作树内无 `target/` 且 `/tmp/braid-wp193-target` 已删除。
6. 按模板编写 `docs/handoff/WP-193.md`，在独立 worktree `wp/193-memory-reload-failure-lock` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
