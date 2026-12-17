# Braid 远控网关协议契约（remote-gateway-v1）

> 状态：**冻结（v1.0）** · 日期：2026-12-10  
> 适用范围：PC 端远控网关 `crates/braid-server`（WP-87 / WP-88）、原生 Android 客户端 `apps/android/`（WP-89）及后续原生 iOS 客户端。  
> 约束：本文是桌面服务端与移动端并行开发的共同线协议契约。字段命名、路由、错误码与事件帧格式在 v1 内仅允许向后兼容追加，破坏性变更需升级至 `v2`。

---

## 1. 设计目标与安全边界

1. **全部状态留守桌面**：SQLite 数据库（`braid.db`）、Git Worktree、Agent 子进程池、审批队列与定时调度全部运行在 PC 端 `BraidCore` 中；移动端作为轻客户端通过 HTTP + WebSocket 远程读写与订阅。
2. **默认仅限私有网络**：
   - `braid-server` 默认优先绑定检测到的本机 Tailscale IPv4 虚拟网卡地址（CGNAT 网段 `100.64.0.0/10`），未检测到 Tailscale 时回退至 `127.0.0.1`；
   - **默认严禁绑定 `0.0.0.0` 或公网地址**（除非命令行显式传入危险参数 `--allow-lan` 或在配置中显式指定并二次确认）；
   - 传输加密依托 Tailscale WireGuard 点对点隧道（常规直连 `http://100.x.y.z:7433` / `ws://100.x.y.z:7433`），同时完整兼容 `https://` / `wss://`（如 `tailscale serve` 或 MagicDNS 反向代理）。
3. **默认端口**：`7433`（TCP，可在配置与 CLI `--port` 中覆盖）。
4. **严禁暴露外部 Agent 凭据**：网关不提供任何读取宿主机环境变量、Agent 凭据文件或任意目录文件的接口；所有文件预览必须经由 `BraidCore::file_read` 受任务工作区路径沙箱约束。

---

## 2. 配对、鉴权与设备生命周期

### 2.1 一次性配对码与二维码 URI

宿主机（桌面端设置页或 `braid-server pair`）按需签发一个一次性短效配对会话：
- **有效期**：默认 `300` 秒（5 分钟），可配置范围 `60..900` 秒。
- **配对码格式**：服务端使用密码学安全随机数（CSPRNG）生成至少 128-bit 熵的 URL 安全随机串（推荐 Base32/Base64URL，无歧义字符或分段格式如 `ABCD-EFGH-JKLM-NPQR`）；服务端仅存于内存，不落盘，兑换一次或过期后立即作废。
- **二维码 URI 格式**：
  ```text
  braid://pair?v=1&url=<percent-encoded-base-url>&code=<pairing-code>&host=<percent-encoded-host-name>
  ```
  示例：
  ```text
  braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=7K9M-2P4X-8Q3R-5T6W&host=Workstation-Win11
  ```
  - `v`：固定 `"1"`。
  - `url`：网关基础地址（无末尾 `/`），支持 `http://` 与 `https://`。
  - `code`：一次性配对码（去除首尾空白，允许忽略连字符大小写由客户端原样提交即可）。
  - `host`：宿主机展示名（可选，供移动端展示确认）。

### 2.2 兑换设备令牌

`POST /api/v1/pair/exchange`（无需 `Authorization` 头，需做简单限流，例如单 IP 每分钟最多 10 次失败尝试返回 `429 rate_limited`）

请求体：
```json
{
  "code": "7K9M-2P4X-8Q3R-5T6W",
  "deviceName": "Pixel 9 Pro",
  "platform": "android",
  "appVersion": "0.4.0"
}
```
- `code`：必填，非空字符串。
- `deviceName`：必填，1..64 字符。
- `platform`：枚举字符串，`"android" | "ios" | "desktop" | "other"`。
- `appVersion`：可选字符串。
- `clientId`：可选字符串（v1.27 兼容追加，最大 128 字符，供客户端持久化稳定设备标识）。重新扫码配对时，服务端优先按 `(platform, clientId)` 匹配已有设备记录，未提供 `clientId` 时按 `(platform, deviceName)`（忽略大小写）复用已有记录，轮换 `tokenHash`、踢断旧 WS 连接并清理同设备遗留重复记录。

响应 `200 OK`：
```json
{
  "deviceId": "01JXXXXXXXXXXXXXXXXXXXXXXX",
  "accessToken": "brd_live_<43-char-base64url>",
  "hostName": "Workstation-Win11",
  "serverVersion": "0.2.1",
  "protocolVersion": "1"
}
```
- `accessToken`：至少 256-bit CSPRNG 熵的不透明令牌，仅本次响应返回明文。
- 服务端仅持久化 `SHA-256(accessToken)`（十六进制小写）与设备元数据（`deviceId`、`deviceName`、`platform`、`appVersion`、`createdAt`、`lastSeenAt`、`revokedAt`），校验时采用常量时间比较。
- 移动端必须使用系统安全存储（Android `EncryptedSharedPreferences` / Keystore）保存 `accessToken`，严禁打印至日志。

### 2.3 请求鉴权与设备撤销

- **HTTP 鉴权**：除 `GET /api/v1/health` 与 `POST /api/v1/pair/exchange` 外，所有 `/api/v1/*` 路由必须携带：
  ```http
  Authorization: Bearer <accessToken>
  ```
  缺失、格式错误、未知或已撤销的令牌一律返回 `401 Unauthorized`：
  ```json
  { "code": "unauthorized", "message": "Invalid or revoked access token" }
  ```
- **WebSocket 鉴权**（`/ws/v1/events`）：
  1. **首选**：握手 HTTP 请求携带 `Authorization: Bearer <accessToken>`；校验通过后服务端直接发送 `hello` 帧。
  2. **兼容回退**（针对无法自定义握手头的环境）：允许建立连接后在 **5 秒内**发送首条鉴权帧 `{ "type": "auth", "token": "<accessToken>" }`，校验通过后服务端发送 `hello` 帧；超时或失败以关闭码 `4401` 断开。
  3. **严禁通过 URL query 参数（如 `?token=...`）传递永久令牌**。
- **撤销生效**：宿主机撤销某设备（或移动端调用 `POST /api/v1/devices/self/revoke`）后，服务端立即拒绝其后续 HTTP 请求（`401`），并向该设备当前活跃的 WebSocket 连接发送关闭帧 `4401` 强制断开。

---

## 3. 通用编码与错误约定

### 3.1 JSON 线格式（100% 复用 `braid-protocol`）

- 字段名统一 `camelCase`，时间戳统一为 UTC 毫秒整数（`i64` / `Long`）。
- 请求/响应 `Content-Type` 为 `application/json; charset=utf-8`。
- `Task` 在网关 JSON 中等价于 `braid_protocol::TaskSnapshot`（平铺 `Task` 全部字段，额外包含可选 `lastActivity?: string | null`）。
- **判别枚举格式严格与 `crates/braid-protocol` Serde 定义一致**：
  1. `TaskEvent` 使用**内部标签** `"type"`（`camelCase`）：
     - `{"type":"turnStarted","turnId":"...","content":[...]}`
     - `{"type":"messageDelta","itemId":"...","text":"..."}`
     - `{"type":"messageDone","itemId":"..."}`
     - `{"type":"reasoningDelta","itemId":"...","text":"..."}`
     - `{"type":"reasoningDone","itemId":"...","durationMs":1200}`
     - `{"type":"toolCallStarted","itemId":"...","kind":"execute","title":"...","input":{...},"locations":[]}`
     - `{"type":"toolCallUpdated","itemId":"...","status":"completed","title":null,"output":{"terminal":{"output":"...","exitCode":0}},"locations":null}`
     - `{"type":"fileChanged","itemId":"...","path":"src/main.rs","change":"modified","unifiedDiff":"..."}`
     - `{"type":"planUpdated","entries":[{"content":"...","status":"inProgress","priority":null}]}`
     - `{"type":"permissionRequested","requestId":"...","itemId":"...","title":"...","detail":"...","options":[{"id":"allow","label":"允许一次","kind":"allowOnce"}]}`
     - `{"type":"permissionResolved","requestId":"...","optionId":"allow","byPolicy":false}`
     - `{"type":"turnCompleted","turnId":"...","stopReason":"endTurn","usage":{"input":1200,"output":300,"cached":800,"reasoning":null},"durationMs":3400}`
     - `{"type":"contextUpdated","usedTokens":12000,"contextWindow":512000,"instructionsTokens":null,"lastUsage":null}`
     - `{"type":"error","message":"...","recoverable":true,"raw":null}`
     - `{"type":"notice","level":"info","message":"..."}`
     - 前向兼容扩展事件（WP-90 引入后透传）：`questionRequested`、`questionResolved` 等；**移动端反序列化 `TaskEvent` 时必须将未知 `type` 映射为 `UnknownEvent` 优雅忽略，严禁崩溃**。
  2. `ContentBlock`、`ToolOutput`、`FileChangeKind` 使用**外部标签**（`camelCase`）：
     - `ContentBlock`：
       - `{"text":{"text":"你好"}}`
       - `{"image":{"mimeType":"image/png","dataBase64":"..."}}`
       - `{"fileRef":{"path":"src/App.tsx","range":[10,25]}}`（`range` 可为 `null`）
     - `ToolOutput`：
       - `{"text":{"text":"..."}}`
       - `{"terminal":{"output":"...","exitCode":0}}`
       - `{"diff":{"path":"...","unifiedDiff":"..."}}`
     - `FileChangeKind`：
       - `"added"` / `"modified"` / `"deleted"` / `{"renamed":{"from":"old.rs"}}`
  3. 枚举值示例：
     - `TaskStatus`: `"idle" | "starting" | "running" | "awaitingApproval" | "failed" | "cancelled" | "disconnected"`
     - `ApprovalPolicy`: `"ask" | "autoEdit" | "fullAuto"`
     - `Effort`: `"low" | "medium" | "high" | "xHigh" | "max"`
     - `ProviderStatus`: `"notInstalled" | "notLoggedIn" | "ready" | "error" | "checking"`
     - `PermissionKind`: `"allowOnce" | "allowAlways" | "rejectOnce" | "rejectAlways"`
     - `StopReason`: `"endTurn" | "cancelled" | "maxTokens" | "refusal" | "error"`

### 3.2 统一错误响应

所有非 2xx 响应均返回：
```json
{
  "code": "not_found",
  "message": "Task '01J...' does not exist"
}
```

| HTTP 状态码 | `code` | 说明 |
|---|---|---|
| `400` | `invalid_input` / `invalid_path` | 参数校验失败、非法路径、请求体格式错误 |
| `401` | `unauthorized` | 缺少/无效/已撤销 Bearer Token，或配对码无效/过期 |
| `403` | `forbidden` | 禁止的操作 |
| `404` | `not_found` | 任务、工作区、审批请求或文件不存在 |
| `409` | `conflict` | 任务正在运行中不可并发发送、审批已被处理等 |
| `429` | `rate_limited` | 配对尝试过于频繁 |
| `501` | `not_implemented` | 预留扩展端点尚未启用 |
| `503` | `provider_unavailable` | Provider 未安装、已禁用或会话断开不可用 |
| `500` | `internal` | 服务端内部错误 |

---

## 4. HTTP REST API 清单（`/api/v1`）

### 4.1 健康检查与配对

| 方法与路径 | 鉴权 | 请求 | 响应 |
|---|---|---|---|
| `GET /api/v1/health` | 无 | - | `200`: `{ "ok": true, "protocolVersion": "1", "serverVersion": string, "hostName": string, "requiresAuth": true }` |
| `POST /api/v1/pair/exchange` | 无 | `{ "code": string, "deviceName": string, "platform": string, "appVersion"?: string }` | `200`: `{ "deviceId": string, "accessToken": string, "hostName": string, "serverVersion": string, "protocolVersion": "1" }` |
| `GET /api/v1/me` | Bearer | - | `200`: `{ "deviceId": string, "deviceName": string, "platform": string, "hostName": string, "serverVersion": string, "protocolVersion": "1", "capabilities": string[] }` |
| `POST /api/v1/devices/self/revoke` | Bearer | - | `204 No Content`（撤销当前设备并断开其 WS） |

> `capabilities` 在 v1 初始包含 `["tasks", "approvals", "diff", "compare", "search", "ws_events"]`；后续上线交互式问卷路由时追加 `"questions"`，供移动端按能力显隐 UI。

### 4.2 Provider 与工作区

| 方法与路径 | 鉴权 | 查询/请求体 | 响应 |
|---|---|---|---|
| `GET /api/v1/providers` | Bearer | - | `200`: `ProviderInfo[]` |
| `POST /api/v1/providers/{providerId}/probe` | Bearer | - | `200`: `ProviderInfo` |
| `GET /api/v1/providers/{providerId}/models` | Bearer | `?fresh=true\|false`（默认 `false`） | `200`: `ModelInfo[]` |
| `GET /api/v1/workspaces` | Bearer | - | `200`: `Workspace[]` |
| `GET /api/v1/workspaces/{workspaceId}/branches` | Bearer | - | `200`: `GitBranchList` |

> 提示：`providerId` 可能含冒号（如 `ssh:ubuntu-dev:agy` 或 `acp:hermes`），客户端必须对路径段做标准 URL 编码（`%3A`），服务端按 Axum 路径解码还原。

### 4.3 任务与会话

| 方法与路径 | 鉴权 | 查询/请求体 | 响应 |
|---|---|---|---|
| `GET /api/v1/tasks` | Bearer | `?workspaceId=&provider=&status=&archived=&query=`（均可选；`archived` 为 `true\|false`） | `200`: `Task[]`（按 `updatedAt` 降序，含 `lastActivity`） |
| `POST /api/v1/tasks` | Bearer | `CreateTaskInput` | `201`: `Task` |
| `GET /api/v1/tasks/{taskId}` | Bearer | - | `200`: `Task` |
| `PATCH /api/v1/tasks/{taskId}` | Bearer | `TaskPatch` | `200`: `Task` |
| `DELETE /api/v1/tasks/{taskId}` | Bearer | - | `204 No Content` |
| `GET /api/v1/tasks/{taskId}/events` | Bearer | `?afterSeq=0&limit=500`（`limit` 默认 `500`，上限 `1000`） | `200`: `{ "events": TaskEventEnvelope[], "lastSeq": number, "hasMore": boolean }` |
| `POST /api/v1/tasks/{taskId}/prompt` | Bearer | `{ "content": ContentBlock[] }` | `200`: `{ "turnId": string }` |
| `POST /api/v1/tasks/{taskId}/cancel` | Bearer | - | `204 No Content` |
| `POST /api/v1/tasks/{taskId}/retry` | Bearer | - | `204 No Content` |
| `POST /api/v1/tasks/{taskId}/model` | Bearer | `{ "model": string }` | `204 No Content` |
| `POST /api/v1/tasks/{taskId}/mode` | Bearer | `{ "mode": string }` | `204 No Content` |
| `POST /api/v1/tasks/{taskId}/effort` | Bearer | `{ "effort": Effort \| null }` | `204 No Content` |

- `GET /api/v1/tasks/{taskId}/events` 分页约定：
  - 服务端按 `limit + 1` 查询 `store.events().list_after(task_id, after_seq, limit + 1)`；
  - 若多出 1 条则截断至 `limit` 并设 `hasMore = true`，否则 `hasMore = false`；
  - `lastSeq` 为当前任务最新序号（或本次返回最大 `seq` 与 `afterSeq` 的较大值）。
- `POST /api/v1/tasks/{taskId}/prompt` 请求体上限为 `16 MiB`（支持手机拍照/截屏以 Base64 图片块发送）。

### 4.4 审批与交互式问卷

| 方法与路径 | 鉴权 | 请求体 | 响应 |
|---|---|---|---|
| `GET /api/v1/approvals/pending` | Bearer | - | `200`: `PendingApproval[]` |
| `POST /api/v1/tasks/{taskId}/approvals/{requestId}/respond` | Bearer | `{ "optionId": string }` | `204 No Content` |
| `GET /api/v1/questions/pending`（预留） | Bearer | - | `200`: `PendingQuestion[]`（未实现时 `501`） |
| `POST /api/v1/tasks/{taskId}/questions/{requestId}/respond`（预留） | Bearer | `{ "answers": QuestionAnswer[], "dismissed"?: boolean }` | `204 No Content`（未实现时 `501`） |

### 4.5 Diff、文件预览、多 Agent 对比与搜索

| 方法与路径 | 鉴权 | 查询/请求体 | 响应 |
|---|---|---|---|
| `GET /api/v1/tasks/{taskId}/diff` | Bearer | - | `200`: `FileDiffSummary[]` |
| `GET /api/v1/tasks/{taskId}/diff/file` | Bearer | `?path=<relPath>&scope=task`（`scope` 默认 `"task"`，支持 `"turn:<turnId>"`） | `200`: `FileDiff` |
| `GET /api/v1/tasks/{taskId}/files/read` | Bearer | `?path=<relPath>` | `200`: `FileReadResult` |
| `GET /api/v1/comparisons` | Bearer | - | `200`: `Comparison[]` |
| `GET /api/v1/comparisons/{comparisonId}` | Bearer | - | `200`: `Comparison` |
| `POST /api/v1/comparisons` | Bearer | `CreateComparisonInput` | `201`: `Comparison` |
| `POST /api/v1/comparisons/{comparisonId}/adopt` | Bearer | `AdoptComparisonInput`（`comparisonId` 由路径或体一致） | `200`: `AdoptComparisonResult` |
| `POST /api/v1/comparisons/{comparisonId}/discard` | Bearer | `DiscardComparisonInput` | `200`: `AdoptComparisonResult` |
| `GET /api/v1/search` | Bearer | `?q=<query>&workspaceId=&limit=30` | `200`: `SearchHit[]` |

---

## 5. WebSocket 实时事件流（`GET /ws/v1/events`）

### 5.1 服务端下推帧（Server → Client）

所有文本帧均为 UTF-8 JSON，顶层以 `"type"` 判别：

```json
{ "type": "hello", "serverVersion": "0.2.1", "protocolVersion": "1", "hostName": "Workstation-Win11", "deviceId": "01J...", "serverTimeMs": 1796905000000 }
{ "type": "taskEvent", "envelope": { "taskId": "...", "seq": 42, "ts": 1796905000123, "turnId": "...", "event": { "type": "messageDelta", "itemId": "m1", "text": "hello" } } }
{ "type": "taskUpdated", "task": { "id": "...", "status": "running", "lastEventSeq": 42, "...": "..." } }
{ "type": "providerUpdated", "provider": { "id": "agy", "status": "ready", "...": "..." } }
{ "type": "notification", "notification": { "kind": "approval", "taskId": "...", "message": "..." } }
{ "type": "scheduleUpdated", "schedule": { "...": "..." } }
{ "type": "scheduleDeleted", "scheduleId": "..." }
{ "type": "lagged", "skipped": 128 }
{ "type": "pong", "ts": 1796905000000 }
```

### 5.2 客户端上行帧（Client → Server）

```json
{ "type": "auth", "token": "brd_live_..." }
{ "type": "ping", "ts": 1796905000000 }
{ "type": "subscribe", "taskIds": ["01J..."] }
```

- `subscribe.taskIds`：
  - 省略、未发 `subscribe` 或传入 `null`：接收全部任务的 `taskEvent`；
  - 传入字符串数组（允许空数组 `[]`）：仅转发所列任务的 `taskEvent`，以节省移动端后台流量；但 `taskUpdated`、`providerUpdated`、`notification` 与 `lagged` 始终全量转发，确保列表状态与审批提醒不漏。
- 心跳：建议移动端每 `25s` 发送一次 `ping`（或标准 WebSocket Ping）；服务端立即回复 `pong` 并更新该设备 `lastSeenAt`（限频持久化，避免高频写盘）。

### 5.3 断线重连与零丢数补齐协议

移动端在以下任一场景触发补齐：首次连接、切回前台、网络从 Wi-Fi/5G 切换、WS 重连成功、或收到 `{"type":"lagged"}`：
1. 并行刷新快照：`GET /api/v1/tasks` 与 `GET /api/v1/approvals/pending`。
2. 对当前打开的任务，读取本地已落盘/内存最大序号 `localLastSeq`，循环拉取：
   `GET /api/v1/tasks/{taskId}/events?afterSeq={localLastSeq}&limit=500`
   直到 `hasMore == false`。
3. 补齐期间经 WS 到达的实时 `taskEvent` 暂存或合并后，按 `envelope.seq` 严格去重并升序归约到对话状态，确保零丢帧、零乱序、零重复。
4. 断线重连退避策略：指数退避 `1s → 2s → 4s → 8s → 15s`（带 `±20%` 抖动，上限 `30s`），网络恢复事件立即重置退避并重连。

---

## 6. 宿主机持久化与运行形态约定（WP-87 / WP-88）

1. **双运行形态**：
   - **桌面端内嵌库（`braid_server::RemoteGateway`）**：接收 `Arc<BraidCore>` 与配置路径，由 Tauri 桌面端随主进程启动/停止（配合 Windows 托盘常驻 WP-54，窗口关闭缩入托盘后手机持续可用）；
   - **独立无头 CLI（`braid-server` 二进制）**：复用同一个 `data_dir`（默认与桌面端一致的 `DataPaths::resolve()`，支持 `--data-dir` 覆盖）独立初始化 `BraidCore` 与全部已配置 Provider 并常驻监听，支持在无 GUI 环境或命令行单独运行。
2. **宿主机状态文件**：`<data_dir>/remote-gateway.json`（不改 SQLite 表结构，零迁移），包含：
   - `enabled: bool`（桌面端默认 `false`，独立 CLI `serve` 显式启动）
   - `bindMode: "tailscale" | "loopback" | "custom"`（默认 `"tailscale"`，无 Tailscale 网卡时自动安全回退 `127.0.0.1` 并在状态中标注）
   - `customBindIp: string | null`
   - `port: u16`（默认 `7433`）
   - `hostName: string | null`（缺省自动取本机主机名）
   - `devices: PairedDeviceRecord[]`（含 `id`、`name`、`platform`、`appVersion`、`tokenHash`、`createdAt`、`lastSeenAt`、`revokedAt`）
3. **跨平台单测与 Mock 模式**：
   - `braid-server serve --mock` 允许独立无头 CLI 仅挂载 `MockProvider`（用于无真实 Agent 的联调与 Android 真机冒烟）；
   - Android 客户端（WP-89）同时内置纯本地 `MockGatewayRepository`，即使无 PC 宿主在线也能完整体验任务列表、流式对话、审批卡片、Diff 审阅与新建任务。
