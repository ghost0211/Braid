# Braid 后续迭代路线图（v0.2.1 – v0.5.0）

> 本文档记录 `v0.2.0` 完成原 PRD Windows 端全部需求后，经确认的下一阶段产品演进规划与技术选型基线。具体工作包按波次拆卡至 `docs/tasks/WP-xx-*.md`。

## 1. 里程碑总览

| 版本 | 主题 | 核心交付 | 状态 |
|---|---|---|---|
| **v0.2.1** | 稳定性与高频体验精修（含报销仪表盘、全量 SSH 远程与 Claude Code） | WP-80 右面板溢出收拢与双语标识；WP-81 滚动落位根治与 SSH 新建目录；WP-82 用量统计与订阅报销仪表盘；WP-83 SSH 远程 Pi；WP-84 侧栏项目/无项目上下隔离；WP-85 SSH 远程 OpenCode 与自定义远程 ACP；WP-86 Claude Code（官方订阅与 DeepSeek 等网关兼容） | 已发布（2026-12-10） |
| **v0.3.0** | 工程效率与跨 Agent 评审闭环 | 双窗分屏、会话内搜索与非 Git 审阅降级；提示词模板库与工作区规范管理；跨 Agent 评审回路；会话 Markdown 导出与 AI Commit / PR 助手 | 规划中 |
| **v0.4.0** | Tailscale 远程接入、原生 Android 端、全 Agent 问卷与用量周期台账（Android 优先，iOS 后续） | 冻结 `docs/contracts/remote-gateway-v1.md`；WP-87~WP-94 全部合入 `main`（含远控网关、桌面配对 UI、原生 Android 端完整体验重构与 Y700 真机联调、全 Agent 交互式问卷、用量周期台账与 Providers 高密度设置页） | 已合入 `main`（待转正发布 `v0.4.0`） |
| **v0.5.0** | 分阶段多任务 DAG 自动编排引擎 | `Epic / OrchestrationRun` 编排模型、计划审批门禁、Worktree 自动派发与并行执行、测试门禁与跨 Agent 评审返工回路、安全合并与发版确认卡 | 规划中 |
| 独立支线 | **WP-52** macOS 适配 | macOS 窗口/标题栏/子进程回收/打包签名实机适配（待在 MacBook 环境补齐） | 暂缓 |

---

## 2. 分版本范围与技术选型

### v0.2.1：体验打磨与滚动稳定性收口
- **WP-80（已合入 `main`）**：右面板顶部工具栏窄宽自适应收拢（关闭按钮 `×` 固定不裁切、溢出标签收进 `···` 下拉菜单且激活项保活）；设置页语言项增加 `Globe` 图标与防迷路双语锚点（`界面语言 / Language`、`Interface Language / 语言`）。
- **WP-81（已合入 `main`）**：彻底修复短会话与长会话互切、源会话后台自动同步（`resetTask`）和虚拟列表动态测量时，会话意外落位到历史中部并弹出误报 `↓ 99+ 条新内容` 的滚动竞态问题；并在「添加 SSH 远程项目」弹窗支持新建远端目录（契约 `v1.20`）。
- **WP-82（已合入 `main`，从 v0.3.0 提前至 v0.2.1 交付）**：用量统计与订阅周期报销仪表盘（契约 `v1.21`：Braid SQLite 全量聚合 + OpenCode/Codex/Pi 本机日志只读去重扫描 + 官方实时额度联动 + 自定义订阅计费周期/费用/额度/手动补充 + 报销截图模式与 Markdown/CSV 导出）。
- **WP-83（已合入 `main`）**：SSH 远程主机支持一等 Pi Agent（`ssh:<host>:pi`，契约 `v1.22`：远端 `pi --version` 探测、`.bun/bin` 与 `.volta/bin` PATH 扩展、安全 `cd -P` 远端 RPC 会话/续聊/分支/升级与独立设置卡片）。
- **WP-84（已合入 `main`）**：侧栏项目列表区与「无项目会话」专区上下隔离（项目独立滚动、无项目会话贴底停靠、折叠收成单行、展开弹性限高内部独立滚动且支持拖拽分隔线微调持久化）。
- **WP-85（已合入 `main`）**：内置 SSH 远程 OpenCode（`ssh:<host>:opencode`）+ 自定义 ACP Agent 支持绑定任意 SSH 主机（`ssh:<host>:acp:<slug>`，契约 `v1.23`），解锁 Ubuntu 上 Hermes、OpenClaw 等任意 ACP CLI。
- **WP-86（已合入 `main`）**：Claude Code 完整适配（`crates/braid-provider-claude`，原生双向 `stream-json` 协议，一等支持官方 Claude 订阅并无缝兼容 API Key 与 DeepSeek 等第三方 Anthropic 兼容网关）。

### v0.3.0：工程效率与跨 Agent 评审闭环
按四条并行度高、风险低的能力线推进：
1. **阅读与审阅补齐**：
   - 双窗分屏（Split View）：支持在主内容区左右同时盯着两个进行中的会话（例如一边让 Codex 改代码、一边让 agy 做审查或查文档）。
   - 会话内 `Ctrl+F` 搜索高亮与上下跳转（复用已有虚拟列表跳转锚点）。
   - 非 Git 目录的 `ReviewView` 全屏审阅降级（沿用 WP-76 的持久化 `FileChanged` 事件流，补齐从 `ChangesPanel` 进全屏审阅的最后一块短板）。
2. **提示词模板库与工作区规范管理**：
   - 支持按全局或项目维度保存常用 Prompt Snippets，在 Composer 中通过 `/` 快速调用并填充占位参数。
   - 提供轻量入口快速浏览、编辑当前项目的 `AGENTS.md` / `.braid/rules.md` 规范文件。
3. **跨 Agent 自动评审链路**：
   - 实现 Agent 在独立 worktree 产出改动后，支持一键把当前 Diff 与任务上下文交给另一个 Agent（如 Codex ↔ agy）执行只读代码审查。
   - 评审报告中的问题条目支持一键回传原实现会话继续修订，并支持为项目配置验收命令门禁（如 `pnpm check`），跑绿后解锁安全合并。
4. **本地用量分析看板、导出与 Git 助手**：
   - 基于现有 SQLite 持久化事件统计按天/按周、按项目与按 Provider 的 Token 消耗、缓存命中率与耗时分布，零额外网络依赖。
   - 支持单会话导出干净 Markdown（可选折叠或保留工具调用摘要）。
   - 基于本机现有 `git` 与 `gh` CLI 提供一键生成 Commit Message 与 PR 草稿（所有推送与提交操作保持显式人工确认）。

### v0.4.0：Tailscale 远程接入、原生 Android 端与交互式问卷（Android 优先，iOS 后续）
- **核心架构选型（已定稿：桌面远控网关内嵌+独立无头 CLI + 原生 Android Kotlin / Jetpack Compose）**：
  - 冻结线协议：`docs/contracts/remote-gateway-v1.md`（统一 HTTP `/api/v1/*` + WebSocket `/ws/v1/events`、一次性配对码与二维码 URI、Bearer Token 哈希落盘与即时撤销、断线 `afterSeq` 零丢数补齐）。
  - 分波次零冲突落地：
    1. **WP-87（W1，已合入 `main`）**：`crates/braid-server` 核心库（供桌面端内嵌常驻）+ 独立无头 CLI（`braid-server serve / pair / devices`），默认绑定 Tailscale IPv4 或安全回退 `127.0.0.1`。
    2. **WP-89（W1，已合入 `main`）**：原生 Android 客户端（`apps/android/`，Kotlin + Jetpack Compose + Material 3），严格对齐 `remote-gateway-v1.md`，内置 Mock 网关模式，25 项单测与 Debug APK 全部通过并在联想 Y700 完成真机 Mock 走查。
    3. **WP-90（W1，已合入 `main`，契约 `v1.24`）**：跨 Agent 统一交互式问卷全链路（Antigravity `ask_question`、Codex `item/tool/requestUserInput`、Claude Code `AskUserQuestion`、Mock）+ 桌面端交互问卷卡片，并双保险根治待答问卷带图片附件触发 `-32602` 损坏原会话的问题。
    4. **WP-88（W2，已合入 `main`，契约 `v1.25`）**：桌面端 Tauri 内嵌 `RemoteGateway` 生命周期与设置页二维码配对/设备管理 UI，补齐网关侧问卷响应路由，并顺手修复先建空目录后初始化/克隆 Git 仓库时工作区 `is_git` 不自动刷新导致分支与 Worktree 隐藏的缺陷。
    5. **WP-91（W2，已合入 `main`，零契约变更）**：在 `braid-acp` 声明 `elicitation.form` 并实现标准 ACP `elicitation/create` 阻塞问卷往返（打通 OpenCode 与全部标准自定义 ACP），同时升级 Pi Agent `select` / `input` / `editor` 接入统一交互式问卷卡片、修复 Pi 扩展死循环卡死并补齐 `/reload` 与 `/compact`。
    6. **WP-92（W2，已合入 `main`，契约 `v1.26`）**：用量统计页去报销化并重塑为纯净的「用量统计与额度周期」台账，新增「当前额度周期」与「历史周期」表格（SVG 圆环使用率、重置倒计时、自然刷新/提前重置/订阅结束徽章、分页与从本地日志一键填充区间 Token）。
    7. **WP-93（W2，已合入 `main`，纯前端零契约变更）**：会话页右侧改为悬浮自动隐藏细滑块滚动条（静止隐藏、滚动或悬停右侧热区显现、支持拖拽）；Providers 设置页重构为顶部环境标签（本机 / 各 SSH 主机）+ 左侧 Agent 标签栏（默认彻底隐藏未检测 Agent）+ 右侧高密度详情与默认展开模型网格。
    8. **WP-94（W3，已合入 `main`，零后端契约变更）**：根治 Android 端 `GatewayRepository` 分页游标误取 `page.lastSeq` 导致长会话截断与永久“生成中…”、重构 `TranscriptReducer` 持久化集合增量快路径、对齐桌面端 WP-58 过程步骤默认折叠活动组与三档密度、补齐交互式问卷与统一待办收件箱、升级 Markdown 表格/链接/图片缩略图/滚底与平板宽屏自适应双栏布局，区分本机/SSH 主机标识与空闲休眠/异常断开状态，并修复新建会话按主机过滤与 Diff 共享横向滚动（Y700 真机 39/39 单测与联调通过）。
  - **全部状态留守桌面**：SQLite 数据库、Worktree 隔离目录、Agent 进程池、审批与问卷队列全部仍在桌面端统一运行，手机端只负责轻客户端遥控与实时订阅，断网重连零数据丢失；后续按同一网关契约独立补齐原生 iOS 客户端。
- **移动端聚焦场景**：
  - 任务状态总览与完成/审批提醒（可选 Web Push / Tailscale 局域网轮询保活）。
  - 实时流式查看会话进展、查看精简文件 Diff。
  - 审批请求一键放行或拒绝。
  - 手机端追问、新建任务与启动多 Agent 对比。

### v0.5.0：分阶段多任务 DAG 自动编排引擎（Auto-Orchestrator）
- **核心模型**：
  - 引入 `Epic / OrchestrationRun` 与工作包 DAG（节点声明负责文件边界、前置依赖波次、指派 Provider/模型、验收命令），状态机覆盖 `Planning → AwaitingPlanApproval → Running → Reviewing → AwaitingMergeApproval → Done / Paused / Failed`。
- **三阶段渐进落地**：
  1. **Phase 1（计划审批与自动派发）**：主控 Agent 生成结构化开发计划（任务分解、依赖波次、文件边界）→ 弹出人工审批卡片 → 批准后 Braid 自动创建 Worktree、按波次并发拉起子会话并展示进度总览。
  2. **Phase 2（自动验收与跨 Agent 评审返工回路）**：子会话完成后自动运行配置的测试/Lint 门禁，再自动触发跨 Agent 只读代码审查；若发现阻塞项，自动带上下文回传原会话返工（内置单任务最大返工轮次与预算熔断，超限即暂停交人工）。
  3. **Phase 3（安全合并与发版确认）**：按波次执行 `--no-ff` 安全合并与回归检查（遇冲突立即暂停并展示冲突详情交人工处理）；发版与推送动作固定保留人工最终确认卡，桌面端与 v0.4.0 移动端均可收到审批卡片并确认放行。
- **不可突破的安全护栏**：
  - 计划确认门禁、破坏性命令审批以及推送/发版最终确认默认始终由人工把关。
  - 保持现有规则：Braid 不存储、不读取任何外部 Agent 凭据文件。

---

## 3. 演进原则
- 每个工作包继续保持清晰的文件边界与独立 git worktree 交付，每次合入 `main` 均通过全量 `pnpm check`。
- 契约变更严格遵循 `docs/02-architecture.md` 第 10 节兼容追加流程，不破坏已有客户端与本地 SQLite 数据兼容。
- 涉及发版、推送、合并策略或高风险自动化门禁时，坚持本地起草与显式人工确认优先。
