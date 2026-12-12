# WP-94 原生 Android 客户端体验重构与核心缺陷修复

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W3（在 **联想 Y700 Termux** 直接开发、编译并在真机安装联调） |
| 类型 | 原生 Android 客户端核心 Bug 修复、功能补齐与平板/手机端产品级重构（`apps/android/`） |
| 依赖 | `main`（依赖 WP-87 / WP-88 远控网关与 WP-89 Android 基础工程；零后端改动） |
| 契约变更 | 无（只读消费 `docs/contracts/remote-gateway-v1.md` 与 `crates/braid-protocol` / `crates/braid-server` 既有接口） |
| 运行环境 | 联想 Y700 平板（Android 16 / ARM64 Termux），仓库路径 `~/workspace/Braid` |
| 分支 | `wp/94-android-overhaul`（独立 worktree `~/workspace/Braid-wp94` 或基于最新 `main` 切出的工作分支） |

## 背景与问题诊断

WP-89 完成了 Android 工程冷启动与 Mock 模式联调，但在联想 Y700 真机通过 Tailscale 接入 PC 端真实 `braid-server` 后，暴露出严重的可用性与阅读体验缺陷：

1. **P0-1：长会话全部截断在半路，尾部永久卡在“生成中…”**
   - **已核实根因**：`crates/braid-server/src/http.rs` 中 `GET /api/v1/tasks/{id}/events` 返回的 `lastSeq` 是任务全局最新序号（`task.last_event_seq`，例如 `4202`），而非当前分页的最大 `seq`（例如 `500`）。
   - **故障代码**：`apps/android/app/src/main/java/com/braid/android/domain/GatewayRepository.kt` 第 321–324 行错误写出 `val nextCursor = maxOf(cursor, maxFetched, page.lastSeq)`，导致第 1 页拉回 `1..500` 后游标直接跳到 `4202`，第 2 页查 `afterSeq=4202` 返回空数组并终止分页，`501..4202` 全部丢失。第 500 条事件恰好落在消息流中途，`AssistantMessage.done == false`，UI 永久转圈显示“生成中…”。
   - **并发与性能隐患**：
     - `BraidApp.kt`（第 283 行与第 351 行）在点击进入会话时双重触发 `viewModel.openTask(taskId)`，且 `GatewayRepository.catchUpTaskEvents` 未对同一 `taskId` 做 single-flight 防重入，导致两次并发分页互抢 `catchingUpTasks` 缓冲状态；
     - `TranscriptReducer.merge`（`TranscriptReducer.kt` 第 150–167 行）虽写了快速路径注释，实际每次收到单帧 WebSocket `MessageDelta` 仍拷贝整棵 `TreeMap` 并从 `seq=1` 重头跑 `reduceSorted`，4,000+ 事件长会话流式回复时呈 `O(N×M)` 严重卡顿；
     - 首次拉取多页历史期间没有加载态指示，屏幕直接闪烁“暂无对话记录”。

2. **P0-2：思考过程、工具调用与文件改动逐条铺满屏幕**
   - `ConversationScreen.kt` 第 417–433 行将每一条 `ReasoningBlock`、`ToolCallItem`、`FileChangeItem` 与已处理 `PermissionCard` 平铺为独立全宽带边框卡片；且 `ToolCallCollapsibleCard` 第 664 行对 `ToolStatus.Failed` 默认 `expanded = true` 整屏展开。
   - 一轮包含十余次读取/检索/命令的常规开发任务会在正文之间堆叠出整屏卡片墙，与桌面端（WP-58 默认聚合折叠活动组）体验差距悬殊。

3. **P0-3：交互式问卷（`questionRequested` / `questionResolved`）完全缺失**
   - `TaskEvents.kt` 仍将 `questionRequested` / `questionResolved` 当作 `TaskEvent.Unknown` 丢弃，`GatewayClient` 尚未对接 `braid-server`（WP-88 已落地）的 `GET /api/v1/questions/pending` 与 `POST /api/v1/tasks/{taskId}/questions/{requestId}/respond`。
   - 手机/平板端看不到任何 Agent（Antigravity / Codex / Claude / OpenCode / Pi）发起的交互式问卷，也无法在待办收件箱响应。

4. **P1-1：会话排版、Markdown、图片附件、滚底落位与操作栏粗糙**
   - `MarkdownText.kt` 缺失 GFM 表格、超链接、删除线、水平分隔线、H4–H6 标题、嵌套列表缩进、多行引用合并与代码块一键复制；
   - `UserTurnBubble` 仅将图片显示为 `[Image · image/png]` 纯文本，无法预览真实缩略图与点击看大图；
   - `ConversationScreen.kt` 第 182–186 行用 `listState.scrollToItem(lastIndex)` 滚到最后一条消息的**顶部**而非**底部**，长回复底部被截出屏幕外；
   - 缺少每轮完成页脚（耗时 / Token）、消息复制、输入区模型/档位快捷胶囊与明显停止按钮、以及新消息未读数回底徽标。

5. **P1-2：平板宽屏自适应布局缺失（针对联想 Y700 等 8.8 英寸平板）**
   - 宽屏/横屏下仍强行使用单栏手机路由栈，浪费屏幕空间且频繁在列表与会话之间来回返回。

6. **P1-3：任务列表、新建会话与 Diff 审阅细节缺陷**
   - `TaskListScreen.kt` 第 268–275 行直接把 26 位 `ws.sshHostId` ULID（如 `· 01M97EB0C39YBN3GB0MGPJND1H`）裸露展示在项目标题后；缺少下拉刷新、项目折叠与任务操作菜单（置顶/重命名/归档/删除）；
   - `NewTaskSheet.kt` 切换工作区时未按工作区所属主机过滤本机 / SSH Agent，且未重置分支与模型草稿；
   - `DiffScreen.kt` 第 315 行为每一行代码分别挂了独立的 `horizontalScroll(rememberScrollState())`，横向拖动一次只能滑单行，缺少共享横向滚动与行号槽。

## 负责范围

### 专属目录（零后端 / 零桌面端改动）
- `apps/android/**`
- `docs/handoff/WP-94.md`

### 红线（严禁修改）
- **严禁修改** `apps/android/**` 和 `docs/handoff/WP-94.md` 以外的任何仓库文件（严禁触碰 `crates/**`、`apps/desktop/**`、`packages/**`、根 `Cargo.toml` / `package.json`、`docs/STATUS.md`、`docs/contracts/**`）；
- **严禁提交构建产物与敏感文件**：`local.properties`、`*.apk`、`*.aab`、`.gradle/`、`build/` 均必须保持在 `.gitignore` 外且不得入库；不得留下未格式化的孤立 `.json` 文件影响根目录 `biome ci .`；
- **零 GMS / 凭据安全**：保持零 GMS/Firebase 强依赖；`accessToken` 仅存 Android Keystore 加密存储，严禁打印 Logcat 或放进 URL query；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`；按阶段在本分支提交。

## 具体实现要求

### 1. P0-1：零丢数完整分页、并发单飞保护与增量归约

1. **修复分页游标与拉取体验（`GatewayRepository.kt`）**：
   - 将分页推进逻辑修正为严格基于本页最大序号：
     ```kotlin
     val maxFetched = page.events.maxOfOrNull { it.seq } ?: cursor
     hasMore = page.hasMore && page.events.isNotEmpty() && maxFetched > cursor
     cursor = maxFetched
     ```
     **绝对禁止**再用 `page.lastSeq` 覆盖页游标 `cursor`。
   - 将默认 `catchUpPageSize` 调整为 `1000`（对齐 `crates/braid-server/src/http.rs` `MAX_EVENTS_LIMIT`），减少长会话 HTTP 往返次数。
   - 暴露 `loadingTaskIds: StateFlow<Set<String>>`（可选附带已拉取条数提示），在首次多页拉取期间展示加载中骨架/进度，全部页拉完后原子合并提交到 `_transcripts`，杜绝首次进入会话闪烁“暂无对话记录”或只显示半截。
   - **单飞 / 每任务串行互斥**：为同一 `taskId` 的 `catchUpTaskEvents` 引入每任务串行锁或合并进行中任务（避免两次并发进入 `while (hasMore)` 互相清空 `catchingUpTasks` 与 `bufferedEnvelopes`）；同时清理 `BraidApp.kt` 中重复触发 `openTask(taskId)` 的冗余调用，并避免冷启动 `init` 与 WS `Hello` 连续重复并发全量 `syncAll()`。

2. **实现 `TranscriptReducer` 真正的增量快速路径与终态兜底（`TranscriptReducer.kt`）**：
   - 在 `TranscriptState` 或内部归约上下文中维护 `messageIndexById`、`reasoningIndexById`、`toolIndexById`、`permissionIndexById`、`questionIndexById`（以及 `turnId` 归属），当 `incoming` 所有事件均满足 `env.seq > current.lastSeq` 时走 **O(K) 增量追加快路径**，直接基于上次快照增量生成新状态，不再每次流式 Delta 从 `seq=1` 重算整段历史；仅当收到乱序或补洞旧 `seq` 时回退全量有序重算，并保证两者结果 100% 等价。
   - `TurnCompleted` 事件：
     - 生成一条 `TranscriptItem.TurnFooter(firstSeq, turnId, stopReason, usage, durationMs, ts)` 落入 `items`；
     - 统一收口未结束的 `AssistantMessage(done = true)`、`ReasoningBlock(done = true)` 以及停留在 `Pending` / `InProgress` 的 `ToolCallItem`（按 `StopReason` 合理收口，避免历史已结束轮次遗留永远转圈的工具或消息）。
   - `TaskEvent.Error`（`!recoverable`）亦收口悬空流式状态。
   - UI 防御兜底：`ConversationScreen` 渲染 `AssistantMessage` 时，仅当 `!item.done` **且**任务处于活跃态（`Running` / `Starting` / `AwaitingApproval`）时显示“生成中…”动画，历史已结束任务绝不再出现虚假转圈。

### 2. P0-2：过程步骤默认聚合折叠与会话信息密度（对齐桌面端 WP-58）

1. **新增 `domain/ConversationRows.kt`（严格参照 `apps/desktop/src/features/conversation/rows.ts`）**：
   - 新增 `ConversationDensity` 枚举：`COMPACT`（精简，**默认**）、`BALANCED`（标准）、`DETAILED`（详细），持久化进 `AppPreferences` / `AndroidGatewayStorage`，并在 `SettingsScreen` 外观设置区块提供三档选择。
   - 定义 `ConversationRow`：`SingleItem(item)` 与 `ActivityGroup(key, items)`（以及 `BALANCED` 下可选的同类只读/搜索 `ToolGroup`）。
   - `isCollapsibleActivityItem(item)` 规则：
     - 可折叠：`ReasoningBlock`、`ToolCallItem`、`FileChangeItem`、已处理的 `PermissionCard`（`!isPending`）；
     - **绝不折叠**：`UserTurn`、`AssistantMessage`、`TurnFooter`、待处理的 `PermissionCard`（`isPending`）、全部 `QuestionCard`、`ErrorBanner`、`NoticeBanner`。
   - 移植桌面端 `deduplicateQuestionFallbackItems`：同一 `turnId` 存在结构化 `QuestionCard` 时，隐藏对应 `itemId` 的冗余 `ask_question` / `AskUserQuestion` 工具行，并剥离 Antigravity 紧随其后输出的重复纯文本 `- [1] ...` 回退选项列表（保留前面的正常说明文字）。
   - 移植桌面端 `summarizeActivityGroup(items)`：
     - 进行中（含流式 `ReasoningBlock` 或 `Pending`/`InProgress` 工具）：展示动态状态与当前步骤，如 `正在思考… (第 3 步)`、`正在执行命令 · ./gradlew test… (第 5 步)`；
     - 已完成单步：如 `已思考 2.4s`、`读取 · GatewayRepository.kt`、`编辑 · ConversationScreen.kt`、`已按策略自动处理 · …`；
     - 已完成多步：如 `已执行 12 步 · 思考 3 · 读取 5 · 编辑 2 · 命令 2`；若有失败工具则末尾加 `· 1 项失败` 警示标签，但**组本身保持默认折叠**！

2. **重写过程步骤 UI（`ui/components/ActivityGroupRow.kt`）**：
   - 默认折叠态为**克制、轻量的单行胶囊/细线折叠条**（去掉原先每步一张大卡片的视觉噪音），左侧显示状态图标（运行中微转圈 / 失败红点 / 完成小图标）+ 单行摘要文字 + 右侧展开箭头；
   - 点击展开后，组内各步骤以紧凑缩进列表呈现：
     - **每个子步骤默认依然收起为单行**（即便是 `ToolStatus.Failed` 也在组内以红色单行标题展示，点击该子步骤才展开完整终端输出/入参/思考正文！）；
     - 文件改动子步骤支持一键跳转 `DiffScreen` 并定位该文件。
   - 仅当用户在设置中显式切换为 `DETAILED` 时，才默认展开每步详情。

### 3. P0-3：交互式问卷全链路支持（对齐 `braid-server` WP-88 与桌面端 WP-90/91）

1. **协议与序列化（`data/protocol/`）**：
   - 严格对齐 `crates/braid-protocol/src/events.rs` 与 `ipc.rs`（全部 `camelCase`）：
     - `QuestionReplyMode`：`@SerialName("blockingRpc") BlockingRpc`、`@SerialName("promptReply") PromptReply`；
     - `QuestionOption(id, label, description = null, recommended = false)`；
     - `QuestionItem(id, header = null, prompt, options, multiSelect = false, allowOther = false, isSecret = false)`；
     - `QuestionAnswer(questionId, selectedOptionIds = emptyList(), selectedLabels = emptyList(), customText = null)`；
     - `PendingQuestion(taskId, taskTitle, provider, requestId, itemId = null, title = null, mode, questions, requestedAt)`；
     - `RespondQuestionRequest(answers: List<QuestionAnswer>, dismissed: Boolean = false)`。
   - 在 `TaskEvent` & `TaskEventSerializer` 中完整支持：
     - `"questionRequested"` -> `TaskEvent.QuestionRequested(requestId, itemId, title, mode, questions)`；
     - `"questionResolved"` -> `TaskEvent.QuestionResolved(requestId, answers, dismissed)`；
     - 其他未知 `"type"` 仍安全映射为 `TaskEvent.Unknown`。

2. **网络、Mock 与仓储层**：
   - `GatewayClient` / `HttpGatewayClient` 新增：
     - `suspend fun listPendingQuestions(): List<PendingQuestion>`（`GET /api/v1/questions/pending`，遇到旧服务端 `404` / `501` 优雅返回 `emptyList()` 不报红）；
     - `suspend fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean = false)`（`POST /api/v1/tasks/{taskId}/questions/{requestId}/respond`）。
   - `MockGatewayClient` 新增对应实现并预置 1 条交互式问卷样例（含单选/多选/允许其他），方便无宿主机时离线验证。
   - `GatewayRepository`：
     - 新增 `pendingQuestions: StateFlow<List<PendingQuestion>>`；
     - `syncAll()` 并行拉取 `listPendingQuestions()`；
     - WS 收到 `QuestionRequested` / `QuestionResolved` 时刷新 `_pendingQuestions`；
     - `respondQuestion` 提交成功后立即从 `_pendingQuestions` 乐观移除并刷新状态。

3. **归约器与同 `itemId` 替代规则（对齐桌面端 `9891902` 修复）**：
   - `TranscriptItem.QuestionCard(requestId, firstSeq, itemId, turnId, title, mode, questions, resolvedAnswers, dismissed, ts)`；
   - 当同一 `itemId`（非空）先收到 `PromptReply` 问卷，随后又收到 `BlockingRpc` 问卷时，自动将后者替换前者（或移除旧的未决 `PromptReply` 项），彻底避免同一题出现双卡片或残留伪待答态；
   - `QuestionResolved` 标记对应卡片已回答或已跳过。

4. **交互式问卷卡片与统一待办收件箱 UI**：
   - 新增 `ui/components/QuestionCard.kt`（对齐 `apps/desktop/src/features/conversation/QuestionCard.tsx`）：
     - 支持单选（Radio 样式）、多选（Checkbox 样式）、推荐徽标（“推荐”）、自定义“其他”选项与输入框（自动随勾选展示；若 `options` 为空则直接展示文本输入框）、`isSecret = true` 密码掩码输入；
     - 全部题目均有有效作答时启用「提交答案」按钮，同时提供「跳过/取消」按钮；提交中显示加载态并禁用重复点击；
     - 已回答态彻底锁定为只读摘要卡片（展示每题选中项/自定义文本，隐藏“跳过/取消”按钮）；已跳过态展示简洁灰态单行提示。
   - 防损保护：当前会话存在未决 `PromptReply` 问卷时，在 `ComposerBar` 顶部给出清晰提示条并禁用附带图片发送（防止触发上游 `-32602` 损坏会话）。
   - 将 `ApprovalsScreen` 升级为统一**待办收件箱（审批与问卷）**：同时展示待处理审批卡片与待回答问卷卡片（支持直接就地作答或跳转对应会话），导航栏/侧边轨红点徽标统计 `pendingApprovals.size + pendingQuestions.size` 总数。

### 4. P1-1：会话阅读、Markdown、图片与交互体验全面升级

1. **升级 `MarkdownText.kt`**：
   - 支持 **GFM 表格**（解析 `| col |` 与 `| --- |` 分隔行，独立圆角边框、表头加粗微底色、横向滚动防窄屏挤碎）；
   - 支持 **超链接** `[label](url)`（强调色下划线，点击调用系统 `UriHandler` / `ACTION_VIEW` 打开，仅放行 `http://` 与 `https://` 防止恶意 scheme）；
   - 支持 **删除线** `~~text~~`、**水平分隔线** `---` / `***` / `___`、**H1–H6 标题**、**嵌套列表缩进**（按前导空格层级缩进）、**连续 `>` 引用行合并为同一引用块**；
   - 代码块顶栏始终展示简洁操作栏（左侧语言标签，右侧一键**复制**按钮，复制后短暂显示“已复制”反馈）；
   - `remember(markdown)` 缓存块解析结果，保持长文本流式渲染流畅。

2. **图片附件真实缩略图与大图预览**：
   - `UserTurnBubble` 异步解码 `ContentBlock.Image` 的 Base64 数据（在 `Dispatchers.Default` 解码并按 `inSampleSize` 限幅防 OOM，用 `remember(block.dataBase64)` 缓存 `ImageBitmap`），以圆角缩略图展示；点击弹出全屏深色大图预览 Dialog（支持关闭）；
   - `ComposerBar` 选中待发图片后同样显示真实缩略图芯片与清除按钮。

3. **精准滚底、加载骨架、轮次页脚与输入区精修**：
   - 在会话 `LazyColumn` 尾部增加固定哨兵 `item(key = "bottom-anchor") { Spacer(Modifier.height(4.dp)) }`，首次加载就绪与粘底流式更新时滚动至哨兵索引，确保最后一条长回复的**底部**稳稳停在视口内；
   - 向上浏览历史期间，若有新消息到达，悬浮回底按钮显示新到达条目计数角标，点击平滑回到底部；
   - 首次进入尚无缓存事件的会话时展示加载指示态（不闪“暂无对话记录”）；
   - 为 `AssistantMessage` 与 `UserTurn` 提供轻量化底部操作条（一键复制全文 + 简明时间戳）；
   - 渲染 `TranscriptItem.TurnFooter`（精炼单行弱提示，如 `本轮完成 · 8.2s · 42k → 1.4k tokens`，取消/失败/截断分别展示明确状态）；
   - 重整 `ComposerBar`：
     - 输入框上方或底部工具条内嵌紧凑的 `模型 · 档位` 胶囊芯片（直接点开选择模型与思考档位，无需再去顶栏找小调音图标）；
     - 任务处于 `Running` / `Starting` 时，发送区直接提供醒目红色**停止**按钮（同时允许输入追问或一键停止）；任务处于 `Failed` / `Cancelled` / `Disconnected` 时展示清晰的「重试」快捷条；
     - 支持通过下拉手势或顶栏刷新按钮手动重新同步当前会话事件。

### 5. P1-2：联想 Y700 平板 / 横屏自适应双栏布局

- 在 `BraidApp.kt` 中基于容器可用宽度（`BoxWithConstraints`，宽屏阈值 `maxWidth >= 720.dp`）实现响应式双栏：
  - **紧凑屏（`< 720.dp`，手机与平板竖屏）**：保留底部 `NavigationBar` + 单栏导航流；
  - **宽屏（`>= 720.dp`，联想 Y700 横屏/分屏）**：
    - 最左侧渲染紧凑 `NavigationRail`（任务、待办含合并徽标、设置 + 顶部新建任务按钮）；
    - 当位于「任务」视图时，中间展示 `340.dp` 任务列表栏（选中项高亮背景与左侧指示条），右侧直接展示所选会话的 `ConversationScreen`（隐藏冗余返回箭头，或进入 Diff 时右侧平滑切换为 `DiffScreen` 并带返回会话按钮）；未选任务时右侧显示简洁的空态引导；
    - 旋转屏幕或跨宽/窄屏切换时保留当前选中 `selectedTaskId` 与状态，不丢会话上下文。

### 6. P1-3：任务列表、新建会话与 Diff 审阅精修

1. **任务列表（`TaskListScreen.kt`）**：
   - 修复原始 `ws.sshHostId` ULID 裸露展示：从 `providers` / `ws.path` 推导人类可读远程标签，无法推导时统一显示简洁的 `SSH` 圆角徽标（**绝不显示 26 位 ULID**）；
   - 为 `__scratch__` 工作区显示本地化名称（「自由会话」/ `Scratch`）；
   - 工作区分组头支持点击折叠/展开并显示该组任务数量；
   - 接入 Material 3 `PullToRefreshBox` 支持下拉刷新；
   - 任务卡片支持长按或溢出菜单：置顶/取消置顶、重命名（弹窗）、归档、删除（二次确认弹窗），并在 `GatewayRepository` / `BraidViewModel` 暴露对应 `patchTask` / `deleteTask` 方法；
   - 搜索框支持即时本地筛选，并支持点击触发/防抖调用远端全文检索 `GET /api/v1/search` 展示命中片段并一键跳转会话。

2. **新建会话（`NewTaskSheet.kt`）**：
   - 切换工作区时，按工作区所属主机过滤可选 `providers`（本机工作区 `sshHostId == null` 只展示非 `ssh:` Provider；远程工作区只展示 `id.startsWith("ssh:${ws.sshHostId}:")` 的 Provider），并正确重置 `selectedProviderId`、`selectedModelId`、`selectedBaseBranch` 与分支列表，杜绝跨主机错选导致后端 `409` 冲突。

3. **Diff 审阅（`DiffScreen.kt`）**：
   - 将 `UnifiedDiffView` 改为所有代码行**共享同一个横向 `ScrollState`**，横向拖动时整页代码整齐同步平移；
   - 解析 `@@ -a,b +c,d @@` 补丁头并展示等宽旧/新行号槽；
   - 宽屏平板（`>= 720.dp`）下采用左侧改动文件列表 + 右侧 Diff/原文预览双栏视图。

4. **双语资源与视觉一致性**：
   - 所有新增 UI 文案全部同步写入 `app/src/main/res/values/strings.xml` 与 `app/src/main/res/values-zh/strings.xml`，保持中英双语零硬编码；
   - 严格沿用 `BraidTheme.colors` 深浅双主题语义 token，确保深色与浅色模式对比度均清晰舒适。

## 联想 Y700 Termux 本地构建与安装指引

本任务在 Y700 平板 Termux 内直接执行，已核实以下构建环境配置：
- `JAVA_HOME=/data/data/com.termux/files/usr/lib/jvm/java-21-openjdk`（OpenJDK 21.0.13）
- `ANDROID_HOME=/data/data/com.termux/files/home/android-sdk`（已安装 `platforms;android-35`、`build-tools;35.0.0`、`platform-tools`）
- ARM64 原生 `aapt2`：`/data/data/com.termux/files/usr/bin/aapt2`
- `apps/android/local.properties`（已被 `.gitignore` 忽略）已配置 `sdk.dir=/data/data/com.termux/files/home/android-sdk`

在 `apps/android/` 目录下执行单测与打包命令：
```bash
export JAVA_HOME=/data/data/com.termux/files/usr/lib/jvm/java-21-openjdk
export ANDROID_HOME="$HOME/android-sdk"
./gradlew --no-daemon testDebugUnitTest assembleDebug \
  -Pandroid.aapt2FromMavenOverride=/data/data/com.termux/files/usr/bin/aapt2
```
构建通过后，可将生成的 Debug APK 复制一份到平板下载目录方便用户直接点开安装验证（注意绝不把 APK 提交进 git）：
```bash
cp app/build/outputs/apk/debug/app-debug.apk ~/storage/downloads/Braid-debug-wp94.apk
```

## 验收标准

1. **P0-1 分页与性能验收**：
   - 新增回归测试：模拟服务端共 2,350 条事件分 3 页返回且**每页 `page.lastSeq` 均为 `2350`**，断言 `catchUpTaskEvents` 完整拉齐全部 2,350 条事件、无截断、最终回复 `done == true`；
   - 新增测试验证 `TranscriptReducer` 增量快路径与全量 `reduce` 对相同事件流产生 100% 一致结果，且重复并发调用 `catchUpTaskEvents` 不会丢事件或重复拉取；
   - 历史已结束会话（`Idle` / `Failed` / `Cancelled`）绝不渲染虚假“生成中…”转圈。
2. **P0-2 过程折叠与密度验收**：
   - 新增 `ConversationRowsTest` 覆盖默认 `COMPACT` 合并连续思考/工具/改动/已处理审批、`BALANCED` 与 `DETAILED` 模式、进行中/失败摘要、待处理审批与问卷绝不被折叠、以及 `agy` 重复纯文本选项列表剥离；
   - 默认打开包含思考与多次工具调用的会话时，所有过程步骤均折叠为简洁单行摘要（含失败工具也不再默认炸屏展开）。
3. **P0-3 交互式问卷验收**：
   - 新增协议编解码与 `MockWebServer` 测试覆盖 `questionRequested` / `questionResolved`、`GET /api/v1/questions/pending`、`POST /api/v1/tasks/{id}/questions/{reqId}/respond` 及旧版 `501` 安全降级；
   - 新增归约器测试覆盖同 `itemId` 下 `BlockingRpc` 替代 `PromptReply`、回答后锁定不可再跳过、以及待办收件箱合并角标计数。
4. **P1 体验与平板适配验收**：
   - 新增 `MarkdownText` 解析测试覆盖 GFM 表格、超链接安全过滤、删除线、分隔线、H1–H6、嵌套列表与代码块；
   - `NewTaskSheet` 按工作区主机过滤 Provider 且切区重置分支/模型；`TaskListScreen` 不再裸露 26 位 `sshHostId` ULID；`DiffScreen` 共享横向滚动与行号显示正常；
   - 宽屏（`>= 720.dp`）双栏布局与窄屏单栏布局均正常渲染且切换不丢当前任务。
5. **工程与构建门禁**：
   - 在 Y700 Termux 实跑 `./gradlew --no-daemon testDebugUnitTest assembleDebug -Pandroid.aapt2FromMavenOverride=/data/data/com.termux/files/usr/bin/aapt2` 100% 通过；
   - 将 Debug APK 复制到 `~/storage/downloads/Braid-debug-wp94.apk` 供真机安装验收；
   - `git status` 干净，只改 `apps/android/**` 与 `docs/handoff/WP-94.md`，无二进制构建物或孤立未格式化 JSON 入库；
   - 按 `docs/handoff/TEMPLATE.md` 写完 `docs/handoff/WP-94.md`（记录新增单测列表、实测构建命令、APK 大小与真机自查结论）并在本分支提交。
