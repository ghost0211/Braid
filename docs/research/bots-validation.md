# Braid v0.9.0 Bots 验证记录与发布核验报告（WP-161）

> **重要范围声明**：本报告严格区分 **(A) Mock 界面联调结果（`mockApi` / `pnpm dev:web`）**、**(B) 真实 Rust 离线内核与 SQLite/Git 集成结果** 与 **(C) 未实测真机范围（真实已登录外接 CLI、真实远端 SSH 主机、Windows / macOS 真机）**。任何模拟或离线运行结果均**不**作为真机环境实测证据。

## 1. 基线与测试环境

| 项 | 值 |
|---|---|
| 验收工作包 | WP-161（端到端联调、升级回退与发布核验） |
| 集成基线 SHA | `88e5f235c18f28b0e855617275b1d52a9643558c`（`bots/v0.9.0-integration`，包含 WP-153 至 WP-160 全部已验收提交） |
| 验证分支 | `wp/161-bot-integration` |
| 验证日期 | 2026-12-29 |
| 操作系统 | Linux `x86_64`（Ubuntu 24.04 LTS，内核 `7.0.0-28-generic`） |
| 工具链版本 | `rustc 1.98.0` / `cargo 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` / `python3 sqlite3 3.45.1` |
| 构建缓存配置 | `CARGO_TARGET_DIR=/tmp/braid-bots-target`、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`（worktree 内零独立 `target/` 目录） |
| 可重复 Fixtures | `fixtures/bots/integration/handoff-inspector-scenario.json`、`fixtures/bots/integration/v0008-seed.sql`、`fixtures/bots/integration/README.md` |

---

## 2. 逐条命令执行结果汇总

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 跳过原因 / 备注 |
|---|---|---|---|---|---|
| 1 | Mock 界面 E2E（Chromium） | `pnpm e2e bots` | 通过 | `3 / 0 / 0`（43.5s） | 基于 `pnpm dev:web`（`mockApi`）；0 console errors、0 page errors、7 视口零横向溢出；退出后无残留 `vite`/`playwright` 后台进程 |
| 2 | 真实 Rust 离线内核端到端 + 升级回退 | `cargo test -p braid-core --test bots_integration -- --nocapture` | 通过 | `5 / 0 / 1`（0.62s） | 1 项跳过：`real_cli_and_ssh_handoff_inspector_manual_smoke`（标 `#[ignore]`，需真实已登录外部 CLI / 可选 SSH 主机，禁止 CI 依赖个人账号） |
| 3 | 远控网关与 CLI/MCP 回归 | `cargo test -p braid-server` | 通过 | `29 / 0 / 0`（单元 19 + `gateway_e2e` 10） | 验证全部 9 项既有 MCP 工具、HTTP/WS 鉴权与业务路由无回归、零新增 Bot 管理路由 |
| 4 | 全量门禁：`pnpm lint` | `biome ci .` | 通过 | 449 文件 `0 errors`（1 条基线既有 warning） | 既有预存 warning：`apps/desktop/src/features/skins/reef-surface.ts:8`（非空断言），WP-161 未修改 |
| 5 | 全量门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` 全绿 | 严格 TypeScript 校验 0 错误 |
| 6 | 全量门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 810 / 0 / 0` | 覆盖 Bot store/UI/shell/去重/同步及既有前端全套单测 |
| 7 | 全量门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约绑定 100% 同步 |
| 8 | 全量门禁：`cargo fmt` | `cargo fmt --all --check` | 通过 | 0 差异 | 全工作区格式一致 |
| 9 | 全量门禁：`cargo clippy` | `cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 警告 / 0 错误 | 包含 `bots_integration.rs` 在内的全工作区 target |
| 10 | 全量门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 841 / 0 / 26` | 26 项 `#[ignore]` 均为主动标注的真机 CLI/SSH/压测/Shell 实测用例（见 §5） |
| 11 | 全量门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 构建 `/tmp/braid-bots-target/debug/braid-desktop` 成功 | 前端 rolldown 1.30s + Tauri Rust 26.79s，0 构建失败 |

---

## 3. 「交接检查员（Handoff Inspector）」两次连续委托量化指标（对照 `06-bots-plan.md` §1 & §2）

| 指标 | Mock 界面 E2E（`e2e/bots.spec.ts`） | 真实 Rust 离线内核（`bots_integration.rs`） | 目标要求与判定 |
|---|---|---|---|
| 首次配置耗时（创建 Bot + 保存记忆） | **`1,357 ms`**（自动化 UI 流程从空态点击「新建 Bot」→ 预填模板 → 保存 → 记忆页保存 `MEMORY.md`） | 亚秒级（整条双委托 + 重启 + 跨项目隔离测试总耗时 `< 0.62 s`） | 已记录（注：手工人类操作耗时视输入速度而定，预填模板仅需 3 次点击） |
| 需人工复制各会话次数 | **`0`** | **`0`** | 达标（统一结构化结果、原会话跳转与带入记忆草稿，零手动复制） |
| 确认前创建的 Worker 数 | **`0`** | **`0`** | 达标（确认前仅协调 Step） |
| 委托 1 实际派发 Worker 数 | **`2`**（`codex` + `mock`） | **`2`**（脚本 `codex` + 真实 `MockProvider`，各自独立 Worktree 分支同锁 `base_commit`） | 达标 |
| 重复派发数（含快速双击 / 6 路并发确认 / 重启恢复） | **`0`**（快速双击仅触发 `botPlanConfirmCalls = 1`） | **`0`**（6 路并发确认各 Worker 启动计数均为 `1`；`NotLaunched` 与汇总前崩溃重启重发计数均为 `0`） | 达标（零重复派发） |
| 委托 1 验收与验证状态分离 | `status = accepted`、`acceptedAt != null`，`verificationStatus` 保持 `未验证` | `status = Accepted`、`accepted_at = Some(...)`，`verification_status = Unverified`、`has_verification_evidence = false` | 达标（零假验收） |
| 委托 2 记忆延续（重启/换协调模型后） | 切换协调器为 `Codex` 并刷新后，`memoryRevision` 保持一致，委托 1 报告未注入 | `shutdown()` 重开同一数据目录并切换协调器为 `codex / gpt-5.3-codex` 后，委托 2 提示词含 `memoryCanary` 且不含委托 1 `reportCanary` | 达标 |
| 跨项目记忆泄漏 | 第二项目 `erow-api` Bot 记忆为空（`""`），不含 `Braid` 记忆 | `repo_beta` Bot 提示词与记忆文件零出现 `repo_alpha` 的 `memoryCanary` 或 `reportCanary` | 达标（跨项目串用 = `0`） |
| 主工作目录写入次数（Bot 调度器） | N/A（Mock 不写磁盘） | **`0`**（主仓库未提交脏文件与 `docs/STATUS.md` 字节级不变；Worker 改动仅落在隔离 Worktree） | 达标 |

---

## 4. 升级、一致备份回退与残留 Worktree 清查演练（对照 `07-bots-design.md` §8）

由真实 Rust 集成测试 `upgrade_0008_to_0009_consistent_backup_rollback_drill_and_future_schema_guard` 完整演练并自动断言：

1. **构造真实 `0008` 历史库**：按顺序应用 `crates/braid-store/migrations/0001..0008.sql` 与 `fixtures/bots/integration/v0008-seed.sql`，包含 `ssh_hosts`、`workspaces`（本地 + 远端）、`tasks`（含 `TaskParent::Fork`）、`turns`、`events`、`search_documents`/`search_messages`（FTS5）、`settings`、`provider_configs`（含 `collab_workflows` JSON）、`scheduled_tasks` / `scheduled_task_runs`、`comparisons` / `comparison_tasks`，并在 WAL 模式写入最后一条 `wp161WalCanary` 事务以验证 WAL 检查点。
2. **迁移前关停与一致备份**：关闭连接后执行 `PRAGMA wal_checkpoint(TRUNCATE)` 核验 `busy == 0` 且 `PRAGMA integrity_check == ok`，再完整复制 `braid.db`（及存在的 `bots/` 目录）至 `backup-v8/`。
3. **升级至 `0009` 与全表无损核验**：通过真实 `Store::open_in` 与 `BraidCore` 打开升级至 `user_version = 9`，逐项核验工作区、SSH 主机、主任务/派生任务、轮次用量、事件流、FTS5 搜索（`wp161_v8_fts_canary_token`）、定时任务及运行记录、多 Agent 对比、协作流列表（`wf-v8-1`）与设置均零损坏。
4. **演练回退流程**：
   - 在 `v0009` 下创建 Bot、保存 `MEMORY.md` 并启动活动委托（生成真实独立 Git Worktree 与分支）；
   - 调用 `bot_stop_all` 停止活动回合（`requested = 1, unverified = 0`）并等待 Run 进入 `Cancelled`；
   - 通过 `bot_save(enabled = false)` 停用 Bot 阻止新派发；
   - 执行 `core.shutdown().await` 并完全释放 `Store`；
   - 先对升级后的 `v0009` 数据目录做 WAL 检查点并留存至 `archive-v9/`；
   - 清理 `-wal`/`-shm` 后还原 `backup-v8/`；
   - 直接用 SQLite 核验还原库：`user_version == 8`、`integrity_check == ok`、无 `bots`/`bot_runs`/`bot_steps`/`bot_audit` 表、历史工作区/任务/定时/对比/FTS5/WAL 金丝雀 100% 完整恢复。
5. **更高 Schema 保护**：将 `archive-v9` 副本置为 `user_version = 10` 后调用 `Store::open_in`，确认精准返回 `StoreError::FutureSchema { current: 10, supported: 9 }` 且数据库未被修改或损坏。
6. **残留 Worktree 核查与清理方式（关键验证结论）**：
   - **已实证**：SQLite 数据库还原**不会**回滚或删除已创建的独立 Git Worktree 与分支（还原后 `created_wt_path.exists() == true` 且 `git worktree list --porcelain` 仍列出该 Worktree）。
   - **清查与手工清理命令**（已在测试内对临时仓库实测通过，清理后仅余主仓库工作树）：
     ```bash
     # 1. 在目标 Git 项目根目录列出全部关联 Worktree（识别 braid/bot-* 残留）
     git worktree list --porcelain

     # 2. 确认无未保存改动后移除指定 Bot 残留 Worktree
     git worktree remove --force <worktree-path>

     # 3. 删除对应的 Bot 隔离分支（若不再需要审阅）
     git branch -D <braid/bot-...>

     # 4. 清理失效的 Git worktree 管理元数据
     git worktree prune
     ```
   - **本次测试仓库现状核查**：WP-161 全部 Rust 测试均使用 `tempfile::tempdir()` 并通过 `BraidCore::with_bot_runner_config(..., Some(tmp.path().join("worktrees")), ...)` 隔离 Worktree 根目录，测试结束后随临时目录自动清理；在主仓库运行 `git worktree list` 核实**零 Bot 测试残留 Worktree**（仅包含用户既有开发 worktree `Braid`、`Braid-bots-int`、`Braid-wp143..161`）。

---

## 5. 严格区分：实测层 vs 未验证真机范围

### 5.1 已完成实测范围
- **Layer A — Mock 桌面界面（Chromium / Playwright / Vitest）**：
  - 通过 `pnpm e2e bots` 在 `pnpm dev:web`（`mockApi`）下实测两次「交接检查员」委托、异常态、统一待办去重、`Y/A/N` 快捷键守卫、双语/深浅主题/720px 窄屏/桌面宽屏与既有视图回归（0 console errors、0 page errors、零横向溢出）。
- **Layer B — 真实 Rust 离线核心（Linux `x86_64`）**：
  - 真实 SQLite `0008 → 0009` 迁移与一致备份回退、真实 `MEMORY.md` 文件安全读写（含 Unix 软链接/硬链接/FIFO/权限测试）、真实临时 Git 仓库（含中文与空格路径）与多 Worktree 隔离、真实 `BraidCore` / `BotRunner` / `BotStepExecutor` / `SessionManager` / `WorktreeService` / `ApprovalBroker` / `QuestionBroker` / `AppState`（12 Tauri 命令对齐）、Unix 离线伪 `ssh` 传输脚本演练 `Git::over_ssh` 及远端断连核实、`braid-server` HTTP/WS/MCP 零越权回归。

### 5.2 未实测真机范围（禁止误标为已通过）
- **真实已登录外部 CLI Agent 真机运行**：`agy`、`codex`、`claude`、`opencode`、`pi` 等外部二进制与真实模型账号交互未在本轮离线环境执行；对应 `cargo test --workspace` 共 26 项 `#[ignore]` 用例（含 Bot 专项 3 项：`real_agent_cli_bot_step_manual_smoke`、`real_agent_cli_bot_runner_manual_smoke`、`real_cli_and_ssh_handoff_inspector_manual_smoke`）。人工真机复验命令：
  ```bash
  cargo test -p braid-core --test bots_integration real_cli_and_ssh_handoff_inspector_manual_smoke -- --ignored --nocapture
  ```
- **真实远端 OpenSSH 主机端到端运行**：未连接真实远端 SSH 服务器（仅通过离线伪 `ssh` 脚本与持久化事件覆盖 `Git::over_ssh` 与断连 `reconciling` 状态机）。
- **Windows 真机环境**：未在 Windows 10/11 实测 Tauri 桌面壳、Windows NTFS 重解析点（Junction）/只读原子替换、Windows OpenSSH Worktree 路径与 PowerShell 默认终端（代码层已实现 `FILE_ATTRIBUTE_REPARSE_POINT` 校验、保留设备名拦截与 `\\?\` 路径规范化）。
- **macOS 真机环境**：未在 macOS 实测桌面壳与文件锁行为。
- **真实桌面 Tauri WebView IPC 闭环**：`pnpm e2e bots` 走 `mockApi`，Rust 端通过 `commands::bots::tests` 校验了 12 命令注册与参数键对齐及 `AppState` 闭环，但未在真机图形界面启动 `braid-desktop` 窗口进行人工点测。

---

## 6. 脱敏验收截图清单（`docs/handoff/assets/wp161-*.png`）

全部 7 张截图均由 `pnpm e2e bots` 在无敏感数据环境中生成并经逐张视觉核验，全部满足 0 console errors、0 page errors 与 `scrollWidth <= innerWidth`：

| 截图路径 | 视口 / 主题 / 语言 | 核验内容 |
|---|---|---|
| [wp161-01-desktop-dark-zh-plan-confirm.png](../handoff/assets/wp161-01-desktop-dark-zh-plan-confirm.png) | `1440×900` · 深色 · 中文 | 待确认执行计划卡（确认前 0 Worker 提示、已编辑 1 项对比、已提交基线提示、发送目标披露） |
| [wp161-02-desktop-dark-zh-inbox-dedup.png](../handoff/assets/wp161-02-desktop-dark-zh-inbox-dedup.png) | `1440×900` · 深色 · 中文 | 统一待办收件箱严格去重（标题栏 `3 待处理` === 导轨 `3` === `需介入 3` === 列表 3 条，Bot 审批与问卷各仅 1 条并带 `Bot · 交接检查员` 徽标）+ `BotStopAllBar` 作用范围声明 |
| [wp161-03-desktop-light-zh-task-return-diff.png](../handoff/assets/wp161-03-desktop-light-zh-task-return-diff.png) | `1440×900` · 浅色 · 中文 | 从 Bot Run 跳转原会话：顶部 `<BotReturnBanner />`（「在原会话继续不计入本 Run」+「查看 Diff」+「返回原 Bot Run」）与右侧「变更」面板展示统一 Diff（`docs/handoff/check-notes.md +2 −0`） |
| [wp161-04-desktop-light-en-accepted-memory.png](../handoff/assets/wp161-04-desktop-light-en-accepted-memory.png) | `1440×900` · 浅色 · 英文 | 英文浅色界面：双项目 Bot 列表（`交接检查员` + `另一项目审查员`）、已验收 Run（`Accepted`）、原会话接管说明与切换协调器后接收方（`codex`） |
| [wp161-05-narrow-720-dark-zh.png](../handoff/assets/wp161-05-narrow-720-dark-zh.png) | `720×560` · 深色 · 中文 | 720px 窄屏深色中文 Bot 工作区自适应排版，零横向溢出（`scrollWidth <= 720`） |
| [wp161-06-narrow-720-light-en.png](../handoff/assets/wp161-06-narrow-720-light-en.png) | `720×560` · 浅色 · 英文 | 720px 窄屏浅色英文 Bot 工作区自适应排版，零横向溢出（`scrollWidth <= 720`） |
| [wp161-07-desktop-dark-zh-abnormal-states.png](../handoff/assets/wp161-07-desktop-dark-zh-abnormal-states.png) | `1440×900` · 深色 · 中文 | 异常态核验：MaxTokens 截断重开入口 + `待核实`（`reconciling`）红色警告横幅（「当前无法证实远端或子进程已退出，不会假报已停止，也不会隐式重发」）+ 执行槽占用提示 |

---

## 7. v0.9.0 发布门槛 B1–B6 逐项判定结论

| 门槛 | 验收要求 | 判定 | 核心证据 | 遗留限制 / 说明 |
|---|---|---|---|---|
| **B1** | 创建、编辑、停用、归档、恢复；重启换模型后记忆可追溯，跨项目串用为零 | **通过（离线核验）** | `bots_integration::handoff_inspector_two_delegations_real_core_restart_and_project_isolation`、`e2e/bots.spec.ts` Test 1、`bots_store` (13/13)、`bot_context` (15/15)、`bot_runner` (4/4) | Windows NTFS 重解析点真机未实测（已有代码防御） |
| **B2** | 直接答复走一个 Task；计划可编辑，确认前零 Worker，双击、并发请求和重启后每项最多创建一个 Task | **通过（离线核验）** | `bots_integration::concurrency_idempotency_recovery_restart_and_budget_matrix`（6 路并发确认、`requestId` 幂等/冲突、`NotLaunched` 0 重发、汇总前崩溃补读 0 重发）、`e2e/bots.spec.ts` Test 1（双击 `botPlanConfirmCalls === 1`） | 零重复派发 |
| **B3** | 两个不同 Provider 分离 Worktree，主目录不被 Bot 调度器写入；问卷、审批、异常、取消和部分完成均可定位，用户验收单独记录 | **通过（离线核验）** | `bots_integration::handoff_inspector_two_delegations_real_core_restart_and_project_isolation`（`codex` + 真实 `MockProvider` 双隔离 Worktree，主目录零写入，问卷不阻塞兄弟，接管不覆写，`Unverified` 独立于 `Accepted`）、`bot_execution` (7/7)、`bot_execution_ssh` (2/2)、`e2e/bots.spec.ts` Test 1–2 | 真实外部 CLI 与真实 SSH 服务器待真机补验 |
| **B4** | 过期计划、无效主机、越权、超限、恶意记忆路径和畸形计划均有反例；停止全部只取消 Bot 托管的活动回合，不影响普通任务 | **通过（离线核验）** | `bots_integration::security_memory_clear_secrets_adversarial_negatives_and_stop_all_isolation`、`bots_integration::concurrency_idempotency_recovery_restart_and_budget_matrix`、`bot_context`（全部 24 组 WP-154 反例 + 密钥零泄露）、`e2e/bots.spec.ts` Test 2 | 零越权、审计零原文泄露 |
| **B5** | 720px 窄窗、宽屏、暗亮、双语、键盘和读屏标签走查；待办不重复，原会话、定时任务、协作、移动网关回归 | **通过（离线核验）** | `e2e/bots.spec.ts`（3/3，7 张截图覆盖全组合，零溢出，统一待办严格去重、`Y/A/N` 不误批计划）、`bots_integration::existing_features_cli_mcp_and_remote_gateway_regression_guard`、`cargo test -p braid-server` (29/29)、WP-157/160 键盘与 a11y 测试 | 移动 App 真机配对不在 v0.9.0 变更范围（网关零新增路由） |
| **B6** | 旧库升级和备份还原、离线端到端与完整检查通过；给出本机和 SSH 的实测或明确未验证范围，发布声明与证据一致 | **通过（离线核验；带真机补验前置条件）** | `bots_integration::upgrade_0008_to_0009_consistent_backup_rollback_drill_and_future_schema_guard`、`pnpm e2e bots` (3/3)、`cargo test -p braid-core --test bots_integration` (5/5 + 1 `#[ignore]`)、`cargo test -p braid-server` (29/29)、`pnpm check` 全绿（Vitest 810/810，Rust 841/841） | 本报告 §5.2 已明列未实测真机范围，绝不将模拟结果写作真机证据 |

---

## 8. 缺陷检查与最终发布建议

- **产品实现缺陷**：本轮全链路集成联调、对抗矩阵与回归核验**未发现阻断性产品实现缺陷**（0 重复派发、0 越权执行、0 静默写入长期记忆、0 数据丢失、0 假验收、0 console/page error、0 回归失败）。
- **最终发布结论**：
  - **对 WP-154–WP-161 集成合入 `main`**：**建议通过（就绪）**——B1–B6 全部自动化门槛与全量 `pnpm check` 均绿，变更边界清晰。
  - **对 v0.9.0 正式对外发版（打 Tag / 发布安装包）**：**暂缓至完成真机冒烟补验（或按明确平台范围发布）**——在正式公开发布 v0.9.0 前，建议由发布者在真实桌面环境（含 Windows 主力平台 + 至少 1 台真实已登录本机 CLI 如 `agy`/`codex` + 如有条件配 1 台真实 OpenSSH 主机）执行一次 `braid-desktop` 手工冒烟与 `real_cli_and_ssh_handoff_inspector_manual_smoke`，确认真实 WebView IPC、Windows 路径/重解析点与外接 CLI 行为符合预期后再正式挂签发版；并在发布说明中与实测证据严格对齐。

---

## 9. v0.9.0 审核缺陷修复复验（WP-162A / WP-162 – WP-165）

> **范围声明**：本节记录对 Astra 独立审核（基线 `5e92fde`）指出的 8 项缺陷（6 项实机复现缺陷 + 2 项代码确认缺陷）在集成 WP-162A、WP-162、WP-163、WP-164 后的全量回归固化与复验结果。仍严格区分 **(A) Mock 浏览器 E2E（`mockApi` / `pnpm dev:web`）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。

### 9.1 修复复验基线与环境

| 项 | 值 |
|---|---|
| 验收与回归固化工作包 | WP-165（集成回归、真实异步 Mock E2E 与 Astra 审核 8 项缺陷全量复验） |
| 集成基线 SHA | `b2d7aed99544e3c1a20a63bceb15f482c2f6324e`（`bots/v0.9.0-fix-integration`，已合入 WP-162A / WP-162 / WP-163 / WP-164 全部修复） |
| 验证分支 | `wp/165-bot-fix-verification` |
| 复验日期 | 2026-12-29 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` / `python3 sqlite3 3.45.1` |
| 构建缓存配置 | `CARGO_TARGET_DIR=/tmp/braid-bots-fix-target`、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`（worktree 内零独立 `target/` 目录） |
| 契约版本 | `v1.67`（纯兼容追加第 13 条命令 `bot_run_reconcile` 与 `BotReconcileAction` / `BotRunReconcileInput`，未改动 `BotReasonCode` 与 `BotAuditAction`） |

### 9.2 Astra 审核 8 项缺陷逐条复验对照表（BUG-01 ～ BUG-08）

| 缺陷编号 | 级别 | 归属修复包 | 审核复现/修复前问题 | 修复后实测行为 | 永久自动化回归测试名 | 验收截图 / 证据 |
|---|---|---|---|---|---|---|
| **BUG-01** | P0 | WP-162A + WP-162 | 真实命令先返回 `planning` 且初始 `selectedBotRunId === null` 时，无事件纯轮询场景下 6.7s 后 `botRunGet` 仍为 `0` 次，聊天页永久卡在 `planning` 不显示 `.bots-plan-card` | 从空态新建 Bot 发起 `[mock:async-plan] [mock:silent-async]` 先渲染 `planning`，无需手动刷新即由纯轮询自动调用 `botRunGet` 并呈现 `.bots-plan-card`；确认 `[mock:async-exec]` 执行中切往设置页与聊天页再返回 Bots，终态 `review` 准确同步且停止轮询 | `e2e/bots.spec.ts` → `BUG-01 真实异步无事件纯轮询自动呈现计划卡与执行中切换视图终态同步`；Vitest：`bots.test.tsx` (`BUG-01: async [mock:async-plan] & [mock:async-exec] ...`)、`sync.test.ts`、`stores/bots.test.ts`、`bot-shell.test.tsx` | [wp165-01-async-plan-auto-sync.png](../handoff/assets/wp165-01-async-plan-auto-sync.png) |
| **BUG-02** | P0 | WP-164（+ WP-163 兜底） | 模拟密钥 `sk-ant-api03-CANARYSECRET998877665544332211` 在助手回复落盘 `bot_steps.summary` 与 Provider `TurnError` 经 `bot_run_get` 返回前端均出现明文泄露 | 统一脱敏入口覆盖 `sk-*` 与通用 `api_key=...` 赋值；先脱敏再截断，直接查询 SQLite `braid.db` 的 `bot_steps`、`bot_runs`、`bot_audit` 原始列及 `bot_run_get` / `bot_run_list` / `bot_list` IPC 返回体全链路零模拟密钥原文，统一落盘占位符 `[已脱敏：检测到疑似密钥片段]` | `bots_integration.rs` → `wp165_bug02_secret_zero_leakage_across_raw_sqlite_and_ipc`；`bot_execution.rs` (`bug02_assistant_reply_and_coordinator_plan_secrets_never_persist_to_sqlite`, `bug02_provider_turn_error_and_bot_execution_error_redact_secrets_in_sqlite_and_ipc`)；`bot_runner::aggregate` 3 项单测；`bot_context` 脱敏单测 | 真实 SQLite `SELECT *` + IPC JSON 双层零泄露断言通过 |
| **BUG-03** | P0 | WP-163 | `max_parallel = 1` 时 Worker 1 超时且忽略取消进入 `Reconciling` 后释放了并发信号量，导致启动第 2 个 Worker（`launches = 2`），突破并发上限 | Worker 1 返回 `NeedsReconciliation` 时执行 `permit.forget()` 保留并发容量，通过 `halt_tx(ReconciliationPending)` 原子阻断剩余未启动 Worker 为 `Blocked(ReconciliationPending)` 并释放其未用步数预留；实测 `launches == 1`、`W1 = Reconciling(StopUnverified)`、`W2 = Blocked(ReconciliationPending)`、`steps_used == 2` | `bots_integration.rs` → `wp165_bug03_max_parallel_cap_holds_when_worker_times_out_unverified`；`bot_runner_recovery.rs` → `wp163_bug03_worker_timeout_unverified_never_exceeds_max_parallel` | 真实核心 + `step_timeout_override` 实测 `launches == 1` |
| **BUG-04** | P1 | WP-162A + WP-162 + WP-163 | SSH 断连或未证实停止进入 `Reconciling` 后，重复 `bot_run_cancel` 保持 `Reconciling` 且新委托报 `ActiveRunExists`，缺少人工核实解除占槽路径导致 Bot 永久锁死 | 契约 `v1.67` 新增第 13 条命令 `bot_run_reconcile(reprobe \| confirmStopped)` 并接入桌面端 `AppState` 与 `<BotReconcileBanner />`：重复取消继续保活不绕过、`Reprobe` 未证实时递增 `revision` 并提示反馈、补齐终态后自动结算释放、`ConfirmStopped` 弹出显式风险确认弹窗（声明不终止孤儿远端进程且不自动清理 Worktree）后保留已完成步结为 `Partial`/`Interrupted`、写脱敏审计、立即释放槽位并可发起新委托 | `bots_integration.rs` → `wp165_bug04_ssh_reconciling_manual_verify_and_reprobe_recovery_loop`；`e2e/bots.spec.ts` → `BUG-04 人工核实解除 Reconciling 占槽闭环与重新核实自动结算`；`bot_runner_recovery.rs` (`wp163_bug04_...`)；`bots_store.rs`；`braid-desktop` (`all_13_frozen_bot_commands_...`、`desktop_app_state_drives_all_13_bot_commands_...`)；`bots.test.tsx` (`BUG-04 UI`) | [wp165-02-reconciling-banner-reprobe.png](../handoff/assets/wp165-02-reconciling-banner-reprobe.png)、[wp165-03-reconcile-confirm-dialog.png](../handoff/assets/wp165-03-reconcile-confirm-dialog.png) |
| **BUG-05** | P1 | WP-163 | 3 个串行 Worker 执行时删除首个活动 Task，调度器未中止后续步骤，继续启动 W2、W3（`launches = 3`） | 在释放并发槽前触发 `halt_tx(TaskDeleted / TaskTakenOver)` 并原子调用 `block_unstarted_steps` 将未启动的 `Reserved` 步骤标记为 `Blocked` 并释放未用步数预留，保留已完成步结果；实测删 Task 与原会话接管均严格 `launches == 1`、`W2/W3 = Blocked`、`steps_used == 2` | `bots_integration.rs` → `wp165_bug05_deleting_active_worker_task_or_takeover_halts_remaining_workers`；`bot_runner.rs` → `wp163_bug05_delete_and_takeover_halt_unstarted_workers_and_bug06_partial_cancel` | 真实核心 3 串行 Worker 实测 `launches == 1` |
| **BUG-06** | P1 | WP-163 | 协调步骤或尾步已 `Completed` 但尚未 `finalize_run` / `record_plan_draft` 时收到 `bot_run_cancel`，结果被误覆写为 `Cancelled` 丢失已完成产出 | `request_run_cancel_in` 识别已全部终态步骤返回 `already_finished: true` 而不改状态，由 `settle_already_finished_run` 在 `run_settle_locks` 保护下按真实结果收尾为 `Review` 或解析草稿进入 `AwaitingPlan`；存在已完成步且取消未启动步时结为 `Partial` | `bots_integration.rs` → `wp165_bug06_late_cancel_before_finalize_preserves_completed_results`；`bot_runner_recovery.rs` → `wp163_bug06_late_cancel_after_step_completed_before_finalize_preserves_outcome`；`bot_runner.rs` Part D；`bots_store.rs` | 真实核心故障钩子注入汇总前取消，保留 `Review`/`AwaitingPlan` |
| **BUG-07** | P1（代码确认） | WP-164 | 非 Unix（Windows）平台记忆文件硬链接计数与文件身份校验为占位 stub，缺少 NTFS 硬链接 / 重解析点句柄级校验与 TOCTOU 防护 | 引入跨平台 `FileIdentity`（Unix `dev/ino` + Windows `volume_serial/index_high/index_low`），在 `#[cfg(windows)]` 下使用 `FILE_FLAG_OPEN_REPARSE_POINT` + `GetFileInformationByHandle` 校验重解析点、目录/设备、`nNumberOfLinks > 1` 与替换前身份一致；非 Unix/Windows 平台默认 fail-closed；Linux 下通过纯判定逻辑单测与 Unix 同内容换 inode TOCTOU 拒绝测试覆盖 | `braid-core` 单元/集成测试：`bot_context::memory::tests::file_identity_matches_unix_and_windows_variants_strictly`、`windows_handle_info_validation_detects_reparse_points_hardlinks_and_non_regular_files`、`pre_replace_recheck_rejects_toctou_identity_swap_even_with_identical_content`、`bot_context_sanitize_secret_text_and_generic_assignments_and_file_identity` | Linux 自动化逻辑与 TOCTOU 覆盖通过；`windows-sys-0.61.2` 签名已静态核对；**Windows 真机编译与 NTFS 实测仍属未验证范围（见 §9.5）** |
| **BUG-08** | P2（代码确认） | WP-162 | (a) `BotChatTab` 硬编码 `.slice(0, 6)` 截断更早历史；(b) 过期 `runsById` 缓存导致轮询不停；(c) 高频流式增量事件触发 `botList` 风暴 | (a) 移除 6 条截断并以并发上限 4 按需加载全部已分页历史，未就绪展示占位卡；(b) `selectHasActiveBotRuns` 以权威 `summaries` 为准，Run 结束后轮询立即清零；(c) `sync.ts` 仅监听里程碑事件白名单 + `seq` 缺口，50 条高频 delta 触发 `0` 次 `botList` | `e2e/bots.spec.ts` → `BUG-08 历史分页完整加载并渲染全部更早条目（不被 6 条截断）`（23 条跨 2 页完整渲染）；Vitest：`bots.test.tsx` (`BUG-08a`)、`sync.test.ts` (`BUG-01 & BUG-08b`, `BUG-08c`) | 真实浏览器 23 条历史全渲染 + Vitest 50 条流式事件 `0` 次 `botList` |

### 9.3 修复复验全量命令与门禁实测数据

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | Mock 浏览器 E2E（Chromium） | `pnpm e2e bots` | 通过 | `6 / 0 / 0` | 1.4m（原有 WP-161 3 项 + 新增 WP-165 3 项）；0 console errors、0 page errors、零横向溢出、退出后零残留 `vite`/`playwright` 进程 |
| 2 | 真实 Rust 离线核心综合集成回归 | `cargo test -p braid-core --test bots_integration -- --nocapture` | 通过 | `10 / 0 / 1` | 0.94s（原有 WP-161 5 项 + 新增 WP-165 5 项）；1 项 `#[ignore]` 为真机外部 CLI/SSH 手工冒烟 |
| 3 | Tauri 桌面端 13 条命令与 `AppState` | `cargo test -p braid-desktop` | 通过 | `29 / 0 / 0` | 5.70s（含 13 条冻结 Bot 命令映射与 `AppState` 端到端闭环验证） |
| 4 | 远控网关与 CLI/MCP 回归 | `cargo test -p braid-server` | 通过 | `29 / 0 / 0` | 单元 19 + `gateway_e2e` 10；零新增 Bot 管理路由/工具 |
| 5 | 全仓门禁：`pnpm check`（总退出码 `0`） | `pnpm check` | 通过 | 全绿（3m11s） | `biome ci .`（450 文件 0 errors，1 条既有 `reef-surface.ts:8` warning）、`pnpm typecheck`（`protocol-ts` 77ms + `desktop` 1.2s）、Vitest（`97 文件 822 / 0 / 0`，51.86s）、`check:types`（`up to date`）、`cargo fmt --all --check`（0 差异）、`cargo clippy --workspace --all-targets -- -D warnings`（0 警告）、`cargo test --workspace`（`77 套件 863 / 0 / 26`）、`pnpm build --debug`（前端 1.11s + Rust 11.72s，产物 `/tmp/braid-bots-fix-target/debug/braid-desktop`） |

### 9.4 修复复验脱敏截图清单（`docs/handoff/assets/wp165-*.png`）

全部 3 张截图均由 `pnpm e2e bots` 在 `1440×900` 深色中文视口下生成并经人工视觉核验（0 console errors、0 page errors、零横向溢出、零敏感数据）：

| 截图路径 | 对应缺陷 | 核验内容 |
|---|---|---|
| [wp165-01-async-plan-auto-sync.png](../handoff/assets/wp165-01-async-plan-auto-sync.png) | BUG-01 | 从空态新建 Bot 发送 `[mock:async-plan] [mock:silent-async]` 后，无任务事件、未点击刷新，纯轮询自动拉取并渲染 `.bots-plan-card`（「待确认执行计划」+ 确认前 0 Worker 提示 + 占槽提示） |
| [wp165-02-reconciling-banner-reprobe.png](../handoff/assets/wp165-02-reconciling-banner-reprobe.png) | BUG-04 | `[mock:unverified-stop]` 取消进入 `Reconciling` 后点击「重新核实状态」：保留红色 `<BotReconcileBanner />`、展示内联核实未证实反馈与 Toast、展示「重新核实状态 / 打开关联会话 / 确认已停止并释放槽位」三操作并锁定输入框 |
| [wp165-03-reconcile-confirm-dialog.png](../handoff/assets/wp165-03-reconcile-confirm-dialog.png) | BUG-04 | 点击「确认已停止并释放槽位」后弹出的显式风险确认对话框：明确声明「不会终止孤儿远端进程」「不会自动清理独立 Git Worktree」，列出受影响独立 Worktree 路径，并提供「取消 / 确认释放槽位」显式动作 |

### 9.5 未验证真机范围声明（继续诚实保留）

本轮修复与 WP-165 全量复验运行在 Linux `x86_64` 离线测试环境，以下真机范围**尚未实测**，发布前仍须诚实声明并按需补验：
1. **Windows 真机编译与 NTFS 实测（BUG-07 重点）**：本机未安装 `x86_64-pc-windows-gnu` / MSVC 交叉编译工具链，亦未在真实 Windows 10/11 主机上编译 `#[cfg(windows)]` 路径的 `GetFileInformationByHandle` 调用或实测 NTFS 硬链接（`mklink /H`）与目录联接/重解析点（`mklink /J` / `mklink /D`）拒绝行为（仅完成了 `windows-sys-0.61.2` 源码签名核对与平台无关判定逻辑单测）。
2. **真实已登录外部 CLI Agent 真机执行**：未在真实登录账号下运行 `agy`、`codex`、`claude`、`opencode`、`pi` 等外部 CLI 进程（`cargo test --workspace` 中 26 项 `#[ignore]` 用例保持跳过）。
3. **真实远端 OpenSSH 主机端到端执行**：未连接真实远端 OpenSSH 服务器验证真实网络中断、远端孤儿进程核查与 `bot_run_reconcile` 人工确认恢复。
4. **macOS 真机与真实桌面 Tauri WebView 图形界面点测**：`pnpm e2e bots` 运行于 Chromium + `mockApi`（`pnpm dev:web`），尚未在真机桌面窗口内执行真实 WebView ↔ Tauri IPC 人工点测。

### 9.6 本轮缺陷修复复验结论

- **Astra 审核 8 项缺陷闭环状态**：BUG-01 ～ BUG-08 已全部在对应工作包修复并在 WP-165 建立永久自动化回归覆盖，未发现新增回归或修复遗漏；全仓 `pnpm check` 与 4 组专项回归均 100% 通过。
- **合并与发布建议**：
  - **合入主干**：具备合入条件（待人工审阅后由合并者处理）。
  - **v0.9.0 正式发版前**：建议在 Windows 真机（重点验证 BUG-07 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点测试 + 真实 Tauri WebView 启动）及真实本机 CLI / 可选 OpenSSH 环境下补跑一次真机冒烟后再打 Tag 发版。

---

## 10. v0.9.0 复审 5 项缺陷修复复验（WP-166 – WP-168）

> **范围声明**：本节记录对 Astra 复审（基线 `27e716f`，含复现补丁 3 项 Rust P1 与 2 项前端 P2）在集成 WP-166 与 WP-167 修复后的永久集成回归固化与全量复验结果。仍严格区分 **(A) Mock 浏览器 E2E（`mockApi` / `pnpm dev:web`）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复现补丁 `repro.patch` 仅用于只读核对 5 项断言，未合入仓库。

### 10.1 复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 验收与回归固化工作包 | WP-168（复审 5 项缺陷永久集成回归、复现补丁核验与全量验收报告更新） |
| 集成基线 SHA | `40abfe4ee17e7aca55a6df18ec9547fe95892677`（`bots/v0.9.0-recheck-integration`，已合入 WP-166 与 WP-167 全部修复） |
| 验证分支 | `wp/168-bot-recheck-regression` |
| 复验日期 | 2026-12-29 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` / `python3 sqlite3 3.45.1` |
| 构建缓存配置 | `CARGO_TARGET_DIR=/tmp/braid-bots-recheck-target`、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`（worktree 内零独立 `target/` 目录） |
| 契约版本 | `v1.67`（未发生任何契约变更） |

### 10.2 Astra 复审 5 项缺陷逐条复验对照表（P1-01 ～ P2-02）

| 缺陷编号 | 级别 | 归属修复包 | 复审复现问题（对照 `repro.patch`） | 修复后复验结果 | 永久自动化回归测试名 | 验收截图 / 证据 |
|---|---|---|---|---|---|---|
| **P1-01** | P1 | WP-166 | `review_alive`：`maxParallel = 1` 且本地 `HoldUntilReleased` Worker 仍在运行时进入 `Reconciling`，调用 `ConfirmStopped` 未探测本地存活回合即释放槽位，导致二次 `bot_run_start` 启动第 2 个 Worker（`launches == 2`），突破并发上限 | **通过**：`ConfirmStopped` Phase 1 探测到 `StillRunning` 立即返回 `conflict [stopUnverified]`，Run 保持 `Reconciling` 且 `revision` 不变、槽位继续占槽；二次 `bot_run_start` 被 `conflict [activeRunExists]` 拒绝、累计启动数严格为 `1`；待释放本地 Worker 退出且 `is_managed_turn_active` 转为非活动态后再核实释放槽位，二次委托方可启动 | `bots_integration.rs` → `wp168_p1_01_live_local_worker_reconcile_confirm_stopped_rejects_and_protects_max_parallel`、`wp165_bug03_max_parallel_cap_holds_when_worker_times_out_unverified`；`bot_runner_recovery.rs` → `wp166_p1_01_confirm_stopped_rejects_still_running_local_worker_and_preserves_max_parallel`、`wp163_bug03_worker_timeout_unverified_never_exceeds_max_parallel` | 真实 SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库实测 `launches == 1` |
| **P1-02** | P1 | WP-166 | `review_confirm`：SSH 断连进入 `Reconciling` 后补入完整助手答复、Token 用量与 `TurnCompleted`，调用 `ConfirmStopped` 将已到达的完成证据覆写为 `Interrupted` | **通过**：Phase 2 先补结算所有已持久化终态步骤并清除瞬态错误，零真正未核实步骤时单步结为 `Review (Succeeded)` 且完整保留答复与 `TokenUsage`（零 `RunInterrupted` 审计）；双 Worker（W1 补回完成 + W2 仍真正未核实）调用 `ConfirmStopped` 保留 W1 `Completed`（答复与用量完整）并结为 `Partial`（仅 W2 标为 `Interrupted`） | `bots_integration.rs` → `wp168_p1_02_ssh_reconciling_confirm_stopped_preserves_arrived_completion_and_dual_worker_partial`；`bot_runner_recovery.rs` → `wp166_p1_02_confirm_stopped_preserves_arrived_completion_evidence_over_interrupted`；`bots_store.rs` → `wp166_store_reconciling_plan_draft_and_completed_error_cleanup` | 真实核心 + SQLite 原始事件流与审计表断言通过 |
| **P1-03** | P1 | WP-166 | `review_plan`：`Plan` 模式协调器 SSH 断连进入 `Reconciling` 后补入非法计划 JSON（`"not-valid-plan-json"`），调用 `Reprobe` 未执行计划解析而误结为 `Review (Succeeded)` | **通过**：重启恢复 / `Reprobe` / `ConfirmStopped` 三条路径统一复用 `settle_reconciled_run` + `parse_coordinator_plan`；补入非法计划 JSON 在 `Reprobe` 与 `ConfirmStopped` 下均结为 `Failed(PlanParseFailed)`、`plan == None`、`bot_run_accept` 返回 `conflict` 并写入 `PlanRejected + RunReconciled` 审计；补入合法计划 JSON（含超 2 KiB 未截断正文）经 `Reprobe` 转为 `AwaitingPlan`（0 Worker，待用户显式确认） | `bots_integration.rs` → `wp168_p1_03_plan_mode_ssh_reconciling_validates_plan_json_on_reprobe_and_confirm_stopped`；`bot_runner_recovery.rs` → `wp166_p1_03_plan_mode_reprobe_and_confirm_stopped_validate_plan_json`；`bots_store.rs` → `wp166_store_reconciling_plan_draft_and_completed_error_cleanup` | 真实核心覆盖非法 JSON、含密钥计划与 >2 KiB 合法计划全路径通过 |
| **P2-01** | P2 | WP-167 | `review transient detail failure`：终态轮询时 `botRunGet` 暂时失败（1 秒后恢复），活动轮询停止后卡片详情永久停留在 `executing` 无法追平至 `review` | **通过**：独立于活动轮询的有限次指数退避详情重试器（`1s → 2s → 4s → 8s → 16s`，最多 5 次）在短暂失败场景自动追平至 `review` 且零额外 `botList` 调用、绝不复活活动轮询；持续故障耗尽 5 次后彻底停表（静置 2.5s 零请求），在卡片展示 `bot-run-stale-detail-banner` 与「重试刷新详情」按钮，点击后恢复为 `review` | `e2e/bots.spec.ts` → `P2-01 终态详情短暂失败后通过有限次指数退避自动恢复至 review（零额外 botList 轮询）`、`P2-01 终态详情重试耗尽后停表展示 stale-detail-banner 并点击「重试刷新详情」按钮恢复`；Vitest：`sync.test.ts` (`WP-167 P2-01 ...` ×2)、`stores/bots.test.ts` (`WP-167 P2-01`)、`bots.test.tsx` (`WP-167 P2-01 UI`) | [wp168-01-stale-detail-banner-exhausted.png](../handoff/assets/wp168-01-stale-detail-banner-exhausted.png) |
| **P2-02** | P2 | WP-167 | `review memory revision`：先打开记忆页加载 `MEMORY.md`，外部修改记忆触发 `memoryConflict` 后点击聊天页冲突刷新，重发仍携带旧版 `expectedMemoryRevision` | **通过**：未打开记忆页时 `botMemoryGet` 保持 0 次调用；先打开记忆页并键入未保存草稿后遭遇外部修改触发 `memoryConflict`，点击聊天页「刷新配置与记忆」并重新提交携带最新 `expectedMemoryRevision` 成功完成委托，切回记忆页核验未保存草稿 100% 完好且展示外部修改冲突面板与最新 12 位版本号 | `e2e/bots.spec.ts` → `P2-02 打开记忆页并保留未保存草稿时遭遇外部修改冲突，聊天页冲突刷新后提交成功且草稿不丢失`；Vitest：`stores/bots.test.ts` (`WP-167 P2-02`)、`bots.test.tsx` (`WP-167 P2-02 (review memory revision)`) | [wp168-02-memory-conflict-draft-preserved.png](../handoff/assets/wp168-02-memory-conflict-draft-preserved.png) |

### 10.3 复审复验全量命令与门禁实测数据

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | Mock 浏览器 E2E（Chromium） | `pnpm e2e bots` | 通过 | `9 / 0 / 0` | 2.1m（原有 WP-161 3 项 + WP-165 3 项 + 新增 WP-168 3 项）；0 console errors、0 page errors、零横向溢出、退出后零残留 `vite`/`playwright`/`chromium` 进程；同时在 `e2e/bots.spec.ts` 内规避了 Playwright `{ times: 1 }` 在模块扇出时的 `Fetch.disable` 偶发挂起竞态 |
| 2 | 真实 Rust 离线核心综合集成回归 | `cargo test -p braid-core --test bots_integration -- --nocapture` | 通过 | `13 / 0 / 1` | 1.57s（原有 10 项 + 新增 WP-168 P1-01/P1-02/P1-03 3 项）；1 项 `#[ignore]` 为真机外部 CLI/SSH 手工冒烟 |
| 3 | 真实 Rust 恢复与防重发专项 | `cargo test -p braid-core --test bot_runner_recovery` | 通过 | `12 / 0 / 1` | 1.39s（含 WP-166 P1-01/P1-02/P1-03 3 项专项回归）；1 项 `#[ignore]` 为真机外部 CLI 冒烟 |
| 4 | Tauri 桌面端 13 条命令与 `AppState` | `cargo test -p braid-desktop` | 通过 | `29 / 0 / 0` | 全绿，13 条冻结 Bot 命令与 `AppState` 闭环无回归 |
| 5 | 远控网关与 CLI/MCP 回归 | `cargo test -p braid-server` | 通过 | `29 / 0 / 0` | 单元 19 + `gateway_e2e` 10；零新增 Bot 管理路由/工具 |
| 6 | 全仓门禁：`pnpm check`（总退出码 `0`） | `pnpm check` | 通过 | 全绿（3m9s） | `biome ci .`（450 文件 0 errors，1 条既有 `reef-surface.ts:8` warning）、`pnpm typecheck`（`protocol-ts` 77ms + `desktop` 1.2s）、Vitest（`97 文件 828 / 0 / 0`，47.67s）、`check:types`（`up to date`）、`cargo fmt --all --check`（0 差异）、`cargo clippy --workspace --all-targets -- -D warnings`（0 警告）、`cargo test --workspace`（`77 套件 870 / 0 / 26`）、`pnpm build --debug`（前端 1.54s + Rust 12.03s，产物 `/tmp/braid-bots-recheck-target/debug/braid-desktop`） |

### 10.4 复审复验脱敏截图清单（`docs/handoff/assets/wp168-*.png`）

全部 2 张截图均由 `pnpm e2e bots` 在 `1440×900` 深色中文视口下生成并经逐张视觉核验（0 console errors、0 page errors、零横向溢出、零敏感数据；历史 `wp161-*.png` / `wp165-*.png` 保持字节级未改动）：

| 截图路径 | 对应缺陷 | 核验内容 |
|---|---|---|
| [wp168-01-stale-detail-banner-exhausted.png](../handoff/assets/wp168-01-stale-detail-banner-exhausted.png) | P2-01 | 终态 `botRunGet` 持续失败并走完 5 步真实指数退避（`1s→2s→4s→8s→16s`）停表后：左侧摘要与头部准确显示「待审阅」，滞后卡片内展示红色 `bot-run-stale-detail-banner` 告警条与「重试刷新详情」显式恢复按钮 |
| [wp168-02-memory-conflict-draft-preserved.png](../handoff/assets/wp168-02-memory-conflict-draft-preserved.png) | P2-02 | 打开记忆页键入未保存草稿、外部修改 `MEMORY.md` 触发 `memoryConflict` 并经聊天页「刷新配置与记忆」成功发起新委托后切回记忆页：顶部版本号已更新至外部最新 12 位 revision、展示「有未保存更改」徽标与「检测到记忆外部修改冲突（已保留你的草稿）」面板，编辑器内未保存草稿完整保留 |

### 10.5 未验证真机范围声明（继续诚实保留）

本轮复审修复与 WP-168 全量复验仍运行在 Linux `x86_64` 离线测试环境，以下真机范围**仍属未实测范围**，发布前须继续诚实披露并按需补验：
1. **Windows 真机环境（重点：BUG-07）**：未在真实 Windows 10/11 主机上编译 `#[cfg(windows)]` 路径的 `GetFileInformationByHandle` 调用或实测 NTFS 硬链接（`mklink /H`）与重解析点/目录联接（`mklink /J` / `mklink /D`）拦截、Tauri 桌面壳启动与路径兼容。
2. **真实已登录外部 CLI Agent**：未在真实账号下运行 `agy`、`codex`、`claude`、`opencode`、`pi` 等外部 CLI 进程（`cargo test --workspace` 中 26 项 `#[ignore]` 用例保持跳过）。
3. **真实远端 OpenSSH 主机**：未连接真实远端 SSH 服务器实测网络中断、远端孤儿进程核查与 `bot_run_reconcile` 人工确认。
4. **macOS 真机与真实桌面 Tauri WebView 图形界面**：`pnpm e2e bots` 基于 Chromium + `mockApi`（`pnpm dev:web`），尚未在真机图形窗口内完成真实 WebView ↔ Tauri IPC 人工点测。

### 10.6 复审修复轮最终判定

- **Astra 复审 5 项缺陷闭环状态**：P1-01、P1-02、P1-03（WP-166）与 P2-01、P2-02（WP-167）均已核验闭合，未发现修复遗漏或新增回归；永久集成回归（Rust + Vitest + Playwright）与全仓 `pnpm check` 均 100% 通过。
- **合并与发版建议**：
  - **合入主干**：WP-166 / WP-167 / WP-168 具备合入条件（由合并者统一处理并更新 `docs/STATUS.md`）。
  - **正式对外发版前**：保持与 §9.6 一致，建议补跑 Windows 真机（含 BUG-07 编译与 NTFS 实测）及真实外部 CLI / 可选 OpenSSH 冒烟后再正式挂签发版。

---

## 11. v0.9.0 第三轮复审 3 项前端缺陷修复复验（WP-169 – WP-171）

> **范围声明**：本节记录对 Astra 第三轮复审（基线 `3908567`，覆盖 3 项前端缺陷 P1-04、P2-03、P2-04）在集成 WP-169 与 WP-170 修复后的永久 Playwright 浏览器级 E2E 回归固化与全量门禁复验结果。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-3908567/` 仅作只读核对，未合入仓库。

### 11.1 第三轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 验收与回归固化工作包 | WP-171（固化 P1-04 / P2-03 / P2-04 永久 E2E 回归与验证报告更新） |
| 集成基线 SHA | `d40d127299f6f125a21f68f3b0c530db003104a1`（已包含 WP-169 `67ed3f3` 与 WP-170 `d40d127` 全部修复） |
| 验证分支 | `wp/171-bot-final-regression` |
| 复验日期 | 2026-12-29 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` / `python3 sqlite3 3.45.1` |
| 构建缓存配置 | `CARGO_TARGET_DIR=/tmp/braid-bots-polish-target`、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`（worktree 内零独立 `target/` 目录） |
| 契约版本 | `v1.67`（未发生任何契约变更） |

### 11.2 Astra 第三轮复审 3 项前端缺陷逐条复验对照表（P1-04 / P2-03 / P2-04）

| 缺陷编号 | 级别 | 归属修复包 | 复审复现问题（对照 `3908567` 复审记录） | 修复后复验结果 | 永久自动化回归测试名（Vitest + Playwright E2E） | 验收截图 / 证据 |
|---|---|---|---|---|---|---|
| **P1-04** | P1 | WP-169 | 记忆草稿基于 V2，外部更新为 V3，在聊天页点击「刷新配置与记忆」返回记忆页后虽展示冲突，但未展示磁盘最新 V3 预览与显式覆盖按钮，且底部普通「保存记忆」仍可用 V3 版本号静默覆盖磁盘 V3 为 V2 草稿 | **通过**：返回记忆页后立即渲染冲突面板、磁盘 V3 预览（`bot-memory-conflict-server-preview`）与「采用最新版本替换草稿」「保留当前草稿并覆盖保存」双显式按钮；底部普通「保存记忆」与「清空记忆」均强制 `disabled` 且隐藏普通「放弃未保存更改」；Store 层直接调用 `saveMemory`（未传 `allowOverwriteConflict: true`）亦被 `conflict [memoryConflict]` 拒绝且 0 次 IPC、磁盘维持 V3；显式选择「采用最新版本替换草稿」与 V3→V4 冲突后「保留当前草稿并覆盖保存」两条路径均准确解除冲突并更新磁盘 | **E2E (`e2e/bots.spec.ts`)**：`P1-04 记忆冲突禁用普通保存与清空，立即可见 V3 预览及显式二选一确认`<br>**Vitest**：`apps/desktop/src/stores/bots.test.ts` → `WP-169 P1-04: blocks ordinary saveMemory on external conflict, tracks baseRevision & serverLoaded preview, and requires explicit resolution`；`apps/desktop/src/features/bots/bots.test.tsx` → `WP-169 P1-04 (scenario 1): chat refresh conflict immediately shows latest disk preview & explicit resolution buttons, disables regular save/clear, blocks store saveMemory, and supports both adopt-latest and explicit overwrite`、`WP-169 P1-04 (scenario 2): direct save collision disables regular save/clear and hides overwrite until latest version is loaded and previewed` | [wp171-01-memory-conflict-save-disabled-preview.png](../handoff/assets/wp171-01-memory-conflict-save-disabled-preview.png) |
| **P2-03** | P2 | WP-170 | Bot A 已终态但 `botRunGet` 持续失败，同时 Bot B 处于 `planning` 持续 3s 轮询；Bot A 耗尽重试后，因 Bot B 触发全局轮询继续拉取 Bot A 详情导致请求在 60s 内持续暴涨（`19 → 39`） | **通过**：Store 与 `BotShellSyncController` 改为按 `runId` 独立维护退避与摘要指纹表；浏览器实测 Bot A 走完 1 次初拉 + 5 步指数退避（累计 `6` 次 `botRunGet`）耗尽后，Bot B 继续执行 4+ 个真实 3s 活动轮询周期期间，Bot A 增量 `botRunGet` 严格为 **`0`**、且卡片内 `bot-run-stale-detail-banner` 与「重试刷新详情」按钮始终可见；解除故障后点击「重试刷新详情」立即恢复 `review` 且 Bot B 轮询保持不中断 | **E2E (`e2e/bots.spec.ts`)**：`P2-03 多 Bot 并行按 Run 重试隔离：Bot A 耗尽后在 Bot B 持续轮询期间零新增 botRunGet 且手动重试恢复`<br>**Vitest**：`apps/desktop/src/stores/bots.test.ts` → `WP-170 P2-03: tracks per-run exhaustion fingerprints, skips exhausted runs in background sync while preserving UI staleness, and auto-clears on fingerprint change or manual load`；`apps/desktop/src/features/bot-shell/sync.test.ts` → `WP-170 P2-03 (Scenario A - Astra AUDIT169 multi-bot): ...`、`WP-170 P2-03 (Scenario B): ...`、`WP-170 P2-03 (Scenario C): ...`；`apps/desktop/src/features/bots/bots.test.tsx` → `WP-170 P2-03 UI: keeps Bot A stale-detail banner and manual Retry button visible while active Bot B polls with 0 extra botRunGet calls for Bot A` | 浏览器 4+ 轮询周期 `botRunGet(runA)` 增量严格 `0` + 手动点击恢复 `review` |
| **P2-04** | P2 | WP-170 | 处于 `reconciling` 的 Plan 模式委托在 `reprobe` 或 `confirmStopped` 恢复合法计划并返回 `awaitingPlan` 时，前端仍误弹“并已结算释放执行槽 / 已人工确认停止并释放执行槽，现在可发起新委托” | **通过**：`BotReconcileBanner` 统一按 `botRunReconcile` 返回的权威 `updated.status` 分支提示；浏览器 E2E 实测 `reprobe` 与 `confirmStopped` 返回 `awaitingPlan` 时，Toast 均精准展示「计划已恢复，等待你审阅并确认（执行槽仍占用）。」，页面全文与 Toast 均零出现“释放执行槽 / 并已结算释放执行槽 / 现在可发起新委托”；同时 `.bots-plan-card` 立即呈现（确认前 0 Worker）、`bot-reconcile-banner` 消失且底部委托输入框仍保持锁定占槽 | **E2E (`e2e/bots.spec.ts`)**：`P2-04 合法计划恢复：reprobe 与 confirmStopped 返回 awaitingPlan 时提示准确占槽且无误导释放语`<br>**Vitest**：`apps/desktop/src/features/bots/bots.test.tsx` → `WP-170 P2-04: BotReconcileBanner shows accurate status-driven toasts when reprobe or confirmStopped recovers awaitingPlan, remains reconciling/active, or settles (zh-CN & en)` | [wp171-02-reconcile-plan-recovered-toast.png](../handoff/assets/wp171-02-reconcile-plan-recovered-toast.png) |

### 11.3 第三轮复审复验全量命令与门禁实测数据

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | Mock 浏览器 E2E（Chromium） | `pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`（原有 WP-161 3 项 + WP-165 3 项 + WP-168 3 项 + 新增 WP-171 3 项）；0 console errors、0 page errors、全视口零横向溢出、退出后零残留 `vite`/`playwright`/`chromium` 进程；注：同步将既有 WP-168 Test 9 的 12 位版本断言收窄至 `.bots-memory-meta`，避免与 WP-169 新增立即可见的冲突预览标题双匹配 |
| 2 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `316ms` |
| 3 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` (`84ms`) + `@braid/desktop` (`1.2s`) | 0 错误 |
| 4 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 837 / 0 / 0` | `50.12s`（含 WP-169 / WP-170 全部 9 组新增永久回归单测） |
| 5 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 6 | 全仓门禁：`cargo fmt` | `cargo fmt --all --check` | 通过 | 0 差异 | 全工作区格式一致 |
| 7 | 全仓门禁：`cargo clippy` | `cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 警告 / 0 错误 | 全工作区 target 无告警 |
| 8 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 含 `bots_integration` (`13/0/1`, `1.76s`)、`bot_runner_recovery` (`12/0/1`, `1.40s`)、`braid-desktop` (`29/0/0`, `4.80s`)、`braid-server` (`19` unit + `10` `gateway_e2e` = `29/0/0`)；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 9 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `/tmp/braid-bots-polish-target/debug/braid-desktop` | 前端 `1.59s` + Tauri Rust `26.93s`；`pnpm check` 总耗时 `3m29s`，退出码 `0` |

### 11.4 第三轮复审复验脱敏截图清单（`docs/handoff/assets/wp171-*.png`）

全部 2 张截图均由 `pnpm e2e bots` 在 `1440×900` 深色中文视口下生成并经人工视觉核验（0 console errors、0 page errors、零横向溢出、零敏感数据；历史 `wp161-*.png` / `wp165-*.png` / `wp168-*.png` 保持字节级未改动）：

| 截图路径 | 对应缺陷 | 核验内容 |
|---|---|---|
| [wp171-01-memory-conflict-save-disabled-preview.png](../handoff/assets/wp171-01-memory-conflict-save-disabled-preview.png) | P1-04 | 基于 V2 编辑草稿 → 外部改为 V3 → 聊天页触发 `memoryConflict` 点击「刷新配置与记忆」切回记忆页：冲突面板立即可见磁盘最新 V3 预览（`bot-memory-conflict-server-preview`）与「采用最新版本替换草稿 / 保留当前草稿并覆盖保存」双显式按钮，编辑器完整保留 V2 草稿，底部普通「清空记忆」与「保存记忆」按钮均清晰呈禁用态 |
| [wp171-02-reconcile-plan-recovered-toast.png](../handoff/assets/wp171-02-reconcile-plan-recovered-toast.png) | P2-04 | `reconciling` 状态执行核实恢复 `awaitingPlan`：右下角 Toast 准确提示「计划已恢复，等待你审阅并确认（执行槽仍占用）。」（零“释放执行槽 / 现在可发起新委托”误导语），正文立即呈现「待确认执行计划」卡片（确认前 0 Worker），底部输入框仍显示占槽锁定横幅并保持禁用 |

### 11.5 未验证真机范围声明（继续诚实保留）

本轮复审修复与 WP-171 最终回归固化仍运行在 Linux `x86_64` 离线测试环境，以下真机范围**仍属未实测范围**，发布前须继续诚实披露并按需补验：
1. **Windows 真机环境（重点：BUG-07）**：未在真实 Windows 10/11 主机上编译 `#[cfg(windows)]` 路径的 `GetFileInformationByHandle` 调用或实测 NTFS 硬链接（`mklink /H`）与重解析点/目录联接（`mklink /J` / `mklink /D`）拦截、Tauri 桌面壳启动与路径兼容。
2. **真实已登录外部 CLI Agent**：未在真实账号下运行 `agy`、`codex`、`claude`、`opencode`、`pi` 等外部 CLI 进程（`cargo test --workspace` 中 26 项 `#[ignore]` 用例保持跳过）。
3. **真实远端 OpenSSH 主机**：未连接真实远端 OpenSSH 服务器实测网络中断、远端孤儿进程核查与 `bot_run_reconcile` 人工确认。
4. **macOS 真机与真实桌面 Tauri WebView 图形界面**：`pnpm e2e bots` 运行于 Chromium + `mockApi`（`pnpm dev:web`），尚未在真机图形窗口内完成真实 WebView ↔ Tauri IPC 人工点测。

### 11.6 第三轮复审修复轮最终判定

- **Astra 第三轮复审 3 项前端缺陷闭环状态**：P1-04（WP-169）、P2-03 与 P2-04（WP-170）均已由 Vitest 单测与 Playwright 浏览器级 E2E 双重永久回归验证闭合，未发现任何修复遗漏或新增回归；全仓 `pnpm check`（含 Rust 870 项 + Vitest 837 项 + Debug 构建）与 `pnpm e2e bots`（12/12）全部退出码 `0`。
- **合并与发版建议**：
  - **合入主干**：WP-169 / WP-170 / WP-171 具备合入条件（由合并者统一处理并更新 `docs/STATUS.md`）。
  - **正式对外发版前**：保持与 §9.6 / §10.6 一致，建议补跑 Windows 真机（重点验证 BUG-07 编译与 NTFS 硬链接/重解析点实测）及真实外部 CLI / 可选 OpenSSH 冒烟后再正式挂签发版。

---

## 12. 复审四轮前端边界修复验证（WP-172～WP-173）

> **范围声明**：本节记录对 Astra 第四轮复审（基线 `d42e794`，覆盖 4 项前端边界缺陷 **P2-05**、**P2-06**、**P2-07**、**P2-08**）在连续完成 WP-172 与 WP-173 修复后的复现补丁全量回放（第四轮 `AUDIT172` 4/4 + 第三轮 `AUDIT169` 5/5）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓门禁复验结果。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-d42e794/{repro.patch,old.patch}` 仅作只读核验后即刻回滚，未合入仓库。

### 12.1 第四轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-172（`wp/172-memory-draft-guard` `ece746d`，修复 P2-05 / P2-06）+ WP-173（`wp/173-sync-isolation-regression`，修复 P2-07 / P2-08 并汇总四轮回归验证） |
| 复审基线 SHA | `d42e794`（`main`） |
| 复验日期 | 2026-12-29 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | `CARGO_TARGET_DIR=/tmp/braid-bots-target`、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`（worktree 内零独立 `target/` 目录） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 12.2 Astra 第四轮复审 4 项前端缺陷逐条复验对照表（P2-05 ～ P2-08）

| 缺陷编号 | 级别 | 归属修复包 | 第四轮复审复现问题（对照 `/tmp/braid-review-d42e794/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-05** | P2 | WP-172 | 首次打开记忆页时 `botMemoryGet` 失败一次；编辑器仍允许输入，切到聊天再切回记忆页后成功读回的 `initial memory v1` 静默替换刚输入的草稿 | **通过（UI + Store 双防线）**：`BotMemoryTab` 在 `!memory` 时禁用 `<Textarea>`、保存与清空按钮并在错误横幅提供「重试加载记忆」；Store 层 `loadMemory` 纵深防线保留无基准版本的非空草稿，非空磁盘时转冲突预览二选一、空磁盘时平滑对齐版本并允许保存 | `bots.test.tsx` → `WP-172 P2-05 (UI): disables editor, save, and clear on first memory read failure and recovers cleanly via inline retry (zh-CN & en)`、`WP-172 P2-05 (Store defense-in-depth): preserves baseless draft on first successful loadMemory, flagging conflict on non-empty disk and allowing clean save on empty disk` | `AUDIT172 preserves text entered after first memory read failed` 通过 |
| **P2-06** | P2 | WP-172 | 编辑 V1 时外部更新为 V2，普通保存触发 `memoryConflict`；点击页头「重新加载」绕过冲突面板二选一，直接用 V2 替换草稿并清除冲突标记 | **通过**：统一页头「重新加载」、陈旧横幅「重新加载」、冲突面板加载与首次失败重试均走 `loadMemory(profile.id, { preserveDraft: true })`；有未保存或冲突草稿时完整保留草稿并立即可见 V2 预览及显式「采用最新版本替换草稿 / 保留当前草稿并覆盖保存」按钮；无未保存更改且无冲突时仍平滑加载无误冲突 | `bots.test.tsx` → `WP-172 P2-06 (Conflict header reload): clicking header Reload during memoryConflict preserves draft, keeps conflict active, and opens V2 preview with explicit Adopt/Overwrite controls`、`WP-172 P2-06 (Unsaved non-conflict & unmodified reload): header and stale Reload preserve unsaved draft into conflict preview on external V2, and cleanly load external updates when unmodified` | `AUDIT172 header reload should not discard conflicted draft` 通过（日志 `after header reload 直接保存碰撞本地草稿 conflict true`） |
| **P2-07** | P2 | WP-173 | 直接深链接打开 Bot A 的委托 `runA` 并令 `botRunGet(runA)` 持续失败；`runA` 耗尽重试后，Bot B 从 `planning` 演进至 `awaitingPlan` 刷新 `runsById`，`BotsView.tsx` 深链接 `useEffect` 重跑并调用手动 `loadRunDetail(runA)`，重启全部重试预算（请求数 `4 → 7`） | **通过**：`BotsView.tsx` 移除对整张 `runsById` 映射的订阅，将深链接 `useEffect` 依赖收窄为 `[effectiveRunId, loadRunDetail]`，内部按需读取 `useBotsStore.getState()` 检查 `runsById / runLoadingById / runDetailRetryExhaustedById` 并统一以 `{ background: true }` 发起预加载，绝不误递增 `manualDetailRefreshSeq`；同时为 `BotChatTab.tsx` 与 `BotRunsTab.tsx` 自动详情加载副作用补充 `runDetailRetryExhaustedById` 守卫；显式点击「重试刷新详情」仍可手动恢复 | `bots.test.tsx` → `WP-173 P2-07: deep-linked exhausted Run makes 0 extra botRunGet calls when another Bot updates runsById, while explicit user Retry still recovers` | `AUDIT172 deep link should not restart exhausted retries on another run update` 通过（日志 `A calls before/after B transition 4 4 exhausted true`） |
| **P2-08** | P2 | WP-173 | Bot A 与 Bot B 同轮进入 `review`；`botRunGet(runA)` 无限挂起、`botRunGet(runB)` 首次瞬态失败；因 `runSummaryRefresh` 与 `runDetailRetry` 共享跨委托 `Promise.allSettled` 及全局 `inSummaryRefresh` / `inDetailRetry` 锁，60 秒后 B 仍停在 `executing` 且轮询与重试计时器全停 | **通过**：`sync.ts` 彻底解耦摘要刷新（`activeSummaryRefreshes` 仅覆盖 `botList`）与每委托独立 `launchBackgroundDetailFetch()`；移除全局 `inDetailRetry` 锁与跨委托共享等待，改为按 `runId` 令牌化在途表（`inflightDetailFetchRuns` / `inflightDetailRetryRuns`）与独立 `runDetailRetryForRun()`；单委托挂起不影响无关委托的轮询、并发/交错重试恢复与 `reconcileBrokerIfNeeded()`；`stores/bots.ts` 手动 `loadRunDetail` 清理旧 `inflightSyncDetails` 条目，`dispose()` 后滞后落定零计时器泄漏 | `sync.test.ts` → `WP-173 P2-08 (Poll isolation): hanging botRunGet for Run A does not block Run B retry recovery or active polling for Bot C`、`WP-173 P2-08 (Retry isolation): hanging botRunGet during concurrent and staggered detail retries never blocks unrelated Runs' backoff or recovery`、`WP-173 P2-08 (Dispose & manual supersede): late-settling hanging botRunGet after dispose leaks zero timers and manual loadRunDetail supersedes hung background fetch` | `AUDIT172 one pending request should not delay retry of an unrelated run` 通过（日志 `stalled A after 60s: B calls 2 summary review detail review poll false retry false`） |

### 12.3 第四轮复审复验全量命令与门禁实测数据

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第四轮复现补丁回放（临时应用后干净回滚） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT172 --silent=false` | 通过 | `4 / 0 / 31` | 1.47s；全部 4 项 `AUDIT172`（P2-05 / P2-06 / P2-07 / P2-08）100% 通过，验证后 `git checkout` 干净还原无残留 |
| 2 | 第三轮原始回归补丁回放（临时应用后干净回滚） | `old.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT169 --silent=false` | 通过 | `5 / 0 / 30` | 1.44s；全部 5 项 `AUDIT169`（P1-04 / P2-03 / P2-04）100% 通过，验证后 `git checkout` 干净还原无残留 |
| 3 | 定向 Bots 永久回归套件 | `(cd apps/desktop && pnpm exec vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts src/stores/bots.test.ts)` | 通过 | `3 文件 47 / 0 / 0` | 5.67s（`bots.test.tsx` `20/20`、`sync.test.ts` `15/15`、`stores/bots.test.ts` `12/12`） |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1588 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.1m`；0 console errors、0 page errors、全视口零横向溢出、退出后零残留 `vite`/`playwright`/`chromium` 进程 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `316ms` |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` (`82ms`) + `@braid/desktop` (`1.2s`) | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 845 / 0 / 0` | `50.58s`（较 WP-171 的 837 项净增 8 项永久回归：WP-172 4 项 + WP-173 4 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条冻结命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `/tmp/braid-bots-target/debug/braid-desktop` | 前端 `1.92s` + Tauri Rust `27.44s`；`pnpm check` 总耗时 `3m30s`，退出码 `0` |

### 12.4 未验证真机范围声明（继续诚实保留）

本轮复审修复与 WP-172～WP-173 全量回归验证仍运行在 Linux `x86_64` 离线测试环境，以下真机范围**仍属未实测范围**，正式发版前须继续诚实披露并按需补验：
1. **Windows 真机环境（重点：BUG-07）**：未在真实 Windows 10/11 主机上编译 `#[cfg(windows)]` 路径的 `GetFileInformationByHandle` 调用或实测 NTFS 硬链接（`mklink /H`）与重解析点/目录联接（`mklink /J` / `mklink /D`）拦截、Tauri 桌面壳启动与路径兼容。
2. **真实已登录外部 CLI Agent**：未在真实账号下运行 `agy`、`codex`、`claude`、`opencode`、`pi` 等外部 CLI 进程（`cargo test --workspace` 中 26 项 `#[ignore]` 用例保持跳过）。
3. **真实远端 OpenSSH 主机**：未连接真实远端 SSH 服务器实测网络中断、远端孤儿进程核查与 `bot_run_reconcile` 人工确认。
4. **macOS 真机与真实桌面 Tauri WebView 图形界面**：`pnpm e2e bots` 运行于 Chromium + `mockApi`（`pnpm dev:web`），尚未在真机图形窗口内完成真实 WebView ↔ Tauri IPC 人工点测。

### 12.5 第四轮复审修复轮最终判定

- **Astra 第四轮复审 4 项前端缺陷闭环状态**：P2-05、P2-06（WP-172）与 P2-07、P2-08（WP-173）均已通过复现补丁回放（`AUDIT172` 4/4 + `AUDIT169` 5/5）、永久 Vitest 回归（97 文件 845/845）、Playwright E2E（12/12）与全仓 `pnpm check`（含 Rust 870/870 + Debug 构建）验证闭合，未发现修复遗漏或新增回归。
- **合并与发版建议**：
  - **合入主干**：WP-172 / WP-173 具备合入条件（由合并者统一处理并更新 `docs/STATUS.md`）。
  - **正式对外发版前**：保持与 §9.6 / §10.6 / §11.6 一致，建议补跑 Windows 真机（重点验证 BUG-07 编译与 NTFS 硬链接/重解析点实测）及真实外部 CLI / 可选 OpenSSH 冒烟后再正式挂签发版。

---

## 13. 复审五轮前端边界修复验证（WP-174～WP-175）

> **范围声明**：本节记录对 Astra 第五轮复审（基线 `c2bd3a1` / 合入主干 `a47d0d7`，覆盖 4 项前端边界缺陷 **P2-09**、**P2-10**、**P2-11**、**P2-12**）在并行完成 WP-174 与 WP-175 修复并零冲突合入本地 `main`（`d1bc18d` + `8c79872`）后的合并全量复验结果，包括合并后全部 6 项 `AUDIT174` 复现用例回放、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-c2bd3a1/repro.patch` 仅作只读核验后即刻还原，未合入仓库。

### 13.1 第五轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-174（`wp/174-run-version-retry-isolation` `d33549c` → `d1bc18d`，修复 P2-09 / P2-10）+ WP-175（`wp/175-memory-async-save-draft-guard` `8592b2f` → `8c79872`，修复 P2-11 / P2-12） |
| 复审基线与合入 SHA | 复审基线 `c2bd3a1` / 本地 `main` 合入 `d1bc18d` + `8c79872` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 13.2 Astra 第五轮复审 4 项前端缺陷逐条复验对照表（P2-09 ～ P2-12）

| 缺陷编号 | 级别 | 归属修复包 | 第五轮复审复现问题（对照 `/tmp/braid-review-c2bd3a1/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-09** | P2 | WP-174 | 详情请求挂起后触发窗口 `focus` 或 `triggerRefresh()`，`resetDetailRetryState()` 清空在途表但 `runLoadingById` 仍为 `true`，后续委托推进到新版本 `cancelled` 被永久跳过且计时器全停 | **通过**：`stores/bots.ts` 新增 `runLoadingTargetFingerprintById` 并在 `inflightSyncDetails` 记录 `targetFingerprint`，同版本严格去重、版本/指纹推进即取代旧请求并丢弃滞后落定快照；`sync.ts` 的 `resetDetailRetryState()` 保留仍在途版本元数据并将 `isRunDetailInFlight` 升级为指纹感知 | `sync.test.ts` → `WP-174 P2-09 (focus): ...`、`WP-174 P2-09 (refresh): ...`、`WP-174 P2-09/P2-10 edge: ...` | `AUDIT174 ... focus` 与 `refresh` 均通过（日志：`detail calls 2 disk cancelled summary cancelled detail cancelled loading false retry false poll false`） |
| **P2-10** | P2 | WP-174 | 旧版本重试请求挂起后，新版本首拉遇到瞬态失败；旧重试条目仍占用 `inflightDetailRetryRuns`，导致新版本 60 秒内无法进入退避恢复 | **通过**：`reconcilePerRunRetryEntries()` 在摘要指纹变化或收敛时立即失效旧指纹重试令牌并清理旧拉取条目；`runDetailRetryForRun()` 写回前严格校验令牌，旧挂起重试事后解阻为彻底 no-op | `sync.test.ts` → `WP-174 P2-10: ...`、`WP-174 P2-09/P2-10 edge: ...` | `AUDIT174 ... retry` 与 `control` 均通过（日志：`retry detail calls 4 ... detail cancelled loading false retry false poll false`） |
| **P2-11** | P2 | WP-175 | 编辑记忆产生未保存草稿、外部修改磁盘为 V2 后点击「清空记忆 → 确认清空」，服务端返回 `memoryConflict`；虽然提示“已保留你的草稿”，编辑器正文却已被清空为 `""` | **通过**：`SaveMemoryOptions` 新增 `clear?: boolean`，彻底解耦提交载荷与编辑草稿；发起前及冲突/异常分支绝不预写或回写 `""`，仅在服务端确认清空成功且在途无新草稿变更后才清空编辑器 | `bots.test.tsx` → `WP-175 P2-11: failed Clear Memory on conflict or error keeps unsaved draft intact, while successful Clear empties editor only after server confirmation` | `AUDIT174 failed clear conflict must keep draft` 通过（日志：`clear failed, conflict, draft "直接保存碰撞本地草稿"`） |
| **P2-12** | P2 | WP-175 | 保存记忆在途期间切到聊天页点击「带入记忆草稿」，编辑器已显示新增摘录；旧保存请求返回后无条件以 `saved.markdown` 覆盖草稿并清除来源标记导致摘录消失 | **通过**：新增闭包级 `memoryDraftVersion` 追踪在途草稿与延迟摘录变更，保存成功或失败均保留在途新增摘录及未保存/来源标志并推进 `memoryByBot`/`memoryBaseRevisionByBot`；同时递增 `memoryReqSeq` 并复位 `memoryLoadingByBot` 防并发 `loadMemory` 回退 V1 或卡死加载态 | `bots.test.tsx` → `WP-175 P2-12 (save succeeds): ...`、`WP-175 P2-12 (save fails & loadMemory race): ...` | `AUDIT174 save and append excerpt from chat` 通过（日志：`draft while saving` 与 `draft after save` 完全一致） |

### 13.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第五轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT174 --silent=false` | 通过 | `2 文件 6 / 0 / 42` | `1.61s`；全部 6 项 `AUDIT174`（`focus`/`refresh`/`retry`/`control` + `failed clear conflict` + `save and append excerpt`）100% 通过，验证后已自动还原无残留 |
| 2 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1592 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1592` 与历史截图已清理/还原 |
| 3 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | 0 报错 |
| 4 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` (`1.2s`) | 0 错误 |
| 5 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 852 / 0 / 0` | `53.01s`（较 WP-173 的 845 项净增 7 项永久回归：WP-174 4 项 + WP-175 3 项） |
| 6 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 7 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 8 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 9 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `1.62s` + Tauri Rust `12.21s`；整体退出码 `0` |

### 13.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第五轮复审修复闭环判定**：P2-09 / P2-10（WP-174）与 P2-11 / P2-12（WP-175）已零冲突合入本地 `main`，全部 6 项 `AUDIT174` 复现用例、97 文件 852 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 14. 复审六轮前端边界修复验证（WP-176～WP-177）

> **范围声明**：本节记录对 Astra 第六轮复审（基线 `5f62733`，覆盖 4 项 P2 与 2 项 P3 前端状态隔离缺陷 **P2-13**、**P2-14**、**P2-15**、**P2-16**、**P3-01**、**P3-02**）在并行完成 WP-176 与 WP-177 修复并零冲突合入本地 `main`（`403e064` + `fd8352b`）后的合并全量复验结果，包括合并后全部 9 项 `AUDIT176` + 全部 15 项历史独立复现（`AUDIT169` / `AUDIT172` / `AUDIT174`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-5f62733/{repro.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 14.1 第六轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-176（`wp/176-stop-and-detail-isolation` `135d09e` → `403e064`，修复 P2-13 / P2-16 / P3-01）+ WP-177（`wp/177-memory-clear-read-consistency` `ea4c0bb` → `fd8352b`，修复 P2-14 / P2-15 / P3-02） |
| 复审基线与合入 SHA | 复审基线 `5f62733` / 本地 `main` 合入 `403e064` + `fd8352b` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 14.2 Astra 第六轮复审 6 项前端缺陷逐条复验对照表（P2-13 ～ P2-16、P3-01 ～ P3-02）

| 缺陷编号 | 级别 | 归属修复包 | 第六轮复审复现问题（对照 `/tmp/braid-review-5f62733/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-13** | P2 | WP-176 | `stopAll()` 在收到后端报告后继续 `await` 所有受影响委托的 `loadRunDetail`；若任一 `botRunGet` 挂起，`stoppingAll` 与 `inflightStopAll` 永久锁死，后续新建委托再点全部停止不会发出新请求 | **通过**：将 `inflightStopAll` 与 `stoppingAll` 锁严格限定在 `client.botStopAll()` 期间，收到报告后立即释放锁并原子更新 `lastStopReport` / `stoppingAll: false`，详情刷新改为独立 fire-and-forget 后台请求 | `sync.test.ts` → `WP-176 P2-13: ...` | `AUDIT176 ... stop` 通过（日志：`STOP { settled: true, locked: false, calls: 2, first: 'cancelled', second: 'cancelled', requests: 2 }`） |
| **P2-14** | P2 | WP-177 | 确认清空记忆未返回前按 Esc 退出弹窗并从聊天页「带入记忆草稿」；清空成功后磁盘为空，但编辑器同时保留了清空前旧正文与新摘录，再次保存会把旧正文写回磁盘 | **通过**：新增闭包级 `activeClearSessions` 与单调 `memoryClearSaveTokenSeq` 独立累积清空期间追加摘录；清空成功后仅在空正文 `""` 上合入新增摘录（彻底剔除旧正文），清空失败仍保留原草稿与新增摘录 | `bots.test.tsx` → `WP-177 P2-14: ...` | `AUDIT176 memory clear` 通过（日志：`AFTER CLEAR old content in draft false excerpt true`，再次保存落盘仅含新摘录） |
| **P2-15** | P2 | WP-177 | 保存期间切回记忆页发出的 `loadMemory` 取得旧 V1 后延迟返回；外部改写 V2 致保存冲突或普通保存失败后，迟到的 V1 响应误标 `memoryConflictServerLoadedByBot = true` 甚至清除保存错误 | **通过**：`saveMemory` 的 `catch` 分支与早期冲突守卫同步递增 `memoryReqSeq` 并复位 `memoryLoadingByBot = false`，彻底失效更早发出的在途 `loadMemory`，保留错误并在冲突后强制以新读取获取真实磁盘版本 | `bots.test.tsx` → `WP-177 P2-15: ...` | `AUDIT176 memory conflict`（`adoptOffered: false, cached: 'OLD_MEMORY', disk: 'EXTERNAL_V2'`）与 `AUDIT176 memory failure`（保留 `save failed` 错误）均通过 |
| **P2-16** | P2 | WP-176 | 手动加载 Bot A 详情期间，直接 `refreshSummaries()` 或创建其他 Bot B 触发 `syncActiveAndStaleRunDetails`，因未追踪手动 `loadRunDetail` 而重复请求同版本 A 详情导致首次成功响应作废 | **通过**：新增 `inflightRunDetails` 统一追踪手动与后台 `loadRunDetail` 的 `(seq, targetFingerprint, promise)`，`syncActiveAndStaleRunDetails` 对同版本指纹复用在途请求并辅以 `runLoadingById / runLoadingTargetFingerprintById` 兜底，版本推进仍主动覆盖 | `sync.test.ts` → `WP-176 P2-16 (refreshSummaries): ...`、`WP-176 P2-16 (saveBot): ...` | `AUDIT176 ... manual`、`otherBot`、`control` 均通过（均仅 `calls: 1, callsBeforeBackoff: 1`，详情收敛为 `awaitingPlan`） |
| **P3-01** | P3 | WP-176 | 委托已通过本地 `cancelRun` 等操作落地新版本，先前的挂起 `botRunGet` 仍让 `runLoadingById` 保持 `true`，且迟到失败后给已取消委托挂上错误横幅 | **通过**：`applyRunSnapshot` 默认开启 `invalidateInflightDetail = true`（仅 `loadRunDetail` 自身传 `false`），本地操作接受新快照时递增 `runDetailReqSeq`、清理在途记录并清空 `runLoadingById / runLoadingTargetFingerprintById / runErrorById` | `sync.test.ts` → `WP-176 P3-01: ...` | `AUDIT176 ... cancel` 通过（日志：`CANCEL { calls: 1, loading: false, detail: 'cancelled', error: undefined }`） |
| **P3-02** | P3 | WP-177 | 手动删除带入的记忆摘录使正文完全还原为 V1 后，外部修改磁盘为 V2 并点击「重新加载」仍因过期 `memoryDraftFromResultByBot` 触发误冲突 | **通过**：`setMemoryDraft` 在正文还原至未冲突缓存基线时清除 `memoryDraftFromResultByBot`，同时 `loadMemory` 移除多余 `fromResult` 旁路条件形成双重防护 | `bots.test.tsx` → `WP-177 P3-02: ...` | `AUDIT176 memory revert` 通过（日志：`REVERT V2 conflict false`） |

### 14.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第六轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT176 --silent=false` | 通过 | `2 文件 9 / 0 / 49` | `1.79s`；全部 9 项 `AUDIT176` 100% 通过，验证后已自动还原无残留 |
| 2 | 前三轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t "AUDIT169\|AUDIT172\|AUDIT174" --silent=false` | 通过 | `2 文件 15 / 0 / 48` | `2.27s`；全部 15 项历史独立复现零回归，验证后已自动还原无残留 |
| 3 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1594 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1594` 与历史截图已清理/还原 |
| 4 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | 0 报错 |
| 5 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` | 0 错误 |
| 6 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 859 / 0 / 0` | `49.84s`（较 WP-175 的 852 项净增 7 项永久回归：WP-176 4 项 + WP-177 3 项） |
| 7 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 8 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 9 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 10 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `927ms` + Tauri Rust `12.07s`；整体退出码 `0` |

### 14.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 / §13.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第六轮复审修复闭环判定**：P2-13 / P2-16 / P3-01（WP-176）与 P2-14 / P2-15 / P3-02（WP-177）已零冲突合入本地 `main`，累计六轮审核 30 项缺陷（含本轮 9 项 `AUDIT176` + 前三轮 15 项历史独立复现）、97 文件 859 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 15. 复审七轮前端边界修复验证（WP-178～WP-179）

> **范围声明**：本节记录对 Astra 第七轮复审（基线 `49f0854`，覆盖 3 项 P2 前端状态一致性与停止调度缺陷 **P2-17**、**P2-18**、**P2-19**）在并行完成 WP-178 与 WP-179 修复并零冲突合入本地 `main`（`1d261cc` + `94c6c7b`）后的合并全量复验结果，包括合并后全部 8 项 `AUDIT178` + 全部 24 项前四轮历史独立复现（`AUDIT169` / `AUDIT172` / `AUDIT174` / `AUDIT176`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-49f0854/{repro.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 15.1 第七轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-178（`wp/178-stopall-detail-scheduling` `8064bb8` → `1d261cc`，修复 P2-18 / P2-19）+ WP-179（`wp/179-memory-summary-revision-consistency` `3fcf26c` → `94c6c7b`，修复 P2-17） |
| 复审基线与合入 SHA | 复审基线 `49f0854` / 本地 `main` 合入 `1d261cc` + `94c6c7b` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 15.2 Astra 第七轮复审 3 项前端缺陷逐条复验对照表（P2-17 ～ P2-19）

| 缺陷编号 | 级别 | 归属修复包 | 第七轮复审复现问题（对照 `/tmp/braid-review-49f0854/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-17** | P2 | WP-179 | V1 编辑草稿并点击重载（读取 V1 延迟返回），期间外部改写 V2 且摘要刷新已识别 V2 并进入冲突态；迟到的 V1 响应回写摘要为 V1 并解除预览锁，导致点击「采用最新版本替换草稿」误用 V1 丢弃草稿 | **通过**：`loadMemory` 发起前记录 `knownRevAtStart`，交付前比对当前 `summaries`/`profilesById` 的 `memoryRevision`；摘要在读取期间推进（或已标陈旧）且响应版本落后时丢弃旧响应返回 `null`，保留 V2 摘要、`memoryStale: true`、冲突标志、用户草稿与 `pendingMemoryExcerpts`；返回 V2（`currentV2`）及先于摘要发现新版本的正常重载照常放行 | `bots.test.tsx` → `WP-179 P2-17: late V1 loadMemory after summary advances to V2 keeps summary at V2, preserves draft, and keeps Adopt/Overwrite locked until fresh reload fetches V2`、`WP-179: consecutive excerpts during in-flight Clear Memory with pending read stay isolated on success` / `conflict` | `AUDIT178 summary changed during memory reload` `lateV1`（`offered: false, summaryStillV2: true, stale: true`）、`currentV2`（`offered: true, preview: 'External V2'`）及清空双摘录 `success`/`conflict` 共 4/4 通过 |
| **P2-18** | P2 | WP-178 | `stopAll()` 返回后同时触发摘要刷新与直接详情请求；直接请求挂着停止前指纹，摘要返回 `cancelled` 后再次按新指纹重拉并作废首次成功响应，若二次请求挂起则详情永久卡在 `planning` 且轮询/退避停止 | **通过**：移除停止前指纹的并发直接 `loadRunDetail` 循环，统一改为单条 fire-and-forget 链路先拉取权威停止后摘要，再由 `syncActiveAndStaleRunDetails()` 按停止后指纹去重单次同步；仅对未出现在摘要中的归档活跃受影响委托补漏，并保留 `botList` 失败时针对 `report.items` 的独立回退恢复 | `sync.test.ts` → `WP-178 P2-18: ...` | `AUDIT178 stopAll and detail races` `affected` & `control` 均通过（日志：`calls: 1, firstReply: 'cancelled', detail: 'cancelled', loading: false, poll: false, retry: false`） |
| **P2-19** | P2 | WP-178 | `stopAll()` 无条件将 `selectedRunId` 加入刷新集合，停止其他 Bot 时重复加载已进 `review` 的手动请求（使其失效）或对已取消的历史委托发起无关刷新留下报错 | **通过**：`affectedIds` 严格限定为 `report.items`，不再无条件并入 `selectedRunId`；未受影响的选中 `review` 委托复用同指纹手动请求，历史已取消委托零额外请求、零错误污染 | `sync.test.ts` → `WP-178 P2-19 (selectedReview): ...`、`WP-178 P2-19 (selectedHistory): ...` | `AUDIT178 stopAll and detail races` `selectedReview`（`calls: 1, manual: 'review', detail: 'review'`）与 `selectedHistory`（`calls: 1, detail: 'cancelled', error: undefined`）均通过 |

### 15.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第七轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT178 --silent=false` | 通过 | `2 文件 8 / 0 / 55` | `1.40s`；全部 8 项 `AUDIT178` 100% 通过，验证后已自动还原无残留 |
| 2 | 前四轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t "AUDIT169\|AUDIT172\|AUDIT174\|AUDIT176" --silent=false` | 通过 | `2 文件 24 / 0 / 54` | `2.65s`；全部 24 项历史独立复现零回归，验证后已自动还原无残留 |
| 3 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1596 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1596` 与历史截图已清理/还原 |
| 4 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | 0 报错 |
| 5 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` | 0 错误 |
| 6 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 865 / 0 / 0` | `50.51s`（较 WP-177 的 859 项净增 6 项永久回归：WP-178 3 项 + WP-179 3 项） |
| 7 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 8 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 9 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 10 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `897ms` + Tauri Rust `11.95s`；整体退出码 `0` |

### 15.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 / §13.4 / §14.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第七轮复审修复闭环判定**：P2-18 / P2-19（WP-178）与 P2-17（WP-179）已零冲突合入本地 `main`，累计七轮审核 33 项缺陷（含本轮 8 项 `AUDIT178` + 前四轮 24 项历史独立复现共 32/32）、97 文件 865 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 16. 复审八轮异步状态不变量收敛验证（WP-180～WP-181）

> **范围声明**：本节记录对 Astra 第八轮复审（基线 `3724e53`，覆盖 3 项 P2 异步状态竞争缺陷 **P2-20**、**P2-21**、**P2-22**）采用底层统一不变量（摘要单调应用守卫、委托详情单调权威快照收敛与跨 `botList`/`botGet`/`loadMemory`/`saveMemory` 统一因果逻辑时钟）完成 WP-180 与 WP-181 并零冲突合入本地 `main`（`eb5a117` + `1ac7ef0`）后的合并全量复验结果，包括合并后全部 10 项 `AUDIT180` + 真实导航入口 `navigation.patch`（6/6）+ 全部 32 项前五轮历史独立复现（`AUDIT169` / `AUDIT172` / `AUDIT174` / `AUDIT176` / `AUDIT178`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-3724e53/{repro.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 16.1 第八轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-180（`wp/180-stopall-detail-convergence` `a075cdb` → `eb5a117`，修复 P2-21 / P2-22）+ WP-181（`wp/181-memory-causal-revision-clock` `f85a750` → `1ac7ef0`，修复 P2-20） |
| 复审基线与合入 SHA | 复审基线 `3724e53` / 本地 `main` 合入 `eb5a117` + `1ac7ef0` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 16.2 Astra 第八轮复审 3 项前端缺陷逐条复验对照表（P2-20 ～ P2-22）

| 缺陷编号 | 级别 | 归属修复包 | 第八轮复审复现问题（对照 `/tmp/braid-review-3724e53/{repro,navigation}.patch`） | 修复后复验结果（统一不变量收敛） | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-20** | P2 | WP-181 | 迟到的旧 `botList` / `botGet` 元数据响应将已确认的 V2 摘要回写为 V1 并置陈旧，或外部文件从 `V1 → V2 → V1` 还原后，连续点击三次「重新加载」仍被哈希相等启发式拒绝，无法解锁冲突预览 | **通过（统一因果逻辑时钟）**：引入单调 `memoryRevClock` 与 `memoryRevAppliedAt: Map<BotId, number>` 贯穿 `botList`、`botGet`、`loadMemory`、`saveMemory` 四条读写路径：因果更早的元数据响应绝不回滚 `memoryRevision` 或误标陈旧；`loadMemory` 以精确因果判定（`memStartedAt < lastApplied && memory.revision !== currentSummaryRev`）取代哈希启发式，既拦截真实早发迟到旧 V1（`AUDIT178 lateV1`），又在文件还原 `V1 → V2 → V1` 后立即收敛并解锁预览 | `bots.test.tsx` → `WP-181 P2-20`（`list` / `profile` / `undo` / `control` + `saveMemory` 并发迟到元数据），同步校正 `WP-179 P2-17` 因果断言 | `AUDIT180 reload recovery` `list` / `profile` / `undo` / `control` 共 4/4 通过（全 `adopt: true, stale: false, conflict: true, summaryMatches: true`），且 `AUDIT178 lateV1` / `currentV2` 继续通过 |
| **P2-21** | P2 | WP-180 | 停止后第一次 `botList` 已读到 `cancelled`，若较新 `botList` 发出并失败或挂起，第一次成功响应因 `seq !== summariesReqSeq` 被丢弃且 `stopAll()` 未触发兜底详情恢复，120 秒内详情请求 0 次、摘要与详情均停在 `planning` | **通过（摘要单调应用守卫 + 统一兜底）**：`fetchSummariesInternal` 仅在 `epoch !== storeEpoch`、`seq < latestAppliedSummariesSeq`（已有更新响应落地）、`genAtStart < mutationGeneration` 或切换 `includeArchived` 时拒绝响应，有效先发成功响应照常应用并触发详情同步；`stopAll()` 抽取 `recoverUncoveredAffectedRuns()`，凡 `latestAppliedSummariesSeq < expectedSummariesSeq` 无论在 `.then()` 还是 `.catch()` 均对 `report.items` 执行回退补拉 | `sync.test.ts` → `WP-180 P2-21`（`listSuperseded` / `autoSuperseded` / `pendingList` / `listError` / `mutationSuperseded`）、`WP-180 P2-21 (includeArchived & monotonic seq)` | `AUDIT180 stopAll with concurrent requests` `listSuperseded` / `autoSuperseded` / `pendingList` / `listError` / `normal` 共 5/5 通过（全 `summary: 'cancelled', detail: 'cancelled', loading: false, paused: false, retry: false`） |
| **P2-22** | P2 | WP-180 | 停止报告返回后、停止后摘要尚未返回时，用户通过 `loadRunDetail` 或真实导航 `openBotWorkspace` 打开委托；手动请求已取得 `cancelled`，却被新摘要触发的挂起自动请求作废，120 秒后仍停在 `planning` 且 `loading: true` | **通过（单调权威快照收敛）**：`loadRunDetail` 在 `runDetailReqSeq` 已被推进但返回快照严格新于缓存且满足/超越当前权威摘要（已退出 `currentRun` 时严格要求非活动终态）时，调用 `applyRunSnapshot(..., { invalidateInflightDetail: true })` 原子收敛并作废挂起的冗余自动请求；过时旧快照与被取代请求的迟到错误仍严格丢弃 | `sync.test.ts` → `WP-180 P2-22`（`loadRunDetail` & `openBotWorkspace`）、`WP-180 P2-22 (obsolete & exited snapshots)` | `AUDIT180 ... manual`（`repro.patch` 与真实导航 `navigation.patch` 均通过：`summary: 'cancelled', detail: 'cancelled', loading: false, paused: false, retry: false`） |

### 16.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第八轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT180 --silent=false` | 通过 | `2 文件 10 / 0 / 69` | `1.74s`；全部 10 项 `AUDIT180` 100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t AUDIT180 --silent=false` | 通过 | `1 文件 6 / 0 / 35` | `810ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前五轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t "AUDIT169\|AUDIT172\|AUDIT174\|AUDIT176\|AUDIT178" --silent=false` | 通过 | `2 文件 32 / 0 / 68` | `2.83s`；全部 32 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1598 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1598` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | 0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 879 / 0 / 0` | `51.33s`（较 WP-179 的 865 项净增 14 项永久回归：WP-180 9 项 + WP-181 5 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `938ms` + Tauri Rust `12.35s`；整体退出码 `0` |

### 16.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §15.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第八轮复审收敛闭环判定**：P2-21 / P2-22（WP-180）与 P2-20（WP-181）以统一异步状态不变量（单调摘要应用守卫、单调权威委托快照收敛、跨内容与元数据统一因果逻辑时钟）零冲突合入本地 `main`，累计八轮审核 36 项缺陷（含本轮 10 项 `AUDIT180` + 6 项真实导航 + 前五轮 32 项历史独立复现共 42/42）、97 文件 879 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 17. 复审九轮异步边界收口验证（WP-182～WP-184）

> **范围声明**：本节记录对 Astra 第九轮复审（基线 `fd91c75`，覆盖 3 项 P2 异步并发与重试边界问题 **P2-23**、**P2-24**、**P2-25**）并行完成 WP-182、WP-183、WP-184 修复并零冲突合入本地 `main`（`856651e` + `458c0a0` + `3869a9d`）后的合并全量复验结果，包括合并后全部 12 项 `AUDIT182` + 真实导航入口 `navigation.patch`（6/6）+ 全部 42 项前六轮历史独立复现（`AUDIT169`～`AUDIT180`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-fd91c75/{repro.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 17.1 第九轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-182（`wp/182-memory-concurrent-read-guard` `3dd6baf` → `856651e`，修复 P2-23）+ WP-183（`wp/183-run-detail-cross-source-version` `7e4f165` → `458c0a0`，修复 P2-24）+ WP-184（`wp/184-sync-summary-retry-isolation` `9d7e0b7` → `3869a9d`，修复 P2-25） |
| 复审基线与合入 SHA | 复审基线 `fd91c75` / 本地 `main` 合入 `856651e` + `458c0a0` + `3869a9d` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 17.2 Astra 第九轮复审 3 项前端缺陷逐条复验对照表（P2-23 ～ P2-25）

| 缺陷编号 | 级别 | 归属修复包 | 第九轮复审复现问题（对照 `/tmp/braid-review-fd91c75/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-23** | P2 | WP-182 | 先发起 `botList`/`botGet` 并暂缓读盘，再发起 `loadMemory` 读到 V1；外部改写 V2 后早发元数据先读盘并落地 V2，随后晚发 `loadMemory` 返回 V1 因 `memStartedAt >= lastApplied` 回退摘要并误解锁用 V1 替换草稿 | **通过**：`loadMemory` 在发起前同步捕获 `revAtStart`，结合 `memStartedAt < lastApplied` 与在途变更判定 `currentSummaryRev !== revAtStart` 丢弃迟到 V1（返回 `null`），保留 V2 摘要、`memoryStale: true`、用户草稿并锁定采用/覆盖；同时保持 `AUDIT180 undo`（`V1→V2→V1`）、`AUDIT178 lateV1/currentV2` 与并发未变更 V1 元数据正常通过 | `bots.test.tsx` → `WP-182 P2-23`（`list`/`profile`/`listFresh`/`profileFresh` + 新鲜重载恢复）、`WP-182 P2-23 control` | `AUDIT182 memory read overlaps` 4/4 通过（`list`/`profile`：`adopt: false, stale: true, summaryMatches: true`；`listFresh`/`profileFresh`：`adopt: true, stale: false`） |
| **P2-24** | P2 | WP-183 | 历史列表 `runsPagesByBot` 已刷新取得 `cancelled rev 3`，而 `summaries[].currentRun` 仍滞后在 `planning rev 1`；被取代的旧详情返回 `awaitingPlan rev 2` 因 `currentRun.id` 命中短路跳过分页摘要，覆写详情/摘要并清掉新请求的 loading 或错误态 | **通过**：`loadRunDetail` 单调收敛段同时收集 `summaries[].currentRun` 与 `runsPagesByBot` 两个来源的同一 `runId` 摘要，按 `(revision, updatedAt)` 偏序取最新权威摘要集合；低于任一已知来源版本的响应严格返回 `null`，保留 `runsById`、`summaries`、新请求 `loading` 与错误态 | `stores/bots.test.ts` → `WP-183 P2-24`（`manualPending`/`manualFailed`/`summaryCurrent`）、`WP-183 P2-24 positive control & cross-source precedence` | `AUDIT182 obsolete detail vs refreshed history` 3/3 通过（`manualPending` 保持 `loading: true`、`manualFailed` 保持 `error: true`、`summaryCurrent` 收敛 `cancelled`） |
| **P2-25** | P2 | WP-184 | 停止后摘要已确认 `cancelled`，控制器另一次 `botList` 轮询挂起期间首次 `botRunGet` 瞬时失败；`syncDetailRetrySchedule` 与 `runDetailRetry` 因 `activeSummaryRefreshes > 0` 直接返回，120 秒内无退避重试 | **通过**：移除 `activeSummaryRefreshes > 0` 阻塞守卫并清理该计数器；引入 `preExistingRetryFp` 与 `attemptedDetailFpByRun` 保证正常轮询发现新指纹 0ms 首拉、已耗尽/退避中零额外请求，同时让已知陈旧委托在 `botList` 挂起期间独立完成 1s→16s 有限退避恢复（保留隐藏页暂停、上限耗尽与 `dispose` 零泄漏） | `sync.test.ts` → `WP-184 P2-25`（5 项）、`WP-184 P2-25 (guards during hung botList)`、`WP-184 P2-25 (handoff & non-regression)` | `AUDIT182 stopAll with concurrent requests` 5/5 通过（`pendingList`/`laterPoll` 在放行挂起列表前即 `calls: 2, detail: 'cancelled', loading: false, retry: false`） |

### 17.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第九轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t AUDIT182 --silent=false` | 通过 | `2 文件 12 / 0 / 81` | `1.64s`；全部 12 项 `AUDIT182` 100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t AUDIT180 --silent=false` | 通过 | `1 文件 6 / 0 / 42` | `815ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前六轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bots/bots.test.tsx src/features/bot-shell/sync.test.ts -t "AUDIT169\|AUDIT172\|AUDIT174\|AUDIT176\|AUDIT178\|AUDIT180" --silent=false` | 通过 | `2 文件 42 / 0 / 80` | `3.20s`；全部 42 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1600 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1600` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | 0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts` + `@braid/desktop` | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 895 / 0 / 0` | `50.98s`（较 WP-181 的 879 项净增 16 项永久回归：WP-182 5 项 + WP-183 4 项 + WP-184 7 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `906ms` + Tauri Rust `12.02s`；整体退出码 `0` |

### 17.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §16.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第九轮复审收口闭环判定**：P2-23（WP-182）、P2-24（WP-183）与 P2-25（WP-184）已零冲突合入本地 `main`，累计九轮审核 39 项缺陷（含本轮 12 项 `AUDIT182` + 6 项真实导航 + 前六轮 42 项历史独立复现共 54/54）、97 文件 895 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 18. 复审十轮异步一致性与去重收口验证（WP-185～WP-187）

> **范围声明**：本节记录对 Astra 第十轮复审（基线 `5081dd1`，覆盖 3 项 P2 + 1 项 P3 存量并发与重试边界问题 **P2-26**、**P2-27**、**P2-28**、**P3-01**，零本轮新增回归）并行完成 WP-185、WP-186、WP-187 修复并零冲突合入本地 `main`（`01d2cb4` + `bedc6a9` + `d6393b9`）后的合并全量复验结果，包括合并后全部 15 项 `AUDIT185` + 真实导航入口 `navigation.patch`（6/6）+ 全部 53 项前七轮历史独立复现（`AUDIT169`～`AUDIT182`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-5081dd1/{all-new.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 18.1 第十轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-185（`wp/185-memory-metadata-reverify` `3bb4b51` → `01d2cb4`，修复 P2-26）+ WP-186（`wp/186-run-detail-history-version-guard` `e699402` → `bedc6a9`，修复 P2-27 / P2-28）+ WP-187（`wp/187-sync-resume-backoff-dedup` `ae6e8be` → `d6393b9`，修复 P3-01） |
| 复审基线与合入 SHA | 复审基线 `5081dd1` / 本地 `main` 合入 `01d2cb4` + `bedc6a9` + `d6393b9` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 18.2 Astra 第十轮复审 4 项前端缺陷逐条复验对照表（P2-26 ～ P3-01）

| 缺陷编号 | 级别 | 归属修复包 | 第十轮复审复现问题（对照 `/tmp/braid-review-5081dd1/all-new.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-26** | P2 | WP-185 | 已加载 V2 冲突预览时，外部修改磁盘至 V3，先发起的 `botList`/`botGet` 延后读盘取得 V3 却因 `memStartedAt < lastMemApplied` 被静默丢弃，点击「采用最新版本替换草稿」误采用旧 V2 丢弃用户草稿 | **通过**：`stores/bots.ts` 在重叠元数据观察到与已打开冲突预览不同的 `memoryRevision` 时不回滚摘要，原子锁止 `memoryConflictServerLoadedByBot` 并触发有界单次轻量 `botGet` 核实（证实磁盘为 V3 则推进摘要并置 `memoryStale: true` 保持锁止，证实仍为 V2 则重新解锁，RPC 失败维持安全锁止）；`BotMemoryTab.tsx` 移除滞后本地态实现零帧延迟锁止 | `bots.test.tsx` → `WP-185 P2-26`（`list`/`profile`/`listUnchanged`/`profileUnchanged` + 并发分歧合并与核实失败安全锁止回归，共 5 项） | `AUDIT185 newer disk observation` 4/4 通过（`list`/`profile`：`adopt: false, stale: true, editor: 'my unsaved draft', disk: 'external V3', summaryMatches: true`；`listUnchanged`/`profileUnchanged`：`adopt: true, stale: false`） |
| **P2-27** | P2 | WP-186 | 仅刷新历史页取得 `cancelled rev 3` 且仅有单条未被取代的旧 `loadRunDetail` 返回 `awaitingPlan rev 2` 时，绕过 WP-183 跨来源校验覆写详情与摘要，聊天页重现「待确认执行计划」与可点击的「确认并派发」按钮 | **通过**：`loadRunDetail` 对被取代与未被取代响应统一执行跨 `summaries[].currentRun` + `runsPagesByBot` 的 `(revision, updatedAt)` 单调校验；过旧未取代响应拒绝调用 `applyRunSnapshot`，清理自身加载/在途状态并按最新权威摘要指纹触发至多 1 次有界后台补拉收敛 | `stores/bots.test.ts` → `WP-186 P2-27`（`manual`/`background`/`current` + `bounded backfill guard`，共 4 项） | `AUDIT185 refreshed history` 3/3 通过 + `AUDIT185UI` 3/3 通过（真实组件下 `rowAfter` 均含「已取消」、`plan: false`、`sendEnabled: false`、`AFTER` 全 `cancelled` 且 `poll: false`） |
| **P2-28** | P2 | WP-186 | 停止成功后摘要、详情与历史均已收敛至 `cancelled rev 3` 且活动轮询已停，迟到的 `loadRuns(botId, true)` 重置分页直接用 `page.items` 替换历史行，持久回退为 `awaitingPlan rev 2` | **通过**：`loadRuns` 新增单调偏序对账器 `pickFresherSummary`，对 `page.items` 逐行与现有缓存页 `runsPagesByBot`、`summaries[].currentRun` 及 `runsById` 取最新权威状态；`reset === true` 严格保持第一页成员边界、`nextCursor` 与 `hasMore` 不混入旧页条目 | `stores/bots.test.ts` → `WP-186 P2-28`（`reset`/`current` + `pagination boundary & cross-source reconciliation`，共 3 项） | `AUDIT185 late history page after stopAll` 2/2 通过（`reset`/`current` 均保持 `history: 'cancelled', revision: 3`）+ `AUDIT185UI page` 通过 |
| **P3-01** | P3 | WP-187 | 窗口恢复 `resume`（或手动 `triggerRefresh`）发起的 `botList` 迟到返回同指纹时，该 Run 已启动独立退避重试，控制器未排除 `resume`/`manual` 导致在退避定时前 10ms 额外发起重复 `botRunGet` | **通过**：`sync.ts` `runSummaryRefresh(source)` 将同指纹已尝试（`attemptedDetailFpByRun`）或已退避/已耗尽（`entry.attempts > 0 || entry.exhausted`）的排除条件推广至全部刷新来源（含 `resume`/`manual`），同时完整保留快速 `resume`/`manual` 的 0ms 立即拉取与新指纹 0ms 立即拉取 | `sync.test.ts` → `WP-187 P3-01`（`resume hung/late/normal`、`triggerRefresh manual late/normal`、`new fingerprint on late resume & manual botList`，共 6 项） | `AUDIT185 retry while resume list is pending` 3/3 通过（`hung`/`late` 严格 `[1000, 3000, 7000, 15000, 31000]`，`normal` 严格 `[0, 1000, 3000, 7000, 15000, 31000]`，`exhausted: true`） |

### 18.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第十轮复现补丁合并回放（临时注入后自动还原） | `all-new.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t AUDIT185` | 通过 | `2 文件 15 / 0 / 92` | `5.26s`；全部 15 项 `AUDIT185`（含 3 项真实组件 `AUDIT185UI`）100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t AUDIT180` | 通过 | `1 文件 6 / 0 / 48` | `819ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前七轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t "^(?!.*WP-170).*AUDIT(169\|172\|174\|176\|178\|180\|182)"` | 通过 | `2 文件 53 / 0 / 92` | `3.44s`；全部 53 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1602 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1602` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `450` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `369ms`；0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts`（`86ms`）+ `@braid/desktop`（`1.3s`） | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `97 文件 913 / 0 / 0` | `52.03s`（较 WP-184 的 895 项净增 18 项永久回归：WP-185 5 项 + WP-186 7 项 + WP-187 6 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `1.07s` + Tauri Rust `12.58s`；整体退出码 `0` |

### 18.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §17.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第十轮复审收口闭环判定**：P2-26（WP-185）、P2-27 / P2-28（WP-186）与 P3-01（WP-187）已零冲突合入本地 `main`，累计十轮审核 43 项缺陷（含本轮 15 项 `AUDIT185` + 6 项真实导航 + 前七轮 53 项历史独立复现共 74/74）、97 文件 913 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 19. 复审十一轮实时 Broker 兼容与竞态收口验证（WP-188～WP-189）

> **范围声明**：本节记录对 Astra 第十一轮复审（基线 `29a8551`，覆盖 1 项 P1 + 2 项 P2 回归缺陷 **P1-05**、**P2-29**、**P2-30**）并行完成 WP-188、WP-189 修复并零冲突合入本地 `main`（`21a7430` + `1f16b84`）后的合并全量复验结果，包括合并后全部 13 项 `AUDIT188`（`repro.patch`）+ 真实导航入口 `navigation.patch`（6/6）+ 全部 68 项前八轮历史独立复现（`AUDIT169`～`AUDIT185`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-29a8551/{repro.patch,detail.patch,memory.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 19.1 第十一轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-188（`wp/188-detail-broker-and-retry-guard` `3d5e4f6` → `21a7430`，修复 P1-05 / P2-29）+ WP-189（`wp/189-memory-reverify-race-guard` `8ec78a9` → `1f16b84`，修复 P2-30） |
| 复审基线与合入 SHA | 复审基线 `29a8551` / 本地 `main` 合入 `21a7430` + `1f16b84` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 19.2 Astra 第十一轮复审 3 项前端缺陷逐条复验对照表（P1-05、P2-29、P2-30）

| 缺陷编号 | 级别 | 归属修复包 | 第十一轮复审复现问题（对照 `/tmp/braid-review-29a8551/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P1-05** | P1 | WP-188 | 首次加载详情连续两次不满足摘要被拒收后，Store 仅清零 `runLoadingById` 且无错误/拒收标记，触发 `BotChatTab`、`BotRunsTab`、`BotsView` 自动水合 `useEffect` 紧密循环重拉（13 次后被测试保护截断） | **通过**：新增权威指纹级 `runDetailStaleRejectedFingerprintById`、`selectAuthoritativeRunFingerprint`、`selectIsRunDetailStaleRejected` 与后台同指纹去重；首次加载补拉仍拒收时记录陈旧拒收指纹且不再闪烁 `loading`，组件自动水合立刻停机并将后续恢复交由 `BotShellSyncController` 有界退避（每拍 1 次请求）、摘要版本推进或空详情区显式“重试刷新详情”按钮 | `stores/bots.test.ts`（+4）与 `bots-detail-hydration.test.tsx`（8 项，覆盖 Chat/Runs 持续陈旧 2 次停机、`staleOnce` 第 2 次收敛、版本推进解阻、手动重试与控制器 1s→16s 退避耗尽闭环） | `AUDIT188` `stale` / `runsStale` 均 `calls: 2, cached: undefined, loading: false, error: false`；`staleOnce` `calls: 2, cached: 'cancelled'`；`plain`/`runsPlain` `calls: 1` |
| **P2-29** | P2 | WP-188 | Rust `BotRunner::bot_list` 将内存 `ApprovalBroker`/`QuestionBroker` 实时待办叠加到活跃委托的 `summary.currentRun.pendingCount`/`pendingKind`，但持久化 `bot_run_get` 步骤仍为 `running`，导致同 `revision` 同 `updatedAt` 合法详情被误判过期拒收 | **通过**：新增 `isPersistedRunSummaryBehind` 区分持久化字段新鲜度与活跃委托实时 Broker 叠加（`isCachedRunStale` 与 `loadRunDetail` 同步放行，严格保留全部持久化字段与非活跃 `pendingCount`/`pendingKind` 校验）；`applyRunSnapshot` 与 `loadRuns` 对同 `runId` 同 `revision` 活跃快照保留实时 `pendingCount`/`pendingKind` 与 `pendingActions` | `stores/bots.test.ts`（WP-188 P2-29 实时 approval/question 单次水合、计数保留与持久化/非活跃护栏）与 `bots-detail-hydration.test.tsx`（Chat/Runs 实时审批与提问） | `AUDIT188` `approval` / `question` / `runsApproval` 均 `calls: 1, cached: 'planning', loading: false, error: false, pending: 1`；`storeOnly` `calls: 1, result: 'planning', cached: 'planning'` |
| **P2-30** | P2 | WP-189 | WP-185 新增的轻量二次核实读取 V2 后暂缓返回，期间先发起的普通 `botGet`/`botList` 晚读盘落地 V3 并锁止预览；迟到核实因 `verifyStartedAt > lastMemApplied` 将摘要回滚为 V2、清除 `memoryStale` 并重新解锁陈旧冲突预览 | **通过**：新增每 Bot 单调 `memoryRevApplySeq` 与结构化在途核实记录；`reverifyMemoryRevisionOnDisagreement` 启动前捕获 `revAtStart` 与 `cachedRevAtStart`，交付时严格拦截新操作/重载取代、在途摘要偏离基线（V2→V3）及未见第三版本污染三类竞态，同时保持同版本分歧合并单次 `botGet` 与 `unchanged` 正常解锁 | `bots.test.tsx` → `WP-189 P2-30`（`newProfile`/`newList`/`unchanged`/`reload` + 同版本合并与未见第三版本污染回归，共 5 项） | `AUDIT188 re-verification races with` 4/4 通过（`newProfile`/`newList`：`verifiedV2: true, adopt: false, stale: true, editor: 'my unsaved draft', disk: 'external V3', summaryMatches: true`；`unchanged`/`reload`：`adopt: true, stale: false`） |

### 19.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第十一轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx -t AUDIT188` | 通过 | `1 文件 13 / 0 / 49` | `2.58s`；全部 13 项 `AUDIT188`（9 项详情/Broker + 4 项记忆核实）100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t AUDIT180` | 通过 | `1 文件 6 / 0 / 48` | `836ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前八轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t "^(?!.*WP-170).* > AUDIT(169\|172\|174\|176\|178\|180\|182\|185)"` | 通过 | `2 文件 68 / 0 / 97` | `7.48s`；全部 68 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1604 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.1m`；0 console errors、0 page errors、临时 `target/e2e-1604` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `451` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `342ms`；0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts`（`84ms`）+ `@braid/desktop`（`1.2s`） | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `98 文件 930 / 0 / 0` | `51.75s`（较 WP-187 的 913 项净增 17 项永久回归：WP-188 12 项 + WP-189 5 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `948ms` + Tauri Rust `12.08s`；整体退出码 `0` |

### 19.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §18.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第十一轮复审收口闭环判定**：P1-05 / P2-29（WP-188）与 P2-30（WP-189）已零冲突合入本地 `main`，累计十一轮审核 46 项缺陷（含本轮 13 项 `AUDIT188` + 6 项真实导航 + 前八轮 68 项历史独立复现共 87/87）、98 文件 930 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 20. 复审十二轮停止去重隔离与恢复核实收口验证（WP-190～WP-191）

> **范围声明**：本节记录对 Astra 第十二轮复审（基线 `5f89c14`，零 P0/P1，覆盖 2 项 P2 问题 **P2-31**、**P2-32**）并行完成 WP-190、WP-191 修复并零冲突合入本地 `main`（`f5f8815` + `527634e`）后的合并全量复验结果，包括合并后全部 14 项 `AUDIT190`（`repro.patch`）+ 真实导航入口 `navigation.patch`（6/6）+ 全部 81 项前九轮历史独立复现（`AUDIT169`～`AUDIT188`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-5f89c14/{repro.patch,stopall.patch,memory.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 20.1 第十二轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-190（`wp/190-stopall-detail-dedup-isolation` `b9a545b` → `f5f8815`，修复 P2-31）+ WP-191（`wp/191-memory-restore-reverify-guard` `0d2d993` → `527634e`，修复 P2-32） |
| 复审基线与合入 SHA | 复审基线 `5f89c14` / 本地 `main` 合入 `f5f8815` + `527634e` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 20.2 Astra 第十二轮复审 2 项前端缺陷逐条复验对照表（P2-31、P2-32）

| 缺陷编号 | 级别 | 归属修复包 | 第十二轮复审复现问题（对照 `/tmp/braid-review-5f89c14/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-31** | P2 | WP-190 | 点击“停止全部 Bot”确认取消后若紧随其后的 `botList` 失败，本地摘要指纹未变导致 `loadRunDetail` 后台去重误复用停止前在途请求（`after: 0`）；持续异常 120s 不恢复，放行旧详情则重现“待确认执行计划”与可点击的“确认并派发” | **通过**：新增 `stopInvalidatedDetailSeq` 与 `stopConfirmedNonActiveStatus`；`stopAll()` 收到停止报告后立即为 `report.items` 清理停止前 `inflightRunDetails`/`inflightSyncDetails` 及成对 `runLoadingById`/`runLoadingTargetFingerprintById`、记录停止边界序号与已确认非活跃状态；`loadRunDetail` 仅允许复用停止后发起的后台请求，并在活跃/被取代双分支严格拒收已停机委托的迟到活动快照，同时保留 WP-186 `P2-27` 与无关委托隔离 | `sync.test.ts`（+8：`WP-190 P2-31` 全 6 模式 + 迟到旧快照不闪烁 + 停止后合法复用/无关隔离）与 `bots-detail-hydration.test.tsx`（+4：`WP-190 P2-31 UI` 四场景） | `AUDIT190 stopAll fallback` 6/6 全部 `after: 1, detail: 'cancelled', summary: 'cancelled', loading: false, paused: false`；`AUDIT190UI` 3/3 全部 `after: 1, detail: 'cancelled', plan: false, canSend: false` |
| **P2-32** | P2 | WP-191 | 磁盘发生 `V1 → V2 → V1` 还原时，第二条先发重叠元数据读到恢复后的 V1 并在核实在途期间到达；因 V1 已在 `triggeredByRevs` 中被误当成重复旧通知，导致核实返回 V2 后误解锁陈旧冲突预览 | **通过**：在 `inflightMemoryReverifications` 追踪 `sawRepeatedDisagreementWhileInFlight` 并新增 **Case C2**：首轮核实返回基线版本且在途期间收到重复分歧时，发起至多 1 次有界确认 `botGet`（`followUpDepth < 1`）精准区分 `restoreList`/`restoreProfile`（读到 V1，更新摘要并置 `memoryStale: true` 保持锁止）与 `duplicate`（确认仍为 V2，同步解锁）；3+ 条链深度耗尽或确认失败均 fail-closed 锁止且零递归，完整保留同步采用契约 | `bots.test.tsx` → `WP-191 P2-32`（`restoreList`/`restoreProfile`/`duplicate`/`third`/`reload` + 3 条重叠链深度上限失败关闭与确认 RPC 异常回归，共 6 项） | `AUDIT190 conflict preview with overlapping disk restore` 5/5 通过（`restoreList`/`restoreProfile`：`adopt: false, stale: true, editor: 'my unsaved draft', disk: 'initial memory v1', summaryMatches: true`；`duplicate`/`reload`：`adopt: true, stale: false`；`third`：`adopt: false, stale: true`） |

### 20.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第十二轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t AUDIT190` | 通过 | `2 文件 14 / 0 / 111` | `1.75s`；全部 14 项 `AUDIT190`（9 项 `stopAll` + 5 项记忆恢复）100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t " > AUDIT180"` | 通过 | `1 文件 6 / 0 / 56` | `824ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前九轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t "^(?!.*WP-170).* > AUDIT(169\|172\|174\|176\|178\|180\|182\|185\|188)"` | 通过 | `2 文件 81 / 0 / 111` | `8.62s`；全部 81 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1606 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1606` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `451` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `340ms`；0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts`（`79ms`）+ `@braid/desktop`（`1.2s`） | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `98 文件 948 / 0 / 0` | `52.03s`（较 WP-189 的 930 项净增 18 项永久回归：WP-190 12 项 + WP-191 6 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `865ms` + Tauri Rust `12.08s`；整体退出码 `0` |

### 20.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §19.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第十二轮复审收口闭环判定**：P2-31（WP-190）与 P2-32（WP-191）已零冲突合入本地 `main`，累计十二轮审核 48 项缺陷（含本轮 14 项 `AUDIT190` + 6 项真实导航 + 前九轮 81 项历史独立复现共 101/101）、98 文件 948 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。

---

## 21. 复审十三轮停止计划守卫与重载失败锁止收口验证（WP-192～WP-193）

> **范围声明**：本节记录对 Astra 第十三轮复审（基线 `d82f28c`，零 P0/P1、零新引入回归，覆盖 2 项存量 P2 问题 **P2-33**、**P2-34**）并行完成 WP-192、WP-193 修复并零冲突合入本地 `main`（`b81a2d4` + `f4ad0ff`）后的合并全量复验结果，包括合并后全部 13 项 `AUDIT192`（`repro.patch`）+ 真实导航入口 `navigation.patch`（6/6）+ 全部 95 项前十轮历史独立复现（`AUDIT169`～`AUDIT190`）、永久自动化回归固化、Bots Playwright E2E（12/12）与全仓 `pnpm check`。仍严格区分 **(A) Mock 浏览器 E2E 与前端单测（`mockApi` / `pnpm dev:web` / Vitest）**、**(B) 真实 Rust 离线内核 + SQLite `0009` + 真实磁盘 `MEMORY.md` + 临时 Git 仓库集成测试** 与 **(C) 未实测真机范围**。复审复现补丁 `/tmp/braid-review-d82f28c/{repro.patch,stopall.patch,memory.patch,navigation.patch,prior.patch}` 仅作只读核验后即刻还原，未合入仓库。

### 21.1 第十三轮复审修复复验基线与环境

| 项 | 值 |
|---|---|
| 修复与验收工作包 | WP-192（`wp/192-stopall-plan-confirm-guard` `7df0eb2` → `b81a2d4`，修复 P2-33）+ WP-193（`wp/193-memory-reload-failure-lock` `4794bd4` → `f4ad0ff`，修复 P2-34） |
| 复审基线与合入 SHA | 复审基线 `d82f28c` / 本地 `main` 合入 `b81a2d4` + `f4ad0ff` |
| 复验日期 | 2026-12-30 |
| 操作系统与工具链 | Linux `x86_64` · `rustc 1.98.0` / `node v22.23.2` / `pnpm 10.27.0` / `git 2.43.0` |
| 构建缓存配置 | 主仓库原生 `target/`（`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=6`） |
| 契约版本 | `v1.67`（未发生任何契约或 Rust 代码变更） |

### 21.2 Astra 第十三轮复审 2 项前端缺陷逐条复验对照表（P2-33、P2-34）

| 缺陷编号 | 级别 | 归属修复包 | 第十三轮复审复现问题（对照 `/tmp/braid-review-d82f28c/repro.patch`） | 修复后复验结果 | 永久自动化回归测试名（Vitest） | 合并后复现补丁验证证据 |
|---|---|---|---|---|---|---|
| **P2-33** | P2 | WP-192 | 计划卡片已打开时点击“停止全部 Bot”，停止报告已确认 `cancelled`，但在 `botRunGet` 或 `botList` 延迟/失败期间（`slowDetail`/`errorDetail`/`listError`/`slowList`），页面仍显示可点击的“确认并派发”且发出无效 `botPlanConfirm` IPC | **通过**：将终态确认表提升为响应式 `stopConfirmedNonActiveStatusByRunId`（按 `runId` 仅记录 `!isBotRunActiveStatus` 终态，绝不误伤 `reconciling`/活跃态、不被 `lastStopReport` 覆盖且不人为篡改缓存 `status`）；导出 `selectIsRunPlanActionBlocked` 并在 `confirmPlan` 入口做 `[invalidStateTransition]` 拦截（0 IPC），同步在 `BotChatTab`、`BotRunsTab`、`BotPlanConfirmCard` 三层即时收起/禁用计划确认 | `bots-detail-hydration.test.tsx`（+12：`WP-192 P2-33` Chat 与 Runs 双页签 × 5 模式 + `lastStopReport` 覆盖与无关 Bot 隔离 + `reconciling` 保护与卡片纵深禁用） | `AUDIT192 already open plan after stop` 5/5 全部 `calls: 0, plan: false, canSend: false`（4 项挂起/失败保留真实待补拉，1 项 `normal` 收敛 `cancelled`） |
| **P2-34** | P2 | WP-193 | 磁盘外部更新 V2 → V3 后重新加载失败（顶部重载 `error`、冲突面板重载 `panel` 或切页 `remount`），旧 V2 冲突预览仍保持解锁导致点击采用丢失草稿；且更早发起的第 1/2 轮在途核实（`pendingVerify`/`pendingFollowUp`）迟到后会重新解锁旧 V2 | **通过**：`loadMemory` `catch` 分支在存在冲突态、已解锁冲突预览或在途核实时，立即推进统一逻辑时钟 `recordMemoryRevApplied(botId, ++memoryRevClock)` 并标记在途核实已污染（使更早 depth-0 核实与 depth-1 跟进确认命中 Case A 无副作用返回并抑制无效跟进），同时置 `memoryConflictServerLoadedByBot = false` 与 `memoryStaleByBot = true`，完整保留草稿、冲突与错误提示直至后续重载成功 | `bots.test.tsx` → `WP-193 P2-34`（8 模式参数化 + `follow-up suppression` 回归，共 9 项，覆盖 UI 锁止、Store 覆盖拒收与重试恢复） | `AUDIT192 conflict preview after reload` 8/8 通过（5 项失败模式全部 `error: true, adopt: false, overwrite: false, stale: true, editor: 'my unsaved draft', conflict: true`；`retry`/`success`/`unchanged` 全部同步采用最新内容） |

### 21.3 合并后全量复验命令与门禁实测数据（本地 `main`）

| # | 验证层级 | 执行命令 | 结果 | 通过 / 失败 / 跳过 | 耗时 / 备注 |
|---|---|---|---|---|---|
| 1 | 第十三轮复现补丁合并回放（临时注入后自动还原） | `repro.patch` → `vitest run src/features/bots/bots.test.tsx -t AUDIT192` | 通过 | `1 文件 13 / 0 / 64` | `2.22s`；全部 13 项 `AUDIT192`（5 项 `stopAll` 计划守卫 + 8 项记忆重载失败）100% 通过，验证后已自动还原无残留 |
| 2 | 真实导航入口补丁回放（临时注入后自动还原） | `navigation.patch` → `vitest run src/features/bot-shell/sync.test.ts -t " > AUDIT180"` | 通过 | `1 文件 6 / 0 / 56` | `812ms`；真实 `openBotWorkspace` 路径下全部 6 项通过，验证后已自动还原 |
| 3 | 前十轮历史复现补丁合并回放（临时注入后自动还原） | `prior.patch` → `vitest run src/features/bot-shell/sync.test.ts src/features/bots/bots.test.tsx -t "^(?!.*WP-170).* > AUDIT(169\|172\|174\|176\|178\|180\|182\|185\|188\|190)"` | 通过 | `2 文件 95 / 0 / 120` | `9.03s`；全部 95 项历史独立复现零回归，验证后已自动还原无残留 |
| 4 | Mock 浏览器 E2E（Chromium） | `BRAID_E2E_PORT=1608 pnpm e2e bots` | 通过 | `12 / 0 / 0` | `3.0m`；0 console errors、0 page errors、临时 `target/e2e-1608` 与历史截图已清理/还原 |
| 5 | 全仓门禁：`pnpm lint` | `biome ci .` | 通过 | `451` 文件 `0 errors`（1 条既有 `reef-surface.ts:8` warning） | `338ms`；0 报错 |
| 6 | 全仓门禁：`pnpm typecheck` | `pnpm -r run typecheck` | 通过 | `@braid/protocol-ts`（`78ms`）+ `@braid/desktop`（`1.2s`） | 0 错误 |
| 7 | 全仓门禁：`pnpm test` | `pnpm --filter @braid/desktop test` | 通过 | `98 文件 969 / 0 / 0` | `51.80s`（较 WP-191 的 948 项净增 21 项永久回归：WP-192 12 项 + WP-193 9 项） |
| 8 | 全仓门禁：`check:types` | `pnpm --filter @braid/protocol-ts check:types` | 通过 | `Protocol TypeScript bindings are up to date.` | Rust ↔ TS 契约 100% 同步 |
| 9 | 全仓门禁：`cargo fmt` & `cargo clippy` | `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings` | 通过 | 0 差异 / 0 警告 | 全工作区 target 无告警 |
| 10 | 全仓门禁：`cargo test --workspace` | `cargo test --workspace` | 通过 | `77 套件 870 / 0 / 26` | 离线核心、Tauri 13 条命令、网关回归零退化；26 项 `#[ignore]` 为真机 CLI/SSH/压测/Shell 用例 |
| 11 | 全仓门禁：`pnpm build --debug` | `pnpm build --debug` | 通过 | 产物 `target/debug/braid-desktop` | 前端 `871ms` + Tauri Rust `12.04s`；整体退出码 `0` |

### 21.4 未验证真机范围声明与最终判定

- **未验证真机范围**：与 §12.4 ～ §20.4 一致，Windows 真机 `GetFileInformationByHandle` 编译与 NTFS 硬链接/重解析点实测、真实已登录外部 CLI Agent、真实远端 OpenSSH 主机、macOS 与真实 Tauri WebView 窗口点测仍属未实测范围，正式挂签发版前须补验。
- **第十三轮复审收口闭环判定**：P2-33（WP-192）与 P2-34（WP-193）已零冲突合入本地 `main`，累计十三轮审核 50 项缺陷（含本轮 13 项 `AUDIT192` + 6 项真实导航 + 前十轮 95 项历史独立复现共 114/114）、98 文件 969 项 Vitest、12 项 Bots Playwright E2E 与 Rust 870 项测试全部通过。
