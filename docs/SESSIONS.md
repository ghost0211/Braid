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
