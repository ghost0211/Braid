# WP-120：Agent 使用质量统计与基于实绩的任务推荐

- **分支**：`wp/120-quality-telemetry`
- **工作区**：`/home/chentao/projects/Braid-wp120`
- **契约版本**：兼容追加 **`v1.43`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/telemetry.rs`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-117`、`WP-118`、`WP-119` 在业务源码文件 100% 零交集；仅在 `lib.rs`、`export-types.rs`、`core.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

Braid 的本地 SQLite 数据库已经长期积累了各 Agent 的任务记录、轮次耗时、错误事件、多 Agent 对比胜负与工具执行历史。与其凭感觉选模型，不如基于真实本地历史建立客观、克制、诚实标注样本量的质量统计，并在新建任务时给出温和的参考提示：

1. **独立协议模块（`crates/braid-protocol/src/telemetry.rs`，契约 `v1.43`）**：
   - 定义任务类型标签 `TaskCategoryTag`（`"all" | "rust" | "frontend" | "backend" | "docs" | "general"`）；
   - 定义查询入参 `AgentQualityQuery { workspaceId?: WorkspaceId | null, days?: u32 | null, category?: TaskCategoryTag | null }`（`days` 缺省 30，支持 7/30/90/全部 `0`）；
   - 定义单 Provider 质量统计 `AgentQualityMetric`：
     - `provider: String`、`sampleTasks: u32`、`sampleTurns: u32`、`lowConfidence: bool`（**样本量 `< 3` 时强制为 `true`**）
     - `medianFirstResponseMs?: u64 | null`（首响时间中位数：`TurnStarted` 到同轮首个 `ReasoningDelta`/`MessageDelta`/`ToolCallStarted`）
     - `medianTurnDurationMs?: u64 | null`（平均/中位轮次完成耗时）
     - `taskFailureRate: f64`（`failed` 任务或含 `Error` 事件任务占比 `0.0..=1.0`）
     - `avgCorrectionTurns: f64`（除首轮外追加用户纠偏轮次与 `TurnSteered` 平均次数）
     - `compareAdoptionRate?: f64 | null` & `compareSampleCount: u32`（多 Agent 对比采纳率与参评次数）
     - `firstPassCheckRate?: f64 | null` & `checkSampleCount: u32`（测试/检查类工具首次通过率与样本量）
     - `compactionRate: f64`（上下文压缩事件/提示出现频率）
   - 定义推荐结论 `AgentRecommendation { provider, category, workspaceScoped, sampleTasks, lowConfidence, headlineMetric, headlineValue, reason, quotaHealthy?: bool | null }` 与汇总报告 `AgentQualityReport { generatedAt, windowDays, workspaceId?, category, totalTasks, metrics, categoryBreakdown, recommendation? }`；
   - 新增 1 个只读 IPC 命令：`agent_quality_report(query: AgentQualityQuery) -> AgentQualityReport`（TS：`agentQualityReport`）。
2. **零迁移 SQLite 只读采集与本地统计（`crates/braid-store/src/analytics.rs` + `crates/braid-core/src/telemetry.rs`）**：
   - 在 `crates/braid-store/src/analytics.rs` 新增只读查询 `collect_quality_telemetry()`，一次性扫描既有 `tasks`、`turns`、`events`、`comparisons`、`comparison_tasks` 表（零表结构变更、零扫描凭据文件、零外发数据）；
   - 在 `crates/braid-core/src/telemetry.rs` 实现：
     - 按规范 Provider（统一聚合或合理规范 `ssh:<host>:<kind>`）计算全部 7 项指标与中位数；
     - 基于任务标题、涉及工具路径扩展名（如 `.rs`/`Cargo.toml` → `rust`，`.tsx`/`.css` → `frontend`，`.py`/`.go`/`.sql` → `backend`，`.md` → `docs`）做纯本地确定性分类；
     - 推荐打分仅在存在 `sampleTasks >= 3` 且已启用的 Provider 中产生高置信度推荐；若全部 Provider 样本均 `< 3`，返回 `recommendation = None` 或标记 `lowConfidence = true` 并在 UI 明确说明样本不足，绝不误导用户；
     - `quotaHealthy` **仅读取本地已缓存的周期/额度记录**（如 `usage_cycle_records` 中当前周期 `used_percent`），**严禁触发任何后台静默 CLI/网络轮询**！
3. **前端可视化与新建任务克制提示**：
   - **用量统计页质量面板（`apps/desktop/src/features/usage/QualityTelemetrySection.tsx` + `quality-telemetry.css`）**：
     - 挂载于 `UsageDashboardView.tsx` 底部独立区块（不改动既有 Token 图表与额度周期逻辑）；
     - 支持按时间窗（7天 / 30天 / 90天 / 全部）与任务类型（全部 / Rust / 前端 / 后端 / 文档 / 通用）筛选；
     - 表格清晰展示 7 项指标及**样本量列**（低样本量 `< 3` 显示「样本较少」中性徽标），并在顶部展示基于当前筛选的推荐摘要卡。
   - **新建任务页温和推荐条（`apps/desktop/src/features/composer/AgentRecommendationBanner.tsx` + `NewTaskView.tsx`）**：
     - 当用户在 `NewTaskView` 选中项目且后端返回该项目的**高置信度**推荐（`sampleTasks >= 3 && !lowConfidence`）且推荐 Provider 在当前环境可用时，展示一行紧凑克制的提示条（如「该项目最近 12 次 Rust 任务中，Codex 首次测试通过率 92%」+ 一键「选用」按钮与可关闭 `×`）；
     - 样本不足、无推荐、或当前已选中该 Provider 时保持克制或静默不打扰，严禁影响既有 `composer.test.tsx`。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{telemetry.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（末尾追加 `v1.43`）
- **Rust 后端**：
  - `crates/braid-store/src/analytics.rs`（仅追加只读质量聚合查询方法与结构体，零 SQLite 迁移）
  - `crates/braid-core/src/{telemetry.rs, lib.rs, core.rs}`（仅在 `core.rs` 新增 1 个薄代理方法）
  - `apps/desktop/src-tauri/src/commands/{telemetry.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/usage/{QualityTelemetrySection.tsx, quality-telemetry.css, quality-telemetry.test.tsx, UsageDashboardView.tsx}`（`UsageDashboardView.tsx` 仅挂载 `<QualityTelemetrySection />`，不改动既有图表/周期台账）
  - `apps/desktop/src/features/composer/{AgentRecommendationBanner.tsx, NewTaskView.tsx}`（`NewTaskView.tsx` 仅引入并渲染 `<AgentRecommendationBanner />`，不改动草稿/语音/模型选择逻辑）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `telemetry.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-120-quality-telemetry.md`、`docs/handoff/WP-120.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs, cli_resume.rs, capabilities.rs}`、`crates/braid-store/src/db.rs`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/ui.ts`、`apps/desktop/src/features/{compare,preview,workflows,changes,handoff,conversation,approvals,terminal,settings}/**`、`apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, ModelEffortPicker.tsx}`

---

## 3. 验收标准

1. **Rust 采集与统计单测（`crates/braid-store/src/analytics.rs` & `crates/braid-core/src/telemetry.rs`）**：
   - 覆盖首响时间中位数、轮次耗时、失败率、人工纠偏次数（含 `TurnSteered`）、对比采纳率、首次测试通过率与压缩频率精确计算；
   - 覆盖任务类型启发式分类、样本量 `< 3` 强制 `lowConfidence = true` 不误导推荐、以及零后台轮询（仅读缓存周期额度）；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端统计面板与推荐条测试（`quality-telemetry.test.tsx` + 既有 `UsageDashboardView.test.tsx` / `composer.test.tsx`）**：
   - 覆盖筛选切换、样本量与低样本标识展示、新建任务页高置信度推荐条展示/一键选用/关闭以及低样本静默隐藏；
   - `quality-telemetry.css` 严守 `tokens.css` 变量，`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-120.md`，在本分支提交，不推送、不合并 `main`。
