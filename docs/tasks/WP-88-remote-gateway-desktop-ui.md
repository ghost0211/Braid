# WP-88 桌面端远控网关内嵌挂接、设置页二维码配对 UI、网关问卷端点与工作区 `is_git` 自动复检

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W2（基于已合入 WP-87 与 WP-90 的最新 `main`，与 Ubuntu 端 WP-89 零文件冲突并行） |
| 类型 | 兼容追加契约 `v1.25` + `braid-server` 问卷端点补齐 + Tauri 桌面内嵌挂接 + 设置页二维码配对 UI + 工作区 `is_git` 自动复检修复 |
| 依赖 | `main`（已包含 WP-87 `crates/braid-server` 与 WP-90 `BraidCore::question_*`） |
| 契约变更 | 兼容追加 `v1.25`（新增远控网关配置/状态/配对票据/设备 DTO 与 6 个 `gateway_*` IPC 命令 + 1 个 `workspace_refresh_git` 命令；零 SQLite 表结构迁移） |
| 允许新增依赖 | 允许在根 `Cargo.toml` 锁定引入极简无传递依赖的 `qrcode`（`default-features = false`，用于生成标准 ISO/IEC 18004 二维码矩阵/SVG 供 Android ZXing 稳定扫码），零新增 npm 依赖；新增 Cargo 依赖须在 `docs/handoff/WP-88.md` 列出 |
| 分支 | `wp/88-remote-gateway-desktop-ui` |
| Worktree | `d:\proj\Braid-wp88` |

## 背景与目标

WP-87 已交付独立可测试的 `crates/braid-server` 宿主库与无头 CLI，WP-90 已交付跨 Agent 交互式问卷协议与 `BraidCore::question_list_pending` / `question_respond`。本工作包将桌面端最后一块闭环彻底打通，并顺手根治近期实机发现的远程项目分支隐藏缺陷：

1. **补齐远控网关问卷端点（`crates/braid-server`）**：把 `GET /api/v1/questions/pending` 与 `POST /api/v1/tasks/{taskId}/questions/{requestId}/respond` 从 `501` 占位切换为真实对接 `BraidCore`，并在 `/api/v1/me` 的 `capabilities` 中追加 `"questions"`。
2. **桌面端内嵌 `RemoteGateway` 生命周期**：将 `braid-server` 挂载进 `apps/desktop/src-tauri` 的 `AppState`，开启时随桌面端自动启动（配合 Windows 托盘常驻 WP-54，窗口关闭缩入托盘后手机持续可用），退出时优雅停机，并对外暴露 Tauri IPC 控制命令。
3. **设置页「远控与移动端」与二维码配对 UI**：在设置页新增独立分组页面，提供开关、绑定模式（Tailscale / 本机 / 自定义 IP）、端口、状态监控、白底高对比度 SVG 二维码配对（含倒计时、纯文本配对码、URI 复制）、已配对设备列表与单设备/全部撤销。
4. **修复工作区 `is_git` 停留在 `0` 不显示分支与 Worktree 的缺陷**：当用户先通过「新建目录」添加空目录（本地或 SSH 远程）再执行 `git clone` / `git init` 后，打开该项目的「新建会话」时静默复检 `is_repo` 并自动持久化更新 `workspaces.is_git`，无需删除项目重加即可立刻解锁 `BranchPicker` 与 `Worktree` 开关。

## 负责范围

### 允许修改 / 新增的文件（与 Ubuntu 侧 WP-89 100% 零交集）
- 根配置与契约：
  - `Cargo.toml`、`Cargo.lock`（仅锁定新增 `qrcode` 依赖）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.25 · WP-88`）
  - `crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}`、`crates/braid-protocol/tests/**`
  - `packages/protocol-ts/**`（经 `pnpm gen:types` 生成）
- 网关问卷端点与二维码生成：
  - `crates/braid-server/Cargo.toml`
  - `crates/braid-server/src/{config.rs, http.rs, pairing.rs, runtime.rs, lib.rs}`
  - `crates/braid-server/tests/gateway_e2e.rs`
- 工作区 `is_git` 复检（Store + Core）：
  - `crates/braid-store/src/workspaces.rs`
  - `crates/braid-core/src/{workspace.rs, core.rs}`
- Tauri 桌面后端挂载：
  - `apps/desktop/src-tauri/Cargo.toml`
  - `apps/desktop/src-tauri/src/{state.rs, commands/mod.rs, commands/gateway.rs（新增）, commands/workspace.rs}`
- 桌面前端设置页、Mock、Store 与新建会话复检：
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`
  - `apps/desktop/src/stores/{ui.ts, workspaces.ts}`
  - `apps/desktop/src/features/settings/{SettingsNav.tsx, SettingsView.tsx, RemoteGatewaySection.tsx（新增）, RemoteGatewaySection.test.tsx（新增）, SettingsView.test.tsx, settings.css}`
  - `apps/desktop/src/features/composer/{NewTaskView.tsx, composer.test.tsx}`
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`
  - `docs/handoff/WP-88.md` 与 `docs/handoff/assets/wp88-*.png`

### 红线（严禁修改）
- **严禁修改** `apps/android/**`（WP-89 专属目录）、`apps/desktop/src-tauri/capabilities/main.json`、`apps/desktop/src/styles/tokens.css`、`docs/STATUS.md`、`crates/braid-acp/**`、`crates/braid-provider-*/**`；
- **零 SQLite 表结构迁移**（复用既有 `workspaces.is_git` 列与 `<data_dir>/remote-gateway.json`）、**零新增 npm 依赖**；
- **安全与脱敏红线**：严禁在诊断导出 `diagnostics_export`、应用日志或任何普通列表接口中输出 `accessToken`、`tokenHash` 或一次性配对码历史；`RemoteGatewayDevice` 严禁包含 `tokenHash`；
- Rust 常规测试不得依赖真实 Tailscale 网卡、真实 SSH 主机或外部 Agent CLI；
- 严格通过 `i18n.test.ts` 与 `a11y.test.tsx` 全部门禁；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 具体实现要求

### 1. 远控网关补齐问卷端点与标准 QR SVG（`crates/braid-server`）

1. **问卷端点真实对接（`config.rs`、`http.rs`）**：
   - `CAPABILITIES` 追加 `"questions"`；
   - `GET /api/v1/questions/pending`：调用 `state.core.question_list_pending().await` 返回 `200` `PendingQuestion[]`；
   - `POST /api/v1/tasks/{taskId}/questions/{requestId}/respond`：解析 `{ "answers": Vec<QuestionAnswer>, #[serde(default)] "dismissed": bool }`，调用 `state.core.question_respond(&task_id, &request_id, body.answers, body.dismissed).await` 返回 `204 No Content`（错误映射沿用 `ApiError::from(BraidError)`，如未找到 `404`、无效输入 `400`、冲突 `409`）。
2. **标准 ISO/IEC 18004 二维码 SVG 生成（`pairing.rs`）**：
   - 使用锁定依赖 `qrcode`（`default-features = false`）为 `PairingTicket.uri` 生成干净、自包含、带白色静区（quiet zone）的 `<svg>` 字符串（无外部引用、无 `<script>`，固定浅底深码 `#ffffff` / `#111827`，确保深色桌面主题下手机摄像头依然一扫即中！）；
   - 在单测中校验生成的 SVG 合法、包含 `<svg` / `<path` / `viewBox` 且能随不同 URI 确定性变化。
3. **E2E 测试补充（`tests/gateway_e2e.rs`）**：
   - 覆盖 `/api/v1/me` 含 `"questions"`、`GET /api/v1/questions/pending` 与 `POST /api/v1/tasks/{id}/questions/{reqId}/respond`（覆盖 `PromptReply` 与 `BlockingRpc` 及无效 `requestId` 返回 `404`）。

### 2. 兼容契约 `v1.25` 与 Tauri 内嵌挂接（`braid-protocol` + `src-tauri`）

1. **协议 DTO（`crates/braid-protocol/src/ipc.rs`，全部 `camelCase` + `TS`）**：
   - `GatewayBindMode`（`Tailscale | Loopback | Custom`）
   - `GatewayDevicePlatform`（`Android | Ios | Desktop | Other`）
   - `RemoteGatewayConfig { enabled, bind_mode, custom_bind_ip, port, host_name, allow_lan }`
   - `RemoteGatewayStatus { running, enabled, bind_mode, listen_addr, base_url, tailscale_ip, fallback_to_loopback, fallback_reason, host_name, paired_device_count, active_ws_connections }`
   - `RemoteGatewayPairingTicket { pairing_id, code, uri, qr_svg, expires_at }`
   - `RemoteGatewayDevice { id, name, platform, app_version, created_at, last_seen_at, revoked_at }`
   - 在 `export-types.rs` 导出全部新类型，运行 `pnpm gen:types` 并登记 `docs/contracts/CHANGELOG.md` `v1.25`。
2. **Tauri `AppState` 生命周期挂接（`apps/desktop/src-tauri/src/state.rs`）**：
   - 在 `AppState` 新增 `gateway: Arc<RemoteGateway>`（使用 `store.paths().data_dir().to_path_buf()` 构造）；
   - `AppState::initialize` 中检查 `gateway.config()`，若 `enabled == true` 则在后台异步调用 `gateway.start().await`（启动失败仅记 `warn!` 日志，绝不阻断桌面窗口启动）；
   - `AppState::run_shutdown` 中在 `core.shutdown()` 之前调用 `gateway.stop().await`（带合理超时）确保端口和活跃 WS 连接干净释放；
   - `diagnostics_export` 中可附加脱敏的 `gateway: { running, enabled, bindMode, fallbackToLoopback, pairedDeviceCount, activeWsConnections }`（严禁出现任何 IP/Token/配对码等敏感信息）。
3. **Tauri IPC 命令（`commands/gateway.rs`、`commands/workspace.rs`、`commands/mod.rs`）**：
   - `gateway_status() -> RemoteGatewayStatus`
   - `gateway_config_get() -> RemoteGatewayConfig`
   - `gateway_config_set(config: RemoteGatewayConfig) -> RemoteGatewayStatus`（调用 `gateway.update_config(...)`；若 `enabled == true` 且之前未启动或绑定/端口变化则 `stop()` + `start()`，若 `enabled == false` 则 `stop()`，返回最新状态）
   - `gateway_create_pairing(ttl_secs: Option<u64>, public_url_override: Option<String>) -> RemoteGatewayPairingTicket`（若网关尚未运行返回清晰错误提示先开启远控服务）
   - `gateway_device_list() -> Vec<RemoteGatewayDevice>`
   - `gateway_device_revoke(device_id: Option<String>) -> u32`（`Some(id)` 撤销单设备返回 `0/1`，`None` 撤销全部返回撤销数量）
   - `workspace_refresh_git(workspace_id: WorkspaceId) -> Workspace`

### 3. 设置页「远控与移动端」与二维码配对 UI（`apps/desktop/src`）

1. **导航与路由集成（`stores/ui.ts`、`SettingsNav.tsx`、`SettingsView.tsx`）**：
   - `SettingsSection` 新增 `"remote"`，在 `SettingsNav` 的 `"system"` 分组（或最清晰位置）加入「远控与移动端 / Remote & Mobile」（`Smartphone` 图标）及中英文搜索索引词条（支持在设置搜索栏搜 `远控`、`手机`、`Android`、`Tailscale`、`二维码`、`配对`、`gateway`、`mobile` 直达）。
2. **`RemoteGatewaySection.tsx` 完整体验**：
   - **顶部启用开关与实时状态卡**：
     - 一键启用/停用开关（立即调用 `gatewayConfigSet` 并展示加载态）；
     - 清晰状态圆点与胶囊（运行中 / 已停止），运行中显示实际 `baseUrl`（带一键复制按钮）、检测到的 Tailscale IP、已配对设备数与活跃连接数；
     - 若 `fallbackToLoopback == true`，展示温和清晰的黄色提示卡说明未检测到 Tailscale 虚拟网卡、当前仅监听 `127.0.0.1`（无法跨机访问），附简要 Tailscale 指引；
     - 若已开启远控但 `settings.closeToTray === false`（Windows），展示轻量提示条建议开启「关闭窗口最小化到托盘」以持续服务手机，带一键跳转/开启操作。
   - **网络与端口配置区**：
     - 绑定模式选择（`Tailscale 虚拟网卡（推荐）` / `仅本机回环（127.0.0.1）` / `自定义 IP`）；
     - 自定义 IP 模式下展示 IP 输入框与显式二次警告勾选「允许监听局域网 / 非私有地址（`allowLan`）」；
     - 端口输入（默认 `7433`，校验 `1024..=65535`）与宿主机展示名输入框；
     - 修改后显示「保存并应用」按钮，保存出错（如端口占用、非法 IP）清晰回显错误不丢表单内容。
   - **二维码配对面板 / 弹窗**：
     - 仅当服务运行中可点击「配对新设备（二维码）」；
     - 弹出模态对话框展示：高对比度纯白背景静区包裹的 SVG 二维码（严格以安全方式渲染 SVG 或转 `data:image/svg+xml` `<img src>`，**严禁 `dangerouslySetInnerHTML` 注入未消毒 HTML！** 推荐前端按 `data:image/svg+xml;charset=utf-8,...` 渲染 `<img>` 既安全又零 XSS 风险）、剩余有效期实时倒计时（到期自动提示重新生成）、大字分段配对码（带复制按钮）、完整 `braid://pair?...` URI（带复制按钮）与「刷新配对码」按钮。
   - **已配对设备列表**：
     - 列出所有设备（名称、平台标识 Android/iOS/Desktop、客户端版本、首次配对时间、最近活跃时间、状态标签活跃/已撤销）；
     - 支持「撤销」单个活跃设备与「撤销全部设备」（确认后执行，成功后刷新列表与状态计数）；空列表给出清晰引导文案。
3. **前端 IPC 与 Mock（`lib/ipc/{types.ts, tauri.ts, mock.ts}`、`i18n/*`）**：
   - 补齐 7 个 IPC 方法；`mock.ts` 实现真实可交互的远控状态机（默认带 1 台已配对 Android 示例设备 + 启停开关 + 真实可渲染 SVG 二维码生成 + 撤销即时更新状态 + `workspaceRefreshGit` 仿真），确保浏览器纯 Mock 模式可完整体验与截图验收！

### 4. 工作区 `is_git` 自动复检修复（零迁移）

1. **Store 与 Core（`braid-store/src/workspaces.rs`、`braid-core/src/{workspace.rs, core.rs}`）**：
   - `Workspaces::set_is_git(&self, id: &str, is_git: bool) -> Result<Workspace>` 更新 `workspaces.is_git` 并返回更新后的行；
   - `WorkspaceService::refresh_git(&self, workspace_id: &str) -> Result<Workspace>`：
     - 跳过 `__scratch__` 直接返回原工作区；
     - 对本地工作区复用 `self.git`（或 `.git` 兜底）；对 SSH 远端工作区使用 `Git::over_ssh(ssh).check_repo(Path::new(&workspace.path))`；
     - **重要容错**：当 SSH 主机已停用、临时网络离线或传输报错时，**绝不把原本 `is_git = true` 的工作区误改成 `false`**，而是温和返回既有记录（或忽略瞬态错误）；仅在明确探测成功且结果与当前 `workspace.is_git` 不同时调用 `set_is_git` 持久化更新；
   - `BraidCore::require_git_workspace` 在运行时发现 `!workspace.is_git && git.is_repo(...)` 时同步持久化回写 `set_is_git(true)`。
2. **前端自动触发（`stores/workspaces.ts`、`features/composer/NewTaskView.tsx`）**：
   - `useWorkspacesStore` 增加 `refreshGit(workspaceId)` 方法（带轻量防重入与冷却缓存，如单工作区 10 秒内不重复探测，避免快速切换项目频繁发起 SSH 往返），结果变更时自动更新 `workspaces` 数组；
   - 在 `NewTaskView` 中，当选中一个当前 `workspace.isGit === false` 的非草稿工作区时，通过 `useEffect` 静默触发 `refreshGit(workspace.id)`；一旦远端/本地目录已被克隆或初始化为 Git 仓库，`BranchPicker` 与 `Worktree` 开关立即自动现身，彻底解决“先建空目录再同步代码后没有新建分支功能”的痛点！

## 验收标准

1. **Rust 单元与集成测试**：
   - `crates/braid-server`：`gateway_e2e.rs` 新增问卷端点 E2E 测试（`/me` 含 `"questions"`、`GET /api/v1/questions/pending`、`POST .../respond` 成功与 404 错误）及标准 QR SVG 生成单测；
   - `crates/braid-protocol`：新 DTO 往返测试 + `pnpm --filter @braid/protocol-ts check:types` 通过；
   - `crates/braid-store` & `crates/braid-core`：测试空目录注册后 `is_git == false` → 目录执行 `git init` 后调用 `workspace_refresh_git` 自动翻转为 `true` 并持久化，以及 SSH 离线时不把已有 `is_git == true` 误覆盖为 `false`；
   - `apps/desktop/src-tauri`：`state.rs` 单测验证 `AppState` 挂载 `RemoteGateway`、配置启停、配对票据与设备撤销及 `diagnostics_export` 严格零敏感泄露。
2. **前端测试与 Edge 实机截图验收**：
   - `RemoteGatewaySection.test.tsx`：覆盖启停开关、绑定模式与端口校验、回退回环警告、生成二维码配对弹窗（`<img>` SVG 渲染与复制/刷新）、单设备与全部撤销；
   - `composer.test.tsx`：验证选中 `isGit === false` 的远程/本地工作区进入 `NewTaskView` 后自动触发 `workspaceRefreshGit`，变为 `isGit === true` 后 `BranchPicker` 与 `Worktree` 开关自动出现；
   - `SettingsView.test.tsx`、`i18n.test.ts` 与 `a11y.test.tsx` 全绿；
   - 至少 3 张 Edge 实机验收截图存入 `docs/handoff/assets/wp88-*.png`（深浅主题设置页「远控与移动端」、二维码配对弹窗含清晰白底二维码、已配对设备与状态展示）。
3. **全量门禁**：
   - 运行 `pnpm check` 全绿，撰写完整 `docs/handoff/WP-88.md`（列出新增依赖 `qrcode` 与全部验收证据）。
