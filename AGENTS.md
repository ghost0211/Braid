# AGENTS.md

本文件是所有参与 Braid 开发的 AI 会话（agy、Codex、Claude Code 等）的共同约定。开工前必读。

## 项目一句话
Braid 是一个 Tauri 2 + React 的本地桌面应用，用统一界面并行驱动 agy、Codex、Claude Code 等 coding agent。

## 必读文档
1. [docs/README.md](docs/README.md)：文档索引
2. [docs/02-architecture.md](docs/02-architecture.md)：架构与接口契约（最重要）
3. [docs/03-ui-design.md](docs/03-ui-design.md)：前端工作包必读
4. 你负责的任务卡 `docs/tasks/WP-xx-*.md`

## 工作规则
- **只改任务卡"负责范围"内的文件。** 必须改范围外的文件时，在 handoff 中逐条说明。
- **契约只读。** `crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts` 的修改按 02-architecture.md 第 10 节流程；破坏性变更先问用户。
- **前端用 mock 开发。** `pnpm dev:web` 使用 mockApi，不依赖 Rust 侧进度。
- **Rust 测试不依赖真实 agent。** 真机测试标 `#[ignore]`。
- **不存储、不读取任何 agent 的凭据文件。**
- 在自己的分支 `wp/<编号>-<slug>` 和独立 git worktree 中开发；**不要推送远端，不要合并到 main**，由用户处理。
- 新增 npm / cargo 依赖前先确认 WP-00 是否已预装；新增需在 handoff 中列出。

## 代码约定
- Rust：stable，`cargo fmt`、`cargo clippy -D warnings`；错误用 `thiserror`（库）/ `anyhow`（应用层）；日志用 `tracing`。
- TypeScript：strict 模式，Biome 格式化；组件用函数组件 + hooks；颜色只用 `styles/tokens.css` 中的 token。
- 命名、注释密度参照周围代码；对外 API 写文档注释。
- 路径处理必须兼容 Windows、空格与中文。

## 完成定义
1. 任务卡验收标准逐条通过，并在 handoff 中给出证据。
2. `pnpm check` 全绿。
3. 写 `docs/handoff/WP-xx.md`（模板见 [docs/handoff/TEMPLATE.md](docs/handoff/TEMPLATE.md)）。
4. 不要改 [docs/STATUS.md](docs/STATUS.md)，由合并者统一更新。完成后在本分支提交，并向用户报告分支名与验收结果摘要。
