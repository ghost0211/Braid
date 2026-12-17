# WP-102：Worktree 自动钩子、`braid.json` 项目脚本与 GitHub CI/PR 一键回喂

- **分支**：`wp/102-worktree-hooks-and-github-ci`
- **工作区**：`d:\proj\Braid-wp102`
- **契约版本**：兼容追加契约 `v1.30`（新增独立协议模块 `crates/braid-protocol/src/project_hooks.rs`，零 SQLite 迁移、零新增外部依赖）
- **并行隔离**：与 `WP-103`（`braid-core/src/voice.rs`、`braid-store/src/voice.rs`、`commands/voice.rs`、`features/composer/**`、`GeneralSection`/`VoiceSettingsSection`）和 `WP-104`（`crates/braid-acp/**`、`src-tauri/src/state.rs`、`styles/{tokens,ui}.css`、`ProvidersSection`/`CustomAcpSection`、`TaskRow`）在全部业务源码文件 100% 零交集；仅在协议/命令/IPC/i18n 公共注册点做末尾追加。

---

## 1. 背景与目标

围绕高频工程开发闭环，补齐项目级自动化配置与 GitHub PR/CI 协作回路，避免开发者反复手动拷贝 `.env`、切终端跑检查或手动复制 GitHub Actions 报错日志：

1. **`braid.json` 项目配置与安全解析**：
   - 在项目根目录支持可选配置文件 `braid.json`（只读解析，兼容缺失或空字段，格式错误返回明确中文/英文提示而非崩溃），核心 schema：
     ```json
     {
       "worktree": {
         "copyFiles": [".env", ".env.local"]
       },
       "scripts": {
         "setup": "pnpm install --frozen-lockfile",
         "dev": { "command": "pnpm dev", "previewUrl": "http://localhost:5173" },
         "check": "pnpm check"
       }
     }
     ```
   - `scripts.dev` 同时兼容简写字符串（`"pnpm dev"`）与对象形式（`{ "command": "...", "previewUrl": "http://localhost:5173" }`）。
2. **Worktree 创建自动拷贝与受控 `setup` 钩子**：
   - 在 `WorktreeService::prepare_for_task` 创建本地独立 worktree 时，自动读取源仓库根 `braid.json` 的 `worktree.copyFiles`，严格校验相对路径（禁止绝对路径、禁止 `..`、禁止 `.git/**`、禁止符号链接逃逸、单文件大小上限 10 MiB），将存在的文件安全复制到新 worktree，不存在的文件静默跳过并记录；随后向任务发出清晰 `Notice` 摘要（已拷贝文件数与跳过项）。
   - **严防供应链静默 RCE**：新建 worktree 时**绝不**未经确认静默执行 `scripts.setup`！改为返回 `setupCommand` 与当前 `braid.json` SHA-256 指纹，由前端在 `ChangesPanel` / `ProjectScriptsBar` 中明确展示待执行命令并提供显式「运行 Setup」确认操作（或用户显式勾选记住当前文件哈希后才允许一键复跑）。
3. **项目脚本动作条与预览联动（`ProjectScriptsBar`）**：
   - 在右侧 `ChangesPanel` 顶部（仅在项目检测到 `braid.json` 或支持一键初始化模板时以紧凑单行条展示，无配置时不制造视觉噪音）：
     - `Setup`：展示待执行命令，确认后通过 `workspace_run_script` 执行并显示结果（退出码、耗时、输出尾段）。
     - `Dev`：点击后复用现有集成终端能力（`terminal_open` + `terminal_write`）在任务 `cwd` 启动开发服务；若配置了 `previewUrl`，同时提供一键「打开预览」按钮，直接调用 WP-101 暴露的 `useUiStore.getState().openRightPanel("preview", { url })`。
     - `Check`：通过 `workspace_run_script` 执行验收门禁；若返回非零退出码，展示失败输出尾段并提供一键「将失败输出发给 Agent 修复」（调用 `api.taskPrompt` 发送结构化修复提示）。
4. **GitHub PR / CI 状态面板与失败日志一键回喂（`GitHubPrPanel`）**：
   - 复用本机 `git` 与 `gh` CLI（零新增 Rust HTTP/Auth 依赖，严格不读取任何凭据文件）：
     - 只读检测 `gh` 是否已安装与已登录、当前仓库是否为 GitHub 远端、当前分支是否已有 PR（编号、标题、链接、状态、draft、reviewDecision、statusCheckRollup 各项检查状态与 runId、以及未解决评审评论摘要）。
     - 当 `gh` 未安装、未登录、非 GitHub 仓库或尚无 PR 时优雅降级为清晰单行提示，不影响普通 Git 使用。
     - 失败检查支持点击拉取失败日志（`gh run view <runId> --log-failed`，裁剪末尾 12 KiB 避免撑爆上下文），并提供一键「将 CI 失败日志发给 Agent 修复」及「将 PR 评审意见发给 Agent 处理」（经 `api.taskPrompt` 回传当前任务）。
   - **不可突破的人工确认门禁**：
     - 「推送分支」（`git push -u origin <branch>`）与「创建 PR」（`gh pr create`）**必须**弹出显式确认 Dialog（展示目标分支、远端、待推送提交摘要或可编辑 PR 标题/正文/基线分支/Draft 开关），仅在用户点击确认按钮后执行，绝不自动推送或建 PR！

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **协议层（契约 `v1.30`，独立模块）**：
  - `crates/braid-protocol/src/project_hooks.rs`（新增：`ProjectConfigInfo`、`ProjectScriptDef`、`ProjectScriptKind`、`ProjectScriptRunResult`、`WorktreeCopyReport`、`GitHubPrStatus`、`GitHubCheckRun`、`GitHubReviewComment`、`GitHubCheckLogResult`、`GitPushResult`、`CreatePrInput`、`CreatePrResult`）
  - `crates/braid-protocol/src/lib.rs`（仅追加 `mod project_hooks; pub use project_hooks::*;`）
  - `crates/braid-protocol/src/bin/export-types.rs`（仅在末尾追加导出本包新增类型）
  - `packages/protocol-ts/**`（运行 `pnpm gen:types` 生成）
  - `docs/contracts/CHANGELOG.md`（追加 `v1.30` 记录）
- **Rust Git 与核心层（本包独占）**：
  - `crates/braid-git/**`（新增 `github.rs` 或在 `git.rs` 增加 `git push` / `commits_ahead` / `remote_url` 辅助及单测）
  - `crates/braid-core/src/project_config.rs`（新增：`braid.json` 安全解析、SHA-256 指纹、`copyFiles` 安全路径校验与文件拷贝、受控脚本执行与输出截断）
  - `crates/braid-core/src/github.rs`（新增：基于本机 `gh` + `git` 的 PR/CI 状态查询、失败日志抓取与脱敏截断、`git push`、`gh pr create` 封装及 mock CLI 单测）
  - `crates/braid-core/src/worktree.rs`（在 `prepare_for_task` 接入 `worktree.copyFiles` 安全拷贝与 `Notice` 事件发送）
  - `crates/braid-core/src/core.rs` 与 `crates/braid-core/src/lib.rs`（暴露门面方法并导出新模块）
- **Tauri 命令与前端 IPC**：
  - `apps/desktop/src-tauri/src/commands/worktree.rs`（追加 `workspace_project_config`、`workspace_run_script`）
  - `apps/desktop/src-tauri/src/commands/github.rs`（新增：`task_github_status`、`task_github_check_log`、`task_git_push`、`task_github_create_pr`）
  - `apps/desktop/src-tauri/src/commands/mod.rs`（仅追加 `mod github;` 与注册上述命令）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（仅追加本包 6 个 IPC 方法与合理 Mock 实现）
- **前端 Changes 面板与测试（本包独占）**：
  - `apps/desktop/src/features/changes/{ProjectScriptsBar.tsx, GitHubPrPanel.tsx, ChangesPanel.tsx, WorktreeBar.tsx, worktree.css, changes.css, panels.test.tsx, WorktreeBar.test.tsx, project-hooks.test.tsx}`
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅在 `changes.*` / 新增 `projectHooks.*` 与 `github.*` 分区追加）
- **交接文档**：
  - `docs/handoff/WP-102.md`

### 严格禁止修改的文件
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`docs/STATUS.md`、`docs/02-05` 文档
- `crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`、`crates/braid-server/**`、`crates/braid-core/src/voice.rs`
- `apps/desktop/src-tauri/src/state.rs`、`apps/desktop/src-tauri/src/commands/voice.rs`
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/styles/**`、`apps/desktop/src/components/**`
- `apps/desktop/src/features/{composer,settings,sidebar,conversation,preview,board,compare,schedules,terminal,usage,approvals,artifacts}/**`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 安全与工程细节

1. **路径与命令安全**：
   - `worktree.copyFiles` 严格校验：拒绝绝对路径、拒绝含 `..` 组件、拒绝 `.git` 目录及其子路径、通过 `canonicalize` 验证源文件真实落点仍在源仓库根目录内（防 symlink 逃逸），单文件 > 10 MiB 拒绝并告警，目标父目录不存在时自动创建。
   - `workspace_run_script` 仅允许执行 `braid.json` 中已声明的 `setup` / `check`（不允许前端传入任意原始 shell 命令），命令超时限制（如 `setup` 5 分钟、`check` 10 分钟），Windows 下设置 `CREATE_NO_WINDOW` 并确保超时后终止整棵进程树。
   - `git push` 与 `gh pr create` 必须使用参数数组传参（严禁拼 shell 字符串），严格校验 branch / remote 名称不含控制字符或恶意 `-` 前缀标志注入（用 `--` 分隔）。
2. **Windows 与中文/空格路径兼容**：
   - 脚本执行在 Windows 下用 `cmd.exe /D /S /C` 或 `pwsh`，工作目录传递真实 `Path`；所有单测在含空格与中文的临时仓库目录中验证。
3. **测试不依赖真实外网或真实 GitHub 账号**：
   - `crates/braid-core/src/github.rs` 应支持注入 `gh` 可执行路径或解析层纯函数测试（用假 `gh` JSON 输出 fixture 测试 PR 状态、失败检查、评审评论、未安装与未登录降级）。

---

## 4. 验收标准

1. **Rust 单元与集成测试**：
   - `braid-core` 测试覆盖：`braid.json` 解析（含 `dev` 字符串/对象双形态、畸形 JSON 报错）、`copyFiles` 正常拷贝/缺失跳过/越界拒绝/symlink 逃逸拒绝、Worktree 创建触发 `copyFiles` 并产出 `Notice`、`workspace_run_script` 退出码与输出截断、`github` 状态解析/失败日志截断/降级态测试。
2. **前端交互与回归测试**：
   - `project-hooks.test.tsx` / `panels.test.tsx` / `WorktreeBar.test.tsx` 覆盖：`ProjectScriptsBar` 展示 `setup` 确认执行、`dev` 启动并联动 `openRightPanel("preview", { url })`、`check` 失败一键发给 Agent 修复；`GitHubPrPanel` 展示 PR 与 CI 状态、拉取失败日志一键回喂、评审意见一键回喂、Push / Create PR 必须经过显式确认弹窗后才调用 IPC。
3. **全量门禁**：
   - `pnpm check` 全绿（含 `protocol-ts check:types`、`biome ci`、`tsc`、`vitest`、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），并产出 `docs/handoff/WP-102.md`。
