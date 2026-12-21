# WP-105：运行中追加指令（Native Steering）

- **分支**：`wp/105-steering`
- **工作区**：`/home/chentao/projects/Braid-wp105`
- **契约版本**：兼容追加 **`v1.34`**（零 SQLite 迁移、零新增外部依赖；保留 `main` 的 `v1.33`）
- **并行协调**：与 `WP-106`、`WP-108`、`WP-107` 同属第一轮并行包。与 `WP-107` 存在 `Composer.tsx` / `PromptEditor.tsx` 的小范围重叠（本包严禁修改队列逻辑 `stores/queue*`），与 `WP-108` 存在 `braid-acp/src/provider.rs`、`braid-core/src/{provider,session,core}.rs`、`commands/task.rs`、`CHANGELOG.md` 的末尾追加重叠（合并时按序合入即可）。

---

## 1. 背景与目标

当前任务运行中发消息只能进入下一轮排队（`Enter`），当 Agent 走偏方向时用户无法在当前轮次中途实时纠偏。本工作包为支持原生 Steering 协议的 Agent 打通「本轮追加纯文本」通路，同时保持既有 `Enter` 排队语义完全不变：

1. **协议与 IPC（兼容追加 `v1.34`）**：
   - `TaskEvent::TurnSteered { text }`（TS 标签 `"turnSteered"`，信封 `turnId` 指向被追加的活跃轮次），表示适配器已确认接收本轮追加，不推定模型已执行。
   - 新增桌面 IPC 命令：
     - `task_steering_turn(taskId) -> TurnId | null`：仅当任务处于可追加活跃轮次、未被审批/问卷阻塞、且对应 Provider 适配器原生支持 steering 时返回当前 Braid `turnId`，否则返回 `null`。
     - `task_steer(taskId, turnId, text) -> void`：客户端必须显式绑定当前界面展示的 `turnId`，后端严格校验轮次匹配与运行态后仅转发到原生 steering 接口；**严禁**将过期轮次或失败追加自动降级为新轮次或普通 prompt。
2. **多 Provider 原生适配器接入**：
   - **Codex**：调用原生 `turn/steer`，校验 `expectedTurnId`（与当前活跃 Codex turn 一致）。
   - **Pi Agent**：调用原生 `steer` RPC 命令（不影响现有 `follow_up` / 排队）。
   - **ACP 族（Kimi Code / OpenCode）**：按握手/能力声明开放 `_session/steering` 扩展（本包**不修改** `crates/braid-acp/src/presets.rs` 与历史导入逻辑）；不支持或未知的 ACP 实现保持不可追加（返回 `null` / 仅允许排队）。
3. **桌面前端交互与会话展示**：
   - `PromptEditor` / `Composer` 在 `steerableTurn === visibleTurn` 时提供「本轮追加」按钮（`<Zap />`）与 `Ctrl+Enter`（macOS `Cmd+Enter`）快捷键；不改变 `Enter` 加入队列、停止按钮与普通发送逻辑。
   - 存在图片/文件附件、斜杠命令（`/` 开头）、未决审批、未决问卷、归档态或不支持的 Provider 时禁用本轮追加。
   - 追加失败时保留输入框内容并展示错误提示；成功后清空输入框，会话时间线通过 `turnSteered` 清晰展示已接收记录。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与契约**：`crates/braid-protocol/src/events.rs`、`packages/protocol-ts/src/generated/TaskEvent.ts`（执行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.34`）
- **Rust 后端与适配器**：
  - `crates/braid-core/src/{provider.rs, session.rs, core.rs}` 及对应测试
  - `crates/braid-provider-codex/src/{lib.rs, pool.rs}` 及 `crates/braid-provider-codex/tests/**`
  - `crates/braid-provider-pi/src/lib.rs` 及 `crates/braid-provider-pi/tests/**`
  - `crates/braid-acp/src/provider.rs` 及 `crates/braid-acp/tests/{fake_agent/bin.rs, fake_agent_integration.rs}`
  - `apps/desktop/src-tauri/src/commands/{mod.rs, task.rs}`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts, mock/search.ts}`
  - `apps/desktop/src/stores/transcript.ts` 及对应单测
  - `apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, composer.test.tsx}`（严禁修改 `stores/queue*` 与队列状态 UI）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `composer.task.steer*` 词条）
- **文档**：`docs/tasks/WP-105-steering.md`、`docs/handoff/WP-105.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-acp/src/presets.rs`（归属 WP-108）
- `apps/desktop/src/stores/queue*.ts`（归属 WP-107）
- `apps/desktop/src/features/changes/InfoPanel.tsx`（归属 WP-106）

---

## 3. 验收标准

1. **协议与核心状态机**：
   - `braid-protocol` 单测验证 `TaskEvent::TurnSteered` 序列化/反序列化与 `pnpm --filter @braid/protocol-ts check:types` 一致；
   - `braid-core` 离线测试覆盖：运行中有效 `turn_id` 追加成功并落盘 `TurnSteered`；过期/错误 `turn_id`、待审批/待问卷、非运行态、不支持 steering 的 Provider 均被拒绝且**不会**新建轮次或中断当前轮。
2. **三类适配器离线测试**：
   - Codex（校验 `expectedTurnId`）、Pi（原生 `steer`）、ACP（按能力开放 `_session/steering`，未知实现拒绝）均有离线假进程测试覆盖。
3. **前端与 Mock 验收**：
   - `mockApi` 实现 `taskSteeringTurn` / `taskSteer` 与 `turnSteered` 事件；
   - `composer.test.tsx` / `transcript` 测试覆盖：运行中显示追加按钮、`Ctrl+Enter` 发送本轮追加、`Enter` 仍走排队、附件/斜杠命令/审批阻塞时禁用、失败保留输入、成功渲染 `turnSteered` 提示。
4. **门禁与交接**：
   - `pnpm check` 全绿（含 `biome ci`、`tsc`、`vitest`、`i18n.test.ts`、`a11y.test.tsx`、`cargo fmt`、`cargo clippy -D warnings`、`cargo test --workspace`、`pnpm build --debug`）；
   - 编写 `docs/handoff/WP-105.md`（写明 CLI 版本限制与未真机验证项），在本分支提交，不推送、不合并 `main`。
