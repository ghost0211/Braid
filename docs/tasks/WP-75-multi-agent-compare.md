# WP-75 多 Agent 并排对比模式（Arena / Compare）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.0 Wave 1（对应 PRD `FR-HND-02`） |
| 类型 | 契约 + Rust（Store / Core / Tauri）+ 前端（全栈端到端） |
| 依赖 | `main`（含 WP-31 Worktree、WP-35 Diff/Review、WP-42 转交、WP-61 定时任务侧栏布局、WP-74 侧栏与默认配置） |
| 契约变更 | 兼容追加 `v1.17`（新增 `ComparisonId`、`ComparisonStatus`、`ComparisonEntry`、`Comparison`、`CompareCandidateInput`、`CreateComparisonInput`、`AdoptComparisonInput`、`AdoptComparisonResult`、`DiscardComparisonInput` 及 6 个 `compare_*` IPC 命令；零破坏性变更，同步更新 `docs/contracts/CHANGELOG.md`、`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/*`） |
| 数据库迁移 | 新增 `crates/braid-store/migrations/0008_comparisons.sql`（`comparisons`、`comparison_tasks` 表，不修改任何存量表） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖，图标直接使用已安装的 `lucide-react`） |
| 分支 | `wp/75-multi-agent-compare` |
| Worktree | `d:\proj\Braid-wp75` |

## 背景与目标

实现 PRD `FR-HND-02`（多 Agent 并排对比模式）：将同一提示词一键同时发送给 2 至 4 个候选 Agent（支持不同 Provider 对比，如 `agy` vs `Codex` vs `OpenCode` / `Pi`，也支持同一 Provider 不同模型或思考档位对比）。

核心闭环：
1. **公平隔离启动**：在 Git 工作区（支持本地与 SSH 远端 Git 工作区）下，所有候选会话从**同一个基线提交**各自创建独立 `git worktree` 并行运行，代码互不污染；在非 Git 或无项目工作区下降级为纯文本对比（无 worktree 合并步骤）。
2. **并排实时观察与交互**：在专属「对比」视图中多列并排实时展示各候选的流式输出、思考/工具步骤、状态、改动统计、审批卡片与文件 Diff，支持单列切换「对话 / 改动」或全局一键切换，支持底部「同步追问」一次性向所有候选追加下一轮指令。
3. **安全采纳胜出方案**：点击某一列的「采纳此方案」时，**先**将胜出者的 worktree 分支安全合并回源分支（支持 `NoFf` / `Squash`），合并成功后再按用户选项自动清理胜出者 worktree、停止并丢弃其余候选的 worktree 与分支并归档会话；若合并发生冲突或源工作区脏污，立刻中止并返回明确报错，**绝不丢弃任何候选分支也不标记为已采纳**。

## 负责范围

- **契约与类型生成（兼容追加 v1.17）**：
  - `docs/contracts/CHANGELOG.md`（追加 `v1.17` 兼容条目）
  - `crates/braid-protocol/src/entities.rs`（追加 `ComparisonId` 类型别名）
  - `crates/braid-protocol/src/ipc.rs`（追加对比相关结构体与枚举，并补齐 serde 往返单测）
  - `crates/braid-protocol/src/bin/export-types.rs`（注册新增类型与 `ComparisonId` 别名）
  - `packages/protocol-ts/src/generated/*`（运行 `pnpm gen:types` 同步生成）
- **持久化层（`braid-store`）**：
  - `crates/braid-store/migrations/0008_comparisons.sql`
  - `crates/braid-store/src/db.rs`（注册 migration 8 与 `open_version_seven` 升级测试辅助）
  - `crates/braid-store/src/comparisons.rs`（新增 `Comparisons` 仓库与单测）
  - `crates/braid-store/src/lib.rs`（暴露 `Store::comparisons()`）
- **核心编排层（`braid-core`）**：
  - `crates/braid-core/src/compare.rs`（新增 `CompareService`：`list`、`get`、`create`、`adopt`、`discard`、`delete`）
  - `crates/braid-core/src/core.rs`、`crates/braid-core/src/lib.rs`（挂载并对外暴露 6 个 `compare_*` 方法）
  - `crates/braid-core/tests/compare.rs`（新增端到端集成测试，覆盖真实临时 Git 仓库 + `MockProvider`）
- **Tauri 命令桥接（`apps/desktop/src-tauri`）**：
  - `apps/desktop/src-tauri/src/commands/compare.rs`（新增 6 个 Tauri command）
  - `apps/desktop/src-tauri/src/commands/mod.rs`（注册 6 个命令）
- **前端 IPC 与状态层**：
  - `apps/desktop/src/lib/ipc/types.ts`、`tauri.ts`、`mock.ts`、`mock/seed.ts`、`mock/mock.test.ts`
  - `apps/desktop/src/stores/compare.ts`（新增 Zustand 对比 store）
  - `apps/desktop/src/stores/ui.ts`（`View` 联合类型追加 `"compare"`，记录 `selectedComparisonId` 与新建对比预填负载）
- **前端对比 UI 与入口集成**：
  - `apps/desktop/src/features/compare/index.ts`
  - `apps/desktop/src/features/compare/CompareSidebar.tsx`
  - `apps/desktop/src/features/compare/CompareView.tsx`
  - `apps/desktop/src/features/compare/CompareLauncher.tsx`
  - `apps/desktop/src/features/compare/CompareColumn.tsx`
  - `apps/desktop/src/features/compare/AdoptWinnerDialog.tsx`
  - `apps/desktop/src/features/compare/compare.css`
  - `apps/desktop/src/features/compare/compare.test.tsx`
  - `apps/desktop/src/features/conversation/ConversationView.tsx`（最小兼容扩展：支持可选 `taskId?: string` 与 `compact?: boolean` props，默认无参行为完全不变）
  - `apps/desktop/src/features/composer/NewTaskView.tsx`（增加轻量的「多 Agent 对比」跳转入口，带入当前项目与草稿）
  - `apps/desktop/src/app/AppShell.tsx`（在最左侧图标栏「看板」与「定时任务」之间新增「对比」导航图标、侧栏切换 `CompareSidebar`、主区切换 `CompareView` 及注册 `compare.open` / `compare.new` 命令）

### 红线（不得修改）
- 不得破坏性修改任何既有契约字段、事件格式或存量 SQLite 表结构（`tasks` / `workspaces` / `events` / `turns` 表保持不变）；
- 不得修改 `apps/desktop/src-tauri/capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色、字号与圆角严格使用 `apps/desktop/src/styles/tokens.css` 已有 token；零新增 npm / Cargo 依赖；
- Rust 常规测试不得依赖真实 agent CLI；不存储、不读取任何 agent 凭据文件；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 兼容契约 v1.17（`braid-protocol` → `@braid/protocol-ts`）

1. 在 `crates/braid-protocol/src/entities.rs` 追加：
   ```rust
   /// Unique multi-agent comparison identifier.
   pub type ComparisonId = String;
   ```
2. 在 `crates/braid-protocol/src/ipc.rs` 追加以下结构体与枚举（全部 `#[serde(rename_all = "camelCase")]` 并派生 `TS`）：
   - `ComparisonStatus`: `Active | Adopted | Discarded`
   - `ComparisonEntry { task_id: TaskId, position: u32, label: String }`
   - `Comparison { id: ComparisonId, workspace_id: WorkspaceId, title: String, prompt_preview: String, base_branch: Option<String>, use_worktree: bool, status: ComparisonStatus, winner_task_id: Option<TaskId>, entries: Vec<ComparisonEntry>, created_at: i64, updated_at: i64 }`
   - `CompareCandidateInput { provider: ProviderId, model?: Option<String>, mode?: Option<String>, effort?: Option<Effort>, label?: Option<String> }`
   - `CreateComparisonInput { workspace_id: WorkspaceId, title?: Option<String>, approval_policy: ApprovalPolicy, use_worktree: bool, base_branch?: Option<String>, initial_prompt: Vec<ContentBlock>, candidates: Vec<CompareCandidateInput> }`
   - `AdoptComparisonInput { comparison_id: ComparisonId, winner_task_id: TaskId, merge_strategy?: Option<MergeStrategy>, cleanup_winner_worktree: bool (default true), discard_losers: bool (default true), archive_losers: bool (default true) }`
   - `AdoptComparisonResult { comparison: Comparison, warnings: Vec<String> }`
   - `DiscardComparisonInput { comparison_id: ComparisonId, archive_tasks: bool (default true) }`
3. 新增 6 个 IPC 命令（Tauri 侧 `snake_case`，前端 `BraidApi` 侧 `camelCase`）：
   - `compare_list() -> Vec<Comparison>` / `compareList()`
   - `compare_get(comparison_id: ComparisonId) -> Comparison` / `compareGet(comparisonId)`
   - `compare_create(input: CreateComparisonInput) -> Comparison` / `compareCreate(input)`
   - `compare_adopt(input: AdoptComparisonInput) -> AdoptComparisonResult` / `compareAdopt(input)`
   - `compare_discard(input: DiscardComparisonInput) -> AdoptComparisonResult` / `compareDiscard(input)`
   - `compare_delete(comparison_id: ComparisonId, delete_tasks: Option<bool>) -> ()` / `compareDelete(comparisonId, deleteTasks?)`
4. 同步运行 `pnpm gen:types` 并确认 `cargo run -p braid-protocol --bin export-types -- --check` 通过；在 `docs/contracts/CHANGELOG.md` 追加 `v1.17` 兼容条目。

### 2. SQLite 迁移与仓库（`braid-store`）

1. 新增 `crates/braid-store/migrations/0008_comparisons.sql`：
   ```sql
   CREATE TABLE IF NOT EXISTS comparisons (
       id TEXT PRIMARY KEY NOT NULL,
       workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
       title TEXT NOT NULL,
       prompt_preview TEXT NOT NULL,
       base_branch TEXT,
       use_worktree INTEGER NOT NULL DEFAULT 1,
       status TEXT NOT NULL DEFAULT 'active',
       winner_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
   );

   CREATE INDEX IF NOT EXISTS idx_comparisons_updated
       ON comparisons (updated_at DESC, id);

   CREATE TABLE IF NOT EXISTS comparison_tasks (
       comparison_id TEXT NOT NULL REFERENCES comparisons(id) ON DELETE CASCADE,
       task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
       position INTEGER NOT NULL CHECK (position >= 0),
       label TEXT NOT NULL,
       PRIMARY KEY (comparison_id, task_id),
       UNIQUE (comparison_id, position)
   );

   CREATE INDEX IF NOT EXISTS idx_comparison_tasks_task
       ON comparison_tasks (task_id);
   ```
2. 在 `crates/braid-store/src/db.rs` 的 `MIGRATIONS` 注册 `(8, include_str!("../migrations/0008_comparisons.sql"))`，并补充 schema v7 → v8 迁移与外键完整性测试（包括删除某个 task 后 `comparison_tasks` 自动级联删除、`winner_task_id` 自动置 `NULL`）。
3. 实现 `Comparisons` 仓库：`insert`（单事务写入 `comparisons` 与 `comparison_tasks`）、`list`（按 `updated_at DESC` 返回并附带按 `position ASC` 排好序的 `entries`）、`get`、`update_status`（更新 `status`、`winner_task_id`、`updated_at`）、`delete`。

### 3. 核心编排与安全合并/清理（`braid-core/src/compare.rs`）

1. **创建前预校验（`compare_create`）**：
   - 校验 `candidates.len()` 在 `2..=4` 之间，否则返回 `CONFLICT`（`对比至少需要 2 个候选方案，最多支持 4 个。`）。
   - 校验 `initial_prompt` 非空；若 `workspace_id` 为空则按既有逻辑解析/确保 `__scratch__` 工作区。
   - 若 `use_worktree == true`，校验工作区非 `__scratch__` 且 `workspace.is_git`（否则返回 `CONFLICT` 提示「非 Git 工作区不支持独立 worktree 隔离，请关闭 worktree 后发起纯文本对比。」）。
   - 逐项预校验每个候选的 `provider`：已注册、未停用，且与目标工作区的本地/SSH 主机归属一致（防止跑了一半才发现第 2 个 Provider 不可用）。
   - **公平基线锁定**：当 `use_worktree == true` 时，若 `base_branch` 已传则先校验引用有效；若未传则先读取仓库当前基线引用/分支（保持所有候选从同一基线启动，记录到 `Comparison.base_branch`）。
2. **批量建任务与中途回滚**：
   - 推导 `title`（优先使用 `input.title`，否则从首条文本提示词截断，与普通任务首轮标题一致）与 `prompt_preview`（截断至约 280 字符）。
   - 为每个候选生成清晰的任务标题（如 `{title} · {slot_label}`），复用 `SessionManager::create_task` 创建并启动对应真实 `Task`（自带 `use_worktree`、`base_branch`、`approval_policy`、`model`、`mode`、`effort`、`initial_prompt`）。
   - **原子兜底**：若第 `k` 个候选在创建时失败，立即对前 `k - 1` 个已创建的任务执行 `delete_task`（自动停止会话并回滚清理已创建的 worktree 与分支），返回明确错误，确保数据库与磁盘不留半成品对比或孤立 worktree。
   - 所有候选创建成功后写入 `comparisons` + `comparison_tasks`，返回完整 `Comparison`。
3. **安全采纳胜出方案（`compare_adopt`）**：
   - 校验对比存在且状态为 `Active`（已采纳或已丢弃时返回 `CONFLICT`）。
   - 校验 `winner_task_id` 属于该对比的 `entries`，并从 store 加载胜出任务。
   - 校验胜出任务处于非活跃状态（`Starting` / `Running` / `AwaitingApproval` 时返回 `CONFLICT`：「胜出候选仍在运行中，请先停止或等待本轮结束。」）。
   - **合并优先原则**：若胜出任务挂载了 `worktree`：
     - 先调用 `worktrees.merge(&winner_task_id, input.merge_strategy).await?`。
     - **一旦合并失败（如冲突或源工作区有冲突未提交改动），立即返回错误**，不清理任何其余候选、不归档、不修改对比状态，用户可安全排障或改选其他方案。
     - 合并成功后，若 `input.cleanup_winner_worktree == true`，尽力调用 `worktrees.discard(&winner_task_id, Some(true)).await`；若此清理步失败（例如 Windows 文件句柄短暂占用），将错误记入 `warnings` 而不推翻已成功的合并结果。
   - **清理落选候选**：遍历其余所有仍存在的候选任务：
     - 若需 `discard_losers` 且任务存在活跃会话（`Starting` / `Running` / `AwaitingApproval`），先取消并等待/强制停止其会话释放目录句柄（保证 Windows 上 `worktree_remove` 不报文件占用错误），随后调用 `worktrees.discard(&loser.id, Some(true)).await`（非 worktree 任务跳过）；清理失败记录到 `warnings`。
     - 若 `archive_losers == true` 且任务未归档，更新 `TaskPatch { archived: Some(true), .. }` 并广播 `TaskUpdated`。
   - 更新 `Comparison` 状态为 `Adopted`、`winner_task_id = Some(winner_task_id)`，返回 `AdoptComparisonResult { comparison, warnings }`。
4. **丢弃全部与删除（`compare_discard` / `compare_delete`）**：
   - `compare_discard`：对所有仍存在的候选任务尽力停止活跃会话、丢弃全部 worktree（删除分支）、按 `archive_tasks` 归档，并将对比状态更新为 `Discarded`，返回 `AdoptComparisonResult { comparison, warnings }`。
   - `compare_delete`：若 `delete_tasks == Some(true)`，逐个调用 `delete_task` 删除候选任务及其 worktree；最后删除 `comparisons` 记录（`comparison_tasks` 级联删除）。

### 4. 前端并排对比视图与交互体验

1. **导航与状态接入（`ui.ts`、`AppShell.tsx`、`NewTaskView.tsx`）**：
   - `View` 增加 `"compare"`，状态中记录 `selectedComparisonId: string | null` 与 `compareDraftPrefill: { workspaceId: string | null; prompt: string } | null`。
   - 左侧 48px 图标栏 `AppIconRail` 在「看板」与「定时任务」之间新增「对比」按钮（使用 `Columns2` 图标，17px）；若任意 `Active` 对比中存在运行中或待审批的候选任务，显示对应状态小圆点。
   - 当 `view === "compare"` 时，左侧栏切换为懒加载的 `CompareSidebar`，主工作区切换为懒加载的 `CompareView`（复用 `SchedulesView` 同款壳层布局，保持圆角内框与响应式抽屉一致）。
   - 命令面板注册 `compare.open`（打开多 Agent 对比）与 `compare.new`（新建多 Agent 对比）。
   - 在 `NewTaskView` 提供轻量的「多 Agent 对比」跳转按钮：点击后带着当前选中的工作区和已输入草稿跳转到对比视图并自动打开新建表单。
2. **对比侧栏（`CompareSidebar.tsx`）**：
   - 顶部提供「新建对比」主按钮。
   - 列表按更新时间倒序展示所有历史与当前对比：标题、所属项目名、状态标签（`进行中` / `待抉择` / `已采纳` / `已丢弃`）、候选 `ProviderDot` 组与删除按钮（删除弹窗支持勾选「同时删除关联的 N 个会话与 worktree」）。
3. **新建对比表单（`CompareLauncher.tsx`）**：
   - 选择工作区（本地项目 / SSH 项目 / 无项目纯文本对比）；Git 项目默认开启「各自独立 worktree 隔离」并可借助既有 `BranchPicker` 指定共同基线分支，非 Git / 无项目自动切换为纯文本对比并显示说明。
   - 候选列表（2–4 项，默认 2 项）：自动预选当前工作区下前 2 个就绪 Provider（若仅 1 个就绪则预填 2 槽供选择不同模型/思考档位）；每项支持独立选择 Provider、模型（尊重 `disabledModels` 过滤）、思考档位（复用 `alignEffortForModel`）及移除按钮；支持「+ 添加候选」至多 4 项。
   - 审批策略选择器（默认 `settings.defaultApprovalPolicy`）与提示词输入区（支持多行文本、粘贴图片与 `@` 文件引用，支持快捷键提交）；提交后创建对比、同步写入 `useTasksStore` 与 `useCompareStore`，立即进入并排对比视图。
4. **并排对比主视图（`CompareView.tsx` + `CompareColumn.tsx`）**：
   - **顶部摘要栏**：对比标题、项目与基线分支徽章、可展开的原始提示词摘要、全局视图切换（`全部看对话` / `全部看改动`）以及「丢弃全部」操作按钮（`Active` 状态可见）。
   - **多列网格**：按候选数自适应列宽（2 列平分，3–4 列保持最小可读宽度 `minmax(360px, 1fr)` 并允许横向平滑滚动，不挤压变形）。
   - **单列卡片（`CompareColumn.tsx`）**：
     - 头部：`ProviderDot` + 槽位名称 + 模型/档位标签 + 实时状态（运行动画/待审批/空闲/失败）+ 实时改动统计（`N 文件 +A -D`）+ 胜出徽章（`已采纳`）+ 快捷按钮（运行中可「停止」、随时可「单独打开」跳回完整主会话页、Git 任务可「全屏审阅」）。
     - 列内选项卡：`对话` | `改动 (N)`。
       - `对话` 复用 `<ConversationView taskId={task.id} compact />`：完整流式渲染 Markdown、折叠思考/工具步骤，并支持直接在列内处理审批卡片（`ApprovalCard`），无需跳离对比页。
       - `改动` 加载 `api.diffTask(task.id)` 展示改动文件列表，选中文件后复用 `DiffViewer` 展示 unified diff，便于直接横向对照不同 Agent 的代码实现。
     - 底部操作栏（对比处于 `Active` 状态时）：主按钮「采纳此方案」（若该候选正在运行/启动中/待审批则禁用并给出原因提示）；点击弹出 `AdoptWinnerDialog`。
   - **底部同步追问栏**（对比处于 `Active` 状态时）：输入一段追加指令并发送，通过 `Promise.allSettled` 并行调用 `api.taskPrompt` 向所有未归档候选同时发送追问，并汇总提示成功/失败情况。
5. **采纳确认弹窗（`AdoptWinnerDialog.tsx`）**：
   - 明确展示胜出方案（Provider / 模型 / 分支 / 改动统计）。
   - Worktree 对比时展示合并策略选择（`保留合并提交 no-ff` / `压缩合并 squash`，默认读取 `settings.defaultMergeStrategy`）、复选框「合并后清理胜出者 worktree」（默认勾选）、复选框「自动停止并丢弃其余 N 个候选的 worktree 与分支」（默认勾选）与复选框「归档其余 N 个候选会话」（默认勾选）。
   - 非 Worktree 对比时仅展示标记胜出与「归档其余 N 个候选会话」。
   - 提交期间置忙态防重入；若合并冲突则在弹窗/Toast 中完整展示冲突文件提示并保持对比为 `Active`；成功后刷新对比与任务列表并展示 toast（含任何非致命 `warnings`）。
6. **浏览器 Mock 模式支持（`lib/ipc/mock.ts` + `mock/seed.ts`）**：
   - 完整实现 6 个 `compare*` mock API（含模拟创建 2–4 个独立任务流式回复、模拟采纳合并并归档落选者、模拟丢弃与删除）。
   - 在 `seed.ts` 预置 1 条开箱可见的演示对比（如 `agy` vs `Codex` 对比 2 个已有或独立演示任务及不同改动统计），便于 `pnpm dev:web` 下直接打开「对比」页面进行视觉与交互验收。

## 验收标准

1. **契约与持久化**：
   - `docs/contracts/CHANGELOG.md` 追加 `v1.17` 兼容条目；`pnpm gen:types` 与 `export-types --check` 一致；
   - `braid-store` 新增测试覆盖：v7 → v8 迁移、外键完整性、`Comparisons` CRUD、删除单个候选任务时自动级联清理关联与 `winner_task_id` 置空。
2. **核心编排与 Git 安全（`crates/braid-core/tests/compare.rs`）**：
   - 使用 `MockProvider` + 真实临时 Git 仓库覆盖：
     1. 2 候选 worktree 对比创建：两个候选均成功创建独立 worktree 且从同一基线提交派生，均独立运行完成；
     2. 创建校验与回滚：候选数 `< 2` 或 `> 4` 拒绝；非 Git 目录开 worktree 拒绝；第 2 个候选创建失败时自动回滚第 1 个候选及其 worktree，无孤立残留；
     3. 胜出采纳成功：胜出分支改动真实合入主分支，胜出者与落选者 worktree 与分支均按选项清理干净，落选任务归档，对比状态变为 `Adopted`；
     4. 合并冲突安全：制造主分支同文件冲突后调用 `compare_adopt`，确认返回 `CONFLICT` 错误、落选者 worktree 与分支**完好无损**、对比状态仍为 `Active`；
     5. 丢弃全部与删除：`compare_discard` 停止并清理全部 worktree 标记 `Discarded`；`compare_delete(id, Some(true))` 彻底删除对比及关联任务。
3. **前端交互与单测（`apps/desktop/src/features/compare/compare.test.tsx`）**：
   - 覆盖：从侧栏/Launcher 创建 2–3 候选对比、并排展示多列实时对话与改动统计、列内切换「对话 / 改动」Diff 视图、底部「同步追问」并行向所有候选发送消息、打开 `AdoptWinnerDialog` 采纳胜出方案后展示「已采纳」徽章并归档落选者、冲突报错时不丢失状态、`NewTaskView` 快捷跳转到对比表单带入草稿。
4. **实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 4 张验收截图保存至 `docs/handoff/assets/wp75-*.png`：
     1. 对比视图并排对话态（2 列并排展示不同 Provider 输出、改动统计、底部同步追问栏与左侧对比侧栏，浅色或深色主题）；
     2. 列内切换到「改动 Diff」横向对比代码差异态；
     3. 点击「采纳此方案」后的 `AdoptWinnerDialog` 确认弹窗态（及采纳完成后展示「已采纳」胜出徽章态）；
     4. 新建多 Agent 对比表单页（`CompareLauncher`，展示工作区、Worktree 开关、2+ 候选 Provider/模型/档位选择器与提示词区）。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-75.md`。
