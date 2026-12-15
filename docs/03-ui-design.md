# Braid 界面设计说明

> 版本：v1.1（已对齐 `v0.5.0` / `v0.5.1` 实现基线）　更新日期：2026-12-15
> 静态早期原型：[ui/mockup.html](./ui/mockup.html)（仅作历史视觉参考，一切布局、页面、Token 与组件约定以本文及源码为准）。

## 1. 设计原则

1. **像 Codex 桌面版一样管任务，像 Antigravity 一样看会话。** 最左侧是 48px 单色图标导轨（Icon Rail），其旁为按视图切换的主/二级侧栏，主内容区与右面板以圆角帧呈现，层次清晰。
2. **高信息密度与克制视觉。** 默认字号 `--text-base`（13px）/ `--text-md`（14px），侧栏紧凑行高 32px（舒适 38px），留白克制，不做松散的"大卡片聊天应用"风格。
3. **键盘优先与无障碍完备。** 所有高频操作提供快捷键（支持用户自定义录制覆盖），`Ctrl+K` 可直达命令与搜索；自绘 Tab / Listbox 完整支持方向键与 `Home`/`End` 导航及 `aria-controls` / `aria-selected`。
4. **Provider 无差别体验。** agy、Codex、Claude、OpenCode、Pi、Kimi Code、MiniMax Code、自定义 ACP 与 SSH 远程 Agent 仅通过色点与标签区分（侧栏会话行常显 Agent 标签与品牌色点），布局、审批、问卷、对比与定时任务交互完全一致。
5. **状态一眼可见且不依赖单一颜色。** 运行中、待审批、未读完成、失败等状态同时通过图标形状、文字语义与颜色表达，并满足 WCAG AA（>= 4.5:1）对比度红线。

## 2. 整体布局与响应式断点

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [☰] [<][>] 文件 编辑 视图 帮助              (可拖拽区域)      [更新胶囊] [●1 待审批] — ▢ ✕ │ 标题栏 36px
├──┬──────────────┬──────────────────────────────────────────┬─────────────────────────┤
│⌂ │ Braid  🔍 ⋯  │ 重构登录流程       agy·Gemini 4 Neon ▾   │ Changes Artifacts Plan ⋯│
│▦ │ [+ 新聊天]    │ ⎇ braid/login-refactor   ↗ 编辑器   ⋯    │─────────────────────────│
│◫ │ [+ 新建任务]  ├──────────────────────────────────────────┤ 4 个文件 +128 −41        │
│⏱ │              │   ┌ 用户 ───────────────────────────┐    │ M src/auth/login.ts     │
│▤ │ ▾ Braid      │   │ 把登录改成支持 OTP              │    │ A src/auth/otp.ts       │
│📥│  ● 重构登录   │   └─────────────────────────────────┘    │─────────────────────────│
│⚙ │  ▲ 写单测     │   ▸ 思考 12s · 工具调用折叠条             │  diff 预览              │
│  │  ✓ 修复构建   │   我已经完成……（Markdown 流式输出）       │  @@ -10,6 +10,9 @@      │
│  │ ──────────── │   ┌ 需要审批 ───────────────────────┐    │  - old line             │
│  │ ▾ 自由聊天    │   │ 执行：git push   [允许Y][总是A][拒绝N]│  + new line             │
│  │              ├──────────────────────────────────────────┤                         │
│☀ │              │ ┌──────────────────────────────────────┐ │                         │
│◔ │              │ │ 继续输入，@ 引用文件，/ 命令          │ │                         │
│  │              │ │ [agy ▾][Gemini 4 Neon ▾][高▾][询问▾]↑│ │                         │
└──┴──────────────┴──────────────────────────────────────────┴─────────────────────────┘
48px  侧栏 236px               主内容帧（自适应）                   右面板 380px
```

| 区域 | 默认尺寸 | 可调范围 / 方式 | 快捷键 |
|---|---|---|---|
| 标题栏（`Titlebar`） | 高 `36px`（`--titlebar-height`） | 固定，Windows 下 `decorations: false` 自绘窗口控制 | – |
| 图标导轨（`AppIconRail`） | 宽 `48px`（`--rail-width`） | 固定，底部含主题切换与账户额度环 | – |
| 左侧栏（任务 / 对比 / 定时任务 / 设置导航） | 默认 `236px`（`--sidebar-width`） | `190–360px` 拖拽调节，状态持久化 | `Ctrl+B` |
| 主内容帧（`.shell-main`） | 自适应，会话阅读列默认最大宽 `760px`（`>= 1440px` 时扩至 `820px`） | – | – |
| 右面板（`RightPanel`） | 默认 `380px`（`--right-panel-width`） | `320px–50%` 拖拽调节，仅主任务视图且非自由聊天时显示 | `Ctrl+Alt+B` |

### 响应式断点阶梯（最小窗口 `720 × 520`）

Tauri 桌面窗口强制 `minWidth: 720`、`minHeight: 520`（见 `apps/desktop/src-tauri/tauri.conf.json`），样式层不再保留 `< 720px` 死断点：

| 断点 / 阈值 | 触发条件 | 布局行为 |
|---|---|---|
| 宽屏桌面 | `width >= 1440px`（`shell.css`） | 会话内容列最大宽度 `--content-width` 从 `760px` 扩展为 `820px` |
| 右面板抽屉阈值 | `width < 1200px`（`AppShell.tsx` / `drawerMediaQuery`） | 右面板转为覆盖式抽屉并显示半透明遮罩，`Esc` 可收起 |
| 紧凑标题栏 | `width < 1180px`（`shell.css`） | 收紧标题栏状态胶囊间距，留出更多拖拽空间 |
| 窄屏桌面 | `width < 960px`（`shell.css` / `compare.css` / `schedules.css`） | 外框留白 `--shell-frame-gap` 收紧至 `6px`，窗口按钮缩至 `38px`，状态胶囊字号收紧至 `--text-xs`；对比候选配置行折为两列，定时任务模板网格切为单列 |
| 侧栏抽屉阈值 | `width < 860px`（`AppShell.tsx` / `railMediaQuery`） | 左侧栏默认收起为覆盖式抽屉，仅保留 48px 图标导轨；设置页展示顶部紧凑分类条 |

## 3. 页面与浮层清单（当前真实实现）

| 编号 | 页面 / 浮层 | 路由 / 视图标识 | 入口 | 对应源码目录 |
|---|---|---|---|---|
| P1 | 主界面（任务会话） | `view = "main"` | 默认、图标导轨"聊天"、侧栏选中任务 | `features/sidebar`、`features/conversation`、`features/composer` |
| P2 | 新建任务首页 | `view = "newTask"` | 侧栏"新聊天"、菜单"新建聊天"、`Ctrl+N`、无选中任务时 | `features/composer/NewTaskView.tsx` |
| P3 | 任务看板 | `view = "board"` | 图标导轨"看板"、视图菜单、`Ctrl+Shift+B` | `features/board/` |
| P4 | 多 Agent 对比 | `view = "compare"` | 图标导轨"对比"、新建任务页"多 Agent 对比"快捷入口、命令面板 | `features/compare/`（`CompareSidebar`、`CompareLauncher`、`CompareView`、`CompareColumn`、`AdoptWinnerDialog`） |
| P5 | 定时任务 | `view = "schedules"` | 图标导轨"定时任务"、任务侧栏"新建任务"入口 | `features/schedules/`（`ScheduleSidebar`、`SchedulesView`、`ScheduleFormDialog`） |
| P6 | 用量统计与额度周期台账 | `view = "usage"` | 图标导轨"用量统计"、命令面板、账户额度环入口 | `features/usage/`（`UsageDashboardView`、`QuotaCycleSections`、`QuotaCycleDialog`、`SubscriptionDialog`） |
| P7 | 全屏审阅（Review） | `view = "review"` | Changes 面板"全屏审阅"、对比列审阅按钮、视图菜单、`Ctrl+Shift+R` | `features/changes/ReviewView.tsx` |
| P8 | 审批收件箱（浮层） | `Popover` | 标题栏待审批胶囊、图标导轨"审批收件箱"、命令面板 | `features/approvals/ApprovalInbox.tsx` |
| P9 | 设置（含远控与移动端） | `view = "settings"` | 图标导轨"设置"、`Ctrl+,` | `features/settings/`（`SettingsNav`、`SettingsView` 及 6 个分区） |
| P10 | 首次启动引导 | `view = "onboarding"` | 首次启动（`settings.onboarded === false`）或设置-高级重新打开 | `features/onboarding/OnboardingView.tsx` |
| P11 | 导入历史会话（弹窗） | `Dialog` | 文件菜单"导入历史会话…"、命令面板"导入历史会话" | `features/import-sessions/` |
| P12 | 命令面板（弹窗） | `Dialog` | 视图菜单、`Ctrl+K` | `features/palette/CommandPalette.tsx` |

## 4. 各区域详细设计

### 4.1 标题栏（`app/Titlebar.tsx`）
- 高 `36px`，可拖拽窗口。
- 左：侧栏折叠按钮、后退/前进历史导航按钮、应用菜单（文件 / 编辑 / 视图 / 帮助）。
- 右：应用更新状态胶囊（检测到新版本/下载/安装时显示）、全局待审批胶囊（`N 待审批`，点击打开审批收件箱）、自绘窗口控制按钮（最小化、最大化/还原、关闭）。

### 4.2 图标导轨与左侧栏
- **图标导轨（`AppIconRail`）**：宽 `48px`，顶部主导航依次为：聊天、看板（运行中蓝点）、对比（待审批琥珀点 / 运行中蓝点）、定时任务、用量统计、审批收件箱（Popover 触发器 + 待审批点）、设置；底部固定深浅主题一键切换与 `AccountQuotaRing` 账户额度环。
- **主任务侧栏（`Sidebar`）**：包含品牌头与筛选/批量操作菜单、「+ 新聊天」、「+ 新建任务（定时任务快捷弹窗）」、按项目（Workspace）分组与置顶/归档任务列表，以及底部可拖拽调节高度的"自由聊天"（Scratch）停靠区。
- **二级侧栏（`CompareSidebar` / `ScheduleSidebar`）**：统一复用公共组件 `<SecondarySidebar />`，提供一致的头部标题、可折叠搜索框（支持 `Esc` 清空/收起）、顶部主操作按钮、滚动列表与空态；`ScheduleSidebar` 额外包含状态筛选菜单（全部/已启用/已暂停）与底部"模板库"返回入口。
- **设置侧栏（`SettingsNav`）**：含返回按钮、双语关键字搜索框与 3 组 6 分类导航（应用：通用/外观/快捷键；Agent 与连接：Providers；数据与系统：远控与移动端/高级）。

### 4.3 会话头部、会话流与输入框
- **会话头部（`ConversationHeader`）**：任务标题（支持双击重命名）、Provider·模型胶囊、模式/审批策略标识（`FullAuto` 红色警示）、分支/worktree 胶囊、停止/编辑器打开/右面板切换/更多（转交 handoff、查看原始日志、删除）。
- **会话流（`ConversationView`）**：虚拟列表渲染用户消息、agent Markdown 流式输出（含代码高亮、一键复制与 Mermaid 图表）、可折叠思考过程、工具调用与命令输出、文件改动行、计划卡片、内嵌审批卡片与交互提问卡片（`QuestionCard`）；支持三种会话信息密度（`compact` / `balanced` / `detailed`）、悬浮自动隐藏滚动条、手风琴式轮次时间轴，以及拦截 `Ctrl+F` / `Cmd+F` 的悬浮查找条（穿透虚拟列表与折叠步骤组并支持 `Aa` 大小写与 `<mark>` / CSS Custom Highlight API 高亮）。
- **输入框（`Composer` & `NewTaskView`）**：自适应多行输入，支持 `@` 文件引用、`/` 斜杠命令、拖拽或粘贴图片附件、消息排队、分支/worktree 开关、麦克风语音输入（`VoiceInputButton`，实时波形与 16 kHz WAV 编码）以及输入框上方的行内批注汇总托盘（`ReviewCommentsTray`，一键将 Diff/文件批注结构化回传返工）；新建任务页额外提供"多 Agent 对比"一键携带草稿跳转入口。

### 4.4 右面板（`app/RightPanelTabs.tsx`）
Tab 顺序固定为：**Changes · Artifacts · Plan · Files · Preview · Terminal · Info**。工具栏内置 `ResizeObserver` 宽度测量：窄面板时自动将放不下的 Tab 收纳到末尾 `⋯` 溢出菜单，同时保证当前激活 Tab 与关闭按钮始终可见。

- **Changes**：整任务 / 单轮 diff 切换、文件树与统一/并排 diff 预览（支持行号 gutter 与多行选区行内评论批注）、单文件回滚、全屏审阅入口、worktree 操作条（提交 / 合并 / 丢弃）、`braid.json` 受控 `setup`/`dev`/`check` 项目脚本（`dev` 联动 Preview 标签），以及基于本机 `git` + `gh` 的 GitHub PR/CI 状态与失败日志/评审意见一键回喂（Push 与建 PR 经人工确认弹窗执行）。
- **Artifacts**：任务产物清单与富媒体预览（图片灯箱、Markdown/代码/表格预览，含受控 Agent 产物白名单只读预览）。
- **Plan**：当前计划 checklist，与会话流计划卡片同源同步。
- **Files**：只读文件预览，响应会话流路径点击；普通代码文件使用 CodeMirror 6（支持行内评论批注），`.md`/`.markdown`/`.mdx` 文件默认以 GFM Markdown 渲染（含表格、代码高亮与 Mermaid 图表）并提供「渲染 / 源码」切换。
- **Preview**：内置轻量浏览器预览（`features/preview/`），严格 `http:`/`https:` 协议白名单、四档视口预设（桌面/平板/手机/自适应）、自动提取会话中本地服务地址芯片、按任务/项目记忆 URL 及防嵌入站点一键外部打开降级；支持在「设置 - 通用」中配置网页链接打开方式（仅本地地址用内置预览 / 总是使用内置预览 / 总是使用系统默认浏览器），统一作用于会话 Markdown、集成终端与 `braid.json` `dev.previewUrl` 链接点击。
- **Terminal**：多 Tab 集成终端（xterm.js + portable-pty），支持新建/清屏/关闭、完整键盘 Tab 导航（`ArrowLeft`/`ArrowRight`/`Home`/`End` + `aria-controls`）及 SSH 远程任务护栏提示。
- **Info**：Provider、模型、上下文窗口占比、会话 ID、cwd、累计 token 与原始日志快捷入口。

### 4.5 特色工作区
- **看板（`BoardView`）**：运行中 / 待审批 / 待查看 / 空闲 / 失败分列视图与紧凑表格视图切换，支持按 Workspace / Provider 筛选，待审批卡片内嵌直接响应按钮。
- **多 Agent 对比（`CompareView`）**：
  - `CompareLauncher`：选择项目或纯文本模式、Git worktree 与基线分支、审批策略，配置 2–4 个候选槽位（每个槽位使用组件库 `<Select />` 选择 Provider / 模型 / 思考强度），同发一条提示词并排启动。
  - 并排工作区：全局一键切换"全部看对话 / 全部看改动"、底部"同步追问"向全部活跃候选并行发送消息；每个 `CompareColumn` 内含可键盘导航的对话/改动 Tab 与改动文件 `listbox`，支持单列停止、跳回主会话、全屏审阅及"采纳此方案"（`AdoptWinnerDialog`，支持合并策略选择、冲突安全中止与落选候选清理）。
- **定时任务（`SchedulesView`）**：
  - 模板主页：6 个开箱即用快捷模板（每日代码变更汇总、定时回归测试巡检、依赖与安全检查、TODO 清理、周报分支汇总、每日自由简报），点击预填打开 `ScheduleFormDialog`。
  - 详情页：启停开关、下次执行倒计时与时区显示、立即运行、编辑、删除及运行历史列表（可一键跳转到对应会话）。
  - `ScheduleFormDialog`：使用 `<Dialog.Content size="md">`、`<DialogFooter>` 与全套组件库 `<Select />`（零原生 `<select>`），支持每日/工作日/每周/每小时/自定义间隔/单次执行及可折叠高级项。
- **用量统计与额度周期台账（`UsageDashboardView`）**：时间范围切换与多源统计汇总、按 Provider 每日堆叠柱状图、订阅计划配置（`SubscriptionDialog`）、当前周期与历史周期额度台账（`QuotaCycleSections` / `QuotaCycleDialog` / 归档弹窗），支持复制 Markdown 摘要与导出 CSV。
- **设置 - 远控与移动端（`RemoteGatewaySection`）**：远控网关启停与绑定模式（Tailscale / 本机回环 / 自定义 IP）、监听端口与主机名、移动端扫码配对二维码及倒计时、已配对设备列表（按 Android / iOS / 桌面分类）与撤销授权；同时提供本机回环 MCP 与 `braid` CLI 编排开关、令牌轮换与无明文令牌的一键复制配置片段（Claude Code / Codex / Antigravity）。
- **设置 - 通用与语音输入（`GeneralSection` / `VoiceSettingsSection`）**：除语言、默认 Agent/模型/档位、并发上限、Worktree 根目录、外部编辑器、网页链接打开方式（内置浏览器预览 / 系统默认浏览器）与自动更新外，包含双引擎语音转录配置（OpenAI 兼容端点 + 环境变量密钥名 / 离线 `whisper-cli` 路径与 GGML 模型）及就绪探测。
- **导入历史会话（`ImportSessionsDialog`）**：扫描本地各 Agent 原生会话记录，按 Provider/关键词筛选，自动匹配或新建 Workspace 导入为 Braid 任务。

## 5. 视觉规范（Design Tokens）

全部设计 Token 统一定义在 `apps/desktop/src/styles/tokens.css`，组件样式必须引用 token，不得硬编码颜色、字号或动效时长。

### 5.1 颜色与对比度红线（深色为默认）

| Token | 深色（Dark） | 浅色（Light） | 用途 |
|---|---|---|---|
| `--bg-app` | `#111316` | `#f6f8f7` | 窗口与导轨外框底色 |
| `--bg-rail` | `#111316` | `#f6f8f7` | 左侧 48px 图标导轨 |
| `--bg-sidebar` | `#111316` | `#f6f8f7` | 主侧栏与二级侧栏底色 |
| `--bg-panel` | `#1a1c20` | `#ffffff` | 主内容帧、右面板 |
| `--bg-elevated` | `#21242a` | `#ffffff` | 卡片、弹窗、菜单、浮层 |
| `--bg-subtle` | `#242830` | `#f3f5f4` | 弱底块、表单分组底色 |
| `--bg-hover` | `#262a33` | `#eef1ef` | 悬浮高亮 |
| `--bg-selected` | `#2c313c` | `#e5ebe8` | 选中态背景 |
| `--border` | `#272b33` | `#e5eae7` | 常规边框与分隔线 |
| `--border-subtle` | `rgba(255, 255, 255, 0.05)` | `rgba(15, 23, 20, 0.06)` | 极弱分割线 |
| `--border-strong` | `#373d48` | `#d3dbd7` | 强调边框、滚动条滑块 |
| `--text-primary` | `#eceef1` | `#1a1d1c` | 主正文与标题 |
| `--text-secondary` | `#aeb6c4` | `#4a524f` | 次要正文与说明 |
| `--text-tertiary` | `#919aa8` | `#606965` | 辅助信息、占位符、元信息 |
| `--accent` | `#6e8cff` | `#315efb` | 主强调、焦点环、链接、主按钮 |
| `--text-on-accent` | `#0f1115` | `#ffffff` | 强调色背景上的前景文字 |
| `--bg-send` / `--text-on-send` | `#eceef1` / `#111316` | `#262928` / `#ffffff` | 发送主按钮底色与文字 |
| `--text-on-error` | `#ffffff` | `#ffffff` | 错误色块前景文字 |
| `--bg-code` / `--text-code` | `#121418` / `#d0d7de` | `#f6f8f7` / `#1a1d1c` | 代码块与终端背景/正文 |
| `--status-running` | `#6e8cff` | `#315efb` | 运行中 |
| `--status-approval` | `#f5a524` | `#824900` | 待审批语义色（图标、边框、文本） |
| `--status-approval-text` | `#f5a524` | `#824900` | 审批胶囊前景文字 |
| `--status-approval-bg` | `rgba(245, 165, 36, 0.14)` | `rgba(212, 136, 6, 0.14)` | 审批胶囊默认底色 |
| `--status-approval-bg-hover` | `rgba(245, 165, 36, 0.22)` | `rgba(212, 136, 6, 0.22)` | 审批胶囊悬浮底色 |
| `--status-done` | `#3fb950` | `#1f883d` | 完成、已采纳、diff 新增 |
| `--status-error` | `#f04b4b` | `#cf222e` | 失败、危险操作、FullAuto 警示 |
| `--diff-add-bg` | `rgba(63, 185, 80, 0.15)` | `#e6ffec` | diff 新增行底色 |
| `--diff-del-bg` | `rgba(240, 75, 75, 0.15)` | `#ffebe9` | diff 删除行底色 |
| `--overlay` | `rgba(0, 0, 0, 0.45)` | `rgba(15, 23, 20, 0.24)` | 弹窗与抽屉背景遮罩 |

Provider 色标（仅用于 7px `ProviderDot`、图表图例与小图标，不大面积平铺）：

| Token | 深色 | 浅色 | Provider |
|---|---|---|---|
| `--p-agy` | `#4f8bff` | `#4f8bff` | Antigravity (agy) |
| `--p-codex` | `#10a37f` | `#10a37f` | Codex |
| `--p-claude` | `#d97757` | `#d97757` | Claude Code |
| `--p-opencode` | `#22c1dc` | `#0891b2` | OpenCode |
| `--p-pi` | `#e0a82e` | `#c78b12` | Pi |
| `--p-kimi` | `#6366f1` | `#4f46e5` | Kimi Code |
| `--p-minimax` | `#f43f5e` | `#e11d48` | MiniMax Code |
| `--p-acp` | `#a78bfa` | `#a78bfa` | 自定义 / 通用 ACP |

#### WCAG AA 对比度红线（自动化单测强制校验）
- `--text-primary`、`--text-secondary`、`--text-tertiary` 在深浅双主题的**全部 6 个表面**（`--bg-app` / `--bg-panel` / `--bg-elevated` / `--bg-subtle` / `--bg-hover` / `--bg-selected`）上对比度均须 **>= 4.5:1**：
  - 深色 `--text-tertiary`（`#919aa8`）：`--bg-app` 6.55:1、`--bg-panel` 6.01:1、最浅表面 `--bg-selected` 4.59:1。
  - 浅色 `--text-tertiary`（`#606965`）：`--bg-panel` 5.67:1、`--bg-app` 5.31:1、最深表面 `--bg-selected` 4.69:1。
- 审批胶囊（`--status-approval-text` 叠于 `--status-approval-bg` / `--status-approval-bg-hover`）：
  - 深色（`#f5a524`）：常态胶囊（`--bg-app` 上合成 `#312718`）7.18:1、悬浮胶囊（合成 `#433319`）5.96:1、面板上胶囊（合成 `#392f21`）6.42:1、选中行内胶囊（合成 `#484139`）4.92:1。
  - 浅色（`#824900`）：常态胶囊（`--bg-app` 上合成 `#f1e8d5`）5.94:1、悬浮胶囊（合成 `#efdfc2`）5.51:1、面板上胶囊（合成 `#f9eedc`）6.30:1、选中行内徽标（合成 `#e3ddc8`）5.32:1；直接用于主背景 `--bg-panel` 7.24:1。
- 代码区（`--text-code` / `--bg-code`）、强调按钮（`--text-on-accent` / `--accent`）、发送按钮（`--text-on-send` / `--bg-send`）对比度均须 **>= 4.5:1**。
- 对应自动化校验：`apps/desktop/src/i18n/a11y.test.tsx` 与 `apps/desktop/src/components/ui/tokens.test.ts`。

### 5.2 字体与字号阶梯

| Token | 值 | 适用场景 |
|---|---|---|
| `--font-sans` | `"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", -apple-system, sans-serif` | 界面正文 |
| `--font-mono` | `"Cascadia Code", "JetBrains Mono", Consolas, monospace` | 代码、路径、分支名、快捷键、终端 |
| `--text-xs` | `11px` | 徽标、快捷键、分组标签、时间戳 |
| `--text-sm` | `12px` | 次要说明、Chip、工具提示、小标签 |
| `--text-base` | `13px` | 侧栏条目、菜单项、表单控件、标准正文 |
| `--text-md` | `14px` | 默认阅读正文（`--font-size` 默认值，设置可调 11–18px） |
| `--text-lg` | `16px` | 弹窗标题、分区标题、侧栏品牌名 |
| `--text-xl` | `18px` | 视图副标题、对比启动页标题 |
| `--text-2xl` | `22px` | 首页 / 空态大标题 |
| `--line-height` | `1.65` | 会话阅读行高（代码行高 1.45） |

### 5.3 控件高度、圆角、阴影与动效

| 类别 | Token | 值 | 用途 |
|---|---|---|---|
| 控件高度 | `--control-h-sm` | `26px` | 紧凑按钮、图标按钮、标题栏导航、内嵌 Tab |
| 控件高度 | `--control-h-md` | `32px` | 默认列表行（`--row-height`）、Select、表单输入框、底栏按钮 |
| 控件高度 | `--control-h-lg` | `36px` | 标题栏（`--titlebar-height`）、大号主操作控件 |
| 密度覆写 | `--row-height` | `32px`（紧凑）/ `38px`（舒适） | `[data-density="comfortable"]` 自动切换 |
| 圆角 | `--radius-chip` | `5px` | 芯片、菜单项、小徽标、终端 Tab |
| 圆角 | `--radius-control` | `8px` | 按钮、输入框、侧栏行、内嵌卡片 |
| 圆角 | `--radius-panel` | `10px` | 菜单容器、弹窗、Popover、表单卡片 |
| 圆角 | `--radius-frame` | `12px` | 主工作区圆角帧、模板卡片 |
| 圆角 | `--radius-composer` | `16px` | 底部输入框容器、大号表单弹窗 |
| 圆角 | `--radius-pill` | `999px` | 胶囊徽标、Switch 轨道、星期选择钮、滚动条滑块 |
| 阴影 | `--shadow-frame` / `--shadow-composer` / `--shadow-floating` | 见 `tokens.css` | 仅用于主帧、输入框与浮层，不滥用卡片阴影 |
| 动效时长 | `--duration-fast` / `--duration-standard` / `--duration-slow` / `--duration-spin` | `120ms` / `180ms` / `280ms` / `900ms` | 统一收拢全部过渡与 spinner 旋转时长 |
| 复合过渡 | `--motion-fast` / `--motion-standard` | `var(--duration-*) var(--easing-standard)` | 默认 `ease-out` 缓动 |

**减弱动态效果（`prefers-reduced-motion: reduce`）**：
- `tokens.css` 将 `--duration-fast/standard/slow/spin` 与 `--motion-fast/standard` 统一清零为 `0ms`。
- `ui.css` 在全局 `@media (prefers-reduced-motion: reduce)` 下将 `transition-duration` / `animation-duration` 绑定至 `var(--duration-fast)`（即 `0ms`）、`animation-iteration-count: 1`、`scroll-behavior: auto`，并对运行中 spinner（`.ui-status`、`.task-row-status-dot`、`.schedule-status-dot`）显式设置 `animation: none`，确保零持续闪烁或旋转。

## 6. 公共组件使用规范（`apps/desktop/src/components/ui`）

所有 feature 模块必须优先复用 `components/ui` 导出的原语，禁止在业务目录中重复编写基础浮层、侧栏骨架或原生下拉控件。

### 6.1 `<Dialog />` 与 `<DialogFooter />`
- 统一从 `components/ui` 导入 `Dialog` 与 `DialogFooter`（也可通过 `Dialog.Footer` 访问）。
- `Dialog.Content` 支持可选档位 `size?: "sm" | "md" | "lg"`：
  - 省略 `size`：保持默认宽 `min(440px, calc(100vw - 32px))`，与历史弹窗 100% 兼容。
  - `size="sm"`（`400px`）：确认类弹窗（删除、丢弃、退出确认）。
  - `size="md"`（`520px`）：标准表单弹窗（如 `ScheduleFormDialog`、`AdoptWinnerDialog`）。
  - `size="lg"`（`680px`）：复杂多栏或列表弹窗（如历史会话导入、远控配对详情）。
- 弹窗底部按钮组统一使用 `<DialogFooter>`（内置 `.dialog-actions` 与 `.ui-dialog-footer` 统一样式：`display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px;`），主操作置于右侧，取消按钮使用 `variant="ghost"` 置于左侧。

### 6.2 `<SecondarySidebar />`
- 适用于拥有独立左侧列表栏的功能视图（当前已由 `CompareSidebar` 与 `ScheduleSidebar` 复用）。
- 封装标准骨架：
  - `<aside id={id} aria-label={ariaLabel} className="sidebar ui-secondary-sidebar">`（`id` 与 `AppShell` 的 `ResizablePanels controls` 关联）。
  - 头部标题（可点击返回视图主页）+ 可选 `headerActions` 槽位 + 内置可折叠搜索框（`search` prop，自动处理展开聚焦、清除按钮与 `Esc` 逐级清空/收起）。
  - 主操作按钮（`primaryAction`，支持 `variant: "default" | "elevated"`）与可选状态横幅（`banner`）。
  - 内置 `ScrollArea` 滚动列表与统一空态提示（`isEmpty` / `emptyMessage`），以及可选 `footer` 底栏。
- 业务侧栏只负责自身列表项渲染与业务弹窗，禁止复制侧栏头部、搜索框与滚动容器 CSS。

### 6.3 `<Select />`
- 业务表单与配置项**禁止使用原生 `<select>`**，统一使用 Radix 封装的 `<Select />`。
- 支持属性：`id`（与 `<label htmlFor>` 关联）、`label`（无障碍名称 `aria-label`）、`className`（Trigger 自定义类）、`contentClassName`（弹出菜单自定义类）、`value`、`onValueChange`、`options`、`placeholder`、`disabled`。
- **空值约定**：Radix Select 不允许 `<Select.Item value="" />`；"不限 / 自动 / 默认"类选项必须使用非空哨兵值（如 `"__auto__"`、`"__default__"`、`"__free__"`），在 `onValueChange` 边界再转换回 `""` 或 `null`。

### 6.4 其他基础组件
- **按钮**：`Button`（`default` / `ghost` / `primary` / `danger`）、`IconButton`（强制传 `label`，自动挂载 `Tooltip` 与 `aria-label`）。
- **输入与切换**：`Input`、`Textarea`、`Switch`、`Chip`、`Kbd`。
- **状态与反馈**：`StatusIcon`（形状 + 语义 ARIA）、`ProviderDot`、`EmptyState`、`Skeleton`、`toast()` / `ToastViewport`（右下角最多同显 3 条，普通 4 秒自动消失，审批类常驻至手动处理）。
- **容器与浮层**：`Tabs`、`DropdownMenu`、`ContextMenu`、`Popover`、`ScrollArea`、`ResizablePanels`。

## 7. 快捷键（支持在设置中自定义录制）

所有命令通过 `registerCommand` 注册，并支持在 `settings.customShortcuts` 中覆盖（默认值定义见 `apps/desktop/src/app/shortcuts.ts`）：

| 默认快捷键 | 命令 ID / 动作 | 说明 |
|---|---|---|
| `Ctrl+K` | `shell.palette` | 打开 / 关闭命令面板（前缀 `>` 命令、`#` 任务、`@` 工作区） |
| `Ctrl+N` | `shell.new-task` | 新建任务 |
| `Ctrl+B` | `shell.sidebar` | 折叠 / 展开左侧栏（窄屏下切换抽屉） |
| `Ctrl+Alt+B` | `shell.right-panel` | 折叠 / 展开右面板 |
| `Ctrl+Shift+B` | `shell.board` | 打开任务看板 |
| `Ctrl+Shift+R` | `shell.review` | 全屏审阅当前任务改动 |
| `Ctrl+F` | 会话查找 | 打开会话内自研查找条（穿透虚拟列表与折叠步骤，`Enter` / `Shift+Enter` 跳转，`Esc` 关闭） |
| `Ctrl+L` | `shell.composer` | 聚焦会话输入框 |
| `Ctrl+,` | `shell.settings` | 打开设置 |
| `Ctrl+1…9` | 内置导航 | 切换到侧栏第 N 个可见任务 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 内置导航 | 按最近访问顺序前后切换任务 |
| `Alt+↑` / `Alt+↓` | 内置导航 | 切换到侧栏上一个 / 下一个任务 |
| `Esc` | 上下文取消 | 依次收起抽屉/浮层；任务运行中第一次聚焦停止按钮，1.2 秒内连按两次停止 |
| `Y` / `A` / `N` | 审批操作 | 审批卡片或收件箱聚焦时：允许 / 总是允许 / 拒绝 |
| `J` / `K` | 全屏审阅 | 切换上一个 / 下一个改动文件 |

## 8. 状态、通知与无障碍规范

### 8.1 典型状态与空态
| 场景 | 表现 |
|---|---|
| 无 Workspace | 新建任务页仍可直接发起"自由聊天"，并引导添加本地或 SSH 项目目录 |
| Provider 未安装 / 未登录 | 选择器或卡片明确标注状态与修复指引，提供复制登录命令与重新检测 |
| 任务启动中 / 运行中 | 状态图标为时钟或旋转环（减弱动画模式下静态环），提供停止入口 |
| 进程崩溃 / 错误 | 会话末尾红色错误卡片含"重试"与"查看原始日志"，侧栏显示红叉 |
| 已断开（空闲回收） | 展示已断开标识，继续发送消息时自动恢复会话 |
| SSH 远程任务打开本地终端 | `TerminalPanel` 显示不支持本地 PTY 护栏提示，不发起本地 PTY 创建 |

### 8.2 桌面与窗口内通知
- 窗口失焦时，任务完成、待审批、任务失败按用户开关发送系统桌面通知；点击通知聚焦窗口并打开对应任务。
- 窗口内通过 `ToastViewport` 展示提示；定时任务支持按任务设置 `all` / `important` / `silent` 通知级别。

### 8.3 无障碍验收要点
- **图标按钮**：所有纯图标按钮必须具备非空 `aria-label`（`a11y.test.tsx` 全量断言）。
- **焦点可见性**：全局 `:focus-visible` 强制使用 `2px solid var(--accent)` 外描边，且不被 `overflow: hidden` 裁切。
- **复合组件键盘导航**：
  - 所有自绘 `role="tablist"`（如 `TerminalPanel` 终端页签、`CompareColumn` 对话/改动页签）必须实现 roving `tabIndex`、`ArrowLeft` / `ArrowRight` / `Home` / `End` 循环切换、以及每个 Tab 的 `aria-selected`、`aria-controls` 与对应 `role="tabpanel"` 的 `aria-labelledby`。
  - 所有自绘 `role="listbox"`（如 `CompareColumnDiff` 文件列表）必须实现 `ArrowUp` / `ArrowDown` / `Home` / `End` 导航、`aria-selected` 与 `aria-controls`。
- **双语切换**：实时切换 `zh-CN` / `en` 时同步更新 `document.documentElement.lang` 与全部 ARIA 名称。

## 9. 中英文核心术语对照表

以下术语与 `apps/desktop/src/i18n/zh-CN.ts` 及 `apps/desktop/src/i18n/en.ts` 保持严格一致，后续新增界面文案须沿用同一口径：

| 类别 | 中文（`zh-CN`） | 英文（`en`） | 备注 / 词条参考 |
|---|---|---|---|
| 主导航 | 聊天 | Chat | `nav.chat` |
| 主导航 | 看板 | Board | `nav.board` |
| 主导航 | 对比 / 多 Agent 对比 | Compare / Multi-Agent Compare | `nav.compare` / `compare.title` |
| 主导航 | 定时任务 | Schedules | `nav.schedules` / `schedules.title` |
| 主导航 | 用量统计 / 用量统计与额度周期 | Usage Analytics / Usage & Quota Cycles | `nav.usage` / `usage.dashboard.title` |
| 主导航 | 审批收件箱 | Approval Inbox | `nav.approvals` |
| 主导航 | 设置 | Settings | `nav.settings` |
| 核心视图与功能 | 新建任务 / 新聊天 | New Task / New Chat | `command.newTask` / `titlebar.file.newChat` |
| 核心视图与功能 | 全屏审阅 | Full-Screen Review | `titlebar.view.review` |
| 核心视图与功能 | 命令面板 | Command Palette | `titlebar.view.palette` |
| 核心视图与功能 | 导入历史会话 | Import History Sessions | `importSessions.title` |
| 核心视图与功能 | 远控与移动端 | Remote & Mobile | `settings.remote.title` |
| 核心视图与功能 | 自由聊天 | Free Chat | `importSessions.freeChat`（Scratch 无项目会话） |
| 核心概念 | 工作区 / 项目目录 | Workspace / Project Folder | 菜单侧用"项目目录"，技术语境用 Workspace |
| 核心概念 | Agent / Provider | Agent / Provider | 面向用户可称 Agent，配置区保留 Provider 专名 |
| 核心概念 | 思考强度 | Reasoning Effort | `effort.low/medium/high/xHigh/max`（低/中/高/极高/最高） |
| 审批策略 | 每次询问（询问） | Ask every time (Ask) | `approval.policy.ask` |
| 审批策略 | 自动接受编辑（自动编辑） | Auto-accept edits (Auto Edit) | `approval.policy.autoEdit` |
| 审批策略 | 全自动 | Full Auto | `approval.policy.fullAuto`（高风险红标） |
| 任务状态 | 空闲 / 启动中 / 运行中 | Idle / Starting / Running | `status.task.idle/starting/running` |
| 任务状态 | 待审批 / 失败 / 已取消 / 已断开 / 未读完成 | Awaiting Approval / Failed / Cancelled / Disconnected / Unread | `status.task.*` |
| 对比状态 | 进行中 / 待审批 / 待决策 / 已采纳 / 已丢弃 | Running / Approval / Deciding / Adopted / Discarded | `compare.badge.*` |
| 设置外观 | 深色 / 浅色 / 跟随系统 | Dark / Light / System | `theme.dark/light/system` |
| 设置外观 | 紧凑 / 舒适 | Compact / Comfortable | `Density` |
| 设置外观 | 紧凑 / 均衡 / 详细 | Compact / Balanced / Detailed | `ConversationDensity` |
| 右面板标签 | Changes / Artifacts / Plan / Files / Preview / Terminal / Info | Changes / Artifacts / Plan / Files / Preview / Terminal / Info | 保持英文短标签，确保窄面板可读性 |
