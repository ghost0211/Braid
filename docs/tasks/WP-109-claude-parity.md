# WP-109：Claude Code 历史会话导入、实时限额解析与 SSH 远程一等支持

- **分支**：`wp/109-claude-parity`
- **工作区**：`/home/chentao/projects/Braid-wp109`
- **契约版本**：兼容追加 **`v1.36`**（零 SQLite 迁移、零新增外部依赖；`SshHostConfig` 末尾追加 `claude_command?: string | null`，`SshTestResult` 末尾追加 `claude_version?: string | null`，沿用 WP-83 Pi / WP-85 OpenCode 的成熟模式）
- **并行隔离**：与 `WP-110`、`WP-111`、`WP-112` 在全部业务源码文件零交集；仅在协议导出与 `lib/ipc`、`CHANGELOG.md`、`i18n` 做独立分区末尾追加。

---

## 1. 背景与目标

`crates/braid-provider-claude` 在 WP-86 落地原生 `stream-json` 协议并已在 `launch.rs` / `probe.rs` 预埋 `ClaudeConfig::with_ssh(ssh)` 远程启动与探测能力，但仍有三块关键能力缺口，使 Claude Code 的日常体验明显落后于 Codex / OpenCode / Pi：

1. **SSH 远程 Claude Code 一等支持（`ssh:<host>:claude`，契约 `v1.36`）**：
   - 在 `crates/braid-protocol/src/ipc.rs` 为 `SshHostConfig` 追加可选可空字段 `claude_command: Option<String>`（`#[serde(default, skip_serializing_if = "Option::is_none")]`、`#[ts(optional = nullable)]`），为 `SshTestResult` 追加可选可空字段 `claude_version: Option<String>`，执行 `pnpm gen:types` 同步 `@braid/protocol-ts` 并在 `docs/contracts/CHANGELOG.md` 记录 `v1.36`。
   - 参照 WP-83（Pi）与 WP-85（OpenCode）贯通 `crates/braid-store/src/ssh_hosts.rs`、`crates/braid-core/src/ssh.rs`（`test_host` 探测远端 `claude --version`）、`apps/desktop/src-tauri/src/state.rs`（为已启用的 SSH 主机注册 `ssh:<host>:claude`、支持配置热重载、脱敏诊断摘要与退出清理）。
   - 前端补齐 `SshHostsSection.tsx`（编辑弹窗的远端 Claude 命令配置与测试结果版本号显示）、`ProvidersSection.tsx` & `provider-meta.ts`（SSH 主机内嵌 Claude Code 卡片与远端登录引导）及 `lib/ipc/mock.ts`。
2. **Claude Code 实时订阅限额事件解析（严守零凭据读取红线）**：
   - 在 `crates/braid-provider-claude/src/{mapper.rs, lib.rs}` 解析 `claude --output-format stream-json` 下行的 `rate_limit_event`（及兼容的 `rate_limits` / `rateLimitInfo` 结构，提取 5h/7d 或命名窗口的使用率百分比 `used_percent`、重置时间戳 `resets_at` 与状态详情）：
     - 实时发出 `TaskEvent::UsageUpdated { usage }`（无缝联动左下角账号额度环与额度周期被动沉淀）；
     - 在 `ClaudeProvider` 内存缓存最近一次观测到的 `ProviderUsage` 快照，`Provider::usage()` 有缓存时返回该快照，无观测时保持 `Ok(None)`（且 `capabilities.usage = true`）；
     - **严禁**读取任何 `~/.claude/.credentials*`、`~/.claude.json` 凭据或 OAuth token 文件，严禁发起任何后台轮询。
3. **Claude Code 本机外部历史会话导入与增量同步**：
   - 新增 `crates/braid-provider-claude/src/history.rs`，只读扫描本机 `~/.claude/projects/*/*.jsonl` 会话转录文件（支持通过环境变量或测试目录注入以便离线单测，**绝不读取任何凭据/密钥文件**，跳过 `agent-*.jsonl` 内部子代理散文件或按官方结构准确过滤主会话）：
     - 实现 `list_source_sessions(cwd_filter)`：提取 `sessionId`、真实 `cwd`、首条有效用户标题、最后更新时间（RFC 3339 转 ms），跨平台匹配交由 `braid_core::provider::external_cwd_matches` 处理（兼容 Windows/POSIX、空格与中文路径）；
     - 实现 `load_external_history(session_id)`：解析用户消息、助手文本、思考块与工具调用/结果回放为 `TaskEvent`（完整兼容 `sync_external` 增量对齐），导入后利用现有 `claude --resume <session_id>` 无缝续聊；
     - 在 `ClaudeProvider::info()` 中开启外部历史会话能力声明，并在前端 `ImportSessionsContent.tsx` 增加 `Claude Code` 来源筛选、`ConversationHeader.tsx` 将 `"claude"` 加入 `canSyncSource`、`lib/ipc/mock/{seed.ts, mock.ts}` 补充受控 Claude 外部历史种子。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：`crates/braid-protocol/src/ipc.rs`（仅 `SshHostConfig` 与 `SshTestResult`）、`packages/protocol-ts/**`（运行 `pnpm gen:types`）、`docs/contracts/CHANGELOG.md`（追加 `v1.36`）
- **Rust 后端**：
  - `crates/braid-provider-claude/**`（新增 `history.rs`，更新 `mapper.rs`、`lib.rs`、`probe.rs`、`launch.rs` 与离线单测/集成测试）
  - `crates/braid-store/src/ssh_hosts.rs`
  - `crates/braid-core/src/ssh.rs`
  - `apps/desktop/src-tauri/src/state.rs`
- **桌面前端与 Mock**：
  - `apps/desktop/src/lib/ipc/{mock.ts, mock/seed.ts}`
  - `apps/desktop/src/features/settings/{SshHostsSection.tsx, ProvidersSection.tsx, provider-meta.ts, SettingsView.test.tsx}`
  - `apps/desktop/src/features/import-sessions/{ImportSessionsContent.tsx, import-sessions.test.tsx}`
  - `apps/desktop/src/features/conversation/ConversationHeader.tsx`（仅 `canSyncSource` 数组加入 `"claude"`）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅追加 SSH Claude 与导入来源词条）
- **交接与任务卡**：`docs/tasks/WP-109-claude-parity.md`、`docs/handoff/WP-109.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/events.rs`、`crates/braid-acp/**`、`crates/braid-provider-{agy,codex,opencode,pi}/**`
- `crates/braid-core/src/{session.rs, core.rs, review.rs}`、`apps/desktop/src-tauri/src/commands/**`
- `apps/desktop/src/features/{changes,artifacts,composer}/**`、`apps/desktop/src/stores/**`

---

## 3. 安全与工程红线

1. **绝不读取任何外部凭据文件**：`history.rs` 只允许读取会话转录 `.jsonl`，严禁读取 `.credentials.json`、auth token 或 API key；SSH 诊断摘要继续脱敏。
2. **零后台轮询**：限额快照仅来自活跃流式会话被动下发的 `rate_limit_event`，绝不额外定时起进程。
3. **测试全离线、跨平台**：所有单测使用临时目录假 `.jsonl` 与假 `claude` / 假 SSH 桩，覆盖中文/空格路径与畸形 JSONL 容错；真机测试标 `#[ignore]`。

---

## 4. 验收标准

1. **SSH 远程 Claude Code**：
   - `braid-protocol` 与 `braid-store` 单测覆盖 `claude_command` / `claude_version` 缺失默认兼容与往返序列化，`pnpm --filter @braid/protocol-ts check:types` 无漂移；
   - `state.rs` 单测覆盖 SSH 主机启用/热重载注册 `ssh:<host>:claude` 与脱敏诊断；设置页 `SettingsView.test.tsx` 覆盖远端 Claude 配置与展示。
2. **限额事件解析**：
   - `braid-provider-claude` 单测与假进程离线集成测试覆盖 `rate_limit_event` 映射为 `TaskEvent::UsageUpdated` 及 `usage()` 返回最新缓存快照（无事件时返回 `None`）。
3. **历史会话导入与增量同步**：
   - `braid-provider-claude` 单测覆盖多项目 `.jsonl` 扫描、中文空格路径过滤、损坏行跳过、用户/助手/工具事件回放；
   - `import-sessions.test.tsx` 覆盖 Claude Code 来源筛选、项目过滤、防重复导入与续聊闭环。
4. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-109.md`，在本分支提交，不推送、不合并 `main`。
