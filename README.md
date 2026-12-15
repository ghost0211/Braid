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
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4" alt="支持 Windows 10/11，macOS 计划后续支持" />
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-555555" alt="技术栈为 Tauri 2、React 19 和 Rust" />
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-workspace-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/hero-workspace-light.png" />
  <img src="./docs/assets/readme/hero-workspace-dark.png" width="100%" alt="Braid 工作台，左侧为项目与会话，中央为对话，右侧为代码改动" />
</picture>

## 为什么做 Braid

当几个 Agent 同时工作，进度、审批和改动往往散落在不同终端。Braid 用同一个键盘友好的工作台管理会话、审阅代码，并排比较多个实现。它通过各 CLI 支持的协议连接 Agent，模型调用、登录与配额仍由原有工具管理。

功能与截图以当前 `main` 分支为准。正式版随 GitHub Releases 发布。

## 支持的 Coding Agent

| Agent | 运行位置与协议 | 已接入能力 |
| --- | --- | --- |
| Antigravity (`agy`) | 本地、SSH · `agy acp` | 共享进程池、交互式问卷、配额查询、桌面版与 CLI 双源历史导入和同步 |
| OpenAI Codex (`codex`) | 本地、SSH · `codex app-server` | 原生撤回并编辑重发、交互式问卷、Credits 与用量查询、历史导入 |
| Claude Code (`claude`) | 本地 · 原生 `stream-json` | 官方订阅及第三方 Anthropic 兼容网关、交互式问卷、零凭据探测 |
| OpenCode (`opencode`) | 本地、SSH · `opencode acp` | 多模型、标准 ACP `elicitation/create` 问卷、原生会话分叉、历史导入与同步 |
| Pi Agent (`pi`) | 本地、SSH · `pi --mode rpc`（JSONL） | 多供应商模型、扩展弹窗审批与问卷桥接、`todolist` 计划联动、`/compact` & `/reload` |
| Kimi Code (`kimi`) / MiniMax Code (`mcode`) | 本地 · 数据驱动预设 ACP（`PresetAcpFlavor`） | 现代 `configOptions`（模型/模式/思考强度）、标准 ACP 问卷与 `AskUserQuestion` 回退、Windows `.cmd` shim 解包 |
| 自定义 ACP Agent (`acp:<slug>` / `ssh:<host>:acp:<slug>`) | 本地、SSH · ACP stdio | 一键预设模板与自定义命令，支持绑定本地或任意 SSH 主机 |

## 功能一览

### 多 Agent 并排对比

把同一条提示词发给 2–4 个候选。开启 Git Worktree 隔离后，每个候选从同一基线提交独立运行。并排看流式对话、改动统计和代码 Diff，再用同步追问向多个候选补充同样的要求。采纳时先合并胜出方案，成功后按选项清理落选 Worktree 和分支。非 Git 项目和无项目会话也能发起纯文本对比。

![对话对比，Antigravity 与 Codex 从同一基线运行，底部可同步追问](./docs/assets/readme/compare-arena.png)

![代码对比，两列分别展示改动文件、Diff 与采纳按钮](./docs/assets/readme/compare-diff.png)

### 并行工作台、代码审阅与 Git Worktree

在同一窗口管理多个项目和无项目会话。看板按运行、待审批、待查看和空闲等状态汇总任务，全局审批与问卷收件箱统一处理审批（`Y` / `A` / `N`）与交互式提问。会话区支持自研 `Ctrl+F` 全量搜索（穿透虚拟列表与折叠步骤）以及语音输入（OpenAI 兼容转录 API + 离线 `whisper-cli` 双引擎）。

右侧面板集中展示改动（Changes）、产物（Artifacts）、计划（Plan）、文件（Files）、内置浏览器预览（Preview）、集成终端（Terminal）和会话信息（Info）。Diff 与文件视图支持行内评论批注，可在输入框上方托盘一键结构化回传给 Agent 返工；Git 任务支持独立 Worktree、`braid.json` 自动拷贝 `worktree.copyFiles` 与受控 `setup`/`dev`/`check` 脚本，以及基于本机 `git` + `gh` 的 GitHub PR/CI 状态查看与失败日志一键回喂（Push 与建 PR 始终经人工显式确认）。

![并行工作看板，分列展示运行中、待审批、待查看和空闲的任务](./docs/assets/readme/board-parallel.png)

### Provider、SSH 远程、远控移动端与本机 CLI / MCP 编排

在 Providers 设置中按运行环境（本机 / 各 SSH 主机）管理已检测的 Agent（未安装内置项默认收起）、开关模型与一键检查更新。SSH 复用系统 OpenSSH 认证连接远端 `agy`、`codex`、`opencode`、`pi` 及自定义 ACP，支持远端项目、新建目录与远端 Git Worktree。

内置可按需启停的远控网关（`braid-server`，支持 Tailscale 绑定、二维码一次性配对与原生 Android 客户端 `apps/android/`）与仅限 `127.0.0.1` 回环访问的轻量 `braid` CLI / stdio MCP Server（9 个标准编排工具），允许外部主控 Agent 直接驱动 Braid 跨 Provider 派发与监控子任务。内置「用量统计与额度周期」仪表盘，记录订阅额度周期并联动多源本地日志。

![Providers 设置，展示四个内置 Agent、就绪的自定义 ACP 和 SSH 主机](./docs/assets/readme/providers-and-acp.png)

### 定时任务与日常操作

从模板创建周期性检查和汇总，或自定义提示词与运行时间。Braid 在桌面应用运行时自动调度，最小化到系统托盘后也可继续执行。

为全局和单个项目设置默认模型与思考档位，在可折叠的对话时间轴上按轮次跳转，用 `↑` / `↓` 翻阅输入历史，并录制常用快捷键。工作台支持深浅主题、三档会话信息密度和自定义 Worktree 根目录。

![定时任务页，左侧显示已有任务，右侧提供周期性检查和汇总模板](./docs/assets/readme/schedules-automations.png)

## 安装与使用

在 [GitHub Releases](https://github.com/ghost0211/Braid/releases/latest) 下载 Windows 10/11 x64 版。macOS 计划后续支持。

- **NSIS 安装版** `*-setup.exe`，按当前用户安装（同目录随包内置 `braid.exe` CLI / MCP 工具），支持应用内自动检查更新。
- **便携版** `*-portable.zip`，解压后运行 `braid-desktop.exe`（同目录附带 `braid.exe`）。

1. 安装任一受支持的 Agent CLI，在 CLI 中完成登录或模型认证。
2. 启动 Braid，等待自动检测。需要指定 CLI 路径或添加自定义 ACP 时，打开「设置 → Providers」。
3. 添加本地项目，或配置 SSH 主机后添加远端项目。开始一个会话，或进入「对比」并行运行多个候选。

## 安全与隐私

- 工作区、任务和会话记录存放在本地 SQLite。Braid 通过本地子进程或系统 OpenSSH 与 Agent 通信，登录凭据由 CLI 或 OpenSSH 管理。
- 诊断导出会省略环境变量值、令牌明文与提示词正文；本机 MCP 令牌严格仅限 `127.0.0.1`/`::1` 回环连接；语音 API Key 仅运行时从环境变量读取。文件操作校验工作区及其 Worktree 的路径边界，Windows 上使用 Job Object、Unix 上使用独立进程组（`-pgid`）回收受管子进程树。

## 从源码运行与构建

支持在 Windows 10/11（主力发布目标）与 Ubuntu 24.04（开发与 CI 核验）从源码构建；需要 Node.js 24、pnpm 10、Rust 1.98，Windows 需 MSVC C++ 构建工具与 WebView2 Runtime，Linux 需 WebKitGTK 4.1 / GTK3 开发库。

```powershell
pnpm install
pnpm dev:web      # 启动浏览器界面，使用模拟 Agent 数据
pnpm dev          # 启动 Tauri 桌面应用
pnpm build        # 构建桌面可执行文件
pnpm build:bundle # 构建随附 braid CLI 的 Windows NSIS 安装包
pnpm check        # 运行完整质量门禁
```

[开发文档索引](./docs/README.md) · [架构设计](./docs/02-architecture.md)
