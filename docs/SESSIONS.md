# 开发会话安排与提示词

> 每个会话对应一个工作包、一个分支、一个独立 worktree 目录。会话打开时，把**工作区设为该 worktree 目录**，再发对应提示词。
> 合并由协调会话（或你本人）按波次进行，开发会话不推送、不合并、不改 STATUS.md。

## 0. 总体节奏

| 波次 | 同时开几个会话 | 会话 | 开始条件 |
|---|---|---|---|
| W0 | 2 | A：WP-00 → WP-01；B：SP-01 | 现在 |
| W1 | 5 | WP-02、WP-10、WP-12、WP-15、WP-19 | W0 两个分支合并到 main |
| W2 | 6（可分两批，每批 3 个） | WP-11、WP-13、WP-16、WP-17、WP-20、WP-21 | W1 全部合并 |
| W3 | 2 | WP-14、WP-18 | W2 全部合并 |
| W4 | 1 | WP-23 | W3 全部合并 |

建议同时运行的开发会话不超过 5 个，否则合并与审阅跟不上。agy 与 Codex 桌面版可以混用来分摊配额，任务卡对工具没有要求。

## 1. 准备 worktree

在 `d:\proj\Braid` 主目录执行，开新波次前先确保 main 已是最新：

```powershell
cd d:\proj\Braid
git switch main
git pull
# 每个会话一条，示例：
git worktree add ..\Braid-wp15 -b wp/15-shell main
```

各会话的目录与分支：

| 会话 | 目录 | 分支 |
|---|---|---|
| A | `d:\proj\Braid-wp00` | `wp/00-01-foundation` |
| B | `d:\proj\Braid-sp01` | `sp/01-agy-acp` |
| WP-02 | `d:\proj\Braid-wp02` | `wp/02-mock` |
| WP-10 | `d:\proj\Braid-wp10` | `wp/10-store` |
| WP-12 | `d:\proj\Braid-wp12` | `wp/12-acp` |
| WP-15 | `d:\proj\Braid-wp15` | `wp/15-shell` |
| WP-19 | `d:\proj\Braid-wp19` | `wp/19-git` |
| WP-11 | `d:\proj\Braid-wp11` | `wp/11-core` |
| WP-13 | `d:\proj\Braid-wp13` | `wp/13-agy` |
| WP-16 | `d:\proj\Braid-wp16` | `wp/16-conversation` |
| WP-17 | `d:\proj\Braid-wp17` | `wp/17-composer` |
| WP-20 | `d:\proj\Braid-wp20` | `wp/20-panels` |
| WP-21 | `d:\proj\Braid-wp21` | `wp/21-settings` |
| WP-14 | `d:\proj\Braid-wp14` | `wp/14-bridge` |
| WP-18 | `d:\proj\Braid-wp18` | `wp/18-approvals` |
| WP-23 | `d:\proj\Braid-wp23` | `wp/23-m1-integration` |

每个 worktree 有独立的 `node_modules` 和 Rust `target`，首次构建较慢，也较占磁盘。

## 2. 通用提示词模板

除 W0 两个会话外，所有开发会话都用这个模板，替换 `{…}` 部分，再追加第 4 节中该工作包的"补充说明"：

```text
你负责 Braid 项目的工作包 {WP-xx 名称}。
当前工作区是该工作包专用的 git worktree，分支 {分支名}，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/tasks/{任务卡文件名}{前端工作包追加：、docs/03-ui-design.md、docs/ui/mockup.html}。
2. 阅读依赖工作包的交接说明：{docs/handoff/WP-yy.md，…}。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/{WP-xx}.md，最后告诉我分支名、验收结果摘要和遗留问题。

{补充说明}
```

## 3. W0 提示词（现在就开）

### 会话 A：WP-00 → WP-01（工作区 `d:\proj\Braid-wp00`）

```text
你负责 Braid 项目的地基：依次完成工作包 WP-00（工程脚手架与骨架占位）和 WP-01（领域模型与接口契约）。
当前工作区是专用 git worktree，分支 wp/00-01-foundation，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/README.md、docs/02-architecture.md、docs/03-ui-design.md、docs/04-dev-plan.md、docs/tasks/WP-00-scaffold.md、docs/tasks/WP-01-contracts.md。
2. 用几句话复述两个工作包的目标与验收标准、你的实现步骤，然后直接开工。

环境：Windows，Node v24、pnpm、cargo 1.98（stable）均已安装，没有 bun。依赖版本取当前最新稳定版并锁定。

要求：
- 先做 WP-00，验收通过后在本分支提交一次，再做 WP-01，验收通过后再提交。
- WP-00 的核心价值是一次性建好所有 crate、feature 目录和占位导出，让后续 5～6 个会话并行时不用改公共注册点；任务卡里的目录和导出名必须完全一致。
- WP-01 的类型以 docs/02-architecture.md 第 4～6 节为准。若发现文档本身有矛盾或遗漏，可以修正 02-architecture.md 并在 docs/contracts/CHANGELOG.md 记录，但破坏性的设计调整先问我。
- 不推送远端、不合并 main、不改 docs/STATUS.md。
- 完成后分别写 docs/handoff/WP-00.md 和 docs/handoff/WP-01.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

### 会话 B：SP-01 agy ACP 侦察（工作区 `d:\proj\Braid-sp01`）

```text
你负责 Braid 项目的调研任务 SP-01（agy ACP 侦察）。
当前工作区是专用 git worktree，分支 sp/01-agy-acp，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 第 5 节、docs/tasks/SP-01-agy-acp-spike.md，以及 docs/tasks/WP-12-acp-client.md、docs/tasks/WP-13-provider-agy.md（了解你的结论给谁用）。
2. 复述要回答的 12 个问题和你的实验步骤，然后直接开工。

要求：
- 用 Node.js 写一次性脚本放在 spikes/agy-acp/，直接与 `agy acp` 进行 JSON-RPC 通信，记录全部原始报文。
- 测试 workspace 放在系统临时目录的一次性 git 仓库里，不要让 agent 修改 Braid 仓库。
- 不要登出我的 agy 账号；验证未登录状态时用 --app-data-dir 指向空的临时目录。
- 用便宜的模型和简短提示，控制配额。
- 每条结论都要附报文片段或命令输出作为证据，无法确认的标"未确认"。
- 只改任务卡负责范围内的文件；不推送远端、不合并 main、不改 docs/STATUS.md。
- 完成后写 docs/research/agy-acp.md 和 docs/handoff/SP-01.md，最后告诉我分支名、关键结论，以及对 WP-12、WP-13 任务卡的修改建议。
```

## 4. 后续波次的补充说明

W1 的完整提示词已展开在第 6 节，可直接复制。其他波次按第 2 节模板填写，再把下面对应段落贴在末尾。

### W1

| 工作包 | 依赖 handoff | 补充说明 |
|---|---|---|
| WP-02 Mock | WP-00、WP-01 | fixtures 中的事件必须能被 braid-protocol 反序列化；前端 mockApi 与 Rust mock 使用同一份 fixture 文件，不要复制。参考 docs/research/agy-acp.md 让假数据贴近 agy 真实行为。 |
| WP-10 Store | WP-00、WP-01 | 先给出 rusqlite 与 sqlx 的选型理由再实现；并发追加与性能数字写进 handoff。 |
| WP-12 ACP | WP-00、WP-01、SP-01 | 先读 docs/02-architecture.md 5.1 节的共享进程池决定。以 docs/research/agy-acp.md 与 fixtures/raw/spike-agy-*.jsonl 为第一依据，规范与 agy 实际行为不一致时以实际行为为准并记录差异。先评估官方 crate `agent-client-protocol`。 |
| WP-15 应用壳 | WP-00、WP-01 | 视觉以 docs/ui/mockup.html 为准，做完截图对比放 docs/handoff/assets/。WP-02 未合并时 mockApi 返回空数据，可在本工作包内临时造少量假数据，但不要提交到 lib/ipc/mock*。 |
| WP-19 git | WP-00、WP-01 | 所有测试在临时仓库里跑，必须覆盖中文与空格路径；断言快照前后用户 index 不变。 |

### W2

| 工作包 | 依赖 handoff | 补充说明 |
|---|---|---|
| WP-11 Core | WP-02、WP-10、WP-19 | BraidCore 门面方法与 IPC 第 6.1 节一一对应，方便 WP-14 薄桥接。状态机严格按 02-architecture.md 4.2。 |
| WP-13 agy | WP-12、SP-01 | 真机测试标 #[ignore]；录制 fixtures 时使用临时仓库与便宜模型。 |
| WP-16 会话视图 | WP-02、WP-15 | 这是最重要的界面，优先保证 5000 条 item 的滚动性能与流式跟随体验；reducer 必须是纯函数并有充分单测。 |
| WP-17 输入框 | WP-02、WP-15 | worktree 开关在 M1 隐藏；队列与草稿逻辑要有单测。 |
| WP-20 右面板 | WP-02、WP-15 | CodeViewer 与 DiffViewer 封装成可复用组件放 components/code/。 |
| WP-21 设置引导 | WP-15 | 需要后端新增的 command 不要自己加，列在 handoff 中交给 WP-14。 |

### W3 / W4

| 工作包 | 依赖 handoff | 补充说明 |
|---|---|---|
| WP-14 桥接 | WP-11、WP-13、WP-19、WP-21、WP-18（若已完成） | 汇总各前端 handoff 中提出的 command 需求一并实现；用真实 agy 跑通任务卡中的全链路后再交付。 |
| WP-18 审批 | WP-16 | 键盘审批只在卡片聚焦时生效，避免误触。 |
| WP-23 联调 | 全部 M1 handoff | 你可以修改任何文件，但每处改动都要在 handoff 中列出原归属工作包。验收清单逐条对照 01-requirements.md 中 M1 的 P0 需求。 |

## 5. 合并流程（协调会话执行）

每个波次全部会话报告完成后，在 `d:\proj\Braid` 主目录的协调会话中说"合并 W1"即可。协调会话会：
1. 逐个审阅分支的 handoff 与 diff，检查是否越界修改。
2. 按"先 Rust 后前端"的顺序合并到本地 main，解决冲突，运行 `pnpm check`。
3. 更新 STATUS.md，展示结果，等你确认后再推送。
4. 清理已合并的 worktree，并为下一波次创建新的 worktree。

## 6. W1 提示词（直接复制）

五个会话互不依赖，可以同时开。WP-15 是前端，其余四个是 Rust。

### WP-02 Mock（工作区 `d:\proj\Braid-wp02`）

```text
你负责 Braid 项目的工作包 WP-02（Mock Provider、fixtures、前端 mockApi）。
当前工作区是该工作包专用的 git worktree，分支 wp/02-mock，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/tasks/WP-02-mock-provider.md、docs/research/agy-acp.md。
2. 阅读交接说明：docs/handoff/WP-00.md、docs/handoff/WP-01.md、docs/handoff/SP-01.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-02.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- fixtures 中的事件必须能被 braid-protocol 反序列化，可参考 crates/braid-protocol/tests/samples/。
- 前端 mockApi 与 Rust mock 使用同一份 fixture 文件，不要复制。
- 参考 docs/research/agy-acp.md 与 fixtures/raw/spike-agy-*.jsonl，让假数据的节奏和内容贴近 agy 真实行为（如工具调用先 in_progress、审批前转 pending、只有允许一次和拒绝两个审批选项）。
```

### WP-10 Store（工作区 `d:\proj\Braid-wp10`）

```text
你负责 Braid 项目的工作包 WP-10（SQLite 持久化）。
当前工作区是该工作包专用的 git worktree，分支 wp/10-store，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/tasks/WP-10-store.md。
2. 阅读交接说明：docs/handoff/WP-00.md、docs/handoff/WP-01.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-10.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 先给出 rusqlite 与 sqlx 的选型理由再实现。
- provider_configs 的 config_json 中会存放 processMode 等 Provider 级配置（见 02-architecture.md 5.1），保持为自由 JSON。
- 并发追加与性能实测数字写进 handoff。
```

### WP-12 ACP（工作区 `d:\proj\Braid-wp12`）

```text
你负责 Braid 项目的工作包 WP-12（通用 ACP 客户端与共享进程池）。
当前工作区是该工作包专用的 git worktree，分支 wp/12-acp，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 5 节，5.1 是共享进程池决定）、docs/tasks/WP-12-acp-client.md、docs/research/agy-acp.md。
2. 阅读交接说明：docs/handoff/WP-00.md、docs/handoff/WP-01.md、docs/handoff/SP-01.md；浏览 fixtures/raw/spike-agy-*.jsonl 与 spikes/agy-acp/acp-client.mjs。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型、Provider trait）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-12.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 以 SP-01 的实测报文为第一依据，规范与 agy 实际行为不一致时以实际行为为准，并在 handoff 中列出差异。
- 先评估官方 crate agent-client-protocol 能否容忍 agy 的非标准字段，再决定是否自写类型。
- 本工作包不接真实 agy（那是 WP-13），测试全部用假 agent 与 spike 报文回放。
- 子进程清理要覆盖整棵进程树，验收时检查 conhost 与 MCP 子进程也被结束。
```

### WP-15 应用壳（工作区 `d:\proj\Braid-wp15`）

```text
你负责 Braid 项目的工作包 WP-15（应用壳、设计系统、侧栏、命令面板）。
当前工作区是该工作包专用的 git worktree，分支 wp/15-shell，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md、docs/tasks/WP-15-app-shell.md，并在浏览器打开 docs/ui/mockup.html 对照。
2. 阅读交接说明：docs/handoff/WP-00.md、docs/handoff/WP-01.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-15.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 视觉以 docs/ui/mockup.html 为准，做完截图对比放 docs/handoff/assets/。
- WP-02（mockApi）与你同时开发，当前 mockApi 返回空数据。需要演示数据时在你的负责范围内放临时假数据（如 app/dev-fixtures.ts），不要改 lib/ipc/mock*，合并 WP-02 后再切换。
- ui store 的对外 API（selectTask、setView、openRightPanel 等）会被其他前端工作包依赖，签名按任务卡写，不要随意改。
- 替换占位应用时同步更新 apps/desktop/src/App.test.tsx。
```

### WP-19 git（工作区 `d:\proj\Braid-wp19`）

```text
你负责 Braid 项目的工作包 WP-19（git 状态、轮次快照与 diff）。
当前工作区是该工作包专用的 git worktree，分支 wp/19-git，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 8 节）、docs/tasks/WP-19-git.md。
2. 阅读交接说明：docs/handoff/WP-00.md、docs/handoff/WP-01.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-19.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 所有测试在临时仓库里跑，必须覆盖中文与空格路径、空仓库、二进制文件。
- 断言快照前后用户的 index 与 git status 完全不变。
- WP-12 与你同时开发 braid-core::process，你这里先在本 crate 内设置 CREATE_NO_WINDOW，不要依赖它。
```

## 7. W2 提示词（直接复制）

六个会话互不依赖，可以同时开。WP-11、WP-13 是 Rust，其余四个是前端。

前端三个会话（WP-16、WP-17、WP-20）有一处交叉：Composer 的 `/` 命令、Plan 面板、Changes 的轮次列表都需要读会话事件，而 transcript store 由 WP-16 同时开发。约定如下：
- WP-16 在 `stores/transcript.ts` 导出这几个 hook：`useAvailableCommands(taskId)`、`useLatestPlan(taskId)`、`useTurns(taskId)`、`usePendingPermissions(taskId)`、`useLastActivityText(taskId)`。
- WP-17、WP-20 在自己的 feature 目录里写同名的临时实现（文件名 `transcript-shim.ts`，直接用 `api.taskEvents` 与 `api.onTaskEvent` 做最小实现），合并时由协调会话替换成 WP-16 的正式实现。

### WP-11 Core（工作区 `d:\proj\Braid-wp11`）

```text
你负责 Braid 项目的工作包 WP-11（核心会话管理）。
当前工作区是该工作包专用的 git worktree，分支 wp/11-core，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 4.2、5、7、8 节）、docs/tasks/WP-11-core.md。
2. 阅读交接说明：docs/handoff/WP-01.md、docs/handoff/WP-02.md、docs/handoff/WP-10.md、docs/handoff/WP-19.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约（braid-protocol、IPC 类型、Provider trait）需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-11.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- braid-core 不依赖 braid-acp 或任何具体 Provider，只面向 Provider trait；集成测试用 MockProvider::new().with_speed(1000.0)。
- 事件先 store.events().append 拿到信封，再广播；任务运行时字段用 tasks().update_runtime（见 WP-10 handoff）。
- 每轮开始 snapshot 记 baseline，结束 snapshot 记 end_tree；同一操作里需要多次 diff 时先 snapshot 再传 DiffTarget::Tree（见 WP-19 handoff）。
- MockProvider 的 respond_permission 不会发 PermissionResolved，由 ApprovalBroker 统一发出。
- BraidCore 门面方法与 02-architecture.md 第 6.1 节一一对应，方便 WP-14 薄桥接。
```

### WP-13 agy（工作区 `d:\proj\Braid-wp13`）

```text
你负责 Braid 项目的工作包 WP-13（agy Provider）。
当前工作区是该工作包专用的 git worktree，分支 wp/13-agy，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 第 5 节、docs/tasks/WP-13-provider-agy.md、docs/research/agy-acp.md。
2. 阅读交接说明：docs/handoff/SP-01.md、docs/handoff/WP-12.md（重点 AcpFlavor、configure_session、env_remove、进程池用法）。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；需要改 braid-acp 时先停下来告诉我，不要直接改。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-13.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 本机 agy 已更新到 1.5.24，开工时先 agy --version 确认，任务卡中的事实若与实测不符以实测为准并记录。
- 真机测试标 #[ignore]；在系统临时目录的一次性 git 仓库中运行，使用便宜模型和简短提示控制配额。
- 不要登出我的 agy 账号。
```

### WP-16 会话视图（工作区 `d:\proj\Braid-wp16`）

```text
你负责 Braid 项目的工作包 WP-16（会话视图）。
当前工作区是该工作包专用的 git worktree，分支 wp/16-conversation，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md（重点 4.3、4.4）、docs/tasks/WP-16-conversation.md，并在浏览器打开 docs/ui/mockup.html 对照。
2. 阅读交接说明：docs/handoff/WP-02.md、docs/handoff/WP-15.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-16.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 这是用户停留最久的界面，优先保证 long.jsonl（5000 条）的滚动性能与流式跟随体验；reducer 必须是纯函数并有充分单测。
- stores/transcript.ts 必须导出 useAvailableCommands、useLatestPlan、useTurns、usePendingPermissions、useLastActivityText 五个 hook，WP-17、WP-20、WP-18、WP-32 会用到，签名写进 handoff。
- 审批条目渲染 features/approvals 导出的 ApprovalCard（目前是占位，WP-18 实现），把需要传入的 props 写进 handoff。
- 基础组件与 ui store 用法见 WP-15 handoff；不要改 app/ 下的文件。
```

### WP-17 输入框（工作区 `d:\proj\Braid-wp17`）

```text
你负责 Braid 项目的工作包 WP-17（输入框与新建任务页）。
当前工作区是该工作包专用的 git worktree，分支 wp/17-composer，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md（重点 4.5、4.7）、docs/tasks/WP-17-composer.md，并在浏览器打开 docs/ui/mockup.html 的"新建任务"视图对照。
2. 阅读交接说明：docs/handoff/WP-02.md、docs/handoff/WP-15.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-17.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- `/` 命令列表需要 useAvailableCommands(taskId)，该 hook 由 WP-16 同时开发。请在 features/composer/transcript-shim.ts 写同名临时实现（用 api.taskEvents 与 api.onTaskEvent 找最新的 commandsAvailable 事件），合并时会替换。
- worktree 开关在 M1 隐藏；队列与草稿逻辑要有单测。
- 基础组件与 store 用法见 WP-15 handoff；不要改 app/ 下的文件。
```

### WP-20 右面板（工作区 `d:\proj\Braid-wp20`）

```text
你负责 Braid 项目的工作包 WP-20（右面板 Changes / Plan / Files / Info）。
当前工作区是该工作包专用的 git worktree，分支 wp/20-panels，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md（重点 4.6）、docs/tasks/WP-20-changes-panel.md，并在浏览器打开 docs/ui/mockup.html 对照右侧面板。
2. 阅读交接说明：docs/handoff/WP-02.md、docs/handoff/WP-15.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-20.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- Plan 面板需要 useLatestPlan(taskId)，Changes 的轮次切换需要 useTurns(taskId)，这两个 hook 由 WP-16 同时开发。请在 features/changes/transcript-shim.ts 写同名临时实现（用 api.taskEvents 与 api.onTaskEvent），PlanPanel 从这里导入，合并时会替换。
- CodeViewer 与 DiffViewer 封装成可复用组件放 components/code/，用法写进 handoff。
- mock 数据：task-idle-unread 与 /mock tool-heavy 关联 3 个文件的 diff，fileRead 支持文本、二进制与越界报错（见 WP-02 handoff）。
- 不要改 app/ 下的文件。
```

### WP-21 设置与引导（工作区 `d:\proj\Braid-wp21`）

```text
你负责 Braid 项目的工作包 WP-21（设置与首次启动引导）。
当前工作区是该工作包专用的 git worktree，分支 wp/21-settings，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md（重点 4.10、4.11、5、6）、docs/tasks/WP-21-settings-onboarding.md。
2. 阅读交接说明：docs/handoff/WP-01.md、docs/handoff/WP-02.md、docs/handoff/WP-15.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；发现契约需要改动时，先停下来告诉我。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-21.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 设置读写走 WP-15 的 useSettingsStore；Provider 卡片里的"进程模式（共享 / 每任务独立）"读写 provider_configs.config_json.processMode（见 02-architecture.md 5.1）。
- 后端尚未提供的 command（如 provider 配置读写）不要自己加到契约里，列在 handoff 中交给 WP-14；mock 下先用本地状态模拟。
- 启动是否进入引导的判断导出为 shouldShowOnboarding()，WP-15 的 bootstrap 会在合并时接入，不要改 app/ 下的文件。
```

## 8. W3 提示词（WP-14 可提前开工）

WP-11、WP-13、WP-19、WP-21 均已合并，WP-14 的全部前置依赖已就绪，可以先与仍在开发的 WP-16、WP-20 并行启动。WP-18 需等 WP-16 合并后再开。

### WP-14 Tauri 桥接与真实 API（工作区 `d:\proj\Braid-wp14`）

```text
你负责 Braid 项目的工作包 WP-14（Tauri 桥接与真实 API）。
当前工作区是该工作包专用的 git worktree，分支 wp/14-bridge，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 5、6、9、10 节）、docs/tasks/WP-14-tauri-bridge.md。
2. 阅读交接说明：docs/handoff/WP-01.md、docs/handoff/WP-11.md、docs/handoff/WP-13.md、docs/handoff/WP-15.md、docs/handoff/WP-17.md、docs/handoff/WP-21.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 核心负责范围是 apps/desktop/src-tauri/** 与 apps/desktop/src/lib/ipc/tauri.ts。
- WP-21 handoff 提出的兼容新增命令（provider_config_get/set、diagnostics_paths/open_dir/export）按 02-architecture.md 第 10 节流程属于兼容追加，你可以同步更新 braid-protocol、执行 pnpm gen:types、更新 lib/ipc/types.ts、lib/ipc/mock.ts、docs/contracts/CHANGELOG.md，并将 features/settings/provider-meta.ts 与 AdvancedSection.tsx 接入真实 IPC，同时将 provider_configs.config_json（processMode、executable、extraArgs、env）注入 AgyProvider。
- 严禁修改 features/conversation/**、features/changes/**、features/plan/**、stores/transcript.ts、components/markdown/**、components/code/**（WP-16 与 WP-20 正在并行开发中）。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-14.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 核对 WP-15 与 WP-17 handoff 的桌面端要求：decorations: false 与窗口控制/拖动权限、dialog 插件（plugin:dialog|open）、opener、notification、window-state；以及 Windows 下 Tauri 原生拖放是否拦截浏览器 HTML5 拖放（按需调整 dragDropEnabled）。
- 退出应用时按 WP-11、WP-13 handoff 依次调用 core.shutdown() 与 provider.shutdown_pool()（限时 3s），确保无残留 agy 与 MCP 子进程。
- 当前 WP-16（会话流）、WP-20（Changes 面板）和 WP-18（审批 UI）尚未合入，真机验收（真实 agy：新建任务 → 流式事件 → 改文件 → diff_task / diff_file → 审批允许/拒绝 → 停止 → 重启历史恢复）请在真实 Tauri WebView2 环境中通过前端 api.* 与已有侧栏/Composer 完整验证并记录证据（测试工作区放在系统临时目录，用便宜模型，不要改 Braid 仓库，不要登出账号）。完整 UI 视觉联调留到 WP-23。
```

### WP-18 审批卡片、收件箱、策略（工作区 `d:\proj\Braid-wp18`）

```text
你负责 Braid 项目的工作包 WP-18（审批卡片、收件箱、策略）。
当前工作区是该工作包专用的 git worktree，分支 wp/18-approvals，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md（重点 4.4 审批条目、4.9 审批收件箱、6 快捷键）、docs/tasks/WP-18-approvals.md。
2. 阅读交接说明：docs/handoff/WP-02.md、docs/handoff/WP-15.md、docs/handoff/WP-16.md（重点 ApprovalCardProps 契约）。
3. 查看 apps/desktop/src/features/conversation/ConversationView.tsx 中 ApprovalCard 的挂载方式，以及 apps/desktop/src/app/Titlebar.tsx 中 ApprovalBadge 的挂载方式。
4. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件（apps/desktop/src/features/approvals/** 与 apps/desktop/src/stores/approvals.ts）；不要改 app/**、features/conversation/**、lib/ipc/** 或任何 Rust 文件（WP-14 正在并行开发中）。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-18.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- ApprovalCard 必须严格对齐 WP-16 handoff 中的 ApprovalCardProps 契约；按钮点击调用 api.approvalRespond(taskId, requestId, optionId)，不要直接改 transcript store。
- 键盘 Y/A/N 仅在卡片聚焦（或收件箱打开聚焦）时生效，避免输入文本时误触；且当 agent 未提供对应 option（如 agy 仅提供 allowOnce/rejectOnce）时该快捷键无效。
- 全局 approvals store 的初始化与订阅（approvalListPending + onTaskEvent）放在 ApprovalBadge（始终挂载在 Titlebar）挂载时自动启动并清理，无需改动 app/bootstrap.ts。
- 新审批到来且用户不在该任务时，通过 WP-15 的 toast(msg, "approval") 提示。
- mock 数据参考 WP-02 handoff：启动即有 1 条预置待审批（task-awaiting），对任意空闲任务发 /mock permission 可触发第 2 条，在 fullAuto 任务上发 /mock permission 会触发 byPolicy: true。
```

## 9. W4 提示词（M1 联调与验收）

M1 全部功能工作包（W0–W3）均已合并，只开这 1 个会话完成 M1 整机联调、修跨模块 bug 并出具验收报告。

### WP-23 M1 联调与验收（工作区 `d:\proj\Braid-wp23`）

```text
你负责 Braid 项目的工作包 WP-23（M1 联调与验收）。
当前工作区是该工作包专用的 git worktree，分支 wp/23-m1-integration，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/01-requirements.md（重点里程碑为 M1 的全部 P0 需求与第 5 节 NFR）、docs/02-architecture.md、docs/03-ui-design.md、docs/tasks/WP-23-m1-integration.md。
2. 浏览前面已合并工作包的交接说明（重点 WP-13、WP-14、WP-15、WP-16、WP-17、WP-18、WP-20、WP-21），尤其留意各 handoff 的「遗留问题」。
3. 用几句话复述验收目标、已知待修跨模块问题和你的联调计划，然后直接开工，不需要等我确认。

规则：
- 你可以修改任何需要修复跨模块 bug 的文件，但每处修改都必须在 docs/handoff/WP-23.md 中列出（文件路径、修改原因、原归属 WP）。
- 若涉及契约调整，破坏性变更先停下来问我；兼容追加按 02-architecture.md 第 10 节记录并重新 pnpm gen:types。
- 不推送远端、不合并 main；也不要直接改 docs/STATUS.md（未修复缺陷清单与 M1 验收结论写入 docs/handoff/WP-23.md，由合并者统一同步进 STATUS.md）。
- 不要登出我的 agy 账号；真实桌面端联调时使用隔离的 BRAID_DATA_DIR 与临时工作区（测本仓库时请克隆到系统临时目录作为测试 Workspace，不要让 agent 直接改动本 worktree）。
- 使用便宜模型（如 gemini-4-hydrogen / low）和简短提示控制配额。
- 完成后运行 pnpm check 全绿，写 docs/handoff/WP-23.md（即 M1 验收报告），在本分支提交，最后告诉我分支名、P0 验收汇总、实测性能数据、修复清单和遗留问题。

重点联调与待排查项：
1. 整机真实 UI 联调（pnpm dev + 真实 agy 1.5.24）：完整走通首次引导 → 添加工作区 → 新建任务（含新建页与 mockup 视觉对照）→ 流式回复（Markdown/思考/工具/计划/文件改动）→ 审批卡片与收件箱（允许一次/拒绝、Y/A/N 快捷键、FullAuto 策略）→ 右面板 Changes/Plan/Files/Info（diff 与点击联动）→ 停止与排队 → 设置（主题/密度/字号、Provider 共享池与每任务模式、诊断目录/导出）→ 重启恢复历史 → 退出无残留 agy/MCP 进程。
2. 修复已知小问题：WP-18 观察到已取消任务（task-cancelled）在「本轮已取消」上方保留了流式光标，请检查 stores/transcript.ts（turnCompleted/error 时是否应统一结束所有未完成项的 streaming 状态）以及 mock seed，并补单测。
3. 真实场景回归：至少在 2 个真实仓库（其中 1 个为本仓库的临时克隆副本，另 1 个为含中文空格路径的临时仓库）各完成 1 个真实开发任务。
4. 5 并发 agy 任务压力测试：验证共享进程池行为，实测记录 CPU、Braid 自身内存（不含 agent 进程，目标空闲 ≤ 250MB）、任务切换耗时（目标 < 100ms）与 UI 帧率。
5. 核对 WP-13 的 agy fixtures 与本次实测是否一致，如有漂移用录制工具更新并同步确认 mock 回放与 reducer 快照通过。
```
