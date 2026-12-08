# WP-41 集成终端（Integrated Terminal）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-B |
| 类型 | Rust + 前端 |
| 依赖 | WP-20、WP-23 |
| 契约变更 | 无（`terminal_open` / `terminal_write` / `terminal_resize` / `terminal_close` 已在契约与 `commands/mod.rs` 预留） |
| 新增依赖 | Rust：`portable-pty`（仅 `crates/braid-pty`）；前端：`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`（仅 `apps/desktop`） |
| 分支 | `wp/41-terminal` |
| Worktree | `d:\proj\Braid-wp41` |

## 目标

落地 FR-TRM-01：在右面板启用真正的 **Terminal** 标签，提供基于 ConPTY（Windows）与 xterm.js 的内置交互式终端，默认落在当前任务目录（或独立 Worktree 目录），支持每任务多终端标签、切换任务保活、窗口缩放自适应与退出零残留进程。

## 负责范围（严格隔离）

**可修改文件**：
- 依赖声明（**本波次仅 WP-41 可增删依赖**）：
  - `Cargo.toml`、`Cargo.lock`（添加 `portable-pty`）
  - `crates/braid-pty/**`（完整实现 PTY 会话管理器与离线/本机测试）
  - `apps/desktop/package.json`、`pnpm-lock.yaml`（添加 `@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`）
- Tauri 桌面后端：
  - `apps/desktop/src-tauri/Cargo.toml`（确保链接 `braid-pty`，已存在则保持）
  - `apps/desktop/src-tauri/src/commands/terminal.rs`（完整实现 4 个已有 `terminal_*` 命令）
  - `apps/desktop/src-tauri/src/commands/task.rs`（仅在 `task_delete` 删除任务时联动关闭该任务打开的全部终端）
  - `apps/desktop/src-tauri/src/state.rs`（挂载 `PtyManager`，在 `run_shutdown` 中关闭全部存活 PTY 进程，确保 0 残留）
- 前端终端视图与右面板接入：
  - `apps/desktop/src/features/terminal/**`（新建 `TerminalPanel.tsx`、`terminal.css`、`store.ts` 及单测）
  - `apps/desktop/src/app/AppShell.tsx`（仅在 `rightTabs` / `rightContent` 启用 `"terminal"`，并移除 `rightTab === "terminal" ? "changes" : rightTab` 的临时兜底；注意不要删除其他标签）
  - `apps/desktop/src/lib/ipc/mock.ts`（仅完善既有 `terminalOpen`/`terminalWrite`/`terminalResize`/`terminalClose` mock 交互回显，例如支持 `help`、`pwd`、`clear`、换行回显，**不要改动 mock 其余命令**）

**与 WP-42 / WP-43 的严格隔离红线（严禁修改）**：
- 严禁修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/{types.ts, tauri.ts}`、`docs/contracts/CHANGELOG.md`；
- 严禁修改 `crates/braid-store/**`、`crates/braid-core/**`；
- 严禁修改 `apps/desktop/src/features/conversation/**`、`apps/desktop/src/features/artifacts/**`、`apps/desktop/src/features/handoff/**`、`apps/desktop/src/features/changes/**`、`apps/desktop/src/stores/ui.ts`；
- 严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

### 1. `crates/braid-pty`（基于 `portable-pty`）

- 实现 `PtyManager`：
  - `open(task_id: String, cwd: PathBuf, cols: u16, rows: u16, on_output: Box<dyn Fn(String) + Send + Sync>) -> Result<TerminalId>`：
    - 默认 shell 解析：
      - 支持环境变量 `BRAID_TERMINAL_SHELL` 覆盖；
      - Windows 优先探测 `pwsh.exe`（PowerShell 7），缺失则回退 `powershell.exe`，再兜底 `cmd.exe`；
      - Unix/macOS 优先 `$SHELL`，兜底 `/bin/sh`。
    - 以任务 `cwd` 启动 ConPTY（Windows）/ PTY（Unix），路径兼容空格与中文；
    - 独立阻塞读线程读取输出并做 UTF-8 安全解码（处理跨块多字节 UTF-8 截断，避免中文乱码！），通过回调推送到 Tauri `Channel<String>`；
    - 进程退出后自动从管理器摘除并推送温和退出提示（如 `\r\n[进程已退出]\r\n`）。
  - `write(terminal_id: &str, data: &str) -> Result<()>`
  - `resize(terminal_id: &str, cols: u16, rows: u16) -> Result<()>`
  - `close(terminal_id: &str) -> Result<()>`：终止子进程树并回收句柄；
  - `close_for_task(task_id: &str)`：删除任务时一键关闭该任务名下全部终端；
  - `close_all()`：应用退出时在 `AppState::run_shutdown` 中关闭所有存活终端，确保退出后无残留 `pwsh`/`powershell`/`conhost` 子进程。
- **SSH 远程任务处理**：
  - 在 `commands/terminal.rs` 中检查目标任务所属工作区是否为 SSH 远程工作区（`workspace.ssh_host_id.is_some()`）；若是远程任务，返回清晰友好的错误提示（`"SSH 远程工作区暂不支持本地内置终端，请使用本地工作区任务或本机 SSH 客户端"`），绝不拿远端 POSIX 路径硬开本地 ConPTY。
- **离线 / 自动化测试**：
  - 编写 `crates/braid-pty` 集成测试：打开真实本地 shell（Windows 用 `powershell`/`cmd`），写入命令（含中文输出）验证读到回显、`resize` 成功、`close` 与 `close_for_task` 后进程干净退出 0 残留，兼容 Windows 8.3 短路径临时目录。

### 2. 前端 `TerminalPanel`（`@xterm/xterm`）

- 引入 `@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-web-links`（锁定版本，并在 `handoff` 中列出新增依赖）。
- 维护轻量前端 store（`features/terminal/store.ts`）：按 `taskId` 缓存已打开的终端标签页列表（支持同一任务通过 `+` 新建多个终端标签、关闭单个标签、重命名/编号「终端 1」「终端 2」），**切换任务或切换右面板标签时保留终端会话与缓冲区**（切回同一任务无缝续接，不重复开新 shell！）。
- xterm 主题完全读取 `styles/tokens.css` 的 CSS 变量（`--bg-panel` / `--bg-code`、`--text-primary`、`--accent`、`--font-mono`），监听主题切换（`data-theme` 变化）实时刷新终端配色，保证深浅主题清晰可读。
- 使用 `ResizeObserver` + `FitAddon` 在右面板拖拽调宽、窗口缩放、标签切换可见时自动 `fit()` 并同步调用 `api.terminalResize(id, cols, rows)`。
- 顶部提供克制单行工具条：终端标签切换 + `+` 新建终端 + 清屏 + 关闭当前终端（关闭前确认或一键关闭并调用 `api.terminalClose`）；SSH 远程任务在终端面板内展示友好的空态提示而非报错白屏。
- 快捷键兼容：焦点在终端内时，常规按键与 `Ctrl+C`（无选区发送中断、有选区复制）/ `Ctrl+V` 粘贴行为自然，不误触发全局单键快捷键。
- 测试：提供前端 Vitest 单测（在 jsdom 下可 mock xterm 实例，验证多标签创建/切换/关闭、切任务保活、SSH 远程任务降级提示与 `api.terminalOpen`/`Write`/`Resize`/`Close` 调用链路）。

## 验收标准

- [ ] `crates/braid-pty` 在 Windows 下通过 ConPTY 正常启动默认 shell，可交互输入输出（含中文）并支持 `resize`、`close`、`close_for_task`、`close_all`，测试验证无残留 shell 进程。
- [ ] 右面板显示 `Terminal` 标签（同时保持 `Changes` / `Plan` / `Files` / `Info` 正常），支持每任务多终端标签、切任务保活、深浅主题配色跟随 token、拖拽缩放自动重新排版。
- [ ] 删任务与退出应用自动回收对应 PTY 进程；SSH 远程工作区任务展示友好提示不崩溃。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace、`pnpm build --debug`）。
- [ ] 保存至少 3 张验收截图到 `docs/handoff/assets/wp41-*.png`（深色主题终端交互、浅色主题与多终端标签、右面板缩放或 SSH 降级态）。
- [ ] 交接文档 `docs/handoff/WP-41.md` 列出新增的 Cargo / npm 依赖及完整验收证据。

## 交接

`docs/handoff/WP-41.md`。
