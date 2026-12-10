# WP-76 高频工作流、PRD 遗留效率项收口与 Pi todolist 计划联动

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.2.0 Wave 2（PRD `FR-WS-04` / `FR-CMP-07` / `FR-SET-03` / `FR-DIF-06` + Worktree 根目录 + Pi Plan 联动） |
| 类型 | 契约 + Rust（Store / Core / Provider-Pi）+ 前端 |
| 依赖 | `main`（已合入 WP-75 多 Agent 对比） |
| 契约变更 | 兼容追加 `v1.18`（`Workspace` / `WorkspacePatch` 追加 4 项可选项目默认字段；`Settings` 末尾追加 `worktree_root` 与 `custom_shortcuts`；**零 SQLite 迁移**，项目默认复用存量 `workspaces.settings_json` 列；同步 `docs/contracts/CHANGELOG.md`、`crates/braid-protocol`、`packages/protocol-ts`、`apps/desktop/src/lib/ipc/*`） |
| 数据库迁移 | 无（零新增 SQLite migration） |
| 允许新增依赖 | 无（零新增 npm / Cargo 依赖） |
| 分支 | `wp/76-workflow-efficiency-and-pi-plan` |
| Worktree | `d:\proj\Braid-wp76` |

## 背景与目标

一次性收口 5 项 PRD 剩余高频工作流能力以及实机使用 Pi Agent 发现的 `todolist` 计划同步缺口，全部保持向后兼容、零 SQLite 迁移、零新增依赖：

1. **项目级默认配置增强（`FR-WS-04`）**：在「编辑项目…」中可按项目独立设置默认 Agent、默认模型、默认思考档位、默认审批策略与默认是否启用独立 Worktree，新建会话时按「手动 > 项目默认 > 全局默认」自动生效。
2. **输入框历史记录（`FR-CMP-07`）**：在会话输入框与新建任务页支持按 `↑` / `↓` 翻阅历史发送过的提示词，自动暂存未发送草稿，不干扰多行编辑和 `@` / `/` 补全。
3. **快捷键自定义录制（`FR-SET-03`）**：将 `设置 → 快捷键` 从只读清单升级为支持按键录制、冲突拦截提示、单项恢复与全部恢复默认，实时驱动全局快捷键监听与命令面板徽章。
4. **非 Git 目录文件改动降级展示（`FR-DIF-06`）**：当任务运行在非 Git 目录时，`diff_task` / `diff_turn` / `diff_file` 自动降级读取 Agent 上报并落库的 `FileChanged` 事件，在 Changes 面板展示改动文件与可用 Diff，明确标示非 Git 降级态并禁用回滚。
5. **自定义 Worktree 根目录持久化**：在 `设置 → 高级` 增加 Worktree 根目录配置与目录选择器，持久化到 `Settings.worktreeRoot`（仍保留环境变量 `BRAID_WORKTREE_DIR` 覆盖能力）。
6. **Pi Agent `todolist` 扩展计划联动**：自动将 Pi 扩展工具（`todolist` / `todowrite` / `update_plan` 等）的结构化结果映射为 `TaskEvent::PlanUpdated`，让右侧 Plan 面板与对话内计划卡片实时联动。

## 负责范围

- **契约与类型生成（兼容追加 v1.18，零 SQLite 迁移）**：
  - `docs/contracts/CHANGELOG.md`（追加 `v1.18` 兼容条目）
  - `crates/braid-protocol/src/entities.rs`（`Workspace` 追加 4 个可选默认字段）
  - `crates/braid-protocol/src/ipc.rs`（`WorkspacePatch` 追加对应 4 个双层可选字段；`Settings` 追加 `worktree_root`、`custom_shortcuts`；补充 serde 往返与旧 JSON 兼容单测）
  - `packages/protocol-ts/src/generated/*`（运行 `pnpm gen:types` 同步生成）
- **持久化层（`braid-store`）**：
  - `crates/braid-store/src/workspaces.rs`（通过存量 `workspaces.settings_json` 列读写项目默认模型/档位/审批策略/Worktree，保留其他自定义 JSON 键）
  - `crates/braid-store/src/settings.rs`（`defaults()` 补齐 `worktree_root: None`、`custom_shortcuts: BTreeMap::new()` 及旧库缺键回填单测）
  - `crates/braid-store/src/tests.rs`（补充 `Workspace` 4 项默认字段读写/清空与 `settings_json` 并存单测）
- **核心与 Provider（`braid-core`、`braid-provider-pi`）**：
  - `crates/braid-core/src/core.rs`（`settings_set` 校验非空 `worktree_root` 必须为合法绝对路径且无 `..` 路径段）
  - `crates/braid-core/src/worktree.rs`（新增异步解析 `resolve_worktree_root`，优先级：测试/构造覆盖 > `BRAID_WORKTREE_DIR` > `settings.worktree_root` > 默认目录，并接入 `prepare_for_task` 与 `prune_orphans`）
  - `crates/braid-core/src/diff.rs`（非 Git 任务 `diff_task` / `diff_turn` / `diff_file` 降级解析持久化 `TaskEvent::FileChanged` 事件并补齐单测）
  - `crates/braid-core/src/lifecycle.rs`（如有 `Settings` 构造补齐新字段）
  - `crates/braid-provider-pi/src/mapper.rs`（缓存 `tool_args`，在 `map_tool_execution_end` 识别 `todolist` 等计划工具并额外发射 `TaskEvent::PlanUpdated`，补齐单测）
  - `crates/braid-provider-pi/src/probe.rs`（`capabilities.plan` 改为 `true` 并同步相关单测）
- **前端 IPC / 状态与功能 UI**：
  - `apps/desktop/src/lib/ipc/mock.ts`、`mock/seed.ts`、`mock/mock.test.ts`
  - `apps/desktop/src/stores/settings.ts`
  - `apps/desktop/src/features/sidebar/WorkspaceRowMenu.tsx`（编辑项目弹窗增加默认模型/思考档位/审批策略/Worktree 配置）
  - `apps/desktop/src/features/composer/NewTaskView.tsx`（套用项目级默认优先级 + 新建页近期提示词历史）
  - `apps/desktop/src/features/composer/Composer.tsx`、`PromptEditor.tsx`、`composer.test.tsx`（输入框 `↑` / `↓` 历史翻阅与草稿暂存）
  - `apps/desktop/src/app/shortcuts.ts`、`apps/desktop/src/features/settings/shortcuts-data.ts`、`ShortcutsSection.tsx`、`SettingsNav.tsx`、`AdvancedSection.tsx`、`settings.css`、`SettingsView.test.tsx`
  - `apps/desktop/src/features/palette/CommandPalette.tsx`（命令徽章显示生效自定义快捷键）
  - `apps/desktop/src/features/changes/ChangesPanel.tsx`、`changes.css`（非 Git 降级提示条、禁用回滚与 `FileChanged` 触发刷新）

### 红线（不得修改）
- 不得破坏性改动任何既有契约字段或存量 SQLite 表结构，**不得新增 SQLite migration**；
- 不得修改 `apps/desktop/src-tauri/capabilities/main.json`、`apps/desktop/src/styles/tokens.css` 与 `docs/STATUS.md`；
- 颜色与圆角只使用 `apps/desktop/src/styles/tokens.css` 已有 token；零新增 npm / Cargo 依赖；
- Rust 常规测试不得依赖真实 agent CLI；不存储、不读取任何 agent 凭据文件；
- 不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 兼容契约 v1.18 与零迁移持久化

1. **`Workspace` 与 `WorkspacePatch`（`FR-WS-04`）**：
   - 在 `crates/braid-protocol/src/entities.rs` 的 `Workspace` 末尾追加 4 个可省略可空字段（均带 `#[serde(default, skip_serializing_if = "Option::is_none")]` 与 `#[ts(optional = nullable)]`）：
     - `pub default_model: Option<String>`
     - `pub default_effort: Option<Effort>`
     - `pub default_approval_policy: Option<ApprovalPolicy>`
     - `pub default_use_worktree: Option<bool>`
   - 在 `crates/braid-protocol/src/ipc.rs` 的 `WorkspacePatch` / `WorkspacePatchWire` 追加对应 4 个双层可选字段（`Option<Option<...>>` + `deserialize_double_option`），保持「省略不变、`null` 清空回退全局」的既有语义。
   - 在 `crates/braid-store/src/workspaces.rs` 中将这 4 个字段存储在既有 `workspaces.settings_json` 列下的 `defaultModel`、`defaultEffort`、`defaultApprovalPolicy`、`defaultUseWorktree` 键中：
     - `workspace_from_row` 兼容解析 `settings_json`（缺失、为 `NULL` 或含其他未知键时一律宽容处理，不影响既有 `get_settings`/`update_settings`）；
     - `insert` 与 `update` 仅更新这 4 个键（设为 `None` 时移除对应键），完整保留 `settings_json` 内其他键；若移除后对象为空可存 `NULL` 或 `{}`。
2. **`Settings` 追加字段**：
   - 在 `crates/braid-protocol/src/ipc.rs` 的 `Settings` 末尾追加：
     ```rust
     #[serde(default)]
     pub worktree_root: Option<String>,
     #[serde(default)]
     pub custom_shortcuts: std::collections::BTreeMap<String, String>,
     ```
   - 同步运行 `pnpm gen:types`，校验 `export-types --check` 通过，并在 `docs/contracts/CHANGELOG.md` 追加 `v1.18` 说明。

### 2. 项目级默认配置 UI 与新建会话优先级（`FR-WS-04`）

1. **`WorkspaceRowMenu.tsx` 编辑项目弹窗**：
   - 保留原有「项目名称」与「默认 Agent（跟随全局默认 / 具体 Agent）」；切换项目默认 Agent 时清空不匹配的 `defaultModel`（并按需对齐 `defaultEffort`）。
   - 联动新增：
     - **默认模型**：当选定了具体项目默认 Agent（或回落读取 `settings.defaultProvider`）时，复用 `useProviderModels` 加载可用模型列表（过滤 `disabledModels`），提供「跟随全局/Agent 默认」+ 模型列表；未确定具体 Agent 时禁用并提示原因。
     - **默认思考档位**：「跟随全局/模型默认」+ 当前模型支持的档位（无指定模型时展示全部 5 档，模型明确不支持思考档位时禁用提示）。
     - **默认审批策略**：「跟随全局默认」/ 每次询问 / 自动接受编辑 / 全自动。
     - **默认使用独立 Worktree**（仅 `workspace.isGit` 时展示）：「跟随全局默认」/ 默认开启 / 默认关闭。
   - 提交 `workspaceUpdate` 时传入完整 patch，清空项传 `null`。
2. **`NewTaskView.tsx` 自动套用优先级**：
   - Provider：`手动选择 > workspace.defaultProvider > settings.defaultProvider > 首个就绪`；
   - Model：`手动选择 > (workspace.defaultModel 当未指定 workspace.defaultProvider 或匹配当前 provider) > (settings.defaultModel 当未指定 settings.defaultProvider 或匹配当前 provider) > models.find(isDefault) > models[0]`；
   - Effort：`alignEffortForModel(手动 !== undefined ? 手动 : (workspace.defaultEffort ?? settings.defaultEffort), model)`；
   - Approval：`手动 ?? workspace.defaultApprovalPolicy ?? settings.defaultApprovalPolicy`；
   - Worktree（当 `workspace.isGit`）：`手动覆盖 ?? workspace.defaultUseWorktree ?? settings.defaultUseWorktree`。

### 3. 输入框历史记录（`FR-CMP-07`）

1. **`PromptEditor.tsx`**：
   - 增加可选 prop `history?: readonly string[]`（旧到新排列，最新一条在末尾）。
   - 维护本地历史游标与 `stash` 草稿文本：
     - 仅在 `!expanded`（`@` / `/` 建议列表未打开）、`!composing`（非输入法组合中）、`!readOnly`、无修饰键（`!ctrlKey && !altKey && !metaKey && !shiftKey`）且 `history.length > 0` 时响应 `ArrowUp` / `ArrowDown`；
     - **按 `ArrowUp`**：当选区折叠（`selectionStart === selectionEnd`）且光标位于文本首行（`!text.slice(0, selectionStart).includes("\n")`）时阻止默认行为：首次进入时暂存当前 `draft.text` 并切到最后一条历史，后续继续向上翻至索引 0；切换后将光标置于索引 `0`（确保多行历史条目下可连续按 `↑` 顺滑上翻）；
     - **按 `ArrowDown`**：当已处于历史浏览态且光标位于末行（`!text.slice(selectionEnd).includes("\n")`）时阻止默认行为：向较新一条步进，越过末尾时恢复暂存草稿并退出浏览态（光标置于文本末尾）；
     - 任意用户输入编辑、粘贴、发送或切换任务时立即重置历史浏览态与暂存值。
2. **`Composer.tsx` 与 `NewTaskView.tsx` 接入**：
   - `Composer.tsx` 从当前任务的 `useTranscriptItems(task.id)` 提取所有 `kind === "user"` 的纯文本内容（复用 `userMessageText`，去除空串及连续重复项）传入 `PromptEditor`。
   - `NewTaskView.tsx` 维护轻量的进程内/localStorage 近期已提交提示词历史（最多保留 30 条去重）传入 `PromptEditor`，方便新建任务时快速调出刚发过的提示词。

### 4. 快捷键自定义录制（`FR-SET-03`）

1. **统一快捷键解析与录制规范（`apps/desktop/src/app/shortcuts.ts`）**：
   - 导出纯函数：
     - `normalizeKeyEventToShortcut(event: KeyboardEvent): string | null`：忽略单按修饰键（`Control` / `Shift` / `Alt` / `Meta`），要求至少包含 `Ctrl` / `Alt` / `Meta` 之一（或功能键 `F1`–`F12`），规范化展示名（如 `Ctrl+Shift+K`、`Ctrl+,`、`Alt+ArrowUp`），禁止 `Escape` / `Enter` / `Tab` / `Backspace` 单独绑定。
     - `effectiveShortcut(commandId: string, defaultShortcut: string | undefined, customShortcuts: Record<string, string>): string | undefined`。
   - `bindShortcuts` 在 `keydown` 时按 `customShortcuts` 覆盖值匹配命令（包含 `shell.palette` 打开与关闭、以及所有已注册带默认或自定义热键的命令）；录制弹窗/按钮处于录制态时（例如通过 `data-braid-recording-shortcut` 属性或停止冒泡）不误触发全局命令。
2. **设置页交互（`ShortcutsSection.tsx`、`shortcuts-data.ts`、`SettingsNav.tsx`）**：
   - 在 `ShortcutEntry` 增加 `customizable: boolean`、`defaultShortcut: string`；所有由 `commands.ts` 注册的命令支持自定义录制（含 `shell.palette`、`shell.new-task`、`shell.sidebar`、`shell.right-panel`、`shell.board`、`shell.review`、`shell.composer`、`shell.settings`、`compare.open`、`compare.new`、`approvals.inbox` 等）；上下文/范围类条目（`Ctrl+1…9`、`Ctrl+Tab`、`Alt+↑/↓`、`Esc`、`Y/A/N`、`J/K`）清晰标为「内置」。
   - 每条可自定义行提供「录制」按钮（进入录制态显示「按下新快捷键，Esc 取消」并监听 `keydown`）与已修改时的「恢复默认」按钮；顶部提供「全部恢复默认」按钮（有自定义项时启用）。
   - **冲突检测**：按下组合键后与全部其他生效快捷键（含内置项）比对，若冲突则拒绝覆盖并在该行下方展示明确冲突提示（如 `快捷键 Ctrl+B 已被「折叠侧栏」占用`），不静默覆盖。
   - `CommandPalette.tsx` 渲染命令右侧 `<Kbd>` 时读取 `settings.customShortcuts[cmd.id] ?? cmd.shortcut`。

### 5. 非 Git 目录文件改动降级展示（`FR-DIF-06`）

1. **后端降级（`crates/braid-core/src/diff.rs`）**：
   - 抽取辅助函数 `fallback_diff_summaries(&self, task: &Task, turn_id: Option<&str>) -> Result<Vec<FileDiffSummary>>` 与 `fallback_diff_file(&self, task: &Task, path: &str, turn_id: Option<&str>) -> Result<FileDiff>`：
     - 当 `diff_task` / `diff_turn` 无 `baseline_tree`（非 Git 目录）时，分页扫描该任务在 `store.events()` 中的 `TaskEvent::FileChanged { path, change, unified_diff, .. }`（`diff_turn` 额外按 `envelope.turn_id.as_deref() == Some(turn_id)` 过滤）；
     - 路径相对 `task.cwd` 规范化（统一 `/`、去前缀 `./`），按路径去重并保留最后一次 `change` 与最后一次非空 `unified_diff`，若存在 `unified_diff` 则统计以 `+`（非 `+++`）和 `-`（非 `---`）开头的行数作为 `additions` / `deletions`；
     - `diff_file` 在非 Git 仓库或无 `baseline_tree` 时降级匹配同一规范化路径的 `FileChanged` 记录，返回其 `unified_diff`（若无 `unified_diff` 且文件仍在本地 `task.cwd` 内可读则尽力填充 `new_text` 作为只读参考；若未命中该路径则返回 `NOT_FOUND`）。
2. **前端降级提示（`ChangesPanel.tsx`）**：
   - 通过当前任务对应的 `workspace?.isGit` 与 `task.worktree` 判断 `isNonGit = Boolean(workspace && !workspace.isGit && !task.worktree)`。
   - `isNonGit` 为真时：
     - 在列表顶部展示柔和提示条：`非 Git 目录 · 仅展示 Agent 上报的文件改动（不支持按文件回滚）`；
     - 隐藏/禁用单文件回滚按钮并给出说明，保留文件列表、Unified Diff 预览（当无逐行 unified diff 时优雅提示「Agent 未上报逐行差异，可点击在外部编辑器中查看」或展示文件预览）以及外部打开能力；
     - 监听当前任务 `transcript` 的最新 `FileChanged` 项数量/序号变化，及时刷新非 Git 改动列表。

### 6. 自定义 Worktree 根目录持久化

1. **后端解析与校验（`crates/braid-core/src/worktree.rs`、`core.rs`）**：
   - 在 `BraidCore::settings_set` 中：若 `settings.worktree_root` 为 `Some(raw)`，trim 后为空字符串则规范化为 `None`；非空时校验 `Path::new(trimmed).is_absolute()` 且不包含 `Component::ParentDir`（`..`），否则返回 `BraidError::INVALID_PATH`（「Worktree 根目录必须为合法的绝对路径，且不能包含 ..」）。
   - 在 `WorktreeService` 中新增 `pub async fn resolve_worktree_root(&self) -> PathBuf`：
     1. 若构造时注入 `worktree_root_override`（测试用），返回它；
     2. 否则若环境变量 `BRAID_WORKTREE_DIR` 非空，返回它；
     3. 否则读取 `self.store.settings().get().await`，若 `worktree_root` 为有效绝对路径则返回它；
     4. 否则返回默认目录 `default_worktree_root(&self.store)`。
   - 将 `prepare_for_task` 与 `prune_orphans` 切换到 `resolve_worktree_root().await`。
2. **前端设置页（`AdvancedSection.tsx`、`SettingsNav.tsx`）**：
   - 在「存储与清理」分组新增「Worktree 根目录」设置项：展示当前生效目录（支持输入绝对路径或使用 Tauri `open({ directory: true })` 目录选择按钮，留空表示使用默认路径），附「保存」与「恢复默认」按钮；清楚标注「仅作用于之后新建的 Worktree，已有任务目录不受影响」；在 `SettingsNav.tsx` 高级页搜索关键词中补充 `worktree`、`根目录`。

### 7. Pi Agent `todolist` 扩展计划自动映射

1. **`crates/braid-provider-pi/src/mapper.rs`**：
   - 在 `PiMapper` 新增 `tool_args: HashMap<String, Value>` 字段，在 `map_tool_execution_start` 记录 `args`（并于 `begin_turn` 清空、`map_tool_execution_end` 取出移除）。
   - 抽取纯函数 `extract_plan_entries_from_tool(tool_name: &str, result: Option<&Value>, args: Option<&Value>) -> Option<Vec<PlanEntry>>`：
     - 工具名不区分大小写匹配：`todolist`、`todo_list`、`todowrite`、`todo_write`、`update_plan`、`write_todos`、`set_todos`、`manage_todos`、`update_steps`；
     - 依次在 `result.pointer("/details/todos")`、`/details/items`、`/details/entries`、`/details/plan`、`/details/steps`、`/todos` 以及 `args` 的同名数组字段中查找非空数组；
     - 每项读取 `title` / `content` / `text` / `task` / `step` / `description`（trim 非空）作为 `PlanEntry.content`，并将 `status` 不区分大小写映射：
       - `done` | `completed` | `complete` | `finished` | `checked` → `PlanStatus::Completed`
       - `in_progress` | `in-progress` | `inprogress` | `running` | `active` | `doing` → `PlanStatus::InProgress`
       - 其余（`queued` | `pending` | `todo` | `open` 等）→ `PlanStatus::Pending`
     - 若 `is_error == false` 且解析到至少 1 条 `PlanEntry`，在 `map_tool_execution_end` 返回的 `Vec<TaskEvent>` 末尾追加 `TaskEvent::PlanUpdated { entries }`。
2. **`crates/braid-provider-pi/src/probe.rs`**：
   - 将 `ProviderCapabilities.plan` 更新为 `true`，同步相关能力断言测试。

## 验收标准

1. **契约与持久化**：
   - `docs/contracts/CHANGELOG.md` 追加 `v1.18`，`pnpm --filter @braid/protocol-ts check:types` 通过，零新增 SQLite migration；
   - `braid-store` 覆盖：`Workspace` 4 项项目级默认字段写入/更新/清空且不破坏 `settings_json` 其他自定义键；旧版 `Settings` JSON 缺 `worktreeRoot` / `customShortcuts` 反序列化自动回填默认值。
2. **Rust 核心与 Pi Provider 单测**：
   - `braid-core` 覆盖：
     - `settings_set` 拒绝相对路径或含 `..` 的 `worktree_root`，接受合法绝对路径并使 `WorktreeService::resolve_worktree_root` 生效（且环境变量优先级正确）；
     - 非 Git 目录 `diff_task` / `diff_turn` / `diff_file` 降级解析 `TaskEvent::FileChanged` 并准确去重与计算增删行；
   - `braid-provider-pi` 覆盖：
     - 真实 Pi `todolist` 的 `tool_execution_end` 载荷（含 `done`、`in_progress`、`queued`）正确发射 `TaskEvent::PlanUpdated`；
     - 仅在 `args.todos` 出现时能回退解析；`isError: true` 时不发射 `PlanUpdated`；非计划工具不误触发；`capabilities.plan == true`。
3. **前端单测**：
   - `WorkspaceRowMenu` / `composer.test.tsx` 覆盖：编辑项目配置默认模型/思考档位/审批策略/Worktree 并在 `NewTaskView` 优先于全局默认生效；
   - `composer.test.tsx` 覆盖：输入框 `↑` / `↓` 历史翻阅、暂存未发草稿恢复、多行文本光标不在首行时不误翻历史、补全浮层打开时不抢占方向键；
   - `SettingsView.test.tsx` 覆盖：快捷键录制保存、冲突拦截提示、单项恢复与全部恢复默认、`bindShortcuts` 按自定义热键触发命令、高级页 Worktree 根目录保存与恢复默认；
   - `ChangesPanel` 覆盖：非 Git 任务显示降级提示条、渲染 Agent 上报改动、禁用回滚按钮。
4. **实机渲染截图与全量门禁**：
   - 在 `pnpm dev:web` 下使用 Edge 抓取至少 4 张验收截图保存至 `docs/handoff/assets/wp76-*.png`：
     1. 「编辑项目…」弹窗清晰展示项目级默认 Agent / 模型 / 思考档位 / 审批策略 / Worktree 开关；
     2. `设置 → 快捷键` 页面展示交互式「录制」「恢复默认」按钮及冲突检测或自定义快捷键生效态；
     3. `设置 → 高级` 页面展示「Worktree 根目录」配置行；
     4. 非 Git 任务的 Changes 面板降级提示条与 Agent 上报改动预览态。
   - 运行 `pnpm check` 全绿，输出 `docs/handoff/WP-76.md`。
