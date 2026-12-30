# WP-176 · StopAll 锁作用域收窄、手动与后台详情去重及本地快照失效

W4 · 分支 `wp/176-stop-and-detail-isolation` · 基于 `main`（`5f62733`）。

修复 Astra 第六轮复审发现的三项 Run 控制与详情加载隔离缺陷（**P2-13**、**P2-16**、**P3-01**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `inflightRunDetails`、`applyRunSnapshot`、`syncActiveAndStaleRunDetails`、`loadRunDetail` 与 `stopAll`，不触碰任何记忆逻辑）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-13、P2-16、P3-01 永久回归测试）
- 本包任务卡 `docs/tasks/WP-176-stop-and-detail-isolation.md` 与交接 `docs/handoff/WP-176.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、记忆相关 UI/Store 逻辑（`BotMemoryTab.tsx`、`bots.test.tsx`、`stores/bots.ts` 第 1520–2050 行）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **P2-13（`stopAll()` 被后续 `botRunGet` 挂起长期锁死）**：
   - 将 `inflightStopAll` 与 `stoppingAll: true` 严格限定在 `client.botStopAll()` 请求期间。
   - `client.botStopAll()` 返回 `report` 后立即释放 `inflightStopAll`、原子更新 `lastStopReport` 与 `stoppingAll: false`、触发 `bumpMutationAndRefreshSummaries()`，并对受影响委托独立派发 fire-and-forget 的后台详情刷新（`loadRunDetail(id, { background: true })`），绝不在 `stopAll()` 内 `await` 它们。
   - 确保即便首次受影响委托的 `botRunGet` 永久挂起，随后新启动活动委托并再次调用 `stopAll()` 时仍能立即发出新的 `client.botStopAll()` 并成功取消新委托。
2. **P2-16（同版本后台摘要刷新或保存其他 Bot 取代在途手动 `loadRunDetail`）**：
   - 在 `stores/bots.ts` 中新增模块内闭包追踪表 `inflightRunDetails`（紧跟 `inflightStopAll` 并在 `clearInternalTracking()` 中同步清理），由 `loadRunDetail(runId, options)` 为每次手动与后台请求注册 `{ seq, targetFingerprint, promise }`，并在 `finally` 中仅当 `seq` 匹配时清理；手动请求保持主动递增 `seq` 并清理 `inflightSyncDetails` 以支持显式覆盖旧请求。
   - `syncActiveAndStaleRunDetails` 在发起后台拉取前依次检查：
     1. `inflightSyncDetails` 同版本同指纹复用；
     2. `inflightRunDetails` 同指纹复用（不再发起重复 `botRunGet`，不再取代在途手动请求）；
     3. 兜底检查 `state.runLoadingById[runId] && state.runLoadingTargetFingerprintById[runId] === targetFingerprint` 跳过重复后台请求。
   - 当 `targetFingerprint` 推进至新版本时，后台同步仍按 WP-174 保证主动取代挂起的旧版本请求。
3. **P3-01（本地委托操作落地新快照后未失效在途旧 `loadRunDetail`，导致 `runLoadingById` 残留且迟到错误污染已终止委托）**：
   - 为 `applyRunSnapshot(run, selectIfCurrentBot = false, options?: { invalidateInflightDetail?: boolean })` 增加 `invalidateInflightDetail` 选项（默认 `true`，仅 `loadRunDetail` 自身成功分支显式传 `false`）。
   - 当新快照被接受（未被更低修订拒绝）且 `invalidateInflightDetail === true` 时，递增 `runDetailReqSeq`、清理 `inflightSyncDetails` 与 `inflightRunDetails`，并在同一次 `set(...)` 中将 `runLoadingById[run.id]` 置 `false`、清理 `runLoadingTargetFingerprintById[run.id]` 并清空 `runErrorById[run.id] = null`。
   - 覆盖所有本地操作调用方（`startRun`、`confirmPlan`、`cancelRun`、`acceptRun`、`reconcileRun`）。

## 验收标准

1. 临时应用 Astra 第六轮 `/tmp/braid-review-5f62733/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t AUDIT176 --silent=false`，全部 5 项参数化用例（`stop`、`cancel`、`manual`、`otherBot`、`control`）100% 通过，并干净回滚。
2. 既有 `sync.test.ts`、`stores/bots.test.ts`、`bots.test.tsx`（含 WP-170、WP-173、WP-174 回归及历史 `AUDIT169`/`AUDIT172`/`AUDIT174`）全绿。
3. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化永久回归测试，覆盖 P2-13、P2-16（`refreshSummaries` 与 `saveBot` 两种触发路径 + 新指纹覆盖挂起加载）与 P3-01（`cancelRun` 与 `confirmPlan` 清理 loading/error 并忽略迟到失败）。
4. 全仓门禁 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR` 并在验证后删除，worktree 内零 `target/` 目录）。
5. 完成 `docs/tasks/WP-176-stop-and-detail-isolation.md` 与 `docs/handoff/WP-176.md`，在分支 `wp/176-stop-and-detail-isolation` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
