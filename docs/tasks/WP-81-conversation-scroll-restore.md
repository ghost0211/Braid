# WP-81 切换会话与源会话同步的滚动落位根治

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.1 体验打磨 |
| 类型 | 纯前端（虚拟滚动状态机 + Transcript 原子重载） |
| 依赖 | `main`（已合入 WP-80） |
| 契约变更 | 无（零契约变更、零 SQLite 迁移、零 Rust 改动） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/81-conversation-scroll-restore` |
| Worktree | `d:\proj\Braid-wp81` |

## 背景与根因分析

在 `v0.2.0` 实机使用中，用户从短会话（如 WP-80 任务会话）切换回一个包含百余轮历史且刚产出新回复的长会话（例如导入的 Antigravity 会话）时，未点击任何时间轴小圆点或滚动条，界面却莫名其妙落位在历史中部（例如昨天的某轮对话），时间轴同步展开了历史分组，右下角同时浮出 `↓ 99+ 条新内容` 徽章。

经对 `ConversationView.tsx`（2160–2317 行）、`ConversationHeader.tsx`（66–89、202–234 行）与 `stores/transcript.ts`（769–946 行）逐行排查，确认存在 **4 条相互叠加的直接根因**：

1. **恢复帧被提前清空与中途取消（`ConversationView.tsx:2182-2190`）**：
   - `useLayoutEffect` 在调用 `requestAnimationFrame` **之前**就同步执行了 `restoreRef.current = null`。
   - 切回有新回复的会话时，`ensureTask` 补拉增量或新事件到达会导致依赖 `[items?.length, transcript?.lastSeq, transcript?.ready]` 立即变化，触发 effect cleanup 执行 `cancelAnimationFrame(frame)`；下一次执行时 `restoreRef.current` 已是 `null`，导致滚底恢复被永久吞掉，DOM 容器直接沿用上一个短会话残留的 `scrollTop`（落在长会话的历史前半段）。
2. **`handleScroll` 在切任务恢复期与内容增长期误判退出跟随（`ConversationView.tsx:2260-2303`）**：
   - 多个任务复用同一个 `<div ref={scrollRef}>` DOM 节点，但切换 `activeTaskId` 时 `lastScrollTopRef` 未重置且 `handleScroll` 未屏蔽 `restoreRef` / 恢复帧期间的浏览器自动 clamp `scroll` 事件。
   - 当 `followingRef.current === true` 且因新消息到来或虚拟列表测量行高导致 `scrollHeight` 突增（`scrollTop` 未上移即 `delta >= -1`，仅 `distance > 80px`）时，line 2279 的 `else if (distance > FOLLOW_THRESHOLD_PX)` 会错误把 `nextFollowing` 置为 `false`，直接锁死在半腰位置并覆盖 `taskScrollPositions`。
3. **长会话仅单帧 `scrollTop = scrollHeight` 且未关闭跟随态虚拟测量回拉**：
   - `rowEstimate` 对 Agent 回复估高偏小（`56px`），百轮会话初次挂载估高远小于实测高度；单帧设 `scrollTop = scrollHeight` 后，TanStack Virtual 挂载并测量底部真实行高时会产生大量高度增量与 `shouldAdjustScrollPositionOnItemSizeChange` 反向微调，进一步触发 `delta < -1` 误退出跟随。
4. **`useTranscriptStore.resetTask` 非原子先清空再分页写入（`stores/transcript.ts:939-946`）**：
   - `ConversationHeader.tsx` 对导入的外部会话（如 Antigravity 桌面版会话）在切换回访超过 30 秒冷却期后会自动调用 `taskSyncExternal`；一旦检测到新回复，就会触发 `resetTask(taskId)`。
   - 当前 `resetTask` 先把 `tasks[taskId]` 立刻重置为 `emptyState`（`items: []`、`lastSeq: 0`、`ready: false`），导致视图闪白成骨架屏并将 `scrollTop` 归零，随后每 1000 条分页触发一次渲染（第 1 页恰停在昨天的轮次）；若在第 1 页（`lastSeq = 1000`）附近误退出跟随，则 `unseenBaseRef` 被锁死在 `1000`，后续分页加载完毕后就会正好停在昨天并显示 `↓ 99+ 条新内容`。

## 负责范围

- `apps/desktop/src/features/conversation/ConversationView.tsx`
- `apps/desktop/src/stores/transcript.ts`
- `apps/desktop/src/features/conversation/ConversationView.test.tsx`
- `apps/desktop/src/stores/transcript.test.ts`

### 红线（不得修改）
- 严禁修改任何 Rust 代码、契约文件、`capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 严禁新增 npm / Cargo 依赖；
- 必须完整保留 WP-78 的「小幅手动上滚立即退出跟随且 ResizeObserver 不回弹」行为与既有回归测试；
- 必须完整保留 WP-62 Codex 原生编辑重发（`onEditSent` 调用 `resetTask` 替换历史）与 `ConversationHeader` 自动/手动同步行为；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. `useTranscriptStore.resetTask` 原子离屏重建（`apps/desktop/src/stores/transcript.ts`）

1. 当 `resetTask(taskId)` 被调用时：
   - 保留 `generations` 递增防旧请求覆盖与清理既有 `inflight` / `queuedCatchUp` 的机制；
   - 若当前 `tasks[taskId]` **已有历史条目**（`existing.items.length > 0`）：**不要先清空成 `emptyState` 闪骨架屏**，而是在离屏新建局部 `TranscriptState` 完整循环拉完所有 `api.taskEvents(taskId, cursor, PAGE_SIZE)` 分页，确认仍是当前 generation 后，**单次原子 `set(...)`** 替换为 `{ ...rebuilt, loading: false, ready: true, error: null }`；
   - 若期间有实时 `onTaskEvent` 推送到该 `taskId`（或标记了 `queuedCatchUp`），在原子替换完成后若存在更新事件则自动从新 `lastSeq` 执行增量 `loadTask(..., false)` 追平，确保实时流零丢失；
   - 若当前 `tasks[taskId]` 原本为空（`items.length === 0`），保持原有首次加载骨架态行为；
   - 若离屏重载抛错：对原本为空的任务写入 `error`；对原本已有内容的任务保持原有内容可读（或记录错误但不把 `items` 抹空导致滚动归零，同时允许后续 `retry`）。

### 2. `ConversationView` 稳健的任务切换恢复与滚动状态机（`apps/desktop/src/features/conversation/ConversationView.tsx`）

1. **恢复帧守卫（`restoreRef` + `restoreFrameRef`）**：
   - 新增 `restoreFrameRef = useRef<number | null>(null)`，切换 `activeTaskId` 时立即取消上一任务的 `restoreFrameRef` 与 `jumpFrame`，并重置 `lastScrollTopRef.current = 0`（绝不把旧任务的 `scrollTop` 带入新任务）。
   - **禁止在 `requestAnimationFrame` 执行前清空 `restoreRef.current`**：仅在恢复动作真正完成落地时清空 `restoreRef.current = null` 与 `restoreFrameRef.current = null`。若在等待下一帧期间因 `items?.length` / `transcript?.lastSeq` / `transcript?.ready` 变化触发 cleanup 取消了 `rAF`，因为 `restoreRef.current` 仍在，下一次 `useLayoutEffect` 会自动重新调度恢复，绝不会吞掉恢复。
   - **等待分页就绪**：对于长会话首次分页加载（`!transcript?.ready`），若 `pending.following === false`（恢复历史 `top`）应等 `transcript.ready` 后再落地；对于 `pending.following === true`，每次加载就绪或完成恢复时使用两帧稳定沉底策略（先调用 `virtualizer.scrollToIndex(rows.length - 1, { align: "end" })` + `element.scrollTop = element.scrollHeight`，下一帧在 TanStack Virtual 完成底部行测量后再补一次 `element.scrollTop = element.scrollHeight` 并同步 `lastScrollTopRef.current = element.scrollTop`、`unseenBaseRef.current = transcript?.lastSeq ?? 0`、写入 `taskScrollPositions`，最后释放 `restoreRef` / `restoreFrameRef`）。
   - **用户即时接管**：在 `scrollRef` 上监听真实用户滚动意图事件（`wheel`、`touchstart`、`pointerdown`，以及键盘 `ArrowUp`/`PageUp`/`Home`）：一旦用户在两帧恢复沉底窗口内主动操作，立刻取消 `restoreFrameRef` 并清空 `restoreRef`，把控制权第一时间交还用户，绝不和用户抢滚动条。
2. **修复 `handleScroll` 误判退出跟随**：
   - `handleScroll` 开头增加守卫：`if (!element || jumpFrame.current !== null || restoreRef.current !== null || restoreFrameRef.current !== null) return;` —— 在切任务恢复帧、跳转帧尚未完成前，绝不让浏览器的 clamp / 重排 `scroll` 事件污染 `followingRef`、`unseenBaseRef` 或 `taskScrollPositions`。
   - 修正跟随态切换条件（精准区分当前已在跟随态 vs 非跟随态）：
     - 当前 `followingRef.current === true` 时：**仅当发生真实向上滚动（`delta < -1 && distance > 4`）才退出跟随（`nextFollowing = false`）**；若 `delta >= -1`（滚动条未上移或向下移动），即使此刻因新内容插入或虚拟行高测量导致 `distance > FOLLOW_THRESHOLD_PX`，也必须保持 `nextFollowing = true`（让 `updateAfterResize` 自动贴底），严禁误判退出跟随。
     - 当前 `followingRef.current === false` 时：仅当向下滚回底部阈值内（`delta >= 0 && distance <= FOLLOW_THRESHOLD_PX`）重新进入跟随（`nextFollowing = true`），否则保持 `false`。
   - 在 `updateAfterResize` 贴底分支中同步更新 `unseenBaseRef.current = transcript?.lastSeq ?? 0`，避免跟随期间 `unseenBaseRef` 滞后。
3. **禁止 TanStack Virtual 在跟随态反向拉回 `scrollTop`**：
   - 利用 `@tanstack/react-virtual`（`3.14.32` / `virtual-core 3.19.17`）支持的 `virtualizer.shouldAdjustScrollPositionOnItemSizeChange`，设为：当 `followingRef.current` 为 `true`（或正在执行底部恢复）时返回 `false`，避免底部跟随时上方行高微缩触发负向 `scrollTop` 调整误伤跟随状态；当 `followingRef.current` 为 `false`（用户在上方阅读历史）时返回 `true`（或保持默认锚定行为）防止阅读画面跳动。
4. **`scrollToBottom` 同步采用稳健贴底**：
   - 点击「回到底部 / N 条新内容」按钮时，同样调用 `virtualizer.scrollToIndex(rows.length - 1, { align: "end" })` + `element.scrollTop = element.scrollHeight` 并在两帧内稳妥贴底（复用同一套可被用户操作打断的底贴逻辑），避免长会话点一次只滚到估高底部而停在半路。

## 验收标准

1. **Vitest 回归单测（`ConversationView.test.tsx`）**：
   - **长↔短会话互切 + 后台新回复**：构造长会话 A（含多轮历史，如 `scrollHeight = 40000`）与短会话 B（`scrollHeight = 1200`）；先在 A 底部跟随，切到 B，期间向 A 追加新回复事件并让 `lastEventSeq` 推进，再切回 A（模拟切换瞬间 `scroll` 事件 clamp、依赖变化取消首帧 `rAF` 以及虚拟列表高度增长 `20000 -> 40000`）：断言切回 A 后仍处于 `following = true`、稳稳落位在最新底部、**绝不出现**「回到底部 / N 条新内容」按钮、且不破坏 `taskScrollPositions`；
   - **跟随时内容突增 / 虚拟行高重测不退出跟随**：处于跟随态时，即使 `scrollHeight` 大幅增长且伴随 `delta >= 0` 的 `scroll` 事件（`distance > 80px`），仍保持跟随并贴底；
   - **原有 WP-78 小幅上滚防回弹用例继续 100% 通过**：手动上滚 `30px` 立刻退出跟随，且后续 `ResizeObserver` 增高/缩高都不把用户拉回底部；
   - **保留主动历史位置记忆**：用户在会话 A 主动上滚到历史位置（`following = false`），切去 B 再切回 A 时，仍精准回到原历史位置（不被强行拉回底部）。
2. **Vitest 原子重载单测（`transcript.test.ts`）**：
   - 已有历史条目的任务调用 `resetTask` 并模拟多页（2 页以上）返回：重载进行期间 `tasks[taskId].items` 保持原有快照不闪空、不暴露仅含第 1 页的半截状态；全部页面拉完后一次性原子切换为完整新快照且 `ready === true`；
   - `resetTask` 重载期间若收到更高 `seq` 的实时事件，重载完成后自动追平不丢事件；
   - 原本为空的任务调用 `resetTask` 仍正常进入 loading 并加载就绪；
   - 保留 WP-62 Codex 编辑重发等全部既有测试零回归。
3. **Edge 实机交互验证截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 实测从短会话切回包含 200+ 条消息的长会话（mock 场景 `long`），验证直接稳落最底部且无误报「回到底部 / 条新内容」徽章，并验证手动小幅上滚后停驻不回弹、点击「回到底部」一次精准贴底，保存至少 2 张验证截图至 `docs/handoff/assets/wp81-*.png`；
   - 运行 `pnpm check` 全绿，撰写 `docs/handoff/WP-81.md`。
