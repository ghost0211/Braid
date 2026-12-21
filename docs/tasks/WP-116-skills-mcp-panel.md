# WP-116：Agent 能力可视化（Skills、MCP Servers 与 `/` 命令分组）

- **分支**：`wp/116-skills-mcp-panel`
- **工作区**：`/home/chentao/projects/Braid-wp116`
- **契约版本**：兼容追加 **`v1.40`**（零 SQLite 迁移、零新增外部依赖；新增独立协议模块 `crates/braid-protocol/src/capabilities.rs`，绝不触碰 `ipc.rs` 与 `events.rs`）
- **并行隔离**：与 `WP-113`、`WP-114`、`WP-115` 在全部业务源码文件 100% 零交集；仅在 `export-types.rs`、`commands/mod.rs`、`lib/ipc`、`CHANGELOG.md`、`i18n` 做末尾追加。

---

## 1. 背景与目标

Codex、Claude Code、Pi、OpenCode 等 Agent 各自内置了丰富的 Skills、MCP Servers 和 Slash Commands，但当前全部藏在 CLI 内部或以单一扁平列表显示，用户既看不到当前会话实际连上了哪些 MCP Server（及是否连接失败），输入 `/` 时也难以区分技能、项目/扩展命令与内置命令。

本工作包打通多 Provider 只读能力清单采集与前端可视化：

1. **独立协议模块与后端只读采集（契约 `v1.40`）**：
   - 新增 `crates/braid-protocol/src/capabilities.rs`，导出至 `@braid/protocol-ts`：
     - `SkillItem { name, description?, source?, enabled, input_hint? }`
     - `McpServerStatus`（`connected` | `failed` | `disconnected` | `unknown`）与 `McpServerItem { name, status, tool_count?, error? }`
     - `CommandCategory`（`builtin` | `project` | `skill` | `extension` | `template`）
     - `ProviderInventory { provider_id, skills: Vec<SkillItem>, mcp_servers: Vec<McpServerItem>, commands: Vec<SlashCommand>, supports_mcp_inspection: bool, fetched_at: i64 }`
   - 新增桌面 IPC 命令 `provider_inventory(providerId: ProviderId, workspaceId?: WorkspaceId | null) -> ProviderInventory`（TS：`providerInventory`），经 `crates/braid-core/src/inventory.rs` 与 `commands/inventory.rs` 桥接。
   - **各 Provider 只读实现（严禁读取任何外部凭据/密钥文件）**：
     - **Codex (`crates/braid-provider-codex`)**：复用已有 `skills/list` 产出 `skills`（含名称、描述、来源、启用状态、`input_hint`），并接入官方 v2 `mcpServerStatus/list` RPC 采集 `mcp_servers`（名称、连接态、工具数、错误信息）；旧版不支持 `-32601` 时平滑返回空列表，绝不报错。
     - **Claude Code (`crates/braid-provider-claude`)**：从活跃会话 `system:init` 帧扩展解析 `mcp_servers`（名称与 `status`）、`skills`（若有）与 `slash_commands` 并缓存于 Provider 内存，供 `provider_inventory` 返回（零额外进程拉起、零凭据探测）。
     - **默认兜底（Pi / OpenCode / agy / Kimi / MiniMax / 自定义 ACP）**：基于现有 `list_commands` 按前缀标识（如 `[技能]`、`[扩展]`、`[模板]`、`[内置]`）自动归类为 `skills` 与 `commands`，`supports_mcp_inspection = false`（诚实标注「当前 Agent 未开放 MCP 状态查询」，绝不虚构数据）。
2. **右侧 `InfoPanel` 新增「Agent 能力」可视化区块（`features/changes/AgentInventorySection.tsx`）**：
   - 在 `InfoPanel.tsx` 底部挂接可折叠的 `AgentInventorySection`（按需加载并支持手动刷新按钮）：
     - **Skills**：展示数量、启用状态、来源标识、星标收藏常用技能，点击一键插入 `/skill` 到当前任务输入框；
     - **MCP Servers**：展示连接状态色点（绿/红/灰）、工具数与连接失败详情；不支持查询的 Agent 给出诚实简洁提示；
     - **Slash Commands**：展示可用命令数、来源标签与参数提示 `hint`，点击同样可快捷填入输入框。
3. **`/` 命令补全按类别分组 + 收藏置顶（`features/composer/suggestions.ts`）**：
   - 升级命令补全与分类工具（配合本地 `localStorage` 收藏技能/命令集合）：输入 `/` 时按 **「已收藏」「技能」「项目 / 扩展」「内置命令」** 分组排序展示，清晰显示来源徽标与参数提示 `hint`，保证既有 `composer.test.tsx` 全部零回归。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{capabilities.rs, lib.rs, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.40`）
- **Rust 后端**：
  - `crates/braid-core/src/{inventory.rs, provider.rs（仅新增 Provider::inventory 默认方法）, lib.rs, core.rs（仅新增薄代理 provider_inventory）}`
  - `crates/braid-provider-codex/**`（接入 `mcpServerStatus/list` 与覆写 `inventory()`，含假 `codex` 测试）
  - `crates/braid-provider-claude/src/{types.rs, mapper.rs, lib.rs}` 及 `crates/braid-provider-claude/tests/**`（解析 `system:init` 的 `mcp_servers` 并覆写 `inventory()`）
  - `apps/desktop/src-tauri/src/commands/{inventory.rs, mod.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/features/changes/{InfoPanel.tsx, AgentInventorySection.tsx, agent-inventory.css, agent-inventory.test.tsx}`
  - `apps/desktop/src/features/composer/{suggestions.ts, suggestions.test.ts, PromptEditor.tsx（仅斜杠补全弹窗的分组标题与收藏徽标展示，严禁改动普通发送/快捷键/steering/队列逻辑）}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `inventory.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-116-skills-mcp-panel.md`、`docs/handoff/WP-116.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, review.rs, cli_resume.rs}`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-{agy,opencode,pi}/**`
- `crates/braid-core/src/{session.rs, handoff.rs, review.rs}`、`apps/desktop/src-tauri/src/state.rs`
- `apps/desktop/src/features/{handoff,terminal,sidebar,approvals,artifacts,settings,import-sessions,conversation}/**`、`apps/desktop/src/features/changes/{ChangesPanel.tsx, IndependentReviewDialog.tsx, ReviewFeedbackBar.tsx}`

---

## 3. 验收标准

1. **后端能力采集离线测试**：
   - `braid-provider-codex` 测试覆盖 `mcpServerStatus/list`（含已连接、连接失败带错误说明、旧版 `-32601` 优雅降级）与 `skills/list` 汇总为 `ProviderInventory`；
   - `braid-provider-claude` 测试覆盖 `system:init` 解析 `mcp_servers` 并通过 `inventory()` 返回；
   - `braid-core` 默认兜底逻辑正确按标签分类并诚实标 `supports_mcp_inspection = false`，绝不读取任何凭据文件。
2. **前端可视化与 `/` 补全分组测试**：
   - `agent-inventory.test.tsx` 覆盖 Skills / MCP Servers（含失败态）/ Slash Commands 展示、手动刷新、收藏技能、点击插入输入框、不支持 MCP 查询的诚实提示；
   - `suggestions.test.ts` 覆盖 `/` 补全按收藏/技能/扩展/内置分组与参数提示展示；既有 `composer.test.tsx`、`panels.test.tsx` 全部零回归；
   - `agent-inventory.css` 严守 `tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-116.md`，在本分支提交，不推送、不合并 `main`。
