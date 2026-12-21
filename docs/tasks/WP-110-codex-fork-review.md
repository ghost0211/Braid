# WP-110：Codex 原生 `thread/fork` 分叉与跨 Agent 独立代码审阅工作流

- **分支**：`wp/110-codex-fork-review`
- **工作区**：`/home/chentao/projects/Braid-wp110`
- **契约版本**：兼容追加 **`v1.37`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/review.rs`，不触碰 `ipc.rs` 与 `events.rs`，避免与 `WP-109` 产生契约文件冲突）
- **并行隔离**：与 `WP-109`、`WP-111`、`WP-112` 在业务源码文件 100% 零交集；仅在 `export-types.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

Codex 通过 `codex app-server` 提供了两项非常有价值的原生工程能力：`thread/fork`（原生线程分叉）与 `review/start`（专项代码审阅）。目前 Braid 的 `braid-provider-codex` 尚未覆写 `Provider::fork_session`（分叉只能走摘要重建降级），也缺少「用 Codex 独立审阅任意其他 Agent（如 Claude Code / agy）刚写完的改动，再把选中的审阅意见一键回传给原任务修复」的闭环体验。

本工作包交付两项核心能力：

1. **Codex 原生 `thread/fork` 分叉（零破坏兼容）**：
   - 在 `crates/braid-provider-codex/src/{types.rs, pool.rs, lib.rs}` 实现 `thread/fork` JSON-RPC 2.0 请求（传递 `threadId` 与工作目录上下文，解析返回的新 `thread.id`），并覆写 `Provider::fork_session`；
   - 当旧版 `codex` CLI 不支持 `thread/fork`（返回 `-32601` 或方法不可用错误）时，优雅降级返回 `Ok(None)`，自动沿用 `braid-core` 既有的上下文摘要分叉逻辑，绝不导致分叉失败；
   - 在 `fake_codex` 与 `pool_and_protocol.rs` 补充原生分叉成功与旧版降级离线测试。
2. **跨 Agent 独立代码审阅工作流（Detached Independent Review，契约 `v1.37`）**：
   - **独立协议模块（`crates/braid-protocol/src/review.rs`）**：定义 `IndependentReviewScope`（`uncommitted` | `baseBranch`）、`StartIndependentReviewInput { source_task_id, reviewer_provider?, model?, effort?, scope, base_branch?, focus_note? }`，导出至 `@braid/protocol-ts`；新增桌面 IPC 命令 `task_start_independent_review(input) -> Task`（TS：`taskStartIndependentReview`）。
   - **后端编排（`crates/braid-core/src/review.rs` + `core.rs` + `commands/review.rs`）**：
     - 允许从任意**非归档、非 scratch、且存在改动或 Git 仓库的源任务**（无论源任务用的是 Claude Code、agy、Pi 还是 Codex）发起独立审阅；
     - 自动校验审阅 Provider 与源任务位于同一主机（本地或同 SSH 主机）、已启用且就绪（默认优先 `codex` 或对应 `ssh:<host>:codex`，也允许用户选择其他可用审阅 Provider）；
     - 复用源任务的 `cwd` 与 `worktree`（只读审阅，不新建额外 worktree、不中断源任务上下文），建立清晰谱系 `parent: Some(TaskParent { task_id: source_task_id, kind: TaskParentKind::Handoff, turn_id })`，标题带清晰标识（如 `审阅 · <源任务标题>`）；
     - 若审阅者为 Codex 且无自定义范围冲突，可优先触发结构化 `/review` 审阅提示或原生 `review/start`（含改动文件清单、分支对比上下文与用户填写的重点关注说明），要求输出结构化分条审阅意见（严重级别 + 文件/行号 + 问题描述 + 修复建议）。
   - **前端发起与「一键回传原任务修复」闭环（`features/changes/`）**：
     - 在 `ChangesPanel.tsx` 的操作区新增紧凑的「独立审阅」入口按钮（非 scratch 且存在可用审阅 Agent 时可用），点击打开 `IndependentReviewDialog.tsx`：可选择审阅 Agent（默认优先同主机 Codex）、模型、思考档位、审阅范围（当前未提交改动 / 对比基线分支）与可选重点关注说明，提交后创建并跳转至独立审阅会话；
     - 新增 `ReviewFeedbackBar.tsx`（在独立审阅会话的 `ChangesPanel` 顶部或审阅结果区展示）：检测到当前任务是从源任务发起的审阅任务且已有最新助手回复时，支持一键**「查看源任务」**，以及**勾选/编辑审阅要点 → 「发送给源任务修复」**（把整理好的审阅意见发送或写入源任务并跳转回源任务，原任务空闲时可直接派发修复，运行中则提示或填入源任务草稿，严禁硬打断运行中的源任务！）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{review.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.37`）
- **Rust 后端**：
  - `crates/braid-provider-codex/**`
  - `crates/braid-core/src/{review.rs, lib.rs, core.rs}`（仅在 `core.rs` 增加薄代理方法，不修改 `session.rs` 核心主链路）
  - `apps/desktop/src-tauri/src/commands/{review.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/changes/{ChangesPanel.tsx, IndependentReviewDialog.tsx, ReviewFeedbackBar.tsx, independent-review.css, independent-review.test.tsx}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `changes.independentReview.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-110-codex-fork-review.md`、`docs/handoff/WP-110.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs}`、`crates/braid-store/**`、`crates/braid-acp/**`
- `crates/braid-provider-{agy,claude,opencode,pi}/**`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/features/changes/InfoPanel.tsx`、`apps/desktop/src/features/{artifacts,composer,settings,import-sessions,conversation}/**`

---

## 3. 验收标准

1. **Codex 原生 `thread/fork` 离线测试**：
   - `braid-provider-codex` 测试覆盖 `thread/fork` 成功返回新 `threadId` 并在新线程继续对话，以及旧版 CLI 返回 `-32601` 时平滑降级返回 `Ok(None)`。
2. **独立审阅后端编排测试**：
   - `braid-core` 离线测试覆盖：从源任务发起独立审阅（拒绝 scratch/跨主机/未启用 Provider）、创建带谱系的独立审阅任务且复用工作目录、不修改源任务历史事件。
3. **前端闭环与门禁测试**：
   - `independent-review.test.tsx` 覆盖：在 `ChangesPanel` 打开独立审阅弹窗、选择审阅 Agent 与范围并创建独立审阅任务；在审阅任务中勾选/编辑审阅要点一键回传源任务（源任务空闲派发、源任务运行中安全落入草稿不强打断）；
   - `independent-review.css` 仅使用 `tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
4. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-110.md`，在本分支提交，不推送、不合并 `main`。
