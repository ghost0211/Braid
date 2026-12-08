# WP-51 E2E 自动化回归、前端按需拆包、核心性能优化与正式版收尾

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M4 / W7（收敛 WP-51 核心质量性能 + WP-50 正式版残余收尾） |
| 类型 | Rust + 前端 + E2E |
| 依赖 | M1～M3 全部工作包（`v0.1.0-alpha.6` 已发布） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 仅允许在开发依赖新增 `@playwright/test`（用于浏览器端 E2E 回归，复用系统 Edge `msedge` 通道免下载大浏览器；严禁新增任何生产运行时依赖） |
| 分支 | `wp/51-e2e-perf` |
| Worktree | `d:\proj\Braid-wp51` |

## 目标

为 `v0.1.0` 正式版建立端到端自动化回归防线，落地 Backlog 中高收益的前后端性能优化，产出可复现的性能基准报告 `docs/perf.md`，并补齐 WP-50 残余的正式版发布检查与卸载数据保留核验文档。

## 负责范围

- **E2E 与基准脚本**：
  - `e2e/**`（新增 Playwright E2E 测试套件与配置）
  - `package.json`（根 `scripts` 追加 `e2e` 脚本及 `devDependencies` 中锁定 `@playwright/test`）
  - `scripts/perf.ps1`（新增 Windows 性能与冷启动/内存/退出残留一键采集脚本）
  - `docs/perf.md`（新增实测性能基准报告，含优化前后对比）
- **前端拆包与性能**：
  - `apps/desktop/vite.config.ts`
  - `apps/desktop/src/lib/ipc/index.ts`（生产桌面端构建剔除/延迟加载 `mock.ts` 及 1.57 MB `long.jsonl`）
  - `apps/desktop/src/app/AppShell.tsx` 及相关视图入口（对 `BoardView`、`ReviewView`、`SchedulesView`、`SettingsView`、`TerminalPanel`、`ArtifactsPanel`、`CodeViewer`/`DiffViewer`、`OnboardingView` 实施按需懒加载与优雅 `Suspense` 占位，保证切换流畅且单测零回退）
- **Rust 核心性能与并发关闭**：
  - `crates/braid-core/src/session.rs`（`SessionManager::shutdown_all` 并发关闭全部活动会话，替换串行 `for` 循环）
  - `apps/desktop/src-tauri/src/state.rs`（`AppState::run_shutdown` 并发执行 `pty.close_all()` 与 `core.shutdown()`，降低多会话退出耗时）
  - `crates/braid-git/src/{git.rs, parse.rs}` 与 `crates/braid-git/tests/performance.rs`（优化 1000 文件修改的 `snapshot + diff_summary` 耗时，记录优化前后 Windows 实测数据）
- **正式版文档收尾（WP-50 残余项）**：
  - `docs/release.md`（补充 `v0.1.0` 正式版发布检查清单、NSIS 卸载默认保留 `%APPDATA%\Braid` 数据目录说明、最新 4 Provider 列表 `agy` / `codex` / `opencode` / `pi` 与 `v0.1.0-alpha.6` 实测验证记录）

### 红线（不得修改）
- 不得修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`、`docs/contracts/CHANGELOG.md`；
- 不得在 `apps/desktop/src-tauri/capabilities/main.json` 放开额外权限；
- 不得修改 `docs/STATUS.md`；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 五项核心任务与要求

### 1. 前端按需拆包与剔除生产态 Mock Fixture 泄漏
- **现状问题**：当前 `vite build` 产出主 chunk `index-*.js` 达 **1,870 kB**（548 kB gzip），同时 `apps/desktop/src/lib/ipc/index.ts` 顶层静态 `import { createMockApi } from "./mock"` 把 1.57 MB 的 `fixtures/sessions/long.jsonl` 打包进生产桌面端产物。
- **方案**：
  1. 在 `apps/desktop/src/lib/ipc/index.ts` 中避免桌面生产模式静态引入 `mock.ts`（例如仅在 `isMockApi` 时异步加载，或通过 `import.meta.env.MODE === "mock"` 条件分支 + Vite 静态替换让生产桌面端完全 tree-shake 掉 `mock.ts` 与 `long.jsonl`，同时保证 `dev:web` 与全部 Vitest 单测 100% 无缝工作！）；
  2. 在 `AppShell.tsx` 及重组件边界使用 `React.lazy` + 轻量 `Suspense` 骨架/占位懒加载次级页面与重依赖模块（`@xterm/*`、`@codemirror/*`、`mermaid`、`BoardView`、`ReviewView`、`SchedulesView`、`SettingsView`、`ArtifactsPanel`、`TerminalPanel`）；
  3. 在 `apps/desktop/vite.config.ts` 配置合理的代码分割策略（兼容 Vite 8 / Rolldown 的 `build.rolldownOptions.output.codeSplitting`），将初始主入口 chunk 控制在 **≤ 550 kB（未压缩）/ ≤ 180 kB（gzip）**，并显著减少或消除 >500 kB 首屏告警。

### 2. Rust 并发关闭与 `braid-git` 千文件快照/Diff 性能优化
- **并发关闭**：
  - `crates/braid-core/src/session.rs` 的 `SessionManager::shutdown_all` 改为并发关闭所有 `live` 会话（如 `JoinSet` / `futures::future::join_all`），避免 5+ 并发会话串行叠加超时；补充单测验证 5 个慢关闭会话并发总耗时接近单会话耗时而非 5 倍；
  - `apps/desktop/src-tauri/src/state.rs` 的 `AppState::run_shutdown` 并发执行 `pty.close_all()` 与 `core.shutdown()`，缩短整体退出时间。
- **`braid-git` 1000 文件改动优化**：
  - 分析 `crates/braid-git/src/git.rs` 中 `snapshot()` 与 `diff_summary()` 在 Windows 下跑 `crates/braid-git/tests/performance.rs` 的瓶颈（减少不必要的多次 git 子进程调用、重复 `update-index` / `ls-files` 扫描、stat 开销等，同时严守「快照前后用户 Git index 与 `git status` 完全不变」红线！）；
  - 目标将 Windows 下 1000 文件修改的 `snapshot + diff_summary` 压低至 `< 2.0s`（若受限于 Windows 进程/文件系统物理开销仍略高于 2s，如实记录优化前后对比数据与瓶颈剖析到 `docs/perf.md`）。

### 3. 端到端（E2E）自动化回归套件（`e2e/**`）
- 基于 `@playwright/test`（优先复用本机已安装的 Microsoft Edge `channel: "msedge"`，无 Edge 时回退 Chromium，不强制下载数百 MB 浏览器），自动启动 `pnpm --filter @braid/desktop dev:web`（真实 Vite + `mockApi` 前端）并运行全链路用户旅程测试：
  1. 首次引导（完成引导 / 跳过进入自由聊天）；
  2. 新建自由聊天 & 绑定项目任务（`@` 显式文件引用、`/` 命令、模型/思考档位切换、空闲直发与运行中排队）；
  3. 流式对话、步骤折叠、审批卡片（允许/拒绝与键盘快捷键）、取消；
  4. 右面板全部 6 个标签页：Changes（unified/split 切换）、Artifacts（Markdown 渲染 + 图片缩放灯箱）、Plan、Files（长路径单行面包屑 + 打开按钮）、Terminal（多标签打开/输入/切换）、Info；
  5. 全屏审阅（`ReviewView` 的 `J/K/[/]/Esc` 导航）、跨 Agent 转交弹窗（Handoff）与双向谱系跳转、消息编辑重发与分支；
  6. 看板视图（Board）、定时任务视图（Schedules）、命令面板搜索与跳转、设置页（深浅主题切换、会话密度、Provider「更新模型列表」并验证选择器联动）；
  7. 5000 条 `long.jsonl` 虚拟滚动压力场景与多任务快速切换。
- 稳定性要求：在 `e2e/` 下编写无硬编码脆弱 sleep 的确定性断言，并实测**连续运行 3～5 次 100% 稳定通过**；同时产出深色与浅色主题关键页面 E2E 截图存入 `docs/handoff/assets/wp51-*.png`。
- 注意：不要把耗时较长的 Playwright E2E 塞进 `pnpm check`（保持 `pnpm check` 快速且离线无浏览器依赖），在根 `package.json` 暴露独立的 `pnpm e2e` 命令即可。

### 4. 性能基准采集与 `docs/perf.md`
- 编写 `scripts/perf.ps1`，一键采集并输出可复现的真实指标，写入 `docs/perf.md`（对照 `01-requirements.md` 第 5 节 NFR-01、NFR-02）：
  1. Vite 生产产物优化前后体积对比（主 chunk 大小、是否彻底剔除生产态 `long.jsonl`）；
  2. 真实桌面端 Release/Debug（`braid-desktop.exe`，使用隔离 `BRAID_DATA_DIR`）冷启动时间、空闲内存占用、关闭后残留进程检查（0 残留）；
  3. Playwright 实测：任务切换延迟（目标 `< 100ms`）、5000 item `long.jsonl` 虚拟滚动帧率与主线程阻塞、10 并发 mock 任务下的交互响应与 JS 堆内存；
  4. Rust 基准：`braid-store` 万条 FTS5 搜索、`braid-git` 1000 文件 `snapshot + diff_summary`（优化前后对比）、5 并发会话并发退出耗时。

### 5. WP-50 正式版收尾核验（`docs/release.md`）
- 更新 `docs/release.md`：
  - 将前置条件与 Provider 清单更新为当前全部 4 个本地 Provider（`agy`、`codex`、`opencode`、`pi`）及 SSH 远端 Agent；
  - 核实并写清 Windows NSIS 卸载行为（仅卸载 `%LOCALAPPDATA%\Braid` 安装目录与快捷方式，默认保留 `%APPDATA%\Braid` 用户数据库与日志目录，不会误删历史会话）；
  - 补齐 `v0.1.0` 正式版发布前最终检查清单（版本对齐、CI/Release 门禁、SHA256 与签名校验、自动更新验证）。

## 验收标准

- [ ] `pnpm --filter @braid/desktop build:web` 生产桌面构建不再将 1.57 MB 的 `long.jsonl` / `mock.ts` 打入主应用（或仅在 mock 模式存在），主入口 chunk 体积显著下降（目标 ≤ 550 kB 未压缩 / ≤ 180 kB gzip），且全部 Vitest 单测与 `dev:web` 正常。
- [ ] `SessionManager::shutdown_all` 与 `AppState::run_shutdown` 完成并发化改造，新增 Rust 单测证明 5 个慢关闭会话并发退出耗时接近单会话而非线性叠加。
- [ ] `crates/braid-git` 1000 文件 `snapshot + diff_summary` 完成针对性优化并实测记录优化前后耗时，保持用户 Git index 不变断言全部通过。
- [ ] `pnpm e2e` 覆盖全部核心用户旅程，在本机连续运行至少 3 次（目标 5 次）100% 通过，保存深/浅主题关键页面截图到 `docs/handoff/assets/wp51-*.png`。
- [ ] `scripts/perf.ps1` 可一键运行并产出完整实测数据，写入 `docs/perf.md`（覆盖打包体积、冷启动、内存、任务切换、5000 item 滚动、10 并发任务、git 1000 文件与并发退出）。
- [ ] `docs/release.md` 补齐 `v0.1.0` 正式版检查清单、卸载保留数据目录说明与完整 Provider 列表。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-51.md`（列出所有跨目录修改点与验收证据）。

## 交接

`docs/handoff/WP-51.md`。
