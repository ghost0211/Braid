# WP-68 源会话同步对齐修复、窗口获焦自动刷新与回放日志减负

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M4 / W7（与 WP-51 并行，零文件冲突） |
| 类型 | Rust + 前端 |
| 依赖 | WP-66（`v0.1.0-alpha.6` 已发布） |
| 契约变更 | 无（严禁修改 `crates/braid-protocol` 与 `@braid/protocol-ts`） |
| 允许新增依赖 | 无（零新增 Cargo / npm 依赖） |
| 分支 | `wp/68-external-sync-align` |
| Worktree | `d:\proj\Braid-wp68` |

## 背景与实测根因

在 `v0.1.0-alpha.6` 实机测试导入自 Antigravity 桌面版的长会话（本地 63 轮，源端 85 轮，待同步 22 轮）时，自动同步静默失败、手动点击「同步源会话」报错：
`同步源会话失败：源会话与本地历史无法安全对齐，请核对源会话中的轮次`

对照本机 `braid.db` 与 `agy acp --app-data-dir antigravity` 的 `session/load` 原始回放日志，已确认三大实机根因：

1. **源端回放不返回图片块导致前缀校验误拒（核心 bug）**：
   - `crates/braid-core/src/session.rs`（678～692 行）要求前 `0..local_turns.len()` 每一轮满足 `local.prompt == source.prompt && local.images == source.images && local.reply.trim() == source.reply.trim()`。
   - 实测中，当用户在 Braid 内发送过带截图的消息（本地 `braid.db` 保留了 `ContentBlock::Image`），Antigravity 的 `session/load` 回放历史时 **85 轮全部只返回文本 `user_message_chunk`，不回放图片块**（`source.images` 为空）；Codex 的 `thread/read` 回放历史时也可能将图片转为 `[图片附件]` 文本或 `localImage` 路径引用。
   - 哪怕其余全部轮次的文本与回复一字不差，只要任意一轮曾在 Braid 发过图，`local.images == source.images` 就直接触发 `CONFLICT` 中止整条会话同步。
2. **停留在当前会话页面时，切回 Braid 不会自动刷新**：
   - `apps/desktop/src/features/conversation/ConversationHeader.tsx` 目前仅在 `task.id` / `autoSyncId` 变化时检查一次自动同步；用户如果一直停留在当前会话页、去 Antigravity / Codex 桌面端聊完几轮再切回 Braid 窗口，不会触发冷却后自动同步。
3. **ACP 历史回放将海量原始帧写入 `%TEMP%\braid-acp-history\` 且永不清理**：
   - `crates/braid-acp/src/provider.rs` 的 `history_spec()` 将 `raw_log_path` 设为 `%TEMP%\braid-acp-history\process.jsonl`。每次同步一个 85 轮会话会向该目录写入约 **16.4 MB** 原始 JSONL（3 次同步即达 49.4 MB），叠加窗口获焦自动同步会导致 `%TEMP%` 磁盘膨胀并拖慢同步耗时。

## 负责范围

- **Rust 同步对齐核心（与 WP-51 严格解耦）**：
  - `crates/braid-core/src/sync_align.rs`（**新增模块**，承载 `SyncTurn`、`sync_turns`、文本归一化与安全轮次对齐算法及完整单元测试）
  - `crates/braid-core/src/lib.rs`（仅新增 `mod sync_align;` 一行声明）
  - `crates/braid-core/src/session.rs`（**仅修改 `sync_external_history` 内部对齐调用约 665～710 行，并移除原 `SyncTurn` / `sync_turns` 定义约 2450～2510 行**；严禁触碰 `shutdown_all` 及文件底部 `#[cfg(test)]` 区域！）
  - `crates/braid-core/tests/sync_external.rs`（**新增集成测试文件**，验证 `SessionManager::sync_external_history` 端到端行为，不触碰 `session.rs` 底部测试块）
- **ACP 历史回放日志减负**：
  - `crates/braid-acp/src/raw_log.rs`（新增 `RawLogRouter::noop()`，无后台线程、零磁盘写入）
  - `crates/braid-acp/src/pool.rs`（当 `task_raw_log_path` 为空路径时使用 `RawLogRouter::noop()`）
  - `crates/braid-acp/src/provider.rs`（`history_spec()` 默认传空 `raw_log_path` 关闭临时目录海量落盘；仅当环境变量 `BRAID_ACP_HISTORY_LOG=1` 时启用原临时路径以便排障）
- **前端自动同步完善**：
  - `apps/desktop/src/features/conversation/ConversationHeader.tsx`
  - `apps/desktop/src/features/conversation/ConversationHeader.test.tsx`

### 并行隔离红线（与 WP-51 零冲突，不得修改）
- 不得修改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`、`docs/contracts/CHANGELOG.md`；
- 不得修改 `apps/desktop/vite.config.ts`、`apps/desktop/src/app/AppShell.tsx`、`package.json`、`e2e/**`、`scripts/**`、`docs/perf.md`、`docs/release.md`；
- 不得修改 `apps/desktop/src-tauri/**`、`crates/braid-git/**`；
- 不得修改 `crates/braid-core/src/session.rs` 中的 `shutdown_all`（约 1910 行）及底部 `#[cfg(test)]` 模块；
- 不得修改 `docs/STATUS.md`；不得推送远端、不得打 tag、不得合并 `main`。

## 具体实现要求

### 1. 健壮且安全的源会话轮次对齐（`crates/braid-core/src/sync_align.rs` + `session.rs`）

设计纯函数 `align_external_turns<'a>(local: &[SyncTurn<'a>], source: &[SyncTurn<'a>]) -> Result<Vec<&'a str>, BraidError>`（或返回需要追加的新增已完成 `turn_id` 切片/集合），必须同时守住「不因为回放格式丢图误拒」与「绝不把不同会话或分叉历史错位拼在一起」两条底线：

1. **轮次归一化与图片兼容匹配 `turns_match(local, source)`**：
   - 文本归一化 `normalize_text(s)`：统一 `\r\n` / `\r` 为 `\n` 并 `trim()`。
   - 回复比对：`normalize_text(&local.reply) == normalize_text(&source.reply)`。
   - 图片比对：
     - 两侧均含图片（`!local.images.is_empty() && !source.images.is_empty()`）：要求 `local.images == source.images`；
     - 仅本地含图片而源端回放无图片（`!local.images.is_empty() && source.images.is_empty()`，如 Antigravity `session/load` 或 Codex 回放降级）：放行图片维度，继续核对提示词与回复；
     - 仅源端含图片而本地无图片（`local.images.is_empty() && !source.images.is_empty()`）：返回 `false`（拒绝误匹配）。
   - 提示词比对：
     - 标准相等：`normalize_text(&local.prompt) == normalize_text(&source.prompt)`；
     - Codex 回放降级兼容：当 `!local.images.is_empty() && source.images.is_empty()` 时，将 `source.prompt` 中的 `[图片附件]` 占位剥离后重新 `normalize_text`，若与 `normalize_text(&local.prompt)` 相等则匹配；
     - 纯图片消息兼容：当本地该轮无文本仅有图片（`normalize_text(&local.prompt).is_empty() && !local.images.is_empty()`），且源端提示词为空或仅含 `[图片附件]`，并且回复非空且一致（`!normalize_text(&local.reply).is_empty()`），也视为匹配。
2. **前缀对齐优先 + 唯一滑动窗口锚点兜底**：
   - 若 `local.is_empty()`：直接返回 `source` 开头起连续已完成轮次（保持既有导入空本地行为）。
   - 若 `local` 中存在未完成轮次（`local.iter().any(|t| !t.completed)`）：仍应先按严格前置条件拒绝（避免向未收尾的本地轮次强行续拼导致顺序错乱）。
   - **主路径（索引 0 严格前缀对齐）**：若 `local.len() <= source.len()` 且 `0..local.len()` 逐轮 `turns_match` 全部成立，直接取 `source[local.len()..]` 中连续 `completed` 轮次作为新增轮次。
   - **安全锚点兜底（应对源端历史头部截断或开头多出系统引导轮次）**：当主路径未命中且 `local.len() <= source.len()` 时，扫描 `start in 1..=(source.len() - local.len())`，查找 `source[start..start + local.len()]` 与 `local` 逐轮全部 `turns_match` 的位置；**仅当存在唯一匹配位置（matches.len() == 1）** 且 `local` 至少包含 1 轮非空文本或回复（避免空轮次误撞）时，取 `source[start + local.len()..]` 中的连续 `completed` 轮次；若无匹配或出现多处歧义匹配，返回 `BraidError::CONFLICT`（沿用提示语 `"源会话与本地历史无法安全对齐，请核对源会话中的轮次"`）。
3. **测试覆盖**：
   - 单元测试（`sync_align.rs`）：
     - 本地某中间轮次带 PNG 图片、源端回放无图片（复现 Antigravity 63 → 85 轮实测现场）→ 正常对齐并仅追加新增已完成轮次；
     - 本地带图、源端 Codex 回放为 `[图片附件]` → 正常对齐；
     - 本地纯图片无文字轮次、源端无图无文字但回复一致 → 正常对齐；
     - `\r\n` vs `\n` 与首尾空白差异 → 正常对齐；
     - 两侧均有图片但 base64 不同 → 拒绝并报 `CONFLICT`；
     - 仅源端有图片而本地无图片 → 拒绝并报 `CONFLICT`；
     - 源端历史头部多出 1 轮（或前缀偏移）且唯一匹配 → 正确锚定并追加尾部新轮次；
     - 多处重复子序列歧义匹配 → 拒绝并报 `CONFLICT`；
     - 分叉历史（本地最后一轮与源端回复/提示词不同）或本地比源端多轮 → 拒绝并报 `CONFLICT`；
     - 源端尾部存在未完成轮次 → 仅追加前面的连续已完成轮次，跳过未完成轮次。
   - 集成测试（`crates/braid-core/tests/sync_external.rs`）：
     - 基于真实 SQLite `BraidStore` + 假 Provider 构造带 `ContentBlock::Image` 的本地导入任务，调用 `SessionManager::sync_external_history` 验证新增轮次落库、旧轮次与本地图片保留完好、重复调用幂等无重复事件、且热会话被关闭并转为 `Disconnected`。

### 2. 前端自动同步与窗口获焦刷新（`ConversationHeader.tsx` + `ConversationHeader.test.tsx`）

- 保留当前进入导入会话时的自动同步逻辑（`SOURCE_CHECK_COOLDOWN_MS = 30_000`）与手动菜单项「同步源会话」。
- 新增窗口重新获焦自动检查：当 `autoSyncId` 有效时，监听 `window` 的 `focus` 事件与 `document` 的 `visibilitychange` 事件（仅在 `document.visibilityState === "visible"` 时触发），复用同一冷却时间 `SOURCE_CHECK_COOLDOWN_MS`（30 秒内不重复请求）与 `sourceChecks` 并发去重，静默调用 `syncSource(autoSyncId)`；组件卸载或切换任务时干净移除监听。
- 自动静默同步失败时仍不弹干扰 toast，但用 `console.warn` 输出简洁诊断信息（便于排障而不打扰用户）；手动点击「同步源会话」保持清晰成功/最新/失败 toast 反馈。
- 在 `ConversationHeader.test.tsx` 补充测试：
  1. 导入会话挂载时自动同步 1 次；
  2. 冷却时间未到时触发 `window` `focus` / `visibilitychange` 不会重复发请求；
  3. 超过 30 秒冷却后触发 `window` `focus` 或 `visibilitychange`（`visible`）会自动再次同步，且同步返回更高 `lastEventSeq` 时更新 `useTasksStore`；
  4. 任务处于 `running` 态或非导入会话不会触发自动同步；
  5. 手动点击「同步源会话」在有新轮次 / 已最新 / 报错时分别弹出正确 toast。

### 3. ACP 历史回放日志减负（`crates/braid-acp/src/{raw_log.rs, pool.rs, provider.rs}`）

- 在 `crates/braid-acp/src/raw_log.rs` 为 `RawLogRouter` 增加 `pub fn noop() -> Self`（内部 `tx: Option<mpsc::UnboundedSender<LogCommand>>`，为 `None` 时 `register_session` / `unregister_session` / `record` / `flush` / `shutdown` 均为 O(1) 空操作，不启 `spawn_blocking` 线程、不创建任何文件）。
- 在 `crates/braid-acp/src/pool.rs` 中，当 `task_raw_log_path.as_os_str().is_empty()` 且 `cfg.process_log_dir.is_none()` 时，直接使用 `RawLogRouter::noop()`（避免对历史查询/回放池创建磁盘 JSONL 文件）。
- 在 `crates/braid-acp/src/provider.rs` 的 `history_spec()` 中，默认 `raw_log_path: PathBuf::new()`；仅当环境变量 `BRAID_ACP_HISTORY_LOG` 设为 `"1"` / `"true"` 时才回退到 `temp.join("braid-acp-history").join("process.jsonl")`。
- 在 `crates/braid-acp` 补单测验证 `RawLogRouter::noop()` 行为与历史回放池默认不写 `%TEMP%\braid-acp-history\` 日志文件。

## 验收标准

- [ ] `crates/braid-core/src/sync_align.rs` 实现图片兼容、归一化与安全锚点对齐逻辑，覆盖上述全部单测场景；`crates/braid-core/tests/sync_external.rs` 集成测试通过，带图历史轮次可安全增量同步后续新轮次且保留本地原图，冲突/分叉历史仍严格拦截。
- [ ] `ConversationHeader.tsx` 支持切入导入会话 + 窗口重新获焦（受 30 秒冷却与并发去重保护）自动静默同步，并由 `ConversationHeader.test.tsx` 完整覆盖。
- [ ] `crates/braid-acp` 历史回放默认使用 `RawLogRouter::noop()`，不再向 `%TEMP%\braid-acp-history\` 持续落盘数十 MB 临时日志，且支持 `BRAID_ACP_HISTORY_LOG=1` 按需开启排障。
- [ ] 严格遵守并行隔离红线：未修改 `session.rs` 的 `shutdown_all` 与底部测试块，未修改契约文件与 WP-51 负责范围内的任何文件。
- [ ] `pnpm check` 全绿，写 `docs/handoff/WP-68.md`。

## 交接

`docs/handoff/WP-68.md`。
