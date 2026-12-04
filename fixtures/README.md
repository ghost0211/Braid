# Braid Mock Fixtures 规范

本目录存放 Rust `braid-provider-mock` 与前端 `mockApi` **共用**的会话回放数据与 diff 假数据，双方直接读取本目录文件，不做副本复制。

## 目录结构

```text
fixtures/
├─ README.md                 # 本规范文档
├─ gen-long.mjs              # 生成 sessions/long.jsonl 的零依赖脚本
├─ raw/                      # 真实 agent 录制的原始协议报文（只读参考）
├─ sessions/                 # 归一化后的 Braid TaskEvent 回放脚本（JSONL）
│  ├─ basic-chat.jsonl
│  ├─ tool-heavy.jsonl
│  ├─ permission.jsonl
│  ├─ crash.jsonl
│  ├─ markdown-showcase.jsonl
│  ├─ cjk-paths.jsonl
│  └─ long.jsonl
└─ diffs/                    # 与场景一致的 FileDiffSummary / FileDiff 假数据
   ├─ tool-heavy.json
   └─ cjk-paths.json
```

## Session JSONL 格式

`fixtures/sessions/*.jsonl` 每行是一条 UTF-8 JSON 对象（忽略空行），支持以下 4 种指令：

### 1. 发送事件

```json
{"delayMs": 40, "event": {"type": "messageDelta", "itemId": "msg-1", "text": "你好"}}
```

- `delayMs`：发送前等待的毫秒数（缺省为 `0`，实际等待时长按 `delayMs / speed` 缩放）。
- `event`：严格符合 `braid-protocol::TaskEvent` 的 JSON 对象（`type` 为 `camelCase`）。
- 可选字段 `when`：条件分支守卫，格式 `{"requestId": "r1", "optionId": "allow"}`。仅当对应 `requestId` 的审批结果匹配 `optionId`（精确匹配，或 `"allow"` / `"deny"` 语义匹配 `allowOnce`/`allowAlways` 与 `rejectOnce`/`rejectAlways`）时才执行该行，否则跳过。

运行时替换约定：
- `turnStarted` 的 `turnId` 替换为本次 `prompt` 传入的真实 `turnId`；当调用方传入非空 `content` 时，`turnStarted.content` 替换为调用方输入。
- `turnCompleted` 的 `turnId` 替换为本次 `prompt` 的真实 `turnId`。
- 同任务多轮回放时，若某 `itemId` 已在之前轮次出现过，运行时会自动为后续轮次追加轮次后缀以保持任务内 `itemId` 唯一；首轮保持原 `itemId` 不变。

### 2. 等待审批

```json
{"await": "permission", "requestId": "r1"}
```

- 暂停当前轮次，直到收到对应 `requestId` 的审批响应（`respond_permission` / `approvalRespond`），并记录选中的 `optionId` 供后续 `when` 分支判断。
- 等待期间收到 `cancel` 时，发出 `TurnCompleted { stopReason: "cancelled" }` 并结束本轮。
- 贴近 `agy` 真实行为：工具调用先发出 `toolCallStarted`（隐式 `inProgress`），在审批前通过 `toolCallUpdated(status: "pending")` 转入等待，再发出只包含 `allowOnce` 和 `rejectOnce` 两个选项的 `permissionRequested`。

### 3. 取消检查点

```json
{"await": "cancel-point"}
```

- 若当前轮次已收到取消请求，立即发出 `TurnCompleted { stopReason: "cancelled", usage: null, durationMs }` 并结束本轮；否则继续执行下一行。
- 处于 `delayMs > 0` 等待期间收到取消请求也会立即中断等待并结束本轮。

### 4. 模拟进程崩溃

```json
{"exit": 1}
```

- 可选附加 `delayMs` 与 `when`。
- 发出 `TaskEvent::Error { message, recoverable: true, raw }`，并将当前会话标记为崩溃/失败态（Rust 侧后续会话方法返回 `provider_unavailable` 错误；前端 `mockApi` 将任务状态置为 `failed`）。

## 场景选择与倍速规则

Rust `braid-provider-mock` 与前端 `mockApi` 遵循同一规则：

1. 取提示词中首个文本块（trim 后）：若以 `/mock <场景名>` 开头（允许省略 `.jsonl` 后缀），则回放 `fixtures/sessions/<场景名>.jsonl`；场景不存在返回 `not_found` 错误。
2. 否则按默认顺序轮换：`basic-chat` → `tool-heavy` → `permission` → `markdown-showcase` → `cjk-paths`（`crash` 与 `long` 仅通过 `/mock crash`、`/mock long` 显式触发）。
3. 倍速控制：Rust 通过环境变量 `BRAID_MOCK_SPEED`（或 `MockProvider::with_speed`），前端通过 `VITE_BRAID_MOCK_SPEED`（或 `createMockApi({ speed })`），默认 `1.0`。

## Diff JSON 格式

`fixtures/diffs/<场景名>.json` 结构如下，可直接反序列化为 `braid-protocol` 的 `FileDiffSummary` 与 `FileDiff`：

```json
{
  "scenario": "tool-heavy",
  "summaries": [ /* FileDiffSummary[] */ ],
  "files": {
    "src/auth/login.ts": { /* FileDiff */ }
  }
}
```

## 场景清单与重新生成

| 场景名 | 覆盖内容 |
|---|---|
| `basic-chat` | 标题建议、思考流式分片、Markdown 正文流式分片、取消点与用量统计 |
| `tool-heavy` | 计划更新、连续 4 次搜索/读取、编辑/新增 3 个文件（带 unified diff）、运行超过 20 行输出的测试命令、总结 |
| `permission` | `agy` 风格审批流（`inProgress` → `pending` → 仅 `allowOnce`/`rejectOnce` 两选项），含允许与拒绝两条分支 |
| `crash` | 读取与流式输出中途触发 `{"exit": 1}` 模拟子进程异常退出 |
| `markdown-showcase` | 多级标题、GFM 表格、超长代码块、Mermaid 流程图、行内代码、任务列表与链接 |
| `cjk-paths` | 含中文与空格的目录/文件名读取、修改、重命名、UTF-8 中文与 emoji 终端输出 |
| `long` | 由 `node fixtures/gen-long.mjs` 确定性生成，覆盖 5000 个独立对话条目，供虚拟滚动性能测试 |

重新生成 `long.jsonl`：

```powershell
node fixtures/gen-long.mjs
```
