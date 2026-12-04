# braid-provider-agy

Antigravity CLI (`agy`) 适配器，基于 `braid-acp` 的 `AcpProvider<AgyFlavor>` 实现 `braid-core::provider::Provider`。

已核实版本：`agy 1.5.24`（Windows，`%LOCALAPPDATA%\agy\bin\agy.exe`）。

## 可执行文件发现与 `probe()`

`agy acp` 的 `initialize` 响应为纯静态返回，不检查登录态，因此 `AgyFlavor::probe` 按以下顺序检测：

1. **查找可执行文件**：
   - 若 `AgyConfig::executable` 已配置：带路径分隔符或绝对路径时直接校验该文件是否存在（不存在即返回 `NotInstalled`，不回退到 `PATH`）；仅传命令名时在 `PATH` 中查找。
   - 未配置时先查 `PATH`（Windows 按 `.exe` → `.cmd` → `.bat` 顺序优先），未命中则回退平台默认安装路径（Windows：`%LOCALAPPDATA%\agy\bin\agy.exe`；Unix：`~/.local/bin/agy`、`/usr/local/bin/agy`、`/opt/homebrew/bin/agy`）。
   - 未找到返回 `ProviderStatus::NotInstalled`，并附带安装指引。
2. **版本检测**：执行 `agy --version`（Windows 加 `CREATE_NO_WINDOW`，并剥离宿主 `AGY_*`/`ANTIGRAVITY_*`/`JETSKI_*` 环境变量）。
3. **登录态检测与模型预热**：执行 `agy models`（进度文本 `Fetching available models...` 走 stderr，纯净 TSV `<id>\t<显示名>` 走 stdout）。
   - 退出码为 0 且解析到至少 1 个模型：判定 `ProviderStatus::Ready`，同时将解析结果缓存在内存中供 `list_models()` 复用。
   - 失败或返回空列表时，依据 stderr/stdout 关键字（含 `You are not logged into Antigravity.`、`Auth mode is unspecified`、`error getting token source`、`unauthenticated` 等）与退出码判定 `NotLoggedIn` 或 `Error`，修复指引提示用户在终端运行 `agy` 或 `agy acp --login`。

> 注：Windows 端 `agy` 凭据存放在系统凭据管理器（keyring），不随 `--app-data-dir` 或 `--gemini-dir` 隔离，真实未登录态的精确 stderr 文案仍需在干净未登录环境补测固化。

## 模型族聚合与 ID 规则

`agy models` 输出平铺列表，既有带思考强度后缀的模型，也有无后缀模型（如 `gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator`、`gemini-pro-orchestrator-argon`）。

- 识别的强度后缀：`-low`、`-medium`、`-high`、`-xhigh`、`-max`（对应 `Effort::Low/Medium/High/XHigh/Max`）。
- 聚合规则（`models::parse_models_tsv`）：
  - 剥离尾部强度后缀得到模型族 ID（与 `session/new` 返回的 `configOptions[category="model"]` 选项值一致），剥离显示名尾部 ` (Low)` / ` (Medium)` / ` (High)` / ` (XHigh)` / ` (Extra)` / ` (Max)`。
  - 同一模型族合并为一个 `ModelInfo`，保持首次出现顺序，`efforts` 按 `Low → Medium → High → XHigh → Max` 升序排列。
  - 无强度后缀的模型保持独立条目，`efforts` 为空，显示名原样保留。
  - 首个模型族标记 `is_default: true`（与 `agy` 默认选中 `gemini-4-neon` 一致）。
- ID 拼接与拆分：
  - `split_model_and_effort("gemini-4-hydrogen-low")` → `("gemini-4-hydrogen", Some(Effort::Low))`
  - `split_model_and_effort("gemini-pro-orchestrator-neon")` → `("gemini-pro-orchestrator-neon", None)`
  - `format_model_with_effort("gemini-4-hydrogen", Some(&Effort::Low))` → `"gemini-4-hydrogen-low"`

## 进程启动与 ADR-001 进程池

`AgyFlavor::launch` 只包含进程级参数，保证相同启动配置的任务共享同一个 `agy acp` 进程：

- 固定子命令：`acp`。
- `ApprovalPolicy::FullAuto` 追加 `--dangerously-skip-permissions`，自然生成独立进程池签名，与 `Ask`/`AutoEdit` 隔离在不同进程中。
- `--log-file` 默认指向 Braid 日志目录（Windows `%APPDATA%\Braid\logs\agy-acp-{profile}.log`，可通过 `AgyConfig::with_log_dir` 覆盖），并在启动前自动创建父目录（避免 `agy` 将 glog 全部打印到 stderr）。文件名仅依赖进程级参数，不包含 `task_id`，保证共享进程池命中。
- **禁止**传入 `--model`、`--mode`、`--effort`（`agy acp` 会直接报错退出码 1），也**禁止**向 `--app-data-dir` 传入绝对路径（会触发 `-32603 must not be absolute`）。
- `AgyFlavor::env_remove` 自动剥离宿主环境变量中所有 `AGY_*`、`ANTIGRAVITY_*`、`JETSKI_*` 前缀变量（大小写不敏感），避免在 Antigravity 终端内运行 Braid 时污染子进程。

## 会话配置与审批策略映射

`configure_session` 在 `session/new`、`session/resume`、`session/load` 后统一执行（跨进程恢复时 `agy` 会将模型与模式重置为默认值，因此恢复后始终重放配置）：

1. **模型**：优先 `session/set_config_option("model", <family_id>)`，失败时回退 `session/set_model(<raw_model>)`。
2. **思考强度**：优先取 `spec.effort`，缺失时取 `spec.model` 中自带的强度后缀，通过 `session/set_config_option("thought_level", "low"|"medium"|"high"|"xhigh"|"max")` 设置。
3. **审批策略与模式**：
   | Braid `ApprovalPolicy` | 进程参数 | 会话模式 | 说明 |
   |---|---|---|---|
   | `Ask` | 无 | `spec.mode` 或 `default` | `default` 模式下工作区内编辑默认不弹审批，执行命令弹审批（仅 `allow_once`/`reject_once`） |
   | `AutoEdit` | 无 | `accept-edits`（若显式指定 `plan` 则保持 `plan`） | 通过 `session/set_config_option("mode", ...)` 设置，失败回退 `session/set_mode` |
   | `FullAuto` | `--dangerously-skip-permissions` | `spec.mode` 或 `default` | 落在独立进程，完全跳过审批 |
4. **降级策略**：上述任意配置项设置失败时，通过 `conn.emit_notice(Warning, ...)` 发出提示，不中断会话启动。
5. **运行期切换**：`set_model` 同时支持模型族 ID（如 `gemini-4-carbon`）与带强度后缀的平铺 ID（如 `gemini-4-carbon-low`，一次调用先后设置 `model` 与 `thought_level`）。

## 厂商扩展映射（`extra_mapping`）

`agy` 不推送标准 `sessionUpdate: "plan"`，而是通过 `tool_call`（`name == "update_steps"`）在 `rawInput.steps`（或 `args.steps`）中上报步骤列表。`AgyFlavor::extra_mapping` 将 `tool_call` 中的 `update_steps` 映射为 `TaskEvent::PlanUpdated`（`in_progress` → `InProgress`，`completed`/`done` → `Completed`，其余 → `Pending`），并忽略同工具的 `tool_call_update` 避免重复推送。

## 测试与录制

```powershell
# 离线单测与回放测试（无网络、无 agy 依赖，CI 运行）
cargo test -p braid-provider-agy

# 真机集成测试（临时 git 仓库、便宜模型 gemini-4-hydrogen-low、不登出账号）
cargo test -p braid-provider-agy -- --ignored --test-threads=1

# 重新录制 3 个真实 agy 场景到 fixtures/raw/agy-*.jsonl 与 fixtures/sessions/agy-*.jsonl
cargo run -p braid-provider-agy --example record
```
