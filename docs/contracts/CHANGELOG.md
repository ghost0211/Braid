# Braid 契约变更记录

## v1 · 2026-12-04 · WP-01

冻结架构第 4～6 节的领域模型、Provider 接口与 IPC。该版本是 W1 各工作包的共同依赖。

- 补全草案中被引用的 `NoticeLevel`、`Theme` 和 `Density`。补上 WP-21 引导所需的 `Settings.onboarded`，反序列化缺省值为 `false`。
- 确定 Serde 线格式。事件使用 `type` 判别字段，字段与变体使用 camelCase。内容块、工具输出和文件变更沿用外部标签。TS 的长整数映射为 `number`，任意 JSON 工具输入为 `unknown`。
- 明确 `task_list` 的筛选字段、`task_update` 的补丁字段、命令参数包装、通知负载和结构化错误。以第 4.5 节的完整 `FileDiff` 为准，补齐 `file_read` 的具名 DTO。
- 依据 WP-31 和 WP-41 的任务卡补齐 worktree 与 terminal 的命令签名。终端输出使用 Tauri Channel，前端提供回调。
- 补全 `EventSink` 的构造器和 `SinkMessage`，明确 Provider 的结构化错误类型。
- 受影响的下游工作包包括 WP-02、WP-10、WP-11、WP-13、WP-14、WP-15、WP-16、WP-17、WP-18、WP-19、WP-20、WP-21、WP-30、WP-31、WP-32、WP-40、WP-41。Mock fixture 以 `crates/braid-protocol/tests/samples/` 的事件 JSON 为准。

## v1.1 · 2026-12-04 · WP-14（兼容追加）

依据 WP-21 交接提案与 `02-architecture.md` 第 5.1、10 节流程，兼容追加 Provider 配置读写与诊断目录命令及配套 DTO，不修改既有类型或命令语义。

- **动机**：将设置页「Providers」的进程模式与启动参数持久化到 SQLite `provider_configs.config_json` 并实时注入 `AgyProvider`；将设置页「高级」的数据/日志目录展示、外部打开与脱敏诊断导出接入真实桌面端。
- **新增 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `ProviderProcessMode`（`"shared" | "perTask"`，默认 `"shared"`）
  - `ProviderEnvEntry`（`{ key: string, value: string }`）
  - `ProviderConfig`（`{ processMode, executable, extraArgs, env }`，反序列化字段均带缺省值）
  - `DiagnosticsPaths`（`{ dataDir: string, logsDir: string, rawLogsDir: string }`）
  - `DiagnosticsDirTarget`（`"data" | "logs"`）
- **新增 IPC Commands**：
  - `provider_config_get(providerId) -> ProviderConfig`
  - `provider_config_set(providerId, config: ProviderConfig) -> ProviderConfig`
  - `diagnostics_paths() -> DiagnosticsPaths`
  - `diagnostics_open_dir(target: DiagnosticsDirTarget) -> ()`
  - `diagnostics_export() -> string`（输出脱敏诊断 JSON 路径，严禁包含任何凭据或环境变量值）
- **影响的工作包**：WP-14、WP-21、前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）与后续多 Provider 工作包（WP-30、WP-32）。均为向后兼容追加。

## v1.2 · 2026-12-04 · WP-32（兼容追加）

- 看板需要在对话记录尚未载入时显示最近进度。IPC 的 `Task` 追加可缺省、可空的 `lastActivity` 文本。Rust 在扁平化的 `TaskSnapshot` 中提供该字段，缺省反序列化为 `None`。
- 新增 `SearchHit { taskId, taskTitle, seq, snippet }` 与 `task_search(query, workspaceId?, limit?) -> SearchHit[]`。标题命中的 `seq` 为 null，内容命中的 `seq` 为用户提示或 agent 消息首个事件的序号。默认 30 条，上限 100 条。
- 影响 WP-10 的持久化、WP-14 的 Tauri 桥接、WP-15 的命令面板和 WP-32 的看板。Rust、生成的 TypeScript 绑定与前端 mock 同步更新。

## v1.3 · 2026-12-06 · WP-37（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加会话上下文窗口事件与运行中思考档位调整命令，不修改或删除任何既有字段与命令语义。

- **动机**：在输入框展示当前会话实时上下文窗口占用与缓存命中率，并在任意已有会话中实时调整思考档位且持久化到 SQLite。
- **新增事件（`braid-protocol` → `@braid/protocol-ts`）**：
  - `TaskEvent::ContextUpdated { usedTokens, contextWindow, instructionsTokens?, lastUsage? }`。
  - 明确既有 `TokenUsage.input` 统一口径为**总输入 tokens（含 cached）**，确保跨厂商（`agy` 与 `codex`）的缓存命中率 `cached / input` 恒在 `[0, 1]` 且口径一致。
- **新增 IPC Command**：
  - `task_set_effort(taskId: TaskId, effort: Effort | null) -> ()`（TS 方法名 `taskSetEffort`）。
- **影响的工作包**：WP-37、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core`、`braid-acp`、`braid-provider-agy`、`braid-provider-codex`、Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）。均为向后兼容追加。

## v1.4 · 2026-12-07 · WP-44 / WP-45（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加 Provider 启用开关字段、Provider 斜杠命令查询、工作区 Git 分支列表/切换/新建分支以及独立 Worktree 基线分支参数，不修改或删除任何既有字段与命令语义。

- **动机**：支持在设置页单独启用/停用本地 Provider（停用后跳过探测与额度查询）；支持新建会话页与已有会话页随时补全并执行 `agy` 与 `codex` 的全量 `/` 命令；支持在新建会话页查看、搜索切换、创建并检出 Git 本地分支，并在开启 Worktree 时按指定基线分支创建隔离工作树。
- **新增 / 追加 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `ProviderConfig` 追加字段 `enabled: boolean`（Rust `enabled: bool`，`#[serde(default = "default_provider_enabled")]`，缺省为 `true`）。
  - `CreateTaskInput` 追加可选字段 `baseBranch?: string | null`（Rust `base_branch: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`）。
  - 新增 `GitBranchList { current: string | null, detachedHead: string | null, branches: string[], isDirty: boolean }`。
- **新增 IPC Commands**：
  - `provider_commands(providerId: ProviderId, workspaceId?: WorkspaceId | null) -> SlashCommand[]`（TS 方法名 `providerCommands`）。
  - `workspace_git_branches(workspaceId: WorkspaceId) -> GitBranchList`（TS 方法名 `workspaceGitBranches`）。
  - `workspace_git_checkout(workspaceId: WorkspaceId, branch: string, create: boolean) -> GitBranchList`（TS 方法名 `workspaceGitCheckout`）。
- **影响的工作包**：WP-44、WP-45、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-git`、`braid-core`、`braid-acp`、`braid-provider-agy`、`braid-provider-codex`、`braid-provider-mock`、Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）。均为向后兼容追加。

## v1.5 · 2026-12-07 · WP-46（兼容追加）

- 新增 `SshHostConfig`、`SshTestResult`、`RemoteDirEntry` 和可省略的 `Workspace.sshHostId`。缺省或为 `null` 时表示本地工作区。
- 新增 `ssh_host_list`、`ssh_host_save`、`ssh_host_delete`、`ssh_host_test`、`ssh_config_aliases`、`ssh_list_dir`、`workspace_add_remote`。

## v1.6 · 2026-12-07 · WP-48 / WP-49（兼容追加）

- **WP-48 工作区元数据与编辑**：
  - `Workspace` 兼容追加 `pinned: boolean`、`archived: boolean`（Rust 均带 `#[serde(default)]`，缺省为 `false`）。
  - 新增 `WorkspacePatch { name?, defaultProvider?, pinned?, archived? }`（`defaultProvider: null` 表示清空项目默认 Provider，省略表示保持不变）。
  - 新增 IPC Command `workspace_update(workspaceId: WorkspaceId, patch: WorkspacePatch) -> Workspace`（TS 方法名 `workspaceUpdate`）。
- **WP-49 导入本机历史会话**：
  - 本机历史会话扫描统一返回 Provider、原会话 ID、标题、目录、更新时间、模型、匹配工作区和已导入任务 ID。新增 `ExternalSessionInfo` 及导入输入 `ImportExternalSessionInput`。
  - 新增 `provider_list_external_sessions(providerId?, workspaceId?) -> ExternalSessionInfo[]` 与 `task_import_external_session(input: ImportExternalSessionInput) -> Task`。同一 Provider 的原会话只导入一次，已归档的任务也参与去重。
  - 涉及 Core、agy、Codex、Tauri、生成的 TypeScript 绑定与前端 mock。任务继续使用现有 `Disconnected` 和续聊契约。

## v1.7 · 2026-12-07 · WP-54 / WP-55 / WP-56 / WP-58（兼容追加）

- **WP-54 Windows 托盘与退出控制**：
  - `Settings` 追加 `closeToTray: boolean`（Rust `close_to_tray: bool`）。旧设置缺省为 `true`，Windows 主窗口关闭后可在系统托盘继续运行任务。
  - 新增 `app_exit() -> ()`（TS `appExit()`）。文件菜单与托盘的显式退出经由应用原有的优雅停机流程。
  - 托盘向主窗口发出 `braid://tray-action`，载荷为 `newTask` 或 `checkUpdates`。
  - 涉及 `braid-protocol`、`protocol-ts`、`braid-store`、Tauri 桥接与前端 IPC mock。
- **WP-55 SSH 远程分 Agent 配置与模型级开关**：
  - `ProviderConfig` 追加字段 `disabledModels: string[]`（Rust `disabled_models: Vec<String>`，`#[serde(default)]`，存量配置缺失该字段时反序列化为空数组，默认全部模型启用）。
  - 涉及协议层 `braid-protocol` / `@braid/protocol-ts`、桌面后端 `apps/desktop/src-tauri/src/state.rs` 及前端设置页、模型选择器与 mock。均为向后兼容追加。
- **WP-56 Antigravity 桌面版与 CLI 双源历史会话导入**：
  - `ExternalSessionInfo` 追加可选可空字段 `source?: string | null`（Rust `source: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`），标准来源值约定为 `"antigravity-desktop"`、`"antigravity-cli"`、`"codex"`。
  - 桌面版会话的 `providerSessionId` 使用 `desktop:<raw_session_id>` 前缀编码落库，CLI 版保持无前缀 `<raw_session_id>` 兼容存量任务。
  - 涉及 `braid-protocol`、`@braid/protocol-ts`、`braid-acp`、`braid-provider-agy`、`braid-provider-codex`、`braid-provider-mock` 与前端导入弹窗及 mock。均为向后兼容追加。
- **WP-58 会话过程步骤折叠与信息密度设置**：
  - 新增 `ConversationDensity`（`"compact" | "balanced" | "detailed"`，缺省 `"compact"`）。
  - `Settings` 末尾追加 `conversationDensity: ConversationDensity`（Rust `conversation_density: ConversationDensity`，`#[serde(default)]`，缺省 `ConversationDensity::Compact`）。
  - 涉及协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store` 与前端设置/会话视图。均为向后兼容追加。

## v1.8 · 2026-12-07 · WP-59 / WP-60（兼容追加）

- **WP-59 会话分支**：
  - 在已完成的回复处追加会话分支入口，新增 IPC 命令 `task_fork(taskId, upToSeq?) -> Task`（TS 方法名 `taskFork`）。
  - 截断序号包含该事件；省略序号时使用源会话已持久化历史。新任务初始为 `disconnected`（零 token 启动，`worktree` 为 `None`），首次追问复用既有重连与上下文摘要流程续聊。
  - 涉及核心会话、Tauri 调用桥接与前端 IPC，沿用既有结构体和持久化表。
- **WP-60 设置补齐、视图持久化与孤立 Worktree 清理**：
  - 新增 `BoardViewMode`（`"columns" | "table"`）、`DiffViewMode`（`"unified" | "split"`）与 `WorktreePruneResult { removedWorktrees, prunedRepos, errors }`；为既有 `MergeStrategy` 派生 `Copy`、`Eq`、`Default`（默认 `NoFf`）。
  - `Settings` 末尾依次追加 5 个带缺省值的兼容字段：`defaultBoardView`、`defaultDiffMode`、`defaultUseWorktree`、`defaultMergeStrategy`、`autoCheckUpdates`（缺省 `true`）。
  - 新增 IPC 命令 `worktree_prune() -> WorktreePruneResult`（TS 方法名 `worktreePrune`）。
  - 涉及协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core`、Tauri 桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）。均为向后兼容追加。

## v1.9 · 2026-12-07 · WP-61（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加定时任务（Scheduled Tasks）DTO、事件与 CRUD/立即运行 IPC 命令，不修改任何既有类型、字段或命令语义。

- **动机**：配合 Windows 系统托盘后台常驻能力（WP-54）提供周期性与一次性定时任务调度、历史运行追踪与关联会话跳转。
- **新增 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `ScheduleRepeatKind`（`"daily" | "weekdays" | "weekly" | "hourly" | "intervalMinutes" | "once"`）
  - `ScheduleNotifyMode`（`"all" | "important" | "silent"`，默认 `"important"`）
  - `ScheduledTask`、`ScheduledTaskRun`、`CreateScheduleInput`、`UpdateSchedulePatch`
- **新增事件（`braid-core` → Tauri → 前端）**：
  - `CoreEvent::ScheduleUpdated(ScheduledTask)` → `braid://schedule-updated`
  - `CoreEvent::ScheduleDeleted(String)` → `braid://schedule-deleted`
- **新增 IPC Commands**：
  - `schedule_list() -> ScheduledTask[]`
  - `schedule_create(input: CreateScheduleInput) -> ScheduledTask`
  - `schedule_update(scheduleId: string, patch: UpdateSchedulePatch) -> ScheduledTask`
  - `schedule_delete(scheduleId: string) -> ()`
  - `schedule_run_now(scheduleId: string) -> ScheduledTaskRun`
  - `schedule_runs(scheduleId: string, limit?: number | null) -> ScheduledTaskRun[]`
- **影响的工作包**：WP-61、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`（迁移 `0006_scheduled_tasks.sql`）、`braid-core`、Tauri 命令/事件桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）。均为向后兼容追加。

## v1.10 · 2026-12-07 · WP-62（兼容追加）

- **动机**：允许编辑历史用户消息并从该轮重新发送。
- **新增 DTO**：`EditAndResendInput` 包含 `taskId`、目标 `TurnStarted` 的 `targetSeq`、替换内容 `content` 和默认值为 `false` 的 `revertFiles`。
- **新增 IPC**：`task_edit_and_resend(input: EditAndResendInput) -> Task`，前端方法为 `taskEditAndResend`。返回原地回退后继续的任务，或保留历史并归档源会话后建立的分支任务。
- **影响范围**：WP-62 的协议生成、存储、核心会话、Provider、Tauri IPC 和桌面端 mock。

## v1.11 · 2026-12-07 · WP-63（兼容追加）

`TaskPatch` 末尾新增可选的 `approvalPolicy`，支持已有会话切换审批策略。省略或传入 `null` 时沿用已保存的策略。同步影响 `braid-core`、`braid-store`、生成的 TypeScript 类型与桌面 mock。沿用现有 SQLite 列。

## v1.12 · 2026-12-08 · WP-42（兼容追加）

- 为跨 Provider 转交与会话分支追加可选的 `Task.parent`，以及 `TaskParent` / `TaskParentKind`。既有任务可省略此字段。
- 追加 `task_handoff_preview(taskId) -> HandoffPreview` 与 `task_handoff(input: HandoffTaskInput) -> Task`，TS 方法名为 `taskHandoffPreview` / `taskHandoff`。省略 `worktreeMode` 时复用当前目录。
- SQLite 迁移 0007 追加可空的 `tasks.parent_json`。WP-42 同步桌面 IPC、Web mock 与协议类型。

## v1.13 · 2026-12-08 · WP-43（兼容追加）

- **动机**：支持右面板产物预览（Artifacts Panel）直接展示任务生成或引用的图片文件（≤ 10 MiB），避免新增独立 IPC 命令。
- **变更内容**：在 `FileReadResult` 末尾兼容追加可选可空字段 `dataBase64?: string | null`（Rust `data_base64: Option<String>`）与 `mimeType?: string | null`（Rust `mime_type: Option<String>`），缺省反序列化为 `None`、为 `None` 时序列化省略。
- **影响范围**：`braid-protocol`、`@braid/protocol-ts`、`braid-core`（`diff.rs`）、`braid-git`（`ssh.rs`）与前端桌面端 mock（`mock.ts`）及 `features/artifacts`。均为向后兼容追加，不影响存量文本/二进制文件读取语义。

## v1.14 · 2026-12-08 · WP-66（兼容追加）

- `task_sync_external(taskId) -> Task` 将可对齐的源会话新增轮次追加到本地历史。
- `task_open_file(taskId, path?, target: FileOpenTarget) -> ()` 从任务目录打开或定位文件。`FileOpenTarget` 为 `"editor" | "explorer"`。
- `attachment_read_image(path) -> AttachmentImageData` 返回受限图片附件的 `name`、`mimeType` 和 `dataBase64`。
- 影响 WP-66 的协议生成、核心会话、Tauri IPC 和桌面 mock。

## v1.15 · 2026-12-09 · WP-73（兼容追加）

- 设置页统一检查和更新本地及 SSH Agent CLI 版本。
- 新增 `ProviderUpdateStatus`（`upToDate`、`updateAvailable`、`unsupported`、`error`）、`ProviderUpdateInfo` 和 `ProviderUpdateResult`。检查失败的详情随 `ProviderUpdateInfo` 返回。
- 新增 `provider_check_update(providerId) -> ProviderUpdateInfo` 和 `provider_update(providerId) -> ProviderUpdateResult`，对应 TS 方法 `providerCheckUpdate` 和 `providerUpdate`。更新后的探测沿用 `braid://provider-updated`。
- 影响 WP-73、Rust 协议与生成的 TypeScript 类型、Core、Tauri 命令及前端 IPC 和 Web mock。

## v1.16 · 2026-12-09 · WP-74（兼容追加）

- 新建会话可沿用通用设置中选择的模型与思考档位。
- `Settings` 末尾追加 `defaultModel: string | null` 和 `defaultEffort: Effort | null`。Rust 对应字段 `default_model` 与 `default_effort` 缺省反序列化为 `None`。SQLite 沿用已有按键存储。
- 影响 WP-74 的 Rust 协议、生成的 TypeScript 类型、设置存储、Web mock、通用设置与新建会话页。

## v1.17 · 2026-12-10 · WP-75（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加多 Agent 并排对比模式（Arena / Compare，对应 PRD `FR-HND-02`）的领域标识、DTO 与 6 个 IPC 命令，不修改任何既有类型、字段或存量表结构。

- **动机**：支持将同一提示词一键并行发送给 2–4 个候选 Agent（Git 工作区下从同一基线提交各自创建独立 worktree 隔离运行），并排实时查看流式对话与代码改动，并安全采纳胜出方案（先合并后清理，冲突时零破坏）。
- **新增类型别名与 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `ComparisonId`（`string`）
  - `ComparisonStatus`（`"active" | "adopted" | "discarded"`）
  - `ComparisonEntry { taskId, position, label }`
  - `Comparison { id, workspaceId, title, promptPreview, baseBranch, useWorktree, status, winnerTaskId, entries, createdAt, updatedAt }`
  - `CompareCandidateInput { provider, model?, mode?, effort?, label? }`
  - `CreateComparisonInput { workspaceId, title?, approvalPolicy, useWorktree, baseBranch?, initialPrompt, candidates }`
  - `AdoptComparisonInput { comparisonId, winnerTaskId, mergeStrategy?, cleanupWinnerWorktree, discardLosers, archiveLosers }`（三个清理/归档布尔开关反序列化缺省均为 `true`）
  - `AdoptComparisonResult { comparison, warnings }`
  - `DiscardComparisonInput { comparisonId, archiveTasks }`（`archiveTasks` 反序列化缺省为 `true`）
- **新增 IPC Commands**：
  - `compare_list() -> Comparison[]`（TS：`compareList`）
  - `compare_get(comparisonId: ComparisonId) -> Comparison`（TS：`compareGet`）
  - `compare_create(input: CreateComparisonInput) -> Comparison`（TS：`compareCreate`）
  - `compare_adopt(input: AdoptComparisonInput) -> AdoptComparisonResult`（TS：`compareAdopt`）
  - `compare_discard(input: DiscardComparisonInput) -> AdoptComparisonResult`（TS：`compareDiscard`）
  - `compare_delete(comparisonId: ComparisonId, deleteTasks?: boolean | null) -> ()`（TS：`compareDelete`）
- **影响的工作包**：WP-75、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`（新增迁移 `0008_comparisons.sql`）、`braid-core`、Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`、`mock/seed.ts`）。均为向后兼容追加。

## v1.18 · 2026-12-10 · WP-76（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加项目级默认会话配置字段（`FR-WS-04`）、自定义 Worktree 根目录及自定义快捷键持久化字段（`FR-SET-03`），零 SQLite 迁移、不修改或删除任何既有字段与命令语义。

- **动机**：支持按项目独立配置默认模型、默认思考档位、默认审批策略与默认是否启用独立 Worktree；支持持久化用户自定义 Worktree 根目录与自定义全局快捷键映射。
- **追加字段（`braid-protocol` → `@braid/protocol-ts`）**：
  - `Workspace` 末尾追加 4 个可省略可空字段：`defaultModel?: string | null`、`defaultEffort?: Effort | null`、`defaultApprovalPolicy?: ApprovalPolicy | null`、`defaultUseWorktree?: boolean | null`（持久化于既有 `workspaces.settings_json` 列，零新增迁移）。
  - `WorkspacePatch` 末尾追加对应 4 个双层可选字段：`defaultModel`、`defaultEffort`、`defaultApprovalPolicy`、`defaultUseWorktree`（省略保持不变、传 `null` 清空回退全局）。
  - `Settings` 末尾追加 `worktreeRoot: string | null`（缺省 `null`）与 `customShortcuts: Record<string, string>`（Rust `BTreeMap<String, String>`，缺省空映射）。
- **影响的工作包**：WP-76、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core` 与前端 `lib/ipc`（`mock.ts`、`mock/seed.ts`）、`stores/settings.ts`、`features/{sidebar,composer,settings,palette,changes}`。均为向后兼容追加。

## v1.19 · 2026-12-10 · WP-77（兼容追加）

- 自定义 ACP CLI 可以动态注册为 `acp:<id>` 并参与会话和多 Agent 对比。
- 追加 `CustomAcpProviderConfig { id, displayName, command, args, env, processMode, enabled }`。参数和环境变量缺省为空，进程模式缺省为共享，启用缺省为 true。
- 追加 `custom_acp_provider_list()`、`custom_acp_provider_save(config)`、`custom_acp_provider_delete(id)`，对应 `customAcpProviderList`、`customAcpProviderSave`、`customAcpProviderDelete`。
- 影响 WP-77 的协议生成、存储、ACP 适配器、Tauri IPC 和 Web mock。沿用现有 SQLite `settings` 表。

## v1.20 · 2026-12-10 · WP-81（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加远端 SSH 新建目录命令，零 DTO 变更、零 SQLite 迁移，不修改或删除任何既有字段或命令语义。

- **动机**：在「添加 SSH 远程项目」弹窗中支持直接在远端父目录下新建项目目录并自动切入绑定，无需切出到终端手工执行 `mkdir`。
- **新增 IPC Command**：
  - `ssh_create_dir(sshHostId: string, remotePath: string) -> string`（TS 方法名 `sshCreateDir`，返回创建并规范化后的远端 POSIX 绝对路径）。
- **影响范围**：`braid-git`（`Ssh::create_dir`）、`braid-core`（`BraidCore::ssh_create_dir`）、桌面 Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）及 `RemoteWorkspaceDialog`。均为向后兼容追加。

## v1.21 · 2026-12-10 · WP-82（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加用量统计与订阅周期报销仪表盘（Usage Analytics & Reimbursement Dashboard）DTO 与 4 个 IPC 命令，零 SQLite 表结构迁移，不修改任何既有类型、字段或命令语义。

- **动机**：自动聚合 Braid SQLite 轮次用量与本机外部 Agent（OpenCode / Codex / Pi）只读历史日志并按会话 ID 精确去重；支持自定义配置各订阅计费周期、费用、额度及手动补充用量，为公司报销提供清晰可信的周期统计、截图模式与 Markdown/CSV 导出。
- **新增 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `SubscriptionBillingCycle`（`"monthly" | "quarterly" | "yearly" | "weekly" | "customDays"`）
  - `UsageSubscription`（自定义订阅方案，持久化于既有 `settings` 表独立 key `"usage_subscriptions"`）
  - `UsageAnalyticsQuery`、`UsageTotals`、`UsageSourceSummary`、`UsageProviderBreakdown`、`UsageModelBreakdown`、`UsageWorkspaceBreakdown`、`UsageDailyPoint`、`SubscriptionUsageSummary`、`UsageAnalyticsReport`
- **新增 IPC Commands**：
  - `usage_analytics(query: UsageAnalyticsQuery) -> UsageAnalyticsReport`（TS：`usageAnalytics`）
  - `usage_subscription_list() -> UsageSubscription[]`（TS：`usageSubscriptionList`）
  - `usage_subscription_save(subscription: UsageSubscription) -> UsageSubscription`（TS：`usageSubscriptionSave`）
  - `usage_subscription_delete(id: string) -> ()`（TS：`usageSubscriptionDelete`）
- **影响的工作包**：WP-82、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core`、Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）及 `features/usage`。均为向后兼容追加。

## v1.22 · 2026-12-10 · WP-83（兼容追加）

依据 `02-architecture.md` 第 10 节流程，为 SSH 远程主机补齐一等 Pi Agent（`ssh:<host_id>:pi`）配置与连通性探测字段，零 SQLite 迁移，不修改或删除任何既有类型、字段或命令语义。

- **动机**：支持在「设置 → Providers → SSH 远程主机与 Agent」中自动检测远端 `pi --version`、可选配置远端 Pi 命令路径，并独立管理每个 SSH 主机上的 `Pi` Agent。
- **追加字段（`braid-protocol` → `@braid/protocol-ts`）**：
  - `SshHostConfig` 追加可选可空字段 `piCommand?: string | null`（Rust `pi_command: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`，存量 JSON 缺失时反序列化为 `None`）。
  - `SshTestResult` 追加可选可空字段 `piVersion?: string | null`（Rust `pi_version: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`）。
- **影响的工作包**：WP-83、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-git`、`braid-core`、`braid-provider-pi`、桌面端 `state.rs` 及前端设置/Mock/UI。均为向后兼容追加。

## v1.23 · 2026-12-10 · WP-85（兼容追加）

依据 `02-architecture.md` 第 10 节流程，为 SSH 远程主机补齐内置 OpenCode Agent（`ssh:<host_id>:opencode`）配置与探测字段，并允许「自定义 ACP Agent」绑定任意 SSH 主机注册为 `ssh:<host_id>:acp:<slug>`，零 SQLite 迁移，不修改或删除任何既有类型、字段或命令语义。

- **动机**：在 Ubuntu 等 SSH 远程开发机上提供内置 4 大 Agent（Antigravity、Codex、OpenCode、Pi），并让任意兼容标准 ACP stdio 协议的远端 CLI（如 Hermes、OpenClaw 等）通过「自定义 ACP Agent」零改代码直接接入。
- **追加字段（`braid-protocol` → `@braid/protocol-ts`）**：
  - `SshHostConfig` 追加可选可空字段 `opencodeCommand?: string | null`（Rust `opencode_command: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`，存量 JSON 缺失时反序列化为 `None`）。
  - `SshTestResult` 追加可选可空字段 `opencodeVersion?: string | null`（Rust `opencode_version: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`）。
  - `CustomAcpProviderConfig` 追加可选可空字段 `sshHostId?: string | null`（Rust `ssh_host_id: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`；缺省或为 `null` 时在本机注册为 `acp:<id>`，指定主机时注册为 `ssh:<sshHostId>:acp:<id>`）。
- **影响的工作包**：WP-85、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-git`、`braid-core`、`braid-provider-opencode`、`braid-acp`、`braid-store`、桌面端 `state.rs` 及前端设置/Mock/UI。均为向后兼容追加。

## v1.24 · 2026-12-10 · WP-90（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加跨 Agent 统一的交互式问卷（Interactive Questionnaire）事件、DTO 与 2 个 IPC 命令，零 SQLite 表结构迁移、零新增第三方依赖，不修改任何既有 `TaskStatus` 变体或既有字段语义。

- **动机**：统一支持 Antigravity `ask_question`（`promptReply`）、OpenAI Codex `item/tool/requestUserInput`（`blockingRpc`）、Claude Code `can_use_tool(AskUserQuestion)`（`blockingRpc`）与 Mock 交互式问卷卡片，并从协议与核心双层防损机制根治待答问卷时附带图片触发 `-32602` 损坏会话的问题。
- **新增领域类型与事件（`braid-protocol` → `@braid/protocol-ts`）**：
  - `QuestionReplyMode`（`"blockingRpc" | "promptReply"`）
  - `QuestionOption { id, label, description?, recommended }`
  - `QuestionItem { id, header?, prompt, options, multiSelect, allowOther, isSecret }`
  - `QuestionAnswer { questionId, selectedOptionIds, selectedLabels, customText? }`
  - `PendingQuestion { taskId, taskTitle, provider, requestId, itemId, title?, mode, questions, requestedAt }`
  - `TaskEvent::QuestionRequested { requestId, itemId, title?, mode, questions }`
  - `TaskEvent::QuestionResolved { requestId, answers, dismissed }`
- **新增 IPC Commands**：
  - `question_list_pending() -> PendingQuestion[]`（TS：`questionListPending`）
  - `question_respond(taskId: TaskId, requestId: string, answers: QuestionAnswer[], dismissed?: boolean) -> ()`（TS：`questionRespond`）
- **影响的工作包**：WP-90、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`（`search.rs`）、`braid-core`、`braid-acp`、`braid-provider-agy`、`braid-provider-codex`、`braid-provider-claude`、`braid-provider-mock`、桌面端 Tauri 命令桥接与前端 `lib/ipc`、`stores`、`features/{conversation,approvals,composer}` 及 i18n。均为向后兼容追加。

## v1.25 · 2026-12-11 · WP-88（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加桌面端内嵌远控网关（Remote Gateway）管理 DTO 与 6 个控制 IPC 命令，以及工作区 Git 仓库状态复检命令 `workspace_refresh_git`，零 SQLite 表结构迁移、零新增 npm 依赖，不修改或删除任何既有类型、字段或命令语义。

- **动机**：在桌面端内嵌挂载 `braid-server`（`RemoteGateway`）并提供设置页「远控与移动端」开关、网络绑定配置、白底高对比度标准 QR SVG 二维码配对与设备撤销管理；同时在打开空目录后续执行 `git clone` / `git init` 的项目新建会话时自动复检并持久化 `workspaces.is_git`，即时恢复分支选择器与 Worktree 开关。
- **新增 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `GatewayBindMode`（`"tailscale" | "loopback" | "custom"`，默认 `"tailscale"`）
  - `GatewayDevicePlatform`（`"android" | "ios" | "desktop" | "other"`）
  - `RemoteGatewayConfig { enabled, bindMode, customBindIp, port, hostName, allowLan }`
  - `RemoteGatewayStatus { running, enabled, bindMode, listenAddr, baseUrl, tailscaleIp, fallbackToLoopback, fallbackReason, hostName, pairedDeviceCount, activeWsConnections }`
  - `RemoteGatewayPairingTicket { pairingId, code, uri, qrSvg, expiresAt }`
  - `RemoteGatewayDevice { id, name, platform, appVersion, createdAt, lastSeenAt, revokedAt }`（严禁包含 `tokenHash`）
- **新增 IPC Commands**：
  - `gateway_status() -> RemoteGatewayStatus`（TS：`gatewayStatus`）
  - `gateway_config_get() -> RemoteGatewayConfig`（TS：`gatewayConfigGet`）
  - `gateway_config_set(config: RemoteGatewayConfig) -> RemoteGatewayStatus`（TS：`gatewayConfigSet`）
  - `gateway_create_pairing(ttlSecs?: number | null, publicUrlOverride?: string | null) -> RemoteGatewayPairingTicket`（TS：`gatewayCreatePairing`）
  - `gateway_device_list() -> RemoteGatewayDevice[]`（TS：`gatewayDeviceList`）
  - `gateway_device_revoke(deviceId?: string | null) -> number`（TS：`gatewayDeviceRevoke`）
  - `workspace_refresh_git(workspaceId: WorkspaceId) -> Workspace`（TS：`workspaceRefreshGit`）
- **影响的工作包**：WP-88、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-server`（补齐 `/api/v1/questions/*` 与标准 QR SVG）、`braid-store`、`braid-core`、Tauri 桌面宿主与前端 `lib/ipc`、`stores`、`features/{settings,composer}` 及 i18n。均为向后兼容追加，与 Android 客户端 WP-89 零文件冲突。

## v1.26 · 2026-12-11 · WP-92（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加订阅额度周期台账（Usage Quota Cycles）DTO 与 4 个 IPC 命令，并为 `UsageSubscription` 末尾追加 3 个可选字段与 `CustomHours` 周期枚举变体；零 SQLite 表结构迁移（周期记录持久化在既有 `settings` 表独立 key `"usage_cycle_records"`），零新增 Cargo / npm 依赖。

- **动机**：用量统计页去报销化，回归纯净的「用量统计与额度周期」；支持按订阅与账号录入每个额度周期（如 5h / 周 / 月）的使用率百分比、总 Tokens 与额度成本 Tokens，并区分当前周期与历史周期（自然刷新 / 提前重置 / 订阅结束 / 手动归档）。
- **追加枚举变体**：`SubscriptionBillingCycle::CustomHours`（`"customHours"`，用于 5 小时 / 24 小时等高频额度窗口）。
- **追加字段（`UsageSubscription`，均为 `?: T | null`，存量 JSON 缺失时反序列化为 `None`，既有字段 `feeAmount` / `currency` / `manual*` 全部保留）**：
  - `accountLabel?: string | null`：账号标识（如 `chatgpt1`）。
  - `cycleShortLabel?: string | null`：周期短标（如 `5h`、`周`、`月`）。
  - `customCycleHours?: number | null`：`billingCycle == customHours` 时的小时数（1–8784）。
- **新增领域类型**：
  - `UsageCycleStatus`（`"active" | "naturalRefresh" | "earlyReset" | "subscriptionEnded" | "manual"`，缺省 `active`）
  - `UsageCycleRecord { id, subscriptionId?, providerLabel, accountLabel?, cycleLabel, periodStartMs, periodEndMs, usedPercent?, tokensTotal, tokensEffective?, tokensInput?, tokensCached?, tokensOutput?, status, endedAtMs?, note?, createdAt, updatedAt }`
  - `UsageCycleTokenEstimateQuery { subscriptionId, fromMs, toMs, includeExternalLogs }`（`includeExternalLogs` 缺省 `true`）
- **新增 IPC Commands**：
  - `usage_cycle_list(subscriptionId?: string | null) -> UsageCycleRecord[]`（TS：`usageCycleList`）
  - `usage_cycle_save(record: UsageCycleRecord) -> UsageCycleRecord`（TS：`usageCycleSave`）
  - `usage_cycle_delete(id: string) -> ()`（TS：`usageCycleDelete`）
  - `usage_cycle_estimate_tokens(query: UsageCycleTokenEstimateQuery) -> UsageTotals`（TS：`usageCycleEstimateTokens`）
- **影响的工作包**：WP-82、WP-92、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core`、Tauri 命令桥接与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）及 `features/usage`。均为向后兼容追加。

## v1.27 · 2026-12-14（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加远控设备实时在线状态与历史设备记录删除接口，不修改或删除任何既有类型、字段或命令语义，并保持与既有 Android / iOS 客户端 100% 线协议兼容。

- **动机**：解决同一移动设备重装/换版重新扫码不断生成重复条目、离线旧授权仍标绿显示“活跃”、以及已撤销历史记录无法删除清理的问题。
- **追加字段（`RemoteGatewayDevice`）**：
  - `online: boolean`（Rust `online: bool`，`#[serde(default)]`，缺省为 `false`；表示当前是否有属于该设备的实时 WebSocket 连接在线）。
- **新增 IPC Command**：
  - `gateway_device_delete(deviceId?: string | null) -> number`（TS：`gatewayDeviceDelete`；传入 `deviceId` 时永久删除该单条记录并在其仍活跃时踢断 WS，传入 `null`/省略时一键清空全部已撤销的历史记录）。
- **网关侧无破坏性增强（`braid-server`）**：`POST /api/v1/pair/exchange` 支持可选 `clientId` 并在缺省时按 `(platform, deviceName)` 复用已有设备记录、轮换 `tokenHash`、踢断旧 WS 并清理同设备遗留重复记录。
- **影响范围**：`braid-protocol`、`@braid/protocol-ts`、`braid-server`、Tauri 命令桥接与前端 `lib/ipc`、`features/settings/RemoteGatewaySection` 及 i18n。均为向后兼容追加。

## v1.28 · 2026-12-14 · WP-95

- 为了区分用户保存的工作树目录和环境变量实际覆盖值，兼容新增只读命令 `settings_env_overrides() -> SettingsEnvOverrides`。返回 `worktreeRootOverride: string | null`，仅非空的 `BRAID_WORKTREE_DIR` 生效。Mock 默认返回 null。
- 影响 WP-95 的协议导出、桌面命令桥、IPC 和高级设置。Settings 和数据库保持不变。

## v1.29 · 2026-12-14 · WP-99 本机 MCP 与 CLI（兼容追加）

为本机编排提供独立启停、轮换与接入配置，新增 `LocalMcpStatus`（enabled、running、baseUrl、cliPath），不返回凭据或哈希。
新增 IPC `gateway_local_mcp_status()`、`gateway_local_mcp_set_enabled(enabled: bool)`、`gateway_local_mcp_rotate_token()`，均返回上述状态。
影响 WP-99 的桌面设置、mock、协议生成物与嵌入式网关。既有移动端接口和 SQLite 结构保持不变。

## v1.30 · 2026-12-14 · WP-102 项目钩子与 GitHub 协作（兼容追加）

为本地任务提供受控项目脚本、工作树文件复制、PR 与 CI 反馈，在独立 project_hooks 模块追加配置、执行结果、复制报告及 GitHub 状态、日志、推送与创建 PR 类型。
新增按 taskId 定位的 workspace_project_config、workspace_run_script（仅 setup/check，校验配置 SHA-256）、task_github_status、task_github_check_log、task_git_push 和 task_github_create_pr（写操作确认后校验 origin、分支与 HEAD）。
影响 WP-102 的协议导出、桌面命令、IPC、mock 和 Changes 面板。复用 WP-101 预览入口，既有字段、SQLite 与依赖保持不变。

## v1.31 · 2026-12-14 · WP-103 语音输入（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/voice.rs`，为桌面端输入框与新建会话页提供语音录音转文字能力，零 SQLite 迁移、零新增第三方依赖，不修改 `Settings` 或任何既有类型与命令语义。

- **动机**：支持在 `Composer` 与 `NewTaskView` 通过麦克风录音（16 kHz 单声道 WAV）并经 Rust 后端双引擎（OpenAI 兼容 `/v1/audio/transcriptions` 接口或可选本机离线 `whisper-cli`）完成语音转录；API Key 仅在运行时从指定环境变量读取，绝不落盘或回显。
- **新增 DTO（`braid-protocol` → `@braid/protocol-ts`）**：
  - `VoiceEngine`（`"openaiApi" | "whisperCli"`，默认 `"openaiApi"`）
  - `VoiceConfig { enabled, engine, apiBaseUrl, apiModel, apiKeyEnv, language?, whisperCliPath?, whisperModelPath? }`（持久化于 SQLite `settings` 表独立 key `"voice_config"`）
  - `VoiceProbeResult { ready, engine, summary, resolvedExecutable?, apiKeyEnvSet, modelExists, detail? }`
  - `VoiceTranscribeInput { audioWavBase64, language?, prompt? }`
  - `VoiceTranscribeResult { text, engine, durationMs, language? }`
- **新增 IPC Commands**：
  - `voice_config_get() -> VoiceConfig`（TS：`voiceConfigGet`）
  - `voice_config_set(config: VoiceConfig) -> VoiceConfig`（TS：`voiceConfigSet`）
  - `voice_probe(config?: VoiceConfig | null) -> VoiceProbeResult`（TS：`voiceProbe`）
  - `voice_transcribe(input: VoiceTranscribeInput) -> VoiceTranscribeResult`（TS：`voiceTranscribe`）
- **影响的工作包**：WP-103、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-core`、Tauri 命令桥接与前端 `lib/ipc`、`features/{composer,settings}` 及 i18n。均为向后兼容追加。

## v1.32 · 2026-12-18 · 跨 Agent 子代理视图（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加子代理工具分类与父子工具归属关联字段，零 SQLite 表结构迁移、零新增第三方依赖，不修改或删除任何既有事件、字段或命令语义。

- **动机**：在会话流中为 Codex（`collabAgentToolCall` / `subAgentActivity`）、Claude Code（`Agent` / `Task` 及带 `parent_tool_use_id` 的子事件）、Antigravity / OpenCode / Kimi / MiniMax / 自定义 ACP（`invoke_subagent` / `task` 等）以及 Pi 的子代理调用提供独立可折叠的子代理卡片与嵌套子步骤进度视图。
- **变更内容（`braid-protocol` → `@braid/protocol-ts`）**：
  - `ToolKind` 新增变体 `Subagent`（TS：`"subagent"`）。
  - `TaskEvent::ToolCallStarted` 末尾兼容追加可选可空字段 `parentItemId?: ItemId | null`（Rust `parent_item_id: Option<ItemId>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`，存量事件缺失时反序列化为 `None` 且序列化省略）。
- **影响范围**：`braid-protocol`、`@braid/protocol-ts`、`braid-core`、`braid-acp`、`braid-provider-codex`、`braid-provider-claude`、`braid-provider-pi`、`braid-provider-mock` 与前端 `stores/transcript`、`features/conversation` 及 i18n。均为向后兼容追加。

## v1.33 · 2026-12-21 · 额度周期历史使用率反查（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加额度周期历史使用率反查 DTO 与只读 IPC 命令，零 SQLite 表结构迁移、零新增第三方依赖，不修改或删除任何既有类型、字段或命令语义。

- **动机**：当订阅周期在无人值守期间（如周末）发生刷新或提前重置时，自动归档与历史断档一键补录可从本地已持久化的 SQLite `events`（`usageUpdated`）及 `~/.codex/sessions/*.jsonl`（`rate_limits`）中只读反查重置前最后一次观测到的精确使用率百分比，零额外上游请求、零后台轮询。
- **变更内容（`braid-protocol` → `@braid/protocol-ts`）**：
  - `UsageCycleTokenEstimateQuery` 末尾兼容追加可选可空字段 `windowHours?: number | null`（Rust `window_hours: Option<u32>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`）。
  - 新增 `UsageCycleObservedQuota { usedPercent, observedAtMs, resetsAtMs?, label?, source }`。
  - 新增 IPC Command：`usage_cycle_observed_quota(query: UsageCycleTokenEstimateQuery) -> UsageCycleObservedQuota | null`（TS：`usageCycleObservedQuota`）。
- **影响范围**：`braid-protocol`、`@braid/protocol-ts`、`braid-store`、`braid-core`、Tauri 命令桥接与前端 `lib/ipc`、`stores/usage-analytics`、`features/usage`。均为向后兼容追加。

## v1.34 · 2026-12-21 · WP-105 运行中追加（兼容追加）

- 动机：当前轮次需要纠偏时允许追加纯文本，仍保留原排队行为。禁止把过期追加自动转换为新轮次。
- 桌面 IPC 新增 `task_steering_turn(taskId) -> TurnId | null`，仅活跃且适配器支持时返回轮次。新增 `task_steer(taskId, turnId, text) -> void`，要求客户端绑定已显示的轮次。后端校验后仅转发到原生 steering 接口。
- 新增事件 `TaskEvent::TurnSteered { text }`，TS 标签 `turnSteered`，信封 turnId 指向被追加的轮次，表示适配器确认接收，不能推定模型已执行。无数据表迁移。
- 影响范围：braid-protocol、protocol-ts、braid-core、Codex、Pi、ACP、Tauri 桥接、桌面 IPC、mock、会话展示与输入框。无原有命令或字段变更。

## v1.35 · 2026-12-21 · WP-108 MiniMax 旁路提问（兼容追加）

- 动机：基于 MiniMax 已完成的上下文单独询问，不向运行中的主任务注入新指令。
- 桌面 IPC 新增 `task_side_question(taskId: string, question: string) -> string`，TS 为 `taskSideQuestion`。仅转发到已连接的 MiniMax 会话，失败返回现有 BraidError，不退回普通 prompt。
- 影响 WP-108、braid-core、braid-acp、桌面 Tauri 与 mock。仅使用已有基本类型，不新增 TaskEvent、DTO、存储或远控接口。

## v1.36 · 2026-12-21 · WP-109 SSH 远程 Claude Code 一等支持（兼容追加）

依据 `02-architecture.md` 第 10 节流程，为 SSH 远程主机补齐内置 Claude Code Agent（`ssh:<host_id>:claude`）远端命令配置与连通性探测字段，零 SQLite 迁移、零新增依赖，不修改或删除任何既有类型、字段或命令语义。

- **动机**：在 SSH 远程开发机上将 Claude Code 提升为一等内置远端 Agent，支持测试连接自动探测 `claude --version`、在编辑主机中指定远端 `claude` 命令路径并在设置页展示独立远程 Claude Code 卡片与远端登录引导。
- **追加字段（`braid-protocol` → `@braid/protocol-ts`）**：
  - `SshHostConfig` 末尾追加可选可空字段 `claudeCommand?: string | null`（Rust `claude_command: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`，存量 JSON 缺失时反序列化为 `None`）。
  - `SshTestResult` 末尾追加可选可空字段 `claudeVersion?: string | null`（Rust `claude_version: Option<String>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`）。
- **影响的工作包**：WP-109、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`、`braid-git`、`braid-core`、`braid-provider-claude`、桌面端 `state.rs` 及前端设置/Mock/UI。均为向后兼容追加。

## v1.37 · 2026-12-21 · WP-110 跨 Agent 独立代码审阅（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/review.rs`（不触碰 `ipc.rs` 与 `events.rs`），为跨 Agent 独立代码审阅工作流提供 DTO 与桌面 IPC 命令；零 SQLite 表结构迁移、零新增第三方依赖，与既有契约完全向后兼容。

- **动机**：支持从任意非归档、非自由聊天（scratch）且存在改动或 Git 仓库的源任务一键发起由同主机 Codex（或其他就绪审阅 Agent）执行的独立只读代码审阅，复用源任务工作目录且不中断、不污染源任务事件；审阅完成后在前端勾选/编辑审阅意见一键回传源任务修复（运行中自动写入草稿绝不强打断）。
- **新增 DTO（`crates/braid-protocol/src/review.rs` → `@braid/protocol-ts`）**：
  - `IndependentReviewScope`（`"uncommitted" | "baseBranch"`，缺省 `"uncommitted"`）
  - `StartIndependentReviewInput { sourceTaskId, reviewerProvider?, model?, effort?, scope, baseBranch?, focusNote? }`
- **新增 IPC Command**：
  - `task_start_independent_review(input: StartIndependentReviewInput) -> Task`（TS：`taskStartIndependentReview`）
- **影响的工作包**：WP-110、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `review.rs` 与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/review.rs`）与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）、`features/changes` 及 `i18n`。均为向后兼容追加。

## v1.38 · 2026-12-21 · WP-113 跨 Agent 上下文交接增强（兼容追加）

依据 `02-architecture.md` 第 10 节流程，在 `crates/braid-protocol/src/ipc.rs` 定义结构化交接分节类型 `HandoffSections` 并在 `HandoffPreview` 末尾追加可选可空字段 `sections`；零新增 IPC 命令、零 SQLite 表结构迁移、零新增第三方依赖，`HandoffPreview.summary` 与 `HandoffTaskInput` 保持 100% 向后兼容。

- **动机**：多轮复杂会话跨 Agent 转交时，用户中途纠偏与 `TurnSteered` 约束、最近 5 轮问答、最近一次测试结果、未决问题与工具清单易在传统单回复摘要中丢失；结构化分节支持前端按需勾选、注入用户固定上下文、实时重拼正文与估算 Token 预算，并导出为可复用 Markdown 开发说明。
- **新增 / 追加 DTO（`crates/braid-protocol/src/ipc.rs` → `@braid/protocol-ts`）**：
  - 新增 `HandoffSections { goal?, userConstraints, recentTurns, plan?, diff?, latestTestResult?, openIssues, toolHistory? }`（全部 `camelCase` 序列化，缺省安全反序列化）。
  - `HandoffPreview` 末尾追加可选可空字段 `sections?: HandoffSections | null`（Rust `sections: Option<HandoffSections>`，`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`）。
- **影响的工作包**：WP-113、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（`handoff.rs`）、前端 `lib/ipc/mock.ts`、`stores/pinned-context.ts`、`features/handoff`、`features/conversation/ConversationView.tsx` 及 `i18n`。均为向后兼容追加。

## v1.39 · 2026-12-21 · WP-114 原生 CLI 一键接续与安全互斥保护（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/cli_resume.rs`（不触碰 `ipc.rs` 与 `events.rs`），为各内置 Agent（本地与 SSH 远端）提供安全的原生 CLI 恢复命令查询、会话句柄互斥释放与系统终端拉起命令；零 SQLite 表结构迁移、零新增第三方依赖，与既有契约完全向后兼容。

- **动机**：支持从 Braid 任务一键切换回 Codex、Claude Code、OpenCode、Pi、Kimi Code、Antigravity (agy) 及对应 SSH 远端的原生交互式 CLI，并在切换前强制拦截运行中/待审批任务且释放 Braid 侧活跃 Provider 会话句柄防止双进程并发写坏历史，完成后一键复用 `task_sync_external` 同步回 Braid。
- **新增 DTO（`crates/braid-protocol/src/cli_resume.rs` → `@braid/protocol-ts`）**：
  - `TaskCliResumeInfo { supported, providerSessionId?, commandLine?, argv, cwd, isRemote, canSyncBack, unsupportedReason? }`
- **新增 IPC Commands**：
  - `task_cli_resume_info(taskId: TaskId) -> TaskCliResumeInfo`（TS：`taskCliResumeInfo`，纯查询，不释放句柄）
  - `task_detach_for_cli(taskId: TaskId) -> TaskCliResumeInfo`（TS：`taskDetachForCli`，校验非运行态/审批态后释放 Braid 活跃会话句柄再返回恢复信息）
  - `task_open_in_external_terminal(taskId: TaskId) -> ()`（TS：`taskOpenInExternalTerminal`，先执行互斥释放再安全拉起平台系统终端执行原生恢复命令）
- **影响的工作包**：WP-114、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `cli_resume.rs`、`session.rs` 辅助断开与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/cli_resume.rs`）与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）、`features/terminal`、`features/sidebar/TaskRow`、`features/conversation/ConversationHeader` 及 `i18n`。均为向后兼容追加。

## v1.40 · 2026-12-21 · WP-116 Agent 能力可视化（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/capabilities.rs`（不触碰 `ipc.rs` 与 `events.rs`），为多 Agent 的 Skills、MCP Servers 连接态与 Slash Commands 只读能力清单提供统一 DTO 与桌面 IPC 命令；零 SQLite 迁移、零新增外部依赖，与既有契约完全向后兼容。

- **动机**：在右侧 `InfoPanel` 可视化当前会话 Agent 的 Skills、MCP Servers（含工具数与失败原因）及可用 Slash Commands，并配合 `/` 补全按「已收藏 / 技能 / 项目与扩展 / 内置」分组排序；严禁读取任何外部凭据、MCP token 或环境变量密钥，未开放 MCP 查询的 Agent 诚实标记 `supportsMcpInspection = false`。
- **新增 DTO（`crates/braid-protocol/src/capabilities.rs` → `@braid/protocol-ts`）**：
  - `SkillItem { name, description?, source?, enabled, inputHint? }`
  - `McpServerStatus`（`"connected" | "failed" | "disconnected" | "unknown"`）
  - `McpServerItem { name, status, toolCount?, error? }`
  - `CommandCategory`（`"builtin" | "project" | "skill" | "extension" | "template"`）
  - `ProviderInventory { providerId, skills, mcpServers, commands, supportsMcpInspection, fetchedAt }`
- **新增 IPC Command**：
  - `provider_inventory(providerId: ProviderId, workspaceId?: WorkspaceId | null) -> ProviderInventory`（TS：`providerInventory`）
- **影响的工作包**：WP-116、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `inventory.rs`、`Provider::inventory` 默认方法与 `core.rs` 薄代理）、`braid-provider-codex`（接入 `mcpServerStatus/list` + `skills/list`）、`braid-provider-claude`（解析缓存 `system:init` 的 `mcp_servers` 与命令）、Tauri 桌面宿主（`commands/inventory.rs`）与前端 `lib/ipc`、`features/{changes,composer}` 及 `i18n`。均为向后兼容追加。

## v1.41 · 2026-12-21 · WP-117 多 Agent 对比自动验收、盲评与失败返工（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/compare_verify.rs`（不触碰 `ipc.rs` 与 `events.rs`），为多 Agent 对比工作区的只读指标聚合、受控 `braid.json` `scripts.check` 统一验收与持久化缓存提供 DTO 与桌面 IPC 命令；零 SQLite 表结构迁移、零新增第三方依赖，与既有契约完全向后兼容。

- **动机**：在多 Agent 对比中直接汇总各候选耗时、改动文件/增删行、Token 消耗与项目 `braid.json` `scripts.check` 的编译/单测/Lint 验收结果，支撑可排序验收对比矩阵、盲评模式与失败候选一键返工，同时严守单命令文法校验、无配置/SSH/运行中候选诚实降级与人工最终采纳权。
- **新增 DTO（`crates/braid-protocol/src/compare_verify.rs` → `@braid/protocol-ts`）**：
  - `CompareCandidateCheckStatus`（`"notRun" | "running" | "passed" | "failed" | "skipped" | "unsupported"`）
  - `CompareCandidateMetrics { taskId, provider, model?, label, position, taskStatus, durationMs?, filesChanged, additions, deletions, totalTokens, checkStatus, checkExitCode?, checkDurationMs?, checkCommand?, checkSummary?, checkLogTail?, testsPassed?, testsTotal?, lintWarnings?, skipReason? }`
  - `CompareVerificationReport { comparisonId, workspaceId, checkCommand?, generatedAt, candidates }`
- **新增 IPC Commands**：
  - `compare_verification_summary(comparisonId: ComparisonId) -> CompareVerificationReport`（TS：`compareVerificationSummary`，纯只读汇总，不执行任何外部脚本）
  - `compare_run_verification(comparisonId: ComparisonId, candidateTaskIds?: TaskId[] | null) -> CompareVerificationReport`（TS：`compareRunVerification`，用户显式触发后复用 `project_config` 校验并执行 `braid.json` `scripts.check`，解析测试/Lint 摘要并持久化结果）
- **影响的工作包**：WP-117、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `compare_verify.rs` 与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/compare_verify.rs`）与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）、`features/compare` 及 `i18n`。均为向后兼容追加。

## v1.42 · 2026-12-21 · WP-118 跨 Agent 协作模板（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/workflow.rs`（不触碰 `ipc.rs` 与 `events.rs`），为 4 套内置跨 Agent 协作模板（实现→审阅→修复、规划→实现→测试、双 Agent 独立分析→第三 Agent 汇总、开发→持续审阅）提供结构化编排 DTO 与桌面 IPC 命令；零 SQLite 迁移、零新增外部依赖，与既有契约完全向后兼容。

- **动机**：将高频多 Agent 协作固化为可复用的人工可控阶段流，首阶段自动启动（含并行双 Agent 阶段），后续阶段与复审均由用户显式推进，自动汇总上游任务结论与最新 Diff 上下文驱动下游任务，上游运行中返回 `CONFLICT` 严禁后台无人值守循环，删除编排记录不误删关联任务历史。
- **新增 DTO（`crates/braid-protocol/src/workflow.rs` → `@braid/protocol-ts`）**：
  - `WorkflowTemplateKind`（`"implementReviewFix" | "planImplementTest" | "dualAnalyzeSynthesize" | "devContinuousReview"`）
  - `WorkflowRunStatus`（`"active" | "completed" | "failed"`）
  - `WorkflowStageStatus`（`"pending" | "running" | "completed" | "failed"`）
  - `WorkflowStageSpec { id, role, title, provider, model?, effort?, dependsOn, parallelGroup?, promptTemplate }`
  - `WorkflowStageState { spec, status, taskId?, startedAt?, completedAt?, summaryExcerpt?, error?, runCount }`
  - `WorkflowRun { id, template, title, workspaceId, goal, status, stages, createdAt, updatedAt }`
  - `CreateWorkflowRunInput { template, title?, workspaceId, goal, stages, approvalPolicy? }`
  - `AdvanceWorkflowStageInput { workflowId, stageId, customPrompt? }`
- **新增 IPC Commands**：
  - `workflow_list() -> WorkflowRun[]`（TS：`workflowList`）
  - `workflow_create(input: CreateWorkflowRunInput) -> WorkflowRun`（TS：`workflowCreate`）
  - `workflow_advance(input: AdvanceWorkflowStageInput) -> WorkflowRun`（TS：`workflowAdvance`）
  - `workflow_delete(workflowId: string) -> ()`（TS：`workflowDelete`）
- **影响的工作包**：WP-118、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `workflow.rs` 与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/workflow.rs`）与前端 `lib/ipc`（`types.ts`、`tauri.ts`、`mock.ts`）、`stores/{workflows.ts, ui.ts}`、`app/AppShell.tsx`、`features/workflows/**` 及 `i18n`。均为向后兼容追加。

## v1.43 · 2026-12-21 · WP-120 Agent 使用质量统计与基于实绩的任务推荐（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/telemetry.rs`（不触碰 `ipc.rs` 与 `events.rs`），为本地只读 Agent 质量统计与基于实绩的任务推荐提供 DTO 与只读 IPC 命令；零 SQLite 表结构迁移、零新增第三方依赖、零后台轮询，与既有契约完全向后兼容。

- **动机**：基于本地 SQLite 既有 `tasks` / `turns` / `events` / `comparisons` / `comparison_tasks` 与本地缓存周期记录，客观统计各 Agent 的首响中位数、轮次完成耗时、失败率、平均纠偏次数（含 `TurnSteered`）、多 Agent 对比采纳率、首次测试通过率与上下文压缩频率 7 项指标，并按确定性本地任务类型归类；样本量 `< 3` 强制标记 `lowConfidence = true` 绝不误导用户，并在新建任务页对高置信度项目推荐提供可一键选用、可关闭的克制提示条。
- **新增 DTO（`crates/braid-protocol/src/telemetry.rs` → `@braid/protocol-ts`）**：
  - `TaskCategoryTag`（`"all" | "rust" | "frontend" | "backend" | "docs" | "general"`，缺省 `"all"`）
  - `AgentQualityQuery { workspaceId?, days?, category? }`
  - `AgentQualityMetric { provider, sampleTasks, sampleTurns, lowConfidence, medianFirstResponseMs?, medianTurnDurationMs?, taskFailureRate, avgCorrectionTurns, compareAdoptionRate?, compareSampleCount, firstPassCheckRate?, checkSampleCount, compactionRate }`
  - `AgentRecommendation { provider, category, workspaceScoped, sampleTasks, lowConfidence, headlineMetric, headlineValue, reason, quotaHealthy? }`
  - `CategoryQualitySummary { category, totalTasks, metrics, topProvider? }`
  - `AgentQualityReport { generatedAt, windowDays, workspaceId?, category, totalTasks, metrics, categoryBreakdown, recommendation? }`
- **新增 IPC Command**：
  - `agent_quality_report(query: AgentQualityQuery) -> AgentQualityReport`（TS：`agentQualityReport`，只读，严禁触发后台 CLI/网络轮询）
- **影响的工作包**：WP-120、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-store`（仅追加只读查询 `analytics.rs`）、`braid-core`（独立模块 `telemetry.rs` 与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/telemetry.rs`）与前端 `lib/ipc`、`features/usage`、`features/composer/{AgentRecommendationBanner.tsx, NewTaskView.tsx}` 及 `i18n`。均为向后兼容追加。

## v1.44 · 2026-12-21 · WP-121 自定义皮肤包引擎、本地安装/导出与全链路渲染（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/skins.rs`（不触碰 `ipc.rs` 与 `events.rs`），为声明式便携皮肤包（`.braid-skin` ZIP / `.braid-theme.json` / 目录）、安全验包安装/导出/卸载、受控资产读取、内置 5 套精选预设及皮肤偏好持久化提供 DTO 与桌面 IPC 命令；零 SQLite 表结构迁移（偏好持久化在独立 KV key `"skin_settings"`），不修改任何既有类型或命令语义。

- **动机**：支持明暗双变体与单极性 `tokens.css` 语义覆写、整窗/侧栏/对话区自定义背景图与毛玻璃/遮罩、自定义 `.woff2`/`.ttf`/`.otf` `@font-face`、自定义 SVG/PNG/WebP 图标插槽（`SkinIconSlot`）、Shiki/xterm/CodeMirror 全链路主题联动及默认关闭的受控 `custom.css`；严禁皮肤包包含或执行 JS/HTML，强制防 Zip-Slip/symlink/压缩炸弹、SVG 强清洗、Token 白名单与 CSS 外链拦截，并提供标题栏「恢复默认皮肤」与 `BRAID_SAFE_SKIN=1` 启动自救兜底。
- **新增 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinIconSlot`（19 个核心图标插槽：`appLogo`、`nav*`、`provider*`、`composerSend`、`emptyStateEmblem`）
  - `SkinBackgroundFit`（`"cover" | "contain" | "tile"`）、`SkinBackgroundLayer`、`SkinBackgroundConfig`
  - `SkinCodeTheme`、`SkinFontFace`、`SkinVariants`、`SkinManifest`（`schemaVersion: 1`）
  - `SkinPolarity`（`"dual" | "dark" | "light"`）、`SkinContrastWarning`、`SkinSummary`、`SkinDetail`
  - `SkinSettings { activeSkinId, allowCustomCss, registryUrls, safeMode }`（`allowCustomCss` 默认 `false`）
  - `SkinAssetInput`、`SaveCustomSkinInput`、`SkinAssetData`
- **新增 IPC Commands**：
  - `skin_list() -> SkinSummary[]`（TS：`skinList`）
  - `skin_get(skinId: string) -> SkinDetail`（TS：`skinGet`）
  - `skin_settings_get() -> SkinSettings` / `skin_settings_set(settings: SkinSettings) -> SkinSettings`（TS：`skinSettingsGet` / `skinSettingsSet`）
  - `skin_install_from_path(path: string) -> SkinSummary`（TS：`skinInstallFromPath`）
  - `skin_install_from_json(json: string) -> SkinSummary`（TS：`skinInstallFromJson`）
  - `skin_save_custom(input: SaveCustomSkinInput) -> SkinSummary`（TS：`skinSaveCustom`，供 WP-122 皮肤工坊直接复用）
  - `skin_export(skinId: string, destPath: string) -> string`（TS：`skinExport`）
  - `skin_delete(skinId: string) -> ()`（TS：`skinDelete`）
  - `skin_read_asset(skinId: string, relativePath: string) -> SkinAssetData`（TS：`skinReadAsset`）
  - `skin_open_dir() -> ()`（TS：`skinOpenDir`）
- **影响的工作包**：WP-121（及下游 WP-122 皮肤工坊与商店）、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `skins.rs` 与 `core.rs` 代理）、Tauri 桌面宿主（`commands/skins.rs`、`state.rs`）与前端 `lib/ipc`、`stores/skins.ts`、`features/skins/**`、`styles/tokens.css`、`app/{AppShell.tsx, Titlebar.tsx}`、`features/settings/AppearanceSection.tsx`、`features/terminal/xterm.ts`、`components/markdown/{Markdown.tsx, highlight.ts}`、`components/ui/status.tsx` 及 `i18n`。均为向后兼容追加。

## v1.45 · 2026-12-21 · WP-122 可视化皮肤工坊与在线社区皮肤商店（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/skin_store.rs`（不触碰 `ipc.rs` 与 `events.rs`），为静态社区皮肤商店源管理、按需目录拉取与 SHA-256 强制校验安装提供 DTO 与 4 个桌面 IPC 命令；零 SQLite 表结构迁移（源配置持久化于独立 KV key `"skin_registry_sources"` 并同步 `SkinSettings.registryUrls`），零新增外部依赖，严禁后台静默轮询。

- **动机**：在 WP-121 皮肤包引擎之上补齐「可视化皮肤工坊（Theme Studio）」与「在线社区皮肤商店」；商店支持官方静态 GitHub `registry.json` 与自定义 `https://` 静态源管理，仅在用户切入「发现皮肤」或手动点击「刷新」时请求；下载链接与重定向强制限制 `https://`、索引 `<= 2 MiB`、皮肤包流式下载 `<= 25 MiB`、强制校验 64 位 SHA-256 摘要并在不匹配时立即拒绝且清理临时文件，通过后无缝复用 `BraidCore::skin_install_archive_bytes` 完成验包、SVG 清洗与 CSS 校验安全落盘。
- **新增 DTO（`crates/braid-protocol/src/skin_store.rs` → `@braid/protocol-ts`）**：
  - `SkinRegistrySource { id, name, url, enabled, builtin }`
  - `RemoteSkinEntry { id, name, author?, version, description?, tags, previewSwatches, previewImageUrl?, downloadUrl, sha256, sizeBytes?, minAppVersion?, registryId, installedVersion?, updateAvailable }`
  - `SkinRegistrySourceError { sourceId, sourceName, url, message }`
  - `SkinRegistryCatalog { fetchedAt, sources, entries, errors }`
- **新增 IPC Commands**：
  - `skin_registry_list_sources() -> SkinRegistrySource[]`（TS：`skinRegistryListSources`）
  - `skin_registry_save_sources(sources: SkinRegistrySource[]) -> SkinRegistrySource[]`（TS：`skinRegistrySaveSources`）
  - `skin_registry_fetch(sourceId?: string | null) -> SkinRegistryCatalog`（TS：`skinRegistryFetch`）
  - `skin_registry_install(registryId: string, skinId: string) -> SkinSummary`（TS：`skinRegistryInstall`）
- **影响的工作包**：WP-122、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `skin_store.rs` 与 `core.rs` 代理）、Tauri 桌面宿主（`commands/skin_store.rs`、`commands/mod.rs`）与前端 `lib/ipc/{types,tauri,mock}.ts`、`features/skins/**` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.46 · 2026-12-21 · WP-123 SSH 远程会话本地文档自动上传与受控预览（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加 1 条桌面 IPC 命令，用于在 SSH 远程项目与 SSH 无项目自由会话发送前将本机选取/拖入的非图片文档流式上传至远端隔离目录，并放行远端该隔离目录的受控只读 `file_read` 预览；零 DTO 改动、零 SQLite 迁移、零新增第三方依赖，不修改或删除任何既有字段或命令语义。

- **动机**：在 SSH 远程会话中，用户通过 `+ → 添加文件` 或拖入本机文档时，远端 Agent 无法读取客户端本机路径；本变更通过既有 OpenSSH `stdin` 流式写入远端 `$HOME/.braid/attachments/<ulid>/<safe_filename>`（目录 `0700`、文件 `0600`，不污染远端 Git 工作区），并在发送前自动将 `source: "local"` 附件的 `FileRef.path` 改写为远端规范路径，同时保持 `@` 工作区补全引用的 `source: "workspace"` 路径原样不变。
- **新增 IPC Command**：
  - `ssh_upload_attachment(sshHostId: string, localPath: string) -> string`（TS：`sshUploadAttachment`，校验本机非符号链接/非目录/大小 `<= 20 MiB` 与安全路径后流式上传并返回远端规范绝对 POSIX 路径；Mock 返回 `/home/mock/.braid/attachments/mock/<basename>`）。
- **只读预览行为兼容扩展**：
  - `file_read` 在 SSH 远程任务上兼容放行当前主机 `$HOME/.braid/attachments/<ulid>/<file>` 常规附件的受控只读预览（拒绝 `..`、符号链接、隐藏文件与 `.ssh`/凭据路径，沿用既有 `2 MiB` 预览截断与二进制检测）。
- **影响的工作包**：WP-123、`braid-git`（`ssh.rs`）、`braid-core`（`core.rs`、`diff.rs`）、Tauri 桌面宿主（`commands/ssh.rs`、`commands/mod.rs`）与前端 `lib/ipc/{types,tauri,mock}.ts`、`features/composer/{prompt,attachments,PromptEditor,NewTaskView,ssh-attachments}.ts(x)`、`stores/queue.ts` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.47 · 2026-12-22 · 自定义跨 Agent 协作模板（兼容追加）

依据 `02-architecture.md` 第 10 节流程，仅在独立模块 `crates/braid-protocol/src/workflow.rs` 中向后兼容追加用户自定义跨 Agent 协作模板的 DTO、可选字段与 CRUD IPC 命令（不触碰 `ipc.rs` 与 `events.rs`，零 SQLite 表结构迁移，零新增第三方依赖）。

- **动机**：在 WP-118 既有 4 套内置协作模板基础上，允许用户自行创建、复制预设、编辑、删除与复用自定义多阶段协作模板（含阶段角色、显式只读保护开关、并行分组、DAG 前置依赖、默认 Agent/模型/思考强度及阶段提示词模板），并以快照方式启动自定义协作流水线。
- **扩展与新增 DTO（`crates/braid-protocol/src/workflow.rs` → `@braid/protocol-ts`）**：
  - `WorkflowTemplateKind` 末尾追加变体 `"custom"`（Rust `WorkflowTemplateKind::Custom`）
  - `WorkflowStageSpec` 末尾追加可选可空字段 `readOnly?: boolean | null`（显式控制阶段是否强制 `ApprovalPolicy::Ask`；缺省时沿用既有只读角色启发式规则）
  - `WorkflowRun` 与 `CreateWorkflowRunInput` 末尾均追加可选可空字段 `templateId?: string | null`、`templateName?: string | null`（记录启动来源模板快照名称，模板删改不影响历史流水线展示）
  - 新增 `CustomWorkflowStageTemplate`、`CustomWorkflowTemplate`、`SaveCustomWorkflowTemplateInput`
- **新增 IPC Commands**：
  - `workflow_template_list() -> CustomWorkflowTemplate[]`（TS：`workflowTemplateList`）
  - `workflow_template_save(input: SaveCustomWorkflowTemplateInput) -> CustomWorkflowTemplate`（TS：`workflowTemplateSave`，持久化于独立 KV key `"custom_workflow_templates"`，校验 DAG 无环、无自依赖、至少一个首阶段、阶段数 `1..=12`、模板上限 `50`）
  - `workflow_template_delete(templateId: string) -> ()`（TS：`workflowTemplateDelete`，仅移除模板定义，绝不删除历史流水线或关联任务）
- **影响范围**：`crates/braid-protocol/src/workflow.rs`、`packages/protocol-ts`、`crates/braid-core/src/{workflow.rs, core.rs}`、`apps/desktop/src-tauri/src/commands/{workflow.rs, mod.rs}` 与前端 `lib/ipc/{types,tauri,mock}.ts`、`stores/workflows.ts`、`features/workflows/**` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.48 · 2026-12-22 · WP-129 皮肤引擎进阶表达力（兼容追加）

依据 `02-architecture.md` 第 10 节流程，仅在独立模块 `crates/braid-protocol/src/skins.rs` 中向后兼容追加皮肤显式表达力 DTO 与可选字段（不触碰 `ipc.rs` 与 `events.rs`，零 SQLite 迁移，零新增 npm / Cargo 依赖）。

- **动机**：在 WP-121～WP-128 的声明式皮肤包引擎、可视化皮肤工坊与社区市场基础之上，以零皮肤 JS 执行、零脚本 GPU 合成和 `prefers-reduced-motion` / 窗口失焦自动暂停为安全红线，扩展会话运行动效、项目文件夹与左侧 Dock 栏样式、受控动态背景与 `.gif` 动图、已安装皮肤卡片背景缩略图以及社区商店大图预览能力。
- **扩展与新增 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinIconSlot` 末尾兼容追加 7 个变体：`"statusRunning"`、`"navThemeToggle"`、`"navQuota"`、`"folderClosed"`、`"folderOpen"`、`"folderRemote"`、`"folderScheduled"`（左侧 Dock 栏 10 槽位与 4 枚文件夹插槽全覆盖）。
  - 新增 `SkinRunningEffect`（`"spinner" | "pulse" | "orbit" | "wave" | "beam" | "sparkle"`）、`SkinFolderStyle`（`"default" | "tinted" | "badge" | "minimal"`）、`SkinDockStyle`（`"default" | "pill" | "indicator" | "glow" | "floating"`）与 `SkinEffectsConfig { runningEffect?, dockStyle?, folderStyle? }`。
  - `SkinManifest` 末尾追加可选可空字段 `effects?: SkinEffectsConfig | null`；旧版无 `effects` 的 `schemaVersion: 1` manifest 完全兼容。
  - 新增 `SkinBackgroundMotionKind`（`"none" | "aurora" | "particles" | "petals" | "grid" | "ripples"`）与 `SkinBackgroundMotion { kind, intensity?, speed? }`；`SkinBackgroundConfig` 末尾追加可选可空字段 `motion?: SkinBackgroundMotion | null`（Rust 校验 `intensity` `0.1..=1.0`、`speed` `0.25..=2.0`）。
  - `SkinSummary` 末尾追加可选可空字段 `previewAsset?: string | null`，由 Rust 按 `background.app.asset` → `background.conversation.asset` → `background.sidebar.asset` → 包内 `preview.{webp,png,jpg,jpeg,gif,svg}` 优先级自动填充。
- **安全与资产校验扩展（`crates/braid-core/src/skins.rs`）**：
  - 放行受控 `image/gif` 资产（单图仍 `<= 8 MiB`、总包体仍 `<= 25 MiB`），严格校验 `GIF87a` / `GIF89a` 文件头并拒绝伪造 `.gif`；图标插槽允许 `.svg` / `.png` / `.webp` / `.gif`。
  - 新增包内根级 `preview.{webp,png,jpg,jpeg,gif,svg}` 可选预览图校验与受限 `skin_read_asset` 读取（沿用路径穿越、symlink 与大小上限防护）。
- **影响范围**：`crates/braid-protocol/src/{skins.rs, bin/export-types.rs}`、`packages/protocol-ts`、`crates/braid-core/src/{skins.rs, skin_store.rs}`、前端 `stores/skins.ts`、`features/skins/**`、`features/sidebar/FolderIcons.tsx`、`components/ui/status.tsx`、`app/AppShell.tsx`、`i18n/{zh-CN,en}.ts` 及 `marketplace/**` 代表性样例。均为向后兼容追加，旧版客户端可继续安装与使用既有皮肤包。

## v1.49 · 2026-12-22 · WP-131 全 Agent 通用 `/btw` 旁路提问（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/side_question.rs`（不触碰 `ipc.rs` 与 `events.rs`，零 SQLite 表结构迁移，零新增依赖），在保持既有 `task_side_question(taskId, question) -> String` 100% 向后兼容的前提下，兼容追加全 Agent 双轨旁路提问 DTO 与桌面 IPC 命令 `task_side_question_v2`。

- **动机**：将 `/btw` 旁路提问从仅限 MiniMax 原生 `mcode/session/btw` 升级为全 Agent（Antigravity、Codex、Claude Code、OpenCode、Pi、Kimi、MiniMax、自定义 ACP 及 SSH 远程 Agent）通用能力；活跃且支持原生旁路的会话优先走原生通道，无原生能力、会话休眠断开或用户显式切换答疑 Agent/模型时无缝走隔离只读一次性临时会话（有界 `6,000` 字符上下文快照、强制 `ApprovalPolicy::Ask` 自动拒签审批、`90s` 超时与退出必 `shutdown()`），绝不阻塞主轮次或污染 SQLite 主会话历史。
- **新增 DTO（`crates/braid-protocol/src/side_question.rs` → `@braid/protocol-ts`）**：
  - `SideQuestionMode`（`"native" | "isolated"`）
  - `SideQuestionInput { taskId, question, provider?, model? }`
  - `SideQuestionResult { answer, mode, provider, model?, durationMs }`
- **新增 IPC Command**：
  - `task_side_question_v2(input: SideQuestionInput) -> SideQuestionResult`（TS：`taskSideQuestionV2`；保留 `task_side_question(taskId, question) -> String` 原样向后兼容）
- **影响的工作包**：WP-131、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `side_question.rs`、`session.rs` 只读辅助句柄、`core.rs` 薄代理）、Tauri 桌面宿主（`commands/side_question.rs`、`commands/mod.rs`）与前端 `lib/ipc/{types,tauri,mock}.ts`、`features/conversation/{SideQuestion.tsx, side-question.css, ConversationHeader.tsx}`、`features/composer/Composer.tsx` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.50 · 2026-12-22 · WP-132 跨 Agent 协作流与编排进阶（兼容追加）

依据 `02-architecture.md` 第 10 节流程，仅在独立模块 `crates/braid-protocol/src/workflow.rs` 与 `bin/export-types.rs` 中向后兼容追加跨 Agent 协作流进阶能力 DTO、可选字段与 3 个 IPC 命令（不触碰 `ipc.rs` 与 `events.rs`，零 SQLite 表结构迁移，零新增第三方依赖）。

- **动机**：支持自定义协作模板便携 JSON 导出与安全导入（复用 DAG 无环与上限校验并分配全新 ULID 绝不覆盖已有模板）；支持将单会话一键转入跨 Agent 协作流作为已完成的 Stage 1 复用成果且不重复提问；支持阶段级独立 Git Worktree 隔离开关（与只读保护联动）；支持人工显式触发阶段 `braid.json` `scripts.check` 自动验收，将结果持久化展示并自动注入下游阶段提示词。
- **扩展与新增 DTO（`crates/braid-protocol/src/workflow.rs` → `@braid/protocol-ts`）**：
  - `WorkflowStageSpec` 与 `CustomWorkflowStageTemplate` 末尾兼容追加可选可空字段 `useWorktree?: boolean | null`（写操作阶段可选启用独立 Git Worktree 隔离，只读阶段始终强制为 `false`）。
  - `WorkflowStageState` 末尾兼容追加可选可空字段 `checkPassed?: boolean | null` 与 `checkSummary?: string | null`（持久化保存显式阶段验收的通过状态与脱敏截断输出）。
  - `CreateWorkflowRunInput` 末尾兼容追加可选可空字段 `sourceTaskId?: TaskId | null`（校验源任务存在、未归档、非运行/非失败态且同工作区后，直接作为第一个首阶段已完成节点绑定复用，绝不重复发送首轮提示词）。
  - 新增 `PortableWorkflowTemplate { schemaVersion, kind, name, description, badge?, stages }`（便携 JSON 导出/导入信封，`schemaVersion: 1`、`kind: "braid-workflow-template"`，剥离本机私有 ID 与时间戳）。
- **新增 IPC Commands**：
  - `workflow_template_export(templateId: string) -> string`（TS：`workflowTemplateExport`，导出格式化便携 JSON，不含本机私有 ID）
  - `workflow_template_import(json: string) -> CustomWorkflowTemplate`（TS：`workflowTemplateImport`，校验格式、DAG 无环、阶段数 `1..=12` 与模板上限 `50`，分配新 ULID 保存绝不覆盖已有模板）
  - `workflow_run_stage_check(workflowId: string, stageId: string) -> WorkflowRun`（TS：`workflowRunStageCheck`，仅在用户显式触发时复用 `project_config` 安全执行当前阶段目录的 `braid.json` `scripts.check`，将通过状态与脱敏截断输出写入 `WorkflowStageState.{checkPassed, checkSummary}` 并在推进下游阶段时自动注入下游提示词）
- **影响的工作包**：WP-132、`crates/braid-protocol/src/{workflow.rs, bin/export-types.rs}`、`packages/protocol-ts`、`crates/braid-core/src/{workflow.rs, core.rs}`、`apps/desktop/src-tauri/src/commands/{workflow.rs, mod.rs}` 与前端 `lib/ipc/{types,tauri,mock}.ts`、`stores/workflows.ts`、`features/workflows/**`、`features/sidebar/TaskRow.tsx` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.51 · 2026-12-23 · WP-135 原生飘雪动态背景（兼容追加）

依据 `02-architecture.md` 第 10 节流程，仅在独立模块 `crates/braid-protocol/src/skins.rs` 中向后兼容追加一个枚举值（不触碰 `ipc.rs` / `events.rs`，零 SQLite 迁移，零新增依赖）。

- **动机**：既有 `particles` / `petals` 仅 10–14 个强调色粒子/花瓣，无法表现真实的冬季飘雪；新增原生零脚本 `snow` 动态背景，支持三层景深视差（远/中/近 59 片雪花）、线性下落 + 独立左右摇摆 + 整体风向偏移，强度同时控制密度与亮度，浅色主题自动加雪花描边，失焦暂停、`prefers-reduced-motion` 降级为静态雪景。
- **改动**：`SkinBackgroundMotionKind` 末尾追加 `Snow`（序列化 `"snow"`）；已运行 `pnpm gen:types` 同步 `packages/protocol-ts`（`SkinBackgroundMotionKind = ... | "snow"`）。`braid-core` 的 `intensity` / `speed` 范围校验与既有变体一致，无需改动。
- **兼容性**：旧版 manifest 全部照常解析；**旧版客户端（≤ v0.7.4）安装带 `"snow"` 的皮肤时会因未知枚举值被 serde 拒绝**（仅影响该皮肤安装，不影响其他功能）。
- **影响的工作包**：WP-135、`braid-protocol` / `@braid/protocol-ts`、前端 `features/skins/{SkinDynamicBackdrop.tsx, skins.css, SkinStudioDialog.tsx, SkinDiscoverPanel.tsx}`、`i18n/{zh-CN,en}.ts`、`scripts/build-skin-marketplace.mjs` 与官方市场 `winter-snow` 皮肤。

## v1.52 · 2026-12-23 · 项目运行特效与三层受控只读预览（兼容追加）

- **皮肤项目运行特效（`crates/braid-protocol/src/skins.rs`）**：新增 `SkinProjectRunningEffect`（`pulse` / `bar` / `shimmer` / `border` / `aurora` / `minimal`），`SkinEffectsConfig` 追加可选字段 `projectRunningEffect`，`SkinIconSlot` 追加 `FolderRunning`（`"folderRunning"`）。
- **三层受控文件预览作用域（`crates/braid-protocol/src/ipc.rs`）**：新增 `FileReadScope`（`workspace` / `artifact` / `otherWorkspace` / `transcriptExternal` / `explicitExternal`），`FileReadResult` 追加可选字段 `scope` 与 `workspaceName`；桌面端 Tauri 新增专用命令 `file_read_external`（不暴露至 `braid-server` 远控网关），`task_open_file` 追加可选参数 `allowExternal`。均为向后兼容追加，零 SQLite 迁移。

## v1.53 · 2026-12-23 · WP-139 AI Commit / PR 文案起草增强（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立协议模块 `crates/braid-protocol/src/git_draft.rs`（不触碰 `ipc.rs`、`events.rs`、`skins.rs`、`workflow.rs`、`side_question.rs`），为基于真实 Git Diff 与任务上下文的只读 Commit / PR 文案起草提供 DTO 与 1 个桌面 IPC 命令；零 SQLite 迁移、零新增 npm / Cargo 依赖。

- **动机**：在 WP-102 人工确认的 Commit / Push / Create PR 闭环之上补齐文案起草助手；`git_draft_generate` 严格只读（绝不执行 `git add` / `git commit` / `git push` / `gh pr create`），AI 轨采用隔离只读单轮临时会话（`ApprovalPolicy::Ask` 自动拒签工具审批、不写 SQLite 主会话历史、45 秒超时并始终 `shutdown()`），无可用 Provider、Mock/离线环境或 AI 失败时诚实回退本地确定性规则并返回 `mode: "heuristic"`；敏感凭据文件（`.env*` / `*.pem` / `*secret*` / `id_rsa*` 等）Diff 内容永不进入提示词；Diff 节选上限 16 KiB 并以 `truncatedDiff` 显式告知前端。
- **新增 DTO（`crates/braid-protocol/src/git_draft.rs` → `@braid/protocol-ts`）**：
  - `GitDraftKind`（`"commit" | "pr"`）
  - `GitDraftMode`（`"ai" | "heuristic"`）
  - `GitDraftInput { taskId, kind, provider?, model?, baseBranch?, language? }`
  - `GitDraftResult { kind, title, body, mode, provider?, model?, fileCount, truncatedDiff }`
- **新增 IPC Command**：
  - `git_draft_generate(input: GitDraftInput) -> GitDraftResult`（TS：`gitDraftGenerate`）
- **影响的工作包**：WP-139、协议层 `braid-protocol` / `@braid/protocol-ts`、`braid-core`（独立模块 `git_draft.rs` 与 `core.rs` 薄代理）、Tauri 桌面宿主（`commands/git_draft.rs`、`commands/mod.rs`）与前端 `lib/ipc/{types,tauri,mock}.ts`、`features/changes/{AiGitDraftDialog.tsx, ChangesPanel.tsx, changes.css}` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.54 · 2026-12-23 · WP-140 SSH 断网/休眠唤醒重连恢复与超大历史会话尾部分页（兼容追加）

依据 `02-architecture.md` 第 10 节流程，向后兼容追加 1 个响应 DTO 与 2 个桌面 IPC 命令，保留既有 `task_events(taskId, afterSeq, limit)` 与 `ssh_host_test` 100% 不变，零 SQLite 表结构迁移、零新增第三方依赖。

- **新增 DTO（`crates/braid-protocol/src/ipc.rs` → `@braid/protocol-ts`）**：
  - `TaskEventsTailPage { events: TaskEventEnvelope[], hasMore: boolean, earliestSeq: number | null }`：按 `seq` 升序返回尾部/向前一页事件，`hasMore` 表示更早历史仍未加载，`earliestSeq` 为本页最早序号（空页为 `null`）。
- **新增 IPC Commands**：
  - `task_events_tail(taskId: TaskId, beforeSeq?: number | null, limit?: number | null) -> TaskEventsTailPage`（TS：`taskEventsTail`；缺省 `limit = 250`，`beforeSeq` 为空时取最新 N 条，否则取严格早于 `beforeSeq` 的 N 条；数据库层基于 `(task_id, seq)` 索引倒序查询再翻转为升序，既有 `task_events(taskId, afterSeq, limit)` 保持原语义）。
  - `ssh_host_reconnect(hostId: string) -> SshTestResult`（TS：`sshHostReconnect`；清理陈旧的本地 SSH 连接状态并以 5 秒短超时轻探活后重新完整探测已保存主机，刷新相关远端 Provider 状态；不读写任何凭据文件）。
- **行为兼容增强**：远端 SSH Agent 进程因网络中断/休眠唤醒异常退出时，持久化可恢复的 `Notice` 并将任务从活动态安全回退 `Idle`（保留 `providerSessionId` 与全部历史），下次发送消息或点击「重连 SSH 主机」/「立即重连」时自动基于既有会话标识恢复。
- **影响的工作包**：WP-140、`braid-protocol` / `@braid/protocol-ts`、`braid-store`（`events.rs`）、`braid-git`（`ssh.rs`）、`braid-core`（`ssh.rs`、`session.rs`、`core.rs`、`event_bus.rs`）、Tauri 桌面宿主（`commands/{task,ssh,mod}.rs`）与前端 `lib/ipc/{types,tauri,mock}.ts`、`stores/transcript.ts`、`features/conversation/{ConversationView,LoadEarlierBar,SshReconnectBar}.tsx` / `conversation.css` 及 `i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.55 · 2026-12-23 · WP-142 皮肤场景锚点微动效与静音循环视频壁纸（兼容追加）

依据 `02-architecture.md` 第 10 节流程，仅在独立协议模块 `crates/braid-protocol/src/skins.rs` 与 `bin/export-types.rs` 中向后兼容追加场景锚点微动效与视频壁纸封面字段（绝不触碰 `ipc.rs` / `events.rs` / `workflow.rs` / `side_question.rs` / `git_draft.rs`；零 SQLite 迁移、零新增依赖）。

- **动机**：支持声明式像素锁定场景微动效（炉火灯笼摇曳、烟囱炊烟、星芒闪烁、月晕呼吸光、灯塔光束、水面波光）在任意窗口缩放比例下精准锚定 `cover` 壁纸对应像素，同时受控放行静音循环本地视频壁纸（`.webm` / `.mp4`）与静态封面图，并严格落实失焦暂停与 `prefers-reduced-motion` 降级护栏。
- **新增与扩展 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - 新增 `SkinSceneEffectKind`（`"flicker" | "smoke" | "twinkle" | "glow" | "beam" | "shimmer"`）。
  - 新增 `SkinSceneEffect { kind, x, y, size?, color?, intensity?, speed?, angleDeg? }`（`x`/`y` 为 `0.0..=1.0` 原图归一化坐标，`size` `0.01..=0.5`，`intensity` `0.1..=1.0`，`speed` `0.25..=2.0`，`angleDeg` `-180..=180`，`color` 仅允许安全十六进制色值）。
  - `SkinBackgroundConfig` 末尾追加可选字段 `sceneEffects?: SkinSceneEffect[]`（上限 24 个，缺省空列表）与 `sceneAspectRatio?: number | null`（原图宽高比，前端同时支持从加载壁纸 `naturalWidth / naturalHeight` 自动兜底）。
  - `SkinBackgroundLayer` 末尾追加可选可空字段 `posterAsset?: string | null`（视频加载前或减少动态效果时显示的静态光栅封面图，并同步纳入 `SkinSummary.previewAsset` 优先级）。
- **安全与前向兼容校验（`crates/braid-core/src/skins.rs`）**：
  - `background.{app,sidebar,conversation}.asset` 扩展放行本地 `.webm`（严格校验 EBML 头 `\x1A\x45\xDF\xA3`）与 `.mp4`（严格校验 ISO BMFF `ftyp` 盒字节 `4..8 == b"ftyp"`），单个视频 `<= 15 MiB`、总皮肤包保持 `<= 25 MiB`，严禁外链与流媒体清单。
  - 清单前向兼容预处理器对未知未来 `sceneEffects[].kind` 记录 `tracing::warn!` 并优雅跳过，同时严格拦截越界坐标、非法颜色、数量超限与伪造视频文件头。
- **影响的工作包**：WP-142、`crates/braid-protocol/src/{skins.rs, bin/export-types.rs}`、`packages/protocol-ts`、`crates/braid-core/src/{skins.rs, skin_store.rs}`、前端 `stores/skins.ts`、`features/skins/**`、`i18n/{zh-CN,en}.ts`、`scripts/build-skin-marketplace.mjs` 与官方市场 5 套活场景皮肤。均为向后兼容追加。

## v1.56 · 2026-12-24 · 尾部历史分页完整轮次索引（兼容追加）

依据 `02-architecture.md` 第 10 节流程，在 `TaskEventsTailPage` 末尾追加可选可空字段 `turnSummaries`，不修改任何既有命令签名或事件格式，零 SQLite 表结构迁移、零新增第三方依赖。

- **动机**：超大历史会话启用尾部 250 事件分页后，单轮带多次工具调用的流式回复可能包含上百条事件，导致左侧快速定位时间轴在首次打开时仅能看到最近 2–5 个圆点，历史日期胶囊缺失。首次尾部拉取（`before_seq == None`）同步返回全量轻量化轮次索引（仅含 `seq`、`turnId`、`ts`、单行截断文本预览与 `hasImage` 标志，不传输任何 Base64 图片字节），既保留尾部分页首屏秒开与低内存优势，又让时间轴立即展示全部历史日期与轮次，点击任意未加载轮次时自动按需补齐并精准跳转。
- **新增与扩展 DTO（`crates/braid-protocol/src/ipc.rs` → `@braid/protocol-ts`）**：
  - 新增 `TaskTurnSummary { seq: number, turnId: TurnId, ts: number, preview: string, hasImage: boolean }`。
  - `TaskEventsTailPage` 末尾追加可选可空字段 `turnSummaries?: TaskTurnSummary[] | null`（仅首次拉取填充，向前翻页省略）。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-store`（`events.rs`）、前端 `lib/ipc/mock.ts`、`stores/transcript.ts`、`features/conversation/{turn-timeline.ts, ConversationView.tsx}`。均为向后兼容追加。

## v1.57 · 2026-12-24 · 项目「主目录 + 附加目录」多根工作区（兼容追加）

依据 `02-architecture.md` 第 10 节流程，在 `Workspace` 与 `WorkspacePatch` 末尾向后兼容追加可选字段 `additionalPaths`，不修改任何既有命令签名或主目录 `path` 语义，零 SQLite 表结构迁移（持久化于既有 `workspaces.settings_json`）、零新增第三方依赖。

- **动机**：支持单项目以「1 个只读主目录 + 0~N 个可自由增删的同端附加目录」方式关联多个本地或同一 SSH 主机目录，同步打通编辑项目弹窗增删管理、Agent 启动透传（`agy`/`claude` `--add-dir`、`codex` `workspaceWrite.writableRoots`）、一级工作区只读预览作用域、`@` 文件引用检索与右侧文件面板目录浏览。
- **扩展 DTO（`crates/braid-protocol/src/{entities.rs, ipc.rs}` → `@braid/protocol-ts`）**：
  - `Workspace` 末尾追加可选字段 `additionalPaths?: string[]`（Rust：`additional_paths: Vec<String>`，`#[serde(default, skip_serializing_if = "Vec::is_empty")]`）。
  - `WorkspacePatch` 末尾追加可选可空字段 `additionalPaths?: string[] | null`（Rust：`additional_paths: Option<Vec<String>>`；省略或 `null` 表示保持不变，`[]` 表示清空所有附加目录，非空数组表示替换为经校验去重后的同端目录列表）。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-store`（`workspaces.rs`）、`braid-core`（`workspace.rs`、`support.rs`、`diff.rs`、`provider.rs`、`session.rs`、`side_question.rs`）、`braid-provider-{agy,claude,codex}` 与前端 `lib/ipc/mock.ts`、`features/sidebar/{WorkspaceRowMenu.tsx, RemoteDirPickerDialog.tsx}`、`features/changes/FilesPanel.tsx`、`styles/shell.css`、`i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.58 · 2026-12-28 · 输入框可调节磨砂玻璃、皮肤样式与动态效果（兼容追加）

依据 `02-architecture.md` 第 10 节流程，在 `SkinBackgroundConfig` 与 `SkinEffectsConfig` 末尾向后兼容追加可选字段并新增 `SkinComposerStyle` / `SkinComposerEffect` 枚举，不修改任何既有命令签名，零 SQLite 表结构迁移、零新增第三方依赖。

- **动机**：带壁纸与毛玻璃面板的皮肤下，主输入框卡片 `.prompt-editor` 原本保持实心不透明底色且无法由皮肤声明样式或动效。通过新增可调节磨砂玻璃参数与声明式零脚本样式/动效字段，允许皮肤作者和用户在外观页微调卡片与皮肤工坊中自由定制输入框的通透度、模糊度、外观风格与纯 GPU 动效（旧版皮肤无需重新打包即可在玻璃皮肤下自动获得柔和磨砂效果，未知未来枚举沿用 WP-136 前向兼容优雅降级）。
- **新增与扩展 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinBackgroundConfig` 追加可选可空字段 `composerOpacity?: number | null`（`0.25..=1.0`）与 `composerBlurPx?: number | null`（`0.0..=24.0`）。
  - 新增 `SkinComposerStyle`（`default | glass | pill | minimal | bordered | floating`）与 `SkinComposerEffect`（`none | glow | borderFlow | shimmer | aurora | pulse`）。
  - `SkinEffectsConfig` 追加可选可空字段 `composerStyle?: SkinComposerStyle | null` 与 `composerEffect?: SkinComposerEffect | null`。
- **安全与前向兼容校验（`crates/braid-core/src/skins.rs`）**：
  - 校验 `background.composerOpacity`（`0.25..=1.0`）与 `background.composerBlurPx`（`0.0..=24.0`），并将二者纳入 `has_background_config` 判定。
  - 清单前向兼容预处理器对未知未来 `effects.composerStyle` / `effects.composerEffect` 记录 `tracing::warn!` 并自动降级为默认。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-core/src/skins.rs`、前端 `styles/tokens.css`、`stores/{skin-overrides.ts, skins.ts}`、`features/skins/{runtime.ts, SkinDisplayTuningCard.tsx, SkinStudioDialog.tsx, skins.css}`、`features/composer/PromptEditor.tsx`、`i18n/{zh-CN,en}.ts` 与官方市场 5 套代表性皮肤升级。均为向后兼容追加。

## v1.59 · 2026-12-28 · WP-147 实时水族馆（兼容追加）

- 动机是让皮肤使用客户端实时模拟的游鱼与水母，避免固定时长视频反复播放。
- `SkinBackgroundMotionKind` 追加 `aquarium`，沿用 `background.motion.intensity` 和 `speed` 的范围与默认值。客户端内置绘制逻辑，市场包仍只提供声明式配置和静态素材。已有枚举、IPC、持久化结构不变。旧客户端按 WP-136 前向兼容策略去掉未知 motion，保留背景图。
- 影响范围为 Rust 协议、生成的 TypeScript、皮肤工坊、客户端背景渲染及 WP-146 官方市场包和 mock 目录。

## v1.60 · 2026-12-28 · WP-150 实时风车叶片（兼容追加）

- 动机：海风磨坊把风车叶片预先编码进 30 fps 视频。刚体旋转在高刷新率屏幕上会出现步进，掉帧时叶尖每次跳动更明显。
- `SkinBackgroundMotionKind` 追加 `windmill`。客户端内置叶片、轮毂和墙面投影，按 `background.app` 的 `fit`、`position` 与 `sceneAspectRatio` 对齐壁纸，由合成器按屏幕刷新率旋转。`speed` 沿用 `0.25..=2.0`，`intensity` 不使用。已有枚举、IPC、持久化结构不变。
- 旧客户端按 WP-136 前向兼容策略去掉未知 motion。海风磨坊 2.0.0 的视频不含叶片，因此市场最低版本设为 0.8.7。
- 影响范围：Rust 协议、生成的 TypeScript、皮肤工坊、客户端背景渲染、市场构建脚本、海风磨坊市场包和 mock 目录。

## v1.61 · 2026-12-29 · 内置 Agent `/login`、`/logout` 与认证状态（兼容追加）

依据 `02-architecture.md` 第 10 节流程，新增独立的 `provider_auth.rs` 契约模块与 5 个认证 IPC 命令，不修改任何既有命令签名或实体字段，零 SQLite 迁移、零新增第三方依赖，全程严格遵守不读取/不存储 Agent 凭据文件的安全红线。

- **动机**：支持在设置页 Provider 卡片与对话输入框（`/login`、`/logout`）内直接完成内置 Agent（含 SSH 远端）的登录、退出登录与账号切换，并在界面呈现非敏感认证来源标签（如 ChatGPT 订阅 / Claude 订阅 / 第三方网关）。
- **新增 DTO（`crates/braid-protocol/src/provider_auth.rs` → `@braid/protocol-ts`）**：
  - `ProviderAuthMode`（`native | terminal | unsupported`）
  - `ProviderAuthInfo`（`providerId`、`supportsLogin`、`supportsLogout`、`loginMode`、`isRemote`、`loginCommand`、`logoutCommand?`、`authSource?`、`requiresTarget`、`targetSuggestions`）
  - `ProviderAuthLoginMethod`（`default | browser | deviceCode | terminal`）
  - `ProviderAuthLoginStartResult`（`oAuth | deviceCode | pty | completed`）
  - `ProviderAuthLoginEvent`（`output | exited | completed`）
  - `ProviderAuthLogoutResult`（`provider`、`output?`、`authSource?`）
- **新增 IPC Commands**：
  - `provider_auth_info(providerId) -> ProviderAuthInfo`
  - `provider_auth_login_start(providerId, method?, target?, cols?, rows?, onEvent) -> ProviderAuthLoginStartResult`
  - `provider_auth_login_cancel(sessionId) -> ()`
  - `provider_auth_logout(providerId, target?) -> ProviderAuthLogoutResult`
  - `provider_auth_open_external_terminal(providerId, target?) -> ()`
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-pty`、`braid-core`、`braid-provider-{codex,claude,agy,opencode,pi}`、`braid-acp`、`apps/desktop/src-tauri` 与前端 `lib/ipc`、`features/settings/{ProviderAuthDialog,ProvidersSection,provider-meta}`、`features/composer/{Composer,NewTaskView,auth-commands}`、`app/AppShell`。均为向后兼容追加。

## v1.62 · 2026-12-29 · Claude Code & Codex 第三方模型 / 兼容网关配置（兼容追加）

依据 `02-architecture.md` 第 10 节流程，向 `ProviderConfig` 追加非敏感的第三方端点配置结构与 4 个密钥链 / 连通性测试 IPC 命令。API Key 绝不落盘到 SQLite `braid.db` 或以明文经 IPC 返回，采用「系统原生 Keychain + 环境变量引用」双模式安全管理。

- **动机**：支持为 Claude Code 与 Codex（含 SSH 远端）配置多套第三方模型 / 兼容网关方案（DeepSeek、GLM、Kimi、MiniMax、OpenRouter、阿里云百炼、硅基流动、Ollama/LM Studio、自建网关等），支持一键在「官方账号」与「第三方网关」间无损切换、`/models` 连通性测试与模型自动拉取。
- **新增 / 追加 DTO（`crates/braid-protocol/src/provider_endpoints.rs`、`ipc.rs` → `@braid/protocol-ts`）**：
  - `ProviderConfig` 兼容追加可选字段 `activeEndpointId?: string | null` 与 `endpoints?: ProviderEndpointProfile[]`（存放在既有 `provider_configs.config_json`，零 SQLite 迁移）。
  - `ProviderEndpointKeySource`（`keychain | envVar | none`）
  - `ProviderEndpointAuthHeader`（`authToken | apiKey`）
  - `ProviderEndpointWireApi`（`responses`）
  - `ProviderEndpointModelMapping`（`sonnet?`、`opus?`、`haiku?`）
  - `ProviderEndpointProfile`（`id`、`name`、`preset?`、`baseUrl`、`keySource`、`envVarName?`、`authHeader`、`wireApi`、`defaultModel?`、`models`、`modelMapping?`、`disableNonessentialTraffic`）
  - `ProviderEndpointSecretStatus`（`endpointId`、`hasKeychainSecret`、`envVarPresent`）
  - `ProviderEndpointTestRequest`（`providerId`、`endpoint`、`apiKeyOverride?`）
  - `ProviderEndpointTestResult`（`ok`、`latencyMs`、`statusCode?`、`models`、`message`）
- **新增 IPC Commands**：
  - `provider_endpoint_secret_set(providerId, endpointId, secret) -> ProviderEndpointSecretStatus`
  - `provider_endpoint_secret_delete(providerId, endpointId) -> ProviderEndpointSecretStatus`
  - `provider_endpoint_secret_status(providerId, endpointIds?) -> ProviderEndpointSecretStatus[]`
  - `provider_endpoint_test(request: ProviderEndpointTestRequest) -> ProviderEndpointTestResult`
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-core`（新增 `keyring` 依赖与 `provider_endpoints` 模块）、`braid-provider-claude`、`braid-provider-codex`、`apps/desktop/src-tauri` 与前端 `lib/ipc`、`features/settings/{ProviderEndpointsPanel,endpoint-presets,ProvidersSection,provider-meta,settings.css}`、`i18n/{zh-CN,en}.ts`。均为向后兼容追加。

## v1.63 · 2026-12-29 · 皮肤动效解耦第 1 层：安全 `effects.css`、SVG 声明式动画与全状态图标槽（兼容追加）

依据 `02-architecture.md` 第 10 节流程，兼容追加皮肤包默认生效的安全动效样式层与完整会话状态图标槽，让皮肤作者无需修改主程序代码即可自定义会话状态动画、项目运行动效、输入框动效与动态 SVG 状态图标。

- **动机**：此前修改皮肤的会话状态动画必须改动主程序 `skins.css` 或新增 Rust 枚举，且 SVG 清洗器会移除 `<animate*>` 标签、`TaskRow` 也不渲染自定义状态图标槽，导致皮肤与主程序强耦合。
- **新增 / 追加 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinIconSlot` 兼容追加 5 个状态槽位：`statusIdle`、`statusStarting`、`statusApproval`、`statusFailed`、`statusUnread`（与既有 `statusRunning` 组成完整会话状态集合）。
  - `SkinManifest` 兼容追加可选字段 `effectsCssPath?: string | null`（默认约定 `"effects.css"`）。
  - `SkinSummary` 兼容追加可选字段 `hasEffectsCss?: boolean`。
  - `SkinDetail` 与 `SaveCustomSkinInput` 兼容追加可选字段 `effectsCss?: string | null`。
- **安全与运行时约束**：
  - `effects.css` 由 Rust（`validate_effects_css`）与前端（`sanitizeAndRewriteEffectsCss`）双层强校验：上限 64 KiB，仅允许 `@keyframes`、安全 `@media`、公开皮肤语义钩子选择器白名单与纯视觉/动效属性白名单（禁止外部协议、`position: fixed/sticky`、`display: none`、非空 `content`、`pointer-events` 劫持等），默认自动生效（安全模式下禁用），且不影响既有 `custom.css` 的显式授权开关语义。
  - Rust `sanitize_svg` 与前端 `parseSafeSvgElement` 同步放行纯视觉 `<animate>` / `<animateTransform>` / `<animateMotion>` / `<mpath>`（严格校验 `attributeName` 视觉白名单与 `#id` 局部锚点）及安全动画 `<style>`，继续严禁 `<script>`、`on*`、`<foreignObject>` 与外部 URL。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-core/src/skins.rs`、`apps/desktop/src/features/skins/{contrast.ts,runtime.ts,presets.ts,SkinStudioDialog.tsx,SkinsSection.tsx,skins.css}`、`apps/desktop/src/components/ui/status.tsx`、`apps/desktop/src/features/sidebar/TaskRow.tsx`、`apps/desktop/src/lib/ipc/mock.ts`、`apps/desktop/src/i18n/{zh-CN,en}.ts` 与作者指南 [skin-effects-guide.md](../../docs/skin-effects-guide.md)。均为向后兼容追加。

## v1.64 · 2026-12-29 · 皮肤动效解耦第 2 层：声明式 GPU 图层动画 DSL（`background.sceneLayers`）（兼容追加）

依据 `02-architecture.md` 第 10 节流程，向 `SkinBackgroundConfig` 兼容追加通用声明式图层动画字段 `sceneLayers`，让风车旋转叶片/投影、摆动灯笼、漂浮云雾、摇曳小船、环绕萤火与运行态加速联动全部以纯 JSON + 静态图片/SVG 表达，无需为单个皮肤在主程序内硬编码动画枚举或 Canvas 代码。

- **动机**：既有 `background.motion.kind`（如 `windmill`）把具体皮肤的几何坐标与绘制逻辑写死在主程序内，每新增一种场景动态图层都需修改客户端并发版。
- **新增 / 追加 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinSceneLayerMotionKind`（`none | rotate | sway | bob | drift | orbit | pulse`）
  - `SkinSceneLayerBlendMode`（`normal | screen | multiply | overlay | softLight | lighten | darken`）
  - `SkinSceneLayerReducedMotion`（`freeze | hide`）
  - `SkinSceneLayerTheme`（`dark | light`）
  - `SkinSceneLayerMotion`（`kind`、`periodMs?`、`phase?`、`restDeg?`、`direction?`、`amplitudeDeg?`、`amplitudeX?`、`amplitudeY?`、`scaleMin?`、`scaleMax?`、`opacityMin?`、`opacityMax?`、`runningSpeedMultiplier?`、`runningBoostPerTask?`、`syncGroup?`、`reducedMotion?`）
  - `SkinSceneLayer`（`id?`、`asset`、`x`、`y`、`width`、`height?`、`originX?`、`originY?`、`opacity?`、`blendMode?`、`blurPx?`、`zIndex?`、`clipPolygon?`、`theme?`、`motion?`）
  - `SkinBackgroundConfig` 兼容追加 `sceneLayers?: SkinSceneLayer[]`（上限 24 个图层，单图层裁剪多边形上限 24 顶点）。
- **安全与运行时约束**：
  - 零脚本执行；每个 `asset` 均强制校验位于包内 `assets/` 且为光栅图片或已清洗 SVG；坐标、尺寸、模糊、混合模式、速度倍率与多边形顶点均在 Rust 与前端双端范围校验。
  - 前向兼容：未知的未来 `motion.kind` / `blendMode` / `reducedMotion` / `theme` 枚举值在解析 manifest 时安全跳过该图层并记录告警，不阻断安装。
  - 运行时基于 Web Animations API 在 GPU 合成器驱动，自动按 `computeCoverLayout` 锁定壁纸像素坐标，支持 `syncGroup` 零漂移同步、按运行中会话数实时调速、窗口失焦暂停与 `prefers-reduced-motion: reduce` 降级。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-core/src/skins.rs`、`apps/desktop/src/features/skins/{scene-layers.ts,SceneLayersStage.tsx,SkinDynamicBackdrop.tsx,runtime.ts,presets.ts,SkinStudioDialog.tsx,skins.css}`、`apps/desktop/src/i18n/{zh-CN,en}.ts` 与 [skin-effects-guide.md](../../docs/skin-effects-guide.md)。均为向后兼容追加。

## v1.65 · 2026-12-29 · 皮肤动效解耦第 3 层：零权限沙箱 `<iframe>` 程序化场景（`background.sceneSandbox`）（兼容追加）

依据 `02-architecture.md` 第 10 节流程，向 `SkinBackgroundConfig`、`SkinSummary`、`SkinDetail` 与 `SaveCustomSkinInput` 兼容追加零权限沙箱程序化场景配置与单文件 HTML 载荷，让水族馆鱼群/水母/海龟、粒子系统、鼠标交互波纹或 WebGL 着色器背景能够 100% 封装在皮肤包内迭代，无需改动 Braid 主程序。

- **动机**：此前像珊瑚水族箱这类复杂程序化 Canvas 背景只能把绘制代码（`aquarium.ts`、`reef-*.ts`）写死在客户端内；而直接放开宿主脚本会破坏桌面端安全边界。
- **新增 / 追加 DTO（`crates/braid-protocol/src/skins.rs` → `@braid/protocol-ts`）**：
  - `SkinSceneSandbox`（`entry`、`fpsCap?`、`speed?`、`intensity?`、`pointer?`、`reducedMotion?`）
  - `SkinBackgroundConfig` 兼容追加 `sceneSandbox?: SkinSceneSandbox | null`
  - `SkinSummary` 兼容追加 `hasSceneSandbox?: boolean`
  - `SkinDetail` 与 `SaveCustomSkinInput` 兼容追加 `sceneHtml?: string | null`
- **安全与隔离约束**：
  - 包结构限制：仅当 `manifest.background.sceneSandbox.entry` 显式声明时，才放行该路径下的单个自包含 UTF-8 `.html` 文件（必须位于 `scene/` 目录内、≤ 256 KiB）；包内其余任何 `.html` / `.js` 文件继续一律拒绝；静态校验额外拦截 `<base>`、`<meta http-equiv="refresh">`、外链/协议加载属性与 `__TAURI__` 探针。
  - 运行时强沙箱：仅在 `<iframe sandbox="allow-scripts">`（**不授予 `allow-same-origin`、`allow-forms`、`allow-popups`、`allow-top-navigation`、`allow-modals`、`allow-downloads`**）中以 `srcdoc` 渲染；Braid 在 `<head>` 最前强制注入不可绕过的 CSP `<meta>`（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none'`）与 `pointer-events: none`、`referrerPolicy="no-referrer"`、`tabIndex={-1}`。
  - 单向只读桥接：宿主仅通过 `postMessage` 单向推送非敏感视觉状态（`theme`、语义调色 token、`speed`/`intensity`/`fpsCap`、`paused`/`reducedMotion`/`focused`、整数 `runningCount`、节流归一化 `pointer`、`viewport`），绝不泄露工作区路径/会话标题/凭据，也不信任或执行来自沙箱的任何指令；安全模式（`BRAID_SAFE_SKIN=1`）下完全禁载。
- **影响范围**：`braid-protocol` / `@braid/protocol-ts`、`braid-core/src/{skin_sandbox.rs,skins.rs}`、`apps/desktop/src/features/skins/{scene-sandbox.ts,SkinSandboxBackdrop.tsx,SkinDynamicBackdrop.tsx,runtime.ts,presets.ts,SkinStudioDialog.tsx,SkinsSection.tsx,skins.css}`、`apps/desktop/src/lib/ipc/mock.ts`、`apps/desktop/src/stores/skins.ts`、`apps/desktop/src/i18n/{zh-CN,en}.ts` 与 [skin-effects-guide.md](../../docs/skin-effects-guide.md)。均为向后兼容追加。

## v1.66 · 2026-12-29 · WP-154 Braid Bots v0.9.0 核心领域契约、限额与 12 个桌面 IPC 命令（兼容追加）

依据 `02-architecture.md` 第 10 节流程与 [07-bots-design.md](../07-bots-design.md) §2–§6，新增独立协议模块 `crates/braid-protocol/src/bots.rs` 与生成物 `packages/protocol-ts/src/generated/**`（含同步常量 `botConstants.ts`），冻结 Braid Bots v0.9.0 的全部领域模型、状态机枚举、结构化原因码、UTF-8 字节与执行限额常量、共享 Fixtures 与 12 个桌面 IPC 命令。本变更纯向后兼容追加，不修改既有 `Task`、`TaskEvent`、`Settings`、`Workflow` 或 `braid-server` 远控网关线协议。

- **动机**：让存储层（WP-155）、记忆与计划校验层（WP-156）、工作区前端（WP-157）、托管 Task 执行层（WP-158）、核心调度与 Tauri 命令注册层（WP-159）以及壳层/待办聚合层（WP-160）从同一份冻结契约、TypeScript 绑定、固定样例与可重置内存 Mock 起步。
- **冻结常量（Rust `braid_protocol::BOT_*` 与 TS `BOT_LIMITS` / `BOT_PLAN_SCHEMA_VERSION` / `BOT_EMPTY_MEMORY_REVISION`）**：
  - 规模与配额：`maxWorkers` 默认 `3` / 上限 `4`；`maxParallel` 默认 `2` / 上限 `4`（且 `<= maxWorkers`）；`timeoutMinutes` 默认 `30`（`1..=240`）；`dailySteps` 默认 `20`（`1..=200`）；`dailyTokens` 可空（设置时 `>= 1`）；单 Bot `workers` 白名单最多 `16` 项；计划协议版本 `BOT_PLAN_SCHEMA_VERSION = 1`。
  - UTF-8 字节上限：记忆 `16 KiB`（`16384`）、计划 JSON 输入 `32 KiB`（`32768`）、单项提示 `4 KiB`（`4096`）、委托目标 `8 KiB`（`8192`）、步骤摘要 `2 KiB`（`2048`）、名称 `128 B`、职责 `2 KiB`、规则 `8 KiB`、目标键 `64 B`、计划项标题 `256 B`、幂等键 `requestId` `128 B`、错误说明 `2 KiB`。
  - 分页与空记忆修订号：`bot_run_list` 默认 `20` 条、上限 `100` 条（按 `(createdAt DESC, id DESC)` 游标分页）；空/缺失 `MEMORY.md` 统一修订号为 SHA-256 空串摘要 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。
- **新增类型别名与 DTO（`crates/braid-protocol/src/bots.rs` → `@braid/protocol-ts`）**：
  - 标识别名：`BotId`、`BotRunId`、`BotStepId`、`BotPlanItemId`（均为 ULID 字符串）。
  - 枚举：`BotAvatar`、`BotRunMode`（`answer | plan`）、`BotRunStatus`（`planning | awaitingPlan | executing | cancelling | reconciling | review | accepted | partial | failed | cancelled | interrupted`）、`BotStepKind`（`coordinator | worker`）、`BotStepStatus`（`reserved | preparing | running | waitingApproval | waitingQuestion | cancelling | reconciling | completed | incomplete | failed | cancelled | blocked | interrupted`）、`BotExecutionOutcome`（`succeeded | partial | failed | cancelled | interrupted`）、`BotUsageCompleteness`（`complete | partial | unknown`）、`BotVerificationStatus`（`unverified | passed | failed`）、`BotPendingKind`（`planConfirm | approval | question | reviewAccept | reconcile`）、`BotStopOutcome`（`cancelRequested | stopped | unverified`）、`BotReasonCode`、`BotAuditAction`。
  - 领域与摘要 DTO：`BotTarget`、`BotLimits`、`BotProfile`、`BotMemory`、`BotDailyQuotaUsage`、`BotPendingAction`、`BotSummary`（轻量列表摘要，含 `currentRun`、待处理类型/数量、`memoryRevision`、当日用量与完整性、活动 `taskId`、`workspaceMissing`，绝不含记忆正文）、`BotPlanDraft` / `BotPlanDraftItem`（严格 `deny_unknown_fields` 原始协调器计划线格式）、`BotPlanItem`、`BotPlan`、`BotStep`、`BotUsageSummary`、`BotResultItem`、`BotResult`（区分执行结果、用量完整性、关联 Task/Diff 与验收证据状态，与 `BotRun.acceptedAt` 分离）、`BotRunSummary`、`BotRun`、`BotRunCursor`、`BotRunPage`、`BotStopItem`、`BotStopReport`、`BotAuditEntry`。
  - 命令输入 DTO：`BotSaveInput`、`BotMemorySaveInput`、`BotRunStartInput`、`BotPlanConfirmItem`（严格 `deny_unknown_fields`）、`BotPlanConfirmInput`、`BotRunAcceptInput`。
- **新增桌面 IPC Commands（真实 Rust 注册由 WP-159 完成，本包冻结签名、TS 客户端与内存 Mock）**：
  - `bot_list(includeArchived?: boolean) -> BotSummary[]`（TS：`botList`）
  - `bot_get(botId: BotId) -> BotProfile`（TS：`botGet`）
  - `bot_save(input: BotSaveInput) -> BotProfile`（TS：`botSave`）
  - `bot_memory_get(botId: BotId) -> BotMemory`（TS：`botMemoryGet`）
  - `bot_memory_save(input: BotMemorySaveInput) -> BotMemory`（TS：`botMemorySave`）
  - `bot_run_start(input: BotRunStartInput) -> BotRun`（TS：`botRunStart`）
  - `bot_run_list(botId: BotId, cursor?: BotRunCursor | null, limit?: number | null) -> BotRunPage`（TS：`botRunList`）
  - `bot_run_get(runId: BotRunId) -> BotRun`（TS：`botRunGet`）
  - `bot_plan_confirm(input: BotPlanConfirmInput) -> BotRun`（TS：`botPlanConfirm`）
  - `bot_run_cancel(runId: BotRunId) -> BotRun`（TS：`botRunCancel`）
  - `bot_stop_all() -> BotStopReport`（TS：`botStopAll`）
  - `bot_run_accept(input: BotRunAcceptInput) -> BotRun`（TS：`botRunAccept`）
- **影响的工作包**：WP-154（协议、生成物、Fixtures、IPC 客户端与 Mock）、WP-155（存储与迁移）、WP-156（记忆与计划校验）、WP-157（工作区 UI）、WP-158（托管执行）、WP-159（核心调度与 Tauri 命令注册）、WP-160（导航与统一待办）、WP-161（联调验收）。均为向后兼容追加。

## v1.67 · 2026-12-29 · WP-162A Braid Bots `reconciling` 人工核实解除占槽契约 `bot_run_reconcile`（兼容追加）

依据 `02-architecture.md` 第 10 节流程，向 Braid Bots 协议模块（`crates/braid-protocol/src/bots.rs`）兼容追加第 13 个桌面 IPC 命令 `bot_run_reconcile` 与配套输入 DTO，不修改或删除任何既有 `BotReasonCode`、`BotAuditAction`、`BotRun` 字段或 SQLite 表结构（直接复用既有 `BotAuditAction::RunReconciled` / `RunInterrupted` 与 `BotReasonCode::StopUnverified` / `InterruptedOnRestart` / `UserCancelled`）。

- **动机**：修复 v0.9.0 审核缺陷 BUG-04——当 SSH 断线或取消超时导致 Run 进入 `reconciling`（待核实占槽）后，重复取消与重启均无法退出 `reconciling` 解除占槽，需提供显式的「重新核实（`reprobe`）」与「人工确认已停止（`confirmStopped`）」受控退出通道。
- **新增 DTO 与状态机辅助（`crates/braid-protocol/src/bots.rs` → `@braid/protocol-ts`）**：
  - `BotReconcileAction`（`#[serde(rename_all = "camelCase")]`）：`"reprobe"`（重新探测实时会话/持久化事件，若已停则自动结算释放执行槽）| `"confirmStopped"`（用户人工确认远端/子进程已停止，强制结算 `reconciling` 步骤并转入 `interrupted` / `partial` / `review` 释放执行槽，记录脱敏审计）。
  - `BotRunReconcileInput`（`#[serde(rename_all = "camelCase")]`）：`{ runId: BotRunId, expectedRevision: number, action: BotReconcileAction }`。
  - `BotRunStatus::can_reconcile(self) -> bool`：仅当状态为 `BotRunStatus::Reconciling` 时返回 `true`。
- **新增桌面 IPC Command（第 13 个 Bot 命令；真实 Rust/Tauri 命令实现由 WP-163 完成，本包冻结协议、TS 绑定、前端 IPC 客户端与内存 Mock）**：
  - `bot_run_reconcile(input: BotRunReconcileInput) -> BotRun`（TS：`botRunReconcile`）
- **影响的工作包**：WP-162A（契约 `v1.67`、TS 生成物、IPC 客户端与异步状态流转 Mock）、WP-162（前端 Store / 核实操作 UI 与异步状态同步修复）、WP-163（Rust 后端 `bot_run_reconcile` 实现与 Tauri 注册）、WP-165（E2E 与联调回归测试）。均为向后兼容追加。
