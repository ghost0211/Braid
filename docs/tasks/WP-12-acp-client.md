# WP-12 通用 ACP 客户端

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W1 |
| 类型 | Rust |
| 依赖 | WP-01、SP-01 |
| 预估 | 2.5 会话·天 |
| 分支 | `wp/12-acp` |

## 目标
实现一个可复用的 ACP（Agent Client Protocol）客户端、共享进程池与通用 `AcpProvider`，agy、Claude 适配器、任意 ACP agent 只需提供启动配置即可接入。

## 必读
- [02-architecture.md 第 5 节](../02-architecture.md)，特别是 5.1 进程模型（共享进程池）。
- [research/agy-acp.md](../research/agy-acp.md) 与 `fixtures/raw/spike-agy-*.jsonl`：agy 的真实报文。规范与实测不一致时以实测为准，并在 handoff 中记录差异。

## 负责范围
- `crates/braid-acp/**`
- `crates/braid-core/src/process.rs`（子进程工具，供各 Provider 复用；同时在 `braid-core/src/lib.rs` 加一行 `pub mod process;`）

## 交付物
1. **选型**：评估官方 crate `agent-client-protocol`。重点核对它能否容忍 agy 的非标准内容：`tool_call` 顶层的 `name`/`args` 字段、`agentCapabilities` 中 `loadSession` 与 `load_session` 双命名、`usage_update`/`session_info_update`/`config_option_update` 等扩展变体。存在 `deny_unknown_fields` 一类问题就自写类型。结论写 handoff。
2. **process.rs**：`spawn_agent(cmd, args, cwd, env) -> AgentProcess`。Windows 下 `CREATE_NO_WINDOW`，加入 Job Object，Braid 退出或进程被回收时**整棵进程树**（conhost、用户配置的 MCP server 等）一起结束；stdout/stderr 异步读取，stderr 行写入 tracing。
3. **传输层**：换行分隔 JSON-RPC 2.0；请求 ID 关联与超时；**入站请求 ID 兼容字符串与整数**，入站与出站 ID 空间隔离；通知分发；agent 发来的 `session/request_permission` 交给上层；`fs/*`、`terminal/*` 不声明能力，收到时返回 method not found。
4. **原始日志**：所有收发报文以 `{"dir":"in|out","ts":...,"msg":...}` 写入日志。共享进程时，按 `sessionId` 分流写入各任务的 `SessionSpec.raw_log_path`，无 sessionId 的报文（initialize 等）写入进程级日志。
5. **进程池 `AcpProcessPool`**（ADR-001）：
   - 键为 `(provider, 启动签名)`，签名由 `AcpLaunch` 的程序、参数、环境变量计算；`processMode=perTask` 时签名附加 task_id。
   - 一个连接内多会话，`session/update` 按 `sessionId` 路由到对应会话的 `EventSink`。
   - `initialize` 每个进程只做一次，结果缓存。
   - 会话关闭调用 `session/close`；进程内无会话后空闲 60 秒退出。
   - 进程崩溃时通知该进程上全部会话，各自发出 `Error{recoverable:true}`。
6. **AcpMapper**（纯函数、重点单测）：`session/update` → `Vec<TaskEvent>`，按 02-architecture.md 5.2 映射，另外：
   - Windows 下 `locations`、`diff.path` 带前导斜杠 `/C:/...`，`session/list` 的 cwd 带 percent-encoding，统一规范化为本地路径。
   - `diff` 内容块是新旧全文（新建文件没有 `oldText`），自行生成 `unified_diff`（可用 `similar` crate），并过滤 workspace 以外的写入（如 agent 的 Artifact 目录）。
   - `tool_call` 初始状态即 `in_progress`，审批前会再变为 `pending`，状态映射不能假设 `pending` 只出现在首个事件。
   - `session_info_update` → `TitleSuggested`；`session/prompt` 响应中的 usage → `TurnCompleted.usage`；`usage_update`、`config_option_update` 识别后按 5.2 处理，不当作错误。
   - `available_commands_update` 高频重复推送，按内容去重后才产出 `CommandsAvailable`。
7. **AcpProvider**：
   ```rust
   pub struct AcpLaunch { pub program: PathBuf, pub args: Vec<String>, pub env: Vec<(String,String)> }
   #[async_trait]
   pub trait AcpFlavor: Send + Sync {
       fn id(&self) -> ProviderId;
       fn display_name(&self) -> &str;
       fn launch(&self, spec: &SessionSpec) -> AcpLaunch;     // 只包含进程级参数
       async fn probe(&self) -> ProviderInfo;
       async fn list_models(&self) -> Result<Vec<ModelInfo>>;
       /// 会话建立后应用模型、强度、模式（如 agy 用 session/set_config_option、session/set_mode）
       async fn configure_session(&self, conn: &AcpConnection, session_id: &str, spec: &SessionSpec) -> Result<()>;
       /// 可选：flavor 特有的 tool_call 额外映射（如 agy 的 update_steps → PlanUpdated）
       fn extra_mapping(&self, update: &serde_json::Value) -> Vec<TaskEvent> { vec![] }
   }
   pub struct AcpProvider<F: AcpFlavor> { flavor: F, pool: AcpProcessPool }
   impl<F: AcpFlavor> Provider for AcpProvider<F> { ... }
   ```
   - `start`：从池中取或建进程 → `session/new` → `configure_session` → 发出 `SessionStarted`。
   - `resume`：优先 `session/resume`（不回放历史），不支持时降级 `session/load`；随后重新 `configure_session`，因为跨进程恢复后模型、模式会回到默认值。
   - `prompt` 发送 `session/prompt`，响应返回时发出 `TurnCompleted`；`cancel` 发送 `session/cancel`；`shutdown` 发送 `session/close`。
8. **测试替身**：`tests/fake_agent/`，按脚本应答的假 ACP agent（test bin），支持多会话。另外用 `fixtures/raw/spike-agy-*.jsonl` 做 AcpMapper 回放测试。

## 验收标准
- [ ] AcpMapper 单测覆盖所有 session/update 类型；6 份 spike 报文回放无反序列化失败。
- [ ] 与假 agent 的集成测试：完整一轮对话、工具调用、审批往返、取消、进程崩溃。
- [ ] 进程池测试：同签名的 3 个会话共用 1 个进程且并行互不串台；不同签名分到不同进程；`perTask` 模式每会话一个进程；最后一个会话关闭后进程按时退出；崩溃时 3 个会话都收到错误。
- [ ] 原始日志按任务正确分流，可逐行解析。
- [ ] Windows 上不弹出控制台窗口；测试结束后无残留进程（含子进程树）。

## 交接
`docs/handoff/WP-12.md`：是否使用官方 crate、实现的 ACP 版本、与规范的差异、`AcpFlavor` 用法示例。
