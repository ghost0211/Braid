# WP-175 · 记忆异步保存与清空草稿保护

W4 · 分支 `wp/175-memory-async-save-draft-guard` · 前置 [WP-172](../handoff/WP-172.md)（基线 `main` `a47d0d7`）。

修复 Astra 第五轮复审发现的两项长期记忆（`MEMORY.md`）异步保存与清空草稿保护缺陷（**P2-11**、**P2-12**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `SaveMemoryOptions`、记忆草稿版本追踪 `memoryDraftVersion`、`clearInternalTracking` 清理行以及 `loadMemory` / `setMemoryDraft` / `discardMemoryDraft` / `appendToMemoryDraft` / `saveMemory`）
- `apps/desktop/src/features/bots/BotMemoryTab.tsx`（`handleConfirmClear` 传递 `{ clear: true }` 与失败状态复位）
- `apps/desktop/src/features/bots/bots.test.tsx`（P2-11、P2-12 永久回归测试）
- 本包任务卡 `docs/tasks/WP-175-memory-async-save-draft-guard.md` 与交接 `docs/handoff/WP-175.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、同步模块（`sync.ts`、`sync.test.ts`）、`stores/bots.ts` 非记忆字段/Run 详情同步逻辑、`docs/STATUS.md`、`docs/research/bots-validation.md` 以及 `/tmp/braid-review-*`。

## 实现要求

1. **P2-11（清空记忆触发冲突或失败时静默覆盖用户草稿）**：
   - **Store 层（`stores/bots.ts`）**：扩展 `SaveMemoryOptions` 增加可选 `clear?: boolean`，将待提交的保存/清空正文 `markdown` 与编辑器草稿 `memoryDraftByBot[botId]` 彻底解耦：
     - 移除 `saveMemory` 在 RPC 发起前及早期冲突守卫中对 `memoryDraftByBot[botId]` 的预写入；
     - 在 `catch` 失败分支中，若为清空操作（`options?.clear === true` 或非空草稿上的空串提交）或提交后草稿已更新，严格保留 `state.memoryDraftByBot[botId]`，永不回写 `""` 或旧载荷；
     - 仅在 RPC 成功且在途期间无新草稿变更时，才将 `memoryDraftByBot[botId]` 更新为 `saved.markdown`（即服务端确认清空后再清空编辑器）。
   - **UI 层（`BotMemoryTab.tsx`）**：`handleConfirmClear` 调用 `saveMemory(profile.id, "", undefined, { clear: true })`，成功与失败均关闭确认弹窗，失败且未加载最新服务端预览时同步复位 `reloadedForConflict`，冲突面板展示期间编辑器正文保持完整草稿。
2. **P2-12（保存记忆在途期间从聊天带入摘录，旧保存返回后摘录被静默清空）**：
   - **Store 层（`stores/bots.ts`）**：
     - 在闭包内新增 `memoryDraftVersion: Map<BotId, number>`（随 `clearInternalTracking` 清理），在 `setMemoryDraft`、`discardMemoryDraft`、`appendToMemoryDraft`（含延迟 `pendingMemoryExcerpts` 路径）以及 `loadMemory` 实际合入待追加摘录或显式丢弃草稿时递增；
     - `saveMemory` 提交前快照 `draftVersionAtSubmit`、`draftAtSubmit` 与 `pendingAtSubmit`；
     - `saveMemory` 成功回调中递增 `memoryReqSeq` 并将 `memoryLoadingByBot[botId]` 复位为 `false`（防止在途切回 Tab 触发的旧 `loadMemory` 后返回时回滚 `memoryByBot` 或卡死 `memoryLoadingByBot`），仅删除未发生变化的 `pendingMemoryExcerpts`（新排队的延迟摘录一并合入草稿），且当在途期间草稿发生变化时保留 `currentDraft` 与 `memoryDraftFromResultByBot[botId]`，仅更新 `memoryByBot` / `memoryBaseRevisionByBot` 至新版本以便用户继续保存新摘录；
     - `saveMemory` 失败回调中检测到在途草稿变更时同样保留最新草稿与 `fromResult` 状态，不得回写旧提交载荷。

## 验收标准

1. 临时应用 `/tmp/braid-review-c2bd3a1/repro.patch`，运行 `src/features/bots/bots.test.tsx -t AUDIT174` 确认 P2-11（`AUDIT174 failed clear conflict must keep draft`）与 P2-12（`AUDIT174 save and append excerpt from chat`）两项复现用例全部通过，随后干净回滚补丁。
2. 既有 `apps/desktop/src/features/bots/bots.test.tsx` 与 `apps/desktop/src/stores/bots.test.ts` 全部通过（含 WP-169、WP-172 回归）。
3. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化永久回归测试，覆盖：
   - P2-11：V1 未保存草稿 + 外部 V2 + 清空记忆碰撞冲突时展示冲突面板且草稿完好（支持重载 V2 预览与覆盖保存）、非冲突错误清空同样保留草稿、无冲突成功清空在 RPC 在途期间保留草稿并在服务端确认后清空编辑器；
   - P2-12（保存成功）：`botMemorySave` 在途时切聊天点击「带入记忆草稿」追加摘录，旧保存落盘 V1 后摘录、`有未保存更改` 与来源提示横幅均保留，再次点击「保存记忆」干净持久化至新版本；
   - P2-12（保存失败与 `loadMemory` 竞态）：在途保存拒绝时仍保留新带入摘录；保存先于切回 Tab 触发的旧 `loadMemory` 完成时，`memoryLoadingByBot` 立即复位且迟到的旧 V0 `loadMemory` 无法回滚 V1 或丢失摘录。
4. 全仓 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR` 并在验证后清理）。
5. 按模板编写 `docs/handoff/WP-175.md`，在独立 worktree `wp/175-memory-async-save-draft-guard` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
