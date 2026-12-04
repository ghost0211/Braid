# WP-02 Mock Provider、fixtures、前端 mockApi

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M0 / W1 |
| 类型 | Rust + 前端 |
| 依赖 | WP-01 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/02-mock` |

## 目标
让前端与核心在**不启动真实 agent、不消耗配额**的情况下完整开发和测试。

## 负责范围
- `crates/braid-provider-mock/**`
- `fixtures/**`
- `apps/desktop/src/lib/ipc/mock.ts` 及 `apps/desktop/src/lib/ipc/mock/**`

## 交付物
1. **fixture 格式**（Rust 与 TS 共用，写入 `fixtures/README.md`）：JSONL，每行一种：
   - `{"delayMs": 40, "event": <TaskEvent>}`：等待后发出事件
   - `{"await": "permission", "requestId": "r1"}`：暂停直到收到该审批的响应
   - `{"await": "cancel-point"}`：此处若收到 cancel 则发 `TurnCompleted{stopReason:"cancelled"}` 并结束
   - `{"exit": 1}`：模拟进程崩溃
2. **场景 fixtures**（`fixtures/sessions/`）：

| 文件 | 内容 |
|---|---|
| `basic-chat.jsonl` | 思考 + 流式 Markdown 回复 |
| `tool-heavy.jsonl` | 计划更新、多次读取、搜索、编辑 3 个文件（带 diff）、执行测试命令、总结 |
| `permission.jsonl` | 执行命令前请求审批，允许与拒绝两条后续分支 |
| `crash.jsonl` | 中途 `exit` |
| `markdown-showcase.jsonl` | 标题、表格、长代码块、Mermaid、行内代码、链接 |
| `cjk-paths.jsonl` | 文件路径含中文与空格 |
| `long.jsonl` | 由 `fixtures/gen-long.mjs` 生成，约 5000 个 item |

3. **diff fixtures**：`fixtures/diffs/*.json`，结构为 `FileDiffSummary[]` 与对应 `FileDiff`，与 `tool-heavy` 场景一致。
4. **Rust mock provider**：实现 `Provider` 与 `ProviderSession`，`probe` 恒为 Ready；`prompt` 时根据提示文本选择场景：以 `/mock <场景名>` 开头则用该场景，否则轮换；支持 `speed` 倍速（环境变量 `BRAID_MOCK_SPEED`）。
5. **前端 mockApi**：完整实现 `BraidApi`：
   - 内存中预置 2 个 Workspace、6 个处于不同状态的任务（覆盖所有 TaskStatus 与 unread）。
   - `taskPrompt` 时用与 Rust 相同的规则回放 fixture，通过 `onTaskEvent` 推送，分配递增 seq，并同步更新任务状态与 `onTaskUpdated`。
   - `taskEvents(afterSeq)` 返回已回放的历史。
   - diff、git status、file_read、settings、provider 列表、模型列表全部返回合理假数据。
   - fixtures 通过 Vite `import.meta.glob(..., { query: "?raw" })` 导入，不复制。

## 验收标准
- [ ] `cargo test -p braid-provider-mock`：每个场景都能完整回放；permission 场景在未响应时停住；cancel 生效；crash 场景 session 报错。
- [ ] Vitest：mockApi 回放 `tool-heavy` 后，`taskEvents(0)` 返回的事件序列与 fixture 一致，seq 连续。
- [ ] `pnpm dev:web` 下在控制台调用 `api.taskPrompt(...)` 能看到事件流。
- [ ] 所有 fixture 行都能被 `braid-protocol` 反序列化（加一个 Rust 测试遍历 fixtures 目录）。

## 交接
`docs/handoff/WP-02.md`：场景列表、如何新增场景、已知与真实 agent 行为的差异。
