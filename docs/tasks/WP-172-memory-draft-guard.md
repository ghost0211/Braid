# WP-172 · 记忆首次读取失败与统一刷新草稿保护

W4 · 分支 `wp/172-memory-draft-guard` · 前置 [WP-169](../handoff/WP-169.md)（基线 `main` `d42e794`）。

修复 Astra 第四轮复审发现的两项长期记忆（`MEMORY.md`）前端草稿保护缺陷（**P2-05**、**P2-06**）。

## 负责范围

- `apps/desktop/src/features/bots/BotMemoryTab.tsx`
- `apps/desktop/src/stores/bots.ts`（仅限记忆加载 / 草稿 / 冲突相关逻辑）
- `apps/desktop/src/i18n/{zh-CN.ts,en.ts}`（记忆首次加载失败提示与重试文案）
- `apps/desktop/src/features/bots/bots.test.tsx`（永久回归测试）
- 本包任务卡 `docs/tasks/WP-172-memory-draft-guard.md` 与交接 `docs/handoff/WP-172.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）与 `docs/STATUS.md`。

## 实现要求

1. **P2-05（首次 `botMemoryGet` 失败后草稿丢失，UI + Store 双防线）**：
   - **UI 层（`BotMemoryTab.tsx`）**：在 `!memory`（首次成功加载完成前）禁用 `<Textarea>`、保存按钮与清空按钮；当 `!memory && !loading && error` 时，在错误横幅内提供清晰的重试提示与重试加载按钮（页头「重新加载」同样保持可用）；保持 `hasUnsavedChanges` 在 `memory === undefined` 时准确反映非空草稿状态。
   - **Store 层（`stores/bots.ts`）**：加固 `loadMemory`，当 `options?.preserveDraft !== false` 且存在无基准版本的非空草稿（`prevMemory === undefined && existingDraft.length > 0 && existingDraft !== memory.markdown`）时保留草稿（并合入待追加摘录）；若磁盘非空且内容不同，标记 `memoryConflictByBot[botId] = true` 与 `memoryConflictServerLoadedByBot[botId] = true` 以展示磁盘预览和显式二选一；若磁盘为空，则保留草稿、无冲突并将 `memoryBaseRevisionByBot[botId]` 对齐为 `memory.revision`。
2. **P2-06（页头与陈旧横幅「重新加载」静默丢弃未保存/冲突草稿）**：
   - **UI 层（`BotMemoryTab.tsx`）**：将页头「重新加载」、外部更新横幅「重新加载」、冲突面板加载按钮及首次失败重试按钮统一为 `loadMemory(profile.id, { preserveDraft: true })`，不再在任何刷新入口传入 `preserveDraft: false`；刷新进入或保持冲突态时确保 `hasLatestServerPreview` 立即就绪；仅显式点击「放弃未保存更改」或冲突面板「采用最新版本替换草稿」才丢弃草稿。
   - **Store 层（`stores/bots.ts`）**：统一 `loadMemory` 中 `options?.preserveDraft !== false` 分支：`hasUnsavedDraft`、冲突态或带入结果草稿均保留用户草稿并在磁盘变更时进入冲突预览态；无未保存更改且无冲突时，即便传入 `{ preserveDraft: true }` 也平滑加载磁盘最新版本，不制造误冲突。
3. **双语与样式**：新增文案同步补齐 `zh-CN.ts` 与 `en.ts`，样式仅复用现有 `styles/tokens.css` token 与 `.bots-banner` 组件结构。

## 验收标准

1. 临时应用 `/tmp/braid-review-d42e794/repro.patch`，运行 `src/features/bots/bots.test.tsx` 中两项记忆 `AUDIT172` 复现用例均通过，随后干净回滚补丁。
2. 在 `apps/desktop/src/features/bots/bots.test.tsx` 固化永久回归测试，覆盖：
   - P2-05 UI：首次 `botMemoryGet` 失败后编辑器/保存/清空禁用，内联重试加载 V1 后恢复可编辑（含中英文验证）；
   - P2-05 Store 纵深防线：无 `memoryByBot` 时的草稿在磁盘非空时保留并触发冲突预览、磁盘为空时保留且可直接保存；
   - P2-06 冲突态页头重载：碰撞冲突期间点页头「重新加载」保留草稿、维持冲突并展开 V2 预览与显式采用/覆盖按钮；
   - P2-06 非冲突未保存草稿与未修改态重载：未修改态点陈旧横幅或页头「重新加载」平滑更新无误冲突；有未保存草稿且外部变更时点页头「重新加载」保留草稿并展示冲突预览。
3. 定向 Vitest、Biome、TypeScript 与全仓 `pnpm check` 全部通过。
4. 按模板编写 `docs/handoff/WP-172.md`，在独立 worktree `wp/172-memory-draft-guard` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
