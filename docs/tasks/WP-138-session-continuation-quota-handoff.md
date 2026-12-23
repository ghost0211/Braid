# WP-138：长会话一键总结续开 + 额度耗尽一键转交

- **分支**：`wp/138-session-continuation-quota-handoff`
- **工作区**：`/home/chentao/projects/Braid-wp138`
- **契约版本**：**零契约变更**（复用既有 WP-113 `handoff_preview` / `task_handoff` 与 WP-109/WP-141 额度/限额事件；如需可选字段仅做最小兼容追加至 `crates/braid-protocol/src/ipc.rs` 以外的独立区域，优先零契约变更实现）
- **推荐排期**：Wave 2（与 `WP-140` 并行，合入 `WP-141` 后即可直接消费 OpenCode `-32003` 与最新限额事件）
- **并行隔离**：与 `WP-140` 零冲突——前端引导横幅挂载于 `Composer` 上方区域（不修改 `ConversationView.tsx` 顶部历史分页逻辑），不触碰 `crates/braid-git/src/ssh.rs`、`crates/braid-store/**`、`crates/braid-core/src/session.rs` 与 `apps/desktop/src/stores/tasks.ts` 的事件分页逻辑。

---

## 1. 背景与目标

日常重度使用 Braid 时有两个极高频痛点：
1. **长会话上下文越来越重**：对话超过 60–100 轮或上下文占用 ≥ 75%（或者隔天回来继续旧会话）时，模型变慢、成本高、容易遗忘早期约束，用户希望**一键把当前会话总结成干净的新会话继续**，而不是手动开 `HandoffDialog` 逐项配置。
2. **订阅额度耗尽/命中限额**：某个 Agent（Claude / Codex / agy / OpenCode 等）在干活中途撞上限额（`rate_limit`、OpenCode `-32003`、额度使用率 ≥ 98% 或 429/quota exceeded 错误）时，用户希望**直接点一下按钮，把当前任务上下文与代码 Diff 无缝转交给另一个当前有额度的 Agent 接着干**。

本工作包复用 WP-113（Portable Handoffs）与用量额度数据，打造无缝闭环：

### 目标 1：后端紧凑续开与目标推荐增强（`crates/braid-core/src/handoff.rs`）
- 优化 `handoff.rs` 的上下文摘要提取：
  - 针对同 Provider 续开（长会话压缩续聊）与跨 Provider 额度转交，保证保留：原始任务目标、用户中途追加约束（含 `TurnSteered`）、当前计划与进度、最近 5 轮核心问答、已修改文件与 Diff、未决问题与最近失败测试输出；
  - 对「同工作区 + 同 Agent 续开」场景，自动生成直观标题（如 `<原标题> · 续`），并支持透传既有工作区/Worktree 目录选项，绝不重复修改原会话历史。

### 目标 2：前端长会话「一键总结续开」引导条（`ContinuationBanner.tsx`）
- 触发条件（全部纯本地状态判断，零额外网络请求）：
  - 当前任务空闲/完成且满足以下任一条件时在 `Composer` 上方展示轻量可折叠/可忽略引导条：
    1. 上下文占用率 `usedTokens / contextWindow >= 0.75`（≥ 75%）；
    2. 或当前会话已累计 `>= 40` 轮用户消息；
    3. 或会话已有 `>= 15` 轮对话且距离上一条消息超过 `12 小时`（隔天长会话回归）。
- 交互能力：
  - 显示清晰摘要（例如「上下文已用 82% · 建议携带要点新开会话以保持速度与准确度」）；
  - **「一键总结续开」**：直接打开预选「同 Agent 紧凑续开预设」的 `HandoffDialog`（或直接预览并确认创建，自动勾选原始目标/中途约束/近 5 轮/计划/Diff/未决问题，默认锁定原 Provider 与原工作目录）；
  - **「暂不提示」**：按 `taskId` + 当前阈值档位记录忽略状态（本会话不再反复打扰，直到上下文再创新高或用户手动在顶栏触发）。

### 目标 3：前端「额度耗尽一键转交」引导条（`QuotaHandoffBanner.tsx`）
- 触发条件（结合实时错误事件与已有本地额度快照，零轮询）：
  - 当前任务最后一条错误/Notice 命中限额关键词或错误码（如 `rate_limit`、`429`、`quota`、`exceeded`、`insufficient`、`usage limit`、`-32003`、`hit your limit`、`额度已用尽`），**或** `useUsageStore` 已有快照显示当前 Provider 窗口剩余额度 `<= 2%`；
- 交互能力：
  - 自动从已就绪（`status === "ready"` 且启用）的**其他** Provider 中排序推荐备选目标（优先本地/同主机且已知额度充足的 Provider，不推荐同样已耗尽的 Provider）；
  - 横幅内提供直接快捷按钮（如「转交给 Codex 继续」「选择其他 Agent…」）与关闭按钮；
  - 点击后打开预填好目标 Provider、完整便携交接模块与「因原模型限额转交，请从当前进度无缝继续」附加说明的 `HandoffDialog`，用户确认后一键建新任务并自动发出首轮接续指令！

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **Rust 后端**：
  - `crates/braid-core/src/handoff.rs`
- **前端**：
  - `apps/desktop/src/features/handoff/{HandoffDialog.tsx, handoff.css}`（支持接收预设模式 `mode: "handoff" | "continue" | "quota"`、预选 `initialTargetProvider` 与初始说明）
  - `apps/desktop/src/features/conversation/{ContinuationBanner.tsx, QuotaHandoffBanner.tsx, continuation-detect.ts, continuation.test.tsx}`（新增独立模块与单测）
  - `apps/desktop/src/features/composer/Composer.tsx`（在输入框上方托盘区挂载 `<QuotaHandoffBanner />` 与 `<ContinuationBanner />`，并做好按任务隔离的忽略持久化）
  - `apps/desktop/src/features/composer/composer.css`（样式 100% 仅用 `styles/tokens.css` 变量，兼容深浅双主题与皮肤毛玻璃）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `conversation.continuation.*` 与 `conversation.quotaHandoff.*` 词条）
- **交接**：`docs/handoff/WP-138.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-git/**`、`crates/braid-store/**`、`crates/braid-core/src/{ssh.rs, session.rs, skins.rs, skin_store.rs, git_draft.rs}`
- `apps/desktop/src/features/{skins,changes}/**`、`apps/desktop/src/features/conversation/ConversationView.tsx`、`apps/desktop/src/stores/tasks.ts`

---

## 3. 验收标准

1. **纯逻辑与触发判断单测（`continuation.test.tsx`）**：
   - 上下文 ≥ 75%、≥ 40 轮、隔天 12h+ 长会话均准确触发「一键总结续开」横幅；普通短会话不触发；点击「暂不提示」后同任务不再显示；
   - 限额报错（含 OpenCode `-32003`、Claude `rate_limit`、429/quota）与本地额度 `<= 2%` 均准确触发「额度耗尽一键转交」横幅，且只推荐同主机已就绪且未耗尽的其他 Provider；
   - 点击快捷转交按钮正确打开 `HandoffDialog` 并预填目标 Provider、勾选便携交接模块与续接说明；点击「一键总结续开」预填同 Provider 紧凑模式；
   - `i18n.test.ts`、`tokens.test.ts`、`a11y.test.tsx` 全绿。
2. **Rust 单测（`crates/braid-core/src/handoff.rs`）**：
   - 覆盖同 Provider 紧凑续开与限额转交上下文提取的边界用例。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-138.md`，在本分支提交，不推送、不合并 `main`。
