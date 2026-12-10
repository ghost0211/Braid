# WP-87 PC 端远控轻服务 `braid-server`（内嵌库 + 独立无头 CLI）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W1（与 WP-89、WP-90 三路 100% 零文件冲突并行） |
| 类型 | 新增 Rust Crate（HTTP/WS 网关核心库 + 独立无头 CLI 二进制） |
| 依赖 | `main`（依赖冻结契约 `docs/contracts/remote-gateway-v1.md`） |
| 契约变更 | 无（不改 `braid-protocol`、不改 `packages/protocol-ts`、零 SQLite 迁移） |
| 允许新增依赖 | 仅在根 `Cargo.toml` 新增 `crates/braid-server` 成员，以及 `braid-server` 所需的最小锁定依赖：`axum`（含 `ws`、`json` 特性，对齐 `Cargo.lock` 现有 `hyper 1.13` / `http 1.6` / `tower 0.5`）、`base64` / `sha2` / `rand` / `futures-util`（均已在 `Cargo.lock` 存在），以及 dev 依赖 `tokio-tungstenite`（用于真实 WebSocket 集成测试）。所有新增依赖必须在 `docs/handoff/WP-87.md` 逐项列出 |
| 分支 | `wp/87-remote-gateway-server` |
| Worktree | `d:\proj\Braid-wp87` |

## 背景与目标

`v0.4.0` 采用「PC 端远控轻服务（`braid-server`）+ 原生移动端轻客户端」架构，所有 SQLite 状态、Git Worktree、Agent 子进程与审批队列均留守 PC 端。用户已确认运行形态为：**桌面端内嵌为主 + 同时提供独立无头 CLI**（桌面端关闭缩入托盘即可服务手机，也可通过命令行 `braid-server serve` 独立常驻运行）。

本工作包交付完整、可独立测试运行的 `crates/braid-server`：
1. **可内嵌宿主库（`braid_server`）**：接受 `Arc<BraidCore>` 与配置路径，完整实现 `docs/contracts/remote-gateway-v1.md` 规定的全部 HTTP `/api/v1/*` 路由、WebSocket `/ws/v1/events` 实时事件流、一次性配对码、Bearer Token 鉴权与设备撤销（撤销时主动踢断活跃 WS 连接 `4401`），为 Wave 2 的 WP-88 桌面端内嵌与设置页 UI 提供开箱即用的 Rust API；
2. **独立无头 CLI（`braid-server` 二进制）**：支持 `serve`、`pair`、`devices list|revoke|revoke-all` 子命令，可挂载真实本地/SSH/自定义 Provider 驱动共享 `braid.db`，也支持 `--mock` 模式零外部 CLI 启动，便于直接与 WP-89 Android 端联调。

## 负责范围

### 允许修改 / 新增的文件（与 WP-89、WP-90 100% 零交集）
- `Cargo.toml`（仅追加 `"crates/braid-server"` 到 `[workspace].members`，并在 `[workspace.dependencies]` 追加最小锁定依赖）
- `Cargo.lock`（随上述依赖自动更新）
- `crates/braid-server/Cargo.toml`
- `crates/braid-server/src/{lib.rs, config.rs, tailscale.rs, auth.rs, pairing.rs, state_store.rs, http.rs, ws.rs, runtime.rs, bootstrap.rs, bin/braid-server.rs}`（可按清晰职责微调子模块拆分）
- `crates/braid-server/tests/**`（完整 HTTP + WS + 配对 + 撤销 + 断线补齐集成测试）
- `docs/handoff/WP-87.md`

### 红线（严禁修改，确保与 WP-89 / WP-90 零冲突）
- **严禁修改** `crates/braid-protocol/**`、`packages/protocol-ts/**`、`docs/contracts/CHANGELOG.md`、`crates/braid-store/**`、`crates/braid-core/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`、`crates/braid-git/**`、`crates/braid-pty/**`；
- **严禁修改** `apps/desktop/**`（桌面端 Tauri 挂载、设置页与二维码配对 UI 由 Wave 2 的 WP-88 负责）与 `apps/android/**`（由 WP-89 负责）；
- **严禁修改** `docs/STATUS.md`；
- **安全红线**：
  - 严禁读取或暴露任何外部 Agent 凭据文件，严禁在日志中打印 `accessToken` 明文、配对码明文或 `Authorization` 头；
  - 严禁默认绑定 `0.0.0.0`（未显式允许时仅绑定 Tailscale `100.64.0.0/10` 或 `127.0.0.1`）；
  - 严禁接受 URL query 参数传递永久 Bearer Token；
- Rust 常规测试不得依赖真实 Tailscale 网卡、真实外部 Agent CLI 或公网网络（全部使用回环随机端口 `127.0.0.1:0` + `MockProvider` + 单元测试夹具）；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 具体实现要求

### 1. 配置、持久化与 Tailscale 网卡探测（`config.rs`、`state_store.rs`、`tailscale.rs`）

1. **配置与状态文件（`<data_dir>/remote-gateway.json`）**：
   - 不改 SQLite 表结构（零迁移），复用 `Store::paths().data_dir` 下的 `remote-gateway.json`；
   - 原子落盘（写同目录临时文件 + `sync_all` + 替换重命名），Unix 平台设置 `0600` 权限；
   - 结构包含：
     - `enabled: bool`（默认 `false`）
     - `bindMode: "tailscale" | "loopback" | "custom"`（默认 `"tailscale"`）
     - `customBindIp: Option<String>`
     - `port: u16`（默认 `7433`）
     - `hostName: Option<String>`（缺省读取系统主机名，兜底 `"Braid-Host"`）
     - `devices: Vec<PairedDeviceRecord>`（仅存 `tokenHash = hex(SHA-256(accessToken))`，严禁存明文 Token！）
     - `pendingPairings: Vec<PendingPairingRecord>`（仅存 `id`、`codeHash = hex(SHA-256(normalized_code))`、`expiresAt`、`createdAt`，每次读写自动清理过期项，兑换即原子删除；如此既不落盘明文配对码，又让独立 CLI `braid-server pair` 能与正在运行的 `serve` 进程或未来桌面端内嵌服务无缝共享配对码！）。
2. **Tailscale IPv4 探测（`tailscale.rs`）**：
   - 判定函数 `is_tailscale_ipv4(ip: Ipv4Addr) -> bool`：严格校验 `100.64.0.0/10`（CGNAT：`octets[0] == 100 && (octets[1] & 0b1100_0000) == 64`）；
   - 自动检测优先调用短超时（1.5s）无闪窗（Windows `CREATE_NO_WINDOW`）的 `tailscale ip -4` 解析首行合法 Tailscale IPv4，失败时可选扫描本地网卡输出兜底；
   - 若 `bindMode == Tailscale` 但未检测到 Tailscale 地址，自动安全回退绑定 `127.0.0.1`，并在 `GatewayRuntimeStatus` 中标注 `fallbackToLoopback: true` 与说明原因（绝不回退到 `0.0.0.0`！）；
   - `bindMode == Custom` 时校验目标 IP：若为 `0.0.0.0` / `::` 且未开启 `allow_lan`，明确返回错误拒绝绑定。

### 2. 配对、鉴权与撤销（`pairing.rs`、`auth.rs`）

1. **一次性配对码与 URI**：
   - 使用 `rand` CSPRNG 生成 16 字符无歧义 Base32 分段配对码（如 `7K9M-2P4X-8Q3R-5T6W`，熵 ≥ 80–128 bit，推荐 20 字符 / 100+ bit 或 26 字符 128-bit Base32 分段），规范化规则：去首尾空白、去连字符、统一大写后算 SHA-256 存入 `pendingPairings`；
   - 构造规范二维码 URI：`braid://pair?v=1&url=<percent-encoded>&code=<code-formatted>&host=<percent-encoded>`；
   - TTL 默认 `300s`，夹紧范围 `60..=900s`。
2. **兑换令牌（`POST /api/v1/pair/exchange`）**：
   - 按对端 IP 实现内存滑动窗口限流（例如每 60 秒最多 10 次失败，超限返回 `429 rate_limited`）；
   - 常量时间比对 `codeHash` 并校验未过期，兑换成功立即删除该 `pendingPairing`（确保一次性，并发重复提交必有一方失败返回 `401`）；
   - 生成 32 字节 CSPRNG `brd_live_<base64url_no_pad>` 令牌，计算 SHA-256 哈希写入 `devices`（分配 ULID `deviceId`），仅本次响应返回明文 `accessToken`。
3. **Bearer 鉴权与即时撤销**：
   - 中间件解析 `Authorization: Bearer <token>`，在内存缓存 / 状态文件中常量时间比对 `tokenHash` 且 `revokedAt.is_none()`；若磁盘文件 mtime 更新（例如用户在另一终端跑了 `braid-server devices revoke`），自动热重载同步撤销态！
   - 认证通过后限频更新 `lastSeenAt`（如超过 60 秒才写盘，避免每次请求刷盘）；
   - 撤销设备时：持久化 `revokedAt = Some(now_ms)`，并通知该 `deviceId` 关联的全部活跃 WS 连接立即发送关闭帧 `4401` 并断开！

### 3. HTTP REST 路由与 WebSocket 实时事件流（`http.rs`、`ws.rs`）

严格按 `docs/contracts/remote-gateway-v1.md` 第 3–5 节逐条落地：
1. **统一错误映射**：将 `BraidError` 与校验/认证/限流错误精确映射为契约规定的 HTTP 状态码与 `{ "code", "message" }` JSON。
2. **完整 REST 路由**：
   - 公开：`GET /api/v1/health`、`POST /api/v1/pair/exchange`
   - 鉴权自检：`GET /api/v1/me`（返回 `capabilities: ["tasks", "approvals", "diff", "compare", "search", "ws_events"]`）、`POST /api/v1/devices/self/revoke`
   - Provider & Workspace：`GET /api/v1/providers`、`POST /api/v1/providers/{providerId}/probe`、`GET /api/v1/providers/{providerId}/models`（支持 `?fresh=true`）、`GET /api/v1/workspaces`、`GET /api/v1/workspaces/{workspaceId}/branches`
   - Task & Session：`GET /api/v1/tasks`（支持筛选参数，返回 `TaskSnapshot` 含 `lastActivity`，可复用 `store.tasks().list_with_last_activity` 或查 `BraidCore`）、`POST /api/v1/tasks`（`201`）、`GET /api/v1/tasks/{taskId}`、`PATCH /api/v1/tasks/{taskId}`、`DELETE /api/v1/tasks/{taskId}`（`204`）、`GET /api/v1/tasks/{taskId}/events`（`?afterSeq=&limit=`，正确计算 `hasMore` 与 `lastSeq`）、`POST /api/v1/tasks/{taskId}/prompt`（body 限额 `16 MiB`）、`POST /api/v1/tasks/{taskId}/cancel`、`POST /api/v1/tasks/{taskId}/retry`、`POST /api/v1/tasks/{taskId}/model`、`POST /api/v1/tasks/{taskId}/mode`、`POST /api/v1/tasks/{taskId}/effort`
   - Approval & Question 预留：`GET /api/v1/approvals/pending`、`POST /api/v1/tasks/{taskId}/approvals/{requestId}/respond`、`GET /api/v1/questions/pending`（返回 `501 not_implemented`）、`POST /api/v1/tasks/{taskId}/questions/{requestId}/respond`（返回 `501 not_implemented`）
   - Diff / File / Compare / Search：`GET /api/v1/tasks/{taskId}/diff`、`GET /api/v1/tasks/{taskId}/diff/file`、`GET /api/v1/tasks/{taskId}/files/read`、`GET /api/v1/comparisons`、`GET /api/v1/comparisons/{comparisonId}`、`POST /api/v1/comparisons`（`201`）、`POST /api/v1/comparisons/{comparisonId}/adopt`、`POST /api/v1/comparisons/{comparisonId}/discard`、`GET /api/v1/search`。
   - 注意：`providerId` 含 `:`（如 `ssh:host:agy`）与 `path` 含中文/空格时正确 URL 解码。
3. **WebSocket `/ws/v1/events`**：
   - 支持握手头 `Authorization: Bearer <token>` 与首帧 5 秒窗口 `{ "type": "auth", "token": "..." }` 双模式；严禁支持 query `?token=`；
   - 认证后发 `hello` 帧，订阅 `core.subscribe()` 转发 `taskEvent`、`taskUpdated`、`providerUpdated`、`notification`、`scheduleUpdated`、`scheduleDeleted`；
   - 当 `broadcast::error::RecvError::Lagged(skipped)` 发生时发送 `{ "type": "lagged", "skipped": skipped }`；
   - 支持上行 `ping` → `pong` 与 `subscribe { taskIds }` 任务事件过滤（保留全局 `taskUpdated`/`notification`/`lagged`）；
   - 监听设备撤销信号与网关停机信号，撤销时发送 `CloseCode(4401)` 优雅断连。

### 4. 可内嵌管理器与独立无头 CLI（`runtime.rs`、`bootstrap.rs`、`bin/braid-server.rs`）

1. **内嵌库 API（供 Wave 2 WP-88 桌面端直接调用）**：
   - `RemoteGateway::new(core: Arc<BraidCore>, data_dir: PathBuf)`：提供 `config()`、`update_config()`、`start()`、`stop()`、`status()`（返回监听地址、绑定模式、是否回退、配对设备数、活跃 WS 数）、`create_pairing(ttl_secs, public_url_override)`、`list_devices()`、`revoke_device(device_id)`、`revoke_all_devices()`。
2. **独立无头 CLI（`braid-server`）**：
   - `braid-server serve [--bind tailscale|loopback|<ip>] [--port 7433] [--data-dir <dir>] [--host-name <name>] [--allow-lan] [--mock] [--pair-on-start]`：
     - 默认加载共享 `data_dir` 的 `Store` 与全部已启用 Provider（`agy`、`codex`、`claude`、`opencode`、`pi`、SSH 远端 Provider、自定义 ACP Provider），启动时调用 `core.recover_interrupted_tasks()`；传 `--mock` 时仅注册 `MockProvider` 供零依赖联调；
     - 启动后打印监听 URL 与状态；若传入 `--pair-on-start` 或当前零配对设备，自动签发一次性配对码并清晰打印配对码与 `braid://pair?...` URI；
     - 捕获 `Ctrl+C` 优雅关闭网关与 `core.shutdown()`。
   - `braid-server pair [--data-dir <dir>] [--url <base-url>] [--ttl 300] [--json]`：生成一次性配对码写入 `remote-gateway.json` 的哈希列表并输出配对码与 `braid://pair?...` URI（支持 `--json` 输出）。
   - `braid-server devices list [--data-dir <dir>] [--json]`、`braid-server devices revoke <device-id>`、`braid-server devices revoke-all`。

## 验收标准

1. **单元与集成测试（`crates/braid-server`）**：
   - `tailscale` 单测：CGNAT `100.64.0.0/10` 边界（`100.64.0.1`、`100.127.255.254` 真；`100.63.255.255`、`100.128.0.1`、`192.168.1.1`、`0.0.0.0` 假）、`tailscale ip -4` 解析、无 Tailscale 安全回退 `127.0.0.1` 与拒绝 `0.0.0.0`。
   - `pairing` / `auth` / `state_store` 单测：配对码单次有效（重复/并发兑换必拒绝）、TTL 过期失效、URI 编解码、磁盘文件零明文 Token/配对码验证、失败限流 `429`、撤销跨实例热重载生效。
   - 端到端 HTTP + 真实 WebSocket（回环 `127.0.0.1:0` + `MockProvider`）集成测试：
     - 未鉴权 `/api/v1/health` 通过、业务路由 `401`、URL `?token=` 被拒绝；
     - `POST /api/v1/pair/exchange` → `GET /api/v1/me` → `GET /api/v1/providers` / `workspaces` → `POST /api/v1/tasks` → `GET /api/v1/tasks/{id}/events?afterSeq=...&limit=...`（验证分页 `hasMore` 与 `lastSeq`）→ `POST /prompt` → 审批 `GET /approvals/pending` + `POST /respond` → `GET /diff` / `search`；
     - WS Header 鉴权与首帧 `auth` 鉴权均通过，收到 `hello` + 实时 `taskEvent` / `taskUpdated`；`subscribe` 过滤生效；`ping`→`pong`；撤销设备后 WS 收到关闭帧 `4401` 且后续 HTTP 返回 `401`；
     - 独立 CLI `braid-server pair --json` 与 `devices list/revoke` 冒烟测试通过。
2. **全量门禁**：
   - 运行 `pnpm check` 全绿（含 `cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`、`pnpm build --debug` 等全部检查）；
   - 写完 `docs/handoff/WP-87.md`（列出新增依赖、验收证据、CLI 使用示例与给 WP-88 的内嵌接口摘要）。
