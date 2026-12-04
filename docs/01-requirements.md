# Braid 需求说明书（PRD）

> 版本：v0.1 草案　日期：2026-12-04　状态：待评审

## 1. 背景与目标

### 1.1 背景
- 日常主力工具是 Antigravity 桌面版与 Codex 桌面版，两者各自体验顺手，但只能各用各的模型，无法在一个界面里并行调度。
- T3 Code 能接入多个 agent，但界面布局、信息密度与上述两个桌面版差异大，用起来不顺手。

### 1.2 产品定位
Braid 是一个**本地桌面端多 agent 编排工具**。它不自己实现 agent，而是通过各 agent CLI 暴露的标准协议驱动它们，把多个 agent 的会话放进一个统一、高密度、键盘友好的界面中并行管理。

### 1.3 目标
| 编号 | 目标 | 衡量方式 |
|---|---|---|
| G1 | 在一个窗口内同时运行 agy、Codex、Claude Code 的多个会话 | 同时 10 个运行中会话不卡顿 |
| G2 | 交互习惯贴近 Codex 桌面版与 Antigravity 桌面版 | 常用操作路径与两者一致，主观评分 ≥ 8/10 |
| G3 | 统一看板管理所有并行任务 | 一屏看清所有任务状态、待审批项、改动量 |
| G4 | 复用各 CLI 自身的登录、配额、配置 | Braid 不存储任何模型凭据 |

### 1.4 非目标
- 不直接调用模型 API，不做自研 agent loop。
- 不做代码编辑器，文件编辑交给外部编辑器（VS Code、Antigravity IDE 等）。
- 不做云端同步、多人协作。
- v1.0 前不做 agent 之间的自动编排流水线（只提供手动"转交"）。

## 2. 用户与场景

### 2.1 目标用户
单人重度开发者，Windows 为主（后续支持 macOS），同时持有 Google（agy）与 OpenAI（Codex）账号，可能有 Anthropic 账号。

### 2.2 核心场景
| 编号 | 场景 | 描述 |
|---|---|---|
| S1 | 多任务并行 | 同一仓库开 3 个任务：agy 做前端、Codex 做后端、另一个 agy 写测试，各自用独立 worktree，互不干扰 |
| S2 | 跨仓库并行 | 不同仓库各跑一个长任务，统一在看板查看进度，完成或需审批时收到系统通知 |
| S3 | 快速切换 | 用 Ctrl+K 或侧栏在任务间秒切，切换后完整保留滚动位置、草稿 |
| S4 | 审改动 | 任务结束后在右侧 Changes 面板逐文件看 diff，按文件回滚，或合并 worktree 回主分支 |
| S5 | 换手 | 某任务卡住时，一键"转交"给另一个 agent，自动带上任务摘要和当前 diff（P2） |

## 3. 核心概念

| 概念 | 定义 |
|---|---|
| Provider | 一个 agent 后端，如 agy、codex、claude。负责探测、启动、协议适配 |
| Workspace | 用户添加的本地项目目录，通常是 git 仓库 |
| Task | 一个会话，绑定 1 个 Workspace、1 个 Provider，Provider 创建后不可更改；model/mode 可在 Provider 内切换。对应 Provider 侧的 session/thread。同一 Workspace 可同时存在任意多个 Task，Provider 可相同也可不同 |
| Turn | 用户一次输入到 agent 本轮结束的过程 |
| Item | Turn 内的单个条目：用户消息、agent 消息、思考、工具调用、文件改动、计划、审批请求、错误 |
| Worktree | 可选的任务隔离目录，基于 git worktree |
| Approval | agent 发起的权限请求，需用户或策略决策 |

## 4. 功能需求

优先级：P0 必须（MVP），P1 应该（v1.0 前），P2 可以（后续）。版本列对应开发计划的里程碑。

### 4.1 Provider 管理（FR-PRV）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-PRV-01 | 启动时自动探测 agy、codex、claude 的可执行路径与版本 | P0 | M1 |
| FR-PRV-02 | 显示每个 Provider 的状态：未安装、未登录、可用、异常，并给出修复指引 | P0 | M1 |
| FR-PRV-03 | 拉取并缓存模型列表（agy 用 `agy models`，Codex 用 app-server 接口） | P0 | M1/M2 |
| FR-PRV-04 | 支持手动指定可执行路径、额外启动参数、环境变量 | P1 | M1 |
| FR-PRV-05 | 显示配额用量（agy `usage`、Codex rate limit） | P1 | M2 |
| FR-PRV-06 | 通用 ACP Provider：用户填写命令即可接入任意 ACP agent | P2 | M3 |
| FR-PRV-07 | Provider 进程崩溃后自动重启并恢复会话 | P1 | M2 |

### 4.2 Workspace 管理（FR-WS）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-WS-01 | 添加、移除本地目录为 Workspace，支持拖拽文件夹 | P0 | M1 |
| FR-WS-02 | 识别 git 仓库，显示当前分支、未提交改动数 | P0 | M1 |
| FR-WS-03 | 在外部编辑器 / 资源管理器 / 终端中打开 | P0 | M1 |
| FR-WS-04 | Workspace 级默认 Provider、模型、模式 | P1 | M2 |

### 4.3 任务与会话（FR-TSK）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-TSK-01 | 新建任务：选 Workspace、Provider、模型、模式、思考强度，输入首条提示后创建 | P0 | M1 |
| FR-TSK-02 | 侧栏任务列表按 Workspace 分组，显示状态、标题、改动统计、相对时间 | P0 | M1 |
| FR-TSK-03 | 任务状态：空闲、启动中、运行中、待审批、已完成未读、失败、已取消、已断开 | P0 | M1 |
| FR-TSK-04 | 首轮结束后自动生成标题（取 agent 返回的 title 或首条提示截断），可重命名 | P0 | M1 |
| FR-TSK-05 | 置顶、归档、删除任务 | P0 | M1 |
| FR-TSK-06 | 运行中可停止（cancel）当前 turn | P0 | M1 |
| FR-TSK-07 | 运行中可继续输入，消息进入队列，本轮结束后自动发送；可编辑、删除排队消息 | P1 | M1 |
| FR-TSK-08 | 运行中途切换同一 Provider 内的模型、模式（Provider 支持时）。不支持在会话中切换 Provider | P1 | M1 |
| FR-TSK-09 | 应用重启后恢复任务历史；Provider 支持时恢复可继续对话的会话 | P0 | M2 |
| FR-TSK-10 | 同时运行任务数上限：全局与每 Provider 可配，超出排队 | P1 | M2 |
| FR-TSK-11 | 从某轮 fork 出新任务 | P2 | M3 |
| FR-TSK-12 | 全局搜索任务标题与消息内容 | P1 | M2 |

### 4.4 会话视图（FR-CNV）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-CNV-01 | 流式渲染 agent 消息，Markdown、代码高亮、表格、Mermaid | P0 | M1 |
| FR-CNV-02 | 思考过程默认折叠，显示耗时，可展开 | P0 | M1 |
| FR-CNV-03 | 工具调用卡片：读文件、编辑、执行命令、搜索、网络、MCP，显示状态与输入输出，长输出折叠 | P0 | M1 |
| FR-CNV-04 | 文件改动卡片：显示文件名、+/- 行数，点击在右侧打开 diff | P0 | M1 |
| FR-CNV-05 | 计划（plan）卡片：checklist 实时更新，同时同步到右侧 Plan 面板 | P0 | M1 |
| FR-CNV-06 | 长会话虚拟滚动，5000 条 item 滚动流畅 | P0 | M1 |
| FR-CNV-07 | 自动跟随滚动；用户上翻时停止跟随，显示"回到底部" | P0 | M1 |
| FR-CNV-08 | 每轮结束显示耗时、token 用量（Provider 提供时） | P1 | M2 |
| FR-CNV-09 | 复制消息、复制代码块、在编辑器中打开引用文件路径 | P0 | M1 |

### 4.5 输入框（FR-CMP）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-CMP-01 | 多行输入，Enter 发送、Shift+Enter 换行（可配置） | P0 | M1 |
| FR-CMP-02 | `@` 引用 Workspace 内文件，模糊搜索 | P0 | M1 |
| FR-CMP-03 | `/` 显示 agent 上报的 slash 命令（ACP available_commands） | P1 | M1 |
| FR-CMP-04 | 粘贴或拖入图片作为附件 | P1 | M2 |
| FR-CMP-05 | 输入框底栏：Provider、模型、模式、思考强度选择器 | P0 | M1 |
| FR-CMP-06 | 每任务独立草稿，切换任务不丢失 | P0 | M1 |
| FR-CMP-07 | 输入历史（上方向键调出） | P2 | M3 |

### 4.6 审批（FR-APR）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-APR-01 | agent 请求权限时在会话中显示审批卡片，列出 agent 提供的选项（允许一次、总是允许、拒绝等） | P0 | M1 |
| FR-APR-02 | 键盘快捷审批：在卡片聚焦时 Y 允许、A 总是允许、N 拒绝 | P0 | M1 |
| FR-APR-03 | 全局审批收件箱：汇总所有任务的待审批项，可直接处理 | P1 | M2 |
| FR-APR-04 | 任务级审批策略：每次询问 / 自动接受编辑 / 全自动（映射到 Provider 原生模式） | P0 | M1 |
| FR-APR-05 | 有待审批项时发系统通知，窗口未聚焦时任务栏图标闪烁 | P1 | M2 |

### 4.7 改动审阅（FR-DIF）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-DIF-01 | 右侧 Changes 面板：本任务累计改动文件列表，含新增/修改/删除标识与行数 | P0 | M1 |
| FR-DIF-02 | 文件 diff 视图：统一视图 / 并排视图切换，语法高亮 | P0 | M1 |
| FR-DIF-03 | 按轮次查看改动（Turn 3 改了什么） | P1 | M1 |
| FR-DIF-04 | 按文件回滚到任务开始前状态（需确认） | P1 | M2 |
| FR-DIF-05 | 全屏 Review 模式：左侧文件树，右侧大 diff，键盘 J/K 切文件 | P1 | M2 |
| FR-DIF-06 | 非 git 目录降级：仅显示 agent 上报的改动 | P2 | M3 |

### 4.8 并行与隔离（FR-PAR）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-PAR-01 | 新建任务时可选"在独立 worktree 中运行"，自动建分支 `braid/<slug>` | P0 | M2 |
| FR-PAR-02 | 同一目录有多个运行中任务时给出冲突提醒 | P1 | M2 |
| FR-PAR-03 | worktree 任务完成后：合并回源分支 / 创建 commit / 丢弃 | P0 | M2 |
| FR-PAR-04 | 清理已归档任务的 worktree | P1 | M2 |

### 4.9 看板（FR-BRD）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-BRD-01 | 看板视图：按状态分列（运行中、待审批、待查看、空闲、失败），卡片显示 Provider、标题、最新一句输出、改动统计、时长 | P0 | M2 |
| FR-BRD-02 | 看板可按 Workspace、Provider 筛选 | P1 | M2 |
| FR-BRD-03 | 卡片上直接审批、停止、打开 | P1 | M2 |
| FR-BRD-04 | 标题栏显示全局状态汇总：运行中 N、待审批 M | P0 | M1 |

### 4.10 产物面板（FR-ART）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-ART-01 | 右侧 Plan 面板：当前计划 checklist | P0 | M1 |
| FR-ART-02 | 右侧 Artifacts 面板：agent 生成的 Markdown 文档、图片，可预览 | P1 | M3 |

### 4.11 终端（FR-TRM）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-TRM-01 | 右侧或底部集成终端，默认 cwd 为任务目录（含 worktree） | P1 | M3 |

### 4.12 转交与对比（FR-HND）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-HND-01 | 转交：基于当前任务新建任务到另一个 Provider，自动附带摘要、改动文件列表、diff | P2 | M3 |
| FR-HND-02 | 对比：同一提示同时发给多个 Provider，各自 worktree，结果并排比较 | P2 | M4 |

### 4.13 设置与通用（FR-SET）
| 编号 | 需求 | 优先级 | 里程碑 |
|---|---|---|---|
| FR-SET-01 | 首次启动引导：探测 Provider、引导登录、添加首个 Workspace | P0 | M1 |
| FR-SET-02 | 外观：深色 / 浅色 / 跟随系统，字号，界面密度（紧凑 / 舒适） | P0 | M1 |
| FR-SET-03 | 快捷键查看与自定义 | P1 | M2 |
| FR-SET-04 | 默认 Provider、模型、模式、审批策略、Enter 行为 | P0 | M1 |
| FR-SET-05 | 命令面板 Ctrl+K：切换任务、新建任务、执行命令 | P0 | M1 |
| FR-SET-06 | 诊断：查看每个任务的原始协议日志，导出诊断包 | P1 | M1 |
| FR-SET-07 | 界面语言：简体中文 / English | P1 | M4 |

## 5. 非功能需求

| 编号 | 类别 | 要求 |
|---|---|---|
| NFR-01 | 性能 | 冷启动到可交互 ≤ 2s；切换任务 ≤ 100ms；流式输出渲染保持 60fps；10 个并发会话时 UI 主线程无明显卡顿 |
| NFR-02 | 资源 | 空闲内存 ≤ 250MB（不含 agent 进程） |
| NFR-03 | 可靠性 | 单个 agent 进程崩溃不影响其他任务；事件先落盘后推送，应用崩溃后历史不丢 |
| NFR-04 | 安全 | 不存储任何模型凭据；Tauri capability 最小化；前端不可直接执行 shell；所有文件路径校验在 Workspace 内 |
| NFR-05 | 可观测 | 每个 Provider 会话保留原始 JSON-RPC 日志（可配置保留天数） |
| NFR-06 | 兼容 | Windows 10 22H2+/11 优先；macOS 13+ 在 M4 支持；路径处理兼容空格与中文 |
| NFR-07 | 可扩展 | 新增 Provider 只需实现一个 Rust trait 并注册，前端零改动 |
| NFR-08 | 可测试 | 提供 Mock Provider，前端与核心可在不消耗配额的情况下开发与测试 |

## 6. 外部依赖与已核实事实

以下在本机 2026-12-04 核实：

| 依赖 | 版本 | 接入方式 | 依据 |
|---|---|---|---|
| agy | 1.5.23 | `agy acp`（ACP stdio JSON-RPC），另有 `-p --output-format stream-json` | `agy --help`、`agy help acp` |
| codex | 0.173.0 | `codex app-server`（experimental，stdio JSON-RPC），可用 `codex app-server generate-ts` 生成协议类型 | `codex --help`、`codex app-server --help` |
| claude | 未安装 | 计划通过社区 ACP 适配器或 Claude Agent SDK 接入，M3 前需再核实 | 待核实 |
| T3 Code | 已安装 | 仅作竞品参考 | `%LOCALAPPDATA%\Programs\t3code` |

> [!WARNING]
> codex app-server 标注为 experimental，协议可能随版本变化。适配层必须以生成的 schema 为准，并锁定兼容的最低版本。

## 7. 版本范围

| 里程碑 | 主题 | 范围摘要 |
|---|---|---|
| M0 | 地基 | 工程脚手架、领域模型与接口契约、Mock Provider |
| M1 | agy MVP | agy 接入，单窗口任务管理、流式会话、审批、基础 diff、设置与引导 |
| M2 | 双模型并行 | Codex 接入、worktree 隔离、看板、通知、会话恢复、配额 |
| M3 | 扩展 | Claude Code 与通用 ACP、终端、产物面板、转交、fork |
| M4 | 发布 | 打包与自动更新、性能与 E2E、多语言、macOS |

## 8. 待决问题

| 编号 | 问题 | 当前倾向 |
|---|---|---|
| Q1 | Codex 是否提前到 M1 与 agy 同步上线 | 已决定（2026-12-04）：先只接 agy，M1 跑通后再做 Codex（M2），其他 Provider 放到 M3 及以后 |
| Q2 | agent 进程模型：每任务一进程，还是每 Provider 一进程多会话 | 已决定（2026-12-04，依据 SP-01 实测修订）：默认共享进程池，同一 Provider、同样启动参数的任务共用一个进程，可按 Provider 切换为每任务独立进程，见 02-architecture.md ADR-001 |
| Q3 | Braid 是否作为 ACP client 向 agent 暴露 fs/terminal 能力 | MVP 不暴露，由 agent 自行读写文件 |
| Q4 | 是否读取 Antigravity / Codex 桌面版已有的历史会话 | 暂不做，列入 P2 调研 |
