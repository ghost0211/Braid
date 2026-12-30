# WP-184 · 解除单委托详情退避重试与挂起列表轮询的耦合

W4 · 分支 `wp/184-sync-summary-retry-isolation` · 基于 `main`（`fd91c75`）。

修复 Astra 第九轮复审发现的后台同步调度缺陷（**P2-25**）：挂起的 `botList` 摘要刷新（`activeSummaryRefreshes > 0`）永久阻断已有权威陈旧摘要的委托详情退避调度与重试执行。

## 负责范围

- `apps/desktop/src/features/bot-shell/sync.ts`（解除 `syncDetailRetrySchedule()` / `runDetailRetry()` 对 `activeSummaryRefreshes` 的阻断、维护按 `(runId, fingerprint)` 维度的已发起详情请求追踪并在 `runSummaryRefresh` 中安全区分新发现指纹与已在退避/已耗尽委托、确保 `handleResume()` / `triggerRefresh()` 在挂起 `botList` 去重时仍立即重武装详情重试定时器）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-25 永久回归测试）
- 本包任务卡 `docs/tasks/WP-184-sync-summary-retry-isolation.md` 与交接 `docs/handoff/WP-184.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`apps/desktop/src/stores/bots.ts`、`apps/desktop/src/stores/bots.test.ts`、`apps/desktop/src/features/bots/bots.test.tsx`、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **移除 `activeSummaryRefreshes > 0` 对详情重试调度与执行的阻断**：
   - 从 `syncDetailRetrySchedule()` 与 `runDetailRetry()` 移除 `activeSummaryRefreshes > 0` 守卫（并清理不再使用的 `activeSummaryRefreshes` 计数器），使已有明确权威摘要指纹的陈旧委托独立按有限指数退避（1s → 2s → 4s → 8s → 16s，上限 5 次）执行重试，不受挂起的 `botList` 轮询或事件刷新阻塞。
2. **防止正常 `runSummaryRefresh` 发现新指纹时的交接竞态**：
   - 在 `runSummaryRefresh(source)` 调用 `refreshSummaries(undefined, { skipDetailSync: true })` 前快照 `preExistingRetryFp`（`detailRetryByRun` 中已有的 `(runId -> fingerprint)`）。
   - 新增按 `(runId -> fingerprint)` 追踪的 `attemptedDetailFpByRun`，在发起详情抓取/重试或观测到同指纹在途加载时记录，并在指纹变化、不再陈旧、手动刷新、重置或 `dispose()` 时清理。
   - 当 `source === "poll" || source === "event"` 时，仅排除已存在于 `preExistingRetryFp`、已记录于 `attemptedDetailFpByRun` 或已处于 `exhausted` / `attempts > 0` 的同指纹委托；对本轮新发现指纹的委托立即以 0ms 延迟触发 `launchBackgroundDetailFetch()`（即使此前旧指纹残留 `runErrorById` 也不误延迟），并在发起非重试的首次抓取时清理同步 `set({ summaries })` 阶段预建的 `attempts === 0` 占位条目，保证抓取在途期间 `hasDetailRetryTimer === false`、失败后从失败时刻起精确计算 1s → 2s → 4s → 8s → 16s 退避。
   - 在 `handleResume()` 与 `triggerRefresh()` 调用 `resetDetailRetryState()` 后立即调用 `syncDetailRetrySchedule()`，确保即使后续 `refreshSummaries()` 复用并挂起于在途 `botList`，已知陈旧委托仍可按退避定时恢复。
3. **保留全部既有保护不变量**：
   - `runDetailRetryForRun` 中的 `needsSummaryReconcile` 维持严格上限（仅在 `botRunGet` 无报错却持续与摘要不一致时每指纹最多 1 次），绝不通过重复轮询 `botList` 补偿详情报错。
   - 保持窗口隐藏暂停（`isDocumentHidden()`）、同指纹在途去重（`isRunDetailInFlight`）、最大重试耗尽停止（`maxDetailRetries`）与 `dispose()` 零定时器/监听泄漏。

## 验收标准

1. 临时应用 Astra 第九轮 `/tmp/braid-review-fd91c75/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t "AUDIT182 stopAll with concurrent requests" --silent=false`，全部 5 项用例（`pendingList`、`laterPoll`、`settledList`、`noFailure`、`normal`）100% 通过，并干净回滚。
2. 临时应用 `/tmp/braid-review-fd91c75/prior.patch` 中的 `sync.test.ts` 用例，确认全部 22 项历史同步复审回归（`AUDIT169`、`AUDIT172`、`AUDIT174`、`AUDIT176`、`AUDIT178`、`AUDIT180`）100% 通过，并干净回滚。
3. 临时应用 `/tmp/braid-review-fd91c75/navigation.patch`，确认全部 6 项 `AUDIT180` 用例 100% 通过，并干净回滚。
4. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化 P2-25 永久回归测试，覆盖 `pendingList`、`laterPoll`、`settledList`、`noFailure`、`normal` 挂起列表下退避恢复、隐藏标签页暂停与恢复、持续详情报错按 `maxDetailRetries` 耗尽且零额外 `botList` 轮询、`dispose()` 零定时器泄漏，以及新指纹 0ms 立即抓取与旧退避委托隔离。
5. 全仓门禁 `pnpm check` 退出码 `0`（使用 `CARGO_TARGET_DIR=/tmp/braid-wp184-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3`，验证后删除临时目录，worktree 内零 `target/` 目录）。
6. 完成 `docs/tasks/WP-184-sync-summary-retry-isolation.md` 与 `docs/handoff/WP-184.md`，在分支 `wp/184-sync-summary-retry-isolation` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
