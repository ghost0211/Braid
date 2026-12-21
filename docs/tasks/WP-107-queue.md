# WP-107：消息队列持久化、快捷编辑与发送确认状态

- **分支**：`wp/107-queue`
- **工作区**：`/home/chentao/projects/Braid-wp107`
- **契约版本**：**零契约变更、零 SQLite 迁移、零新增依赖**（纯前端浏览器/WebView 持久化）
- **并行协调**：与 `WP-105` 同属第一轮且共同接触 `Composer.tsx` / `PromptEditor.tsx`。本包**严禁**修改普通发送、`Ctrl+Enter` 本轮追加或后端/IPC 文件，保持队列逻辑高度内聚在 `stores/queue*.ts` 与队列展示区域。

---

## 1. 背景与目标

当前消息队列仅存在于内存中（`apps/desktop/src/stores/queue.ts`），应用刷新或重启后排队指令会直接丢失；同时在发送中遇到中断或失败时缺少明确的队列项状态与人工确认机制。本工作包将队列升级为可靠、透明、顺手的持久化排队体验：

1. **按任务持久化与安全恢复（`stores/queue-storage.ts` + `stores/queue.ts`）**：
   - 按 `taskId` 持久化每条排队消息（文本、附件元数据、创建时间、状态等），重启/刷新后自动恢复，兼容任务列表尚未完成加载的冷启动时序。
   - 妥善处理附件体积限制、`localStorage` 存储超限（quota exceeded）、损坏数据兜底与已删除/归档任务的过期队列清理。
   - **防重复投递红线**：应用重启时，或发送中丢失回执（in-flight 中断）的消息，**绝对不能自动重发**；必须落为「待用户确认（needs confirmation）」状态，并暂停该任务后续 FIFO 出队，直到用户明确选择「重试/恢复发送」或「放弃/删除」。
2. **队列状态展示与交互（`Composer.tsx`、`PromptEditor.tsx`、`composer.css`）**：
   - 明确区分并展示队列项 4 种状态：**等待中（queued/waiting）**、**发送中（sending）**、**发送失败（failed）**、**需用户确认（needsConfirm）**。
   - 支持对失败或待确认项执行「恢复发送 / 放弃」，严格维持其余项的 FIFO 顺序。
   - 支持快捷键 **`Alt+↑`** 快速拉回并编辑该任务最近一条可编辑的排队消息（恢复到输入框草稿中），方便临时修改尚未发出的指令。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `apps/desktop/src/stores/{queue.ts, queue-storage.ts}`
- `apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, composer.css, queue.test.ts, composer.test.tsx}`（仅限队列渲染、队列状态操作与 `Alt+↑` 快捷编辑，勿改普通发送与 `WP-105` steering 路径）
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `composer.queue.*` 词条）
- `docs/tasks/WP-107-queue.md`、`docs/handoff/WP-107.md`

### 禁止修改的文件
- `docs/STATUS.md`、`package.json`、`pnpm-lock.yaml`、任何 Rust / `braid-protocol` / `packages/protocol-ts` / `docs/contracts` 文件
- `apps/desktop/src/lib/ipc/**`、`apps/desktop/src/stores/{transcript.ts, drafts.ts, tasks.ts}`
- 其他所有 feature 目录

---

## 3. 验收标准

1. **队列存储与状态机单测（`queue.test.ts`）**：
   - 持久化与重启恢复、任务列表延迟加载后绑定、已删除任务自动清理；
   - 存储超限与损坏 JSON 降级不崩溃、附件序列化边界处理；
   - 发送中断/重启后绝不自动重发（进入需用户确认态并阻断后续出队），用户点击恢复后按 FIFO 继续执行，点击放弃后干净移除；
   - 发送失败态展示错误并支持重试/放弃。
2. **UI 与快捷键集成测试（`composer.test.tsx`）**：
   - 展示等待/发送中/失败/需确认 4 种状态与对应操作按钮；
   - `Alt+↑` 拉回最近一条可编辑排队消息至输入框；
   - 双语词条完整（`i18n.test.ts`）、ARIA 规范（`a11y.test.tsx`）、样式全走 `tokens.css`（`tokens.test.ts`）。
3. **门禁与交接**：
   - `pnpm check` 全绿；
   - 编写 `docs/handoff/WP-107.md`，在本分支提交，不推送、不合并 `main`。
