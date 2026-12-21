# WP-108：Kimi Code 外部历史会话导入 + MiniMax 旁路提问（`/btw`）

- **分支**：`wp/108-acp-extras`
- **工作区**：`/home/chentao/projects/Braid-wp108`
- **契约版本**：兼容追加 **`v1.35`**（零 SQLite 迁移、零新增外部依赖，不新增 `TaskEvent` 或新 DTO）
- **并行协调**：与 `WP-105` 同属第一轮，共同在 `braid-acp/src/provider.rs`、`braid-core/src/{provider,session,core}.rs`、`commands/task.rs`、`lib/ipc/*`、`CHANGELOG.md` 做末尾追加。本包独占 `crates/braid-acp/src/presets.rs`、导入界面与 `SideQuestion.tsx`。

---

## 1. 背景与目标

WP-104 已将 Kimi Code 与 MiniMax Code 接入为内置 ACP Provider，但两个 Agent 各自有一项投入小、收益高的原生扩展尚未开放：

1. **Kimi Code 外部历史会话导入与续聊**：
   - 在 `crates/braid-acp/src/presets.rs` 开启 Kimi 预设的外部历史会话能力，并按 ACP `initialize` 握手实际返回的能力动态判断（兼容旧版未实现 `session/list` / `session/load` 的 CLI，不硬报错）。
   - 在导入弹窗（`ImportSessionsContent.tsx`）展示 Kimi 来源筛选、按项目路径过滤、避免重复导入，导入后可正常恢复续聊。
2. **MiniMax Code 原生旁路提问（`mcode/session/btw`）**：
   - **契约 `v1.35`（兼容追加）**：新增桌面 IPC 命令 `task_side_question(taskId: string, question: string) -> string`（TS 为 `taskSideQuestion`）。
   - **后端链路**：在 `braid-acp/src/provider.rs` 实现 `mcode/session/btw` JSON-RPC 扩展调用，经 `braid-core` 转发到已连接的 MiniMax 会话；**严禁**修改主对话事件流、队列或活跃轮次，**严禁**在失败或旧版不支持时退回普通 `prompt`（直接返回明确 `BraidError`）。
   - **前端入口**：在 `ConversationHeader.tsx` 为 MiniMax 会话提供独立的旁路提问弹窗组件 `SideQuestion.tsx`（与主对话/队列完全隔离），支持随时查看最新一次旁路问答；切走任务不丢失进行中的回复；提问失败时保留输入文本，旧版不支持时给出明确降级说明。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`docs/contracts/CHANGELOG.md`（追加 `v1.35`）
- **Rust 后端与 ACP**：
  - `crates/braid-acp/src/{presets.rs, provider.rs}`、`crates/braid-acp/tests/{fake_agent/bin.rs, preset_extras.rs}`
  - `crates/braid-core/src/{provider.rs, session.rs, core.rs}`（以及如需复用时间戳解析函数，仅允许对 `usage_analytics.rs` 的 `parse_rfc3339_ms` 开放 `pub` 可见性并在 handoff 中说明）
  - `apps/desktop/src-tauri/src/commands/{mod.rs, task.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts, mock/seed.ts}`
  - `apps/desktop/src/features/import-sessions/{ImportSessionsContent.tsx, import-sessions.test.tsx}`
  - `apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx, SideQuestion.tsx, side-question.css}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 Kimi 导入来源与旁路提问分区词条）
- **交接与任务卡**：`docs/tasks/WP-108-acp-extras.md`、`docs/handoff/WP-108.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`
- `crates/braid-provider-{agy,codex,claude,opencode,pi}/**`
- `apps/desktop/src/features/{composer,changes}/**`、`apps/desktop/src/stores/queue*.ts`

---

## 3. 验收标准

1. **Kimi 历史导入**：
   - `preset_extras.rs` 等离线测试覆盖：握手支持 `session/list` 时正确列出会话、旧版不支持时安全返回空列表/降级；
   - `import-sessions.test.tsx` 覆盖：Kimi 来源展示、按项目过滤、导入去重与可恢复性。
2. **MiniMax 旁路提问**：
   - 离线 ACP 测试验证 `mcode/session/btw` 调用成功返回独立答案，不触发 `TurnStarted`/`TurnCompleted` 主轮次事件，旧版不支持（`-32601`）返回清晰错误且绝不回退为普通 prompt；
   - `ConversationHeader.test.tsx` 覆盖：MiniMax 会话显示旁路提问入口（非 MiniMax 不误显）、独立显示回答、请求失败保留用户问题、不干扰主对话与队列；
   - `side-question.css` 仅使用 `tokens.css` 变量（`tokens.test.ts` 全绿），双语与无障碍门禁（`i18n.test.ts`、`a11y.test.tsx`）全绿。
3. **门禁与交接**：
   - `pnpm check` 全绿；
   - 编写 `docs/handoff/WP-108.md`（记录真机版本验证限制及 `usage_analytics.rs` 可见性调整说明），在本分支提交，不推送、不合并 `main`。
