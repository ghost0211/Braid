# WP-45 Agent `/` 命令全量补全与执行 + Git 分支选择器与新建分支

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-A（与 WP-44 并行，文件边界已隔离） |
| 类型 | 全栈（Rust git/core/provider + 契约 v1.4 + React Composer/Header） |
| 依赖 | v0.1.0-alpha.1（WP-39 已合并） |
| 预估 | 1 会话·天 |
| 分支 | `wp/45-slash-commands-and-branches` |

## 背景与目标
根据 `v0.1.0-alpha.1` 实测反馈，解决两项高频日常开发痛点：
1. **补齐 `agy` 与 `codex` 的 `/` 命令（新建会话页 + 已有会话页均可补全与执行）**：
   - 目前新建会话页 `NewTaskView` 根本未传入 `commands`，输入 `/` 毫无反应；
   - 已有会话页中 `agy` 走 ACP `available_commands_update`（含 9+ 内置命令与全部本地 skills），但首条消息前无法预览；
   - `codex` 目前只拉了 `skills/list`，既未提供 Codex 原生核心命令（`/compact`、`/review`、`/plan`、`/default`、`/goal`），也未在 `CodexSession::prompt` 中拦截并调用对应的 `app-server` RPC（`thread/compact/start`、`review/start`、`collaborationMode`、`thread/goal/set`）。
2. **补齐 Git 当前分支显示、搜索切换与创建检出新分支（参照 `docs/ui/ref-branch-picker.png`）**：
   - 目前在新建会话页选中 Git 项目后只能看到一个裸 `Worktree` 开关，完全看不到当前分支，也不能切换分支或新建分支；
   - 已有普通（非 worktree）会话顶栏也不展示当前分支。
   - 对照 `docs/ui/ref-branch-picker.png`（Codex 桌面端分支交互），实现轻量、直观的分支展示、搜索切换、`+ 创建并检出新分支…`，以及开启 Worktree 时的基线分支联动。

## 负责范围
- 契约与 IPC 桥接（兼容追加 v1.4）：
  - `crates/braid-protocol/src/ipc.rs`（仅追加 `GitBranchList` 结构体与 `CreateTaskInput.base_branch` 可选字段；**严禁改动 `ProviderConfig`**，由 WP-44 负责）
  - `packages/protocol-ts/**`（运行 `pnpm gen:types` 生成）
  - `docs/contracts/CHANGELOG.md`（记录 v1.4 兼容追加）
  - `apps/desktop/src-tauri/src/commands/{provider.rs, git.rs, workspace.rs, mod.rs}`（新增 `provider_commands`、`workspace_git_branches`、`workspace_git_checkout` 三个 Tauri 命令并注册进 `invoke_handler`）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（补齐上述三个接口，保留 `mock.ts` 中 `providerConfigGet/Set` 不动）
- Git 与 Core 层：
  - `crates/braid-git/src/{branch.rs（新增）或 worktree.rs, lib.rs}`（列出本地分支与当前 HEAD/脏状态、安全切换分支、创建并检出新分支）
  - `crates/braid-core/src/{provider.rs, registry.rs, core.rs, worktree.rs, session.rs}`（`Provider::list_commands` 默认方法、`provider_commands` 缓存与回填、`workspace_git_branches` / `workspace_git_checkout`、`CreateTaskInput.base_branch` 透传到 `worktree_add`）
- Provider 层：
  - `crates/braid-provider-agy/src/**`（`list_commands` 探测/缓存完整 `available_commands_update`，不发 prompt、不消耗模型 token）
  - `crates/braid-provider-codex/src/{lib.rs, pool.rs, types.rs}`（**严禁改动 `src/usage.rs`**，由 WP-44 负责；实现 `list_commands` 合并原生内置命令 + `skills/list`，并在 `CodexSession::prompt` 真正拦截并执行 `/compact`、`/review`、`/plan`、`/default`、`/goal`）
- 前端 Composer 与顶栏：
  - `apps/desktop/src/features/composer/{BranchPicker.tsx（新增）, NewTaskView.tsx, Composer.tsx, PromptEditor.tsx, suggestions.ts, composer.css, composer.test.tsx}`
  - `apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx}`
- `docs/handoff/WP-45.md` 与界面验收截图 `docs/handoff/assets/wp45-*.png`

### 严禁修改（与 WP-44 并行隔离边界）
- 严禁修改 `apps/desktop/src/features/usage/**`、`apps/desktop/src/features/settings/**`、`apps/desktop/src/app/bootstrap.ts`、`apps/desktop/src-tauri/src/state.rs`、`crates/braid-provider-codex/src/usage.rs`、`crates/braid-protocol/src/ipc.rs` 中的 `ProviderConfig`、`docs/STATUS.md`。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 交付物与设计细则

### 1. 契约兼容追加（v1.4）
- `crates/braid-protocol/src/ipc.rs`：
  - `CreateTaskInput` 追加可选字段：
    ```rust
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    ```
  - 新增 `GitBranchList`：
    ```rust
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
    #[serde(rename_all = "camelCase")]
    pub struct GitBranchList {
        pub current: Option<String>,
        pub detached_head: Option<String>,
        pub branches: Vec<String>,
        pub is_dirty: bool,
    }
    ```
- 新增 3 个 IPC 命令（同步更新 `BraidCore`、`commands/*.rs`、`lib/ipc/{types,tauri,mock}.ts`）：
  - `provider_commands(provider_id: ProviderId, workspace_id: Option<WorkspaceId>) -> Vec<SlashCommand>`（TS：`providerCommands(providerId, workspaceId?)`）
  - `workspace_git_branches(workspace_id: WorkspaceId) -> GitBranchList`（TS：`workspaceGitBranches(workspaceId)`）
  - `workspace_git_checkout(workspace_id: WorkspaceId, branch: String, create: bool) -> GitBranchList`（TS：`workspaceGitCheckout(workspaceId, branch, create)`）

### 2. Agent `/` 命令全量补全与执行
- **Provider Trait 与缓存（`braid-core`）**：
  - `Provider` trait 新增默认方法：`async fn list_commands(&self, _cwd: Option<&Path>) -> Result<Vec<SlashCommand>> { Ok(Vec::new()) }`。
  - `ProviderRegistry` 增加按 `(provider_id, cwd_key)` 索引的命令缓存（TTL 10 分钟），并在 `EventBus` / `SessionManager` 收到任何任务的 `TaskEvent::CommandsAvailable { commands }` 时顺手回填该缓存，做到零额外开销热更新。
  - `BraidCore::provider_commands(&self, provider_id: &str, workspace_id: Option<&str>) -> Result<Vec<SlashCommand>>`：若传入合法非空非 `__scratch__` 的 `workspace_id`，解析为对应目录路径传给 Provider；否则传 `None`。
- **agy（`braid-provider-agy`）**：
  - 实现 `list_commands(&self, cwd: Option<&Path>)`：
    1. 若已有该 `cwd` 或全局最近一次的 `available_commands_update` 缓存（来自活跃会话或上次探测），直接返回；
    2. 缓存未命中且 `agy` 可用时，借用共享进程池发起一次轻量探测：建立临时 `session/new`（指向 `cwd` 或系统临时目录），在短超时内（如 1.5s–2.5s）收集首包 `available_commands_update` 后立即释放该临时会话（**绝不发送 `session/prompt`，不消耗任何模型 token**）；将收集到的全部内置命令（`/goal`、`/compact`、`/plan`、`/browser`、`/schedule`、`/grill-me`、`/teamwork`、`/learn`、`/boost` 等）与本地 skills 缓存并返回。
    3. 任何真实会话收到 `available_commands_update` 时同步刷新缓存。
  - 注意不要阻塞正常会话或导致进程泄漏，用 fake ACP agent 写离线集成测试覆盖缓存命中、冷探测与不发 prompt 断言。
- **Codex（`braid-provider-codex`）**：
  - 定义 Codex 内置核心命令集（带清晰的中文简述与 `input_hint`）：
    - `compact`：压缩当前会话上下文，释放上下文窗口
    - `review`：审阅当前未提交改动，或指定 `branch:<分支名>` / 自定义审阅说明
    - `plan`：切换为规划模式（可附带任务描述直接开始规划）
    - `default`：切回默认执行模式（可附带任务描述继续执行）
    - `goal`：设置当前会话目标（`/goal <目标>` 或 `/goal clear` 清除）
  - 实现 `CodexProvider::list_commands(&self, cwd: Option<&Path>)`：调用共享池的 `skills/list`（无需创建 thread）并将启用技能合并到内置命令之后（按名称去重，内置命令排前或带清晰描述）。
  - 在 `CodexProvider::start` 与 `resume` 发送 `CommandsAvailable` 时也使用同一份合并列表（内置命令 + 启用技能），保证已有会话与新建会话一致。
  - **在 `CodexSession::prompt` 中实现真实执行拦截**（核对 `crates/braid-provider-codex/schema/v2/` 对应 schema）：
    - 仅当首段纯文本（trim 后）以对应命令开头时触发（带图片附件或非内置命令仍走原 `turn/start`）：
      - `/compact` → 调用 `thread/compact/start`（参数 `{ threadId }`），收到成功/完成通知后发 `Notice("上下文已压缩")` 并结束本轮（若服务端异步推 `ContextCompacted` / `TurnCompleted`，注意避免重复发 `TurnCompleted`）。
      - `/review`（无参或带参数）→ 调用 `review/start`（`delivery: "inline"`，无参用 `target: { type: "uncommittedChanges" }`，`branch:<name>` 用 `target: { type: "baseBranch", branch }`，其余文本用 `target: { type: "custom", instructions }`），流式透传审阅输出直到本轮完成。
      - `/plan [rest]` → 调用 `set_mode("plan")`；若 `rest` 非空则继续执行 `turn/start`（带 `plan` collaborationMode），若 `rest` 为空则发 `Notice("已切换为规划模式")` 并结束本轮。
      - `/default [rest]` → 调用 `set_mode("default")`；若 `rest` 非空继续执行 `turn/start`，否则发 `Notice("已切回默认模式")` 并结束本轮。
      - `/goal <text>` / `/goal clear` → 分别调用 `thread/goal/set`（`origin: "user"`、`objective: Some(text)`、`status: Some("active")`）或 `thread/goal/clear`，发 `Notice` 反馈结果并结束本轮。
  - 在 `crates/braid-provider-codex/tests/pool_and_protocol.rs`（扩展 `fake_codex` 支持上述 RPC）补齐全部 5 条命令与 `list_commands` 的离线集成测试。
- **前端 `/` 补全体验（`NewTaskView.tsx`、`Composer.tsx`、`suggestions.ts`、`PromptEditor.tsx`）**：
  - `suggestions.ts`：
    - 放宽 `/` 命令匹配正则，支持 `[\w:.-]*`（兼容命名空间技能如 `stitch::generate-design` 与带点号命令），匹配名称与描述关键词。
    - 选中命令插入时自动补一个尾部空格（便于紧跟参数），若已有后续文本则不重复插空格。
  - `NewTaskView.tsx`：
    - 依据当前 `provider?.id` 与 `workspace?.id` 调用 `api.providerCommands(...)` 拉取命令并传入 `PromptEditor`（按 `(providerId, workspaceId)` 轻缓存，切换 Provider 或项目时自动更新）。
    - placeholder 同步提示 `/ 使用命令`（如 `在 ${workspace.name} 中工作，@ 引用文件，/ 使用命令` / `输入任何问题，/ 使用命令`）。
  - `Composer.tsx`：
    - 当 `useAvailableCommands(task.id)` 尚未有数据时（例如刚恢复的 `disconnected` 任务），自动回退使用 `api.providerCommands(task.provider, workspaceId)`，做到随时输入 `/` 都有补全。

### 3. Git 分支展示、搜索切换与创建检出新分支（参照 `docs/ui/ref-branch-picker.png`）
- **Git 与 Core 层（`braid-git`、`braid-core`）**：
  - `Git::list_branches(&self, repo: &Path) -> Result<GitBranchList>`：
    - 用 `git for-each-ref --sort=-committerdate --format=%(refname:short) refs/heads` 列出所有本地分支（最近提交优先，当前分支置顶）。
    - 用 `git symbolic-ref --quiet --short HEAD` 获取当前分支；若 detached HEAD，用 `git rev-parse --short HEAD` 填 `detached_head`。
    - 用已有 `has_uncommitted_changes` 或 `status --porcelain` 计算 `is_dirty`。
  - `Git::checkout_branch(&self, repo: &Path, branch: &str, create: bool) -> Result<GitBranchList>`：
    - 先用 `validate_branch_name` 校验分支名合法性（非法分支名返回清晰中文错误）。
    - `create == false`：执行 `git checkout <branch>`；
    - `create == true`：若分支已存在返回清晰中文错误，否则执行 `git checkout -b <branch>`；
    - 失败时透传简洁可读错误（如工作区有冲突未提交改动无法切换），绝不强行丢弃用户修改；成功后返回最新 `GitBranchList`。
  - `BraidCore`：
    - 实现 `workspace_git_branches(workspace_id)` 与 `workspace_git_checkout(workspace_id, branch, create)`（若目标工作区当前有运行中的非 worktree 任务，拒绝直接切换工作区分支并返回 `CONFLICT` 提示，避免破坏正在执行中的 Agent！）。
    - `WorktreeService::prepare_for_task` 接收 `base_branch: Option<&str>`，非空时校验并传给 `git.worktree_add(&repo_root, &worktree_path, &branch, base)`，为空时保持 `"HEAD"`。
  - 在 `braid-git` 与 `braid-core` 补全单元测试与集成测试（列分支、切换分支、新建并检出分支、重复分支/非法名/运行中任务拦截、中文与空格路径、`base_branch` 创建 worktree）。
- **前端分支选择器（`BranchPicker.tsx` + `NewTaskView.tsx` + `ConversationHeader.tsx`）**：
  - 视觉与交互参照 `docs/ui/ref-branch-picker.png`：
    - 在 `NewTaskView` 选中 Git 工作区后，输入栏左下控制区紧挨项目名展示当前分支触发器（`<GitBranch size={13} /> main`）与 Worktree 开关（视觉保持极简单行克制，所有色值仅用 `styles/tokens.css` 变量，兼顾浅色与深色主题）。
    - 点击分支触发器打开浮层：
      - 顶部搜索框：`搜索 <项目名> 分支`（自动聚焦、实时过滤）；
      - 中部「分支」滚动列表：展示所有本地分支，当前分支右侧显示 `<Check />`；点击其它分支：
        - 未开启 Worktree 时，调用 `api.workspaceGitCheckout(workspace.id, branch, false)` 直接切换工作区分支并提示；
        - 已开启 Worktree 时，可选择「以该分支作为新 worktree 基线」（或仍可切换，清晰标注当前是「切换分支」还是「Worktree 基线分支」——推荐：直接切换项目分支或把所选分支设为 `baseBranch`，在 UI 上写明「Worktree 将基于 `<branch>` 创建」，避免歧义！）；
      - 底部分隔线 + `+ 创建并检出新分支…` 按钮：点击后在浮层内切出轻量输入框（支持 Enter 提交、Esc 返回列表），调用 `api.workspaceGitCheckout(workspace.id, newBranch, true)` 创建并检出新分支，成功后立即刷新当前分支显示并 toast 提示；失败（如分支已存在或有冲突未提交改动）清晰提示错误不丢输入。
  - 在 `ConversationHeader.tsx`：
    - 非 worktree 的普通 Git 项目任务在顶栏标题旁通过 `api.gitStatus(task.id)` 轻量展示当前分支名（`<GitBranch size={12} /> main`），点击可查看分支/提交偏移摘要；worktree 任务保持现有 worktree 分支弹窗不变。

## 验收标准
- [ ] **契约与绑定一致**：`pnpm --filter @braid/protocol-ts check:types` 通过，`docs/contracts/CHANGELOG.md` 已记录 v1.4，Rust 与 TS（`tauri.ts`、`mock.ts`）三端对齐。
- [ ] **新建会话页与已有会话页 `/` 命令补全全通**：
  - 新建会话页选择 `agy` 输入 `/` 可弹出内置命令与 skills；选择 `codex` 输入 `/` 可弹出 `/compact`、`/review`、`/plan`、`/default`、`/goal` 及 skills；
  - 离线测试覆盖 `agy` `list_commands`（冷探测不发 prompt + 缓存命中）与 `codex` `list_commands` + 5 条原生命令的真实 RPC 拦截执行。
- [ ] **Git 分支展示、切换与新建分支闭环**：
  - 新建会话页选中 Git 项目后直接显示当前分支名；点击打开搜索分支列表，支持切换已有分支与 `+ 创建并检出新分支…`；开启 Worktree 时清晰显示基线分支并在 `taskCreate` 透传 `baseBranch`；普通 Git 任务顶栏也可看到当前分支。
  - 后端单测/集成测试覆盖 `list_branches`、`checkout_branch(create=false/true)`、运行中非 worktree 任务拦截与 `base_branch` worktree 创建。
- [ ] 保存至少 2 张界面验收截图到 `docs/handoff/assets/wp45-*.png`（新建页 `/` 命令弹层、分支搜索与新建分支弹层）。
- [ ] `pnpm check` 全绿（Biome、TS、Vitest、protocol-ts check:types、cargo fmt/clippy/test、debug build）。
- [ ] `git diff --stat main` 仅含负责范围内文件，未触碰 WP-44 独占文件与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-45.md`。
