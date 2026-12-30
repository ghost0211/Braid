# WP-173 · 深链接重试保护、单委托挂起隔离与四轮回归验证

W4 · 分支 `wp/173-sync-isolation-regression` · 前置 [WP-172](../handoff/WP-172.md)（`wp/172-memory-draft-guard` `ece746d`）。

修复 Astra 第四轮复审发现的两项同步与深链接边界缺陷（**P2-07**、**P2-08**），并完成第四轮全量复验与文档汇总。

## 负责范围

- `apps/desktop/src/features/bots/BotsView.tsx`（及同类 `runsById` 深链接 / 自动详情加载守卫：`BotChatTab.tsx`、`BotRunsTab.tsx`）
- `apps/desktop/src/features/bot-shell/sync.ts`
- `apps/desktop/src/stores/bots.ts`（仅限手动 `loadRunDetail` 清理已挂起后台 `inflightSyncDetails` 条目，不改动 WP-172 记忆逻辑）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-08 永久回归测试）
- `apps/desktop/src/features/bots/bots.test.tsx`（P2-07 永久回归测试）
- `docs/research/bots-validation.md`（追加 §12 第四轮复审前端边界修复验证）
- 本包任务卡 `docs/tasks/WP-173-sync-isolation-regression.md` 与交接 `docs/handoff/WP-173.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`/tmp/braid-review-*` 与 `docs/STATUS.md`。

## 实现要求

1. **P2-07（深链接详情加载 `useEffect` 在其他 Bot 更新时重启已耗尽重试）**：
   - 在 `BotsView.tsx` 中移除对整个 `runsById` 映射的订阅，将深链接 `useEffect` 依赖收窄至 `[effectiveRunId, loadRunDetail]`。
   - 副作用内部从 `useBotsStore.getState()` 按需检查：若 `!effectiveRunId`、已有缓存 `runsById[effectiveRunId]`、正在加载 `runLoadingById[effectiveRunId]` 或已耗尽重试 `runDetailRetryExhaustedById[effectiveRunId]`，直接返回不触发请求。
   - 自动深链接预加载统一传入 `{ background: true }`，确保绝不误递增 `manualDetailRefreshSeq` 或重置已耗尽的退避预算；仅用户显式点击“重试刷新详情”等按钮时以手动模式调用 `loadRunDetail(runId)`。
   - 同步排查 `BotChatTab.tsx` 与 `BotRunsTab.tsx` 自动详情加载 `useEffect`，补充对 `runDetailRetryExhaustedById` 的显式守卫。
2. **P2-08（单个挂起的 `botRunGet` 阻塞轮询调度与无关 Bot 重试恢复）**：
   - 在 `sync.ts` 中彻底解耦摘要刷新（`refreshSummaries(undefined, { skipDetailSync: true })`）与单委托详情请求完成：摘要列表更新并校准每委托重试状态后，按 `runId` 独立派发后台详情拉取（`launchBackgroundDetailFetch`），`runSummaryRefresh` 立即结束 `finally` 并执行 `reconcileBrokerIfNeeded()`、`syncPollSchedule()` 与 `syncDetailRetrySchedule()`。
   - 移除全局 `inDetailRetry` 布尔锁与跨委托共享 `Promise.allSettled`；改为按 `runId` 独立追踪令牌化在途表（`inflightDetailFetchRuns` / `inflightDetailRetryRuns`）与 `runDetailRetryForRun()` 独立重试任务，任意单个 `runA` 挂起均不影响无关 `runB`/`runC` 的退避调度、重试恢复与活动轮询。
   - 在 `resetDetailRetryState()`、`dispose()` 与手动刷新订阅中安全清理在途追踪并递增 epoch；在 `stores/bots.ts` 手动 `loadRunDetail` 入口清理该 `runId` 的旧 `inflightSyncDetails` 条目，确保手动重试可覆盖挂起的后台请求且滞后完成不污染状态或泄漏计时器。

## 验收标准

1. 临时应用 Astra 第四轮 `/tmp/braid-review-d42e794/repro.patch` 与第三轮 `/tmp/braid-review-d42e794/old.patch`，全部 4 项 `AUDIT172` 与全部 5 项 `AUDIT169` 用例 100% 通过，随后干净回滚无残留。
2. 固化永久 Vitest 回归测试：
   - `bots.test.tsx`：深链接已耗尽 `runA` 在 `runB` 从 `planning -> awaitingPlan` 演进期间新增 `botRunGet(runA)` 严格为 `0`、`manualDetailRefreshSeq` 不变，点击显式“重试刷新详情”按钮仍可正常恢复；
   - `sync.test.ts`：覆盖轮询期单委托挂起不阻塞无关委托重试与活动轮询、并发/交错重试期单委托挂起不阻塞无关委托退避恢复、以及 `dispose()` 后滞后落定与手动重试覆盖挂起请求的零计时器泄漏。
3. Bots Playwright E2E（`pnpm e2e bots`）全部 12/12 通过，零 console/page 错误与零残留进程。
4. 全仓门禁 `pnpm check` 退出码 `0`（Biome、TypeScript、Vitest、协议类型同步、Rust fmt/clippy/test、Debug 构建全绿）。
5. 追加 `docs/research/bots-validation.md` §12 与 `docs/handoff/WP-173.md`，在独立 worktree `wp/173-sync-isolation-regression` 本地提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
