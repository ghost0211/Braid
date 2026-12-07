# WP-57：首条提示词即时生成标题、agy 512K 上下文校准与 Info 面板实时 Token 展示

| 字段 | 值 |
|---|---|
| 编号 | WP-57 |
| 波次 | W6-D（与 WP-54、WP-55、WP-56 并行，零文件重叠） |
| 依赖 | WP-30、WP-37（已合并） |
| 目标分支 | `wp/57-title-context-info-polish` |
| 协议变更 | 无 |

## 1. 背景与目标
在用 Braid v0.1.0-alpha.3 真机并行跑 W6-D 三个任务时发现三项实际体验问题：
1. **Codex 任务运行中一直显示「新任务」**：`agy` 会在首轮开始后 1–2 秒内主动推 `session_info_update(title)`，但 `codex app-server` 在首轮执行中默认不主动推 `thread/name/updated`。而 Braid 在 `session.rs` 创建任务时先写死 `"新任务"`，把首条提示词兜底标题（`extract_fallback_title`）拖到本轮 `TurnCompleted` 结束后才回填，导致长任务跑 10 分钟全程在侧栏里都叫「新任务」，难以区分。
2. **`agy` 上下文窗口上限实际为 512K 而非 1M**：实机原始日志证实 `agy acp` 线上传回 `{"sessionUpdate":"usage_update","size":1048576,"used":...}`（1M），但 Antigravity 实际只开放了 **512K** 有效上下文窗口，导致上下文环占比偏低、告警阈值偏晚。
3. **右面板 Info 标签在运行中 Token 全为 0**：`InfoPanel.tsx` 目前只累加 `turnCompleted.usage`。在长任务第 1 轮尚未结束时（尽管 `agy` 已持续推送 `usage_update`、`codex` 已持续推送 `thread/tokenUsage/updated` → `ContextUpdated.lastUsage`），Info 面板所有 Token 项和完成轮次均显示为 `0`，与左下角实时上下文环割裂。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 后端 Core：
  - `crates/braid-core/src/session.rs`（创建任务与首条空任务发 prompt 时即时应用首条提示词兜底标题）
  - `crates/braid-core/src/event_bus.rs`（`agy` 与 `ssh:*:agy` 的 `ContextUpdated.context_window` 上限校准至 `512_000`；确保 AI `TitleSuggested` 仍可覆盖兜底标题而不覆盖用户显式设置的标题）
  - `crates/braid-core/src/support.rs`（若需微调 `extract_fallback_title` 截断/首行提取质量）
- 前端 Info 面板与上下文环：
  - `apps/desktop/src/features/changes/InfoPanel.tsx`
  - `apps/desktop/src/features/changes/changes.css`
  - `apps/desktop/src/features/changes/panels.test.tsx`
  - `apps/desktop/src/features/usage/ContextWindowRing.tsx`（对历史已落库旧 `agy` 会话做展示侧 `512_000` 兼容封顶，保证新旧会话一致显示 `512K`）
  - `apps/desktop/src/features/usage/usage.test.tsx`

### 并行隔离红线（WP-54、WP-55、WP-56 正在并行开发）
- 严禁修改 `Cargo.toml`、`apps/desktop/src-tauri/**`、`crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-store/**`、`crates/braid-acp/**`、`crates/braid-provider-agy/**`、`crates/braid-provider-codex/**`、`crates/braid-core/src/core.rs`、`apps/desktop/src/lib/ipc/**`、`apps/desktop/src/components/ui/**`、`apps/desktop/src/styles/ui.css`、`apps/desktop/src/features/{sidebar/**, settings/**, composer/**, import-sessions/**}`、`apps/desktop/src/stores/providers.ts`、`apps/desktop/src/app/**` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 首条提示词即时生成初始标题（解决 Codex 运行中一直显示「新任务」）
- `crates/braid-core/src/session.rs`：
  - 在 `create_task` 中，当 `explicit_title` 为 `None` 且 `fallback_title`（`extract_fallback_title(&input.initial_prompt)`）为 `Some(t)` 时，**立即将 `task.title` 设为 `t`**（而非先设为 `"新任务"` 等到 `TurnCompleted` 才改），同时保持 `has_explicit_title = false`。
  - 当任务最初以空 `initial_prompt` 创建（标题为 `"新任务"`）、随后在 `prompt()` 收到第一条消息且 `!has_explicit_title && !has_suggested_title` 时，也立即将标题更新为首条提示词摘要并广播 `CoreEvent::TaskUpdated`。
- `crates/braid-core/src/event_bus.rs`：
  - 当 Provider 稍后推送 `TaskEvent::TitleSuggested { title }`（如 `agy` 1–2 秒后或 `codex` 推送 `thread/name/updated`）时：
    - 若 `!has_explicit_title`（即当前只是兜底标题或「新任务」，并非用户手动重命名/显式指定的标题），正常覆写为更好的 AI 建议标题并标记 `has_suggested_title = true`；
    - 若用户已手动重命名（`has_explicit_title == true`），不覆盖用户标题。
  - 若已有兜底标题，本轮 `TurnCompleted` 结束时无需重复再写一次同名标题。
- 审查 `crates/braid-core/src/support.rs` 中 `extract_fallback_title`：确保多行长提示词提取第一行有意义文本（跳过纯空白行），按字符边界干净截断（如 36–48 字符，去除多余换行与连续空白），避免出现奇怪截断。

### 3.2 `agy` 上下文窗口上限校准为 512K（512,000）
- 常量：`AGY_EFFECTIVE_CONTEXT_WINDOW: u64 = 512_000`（前端 `formatTokens(512_000)` 精准展示为 `512K`，与 Antigravity 实际开放额度口径一致）。
- **后端校准（`crates/braid-core/src/event_bus.rs`）**：
  - 在 `EventBus` 落库与广播 `TaskEvent::ContextUpdated { context_window, .. }` 之前，查询（并缓存于 `TaskTrackingMeta`）该任务的 `provider`；
  - 若 `provider == "agy" || provider.ends_with(":agy")`（同时覆盖本机 `agy` 与 SSH 远程 `ssh:<host>:agy`）且 `context_window > 512_000`，将 `context_window` 封顶校准为 `512_000`。
  - 非 `agy` Provider（如 `codex` / `ssh:*:codex` / `claude` / `mock`）保持原值不变。
- **前端存量兼容（`ContextWindowRing.tsx` & `InfoPanel.tsx`）**：
  - 结合当前任务 `task.provider`，若为 `agy` 或以 `:agy` 结尾且事件中 `contextWindow > 512_000`（历史升级前已落库的旧事件），展示时同样按 `512_000` 计算分母与占比，确保新旧会话一致显示 `512K` 且 60%/80% 告警色按 512K 准确触发。

### 3.3 右面板 `InfoPanel` 实时展示 Token 与上下文占用
- 解决当前「任务第 1 轮运行中 Info 面板全为 0」的问题：
  - 在 `InfoPanel.tsx` 中不仅累加已完成轮次的 `turnCompleted.usage`，还实时追踪 `TaskEvent::ContextUpdated`（可直接复用或同步消费 `contextUpdated` 事件，兼容独立挂载与实时推送）：
    1. **当前上下文占用行**：只要收到过 `contextUpdated`（`contextWindow > 0`），立即展示 `已用 / 上限` 与百分比进度条（例如 `16.4K / 512K · 3%`），且与 `ContextWindowRing` 保持同一 512K 口径。
    2. **累计 Token 网格实时更新**：
       - 已完成轮次（`completedTurns > 0`）累加所有 `turnCompleted.usage`；
       - 若当前有正在运行中的轮次尚未收到 `turnCompleted`，且已收到本轮的 `contextUpdated.lastUsage`（如 Codex 的实时 `thread/tokenUsage/updated`），将「已完成轮次累计 + 当前运行中本轮实时 usage」合并展示（并在标题旁标注轻量「实时」徽标）；
       - 若本轮仍在运行中且仅收到 `contextUpdated.usedTokens` 而无细粒度 `lastUsage`（如 `agy` 运行中），在「输入 / 当前上下文」给出清晰实时数值或标注当前上下文已占用，避免整块面板一片死 `0`；
       - 若某已完成轮次（如 `turnCompleted` 触发时 `usage == null`），仍正确递增 `完成轮次` 计数（修掉原 `addTurnUsage` 中 `if (!envelope.event.usage) return acc;` 导致无 `usage` 的完成轮次连 `完成轮次` 都不加 1 的 bug！）。
  - 注意检查 `InfoPanel.tsx` 实时去重：当某轮从运行中转为 `turnCompleted` 时，及时清空「当前运行中轮次临时 usage」，绝不把同一轮 Token 重复计算两次！

## 4. 验收标准
1. Rust 单测覆盖：
   - 创建带 `initial_prompt` 且无显式标题的任务后，`task.title` 立即为首条提示词摘要（非 `"新任务"`）；随后收到 `TitleSuggested` 时仍正确升级为 AI 建议标题；用户显式改名后不再被 `TitleSuggested` 覆盖。
   - 空 `initial_prompt` 任务发出首条消息时，立即更新为首条提示词摘要。
   - `EventBus` 对 `agy` 与 `ssh:host1:agy` 的 `ContextUpdated(size=1_048_576)` 校准落库并广播为 `512_000`，对 `codex`（如 `272_000` 或 `1_000_000`）原样透传不改动。
2. 前端单测（`panels.test.tsx` + `usage.test.tsx`）覆盖：
   - 第 1 轮运行中收到 `contextUpdated`（含 `lastUsage` 与仅含 `usedTokens` 两种场景）时，`InfoPanel` 立即显示实时上下文占用与非零 Token；本轮 `turnCompleted` 到达后不重复累加；无 `usage` 的 `turnCompleted` 仍正确使 `完成轮次` +1。
   - `ContextWindowRing` 对 `agy` 历史 `1_048_576` 事件展示为 `512K` 并按 `512_000` 计算百分比与告警档位。
3. `pnpm check` 全绿，保存至少 2 张界面验收截图到 `docs/handoff/assets/wp57-*.png`（运行中 Info 面板展示实时上下文与 Token、上下文环展示 `512K` 上限）。
4. 写交接文档 `docs/handoff/WP-57.md`，列出完整验收证据与遗留问题。
