# WP-56：导入历史会话支持 Antigravity 桌面版与 CLI 版双来源

| 字段 | 值 |
|---|---|
| 编号 | WP-56 |
| 波次 | W6-D（M2.6 实机反馈迭代，与 WP-54、WP-55 并行） |
| 依赖 | WP-49（已合并） |
| 目标分支 | `wp/56-agy-desktop-history-import` |
| 协议变更 | 兼容追加 `ExternalSessionInfo.source: Option<String>`，无破坏性变更 |

## 1. 背景与目标
v0.1.0-alpha.3 实机体验中发现：Antigravity 桌面版（Antigravity 2.0）与 CLI 版（`agy`）的本地会话存储位置是分开的：
- Antigravity 桌面版：`%USERPROFILE%\.gemini\antigravity`（macOS/Linux 为 `~/.gemini/antigravity`）
- Antigravity CLI 版：`%USERPROFILE%\.gemini\antigravity-cli`（`agy acp` 默认 `--app-data-dir antigravity-cli`）

实机验证结论（已直接通过 `agy acp --app-data-dir antigravity` 实测确认）：
- `agy acp` 原生支持 `--app-data-dir <name>` 参数；
- 即使 Antigravity 桌面客户端正在运行，执行 `agy acp --app-data-dir antigravity` 的标准 ACP `initialize` + `session/list` 无任何锁冲突，可直接读出全部桌面版历史会话，且服务端完整宣告 `loadSession: true` 与 `sessionCapabilities: { list, load, resume, close }`。

本工作包目标：让「导入历史会话」同时扫描并导入 **Antigravity 桌面版**、**Antigravity CLI** 与 **Codex** 三个来源的本机历史会话，并且导入桌面版会话后，在 Braid 中发新消息可以**通过 `--app-data-dir antigravity` 无缝续聊原桌面版对话**。

## 2. 负责范围
仅修改以下文件（以及新增对应测试、交接文档与验收截图）：
- 协议与绑定：
  - `crates/braid-protocol/src/ipc.rs`（仅改 `ExternalSessionInfo` 追加 `source`；严禁改动 `Settings`、`ProviderConfig`）
  - `packages/protocol-ts/src/generated/ExternalSessionInfo.ts`（通过 `pnpm gen:types` 同步）
  - `docs/contracts/CHANGELOG.md`（追加兼容变更说明）
- ACP 与 Antigravity Provider：
  - `crates/braid-acp/src/provider.rs`（支持 `AcpFlavor` 宣告多个外部会话源、按来源启动独立池键历史连接、为非默认源路由 `load_external_history` 与 `resume`，并在 `SessionStarted` / `AcpSession::provider_session_id()` 中保留来源命名空间前缀）
  - `crates/braid-provider-agy/src/lib.rs`、`crates/braid-provider-agy/src/launch.rs`、`crates/braid-provider-agy/src/history.rs`（实现 CLI + 桌面版双源发现、`desktop:` 会话 ID 编解码与 `--app-data-dir antigravity` 路由）
  - `crates/braid-provider-codex/src/lib.rs`（`ExternalSessionInfo` 补齐 `source: Some("codex".into())` 及相应离线集成测试更新）
  - `crates/braid-provider-mock/src/lib.rs`（若涉及 `ExternalSessionInfo` 字段初始化同步补齐 `source`）
  - `crates/braid-core/src/core.rs`（仅在需要同步 `source` 透传或排序/去重逻辑时做最小改动）
- 前端导入弹窗与 Mock：
  - `apps/desktop/src/lib/ipc/mock/seed.ts` 与 `apps/desktop/src/lib/ipc/mock.ts`（为 mock 外部会话补齐 `antigravity-desktop` / `antigravity-cli` / `codex` 来源数据）
  - `apps/desktop/src/features/import-sessions/ImportSessionsDialog.tsx`
  - `apps/desktop/src/features/import-sessions/import-sessions.css`
  - `apps/desktop/src/features/import-sessions/import-sessions.test.tsx`

### 并行隔离红线（WP-54、WP-55 正在并行开发）
- 严禁修改 `Cargo.toml`、`apps/desktop/src-tauri/**`、`crates/braid-store/**`、`apps/desktop/src/components/ui/**`、`apps/desktop/src/styles/ui.css`、`apps/desktop/src/features/{sidebar/**, settings/**, composer/**}`、`apps/desktop/src/stores/providers.ts`、`apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx}` 与 `docs/STATUS.md`。

## 3. 详细需求

### 3.1 协议兼容追加 `ExternalSessionInfo.source`
- `crates/braid-protocol/src/ipc.rs` 中 `ExternalSessionInfo` 追加：
  ```rust
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional = nullable)]
  pub source: Option<String>,
  ```
- 约定标准来源值：
  - `"antigravity-desktop"`：Antigravity 桌面版（`~/.gemini/antigravity`）
  - `"antigravity-cli"`：Antigravity CLI（`~/.gemini/antigravity-cli`）
  - `"codex"`：Codex 本机（`~/.codex`）

### 3.2 Antigravity 桌面版与 CLI 版双源扫描与跨数据目录无缝续聊
- **来源探测与安全门禁**：
  - 仅针对**本机** `AgyProvider`（`remote.is_none()`）扫描外部会话，不影响 SSH 远程 Provider。
  - CLI 源（默认）：总是包含，沿用 `agy acp` 默认启动参数，来源标识 `"antigravity-cli"`，会话 ID 保持原样 `<raw_uuid>`（100% 兼容存量已导入任务与 Braid 既有任务）。
  - 桌面版源：仅当以下条件同时满足时加入扫描列表：
    1. 用户未在 `AgyConfig.extra_args` 中显式指定 `--app-data-dir` / `--app_data_dir`；
    2. 桌面版目录存在（默认检查 `$HOME/.gemini/antigravity` 或 Windows `%USERPROFILE%\.gemini\antigravity`，同时支持通过 `AgyConfig` 或测试环境变量如 `BRAID_AGY_DESKTOP_APP_DATA_DIR` / `AgyConfig::with_desktop_app_data_dir` 注入，方便离线测试不依赖真实宿主目录！）；
    3. 来源标识为 `"antigravity-desktop"`，启动参数追加 `["--app-data-dir", "<desktop_dir_name>"]`（默认 `"antigravity"`）。
  - 容错隔离：若 CLI 源与桌面版源中有一个扫描失败（例如某个目录未登录或损坏），记录 `warn!` 并返回另一个成功源的会话列表，不拖垮整个弹窗；仅当所有源均失败时返回错误。
- **命名空间前缀编码与无缝续聊（核心设计红线）**：
  - 为桌面版会话的 `provider_session_id` 使用稳定前缀编码：`desktop:<raw_session_id>`（CLI 版保持无前缀 `<raw_session_id>`）。
  - 这样做一举解决四个问题：
    1. 彻底避免桌面版与 CLI 版之间发生任何会话 ID 碰撞；
    2. SQLite `tasks.provider_session_id` 无需新增迁移列即可永久记住该任务来自桌面版目录；
    3. `load_external_history(id, cwd)` 识别 `desktop:` 前缀，拆出 `<raw_session_id>` 并通过带 `--app-data-dir antigravity` 的历史连接执行 `session/load` + 立刻 `session/close`（绝不发 prompt 消耗 token）；
    4. `AcpProvider::resume(spec, provider_session_id, sink)` 识别 `desktop:` 前缀：
       - 从 `flavor` 取得带 `--app-data-dir antigravity` 的 `AcpLaunch`（因为 `args` 不同，进程池自动用独立 `PoolKey` 隔离，绝不与普通 CLI 进程池混用！）；
       - 向 `agy acp` JSON-RPC 线上传输的是去掉前缀的 `<raw_session_id>`（`session/resume` / `session/load` / `session/prompt` / `session/cancel` / `session/close` / `set_config_option` 均使用 `<raw_session_id>`）；
       - **关键**：向 Braid Core 发射的 `TaskEvent::SessionStarted.provider_session_id` 与 `AcpSession::provider_session_id()` **必须保留 `desktop:<raw_session_id>` 前缀**，避免 `session.rs` 在首次恢复后把数据库里的 `provider_session_id` 覆写成无前缀的裸 UUID 而导致二次重启后找不到桌面版会话！
- **多轮恢复验证**：
  - 写完整离线集成测试（基于 fake ACP 子进程，校验 `--app-data-dir antigravity` 参数传递）：
    1. 同时扫描 CLI 源与桌面版源，验证两条来源均返回、带正确 `source` 标识且按 `updated_at` 排序；
    2. 导入一条桌面版会话（`desktop:<id>`），验证 `session/load` 在 `--app-data-dir antigravity` 进程上执行、随后立刻 `session/close`、未发 `session/prompt`、历史落库且重复导入幂等去重；
    3. 对已导入的桌面版任务发新消息（第 1 次懒恢复），验证 `session/resume` 路由到 `--app-data-dir antigravity` 且传入裸 `<id>`，且 `task.provider_session_id` 在恢复后仍保持 `desktop:<id>`；
    4. 模拟断开后发起第 2 次恢复，确认依然正确路由到 `--app-data-dir antigravity`。

### 3.3 前端导入弹窗升级（`ImportSessionsDialog.tsx`）
- 筛选标签升级为清晰的来源切换：
  - `全部`、`Antigravity 桌面版`、`Antigravity CLI`、`Codex`（选中任一 Antigravity 来源时后端请求 `providerId = "agy"` 并在前端按 `source` 精准过滤；也可直接全量拉取后按来源过滤，减少反复拉起子进程）。
- 每条会话行的元信息徽章清晰展示来源名称（例如蓝色圆点 `Antigravity 桌面版` / `Antigravity CLI`，绿色圆点 `Codex`），让用户一眼分辨该会话来自桌面客户端还是命令行。
- 保留现有的「仅当前项目」、关键词搜索（标题或目录）、刷新按钮、「已导入 · 打开」、单条导入、批量勾选导入与「自动添加未注册的项目」。

## 4. 验收标准
1. `ExternalSessionInfo.source` 兼容追加并通过 `pnpm gen:types` 同步，旧调用方不受影响。
2. 离线集成测试验证 Antigravity CLI 与桌面版双源并发/顺序扫描、单源失败降级、桌面版导入零 prompt 回放、幂等去重、首次续聊保留 `desktop:` 前缀与二次重启再续聊全链路通过。
3. 前端单测验证导入弹窗 4 组来源筛选（全部 / Antigravity 桌面版 / Antigravity CLI / Codex）、来源标签展示、导入桌面版会话并打开流程全部通过。
4. `pnpm check` 全绿，保存至少 2 张界面验收截图到 `docs/handoff/assets/wp56-*.png`（导入弹窗同时展示 Antigravity 桌面版与 CLI 版会话并切换来源筛选、导入桌面版会话后的对话页）。
5. 写交接文档 `docs/handoff/WP-56.md`，列出验收证据与遗留问题。
