# WP-141：主流 Agent 最新协议对齐（Claude 2.1.35x / Codex 0.180 / agy 1.6.3 / OpenCode 2.6 / Pi 1.11）

- **分支**：`wp/141-agent-protocol-alignment`
- **工作区**：`/home/chentao/projects/Braid-wp141`
- **契约版本**：**零契约变更**（纯 `crates/braid-provider-*` 与 `crates/braid-acp` Provider 层对齐升级，不改 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/**`；零 SQLite 迁移、零新增依赖）
- **并行隔离**：与 `WP-136`、`WP-137`、`WP-139` **100% 零文件交集**（仅改动 6 个 Provider/ACP crate 及本任务交接文档）。

---

## 1. 背景与目标

2026 年 12 月各大 Coding Agent CLI 均有重要协议与参数更新，经对比本机实装版本（`claude 2.1.357`、`codex 0.180.0`、`agy 1.6.3`、`pi 1.11.0`）与 `opencode 2.6.x` 上游变更，本工作包一次性补齐 5 家内置 Agent 的最新原生能力与错误诊断，全部保持向后兼容旧版 CLI（绝不破坏未升级 CLI 的用户）：

### 1. Claude Code（`crates/braid-provider-claude` — 对齐 `2.1.35x`）
- **`--forward-subagent-text` 透传子代理流式思考与文本**：
  - 在 `stream-json` 启动参数探测/支持时启用 `--forward-subagent-text`（若遇到旧版 Claude CLI 报 unknown option `--forward-subagent-text`，需有自动回退重连或不携带该参数的兼容机制，或通过版本/help 探测按能力开启！）；
  - 在事件解析层完整解析透传的子代理文本与思考增量事件，映射到既有 `SubagentActivity` 活动流，大幅提升 Claude 子代理可见性。
- **启动级 `--effort <level>` 参数支持**：
  - 当会话启动时用户已指定思考档位（`low` / `medium` / `high` / `xhigh`/`max` 映射到 Claude 支持的档位），在确认 CLI 支持 `--effort` 时随启动参数透传，降低运行时控制请求被拒/降级概率，同时保留既有动态切换与诚实回馈机制。
- **原生 `--fork-session` 会话分叉**：
  - 实现 `fork_session()` 原生路径：使用 `--resume <session_id> --fork-session` 创建独立分叉会话并返回新 `external_session_id`（旧版 CLI 不支持时返回清晰结构化降级错误）。

### 2. Codex（`crates/braid-provider-codex` — 对齐 `0.180.0`）
- **同步 `0.180.0` Schema 快照**：
  - 若本机已安装 `codex 0.180.0`，同步更新 `crates/braid-provider-codex/schema/`（相比旧快照仅新增 `account/organizationMessages/dismiss` 与 `thread/sample/textDelta`，无破坏性变更）；
- **新通知与评审增强**：
  - 在服务端通知分发器中优雅处理 `thread/sample/textDelta`（不产生无意义未知事件 warning 刷屏）；
  - 当发起代码审阅且用户指定思考强度时，在协议支持的情况下安全透传 `effort` 参数给审阅请求（旧版不支持参数时优雅忽略或回退）。

### 3. Antigravity（`crates/braid-provider-agy` — 对齐 `1.6.3`）
- **`agy models` 网络/代理超时错误精准归类（`probe.rs`）**：
  - 修复 `classify_models_failure`：当 `agy models` 输出包含 `timed out waiting for available models`、`timed out`、`deadline exceeded`、`connection refused`、`eof` 等网络/代理超时特征时，返回明确的网络与代理节点排查提示（例如「执行 `agy models` 超时：请检查网络、代理节点地区（如美/日/新/台）或 TUN/代理端口配置后重试」），**不再误导拼接「如尚未登录，请运行 `agy` 登录」**；
  - 保留真实未登录错误（`AUTH_ERROR_PATTERNS` 与 exit 0 空列表）仍归类为 `ProviderStatus::NotLoggedIn`。
- **1.6.x ACP 跨端会话 `-32002` 与新标志兼容**：
  - 当 `session/load` 或 `session/resume` 收到 `agy 1.6.x` 新增的跨端会话错误码 `-32002` 时，映射为清晰可读的中文/双语用户提示（说明该会话来自其他端如桌面端，建议重新新建或使用对应 `--app-data-dir` 导入），而非暴露生硬原始 JSON-RPC 错误；
  - 确认启动参数构造允许安全透传 `--add-dir` 与 `--sandbox`（不误剥离、正确参与 `PoolKey` 签名隔离）。

### 4. OpenCode & 通用 ACP（`crates/braid-provider-opencode` & `crates/braid-acp` — 对齐 `2.6.x`）
- **识别 OpenCode ACP `-32003` 配额耗尽错误码**：
  - 在 `braid-acp` 错误映射与 `braid-provider-opencode` 中识别 JSON-RPC 错误码 `-32003`（quota exhausted），将其映射为统一的限额错误码/清晰可读提示（如包含 `quota` / 额度耗尽语义，便于上层与后续 WP-138「额度耗尽一键转交」直接联动）。

### 5. Pi Agent（`crates/braid-provider-pi` — 对齐 `1.11.0`）
- **原生 `--fork <path|id>` 会话分叉**：
  - 在 `braid-provider-pi` 中支持利用 `pi --fork <session>` 或对应 RPC 分叉命令进行原生会话分叉（支持本地与 SSH 远端，并做路径/参数安全引用）；
- **`excludeFromContext` 兼容**：
  - 工具结果解析层优雅识别并兼容 `excludeFromContext: true` 字段，不因新增字段触发反序列化失败，并可在工具摘要中保留标记或干净忽略。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `crates/braid-provider-claude/**`
- `crates/braid-provider-codex/**`
- `crates/braid-provider-agy/**`
- `crates/braid-provider-opencode/**`
- `crates/braid-provider-pi/**`
- `crates/braid-acp/**`
- `docs/handoff/WP-141.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`crates/braid-store/**`、`crates/braid-git/**`、`crates/braid-core/**`
- `apps/desktop/**`、`.github/**`、`marketplace/**`、`scripts/**`

---

## 3. 验收标准

1. **全离线 Rust 单测覆盖（绝不依赖真实外网或真实登录凭据；真机冒烟标 `#[ignore]`）**：
   - `braid-provider-claude`：验证 `--forward-subagent-text` 能力门控与子代理流式事件解析、`--effort` 启动参数与旧版 CLI 兼容回退、以及 `--fork-session` 命令构造与响应解析；
   - `braid-provider-codex`：验证 `thread/sample/textDelta` 通知安全处理、0.180.0 schema 校验与审阅 effort 参数透传；
   - `braid-provider-agy`：验证 `timed out waiting for available models` 被归类为 `ProviderStatus::Error` 且文案提示检查网络/代理节点而非登录、`-32002` 跨端会话友好错误映射、`--add-dir` / `--sandbox` 参与进程池隔离；
   - `braid-acp` & `braid-provider-opencode`：验证 `-32003` 被识别为限额/配额耗尽结构化错误；
   - `braid-provider-pi`：验证 `--fork` 分叉构造与 `excludeFromContext` 载荷解析不崩溃。
2. **全量门禁与交接**：
   - 运行完整 `pnpm check` 全绿（含 `cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace`），编写 `docs/handoff/WP-141.md`，在本分支提交，不推送、不合并 `main`。
