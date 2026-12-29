# WP-174 · 同委托跨版本详情拉取与重试隔离

W4 · 分支 `wp/174-run-version-retry-isolation` · 基于 `main`（`a47d0d7`）。

修复 Astra 第五轮复审发现的两项同委托跨版本详情同步与重试隔离缺陷（**P2-09**、**P2-10**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 Run 详情加载/同步状态与 `loadRunDetail` / `syncActiveAndStaleRunDetails`，不触碰记忆逻辑）
- `apps/desktop/src/features/bot-shell/sync.ts`
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-09 与 P2-10 永久回归测试）
- 本包任务卡 `docs/tasks/WP-174-run-version-retry-isolation.md` 与交接 `docs/handoff/WP-174.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、记忆相关 UI/Store 逻辑（`BotMemoryTab.tsx`、`BotsView.tsx`、`bots.test.tsx`、`stores/bots.ts` 中记忆函数）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **P2-09（挂起详情请求后窗口获焦 / 全局刷新阻塞新版本同步）**：
   - 在 `stores/bots.ts` 的 `BotsState` 中新增 `runLoadingTargetFingerprintById: Record<BotRunId, string | undefined>`，由 `loadRunDetail(runId, options)` 接受可选 `targetFingerprint`（默认回退 `selectRunSummaryFingerprint(get(), runId)`），在发起请求时写入、仅当 `runDetailReqSeq.get(runId) === seq` 完成（成功或异常）时清理；滞后落定的旧请求绝不写回 `runsById`、`runLoadingById`、`runLoadingTargetFingerprintById` 或 `runErrorById`。
   - `syncActiveAndStaleRunDetails` 在 `inflightSyncDetails` 中同步记录 `targetFingerprint`，仅当 `inflight.targetRevision >= targetRevision && inflight.targetFingerprint === targetFingerprint` 时去重，并透传 `{ background: true, targetFingerprint }` 给 `loadRunDetail`。
   - 在 `sync.ts` 中将 `isRunDetailInFlight(botState, runId, currentFp)` 升级为严格指纹感知：同版本在途（含 `inflightDetailFetchRuns`、`inflightDetailRetryRuns` 或 `runLoadingById && runLoadingTargetFingerprintById === currentFp`）返回 `true` 保持去重；旧版本在途不阻塞新版本请求。
   - `resetDetailRetryState()`（窗口 `focus`、`triggerRefresh()`、`resetDetailRetry()` 调用）保留 `inflightDetailFetchRuns` 与 `inflightDetailRetryRuns`，仍递增 `detailRetryEpoch` 并清理退避计时器、每委托退避记录与耗尽标志；仅在 `dispose()`（及显式手动刷新订阅针对目标 `runId`）清理在途表。
2. **P2-10（旧版本重试挂起后，新版本首次拉取瞬时失败无法进入退避重试）**：
   - 在 `sync.ts` 的 `reconcilePerRunRetryEntries()` 中，当委托已不再过期或摘要指纹变更时，同步失效过时的 `inflightDetailRetryRuns` 令牌与旧指纹 `inflightDetailFetchRuns` 条目。
   - `runDetailRetryForRun()` 在写回重试状态前与 `finally` 中严格比对 `inflightDetailRetryRuns.get(runId)?.token === token`，确保旧版本挂起重试事后解阻为彻底 no-op，绝不干扰新版本退避或污染结果。
   - `runSummaryRefresh()`、`syncDetailRetrySchedule()`、`runDetailRetry()` 统一传入当前摘要指纹调用 `isRunDetailInFlight(botState, runId, fp)`。

## 验收标准

1. 临时应用 Astra 第五轮 `/tmp/braid-review-c2bd3a1/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t AUDIT174 --silent=false`，全部 4 项参数化用例（`focus`、`refresh`、`retry`、`control`）100% 通过，随后干净回滚无残留。
2. 既有 `sync.test.ts` 与 `stores/bots.test.ts`（含 WP-170、WP-173 全部回归）与 `bots.test.tsx` 全绿。
3. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化永久回归测试，覆盖：
   - P2-09（`focus` 与 `triggerRefresh`）：挂起 `fp1` 后获焦/刷新保持同版本去重（仍仅 1 次请求），版本推进至 `fp2`（`cancelled`）后立即拉取并收敛且双计时器停止，旧响应滞后解阻不覆盖 `cancelled`；
   - P2-10（`retry`）：`fp1` 首拉失败 -> `fp1` 重试挂起 -> 推进至 `fp2`（`cancelled`）-> `fp2` 首拉瞬时失败 -> `fp2` 独立按退避重试恢复至 `cancelled`，旧挂起重试滞后解阻为无害 no-op；
   - 边界覆盖：外部挂起 `loadRunDetail` 与退避窗口中段旧请求滞后解阻均不干扰新版本退避恢复。
4. 全仓门禁 `pnpm check` 退出码 `0`（临时 `CARGO_TARGET_DIR` 验证后清理，worktree 内零 `target/` 目录）。
5. 完成 `docs/tasks/WP-174-run-version-retry-isolation.md` 与 `docs/handoff/WP-174.md`，在分支 `wp/174-run-version-retry-isolation` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
