# WP-125：长会话发送卡顿根治与流式主线程减负

- **分支**：`wp/125-long-session-perf`
- **工作区**：`/home/chentao/projects/Braid-wp125`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**
- **并行隔离**：与 `WP-123`、`WP-124`、`WP-126` 在全部业务源码文件 100% 零交集（不触碰 `PromptEditor.tsx`、`NewTaskView.tsx`、`queue.ts`、`ssh.rs`、`diff.rs`、`features/usage/**`、`features/{board,compare,workflows,schedules}/**`、`styles/shell.css`）。

---

## 1. 背景与目标

当单会话累积到 120+ 轮（包含几十张内嵌 Base64 截图与大量工具输出）后，点击「发送」会让发送按钮转圈数秒才发出，同时流式输出期间主线程也在频繁重复扫描全量历史。

排查定位出根因如下，本工作包前后端一次性彻底根治：

### 后端发送热路径优化（消除“点击发送转圈数秒”）
1. **消除 `find_persisted_pending_prompt_questions` 全量反序列化 2,000 条事件的灾难（主因）**：
   - 现状：[session.rs](crates/braid-core/src/session.rs) 每次 `prompt_locked` 在内存无待答问卷（99.9% 的发送）时都会调用 [find_persisted_pending_prompt_questions](crates/braid-core/src/question.rs)，通过 `store.events().after(..., last_seq - 2000, 1000)` 执行 `SELECT * FROM events` 拉取最近 2,000 行并逐行 `serde_json::from_str`——包括几 MB 一张的 `TurnStarted` Base64 截图与超大 `ToolCallUpdated` 载荷！
   - **修复**：在 `crates/braid-store/src/events.rs` 新增精准查询方法（如 `trailing_question_events_after_last_turn(&self, task_id: &str, min_seq: u64) -> Result<Vec<TaskEventEnvelope>>`）：
     - 第一步仅扫描列 `seq` / `type`（**绝不读取 `payload` 列，完全避免触发 SQLite 溢出页读取**）：
       `SELECT seq FROM events WHERE task_id = ?1 AND seq > ?2 AND type = 'turnStarted' ORDER BY seq DESC LIMIT 1`
       求得扫描下界 `effective_after = max(min_seq, last_turn_started_seq)`；
     - 第二步仅拉取 `effective_after` 之后 `type IN ('questionRequested', 'questionResolved')` 的行并反序列化 `payload`；
     - 99.9% 无待答问卷的场景返回 0 行、**0 次 JSON 解析**、耗时从数秒降至 **< 1 ms**；语义与原 `find_persisted_pending_prompt_questions` 100% 等价（包括跨越窗口无 `turnStarted` 的边界情况，以及 `BlockingRpc` 覆盖同 `item_id` 的 `PromptReply` 逻辑）。
2. **合并 `persist_prepared_prompt` 的 3 次写事务为 1 次原子事务 & 去掉重复 `event_bus.flush()`**：
   - 现状：`prompt_locked` 先调一次 `self.event_bus.flush().await`，紧接着 `persist_prepared_prompt` 又调第二次 `self.event_bus.flush().await`，然后连续执行 3 个独立 SQLite 写事务（`turns.insert`、`events.append`、`tasks.update_runtime`），在 `PRAGMA synchronous = FULL` 下造成 3 次独立磁盘 `fsync`。
   - **修复**：
     - 在 `crates/braid-store/src/events.rs` 新增单事务方法 `prepare_turn(task_id, turn_id, content, started_at) -> Result<(Turn, TaskEventEnvelope, Task)>`，在同一个 `TransactionBehavior::Immediate` 事务内原子完成：`turns::insert_turn` + 插入 `TurnStarted` 事件 + `search::index_events` + 更新 `tasks`（`last_event_seq`、`last_activity`、`status = 'starting'`、`unread = 0`、`updated_at`）并返回更新后的 `Task`（可复用于 `crates/braid-store/src/tasks.rs` 的 `task_from_row`）；
     - 保留 `persist_prepared_prompt` 外部调用方（`create_task` 与 `prompt_locked`）语义不变，通过参数避免在已刚 `flush()` 过的 `prompt_locked` 中二次空等 `event_bus.flush().await`。
     - 注意：不要改动 `EventBus::handle_turn_completed` 的 `TurnCompleted` 顺序语义，避免影响并发调度既有契约。

### 前端长会话主线程减负（120+ 轮发送瞬间与流式过程保持顺滑）
3. **写时拷贝 `transcript.ts` 归约器**：
   - 优化 `apps/desktop/src/stores/transcript.ts` 的 `cloneForFold` / `reduce`：不再对每条流式事件盲目全量拷贝 `index`、`toolByRawItemId`、`childToolParent`、`turns`、`availableCommands`、`latestPlan`、`pendingPermissions`、`pendingQuestions`、`session`、`tokenTotals`，仅在对应集合实际发生写入时做浅拷贝（高频 `messageDelta` / `reasoningDelta` 更新已有 item 时仅复制 `items` 数组与被改项，**不复制包含数千 key 的 `index` / `toolByRawItemId` 字典**）。
4. **按消息对象缓存正则扫描，消除 O(N) 全历史重算**：
   - `apps/desktop/src/features/artifacts/artifacts.ts`：为 `extractPathsFromMarkdown(text)` 增加有界/WeakMap 级缓存（或在 `collectArtifacts` 中按 `TranscriptItem` 对象的 `WeakMap` 缓存单条消息抽取出的候选路径数组），让 `PlanArtifactBanner` 与 `ArtifactsPanel` 在 `items` 追加新事件时对已定稿的 120 轮历史消息做到 O(1) 命中；
   - `apps/desktop/src/features/conversation/turn-timeline.ts`：为 `plainPreview(markdown)` 增加按文本/item 缓存，避免每次流式 delta 对前 120 轮全量重跑 5 组 Markdown 清洗正则；
   - `apps/desktop/src/features/conversation/ConversationHeader.tsx`：移除对整个 `useTranscript` 对象的宽订阅，改为仅订阅 `session` 与按需派生的 `imported` 布尔状态（以及不触发整栏高频重渲染的精准 selector）；
   - `apps/desktop/src/features/composer/Composer.tsx`：避免因订阅完整 `useTranscriptItems(task.id)` 导致每次流式 `messageDelta` 都重渲染整个输入框与重扫全部 2,000+ items；改用稳定只依赖用户消息数量的 selector 或在 `transcript.ts` 中增量维护 `userPromptHistory` / 按 `turns.length` 稳定派生。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust**：
  - `crates/braid-store/src/{events.rs, tasks.rs}`
  - `crates/braid-core/src/{question.rs, session.rs}`
- **前端**：
  - `apps/desktop/src/stores/transcript.ts`（及 `transcript.test.ts` / `transcript.integration.test.ts`）
  - `apps/desktop/src/features/artifacts/artifacts.ts`（及 `artifacts.test.tsx`）
  - `apps/desktop/src/features/conversation/{ConversationView.tsx, ConversationHeader.tsx, PlanArtifactBanner.tsx, turn-timeline.ts}`（及对应 `*.test.ts(x)`）
  - `apps/desktop/src/features/composer/Composer.tsx`（及 `composer.test.tsx`）
- **交接**：`docs/handoff/WP-125.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-git/**`、`crates/braid-core/src/{core.rs, diff.rs, event_bus.rs}`
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/queue.ts`
- `apps/desktop/src/features/composer/{prompt.ts, attachments.ts, PromptEditor.tsx, NewTaskView.tsx}`
- `apps/desktop/src/features/{usage,board,compare,workflows,schedules}/**`
- `apps/desktop/src/styles/**`、`apps/desktop/src/components/ui/**`、`apps/desktop/src/i18n/**`

---

## 3. 验收标准

1. **Rust 正确性与性能回归测试**：
   - `crates/braid-store/src/events.rs` & `crates/braid-core/src/question.rs`：
     - 覆盖新 `trailing_question_events_after_last_turn` 的全部边界场景（最后 `turnStarted` 之前有旧问卷但已被新轮次覆盖、最后 `turnStarted` 之后有未解决 `PromptReply`、同 `item_id` 的 `BlockingRpc` 覆盖 `PromptReply`、已有 `QuestionResolved`、超过 2000 窗口、含多条大体积 Base64 图片 `TurnStarted` 与大 `ToolCallUpdated` 载荷时仍亚毫秒完成）；
     - 覆盖 `prepare_turn` 单事务原子性（`turns`、`events`、`search_documents`、`tasks.status=Starting`/`unread=false`/`last_event_seq` 全部一致，不存在任务返回 `NotFound` 且零脏数据）；
     - `crates/braid-core/tests/instant_prompt.rs` 与全部既有 `braid-core` / `braid-store` 测试全绿。
2. **前端单测与基准回归**：
   - 覆盖 `transcript.ts` 写时拷贝不修改旧状态对象（保持不可变性）且在更新已有 `messageDelta` 时复用未变更的 `index`/`toolByRawItemId`/`turns` 引用；
   - 覆盖 `collectArtifacts` / `extractTurnAnchors` 在历史消息未变更时的缓存一致性与 120 轮规模下的正确性；
   - 既有 `transcript*.test.ts`、`ConversationView.test.tsx`、`composer.test.tsx`、`artifacts.test.tsx` 全绿。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-125.md`，在本分支提交，不推送、不合并 `main`。
