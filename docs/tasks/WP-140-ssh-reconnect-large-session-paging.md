# WP-140：SSH 断网/休眠唤醒无缝重连恢复 + 超大历史会话分页减负

- **分支**：`wp/140-ssh-reconnect-large-session-paging`
- **工作区**：`/home/chentao/projects/Braid-wp140`
- **契约版本**：兼容追加 **`v1.54`**（在 `crates/braid-protocol/src/ipc.rs` 仅向后兼容追加可选分页响应字段与 `task_events_tail` / `ssh_reconnect_host` 命令，零 SQLite 迁移、零新增依赖）
- **推荐排期**：Wave 2（与 `WP-138` 并行零冲突：WP-138 挂载在 `Composer.tsx` 托盘区，本工作包负责 `ConversationView.tsx` 顶部「加载更早历史」与 SSH 重连恢复条，双方互不碰对方文件）

---

## 1. 背景与目标

长期高强度使用 Braid（尤其在笔记本合盖休眠、切 Wi-Fi/代理节点、单会话聊到 200+ 轮）时，有两项底层工程体验值得进一步加固：
1. **SSH 断网 / 笔记本休眠唤醒后连接失活**：笔记本休眠或网络抖动后，底层 SSH 连接/远端 `agy`/`codex`/`claude`/`pi`/`opencode` 进程断开，用户切回会话发消息或查看文件时容易直接报错，需要手工重启或重新检测主机。
2. **200+ 轮超大历史会话的全量首屏加载与内存占用**：目前切入长会话时前端仍按 `after_seq = 0` 拉取整段全部历史事件并全部常驻内存（包含大块工具输出与历史消息），随着轮次增长，切会话耗时与内存占用线性上升。

本工作包分两条线彻底加固底层可靠性与可扩展性：

### 目标 1：SSH 断网/休眠唤醒自动重连与状态无感恢复
1. **SSH 传输层陈旧连接感知与重建（`crates/braid-git/src/ssh.rs` & `crates/braid-core/src/ssh.rs`）**：
   - 为 `Ssh` 新增轻量连接健康探活（短超时 `5s` 的只读 `true` / `echo ok` 检查）与陈旧状态复位能力（若使用 ControlMaster 套接字或缓存连接，检测到失效/超时时安全清理套接字并重建）；
   - 识别典型的网络中断 / 休眠唤醒 SSH 断开错误（`Broken pipe`、`Connection reset`、`client_loop: send disconnect`、`Connection timed out`、`mux_client_request_session`、`Operation timed out`），将其明确归类为可恢复的瞬断错误，而不是永久配置损坏。
2. **会话层透明恢复（`crates/braid-core/src/session.rs`）**：
   - 远端会话若因网络中断/休眠导致底层 SSH 子进程异常退出，不再把任务永久钉死在难看错误态：持久化一条清晰的 `Notice`（「SSH 连接已断开，下次发送消息将自动重连并恢复会话」），同时将运行时句柄安全释放、任务优雅回到 `Idle`（保留 `external_session_id` 与所有历史记录）；
   - 当用户再次发送消息（或点击「重连 SSH 主机」）时，自动触发主机快速探活并基于既有 `external_session_id` 无感恢复远端会话继续对话！
   - 新增 IPC 命令 `ssh_host_reconnect(hostId: string) -> SshTestResult`（清理陈旧状态并立刻重新探测该主机及更新远端连接状态）。
3. **前端网络恢复与休眠唤醒监听**：
   - 监听 `window` 的 `online` 事件与 `document` 的 `visibilitychange`（当隐藏超过 `60s` 后切回前台，视为疑似休眠/长时间挂起恢复）：
   - 若当前存在已配置的 SSH 主机，按防抖（如 `3s`）静默触发一次轻探活（绝不频繁轮询！）；若当前打开的 SSH 会话显示断开，在会话顶部展示轻量状态条（「SSH 连接已断开 · [立即重连]」），恢复后自动消退。

### 目标 2：200+ 轮超大历史会话尾部分页懒加载与内存治理
1. **SQLite 尾部游标查询（`crates/braid-store/src/repo.rs` & `crates/braid-core/src/core.rs`）**：
   - 在 `EventRepo` 新增 `tail(&self, task_id, before_seq: Option<u64>, limit: usize)` 高效索引查询：使用 `ORDER BY seq DESC LIMIT ?` 倒序取最新 N 条事件再翻转为升序返回（利用现有 `(task_id, seq)` 主键/索引，200+ 轮会话首屏查询 `< 2ms`！），同时返回 `has_more: bool` 与 `earliest_seq: Option<u64>`；
   - 新增 IPC 命令 `task_events_tail(taskId: TaskId, beforeSeq?: number | null, limit?: number | null) -> TaskEventsTailPage`（保留既有 `task_events(taskId, afterSeq, limit)` 100% 向后兼容，Android/iOS 网关与增量同步零破坏！）。
2. **前端尾部分页加载与无跳动向前拼接（`apps/desktop/src/stores/tasks.ts` & `ConversationView.tsx`）**：
   - 首次打开/切换会话时，优先调用 `taskEventsTail(taskId, null, 250)` 只加载最近 250 条事件（对 90% 的普通会话一次加载完毕 `hasMore = false`；对 200+ 轮超大历史会话实现瞬间秒开、首屏内存直降 70%+！）；
   - 当 `hasMore === true` 时，在 `ConversationView` 顶部渲染简洁的 `LoadEarlierBar`（「加载更早的历史消息」按钮，支持点击或滚到顶部自动触发），向前拼接旧事件并通过既有虚拟列表锚定保持当前阅读位置**零跳动**；
   - 确保 `Ctrl+F` 会话内搜索在存在未加载更早历史时给出清晰提示（如「当前已加载最近部分历史，点击加载全部历史以搜索更早记录」），点击即可按需拉齐。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}`（仅追加 `TaskEventsTailPage` DTO；保留所有既有类型和命令不动）
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.54`）
- **Rust 后端**：
  - `crates/braid-store/src/repo.rs`
  - `crates/braid-git/src/ssh.rs`
  - `crates/braid-core/src/{ssh.rs, session.rs, core.rs}`
  - `apps/desktop/src-tauri/src/commands/{task.rs, ssh.rs, mod.rs}`
- **前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/tasks.ts`
  - `apps/desktop/src/features/conversation/{ConversationView.tsx, LoadEarlierBar.tsx, SshReconnectBar.tsx, conversation.css, paging-reconnect.test.tsx}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 `conversation.historyPaging.*` 与 `ssh.reconnect.*` 词条）
- **交接**：`docs/handoff/WP-140.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-core/src/{handoff.rs, skins.rs, skin_store.rs, git_draft.rs}`、`crates/braid-provider-*/**`
- `apps/desktop/src/features/{skins,changes,handoff,composer}/**`

---

## 3. 验收标准

1. **Rust 单测**：
   - `crates/braid-store`: `EventRepo::tail` 覆盖空任务、少于 limit、跨多页 `before_seq` 倒序翻升序连续拼接无漏无重、`has_more` 边界；
   - `crates/braid-git/src/ssh.rs` & `crates/braid-core/src/session.rs`: 覆盖断网错误分类、远端进程意外退出时落盘可恢复 Notice 并回退 `Idle` 保留 `external_session_id`、以及下轮发送自动重新拉起恢复会话（使用 mock/fake 进程，不依赖真实 SSH 服务器）。
   - `pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`paging-reconnect.test.tsx`）**：
   - 覆盖 600 条事件的超大任务首次打开仅拉取尾部页并显示「加载更早历史」，点击后无缝前置拼接且顺序与增量新事件无冲突；
   - 覆盖 `online` / 长时后台切回触发防抖重连探测与顶部重连状态条；
   - `i18n.test.ts`、`tokens.test.ts` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-140.md`，在本分支提交，不推送、不合并 `main`。
