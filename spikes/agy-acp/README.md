# agy ACP 侦察脚本（SP-01）

本目录存放用于 SP-01 调研的一次性 Node.js 脚本（零第三方依赖，需 Node.js >= 20，本机实测 v24.18.0），直接通过 stdio 与 `agy acp` 进行换行分隔 JSON-RPC 2.0 通信并录制原始报文。

## 安全与隔离约定
- 所有测试工作区均通过 `workspace.mjs` 在系统临时目录（`os.tmpdir()`）新建一次性 git 仓库，结束后自动删除，不会修改 Braid 仓库。
- 所有脚本均通过 `makeCleanEnv()` 剔除 `AGY_*` / `ANTIGRAVITY_*` / `JETSKI_*` 宿主环境变量，模拟桌面端独立启动。
- 不登出用户账号、不读取凭据文件；审批测试与未登录探测使用临时 `--gemini-dir` 目录隔离配置文件。
- 对话统一显式切换至低成本模型（`gemini-4-hydrogen-low` / `gemini-4-hydrogen-medium`）并使用简短提示词。

## 文件说明

| 文件 | 用途 |
|---|---|
| `acp-client.mjs` | 最小 ACP JSON-RPC 2.0 客户端，记录 `{"dir":"out\|in","ts":...,"msg":...}` 报文，支持入站请求处理与 Windows 进程树内存采集 |
| `workspace.mjs` | 在 `%TEMP%` 创建与清理一次性 git 仓库（含支持中文与空格路径的工厂函数） |
| `01-probe-and-auth.mjs` | 探测 `initialize`、`session/new`、`session/set_mode`、`session/set_model`、`session/set_config_option`、`session/load`（同进程与新进程）、CLI 非法参数，以及传绝对 `--app-data-dir` 的报错行为 |
| `01b-auth-and-resume.mjs` | 探测 `session/resume`（跨进程恢复且不回放历史）、`session/list`、`session/close`、无 `thought_level` 模型（`gemini-pro-orchestrator`）的 `configOptions` 动态变化 |
| `01c-clean-unauth.mjs` | 剔除宿主环境变量后，对比正常登录、空 `--gemini-dir`、空 `USERPROFILE` 下 `agy acp` / `agy models` / `agy usage --json` 行为 |
| `01d-unauth-scope.mjs` | 测试设置 `ANTIGRAVITY_CREDENTIAL_SCOPE` + `--log-file` 排查 Windows 凭据加载机制 |
| `01e-unauth-alt-appdata.mjs` | 测试非默认相对名 `--app-data-dir` 与 `--cli_dir_name` 是否隔离 keyring |
| `02-record-scenarios.mjs` | 录制 5 组核心交互原始报文到 `fixtures/raw/spike-agy-01..05-*.jsonl`（纯问答、读改文件、命令执行、取消、Plan 模式） |
| `02b-record-approval-clean.mjs` | 使用空 `--gemini-dir` 恢复出厂默认权限，录制完整命令审批（允许一次与拒绝一次）到 `fixtures/raw/spike-agy-03-approval.jsonl`，并验证 `--dangerously-skip-permissions` |
| `03-concurrency-mem-win.mjs` | 测量全生命周期进程树工作集内存（Q11）、单进程双会话并发与 `--process-per-session`（Q10）、Windows 中文与空格路径/UTF-8/stderr 并录制 `fixtures/raw/spike-agy-06-windows-cjk.jsonl`（Q12） |

## 运行方式

在仓库根目录执行：

```powershell
# 1. 握手、会话恢复与配置接口探测
node spikes/agy-acp/01-probe-and-auth.mjs
node spikes/agy-acp/01b-auth-and-resume.mjs

# 2. 录制原始报文到 fixtures/raw/spike-agy-*.jsonl
node spikes/agy-acp/02-record-scenarios.mjs
node spikes/agy-acp/02b-record-approval-clean.mjs

# 3. 并发、内存与 Windows 专项测试
node spikes/agy-acp/03-concurrency-mem-win.mjs
```

中间汇总 JSON 会输出到 `spikes/agy-acp/output/`（已由 `.gitignore` 忽略），原始报文写入 `fixtures/raw/spike-agy-*.jsonl`。
