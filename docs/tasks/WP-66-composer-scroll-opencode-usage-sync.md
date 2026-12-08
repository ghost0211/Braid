# WP-66 体验痛点精修（显式文件引用、外部文件拖拽、Files 面板路径与打开方式、无延迟发送、未读计数修正、OpenCode 实时上下文与导入会话双向同步）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-C（M3-B 合并后单包精修） |
| 类型 | Rust + 前端 |
| 依赖 | WP-41、WP-42、WP-43、WP-56、WP-63、WP-64 |
| 契约变更 | 契约 v1.14 兼容追加：`task_sync_external(taskId) -> Task`、`task_open_file(taskId, path?, target: FileOpenTarget) -> ()`、`attachment_read_image(path) -> AttachmentImageData`（零破坏变更） |
| 新增依赖 | 无（全部复用现有 workspace / npm 依赖） |
| 分支 | `wp/66-composer-scroll-opencode-usage-sync` |
| Worktree | `d:\proj\Braid-wp66` |

## 目标

一次性彻底修复 `v0.1.0-alpha.5` 实机高频使用中发现的八项体验痛点（含已核实根因的 `@scope/pkg` 误解析、非工作区文件拖拽报错、Files 面板路径折行与系统默认打不开文件、新建切页卡顿与空闲闪排队、未读计数虚报、OpenCode 长轮次上下文滞后、导入会话双向不同步）。

## 负责范围

### 契约与桥接（v1.14 兼容追加）
- `crates/braid-protocol/src/{ipc.rs, lib.rs, bin/export-types.rs}`
- `packages/protocol-ts/src/generated/**`（通过 `pnpm gen:types` 生成）
- `docs/contracts/CHANGELOG.md`（追加 `v1.14`）
- `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
- `apps/desktop/src-tauri/tauri.conf.json`（开启 `dragDropEnabled: true`）
- `apps/desktop/src-tauri/src/{state.rs, commands/mod.rs, commands/task.rs, commands/workspace.rs}`（以及新建或归并的 `attachment_read_image` / `task_open_file` / `task_sync_external` 命令；同步更新 `state.rs` 窗口配置单测）

### Rust 核心与 Provider
- `crates/braid-core/src/{core.rs, session.rs, workspace.rs, support.rs}` 及对应单测/集成测试
- `crates/braid-provider-opencode/{Cargo.toml, src/**}`（运行中只读轮询本地 `opencode.db` 实时刷新 `ContextUpdated`；可复用 `Cargo.lock` 已锁定的 `rusqlite = { version = "=0.32.1", features = ["bundled"] }`，不引入任何新外部 crate）

### 前端交互与展示
- `apps/desktop/src/features/composer/{prompt.ts, prompt.test.ts, attachments.ts, PromptEditor.tsx, Composer.tsx, NewTaskView.tsx, queue.ts, queue.test.ts, composer.test.tsx, composer.css}`
- `apps/desktop/src/features/onboarding/{OnboardingView.tsx, OnboardingView.test.tsx}`（适配原生目录拖拽并保留 Web mock 回退）
- `apps/desktop/src/features/conversation/{ConversationView.tsx, ConversationView.test.ts, ConversationView.test.tsx, ConversationHeader.tsx, conversation-header.css}`
- `apps/desktop/src/features/changes/{FilesPanel.tsx, ChangesPanel.tsx, ReviewView.tsx, changes.css, panels.test.tsx}`
- `apps/desktop/src/features/usage/{ContextWindowRing.tsx, usage.test.tsx}`
- `apps/desktop/src/stores/transcript.ts`（如有同步重载辅助需求）

### 红线（不得修改）
- 不得修改 `docs/STATUS.md`；
- 不得新增任何外部 Cargo / npm 依赖；
- 不得在 `apps/desktop/src-tauri/capabilities/main.json` 放开 `fs:*`、`shell:*` 或 `opener:allow-open-path`（`capabilities_follow_least_privilege_without_shell_or_fs` 单测强制保护）；
- 不得修改 `crates/braid-pty/**`、`apps/desktop/src/features/{terminal/**, handoff/**, artifacts/**}`。

## 八项需求与落地方案

### 1. 显式 `@` 文件引用（修复中文括号截断与 `@scope/pkg` 误抠）
- **根因**：
  - 文件名含中文括号与空格（如 `浦东数据稽核功能调整设计1207（精简版） .docx`）时，插入到正文的未加引号 `@...` 在 `）` 处被正则截断，附件少掉 `）` 且 `）` 留在正文；
  - `findFileMentions` 对正文里所有裸 `@xxx` 无差别提取并剥离，连 `@xterm/xterm`、`@braid/protocol-ts` 等 npm 作用域包名也被抠空正文变成假的文件附件标签。
- **方案**：
  - 彻底取消对正文裸 `@xxx` 的无差别正则提取；
  - 在 `PromptEditor` 中通过 `@` 下拉选中文件时，直接调用 `appendAttachments([fileAttachment(option.path, attachmentRoot)])` 挂入显式 `draft.files`，同时只删除触发词 `@query`，不在正文塞入裸 `@path` 文本；
  - `+` 按钮选择文件与拖入文件共用同一 `draft.files` 芯片列表；正文内用户手打的 `@xterm/xterm`、中文括号、邮箱地址原样保留。

### 2. 任意本地文件原生拖拽仅引用路径（工作区内外 & 自由聊天）
- **根因**：`apps/desktop/src-tauri/tauri.conf.json` 设置了 `"dragDropEnabled": false`，WebView2 的 HTML5 拖拽不暴露本地绝对路径，前端 `droppedFilePath` 只能拿文件名去工作区搜索反查，导致拖入工作区外文件（如 `Downloads\yjk-client\appconfig-102.zip`）或自由聊天拖入文件时报错 `无法唯一定位 xxx，请用 @ 选择工作区文件`。已核查所有四个 Provider 对 `ContentBlock::FileRef` 本来就只传路径不读内容，且前端无其他内部 HTML5 拖拽依赖。
- **方案**：
  - 将 `apps/desktop/src-tauri/tauri.conf.json` 的 `dragDropEnabled` 设为 `true`，并同步更新 `apps/desktop/src-tauri/src/state.rs` 的窗口配置单测；
  - 新增受限 Tauri 命令 `attachment_read_image(path: String) -> AttachmentImageData { name, mimeType, dataBase64 }`：仅允许常见图片扩展名（`png/jpg/jpeg/webp/gif/bmp`）且体积 ≤ 10 MiB，用于将从资源管理器拖入的本地图片转为缩略图与 `ContentBlock::Image`，严禁读取非图片文件；
  - 前端新增轻量的原生拖放路由（基于 `@tauri-apps/api/webview` 的 `getCurrentWebview().onDragDropEvent`，注意 Tauri 2 Windows 传回物理像素坐标，需按 `window.devicePixelRatio` 换算后与目标元素 `getBoundingClientRect()` 匹配，同时保留浏览器 mock 环境的 HTML5 `drop` 回退）：
    - 拖入 `PromptEditor` / 会话内容区（含自由聊天、新建任务页、已有任务页）：
      - 非图片文件（无论是否在工作区内、含中文与空格路径）：直接用 OS 真实路径生成 `draft.files` 附件芯片（工作区内归一化为相对路径，工作区外保留完整绝对路径），发送时仅以 `ContentBlock::FileRef { path }` 带入上下文，绝不读取文件内容；
      - 图片文件：调用 `api.attachmentReadImage(path)` 挂入 `draft.images` 显示 48×48 缩略图（若当前 Provider 不支持图片给出清晰提示）；
    - 拖入 `OnboardingView` 第 2 步拖放区：直接接收原生拖入的本地目录路径并触发添加工作区。

### 3. 修复 Files 面板长路径面包屑换行截断
- **根因**：`FilesPanel.tsx` 与 `changes.css` 中非叶子目录段未设 `white-space: nowrap`，分隔符 `/` 又嵌套在目录段内部，长路径在窄右侧面板里折成两行（`/` 在上、目录名截半在下），叶子文件名被直接裁出视口。
- **方案**：
  - 将 `.files-breadcrumb` 与所有路径段改为严格单行不换行布局（分隔符独立渲染且 `flex: none`）；
  - 当路径超宽时优先收缩或折叠中间目录段（如 `deliverables / … / 46_update_1207_audit_adjustments.sql` 或父段 `min-width: 0; overflow: hidden; text-overflow: ellipsis`），保证当前文件名始终清晰可读，悬停 `title` 显示完整路径；
  - 优化 `.files-toolbar` 右侧按钮布局（如「浏览」「在资源管理器中打开」「在编辑器打开」采用紧凑按钮或图标+tooltip），为路径面包屑留出足够可视宽度。

### 4. 修复 Files 面板「在编辑器打开」系统默认无反应，并新增「在资源管理器中打开」
- **根因（双重 bug）**：
  1. `FilesPanel.tsx`（及 `ChangesPanel.tsx`）点击「在编辑器打开」调的是 `workspaceOpenExternal(task.workspaceId, "editor")`，既没传当前选中的 `activePath`，也没使用 worktree 任务的实际目录 `task.cwd`；
  2. `crates/braid-core/src/workspace.rs` 的 `spawn_editor` 在设置选「系统默认」（`external_editor: None`）时硬编码回退为 `"code"`；若本机未装 VS Code 或不在 `PATH`，隐藏窗口执行 `cmd.exe /C code ...` 启动即返回 `Ok(())` 却静默失败，界面毫无反应。
- **方案**：
  - 契约 v1.14 新增 `FileOpenTarget = "editor" | "explorer"` 与 `task_open_file(taskId: TaskId, path: Option<String>, target: FileOpenTarget) -> ()`：
    - 后端基于 `task.cwd`（兼容 worktree 与普通任务；SSH 任务返回友好不支持提示）解析目标路径：传入 `path` 时经 `resolve_task_path` 安全校验（防越界、兼容中文与空格），未传时指向 `task.cwd`；
    - `target = "editor"`：
      - 目标为**具体文件**且 `settings.external_editor` 为 `None`（「系统默认」）：直接调用操作系统默认文件关联打开该文件（Windows 使用原生文件关联打开，如 Win32 `ShellExecuteW` / `explorer.exe <file>` 或在 Tauri 命令层调用 `app.opener().open_path`（仅后端受控调用，绝不放开前端 capability），确保 `.sql` 等文件唤起本机默认关联软件，不走会静默吞错的 `cmd /C code`）；
      - `settings.external_editor` 已配置：先校验可执行文件可解析（找不到返回清晰中文错误，不静默失败），以文件父目录（目标为文件时）或目录本身为 `current_dir` 启动编辑器并传入目标路径；
      - 目标为**目录**且 `external_editor` 为 `None`：优先尝试已安装编辑器或回退资源管理器/明确提示到设置中配置外部编辑器，绝不静默无反应；同步修复 `workspace_open_external` 的相同静默失败问题；
    - `target = "explorer"`：
      - 目标为**具体文件**：Windows 用 `Command::new("explorer.exe").raw_arg(format!("/select,\"{}\"", abs_path.display()))` 直接打开所在目录并高亮选中该文件（完美兼容空格、中文与括号）；macOS 用 `open -R`；Linux 打开父目录；
      - 未传 `path`：打开 `task.cwd`。
  - 前端 `FilesPanel.tsx`（以及 `ChangesPanel.tsx` / `ReviewView.tsx` 选中文件时）：
    - 「在编辑器打开」改调 `api.taskOpenFile(task.id, activePath, "editor")`；
    - 新增「在资源管理器中打开」操作调用 `api.taskOpenFile(task.id, activePath, "explorer")`，失败时通过 `toast` 明确反馈。

### 5. 消除新建会话 1~2 秒切页延迟 & 空闲已有会话闪「排队中」
- **根因**：
  - `SessionManager::create_task` 同步等待子进程启动/握手、模型配置、Git 基线快照与首条 `prompt` 后才返回 `Task`，导致用户点击发送后页面卡顿 1~2 秒才切换进会话；
  - 已有空闲任务发送消息时，`Composer.tsx` 无论任务是否运行都先插入 `useQueueStore`，触发「排队中 (1) · 发送中…」卡片闪烁，而后端 `prompt` 在 `resume` 前也未先落库 `UserMessage`。
- **方案**：
  - `SessionManager::create_task` 完成校验、worktree 准备（如需）、落库 `Task`（状态 `Starting`）并立刻持久化首条 `TurnStarted` / `UserMessage`（如适用）后立即返回 `Task`；将 `start_session`、模型/档位配置、首轮 Git 基线快照与首条 `prompt` 派发放入后台 `tokio::spawn` 异步推进（失败时平滑广播 `TaskEvent::Error` 与 `TaskStatus::Failed`，并支持取消/关闭清理）；
  - `SessionManager::prompt` 对休眠/断开任务优先立即返回或在 `resume` 前确保 UI 无阻塞反馈；
  - 前端 `Composer.tsx` 与 `useQueueStore`：当任务当前空闲可直接发送（`canPrompt(task.status)`）且队列为空时，走轻量直发路径（展示发送中禁用态或乐观气泡，不再弹出「排队中」卡片）；仅当任务正在运行或待审批（或队列非空）时追加消息才展示真正的「排队中」列表。

### 6. 修复右下角「↓ 99+ 条新内容」虚报与自动跟随脱钩
- **根因**：`ConversationView.tsx` 用底层流式事件序号差 `lastSeq - unseenBase` 计算未读数（OpenCode 一轮产生 10,000+ 条 `reasoningDelta` / `toolCallUpdated` 全折叠在同一个步骤组行里，却把数字推成 `99+`），且当实际内容高度未超出滚动视口底部时浮钮仍残留。
- **方案**：
  - 未读计数改为统计真正新增的**可见渲染行（rows）**数量（或有新文本/消息条目增加），不再拿原始 `seq` 差值直接展示；
  - 在 `rows` 变化或尺寸变化时检查 `scrollHeight - scrollTop - clientHeight <= FOLLOW_THRESHOLD_PX`：只要内容未溢出视口底部或已贴底，自动恢复跟随并将未读数清零、隐藏「回到底部 / N 条新内容」按钮。

### 7. 补齐 OpenCode 长轮次进行中的实时上下文与 Token 统计
- **实测根因（已通过 WP-41 真实协议日志与 `opencode.db` 核实）**：
  - `opencode v2.4.5` 的 ACP 协议在**整轮执行期间完全不推送** `usage_update`，直到整轮 `end_turn` 前 1 毫秒才一次性推一条 `usage_update` 和 `PromptResult.usage`。因此跑长任务时第一轮全程空白、后续轮次全程停留在上一轮旧值；
  - 而 OpenCode 本地 SQLite（`~/.local/share/opencode/opencode.db`，WAL 模式）在**每一步模型调用结束时就实时落盘最新 `tokens`**（`input`、`output`、`reasoning`、`cache.read`、`cache.write`）。
- **方案**：
  - 在 `crates/braid-provider-opencode` 中，当某个会话有正在执行的轮次时，启动低频节流只读查询（每 5～8 秒，使用 `rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY` + 短 `busy_timeout`，仅在只读打开失败或表结构变化时静默降级跳过，绝不写入、绝不阻塞主流程、绝不读取凭据）：
    - 读取该 `provider_session_id` 最新一步 assistant 消息的 `tokens` 计算实时上下文占用（`used_tokens = input + cache.read + cache.write`），结合本会话已知 `context_window`（来自上一轮 `usage_update` 或常见模型映射/OpenCode 模型元数据）向 `EventSink` 发出 `TaskEvent::ContextUpdated`（相邻相同值去重）；
    - 整轮结束时仍以 ACP 原生 `usage_update` 与 `PromptResult.usage` 作为最终权威结算值；
  - 同时增强前端 `ContextWindowRing.tsx`：即使某个 Provider 暂未上报 `contextWindow` 上限，只要已有本轮或累计 token 统计，弹窗仍清晰展示累计输入、输出、思考与缓存命中率，不再误显示「开始对话后将显示本会话上下文占用」。

### 8. 支持导入会话与外部源端双向同步（Antigravity Desktop / CLI / Codex / OpenCode）
- **根因**：Braid 续聊导入会话（如 Antigravity 桌面版会话）时会写回桌面端同一底层存储，但 Braid 界面读的是本地 SQLite 的 `events` 表；用户在外部客户端继续聊的后续轮次不会自动回流 Braid。
- **方案**：
  - 契约 v1.14 新增 `task_sync_external(taskId: TaskId) -> Task`：
    - 校验任务存在 `provider_session_id` 且处于非运行态（运行中返回 `CONFLICT` 提示稍后同步），并确认对应 Provider 支持 `load_external_history`；
    - 调用对应 Provider 的 `load_external_history` 拉取外部源端最新完整历史，与本地 SQLite 已有轮次/消息做安全增量比对（保留本地 `task_id`、用户改过的标题、置顶、权限、工作区绑定与已有前序事件），仅追加外部新增的轮次事件（若外部发生分叉或本地早于外部且无法安全增量对齐，则明确按源端重建事件或提示，避免重复写入）；
    - 广播 `TaskUpdated` / 通知前端刷新该任务 transcript，返回最新 `Task`。
  - 前端在 `ConversationHeader.tsx` 的「更多」菜单中为存在 `providerSessionId` 且源端支持同步的导入/外部会话提供「同步源会话」按钮（显示同步中状态与结果 toast，如「已同步 2 条新消息」或「当前已是最新」）；打开处于 `Disconnected` / `Idle` 状态的导入会话时，支持轻量非阻塞自动检测同步（带冷却防抖，失败静默不打扰）。

## 验收标准

- [ ] `@` 下拉选含中文括号与空格的文件名（如 `浦东数据稽核功能调整设计1207（精简版） .docx`）时完整挂为文件附件芯片；正文手打 `@xterm/xterm` 等包名原样保留不被误抠。
- [ ] 从资源管理器拖入工作区外文件（含中文/空格路径，如 `appconfig-102.zip`）到普通任务输入框或自由聊天区，直接显示文件附件芯片并仅以 `ContentBlock::FileRef` 传路径，不再报错、绝不读文件内容；拖入本地图片显示 48×48 缩略图；Onboarding 第 2 步支持直接拖入本地目录。
- [ ] Files 面板预览深层长路径文件时，顶部路径严格单行不折行、不乱位，文件名始终清晰可见，悬停可看完整路径。
- [ ] 设置外部编辑器为「系统默认」时，在 Files 面板点击「在编辑器打开」可按系统默认关联打开当前文件（如 `.sql`），点击「在资源管理器中打开」可打开目录并高亮选中该文件（含中文/空格路径与 worktree 任务）；配置不存在的自定义编辑器时给出明确报错而非静默无反应。
- [ ] 新建任务点击发送后 <150ms 内进入会话页并立即看到首条消息；空闲已有会话发消息不再闪现「排队中」卡片；运行中追加消息仍正常进入排队列表。
- [ ] OpenCode / agy 高频流式步骤折叠时右下角不再虚报「99+ 条新内容」；内容未溢出视口时不显示回到底部按钮。
- [ ] OpenCode 运行多步骤长轮次期间，上下文环能在轮次未结束前实时刷新占用（且严格只读 `opencode.db`、不影响正常对话）；无窗口上限但有 token 统计的会话也正常展示 token 汇总。
- [ ] 导入的外部会话在源端新增轮次后，调用「同步源会话」可无重复地把最新轮次补齐到本地并继续续聊（含 Rust 集成测试覆盖增量追加与幂等去重）。
- [ ] `capabilities_follow_least_privilege_without_shell_or_fs` 单测仍通过（未放开 `fs:*` / `shell:*` / `opener:allow-open-path`），`window_config` 单测同步覆盖 `dragDropEnabled: true`。
- [ ] `pnpm check` 全绿，保存至少 4 张验收截图到 `docs/handoff/assets/wp66-*.png`（覆盖 `@` 显式芯片、Files 长路径单行+资源管理器按钮、空闲直发/未读浮钮、同步源会话与上下文弹窗），写 `docs/handoff/WP-66.md`。

## 交接

`docs/handoff/WP-66.md`。
