# WP-37 上下文窗口环、左下角手动额度环、全会话思考档位滑条

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2.5 / W5-D（M2 体验打磨，M3 暂缓） |
| 类型 | Rust + 前端（含契约 v1.3 兼容追加） |
| 依赖 | WP-36 已合并 |
| 预估 | 2 会话·天 |
| 分支 | `wp/37-context-quota-effort` |

## 视觉参考
- 上下文窗口弹层参考（Antigravity 桌面版）：[../ui/ref-context-window.png](../ui/ref-context-window.png)
- 思考档位滑条弹层参考（Codex 桌面版）：[../ui/ref-effort-slider.png](../ui/ref-effort-slider.png)

## 背景与目标
WP-36 完成极简 UI 重构后，实际试用暴露出 4 个高频体验问题：
1. 输入框底部的小圆圈目前展示的是「账号额度」，而它本应展示**当前会话的上下文窗口占用**（并随占比升高变色、补充缓存命中率等信息）。
2. 当前小圆圈是鼠标悬停即弹出，容易误触；改为**鼠标点击弹出**（上下文环与账号额度环均改为点击弹出）。
3. 账号额度需要保留，但应移至**最左侧图标轨左下角**单独作为一个「额度环」图标；且**取消所有后台定时轮询与每轮自动轮询**，改为仅用户手动点击刷新触发，避免高频自动调 CLI；同时各厂商（agy、Codex 及后续厂商）统一接入展示。
4. 目前只有新建会话页能选思考档位，已有会话点击模型按钮只有模型列表、无法改思考档位；改为参考 Codex 桌面版做法，在**任意会话（新建页与已有会话）**选模型与思考档位时统一采用「模型选择 → 思考档位滑条」交互，并打通后端 `task_set_effort` 持久化与实时生效。

## 契约 v1.3 兼容追加（按 02-architecture.md 第 10 节执行）
仅追加、不改名、不删字段、零破坏性变更；更新 `docs/contracts/CHANGELOG.md`（记录 v1.3）、运行 `pnpm gen:types` 并确保 `pnpm --filter @braid/protocol-ts check:types` 一致：

1. **新增事件 `TaskEvent::ContextUpdated`**（`crates/braid-protocol/src/events.rs`）：
   ```rust
   ContextUpdated {
       used_tokens: u64,
       context_window: u64,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       instructions_tokens: Option<u64>,
       #[serde(default, skip_serializing_if = "Option::is_none")]
       last_usage: Option<TokenUsage>,
   }
   ```
   - 约定：`TokenUsage.input` 统一语义为**总输入 tokens（含 cached）**，保证 `cached / input` 在 `[0, 1]` 之间且跨厂商一致。
   - **已核实两家抓包口径差异（务必校准）**：
     - `agy`：`PromptResult.usage` 返回 `{ inputTokens: 14504, cachedReadTokens: 16167, outputTokens: 302, totalTokens: 30973 }`，其中 `inputTokens` 是**未命中缓存输入**，`inputTokens + cachedReadTokens + outputTokens == totalTokens`。因此在 `braid-acp/src/mapper.rs::map_turn_usage` 中需校准总输入：当存在 `cached_read_tokens` 且 `input_tokens + cached_read + output_tokens <= total_tokens`（或 `total_tokens` 缺失且 `cached_read > input_tokens`）时，`input = input_tokens.saturating_add(cached_read)`；否则保持 `input_tokens`。
     - `codex`：`thread/tokenUsage/updated` 返回 `{ last: { inputTokens: 13619, cachedInputTokens: 9600, outputTokens: 117, totalTokens: 13736 }, modelContextWindow: 475000 }`，`inputTokens` 已包含 `cachedInputTokens`，直接映射即可。
   - 补齐 `crates/braid-protocol/tests/samples/context_updated.json` 与往返单测。

2. **新增命令 `task_set_effort`**（`crates/braid-core`、`apps/desktop/src-tauri`、`apps/desktop/src/lib/ipc/{types,tauri,mock}.ts`）：
   - IPC 签名：`task_set_effort(taskId: TaskId, effort: Effort | null) -> ()`（TS 方法名 `taskSetEffort`）。
   - `ProviderSession` trait（`crates/braid-core/src/provider.rs`）新增带默认实现的方法：
     ```rust
     async fn set_effort(&self, _effort: Option<Effort>) -> Result<()> {
         Ok(())
     }
     ```
   - `AcpFlavor`（`crates/braid-acp/src/provider.rs`）新增带默认实现的方法 `set_effort(&self, conn, session_id, effort)`；`AgyFlavor` 实现为调用 `session/set_config_option("thought_level", ...)`（`effort = None` 时不报错或回退模型默认）；`AcpSession::set_effort` 委托给 `flavor.set_effort`。
   - `CodexSession`（`crates/braid-provider-codex/src/lib.rs`）将已有 `pub async fn set_effort(&self, effort: Effort)` 接入 `ProviderSession::set_effort`（`None` 时清空 `rt.effort` 并同步 `thread/settings/update`）。
   - `SessionManager::set_effort(task_id, effort)` & `BraidCore::task_set_effort`：如存在活跃会话调用 `session.set_effort(effort)`，持久化写入 SQLite `tasks.effort`（`TaskRuntimePatch { effort: Some(effort), .. }`，需确认 `braid-store` 的 `TaskRuntimePatch` 支持更新 `effort` 并补齐），然后广播 `CoreEvent::TaskUpdated`。

## 负责范围
- 协议与 IPC：`crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`、`apps/desktop/src/lib/ipc/{types,tauri,mock}.ts` 及 `mock/`
- 后端：`crates/braid-core/src/{provider,session,core}.rs`、`crates/braid-store/src/tasks.rs`、`crates/braid-acp/src/{mapper,provider}.rs`、`crates/braid-provider-agy/src/{lib,usage}.rs`、`crates/braid-provider-codex/src/{lib,mapper}.rs`、`apps/desktop/src-tauri/src/commands/{task,mod}.rs` 及对应单测/集成测试
- 前端：`apps/desktop/src/stores/transcript.ts`、`apps/desktop/src/app/AppShell.tsx`、`apps/desktop/src/styles/{shell,tokens}.css`、`apps/desktop/src/features/usage/**`、`apps/desktop/src/features/composer/**` 及受影响的 Vitest 单测

### 严禁修改
- `docs/STATUS.md`

## 交付物与设计细则

### 1. 输入框「上下文窗口环」（点击展开，替换原输入框额度环）
- **数据源**：
  - `braid-acp/src/mapper.rs`：收到 `SessionUpdate::UsageUpdate(usage)` 时除更新 `last_context_usage` 外，立刻产出 `TaskEvent::ContextUpdated { used_tokens: usage.used, context_window: usage.size, instructions_tokens: None, last_usage: None }`（对连续完全相同的 `(used, size)` 去重避免刷屏）。
  - `braid-provider-codex/src/mapper.rs`：收到 `thread/tokenUsage/updated` 且 `model_context_window` 有效（`> 0`）时产出 `TaskEvent::ContextUpdated { used_tokens: last.total_tokens (或 input+output), context_window, instructions_tokens: None, last_usage: Some(...) }`。
  - `stores/transcript.ts`：在 `TranscriptState` 维护当前任务的上下文快照 `contextWindow: { usedTokens, contextWindow, instructionsTokens, lastUsage } | null` 与本会话累计 token / 缓存统计（`totalInput`、`totalCached`、`totalOutput`、`totalReasoning`），导出 `useTaskContext(taskId)`。
  - `lib/ipc/mock.ts` / `fixtures/sessions/`：在 `mockApi` 的种子事件（如 `task-idle-unread`、`task-running`）与回放中提供合理的 `contextUpdated` 样例，便于 Web 模式直观验证低/中/高占比与缓存命中率。
- **圆环视觉与变色**：
  - 位于 `Composer` 右侧（原 `ProviderUsageRing` 位置；新建页尚未开聊时可显示 0% 空环或轻灰环，点击提示「开始对话后将显示本会话上下文占用」）。
  - SVG 圆环按 `usedTokens / contextWindow` 绘制进度弧，**颜色随占比变化**：
    - `< 60%`：正常（`--accent` 或柔和冷灰/蓝）
    - `60% ≤ pct < 80%`：警告橙黄（`--status-approval`）
    - `≥ 80%`：高危红（`--status-error`）
  - **交互**：改为**点击触发**（Radix `Popover`，禁用悬停自动弹出），可按 `Esc` 或点击外部关闭。
- **弹层内容**（对齐 `docs/ui/ref-context-window.png` 的简洁层次，全部真实数据，不编假数）：
  - 标题：`上下文窗口`
  - 汇总行：左侧 `{pct}% 已用`（占比高时同步着色），右侧 `{used} / {window} tokens`（如 `417.7K / 512K`）
  - 进度条：同色系圆角进度条（若未来有 `instructionsTokens` 则分段着色）
  - 明细列表：
    - `当前上下文占用`：`usedTokens`（若有 `instructionsTokens` 则拆显示 `指令与工具`、`对话内容`）
    - `剩余可用`：`max(0, contextWindow - usedTokens)`
    - `缓存命中率`：显示本轮 / 本会话累计百分比（`cached / totalInput`，精确到 0.1%，并附 token 数如 `70.5% · 9.6K / 13.6K`；无输入时显示 `—`）
    - `本会话累计`：`输入`、`输出`（有思考 token 时显示 `思考`）

### 2. 左下角专用「账号额度环」（点击展开 + 仅手动刷新）
- **位置**：挂载在 `AppShell.tsx` 最左 48px 图标轨底部（`margin-top: auto`，与顶部 4 枚图标拉开呼吸感），单色/随最高占比变色的紧凑圆环按钮（仅当已拉取过且有任意厂商达到 ≥80% / ≥95% 时变黄/变红；未拉取过时保持克制单色）。
- **彻底取消自动轮询**：
  - 删除 `useProviderUsageRefresh.ts` 中的 5 分钟 `setInterval`、启动自动调用 `providerUsage` 与 `turnCompleted` 后自动调用 `providerUsage`。
  - 保留被动事件监听：仅监听 `api.onTaskEvent` 中的 `usageUpdated`（例如 Codex 官方账号对话时 `app-server` 被动推送的 `account/rateLimits/updated`，不额外发请求）。
  - 用户**点击左下角额度环打开弹层**后，弹层顶部提供「刷新」按钮（支持刷新全部就绪厂商，带 loading 态与上次更新时间）；未手动刷新过且无被动推送数据时，展示轻提示「点击刷新以查看各厂商最新额度」（绝不在后台偷偷执行 `agy usage --json`）。
- **多厂商支持与文案去重**：
  - 遍历所有已就绪（或有配额快照）的 Provider（Antigravity、Codex 及后续接入的其他厂商），每家一块分区。
  - 修复 `crates/braid-provider-agy/src/usage.rs` 与前端文案重复问题：
    - 精简 `UsageItem.label`：例如 `Gemini · 每周`、`Gemini · 5 小时`、`Claude / GPT · 每周`、`Claude / GPT · 5 小时`（去掉英文原名里的 `Limit Remaining` 与重复窗口后缀）。
    - 前端卡片去掉与中文重置时间重复的英文 `detail` 长句（如 `You have used some of your weekly limit...`），每条只留「名称 + 右侧 `已用 X%`」、「细进度条」、「`X 天 X 小时后重置`」，整体紧凑一屏展示，避免出现粗重的原生滚动条（如有必要使用细滚动样式）。
  - Codex 等接入第三方网关导致 `providerUsage` 返回 `null` 时，在卡片中安静显示「当前配置未上报官方额度」（不报错、不隐藏该厂商），有官方 rate limit 时与 agy 同风格展示进度条。

### 3. 全会话通用「模型 + 思考档位滑条」选择器（对齐 `docs/ui/ref-effort-slider.png`）
- **适用范围**：新建会话页（`NewTaskView.tsx`）与已有会话底部输入框（`Composer.tsx`）**共用同一套组件**（例如 `features/composer/ModelEffortPicker.tsx`）。
- **底部触发按钮**：
  - 始终清晰展示当前选中的模型与思考档位（如 `agy · Gemini 4 Neon 高` 或 `Codex · 6.2 Sol 极高`），模型无档位时只显示模型名；思考档位实时读取 `task.effort`（或新建页选中状态）。
- **双视图流畅交互（严格对齐 `docs/ui/ref-effort-slider.png`）**：
  - **滑条视图（默认视图，当当前模型支持思考档位时直接打开）**：
    - 顶部居中大字高亮显示当前思考档位中文名（`低` / `中` / `高` / `极高` / `最高`，默认态显示 `默认`）。
    - 下方一行居中可点击按钮显示当前模型名 + 右箭头（如 `Gemini 4 Neon ›`），点击切入「模型列表视图」。
    - 底部为 Codex 风格圆角分段滑条：轨道内含对应档位数量的圆点刻度 + 蓝色填充条 + 圆形滑块，支持点击任意刻度、拖拽滑动、以及键盘 `←` / `→` 微调。档位列表动态来自当前 `ModelInfo.efforts`（若模型支持 3/4/5 档则精确渲染对应刻度）。
    - 已有会话中切换档位立即调用 `api.taskSetEffort(task.id, nextEffort)` 并更新状态（失败时 toast 提示并回滚）；新聊天页立即更新待建任务状态。
  - **模型列表视图（当当前模型无档位，或从滑条视图点击 `模型名 ›` 进入）**：
    - 新聊天页顶部保留 Provider 切换（`agy`、`Codex` 等）；已有会话锁定当前任务的 Provider（仅列出该 Provider 的模型列表）。
    - 点击任意模型后：
      - 若该模型支持思考档位，切换模型（已有会话调用 `api.taskSetModel`，若当前 effort 不在新模型支持列表中则自动对齐到新模型合法档位并调用 `api.taskSetEffort`），**自动切回「滑条视图」**方便用户立刻微调思考档位；
      - 若该模型不支持思考档位（`efforts.length === 0`，如 `Orchestrator`），直接切换模型并关闭弹层。

## 验收标准
- [ ] **上下文窗口环（点击 + 变色 + 缓存命中率）**：
  - 输入框小圆圈改为点击弹出上下文窗口卡片（悬停不弹出）；
  - Rust 单测覆盖 `braid-acp`（含 agy 非包含式 cached 口径校准与 `UsageUpdate` → `ContextUpdated`）与 `braid-provider-codex`（`thread/tokenUsage/updated` → `ContextUpdated`）；
  - 前端单测验证 `< 60%` / `60%–80%` / `≥ 80%` 颜色档位切换、占比与缓存命中率计算、以及点击开关与 `Esc` 关闭。
- [ ] **左下角额度环（点击 + 纯手动刷新 + 多厂商）**：
  - 额度环位于 48px 图标轨左下角，点击弹出，取消全部后台定时与轮次结束自动轮询（单测断言挂载、5 分钟推进、任务 `turnCompleted` 均**不会**调用 `api.providerUsage`）；
  - 点击「刷新」按钮时触发 `api.providerUsage`；收到被动 `usageUpdated` 事件时正常更新；
  - `agy` 文案精简无中英重复与冗余英文句，无原生粗滚动条；Codex 第三方网关空额度展示友好提示。
- [ ] **全会话思考档位滑条（新建页 + 已有会话）**：
  - 后端单测/集成测试验证 `task_set_effort` 在 `braid-core`、`braid-store`（SQLite 重启持久化）、`braid-provider-agy`（`session/set_config_option("thought_level")`）与 `braid-provider-codex`（`thread/settings/update` + 下一轮生效）均正常；
  - 前端单测验证新建页与已有会话均打开滑条视图、点 `模型名 ›` 切模型列表、选完支持档位的模型自动回到滑条、滑条点击/键盘切换调用 `api.taskSetEffort`、无档位模型直接切换并关闭。
- [ ] **视觉截图验收**：在 `pnpm dev:web` 截取至少 4 张图保存到 `docs/handoff/assets/wp37-*.png`（上下文窗口展开态含高占比红环、左下角额度环展开态、已有会话思考档位滑条态、模型列表切换态），控制台 0 错误。
- [ ] **全量校验**：`pnpm check` 全绿（含 `check:types` 一致、`cargo fmt`/`clippy`/`test`、Vitest、Tauri debug 构建），且未修改 `docs/STATUS.md`。

## 交接
`docs/handoff/WP-37.md`。
