# WP-99：轻量 `braid` CLI 与本地 MCP 编排服务

- **分支**：`wp/99-braid-cli-mcp`
- **工作区**：`d:\proj\Braid-wp99`
- **契约版本**：兼容追加 `v1.29`（仅暴露本机 MCP 状态与一键配置命令所需的脱敏元数据，严禁在普通状态或诊断导出中泄露令牌明文；零 SQLite 迁移、零新增外部依赖——`reqwest` 已在根 `Cargo.toml` 锁定）
- **并行隔离**：与 `WP-98`（`features/conversation`）、`WP-100`（`components/code` / `changes` / `Composer` 行内评论）、`WP-101`（`stores/ui` / `app` / `features/preview`）在全部源码文件 100% 零交集；双语文件仅在 `settings.remote.*` 分区追加本包词条。

---

## 1. 背景与目标

参考 2026 年主流多 Agent 工具（`t3code`、`paseo`、`Paradev`）的演进共识：与其在 UI 里堆砌一套笨重的硬编码 DAG 编排引擎，不如**把 Braid 自身薄包成轻量 `braid` CLI 与标准本地 MCP Server**，让任意主控 Agent（Antigravity / Codex / Claude Code / OpenCode / Pi）都能直接调用 Braid 来创建 worktree 子会话、跨 Provider 分派任务、监控进度、读取 Diff 与发送追问，从而以极低成本解锁真正的跨 Agent 编排能力。

核心设计目标：
1. **复用现有 `braid-server` HTTP/WS 能力**：`crates/braid-server` 已经具备 `/api/v1/workspaces`、`/api/v1/providers`、`/api/v1/tasks`（含建 worktree 任务、追问、取消、查事件、读 Diff/文件）与 `/ws/v1/events`。
2. **本机免扫码受控鉴权（严格安全边界）**：
   - 新增「本机控制 / MCP」能力（默认关闭或跟随远控开关，可在设置页独立开关）：开启后仅监听 `127.0.0.1` 回环地址（若远控网关已开启则直接复用现有监听端口），在 `%APPDATA%\Braid\local-mcp.json`（Unix 权限 `0600`）生成并落盘本机专属 `baseUrl` 与 `token`（仅接受来自 `127.0.0.1`/`::1` 回环来源的请求！远端 Tailscale/LAN 请求绝不接受该本机令牌！）。
   - **安全红线**：严禁读取任何外部 Agent 的凭据文件；`diagnostics_export` 与日志严禁泄露本机 MCP 令牌；所有由 MCP 创建的子任务仍严格遵守 Braid 既有审批策略、路径沙箱与推送人工确认规则，不提供绕过审批的暗门。
3. **新增轻量 `braid` 二进制（CLI + 标准 stdio MCP Server）**：
   - 在 `crates/braid-server` 下新增 `[[bin]] name = "braid"`（`crates/braid-server/src/bin/braid.rs`），支持：
     - **人类/脚本 CLI 子命令**：`braid workspaces`、`braid providers`、`braid tasks [--workspace <id>] [--status <st>]`、`braid create --workspace <id> --provider <id> [--model <m>] [--effort <e>] [--worktree] [--base-branch <b>] --prompt <text>`、`braid status <task-id>`、`braid prompt <task-id> <text>`、`braid wait <task-id> [--timeout <sec>]`、`braid diff <task-id> [--file <path>]`、`braid cancel <task-id>`、`braid mcp`（全部支持 `--json` 输出）。
     - **标准 JSON-RPC 2.0 MCP over stdio（`braid mcp`）**：实现 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`，提供清晰的 JSON Schema 工具集：
       1. `braid_list_workspaces`
       2. `braid_list_providers`
       3. `braid_list_tasks`
       4. `braid_get_task`（返回任务元数据、状态与最近轮次摘要/最后回复，避免一次性吐出海量事件撑爆主控上下文）
       5. `braid_create_task`（支持指定 `workspaceId`、`provider`、`model`、`effort`、`useWorktree`、`baseBranch`、`approvalPolicy`、`prompt`）
       6. `braid_send_prompt`
       7. `braid_wait_task`（轮询/等待任务进入 `idle` / `awaitingApproval` / `failed` / `cancelled` 或超时返回当前快照，带清晰 `pendingApprovals` / `pendingQuestions` 提示）
       8. `braid_get_diff`（返回改动文件统计，传 `path` 时返回单文件 unified diff）
       9. `braid_cancel_task`
4. **桌面端设置页一键接入指引**：
   - 在 `apps/desktop/src/features/settings/RemoteGatewaySection.tsx` 新增「本机 MCP 与 CLI 编排」区块：展示本机 MCP 开关、运行地址、连接状态、重新轮换本机令牌按钮，以及一键复制 **Claude Code**（`claude mcp add ...`）、**Codex**（`codex mcp add ...`）与 **Antigravity / 通用 JSON**（`mcpServers`）配置片段（仅复制可执行文件路径与 `mcp` 参数，不把明文令牌硬编码进复制的配置文件！`braid mcp` 运行时自动读取本机 `%APPDATA%\Braid\local-mcp.json`）。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **Rust 服务端与 CLI/MCP（本包独占）**：
  - `crates/braid-server/Cargo.toml`（仅添加 `[[bin]] name = "braid"` 与引用已在根 `Cargo.toml` 锁定的 `reqwest.workspace = true`，严禁改根 `Cargo.toml`/`Cargo.lock`！）
  - `crates/braid-server/src/{auth.rs, config.rs, http.rs, runtime.rs, state_store.rs, lib.rs}`（支持本机回环控制令牌校验、本地信息文件读写与令牌轮换）
  - `crates/braid-server/src/mcp/**`（新增：HTTP 客户端封装、CLI 参数解析与 JSON-RPC 2.0 MCP stdio 协议处理及单测）
  - `crates/braid-server/src/bin/braid.rs`（新增：`braid` CLI 与 `braid mcp` 入口）
  - `crates/braid-server/tests/**`（新增端到端集成测试：启动真实 `RemoteGateway` 回环实例，完整测试 `braid` MCP `initialize` → `tools/list` → `braid_list_workspaces` → `braid_create_task` → `braid_wait_task` → `braid_get_task` → `braid_get_diff` → 非回环来源拒绝本机令牌）
- **协议与 Tauri 桥接（本包独占）**：
  - `crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}`、`crates/braid-protocol/tests/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`（兼容追加 `v1.29`：`LocalMcpStatus` 与 `gateway_local_mcp_status` / `gateway_local_mcp_set_enabled` / `gateway_local_mcp_rotate_token`）
  - `apps/desktop/src-tauri/src/{state.rs, commands/gateway.rs, commands/mod.rs}`
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
- **前端设置页（本包独占）**：
  - `apps/desktop/src/features/settings/{RemoteGatewaySection.tsx, RemoteGatewaySection.test.tsx, settings.css}`
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`（仅改/追加 `settings.remote.*` 分区）
- **交接文档**：
  - `docs/handoff/WP-99.md`

### 严格禁止修改的文件
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`docs/STATUS.md`、`docs/02-architecture.md`、`docs/03-ui-design.md`、`docs/05-roadmap.md`
- `crates/braid-core/**`（如非绝对必要不改；`braid-server` 已具备所需全部 core 调用）、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/styles/**`、`apps/desktop/src/components/**`
- `apps/desktop/src/features/{conversation,changes,artifacts,composer,preview,board,compare,schedules,terminal,usage,sidebar,approvals}/**`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 安全与工程细节

1. **严格回环隔离**：
   - 本机控制令牌（前缀可区分如 `brd_local_<...>`）在 `http.rs` 中间件校验时，必须同时校验客户端远端 IP 为 `IpAddr::is_loopback()`；来自 Tailscale 或局域网的任何非回环 IP 携带本机令牌必须返回 `401 Unauthorized`。
   - 关闭「本机 MCP」开关或桌面端退出时，清理/失效本机令牌并更新状态文件；重新轮换令牌时立即覆盖旧哈希使旧令牌失效。
   - 严禁在 `LocalMcpStatus`、前端 IPC、日志或 `diagnostics_export` 中暴露本机令牌明文（`braid` CLI/MCP 从本机数据目录的 `local-mcp.json` 读取，或通过显式环境变量 `BRAID_LOCAL_URL` / `BRAID_LOCAL_TOKEN` 覆盖以便测试）。
2. **MCP stdio 协议干净**：
   - `braid mcp` 的 `stdout` 只能输出合法的 JSON-RPC 2.0 行（每行一条 JSON，遵循 MCP stdio 规范），所有诊断日志必须输出到 `stderr`，严禁向 `stdout` 打印任何普通文本或 tracing 日志！
   - `braid_get_task` 应汇总任务状态、最后一条 Agent 回复（合理截断长度如 8KB）、最近改动文件统计与待处理审批/问卷数量，方便主控 Agent 直接做决策。
3. **跨平台路径**：
   - `local-mcp.json` 路径定位必须与桌面端 `AppState` 数据目录完全一致（遵循 `BRAID_DATA_DIR` 覆盖，Windows 默认 `%APPDATA%\Braid`），兼容空格与中文用户名。

---

## 4. 验收标准

1. **端到端 MCP/CLI 测试**：`cargo test -p braid-server` 新增测试完整覆盖 MCP `initialize`、`tools/list`（全部 9 个工具与 schema）、`braid_list_workspaces`、`braid_create_task`、`braid_wait_task`、`braid_get_task`、`braid_get_diff`、`braid_cancel_task`，并验证非回环 IP 使用本机令牌被拒绝 `401`、令牌轮换后旧令牌立即失效。
2. **安全脱敏核验**：`diagnostics_export` 与 `LocalMcpStatus` 不包含任何令牌明文；`braid mcp` `stdout` 严格纯净 JSON-RPC。
3. **设置页 UI 与单测**：`RemoteGatewaySection.test.tsx` 覆盖本机 MCP 启停开关、令牌轮换与一键复制 Claude/Codex/通用 JSON 配置片段，配置片段不含明文令牌。
4. **全量门禁**：`pnpm check` 全部通过（含 `protocol-ts check:types`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`），并产出 `docs/handoff/WP-99.md`。
