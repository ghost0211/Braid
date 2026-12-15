# Braid 后续迭代路线图（v0.2.1 – v0.5.0）

> 本文档记录 `v0.2.0` 完成原 PRD Windows 端全部需求后，经确认的下一阶段产品演进规划与技术选型基线。具体工作包按波次拆卡至 `docs/tasks/WP-xx-*.md`。

## 1. 里程碑总览

| 版本 | 主题 | 核心交付 | 状态 |
|---|---|---|---|
| **v0.2.1** | 稳定性与高频体验精修（含报销仪表盘、全量 SSH 远程与 Claude Code） | WP-80 右面板溢出收拢与双语标识；WP-81 滚动落位根治与 SSH 新建目录；WP-82 用量统计与订阅报销仪表盘；WP-83 SSH 远程 Pi；WP-84 侧栏项目/无项目上下隔离；WP-85 SSH 远程 OpenCode 与自定义远程 ACP；WP-86 Claude Code（官方订阅与 DeepSeek 等网关兼容） | 已发布（2026-12-10） |
| **v0.3.0** | 工程效率与跨 Agent 评审闭环 | 双窗分屏、会话内搜索与非 Git 审阅降级；提示词模板库与工作区规范管理；跨 Agent 评审回路；会话 Markdown 导出与 AI Commit / PR 助手 | 规划中 |
| **v0.4.0** | Tailscale 远程接入、原生 Android 端、全 Agent 问卷、用量周期台账与审阅全量收口 | 冻结 `docs/contracts/remote-gateway-v1.md`；WP-87~WP-97 全部合入 `main`（含远控网关与设备去重/在线/清除 v1.27、原生 Android 端完整体验重构、全 Agent 交互式问卷、用量周期台账、受控 Agent 产物预览、WCAG AA 对比度与设计系统收敛） | 已发布（2026-12-14） |
| **v0.5.0 / v0.5.1** | 轻量 CLI/MCP 编排、高频工程体验升级与分发收口（替代重型 DAG 引擎） | Wave 1（WP-98 会话内 `Ctrl+F`、WP-99 轻量 `braid` CLI 与本地 MCP 编排服务、WP-100 Diff/文件行内评论回传、WP-101 内置轻量浏览器预览）+ Wave 2（WP-102 Worktree 自动钩子/`braid.json` 脚本与 GitHub CI/PR 失败日志一键回喂、WP-103 语音输入、WP-104 通用 ACP 预设底座 + Kimi Code / MiniMax Code 一等内置支持）+ v0.5.1 收口（Ubuntu CI、Unix 进程树回收实机修复与测试、`braid.exe` 随包分发、Kimi/MiniMax 问卷回退加固与 mock 种子、全套文档同步） | `v0.5.0` 已发布（2026-12-14）；`v0.5.1` 收口中 |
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

### v0.5.0：轻量 CLI/MCP 编排与高频工程体验升级（2026-12-14 修订）
- **方向演进说明**：结合头部同类工具（`t3code`、`paseo`、`Paradev`、`Orchestrator.inc`）的收敛共识与实际使用习惯，放弃在应用内硬编码重型 DAG 编排 UI，改为**把 Braid 自身暴露为轻量 `braid` CLI 与标准本地 MCP Server**，由任意主控 Agent 直接驱动 Braid 跨 Provider 派发与监控子任务，并配套补齐 5 项高频开发闭环能力，拆分为两波次零冲突推进：
  - **Wave 1（四路零冲突并行）**：
    1. **WP-98（会话内 `Ctrl+F` 搜索）**：拦截会话区 `Ctrl+F` 替代 WebView2 原生查找，支持穿透虚拟列表全量搜索、自动展开折叠步骤、计数跳转与关键词高亮。
    2. **WP-99（轻量 `braid` CLI 与本地 MCP 编排服务）**：复用 `braid-server` 新增仅限 `127.0.0.1` 的本机受控令牌与 `braid` CLI / stdio MCP Server（9 个标准编排工具），并在设置页提供一键复制 Antigravity / Claude Code / Codex 配置片段（契约 `v1.29`）。
    3. **WP-100（Diff / 文件行内评论一键回传）**：在 `DiffViewer` / `CodeViewer` / `ChangesPanel` / `ReviewView` / `FilesPanel` 支持行内批注，经 `Composer` 上方批注托盘一键结构化回传给 Agent 返工。
    4. **WP-101（右侧面板内置轻量浏览器预览）**：右面板新增「预览 / Preview」标签，支持安全地址栏、多设备视口预设、自动提取会话/终端中的 `localhost` 服务地址芯片与防嵌入站点一键外部打开降级。
  - **Wave 2（三路并行，已全部合入 `main`）**：
    5. **WP-102（Worktree 钩子、`braid.json` 脚本与 GitHub CI/PR 一键回喂，契约 `v1.30`）**：支持 `braid.json` 配置 `worktree.copyFiles`（如 `.env`）、受控 `setup` / `dev`（联动 WP-101 `previewUrl`）/ `check` 动作脚本；复用本机 `git` + `gh` 展示 PR/CI 状态并一键将失败日志或评审意见发给 Agent 修复，保留 Commit / Push / 建 PR 人工确认卡。
    6. **WP-103（语音输入 Voice Input，契约 `v1.31`）**：在 `Composer` 与 `NewTaskView` 增加麦克风录音、实时波形与 16 kHz WAV 编码，采用「OpenAI 兼容 `/v1/audio/transcriptions` 接口（环境变量取密钥，不落盘明文）+ 可选本机离线 `whisper-cli`」双引擎，零重型 C++ 构建依赖、不增大安装包体积。
    7. **WP-104（通用 ACP 预设底座与 Kimi Code / MiniMax Code 一等支持，零契约变更）**：升级 `braid-acp` 通用层走现代 `configOptions`（模型/模式/思考强度）与 Windows `.cmd` shim 安全解包，抽象数据驱动 `PresetAcpFlavor` 注册 `kimi`（`kimi acp`）与 `minimax`（`mcode acp`）为一等内置 Provider（配合 WP-93 未安装默认折叠），并在自定义 ACP 弹窗提供一键模板（含社区 ZCode/GLM 桥接入口）。
- **不可突破的安全护栏**：
  - 本机 MCP 令牌严格仅限回环来源且永不落盘至诊断导出/日志；所有子任务仍遵守既有审批策略与路径沙箱。
  - 推送、发版与建 PR 默认始终由人工显式确认；不存储、不读取任何外部 Agent 凭据文件。

---

## 3. 演进原则
- 每个工作包继续保持清晰的文件边界与独立 git worktree 交付，每次合入 `main` 均通过全量 `pnpm check`。
- 契约变更严格遵循 `docs/02-architecture.md` 第 10 节兼容追加流程，不破坏已有客户端与本地 SQLite 数据兼容。
- 涉及发版、推送、合并策略或高风险自动化门禁时，坚持本地起草与显式人工确认优先。
