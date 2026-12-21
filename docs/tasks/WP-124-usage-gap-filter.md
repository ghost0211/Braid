# WP-124：额度周期空档真实用量核验与可忽略管理

- **分支**：`wp/124-usage-gap-filter`
- **工作区**：`/home/chentao/projects/Braid-wp124`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（纯前端，100% 复用现有本地 `estimateCycleTokens` 与 `observedCycleQuota` 只读查询）
- **并行隔离**：与 `WP-123`、`WP-125`、`WP-126` 在全部业务源码文件 100% 零交集（**严禁修改 `UsageDashboardView.tsx` 与 `usage-dashboard.css`**，所有逻辑与界面全部封装在 `quota-cycle-rollover.ts`、`QuotaCycleSections.tsx` 与独立新建的 `quota-cycle-gaps.css` 中！）。

---

## 1. 背景与目标

对于 Antigravity（agy）等**按需启动周期**的订阅，当上一个周期自然到期后，如果用户中间几天完全没使用（如周末停用），服务商不会自动滚动开启新周期，直到用户下次实际发起对话时才从那一刻开始计算新周期。

当前 [detectCycleGaps](file:///home/chentao/projects/Braid/apps/desktop/src/features/usage/quota-cycle-rollover.ts) 仅依据“上一周期结束时间”与“下一周期开始时间”之间存在 ≥ 30 分钟的时间差就报“未记录的周期空档 / 提前重置”，把完全 0 用量的纯空闲停用时段误判成了遗漏周期。

本工作包在不发起任何网络/CLI 轮询的前提下，引入**本地真实用量与已观测额度双重核验 + 可持久化忽略**：

1. **候选空档本地证据核验（`quota-cycle-rollover.ts`）**：
   - 新增纯异步核验工具函数（如 `verifyCycleGaps(gaps, deps)`），对 `detectCycleGaps` 产出的每条候选空档并发调用既有纯本地只读接口：
     - `estimateCycleTokens({ providers, startMs, endMs, includeExternal })`
     - `observedCycleQuota({ providers, startMs, endMs, windowHours, includeExternal })`
   - **过滤规则**：
     - 仅当该空档区间内满足 **`totalTokens > 0 || turnCount > 0 || observedQuota !== null`**（真实产生过本地 Token 消耗或日志记录到额度观测快照）时，才保留为有效待补录空档，并附加证据对象 `evidence: { totalTokens, turnCount, observedUsedPercent: number | null }`；
     - 若三者均为 0 / `null`（纯空闲停用档期，如 Antigravity 周末停用），自动判定为空闲静默期并静默过滤，不再显示误报横幅；
     - 若单个核验请求意外失败（兜底容错），保守回退展示该候选但不阻塞其余空档。
2. **持久化「忽略」与「恢复已忽略」机制（`quota-cycle-rollover.ts` + `QuotaCycleSections.tsx`）**：
   - 新增轻量 `localStorage` 持久化工具（key 如 `braid-dismissed-cycle-gaps-v1`，带 JSON 损坏容错与上限清理），按 `gap.key` 记住用户主动忽略的空档；
   - 当全部空档被过滤或忽略后，黄色/提示横幅自动收起，不打扰用户；
   - 若当前页面存在被用户手动忽略（且本地核验确有记录）的空档，可在历史周期区头或横幅下方提供一个非常克制的轻量操作入口「恢复已忽略空档（N）」，误点忽略后可随时找回。
3. **空档横幅展示升级（`QuotaCycleSections.tsx` + `quota-cycle-gaps.css`）**：
   - `HistoryCyclesSection` 内部接管对传入 `gaps` 的异步核验（使用 `useUsageAnalyticsStore.getState().estimateCycleTokens` 与 `observedCycleQuota`，带 `cancelled` 竞态防抖与 `gap.key` 依赖去重，**避免核验完成前闪烁误报**——核验进行中不先渲染未经核验的假空档！）；
   - 每条有效空档清晰展示核验到的本地证据摘要（例如 `本地日志：1.2M tokens · 18 轮`、`已观测 35%`），并在「一键补录」旁新增次级按钮「忽略」；
   - 新建 `apps/desktop/src/features/usage/quota-cycle-gaps.css`（严格仅使用 `styles/tokens.css` 变量）并在 `QuotaCycleSections.tsx` 导入，**零触碰 `usage-dashboard.css` 与 `UsageDashboardView.tsx`**。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/features/usage/quota-cycle-rollover.ts`
- `apps/desktop/src/features/usage/quota-cycle-rollover.test.ts`
- `apps/desktop/src/features/usage/QuotaCycleSections.tsx`
- `apps/desktop/src/features/usage/quota-cycle-gaps.css`（新增）
- `apps/desktop/src/features/usage/QuotaCycleSections.test.tsx`（新增，或扩展相关测试）
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `usage.cycle.gap.*` 少量新词条）
- `docs/handoff/WP-124.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`package.json`、任何 Rust / 协议 / IPC 文件
- **`apps/desktop/src/features/usage/UsageDashboardView.tsx`**（由 WP-126 负责顶栏重构，严禁触碰）
- **`apps/desktop/src/features/usage/usage-dashboard.css`**（由 WP-126 负责样式统一，严禁触碰）
- `apps/desktop/src/features/{composer,conversation,board,compare,workflows,schedules}/**`

---

## 3. 验收标准

1. **纯逻辑核验与忽略单测（`quota-cycle-rollover.test.ts`）**：
   - 覆盖 `totalTokens === 0 && turnCount === 0 && observedQuota === null` 的空档（例如 Antigravity `12/20 14:01 -> 12/21 07:52`）被准确过滤掉；
   - 覆盖仅命中 Token/轮次、仅命中 `observedQuota`、两者同时命中的真实空档均被保留并附带正确 `evidence`；
   - 覆盖单条查询报错时的容错兜底、`localStorage` 忽略持久化、损坏存储兜底与恢复已忽略。
2. **组件交互测试（`QuotaCycleSections.test.tsx` & 既有 `UsageDashboardView.test.tsx`）**：
   - 覆盖 0 用量空闲空档不渲染横幅、核验前不闪烁误报；
   - 覆盖有效空档展示证据摘要、点击「一键补录」触发回调、点击「忽略」隐藏并持久化、点击「恢复已忽略」重新显示；
   - 既有 `UsageDashboardView.test.tsx`、`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-124.md`，在本分支提交，不推送、不合并 `main`。
