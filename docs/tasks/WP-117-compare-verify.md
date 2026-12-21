# WP-117：多 Agent 对比自动验收、盲评与失败返工

- **分支**：`wp/117-compare-verify`
- **工作区**：`/home/chentao/projects/Braid-wp117`
- **契约版本**：兼容追加 **`v1.41`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/compare_verify.rs`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-118`、`WP-119`、`WP-120` 在业务源码文件 100% 零交集；仅在 `lib.rs`、`export-types.rs`、`core.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

Braid 已具备多 Agent 同题独立 worktree 并行对比（WP-75）与 `braid.json` 项目脚本执行（WP-102），但目前用户仍需逐列人工切换判断哪个候选方案编译通过、单测全绿、改动更收敛。

本工作包将「多 Agent 对比」升级为可量化验收、可盲评、可一键返工的工程决策台：

1. **独立协议模块（`crates/braid-protocol/src/compare_verify.rs`，契约 `v1.41`）**：
   - 定义 `CompareCandidateCheckStatus`（`"notRun" | "running" | "passed" | "failed" | "skipped" | "unsupported"`）、`CompareCandidateMetrics`（含 `taskId`、`provider`、`model?`、`label`、`position`、`taskStatus`、`durationMs?`、`filesChanged`、`additions`、`deletions`、`totalTokens`、`checkStatus`、`checkExitCode?`、`checkDurationMs?`、`checkCommand?`、`checkSummary?`、`checkLogTail?`、`testsPassed?`、`testsTotal?`、`lintWarnings?`、`skipReason?`）与 `CompareVerificationReport { comparisonId, workspaceId, checkCommand?, generatedAt, candidates }`；
   - 新增 2 个桌面 IPC 命令：
     - `compare_verification_summary(comparisonId: ComparisonId) -> CompareVerificationReport`（纯只读汇总：计算各候选耗时、改动文件/增删行、总 Token 与最近一次缓存的验收结果，不执行任何外部脚本）；
     - `compare_run_verification(comparisonId: ComparisonId, candidateTaskIds?: Vec<TaskId> | null) -> CompareVerificationReport`（仅在用户显式点击触发后执行：复用 `project_config` 解析并校验 `braid.json` 的 `scripts.check`，依次或受限并发对选定/全部未归档且非运行中候选在其各自 `task.cwd` 下运行同一套 `check` 脚本，解析常见测试/Lint 输出摘要如 Cargo/Vitest/Jest/Pytest/Biome，采集 `exitCode`、`durationMs`、`logTail`，并持久化最新验收结果至既有 SQLite `settings` 表独立 key `"compare_verifications"` 以便切回不丢）。
   - 安全边界：严格复用 `project_config` 对 `braid.json` 的 symlink/大小/单命令文法校验，绝不执行任意用户拼装 shell 字符串；对无项目（scratch）、SSH 远端、未配置 `scripts.check` 或仍在运行中的候选诚实标记 `unsupported` / `skipped` 与清晰 `skipReason`。
2. **对比验收矩阵、盲评模式、失败返工与独立审阅（`apps/desktop/src/features/compare/**`）**：
   - 新增 `CompareVerifyMatrix.tsx`（可折叠/展开挂载在 `CompareView.tsx` 顶部或内容区上方）：
     - 以紧凑横向对比表呈现每个候选的：执行耗时、修改文件、增删行、Check 编译/单测通过态（点击可展开失败日志尾）、Lint 告警数、Token 消耗；
     - 支持按「验收优先（通过优先）」「改动最少」「耗时最短」「Token 最省」排序；
     - 提供「统一运行验收」与「仅重测失败项」按钮（未配置 `braid.json` `scripts.check` 时给出清晰配置提示，仍完整展示耗时/改动/Token 指标）。
   - **盲评模式（Blind Review）**：
     - 在 `CompareView` 工具栏新增「盲评模式」开关；开启后在对比列标题（`CompareColumn`）与验收矩阵（`CompareVerifyMatrix`）中将各候选的 Provider/Model 身份隐藏为「方案 A / 方案 B / 方案 C / 方案 D」（连同 Provider 色点统一中性化），直到用户主动关闭盲评或点击「采纳」打开 `AdoptWinnerDialog` 确认前不泄露来源，始终保留人工最终采纳权。
   - **失败候选一键要求修复**：
     - 提供「要求失败候选修复」按钮（及单列失败按钮）：仅向 `checkStatus === "failed"` 且非归档的候选通过 `api.taskPrompt` 发送包含该候选自身 `checkCommand`、`exitCode` 与 `checkLogTail` 的结构化修复要求，绝不打扰已通过候选。
   - **第 4 个 Agent 独立审阅**：
     - 在每个候选操作列提供「独立审阅」入口：直接调用已落地的 `api.taskStartIndependentReview({ sourceTaskId, scope: "uncommitted" })`（允许在轻量弹窗中选定审阅 Agent），审阅任务创建后提示或一键跳转查看。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{compare_verify.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（末尾追加 `v1.41`）
- **Rust 后端**：
  - `crates/braid-core/src/{compare_verify.rs, lib.rs, core.rs}`（仅在 `core.rs` 新增 2 个薄代理方法；如需复用 `project_config.rs` 内部辅助函数，仅做最小 `pub(crate)` 可见性放开，绝不改变 `project_config` 既有校验与执行语义）
  - `apps/desktop/src-tauri/src/commands/{compare_verify.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/compare/**`（新增 `CompareVerifyMatrix.tsx`、`compare-verify-utils.ts`，升级 `CompareView.tsx`、`CompareColumn.tsx`、`compare.css`、`compare.test.tsx`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `compare.verify.*` 与 `compare.blind.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-117-compare-verify.md`、`docs/handoff/WP-117.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs, cli_resume.rs, capabilities.rs}`、`crates/braid-store/**`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/ui.ts`、`apps/desktop/src/features/{composer,preview,usage,workflows,handoff,changes,conversation}/**`

---

## 3. 验收标准

1. **后端验收聚合与受控执行测试（`crates/braid-core/src/compare_verify.rs`）**：
   - 覆盖真实临时目录 `braid.json` `scripts.check` 通过与失败双分支、输出解析（测试通过数/总数与 Lint 数提取）、日志尾截断上限、持久化读写与刷新保留；
   - 覆盖无 `braid.json` / 运行中候选 / SSH 远端 / scratch 对比的诚实降级（`unsupported` / `skipped`），绝不报错崩溃或执行越权命令；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端验收矩阵、盲评与返工测试（`apps/desktop/src/features/compare/compare.test.tsx`）**：
   - 覆盖运行统一验收并展示指标矩阵、按 4 种维度排序、开启盲评隐藏全部候选 Provider/Model（关闭/采纳时恢复）、仅对失败候选追加修复提示（跳过已通过候选）、以及触发独立审阅调用 `taskStartIndependentReview`；
   - `compare.css` 严守 `tokens.css` 变量，`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-117.md`，在本分支提交，不推送、不合并 `main`。
