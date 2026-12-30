# WP-190 · stopAll 详情去重隔离与迟到活动快照防护

W4 · 分支 `wp/190-stopall-detail-dedup-isolation` · 基于 `main`（`5f89c14`）。

修复 Astra 第十二轮复审发现的 **P2-31**：`stopAll()` 在停止后摘要列表（`botList`）失败时，详情回退补拉错误复用停止前发起的同指纹后台 `botRunGet` 请求，以及迟到的停止前活动快照（如 `awaitingPlan`）在补拉落地前短暂覆盖状态并重新展示“待确认执行计划”/“确认并派发”按钮的缺陷。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限内部跟踪 `stopInvalidatedDetailSeq` / `stopConfirmedNonActiveStatus`、`clearInternalTracking()`、`applyRunSnapshot()`、`loadRunDetail()`、`stopAll()`；严禁触碰记忆核实相关代码段、`fetchSummariesInternal`、`loadBotDetail`、`loadMemory`、`saveMemory`）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（新增 P2-31 永久回归测试）
- `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx`（新增 P2-31 真实组件永久回归测试）
- 本包任务卡 `docs/tasks/WP-190-stopall-detail-dedup-isolation.md` 与交接 `docs/handoff/WP-190.md`

严禁修改 `apps/desktop/src/features/bots/bots.test.tsx`（临时补丁验证必须用 `git apply -R` 彻底回滚）、`BotMemoryTab.tsx`、`sync.ts`、Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 问题根因

1. **停止前后台请求被 `stopAll()` 回退路径误复用**：
   - 委托由 `planning` 推进至 `awaitingPlan` 后，同步控制器在后台发起 `botRunGet`（采集到 `awaitingPlan` 但暂缓交付）。
   - 用户触发 `stopAll()`，后端 `botStopAll()` 已将委托取消并在 `report.items` 中返回 `status: "cancelled"`；随后 `stopAll()` 触发的 `botList` 失败，`recoverUncoveredAffectedRuns(false)` 根据 `reqSeqAtStop` 正确识别出该委托尚未发出停止后详情请求并调用 `loadRunDetail(id, { background: true })`。
   - 由于 `botList` 失败导致本地摘要指纹尚未变化，WP-188 在 `loadRunDetail` 新增的后台同指纹去重分支直接命中停止前挂起的 `inflightRunDetails` 并复用旧 Promise，致使停止后实际新发出的 `botRunGet` 为 `0` 次。
2. **迟到停止前活动快照缺乏 `stopAll()` 报告级阻断**：
   - 在 `botList` 失败且停止后 `botRunGet` 尚未落地前，若停止前采集到的 `awaitingPlan` 响应先返回，`evaluateIncomingRunDetail` 仅对比本地旧摘要而不知晓 `botStopAll()` 已确认该委托进入非活跃态（`cancelled`），导致界面回退到 `awaitingPlan` 并重新展示“待确认执行计划”及可点击的“确认并派发”按钮。

## 实现要求

1. **新增按委托追踪的停止边界与确认非活跃态映射**（`apps/desktop/src/stores/bots.ts`）：
   - 新增内部闭包 `stopInvalidatedDetailSeq = new Map<BotRunId, number>()`（记录受 `stopAll()` 影响的委托被作废的最大 `runDetailReqSeq`）与 `stopConfirmedNonActiveStatus = new Map<BotRunId, BotRunStatus>()`（记录 `botStopAll()` 报告中已确认进入非活跃状态的委托，直至实际非活跃 `BotRun` 快照落地）。
   - 在 `clearInternalTracking()` 中清空两张表；在 `applyRunSnapshot(run)` 成功接纳非活跃状态快照（`!isBotRunActiveStatus(run.status)`）时删除 `stopConfirmedNonActiveStatus.delete(run.id)`。
2. **`stopAll()` 精准作废受影响委托的停止前在途详情状态**：
   - 在 `client.botStopAll().then((report) => ...)` 中，仅针对 `report.items` 内的 `affectedIds`：
     - 对 `!isBotRunActiveStatus(item.status)` 的条目写入 `stopConfirmedNonActiveStatus.set(item.runId, item.status)`；
     - 记录 `prevSeq = runDetailReqSeq.get(id) ?? 0` 至 `stopInvalidatedDetailSeq` 与 `reqSeqAtStop`（不提前无请求递增 `runDetailReqSeq`，完整保留 WP-186 `P2-27` 在 `botList` 暂停期间单次未取代请求的内联回填路径），并删除停止前的 `inflightRunDetails` 与 `inflightSyncDetails`；
     - 在同一次 `set(...)` 中更新 `lastStopReport` / `stoppingAll: false`，并成对清理受影响委托残留的 `runLoadingById[id] = false` 与 `runLoadingTargetFingerprintById[id]`，防止 `sync.ts` 的 `isRunDetailInFlight` 因孤立 `loading: true` 卡死。
   - 不触碰任何未出现在 `report.items` 中的无关委托（保持 WP-178 P2-19 隔离）。
3. **`loadRunDetail()` 增加停止边界与确认非活跃态双重守卫**：
   - 后台同指纹去重条件增加 `existingInflight.seq > (stopInvalidatedDetailSeq.get(fetchRunId) ?? 0)`，确保停止前后台请求永不被复用，同时停止后发起的合法同指纹并发后台请求仍正常去重。
   - `evaluateIncomingRunDetail` 综合检查 `stopConfirmedNonActive` 与 `preStopInvalidated`（`requestSeq <= (stopInvalidatedDetailSeq.get(targetRunId) ?? 0)`）：一旦委托已被 `stopAll()` 确认非活跃或该响应源自停止前请求，任何迟到的活动态快照（`planning`、`awaitingPlan`、`executing` 等）均被严格拒收，绝不回写缓存、绝不闪烁“待确认执行计划”或打断停止后补拉；若停止前请求返回已收敛的非活跃快照（如 WP-186 P2-27 `current`），则正常放行。
   - `catch (error)` 仅在 `seq > (stopInvalidatedDetailSeq.get(fetchRunId) ?? 0)` 时写入 `runErrorById`，避免已作废的停止前请求失败污染错误状态。

## 验收标准

1. 临时应用 `/tmp/braid-review-5f89c14/stopall.patch`，运行 `(cd apps/desktop && pnpm exec vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t "AUDIT190" --silent=false)` — 全部 9/9 项（`pollHung`、`pollLate`、`oneError`、`manual`、`listOK`、`noPrior` 与 `AUDIT190UI late/success/noPrior`）100% 通过（`after === 1`、`detail === 'cancelled'`、`loading === false`、`plan === false`、`canSend === false`），并用 `git apply -R` 干净回滚。
2. 临时应用 `/tmp/braid-review-5f89c14/prior.patch`（81 项）与 `navigation.patch`（6 项）100% 通过并干净回滚，确认 `git diff apps/desktop/src/features/bots/bots.test.tsx` 完全为空。
3. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 与 `apps/desktop/src/features/bots/bots-detail-hydration.test.tsx` 固化永久回归测试（覆盖 `pollHung`/`pollLate`/`oneError`/`manual`/`listOK`/`noPrior`、停止前迟到 `awaitingPlan` 先于停止后补拉返回不闪烁不打断、停止后合法请求复用、无关委托隔离及 UI 停止按钮回归），且所有修改 TS/TSX 文件通过 `pnpm exec biome ci`（0 errors、0 warnings）。
4. 全仓门禁 `CARGO_TARGET_DIR=/tmp/braid-wp190-target CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 pnpm check && rm -rf /tmp/braid-wp190-target` 退出码 `0`，worktree 内零 `target/` 目录且临时目录已删除。
5. 完成本任务卡与 `docs/handoff/WP-190.md`，在分支 `wp/190-stopall-detail-dedup-isolation` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
