# Braid 协调会话交接说明（Windows → Ubuntu 迁移）

- **交接日期**：2026-12-14
- **当前分支与契约基线**：`main`（包含 `v0.5.0` Wave 1 + Wave 2 全部 7 个工作包与侧栏常显 Agent 标签改动），协议契约 `v1.31`
- **当前门禁实测结果**（Windows 全量 `pnpm check` 退出码 0）：
  - `pnpm lint`（Biome）：281 files, 0 issues
  - `pnpm typecheck`：`@braid/protocol-ts` 与 `@braid/desktop` 通过
  - `pnpm test`（Vitest）：58 test files, 450 tests passed
  - `protocol-ts check:types`：up to date（`v1.31`）
  - `cargo fmt --all --check` & `cargo clippy --workspace --all-targets -- -D warnings`：0 warnings
  - `cargo test --workspace`：575 passed, 0 failed, 23 ignored
  - `pnpm build --debug`：`target/debug/braid-desktop.exe` 构建通过

---

## 1. 本阶段已确认的产品与架构决策

1. **v0.5.0 编排路线**：放弃重型内置 DAG 编排 UI，改由轻量 `braid` CLI + 严格 `127.0.0.1` 回环限定的本地 MCP Server（9 个编排工具，WP-99）供任意主控 Agent 驱动 Braid 跨 Provider 派发与监控子任务。
2. **侧栏 Agent 标签常显**：已将侧栏会话行的 Agent 简称与品牌圆点改为始终显示（不再按单组是否混用多 Provider 隐藏），提交在 `d5eb635`。
3. **国产 Coding Agent 策略（WP-104）**：
   - 采用数据驱动轻量 `PresetAcpFlavor`（`crates/braid-acp/src/presets.rs`），不按厂商复制重型独立 crate。
   - 已内置注册 `kimi`（Kimi Code CLI，`kimi acp`）与 `minimax`（MiniMax Code，`mcode acp`），配合 WP-93 未检测默认折叠机制；并在自定义 ACP 弹窗提供一键模板（含社区 ZCode/GLM 桥接入口与 SSH 远端绑定）。
   - **智谱 ZCode (`zai-org/ZCode`) 暂不单独内置**：官方仓库尚未提供稳定原生 ACP 模式；GLM 用户当前推荐直接走 Braid 已内置的 Claude Code / OpenCode / Pi（配 GLM Coding Plan 兼容端点）或自定义 ACP 桥接，待官方推出稳定 `zcode acp` 后再加一条预设即可。
4. **安全与审批红线（沿用全局约定）**：
   - 推送代码、打 tag、发版、建 PR 等写远端操作一律先展示计划或命令，等用户显式确认后执行。
   - 不存储、不读取任何外部 Agent 凭据文件；语音 API Key（WP-103）仅运行时从用户指定的环境变量读取且做日志/错误脱敏；新建 worktree 时绝不静默执行 `braid.json` 中的 `scripts.setup`（WP-102）。
5. **跨平台开发分工**：日常并行 worktree 开发、合并与主协调会话迁至 Ubuntu（缓解本机 Windows 内存压力）；Windows 专属分支（`#[cfg(windows)]`、托盘、ConPTY、WebView2、NSIS 安装包）交由 GitHub Actions `ci.yml`（`windows-latest`）及发版前 Windows 本机走查兜底。

---

## 2. Ubuntu 环境首次接棒清单

1. **工具链与系统库**：
   - Node.js 24 + `pnpm`（`packageManager: pnpm@10.27.0`）
   - Rust `1.98.0`（锁定于 `rust-toolchain.toml`，含 `rustfmt`、`clippy`）
   - Tauri 2 Linux 系统开发依赖（供 `cargo clippy` / `pnpm build --debug` 编译 `braid-desktop`）：
     `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev pkg-config build-essential libssl-dev`
2. **首次验证**：
   - 拉取最新 `main` 后执行 `pnpm install --frozen-lockfile && pnpm check`。
   - 因当前 `.github/workflows/ci.yml` 仅跑 `windows-latest`，Ubuntu 首次全量编译可能暴露少量此前只在 Windows 编译而未触发的 `#[cfg(unix)]` 告警或路径断言差异；如有，作为一个独立小修复提交到 `main`（顺手可评估是否在 `ci.yml` 增加 `ubuntu-latest` 检查任务）。

---

## 3. v0.5.0 发版前可跟进的轻量事项（Backlog）

- **WP-99 CLI 随包分发**：当前 `braid` 可执行文件需经 `cargo build --locked -p braid-server --bin braid` 单独产出，若准备发布 `v0.5.0` 安装包，需决定是否将 `braid` 纳入 Tauri sidecar / NSIS 打包清单与 release workflow。
- **WP-104 两个小尾巴**：
  - 按需向 `apps/desktop/src/lib/ipc/mock.ts` 补 `kimi` / `minimax` 的 mock 种子（便于 `pnpm dev:web` 预览）。
  - 实机验证 Kimi Code (`kimi acp`) 与 MiniMax Code (`mcode acp`) 的真实登录/会话/外部历史列表（若支持 `session/list` 可在 `presets.rs` 打开 `supports_external_sessions`）。
- **v0.5.0 正式发版前**：在 Windows 实机冒烟 `Ctrl+F`（CSS Custom Highlight API 着色）、`braid mcp` 实连、行内评论回传、预览面板、语音录音与 `braid.json` / `gh` 联动，同步更新 `02-architecture.md` / `03-ui-design.md` / `README`（如需要），并在发版前等待用户确认版本号与 tag。

---

## 4. 关键文档索引

- 公共开发规范：[AGENTS.md](../../AGENTS.md)
- 进度看板：[docs/STATUS.md](../STATUS.md)
- 架构与契约：[docs/02-architecture.md](../02-architecture.md)、[docs/contracts/CHANGELOG.md](../contracts/CHANGELOG.md)
- UI 规范：[docs/03-ui-design.md](../03-ui-design.md)
- 演进路线与会话编排：[docs/05-roadmap.md](../05-roadmap.md)、[docs/SESSIONS.md](../SESSIONS.md)
- Wave 1 & Wave 2 交接文档：`docs/handoff/WP-98.md` ~ `docs/handoff/WP-104.md`
