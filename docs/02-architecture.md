# Braid 技术架构与接口契约

> 第 4～6 节基础契约 v1 冻结于 2026-12-04，截至 `v0.5.0` 已兼容演进至 **v1.31**（全部追加字段、事件与命令记录见 [docs/contracts/CHANGELOG.md](./contracts/CHANGELOG.md)，远控线协议见 [docs/contracts/remote-gateway-v1.md](./contracts/remote-gateway-v1.md)）。
> 本文是多会话并行开发的**共同契约**，任何契约变更须遵守第 10 节流程。

## 1. 技术选型

| 层 | 选型 | 说明 |
|---|---|---|
| 桌面壳 | Tauri 2 | 体积小，Rust 后端便于管理子进程 |
| 后端核心 | Rust（stable），tokio | 进程管理、协议适配、持久化、git |
| 前端 | React 19 + TypeScript + Vite | |
| 状态管理 | Zustand（实时会话状态）+ TanStack Query（请求型数据） | |
| UI 基础 | Radix UI primitives + Tailwind CSS v4 + CSS 变量 token | 参考 shadcn/ui 组件写法，组件代码入库 |
| Markdown | react-markdown + remark-gfm + Shiki | Mermaid 懒加载 |
| Diff / 文件查看 | CodeMirror 6（@codemirror/merge） | 比 Monaco 轻 |
| 虚拟列表 | @tanstack/react-virtual | |
| 终端 | xterm.js + portable-pty（Rust） | M3 |
| 存储 | SQLite（rusqlite 或 sqlx，WP-10 定），WAL 模式 | |
| git | 调用系统 git CLI 为主 | worktree、diff 等用 CLI 行为最可预期 |
| 类型共享 | ts-rs 从 Rust 生成 TS 类型 | 杜绝前后端类型漂移 |
| 包管理 | pnpm workspace + cargo workspace | |

具体版本以 WP-00 实施时的最新稳定版为准，并锁定在 lock 文件中。

## 2. 总体架构

```mermaid
flowchart LR
  subgraph WebView["前端 React"]
    UI["Feature 模块"] --> Store["Zustand Store"]
    Store --> IPC["lib/ipc 客户端"]
  end
  subgraph Core["Rust 核心 (src-tauri)"]
    Bridge["Tauri Commands / Events"] --> SM["SessionManager"]
    SM --> Reg["ProviderRegistry"]
    SM --> AB["ApprovalBroker"]
    SM --> Bus["EventBus"]
    Bus --> DB["braid-store SQLite"]
    SM --> Git["braid-git"]
  end
  subgraph Agents["Agent 子进程"]
    A1["agy acp"]
    A2["codex app-server"]
    A3["claude ACP 适配器"]
  end
  IPC <--> Bridge
  Reg --> P1["provider-agy"] --> A1
  Reg --> P2["provider-codex"] --> A2
  Reg --> P3["provider-claude"] --> A3
```

数据流原则：
1. Provider 适配器把各家协议翻译成统一的 `TaskEvent`。
2. `EventBus` 先把事件写入 SQLite，拿到递增 `seq`，再推送给前端。
3. 前端只消费 `TaskEvent`，不感知具体 Provider。
4. 前端断线、重载时用 `task_events(taskId, afterSeq)` 补齐。

## 3. 目录结构与归属

```
Braid/
├─ AGENTS.md                      # 所有开发会话必读的协作约定
├─ docs/                          # 需求、架构、UI、计划、任务卡、handoff
├─ fixtures/sessions/*.jsonl      # 录制的会话事件，供 Mock Provider 回放
├─ crates/
│  ├─ braid-protocol/             # 领域模型 + 事件 + IPC DTO（契约 v1.31，含 project_hooks / voice）
│  ├─ braid-store/                # SQLite 持久化（rusqlite bundled，WAL + FTS5）
│  ├─ braid-core/                 # SessionManager、Registry、ApprovalBroker、EventBus、Provider trait、SSH、project_config、github、voice
│  ├─ braid-acp/                  # 通用 ACP 客户端（JSON-RPC over stdio、elicitation/create、GenericAcpFlavor、PresetAcpFlavor）
│  ├─ braid-provider-mock/        # 回放 fixtures 的假 Provider
│  ├─ braid-provider-agy/         # Antigravity (agy acp)
│  ├─ braid-provider-codex/       # OpenAI Codex (codex app-server)
│  ├─ braid-provider-claude/      # Claude Code (原生 stream-json)
│  ├─ braid-provider-opencode/    # OpenCode (opencode acp)
│  ├─ braid-provider-pi/          # Pi Agent (pi --mode rpc)
│  ├─ braid-git/                  # git status、快照、diff、worktree、GitHub origin/push 校验
│  ├─ braid-pty/                  # 集成终端（portable-pty）
│  └─ braid-server/               # 远控 HTTP/WS 网关 + 独立无头 CLI (`braid-server`) + 本机编排 CLI / stdio MCP (`braid`)
├─ apps/
│  ├─ android/                    # 原生 Android 客户端（Kotlin + Jetpack Compose + Material 3，对接 remote-gateway-v1）
│  └─ desktop/
│     ├─ src-tauri/               # Tauri 主 crate，装配所有 Provider、RemoteGateway 与 commands 桥接
│     └─ src/
│        ├─ app/                  # 应用壳、路由、布局、快捷键注册、右面板溢出收拢
│        ├─ components/ui/        # 通用基础组件（Button、Dialog、SecondarySidebar、Select、Popover、Tabs…）
│        ├─ components/markdown/  # Markdown 渲染器（Shiki + Mermaid）
│        ├─ components/code/      # CodeMirror 6 查看器、diff 与行内审阅批注
│        ├─ features/
│        │  ├─ sidebar/  conversation/  composer/  approvals/
│        │  ├─ changes/  board/  compare/  schedules/  usage/
│        │  ├─ settings/  onboarding/  import-sessions/  handoff/
│        │  ├─ palette/  terminal/  artifacts/  plan/  preview/
│        ├─ i18n/                 # 中英文双语词典与静态/无障碍门禁测试
│        ├─ lib/ipc/              # IPC 客户端，含 mock 实现
│        ├─ stores/               # Zustand stores
│        └─ styles/tokens.css     # 设计 token
└─ packages/protocol-ts/          # ts-rs 生成的 TS 类型（生成物，禁止手改）
```

每个目录在开发计划中有唯一的归属工作包，见 [04-dev-plan.md](./04-dev-plan.md)。

## 4. 领域模型（braid-protocol）

领域模型与 IPC DTO 派生 `Serialize`、`Deserialize`、`TS`。Serde 的字段和枚举变体使用 `camelCase`。Workspace、Task、Turn 和 Terminal ID 使用 ULID 字符串。`ProviderId` 使用稳定的适配器标识，`ItemId` 可以沿用 Provider 的 ID，保证在同一任务内唯一。

时间戳为 `i64` 毫秒。TypeScript 将 `i64` 和 `u64` 映射为 `number`，数值限制在 JavaScript 安全整数范围内。任意 JSON 工具输入在 TypeScript 中为 `unknown`。

### 4.1 基础实体

```rust
pub type ProviderId = String;      // "agy" | "codex" | "claude" | "opencode" | "pi" | "kimi" | "minimax" | "mock" | "acp:<slug>" | "ssh:<host>:<kind>"
pub type WorkspaceId = String;
pub type TaskId = String;
pub type TurnId = String;
pub type ItemId = String;
pub type TerminalId = String;

pub struct ProviderInfo {
    pub id: ProviderId,
    pub display_name: String,
    pub status: ProviderStatus,
    pub version: Option<String>,
    pub executable: Option<String>,
    pub capabilities: ProviderCapabilities,
    pub status_detail: Option<String>,   // 给用户看的修复指引
}

pub enum ProviderStatus { NotInstalled, NotLoggedIn, Ready, Error, Checking }

pub struct ProviderCapabilities {
    pub load_session: bool,     // 能否恢复历史会话
    pub set_model: bool,
    pub set_mode: bool,
    pub images: bool,
    pub slash_commands: bool,
    pub plan: bool,
    pub usage: bool,
}

pub struct ModelInfo { pub id: String, pub display_name: String, pub efforts: Vec<Effort>, pub is_default: bool }
pub struct ModeInfo  { pub id: String, pub display_name: String, pub description: Option<String> }
pub enum Effort { Low, Medium, High, XHigh, Max }

pub struct Workspace {
    pub id: WorkspaceId,
    pub name: String,
    pub path: String,
    pub is_git: bool,
    pub default_provider: Option<ProviderId>,
    pub created_at: i64,
}

pub struct Task {
    pub id: TaskId,
    pub workspace_id: WorkspaceId,
    pub title: String,
    pub provider: ProviderId,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub status: TaskStatus,
    pub unread: bool,                    // 结束后用户未查看
    pub cwd: String,                     // 实际运行目录（worktree 时不同于 workspace.path）
    pub worktree: Option<WorktreeInfo>,
    pub provider_session_id: Option<String>,
    pub diff_stats: DiffStats,
    pub pinned: bool,
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_event_seq: u64,
}

pub enum TaskStatus { Idle, Starting, Running, AwaitingApproval, Failed, Cancelled, Disconnected }
pub enum ApprovalPolicy { Ask, AutoEdit, FullAuto }
pub struct WorktreeInfo { pub path: String, pub branch: String, pub base_branch: String, pub base_commit: String }
pub struct DiffStats { pub files: u32, pub additions: u32, pub deletions: u32 }
```

### 4.2 任务状态机

```mermaid
stateDiagram-v2
  [*] --> Starting: task_create
  Starting --> Running: 会话就绪并发送首条提示
  Starting --> Failed: 启动失败
  Running --> AwaitingApproval: PermissionRequested
  AwaitingApproval --> Running: approval_respond
  Running --> Idle: TurnCompleted
  Running --> Cancelled: task_cancel
  Running --> Failed: 进程退出或协议错误
  Idle --> Running: task_prompt
  Cancelled --> Running: task_prompt
  Failed --> Starting: task_retry
  Idle --> Disconnected: 进程退出（空闲时）
  Disconnected --> Starting: task_prompt（自动重连）
```

`unread` 在 `TurnCompleted` 时置 true，用户打开该任务时置 false。

### 4.3 内容块

```rust
pub enum ContentBlock {
    Text { text: String },
    Image { mime_type: String, data_base64: String },
    FileRef { path: String, range: Option<(u32, u32)> },  // @ 引用
}
```

`ContentBlock`、`ToolOutput` 和 `FileChangeKind` 使用 serde 的外部标签。文本块形如 `{"text":{"text":"你好"}}`，改名形如 `{"renamed":{"from":"old.txt"}}`。无字段的变体写为字符串，例如 `"modified"`。

### 4.4 事件（核心契约）

```rust
pub struct TaskEventEnvelope {
    pub task_id: TaskId,
    pub seq: u64,              // 每任务单调递增，由 store 分配
    pub ts: i64,               // 毫秒
    pub turn_id: Option<TurnId>,
    pub event: TaskEvent,
}

#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TaskEvent {
    // 生命周期
    SessionStarted { provider_session_id: String, models: Vec<ModelInfo>, modes: Vec<ModeInfo>,
                     current_model: Option<String>, current_mode: Option<String> },
    TurnStarted { turn_id: TurnId, content: Vec<ContentBlock> },
    TurnCompleted { turn_id: TurnId, stop_reason: StopReason, usage: Option<TokenUsage>, duration_ms: u64 },

    // 消息
    MessageDelta   { item_id: ItemId, text: String },
    MessageDone    { item_id: ItemId },
    ReasoningDelta { item_id: ItemId, text: String },
    ReasoningDone  { item_id: ItemId, duration_ms: Option<u64> },

    // 工具
    ToolCallStarted { item_id: ItemId, kind: ToolKind, title: String,
                      input: Option<serde_json::Value>, locations: Vec<FileLocation> },
    ToolCallUpdated { item_id: ItemId, status: ToolStatus, title: Option<String>,
                      output: Option<ToolOutput>, locations: Option<Vec<FileLocation>> },

    // 改动与计划
    FileChanged { item_id: ItemId, path: String, change: FileChangeKind, unified_diff: Option<String> },
    PlanUpdated { entries: Vec<PlanEntry> },

    // 审批
    PermissionRequested { request_id: String, item_id: Option<ItemId>, title: String,
                          detail: Option<String>, options: Vec<PermissionOption> },
    PermissionResolved  { request_id: String, option_id: String, by_policy: bool },

    // 会话属性
    ModelChanged { model: String },
    ModeChanged  { mode: String },
    CommandsAvailable { commands: Vec<SlashCommand> },
    TitleSuggested { title: String },
    UsageUpdated { usage: ProviderUsage },

    // 异常
    Error  { message: String, recoverable: bool, raw: Option<String> },
    Notice { level: NoticeLevel, message: String },
}

pub enum ToolKind { Read, Edit, Delete, Move, Search, Execute, Fetch, Think, Mcp, Other }
pub enum ToolStatus { Pending, InProgress, Completed, Failed }
pub enum ToolOutput { Text { text: String }, Terminal { output: String, exit_code: Option<i32> }, Diff { path: String, unified_diff: String } }
pub enum FileChangeKind { Added, Modified, Deleted, Renamed { from: String } }
pub struct FileLocation { pub path: String, pub line: Option<u32> }
pub struct PlanEntry { pub content: String, pub status: PlanStatus, pub priority: Option<String> }
pub enum PlanStatus { Pending, InProgress, Completed }
pub struct PermissionOption { pub id: String, pub label: String, pub kind: PermissionKind }
pub enum PermissionKind { AllowOnce, AllowAlways, RejectOnce, RejectAlways }
pub enum StopReason { EndTurn, Cancelled, MaxTokens, Refusal, Error }
pub enum NoticeLevel { Info, Warning, Error }
pub struct TokenUsage { pub input: u64, pub output: u64, pub cached: Option<u64>, pub reasoning: Option<u64> }
pub struct SlashCommand { pub name: String, pub description: String, pub input_hint: Option<String> }
```

### 4.5 IPC DTO

```rust
pub struct ProviderUsage { pub items: Vec<UsageItem>, pub fetched_at: i64 }
pub struct UsageItem { pub label: String, pub used_percent: Option<f32>, pub resets_at: Option<i64>, pub detail: Option<String> }

pub struct CreateTaskInput {
    pub workspace_id: WorkspaceId,
    pub provider: ProviderId,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub use_worktree: bool,
    pub title: Option<String>,
    pub initial_prompt: Vec<ContentBlock>,
}

pub struct PendingApproval { pub task_id: TaskId, pub task_title: String, pub provider: ProviderId,
                             pub request_id: String, pub title: String, pub detail: Option<String>,
                             pub options: Vec<PermissionOption>, pub requested_at: i64 }

pub struct GitStatus { pub branch: Option<String>, pub ahead: u32, pub behind: u32,
                       pub changed: u32, pub untracked: u32, pub is_worktree: bool }

pub struct FileDiffSummary { pub path: String, pub change: FileChangeKind, pub additions: u32,
                             pub deletions: u32, pub binary: bool }
pub struct FileDiff { pub path: String, pub old_text: Option<String>, pub new_text: Option<String>,
                      pub unified: String, pub binary: bool }

pub struct Settings {
    pub theme: Theme,                                           // System | Dark | Light（默认 System）
    pub density: Density,                                       // Compact | Comfortable（默认 Compact）
    pub font_size: u8,                                          // 默认 13（后端校验 11–20px）
    pub enter_to_send: bool,                                    // 默认 true
    pub default_provider: Option<ProviderId>,                   // 默认 None（自动选择）
    pub default_approval_policy: ApprovalPolicy,                // 默认 Ask
    pub max_concurrent_tasks: u32,                              // 默认 0（不限制，后端校验 0–20）
    pub idle_reclaim_minutes: u32,                              // 默认 30（后端校验 0–1440）
    pub external_editor: Option<String>,                        // 默认 None，如 "code" / "antigravity" / "cursor"
    pub raw_log_retention_days: u32,                            // 默认 14（0 表示永久保留，后端校验 0–3650，运行期每 6 小时清理）
    pub locale: String,                                         // 默认 "zh-CN"（支持 "zh-CN" / "en"）
    #[serde(default)]
    pub onboarded: bool,                                        // 默认 false
    #[serde(default = "default_close_to_tray")]
    pub close_to_tray: bool,                                    // 默认 true（关闭窗口最小化到托盘）
    #[serde(default)]
    pub conversation_density: ConversationDensity,              // Compact | Balanced | Detailed（默认 Compact）
    #[serde(default)]
    pub default_board_view: BoardViewMode,                      // Columns | Table（默认 Columns）
    #[serde(default)]
    pub default_diff_mode: DiffViewMode,                        // Unified | Split（默认 Unified）
    #[serde(default)]
    pub default_use_worktree: bool,                             // 默认 false
    #[serde(default)]
    pub default_merge_strategy: MergeStrategy,                  // NoFf | Squash（默认 NoFf）
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,                               // 默认 true
    #[serde(default)]
    pub default_model: Option<String>,                          // 默认 None（跟随 Agent 默认模型）
    #[serde(default)]
    pub default_effort: Option<Effort>,                         // 默认 None（跟随模型默认思考强度）
    #[serde(default)]
    pub worktree_root: Option<String>,                          // 默认 None（使用 %LOCALAPPDATA%\Braid\worktrees）
    #[serde(default)]
    pub custom_shortcuts: std::collections::BTreeMap<String, String>, // 默认空映射（commandId -> 快捷键）
}

pub enum Theme { System, Dark, Light }
pub enum Density { Compact, Comfortable }
pub enum ConversationDensity { Compact, Balanced, Detailed }
pub enum BoardViewMode { Columns, Table }
pub enum DiffViewMode { Unified, Split }

pub struct TaskFilter {
    pub workspace_id: Option<WorkspaceId>,
    pub provider: Option<ProviderId>,
    pub status: Option<TaskStatus>,
    pub archived: Option<bool>,
    pub query: Option<String>,
}

pub struct TaskPatch {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub unread: Option<bool>,
}

pub enum WorkspaceOpenTarget { Editor, Explorer, Terminal }

pub struct FileReadResult {
    pub text: Option<String>,
    pub binary: bool,
    pub size: u64,
}

pub enum MergeStrategy { NoFf, Squash }

pub struct Notification {
    pub kind: String,
    pub task_id: TaskId,
    pub message: String,
}
```

`CreateTaskInput`、`TaskFilter` 和 `TaskPatch` 的可选字段支持省略或传 `null`。列表查询跳过未指定的筛选条件，元数据更新保持未指定的字段。`FileReadResult.text` 在没有文本预览时省略，`size` 为字节数。

`Settings` 完整 23 个字段清单（对齐 `crates/braid-protocol/src/ipc.rs` 与 `crates/braid-store/src/settings.rs` 默认值；序列化均采用 `camelCase`，新增字段均带 `#[serde(default)]` 保证旧库向后兼容）：

| # | Rust 字段 | JSON / TS 字段 | 类型 | 默认值（SQLite Store） | 说明 |
|---|---|---|---|---|---|
| 1 | `theme` | `theme` | `Theme` (`"system" \| "dark" \| "light"`) | `"system"` | 界面外观主题（新用户默认跟随系统，保留老用户既有偏好） |
| 2 | `density` | `density` | `Density` (`"compact" \| "comfortable"`) | `"compact"` | 侧栏与列表行密度（32px / 38px） |
| 3 | `font_size` | `fontSize` | `u8` (`number`) | `13` | 基础字号（后端校验 11–20px） |
| 4 | `enter_to_send` | `enterToSend` | `bool` (`boolean`) | `true` | 按 Enter 直接发送，否则 Ctrl+Enter 发送 |
| 5 | `default_provider` | `defaultProvider` | `Option<ProviderId>` (`string \| null`) | `null` | 全局默认 Agent，空时自动选用首个就绪 Provider |
| 6 | `default_approval_policy` | `defaultApprovalPolicy` | `ApprovalPolicy` (`"ask" \| "autoEdit" \| "fullAuto"`) | `"ask"` | 新建任务与定时任务默认审批策略 |
| 7 | `max_concurrent_tasks` | `maxConcurrentTasks` | `u32` (`number`) | `0` | 并发任务上限，`0` 表示不限制（后端校验 0–20） |
| 8 | `idle_reclaim_minutes` | `idleReclaimMinutes` | `u32` (`number`) | `30` | 空闲会话回收时间（分钟，后端校验 0–1440） |
| 9 | `external_editor` | `externalEditor` | `Option<String>` (`string \| null`) | `null` | 外部编辑器命令（如 `"code"`、`"antigravity"`、`"cursor"`），空时使用系统默认 |
| 10 | `raw_log_retention_days` | `rawLogRetentionDays` | `u32` (`number`) | `14` | 原始 JSON-RPC 日志保留天数，`0` 表示永久保留（后端校验 0–3650，运行期每 6 小时自动清理） |
| 11 | `locale` | `locale` | `String` (`string`) | `"zh-CN"` | 界面语言（`"zh-CN"` / `"en"`） |
| 12 | `onboarded` | `onboarded` | `bool` (`boolean`) | `false` | 是否已完成首次启动引导 |
| 13 | `close_to_tray` | `closeToTray` | `bool` (`boolean`) | `true` | 关闭主窗口时最小化到系统托盘（`false` 直接退出） |
| 14 | `conversation_density` | `conversationDensity` | `ConversationDensity` (`"compact" \| "balanced" \| "detailed"`) | `"compact"` | 会话流中间步骤（思考/工具/命令）折叠与详略程度 |
| 15 | `default_board_view` | `defaultBoardView` | `BoardViewMode` (`"columns" \| "table"`) | `"columns"` | 任务看板默认布局（分列 / 紧凑表格） |
| 16 | `default_diff_mode` | `defaultDiffMode` | `DiffViewMode` (`"unified" \| "split"`) | `"unified"` | Diff 默认展示模式（统一 / 并排） |
| 17 | `default_use_worktree` | `defaultUseWorktree` | `bool` (`boolean`) | `false` | 新建 Git 仓库任务时是否默认启用独立 worktree |
| 18 | `default_merge_strategy` | `defaultMergeStrategy` | `MergeStrategy` (`"noFf" \| "squash"`) | `"noFf"` | worktree 合并与多 Agent 对比采纳时的默认合并策略 |
| 19 | `auto_check_updates` | `autoCheckUpdates` | `bool` (`boolean`) | `true` | 启动时自动检查桌面端更新 |
| 20 | `default_model` | `defaultModel` | `Option<String>` (`string \| null`) | `null` | 配合 `defaultProvider` 使用的默认模型 ID，空时跟随 Agent 默认 |
| 21 | `default_effort` | `defaultEffort` | `Option<Effort>` (`Effort \| null`) | `null` | 默认思考强度（`low` / `medium` / `high` / `xHigh` / `max`），空时跟随模型默认 |
| 22 | `worktree_root` | `worktreeRoot` | `Option<String>` (`string \| null`) | `null` | 自定义 worktree 根目录，空时默认 `%LOCALAPPDATA%\Braid\worktrees` |
| 23 | `custom_shortcuts` | `customShortcuts` | `BTreeMap<String, String>` (`Record<string, string>`) | `{}` | 用户自定义快捷键覆盖映射（键为命令 ID，值为标准化快捷键字符串） |

约定：
- `item_id` 由适配器生成或复用 Provider 的 ID，保证同一任务内唯一。
- Delta 类事件在 core 内以 30–50ms 窗口合并后再推送和落盘，避免高频 IPC。
- 前端用 reducer 把事件流折叠成 `TranscriptItem[]`，reducer 在 `apps/desktop/src/stores/transcript.ts`，必须纯函数、可单测。

## 5. Provider 抽象（braid-core）

```rust
#[async_trait]
pub trait Provider: Send + Sync {
    fn id(&self) -> ProviderId;
    fn display_name(&self) -> &str;
    async fn probe(&self) -> ProviderInfo;                       // 探测安装、版本、登录
    async fn list_models(&self) -> Result<Vec<ModelInfo>>;
    async fn usage(&self) -> Result<Option<ProviderUsage>>;
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>>;
    async fn resume(&self, spec: SessionSpec, provider_session_id: &str, sink: EventSink)
        -> Result<Box<dyn ProviderSession>>;
}

#[async_trait]
pub trait ProviderSession: Send + Sync {
    fn provider_session_id(&self) -> &str;
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()>;  // 立即返回，进度走 sink
    async fn cancel(&self) -> Result<()>;
    async fn set_model(&self, model: &str) -> Result<()>;
    async fn set_mode(&self, mode: &str) -> Result<()>;
    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()>;
    async fn shutdown(&self) -> Result<()>;
}

pub struct SessionSpec {
    pub task_id: TaskId,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub extra_args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub raw_log_path: PathBuf,       // 原始协议日志
}

pub struct EventSink { /* 内部持有 task_id 与 EventBus 发送端 */ }
pub struct SinkMessage {
    pub task_id: TaskId,
    pub turn_id: Option<TurnId>,
    pub event: TaskEvent,
}
impl EventSink {
    pub fn new(task_id: TaskId, sender: tokio::sync::mpsc::UnboundedSender<SinkMessage>) -> Self;
    pub fn emit(&self, turn_id: Option<TurnId>, ev: TaskEvent);
}
```

两个 trait 的 `Result<T>` 为 `Result<T, BraidError>`。Core 从无界通道接收事件，再补齐时间戳和序号。

### 5.1 进程模型（ADR-001，2026-12-04 按 SP-01 实测修订）

**决定：默认共享进程池，可切换为每任务独立进程。**

- 进程池以 `(provider, 启动参数签名)` 为键。同一 Provider、启动参数相同的任务共用一个子进程，每个任务是该进程内的一个会话（ACP `session/new`，各自的 cwd）。
- 启动参数签名由 Provider 的 `launch` 结果（程序、参数、环境变量）计算。例如 agy 的 FullAuto 需要 `--dangerously-skip-permissions` 启动参数，因此 FullAuto 任务自动落在另一个进程。
- 每个 Provider 在 `provider_configs.config_json` 中有 `processMode: "shared" | "perTask"`，默认 `shared`。`perTask` 时签名额外包含 task_id，即退化为每任务一进程。不改 `Settings` 契约。
- 任务中途切换审批策略导致签名变化时（如 Ask → FullAuto），在本轮结束后关闭旧会话，在新进程中 `resume` 同一 provider_session_id。
- 进程内最后一个会话关闭（`session/close`）后，进程空闲 60 秒即退出。
- 进程崩溃时，该进程内所有会话的任务：空闲的进入 `Disconnected`，运行中的进入 `Failed`；下次发送或 retry 时拉起新进程并 `resume`。
- `Provider` trait 不变。进程池实现在 `braid-acp` 的 `AcpProvider` 内部，Codex Provider（WP-30）参照同一模式。

决策依据（SP-01 实测，详见 [research/agy-acp.md](./research/agy-acp.md) 问题 10、11）：

| 场景 | 进程树工作集 |
|---|---|
| 单个 agy 进程 + 1 个会话（含用户配置的本地 MCP server） | 约 287–313MB |
| 同一进程内第 2 个会话 | 仅增加约 15MB，并行执行且按 sessionId 路由，无串台 |
| `--process-per-session` 模式 | 每会话约 310MB + 前端进程 107MB，不采用 |

其他约定：
- 一个 Task 的 Provider 固定，不支持会话中途切换 Provider；跨 Provider 接力通过"转交"新建任务实现（FR-HND-01，P2）。
- 子进程在 Windows 上使用 `CREATE_NO_WINDOW`，并挂到 Job Object，Braid 退出时整棵进程树（含 conhost、MCP server）一并结束。
- 任务级空闲回收（默认 30 分钟）与并发上限由 WP-34 实现。

### 5.2 协议映射参考

**ACP → Braid（agy、claude 适配器、通用 ACP）**

| ACP | Braid |
|---|---|
| `initialize` 返回的 agentCapabilities.loadSession | `ProviderCapabilities.load_session` |
| `session/new` → sessionId，modes / models / configOptions | `SessionStarted` |
| `session/resume`（优先，不回放历史），降级 `session/load` | `Provider::resume`，恢复后重新应用任务保存的模型、强度、模式 |
| `session/close` | `ProviderSession::shutdown` |
| `session/update` session_info_update | `TitleSuggested` |
| `session/prompt` 响应中的 usage | `TurnCompleted.usage` |
| `session/update` usage_update、config_option_update | M1 识别后忽略或转 `ModelChanged`/`ModeChanged`，不当作错误 |
| `session/prompt` 请求 | `TurnStarted`；响应的 stopReason → `TurnCompleted` |
| `session/update` agent_message_chunk | `MessageDelta` |
| `session/update` agent_thought_chunk | `ReasoningDelta` |
| `session/update` tool_call / tool_call_update | `ToolCallStarted` / `ToolCallUpdated`，content 中的 diff 额外发 `FileChanged` |
| `session/update` plan | `PlanUpdated` |
| `session/update` available_commands_update | `CommandsAvailable` |
| `session/update` current_mode_update | `ModeChanged` |
| `session/request_permission`（agent→client 请求） | `PermissionRequested`，用户选择后回复 outcome |
| `session/cancel` 通知 | `ProviderSession::cancel` |
| `session/set_mode`、`session/set_config_option`（model / thought_level / mode） | `set_mode`、`set_model` |

ACP 的字段细节以官方 schema 与 Rust SDK（crate `agent-client-protocol`）为准，WP-12 实施时核对版本。agy 的实际行与规范差异见 [research/agy-acp.md](./research/agy-acp.md)，以实测为准。

**Codex app-server → Braid**

app-server 是 JSON-RPC over stdio，概念为 thread / turn / item。WP-30 第一步必须运行：

```powershell
codex app-server generate-json-schema --out ./crates/braid-provider-codex/schema
codex app-server generate-ts --out ./crates/braid-provider-codex/schema-ts
```

以生成结果为准建立映射表，写入 `crates/braid-provider-codex/MAPPING.md`。预期映射方向：thread 启动/恢复 → `SessionStarted`/`resume`，turn 启动/中断 → `prompt`/`cancel`，item 的增量与完成 → 消息、推理、命令执行、文件改动事件，审批请求 → `PermissionRequested`，rate limit → `UsageUpdated`。

### 5.3 审批策略映射
| Braid ApprovalPolicy | agy | codex | 说明 |
|---|---|---|---|
| Ask | `session/set_mode("default")` | 按需审批 | 请求进 UI。agy 默认模式下工作区内编辑本身不弹审批，只有执行命令弹 |
| AutoEdit | `session/set_mode("accept-edits")`（`agy acp` 不接受 `--mode` 启动参数） | 自动批准文件改动 | |
| FullAuto | 启动参数 `--dangerously-skip-permissions` | 全自动 | 启动参数不同，落在独立进程；UI 中必须有醒目标识 |

agy 的 `session/request_permission` 只提供 `allow_once` 与 `reject_once`，“总是允许”完全由 `ApprovalBroker` 在 Braid 侧实现。

具体参数名由各 Provider 工作包核实后在其 README 中记录。`ApprovalBroker` 还负责"总是允许"的本地记忆（按任务）。

## 6. IPC 契约（Tauri）

### 6.1 Commands
命名规则 `模块_动作`，全部返回 `Result<T, BraidError>`。`BraidError { code: String, message: String }` 使用 `not_found`、`not_implemented`、`provider_unavailable`、`invalid_path`、`conflict`、`internal` 等 code。表中 `–` 表示无入参或返回 unit。

| Command | 入参 | 返回 | 里程碑 |
|---|---|---|---|
| `provider_list` | – | `ProviderInfo[]` | M1 |
| `provider_probe` | `providerId` | `ProviderInfo` | M1 |
| `provider_models` | `providerId, refresh?` | `ModelInfo[]` | M1 |
| `provider_usage` | `providerId` | `ProviderUsage?` | M2 |
| `workspace_list` | – | `Workspace[]` | M1 |
| `workspace_add` | `path` | `Workspace` | M1 |
| `workspace_remove` | `workspaceId` | – | M1 |
| `workspace_open_external` | `workspaceId, target: WorkspaceOpenTarget` | – | M1 |
| `workspace_search_files` | `workspaceId, query, limit` | `string[]` | M1 |
| `task_list` | `filter?: TaskFilter` | `Task[]` | M1 |
| `task_get` | `taskId` | `Task` | M1 |
| `task_create` | `input: CreateTaskInput` | `Task` | M1 |
| `task_events` | `taskId, afterSeq, limit` | `TaskEventEnvelope[]` | M1 |
| `task_prompt` | `taskId, content: ContentBlock[]` | `TurnId` | M1 |
| `task_cancel` | `taskId` | – | M1 |
| `task_set_model` / `task_set_mode` | `taskId, value` | – | M1 |
| `task_update` | `taskId, patch: TaskPatch` | `Task` | M1 |
| `task_delete` | `taskId` | – | M1 |
| `task_retry` | `taskId` | – | M1 |
| `approval_respond` | `taskId, requestId, optionId` | – | M1 |
| `approval_list_pending` | – | `PendingApproval[]` | M1 |
| `git_status` | `taskId` | `GitStatus` | M1 |
| `diff_task` | `taskId` | `FileDiffSummary[]` | M1 |
| `diff_turn` | `taskId, turnId` | `FileDiffSummary[]` | M1 |
| `diff_file` | `taskId, path, scope: "task"/turnId` | `FileDiff` | M1 |
| `file_read` | `taskId, path` | `FileReadResult` | M1 |
| `file_revert` | `taskId, path` | – | M2 |
| `worktree_merge` | `taskId, strategy?: MergeStrategy` | – | M2 |
| `worktree_discard` | `taskId, deleteBranch?` | – | M2 |
| `worktree_commit` | `taskId, message` | – | M2 |
| `settings_get` / `settings_set` | – / `settings: Settings` | `Settings` | M1 |
| `diagnostics_raw_log` | `taskId` | `string`（路径） | M1 |
| `terminal_open` | `taskId, cols, rows, onOutput: Channel<string>` | `TerminalId` | M3 |
| `terminal_write` | `terminalId, data: string` | – | M3 |
| `terminal_resize` | `terminalId, cols, rows` | – | M3 |
| `terminal_close` | `terminalId` | – | M3 |

### 6.2 Events（Rust → 前端）
| 事件名 | 负载 | 说明 |
|---|---|---|
| `braid://task-event` | `TaskEventEnvelope` | 全部任务事件，前端按 taskId 分发 |
| `braid://task-updated` | `Task` | 任务元数据变化（状态、标题、diff 统计） |
| `braid://provider-updated` | `ProviderInfo` | Provider 状态变化 |
| `braid://notification` | `Notification` | 供前端展示 toast，`kind` 为字符串 |

### 6.3 前端 IPC 客户端
- `apps/desktop/src/lib/ipc/index.ts` 导出 `BraidApi` 和单例 `api`。Tauri 环境使用 `tauriApi`，浏览器环境或 `VITE_BRAID_MOCK=1` 使用 `createMockApi()`。`pnpm dev:web` 强制使用 mock，WP-02 接入 `fixtures/sessions` 回放。
- Command 在 `BraidApi` 中以 `camelCase` 命名。`terminalOpen` 接收输出回调，Tauri 客户端将它包装为 `Channel<string>`。
- `onTaskEvent`、`onTaskUpdated`、`onProviderUpdated` 和 `onNotification` 各接收一个负载回调，并同步返回取消订阅函数。

## 7. 持久化（braid-store）

数据目录：`%APPDATA%\Braid\`（macOS：`~/Library/Application Support/Braid/`）

```
braid.db                    # SQLite
logs/app-YYYYMMDD.log
logs/raw/<taskId>.jsonl     # 原始 JSON-RPC 收发
snapshots/                  # 预留
```

表结构草案：
```sql
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT UNIQUE, is_git INTEGER,
  default_provider TEXT, settings_json TEXT, created_at INTEGER);
CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id),
  title TEXT, provider TEXT, model TEXT, mode TEXT, effort TEXT, approval_policy TEXT,
  status TEXT, unread INTEGER, cwd TEXT, worktree_json TEXT, provider_session_id TEXT,
  diff_json TEXT, pinned INTEGER, archived INTEGER, created_at INTEGER, updated_at INTEGER,
  last_event_seq INTEGER);
CREATE TABLE turns (id TEXT PRIMARY KEY, task_id TEXT, idx INTEGER, started_at INTEGER,
  ended_at INTEGER, stop_reason TEXT, baseline_tree TEXT, end_tree TEXT, usage_json TEXT);
CREATE TABLE events (task_id TEXT, seq INTEGER, ts INTEGER, turn_id TEXT, type TEXT,
  payload TEXT, PRIMARY KEY(task_id, seq));
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE provider_configs (provider_id TEXT PRIMARY KEY, config_json TEXT);
```
- 事件表只追加。删除任务时级联删除。
- 迁移脚本放 `crates/braid-store/migrations/`，按序号命名。

## 8. git 与 diff（braid-git）

### 8.1 轮次快照（不碰用户 index）
每个 turn 开始与结束时生成一棵 tree 记录工作区状态：

```powershell
$env:GIT_INDEX_FILE = "<临时 index 路径>"
git read-tree HEAD
git add -A            # 遵守 .gitignore
git write-tree        # 输出 tree hash，存入 turns.baseline_tree / end_tree
```

- 任务累计 diff = 首轮 baseline_tree 对比当前工作区快照。
- 单轮 diff = 该轮 baseline_tree 对比 end_tree。
- 回滚单文件 = 从任务首个 baseline_tree 取出该文件内容写回（新增文件则删除）。
- 并行任务共用目录时，diff 中会混入其他任务的改动，这正是 FR-PAR-02 提醒的原因，推荐 worktree。

### 8.2 Worktree
- 路径：`%LOCALAPPDATA%\Braid\worktrees\<repo名>-<hash8>\<task-slug>`，避免污染仓库目录。
- 分支：`braid/<task-slug>`，基于创建时的当前分支 HEAD。
- 合并：在源工作区执行 `git merge --no-ff` 或 squash（设置项），冲突时停止并提示在外部处理。
- 清理：`git worktree remove` + 删分支（可选）。

## 9. 安全

- Tauri capabilities 只开放 Braid 自定义 commands 与必要的 dialog、notification、opener、process、updater、window-state 插件，不开放通用 shell 与 fs 插件给前端。
- 所有带 path 的 command 在 Rust 侧做规范化并校验位于 Workspace 或其 worktree 内（只读产物白名单仅受控放行 `~/.gemini/antigravity-cli/brain/` 与 `~/.claude/plans/` 常规文档/图片，严拒隐藏文件、symlink/重解析点逃逸与凭据文件）。
- 不读写任何 agent 的凭据文件；登录统一引导用户在终端运行 CLI 自己的登录命令；语音转录 API Key 仅运行时从用户指定环境变量读取并脱敏。
- 本机 MCP 令牌仅接受真实 socket `ConnectInfo` 回环来源（`127.0.0.1` / `::1`），严禁出现在 `LocalMcpStatus`、前端复制片段、日志或诊断导出中。
- 新建 worktree 仅按 `braid.json` 安全拷贝 `worktree.copyFiles`，绝不静默执行 `scripts.setup`；GitHub Push 与 Create PR 始终经人工显式确认；受管子进程树在 Windows 上由 Job Object、在 Unix 上由独立进程组（`process_group(0)` + `kill -s KILL -- -<pgid>` 及 `Drop` 守卫）回收。
- FullAuto 模式在 UI 中常驻红色标识。

## 10. 契约变更流程

1. 需要改 `braid-protocol` 或第 6 节 IPC 的工作包，先在 `docs/contracts/CHANGELOG.md` 追加一条提案：动机、改动、影响的工作包。
2. 只追加字段、新增事件类型视为兼容变更，可直接做，但必须同步重新生成 `packages/protocol-ts` 并更新 mock fixtures。
3. 改名、删字段、改语义为破坏性变更，必须先让用户确认。

## 11. 测试策略

| 层 | 方式 |
|---|---|
| braid-protocol | serde 往返测试，ts-rs 生成物与仓库一致性检查 |
| braid-acp / provider | 用录制的 JSON-RPC 对话做回放测试；另有 `#[ignore]` 的真机集成测试 |
| braid-core | 用 mock provider 测状态机、审批、并发上限 |
| braid-git | 在临时目录建仓库测快照、diff、worktree |
| 前端 reducer | Vitest 单测，输入 fixtures 事件流，断言 transcript |
| 前端组件 | Vitest + Testing Library；关键页面截图对比（M4） |
| E2E | tauri-driver + WebDriver，跑 mock provider（M4） |
