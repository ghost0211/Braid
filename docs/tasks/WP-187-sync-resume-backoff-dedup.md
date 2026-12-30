# WP-187 · 窗口恢复与手动刷新迟到列表同指纹退避去重

W4 · 分支 `wp/187-sync-resume-backoff-dedup` · 基于 `main`（`5081dd1`）。

修复 Astra 第十轮复审发现的后台同步调度问题（**P3-01**）：当窗口恢复（`resume`）或手动刷新（`manual`）发起的 `botList` 延迟返回且返回相同陈旧摘要指纹时，等待期间已启动的独立指数退避重试被忽略，导致 `runSummaryRefresh` 在下一次退避定时前额外触发一次重复 `botRunGet`。

## 负责范围

- `apps/desktop/src/features/bot-shell/sync.ts`（在 `runSummaryRefresh` 中将同指纹已尝试/已进入退避/已耗尽的去重守卫扩展到 `resume`、`manual`、`initial` 等全部来源，同时保持 `poll` / `event` 的 `preExistingRetryFp` 既有排除规则）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P3-01 永久回归测试）
- 本包任务卡 `docs/tasks/WP-187-sync-resume-backoff-dedup.md` 与交接 `docs/handoff/WP-187.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`apps/desktop/src/stores/bots.ts`、`apps/desktop/src/stores/bots.test.ts`、`apps/desktop/src/features/bots/BotMemoryTab.tsx`、`apps/desktop/src/features/bots/bots.test.tsx`、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **在 `runSummaryRefresh(source)` 中对 `resume` / `manual`（及 `initial`）的迟到同指纹 `botList` 去重**：
   - `handleResume()` 与 `triggerRefresh()` 在调用 `runSummaryRefresh()` 前已通过 `resetDetailRetryState()` 清空 `detailRetryByRun` 与 `attemptedDetailFpByRun`，并由 `syncDetailRetrySchedule()` 预武装 `attempts === 0` 的 1s 退避条目。
   - 当 `botList` 在首次 1s 退避前快速返回时（正常路径）：`attemptedDetailFpByRun.get(runId) !== currentFp` 且 `entry.attempts === 0 && !entry.exhausted`，**不排除**，维持 0ms 立即拉取详情。
   - 当迟到的 `botList` 携带**新指纹**返回时：`reconcilePerRunRetryEntries()` 已清理旧指纹条目与 `attemptedDetailFpByRun`，**不排除**，立即以 0ms 延迟拉取新指纹详情（即使旧指纹处于退避中或已耗尽）。
   - 当等待 `botList` 期间**同一指纹**已经开始独立退避重试或已耗尽（`attemptedDetailFpByRun.get(runId) === currentFp || (entry !== undefined && entry.fingerprint === currentFp && (entry.exhausted || entry.attempts > 0))`）：将 `runId` 加入 `excludeRunIds`，沿用当前退避期限与耗尽上限，不再额外触发重复 `botRunGet`。
   - 对 `poll` / `event` 完整保留 WP-184 的 `preExistingRetryFp.get(runId) === currentFp` 排除逻辑。

## 验收标准

1. 临时应用 `/tmp/braid-review-5081dd1/all-new.patch` 的 `sync.test.ts` hunk，运行 `-t "AUDIT185 retry while resume list is pending" --silent=false`，全部 3 项（`hung`、`late`、`normal`）100% 通过（`hung` / `late` 严格为 `[1000, 3000, 7000, 15000, 31000]`，`normal` 为 `[0, 1000, 3000, 7000, 15000, 31000]`，相邻间隔均 `>= 1000ms` 且耗尽为 `true`），随后 `git apply -R` 干净回滚。
2. 临时应用 `/tmp/braid-review-5081dd1/prior.patch` 的 `sync.test.ts` hunk，确认全部 29 项历史同步复审回归 100% 通过并干净回滚。
3. 临时应用 `/tmp/braid-review-5081dd1/navigation.patch`，确认全部 6 项 `AUDIT180` 用例 100% 通过并干净回滚。
4. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化 P3-01 永久回归测试，覆盖 `resume`（`hung`、`late`、`normal`）、`triggerRefresh()`（`late`、`normal`）以及迟到 `resume` / `manual` `botList` 返回新指纹时 0ms 立即拉取（含旧指纹退避中与已耗尽两种场景）。
5. 全仓门禁 `pnpm check` 退出码 `0`（使用 `CARGO_TARGET_DIR=/tmp/braid-wp187-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3`，验证后删除临时目录，worktree 内零 `target/` 目录）。
6. 完成 `docs/tasks/WP-187-sync-resume-backoff-dedup.md` 与 `docs/handoff/WP-187.md`，在分支 `wp/187-sync-resume-backoff-dedup` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
