# WP-177 · 记忆清空摘录隔离、异步保存失败读失效与还原草稿标记清理

W4 · 分支 `wp/177-memory-clear-read-consistency` · 前置 [WP-175](../handoff/WP-175.md)（基线 `main` `5f62733`）。

修复 Astra 第六轮复审发现的三项长期记忆（`MEMORY.md`）并发一致性与草稿状态卫生缺陷（**P2-14**、**P2-15**、**P3-02**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `activeClearSessions` / `memoryClearSaveTokenSeq`、`clearInternalTracking` 对应清理行，以及 `loadMemory` / `setMemoryDraft` / `discardMemoryDraft` / `appendToMemoryDraft` / `saveMemory`）
- `apps/desktop/src/features/bots/BotMemoryTab.tsx`（仅在确需 UI 调整时修改）
- `apps/desktop/src/features/bots/bots.test.tsx`（P2-14、P2-15、P3-02 永久回归测试）
- 本包任务卡 `docs/tasks/WP-177-memory-clear-read-consistency.md` 与交接 `docs/handoff/WP-177.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.ts` 非记忆函数（`applyRunSnapshot`、`syncActiveAndStaleRunDetails`、`loadRunDetail`、`stopAll`、`inflightStopAll` 等）、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **P2-14（清空记忆在途期间从聊天带入摘录，清空成功后旧正文随摘录回流）**：
   - 在 `stores/bots.ts` 闭包中紧邻 `memoryDraftVersion` 新增 `activeClearSessions` 与 `memoryClearSaveTokenSeq`（并在 `clearInternalTracking()` 中同步清理）。
   - `saveMemory` 以 `isClear === true` 发起 RPC 时登记当前 Bot 的清空会话（绑定单调 `saveToken`）；`appendToMemoryDraft` 期间累加清空期追加摘录，`setMemoryDraft` 标记 `manuallyEdited = true`，`discardMemoryDraft` 重置清空期追加记录与手动编辑标志。
   - 清空 `saveMemory` **成功**时，若存在匹配 `saveToken` 且未被手动编辑的清空会话，则仅基于服务端已清空的正文（`""`）合入清空期追加的摘录（避免 `!loaded` 路径重复追加），彻底剔除清空前旧正文并保持 `memoryDraftFromResultByBot[botId] = true`。
   - 清空 `saveMemory` **失败**（冲突或普通错误）时清理该清空会话并保持 `currentDraft` 完好（保留原草稿及在途带入摘录，不回退 WP-175 P2-11）。
2. **P2-15（先发出的 `loadMemory` 晚于 `saveMemory` 冲突或失败返回，覆盖错误或将旧 V1 标为最新冲突预览）**：
   - 在 `saveMemory` 的 `catch` 分支及两处早期冲突守卫中递增 `memoryReqSeq` 使此前所有在途 `loadMemory` 立即失效，并同步复位 `memoryLoadingByBot[botId] = false`。
   - 保留 `memoryErrorByBot[botId]`；发生 `memoryConflict` 时保持 `memoryConflictByBot[botId] = true` 与 `memoryConflictServerLoadedByBot[botId] = false`，强制通过新的 `loadMemory` 确认磁盘最新版本后再解锁采用/覆盖按钮。
3. **P3-02（手动删掉带入摘录还原至基线 V1 后残留 `memoryDraftFromResultByBot`，外部更新 V2 时重新加载触发误冲突）**：
   - 双重防护：
     1. `setMemoryDraft` 在 `cachedMemory !== undefined && markdown === cachedMemory.markdown && !state.memoryConflictByBot[botId] && !pendingMemoryExcerpts.has(botId)` 时清除 `memoryDraftFromResultByBot[botId] = false`。
     2. `loadMemory` 移除多余的 `(fromResult && existingDraft !== memory.markdown)` 旁路条件，仅在 `existingDraft !== undefined && (hasUnsavedDraft || wasConflicted)` 时进入保留/冲突分支，杜绝已还原至基线的草稿误报冲突，同时保留所有真实未保存与无基线草稿保护。

## 验收标准

1. 临时应用 `/tmp/braid-review-5f62733/repro.patch` 中的 `bots.test.tsx` 变更，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx -t AUDIT176 --silent=false)`，确认全部 4 个参数化用例（`clear`、`revert`、`failure`、`conflict`）通过，随后干净回滚补丁。
2. 既有 `apps/desktop/src/features/bots/bots.test.tsx` 与 `apps/desktop/src/stores/bots.test.ts` 全部通过（含 WP-169、WP-172、WP-175 回归）。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化覆盖 P2-14（成功清空隔离旧正文与失败清空保留草稿）、P2-15（冲突与普通错误下迟到 V1 `loadMemory` 失效）及 P3-02（手动还原基线清理标记并无冲突加载 V2）的永久回归测试。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR` 并在验证后彻底清理）。
5. 按模板编写 `docs/handoff/WP-177.md`，在独立 worktree `wp/177-memory-clear-read-consistency` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
