# WP-66 体验痛点精修（显式文件引用、外部文件拖拽、Files 面板路径与打开方式、无延迟发送、未读计数修正、OpenCode 上下文统计与导入会话双向同步）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / M3-C（M3-B 合并后启动） |
| 类型 | Rust + 前端 |
| 依赖 | WP-41、WP-42、WP-43、WP-56、WP-63、WP-64 |
| 契约变更 | 待启动前确认：预计新增 `task_sync_external(taskId) -> Task`、`task_open_file(taskId, path?, target: "editor" \| "explorer") -> void` 及原生拖拽图片读取辅助命令（如 `attachment_read_image`），均为兼容追加、零破坏变更 |
| 新增依赖 | 无 |
| 分支 | `wp/66-composer-scroll-opencode-usage-sync` |
| Worktree | `d:\proj\Braid-wp66`（待 M3-B 合并后创建） |

## 目标

一次性修复 `v0.1.0-alpha.5` 实机使用中发现的八项高频问题（含顺带发现的 `@scope/pkg` 误解析 bug）：

1. **修复 `@` 文件引用解析误伤中文括号与 npm 作用域包名**：
   - 现状问题：
     - 文件名含中文括号（如 `浦东数据稽核功能调整设计1207（精简版） .docx`）时，未加引号的引用在 `）` 被提前截断，导致附件少掉 `）` 且 `）` 落入正文；
     - `findFileMentions` 对正文里所有 `@xxx` 裸匹配并剥离，连 `@xterm/xterm`、`@braid/protocol-ts` 这类 npm 作用域包名也被抠空正文并变成假的文件附件标签！
   - 方案：取消对正文裸 `@xxx` 的无差别提取。通过 `@` 下拉选中或 `+` 选中的文件统一加入显式的 `draft.files` 附件列表（选完自动清掉触发词 `@query` 并挂为清晰文件芯片），正文内手打的 `@xterm/xterm`、中文括号、邮箱均原样保留不被误拆。
2. **消除新建会话 1~2 秒切页延迟 & 已有会话闪「排队中」**：
   - 新建任务：`SessionManager::create_task` 落库任务并立即持久化首条 `UserMessage` 事件后即返回 `Task`（状态 `Starting`），将子进程握手/启动、模型配置、Git 首轮基线快照与首条 `prompt` 移到后台 `tokio::spawn` 异步执行，点击发送即秒进会话页并立刻看到已发消息。
   - 已有会话发送：`useQueueStore` 与 `Composer.tsx` 在任务当前可直接发送（`canPrompt(task.status)`）且队列为空时，不再弹出「排队中 (1) · 发送中…」卡片，改为轻量直发与乐观态展示；仅当任务正在运行或待审批时继续发消息才进入真正的「排队中」列表；后端 `prompt` 同样优先落库 `UserMessage` 再异步 `resume` + 发送。
3. **修复右下角「↓ 99+ 条新内容」虚报与自动跟随脱钩**：
   - 现状问题：`ConversationView.tsx` 用底层流式事件序号差 `lastSeq - unseenBase` 算未读数（OpenCode 一轮产生 5000+ 思考/工具分片全折叠在同一行，仍把按钮数字推到 `99+`），且内容未超出视口底部时浮钮仍残留。
   - 方案：未读计数改为统计真正新增的可见对话行 / 消息项数量；同时只要 `scrollHeight - scrollTop - clientHeight <= FOLLOW_THRESHOLD_PX`（内容底部未溢出视口），自动保持跟随并隐藏「回到底部 / N 条新内容」按钮。
4. **补齐 OpenCode 轮次进行中的实时上下文与 Token 统计**：
   - 实测结论（已通过 WP-41 真实会话日志 `01M99JSDY3TCP6RXPB2WX3V9RF.jsonl` 与 `opencode.db` 核实）：`opencode v2.4.5` 的 ACP 协议在**整轮执行期间完全不推送** `usage_update`，直到整轮结束前 1 毫秒才一次性发一条 `usage_update` 和 `PromptResult.usage`。因此跑长任务（如 1 小时多步骤）时，第一轮全程空白、后续轮次全程停留在上一轮旧值；但 OpenCode 本地存储（`~/.local/share/opencode/opencode.db` / `opencode session export`）在**每一步模型调用完成时就会实时落盘最新 `tokens`**（`input`、`output`、`reasoning`、`cache.read`、`cache.write`）。
   - 方案：在 `braid-provider-opencode` 处于运行中轮次时，低频节流（如每 5~8 秒只读查询当前会话最新 step 的 token 统计）实时推送 `ContextUpdated`（结合已知模型上下文上限或上一轮 `contextWindow`），轮次结束仍以 ACP 原生 `usage_update` 与 `PromptResult.usage` 作为最终权威结算值；同时增强前端 `ContextWindowRing`：即使某 Provider 暂未提供上下文窗口上限，只要存在会话 token 统计仍清晰展示本轮/累计输入、输出、思考与缓存命中率，不再误报「开始对话后将显示」。
5. **支持导入会话与外部源端双向同步（Antigravity Desktop / CLI / Codex / OpenCode）**：
   - 现状原因：Braid 续聊 Antigravity 桌面版会话时会写回桌面端同一底层存储，但 Braid 界面读自己 SQLite 的 `events` 表，外部桌面端后续新增的轮次不会自动回流 Braid。
   - 方案：新增 `task_sync_external(taskId) -> Task` 命令，复用 `Provider::load_external_history` 比对并安全补齐外部源端新增轮次到本地 SQLite（保留本地 `task_id`、标题、置顶、权限与工作区绑定）；在会话头「更多」菜单与导入会话标题栏提供「同步源会话」按钮，并在打开休眠导入会话时支持轻量自动检测更新。
6. **支持任意本地文件（工作区内外）拖拽到输入框仅引用路径**：
   - 现状原因：`apps/desktop/src-tauri/tauri.conf.json` 设置了 `dragDropEnabled: false`，WebView2 的 HTML5 拖拽不暴露本地绝对路径，前端 `droppedFilePath` 只能拿文件名去工作区反查，导致拖入工作区外文件（如 `Downloads\yjk-client\appconfig-102.zip`）或在自由聊天拖入文件时报错 `无法唯一定位 xxx，请用 @ 选择工作区文件`。
   - 方案：在 `tauri.conf.json` 开启 `dragDropEnabled: true`（已确认前端无其他内部 HTML5 拖拽依赖），接入 Tauri 2 原生 `getCurrentWebview().onDragDropEvent`（按 `window.devicePixelRatio` 换算坐标并分发到当前挂载的 `PromptEditor`/会话区或 `OnboardingView` 文件夹拖放区，同时保留浏览器 mock 模式的 HTML5 drop 回退）：
     - 拖入任意非图片文件（无论是否在工作区内、也无论是否在自由聊天）：直接用 OS 真实路径生成 `draft.files` 附件芯片（工作区内转相对路径，工作区外保留完整绝对路径），发送时仅以 `ContentBlock::FileRef { path }` 把路径带入上下文，绝不读取文件内容；
     - 拖入本地图片文件：通过受限的本地图片读取命令（仅限图片扩展名与体积上限）加载缩略图并按 `ContentBlock::Image` 发送；
     - `OnboardingView` 同步接入原生文件夹拖拽，支持从资源管理器直接拖入本地仓库目录。
7. **修复 Files 面板长路径面包屑换行截断**：
   - 现状原因：`FilesPanel.tsx` 中非叶子目录段未设 `white-space: nowrap`，且分隔符 `/` 嵌在 segment 内，导致长路径在窄右侧面板里折成两行（`/` 在上、目录名截半在下），叶子文件名被直接裁出视口。
   - 方案：将 `.files-breadcrumb` 与所有段改为严格单行不换行布局，中间目录段优先收缩省略（或折叠为 `… / 上级目录 / 文件名`），保证当前文件名始终清晰可读；悬停 `title` 展示完整路径，并合理精简右侧按钮宽度（如使用带清晰 tooltip 的紧凑按钮或分栏）为路径留出充足空间。
8. **修复 Files 面板「在编辑器打开」系统默认无反应，并新增「在资源管理器中打开」**：
   - 现状原因（双重 bug）：
     1. `FilesPanel.tsx`（及 `ChangesPanel.tsx`）的「在编辑器打开」实际调的是 `workspaceOpenExternal(task.workspaceId, "editor")`，既没传当前选中的文件路径，也没走任务 worktree 目录 `task.cwd`；
     2. `crates/braid-core/src/workspace.rs` 的 `spawn_editor` 在设置选「系统默认」（`external_editor: None`）时硬编码回退成 `"code"`，当本机未装 VS Code 或不在 `PATH` 时，通过隐藏窗口的 `cmd.exe /C code ...` 启动后静默失败，界面没有任何反应或报错！
   - 方案：
     - 新增兼容命令 `task_open_file(taskId, path?, target: "editor" | "explorer")`，基于 `task.cwd` + `resolve_task_path` 校验路径（兼容中文、空格与 worktree）：
       - `target = "editor"` 且指定具体文件时：当 `external_editor` 为空（「系统默认」）直接调用操作系统默认文件关联打开该文件（如 `.sql` 用本机默认 SQL 工具打开，Windows 使用原生文件关联打开如 `ShellExecuteW` / `tauri-plugin-opener` `open_path` 或 `explorer.exe <file>`，不走会静默吞错的 `cmd /C code`）；当 `external_editor` 已配置时以 `file.parent()` 为工作目录启动该编辑器打开该文件，若命令不存在明确返回可读错误提示；
       - `target = "explorer"`：指定具体文件时在资源管理器中直接打开所在目录并高亮选中该文件（Windows 用 `CommandExt::raw_arg` 拼 `/select,"<path>"` 兼容空格与中文；macOS 用 `open -R`；Linux 打开父目录）；未指定文件时打开 `task.cwd`。
     - 同步修正 `workspace_open_external` 在「系统默认」下找不到 `code` 时不再静默无反应（明确回退或报错提示）。
     - 前端 `FilesPanel`（及 `ChangesPanel` / `ReviewView` 选文件时）将「在编辑器打开」切到 `task_open_file(..., "editor")`，并在工具栏新增「在资源管理器中打开」按钮调用 `task_open_file(..., "explorer")`。

## 验收标准（待 M3-B 合并启动前最终复核）

- [ ] `@` 下拉选含中文括号和空格的文件名时完整挂载附件，正文 `@xterm/xterm` 等包名不再被误抠。
- [ ] 从资源管理器拖入工作区外文件（含中文/空格路径）到输入框或自由聊天区，直接显示文件附件芯片并仅把路径以 `FileRef` 带入上下文，不再报错、也不读取文件内容；拖入图片仍正常显示缩略图。
- [ ] Files 面板预览深层长路径文件时，顶部路径严格单行不折行、不乱位，文件名清晰可见且悬停可看完整路径。
- [ ] 设置「系统默认」外部编辑器时，在 Files 面板打开 `.sql` 等已有系统关联的文件点击「在编辑器打开」可正常唤起本机默认关联程序；点击「在资源管理器中打开」可打开目录并高亮选中该文件（含中文/空格路径与 worktree 场景）。
- [ ] 新建任务点击发送后 <150ms 内进入会话页并立即看到首条消息；空闲已有会话发消息不再闪现「排队中」卡片。
- [ ] OpenCode / agy 高频流式步骤折叠时右下角不再虚报「99+ 条新内容」，内容未溢出视口时不出现回到底部按钮。
- [ ] OpenCode 任务运行与结束后可在上下文环和 Info 面板看到真实 token 与缓存命中率；无窗口上限的 Provider 也正常展示 token 汇总。
- [ ] 导入的 Antigravity 桌面端会话在桌面端继续聊一轮后，在 Braid 点击「同步源会话」可将最新轮次补齐并继续续聊。
- [ ] `pnpm check` 全绿，保存验收截图到 `docs/handoff/assets/wp66-*.png`，写 `docs/handoff/WP-66.md`。

## 交接

`docs/handoff/WP-66.md`。
