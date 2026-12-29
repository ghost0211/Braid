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
