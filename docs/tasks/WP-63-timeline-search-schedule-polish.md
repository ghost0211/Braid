# WP-63 体验精修与高频遗留项（圆点间距、权限可切换、步骤图标、图/文附件、搜索定位、定时终态与引导跳过）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-A |
| 类型 | Rust + 前端 |
| 依赖 | WP-32、WP-36、WP-58、WP-59、WP-61、WP-62 |
| 契约变更 | v1.11 兼容追加：`TaskPatch` 末尾新增可选字段 `approval_policy: Option<ApprovalPolicy>`（零 SQLite 迁移） |
| 新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/63-timeline-search-schedule-polish` |
| Worktree | `d:\proj\Braid-wp63` |

## 目标

一次性收口用户实测反馈与既有 Backlog 中的七项高频体验问题，并与 WP-64（OpenCode）、WP-65（Pi Agent）保持严格文件隔离：

1. **对话快速跳转栏圆点间距收紧**：修复 WP-59 中圆点间距过大导致多轮对话纵向溢出并顶掉往日长条的问题，使密度贴近 Antigravity 桌面版。
2. **已有会话支持随时修改权限策略（`approvalPolicy`）**：修复新建会话以外场景中「帮我批准」变成静态纯文本无法切换的问题；允许在空闲/休眠/失败/取消态自由切换「帮我批准 / 自动编辑 / 全自动」，并让后端进程策略实时无缝生效。
3. **聚合步骤组外层图标不再因单步失败变红 X**：修复某一步工具执行失败就把整个「已执行 N 步」外层折叠条图标变成醒目红 X 的突兀展示；外层仅区分「运行中（旋转）/ 已结束（中性 Layers 图标）」，失败信息留在文字摘要与展开后的具体失败子行中。
4. **图片缩略图与非图片文件引用附件重构**：
   - 输入框顶部附件栏按 Antigravity 桌面版样式展示圆角图片小缩略图（右上角圆形 `×` 删除，点击可看大图）；
   - 对话记录中用户消息附带的图片在用户气泡正上方靠右显示圆角缩略图条（点击可打开大图预览灯箱），不再显示干巴巴的「图片附件」文字标签；
   - 非图片文件附件支持通过 `+ → 添加文件附件`（桌面端复用已授权 `plugin:dialog|open` 直接拿文件路径，绝不读文件内容进上下文）与工作区 `@` 引用 / 拖拽添加；在输入框与对话记录中展示清晰的文件附件卡片，底层只传 `ContentBlock::FileRef { path }` 路径引用，绝不把文件内容塞进上下文。
5. **全局搜索命中消息级定位（WP-32 遗留）**：在命令面板搜索消息并点击命中项时，复用 `SearchHit.seq` 自动滚动到目标消息行并给予短暂柔和定位高亮。
6. **定时任务运行历史异步终态追踪（WP-61 遗留）**：定时任务派发后保持 `running` 状态并监听任务事件总线，待真实 `TurnCompleted` 或终态失败/取消/断开时异步回写 `succeeded` / `failed` / `cancelled` 与实际 `finished_at`，同时清理应用重启遗留的卡死 `running` 记录。
7. **首次启动引导支持跳过添加工作区（WP-36 遗留）**：引导第 2 步提供「跳过，先自由对话」入口，零项目即可进入第 3 步并开始自由会话。

## 负责范围（严格隔离）

**可修改文件**：
- 契约层（v1.11 最小兼容追加）：
  - `crates/braid-protocol/src/ipc.rs`（仅在 `TaskPatch` 末尾追加可选 `approval_policy` 字段）
  - `packages/protocol-ts/src/generated/**`（运行 `pnpm gen:types` 同步生成）
  - `docs/contracts/CHANGELOG.md`（记录 v1.11 兼容变更）
- 后端存储与核心逻辑：
  - `crates/braid-store/src/tasks.rs`（`Tasks::update` 支持持久化 `approval_policy`）
  - `crates/braid-store/src/schedules.rs`（`attach_run_task`、`fail_stale_running_runs`）
  - `crates/braid-core/src/session.rs`（`SessionManager::update_task` 在修改 `approval_policy` 时做运行态检查与热会话无缝重启切策略）
  - `crates/braid-core/src/schedules.rs`
  - `crates/braid-core/src/core.rs`（仅限启动恢复遗留 `running` 定时记录与 `ScheduleRunner` 生命周期衔接）
- 前端输入区、附件与权限切换：
  - `apps/desktop/src/features/composer/Composer.tsx`
  - `apps/desktop/src/features/composer/PromptEditor.tsx`
  - `apps/desktop/src/features/composer/prompt.ts`
  - `apps/desktop/src/features/composer/attachments.ts`
  - `apps/desktop/src/features/composer/composer.css`
  - `apps/desktop/src/features/composer/*.test.ts*`
  - `apps/desktop/src/stores/drafts.ts`
  - `apps/desktop/src/lib/ipc/mock.ts`（仅在 `taskUpdate` 同步处理 `patch.approvalPolicy`，**不要改动 mock provider 列表**）
- 前端对话区（圆点间距、外层图标、用户图/文附件、搜索定位）：
  - `apps/desktop/src/features/conversation/conversation.css`
  - `apps/desktop/src/features/conversation/ConversationView.tsx`
  - `apps/desktop/src/features/conversation/TurnTimelineRail.test.tsx`
  - `apps/desktop/src/features/conversation/ConversationView.test.tsx`
- 全局搜索跳转：
  - `apps/desktop/src/stores/ui.ts`
  - `apps/desktop/src/features/palette/CommandPalette.tsx`
  - `apps/desktop/src/features/palette/CommandPalette.test.tsx`（可新增）
- 定时任务与引导：
  - `apps/desktop/src/features/schedules/SchedulesView.tsx`
  - `apps/desktop/src/features/schedules/*.test.tsx`
  - `apps/desktop/src/features/onboarding/OnboardingView.tsx`
  - `apps/desktop/src/features/onboarding/*.test.tsx`

**与 WP-64 / WP-65 的严格隔离红线（严禁修改）**：
- 严禁修改根 `Cargo.toml`、`Cargo.lock`、`apps/desktop/src-tauri/**`、`package.json`、`pnpm-lock.yaml`；
- 严禁修改 `crates/braid-acp/**`、`crates/braid-provider-*/**`；
- 严禁修改 `apps/desktop/src/styles/{tokens.css, ui.css}`、`apps/desktop/src/features/settings/**`、`apps/desktop/src/features/conversation/ConversationHeader.tsx`、`apps/desktop/src/features/import-sessions/**`；
- 严禁修改 `docs/STATUS.md`。

## 交付物与设计要求

### 1. 对话快速跳转圆点间距收紧

核对 `apps/desktop/src/features/conversation/conversation.css` 中 `.turn-timeline-track` 与 `.turn-timeline-node`：
- 当前 `.turn-timeline-track` 为 `gap: 3px`，`.turn-timeline-node` 为 `height: 15px`、`span` 为 `6px`，导致中心距 18px、纯空白间隔 12px。
- 调整为：
  - `.turn-timeline-track`：`gap: 0;`
  - `.turn-timeline-node`：`width: 16px; height: 9px;`（保持按钮上下热区连续无断层，鼠标顺滑滑过不丢 hover）
  - `.turn-timeline-node > span`：`width: 5px; height: 5px;`（中心距 9px，纯空白间隔 4px，贴近 Antigravity 桌面版）
  - `.turn-timeline-node[data-kind="dayPill"]`：`height: 16px;`
  - `.turn-timeline-node[data-kind="dayPill"] > span`：`width: 4px; height: 12px;`
- 确认深浅主题下悬浮预览卡片定位（`placePanel`）、键盘焦点轮廓与当前轮次高亮不受影响。

### 2. 已有会话支持随时修改权限策略（`approvalPolicy`）

- **契约与存储**：
  - `crates/braid-protocol/src/ipc.rs` 中给 `TaskPatch` 末尾追加：
    ```rust
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
    ```
  - 运行 `pnpm gen:types` 更新 `packages/protocol-ts`，并在 `docs/contracts/CHANGELOG.md` 登记 v1.11 兼容变更。
  - `crates/braid-store/src/tasks.rs` 的 `Tasks::update` 支持更新 `approval_policy` 列（同时把 `approval_policy` 纳入 `updated_at` 判空条件）。
- **核心运行态无缝切策略（关键）**：
  - 在 `crates/braid-core/src/session.rs` 的 `SessionManager::update_task` 中：
    - 当 `patch.approval_policy` 为 `Some(new_policy)` 且与任务当前 `approval_policy` 不同时：
      - 若任务当前正在执行（`Starting` / `Running` / `AwaitingApproval`），返回清晰错误（如 `"任务运行中暂不可修改权限策略，请等待当前轮次结束或停止后再切换"`）；
      - 持久化新的 `approval_policy`；
      - 因为 `agy`（`--dangerously-skip-permissions`）与 `codex`（`-c approval_policy="never"` / `thread/resume`）的权限策略绑定在进程/会话启动参数上，若内存中挂载了该任务的 live session（`self.sessions.write().remove(task_id)`），优雅调用 `session.shutdown().await` 释放旧会话，并在存在 `provider_session_id` 时将任务状态置为 `Disconnected`（下次发消息自动按新 `approval_policy` 无缝 `resume` 并切到对应权限进程池/模式；若本就处于 `Disconnected` 如导入会话或休眠会话，则直接生效，无需额外操作）。
- **前端 `Composer.tsx`**：
  - 把 `leftControls` 中原先静态的 `<span className="prompt-ghost-text prompt-policy-label">` 改为与 `NewTaskView.tsx` 同款的 `DropdownMenu` 选择器（按钮用 `prompt-ghost-trigger prompt-policy-trigger`，显示当前策略名、`fullAuto` 提示点与 `Check` 勾选状态）；
  - 在 `canSend && !task.archived && !changingPolicy && !queue?.sendingId` 时可点击切换，调用 `useTasksStore.getState().update(task.id, { approvalPolicy: option.value })`，失败时用 `toast` 提示错误；运行中/归档态禁灰并附带清晰 tooltip。

### 3. 聚合步骤组外层图标优化

- 核对 `apps/desktop/src/features/conversation/ConversationView.tsx` 的 `ActivityGroupRow`（约 1546–1579 行）与 `conversation.css`：
  - 外层 `.conversation-activity-group-icon` 仅按 `summary.active` 切换：进行中显示 `<LoaderCircle size={13} className="spin" />`，结束后一律显示中性的 `<Layers size={13} />`，不再因为 `summary.failedCount > 0` 把最外层图标换成红 `<CircleX />`。
  - 对应清理 `conversation.css` 中让外层步骤条图标整体变红的 `[data-has-failed]` 图标着色规则（保留文字摘要中 `· 失败 N` 以及展开后单个失败工具行自带的红 X 图标）。

### 4. 图片缩略图显示与非图片文件引用附件

- **输入框附件展示与添加（`PromptEditor.tsx`、`prompt.ts`、`attachments.ts`、`drafts.ts`、`composer.css`）**：
  - 在 `PromptDraft` 中兼容追加 `files?: readonly FileAttachment[]`（`FileAttachment = { id: string; path: string; name: string }`，兼容旧 `localStorage` 中无 `files` 字段的草稿；`hasPrompt`、`drafts.ts` 的清空判空、`buildPrompt`、`QueueEditor` 与排队预览均同步支持 `files`）。
  - `buildPrompt(draft)` 将 `draft.files` 编码为 `ContentBlock::FileRef { path, range: null }`（去重，**绝不读取文件内容**，与正文中的 `@file` 共存且后端已核实仅传递路径引用文本）。
  - **图片缩略图（参照 Antigravity 桌面版）**：输入框顶部 `.prompt-attachments` 中，图片附件渲染为圆角方形小缩略图（约 `48px × 48px`，`border-radius: 8px`，`border: 1px solid var(--border)`，`object-fit: cover`，`src="data:${mimeType};base64,${dataBase64}"`），右上角浮精致圆形 `×` 删除按钮（hover/focus 始终易点），点击缩略图打开大图预览弹窗。
  - **非图片文件附件**：
    - `+` 菜单中新增「添加文件附件」菜单项（项目会话与无项目自由聊天均可用！）：
      - Tauri 桌面端（`!isMockApi && isTauri()`）直接调用已授权的 `invoke<string | string[] | null>("plugin:dialog|open", { options: { directory: false, multiple: true, title: "添加文件附件" } })` 获取真实本地文件路径，**绝不读取文件内容**；
      - 浏览器 Mock 模式降级为 `window.prompt("输入文件路径")` 或示例路径；
      - 若所选文件位于当前工作区路径下，自动转换为工作区相对路径；若在工作区外或无项目会话，保留规范化后的完整本地路径；
      - 以紧凑文件附件芯片展示在输入框顶部附件栏（文件图标 + 文件名，`title` 显示完整路径 + `×` 删除）。
    - 拖拽非图片文件到输入框时：若能通过 `droppedFilePath` 解析到工作区路径，追加为文件附件芯片（或保持既有行为不读文件内容）。
- **对话记录展示（`ConversationView.tsx`、`conversation.css`）**：
  - 在 `UserRow` / `UserContent` 中把用户消息的 `ContentBlock` 清晰拆分：
    - **图片缩略图条**：渲染在用户文字气泡 `.conversation-user` **正上方且靠右对齐**（`.conversation-user-images`，对齐 Antigravity 桌面版效果），每张图片显示约 `68px × 68px` 圆角方形缩略图（`object-fit: cover`，柔和边框阴影），点击弹出大图预览灯箱（`Dialog`，支持 Esc 关闭、图片等比 `max-width/max-height` 自适应显示）；
    - **非图片文件附件条**：渲染为清晰简洁的文件附件卡片/芯片（文件图标 + 文件名，`title` 显示完整路径，避免长绝对路径撑爆排版）；对于工作区相对路径点击在右栏 Files 打开、Ctrl+点击打开外部编辑器；对于工作区外绝对路径或无项目会话，点击复制路径并 toast 提示（不触发无效的文件读取报错）；
    - 若某条用户消息仅包含图片或文件附件而无文本，不渲染空文本气泡，保留正常复制/编辑操作与右对齐布局。

### 5. 全局搜索命中消息级定位（复用 `SearchHit.seq`）

- 在 `apps/desktop/src/stores/ui.ts` 中增加一次性跳转目标状态（`pendingScrollTarget: { taskId: string; seq: number; nonce: number } | null`、`selectTaskAtSeq(taskId: string, seq: number)`、`clearPendingScrollTarget()`）。
- `CommandPalette.tsx` 点击消息搜索结果（`message:${hit.taskId}:${hit.seq}`）时调用 `selectTaskAtSeq(hit.taskId, hit.seq)`。
- `ConversationView.tsx` 监听 `pendingScrollTarget`：
  - 当 `task?.id === target.taskId` 且该任务的 transcript 加载完毕、虚拟列表 `rows` 就绪时，查找包含目标 `seq` 的行（精确匹配 item `seq` 或覆盖该 `seq` 的聚合行；若目标项被折叠在步骤组中，同步展开对应步骤组）；
  - 复用 `jumpToIndex` 关闭自动跟随并二次帧对齐滚动到目标行；
  - 对目标行附加短暂柔和高亮态（如 `data-search-hit="true"` + 约 1.8s 淡出动画，全部使用 `tokens.css` 语义色），然后清理 `pendingScrollTarget`。
- 兼容切换任务首次加载历史与同一任务内多次点击不同搜索命中项两种场景。

### 6. 定时任务运行历史异步终态追踪

- 在 `crates/braid-store/src/schedules.rs` 新增：
  - `attach_run_task(schedule_id, run_id, task_id)`：把已 `running` 的运行记录关联到 `task_id`，并更新主表 `last_task_id`（保持 `status = 'running'`、`finished_at = NULL`）。
  - `fail_stale_running_runs(finished_at, error_message)`：启动恢复时将上次进程异常退出残留的 `status = 'running'` 记录置为 `failed` 并回写主表 `last_run_status`。
- 在 `crates/braid-core/src/schedules.rs`：
  - `dispatch_schedule_execution` 派发前先订阅 `event_bus`，避免极快完成时丢事件；
  - 派发成功后立即调用 `attach_run_task` 落库并广播 `schedule_updated`（`run_now` 立即返回 `status: "running"` 且携带 `task_id`，不阻塞 IPC）；
  - 在后台 spawn 轻量监听任务（接收全局 `shutdown_rx`）：等待对应 `task_id` 的 `TaskEvent::TurnCompleted` 或 `TaskUpdated` 终态（`Failed` / `Cancelled` / `Disconnected`），异步调用 `finish_run(..., final_status, error_opt, now_ms())`，广播 `schedule_updated`，并按 `notify_mode` 发送通知；
  - 若派发本身失败，立即 `finish_run(..., "failed", Some(err), now_ms())`。
- 在 `crates/braid-core/src/core.rs` 启动恢复流程中调用 `fail_stale_running_runs`，确保 `shutdown` 时干净退出监听任务。
- 前端 `SchedulesView.tsx`：收到 `schedule_updated` 事件时自动刷新当前选中任务的 `scheduleRuns` 列表。

### 7. 首次启动引导允许跳过工作区

- 在 `apps/desktop/src/features/onboarding/OnboardingView.tsx`：
  - 第 2 步底部操作栏新增次要按钮「跳过，先自由对话」，允许在 `workspaces.length === 0` 时直接进入第 3 步；
  - 第 3 步完成引导后若无工作区直接进入 `newTask` 自由对话页并持久化 `settings.onboarded = true`；
  - 将 `providerOrder` 预留为 `{ agy: 0, codex: 1, opencode: 2, pi: 3, claude: 4, mock: 5 }`，兼容同波次 WP-64 / WP-65 新增的内置 Provider。

## 验收标准

- [ ] 对话快速跳转栏圆点中心距为 9px、间距紧凑贴近 Antigravity 桌面版，40+ 轮时顶部往日长条与预览浮层定位正常。
- [ ] 已有会话（含新建后空闲、休眠、导入会话）输入框左侧权限策略可点击切换「帮我批准 / 自动编辑 / 全自动」，持久化到 SQLite；修改后原有热会话自动释放并在下一轮按新策略恢复；运行中状态禁灰防冲突；补充 Rust + 前端单测。
- [ ] 聚合步骤组存在部分失败子步时，最外层图标结束后保持中性 `Layers` 图标（不再变红 X），失败数仍在摘要文字与展开后的失败子行清晰体现。
- [ ] 输入框图片附件显示圆角缩略图（含右上角 `×` 与点击大图预览）；对话记录中图片在用户气泡上方靠右展示缩略图（点击大图预览）；`+ → 添加文件附件` 支持选择任意本地文件仅取路径并编码为 `FileRef`（不读文件内容进上下文），对话记录中以清晰文件附件标签展示。
- [ ] 命令面板搜索历史消息命中后，自动滚动定位到对应 `seq` 消息行（含折叠步骤内命中项）并显示短暂柔和高亮。
- [ ] Rust 离线集成测试验证定时任务 `running` → 真实 `TurnCompleted` 异步回写终态与耗时，以及重启清理遗留 `running` 记录；`SchedulesView` 自动刷新运行历史。
- [ ] `OnboardingView` 第 2 步在零工作区时可点击跳过并完成引导落盘 `onboarded: true`。
- [ ] `pnpm check` 全绿（Biome、TypeScript、Vitest、protocol-ts、cargo fmt、cargo clippy -D warnings、cargo test --workspace）。
- [ ] 保存至少 4 张验收截图到 `docs/handoff/assets/wp63-*.png`（紧凑跳转圆点、已有会话切换权限下拉菜单、步骤组中性外层图标、输入框与对话记录的图片缩略图及文件附件展示）。
- [ ] 交接文档 `docs/handoff/WP-63.md` 完整记录验收证据与改动清单。

## 交接

`docs/handoff/WP-63.md`。
