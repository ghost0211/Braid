# WP-12 通用 ACP 客户端

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W1 |
| 类型 | Rust |
| 依赖 | WP-01 |
| 预估 | 2 会话·天 |
| 分支 | `wp/12-acp` |

## 目标
实现一个可复用的 ACP（Agent Client Protocol）客户端与通用 `AcpProvider`，agy、Claude 适配器、任意 ACP agent 只需提供启动配置即可接入。

## 负责范围
- `crates/braid-acp/**`
- `crates/braid-core/src/process.rs`（子进程工具，供各 Provider 复用；同时在 `braid-core/src/lib.rs` 加一行 `pub mod process;`）

## 交付物
1. **调研**：评估官方 Rust crate `agent-client-protocol` 是否满足需求（client 侧、tokio 兼容、版本稳定性）。满足则使用，否则自写类型。结论写入 handoff。
2. **process.rs**：`spawn_agent(cmd, args, cwd, env) -> AgentProcess`，Windows 下 `CREATE_NO_WINDOW`，加入 Job Object（主进程退出时子进程一并结束）；stdout/stderr 异步读取；stderr 行写入 tracing。
3. **传输层**：换行分隔 JSON-RPC 2.0；请求 ID 关联与超时；通知分发；处理 agent 发来的请求（`session/request_permission` 交给上层；`fs/*`、`terminal/*` 因不声明能力，返回 method not found）。
4. **原始日志**：所有收发报文以 `{"dir":"in|out","ts":...,"msg":...}` 写入 `SessionSpec.raw_log_path`。
5. **AcpMapper**（纯函数、重点单测）：`session/update` → `Vec<TaskEvent>`，按 [02-architecture.md 5.2](../02-architecture.md) 映射；tool_call 的 diff 内容额外产出 `FileChanged`；工具 kind 映射到 `ToolKind`。
6. **AcpProvider**：
   ```rust
   pub struct AcpLaunch { pub program: PathBuf, pub args: Vec<String>, pub env: Vec<(String,String)> }
   pub trait AcpFlavor: Send + Sync {
       fn id(&self) -> ProviderId;
       fn display_name(&self) -> &str;
       fn launch(&self, spec: &SessionSpec) -> AcpLaunch;     // 依据审批策略、模型等拼参数
       async fn probe(&self) -> ProviderInfo;
       async fn list_models(&self) -> Result<Vec<ModelInfo>>;
   }
   pub struct AcpProvider<F: AcpFlavor> { flavor: F }
   impl<F: AcpFlavor> Provider for AcpProvider<F> { ... }
   ```
   流程：spawn → `initialize`（声明 client 能力为最小集）→ `session/new` 或 `session/load` → 发出 `SessionStarted`；`prompt` 发送 `session/prompt` 并在响应返回时发出 `TurnCompleted`；`cancel` 发送 `session/cancel`；进程退出时发出 `Error{recoverable:true}`。
7. **测试替身**：`tests/fake_agent/`，一个按脚本应答的假 ACP agent 可执行程序（test bin），用于集成测试。

## 验收标准
- [ ] AcpMapper 单测覆盖所有 session/update 类型。
- [ ] 与假 agent 的集成测试：完整一轮对话、工具调用、审批往返、取消、进程崩溃。
- [ ] 原始日志文件可逐行解析。
- [ ] 在 Windows 上运行时不弹出控制台窗口；结束测试后无残留子进程。

## 交接
`docs/handoff/WP-12.md`：是否使用官方 crate、实现的 ACP 版本、已知未支持的方法。
