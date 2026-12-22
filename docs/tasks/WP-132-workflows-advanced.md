# WP-132：跨 Agent 协作流（Workflows）与编排进阶

- **分支**：`wp/132-workflows-advanced`
- **工作区**：`/home/chentao/projects/Braid-wp132`
- **契约版本**：兼容追加 **`v1.50`**（仅修改独立模块 `crates/braid-protocol/src/workflow.rs` + `bin/export-types.rs`，零 SQLite 迁移、零新增依赖，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-129`、`WP-130`、`WP-131` 全部业务源码零冲突（不触碰 `skins/**`、`compare/**`、`session.rs`、`SideQuestion.tsx`、`Composer.tsx`、`ConversationHeader.tsx`、`AppShell.tsx`、`FolderIcons.tsx`）。

---

## 1. 背景与目标

Braid 已具备 4 套内置协作模板（WP-118）与用户自定义多阶段协作模板（`v1.47`）。为了让跨 Agent 协作流真正融入日常真实开发闭环，本工作包补齐 4 项高价值进阶能力：

1. **自定义协作模板 JSON 导入与导出（便于备份与跨机/团队分享）**：
   - 便携 JSON 格式（`schemaVersion: 1`, `kind: "braid-workflow-template"`, 包含模板 `name`、`description`、`badge`、`stages`）；
   - Rust `crates/braid-core/src/workflow.rs` 新增：
     - `workflow_template_export(template_id: &str) -> String`（导出格式化 JSON，剥离本机私有 ID，保持便携性）；
     - `workflow_template_import(json: &str) -> CustomWorkflowTemplate`（严格复用 DAG 无环、阶段数 `1..=12`、模板上限 `50`、非空字段校验，分配新 ULID 保存，绝不覆盖已有模板）；
   - 前端在 `WorkflowLauncher` 模板区新增「导入模板」弹窗（支持粘贴 JSON 或选取 `.json` 文件）并在自定义模板卡片与编辑弹窗提供「导出 JSON / 复制 JSON」操作。
2. **单会话一键「转入跨 Agent 协作流」（接续已有成果，无需重头再来）**：
   - `CreateWorkflowRunInput` 兼容追加可选字段 `source_task_id: Option<TaskId>`（`v1.50`）：
     - 校验 `source_task_id` 存在、未归档、当前未处于活跃运行态且与目标 `workspace_id` 一致；
     - 创建协作流水线时，将第一个首阶段（入度为 0 的第一个阶段）直接绑定为 `source_task_id`：标记 `status = Completed`、`run_count = 1`，自动抽取该会话的最新回复摘录（`summary_excerpt`）与时间戳，**绝不向原会话重复发首轮提示词**；其余并行首阶段（若有）正常启动，下游阶段立刻解锁供用户人工把关推进（自动把原会话结论与最新代码 Diff 注入 Stage 2！）。
   - 前端双入口（零碰 `ConversationHeader.tsx`）：
     - 在 `WorkflowLauncher.tsx` 增加可选「从已有会话作为首阶段续接」下拉选择器（支持按当前工作区过滤空闲会话，选中后清晰标注 Stage 1 将直接复用该会话成果，目标默认可继承原会话标题）；
     - 在侧栏 `TaskRow.tsx` 右键菜单追加「转入跨 Agent 协作」项：点击后切入 `workflows` 视图并预填该会话为 `sourceTaskId`（通过 `useWorkflowsStore` 暂存 `pendingSourceTaskId` 即可，不改 `ui.ts` 路由契约）。
3. **阶段级 Git Worktree 隔离与 `braid.json` 阶段自动验收集成**：
   - `WorkflowStageSpec` 与 `CustomWorkflowStageTemplate` 兼容追加可选字段 `use_worktree: Option<bool>`（写操作阶段可选启用独立 Git Worktree 隔离，创建阶段任务时透传 `CreateTaskInput.use_worktree`；只读阶段默认 `false`）；
   - `WorkflowStageState` 兼容追加可选字段 `check_summary: Option<String>` 与 `check_passed: Option<bool>`；
   - 新增 IPC 命令 `workflow_run_stage_check(workflow_id: String, stage_id: String) -> WorkflowRun`（或 `workflow_record_stage_check`）：安全复用既有 `crate::project_hooks::run_project_script` 执行当前阶段任务所在目录的 `braid.json` `scripts.check`（带超时与沙箱保护，仅在用户显式点击「运行阶段验收」按钮时触发，绝不静默自动执行！），将通过状态与截断输出写入 `WorkflowStageState.{check_passed, check_summary}`，且在推进下游阶段（`build_downstream_stage_prompt`）时**自动将上游阶段的验收结果一并注入下游提示词**（例如让审阅者或修复者直接看到失败的测试日志！）。
4. **流水线可视化与编排细节打磨**：
   - 在 `WorkflowsView.tsx` 阶段卡片上展示 Worktree 分支徽章（若该阶段使用了 Worktree）、阶段验收通过/失败徽章与可展开验收日志摘录、「运行阶段验收」按钮（当项目配置了 `braid.json` `check` 脚本且阶段已完成时显示）；
   - 在 `WorkflowTemplateEditorDialog.tsx` 中为每个阶段增加「独立 Worktree 隔离」开关（与只读保护联动：开启只读保护时自动关闭 Worktree 并给出提示）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{workflow.rs, bin/export-types.rs}`
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.50`）
- **Rust 后端**：
  - `crates/braid-core/src/{workflow.rs, core.rs}`
  - `apps/desktop/src-tauri/src/commands/{workflow.rs, mod.rs}`
- **前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/workflows.ts`
  - `apps/desktop/src/features/workflows/**`（`templates.ts`、`WorkflowLauncher.tsx`、`WorkflowsView.tsx`、`WorkflowTemplateEditorDialog.tsx`、`workflows.css`、`workflows.test.tsx`、`index.ts` 等）
  - `apps/desktop/src/features/sidebar/TaskRow.tsx`（仅追加右键菜单「转入跨 Agent 协作」项，**绝不碰 `FolderIcons.tsx` 或 `Sidebar.tsx` 其他逻辑**）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `workflows.*` 分区词条）
- **交接**：`docs/handoff/WP-132.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, skins.rs, side_question.rs}`、`crates/braid-store/**`
- `crates/braid-core/src/{session.rs, skins.rs, compare.rs}`
- `apps/desktop/src/features/{skins,compare,conversation,composer}/**`、`apps/desktop/src/app/AppShell.tsx`、`apps/desktop/src/features/sidebar/FolderIcons.tsx`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core/src/workflow.rs`）**：
   - 覆盖自定义模板 JSON 导出与导入 round-trip、非法 JSON / 环依赖 / 缺字段拒绝、不覆写既有模板；
   - 覆盖 `source_task_id` 单会话转入协作流：Stage 1 直接复用原任务且不重复发送提示词、自动抽取摘要、推进 Stage 2 自动带入原会话结论与 Diff、拒绝运行中/跨工作区/归档源任务；
   - 覆盖 `use_worktree: Some(true)` 透传及 `workflow_run_stage_check` 执行后持久化 `check_passed`/`check_summary` 并注入下游阶段提示词；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`apps/desktop/src/features/workflows/workflows.test.tsx`）**：
   - 覆盖模板导入/导出 JSON UI、从已有会话续接发起协作流、侧栏右键「转入跨 Agent 协作」预填跳转、阶段 Worktree 开关与只读互斥、点击「运行阶段验收」展示通过/失败徽章与日志；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿（CSS 100% 仅用 `styles/tokens.css` 变量，兼容皮肤毛玻璃）。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-132.md`，在本分支提交，不推送、不合并 `main`。
