# WP-71 源会话同步尾轮中途刷新自愈与非当天日期时间展示

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.1.2 体验打磨 |
| 类型 | Rust + 前端 |
| 依赖 | `v0.1.1`（WP-68 源会话同步对齐与窗口获焦自动刷新） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/71-external-sync-tail-refresh` |
| Worktree | `d:\proj\Braid-wp71` |

## 背景与实机根因

在 `v0.1.1` 实机使用中，用户一边在 Antigravity 桌面版进行长轮次对话（一轮可能耗时数分钟，含大量工具调用和中途进度播报），一边切回 Braid 查看会话时，再次触发同步失败：
`同步源会话失败：源会话与本地历史无法安全对齐，请核对源会话中的轮次`

对照本机 `braid.db` 已 100% 复现现场根因：

1. WP-68 的图片对齐已正常工作，19:52:37 自动同步时把长会话从第 63 轮成功同步到了第 93 轮（索引 92）。
2. 但 19:52:37 同步时，Antigravity 桌面版正处在**第 93 轮的半截**（刚跑到工具调用，最终回复尚未产出，`reply_len = 0`）。
3. ACP `session/load` 回放协议本身不携带“该轮是否已彻底结束”的标记，`crates/braid-acp/src/provider.rs` 在回放流末尾统一给最后一轮补发 `TurnCompleted`，导致 Braid 把这半截轮次以 `reply = ""`、`completed = true` 固化进了本地库。
4. 几分钟后 Antigravity 桌面版把第 93 轮真正答完（并继续聊了第 94～96 轮），下次同步时本地第 93 轮仍是空回复（或仅含中途进度文本），而源端第 93 轮已补齐完整回复，`sync_align` 判定 `local.reply != source.reply` 直接报 `CONFLICT`，永久锁死后续所有同步。
5. 此外，`append_history` 目前只更新 `last_event_seq` 而不更新 `tasks.updated_at`；当采用“截断并替换本地最后一轮”刷新尾轮时，如果仅靠 `lastEventSeq > prevSeq` 和增量 `events.after()`，前端内存里的 `useTranscriptStore` 不会替换已被改写的旧尾轮。

## 负责范围

- **对齐模型与尾轮刷新规划**：
  - `crates/braid-core/src/sync_align.rs`（升级对齐输出为 `SyncPlan`，支持安全检测本地最后一轮在源端的延续增长，补齐单元测试）
- **原子尾轮替换持久化**：
  - `crates/braid-store/src/events.rs`（新增原子事务方法 `replace_tail_history(task_id, target_seq, events, updated_at)`，并在同步落库时更新 `tasks.updated_at`；确保无 `turns` 行的旧库也能安全截断重建 FTS 索引）
- **核心同步编排**：
  - `crates/braid-core/src/session.rs`（`sync_external` 按 `SyncPlan` 执行纯追加或原子尾轮替换，替换时保留本地尾轮原有 `ContentBlock::Image` 图片块并更新 `updated_at`）
  - `crates/braid-core/tests/sync_external.rs`（补充端到端集成测试：中途空回复尾轮自愈、中途进度文本扩展自愈、本地尾轮原图保留、真正分叉回复仍严格报 `CONFLICT`、以及重复同步幂等零写入）
- **前端视图刷新与日期时间展示**：
  - `apps/desktop/src/features/conversation/ConversationHeader.tsx`
  - `apps/desktop/src/features/conversation/ConversationHeader.test.tsx`
  - `apps/desktop/src/features/conversation/turn-timeline.ts`
  - `apps/desktop/src/features/conversation/TurnTimelineRail.tsx`
  - `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx`
  - `apps/desktop/src/features/conversation/ConversationView.tsx`
  - `apps/desktop/src/features/conversation/ConversationView.test.tsx`

### 红线（不得修改）
- 不得修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`、`docs/contracts/CHANGELOG.md`；
- 不得放开 `apps/desktop/src-tauri/capabilities/main.json` 权限；
- 不得修改 `docs/STATUS.md`；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 安全尾轮延续识别（`crates/braid-core/src/sync_align.rs`）

1. 在 `SyncTurn<'a>` 中增加 `pub event_count: usize`（统计归属该轮的事件数，便于识别“回复仍为空但源端新增了工具调用”的中途进展）。
2. 将对齐结果升级为 `SyncPlan<'a>`：
   ```rust
   pub(crate) struct SyncPlan<'a> {
       /// 若为 Some(local_turn_id)，先从该本地尾轮的 TurnStarted 起截断再写入 source_turn_ids。
       pub replace_local_tail: Option<&'a str>,
       /// 按顺序需要写入的源端 turn_id（纯追加时为新增轮次；尾轮刷新时以刷新后的源端尾轮打头，后跟全部新增已完成轮次）。
       pub source_turn_ids: Vec<&'a str>,
   }
   ```
3. **严格的尾轮可延续判定 `tail_turn_match(local, source)`**（同时守住“半截同步自动自愈”与“真正分叉绝不覆盖”两条底线）：
   - 前 `0..local.len() - 1` 轮必须全部满足原有严格的 `turns_match`（且全部已完成；中间任意历史轮次不一致仍直接返回 `CONFLICT`）。
   - 对于最后 1 轮（`local_last` 与对应位置的 `source_last`）：
     - 首先必须满足**提示词与图片兼容匹配**（复用与 `turns_match` 相同的图片与提示词匹配规则；仅源端有图而本地无图、或两侧有图不一致、或提示词不同一律拒绝）。
     - 若完全一致（`normalize_text(&local_last.reply) == normalize_text(&source_last.reply)` 且 `source_last.event_count <= local_last.event_count` 且 `local_last.completed == source_last.completed`）：
       - 无需替换尾轮（`replace_local_tail: None`），仅追加 `source` 后续连续已完成轮次（无后续则 `source_turn_ids` 为空，走零写入无操作）。
     - 若源端该尾轮明显**延续/补齐**了本地尾轮，即满足以下条件：
       - `let local_reply = normalize_text(&local_last.reply);`
       - `let source_reply = normalize_text(&source_last.reply);`
       - `source_reply.starts_with(&local_reply)`（空字符串是任意字符串的前缀，天然覆盖本地空回复 -> 源端补齐完整回复，以及本地中途进度文本 -> 源端追加完整总结两种实机高频场景！），且满足以下任一增长条件：
         1. `source_reply.len() > local_reply.len()`（回复内容增长），或
         2. `source_last.event_count > local_last.event_count`（源端新增了工具调用/思考/完成事件），或
         3. `!local_last.completed && source_last.completed`（本地尾轮未收尾而源端已收尾）；
       - 则输出 `replace_local_tail: Some(local_last.id)`，`source_turn_ids` 包含 `source_last.id` 及之后全部连续已完成的源端新轮次！
     - 若 `local_reply` 非空但 `source_reply` **不以** `local_reply` 开头（说明回复被改写、回滚或分叉），或 `source_reply.len() < local_reply.len()`：仍严格返回 `BraidError::CONFLICT`！
   - 保持对源端头部偏移的唯一滑动窗口锚点逻辑兼容（先试 `start = 0`，未命中时扫描 `start in 1..=source.len() - local.len()`，仅唯一匹配时采纳，多处歧义仍返回 `CONFLICT`）。

### 2. 原子尾轮替换与 `updated_at` 同步（`crates/braid-store/src/events.rs` + `crates/braid-core/src/session.rs`）

1. 在 `crates/braid-store/src/events.rs` 中新增 `replace_tail_history(&self, task_id: &str, target_seq: u64, events: Vec<EventInput>, updated_at: i64) -> Result<Vec<TaskEventEnvelope>>`：
   - 在**单个 `TransactionBehavior::Immediate` SQLite 事务**内原子完成：
     1. 校验 `(task_id, target_seq)` 存在且为 `turnStarted` 事件；查找对应的 `turns.idx`（若存在则截断 `turns.idx >= idx`，若旧库缺失 `turns` 行也安全跳过不报错）；
     2. `DELETE FROM events WHERE task_id = ?1 AND seq >= ?2`；
     3. 重算截断后的 `previous = target_seq - 1`，将新的 `events` 连续插入（同时像 `append_history` 一样维护 `turns` 表的 `insert_turn` / `finish_turn`）；
     4. 重建该任务的 `search_documents` FTS 索引并刷新 `last_activity`；
     5. 更新 `tasks` 的 `last_event_seq`、`last_activity` 以及 `updated_at = max(updated_at + 1, ?new_ts)`（确保即使新尾轮事件数恰好 <= 旧尾轮事件数，`updated_at` 也严格递增，供前端准确识别变更）。
   - 同时确认纯追加路径（`sync_external` 中 `replace_local_tail.is_none()` 且有新事件时）也通过 `update_runtime` 或 `append_history` 更新 `tasks.updated_at`，让侧栏/元数据反映最新同步时间。
2. 在 `crates/braid-core/src/session.rs` 的 `sync_external` 中：
   - 根据 `SyncPlan`：
     - 若 `plan.source_turn_ids.is_empty()`：保持直接 `return Ok(current)`，不改库、不改 `updated_at`、不关闭热会话；
     - 若 `plan.replace_local_tail` 为 `Some(local_tail_id)`：
       - 从已读取的 `local` 事件列表中定位 `local_tail_id` 对应的 `TurnStarted` 及其 `seq` 和本地 `ContentBlock::Image` 列表；
       - 组装待写入的源端事件时，若源端刷新尾轮的 `TurnStarted` 不含图片而本地尾轮保留有 `ContentBlock::Image`，将本地图片块原样保留并回填到刷新后的 `TurnStarted` 上，绝不丢图；
       - 调用 `self.store.events().replace_tail_history(task_id, tail_seq, events, ts).await` 原子落库；
     - 若 `plan.replace_local_tail.is_none()`：沿用 `save_history` 纯追加并更新 `updated_at`；
   - 保持后续关闭陈旧热会话、`Idle -> Disconnected` 切换与 `broadcast_task_updated` 不变。

### 3. 前端无感刷新被替换的尾轮（`ConversationHeader.tsx` + `ConversationHeader.test.tsx`）

- 在 `ConversationHeader.tsx` 的 `syncSource(taskId)` 中：
  - 发起 `api.taskSyncExternal(taskId)` 前先读取当前任务快照的 `prevSeq = prev?.lastEventSeq` 和 `prevUpdatedAt = prev?.updatedAt`；
  - 收到返回的最新 `task` 后，先 `useTasksStore.getState().upsert(task)`；
  - 判断是否发生同步变更：`const changed = prev ? task.lastEventSeq !== prev.lastEventSeq || task.updatedAt !== prev.updatedAt : false;`；
  - 当 `changed` 为真时，调用 `void useTranscriptStore.getState().resetTask(taskId)`（确保无论是纯追加还是尾轮替换、即便事件总数碰巧持平，内存中的对话列表都会立刻以最新 SQLite 历史刷新，绝不残留半截旧尾轮！）；
  - 当无变更时（`!changed`），绝不调用 `resetTask`（零闪烁）。
- 在 `syncManually` 中，同样基于 `(latest.lastEventSeq !== prevSeq || latest.updatedAt !== prevUpdatedAt)` 判断展示 `"已同步源会话的新轮次"` 还是 `"源会话当前已是最新"`。
- 在 `ConversationHeader.test.tsx` 补齐测试：
  1. 尾轮替换导致 `updatedAt` 变化（即使 `lastEventSeq` 未增甚至略减）时，触发 `resetTask` 并提示 `"已同步源会话的新轮次"`；
  2. 源会话无变化（`lastEventSeq` 与 `updatedAt` 均未变）时，不触发 `resetTask` 并提示 `"源会话当前已是最新"`。

### 4. 非当天对话小圆点摘要与消息底部显示具体日期（`turn-timeline.ts` + `TurnTimelineRail.tsx` + `ConversationView.tsx`）

- **现状问题**：
  - `TurnTimelineRail.tsx`（第 281 行）的单个小圆点悬浮预览卡片右下角只调用 `formatTurnTime(openNode.turn.ts)` 显示 `HH:mm`（如 `19:50`），查看昨天或更早的展开圆点时看不出是哪一天；
  - `ConversationView.tsx`（第 210、513、817 行）的对话记录时间戳（回复底部复制/分支图标旁的时间，以及用户气泡的 `title`）也只显示 `HH:mm`（如 `19:31`），非当天对话缺乏日期上下文。
- **实现要求**：
  1. 在 `apps/desktop/src/features/conversation/turn-timeline.ts` 新增导出函数 `formatTurnDateTime(ts: number, nowMs = Date.now()): string`：
     - 与 `nowMs` 属于同一本地自然日（当天）：仅显示时间 `HH:mm`（如 `19:50`）；
     - 非当天（昨天及更早，或跨年）：显示具体日期 + 时间 `YYYY年M月D日 HH:mm`（如 `2026年12月8日 19:50`，与 Antigravity 展示风格保持一致）；
     - 保留原有 `formatTurnTime(ts)`（`HH:mm`）供自带日期标题的分组小长条浮层（`timeRange` 与单日清单行）继续使用，避免在单日清单里重复堆叠日期。
  2. 在 `TurnTimelineRail.tsx` 中，小圆点悬浮预览 tooltip 右下角（第 281 行）改用 `formatTurnDateTime(openNode.turn.ts, now)`（复用组件已有的跨午夜 `now` 刷新机制）。
  3. 在 `ConversationView.tsx` 中，将消息底部回复时间戳（第 817 行）与用户消息悬浮提示 `title`（第 513 行）改用 `formatTurnDateTime(item.ts)`（或在组件内复用午夜刷新时间戳），使非当天对话记录统一展示 `YYYY年M月D日 HH:mm`，当天保持简洁的 `HH:mm`。
  4. 补充前端单测（`TurnTimelineRail.test.tsx` 与 `ConversationView.test.tsx`）：覆盖当天仅展示 `HH:mm`、昨天与跨年消息在小圆点摘要和对话记录时间处均展示 `YYYY年M月D日 HH:mm`。

## 验收标准

- [ ] `sync_align.rs` 单元测试覆盖：尾轮空回复补齐完整回复、尾轮中途进度文本追加最终回复、尾轮回复为空但工具事件数增长、尾轮带图保留与刷新、非尾轮不一致仍拒、尾轮回复被改写/分叉/缩短仍拒、以及无变更返回空计划。
- [ ] `crates/braid-store` 单测覆盖 `replace_tail_history` 原子性、FTS 搜索索引重建与 `updated_at` 递增。
- [ ] `crates/braid-core/tests/sync_external.rs` 集成测试覆盖：模拟 19:52 半截同步（第 N 轮 `reply=""` + 工具调用）后，源端补齐第 N 轮回复并新增第 N+1 轮，再次调用 `sync_external` 自动无缝替换第 N 轮并追加第 N+1 轮（无重复轮次、`turns` 索引连续、本地原图保留、再次同步幂等无变更），以及真分叉回复仍报 `CONFLICT`。
- [ ] `ConversationHeader.tsx` 在尾轮替换与纯追加时均正确刷新 `useTranscriptStore` 并给出准确 toast，无变更时不闪烁，`ConversationHeader.test.tsx` 全部通过。
- [ ] 非当天消息在左侧小圆点悬浮摘要右下角和对话记录消息时间处均展示具体日期与时间（`YYYY年M月D日 HH:mm`），当天消息保持 `HH:mm`，且已有单测覆盖。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-71.md`。

## 交接

`docs/handoff/WP-71.md`。
