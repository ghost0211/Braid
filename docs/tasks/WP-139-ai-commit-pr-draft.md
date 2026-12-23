# WP-139：AI Commit / PR 文案起草增强

- **分支**：`wp/139-ai-commit-pr-draft`
- **工作区**：`/home/chentao/projects/Braid-wp139`
- **契约版本**：兼容追加 **`v1.53`**（新增独立协议模块 `crates/braid-protocol/src/git_draft.rs` + 在 `crates/braid-protocol/src/{lib.rs, bin/export-types.rs}` 导出，**绝不触碰 `ipc.rs`、`events.rs`、`skins.rs`、`workflow.rs`、`side_question.rs`**；零 SQLite 迁移、零新增依赖）
- **并行隔离**：与 `WP-136`、`WP-137`、`WP-141` 全部业务文件零冲突（不触碰 `.github/**`、`marketplace/**`、`crates/braid-provider-*/**`、`crates/braid-core/src/{skins.rs, skin_store.rs, ssh.rs, session.rs, handoff.rs}`、`apps/desktop/src/features/{skins,conversation,composer,handoff}/**`）。

---

## 1. 背景与目标

Braid 已在 `ChangesPanel` 中支持人工确认的 Commit / Push / Create PR 闭环（WP-102），但目前 Commit Message 与 PR 标题/正文仍需用户手动填写。本工作包增加 **AI Commit / PR 文案起草助手**，在严格坚守「**只起草、绝不自动提交/推送/建 PR**」安全底线的前提下，一键基于当前工作区真实 Diff 与任务上下文生成高质量文案：

### 目标 1：独立协议 DTO 与命令（契约 `v1.53`）
- 新增 `crates/braid-protocol/src/git_draft.rs`：
  - `GitDraftKind`（`"commit" | "pr"`）
  - `GitDraftMode`（`"ai" | "heuristic"`，诚实告知前端本次草稿由 AI 生成还是本地规则回退生成）
  - `GitDraftInput { taskId: TaskId, kind: GitDraftKind, provider?: string | null, model?: string | null, baseBranch?: string | null, language?: string | null }`
  - `GitDraftResult { kind: GitDraftKind, title: string, body: string, mode: GitDraftMode, provider?: string | null, model?: string | null, fileCount: number, truncatedDiff: boolean }`
- 新增桌面 IPC 命令 `git_draft_generate(input: GitDraftInput) -> GitDraftResult`（TS：`gitDraftGenerate`）。

### 目标 2：Rust 后端双轨安全起草引擎（`crates/braid-core/src/git_draft.rs`）
1. **上下文采集（有界、脱敏、只读）**：
   - 验证 `task_id` 存在且所在工作区（或独立 Worktree）是 Git 仓库（支持本地 Git 工作区；SSH 远程工作区若可复用 `WorkspaceBackend` 获取变更列表与 Diff 同样支持，否则清晰降级）；
   - 采集：
     - 当前任务标题与最近用户需求摘要（截断 `<= 1,500` 字符）；
     - 变更文件清单 + 增删统计 + 有界 Diff 节选（上限 `16 KiB`，严格过滤/跳过疑似敏感凭据文件如 `.env*` / `*.pem` / `*secret*` / `id_rsa*` 的 Diff 内容）；
     - 最近 5 条 `git log -n 5 --pretty=%s` 提交主题，用于对齐当前仓库的提交风格（如 Conventional Commits、中/英文习惯）；
     - `kind == Pr` 时额外附带当前分支名与目标基线分支间的 commit 主题列表。
   - 若工作区无任何变更且无待发提交，返回清晰可读的 `CONFLICT` 提示。
2. **双轨生成（AI 优先 + 确定性规则兜底）**：
   - **AI 轨道**：优先使用用户指定或当前任务的已就绪 Provider，通过**隔离只读单轮临时会话**（强制 `ApprovalPolicy::Ask` 自动拒签一切工具审批、不写 SQLite 主会话历史、`45s` 超时且退出必 `shutdown()`）要求输出严格 JSON（`{ "title": "...", "body": "..." }`），解析并清洗 markdown 代码围栏。
   - **本地确定性规则兜底（`mode: "heuristic"`）**：当无可用 Provider、用户处于 Mock/离线环境或 AI 单轮超时/返回非法格式时，自动回退到本地确定性生成器：按目录与改动类型推断 Conventional Commits 前缀（`feat` / `fix` / `docs` / `test` / `chore` / `style`）与结构化 PR 摘要（变更要点、改动文件清单、验证检查项），绝不让按钮报白屏错误！
3. **绝对安全底线**：
   - `git_draft_generate` **绝不**执行 `git add`、`git commit`、`git push` 或 `gh pr create`，仅返回只读草稿文本。

### 目标 3：前端 `ChangesPanel` 集成（`AiGitDraftDialog.tsx` & `ChangesPanel.tsx`）
- 在 `ChangesPanel` 的 Commit / GitHub PR 区域新增「AI 起草 Commit」与「AI 起草 PR」入口按钮：
  - 可在现有提交/建 PR 弹窗中直接点击「AI 起草」回填输入框，或在独立轻量起草弹窗 `AiGitDraftDialog.tsx` 中预览、自由编辑标题与正文、选择起草语言（随当前界面语言默认中文/英文）或重新生成；
  - 清晰标注来源徽章（如 `AI 起草 · Codex` 或 `本地规则起草`）及「Diff 已截断至 16 KiB」提示；
  - 提供「复制文案」「填入提交框 / 填入 PR 草稿」按钮，最终 Commit / Push / Create PR 仍完全走既有显式人工确认流程。
  - CSS 100% 仅用 `styles/tokens.css` 变量，兼容深浅双主题与皮肤毛玻璃。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{git_draft.rs, lib.rs, bin/export-types.rs}`
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.53`）
- **Rust 后端**：
  - `crates/braid-core/src/{git_draft.rs, lib.rs, core.rs}`（`core.rs` 仅加薄代理方法）
  - `apps/desktop/src-tauri/src/commands/{git_draft.rs, mod.rs}`
- **前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/changes/{AiGitDraftDialog.tsx, ChangesPanel.tsx, changes.css, ai-git-draft.test.tsx}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `changes.aiDraft.*` 词条）
- **交接**：`docs/handoff/WP-139.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, skins.rs, workflow.rs, side_question.rs}`
- `crates/braid-store/**`、`crates/braid-provider-*/**`、`.github/**`、`marketplace/**`
- `apps/desktop/src/features/{skins,conversation,composer,handoff}/**`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core/src/git_draft.rs`）**：
   - 使用临时 Git 仓库 + Mock Provider 覆盖：AI 轨道成功解析 JSON（含带 ```` ```json ```` 围栏输出）、AI 超时/拒签工具审批后自动回退 `mode: "heuristic"` 且进程必清理、敏感文件名（`.env` / `id_rsa`）Diff 内容不进入提示词、无改动仓库返回可读错误、`pr` 与 `commit` 两种模式均生成合法标题与正文；
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`ai-git-draft.test.tsx`）**：
   - 覆盖点击「AI 起草 Commit」与「AI 起草 PR」、来源徽章展示、编辑与回填提交/PR 表单、截断提示、以及确认不会静默触发 commit/push/createPr；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-139.md`，在本分支提交，不推送、不合并 `main`。
