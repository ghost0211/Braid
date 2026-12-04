# SP-01 agy ACP 侦察

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M0 / W0（与 WP-00、WP-01 并行） |
| 类型 | 调研 |
| 依赖 | 无 |
| 预估 | 0.5–1 会话·天 |
| 分支 | `sp/01-agy-acp` |

## 目标
在写 Rust 代码之前，用最小脚本直接和 `agy acp` 对话，摸清 agy 的 ACP 实际行为，产出原始报文样本和结论文档，为 WP-12（ACP 客户端）和 WP-13（agy Provider）消除不确定性。

## 负责范围
- `spikes/agy-acp/**`（一次性脚本，Node.js 即可，不进入正式工程）
- `docs/research/agy-acp.md`
- `fixtures/raw/spike-agy-*.jsonl`

## 不做
不写 Rust，不建正式工程文件，不改其他文档。

## 要回答的问题
1. 握手：`initialize` 返回的 protocolVersion、agentCapabilities（loadSession、promptCapabilities 图片 / 嵌入资源等）、authMethods。
2. 登录状态：未登录时的表现，Braid 如何可靠判断"已登录 / 未登录"。若需要验证未登录状态，**不要登出用户账号**，可用 `--app-data-dir` 指向一个空的临时目录模拟。
3. 会话：`session/new` 返回内容，是否带 modes、models；`session/load` 是否支持，恢复时是否回放历史 update。
4. 模型、模式、思考强度在 ACP 下如何设置：`session/set_mode`、模型设置方法、或只能在启动参数中指定。
5. `session/update` 实际出现的类型，各类型字段样例（agent_message_chunk、agent_thought_chunk、tool_call、tool_call_update、plan、available_commands_update、current_mode_update 及任何非标准扩展）。
6. 工具调用中文件改动的表示：是否有 diff 内容块、路径是绝对还是相对。
7. `session/request_permission` 的 options 列表与回复格式；拒绝后 agent 的行为。
8. `session/cancel` 后 `session/prompt` 的 stopReason。
9. agy 是否主动调用 client 的 `fs/*`、`terminal/*`（我们不声明这些能力时）。
10. 一个进程同时开 2 个会话是否可行；`--process-per-session` 的效果。
11. 进程内存：空闲、一轮对话后的工作集。
12. Windows 特有问题：编码、路径含中文与空格、stderr 输出内容。

## 做法
- 在系统临时目录建一个一次性 git 仓库作为测试 workspace，**不要在 Braid 仓库里让 agent 改文件**。
- 脚本把所有收发报文按行写成 `{"dir":"out|in","ts":...,"msg":...}`。
- 使用便宜的模型和简短提示，控制配额消耗。
- 至少录制 4 段：纯问答、读并修改文件、触发命令执行审批（允许一次、拒绝各一次）、中途取消。

## 交付物
1. `docs/research/agy-acp.md`：逐条回答上面 12 个问题，每条附报文片段或命令输出作为证据；无法确认的标"未确认"。最后给出对 WP-12、WP-13 任务卡的修改建议。
2. `fixtures/raw/spike-agy-*.jsonl`：录制的原始报文。
3. `spikes/agy-acp/`：可重复运行的脚本与 README。

## 验收标准
- [ ] 12 个问题都有结论或明确标注"未确认"及原因。
- [ ] 至少 4 段原始报文，可逐行 JSON 解析。
- [ ] 测试过程没有修改 Braid 仓库中除负责范围外的任何文件，没有登出用户账号。

## 交接
`docs/handoff/SP-01.md`。
