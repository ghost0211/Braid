# WP-178 · 全部停止后的统一详情调度与受影响委托严格隔离

W4 · 分支 `wp/178-stopall-detail-scheduling` · 基于 `main`（`49f0854`）。

修复 Astra 第七轮复审发现的两项 `stopAll()` 后置详情刷新缺陷（**P2-18**、**P2-19**）。

## 负责范围

- `apps/desktop/src/stores/bots.ts`（仅限 `stopAll()`，不触碰任何记忆逻辑）
- `apps/desktop/src/features/bot-shell/sync.test.ts`（P2-18、P2-19 永久回归测试）
- 本包任务卡 `docs/tasks/WP-178-stopall-detail-scheduling.md` 与交接 `docs/handoff/WP-178.md`

严禁修改 Rust 代码、协议契约文件（`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`）、记忆相关 UI/Store 代码（`loadMemory` / `saveMemory` / `BotMemoryTab.tsx` / `bots.test.tsx`）、`/tmp/braid-review-*`、`docs/STATUS.md` 与 `docs/research/bots-validation.md`。

## 实现要求

1. **P2-18（`stopAll()` 后摘要刷新与直接 `loadRunDetail` 并发竞争，导致同一受影响委托触发两次相互取代的详情请求）**：
   - 完整保留 WP-176 的 `P2-13` 锁作用域保证：`inflightStopAll` 与 `stoppingAll: true` 严格限定在 `client.botStopAll()` 期间，`report` 返回后立即释放 `inflightStopAll = null` 并原子写入 `{ lastStopReport: report, stoppingAll: false }`。
   - 移除 `stopAll()` 内在 `botList` 返回前对受影响委托直接派发 `loadRunDetail(id, { background: true })` 的并发路径；改为将停止后的摘要刷新与详情同步统一为单一有序后台链路（fire-and-forget，绝不在 `stopAll()` 内 `await`）：
     1. 递增 `mutationGeneration += 1`，调用 `fetchSummariesInternal(get().includeArchived, false, false)` 获取权威的停止后摘要指纹（`fp2`）并由其单次调用 `syncActiveAndStaleRunDetails()`，按停止后的真实指纹去重拉取受影响委托与真正陈旧的委托，同时保留更高版本覆盖挂起旧版请求的能力。
     2. 在 `.then()` 中仅校验未被更新摘要超越（`latestAppliedSummariesSeq >= expectedSummariesSeq`），对不在 `summaries` 中（如未勾选归档视图时的归档 Bot）且本地缓存仍处于活动态的 `affectedIds` 做补漏刷新。
     3. 在 `.catch()` 中（当 `botList` 在 `botStopAll()` 之后自身失败且尚无更新摘要落地时），仅为 `report.items` 中的 `affectedIds` 保留后台详情恢复路径（同时避免覆盖 `botStopAll()` 之后新发起的在途详情请求）。
2. **P2-19（`stopAll()` 无条件将 `selectedRunId` 加入刷新集合，作废未受影响委托的手动加载或污染历史委托错误态）**：
   - `affectedIds` 严格来源于 `report.items.map((item) => item.runId)` 去重结果，绝不盲目加入 `selectedRunId`。
   - 当其他 Bot 被 `stopAll()` 停止、或同 Bot 的新委托被停止时：
     - 选中且已进入 `review` 的未受影响委托若正在手动加载，同指纹复用在途手动 `loadRunDetail`（总计 1 次 `botRunGet`，不作废手动请求）；
     - 选中且已为 `cancelled` 的历史委托不触发额外 `botRunGet`，不产生无关错误或丢弃手动响应。

## 验收标准

1. 临时应用 Astra 第七轮 `/tmp/braid-review-49f0854/repro.patch` 中的 `sync.test.ts` 用例，运行 `-t AUDIT178 --silent=false`，全部 4 项参数化用例（`selectedHistory`、`selectedReview`、`affected`、`control`）100% 通过，并干净回滚。
2. 临时应用 `/tmp/braid-review-49f0854/prior.patch` 中的 `sync.test.ts` 用例，确认全部历史同步复审回归（`AUDIT169`、`AUDIT172`、`AUDIT174`、`AUDIT176`）100% 通过，并干净回滚。
3. 在 `apps/desktop/src/features/bot-shell/sync.test.ts` 固化永久回归测试，覆盖 P2-18（单次停止后指纹详情派发、旧版挂起请求仍被新版取代、`botList` 失败时仅恢复 `report.items` 受影响委托）与 P2-19（`selectedReview` 复用在途手动请求、`selectedHistory` 零额外请求且零误报错误）。
4. 全仓门禁 `pnpm check` 退出码 `0`（使用独立临时 `CARGO_TARGET_DIR` 并在验证后删除，worktree 内零 `target/` 目录）。
5. 完成 `docs/tasks/WP-178-stopall-detail-scheduling.md` 与 `docs/handoff/WP-178.md`，在分支 `wp/178-stopall-detail-scheduling` 干净提交，不改 `docs/STATUS.md`、不推送、不合并 `main`。
