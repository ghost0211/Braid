# WP-36 Codex 风格极简 UI 重构与无项目自由会话

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.5 / W5-C（M2 体验重构，优先于 M3） |
| 类型 | 前端为主 + 极少量 Rust 后端（支持无项目自由会话，零破坏性契约变更） |
| 依赖 | M2 全部合并（含 WP-34） |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/36-ui-codex` |

## 现状 vs 目标视觉对比

- 当前 Braid 界面实拍：[../ui/braid-before-wp36.png](../ui/braid-before-wp36.png)
- 目标 Codex 风格参考：[../ui/codex-reference.jpg](../ui/codex-reference.jpg)

## 当前实拍暴露的具体问题

1. **必须先绑定项目才能聊天**：无工作区时 `AppShell.tsx` 直接用「添加工作区」空态拦住用户，`NewTaskView.tsx` 与后端 `SessionManager::create_task` 强制要求选一个项目，连最基本的无项目自由聊天都不支持。
2. **控件在顶栏与输入栏成倍重复**：
   - `Codex`、`DeepSeek V4.1 Flash 1017`、`Max / 强度 最高`、`全自动` 在会话顶栏和底部输入框同时各出现一次，全屏都是灰框按钮。
   - 工作区列表同时出现在标题栏下拉与侧栏项目树里。
3. **无效占位元素视觉噪音极大**：
   - 标题栏常驻大号搜索条、`0 运行中`、`0 待审批`（两个都是 0 还在显眼占位）。
   - 右侧 `Changes / Plan / Files / Info` 面板默认强开，占掉 1/3 屏幕展示大片空白「暂无文件改动」。
   - 左下角挤满 `设置 / 看板` 和一排 `● Antigravity ● Codex ● Mock Agent` 彩色状态点。
4. **表单式灰框太多、缺少呼吸感**：
   - 侧栏顶部的 `[+ 新建任务 Ctrl N]`、`[筛选任务]`、会话顶栏 6 个并排胶囊、用户消息占满全宽的大白边框盒、输入框底部 4 个并排带框方盒，整体像后台管理表单而非现代 AI 桌面工具。
   - 正文字号偏小（13px 全局偏紧）、层次感弱，轮次完成横线与 token 文字常驻打断阅读流。

## 目标

1. **支持无项目自由会话**：无需添加或选择任何项目即可立即新建会话、直接对话；点击某个项目时才把会话绑定到该项目目录。
2. **彻底重构界面为 Codex 风格极简布局**：去除重复控件与无效占位、右面板默认收起、消除框中套框、建立清爽排版与视觉层级，浅色与深色主题同步焕新。
3. **零破坏性契约变更、零功能删减**：看板、审批、worktree、全屏审阅、配额、`@` 文件引用、`/` 命令、`Ctrl+K` 等 M1/M2 能力全部保留，只是收纳到克制的位置。

## 负责范围

### 后端（极小改动，支持无项目自由会话，不改契约类型）
- `crates/braid-core/src/workspace.rs`：定义内置隐藏工作区常量 `SCRATCH_WORKSPACE_ID = "__scratch__"`；提供 `ensure_scratch_workspace()`（自动创建 `<dataDir>/scratch` 空目录并在 SQLite 幂等写入 `is_git = false` 的隐藏工作区行）；`workspace_list()` 过滤掉 `__scratch__`；`workspace_remove()` 拒绝删除 `__scratch__`。
- `crates/braid-core/src/session.rs`：`create_task` 当 `input.workspace_id` 为空 `""` 或 `"__scratch__"` 时自动调用 `ensure_scratch_workspace()`、强制 `use_worktree = false` 并以 `<dataDir>/scratch` 作为隔离 `cwd` 创建会话（不误读任何用户仓库的 `AGENTS.md`，也不污染用户目录）。
- `crates/braid-core/tests/`：新增离线测试验证无工作区时可直接创建/恢复/对话/删除无项目会话，且 `workspace_list()` 不泄露 `__scratch__`。

### 前端（Codex 风格 UI 全面重构 + 无项目会话支持）
- `apps/desktop/src/lib/ipc/mock.ts`（仅补齐无项目会话 `workspaceId === "" || "__scratch__"` 的 mock 兼容，不改 `types.ts` 契约）
- `apps/desktop/src/styles/tokens.css` 与布局样式（`app.css`、`shell.css` 等）
- `apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx, actions.ts}`
- `apps/desktop/src/stores/ui.ts`
- `apps/desktop/src/features/sidebar/**`
- `apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationView.tsx, conversation.css}`
- `apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, NewTaskView.tsx, composer.css}`
- `apps/desktop/src/features/changes/{ChangesPanel.tsx, WorktreeBar.tsx}` 及右面板容器样式
- 同步更新受影响的 Vitest 单测

### 严禁修改
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`、`docs/STATUS.md`

## 交付物与设计细则

### 1. 无项目自由会话（端到端）
- **零门槛开聊**：即便 `workspaces` 列表为空，打开应用或点击「新聊天」也直接进入可发送的新建会话界面（移除 `AppShell.tsx` 强制拦路的「添加工作区」空态页）。
- **新建页默认无项目**：
  - 从侧栏顶部「新聊天」或 `Ctrl+N` 进入时，默认项目为「无项目（自由聊天）」，直接打字回车就能跟 `agy` / `Codex` 对话。
  - 在输入框底部提供轻量化项目选择器（默认显示 `无项目` 或文件夹图标，点击可切换任意已添加项目，或点「添加项目目录」）。
  - 从侧栏某项目文件夹悬浮 `+` 进入时，自动预选该项目。
- **无项目会话的界面适配**：
  - 隐藏「独立 worktree」开关、Git 分支标识与无效的 Changes 空面板提示；保留纯对话、模型/强度切换、审批、思考与工具流。
- **侧栏分组清晰**：
  - 顶部直列无项目自由会话（不套项目文件夹）。
  - 下方 `项目` 标题行（右侧轻 `+` 添加文件夹），列出真实项目文件夹及其缩进的会话列表。

### 2. 极简配色与排版（`styles/tokens.css`）
- **浅色主题对齐参考图**：主画布纯白 `#ffffff`，侧栏与图标轨极浅冷灰 `#f6f8f7`，极轻细分隔线 `#e8ecea`，悬浮 `#eef1ef`，选中 `#e5ebe8`；正文字号提升到 14px、行高 1.65，次要信息用低饱和灰。
- **深色主题同步减噪**：保留主题切换，统一去掉重边框与多层级灰底盒子，仅保留克制的层次对比。
- 严格通过 `styles/tokens.css` 的变量着色，不写硬编码色值。

### 3. 壳层大瘦身：48px 图标轨 + 极简侧栏 + 36px 轻顶条
- **最左 48px 窄图标轨（单色线性图标）**：
  - 上部纵向 4 枚图标：`主页/聊天`、`看板`（运行中 > 0 时带极小指示点）、`审批收件箱`（待审批 > 0 时带橙色微点）、`设置/更多`。
- **顶部窗口条（36px，可拖拽）**：
  - 彻底删除大号搜索条、工作区下拉器、`0 运行中` 胶囊、`0 待审批` 胶囊与右面板按钮。
  - 左侧留干净空白（或轻折叠图标），右侧仅保留有待审批项时才浮现的轻量提醒点 + Windows 窗口控制按钮（最小化 / 最大化 / 关闭）。
- **左侧栏（236px，可拖拽/折叠）**：
  - 顶部行：左侧 `Braid`，右侧仅 2 枚无边框小图标（待审批/通知铃铛、搜索放大镜点击打开 `Ctrl+K`）。
  - 紧接一行无边框轻按钮：`[✎] 新聊天`（去掉大框与 `Ctrl N` 徽章）。
  - 去掉常驻「筛选任务」输入框（筛选入口归入搜索或轻量图标菜单）。
  - 去掉臃肿的侧栏底栏（不再堆 `设置 / 看板 / ● Antigravity ● Codex ● Mock Agent`）。
  - `TaskRow` 极简化：单行标题为主，空闲态无圆圈/无色点/无相对时间/无 diff 数字噪音；仅运行中/待审批/未读/失败时在左侧显示极克制的状态微点；重命名/置顶/归档/删除收纳在悬浮 `…` 与右键菜单。

### 4. 单行纯净会话顶栏（44px）
- **彻底删除顶栏中重复的 Provider·模型、模式、全自动、编辑器 6 个带框胶囊**。
- 左侧：图标（项目会话为文件夹图标，无项目会话为气泡图标）+ 会话标题（双击可重命名）；仅启用 worktree 时在标题旁用极轻文字展示分支（点击弹出 worktree 信息与管理）。
- 右侧：仅 **3 枚极简单色无边框图标**：
  1. `…` 更多菜单（切换模式、在编辑器打开、查看原始日志、停止运行、删除会话）
  2. 右侧面板切换图标（仅项目会话显示，有改动时带极小角标点）
  3. 全屏审阅图标（仅项目有改动时高亮可用）

### 5. 文档流式会话区
- 内容最大宽 `760px` 居中，纯白画布大量留白。
- **用户消息重设计**：去掉占满全宽的大白边框方盒，改为轻量、紧凑的浅灰柔和底块（宽度自适应或克制圆角，不再顶着时间戳画大框）。
- **工具调用 / 命令执行 / 思考过程**：压缩为安静的单行灰字（如 `[终端] 已运行 ...`、`[思考] 106ms`），默认折叠、点击展开详情，无重边框卡片。
- **轮次结束分隔**：去掉长横线与显眼 token 栏，弱化为极轻单行或悬浮展示；配置警告等长提示可折叠或以极轻一行弱提示呈现。
- **仅审批卡片与错误重试卡片**保留克制有辨识度的交互框。

### 6. 底部悬浮极简输入盒（对齐参考图底部）
- 居中悬浮圆角盒（`border-radius: 16px`，`1px` 极细边框 + 极柔和阴影），去掉外层满宽底栏和顶部硬分割线。
- 底部单行控件**全部改无边框幽灵触发器**（彻底消灭底部 4 个灰边框小方盒）：
  - 左：`+`（附件 / `@` 文件）+ 审批策略幽灵文字（如 `帮我批准` / `自动编辑` / `全自动`，仅全自动带克制红色强调）；新聊天页同时带轻量 `无项目 / 选择项目` 幽灵选择器（选中 Git 项目后才提供 worktree 开关）。
  - 右：紧凑配额微圆环图标（复用 WP-33 `ProviderUsage`，悬浮查看所有 Provider 状态与配额，彻底替代左下角那一排圆点）+ 无边框轻文字 `Provider · 模型 强度`（例如 `Codex · DeepSeek V4.1 Max`，点击切换模型/强度，新聊天页可切换 Provider）+ 圆形深色发送按钮 `↑`（运行中变方形停止 `■`）。

### 7. 右面板默认收起、按需展开
- `stores/ui.ts` 默认 `rightPanelOpen: false`（告别右半屏大空白「暂无文件改动」）。
- 仅在用户点击顶栏面板图标、点击会话内改动文件或按 `Ctrl+Alt+B` 时展开轻量抽屉，内部去掉多余重框线。

## 验收标准

- [ ] **无项目自由会话端到端通过**：清空工作区列表后，启动应用可直接新建无项目会话并收发消息（Rust 离线单测 + `pnpm dev:web` 实测），`workspace_list()` 不显示内部 `__scratch__` 工作区；从项目内新建则正常绑定项目与 worktree。
- [ ] **视觉去重与极简化达标**：在 `pnpm dev:web` 对 1440×900（浅色/深色主界面、无项目新聊天页、右面板展开态）与 800×600 窄屏真实截图并保存到 `docs/handoff/assets/wp36-*.png`；确认无重复 Provider/模型/全自动控件、无 `0 运行中 / 0 待审批` 噪音、右面板默认收起、底部悬浮圆角输入盒无灰框堆砌。
- [ ] **M1/M2 全功能零回归**：看板、审批卡片与收件箱、worktree 合并/提交/丢弃、全屏审阅、配额悬浮详情、`@` 文件与 `/` 命令、`Ctrl+K` 命令面板全部正常。
- [ ] **`pnpm check` 全绿**，无任何 `braid-protocol` / `packages/protocol-ts` / `lib/ipc/types.ts` 契约修改。

## 交接
`docs/handoff/WP-36.md`。
