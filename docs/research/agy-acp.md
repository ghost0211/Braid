# agy ACP 协议侦察报告（SP-01）

> 调研日期：2026-12-04  
> 环境：Windows，Node.js `v24.18.0`，`agy.exe` 位于 `%LOCALAPPDATA%\agy\bin\agy.exe`  
> 被测版本：初始 `1.5.23`，调研期间后台自动更新至 `1.5.24`（协议行为一致）  
> 录制脚本：`spikes/agy-acp/`  
> 原始报文：`fixtures/raw/spike-agy-*.jsonl`（共 6 份，逐行 JSON 可解析）

---

## 一、原始报文样本索引

所有报文均在系统临时目录（`%TEMP%`）的一次性 git 仓库内录制，按行记录 `{"dir":"out|in","ts":<epoch_ms>,"msg":<json>}`，未触碰 Braid 仓库其他文件，未登出用户账号。

| 文件 | 场景 | 行数 | 覆盖要点 |
|---|---|---:|---|
| `fixtures/raw/spike-agy-01-qa.jsonl` | 纯问答 | 19 | `initialize`、`session/new`、`session/set_model`、`agent_message_chunk`、`usage_update`、`session_info_update`、`available_commands_update` |
| `fixtures/raw/spike-agy-02-file-edit.jsonl` | 读并修改文件 + 切换模式 | 39 | `read_file`/`edit_file`、`tool_call`/`tool_call_update`、`type:"diff"`、`session/set_mode(accept-edits)`、`current_mode_update`、`config_option_update` |
| `fixtures/raw/spike-agy-03-approval.jsonl` | 命令执行审批（允许一次 & 拒绝一次）+ 编辑检查 | 40 | 出厂默认配置下 `session/request_permission`（字符串 ID、`options`、`selected` 回复）、允许执行与拒绝后 `failed` 行为 |
| `fixtures/raw/spike-agy-04-cancel.jsonl` | 中途取消 | 17 | `agent_thought_chunk`、收到第 2 个 chunk 后发 `session/cancel`、`stopReason: "cancelled"` |
| `fixtures/raw/spike-agy-05-plan.jsonl` | Plan 模式与步骤工具 | 40 | `session/set_mode(plan)`、`agent_thought_chunk`、`update_steps` 工具调用、`write_file` 写 artifact（含新建文件无 `oldText` 的 `diff`） |
| `fixtures/raw/spike-agy-06-windows-cjk.jsonl` | Windows 中文与空格路径 | 38 | 中文空格目录与文件名读写编辑、命令输出中文与 emoji（UTF-8）、`locations`/`diff.path`/`session/list` 路径格式差异 |

---

## 二、12 个问题逐条结论与证据

### 问题 1：握手（`initialize`）

**结论**：
- `protocolVersion` 返回整数 `1`。
- `agentInfo` 返回 `{"name":"Antigravity ACP Server","version":"1.5.23"}`（更新后为 `"1.5.24"`）。
- `agentCapabilities` 同时输出 camelCase 与 snake_case 冗余字段：
  - `loadSession: true`（同时有 `load_session: true`）
  - `promptCapabilities`: `image: true`、`audio: false`、`embeddedContext: true`
  - `sessionCapabilities`（同时有 `session_capabilities`）：声明支持 `resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`
  - `auth`: `{"logout": {}}`
  - `_meta.antigravity`: `{"tier": true, "systemPrompt": {"append": true}}`
- `authMethods` 固定返回 4 项：`oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`。
- `initialize` 为纯静态响应（实测耗时 `0ms`–`1ms`），不会启动内置后端，也不检查当前是否已登录。

**证据**（摘自 `fixtures/raw/spike-agy-01-qa.jsonl` 第 1–2 行）：
```json
// out
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"braid-spike","version":"0.0.1"}}}

// in
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "agentCapabilities": {
      "loadSession": true,
      "load_session": true,
      "promptCapabilities": {
        "image": true,
        "audio": false,
        "embeddedContext": true
      },
      "sessionCapabilities": {
        "resume": {},
        "close": {},
        "load": {},
        "list": {},
        "additionalDirectories": {},
        "fork": {}
      },
      "session_capabilities": {
        "resume": {},
        "close": {},
        "load": {},
        "list": {},
        "additionalDirectories": {},
        "fork": {}
      },
      "auth": { "logout": {} },
      "_meta": {
        "antigravity": {
          "tier": true,
          "systemPrompt": { "append": true }
        }
      }
    },
    "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.24" },
    "authMethods": [
      { "id": "oauth-personal", "name": "Log in with Google", "description": "Log in with your Google account" },
      { "id": "oauth-business", "name": "Log in with Gemini Enterprise", "description": "Log in with your Gemini Enterprise account" },
      { "id": "gemini-api-key", "name": "Gemini API key", "description": "Use an API key with Gemini Developer API" },
      { "id": "agent-platform", "name": "Gemini Enterprise Agent Platform", "description": "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials" }
    ]
  }
}
```

---

### 问题 2：登录状态与未登录表现

**结论**：
- **未登录时的精确 RPC 错误码与 `agy models` 非零输出：未确认**（原因见下方隔离实验证据：在严格不登出用户账号、不触碰用户凭据的前提下，Windows 端 agy 将 OAuth token 存在系统凭据管理器 keyring 中，无法通过参数或目录隔离复现未登录态）。
- **已确认的关键事实**：
  1. `--app-data-dir` 要求传**相对路径**（相对于 `--gemini-dir`，默认 `antigravity-cli`）；传入绝对路径会在 `session/new` 时报错 `-32603`：`must not be absolute`。
  2. 即使同时剔除全部 `AGY_*` / `ANTIGRAVITY_*` / `JETSKI_*` 宿主环境变量，并将 `--gemini-dir`、非默认相对 `--app-data-dir`、`--cli_dir_name`、`USERPROFILE`、`HOME`、`APPDATA`、`LOCALAPPDATA` 与 `ANTIGRAVITY_CREDENTIAL_SCOPE` 全部指向空临时目录/虚拟值（此时 `session/list` 确实归零），`agy acp` 仍通过系统 `keyringAuth` 加载已有 token 完成认证。
  3. **`initialize` 不可用于检测登录状态**：它在后端启动前静态返回，始终列出 4 个 `authMethods`，无法区分已登录与未登录。
  4. 首次调用 `session/list` 或 `session/new` 时后端才启动；后端启动早期尚未加载 keyring 前的内部日志已暴露未登录内部报错文案：`error getting token source: You are not logged into Antigravity.` 与 `Auth mode is unspecified, skipping fetchAvailableModels and returning empty response`。
  5. `agy models`（stdout 为 `<id>\t<显示名>`，进度文字 `Fetching available models...` 走 stderr，实测已登录耗时约 `3.0–3.8s`）和 `agy usage --json`（实测约 `4.2–5.8s`）都会触发后端认证与远端拉取。
  6. `agy acp --help` 提供专用终端登录参数：`--login`（`Log in with Google interactively, then exit (ACP terminal auth)`），适合作为 Braid 未登录时的修复指引命令。

**证据**：
1. `--app-data-dir` 传入绝对路径时 `session/new` 报错（`01-probe-and-auth.mjs`）：
```json
{
  "code": -32603,
  "message": "Failed to start Antigravity: language server failed to start: must not be absolute: C:\\Users\\chentao\\AppData\\Local\\Temp\\braid-spike-empty-appdata-9SBYOl"
}
```
2. 隔离目录与环境变量后 `--log-file` 实测日志（`01d-unauth-scope.mjs`，邮箱已脱敏）：
```text
I1204 14:05:32.055299  41 server.go:230] ACP Request received: initialize
I1204 14:05:32.055299  41 auth_handlers.go:64] Sending initialize response: ...
I1204 14:05:32.058013  42 server.go:230] ACP Request received: session/list
I1204 14:05:32.058013  42 boot.go:65] Booting backend (overlay=false)
I1204 14:05:32.079875  99 model_configs.go:239] Auth mode is unspecified, skipping fetchAvailableModels and returning empty response
W1204 14:05:32.079875  83 cache.go:269] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.
...
I1204 14:05:32.355923 223 keyring.go:64] keyringAuth: loaded token, expiry=... expired=false
I1204 14:05:32.356957  42 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)
I1204 14:05:32.356957  42 server_oauth.go:226] OAuth: authenticated successfully as <redacted>
```
3. `agy acp --help` 登录命令证据：
```text
  --login   Log in with Google interactively, then exit (ACP terminal auth)
```

**对 Braid `probe()` 的可行建议**：
- 先定位 `agy.exe` 并运行 `agy --version`；再执行 `agy models`（检查退出码非 0 或 stdout 无有效模型行，且顺便缓存模型列表）作为登录态探测，如未登录则提示用户运行 `agy acp --login` 或 `agy` 登录后重试；精确未登录错误字符串与 ACP `session/new` 错误码需在全新未登录机器或用户同意的测试账户中补测确认。

---

### 问题 3：会话（`session/new`、`session/load`、`session/resume`）

**结论**：
- `session/new` 接受 `{"cwd": "<dir>", "mcpServers": []}`，返回：
  - `sessionId`（UUID v4）
  - `models`：`currentModelId`（如 `"gemini-4-neon-high"`）与平铺的 `availableModels`（20 项，含思考强度后缀与无后缀的 Orchestrator 系列）
  - `modes`：`currentModeId`（`"default"`）与 4 项 `availableModes`（`default`、`accept-edits`、`auto`、`plan`）
  - `configOptions`：3 项结构化配置（`model`、`thought_level`、`mode`），已原生按模型族聚合
  - `_meta.antigravity.tier`：订阅等级信息
- `session/load`：**支持**（同进程与重启全新进程均实测成功）。返回与 `session/new` 相同结构的元数据，并在恢复期间**回放完整历史 `session/update`**（含 `user_message_chunk`、`agent_message_chunk`、`available_commands_update`、`usage_update`、`session_info_update`）。
- **`session/resume`（重要扩展发现）**：**支持**（`agentCapabilities.sessionCapabilities.resume` 声明）。实测重启全新进程调用 `session/resume` 后，**不回放历史对话 chunk**（仅推送 `available_commands_update` 和 `session_info_update`），且上下文完整保留（重启前提示记住暗号 `BANANA`，重启后 `session/resume` 提问准确答出 `BANANA`）。
- **跨进程恢复的配置回退陷阱**：在全新进程中调用 `session/load` 或 `session/resume` 时，返回的 `currentModelId` 和 `currentModeId` 均回退为默认值（`gemini-4-neon-high` / `default`），不会保留旧进程中通过 `set_model`/`set_mode` 修改过的值。Braid 恢复会话后必须主动重放 Task 持久化的模型、思考强度与模式设置。
- `session/list`（返回 `{sessions: [{sessionId, cwd, title, updatedAt}]}`）与 `session/close`（返回 `{}`）亦均实测可用。

**证据**：
1. `session/new` 响应精简片段（`fixtures/raw/spike-agy-01-qa.jsonl` 第 4 行）：
```json
{
  "sessionId": "85a40e78-0cd2-4a0b-833e-d8bbb87957a6",
  "models": {
    "currentModelId": "gemini-4-neon-high",
    "availableModels": [
      { "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" },
      { "modelId": "gemini-4-hydrogen-low", "name": "Gemini 4 Hydrogen (Low)" },
      { "modelId": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)" }
    ]
  },
  "modes": {
    "currentModeId": "default",
    "availableModes": [
      { "id": "default", "name": "Default", "description": "Ask before edits and commands, per your permission settings." },
      { "id": "accept-edits", "name": "Accept edits", "description": "Approve file edits in the workspace without asking." },
      { "id": "auto", "name": "Auto", "description": "Approve edits and safe commands; ask before irreversible actions." },
      { "id": "plan", "name": "Plan", "description": "Plan carefully before executing a task." }
    ]
  },
  "configOptions": [
    { "id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "gemini-4-neon", "options": ["...8 families..."] },
    { "id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select", "currentValue": "high", "options": [
      { "value": "low", "name": "Low" }, { "value": "medium", "name": "Medium" },
      { "value": "high", "name": "High" }, { "value": "xhigh", "name": "Extra" }
    ]},
    { "id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "default", "options": ["...4 modes..."] }
  ]
}
```
2. 新进程 `session/load` 回放历史通知（`01-probe-and-auth.mjs`）：
```json
[
  {"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Reply with exactly the word OK and nothing else."}},
  {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"OK"}},
  {"sessionUpdate":"available_commands_update","availableCommands":["..."]},
  {"sessionUpdate":"usage_update","used":14075,"size":1048576},
  {"sessionUpdate":"session_info_update","title":"Testing Instruction Compliance And Literal Responses"}
]
```
3. 新进程 `session/resume` 不回放历史但保留上下文（`01b-auth-and-resume.mjs`）：
```text
session/resume (fresh) OK! replayed notifications: [ 'available_commands_update', 'session_info_update' ]
prompt2AfterResume ("What was the code word?"): agent_message_chunk => "BANANA"
```

---

### 问题 4：模型、模式与思考强度在 ACP 下的设置方式

**结论**：
- **不可通过 `agy acp` 启动参数设置**：`agy acp --model`、`--mode`、`--effort` 均直接报错退出码 `1`（`Error: flags provided but not defined: -model / -mode / -effort`）。仅 `--dangerously-skip-permissions`、`--sandbox`、`--add-dir`、`--agent`、`--process-per-session`、`--log-file`、`--disable-telemetry` 可在启动参数传入。
- **通过 ACP 会话级 RPC 设置（两套并行且互通，均实测可用）**：
  1. **推荐优先：`session/set_config_option`**（标准 ACP config options，原生将模型族、思考强度、模式拆分为 3 个独立维度）：
     - `{"sessionId", "configId": "model", "value": "gemini-4-carbon"}`：返回刷新后的完整 `configOptions`，**并自动收窄 `thought_level` 的合法可选项**（如 `gemini-4-carbon` 不含 `xhigh`；切换至 `gemini-pro-orchestrator` 时 `thought_level` 项自动从 `configOptions` 中移除）。
     - `{"sessionId", "configId": "thought_level", "value": "low"}`
     - `{"sessionId", "configId": "mode", "value": "accept-edits"}`
  2. **兼容方法：`session/set_mode` 与 `session/set_model`**：
     - `session/set_mode` `{"sessionId", "modeId": "accept-edits"}` → 返回 `{}`，随后推送 `current_mode_update` 与 `config_option_update`。
     - `session/set_model` `{"sessionId", "modelId": "gemini-4-hydrogen-low"}` → 接受带思考强度后缀的完整平铺 ID，返回 `{}`，随后推送 `config_option_update`（同步更新 `model` 与 `thought_level`）。

**证据**：
1. CLI 拒绝 `--model`/`--mode`/`--effort`（`01-probe-and-auth.mjs`）：
```text
agy acp --model gemini-4-hydrogen-low  => exit 1, stderr: Error: flags provided but not defined: -model
agy acp --mode accept-edits            => exit 1, stderr: Error: flags provided but not defined: -mode
agy acp --effort low                   => exit 1, stderr: Error: flags provided but not defined: -effort
```
2. `session/set_config_option` 动态联动证据（`01-probe-and-auth.mjs` 与 `01b-auth-and-resume.mjs`）：
```text
session/set_mode (accept-edits) OK: {}
session/set_model (gemini-4-hydrogen-low) OK: {}
session/set_config_option (model=gemini-4-carbon) OK => thought_level options narrowed to [low, medium, high]
session/set_config_option (model=gemini-pro-orchestrator) OK => configOptions ids: ['model=gemini-pro-orchestrator(8)', 'mode=default(4)'] (thought_level removed)
```

---

### 问题 5：`session/update` 实际出现的类型与字段样例

**结论**：本次实测共观测到 **10 种** `sessionUpdate` 类型，其中包括标准类型与 3 种扩展类型；**未观测到 `plan` 类型**。

| `sessionUpdate` | 是否实测出现 | 备注 |
|---|---|---|
| `agent_message_chunk` | 是 | 标准流式正文块，`content: {type:"text", text}` |
| `agent_thought_chunk` | 是 | 标准思考块，`content: {type:"text", text}`（复杂步骤/推理时出现，如 S4、S5） |
| `user_message_chunk` | 是 | 仅在 `session/load` 回放历史时出现 |
| `tool_call` | 是 | 标准字段外**附带非标准顶层字段 `name` 和 `args`** |
| `tool_call_update` | 是 | 同上附带 `name` 和 `args`；`content` 含 `type:"content"` 或 `type:"diff"` |
| `available_commands_update` | 是 | 包含内置命令与全部本地 skills（无 `input_hint`）；**同一会话内会重复推送多次**（实测多达 7 次） |
| `current_mode_update` | 是 | `currentModeId`，调用 `session/set_mode` 时触发 |
| `config_option_update` | 是（ACP 新版扩展） | `configOptions: [...]`，改模型/思考强度/模式或开启新轮时推送 |
| `usage_update` | 是（扩展） | `used`（已用上下文 token 数）与 `size`（上下文窗口上限 `1048576`），每轮前后多次推送 |
| `session_info_update` | 是（扩展） | `title`（后端自动摘要的会话标题），可直接映射至 Braid `TitleSuggested` |
| `plan` | **未确认（未触发）** | 即使切入 `plan` 模式并明确要求使用步骤清单，agy 调用的是普通工具 `tool_call`（`name:"update_steps"`, `kind:"other"`），未发出 `sessionUpdate:"plan"` |

此外，`session/prompt` 响应本身除 `stopReason` 外，还附带详细的轮次 token 统计字段 `usage`：
`{"inputTokens":14046,"outputTokens":29,"cachedReadTokens":0,"cachedWriteTokens":0,"thoughtTokens":27,"totalTokens":14075}`。

**证据**（精选真实报文样例）：
```json
// agent_thought_chunk (spike-agy-05-plan.jsonl)
{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Environment supports native testing utilities and ES modules..."}}

// agent_message_chunk (spike-agy-01-qa.jsonl)
{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"OK"}}

// tool_call (spike-agy-02-file-edit.jsonl)
{"sessionUpdate":"tool_call","toolCallId":"call_5075100668167290672","name":"read_file","args":{"Path":"C:\\Users\\...\\src\\calc.js"},"status":"in_progress","kind":"read","title":"File src/calc.js","locations":[{"path":"C:\\Users\\...\\src\\calc.js"}],"rawInput":{"Path":"C:\\Users\\...\\src\\calc.js"}}

// tool_call_update - execute (spike-agy-03-approval.jsonl)
{"sessionUpdate":"tool_call_update","toolCallId":"call_13507492732914501234","name":"run_command","args":{"CommandLine":"...","WaitMsBeforeAsync":5000,"toolSummary":"..."},"status":"completed","kind":"execute","title":"...","rawInput":{"CommandLine":"..."},"rawOutput":{"output":"Command exited with code 0.\n\nCommand output:\nSPIKE_ALLOW_OK\n","exit_code":0},"content":[{"type":"content","content":{"type":"text","text":"Command exited with code 0.\n\nCommand output:\nSPIKE_ALLOW_OK\n"}}]}

// update_steps 替代 plan 的 tool_call (spike-agy-05-plan.jsonl)
{"sessionUpdate":"tool_call","toolCallId":"call_10358790871439580396","name":"update_steps","args":{"steps":[{"status":"pending","title":"Add multiply to calc.js"},{"status":"pending","title":"Add unit tests for calc"},{"status":"pending","title":"Run tests to verify"}]},"status":"in_progress","kind":"other","title":"Run update_steps","rawInput":{"steps":[{"status":"pending","title":"Add multiply to calc.js"}]}}

// available_commands_update (spike-agy-01-qa.jsonl)
{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"goal","description":"Run until the specified goal is completely finished."},{"name":"compact","description":"Compact the conversation now..."}]}

// current_mode_update (spike-agy-02-file-edit.jsonl)
{"sessionUpdate":"current_mode_update","currentModeId":"accept-edits"}

// config_option_update (spike-agy-02-file-edit.jsonl)
{"sessionUpdate":"config_option_update","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-4-hydrogen","options":["..."]},{"id":"thought_level","currentValue":"low","options":["..."]},{"id":"mode","currentValue":"accept-edits","options":["..."]}]}

// usage_update (spike-agy-01-qa.jsonl)
{"sessionUpdate":"usage_update","used":14075,"size":1048576}

// session_info_update (spike-agy-01-qa.jsonl)
{"sessionUpdate":"session_info_update","title":"Testing Instruction Compliance And Literal Responses"}
```

---

### 问题 6：工具调用中文件改动的表示

**结论**：
- **有 `diff` 内容块**：在 `edit_file` 与 `write_file` 完成后的 `tool_call_update`（`status: "completed"`）的 `content` 数组中，给出 `{"type": "diff", "path": "...", "newText": "...", "oldText": "..."}`。
  - 注意：`diff` 块提供的是**修改前后完整文本（`oldText` / `newText`）**，而非预生成的 unified diff；新建文件时**省略 `oldText`**（仅有 `newText`）。
  - 注意：写内部 Artifact（如 `implementation_plan.md`）也会发出 `kind: "edit"` 与 `type: "diff"`，其路径指向 `%USERPROFILE%\.gemini\...\brain\...` 而非 workspace 内；Braid 映射 `FileChanged` 时应校验路径是否位于任务 `cwd` 内（或区分工作区文件与 Artifact）。
- **路径是绝对路径，但 Windows 下前后阶段格式不一致（高危坑点）**：
  - `tool_call`（`in_progress`）阶段：`locations[0].path` 为 Windows 原生绝对路径（`C:\Users\...\src\calc.js`），`title` 为相对路径（`File src/calc.js`）。
  - `tool_call_update`（`completed`）阶段：`locations[0].path` 与 `content[].path` 变为**带前导斜杠的正斜杠绝对路径**（`/C:/Users/.../src/calc.js`），`title` 也变为 `File /C:/Users/.../src/calc.js`。

**证据**（摘自 `fixtures/raw/spike-agy-02-file-edit.jsonl` 与 `spike-agy-05-plan.jsonl`）：
```json
// 修改已有文件 (edit_file completed)
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_5206038077644493075",
  "name": "edit_file",
  "status": "completed",
  "kind": "edit",
  "title": "File /C:/Users/chentao/AppData/Local/Temp/braid-spike-s2-edit-qLI6oX/src/calc.js",
  "locations": [{ "path": "/C:/Users/chentao/AppData/Local/Temp/braid-spike-s2-edit-qLI6oX/src/calc.js" }],
  "rawOutput": {},
  "content": [
    {
      "type": "diff",
      "path": "/C:/Users/chentao/AppData/Local/Temp/braid-spike-s2-edit-qLI6oX/src/calc.js",
      "newText": "export function add(a, b) {\n  return a + b;\n}\n\nexport function subtract(a, b) {\n  return a - b;\n}\n",
      "oldText": "export function add(a, b) {\n  return a + b;\n}\n"
    }
  ]
}

// 新建文件 (write_file completed，无 oldText 字段)
{
  "type": "diff",
  "path": "/C:/Users/chentao/.gemini/antigravity-cli/brain/aa1fce40-6bb1-42a8-a8ef-fc51b8a6807e/implementation_plan.md",
  "newText": "# Implementation Plan: Add `multiply` and Unit Tests to `src/calc.js`\n..."
}
```

---

### 问题 7：`session/request_permission` 与拒绝后的行为

**结论**：
- **入站请求 ID 类型**：agent 发来的 `session/request_permission` 使用**字符串型 JSON-RPC `id`**（`"1"`、`"2"`），而非数字。客户端传输层必须支持字符串与数字两种 JSON-RPC `id` 并原样回传，且与出站请求 ID 命名空间隔离。
- **`options` 列表**：实测 `run_command` 审批仅提供 **2 个选项**（无 `allow_always` / `reject_always`）：
  - `{"optionId": "allow", "name": "Allow", "kind": "allow_once"}`
  - `{"optionId": "deny", "name": "Deny", "kind": "reject_once"}`
- **回复格式**：标准 ACP `selected` 结构：`{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`（拒绝传 `"deny"`）。
- **审批触发条件重要发现**：
  - `default` 模式严格受用户本机 `~/.gemini/antigravity-cli/settings.json` 权限配置影响（本机已有宽松权限配置时，连 `run_command` 也不弹审批）。
  - 在空 `--gemini-dir` 出厂默认配置 + `default` 模式下：`run_command` 稳定触发 `session/request_permission`，而**工作区内的 `edit_file` 未触发审批**（`editTriggeredPermissions = 0`）。
  - 启动参数 `--dangerously-skip-permissions` 下，即使出厂默认配置，`run_command` 也不触发审批（`permsCount = 0`），但 `session/new` 的 `modes.currentModeId` 仍显示 `"default"`。
- **状态流转与拒绝后行为**：
  - 完整序列：`tool_call(in_progress)` → `tool_call_update(pending)` → agent 发 `session/request_permission` → client 回复 `deny` → `tool_call_update(in_progress)` → `tool_call_update(failed)`。
  - 拒绝后命令**未执行**（目标文件 `ran_reject.txt` 未生成），`rawOutput` 与 `content` 返回带防绕过指令的失败文本（`permission check failed ... user denied permission to run command ... Do not attempt to circumvent this denial...`），随后 agent 未重试、未再输出额外消息，直接以 `stopReason: "end_turn"` 结束本轮。

**证据**（摘自 `fixtures/raw/spike-agy-03-approval.jsonl` 第 27–31 行）：
```json
// in: agent -> client request (注意 id 为字符串 "2")
{
  "jsonrpc": "2.0",
  "id": "2",
  "method": "session/request_permission",
  "params": {
    "sessionId": "bb21605c-6cb2-42f0-a089-0363a5c54abe",
    "toolCall": {
      "sessionUpdate": "tool_call",
      "toolCallId": "call_14063312968799840951",
      "name": "run_command",
      "status": "pending",
      "kind": "execute",
      "title": "node -e \"require('fs').writeFileSync('ran_reject.txt', 'DENIED'); console.log('SPIKE_REJECT_RUN')\""
    },
    "options": [
      { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
      { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
    ]
  }
}

// out: client -> agent response
{"jsonrpc":"2.0","id":"2","result":{"outcome":{"outcome":"selected","optionId":"deny"}}}

// in: tool_call_update(failed)
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_14063312968799840951",
  "status": "failed",
  "kind": "execute",
  "rawOutput": "permission check failed for unsandboxed \"node -e ...\": user denied permission to run command:\nnode -e \"require('fs').writeFileSync('ran_reject.txt', 'DENIED'); console.log('SPIKE_REJECT_RUN')\"\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action."
}

// in: session/prompt response
{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn","usage":{"inputTokens":2207,"outputTokens":97,"cachedReadTokens":8235,"cachedWriteTokens":0,"thoughtTokens":23,"totalTokens":10539}}}
```

---

### 问题 8：`session/cancel` 后 `session/prompt` 的 `stopReason`

**结论**：
- 发送 JSON-RPC 通知 `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"..."}}` 后，agy 立即中止流式输出（实测取消后残留消息 chunk 数为 `0`），补发一条最终 `usage_update`，随后挂起的 `session/prompt` 请求正常返回，**`stopReason` 为 `"cancelled"`**（且仍附带截至取消时的 `usage`）。

**证据**（摘自 `fixtures/raw/spike-agy-04-cancel.jsonl` 第 13–17 行）：
```json
// 13 in:  agent_thought_chunk
// 14 in:  agent_message_chunk ("1. Array: An")
// 15 out:
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"60b16341-b10a-4495-b2ba-34a8c8d03913"}}
// 16 in:
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"60b16341-b10a-4495-b2ba-34a8c8d03913","update":{"sessionUpdate":"usage_update","used":13982,"size":1048576}}}
// 17 in:
{"jsonrpc":"2.0","id":4,"result":{"stopReason":"cancelled","usage":{"inputTokens":13679,"outputTokens":303,"cachedReadTokens":0,"cachedWriteTokens":0,"thoughtTokens":262,"totalTokens":13982}}}
```

---

### 问题 9：不声明 `fs/*`、`terminal/*` 能力时是否主动调用

**结论**：
- **否（0 次调用）**。当 `initialize` 声明 `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }` 时，在全部 6 组录制场景（含读文件、编辑文件、新建 artifact、执行多条 shell 命令、中文路径操作）与所有探测脚本中，agy 从未向客户端发送任何 `fs/*` 或 `terminal/*` 请求；全部文件操作和命令执行均由 agy 内置工具完成。
- 全部入站 agent→client 请求扫描结果仅包含 `session/request_permission`。

**证据**（对 `fixtures/raw/spike-agy-01..06-*.jsonl` 全量扫描输出）：
```text
ALL AGENT->CLIENT REQUESTS: [
  { file: 'spike-agy-03-approval.jsonl', id: '1', method: 'session/request_permission' },
  { file: 'spike-agy-03-approval.jsonl', id: '2', method: 'session/request_permission' }
]
```

---

### 问题 10：单进程双会话与 `--process-per-session` 的效果

**结论**：
- **默认单进程同时开 2 个会话完全可行**：
  - 在单个 `agy acp` 进程中，以两个不同临时仓库 `wsA`、`wsB` 连续调用 `session/new`，再用 `Promise.all` 并发执行两条 `session/prompt`。
  - 两个会话**真正并行交错执行**（`A:tool_call -> B:tool_call -> A:agent_message_chunk -> B:agent_message_chunk`），各自严格隔离在自身 `cwd`（A 读到 `WORKSPACE_ALPHA_111`，B 读到 `WORKSPACE_BETA_222`，无串台），且 `session/update` 均携带 `sessionId` 准确路由。
  - **内存优势显著**：从 1 会话到 2 会话，进程数维持 `4`（共用同一内置后端与用户全局 MCP 子进程），整棵进程树工作集仅从 `286.74 MB` 增至 `301.63 MB`（增量仅约 `15 MB`）。调用 `session/close` 返回 `{}`，不回收共享后端进程。
- **`--process-per-session` 的效果**：
  - 启动后 front 进程（`agy acp --process-per-session`，约 `107 MB`）仅做路由；每次 `session/new` 会派生 1 个独立子进程 `agy.exe acp --worker ...`（约 `172–207 MB`），且**每个 worker 都会独立重新拉起用户配置的全部本地 stdio MCP server**（本机 `db-mcp-server` 约 `102 MB`）。
  - 并发 2 会话共产生 `8` 个进程、峰值工作集 `728.62 MB`；调用 `session/close` 关闭第 1 个会话后，对应的 `--worker` 及其子 MCP 进程立即退出，进程数由 `8` 降至 `5`，工作集由 `728.62 MB` 降至 `419.18 MB`。

**证据**（`03-concurrency-mem-win.mjs` 实测汇总）：

| 模式 | 阶段 | 进程数 | 进程树总工作集 | 进程构成 |
|---|---|---:|---:|---|
| 默认单进程 | `initialize` 后 | 2 | 117.75 MB | `agy.exe` (109.71) + `conhost.exe` (8.04) |
| 默认单进程 | 1 会话空闲 | 4 | 286.74 MB | `agy.exe` (177.31) + `conhost` (7.68) + 用户 MCP `python.exe`×2 (101.75) |
| 默认单进程 | 2 会话空闲 | 4 | 301.63 MB | `agy.exe` (192.26) + `conhost` (7.68) + 用户 MCP `python.exe`×2 (101.69) |
| 默认单进程 | 2 会话并发后 | 4 | 326.55 MB | `agy.exe` (217.18) + `conhost` (7.68) + 用户 MCP `python.exe`×2 (101.69) |
| `--process-per-session` | `initialize` 后 | 2 | 114.57 MB | front `agy.exe` (106.88) + `conhost` (7.69) |
| `--process-per-session` | 1 会话空闲 | 5 | 388.81 MB | front (106.97) + `conhost` (7.69) + 1×`--worker` (172.23) + 1套 MCP (101.92) |
| `--process-per-session` | 2 会话空闲 | 8 | 676.21 MB | front (107.22) + `conhost` (7.63) + 2×`--worker` (357.47) + 2套 MCP (203.89) |
| `--process-per-session` | 2 会话并发后 | 8 | 728.62 MB | front (107.45) + `conhost` (7.63) + 2×`--worker` (409.64) + 2套 MCP (203.90) |
| `--process-per-session` | `session/close(A)` 后 | 5 | 419.18 MB | front (107.48) + `conhost` (7.63) + 1×`--worker` (202.08) + 1套 MCP (101.99) |

---

### 问题 11：进程内存占用

**结论**：
- 单 `agy acp` 实例（干净独立环境，无并发会话）全生命周期工作集（WorkingSet64）与专用内存（PrivateMemorySize64）实测如下：

| 阶段 | 进程数 | `agy.exe` 工作集 | `agy.exe` 专用内存 | 进程树总工作集（含 `conhost` + 用户 MCP） |
|---|---:|---:|---:|---:|
| `initialize` 后空闲（未建会话） | 2 | 106.95 MB | 114.77 MB | 114.63 MB |
| `session/new` 后空闲（静置 3s） | 4 | 181.05 MB | 166.92 MB | 290.02 MB |
| 1 轮简单问答后立即 | 4 | 203.63 MB | 186.05 MB | 312.60 MB |
| 1 轮对话后静置 5s | 4 | 204.24 MB | 187.30 MB | 313.21 MB |

- **关键发现**：
  1. `02-architecture.md` 5.1 节记录的 `~140 MB` 是未建会话前（未启动 language server）的估算值；**一旦调用 `session/new`，仅 `agy.exe` 自身工作集即升至 `181–204 MB`**。
  2. 更关键的是，每次新建独立 `agy acp` 进程并在其内 `session/new`，都会把用户本机配置的所有本地 stdio MCP server 重新拉起一份（本机仅 1 个 `db-mcp-server` 就额外占用 `~101 MB`）。在 ADR-001“每 Task 一进程”模式下，若用户配置了多个本地 MCP server 并同时开 5 个 agy 任务，总内存会迅速超过 `1.5 GB`。

**证据**：`03-concurrency-mem-win.mjs` 通过 Windows `Get-CimInstance Win32_Process` + `Get-Process` 对整棵进程树采样，详见上表。

---

### 问题 12：Windows 特有问题（编码、中文与空格路径、stderr）

**结论**：
1. **UTF-8 编码总体良好，但旧标题存在字节截断乱码风险**：
   - JSON-RPC stdio 通信、中文与空格文件名（`说明 文档.txt`）、中文正文修改、以及 `run_command` 输出中文与 emoji（`中文输出验证_OK_🚀`）均完整无乱码。
   - 但在 `session/list` 返回的历史会话列表中观察到一例旧标题尾部按字节截断产生 U+FFFD 替换符（`"需要配置一个新的功能点，表已经有了def_geography（统一开发\uFFFD..."`），客户端解析无需崩溃，但需做好 UTF-8 容错。
2. **Windows 路径存在 3 种异构格式（高危坑点）**：
   - 传入 `session/new`：直接传原生 Windows 路径 `C:\Users\...\braid 测试 空间\项目 一 alpha` 完全可用。
   - 返回路径存在 3 种不一致表示：
     1. `tool_call` 的 `locations`：原生反斜杠绝对路径，未转义：`C:\Users\...\braid 测试 空间\项目 一 alpha\说明 文档.txt`
     2. `tool_call_update` 的 `locations` 与 `content[].path`（diff）：**前导 `/` + 正斜杠，未 percent-encode**：`/C:/Users/.../braid 测试 空间/项目 一 alpha/说明 文档.txt`
     3. `session/list` 的 `cwd`（及模型回复的 Markdown `file://` 链接）：**前导 `/` + 正斜杠 + URL percent-encode**：`/C:/Users/.../braid%20%E6%B5%8B%E8%AF%95%20%E7%A9%BA%E9%97%B4/%E9%A1%B9%E7%9B%AE%20%E4%B8%80%20alpha`（历史上还出现过盘符冒号被编码为 `/d%3A/...`）。
3. **stderr 输出行为**：
   - **默认正常运行时 stderr 为 0 行**：agy 启动时会自动将内部 glog 重定向至日志文件（位于 `%USERPROFILE%\.gemini\<app_data_dir>\...`，可用 `--log-file` 覆盖）。
   - 仅当 CLI 参数错误或日志文件无法创建（如传了不可写路径 `--log-file Z:\nonexistent_drive_xyz\bad.log` 或绝对 `--app-data-dir`）时，才会回退向 stderr 输出错误提示和 glog 日志（`I1204 ...` / `W1204 ...` / `E1204 ...`）。
4. **子进程树与宿主环境变量**：
   - Windows 下即便带 `windowsHide: true` 启动，仍会伴随 `conhost.exe`（约 `7.7 MB`）及 agy 派生的 MCP / `--worker` 子进程，必须用 Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）回收整棵进程树。
   - 若从 Antigravity / agy 自身终端启动 Braid 或跑真机测试，子进程会继承 `AGY_*`、`ANTIGRAVITY_*`、`JETSKI_*` 环境变量，启动独立 agy 子进程时建议按需清理或隔离。

**证据**（摘自 `fixtures/raw/spike-agy-06-windows-cjk.jsonl` 与 `03-concurrency-mem-win.mjs`）：
```json
// tool_call (in_progress)
"locations": [{ "path": "C:\\Users\\chentao\\AppData\\Local\\Temp\\braid-spike-win-KiSr1p\\braid 测试 空间\\项目 一 alpha\\说明 文档.txt" }]

// tool_call_update (completed)
"locations": [{ "path": "/C:/Users/chentao/AppData/Local/Temp/braid-spike-win-KiSr1p/braid 测试 空间/项目 一 alpha/说明 文档.txt" }],
"diffPaths": ["/C:/Users/chentao/AppData/Local/Temp/braid-spike-win-KiSr1p/braid 测试 空间/项目 一 alpha/说明 文档.txt"]

// run_command stdout
"Command exited with code 0.\n\nCommand output:\n中文输出验证_OK_🚀\n"

// session/list entry
{
  "sessionId": "6fc26272-5026-4b67-9ef2-967ef1b69107",
  "cwd": "/C:/Users/chentao/AppData/Local/Temp/braid-spike-win-KiSr1p/braid%20%E6%B5%8B%E8%AF%95%20%E7%A9%BA%E9%97%B4/%E9%A1%B9%E7%9B%AE%20%E4%B8%80%20alpha",
  "title": "修改说明文档状态"
}
```
非法 `--log-file` 时回退到 stderr 的输出：
```text
Failed to redirect ACP output to log file: creating log file directory: mkdir Z:\nonexistent_drive_xyz: The system cannot find the path specified.
I1204 14:15:51.663390       1 serve.go:30] Starting ACP server (pid 14796, worker=false, isJetski=false)
I1204 14:15:51.705144       1 server.go:206] Running ACP RPC loop...
```

---

## 三、对 WP-12 与 WP-13 任务卡的修改建议

> 按 SP-01 范围约定，本文仅提出建议，未直接修改 `docs/tasks/WP-12-acp-client.md`、`docs/tasks/WP-13-provider-agy.md` 或 `docs/02-architecture.md`。

### 3.1 对 WP-12（通用 ACP 客户端，`docs/tasks/WP-12-acp-client.md`）的建议

1. **JSON-RPC `id` 必须兼容字符串与数字，且入站/出站 ID 空间分离**：
   - agy 发来的 `session/request_permission` 使用字符串 `id`（`"1"`, `"2"`）。传输层必须支持 `String | i64` 并原样回传，避免与客户端自增 ID 冲突。
2. **优先使用 `session/resume`，降级再使用 `session/load`（并处理回放去重）**：
   - 当 `agentCapabilities.sessionCapabilities.resume` 存在时，`Provider::resume` 应优先调用 `session/resume`（不回放历史消息，避免与 Braid 本地 SQLite 历史事件重复）；仅不支持 `resume` 但支持 `loadSession` 时退回 `session/load` 并在加载完成前抑制历史回放 chunk。
   - **恢复后必重放配置**：跨进程 `session/resume` / `session/load` 后 agy 会回退到默认模型与默认模式，AcpProvider 必须在恢复成功后重新应用 `SessionSpec` 中的 `model`、`effort`、`mode`。
3. **支持 ACP `configOptions` 与 `session/set_config_option`**：
   - 除 `session/set_mode` 与 `session/set_model` 外，WP-12 需支持解析 `session/new` 与 `config_option_update` 中的 `configOptions`（`category: "model" | "thought_level" | "mode"`）并调用 `session/set_config_option`；若需在 `ProviderSession` 中单独调整思考强度，建议同时评估在 `braid-core` 扩展 `set_effort`（或由 `set_model` 兼容平铺 ID）。
4. **Windows 路径规范化与工作区边界过滤**：
   - `AcpMapper` 必须内置 Windows 路径规范化工具：剥离 `/C:/...` 前导斜杠、按需解码 `%xx`（如 `%20`、`%3A`、UTF-8 字节）、统一斜杠后再做 workspace 归属判断与相对路径转换。
   - `diff` 内容块给出的是全文 `oldText`（新建文件可能缺失）与 `newText`，WP-12 需在 Rust 侧自行计算 `unified_diff`（例如使用 `similar` crate），并过滤位于 workspace 之外的 Artifact 写入（避免污染任务改动列表）。
5. **补齐扩展 `session/update` 映射与去重**：
   - 映射 `session_info_update` → `TitleSuggested`；
   - 映射 `session/prompt` 响应中的 `usage` → `TurnCompleted.usage`（含 `inputTokens`/`outputTokens`/`cachedReadTokens`/`thoughtTokens`）；
   - 识别 `config_option_update` 与 `usage_update`（上下文窗口 `used`/`size`），不将其当作未知错误丢弃；
   - 对高频重复推送的 `available_commands_update` 做内容去重，避免单会话重复落盘多份数十 KB 的命令列表。
6. **工具审批状态流转兼容**：
   - 实测 `tool_call` 初始就是 `in_progress`，随后再发 `tool_call_update(pending)` → `session/request_permission` → `in_progress` → `completed/failed`。`AcpMapper` 和状态机不要假设 `pending` 只出现在 `tool_call` 首次事件。
7. **确认官方 `agent-client-protocol` crate 兼容性时重点核对**：
   - 核对它是否容忍 `tool_call` 顶层非标准字段（`name`/`args`）、`agentCapabilities` 双命名字段（`loadSession`+`load_session`）、以及 `usage_update` / `session_info_update` / `config_option_update` 扩展变体（避免 `deny_unknown_fields` 导致反序列化失败）。
8. **明确子进程回收覆盖整棵进程树**：
   - 验收标准中“无残留子进程”应明确检查不仅 `agy.exe` 退出，其派生的 `conhost.exe`、MCP `python.exe`、`--worker` 子进程也一并由 Windows Job Object 清理。

### 3.2 对 WP-13（agy Provider，`docs/tasks/WP-13-provider-agy.md`）的建议

1. **修正 `probe()` 的登录检测策略与修复指引**：
   - 明确禁止仅凭 `initialize` 返回的 `authMethods` 判断登录状态（`initialize` 不检查认证）。
   - 推荐 `probe()` 顺序：`which agy` → `agy --version` → 调用 `agy models`（注意进度提示 `Fetching available models...` 走 stderr，stdout 为纯净 TSV；可复用于 `list_models`）。未登录修复指引推荐写明运行 `agy acp --login` 或 `agy`。
   - 保留一项真机验证 TODO：在全新未登录 Windows 账户/环境确认 `agy models` 与 `session/new` 的精确错误文案与退出码。
2. **模型与思考强度聚合及配置策略升级**：
   - `agy models` 输出除带 `-low/-medium/-high/-xhigh` 后缀的模型外，还包含**无强度后缀的模型**（`gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator`、`gemini-pro-orchestrator-argon`），聚合逻辑必须兼容 `efforts: vec![]` 的模型族。
   - ACP 会话建立后，优先以 `session/new` 返回的 `configOptions`（`model` + `thought_level`）为准并通过 `session/set_config_option` 分别设置模型族与思考强度（或用 `session/set_model` 传完整平铺 ID）；**不要**向 `agy acp` 传 `--model`、`--mode`、`--effort` 启动参数。
3. **修正审批策略与模式映射预期**：
   - `ApprovalPolicy::Ask` → `session/set_mode("default")`（但需注意：受用户本机 `settings.json` 影响，且默认模式下工作区内 `edit_file` 本身不弹审批，仅 `run_command` 弹审批）。
   - `ApprovalPolicy::AutoEdit` → `session/set_mode("accept-edits")`（**不能**传 CLI 参数 `--mode accept-edits`，`02-architecture.md` 5.3 节的表项建议同步修正）。
   - `ApprovalPolicy::FullAuto` → 启动参数 `--dangerously-skip-permissions`（已实测可完全跳过审批；也可选配合 `mode="auto"`）。
   - agy 的 `session/request_permission` 仅提供 `allow_once` 与 `reject_once`，确认需依赖 Braid `ApprovalBroker` 提供任务级“总是允许”。
4. **日志与启动参数细节**：
   - 传入 `--log-file <Braid logs 路径>` 时需确保父目录已创建，否则 agy 会退回把全部 glog 打印到 stderr。
   - **切勿**向 `--app-data-dir` 传入绝对路径（会直接崩溃）。
   - 启动 `agy acp` 子进程前，建议清理宿主可能遗留的 `AGY_*` / `ANTIGRAVITY_*` / `JETSKI_*` 环境变量（避免在 Antigravity 终端内开发/测试时发生环境污染）。
   - 若希望支持 Braid 的 `PlanUpdated` 面板显示 agy 步骤，WP-13 可在 agy 适配层把 `tool_call` 中 `name == "update_steps"` 的 `rawInput.steps` 额外映射为 `PlanUpdated`。
5. **供后续里程碑参考（ADR-001 内存观察）**：
   - 实测每个独立 `agy acp` 活跃进程占 `181–204 MB`，且会重复拉起用户配置的本地 MCP servers（本机合计 `~313 MB`/任务）；而单进程多会话第 2 个会话仅增 `~15 MB` 且完全并行不串台。建议 M1 按 ADR-001 保持每 Task 一进程以降低复杂度，同时把“单 `agy acp` 进程多会话复用（配合 `session/close`）”记为 M2/WP-34 内存优化首选方案（无需用 `--process-per-session`，后者内存反而是每会话 `~310 MB` + front `107 MB`）。
