# WP-118：跨 Agent 协作模板（Cross-Agent Workflow Templates）

- **分支**：`wp/118-collab-workflows`
- **工作区**：`/home/chentao/projects/Braid-wp118`
- **契约版本**：兼容追加 **`v1.42`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/workflow.rs`，持久化于既有 SQLite `settings` 表独立 key `"collab_workflows"`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-117`、`WP-119`、`WP-120` 在业务源码文件 100% 零交集；仅在 `lib.rs`、`export-types.rs`、`core.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

Braid 已具备跨 Agent 交接（WP-42 / WP-113）与独立审阅（WP-110），但用户希望把高频多 Agent 协作固定成可复用的结构化流程，而无需每次手动复制上下文、新建任务、再切回修复。本工作包先交付 4 套高价值固定协作模板与清晰的人工可控推进界面（暂不做重型 DAG 图形编辑器）：

1. **独立协议模块（`crates/braid-protocol/src/workflow.rs`，契约 `v1.42`）**：
   - 定义 4 套内置协作模板枚举 `WorkflowTemplateKind`：
     - `implementReviewFix`：**实现 → 审阅 → 修复**（Stage 1 开发者实现 → 人工确认推进 → Stage 2 另一 Agent 只读审阅 Diff 与实现 → 人工确认推进 → Stage 3 原开发者按审阅意见修复）；
     - `planImplementTest`：**规划 → 实现 → 测试**（Stage 1 架构/方案规划 → Stage 2 按方案实施 → Stage 3 独立测试与验证）；
     - `dualAnalyzeSynthesize`：**双 Agent 独立分析 → 第三 Agent 汇总**（Stage 1A 与 Stage 1B 两个 Agent 并行独立分析同一目标 → 两者完成后推进 Stage 2 第三个 Agent 对比综合两份结论）；
     - `devContinuousReview`：**开发 → 持续审阅**（Stage 1 主开发任务 + Stage 2 持续审阅阶段，每次开发推进后可反复一键触发审阅者针对最新代码 Diff 复审并一键将审阅意见回传开发任务）。
   - 定义核心 DTO：`WorkflowRunStatus`、`WorkflowStageStatus`、`WorkflowStageSpec { id, role, title, provider, model?, effort?, dependsOn, parallelGroup?, promptTemplate }`、`WorkflowStageState { spec, status, taskId?, startedAt?, completedAt?, summaryExcerpt?, error?, runCount }`、`WorkflowRun { id, template, title, workspaceId, goal, status, stages, createdAt, updatedAt }`、`CreateWorkflowRunInput`、`AdvanceWorkflowStageInput`；
   - 新增 4 个桌面 IPC 命令：
     - `workflow_list() -> Vec<WorkflowRun>`（列出并实时刷新各阶段关联任务的最新状态与结论摘要）
     - `workflow_create(input: CreateWorkflowRunInput) -> WorkflowRun`（校验工作区/各阶段 Provider 可用性与目标非空，持久化协作流水线，自动启动无前置依赖的首阶段/并行首阶段真实 Braid 任务）
     - `workflow_advance(input: AdvanceWorkflowStageInput) -> WorkflowRun`（人工确认推进指定下一阶段，或对 `devContinuousReview` 再次触发复审：自动收集全部前置 `dependsOn` 阶段关联任务的最终回复与最新 Diff 摘要，安全拼装上下文与用户可选补充说明 `customPrompt`，调用 `SessionManager::create_task` 或向既有目标任务发 prompt 驱动执行；若上游任务仍在运行中则返回清晰 `CONFLICT` 提示等待上游完成，**严禁无人值守自动无限循环**）
     - `workflow_delete(workflowId: String) -> ()`（仅删除协作编排记录，不误删关联的任务历史）
2. **Rust 编排内核（`crates/braid-core/src/workflow.rs`）**：
   - 持久化至既有 SQLite `settings` 表独立 key `"collab_workflows"`（沿用 `usage_cycles` / `voice_config` 的零迁移 JSON 存储模式，读写安全防损坏，上限合理截断防止 `summaryExcerpt` 膨胀）；
   - `workflow_list` 自动对照 `tasks` 表同步每个阶段的最新 `TaskStatus`（运行中/已完成/失败）和最近一条 Agent 回复摘录，确保刷新或重启后阶段状态真实准确；
   - 复用既有 `handoff` 摘要/Diff 提取或事件读取能力将上游结论与变更自动注入下游阶段提示词，兼容本地项目、SSH 远程项目（校验各阶段与工作区主机一致）与无项目纯文本分析模板（如双 Agent 独立分析）。
3. **前端「协作模板」视图（`apps/desktop/src/features/workflows/**` + `stores/workflows.ts`）**：
   - 在 `stores/ui.ts` 新增 `"workflows"` 视图与 `openWorkflows(workflowId?)`，在 `app/AppShell.tsx` 左侧图标导轨新增 1 枚「协作 / Workflows」图标按钮（含 `workflows.open` 命令面板入口与视图路由，不干扰其他视图与宽视图侧栏自动折叠）；
   - 左侧列表（可复用共享 `SecondarySidebar`）展示全部协作流水线与「新建协作」入口；
   - 新建弹窗/主区提供 4 套模板卡片，选中后可填写任务目标、选择项目（或无项目）、为每个阶段指派不同 Agent / 模型 / 思考档位并一键启动；
   - 流水线详情页以清晰的阶段步骤卡（支持并行阶段并排卡片）展示每个阶段的 Agent、状态徽标、耗时/摘要、**「打开会话」**快捷跳转、以及人工把关的**「推进到下一阶段」/「再次复审」/「将意见回传开发」**按钮（支持推进前微调附言）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{workflow.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（末尾追加 `v1.42`）
- **Rust 后端**：
  - `crates/braid-core/src/{workflow.rs, lib.rs, core.rs}`（仅在 `core.rs` 新增 4 个薄代理方法，零修改 `session.rs` / `handoff.rs` / `compare.rs`）
  - `apps/desktop/src-tauri/src/commands/{workflow.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/{workflows.ts, ui.ts}`（`ui.ts` 仅新增 `"workflows"` 视图、`selectedWorkflowId` 与 `openWorkflows`）
  - `apps/desktop/src/app/AppShell.tsx`（仅挂载导轨入口按钮、命令 `workflows.open` 与懒加载 `WorkflowsView` 路由，严禁改动右面板、审批/问卷收件箱与既有视图行为）
  - `apps/desktop/src/features/workflows/**`（全部新建：`index.ts`、`WorkflowsView.tsx`、`WorkflowLauncher.tsx`、`templates.ts`、`workflows.css`、`workflows.test.tsx`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `workflows.*` 分区词条与 `nav.workflows` / `command.workflowsOpen`）
- **交接与任务卡**：`docs/tasks/WP-118-collab-workflows.md`、`docs/handoff/WP-118.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs, cli_resume.rs, capabilities.rs}`、`crates/braid-store/**`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/features/{compare,composer,preview,usage,changes,handoff,conversation,approvals,terminal,settings}/**`

---

## 3. 验收标准

1. **Rust 编排与持久化测试（`crates/braid-core/src/workflow.rs`）**：
   - 覆盖 4 套内置模板创建（含双 Agent 并行首阶段同时创建 2 个真实任务）、上游运行中推进返回 `CONFLICT`、上游完成后推进自动汇总上游结论与 Diff 创建下游任务、`devContinuousReview` 多次触发复审计数递增、重启后 `workflow_list` 状态同步与 `workflow_delete` 不误删任务；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端协作视图测试（`apps/desktop/src/features/workflows/workflows.test.tsx`）**：
   - 覆盖 4 套模板切换与阶段 Agent 指派、创建并展示并行/串行阶段流、推进下一阶段与附言微调、跳转关联任务会话、删除编排记录；
   - `workflows.css` 严守 `tokens.css` 变量，`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx`、`App.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-118.md`，在本分支提交，不推送、不合并 `main`。
