<p align="center">
  <img src="./apps/desktop/src-tauri/icons/128x128@2x.png" width="88" height="88" alt="Braid 官方图标" />
</p>

<h1 align="center">Braid</h1>

<p align="center">在一个本地桌面窗口里，并行编排 Antigravity、Codex、Claude Code、OpenCode、Pi、Kimi Code、MiniMax Code 与任意兼容 ACP 的 Agent。</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/ghost0211/Braid/releases"><img src="https://img.shields.io/github/v/release/ghost0211/Braid?label=Release" alt="GitHub 最新正式版" /></a>
  <img src="https://img.shields.io/badge/Desktop-Windows%2010%2F11%20%C2%B7%20macOS-0078D4" alt="支持 Windows 10/11 与 macOS" />
  <img src="https://img.shields.io/badge/Mobile-Android%20%C2%B7%20iOS%20Remote-34A853" alt="配套 Android 与 iOS 远控客户端" />
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-555555" alt="技术栈为 Tauri 2、React 19 和 Rust" />
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-workspace-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/hero-workspace-light.png" />
  <img src="./docs/assets/readme/hero-workspace-dark.png" width="100%" alt="Braid 工作台，左侧为 8 入口导航栏与项目会话列表，中央为对话与输入框，右侧为变更 Diff、钩子脚本与 Git Worktree 栏" />
</picture>

## 为什么做 Braid

当多个 Agent 同时推进不同任务时，进度、审批、代码改动和额度往往散落在各个终端。Braid 用一个键盘友好的统一工作台管理会话、审阅 Diff、并排对比自动验收、编排跨 Agent 协作流水线，并通过各 CLI 的原生协议直连 Agent——模型调用、登录鉴权与配额仍完全交由原有 CLI 工具管理。

功能与截图基于当前 `main` 分支（`v0.6.3`）。正式安装包随 GitHub Releases 发布。

## 支持的 Coding Agent

| Agent | 运行位置与协议 | 已接入能力 |
| --- | --- | --- |
| Antigravity (`agy`) | 本地、SSH · `agy acp` | 共享进程池、交互式问卷、配额查询、桌面版与 CLI 双源历史导入/同步、实施计划（`implementation_plan.md` / `task.md` / `walkthrough.md`）版本 Diff 与段落批注审阅 |
| OpenAI Codex (`codex`) | 本地、SSH · `codex app-server` | 运行中原生追加指令（`turn/steer`）、原生分叉（`thread/fork`）、撤回并编辑重发、跨 Agent 独立审阅、Skills / MCP 状态查询、交互式问卷、Credits 与历史导入 |
| Claude Code (`claude`) | 本地、SSH · 原生 `stream-json` | 官方订阅及第三方 Anthropic 兼容网关、SSH 远程运行、实时限额事件（`rate_limit_event`）、`~/.claude/projects` 历史导入与 `--resume` 续聊、Skills / MCP 采集、交互式问卷与真实配置生效状态校验 |
| OpenCode (`opencode`) | 本地、SSH · `opencode acp` | 多供应商模型与自定义 Agent/Mode、ACP `_session/steering` 运行中纠偏、标准 `elicitation/create` 问卷、原生分叉、历史导入与同步 |
| Pi Agent (`pi`) | 本地、SSH · `pi --mode rpc`（JSONL） | 多供应商模型、原生 `steer` 运行中纠偏、扩展弹窗审批/问卷/命令、自动重试倒计时与压缩摘要、`todolist` 计划联动、`/compact` & `/reload` |
| Kimi Code (`kimi`) | 本地 · 预设 ACP（`PresetAcpFlavor`） | 现代 `configOptions`（模型/模式/思考强度）、`_session/steering` 运行中纠偏、原生历史会话导入与续聊、标准 ACP 问卷与 `AskUserQuestion` 回退 |
| MiniMax Code (`mcode`) | 本地 · 预设 ACP（`PresetAcpFlavor`） | 现代 `configOptions`、原生 `mcode/session/btw` 独立旁路提问（不打断主轮次、不污染主上下文）、交互式问卷与 Windows `.cmd` shim 解包 |
| 自定义 ACP Agent (`acp:<slug>` / `ssh:<host>:acp:<slug>`) | 本地、SSH · ACP stdio | 一键预设模板与自定义命令，支持绑定本机或任意 SSH 主机 |

## 核心功能

### 多 Agent 并排对比与自动验收

把同一条提示词并行发给 2–4 个候选 Agent。开启 Git Worktree 隔离后，每个候选从同一基线提交独立运行，可并排查看流式对话、代码 Diff 并向多个候选同步追问。支持安全复用 `braid.json` 中的 `scripts.check` 一键统一运行自动验收，在对比矩阵中按验收结果、改动规模、耗时与 Token 排序，并支持**盲评模式**隐藏候选身份、仅向失败候选一键发送修复要求或发起第三方独立审阅；采纳时先安全合并胜出方案，成功后按选项清理落选 Worktree 与分支。非 Git 目录和无项目会话同样支持纯文本对比。

![多 Agent 对话对比，Antigravity 与 Codex 从同一基线运行，顶部展示验收对比矩阵，底部可同步追问](./docs/assets/readme/compare-arena.png)

![多 Agent 自动验收与代码 Diff 对比，展示各候选测试通过率、失败返工按钮、改动文件与安全采纳入口](./docs/assets/readme/compare-diff.png)

### 跨 Agent 协作流水线与自定义模板

内置 4 套人工把关的多阶段协作模板（**实现 → 审阅 → 修复**、**规划 → 实现 → 测试**、**双 Agent 并行独立分析 → 汇总**、**开发 → 持续审阅**），并支持**自定义协作模板**——自由编排最多 12 个阶段、角色、显式只读保护开关（强制 `Ask` 策略）、并行分组、DAG 前置依赖、默认 Agent 与阶段提示词，也可一键复制内置预设二次调整。首阶段自动启动，后续阶段严格经人工确认推进，并自动注入上游阶段结论与最新代码 Diff。

![跨 Agent 协作流水线，展示基于自定义模板发起的三阶段任务、各阶段 Agent 状态与人工把关推进区](./docs/assets/readme/workflows-collab.png)

### 并行工作台、运行中纠偏与代码审阅

在同一窗口管理多个项目和无项目自由会话，六大工作区保持统一顶栏与视觉风格。**看板**提供列视图与紧凑表格两种视图，按运行中、待审批、待查看、空闲与失败汇总任务；**全局待办与通知中心**聚合审批（`Y` / `A` / `N`）、阻塞问卷、失败、长时间停滞与完成未读，支持 `Alt+Shift+N` 跳转下一待办、稍后提醒（Snooze）与单任务/项目静音。

对话与输入体验围绕高频操作持续打磨：支持 **运行中追加指令（Native Steering，`Ctrl/⌘+Enter`）** 与 **持久化消息队列（`Enter` 排队、`Alt+↑` 快捷编辑、重启零误发）**；模型选择器支持关键词搜索、收藏置顶、最近 5 个、供应商分组及 **本机 / 多 SSH 主机横向标签切换**；支持 **增强版跨 Agent 上下文交接（Portable Handoffs）**（勾选结构化上下文模块、固定重要消息、Token 预算估算与 Markdown 导出）以及 **一键切回原生 CLI 接续**（接续前自动释放活跃进程防并发写冲突）；内建 `Ctrl+F` 全量查找（穿透虚拟列表与折叠步骤）、双引擎语音输入（OpenAI 兼容转录 API / 离线 `whisper-cli`）与长会话零卡顿发送。

右侧面板集中七大能力：**变更（Changes）**（行内代码评论托盘回传、跨 Agent 独立审阅、`braid.json` `worktree.copyFiles` 与受控 `setup`/`dev`/`check` 脚本、基于 `git` + `gh` 的 GitHub PR/CI 状态与失败日志一键回喂）、**产物（Artifacts）**（实施计划版本 Diff 与段落批注、受控文档与图片预览）、**计划（Plan）**、**文件（Files）**、**预览（Preview）**（内置浏览器 + 页面元素选择与脱敏上下文回传）、**终端（Terminal）** 与 **信息（Info）**（运行时配置真实生效状态与 Skills / MCP 能力清单）。

![并行工作看板，分列展示运行中、待审批、待查看、空闲和失败的任务，支持卡片内直接审批](./docs/assets/readme/board-parallel.png)

### 用量统计、订阅额度周期与 Agent 质量实绩

**用量统计与额度周期**仪表盘汇总本地 SQLite 与多源外部日志（自动按会话 ID 去重），展示总 Token 消耗、缓存命中率、每日堆叠趋势与各订阅账号的当前/历史额度周期（自动核验周期空档并过滤 0 用量空闲误报，支持一键同步与手动补录）。同时基于本地历史只读聚合 7 项 **Agent 质量统计**（首响耗时、轮次耗时、失败率、平均纠偏次数、对比采纳率、首次验收通过率、上下文压缩率，样本少于 3 条强制标注「样本较少」），在新建任务时按项目实绩给出克制的推荐提示。

![用量统计与额度周期仪表盘，展示 Token 汇总、缓存命中率与各订阅账号的当前额度周期进度环](./docs/assets/readme/usage-telemetry.png)

### 可安装皮肤引擎、皮肤工坊与社区皮肤市场

内置声明式便携皮肤包引擎（`.braid-skin` ZIP / `.braid-theme.json`），支持明暗双套配色、整窗/侧栏/对话区自定义背景图与毛玻璃、自定义字体、19 个界面图标插槽、代码高亮（Shiki / CodeMirror）与集成终端（xterm）全链路主题同步，以及默认关闭的受控 `custom.css`。配套 6 标签**可视化皮肤工坊**实时预览与导出，以及按需拉取的**社区皮肤市场**（内置 9 套精选风格皮肤，强制 HTTPS + SHA-256 校验安装、零后台轮询、标题栏与 `BRAID_SAFE_SKIN=1` 双重恢复默认兜底）。

![外观与社区皮肤市场，展示 9 套内置精选皮肤卡片、色板预览、SHA-256 校验标识与皮肤工坊入口](./docs/assets/readme/skins-marketplace.png)

### SSH 远程、多端远控与本机 CLI / MCP 编排

**Providers 设置**按运行环境（本机 / 各 SSH 主机）分标签展示已检测 Agent（未安装的内置项默认折叠）、双列模型开关、进程模式与一键检查更新。SSH 复用系统 OpenSSH 认证运行远端 `agy`、`codex`、`claude`、`opencode`、`pi` 及自定义 ACP，支持远端项目、新建远端目录、远端 Git Worktree，并在 SSH 项目与 SSH 无项目会话中自动将本机选取/拖入的文档流式上传至远端隔离目录 `$HOME/.braid/attachments/`，同时支持受控只读预览。

内嵌可按需启停的远控网关 **`braid-server`**（支持 Tailscale 安全绑定与一次性二维码配对），配套原生 **Android**（Kotlin + Jetpack Compose，`apps/android/`）与 **iOS**（SwiftUI，`apps/ios/`）移动客户端；同步随包提供严格仅限 `127.0.0.1` 回环访问的轻量 **`braid` CLI / stdio MCP Server**（9 个标准编排工具），供外部主控 Agent 直接驱动 Braid 跨 Provider 派发与监控子任务。

![Providers 设置，按本机与 SSH 环境分栏管理已检测 Agent、模型级开关、进程池模式与一键更新](./docs/assets/readme/providers-and-acp.png)

### 定时任务与日常效率

从内置模板创建周期性代码变更汇总、回归巡检、依赖安全检查等定时任务，或自定义提示词与运行频率；Braid 运行时自动调度，最小化到系统托盘后继续生效。支持全局与项目级默认模型/思考档位、手风琴式对话轮次时间轴、`↑` / `↓` 翻阅输入历史、自定义快捷键录制、三档会话信息密度与中英文实时切换。

![定时任务页，左侧管理已启用任务，右侧提供周期性检查与汇总快捷模板](./docs/assets/readme/schedules-automations.png)

## 安装与使用

### 桌面端与移动端

- **Windows 10 / 11 (x64)**：在 [GitHub Releases](https://github.com/ghost0211/Braid/releases/latest) 下载：
  - **NSIS 安装版** `*-setup.exe`：按当前用户安装（同目录随包内置 `braid.exe` CLI / MCP 工具），支持应用内自动检查更新。
  - **便携版** `*-portable.zip`：解压后运行 `braid-desktop.exe`（同目录附带 `braid.exe`）。
- **macOS (Apple Silicon)**：支持原生窗口菜单、⌘ 快捷键与 Finder PATH 补齐，可通过仓库源码执行 `pnpm build:mac` 构建本地 DMG。
- **Android / iOS 远控客户端**：源码位于 [apps/android/](apps/android/) 与 [apps/ios/](apps/ios/)，在桌面端「设置 → 远控与移动端」启动网关后扫码配对即可使用。

### 快速上手

1. 安装任一受支持的 Agent CLI，并在 CLI 中完成登录或模型认证。
2. 启动 Braid 等待自动检测；需要自定义 CLI 路径、添加自定义 ACP 或配置 SSH 主机时，打开「设置 → Providers」。
3. 添加本地/SSH 项目或直接发起无项目自由会话，也可进入「对比」或「协作」并行编排多个 Agent。

## 安全与隐私

- 工作区、任务、会话记录、自定义模板与用量台账均存放在本地 SQLite；Braid 绝不存储或读取任何 Agent 的凭据文件，认证始终由各 CLI 或系统 OpenSSH 管理。
- 诊断导出会脱敏环境变量值、令牌明文与提示词正文；本机 MCP 令牌严格限制回环地址（`127.0.0.1` / `::1`）；语音 API Key 仅运行时从环境变量读取。
- 文件与产物读取严格校验工作区/Worktree 边界与白名单；SSH 附件隔离在远端 `$HOME/.braid/attachments/`（权限 `0700`/`0600`）并拒绝符号链接与凭据路径；皮肤包严禁 JS/HTML、强制防 Zip-Slip 与 SVG 清洗，商店安装强制 HTTPS 与 SHA-256 校验；受管子进程树在 Windows 使用 Job Object、在 Unix 使用独立进程组（`-pgid`）彻底回收。

## 从源码运行与构建

支持在 Windows 10/11、macOS（Apple Silicon）与 Ubuntu 24.04 从源码构建；需要 Node.js 24、pnpm 10 与 Rust 1.98（Windows 需 MSVC C++ 构建工具与 WebView2 Runtime；Linux 需 WebKitGTK 4.1 / GTK3 开发库）。

```powershell
pnpm install
pnpm dev:web      # 启动浏览器界面，使用模拟 Agent 数据
pnpm dev          # 启动 Tauri 桌面应用
pnpm build        # 构建桌面可执行文件
pnpm build:bundle # 构建随附 braid CLI 的 Windows NSIS 安装包
pnpm build:mac    # 构建 macOS Apple Silicon DMG
pnpm check        # 运行完整质量门禁（Lint / Typecheck / 单测 / Clippy / Debug 构建）
```

[开发文档索引](./docs/README.md) · [架构设计](./docs/02-architecture.md) · [社区皮肤目录](./marketplace/registry.json)
