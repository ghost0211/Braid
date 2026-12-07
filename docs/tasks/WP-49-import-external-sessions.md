# WP-49 导入本机历史会话（Antigravity `agy` & Codex）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.6 / W6-C（待 WP-46 合并后与 WP-48 并行启动） |
| 类型 | 全栈（ACP / Codex 协议扩展 + Core 导入引擎 + React 弹窗） |
| 依赖 | WP-46 已合并 |
| 预估 | 1 会话·天 |
| 分支 | `wp/49-import-external-sessions` |

## 背景与目标
用户此前已在 Antigravity（`agy`）与 Codex（CLI / 桌面端 / VS Code）中积累了大量历史开发对话。本工作包打通原生历史会话导入能力：
1. 扫描并浏览本机 `agy`（ACP `session/list`）与 `codex`（app-server `thread/list`）保存的历史会话，支持按厂商、项目目录、标题关键词筛选，并自动标记哪些会话已经导入过 Braid（防止重复导入）。
2. 选择单条或批量历史会话导入 Braid：拉取完整历史消息写入 Braid 本地 SQLite（`agy` 走 `session/load` 历史回放，`codex` 走 `thread/read(includeTurns: true)` 映射），自动匹配对应本地项目工作区（未匹配则允许自动添加该项目或归入自由会话），并以 `Disconnected` 态挂载原始 `provider_session_id`。
3. 用户在 Braid 中点开导入的历史会话，不仅能完整阅读历史对话与工具调用记录，直接发送新消息时还能通过既有懒恢复链路（`session/resume` / `thread/resume`）**无缝接续原上下文继续对话**。

## 负责范围
- 协议与 IPC 桥接（兼容追加）：
  - `crates/braid-protocol/src/ipc.rs`（新增 `ExternalSessionInfo`、`ImportExternalSessionInput`、`ImportedTaskResult`；严禁改动 `Workspace` / `WorkspacePatch`）
  - `crates/braid-protocol/src/bin/export-types.rs`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`
  - `apps/desktop/src-tauri/src/commands/{provider.rs, task.rs, mod.rs}`（新增 `provider_list_external_sessions`、`task_import_external_session`）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}` & `apps/desktop/src/lib/ipc/mock/seed.ts`
- Provider 与 Core 引擎：
  - `crates/braid-core/src/{provider.rs, registry.rs, core.rs, session.rs}`（`Provider::list_external_sessions` & `Provider::load_external_history` 默认方法；`BraidCore` 实现汇总扫描、去重标记与历史落库导入）
  - `crates/braid-acp/src/{pool.rs, provider.rs}` 与 `crates/braid-provider-agy/src/**`（实现 `session/list` 与 `session/load` 无 prompt 历史回放采集）
  - `crates/braid-provider-codex/src/{lib.rs, pool.rs, mapper.rs, types.rs}`（实现 `thread/list` 与 `thread/read(includeTurns: true)` 历史 turns/items 转换为标准 `TaskEvent`）
  - `crates/braid-provider-mock/src/lib.rs`（提供若干示例外部历史会话供 mock 预览与测试）
- 前端导入体验：
  - `apps/desktop/src/features/import-sessions/**`（全新独立目录：`ImportSessionsDialog.tsx`、`import-sessions.css`、`import-sessions.test.tsx`）
  - `apps/desktop/src/app/Titlebar.tsx`（在「文件」菜单新增「导入历史会话…」入口）
  - `apps/desktop/src/app/AppShell.tsx`（挂载导入弹窗并注册命令面板命令「导入历史会话」）
- `docs/handoff/WP-49.md` 与界面验收截图 `docs/handoff/assets/wp49-*.png`

### 严禁修改（与 WP-48 并行隔离边界）
- 严禁修改 `apps/desktop/src/features/sidebar/Sidebar.tsx`、`apps/desktop/src/features/composer/**`、`apps/desktop/src/features/usage/**`、`crates/braid-protocol/src/entities.rs`（不要改 `Workspace`）、`crates/braid-store/migrations/**`（不要改数据库迁移）、`apps/desktop/src-tauri/src/commands/workspace.rs`、`docs/STATUS.md`。
- 如需在侧栏增加快捷触发入口，将 2 行接入说明写入 `docs/handoff/WP-49.md`，由主控合并 WP-48 与 WP-49 时统一接入。
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 交付物与设计细则

### 1. 协议 DTO 与 IPC 命令
- `ExternalSessionInfo`：
  - `provider: ProviderId`
  - `provider_session_id: String`
  - `title: String`
  - `cwd: Option<String>`（已规范化为本机路径格式）
  - `updated_at: Option<i64>`（epoch ms）
  - `model: Option<String>`
  - `already_imported_task_id: Option<TaskId>`（若 Braid 库中已有相同 `(provider, provider_session_id)` 的未删除任务，则填其 `task_id`，前端显示「已导入 · 打开」）
  - `matched_workspace_id: Option<WorkspaceId>`（若 `cwd` 匹配到已添加的本地工作区，则预填其 `workspace_id`）
- `ImportExternalSessionInput`：
  - `provider: ProviderId`
  - `provider_session_id: String`
  - `workspace_id: Option<WorkspaceId>`（可选显式指定目标工作区；为 `None` 时自动按 `cwd` 匹配已有工作区，若仍无匹配且 `auto_add_workspace == true` 且本地目录存在则自动添加为工作区，否则归入自由会话 `__scratch__`）
  - `title: Option<String>`
  - `cwd: Option<String>`
  - `auto_add_workspace: bool`
- IPC 命令：
  - `provider_list_external_sessions(provider_id?: ProviderId | null, workspace_id?: WorkspaceId | null) -> ExternalSessionInfo[]`（`provider_id` 为空时并发查询所有已启用且就绪的本地 Provider，按 `updated_at DESC` 排序）
  - `task_import_external_session(input: ImportExternalSessionInput) -> Task`（若同一 `(provider, provider_session_id)` 已导入则直接返回已有任务保证幂等；否则创建任务、写入完整历史事件与 `Notice("已从 <Provider> 导入历史会话，可直接继续对话")`、持久化 `provider_session_id` 并置为 `Disconnected` 状态，便于用户直接发消息触发懒恢复续聊）

### 2. Provider 历史读取实现
- **Antigravity（`braid-acp` + `braid-provider-agy`）**：
  - `list_external_sessions(cwd_filter)`：走共享池发送 ACP `session/list`，使用已有 `SessionListEntry::normalized_cwd()` 归一化 Windows 百分号路径（`/d%3A/...` → `d:\...`），做好 UTF-8 替换符容错与 ISO8601 时间解析；若传入 `cwd_filter` 则大小写不敏感匹配过滤。
  - `load_external_history(provider_session_id, cwd)`：走共享池发起 `session/load` 并在不发送 `session/prompt` 的前提下收集完整回放的 `session/update` 转为标准 `TaskEvent`（`MessageDelta`/`MessageDone`、用户消息块、思考、工具调用、计划、`UsageUpdated` 等），收集完毕后 `session/close` 释放会话（不占常驻会话资源）。
  - 注意不要修改用户原 agy 会话内容，严禁在导入时发任何模型请求。
- **Codex（`braid-provider-codex`）**：
  - `list_external_sessions(cwd_filter)`：走共享池调用 `thread/list`（`sortKey: "updated_at"`、`limit` 合理分页如 50–100，按 `cwd` 可选过滤），提取 `thread.id`、`thread.name` / 首条预览、`thread.cwd`、`thread.updatedAt`、`thread.model`。
  - `load_external_history(provider_session_id, cwd)`：走共享池调用 `thread/read`（`{ threadId, includeTurns: true }`，对照 `crates/braid-provider-codex/schema/v2/ThreadReadResponse.json`），将历史 `turns[].items[]` 映射为用户输入、Agent 文本、思考、命令执行/文件编辑工具块等标准 `TaskEvent` 列表（若 `turns` 为空或过大做好截断与降级兜底，绝不崩溃）。
  - 核对导入后的任务在用户发送下一条消息时，`BraidCore` 懒恢复逻辑会自动调用 `provider.resume(..., provider_session_id)` 接上原 `agy` / `codex` 上下文！

### 3. 前端「导入历史会话」弹窗（`features/import-sessions/`）
- 入口：标题栏「文件 → 导入历史会话…」及命令面板 `Ctrl+K` 搜索「导入历史会话」。
- 弹窗交互：
  - 顶部筛选条：Provider 筛选（全部 / Antigravity / Codex）、按当前项目筛选开关、关键词搜索框与「刷新列表」按钮；
  - 列表项清晰展示：Provider 色点、会话标题、所属目录（命中已添加项目时显示项目徽标，未添加时提示「将自动添加项目」或「归入自由会话」）、相对更新时间；
  - 右侧操作：未导入项支持勾选多选批量导入或单条「导入」按钮（导入中显示微加载态）；已导入项显示「已导入 · 打开」直接跳转到该任务；
  - 导入完成后自动刷新侧栏任务列表，单条导入可直接打开该会话（或在批量导入后提示「已导入 N 个会话」）。

## 验收标准
- [ ] 协议绑定与 `docs/contracts/CHANGELOG.md` 同步更新，`pnpm --filter @braid/protocol-ts check:types` 通过。
- [ ] `agy`（基于 fake ACP agent）与 `codex`（基于 fake codex）离线集成测试覆盖：`list_external_sessions` 列表/路径归一化/目录过滤、`load_external_history` 历史消息完整导入落库、重复导入幂等去重、以及导入后发送新消息触发 `resume` 续聊。
- [ ] 前端 Vitest 测试覆盖弹窗筛选、已导入跳转、单条与批量导入状态流转。
- [ ] 保存至少 2 张界面验收截图到 `docs/handoff/assets/wp49-*.png`（导入历史会话列表弹窗、导入后在 Braid 会话流中展示历史记录）。
- [ ] `pnpm check` 全绿，未触碰 WP-48 独占文件与 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-49.md`。
