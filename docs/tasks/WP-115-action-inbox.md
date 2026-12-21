# WP-115：全局待办与通知中心升级（Unified Action Inbox）

- **分支**：`wp/115-action-inbox`
- **工作区**：`/home/chentao/projects/Braid-wp115`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（纯前端聚合现有 `useApprovalsStore`、`useQuestionsStore`、`useTasksStore`、`useTranscriptStore` 与 `localStorage` 提醒偏好）
- **并行隔离**：与 `WP-113`、`WP-114`、`WP-116` 在全部业务源码文件 100% 零交集。

---

## 1. 背景与目标

同时并行运行 5～8 个 Agent 会话时，用户最容易遗漏的不仅是审批和问卷，还包括：某个后台任务执行失败/断线、某个任务卡在工具调用或等待中长时间无进展、或者刚完成产出了一批改动/实施计划等待验收。当前 `ApprovalInbox` 仅聚合了待审批与阻塞问卷两类。

本工作包将全局收件箱升级为高效率的「需要我处理」待办与通知中心：

1. **统一待办聚合模型（`features/approvals/inbox-items.ts`）**：
   - 按紧急度有序聚合 5 类待办项（附 Provider 色点、任务名、所属项目名、状态标签、最近工具/活动摘要 `lastActivityText` 与等待时长）：
     1. **`approval`**（🔴 最高优先级）：等待执行命令或权限审批；
     2. **`question`**（🟡 高优先级）：有交互式问卷待回答；
     3. **`failed`**（🔴 高优先级）：任务失败或连接异常中断（未读或尚未手动消解）；
     4. **`stalled`**（🟠 中优先级）：运行中任务超过阈值（默认 5 分钟，纯本地时间差计算、零后台网络请求）无新事件推进；
     5. **`completed`**（🟢 普通优先级）：已完成且带未读标记的任务（如附带改动文件数或已产出实施计划摘要）。
   - 提供分类筛选胶囊（全部 / 需介入 / 失败与停滞 / 已完成 / 已静音），让用户一眼看清最紧迫的阻塞项。
2. **多任务注意力管理偏好（`stores/attention-prefs.ts`）**：
   - 按 `localStorage` 持久化以下偏好（容错损坏 JSON 与配额异常）：
     - **稍后提醒（Snooze）**：对单条待办/任务选择「15 分钟后提醒」或「1 小时后提醒」，到期前从主待办列表隐藏并移入已暂停/稍后列表，到期自动重现；
     - **单独静音**：支持按单任务（`mutedTaskIds`）或按工作区（`mutedWorkspaceIds`）静音，被静音项不计入顶部/侧栏未读红点角标，但可在「已静音」筛选中随时查看并解除静音；
     - **手动已读 / 标为未读**：支持在待办卡片上直接「标记已读 / 消解」或重新标为未读（配合现有 `api.taskUpdate(id, { unread })` 与本地消解游标）；
     - **停滞检测阈值**：默认 5 分钟（300,000 ms），纯函数可测。
3. **快捷键跳转下一个待处理任务 & 视觉升级（`ApprovalInbox.tsx`、`ApprovalBadge.tsx`、`approvals.css`、`app/commands.ts`）**：
   - 新增「跳转到下一个待处理任务」动作：按紧急度（`approval → question → failed → stalled → completed`）自动选定并切到下一条未静音、未 snooze 的待办任务（收件箱顶部按钮 + 命令面板注册 + `shortcuts.ts` 快捷键支持）；
   - 清晰区分角标语义：红色阻塞角标仍优先反映强阻塞项（未静音的审批 + 问卷 + 失败），避免完成未读把紧急角标稀释；同时在收件箱标题与卡片中展示总待处理数与清晰状态徽标；
   - 保持既有 `ApprovalCard`、`ApprovalBadge`、`pending-count.ts` 全部核心语义与 `a11y.test.tsx` 零回归！

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/stores/attention-prefs{.ts,.test.ts}`（新增）
- `apps/desktop/src/features/approvals/**`（新增 `inbox-items.ts`、`inbox-items.test.ts`，升级 `ApprovalInbox.tsx`、`ApprovalBadge.tsx`、`pending-count.ts`、`shortcuts.ts`、`approvals.css`、`approvals.test.tsx`）
- `apps/desktop/src/app/commands.ts`（仅追加 1 条「跳转下一个待处理任务」命令）
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `approvals.inbox.*` / `attention.*` 分区词条）
- `docs/tasks/WP-115-action-inbox.md`、`docs/handoff/WP-115.md`

### 禁止修改的文件
- `docs/STATUS.md`、`package.json`、`pnpm-lock.yaml`、任何 Rust / 协议 / Tauri / IPC 文件
- `apps/desktop/src/features/{handoff,terminal,sidebar,conversation,changes,artifacts,composer,settings,import-sessions}/**`
- `apps/desktop/src/stores/{tasks.ts, transcript.ts, ui.ts, queue.ts}`

---

## 3. 验收标准

1. **聚合与偏好纯逻辑单测（`attention-prefs.test.ts`、`inbox-items.test.ts`）**：
   - 覆盖 5 类待办的优先级排序、停滞时间计算、静音任务/静音工作区过滤、Snooze 到期隐藏与自动重现、损坏存储兜底、跳转下一个待办的循环逻辑。
2. **UI 与交互测试（`approvals.test.tsx`、`shortcuts.test.ts`）**：
   - 覆盖收件箱展示 5 类待办（含最近工具摘要与等待时长）、分类筛选、稍后提醒、单任务/工作区静音与解除、标记已读/未读、一键跳下一个待办任务；
   - 既有审批/问卷卡片与快捷键用例全部零回归；`approvals.css` 仅使用 `styles/tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-115.md`，在本分支提交，不推送、不合并 `main`。
