# WP-00 工程脚手架与骨架占位

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M0 / W0 |
| 类型 | Rust + 前端 |
| 依赖 | 无 |
| 预估 | 1 会话·天 |
| 分支 | `wp/00-scaffold` |

## 目标
建立可编译、可运行的 monorepo，并**一次性创建所有后续工作包需要的目录、crate、占位导出**，让之后的并行会话不需要改注册点。

## 负责范围
仓库根目录配置文件、`apps/desktop/` 全部初始文件、`crates/*/` 的 Cargo.toml 与空 lib.rs、`packages/protocol-ts/` 空包、`scripts/`。

## 不做
- 不写任何业务类型（WP-01）。
- 不写 UI 样式与组件（WP-15）。

## 交付物
1. 根目录
   - `package.json`（pnpm workspace），脚本：`dev`（tauri dev）、`dev:web`（仅 Vite，强制 mockApi）、`build`、`gen:types`、`lint`、`typecheck`、`test`、`check`（以上全部 + `cargo fmt --check` + `cargo clippy -D warnings` + `cargo test`）。
   - `pnpm-workspace.yaml`、`Cargo.toml`（workspace，members 列全下面所有 crate，`[workspace.dependencies]` 预置：tokio、serde、serde_json、anyhow、thiserror、tracing、tracing-subscriber、async-trait、ulid、ts-rs、futures、parking_lot、directories、ignore、tempfile）。
   - `rust-toolchain.toml`（stable）、`.editorconfig`、`.gitignore`、`biome.json`（前端 lint/format 用 Biome）。
   - `scripts/check.ps1`：Windows 下一键运行 `pnpm check`。
2. `crates/` 下创建以下 crate，每个只有 Cargo.toml 和带一行文档注释的 `lib.rs`：
   `braid-protocol`、`braid-store`、`braid-core`、`braid-acp`、`braid-provider-mock`、`braid-provider-agy`、`braid-provider-codex`、`braid-provider-claude`、`braid-git`、`braid-pty`。
3. `apps/desktop/`：Tauri 2 + React 19 + TS + Vite 模板，`src-tauri` 引用上述 crate（暂不使用）。
   - 预装前端依赖：react、react-dom、@tauri-apps/api、zustand、@tanstack/react-query、@tanstack/react-virtual、@radix-ui/*（dialog、popover、dropdown-menu、tabs、tooltip、context-menu、scroll-area、switch、select）、tailwindcss v4、lucide-react、clsx、react-markdown、remark-gfm、shiki、mermaid、@codemirror/state、@codemirror/view、@codemirror/merge、@codemirror/language-data、cmdk、ulid；开发依赖：vitest、@testing-library/react、jsdom、@biomejs/biome、typescript。
4. 前端骨架目录与占位导出（每个都导出一个渲染功能名的占位组件）：

| 路径 | 固定导出名 |
|---|---|
| `src/features/sidebar/index.ts` | `Sidebar` |
| `src/features/conversation/index.ts` | `ConversationView`、`ConversationHeader` |
| `src/features/composer/index.ts` | `Composer`、`NewTaskView` |
| `src/features/approvals/index.ts` | `ApprovalCard`、`ApprovalBadge`、`ApprovalInbox` |
| `src/features/changes/index.ts` | `ChangesPanel`、`FilesPanel`、`InfoPanel`、`ReviewView` |
| `src/features/plan/index.ts` | `PlanPanel` |
| `src/features/board/index.ts` | `BoardView` |
| `src/features/settings/index.ts` | `SettingsView` |
| `src/features/onboarding/index.ts` | `OnboardingView` |
| `src/features/palette/index.ts` | `CommandPalette` |
| `src/features/terminal/index.ts` | `TerminalPanel` |
| `src/features/artifacts/index.ts` | `ArtifactsPanel` |

   同时创建空目录：`src/app/`、`src/components/ui/`、`src/lib/ipc/`、`src/stores/`、`src/styles/`。
5. `packages/protocol-ts/`：空的 TS 包，`src/generated/` 目录留空，`src/index.ts` 导出 generated。
6. `fixtures/sessions/`、`docs/handoff/` 目录（放 `.gitkeep`）。

## 验收标准
- [ ] `pnpm install` 成功；`pnpm dev` 打开 Tauri 窗口；`pnpm dev:web` 在浏览器打开同样的页面。
- [ ] `pnpm check` 全绿。
- [ ] 上表所有导出存在，页面上能看到各占位组件名（可简单平铺）。
- [ ] `cargo build --workspace` 成功，所有 crate 都在 members 中。

## 交接
写 `docs/handoff/WP-00.md`：实际采用的依赖版本、脚本说明、遇到的 Windows 环境问题。
