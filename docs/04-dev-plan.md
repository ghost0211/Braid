# Braid 开发计划

> 版本：v0.1 草案　日期：2026-12-04
> 本计划按"多个开发会话并行"设计：每个工作包（WP）有独立任务卡、明确的文件归属和验收标准。任务卡在 [tasks/](./tasks/) 目录。

## 1. 里程碑总览

| 里程碑 | 主题 | 出口标准 | 预估会话·天 |
|---|---|---|---|
| M0 | 地基 | 工程能编译运行；契约冻结；前端能用 mock 数据跑起空壳 | 3 |
| M1 | agy MVP | 用 agy 完成真实任务：新建、流式会话、审批、看 diff、重启后历史在 | 15 |
| M2 | 双模型并行 | Codex 接入；worktree 并行；看板；通知；会话恢复 | 12 |
| M3 | 扩展 | Claude Code / 通用 ACP；终端；产物面板；转交与 fork | 9 |
| M4 | 发布 | 安装包与自动更新；E2E 与性能达标；中英文；macOS | 7 |

"会话·天"指一个开发会话专注工作一天的量，仅用于排期比较，不是精确工时。

## 2. 工作包清单

类型：R = Rust，F = 前端，RF = 两者都有。

| WP | 名称 | 类型 | 里程碑 | 波次 | 依赖 | 预估 |
|---|---|---|---|---|---|---|
| [WP-00](./tasks/WP-00-scaffold.md) | 工程脚手架与骨架占位 | RF | M0 | W0 | – | 1 |
| [SP-01](./tasks/SP-01-agy-acp-spike.md) | agy ACP 侦察 | 调研 | M0 | W0 | – | 0.5–1 |
| [WP-01](./tasks/WP-01-contracts.md) | 领域模型与接口契约 | RF | M0 | W0 | 00 | 1.5 |
| [WP-02](./tasks/WP-02-mock-provider.md) | Mock Provider、fixtures、前端 mockApi | RF | M0 | W1 | 01 | 1.5 |
| [WP-10](./tasks/WP-10-store.md) | SQLite 持久化 | R | M1 | W1 | 01 | 1.5 |
| [WP-12](./tasks/WP-12-acp-client.md) | 通用 ACP 客户端与共享进程池 | R | M1 | W1 | 01, SP-01 | 2.5 |
| [WP-15](./tasks/WP-15-app-shell.md) | 应用壳、设计系统、侧栏、命令面板 | F | M1 | W1 | 01 | 2.5 |
| [WP-19](./tasks/WP-19-git.md) | git 状态、轮次快照与 diff | R | M1 | W1 | 01 | 1.5 |
| [WP-11](./tasks/WP-11-core.md) | 核心会话管理 | R | M1 | W2 | 02, 10, 19 | 2.5 |
| [WP-13](./tasks/WP-13-provider-agy.md) | agy Provider | R | M1 | W2 | 12, SP-01 | 1.5 |
| [WP-16](./tasks/WP-16-conversation.md) | 会话视图 | F | M1 | W2 | 02, 15 | 3 |
| [WP-17](./tasks/WP-17-composer.md) | 输入框与新建任务页 | F | M1 | W2 | 02, 15 | 2 |
| [WP-20](./tasks/WP-20-changes-panel.md) | 右面板 Changes / Plan / Files / Info | F | M1 | W2 | 02, 15 | 2 |
| [WP-21](./tasks/WP-21-settings-onboarding.md) | 设置与首次启动引导 | F | M1 | W2 | 15 | 1.5 |
| [WP-14](./tasks/WP-14-tauri-bridge.md) | Tauri 桥接与真实 API | RF | M1 | W3 | 11, 13, 19 | 2 |
| [WP-18](./tasks/WP-18-approvals.md) | 审批卡片、收件箱、策略 | F | M1 | W3 | 16 | 1.5 |
| [WP-23](./tasks/WP-23-m1-integration.md) | M1 联调与验收 | RF | M1 | W4 | 全部 M1 | 2 |
| [WP-30](./tasks/WP-30-provider-codex.md) | Codex Provider | R | M2 | W5 | 23 | 3 |
| [WP-31](./tasks/WP-31-worktree.md) | worktree 隔离与合并 | RF | M2 | W5 | 23 | 2.5 |
| [WP-32](./tasks/WP-32-board.md) | 看板、全局状态、通知、搜索 | RF | M2 | W5 | 23 | 2.5 |
| [WP-33](./tasks/WP-33-usage.md) | 配额与用量 | RF | M2 | W5 | 23 | 1 |
| [WP-34](./tasks/WP-34-resume-recovery.md) | 会话恢复、崩溃恢复、并发上限 | R | M2 | W5 | 23 | 2 |
| [WP-35](./tasks/WP-35-review-revert.md) | 全屏审阅与按文件回滚 | RF | M2 | W5 | 23 | 1.5 |
| [WP-40](./tasks/WP-40-provider-claude-acp.md) | Claude Code 与通用 ACP Provider | R | M3 | W6 | 30 | 2 |
| [WP-41](./tasks/WP-41-terminal.md) | 集成终端 | RF | M3 | W6 | 23 | 2 |
| [WP-42](./tasks/WP-42-handoff-fork.md) | 转交与 fork | RF | M3 | W6 | 30, 31 | 2.5 |
| [WP-43](./tasks/WP-43-artifacts.md) | 产物面板 | F | M3 | W6 | 23 | 1.5 |
| [WP-50](./tasks/WP-50-packaging.md) | 打包、签名、自动更新 | R | M4 | W7 | M3 | 2 |
| [WP-51](./tasks/WP-51-e2e-perf.md) | E2E 与性能 | RF | M4 | W7 | M3 | 3 |
| [WP-52](./tasks/WP-52-i18n-a11y-macos.md) | 多语言、无障碍、macOS | RF | M4 | W7 | M3 | 2 |

## 3. 波次与并行度

```mermaid
flowchart LR
  WP00["WP-00 脚手架"] --> WP01["WP-01 契约"]
  WP01 --> WP02["WP-02 Mock"]
  WP01 --> WP10["WP-10 Store"]
  WP01 --> WP12["WP-12 ACP"]
  WP01 --> WP15["WP-15 应用壳"]
  WP01 --> WP19["WP-19 git"]
  WP02 --> WP11["WP-11 Core"]
  WP10 --> WP11
  WP19 --> WP11
  WP12 --> WP13["WP-13 agy"]
  WP02 --> WP16["WP-16 会话视图"]
  WP15 --> WP16
  WP02 --> WP17["WP-17 输入框"]
  WP15 --> WP17
  WP15 --> WP20["WP-20 右面板"]
  WP15 --> WP21["WP-21 设置引导"]
  WP11 --> WP14["WP-14 桥接"]
  WP13 --> WP14
  WP19 --> WP14
  WP16 --> WP18["WP-18 审批"]
  WP14 --> WP23["WP-23 M1 验收"]
  WP17 --> WP23
  WP18 --> WP23
  WP20 --> WP23
  WP21 --> WP23
```

| 波次 | 可并行会话数 | 工作包 | 说明 |
|---|---|---|---|
| W0 | 2 | WP-00 → WP-01；SP-01 | WP-00、WP-01 由同一会话串行完成；SP-01 另开一个会话并行 |
| W1 | 5 | WP-02、WP-10、WP-12、WP-15、WP-19 | 契约冻结后全部独立 |
| W2 | 6 | WP-11、WP-13、WP-16、WP-17、WP-20、WP-21 | 前端全部基于 mockApi |
| W3 | 2 | WP-14、WP-18 | 真实链路打通 |
| W4 | 1 | WP-23 | 联调、修 bug、录真实 fixtures |
| W5 | 6 | WP-30 ~ WP-35 | M2 全并行 |
| W6 | 4 | WP-40 ~ WP-43 | |
| W7 | 3 | WP-50 ~ WP-52 | |

关键路径：WP-00 → WP-01 → WP-10 → WP-11 → WP-14 → WP-23 → WP-30 → WP-42。

## 4. 让并行不打架的规则

### 4.1 骨架先行
WP-00 预先创建**所有** crate、feature 目录与占位导出，WP-01 预先创建所有 command 存根。之后各 WP 只填充自己的目录，不需要改注册点。

- Cargo workspace 的 `members` 和 `[workspace.dependencies]` 由 WP-00 一次性写全。
- 前端每个 feature 的 `index.ts` 导出固定名字的组件（见 WP-00 任务卡），应用壳只从这些固定路径导入。
- `src-tauri/src/commands/<模块>.rs` 存根由 WP-01 生成，WP-14 统一实现。
- 预期会用到的 npm 依赖由 WP-00 一次装好；新增依赖允许，但合并时若 lock 冲突，以 main 为准重新 `pnpm install`。

### 4.2 文件归属
每个 WP 任务卡列出"负责范围"，只能修改这些路径。确需改别人的文件时：
1. 小改动（如加一个导出）：在自己的 handoff 里写明，由合并者处理。
2. 契约改动：按 [02-architecture.md 第 10 节](./02-architecture.md) 流程。

### 4.3 共享只读
所有 WP 只读：`docs/`（除自己的 handoff）、`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/types.ts`。

### 4.4 Mock 优先
前端 WP 一律在 `pnpm dev:web`（浏览器 + mockApi）下开发和自测，不依赖 Rust 侧进度。Rust WP 一律用 mock provider 或录制回放做单测，真机测试标 `#[ignore]`。

## 5. Git 协作流程

1. 仓库主分支 `main`。每个 WP 在独立 git worktree 中开发，分支名 `wp/<编号>-<slug>`，如 `wp/16-conversation`。
2. 开工前 `git pull` 到最新 main。
3. 完成后自测通过（见任务卡验收标准），写 handoff，提交到自己的分支，不推送远端（由用户决定）。
4. 合并顺序按波次；同一波次内先合并 Rust 再合并前端。合并者跑 `pnpm check`（lint + typecheck + test + cargo test）全绿后才算完成。
5. 合并后由合并者在 [STATUS.md](./STATUS.md) 更新状态。开发会话不改 STATUS.md，避免并行分支在同一张表上冲突。

各会话的完整提示词与 worktree 准备命令见 [SESSIONS.md](./SESSIONS.md)。

## 6. 开发会话启动模板

为每个 WP 新开会话时，把下面这段作为第一条消息（替换编号）：

```text
你负责 Braid 项目的工作包 WP-16。
1. 先读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md 与 docs/tasks/WP-16-*.md。
2. 只修改任务卡"负责范围"内的文件；发现契约问题先停下来告诉我。
3. 在分支 wp/16-conversation 的独立 worktree 中开发。
4. 完成后按任务卡逐条自测验收标准，并写 docs/handoff/WP-16.md。
```

## 7. 每个 WP 的完成定义（DoD）

- 任务卡中的验收标准逐条通过，并在 handoff 中逐条列出证据（测试名、截图路径或命令输出）。
- `pnpm check` 全绿；新增代码有单测，覆盖核心逻辑。
- 没有修改负责范围以外的文件，或在 handoff 中逐一说明。
- 没有 TODO 未登记：遗留问题写入 handoff 的"遗留"一节。

## 8. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| codex app-server 为 experimental，协议变化 | WP-30 返工 | 以 `generate-json-schema` 为准，锁定最低版本，启动时版本检查 |
| agy ACP 实现与规范存在差异 | WP-13 映射偏差 | WP-13 先录制真实会话，基于真实数据写映射与测试 |
| Claude Code 本机未安装、接入方式待定 | M3 延期 | WP-40 开工前单独调研，必要时只做通用 ACP |
| 多任务同目录改动互相污染 diff | 用户困惑 | M2 默认推荐 worktree，同目录多任务时显式提醒 |
| Windows 子进程、路径、编码问题 | 隐性 bug | 统一 UTF-8；路径含空格与中文的用例进 fixtures；子进程挂 Job Object |
| 并行会话同时改 lock 文件 | 合并冲突 | 依赖预装；冲突时以 main 为准重装 |
