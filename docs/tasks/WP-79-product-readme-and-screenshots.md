# WP-79 产品级 GitHub README 与真实界面展示配图

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.0 Wave 3（与 WP-78 并行，纯文档与配图资产） |
| 类型 | 产品文档 + 实机界面截图 |
| 依赖 | `main`（已合入 WP-75 多 Agent 对比、WP-76 高频工作流收口、WP-77 通用自定义 ACP Provider） |
| 契约变更 | 无（零代码改动、零契约变更、零新增依赖） |
| 数据库迁移 | 无 |
| 允许新增依赖 | 无 |
| 分支 | `wp/79-product-readme` |
| Worktree | `d:\proj\Braid-wp79` |

## 背景与目标

当前仓库根目录没有 `README.md`，导致 GitHub 首页自动回退渲染内部开发索引 `docs/README.md`（充满 WP-00/W1 等内部协作步骤）。Braid 现已具备完整可用的桌面端多 Agent 编排能力，需要在仓库根目录提供面向最终用户与开源访客的高质量产品介绍文档（简体中文主文档 `README.md` + 英文对照文档 `README.en.md`），并配上基于当前最新界面实时抓取的高清真实截图。

本工作包严格只触碰文档与 `docs/assets/readme/` 配图，与正在并行的 WP-78（前端 `apps/desktop/src/**`）**100% 零文件冲突**。

## 负责范围

- `README.md`（新建：仓库根目录产品介绍主文档，简体中文，GitHub 首页展示）
- `README.en.md`（新建：仓库根目录英文产品介绍文档，与中文版顶部互链切换）
- `docs/assets/readme/*.png`（新建：本次统一规格抓取的高清产品展示截图）
- `docs/README.md`（轻量整理：明确标注为「内部开发文档索引」，补充指向根目录 `../README.md` 的链接，将开头支持的 Agent 列表更新为当前真实范围，避免与产品首页混淆）
- `docs/handoff/WP-79.md`（交接说明与验收证据）

### 红线（不得修改）
- **严禁修改任何业务代码与配置文件**：不得改动 `apps/**`、`crates/**`、`packages/**`、`e2e/**`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`docs/STATUS.md`；
- 所有功能描述、支持的 Provider、快捷键、安装方式与平台支持状态必须**严格以当前 `main` 已落地代码为准**，严禁夸大或虚构未实现功能（例如明确标注 Windows 10/11 现已提供安装包，macOS 计划后续支持）；
- 截图不得包含任何个人隐私路径、凭据、报错弹窗或多余的调试/Toast 遮挡；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 统一规格抓取高清真实界面截图（`docs/assets/readme/`）

在 `pnpm dev:web` 下使用本机 Edge / Playwright，以统一桌面视口（建议 `1440×900`，可开启清晰渲染、确保无横向溢出、关闭临时通知 Toast）重新抓取一套风格协调、内容干净的产品展示截图，并用图像检查逐张核验文字清晰、布局无裁切、无报错遮挡，单张尽量控制在合理体积内：

1. `docs/assets/readme/hero-workspace-dark.png`：主界面深色主题全景（展示左侧项目/会话列表、中央真实对话流与过程折叠、右侧 Changes Diff 面板、底部输入框与上下文状态）。
2. `docs/assets/readme/hero-workspace-light.png`：主界面浅色主题全景（切到浅色主题，展示精致浅色视觉、左侧无项目会话专区与图标栏主题切换按钮）。
3. `docs/assets/readme/compare-arena.png`：多 Agent 并排对比模式（Arena / Compare）对话态（Antigravity vs Codex 双列同基线独立 Worktree 对比、改动统计与底部同步追问栏）。
4. `docs/assets/readme/compare-diff.png`：多 Agent 并排对比代码 Diff 态（两列同时切到「改动」标签，横向直观对比两个 Agent 的代码实现与「采纳此方案」按钮）。
5. `docs/assets/readme/board-parallel.png`：多任务并行看板视图（按运行中 / 待审批 / 待查看 / 空闲分列展示并行任务卡片）。
6. `docs/assets/readme/providers-and-acp.png`：设置 → Providers 页面（先在 mock 中添加 1 条示例自定义 ACP Agent 并使其就绪，完整展示本地内置 Agent、自定义 ACP Agent 区块与 SSH 远程主机区块）。
7. `docs/assets/readme/schedules-automations.png`：定时任务（Automations）视图（展示定时任务列表/模板与自动调度界面）。

### 2. 根目录中文产品介绍 `README.md`

排版克制、清爽、信息密度高（符合 GitHub 暗/亮双主题审美，避免过度堆砌花哨表情或冗余营销词），必须包含以下板块：

1. **顶部 Hero 区**：
   - 居中展示官方图标（`apps/desktop/src-tauri/icons/128x128@2x.png`，宽 `88px`）、标题 `Braid`、一句话定位（「在一个本地桌面窗口里，并行编排 Antigravity、Codex、OpenCode、Pi 与任意 ACP Agent」）。
   - 语言切换链接：`简体中文` | `[English](./README.en.md)`。
   - 实用徽章行：GitHub Latest Release（指向 `https://github.com/ghost0211/Braid/releases`）、平台支持（`Windows 10/11`，macOS 计划中）、技术栈（`Tauri 2 · React 19 · Rust`）。
   - 使用 GitHub 原生 `<picture>` 语法自适应深浅主题展示主界面大图：
     ```html
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero-workspace-dark.png" />
       <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/hero-workspace-light.png" />
       <img alt="Braid 工作台主界面" src="./docs/assets/readme/hero-workspace-dark.png" width="100%" />
     </picture>
     ```
2. **为什么做 Braid**：
   - 简洁说明痛点与核心原则：不自研模型、不代理 API、不保存任何凭据；复用各 Agent CLI 原生登录与配额，通过官方标准协议将多工具统一到高密度、键盘友好的桌面工作台。
3. **支持的 Coding Agent（表格）**：
   - 如实列出全部 5 类已接入 Provider 及其协议/核心特性：
     - **Antigravity (`agy`)**：本地 + SSH 远端，`agy acp` 共享进程池、配额用量查询、Antigravity 桌面版与 CLI 双源历史导入与自动同步
     - **OpenAI Codex (`codex`)**：本地 + SSH 远端，`codex app-server`、原生撤回编辑重发、Credits 与用量查询、历史导入
     - **OpenCode (`opencode`)**：本地 `opencode acp`、多模型、原生分支 fork 与历史同步
     - **Pi Agent (`pi`)**：本地 `pi --mode rpc` JSONL、多提供商模型、扩展弹窗审批桥接与 `todolist` 计划联动
     - **自定义 ACP Agent (`acp:<slug>`)**：设置页零代码接入任意兼容 ACP stdio 协议的外部 CLI（例如 `claude-code-acp` 等）
4. **核心特性与界面一览**（结合其余真实截图，图文简洁直观）：
   - **多 Agent 并排对比（Arena / Compare）**：配 `compare-arena.png` 与 `compare-diff.png`（同一提示词发给 2–4 个候选，同基线独立 Git Worktree 隔离运行、并排看流式对话与代码 Diff、同步追问、合并优先安全采纳胜出方案并自动清理落选分支）。
   - **并行工作台与独立 Git Worktree**：配 `board-parallel.png`（多项目与无项目会话专区、看板按状态监控、全局审批收件箱与 `Y/A/N` 快捷审批、Worktree 隔离合并/提交/清理、右侧 Changes / Artifacts / Plan / Files / 集成终端 / Info 六标签、全屏 Review、非 Git 目录改动降级展示）。
   - **灵活的 Provider、自定义 ACP 与 SSH 远程调度**：配 `providers-and-acp.png`（Providers 自动检测更新与安全一键升级、自定义 ACP Agent、OpenSSH 零凭据接入远端工作区与远端 Worktree、本机历史会话一键导入续聊）。
   - **定时任务与效率细节**：配 `schedules-automations.png`（定时任务后台巡检与系统托盘常驻、项目级与全局默认模型/思考档位、手风琴对话时间轴、输入框 `↑/↓` 历史翻阅、快捷键自定义录制、深浅双主题与三档会话信息密度、自定义 Worktree 根目录）。
5. **安装与使用**：
   - 明确给出 GitHub Releases 下载入口（`https://github.com/ghost0211/Braid/releases/latest`），说明提供 Windows NSIS 安装包（`*-setup.exe`）与便携版压缩包（`*-portable.zip`），支持应用内自动检查更新；说明 macOS 计划后续支持。
   - 简要 3 步上手：安装并登录任一已支持的 Agent CLI → 启动 Braid 自动探测 → 添加本地/SSH 项目开始单会话或多 Agent 对比。
6. **安全与隐私**：
   - 零凭据存储、纯本地 SQLite 与本地子进程通信、脱敏诊断导出不泄露环境变量值、工作区路径边界与 Windows 进程树安全回收。
7. **从源码构建与开发文档**：
   - 简洁列出本机环境（Windows 10/11、Node 24 + pnpm 10、Rust 1.98）及常用命令（`pnpm install`、`pnpm dev:web`、`pnpm dev`、`pnpm check`），并链接到 [开发文档索引](./docs/README.md) 与 [架构设计](./docs/02-architecture.md)。

### 3. 英文对照文档 `README.en.md`

- 结构、截图、实事求是的特性矩阵与中文版 `README.md` 保持一一对应，英文表述自然地道（贴近成熟桌面开发工具 README 风格），顶部提供 `[简体中文](./README.md) | English` 切换链接。

### 4. 更新 `docs/README.md`

- 保留原有全部内部文档索引表，仅在顶部明确标题为「Braid 开发文档索引」，增加一行返回产品主页 `[← 返回项目简介（README.md）](../README.md)`，并将描述中的 Agent 列表同步更新为最新真实支持范围。

## 验收标准

1. **文档完整性与真实性**：
   - 根目录 `README.md` 与 `README.en.md` 均已创建，内容互链准确，所有相对路径链接（图片、图标、`docs/README.md`、`docs/02-architecture.md`）与 GitHub URL 均核实存在且可正常解析；
   - 所有提到的功能、Provider、协议与平台支持均与当前 `main` 代码完全一致，无夸大或过时信息（无残留开发脚手架指引）。
2. **截图质量核验**：
   - `docs/assets/readme/` 下 7 张全新高清截图全部存在、命名规范、已逐张视觉核验清晰无遮挡/无报错/无隐私路径泄漏。
3. **范围与全量检查**：
   - 确认零业务代码与配置文件修改；
   - 运行 `pnpm lint`（或 `pnpm check`）确保仓库门禁不受影响，提交本分支并输出 `docs/handoff/WP-79.md`。
