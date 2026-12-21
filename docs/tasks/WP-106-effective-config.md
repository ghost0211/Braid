# WP-106：运行时配置真实生效状态与能力反馈

- **分支**：`wp/106-effective-config`
- **工作区**：`/home/chentao/projects/Braid-wp106`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增生产依赖**（仅复用既有 `TaskEvent::Notice`、Provider 能力字段与 `Task` 元数据；`braid-provider-claude` 测试可按需启用工作区已锁定 `tokio` 的 `test-util` dev-feature 并在 handoff 中记录）
- **并行隔离**：与 `WP-105`、`WP-107`、`WP-108` 在全部业务源码文件 100% 零交集（仅 `i18n/{zh-CN,en}.ts` 各自追加独立分区）。

---

## 1. 背景与目标

多个 Agent CLI 在运行时对「思考强度」「模型切换」「模式/审批策略」存在拒绝、超时或静默降级场景（例如 `crates/braid-provider-claude/src/lib.rs` 中 `set_max_thinking_tokens` 失败时仍可能更新本地记录并返回成功）。本工作包补齐运行时配置反馈真实性与右侧 Info 面板展示：

1. **Claude Code 运行时配置真实性修复**：
   - `set_max_thinking_tokens` / `set_model` 等控制请求被 CLI 拒绝、返回错误或超时时，**严禁**静默记录成功或覆写本地生效值；需返回明确错误或发出可识别降级提示，切换模型时以 CLI 实际确认结果为准。
   - 清晰告知用户所选思考档位与实际映射预算/结果的差异。
2. **Antigravity (`agy`) 与 OpenCode 配置失败与降级识别**：
   - 统一识别 `agy` / `OpenCode` 运行时切换思考档位/模型/模式失败或不支持时的协议反馈，通过既有能力与事件机制向前端传递可结构化识别的 `Notice`（不硬编码猜测模型能力）。
3. **右侧 `InfoPanel` 当前生效配置与能力卡片**：
   - 在 `apps/desktop/src/features/changes/InfoPanel.tsx` 展示当前会话的可核实配置与 Provider 能力（模型、思考强度、执行模式、审批策略、上下文/能力支持项等）。
   - **诚实标注状态**：已由运行时确认的项标注为已生效；无法由 CLI 实时回读确认的配置明确标注为「偏好 / 未验证」；若收到最近配置降级/失败 `Notice`（经 `i18n/configNotice.ts` 解析本地化），在对应项旁显示醒目告警提示。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust Provider 与测试**：
  - `crates/braid-provider-claude/{Cargo.toml, src/lib.rs}` 及 `crates/braid-provider-claude/tests/**`
  - `crates/braid-provider-agy/src/lib.rs` 及 `crates/braid-provider-agy/tests/**`
  - `crates/braid-provider-opencode/src/lib.rs` 及 `crates/braid-provider-opencode/tests/**`
- **桌面前端与测试**：
  - `apps/desktop/src/features/changes/{InfoPanel.tsx, changes.css, panels.test.tsx}`（及同目录辅助子组件）
  - `apps/desktop/src/i18n/{configNotice.ts, zh-CN.ts, en.ts}`
- **文档**：`docs/tasks/WP-106-effective-config.md`、`docs/handoff/WP-106.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/**`
- `crates/braid-core/**`、`crates/braid-acp/**`、`crates/braid-provider-{codex,pi}/**`
- `apps/desktop/src-tauri/**`、`apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/features/composer/**`

---

## 3. 验收标准

1. **Provider 离线协议测试**：
   - `braid-provider-claude`：控制请求被拒绝或超时时绝不静默成功且不污染本地记录；模型切换以 CLI 确认为准。
   - `braid-provider-agy` & `braid-provider-opencode`：配置拒绝/降级时正确发出可识别反馈，正常切换不受回归影响。
2. **前端 `InfoPanel` 与双语/样式校验**：
   - `panels.test.tsx` 覆盖：已确认配置、偏好/未验证标注、配置降级告警展示、Provider 能力列表及中英文切换；
   - `changes.css` 颜色与尺寸严格使用 `styles/tokens.css` 变量（`tokens.test.ts` 全绿）；
   - `configNotice.ts` 与前端源码无未国际化硬编码中文（`i18n.test.ts`、`a11y.test.tsx` 全绿）。
3. **门禁与交接**：
   - `pnpm check` 全绿；
   - 编写 `docs/handoff/WP-106.md`（如有 `Cargo.toml` dev-dependency 变更需在 handoff 中显式说明），在本分支提交，不推送、不合并 `main`。
