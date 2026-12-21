# WP-114：一键切换回原生 CLI 接续与安全互斥保护

- **分支**：`wp/114-native-cli-resume`
- **工作区**：`/home/chentao/projects/Braid-wp114`
- **契约版本**：兼容追加 **`v1.39`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/cli_resume.rs`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-113`、`WP-115`、`WP-116` 在业务源码文件 100% 零交集；仅在 `export-types.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

用户日常在 Braid 中使用 Codex、Claude Code、OpenCode、Pi、Antigravity、Kimi 等 Agent 时，偶尔需要切回原生 CLI 使用其特有的交互式命令或排查功能，完成后再回到 Braid 继续对话。但直接手敲命令既繁琐，又容易因为 Braid 进程池仍持有同一个原生会话句柄而造成双进程并发写入历史文件损坏。

本工作包打通「从 Braid 安全一键接续到原生 CLI，完成后同步回 Braid」的完整闭环：

1. **独立协议模块（`crates/braid-protocol/src/cli_resume.rs`，契约 `v1.39`）**：
   - 定义 `TaskCliResumeInfo { supported: bool, provider_session_id: Option<String>, command_line: Option<String>, argv: Vec<String>, cwd: String, is_remote: bool, can_sync_back: bool, unsupported_reason: Option<String> }`；
   - 新增 3 个桌面 IPC 命令：
     - `task_cli_resume_info(taskId) -> TaskCliResumeInfo`（纯查询，用于菜单禁用态与「复制原生恢复命令 / 复制会话 ID」）；
     - `task_detach_for_cli(taskId) -> TaskCliResumeInfo`（**互斥保护核心**：校验任务不在运行态/审批态，否则返回 `CONFLICT` 提示先停止当前轮次；空闲时主动关闭/释放 Braid 内存中该任务的活跃 Provider 会话句柄，确保原生 CLI 独占写入，再返回 `TaskCliResumeInfo`）；
     - `task_open_in_external_terminal(taskId) -> void`（先执行 `task_detach_for_cli` 互斥释放，再按平台拉起系统终端执行原生恢复命令：Windows `wt.exe` 回退 `powershell.exe`、macOS `Terminal.app`、Linux `x-terminal-emulator`/`gnome-terminal`/`konsole`/`xterm`，参数安全转义严禁注入）。
2. **多 Agent 原生恢复命令构建（`crates/braid-core/src/cli_resume.rs`）**：
   - 按 Provider（本地与 `ssh:<host>:<kind>` 远端）生成准确的原生恢复命令与参数数组（严格读取用户配置的自定义可执行路径 / SSH 主机命令，正确转义空格、单双引号与中文路径）：
     - `codex`：`codex resume <session_id>`
     - `claude`：`claude --resume <session_id>`
     - `opencode`：`opencode --session <session_id>`
     - `pi`：`pi --session <session_id>`
     - `kimi`：`kimi --resume <session_id>`
     - `agy`：若存在 `provider_session_id` 生成 `agy --resume <session_id>`（剥离内部 `desktop:` 前缀时清晰说明或正确传递）
     - 无 `provider_session_id`、已归档、或 `mock` / 未知自定义 ACP 返回 `supported: false` 与清晰 `unsupported_reason`；
     - SSH 远端生成 `ssh -t [port/user/identity/extra_args] <host> "cd -P <quoted_cwd> && <quoted_cmd>"`。
3. **内置终端一键接续 + 右键/顶栏入口 + 同步回 Braid 提示**：
   - 扩展 `apps/desktop/src/features/terminal/store.ts`：新增 `launchCommandTab(taskId, title, commandLine)`，在右面板打开新终端标签并自动写入恢复命令（加换行）启动交互式原生 CLI，同时在任务内记录「已切出到原生 CLI」轻量提示态；
   - 在 `features/sidebar/TaskRow.tsx` 右键菜单与 `features/conversation/ConversationHeader.tsx` 操作菜单中新增 4 项入口：
     - **「在内置终端继续」**（先调 `taskDetachForCli` 释放 Braid 占用，再打开右面板终端运行命令）；
     - **「在系统终端继续」**（调用 `taskOpenInExternalTerminal`）；
     - **「复制原生恢复命令」**；
     - **「复制会话 ID」**（无 `providerSessionId` 时禁用）；
   - 当任务通过原生 CLI 接续过且支持源同步（`canSyncBack`）时，在终端顶部或会话头给出紧凑的一键**「从原生 CLI 同步回 Braid」**按钮（直接复用既有 `api.taskSyncExternal(task.id)`），实现平滑回流。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{cli_resume.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.39`）
- **Rust 后端**：
  - `crates/braid-core/src/{cli_resume.rs, lib.rs, core.rs}`（仅在 `core.rs` 新增 3 个薄代理方法，以及如释放活跃会话句柄需要，仅在 `session.rs` 新增 1 个小的 `detach_active_session(&self, task_id)` 辅助方法，不改动 `prompt`/`steer`/`handoff` 等既有方法）
  - `apps/desktop/src-tauri/src/commands/{cli_resume.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/terminal/**`
  - `apps/desktop/src/features/sidebar/{TaskRow.tsx, TaskRow.test.tsx}`
  - `apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `cliResume.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-114-native-cli-resume.md`、`docs/handoff/WP-114.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs}`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`
- `apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/features/{handoff,approvals,changes,artifacts,composer,settings,import-sessions}/**`、`apps/desktop/src/features/conversation/ConversationView.tsx`

---

## 3. 验收标准

1. **后端命令生成与互斥保护测试（`crates/braid-core/src/cli_resume.rs`）**：
   - 覆盖全部内置 Agent（本地与 SSH 远端）、中文与空格路径安全转义、特殊引号防注入；
   - 覆盖运行中/待审批任务调 `task_detach_for_cli` 被 `CONFLICT` 拒绝，空闲任务调用后正确释放活跃会话句柄（防止并发写入）；无 `provider_session_id` 或归档任务返回 `supported: false`。
2. **前端终端接续与菜单测试**：
   - `terminal.test.tsx`、`TaskRow.test.tsx`、`ConversationHeader.test.tsx` 覆盖：在内置终端继续（先 detach 再发命令）、在系统终端继续、复制恢复命令、复制会话 ID、无会话 ID 时禁用态、完成后点击同步回 Braid；
   - 样式仅用 `tokens.css` 变量，`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-114.md`，在本分支提交，不推送、不合并 `main`。
