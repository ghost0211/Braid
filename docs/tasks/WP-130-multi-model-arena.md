# WP-130：多模型对比分屏竞技场升级（2–8 候选、同 Agent 批量模型对比、弹性网格与报告导出）

- **分支**：`wp/130-multi-model-arena`
- **工作区**：`/home/chentao/projects/Braid-wp130`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（复用既有 `Comparison` / `CreateComparisonInput` / `CompareVerificationReport` 契约，将候选上限从 4 放宽至 8，分屏布局/评测评分/备注为前端按对比 ID 隔离持久化）
- **并行隔离**：与 `WP-129`、`WP-131`、`WP-132` 全部业务源码 100% 零交集。

---

## 1. 背景与目标

用户使用多窗分屏最核心的诉求是**把同一个真实任务同时交给多个模型并行执行并直观横评能力**（不仅限于 2 个会话或 4 个候选——例如同时测同一个 Provider 下的 4–6 个模型，或跨 Antigravity / Codex / Claude / OpenCode / Pi 混合 5–8 个模型）。

当前对比竞技场（Compare Arena）上限锁死在 4 个候选，且列数较多时只能等宽硬挤，缺乏网格/聚焦展开/隐藏对比/同 Agent 批量选模型与报告导出能力。本工作包将其全面升级为不限双列的多模型评测分屏工作台：

1. **后端放宽候选上限至 2–8（`crates/braid-core/src/compare.rs` + `mock.ts`）**：
   - 将 `MAX_CANDIDATES` 从 `4` 提升为 `8`（`MIN_CANDIDATES = 2` 保持不变），错误提示同步更新；
   - 确保 5–8 个候选同基线独立 Worktree 并发启动、失败原子回滚、同步追问、自动验收与胜出采纳/落选清理链路完整稳定（覆盖 Rust 单元测试）。
2. **同 Agent 批量多模型快选（`CompareLauncher.tsx`）**：
   - 候选卡片支持增加至最多 8 个（并显示当前候选计数 `n / 8`）；
   - 新增「同 Agent 批量选模型」快捷弹窗/操作：选定任一已就绪 Provider（如 `agy`、`OpenCode`、`Pi`、`Codex` 或 SSH 远端 Agent）后，可一次性勾选多个模型（带搜索过滤）一键追加为多个对比候选，自动以模型名标注清晰标签，省去手工逐条重复添加。
3. **弹性多窗分屏布局与聚焦交互（`CompareView.tsx` + `CompareColumn.tsx` + `compare.css`）**：
   - **布局模式切换器**（按对比记忆偏好）：
     - `并排滚动`（可选每屏可见 `2 列 / 3 列 / 4 列`，超出时流畅横向滚动并提供左右快速翻列按钮）；
     - `多行网格`（`2×2` / `3×2` 网格排布，适合大屏一眼纵览 4–6 个模型实时流式输出）；
   - **单列聚焦放大（Focus / Maximize）**：每列标题栏新增「展开聚焦」图标按钮，点击后该候选列铺满对比主区便于精读长回复或大段 Diff，按 `Esc` 或再次点击即刻退回分屏；
   - **列筛选与固定（Pin / Hide）**：在顶部候选芯片栏可一键临时隐藏明显跑偏的候选列（仅隐藏视图不删除任务，随时一键恢复），或将基准候选固定置左贴身对照；
   - **同步滚动开关**：可选开启「同步滚动」，滚动任一候选对话区时按滚动比例联动其他可见列，便于逐段对比结构化回复。
4. **候选评分、评测备注与 Markdown 评测报告导出**：
   - 新增 `apps/desktop/src/features/compare/compare-notes.ts`（按 `comparisonId` + `taskId` 持久化至 `localStorage`，带损坏兜底与删除对比同步清理）：
     - 每列支持轻量 `1–5 星` 快速评分与一句话评测备注（兼容盲评模式，揭晓后自动关联真实 Agent/模型名）；
   - 新增 `apps/desktop/src/features/compare/compare-export.ts`：
     - 顶部工具栏新增「导出评测报告」按钮（一键复制 Markdown 或触发浏览器/桌面保存），输出包含对比标题、提示词、项目/基线分支、汇总对比表（Agent/模型/档位、耗时、Token、改动文件行数、WP-117 自动验收结果、星级评分与备注）以及各候选最终回复摘录的干净 Markdown 报告。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust**：
  - `crates/braid-core/src/compare.rs`（仅放宽 `MAX_CANDIDATES = 8` 及配套单测）
- **Mock**：
  - `apps/desktop/src/lib/ipc/mock.ts`（仅放宽 `compareCreate` 候选上限至 8，绝不改动其他方法）
- **前端**：
  - `apps/desktop/src/features/compare/**`（`CompareLauncher.tsx`、`CompareView.tsx`、`CompareColumn.tsx`、`CompareVerifyBar.tsx`、`compare.css`、`compare-notes.ts`、`compare-export.ts`、`compare.test.tsx`、`index.ts` 等）
  - `apps/desktop/src/stores/compare.ts`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加/更新 `compare.*` 分区词条）
- **交接**：`docs/handoff/WP-130.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-store/**`
- `crates/braid-core/src/{session.rs, skins.rs, workflow.rs, core.rs}`
- `apps/desktop/src/features/{skins,workflows,conversation,composer,sidebar}/**`、`apps/desktop/src/app/AppShell.tsx`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core/src/compare.rs`）**：
   - 覆盖 6 候选并发创建成功、超过 8 候选拒绝、少于 2 候选拒绝以及中途某候选失败时的全量回滚。
2. **前端单测（`apps/desktop/src/features/compare/compare.test.tsx`）**：
   - 覆盖「同 Agent 批量选模型」一键生成 5+ 候选并发起对比；
   - 覆盖布局切换（并排 2/3/4 列 vs 多行网格）、单列聚焦放大与 `Esc` 退出、隐藏/恢复候选列、固定基准列置左、同步滚动开关；
   - 覆盖星级评分/备注持久化（兼容盲评模式）与 Markdown 评测报告导出内容准确性；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿（CSS 100% 仅用 `styles/tokens.css` 变量，零硬编码色值，兼容皮肤毛玻璃）。
3. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿，编写 `docs/handoff/WP-130.md`，在本分支提交，不推送、不合并 `main`。
