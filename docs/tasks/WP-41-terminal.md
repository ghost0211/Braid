# WP-41 集成终端

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / W6 |
| 类型 | Rust + 前端 |
| 依赖 | WP-23 |
| 预估 | 2 会话·天 |
| 分支 | `wp/41-terminal` |

## 目标
FR-TRM-01：右面板 Terminal tab，cwd 为任务目录。

## 负责范围
`crates/braid-pty/**`、`apps/desktop/src/features/terminal/**`、`src-tauri/src/commands/terminal.rs`

## 交付物
1. braid-pty：基于 portable-pty，Windows 使用 ConPTY，默认 shell 为 pwsh（无则 powershell），可在设置中改；`open(cwd, cols, rows) -> TerminalId`、`write`、`resize`、`close`；输出通过 Tauri Channel 流式推送。
2. 前端 TerminalPanel：xterm.js + fit addon + web-links addon，主题跟随 token；每任务可多个终端 tab；切换任务保留终端。
3. 应用退出与任务删除时关闭对应 pty。

## 验收标准
- [ ] 能运行交互式程序（如 `git log` 分页、`node` REPL）；中文输入输出正常；窗口缩放后排版正确。
- [ ] 无残留 shell 进程。

## 交接
`docs/handoff/WP-41.md`。
