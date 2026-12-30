# WP-191 · 记忆核实恢复版本守卫（防止 V1 → V2 → V1 磁盘恢复被误判为重复旧 V1）

W4 · 分支 `wp/191-memory-restore-reverify-guard` · 前置 [WP-189](../handoff/WP-189.md)（基线 `main` `5f89c14`）。

修复 Astra 第十二轮复审发现的长期记忆（`MEMORY.md`）核实误解锁回归（**P2-32**）：

1. 基于 V1 的记忆编辑器存在未保存草稿。先发起的两条元数据查询 `old` 与 `newer`（`botGet` + `botList` 或 `botList` + `botGet`）均早于后续的 `loadMemory(V2)`；`old` 读取 V1 后暂缓交付，`newer` 暂缓实际读盘。
2. 磁盘被外部更新为 V2，用户点击“重新加载”加载 V2 冲突预览（`memoryConflictByBot = true`、`memoryConflictServerLoadedByBot = true`）。
3. 放行 `old` 交付 V1：与已加载的 V2 冲突预览分歧，Store 立即锁止 `memoryConflictServerLoadedByBot = false` 并触发轻量核实 `reverify #1`（`triggeredByRevs = { V1 }`）；`reverify #1` 读到 V2 后暂缓交付。
4. 在 `restoreList` / `restoreProfile` 场景中，磁盘内容随后被外部恢复回原始 V1（与初始 V1 拥有完全相同的 SHA-256 哈希），`newer` 此时读盘得到 V1 并在 `reverify #1` 仍在途期间交付；而在 `duplicate` 对照场景中，磁盘保持 V2，`newer` 早在 V2 之前就已读到原始 V1 并在 `reverify #1` 仍在途期间交付。
5. 此前 `taintInflightMemoryReverification` 看到 `V1` 已在 `active.triggeredByRevs` 中，便将第二次 V1 直接忽略为重复通知；随后 `reverify #1` 交付早前读到的 V2 时误将预览重新解锁，导致用户在 `restoreList` / `restoreProfile` 中点击“采用最新版本替换草稿”后草稿被已过期的 V2 替换，而磁盘实为恢复后的 V1。

同时必须保持同步采用契约兼容性：历史复审回归（`AUDIT176` / `AUDIT178` / `AUDIT185`）以及第十二轮 `memory.patch` 均要求点击“采用最新版本替换草稿”按钮后同步生效（无需等待异步 IPC），且 `restoreList` / `restoreProfile` 在点击前即处于锁止态（`adopt === null`），`duplicate` / `reload` 在点击前即处于解锁态（`adopt !== null` 且同步替换为磁盘最新内容）。因此采用 **Store 层有界确认 + 深度上限失败关闭（Bounded Post-Disagreement Confirmation + Depth-1 Fail-Closed）** 方案，而非将 Adopt 改为异步读取。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（**仅限** `inflightMemoryReverifications` 记录类型、`taintInflightMemoryReverification()` 以及 `reverifyMemoryRevisionOnDisagreement()`；严禁改动 `clearInternalTracking()`、`applyRunSnapshot()`、`loadRunDetail()`、`stopAll()`、`fetchSummariesInternal()`、`loadBotDetail()`、`loadMemory()`、`saveMemory()`，确保与并行工作包 WP-190 零合并冲突）
- `apps/desktop/src/features/bots/bots.test.tsx`（仅更新 WP-189 阶段一注释说明并在文件末尾补充 P2-32 永久回归测试）
- 本包任务卡 `docs/tasks/WP-191-memory-restore-reverify-guard.md` 与交接 `docs/handoff/WP-191.md`

严禁修改 `sync.ts`、`sync.test.ts`、`bots-detail-hydration.test.tsx`、`BotMemoryTab.tsx`、`stores/bots.test.ts`、Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **在途重复分歧标记（`apps/desktop/src/stores/bots.ts`）**：
   - 在现有 `inflightMemoryReverifications` 值类型中增加 `sawRepeatedDisagreementWhileInFlight: boolean`（不新增 Map，不改动 `clearInternalTracking()`）。
   - 在 `taintInflightMemoryReverification(botId, observedMemRev)` 及 `reverifyMemoryRevisionOnDisagreement` 的 `if (existing)` 合并分支中：
     - 若 `observedMemRev` 不在 `triggeredByRevs` 中（如未见第三版本 `third` / WP-189 阶段二），保持标记 `taintedByNewDisagreement = true`（0 额外 RPC 立即失败关闭）。
     - 若 `observedMemRev` 已在 `triggeredByRevs` 中（可能是 `duplicate` 或 `restoreList`/`restoreProfile`），标记 `sawRepeatedDisagreementWhileInFlight = true`；在 `reverify #1` 仍在途或出错时**不**额外发起 `botGet`，维持 WP-185 合并与失败不重试不变量。
2. **有界确认与深度上限失败关闭（`reverifyMemoryRevisionOnDisagreement`）**：
   - 新增可选第 4 参数 `followUpDepth = 0`。
   - 保留既有 **Case A**（时钟/缓存被取代）、**Case B**（在途基线漂移）与 **Case C**（未见第三版本污染立即失败关闭，0 额外 RPC）。
   - 新增 **Case C2**（`record.sawRepeatedDisagreementWhileInFlight` 且返回版本等于 `revAtStart` 或 `cachedMem.revision`）：
     - 若 `followUpDepth < 1`：在 `set(...)` 内置局部标志 `needsFollowUpConfirm = true` 并返回 `{}`（不解锁 `memoryConflictServerLoadedByBot`、不推进 `memoryRevAppliedAt`）；`set(...)` 结束后若 `epochAtStart === storeEpoch`，仅当当前 Map 项仍为 `record` 时移除之，并返回 `reverifyMemoryRevisionOnDisagreement(botId, epochAtStart, undefined, followUpDepth + 1)` 发起**至多 1 次**有界确认 `botGet`：
       - `restoreList` / `restoreProfile`：立即读盘得到 `V1 !== V2`，更新 `summaries`/`profilesById` 为 V1、置 `memoryStaleByBot = true`、保持 `memoryConflictServerLoadedByBot = false`。
       - `duplicate`：立即读盘确认仍为 `V2 === V2`，清 `memoryStaleByBot = false` 并解锁 `memoryConflictServerLoadedByBot = true`。
       - 确认 `botGet` 遭遇 RPC 错误时静默吞错，保持安全锁止，无重试循环。
     - 若 `followUpDepth >= 1`（深度上限耗尽，例如确认期又到达第 3 条重叠分歧）：**失败关闭**，绝不再发起第 3 次 `botGet`（严格上限共 2 次 `botGet`，零递归/循环），保持 `memoryConflictServerLoadedByBot = false` 并置 `memoryStaleByBot = true` 引导显式重载。
   - 保持 `.finally(...)` 仅在 `inflightMemoryReverifications.get(botId) === record` 时删除，确保链式确认记录不被旧回调误删。

## 验收标准

1. 临时应用 `/tmp/braid-review-5f89c14/memory.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t "AUDIT190" --silent=false)`，确认全部 5/5 项（`restoreList`、`restoreProfile`、`duplicate`、`third`、`reload`）通过，且 `restoreList`/`restoreProfile` 输出 `{ adopt: false, stale: true, editor: 'my unsaved draft', disk: 'initial memory v1', summaryMatches: true }`、`duplicate`/`reload` 输出 `adopt: true` 且 `editor === disk`，并 `git apply -R` 干净回滚。
2. 临时应用 `/tmp/braid-review-5f89c14/prior.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t '^(?!.*WP-170).* > AUDIT(169|172|174|176|178|180|182|185|188)' --silent=false)`，确认全部 81/81 项历史用例通过并 `git apply -R` 干净回滚。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 末尾补充永久回归测试：
   - `WP-191 P2-32` 参数化 5 场景（`restoreList`、`restoreProfile`、`duplicate`、`third`、`reload`），覆盖 `summaryMatches`、`memoryStale`、Adopt 锁止/同步解锁、草稿保护与手工重载恢复。
   - `WP-191 P2-32 (depth-capped fail-closed on 3-request overlapping chain & follow-up RPC failure)`，覆盖确认期间第 3 条重叠分歧触发深度上限失败关闭（严格至多 2 次 `botGet`、零递归）以及确认 `botGet` RPC 失败维持安全锁止直至手工重载。
4. `pnpm exec biome ci apps/desktop/src/stores/bots.ts apps/desktop/src/features/bots/bots.test.tsx` 0 errors / 0 warnings，`vitest run src/features/bots/bots.test.tsx src/stores/bots.test.ts` 全绿。
5. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp191-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp191-target` 退出码 `0`，确认工作树内无 `target/` 且 `/tmp/braid-wp191-target` 已删除。
6. 按模板编写 `docs/handoff/WP-191.md`（说明为何选择有界确认 + 深度上限失败关闭而非异步 Adopt），在独立 worktree `wp/191-memory-restore-reverify-guard` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
