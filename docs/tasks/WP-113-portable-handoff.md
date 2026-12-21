# WP-113：跨 Agent 上下文交接增强（Portable Handoffs & 固定重要上下文）

- **分支**：`wp/113-portable-handoff`
- **工作区**：`/home/chentao/projects/Braid-wp113`
- **契约版本**：兼容追加 **`v1.38`**（零 SQLite 迁移、零新增外部依赖、零新增 IPC 命令；仅在 `crates/braid-protocol/src/ipc.rs` 为 `HandoffPreview` 末尾追加可选可空字段 `sections?: HandoffSections | null`，保留 `summary` 100% 向后兼容）
- **并行隔离**：与 `WP-114`、`WP-115`、`WP-116` 在全部业务源码文件 100% 零交集；仅在 `export-types.rs`、`CHANGELOG.md`、`i18n` 做独立分区追加。

---

## 1. 背景与目标

当前 `crates/braid-core/src/handoff.rs` 仅提取第一条任务目标、最近一次计划、最后一条 Agent 回复和当前 Diff。在长达数十轮的会话中，用户中途追加的纠偏与约束、最近几轮上下文、测试执行结果与未决问题很容易在跨 Agent 转交时丢失。

本工作包将「转交给」升级为结构化、可控预算的可移植上下文交接（Portable Handoffs）：

1. **后端结构化交接上下文提取（`crates/braid-protocol/src/ipc.rs` + `crates/braid-core/src/handoff.rs`）**：
   - 在 `ipc.rs` 定义 `HandoffSections`（全部字段清晰语义、支持 `serde(rename_all = "camelCase")`），并作为 `#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]` 的 `sections: Option<HandoffSections>` 挂在 `HandoffPreview` 末尾：
     - `goal: Option<String>`：原始任务目标（首轮 prompt）
     - `user_constraints: Vec<String>`：用户中途追加的要求与纠偏（提取第 2 轮及之后的全部用户 prompt 与 `TaskEvent::TurnSteered` 追加指令，按时间保序、单条合理截断去重）
     - `recent_turns: Vec<String>`：最近 5 轮精简问答（每轮含用户要点与助手结论摘要）
     - `plan: Option<String>`：当前计划与完成进度
     - `diff: Option<String>`：已修改文件及 Diff 摘要（沿用既有字节/行数预算）
     - `latest_test_result: Option<String>`：最近一次测试或检查命令工具调用（如 `test`/`check`/`vitest`/`cargo`/`pytest`/`lint`）的结果摘要
     - `open_issues: Vec<String>`：尚未解决的问题（未完成计划项、最近 `Error` 事件、或最后失败工具摘要）
     - `tool_history: Option<String>`：全部工具执行记录紧凑清单（默认在前端不勾选，按需启用）
   - 保持 `HandoffPreview.summary` 仍然由后端拼装为默认完整交接正文（兼容旧客户端与既有 `handoff_integration.rs` 测试！）。
2. **「固定为重要上下文」标记（`stores/pinned-context.ts` + `ConversationView.tsx`）**：
   - 新增 `apps/desktop/src/stores/pinned-context.ts`（按 `taskId` 持久化在 `localStorage`，支持固定/取消固定、清理已删除任务、防损坏兜底）；
   - 在 `ConversationView.tsx` 消息操作栏（紧邻复制/分支图标按钮）新增紧凑的「固定为交接上下文」开关按钮（`<Pin />`，有清晰 ARIA 标签与已固定视觉态），用户可将任意关键用户指令或 Agent 结论钉选为交接必带内容。
3. **升级 `HandoffDialog.tsx`：模块勾选、Token 预算估算与复用导出**：
   - 在交接弹窗上方展示清晰的模块勾选清单（默认勾选：原始目标、用户固定上下文、用户追加要求与约束、最近 5 轮对话、当前计划与进度、已修改文件与 Diff、最近一次测试结果、尚未解决的问题；默认不勾选：全部工具执行记录）；
   - 勾选/取消任意模块时自动重新拼装下方可编辑交接正文（若用户已手工修改正文，切换模块前给出柔和提示或提供「按勾选重新生成」），并实时显示**预计占用上下文（如 `约 4,280 tokens`）**；
   - 提供**「复制为开发说明」**与**「保存为 Markdown」**操作按钮，方便将交接摘要沉淀为可复用文档；
   - 保持 `HandoffDialog` 既有无项目/本地/SSH 跨 Agent 转交与 worktree 选项 100% 兼容。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/{ipc.rs（仅 HandoffPreview / HandoffSections）, bin/export-types.rs}`、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.38`）
- **Rust 后端**：`crates/braid-core/src/handoff.rs`、`crates/braid-core/tests/handoff_integration.rs`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/mock.ts`（仅更新 `taskHandoffPreview` 填充 `sections`）
  - `apps/desktop/src/stores/pinned-context{.ts,.test.ts}`（新增）
  - `apps/desktop/src/features/handoff/**`（升级 `HandoffDialog.tsx`、`handoff.css`、`handoff.test.tsx`，新增 `handoff-builder.ts` 纯函数拼装与 Token 估算）
  - `apps/desktop/src/features/conversation/ConversationView.tsx`（仅在消息操作栏追加「固定为交接上下文」按钮，严禁改动滚动跟随状态机、`Ctrl+F` 与 `PlanArtifactBanner`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `handoff.*` 分区词条）
- **交接与任务卡**：`docs/tasks/WP-113-portable-handoff.md`、`docs/handoff/WP-113.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{events.rs, review.rs}`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`
- `apps/desktop/src-tauri/**`
- `apps/desktop/src/features/{terminal,sidebar,approvals,changes,composer,artifacts,settings}/**`、`apps/desktop/src/features/conversation/ConversationHeader.tsx`

---

## 3. 验收标准

1. **后端提取测试（`handoff.rs` & `handoff_integration.rs`）**：
   - 验证多轮会话正确提取 `goal`、后续纠偏与 `TurnSteered` 到 `user_constraints`、最近 5 轮 `recent_turns`、`latest_test_result`、`open_issues`、`tool_history` 与 `diff`，既有 `HandoffPreview.summary` 100% 向后兼容；
   - `pnpm --filter @braid/protocol-ts check:types` 无漂移。
2. **前端固定上下文与交接弹窗测试**：
   - `pinned-context.test.ts` 覆盖按任务固定/取消固定、持久化恢复、损坏数据兜底；
   - `handoff.test.tsx` 覆盖模块勾选实时重拼正文与 Token 估算变化、注入已固定上下文、复制/导出 Markdown、提交转交全流程；
   - `handoff.css` 严守 `tokens.css` 变量（`tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿）。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-113.md`，在本分支提交，不推送、不合并 `main`。
