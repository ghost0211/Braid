# Braid Bots 技术方案 · v0.9.0 草案

本页用于 [WP-154 至 WP-161 派工](06-bots-plan.md)。以 v0.8.9 为调查基线，文中的 Bot 类型、表、命令均为**待实现设计**。当前契约末版 v1.65，数据库末版 0008。由 WP-154 按 [架构 §10](02-architecture.md) 登记下一可用版本，WP-155 再核对迁移序号。冻结后的命名以契约变更日志、导出类型和 WP-154 交接为准。

## 1. 边界与复用

| 现有实现 | 首版如何使用 |
|---|---|
| [SessionManager](../crates/braid-core/src/session.rs) 在 create_task 内生成 ID、准备 Worktree、插入 Task 并启动 | 提取内部创建路径，允许核心层提前保留 Task 与首轮 ID。保留普通调用签名，避免崩溃后丢失关联 |
| [WorktreeService](../crates/braid-core/src/worktree.rs) 与 [Git 基线校验](../crates/braid-git/src/branch.rs) | 协调和执行各自基于同一提交，保留本机、SSH 和子目录处理。准备失败不降级到原工作目录 |
| [事件总线](../crates/braid-core/src/event_bus.rs) 与 [调度器](../crates/braid-core/src/scheduler.rs) | 复用持久化 TaskEvent、全局并发、审批和问卷。通过任务事件刷新 Bot 视图，避免扩大远控协议 |
| [定时任务](../crates/braid-core/src/schedules.rs) | 借鉴先登记再运行、订阅与补读。现有新建路径设 use_worktree=false，且 MaxTokens/Refusal 可记 succeeded，Bot 单独判定结果 |
| [协作流](../crates/braid-core/src/workflow.rs) | 保留已有人工推进与显式验收。Bot 首版只派一批独立 Task，禁止后台调用 workflow_advance |
| [原有 TaskParent](../crates/braid-protocol/src/entities.rs) 只描述 fork/handoff | 关联单独持久化，不改变 Task 或冒用 parent。不向现有 MCP、HTTP、WebSocket 增加 Bot 管理权 |

```mermaid
flowchart LR
  UI[桌面 Bot 工作区] --> API[BraidApi / Tauri]
  UI --> Mock[mockApi]
  API --> R[BraidCore / BotRunner]
  R --> DB[(Store / SQLite)]
  R --> M[记忆文件与计划解析]
  R --> S[SessionManager]
  S --> G[WorktreeService]
  S --> P[现有 CLI Provider]
  P --> E[EventBus]
  E --> DB
  E --> R
  E --> UI
```

**Bot** 表示一份持久职责和可用资源。**Run** 表示用户的一次委托。**Step** 把协调或执行工作关联到一个现有 Task 的特定 Turn。首版只支持用户主动发起。协调 Agent 通过现有 CLI 生成答复或结构化计划，Rust 校验和调度。无需二次模型调用就可用结构化数据汇总结果。

## 2. 数据契约和文件归属

对外使用 camelCase、ULID 字符串、毫秒时间戳和现有 ProviderId、Effort、TokenUsage。下列字段是跨包最低约定，分页、校验错误和精确可空性由 WP-154 固定并给出样例。

| 对象 | 字段及约束 |
|---|---|
| BotProfile | id、revision、name、avatar（内置图标键）、purpose、rules、workspaceId、coordinator、workers、limits、enabled、archived、createdAt、updatedAt。创建后项目不可改，换项目需新建且不带记忆 |
| BotTarget | key、provider、model、effort。key 在 Bot 内唯一，workers 是可委托目标白名单，允许为空。目标与 workspace 的 sshHostId 一致 |
| BotLimits | maxWorkers、maxParallel、timeoutMinutes、dailySteps、dailyTokens（可空）。见第 6 节 |
| BotMemory | botId、markdown、revision（内容版本）。仅用户打开记忆编辑器才向前端返回此字段 |
| BotRun | id、botId、requestId、revision、mode（answer/plan）、goal、profileRevision、memoryRevision、workspaceId、baseCommit、status、plan、steps、result、acceptedAt、createdAt、updatedAt。列表使用轻量摘要，含待处理数和关联 taskId |
| BotPlanItem | id（后端分配）、title、targetKey、prompt。展示解析后的目标，不接受任意命令参数、环境变量或路径字段 |
| BotStep | id、runId、kind（coordinator/worker）、ordinal、target、taskId、turnId、afterSeq、status、stopReason、usage、summary、error、startedAt、finishedAt。准备阶段允许尚未创建对应 Task |
| BotResult | 分项结果、用量完整性、关联 Task/Diff、是否存在实际验收证据。执行结果和用户验收时间分别保存 |

**SQLite**。新增下一号迁移，建议 `0009_bots.sql`，注册在 [db.rs](../crates/braid-store/src/db.rs)。沿用数据库 worker 和事务，JSON 保存版本化配置、确认计划与目标快照，状态、关联键、查询字段独立成列。

- `bots` 保存配置和修订号，按 workspaceId、archived 索引。项目删除不得级联清除已有 Bot 历史。找不到原项目时只允许读历史和归档，不能凭同名路径重新绑定。
- `bot_runs` 关联 Bot，唯一键 `(bot_id, request_id)`，保存请求内容指纹、经确认的计划与执行所需快照。按 `(bot_id, created_at, id)` 倒序分页。部分唯一索引或等价事务保证每个 Bot 只有一个占用执行槽的 Run（状态见 §4）。
- `bot_steps` 唯一键 `(run_id, ordinal)` 和 `task_id`。先保留标识，Task 不存在时允许查询，删除 Task 后保留结果和失效提示。存储一次性启动标记、最后消费 seq、取消意图、计费日和用量。事务内按 Bot 与日期结算，重复事件不重复计量。
- `bot_audit` 追加计划确认、拒绝、控制动作、预算阻止和恢复记录。只存动作、时间、关联 ID、修订号和原因码，禁止原文。配置和 Run 更新用预期 revision 条件写，提交后再通知 UI。SQL 事务内不等待 Git、SSH、文件或模型。

**Markdown**。职责与规则由 SQLite 配置统一管理。长期记忆正文只保存在 `Store::paths().data_dir()/bots/<botId>/MEMORY.md`，使用 [DataPaths](../crates/braid-store/src/paths.rs)。通过项目不可变绑定保证分区。没有文件时返回空内容，权限或解码错误不能按空文件覆盖。详见第 5 节。

## 3. 桌面接口与交互

下表每行对应 Tauri 命令与 BraidApi 驼峰方法，真实与 mock 使用同一 DTO。查询不存在返回 not_found，版本过期、限额、非法状态返回 conflict，无目标返回 provider_unavailable，路径异常返回 invalid_path。错误保留安全的原因和恢复动作。

| 命令 | 输入 → 返回 | 行为 |
|---|---|---|
| bot_list / bot_get | includeArchived? → BotSummary[] / botId → BotProfile | 摘要含当前 Run、待处理类型、记忆版本、当日用量和是否缺失，不含记忆正文 |
| bot_save | profile 输入、可选 id 和 expectedRevision → BotProfile | 创建、编辑、停用、归档、恢复。停用禁止新派发，已有工作可单独取消。活动中仅允许停用，禁止归档或改执行配置 |
| bot_memory_get / bot_memory_save | botId → BotMemory / botId、markdown、expectedRevision → BotMemory | 保存空串即清空，冲突提示重新加载。活动中禁止改记忆 |
| bot_run_start | botId、requestId、mode、goal、预期配置与记忆版本 → BotRun | UI 首次发送生成 requestId，超时重试复用。持久化后尽快返回 |
| bot_run_list / bot_run_get | botId、cursor?、limit? → BotRunPage / runId → BotRun | 默认 20 条，最大 100 条，游标同时包含时间和 ID |
| bot_plan_confirm | runId、expectedRevision、经编辑的 items → BotRun | 确认一次，冻结内容与目标，事务内预留全部 Worker。放弃计划调用取消 |
| bot_run_cancel / bot_stop_all | runId → BotRun / 无参数 → BotStopReport | 幂等。返回已请求和无法确认停止的项目，后台追踪实际结果 |
| bot_run_accept | runId、expectedRevision → BotRun | 仅用户在待审阅状态显式验收，保留各项执行证据 |

**工作区**。聊天以委托为单位，提供“直接回答”和“拆分任务”。每条新委托新建协调 Task，历史可打开原会话追问。聊天、任务、记忆、设置四页有空态和错误恢复。任务页展示计划、用量和结果。确认卡可删项、改提示和选择白名单内目标，确认前显示实际基线、权限和资源开销。重开或重试创建新 Run，原会话后续追问不计入原 Run，界面明确标注接管范围。

**同步**。复用现有 task 事件和审批/问卷收件箱，按 taskId、turnId、requestId 去重。新增待办只覆盖计划和结果确认。命令完成、应用聚焦及事件丢失后重查；有活动 Run 时合并刷新请求并以约 3 秒一次的摘要查询兜底，应用恢复时重新加载，静止时停轮询。前端依 revision 丢弃过期响应。现有网关可能照常显示关联 Task 及其输入，首版不扩展 Bot 专用远控路由。

## 4. 从委托到验收

```mermaid
stateDiagram-v2
  [*] --> planning : 发起委托
  planning --> awaitingPlan : 收到合法计划
  planning --> review : 直接答复
  awaitingPlan --> executing : 用户确认
  executing --> review : 全部执行正常结束
  executing --> partial : 部分取得结果
  review --> accepted : 用户验收
  planning --> failed : 异常或无有效计划
  executing --> failed : 无可用结果
  planning --> cancelling : 请求停止
  awaitingPlan --> cancelled : 放弃
  executing --> cancelling : 请求停止
  cancelling --> cancelled : 已确认停止
```

补充规则如下。review、accepted、partial、failed、cancelled、interrupted 均已释放执行槽，review 可以稍后确认。审批和问卷作为 Step 的等待原因展示，其他 Worker 可以继续。中断无法判明时保留 `reconciling` 占槽，查明已停且无完整结果后转 interrupted。取消竞争以持久化的先后顺序裁决，已结束的结果不被迟到的取消覆盖。停用时取消未启动的项，已启动项继续收尾。已有待确认计划转 cancelled，重新启用后可重开，不能沿用已过期的配置版本。

1. **接收**。后端先查幂等键，相同请求返回已有 Run，内容不同报冲突。核对配置与记忆版本、项目归属、主机、仓库和模型，记录 HEAD 提交 ID。确认 UI 提示“使用已提交基线，不含未提交修改”。建立 Run 和协调 Step，显式标题避免提示正文成为任务名。
2. **执行**。在数据库事务中预分配 taskId/turnId 和启动标记。仅赢得状态条件更新的一方可以启动。内部创建函数使用这些 ID，校验取消标志、基线与实际 Worktree 后才发送首轮。先订阅事件再启动，事件处理按 Task、Turn 和 seq 过滤。普通 task_create 继续由后端生成 ID。
3. **解析**。answer 模式永不解析计划。plan 模式只接受成功结束的指定协调回合的最终助手正文，整段必须是一个 JSON 对象。拒绝未知字段、重复键、额外文本、工具输出和嵌套计划。解析失败展示原回复和重开入口，不自动重试。示例使用配置好的 targetKey。

```json
{
  "version": 1,
  "items": [
    {"title": "核对任务卡", "targetKey": "reviewer", "prompt": "逐条列出缺少的验收证据。"},
    {"title": "核对测试", "targetKey": "tester", "prompt": "检查测试覆盖，列出未验证场景。"}
  ]
}
```

4. **确认**。仅 awaitingPlan 可确认。核对当前版本、未取消、未停用、项目/主机未变化、目标仍可用、记忆未改变及预算。计划只允许编辑原有项或删除，至少一项，拒绝重复 ID 和新增 ID。已确认相同内容重放返回当前 Run，另一份内容报冲突。Worker 均从已展示的提交启动，不串接彼此的未提交改动。
5. **结果**。只用匹配回合的持久化数据。EndTurn 且有有效答复或可验证产物才记正常结束。MaxTokens、Refusal 记未完成，Error 记失败，Cancelled 记取消。缺失终态、断线和事件落后先补读。部分成功保留每项证据。验收脚本未执行显示“未验证”，不根据模型自述标绿。禁止自动执行项目脚本、创建 PR、推送、合并或删除 Worktree。保留原任务供用户审阅和清理。

## 5. 记忆与上下文

- 只允许从数据库查到的规范 Bot ID 组成固定路径。前端和模型不能提供文件名。检查父链及文件，拒绝越界、软链接、Windows 重解析点、异常硬链接和非普通文件。临时文件与目标同目录，使用独占创建和原子替换，失败保留旧版。串行化同 Bot 写入，替换前核对当前内容版本，外部编辑冲突保留用户草稿。覆盖空格、中文、换行和 UTF-8 边界。
- 首版用用户可审阅的 Markdown。允许用户把结果片段带入编辑器，必须预览并明确保存，模型回复不能直接写入。文件缺失与空内容按统一规则生成版本，使用现有 sha2 做内容版本标识。建议上限 16 KiB，超出拒绝并提示缩减，禁止静默截断规则。
- 新委托组装职责、项目规则、获准记忆、本次目标。Worker 只收到同 Bot、同项目的必要规则、记忆和获准的单项提示。历史会话、工具输出和其他项目不默认注入。保存或预览前检查常见密钥格式，命中时拒绝注入并提示用户清理，避免记录命中值。计划解析输入限制 32 KiB，单项提示 4 KiB，目标 8 KiB，摘要 2 KiB。限制按 UTF-8 字节计，DTO 冻结时写明其余上限。
- 用户编辑的记忆作为背景资料，不能决定权限、主机、配额或自动执行。确认前可见发送范围。注入内容将由对应 CLI 处理，可能进入现有 Task 历史、客户端同步和模型服务。清空记忆只影响以后注入，不能承诺擦除已发送内容。不将正文再复制进 Bot 审计、调试输出或诊断包，不读取或存储 Agent 凭据文件。

## 6. 授权与预算

| 层次 | 首版约束 | 拒绝或降级方式 |
|---|---|---|
| 项目与主机 | 单个已注册 Git 工作区。后端绑定本机或同一 SSH 主机，禁止任意 cwd、跨主机回退和自动换 Provider | 项目失效、无提交、主机变化、未授权模型均停止，提示重新配置 |
| 目录与策略 | 所有托管首轮固定 Ask、独立 Worktree，不继承 FullAuto 或额外可写根。核对 SessionSpec.additional_dirs 与 worktree.copyFiles，不让 Bot 默默复制用户文件 | 不能排除附加目录、自动复制或不能满足策略时拒绝启动，并说明原因。保留普通会话行为 |
| 执行权 | 用户发起即授权协调首轮，计划确认只授权这一批。工具审批和问卷仍经现有 Broker | 模型、网页和日志无法直接调用控制命令。调度器不代签。原会话显式接管后另计 |
| 规模 | 首版深度 1。建议默认每次最多 3 个 Worker、并行 2 个，上限各 4，且并行数不超过 Worker 数。每 Bot 同时一个活动 Run | 超出返回原因，不静默裁剪计划。沿用全局调度器，队列取消后不能再出队启动 |
| 硬限制 | 建议每日最多 20 个 Step，协调也计数。单 Step 启动后默认 30 分钟，含审批等待。无自动重试 | 按 UTC 日显示重置时间。事务预留，跨日未启动项重算，未启动取消释放，已启动不返还。超时请求取消并等确认 |
| Token | 可选每日阈值，按回合 input + output 结算，cached 已含在 input。统计只覆盖托管回合 | 属于事后计量，不能承诺实时金额上限。已设阈值且用量缺失则阻止新派发，允许用户检查后调整。并行在途可能超额 |

这些数值为初始设计值，由 WP-154 在样例和边界测试中固定。每次启动前重查预算、任务归属、停用和取消状态，超限时未启动的 Step 记录阻止原因并参与结果汇总。

**权限说明**。Worktree 隔离代码改动，Ask 的实际行为随 Provider 变化，见 [架构 §5.3](02-architecture.md)。两者都不提供操作系统沙箱。主界面明确展示执行主机、模型和工具风险。Braid 限制自身派发、审批与配置路径，无法仅靠提示词保证 CLI 不访问其他资源。首版只面向用户信任的本机/SSH 环境。模型自带的 MCP、网络、原生子代理和外部命令不在 Bot 调度计数内。后续无人值守接入前单独评估更强隔离。

## 7. 取消、崩溃与恢复

1. bot_run_cancel 和 bot_stop_all 先持久化取消意图，关闭选中的派发入口，处理排队、Worktree 准备、启动中和等待审批的竞争。只对仍匹配托管 taskId 和 turnId 的活动回合取消。取消检查和操作需在同一任务锁内完成，禁止误停用户后来开启的回合。停止全部针对调用时的活动集合，返回逐项结果。
2. 复用 SessionManager 的取消和关闭流程。取消超时、SSH 断开或进程状态未知，界面标记“待核实”，不假报已经停止。禁用托管回合的隐式自动重试。Task 被删除、用户在原会话接管或更改配置时，中止未启动项并显示原因。历史结果仍可查。
3. 应用启动在现有中断恢复之后核对非终态 Run。按保留的 ID 查 Task、Turn 和持久化事件，订阅落后时也走同一补读路径。已完成回合仅补写一次，等待确认的计划恢复展示。已保留但未启动、或无法证明已启动的项一律不重发，显示待核对，确认已停后记 interrupted。用户显式重开使用新 requestId。
4. 目标是每个 Step **至多启动一次**。数据库和外部进程之间无法原子提交，崩溃可能留下未执行项或未关联的 Worktree。保留可核对的 ID 和路径，发现遗留时提示人工检查，禁止盲删、自动重跑或覆盖未提交文件。退出时结束监听和计时器，未结算项交恢复流程。
5. 按原调度与事件语义测试。至少覆盖存储成功后启动前、创建 Task 后返回前、结束后汇总前、并发确认与取消、重复 seq、延迟到达和断线补读。任务进度以数据库为准，UI 不能成为唯一调度者。

## 8. 验证、升级与后续扩展

- **测试分层**。WP-154 固定 serde/ts-rs 和 mock 样例。155 用临时库测事务和迁移，156 用临时目录测文件边界和恶意 JSON。158/159 用临时 Git、可控时钟和 Mock Provider 做并发、故障注入及幂等。157/160 走 Vitest 与 mockApi。161 对照 [发布门槛](06-bots-plan.md) 跑 Playwright 和 Rust 联调。真实 CLI 或 SSH 的 Rust 测试标 `#[ignore]`，不让 CI 依赖个人账号。
- **升级**。在测试副本中从 0008 升级，验证普通任务、定时、工作流、搜索、旧客户端载荷不变。迁移前关闭使用数据库的进程，备份一致的数据库和 Bot 数据目录，覆盖 WAL 中尚未检查点的数据。旧程序遇到较新 schema 会拒绝打开，禁止只改 user_version。
- **回退**。先停新委托，取消并核对活动回合。优先停用 Bot 并保留新版数据。确需降级时另存升级后的完整副本，恢复匹配旧版本的升级前备份并说明恢复点后的数据差异。独立 Worktree 和远端进程需另外核对，数据库还原不会回滚 Git。
- **后续事件接入**。定时器或 GitHub 事件先转成有来源、可去重的待确认建议。CI 可用仓库、Run ID、尝试次数与规则 ID 组合去重。外部消息按不可信数据处理，绑定授权身份、项目和过期时间，限制重放和回传内容。移动端新增管理接口前另提网关版本与配对权限方案。后续自动推进单独授权，沿用原有手动默认值。
