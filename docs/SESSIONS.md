# 开发会话安排与提示词

> 每个会话对应一个工作包、一个分支、一个独立 worktree 目录。会话打开时，把**工作区设为该 worktree 目录**，再发对应提示词。
> 合并由协调会话（或你本人）按波次进行，开发会话不推送、不合并、不改 STATUS.md。

## Braid Bots v0.9.0 派工入口（规划）

本轮使用 [派工表与可复制启动词](./06-bots-plan.md) 和 [技术方案](./07-bots-design.md)。先核对 WP-153 文档所在提交，再派 [WP-154 契约与 Mock](./tasks/WP-154-bot-contract.md)。该包验收后可并行启动 WP-155、156、157。下方 W0 等编号属于早期批次。

## 0. 总体节奏

| 波次 | 同时开几个会话 | 会话 | 开始条件 |
|---|---|---|---|
| W0 | 2 | A：WP-00 → WP-01；B：SP-01 | 现在 |
| W1 | 5 | WP-02、WP-10、WP-12、WP-15、WP-19 | W0 两个分支合并到 main |
| W2 | 6（可分两批，每批 3 个） | WP-11、WP-13、WP-16、WP-17、WP-20、WP-21 | W1 全部合并 |
| W3 | 2 | WP-14、WP-18 | W2 全部合并 |
| W4 | 1 | WP-23 | W3 全部合并（M1 已完成） |
| W5-A | 5 | WP-30、WP-31、WP-32、WP-33、WP-35 | M1 已合并 |
| W5-B | 1 | WP-34 | WP-30、WP-31 合并后（避免与 WP-31 冲突 session.rs，且需 agy+Codex 双机恢复验收） |
| W5-C | 1 | WP-36 | M2 全部合并（已完成） |
| W5-D | 1 | WP-37 | WP-36 已合并（已完成） |
| W5-E | 1 | WP-38 | WP-37 已合并（已完成） |
| W5-F | 1 | WP-39 | WP-38 已合并（已完成，`v0.1.0-alpha.1` 已发布） |
| W6-A | 3 | WP-44、WP-45、WP-47 | `v0.1.0-alpha.1` 实测反馈打磨（三包文件边界完全隔离，可并行开） |
| W6-B | 1 | WP-46 | WP-44、WP-45、WP-47 已合并（进行中：SSH 远程 Agent 与完整远程工作区） |
| W6-C | 3 | WP-48、WP-49、WP-53 | WP-46 合并后三路并行（WP-48 UI/项目管理/额度刷新；WP-49 导入历史会话；WP-53 设置页 Codex 布局） |
| W6-D / W6-E | 9（分批） | WP-54 ~ WP-62 | 已全部合入 `main` 并发布 `v0.1.0-alpha.4` |
| M3-A | 3 | WP-63、WP-64、WP-65 | `v0.1.0-alpha.4` 后三路并行（WP-63 圆点间距/搜索跳转/定时终态/引导跳过；WP-64 OpenCode；WP-65 Pi Agent） |
| M3-B | 3 | WP-41、WP-42、WP-43 | M3-A 合并后三路并行（已合并：集成终端、跨 Agent 转交、产物面板） |
| M3-C | 2 | WP-66、WP-67 | 已合入 `main` 并发布 `v0.1.0-alpha.6` |
| M4 / W7 | 2 | WP-51、WP-68 | 已合入 `main` 并发布正式版 `v0.1.0`（2026-12-08） |
| v0.1.1 | 2（串行） | WP-69、WP-70 | 已合入 `main` 并发布正式版 `v0.1.1`（2026-12-08） |
| v0.1.2 | 2（串行） | WP-71、WP-72 | 已合入 `main` 并发布正式版 `v0.1.2`（2026-12-09） |
| v0.1.3 | 2（串行） | WP-73、WP-74 | 已合入 `main` 并发布正式版 `v0.1.3`（2026-12-09） |
| v0.2.0-W1 | 1 | WP-75 | 已合入 `main`（多 Agent 并排对比模式 FR-HND-02，契约 v1.17 + 迁移 0008） |
| v0.2.0-W2 | 2（并行） | WP-76、WP-77 | 已合入 `main` 并通过全量回归（WP-76 契约 v1.18，WP-77 契约 v1.19，仅 1 处 CHANGELOG 冲突） |
| v0.2.0-W3 | 2（并行） | WP-78、WP-79 | 已合入 `main` 并发布正式版 `v0.2.0`（2026-12-10） |
| v0.2.1 | 7（收口完成） | WP-80 ~ WP-86 | 已全部合入 `main` 并发布正式版 `v0.2.1`（2026-12-10，覆盖契约 v1.20–v1.23，含用量报销仪表盘、SSH 远程 Pi/OpenCode/自定义 ACP、侧栏上下隔离与原生 Claude Code Provider） |
| v0.4.0-W1 | 3（零冲突并行） | WP-87、WP-89、WP-90 | 全部三路（WP-87 `braid-server`、WP-89 原生 Android 客户端、WP-90 交互式问卷与 `-32602` 防损，契约 `v1.24`）均已零冲突合入 `main` 并通过全量回归 |
| v0.4.0-W2 | 4（零冲突并行） | WP-88、WP-91、WP-92、WP-93 | 全部四路（WP-88 契约 `v1.25`、WP-91 全 Agent 问卷与 Pi 刹停/`/reload`+`/compact`、WP-92 用量统计页去报销化与订阅额度周期台账契约 `v1.26`、WP-93 会话悬浮滚动条与 Providers 高密度重构）均已合入 `main` 并通过全量回归 |
| v0.4.0-W3 | 1 | WP-94 | 原生 Android 客户端体验重构与核心缺陷修复（Y700 Termux 本地执行），已合入 `main` 并通过全量回归 |
| v0.4.1-W1 | 3（零冲突并行） | WP-95、WP-96、WP-97 | 已全部零冲突合入 `main` 并发布 `v0.4.0` 正式版（2026-12-14） |
| v0.5.0-W1 | 4（零冲突并行） | WP-98、WP-99、WP-100、WP-101 | 已全部零冲突合入 `main` 并通过全量 `pnpm check`（55 文件 426 前端用例 + 538 Rust 用例） |
| v0.5.0-W2 | 3（并行） | WP-102、WP-103、WP-104 | 已全部合入 `main` 并通过全量 `pnpm check`（58 文件 450 前端用例 + 575 Rust 用例；契约 `v1.30` / `v1.31`） |
| v0.6.0-W1 | 4（并行） | WP-105、WP-106、WP-107、WP-108 | 已全部合入本地 `main` 并通过全量 `pnpm check`（61 文件 511 前端用例 + Rust 全 workspace 与 CI 空环境回归；契约 `v1.34` / `v1.35`） |
| v0.6.0-W2 | 4（并行） | WP-109、WP-110、WP-111、WP-112 | 已全部合入本地 `main` 并通过全量 `pnpm check`（65 文件 544 前端用例 + Rust 全 workspace 与 CI 空环境回归；契约 `v1.36` / `v1.37`） |
| v0.6.0-W3 | 4（并行） | WP-113、WP-114、WP-115、WP-116 | 已全部合入本地 `main` 并通过全量 `pnpm check`（70 文件 585 前端用例 + Rust 全 workspace 与 CI 空环境回归；契约 `v1.38` / `v1.39` / `v1.40`） |
| v0.6.0-W4 | 4（并行） | WP-117、WP-118、WP-119、WP-120 | 已全部合入本地 `main` 并通过全量 `pnpm check`（73 文件 616 前端用例 + Rust 全 workspace 与 CI 空环境回归；契约 `v1.41` / `v1.42` / `v1.43`） |
| v0.6.0-Skins | 2（串行） | WP-121 → WP-122 | 全部合入本地 `main` 并通过全量 `pnpm check`（75 文件 627 前端用例 + Rust 全 workspace 与 CI 空环境回归；契约 `v1.44` / `v1.45`） |
| v0.6.2-Polish | 4（并行） | WP-123、WP-124、WP-125、WP-126 | 已全部零冲突合入 `main` 并清理 worktree（SSH 文档自动上传契约 `v1.46`、额度空档核验忽略、长会话发送卡顿根治、六大工作区视觉风格统一与看板表格排版修复） |
| v0.6.3–v0.6.4 | 2（市场皮肤） | WP-127、WP-128 | 已全部合入并推送 `origin/main`（`v0.6.4` 已发布；官方皮肤市场扩至 15 套，含模型选择器 SSH 标签页、自定义协作模板 `v1.47`、壁纸毛玻璃透底与单极性皮肤主题锁定） |
| v0.7.0-W1 | 4（零冲突并行） | WP-129、WP-130、WP-131、WP-132 | 已全部零代码冲突合入本地 `main` 并清理 worktree（全量 `pnpm check` 一次性通过：前端 79 文件 / 684 用例 + Rust 698 用例，契约 `v1.48` / `v1.49` / `v1.50`） |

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
| WP-30 | `d:\proj\Braid-wp30` | `wp/30-codex` |
| WP-31 | `d:\proj\Braid-wp31` | `wp/31-worktree` |
| WP-32 | `d:\proj\Braid-wp32` | `wp/32-board` |
| WP-33 | `d:\proj\Braid-wp33` | `wp/33-usage` |
| WP-34 | `d:\proj\Braid-wp34` | `wp/34-resume` |
| WP-35 | `d:\proj\Braid-wp35` | `wp/35-review` |
| WP-36 | `d:\proj\Braid-wp36` | `wp/36-ui-codex` |
| WP-37 | `d:\proj\Braid-wp37` | `wp/37-context-quota-effort` |
| WP-38 | `d:\proj\Braid-wp38` | `wp/38-ci-release` |
| WP-39 | `d:\proj\Braid-wp39` | `wp/39-ci-toolchain-pin` |
| WP-44 | `d:\proj\Braid-wp44` | `wp/44-quota-settings-polish` |
| WP-45 | `d:\proj\Braid-wp45` | `wp/45-slash-commands-and-branches` |
| WP-46 | `d:\proj\Braid-wp46` | `wp/46-ssh-remote-agents` |
| WP-47 | `d:\proj\Braid-wp47` | `wp/47-titlebar-shell-updater` |
| WP-48 | `d:\proj\Braid-wp48` | `wp/48-sidebar-effort-quota-polish` |
| WP-49 | `d:\proj\Braid-wp49` | `wp/49-import-external-sessions` |
| WP-53 | `d:\proj\Braid-wp53` | `wp/53-settings-codex-layout` |
| WP-63 | `d:\proj\Braid-wp63` | `wp/63-timeline-search-schedule-polish` |
| WP-64 | `d:\proj\Braid-wp64` | `wp/64-provider-opencode` |
| WP-65 | `d:\proj\Braid-wp65` | `wp/65-provider-pi` |
| WP-41 | `d:\proj\Braid-wp41` | `wp/41-terminal` |
| WP-42 | `d:\proj\Braid-wp42` | `wp/42-handoff` |
| WP-43 | `d:\proj\Braid-wp43` | `wp/43-artifacts` |
| WP-66 | `d:\proj\Braid-wp66` | `wp/66-composer-scroll-opencode-usage-sync` |
| WP-67 | `d:\proj\Braid-wp67` | `wp/67-provider-models-refresh-and-pi-scope` |
| WP-51 | `d:\proj\Braid-wp51` | `wp/51-e2e-perf` |
| WP-68 | `d:\proj\Braid-wp68` | `wp/68-external-sync-align` |
| WP-69 | `d:\proj\Braid-wp69` | `wp/69-instant-prompt-dispatch` |
| WP-70 | `d:\proj\Braid-wp70` | `wp/70-accordion-turn-timeline` |
| WP-71 | `d:\proj\Braid-wp71` | `wp/71-external-sync-tail-refresh` |
| WP-72 | `d:\proj\Braid-wp72` | `wp/72-timeline-and-spinner-polish` |
| WP-73 | `d:\proj\Braid-wp73` | `wp/73-provider-update-and-no-flash` |
| WP-74 | `d:\proj\Braid-wp74` | `wp/74-sidebar-scratch-section` |
| WP-75 | `d:\proj\Braid-wp75` | `wp/75-multi-agent-compare` |
| WP-76 | `d:\proj\Braid-wp76` | `wp/76-workflow-efficiency-and-pi-plan` |
| WP-77 | `d:\proj\Braid-wp77` | `wp/77-generic-acp-provider` |
| WP-78 | `d:\proj\Braid-wp78` | `wp/78-i18n-and-a11y` |
| WP-79 | `d:\proj\Braid-wp79` | `wp/79-product-readme` |
| WP-80 | `d:\proj\Braid-wp80` | `wp/80-right-panel-overflow-and-locale-signpost` |
| WP-81 | `d:\proj\Braid-wp81` | `wp/81-conversation-scroll-restore` |
| WP-82 | `d:\proj\Braid-wp82` | `wp/82-usage-analytics-dashboard` |
| WP-83 | `d:\proj\Braid-wp83` | `wp/83-ssh-remote-pi-agent` |
| WP-84 | `d:\proj\Braid-wp84` | `wp/84-sidebar-scratch-dock` |
| WP-85 | `d:\proj\Braid-wp85` | `wp/85-ssh-remote-opencode-and-custom-acp` |
| WP-86 | `d:\proj\Braid-wp86` | `wp/86-provider-claude-code` |
| WP-87 | `d:\proj\Braid-wp87` | `wp/87-remote-gateway-server` |
| WP-88 | `d:\proj\Braid-wp88` | `wp/88-remote-gateway-desktop-ui` |
| WP-89 | Ubuntu 远端 `../Braid-wp89` | `wp/89-android-client` |
| WP-90 | `d:\proj\Braid-wp90` | `wp/90-interactive-questionnaire` |
| WP-91 | `d:\proj\Braid-wp91` | `wp/91-universal-agent-questionnaires` |
| WP-92 | `d:\proj\Braid-wp92` | `wp/92-usage-quota-cycles` |
| WP-93 | `d:\proj\Braid-wp93` | `wp/93-scrollbar-and-providers-ui` |
| WP-94 | Y700 Termux `~/workspace/Braid` | `wp/94-android-overhaul` |
| WP-95 | `d:\proj\Braid-wp95` | `wp/95-core-fixes-artifacts-settings` |
| WP-96 | `d:\proj\Braid-wp96` | `wp/96-shell-ux-and-info-polish` |
| WP-97 | `d:\proj\Braid-wp97` | `wp/97-design-system-and-docs` |
| WP-98 | `d:\proj\Braid-wp98` | `wp/98-conversation-find` |
| WP-99 | `d:\proj\Braid-wp99` | `wp/99-braid-cli-mcp` |
| WP-100 | `d:\proj\Braid-wp100` | `wp/100-inline-review-comments` |
| WP-101 | `d:\proj\Braid-wp101` | `wp/101-embedded-browser-preview` |
| WP-102 | `d:\proj\Braid-wp102` | `wp/102-worktree-hooks-and-github-ci` |
| WP-103 | `d:\proj\Braid-wp103` | `wp/103-voice-input` |
| WP-104 | `d:\proj\Braid-wp104` | `wp/104-acp-presets-kimi-minimax` |
| WP-105 | `/home/chentao/projects/Braid-wp105` | `wp/105-steering` |
| WP-106 | `/home/chentao/projects/Braid-wp106` | `wp/106-effective-config` |
| WP-107 | `/home/chentao/projects/Braid-wp107` | `wp/107-queue` |
| WP-108 | `/home/chentao/projects/Braid-wp108` | `wp/108-acp-extras` |
| WP-109 | `/home/chentao/projects/Braid-wp109` | `wp/109-claude-parity` |
| WP-110 | `/home/chentao/projects/Braid-wp110` | `wp/110-codex-fork-review` |
| WP-111 | `/home/chentao/projects/Braid-wp111` | `wp/111-agy-plan-review` |
| WP-112 | `/home/chentao/projects/Braid-wp112` | `wp/112-pi-opencode-picker` |
| WP-113 | `/home/chentao/projects/Braid-wp113` | `wp/113-portable-handoff` |
| WP-114 | `/home/chentao/projects/Braid-wp114` | `wp/114-native-cli-resume` |
| WP-115 | `/home/chentao/projects/Braid-wp115` | `wp/115-action-inbox` |
| WP-116 | `/home/chentao/projects/Braid-wp116` | `wp/116-skills-mcp-panel` |
| WP-117 | `/home/chentao/projects/Braid-wp117` | `wp/117-compare-verify` |
| WP-118 | `/home/chentao/projects/Braid-wp118` | `wp/118-collab-workflows` |
| WP-119 | `/home/chentao/projects/Braid-wp119` | `wp/119-preview-inspector` |
| WP-120 | `/home/chentao/projects/Braid-wp120` | `wp/120-quality-telemetry` |
| WP-121 | `/home/chentao/projects/Braid-wp121` | `wp/121-skin-engine` |
| WP-122 | `/home/chentao/projects/Braid-wp122` | `wp/122-skin-studio-store` |
| WP-123 | `/home/chentao/projects/Braid-wp123` | `wp/123-ssh-doc-upload` |
| WP-124 | `/home/chentao/projects/Braid-wp124` | `wp/124-usage-gap-filter` |
| WP-125 | `/home/chentao/projects/Braid-wp125` | `wp/125-long-session-perf` |
| WP-126 | `/home/chentao/projects/Braid-wp126` | `wp/126-unified-workspace-chrome` |
| WP-127 | `/home/chentao/projects/Braid-wp127` | `wp/127-skin-marketplace` |
| WP-128 | `/home/chentao/projects/Braid-wp128` | `wp/128-anime-skins` |
| WP-129 | `/home/chentao/projects/Braid-wp129` | `wp/129-skin-expressive` |
| WP-130 | `/home/chentao/projects/Braid-wp130` | `wp/130-multi-model-arena` |
| WP-131 | `/home/chentao/projects/Braid-wp131` | `wp/131-universal-btw` |
| WP-132 | `/home/chentao/projects/Braid-wp132` | `wp/132-workflows-advanced` |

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

## 10. W5-A 提示词（M2 首批 5 个并行会话，直接复制）

M2 共 6 个工作包，为避免同时修改 `crates/braid-core/src/session.rs` 且保证并发数不超过 5，分两批推进：
- **W5-A（现在开这 5 个）**：WP-30、WP-31、WP-32、WP-33、WP-35，文件边界已完全切开。
- **W5-B（等 WP-30、WP-31 合并后开）**：WP-34（会话恢复、崩溃恢复、并发上限，顺带做 agy + Codex 双机恢复验收）。

### WP-30 Codex Provider（工作区 `d:\proj\Braid-wp30`）

```text
你负责 Braid 项目的工作包 WP-30（Codex Provider）。
当前工作区是该工作包专用的 git worktree，分支 wp/30-codex，已基于最新 main（M1 已验收通过）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 5 节：5.1 共享进程池 ADR-001、5.2、5.3）、docs/tasks/WP-30-provider-codex.md。
2. 阅读参考实现与交接说明：docs/handoff/WP-12.md、docs/handoff/WP-13.md、docs/handoff/WP-14.md，浏览 crates/braid-core/src/process.rs 与 crates/braid-provider-agy/src/。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件（crates/braid-provider-codex/**、fixtures/sessions/codex-*.jsonl、fixtures/raw/codex-*.jsonl）。
- 不要改 braid-protocol、packages/protocol-ts、任何前端文件、或 apps/desktop/src-tauri/**（W5 另有 4 个会话并行）。把 src-tauri/src/state.rs 注册 CodexProvider 与退出清理的代码片段写进 handoff，由合并者统一接入。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 crates/braid-provider-codex/MAPPING.md 与 docs/handoff/WP-30.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 本机已核实安装 codex-cli 0.173.0（%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe）。第一步先运行 `codex app-server generate-json-schema --out crates/braid-provider-codex/schema` 入库，再据此写 MAPPING.md 并锁定最低兼容版本。
- 复用 braid_core::process（Windows CREATE_NO_WINDOW + Job Object 整棵进程树回收）与共享进程池思路（ADR-001，支持 processMode: "shared" | "perTask" 及 running-time set_config）。
- 按 WP-33 约定，Codex 的 rate limit / 配额通过已有 TaskEvent::UsageUpdated（与 Provider::usage()）输出，供 WP-33 统一展示。
- 真机测试标 #[ignore]，使用系统临时目录的一次性 git 仓库与便宜模型控制配额；不要改 Braid 仓库，不要登出我的 Codex 账号。
- 录制的 fixtures/sessions/codex-*.jsonl 必须符合 fixtures/README.md 的 FixtureStep 格式，且能被 braid-provider-mock 与前端 transcript reducer 反序列化。
```

### WP-31 worktree 隔离与合并（工作区 `d:\proj\Braid-wp31`）

```text
你负责 Braid 项目的工作包 WP-31（worktree 隔离与合并）。
当前工作区是该工作包专用的 git worktree，分支 wp/31-worktree，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 8.2 节 worktree 与第 6.1 节 worktree_* 命令）、docs/03-ui-design.md（4.3、4.6、4.7）、docs/tasks/WP-31-worktree.md。
2. 阅读交接说明：docs/handoff/WP-11.md、docs/handoff/WP-14.md、docs/handoff/WP-17.md、docs/handoff/WP-19.md、docs/handoff/WP-20.md。
3. 查看 crates/braid-core/src/core.rs 中已有的 worktree_merge/discard/commit 存根（apps/desktop/src-tauri/src/commands/worktree.rs 已委托给 BraidCore）及 apps/desktop/src/features/changes/ChangesPanel.tsx 第 449–463 行。
4. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 负责范围：crates/braid-git/src/worktree.rs（及 lib.rs 导出）、crates/braid-core/src/worktree.rs（及 lib.rs、session.rs 中 create_task/delete_task 与同目录冲突 Notice 接入、core.rs 中 370–390 行 worktree_* 实现）、apps/desktop/src/features/changes/WorktreeBar.tsx（及 worktree 相关测试/样式）、apps/desktop/src/features/composer/NewTaskView.tsx（打开独立 worktree 开关）、apps/desktop/src/features/conversation/ConversationHeader.tsx（分支胶囊展示 worktree 详情）。
- 严禁修改 braid-protocol、packages/protocol-ts、lib/ipc/**（WP-32 正在做 v1.2 契约追加）；不要改 ChangesPanel.tsx（WP-35 正在改它，请将 WorktreeBar 写为独立组件并在 handoff 给出替换 ChangesPanel.tsx 449–463 行的 3 行接入代码）；不要改 braid-core/src/diff.rs（WP-35 负责）。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-31.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 合并策略（noFf / squash）由 WorktreeBar 合并确认弹窗中让用户选择并直接传入已冻结的 api.worktreeMerge(taskId, strategy)，提交信息在提交弹窗填写并传入 api.worktreeCommit(taskId, message)，无需改动 Settings 契约。
- worktree 目录落在 %LOCALAPPDATA%\Braid\worktrees\<repo名>-<hash8>\<task-slug>（Windows 兼容中文与空格路径），分支名 braid/<task-slug>。
- 同一目录同时存在多个非 worktree 运行中任务时，通过 EventBus 发出 TaskEvent::Notice 提醒（FR-PAR-02）。
- 重点单测/集成测试：3 个 worktree 并行修改同一文件互不污染；无冲突合并与有冲突安全停止（不破坏源工作区）；丢弃清理目录与分支；中文空格路径。
```

### WP-32 看板、全局状态、通知、搜索（工作区 `d:\proj\Braid-wp32`）

```text
你负责 Braid 项目的工作包 WP-32（看板、全局状态、通知、搜索）。
当前工作区是该工作包专用的 git worktree，分支 wp/32-board，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 6、7、10 节）、docs/03-ui-design.md（重点 4.8 看板、4.12 命令面板、8 通知）、docs/tasks/WP-32-board.md，并打开 docs/ui/mockup.html 对照「看板」视图。
2. 阅读交接说明：docs/handoff/WP-10.md、docs/handoff/WP-14.md、docs/handoff/WP-15.md、docs/handoff/WP-16.md、docs/handoff/WP-18.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 本工作包是 W5-A 中**唯一**允许做契约兼容追加的工作包（按 02-architecture.md 第 10 节记录 docs/contracts/CHANGELOG.md v1.2，并运行 pnpm gen:types 保持绑定一致）：
  - 可兼容追加：Task.last_activity: Option<String>（带 #[serde(default)]）、SearchHit DTO 与 task_search(query, workspaceId?, limit?) IPC 命令（同步补齐 lib/ipc/{types,tauri,mock}.ts）。
  - 不要修改 Settings 契约；通知按类型开关先在 features/notifications 内使用 localStorage 持久化并提供开关 UI/API。
- 负责范围：crates/braid-store/{migrations/0002_search_fts.sql, src/search.rs, src/lib.rs, src/tasks.rs, src/events.rs}、crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src-tauri/src/commands/{search.rs, mod.rs}、apps/desktop/src/lib/ipc/**、apps/desktop/src/features/{board/**, notifications/**, palette/**}。
- 严禁修改 crates/braid-core/src/{session.rs, core.rs, diff.rs}（WP-31 与 WP-35 正在改）和 apps/desktop/src/features/{changes, composer, sidebar, conversation}/**；commands/search.rs 直接调用 state.core().store().search(...) 即可。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-32.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- BoardView 按列（运行中 / 待审批 / 待查看 / 空闲 / 失败）与紧凑表格视图切换，支持 Workspace 与 Provider 筛选；待审批卡片复用 useApprovalsStore，卡片最新进度优先取 transcript store 的 useLastActivityText(taskId)，未加载时回退 Task.lastActivity。
- 桌面通知监听任务完成 / 需审批 / 失败且窗口失焦（注意核对 apps/desktop/src-tauri/src/events.rs 已有失焦通知逻辑，避免重复弹出，可在前端负责点击通知/窗口聚焦与任务跳转以及类型开关）。
- FTS5 索引覆盖任务标题、用户输入与 agent 消息文本；补齐 1 万条消息搜索 < 100ms 性能单测并在 handoff 记录实测值。
- 命令面板 `#` 前缀下同时匹配任务标题与内容搜索结果，选中后打开对应任务。
```

### WP-33 配额与用量（工作区 `d:\proj\Braid-wp33`）

```text
你负责 Braid 项目的工作包 WP-33（配额与用量）。
当前工作区是该工作包专用的 git worktree，分支 wp/33-usage，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点 ProviderUsage、UsageItem、UsageUpdated、provider_usage）、docs/03-ui-design.md（4.2 侧栏底部 Provider 状态点、4.4 轮次分隔 token）、docs/tasks/WP-33-usage.md。
2. 阅读交接说明：docs/handoff/WP-13.md（特别看 WP-33 说明）、docs/handoff/WP-15.md、docs/handoff/WP-16.md。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 负责范围：crates/braid-provider-agy/src/usage.rs（新增）与 crates/braid-provider-agy/src/lib.rs（接入 usage() 并将 capabilities.usage 置 true）、fixtures/raw/agy-usage.json（新增）、apps/desktop/src/features/usage/**（新增）、apps/desktop/src/features/sidebar/Sidebar.tsx（底部 Provider 状态点接入配额悬浮卡片与阈值色）。
- 严禁修改 braid-protocol、packages/protocol-ts、crates/braid-core/**、crates/braid-provider-codex/**、apps/desktop/src/app/**（所需 ProviderUsage / UsageUpdated / providerUsage 契约与 useProvidersStore.loadUsage 已全部就绪）。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-33.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 已在本机核实 `agy usage --json` 可直接返回结构化 JSON：`command.data.groups[].buckets[]`，每个 bucket 包含 `id`、`name`、`window`（`weekly`/`5h`）、`remaining_fraction`（0..1）、`reset_time`（ISO8601）与 `description`。
- **关键换算**：`remaining_fraction` 是剩余比例，不是已用比例！请换算 `used_percent = ((1.0 - remaining_fraction) * 100.0).clamp(0.0, 100.0)`，避免把高余量误判成告警。先录制一份脱敏样例到 fixtures/raw/agy-usage.json 再写解析单测。
- Codex 的 rate limit 由 WP-30 通过 TaskEvent::UsageUpdated 与 provider_usage 产出，前端订阅 onTaskEvent 的 usageUpdated 与定时刷新（每 5 分钟及任意任务 turnCompleted 后触发，节流避免风暴）统一更新 useProvidersStore 的 usage 即可。
- 用量阈值视觉：任意 bucket usedPercent ≥ 80% 状态点变黄（--status-approval），≥ 95% 变红（--status-error）；悬浮卡片展示各组配额进度条与重置倒计时。
- 核对 WP-16 会话轮次分隔中的 token 显示是否满足 FR-CNV-08，无需改动则记录核对结论即可。
```

### WP-35 全屏审阅与按文件回滚（工作区 `d:\proj\Braid-wp35`）

```text
你负责 Braid 项目的工作包 WP-35（全屏审阅与按文件回滚）。
当前工作区是该工作包专用的 git worktree，分支 wp/35-review，已基于最新 main。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 6.1 节 file_revert、第 8.1 节）、docs/03-ui-design.md（4.6 Changes 面板、4.8/第 6 节快捷键 J/K 与 Ctrl+Shift+R）、docs/tasks/WP-35-review-revert.md。
2. 阅读交接说明：docs/handoff/WP-11.md、docs/handoff/WP-14.md、docs/handoff/WP-15.md、docs/handoff/WP-20.md（重点 CodeViewer / DiffViewer 用法）。
3. 查看 crates/braid-core/src/diff.rs（第 231 行已有 file_revert 基础实现）、apps/desktop/src-tauri/src/commands/file.rs（已桥接 file_revert）与 apps/desktop/src/features/changes/ChangesPanel.tsx。
4. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 负责范围：apps/desktop/src/features/changes/ReviewView.tsx、apps/desktop/src/features/changes/review/**（新增）、apps/desktop/src/features/changes/ChangesPanel.tsx（在文件行悬浮添加回滚按钮与二次确认弹窗）、crates/braid-core/src/diff.rs（补齐运行中禁止回滚校验，及在 core.rs 第 361–363 行或 diff.rs 中回滚成功后发 TaskEvent::Notice）。
- 严禁修改 ChangesPanel.tsx 第 449–463 行的 worktree footer 区域（留给 WP-31 合并接入），不要修改 crates/braid-core/src/session.rs、core.rs 第 365 行之后的 worktree 存根、braid-protocol 或 packages/protocol-ts。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-35.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- ReviewView：左侧按目录折叠的文件树（显示 A/M/D/R 状态与 +/- 行数）、右侧大尺寸 DiffViewer（支持统一/并排切换，直接复用 components/code）；顶部「整个任务 / 第 N 轮」切换（用 stores/transcript 的 useTurns）与「回滚此文件」「返回」按钮；快捷键 J/K 切换文件、`[`/`]` 切换轮次范围、Esc 返回主界面（注意在弹窗打开或输入焦点时避免误触）。
- 回滚安全：运行中（running / starting / awaitingApproval）的任务在前端禁用回滚按钮且后端 file_revert 返回 conflict 错误；二次确认弹窗清晰展示文件路径与将丢失的 +N / -M 行数；回滚成功后发 Notice 事件进会话流，并立即刷新 Changes 与 ReviewView 文件列表。
- 补齐后端集成测试（运行中拒绝回滚、回滚新增文件删除之、回滚修改文件恢复原内容、会话收到 Notice）与前端单测（目录树折叠、J/K/`[`/`]`/Esc 快捷键、回滚确认与禁用态）。
```

## 11. W5-B 提示词（M2 收官工作包，直接复制）

W5-A 五个工作包（WP-30、WP-31、WP-32、WP-33、WP-35）均已合并，`CodexProvider` 也已注册进桌面端。现在只需开 1 个会话做 WP-34，完成后整个 M2 里程碑即达成。

### WP-34 会话恢复、崩溃恢复、并发上限（工作区 `d:\proj\Braid-wp34`）

```text
你负责 Braid 项目的工作包 WP-34（会话恢复、崩溃恢复、并发上限）。
当前工作区是该工作包专用的 git worktree，分支 wp/34-resume，已基于最新 main（含 WP-30 Codex、WP-31 worktree、WP-32 看板/通知/搜索、WP-33 配额、WP-35 全屏审阅）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 4.2 状态机、第 5.1 进程模型 ADR-001）、docs/tasks/WP-34-resume-recovery.md。
2. 阅读交接说明：docs/handoff/WP-11.md、docs/handoff/WP-14.md、docs/handoff/WP-30.md、docs/handoff/WP-31.md。
3. 查看 crates/braid-core/src/{session.rs, core.rs, event_bus.rs, worktree.rs} 与 apps/desktop/src-tauri/src/state.rs。
4. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 负责范围：crates/braid-core/src/lifecycle.rs（新增）、crates/braid-core/src/scheduler.rs（新增），以及 crates/braid-core/src/{lib.rs, session.rs, core.rs, event_bus.rs} 的接入与独立集成测试文件（如 crates/braid-core/tests/lifecycle_and_scheduler.rs）。
- 如需在 apps/desktop/src-tauri/src/state.rs 启动空闲回收后台任务或补齐每 Provider 并发上限配置透传，可做最小改动并在 handoff 中逐条列出。
- 不要改契约（braid-protocol、packages/protocol-ts、lib/ipc/**），Settings 中已包含 max_concurrent_tasks 与 idle_reclaim_minutes。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check，写 docs/handoff/WP-34.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
1. **启动恢复**：增强现有 `recover_interrupted_tasks()`，将遗留的 Running / Starting / AwaitingApproval 任务置为 Disconnected 时，同时通过 EventBus 落盘并广播 `TaskEvent::Notice`（"应用重启，上一轮可能未完成"）。
2. **懒恢复**：Disconnected 任务收到 prompt 时，若 Provider 支持 `load_session` 且有 `provider_session_id`，先调 `provider.resume`；不支持恢复（或 resume 失败无法恢复）时新建会话，并在首条提示前注入最近 N 条历史消息的简短上下文摘要，同时发 `Notice` 提示用户。
3. **崩溃恢复**：会话进程意外退出时，空闲态直接转 Disconnected；运行中标 Failed 并提供 retry，记录连续崩溃次数，连续崩溃 3 次停止自动重试并明确提示；成功完成一轮后重置崩溃计数。
4. **空闲回收**：基于 `settings.idle_reclaim_minutes`（为 0 时禁用），后台定时回收超时无活动的活跃会话（调 `session.shutdown()`，任务进入 Disconnected），注意在 `BraidCore::shutdown()` 时优雅取消后台循环。
5. **并发调度（scheduler.rs）**：同时支持全局上限（读取最新 `settings.max_concurrent_tasks`）与每 Provider 上限（从 `provider_configs` 可选读取 `maxConcurrentTasks`，缺省不额外限制）；超限时新任务或新 prompt 进入 FIFO 队列（状态保持 Starting + 发 `Notice("排队中，前面还有 N 个")`），前序任务完成/取消/失败后自动唤醒队首；取消排队任务时立即出队并置 Cancelled。注意与 WP-31 的 worktree 创建与同目录冲突检测协同工作。
6. **测试**：离线集成测试用 MockProvider 覆盖全部 5 项能力（重启恢复 + Notice、不支持恢复的上下文摘要降级、崩溃 3 次熔断、空闲回收、上限=2 启动 4 任务按序排队与取消排队）；另加 `#[ignore]` 真机测试验证隔离环境下真实 agy 与 Codex 强杀后重启恢复并接着上下文继续（用便宜模型、临时目录，不要改 Braid 仓库，不要登出账号）。
```

## 12. W5-D 提示词（M2.5 体验打磨，直接复制）

M3 暂缓，先开 1 个会话做 WP-37，端到端打通「上下文窗口环 + 左下角手动额度环 + 全会话思考档位滑条」。

### WP-37 上下文窗口环、左下角手动额度环、全会话思考档位滑条（工作区 `d:\proj\Braid-wp37`）

```text
你负责 Braid 项目的工作包 WP-37（上下文窗口环、左下角手动额度环、全会话思考档位滑条）。
当前工作区是该工作包专用的 git worktree，分支 wp/37-context-quota-effort，已基于最新 main（含 WP-36 极简 UI 重构）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 4、5、6、10 节）、docs/tasks/WP-37-context-quota-effort.md。
2. 查看两张视觉参考图：docs/ui/ref-context-window.png（Antigravity 上下文窗口卡片参考）与 docs/ui/ref-effort-slider.png（Codex 思考档位滑条弹层参考）。
3. 阅读相关交接说明与源码：docs/handoff/WP-33.md、docs/handoff/WP-36.md、crates/braid-acp/src/mapper.rs、crates/braid-provider-agy/src/{lib,usage}.rs、crates/braid-provider-codex/src/{lib,mapper}.rs、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/features/usage/、apps/desktop/src/features/composer/。
4. 用几句话复述目标、契约 v1.3 兼容追加内容、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 允许按任务卡执行契约 v1.3 兼容追加（仅新增 TaskEvent::ContextUpdated 与 task_set_effort 命令，严禁改名或删改任何既有字段），同步更新 docs/contracts/CHANGELOG.md 并运行 pnpm gen:types，确保 protocol-ts check:types 通过。
- 不推送远端、不合并 main、不改 docs/STATUS.md；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存 4 张界面验收截图到 docs/handoff/assets/wp37-*.png，写 docs/handoff/WP-37.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
1. **缓存命中率口径校准（重要）**：已核实 agy 抓包中 `inputTokens` 是未命中缓存输入（`input + cachedRead + output == total`），而 Codex 抓包中 `inputTokens` 已包含 `cachedInputTokens`。请按任务卡在 `braid-acp/src/mapper.rs::map_turn_usage` 中校准 `TokenUsage.input` 统一语义为「总输入（含 cached）」，并核对现有 agy/codex fixture 快照与单测，确保缓存命中率在 `[0%, 100%]` 且跨厂商精确一致。
2. **上下文环 vs 额度环彻底分离，均为点击弹出**：
   - 输入框右下角圆环只展示当前会话上下文窗口占用（`<60%` 正常、`60%–80%` 橙黄、`≥80%` 红），点击弹出上下文详情（占比、used/window、剩余、缓存命中率、本会话累计输入/输出/思考）；悬停不弹出。
   - 账号额度环移至最左侧 48px 图标轨左下角，点击弹出；**彻底删除 5 分钟自动轮询、启动自动查询和每轮结束自动查询**，只允许用户点击浮层内「刷新」按钮手动查询（保留被动 `usageUpdated` 事件监听）；精简 agy 文案去掉中英重复和英文长句，去掉原生粗滚动条；对 Codex 等第三方网关返回空额度时展示友好提示。
3. **全会话思考档位滑条**：新建会话页与已有会话共用同一套 ModelEffortPicker；参考 docs/ui/ref-effort-slider.png，当前模型支持档位时点击默认打开滑条视图（大字档位 + `模型名 ›` + 带圆点刻度的分段滑条），点 `模型名 ›` 进模型列表，选完支持档位的模型自动切回滑条微调，已有会话切换档位即时调 `api.taskSetEffort` 持久化到 SQLite 并下发给 agy / Codex 活跃会话。
4. 视觉与样式严格使用 `styles/tokens.css` 变量，兼顾浅色与深色主题，不要写死硬编码色值。
```

## 13. W5-E 提示词（首个测试版打包与 CI 发布，直接复制）

只需开 1 个会话做 WP-38，配好高清图标、NSIS 安装包配置与 GitHub Actions 发布工作流并在本机实测打出一个安装包。完成后由主控合并并等用户确认打 tag（如 `v0.1.0-alpha.1`）触发 CI 发布。

### WP-38 Windows 测试版打包与 GitHub Actions 发布流水线（工作区 `d:\proj\Braid-wp38`）

```text
你负责 Braid 项目的工作包 WP-38（Windows 测试版打包与 GitHub Actions 发布流水线）。
当前工作区是该工作包专用的 git worktree，分支 wp/38-ci-release，已基于最新 main（含 WP-37）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-38-ci-release.md。
2. 查看 apps/desktop/src-tauri/tauri.conf.json、apps/desktop/src-tauri/Cargo.toml、apps/desktop/package.json、根目录 package.json、rust-toolchain.toml 以及 apps/desktop/src-tauri/src/state.rs 的单测（window_config_* 与 should_register_mock）。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件（icons/**、tauri.conf.json、package.json、.github/workflows/{ci,release}.yml、docs/release.md 及必要的 state.rs 配置断言单测）。
- 严禁修改任何业务功能代码、协议契约（braid-protocol / packages/protocol-ts / lib/ipc/types.ts）或 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（必须在 Windows 本机实测运行 pnpm build:bundle 打出真实 NSIS .exe 安装包，并用隔离 BRAID_DATA_DIR 冒烟验证 Release 版 braid-desktop.exe），运行 pnpm check 全绿，写 docs/handoff/WP-38.md，最后告诉我分支名、产物验证数据、验收结果摘要和遗留问题。

补充说明：
- 图标需要是一枚克制、极简、在浅色/深色任务栏都清晰的 Braid 几何编织图标，生成完整的 32/128/256/512 PNG 与多帧 icon.ico，并保存预览图到 docs/handoff/assets/wp38-icon.png。
- tauri.conf.json 必须保留现有 window 配置（decorations: false、dragDropEnabled: false、minWidth: 720、minHeight: 520），bundle.windows.nsis 设为 currentUser（无需管理员、升级不删 %APPDATA%\Braid\）。
- 根目录和 apps/desktop 的 build 脚本保持 --no-bundle 以防 pnpm check 变慢；新增 build:bundle 专供打包与 CI Release 使用。
- release.yml 触发条件支持 push tag `v*`（tag 含 `-` 如 `v0.1.0-alpha.1` 自动标为 prerelease: true）与 workflow_dispatch，产出重命名带版本号的 NSIS setup.exe、便携版 portable.zip 和 SHA256SUMS.txt，并在 Release 正文写明未签名 SmartScreen 提示与数据目录保留说明。
```

## 14. W5-F 提示词（CI Rust 工具链锁定与 Clippy 漂移修复，直接复制）

只需开 1 个轻量会话做 WP-39，完成后由主控合入 `main`，删远端旧 `v0.1.0-alpha.1` 重打标签并触发首个测试版 Release。

### WP-39 锁定 Rust 工具链 1.98.0 与修复 CI Clippy 漂移（工作区 `d:\proj\Braid-wp39`）

```text
你负责 Braid 项目的工作包 WP-39（锁定 Rust 工具链 1.98.0 与修复 CI Clippy 漂移）。
当前工作区是该工作包专用的 git worktree，分支 wp/39-ci-toolchain-pin，已基于最新 main（含 WP-38）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-39-ci-toolchain-pin.md。
2. 查看 rust-toolchain.toml、.github/workflows/ci.yml、.github/workflows/release.yml 与 crates/braid-git/src/git.rs 第 790–815 行。
3. 用几句话复述目标、负责范围、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件（rust-toolchain.toml、.github/workflows/ci.yml、.github/workflows/release.yml、crates/braid-git/src/git.rs、docs/handoff/WP-39.md）。
- 严禁修改协议契约、Cargo.toml、docs/STATUS.md 或任何无关业务文件。
- 不要执行 git tag、不要推送远端、不要合并 main；在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，写 docs/handoff/WP-39.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 修改 rust-toolchain.toml 为 channel = "1.98.0" 后，首次执行 rustc / cargo 时 rustup 会自动下载安装 1.98.0-x86_64-pc-windows-msvc 及其 rustfmt/clippy 组件，请等待安装完成后确认 rustc --version 为 1.98.0。
- ci.yml 与 release.yml 均使用 dtolnay/rust-toolchain@master 配合 with.toolchain: "1.98.0" 和 with.components: rustfmt, clippy，并用脚本校验两份 YAML 语法合法。
- crates/braid-git/src/git.rs::is_executable_file 简化后需保持 Unix 可执行位与 Windows 普通文件语义等价，并运行 cargo test -p braid-git 验证通过。
```

## 15. W6-A 提示词（M2.6 实测体验打磨，2 个并行会话，直接复制）

WP-44 与 WP-45 文件边界已严格切开，可同时开两个会话并行开发。完成后合并发 `v0.1.0-alpha.2` 或直接启动 W6-B（WP-46 SSH 远程 Agent）。

### WP-44 额度入口重设计、Codex Credits、并发上限 0 修复与 Provider 开关（工作区 `d:\proj\Braid-wp44`）

```text
你负责 Braid 项目的工作包 WP-44（额度入口重设计、Codex Credits 展示、并发上限 0 修复与 Provider 开关）。
当前工作区是该工作包专用的 git worktree，分支 wp/44-quota-settings-polish，已基于最新 main（v0.1.0-alpha.1）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-44-quota-settings-polish.md，并查看参考图 docs/ui/ref-codex-usage.png。
2. 查看 crates/braid-protocol/src/ipc.rs（ProviderConfig）、crates/braid-provider-codex/src/usage.rs、crates/braid-core/src/{registry.rs, core.rs}、apps/desktop/src-tauri/src/state.rs、apps/desktop/src/features/usage/**、apps/desktop/src/features/settings/{GeneralSection.tsx, ProvidersSection.tsx, provider-meta.ts} 与 apps/desktop/src/app/bootstrap.ts。
3. 用几句话复述目标、负责范围、与 WP-45 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 apps/desktop/src/features/composer/**、features/conversation/**、crates/braid-protocol/src/entities.rs、crates/braid-git/**、crates/braid-provider-agy/**、crates/braid-provider-codex/src/{lib,pool,types}.rs、apps/desktop/src-tauri/src/commands/**、docs/contracts/CHANGELOG.md 与 docs/STATUS.md（WP-45 正在并行开发）。
- ProviderConfig 兼容追加 enabled: bool（必须手写 impl Default 使 enabled 默认为 true，且 #[serde(default = "default_provider_enabled")] 兼容旧库 JSON），运行 pnpm gen:types 同步生成 packages/protocol-ts/src/generated/ProviderConfig.ts。
- NewTaskView 过滤停用 Provider 的 2 行接入说明写进 docs/handoff/WP-44.md，不要直接改 NewTaskView.tsx（主控合并时统一接入）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存验收截图到 docs/handoff/assets/wp44-*.png，写 docs/handoff/WP-44.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 左下角额度入口改为固定克制的单色中性图标（与 48px 图标轨其余按钮风格统一），绝不因单分组 ≥80%/≥95% 变红或变黄；浮层内各分组进度条阈值色保留，Codex Credits 行右侧清晰显示 item.detail（如 0 credits / 无限制，对照 docs/ui/ref-codex-usage.png）。
- 并发任务上限开放 0–20，文案明确注明「设为 0 表示不限制并发」，确保 0 与 1 可双向切换并持久化。
- Providers 每张卡片加启用/停用 Switch；停用后后端跳过 CLI 探测与 usage 查询、清理该 Provider 空闲池并拦截 task_create，设置页展示柔和的「已停用」徽标，额度浮层自动隐藏停用 Provider，重新启用时立即触发探测。
```

### WP-45 Agent `/` 命令全量补全与执行 + Git 分支选择器与新建分支（工作区 `d:\proj\Braid-wp45`）

```text
你负责 Braid 项目的工作包 WP-45（Agent `/` 命令全量补全与执行 + Git 分支选择器与新建分支）。
当前工作区是该工作包专用的 git worktree，分支 wp/45-slash-commands-and-branches，已基于最新 main（v0.1.0-alpha.1）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 5、6、8、10 节）、docs/tasks/WP-45-slash-commands-and-branches.md，并查看参考图 docs/ui/ref-branch-picker.png。
2. 查看 crates/braid-protocol/src/ipc.rs、crates/braid-core/src/{provider.rs, registry.rs, core.rs, worktree.rs, session.rs}、crates/braid-git/src/worktree.rs、crates/braid-provider-agy/src/、crates/braid-provider-codex/src/{lib.rs, pool.rs, types.rs} 与 schema/v2/{ThreadCompactStartParams, ReviewStartParams, ThreadGoalSetParams}.json，以及前端 features/composer/** 与 features/conversation/ConversationHeader.tsx。
3. 用几句话复述目标、契约 v1.4 兼容追加内容、与 WP-44 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 允许按任务卡执行契约 v1.4 兼容追加（GitBranchList、CreateTaskInput.base_branch 与 3 个 IPC 命令 provider_commands / workspace_git_branches / workspace_git_checkout），同步更新 docs/contracts/CHANGELOG.md、运行 pnpm gen:types 并同步 lib/ipc/{types,tauri,mock}.ts。
- 严禁修改 apps/desktop/src/features/usage/**、features/settings/**、app/bootstrap.ts、apps/desktop/src-tauri/src/state.rs、crates/braid-provider-codex/src/usage.rs、crates/braid-protocol/src/ipc.rs 中的 ProviderConfig、mock.ts 中的 providerConfigGet/Set 以及 docs/STATUS.md（WP-44 正在并行开发）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存验收截图到 docs/handoff/assets/wp45-*.png，写 docs/handoff/WP-45.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- agy list_commands 优先命中缓存，冷启动走共享池做无 prompt 轻量 session/new 探测收集完整 available_commands_update（绝不发 prompt 消耗 token），并在任意活跃会话收到 available_commands_update 时热更新缓存。
- codex list_commands 合并原生内置命令（/compact、/review、/plan、/default、/goal）与 skills/list，且 CodexSession::prompt 必须真正拦截并调用对应的 app-server RPC（thread/compact/start、review/start、set_mode、thread/goal/set|clear），并补齐 fake_codex 离线集成测试。
- 新建会话页 NewTaskView 与已有会话页 Composer 均支持 `/` 补全（suggestions.ts 兼容 `[\w:.-]*` 命名空间 skill）。
- 分支选择器 BranchPicker 对照 docs/ui/ref-branch-picker.png：在新建会话页选中 Git 项目后直接显示当前分支，点击展开可搜索切换本地分支并支持「+ 创建并检出新分支…」，开启 Worktree 时清晰展示基线分支并在 taskCreate 透传 baseBranch；普通 Git 任务顶栏也展示当前分支。
```

### WP-47 顶部标题栏重构、内框圆角外观与 Tauri 自动更新（工作区 `d:\proj\Braid-wp47`）

```text
你负责 Braid 项目的工作包 WP-47（顶部标题栏重构、内框圆角外观与 Tauri 应用内自动更新）。
当前工作区是该工作包专用的 git worktree，分支 wp/47-titlebar-shell-updater，已基于最新 main（v0.1.0-alpha.1）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-47-titlebar-shell-updater.md，并查看两张视觉参考图：docs/ui/ref-antigravity-shell.jpg（内框圆角壳层）与 docs/ui/ref-titlebar-menu.png（顶部标题栏左侧导航与菜单）。
2. 查看 apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx}、apps/desktop/src/stores/ui.ts、apps/desktop/src/styles/{shell.css, tokens.css}、apps/desktop/src-tauri/{tauri.conf.json, Cargo.toml, capabilities/main.json, src/main.rs}、.github/workflows/release.yml 与 docs/release.md；顺带只读查看 apps/desktop/src-tauri/src/state.rs 末尾的配置/权限断言单测（切勿修改 state.rs）。
3. 用几句话复述目标、负责范围、与 WP-44/WP-45 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 crates/**、packages/protocol-ts/**、docs/contracts/CHANGELOG.md、apps/desktop/src-tauri/src/{state.rs, commands/**}、apps/desktop/src/lib/ipc/**、apps/desktop/src/app/bootstrap.ts、apps/desktop/src/features/{usage, settings, composer, conversation}/** 与 docs/STATUS.md（WP-44 与 WP-45 正在并行开发）。
- 严禁将任何 minisign 私钥文件写入仓库或提交进 git；本地验证签名打包时请将临时密钥放在系统临时目录，验证完毕立即删除。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含本机 Windows 实测带 version 覆盖与临时密钥的 NSIS + .exe.sig 签名打包验证），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp47-*.png，写 docs/handoff/WP-47.md，最后告诉我分支名、产物验证结果、验收摘要和遗留问题。

补充说明：
- 标题栏最大化/还原按钮必须监听 Tauri getCurrentWindow().isMaximized() 与 onResized，最大化时切换为 Windows 标准双重叠方框还原图标；左侧放「侧栏切换 + 后退/前进 + 文件/编辑/视图/帮助」四组菜单，每个菜单项绑定真实功能，不放空按钮。
- 主内容区与右面板改为 Antigravity 风格圆角内框容器，外层标题栏/图标轨/侧栏自然融合在柔和壳层底色上，兼顾浅色与深色主题，所有颜色只用 styles/tokens.css 变量。
- 自动更新接入 tauri-plugin-updater 与 tauri-plugin-process，更新源同时支持预发布滚动清单（updater-manifest 分支 latest.json）与正式版 /releases/latest/download/latest.json；release.yml 自动注入 tag 的完整 SemVer 版本号、签名生成 .exe.sig 与 latest.json 并推送到 updater-manifest 分支；前端点击重启更新前检查是否有运行中任务并给出明确提醒。
```

## 16. W6-B 提示词（SSH 远程 Agent 与完整远程工作区，直接复制）

W6-A（WP-44、WP-45、WP-47）已全部合并并发布 `v0.1.0-alpha.2`。现在开 1 个独立会话推进 WP-46，打通 Linux/macOS 远程主机上的 `agy` 与 `codex` 以及完整远程工作区（远端目录、分支/diff/快照/回滚、`@` 文件搜索与远端 worktree）。

### WP-46 SSH 远程 Agent（agy / codex）与完整远程工作区（工作区 `d:\proj\Braid-wp46`）

```text
你负责 Braid 项目的工作包 WP-46（SSH 远程 Agent 与完整远程工作区，首批支持 Linux/macOS 远端主机上的 agy 与 codex）。
当前工作区是该工作包专用的 git worktree，分支 wp/46-ssh-remote-agents，已基于最新 main（含 WP-44/45/47，v0.1.0-alpha.2）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 4、5、6、8、10 节）、docs/tasks/WP-46-ssh-remote-agents.md。
2. 阅读相关交接说明与源码：docs/handoff/WP-44.md、docs/handoff/WP-45.md、crates/braid-protocol/src/{entities.rs, ipc.rs}、crates/braid-store/src/、crates/braid-acp/src/{pool.rs, path.rs}、crates/braid-provider-agy/src/、crates/braid-provider-codex/src/{lib.rs, pool.rs, path.rs}、crates/braid-git/src/、crates/braid-core/src/{core.rs, workspace.rs, diff.rs, worktree.rs, session.rs}、apps/desktop/src-tauri/src/{state.rs, commands/}，以及前端 features/settings/ProvidersSection.tsx、features/sidebar/、features/composer/{NewTaskView.tsx, BranchPicker.tsx}。
3. 用几句话复述目标、安全红线、契约 v1.5 兼容追加内容、架构拆分和实现步骤，然后直接开工，不需要等我确认。

规则：
- 允许按任务卡执行契约 v1.5 兼容追加（SshHostConfig、SshTestResult、RemoteDirEntry、Workspace.ssh_host_id 可选字段及 ssh_host_* / ssh_config_aliases / ssh_list_dir / workspace_add_remote 命令），同步更新 docs/contracts/CHANGELOG.md、运行 pnpm gen:types 并同步 lib/ipc/{types,tauri,mock}.ts。
- 安全红线不可违背：严禁存储、读取或透传明文 SSH 密码或私钥内容；所有 SSH 调用强制 -o BatchMode=yes 并复用本机 OpenSSH（~/.ssh/config 与密钥/ssh-agent）；所有远端路径/分支/文件名进入 sh -lc 前必须经严格 POSIX 单引号转义防命令注入。
- 不要修改 docs/STATUS.md；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交（建议按「协议与 SSH 传输层 → 远程 Provider 池与 POSIX 路径 → 远程 Git/Diff/Worktree/FS 引擎 → 前端设置与远程工作区 UI」分阶段提交）。
- 完成后逐条自测验收标准（含基于本地 fake ssh shim 的完整离线集成测试与至少 3 张界面验收截图放 docs/handoff/assets/wp46-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-46.md，最后告诉我分支名、测试覆盖汇总、验收结果摘要和遗留问题。

补充说明：
- 远端主机以 Linux / macOS 为主，注意非交互 SSH 场景下远端 PATH 可能不含 ~/.local/bin 或 nvm 目录，命令构造可允许用户配置 agyCommand / codexCommand 绝对路径并在 sh -lc 中兼容加载 PATH。
- 远程 Provider ID 统一为 ssh:<host_id>:agy（展示名 Antigravity · <主机名>）与 ssh:<host_id>:codex（展示名 Codex · <主机名>）；新建任务选中远程工作区时，Provider 选择器自动限定为该 SSH 主机对应的可用远程 Agent，本地工作区仅展示本地 Agent，杜绝本地/远程错配。
- 远程 Git 轮次快照同样必须无侵入（使用远端临时 GIT_INDEX_FILE 并在结束后清理），绝不污染远端仓库真实 index；远程 worktree 落于远端 ${XDG_DATA_HOME:-$HOME/.local/share}/braid/worktrees/<repo>-<hash8>/<slug>。
- 若有真实 SSH 主机测试，务必标 #[ignore] 并通过环境变量 BRAID_TEST_SSH_HOST / BRAID_TEST_SSH_DIR 驱动，绝不把真实服务器地址或凭据写死进仓库。
```

## 17. W6-C 提示词（M2.6 收官打磨，3 个并行会话，直接复制）

WP-46（SSH 远程 Agent 与完整远程工作区）已合入 `main` 并全绿。WP-48、WP-49、WP-53 文件边界已隔离，可同时开 3 个并行会话，合入后发 `v0.1.0-alpha.3` 验证应用内热更新。

### WP-48 思考档位瘦身、侧栏项目管理菜单、额度点开刷新与 Worktree 提示（工作区 `d:\proj\Braid-wp48`）

```text
你负责 Braid 项目的工作包 WP-48（思考档位瘦身、侧栏项目管理菜单、额度点开自动刷新与 Worktree 悬停提示）。
当前工作区是该工作包专用的 git worktree，分支 wp/48-sidebar-effort-quota-polish，已基于最新 main（含 WP-46 SSH 远程 Agent）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-48-sidebar-effort-quota-polish.md 与 docs/handoff/WP-46.md（特别留意 WP-46 在 Sidebar.tsx 与 workspaces.rs 的远程工作区结构，以及 migrations/0004_ssh_workspaces.sql）。
2. 查看 crates/braid-protocol/src/{entities.rs, ipc.rs}、crates/braid-store/src/{db.rs, workspaces.rs, tests.rs}、crates/braid-core/src/{workspace.rs, core.rs}、apps/desktop/src-tauri/src/commands/workspace.rs、apps/desktop/src/features/composer/{composer.css, ModelEffortPicker.tsx, NewTaskView.tsx}、apps/desktop/src/features/usage/ProviderUsageIndicator.tsx 与 apps/desktop/src/features/sidebar/Sidebar.tsx。
3. 用几句话复述目标、负责范围、与 WP-49/WP-53 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 crates/braid-acp/**、crates/braid-provider-agy/**、crates/braid-provider-codex/**、crates/braid-core/src/{provider.rs, registry.rs, session.rs}、apps/desktop/src/features/{import-sessions/**, settings/**}、apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx} 与 docs/STATUS.md（WP-49 与 WP-53 正在并行开发）。
- SQLite 迁移使用 0005_workspace_pinned_archived.sql（紧接 WP-46 的 0004_ssh_workspaces.sql），同步更新 schema 版本与兼容升级单测；Workspace 兼容追加 pinned/archived 并运行 pnpm gen:types 同步 TS 绑定。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp48-*.png，写 docs/handoff/WP-48.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 思考档位弹层瘦身到宽 228–240px、档位标题 14–15px、模型名 12px、滑条轨道 18–20px、圆球 14–16px，保持流畅点击与拖拽体验。
- 侧栏项目行同时支持鼠标右键 ContextMenu 与悬浮 ... DropdownMenu：新建任务、置顶/取消置顶、编辑项目（重命名/默认 Provider）、本地打开（资源管理器/编辑器/终端；远程 SSH 项目改为复制远端路径）、归档/取消归档（联动「显示归档」筛选）、移除项目（二次确认明确不删硬盘文件）。
- 左下角额度改为点开浮层即自动触发 refreshAll()（带 3–5 秒短防抖，严禁后台定时轮询），保留浮层内手动刷新按钮；NewTaskView 的 Worktree 开关加清晰中文 Tooltip 说明。
```

### WP-49 导入本机历史会话（Antigravity `agy` & Codex）（工作区 `d:\proj\Braid-wp49`）

```text
你负责 Braid 项目的工作包 WP-49（导入本机历史会话：Antigravity agy 与 Codex 原生扫描、历史回放导入与无缝续聊）。
当前工作区是该工作包专用的 git worktree，分支 wp/49-import-external-sessions，已基于最新 main（含 WP-46 SSH 远程 Agent）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（重点第 5、6、10 节）、docs/research/agy-acp.md（重点 session/list 与 session/load）与 docs/tasks/WP-49-import-external-sessions.md。
2. 查看 crates/braid-acp/src/{types.rs, pool.rs, provider.rs, path.rs}、crates/braid-provider-agy/src/、crates/braid-provider-codex/src/{lib.rs, pool.rs, mapper.rs, types.rs} 与 schema/v2/{ThreadListParams, ThreadListResponse, ThreadReadParams, ThreadReadResponse}.json、crates/braid-core/src/{provider.rs, registry.rs, core.rs, session.rs}、apps/desktop/src-tauri/src/commands/{provider.rs, task.rs, mod.rs} 与 apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx}。
3. 用几句话复述目标、契约兼容追加内容、与 WP-48/WP-53 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 apps/desktop/src/features/{sidebar/**, composer/**, usage/**, settings/**}、crates/braid-protocol/src/entities.rs（不要改 Workspace）、crates/braid-store/migrations/**、apps/desktop/src-tauri/src/commands/workspace.rs 与 docs/STATUS.md（WP-48 与 WP-53 正在并行开发）。
- 契约仅在 crates/braid-protocol/src/ipc.rs 追加 ExternalSessionInfo / ImportExternalSessionInput 及 2 个 IPC 命令（provider_list_external_sessions、task_import_external_session），不要碰 WorkspacePatch；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- AppShell.tsx 仅做最小 2 行挂载（导入并渲染 <ImportSessionsDialog />），不要改动侧栏与 SettingsView 渲染结构（WP-53 正在改 AppShell 的设置侧栏）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 fake ACP 与 fake Codex 完整离线集成测试：列表/路径归一化/历史导入落库/幂等去重/续聊 resume），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp49-*.png，写 docs/handoff/WP-49.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- agy 走 session/list + session/load 收集完整回放历史并立刻 session/close（严禁发任何 prompt 消耗 token，使用 SessionListEntry::normalized_cwd 规范化 Windows 百分号路径并容错 UTF-8 替换符）。
- codex 走 thread/list + thread/read(includeTurns: true) 映射历史 turns/items 落库；导入后的任务保存原 provider_session_id 并置为 Disconnected，用户发下一条消息时通过既有懒恢复机制无缝续聊。
- 标题栏「文件 → 导入历史会话…」与命令面板「导入历史会话」均可打开弹窗，支持按 Provider、当前项目与关键词筛选，已导入项显示「已导入 · 打开」，支持单条或批量导入。
```

### WP-53 设置页 Codex 风格布局重排与圆角内框统一（工作区 `d:\proj\Braid-wp53`）

```text
你负责 Braid 项目的工作包 WP-53（设置页 Codex 风格布局重排与圆角内框统一）。
当前工作区是该工作包专用的 git worktree，分支 wp/53-settings-codex-layout，已基于最新 main（含 WP-46 SSH 远程主机设置与 WP-47 圆角内框）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-53-settings-codex-layout.md，并查看参考图 docs/ui/ref-codex-settings.png。
2. 查看 apps/desktop/src/app/AppShell.tsx、apps/desktop/src/stores/ui.ts（重点 settingsCategory 与 openSettings）、apps/desktop/src/styles/shell.css 与 apps/desktop/src/features/settings/{SettingsView.tsx, index.ts, settings.css, SettingsView.test.tsx}。
3. 用几句话复述目标、负责范围、与 WP-48/WP-49 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件（apps/desktop/src/features/settings/{SettingsNav.tsx, SettingsView.tsx, index.ts, settings.css, SettingsView.test.tsx}、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/App.test.tsx 及交接文档/截图）。
- 严禁修改 crates/**、packages/protocol-ts/**、apps/desktop/src-tauri/**、apps/desktop/src/lib/ipc/**、apps/desktop/src/features/{sidebar/**, composer/**, usage/**, import-sessions/**}、apps/desktop/src/app/Titlebar.tsx、各具体设置表单组件（GeneralSection/AppearanceSection/ProvidersSection/SshHostsSection/ShortcutsSection/AdvancedSection 的业务逻辑）与 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp53-*.png（浅色设置页整体效果、深色设置页 Providers/通用效果），写 docs/handoff/WP-53.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 进入设置视图（view === "settings"）时，左侧 236px 侧栏槽位直接从项目 <Sidebar /> 切换为 <SettingsNav />，彻底消除双侧栏嵌套；右侧 .shell-main 直接展示纯设置内容页，独享与主聊天视图一致的 12px 圆角内框卡片。
- <SettingsNav /> 参照 docs/ui/ref-codex-settings.png 包含「设置」标题 + 「← 返回」按钮、轻量「搜索设置…」过滤框，以及清晰分组导航（应用：通用/外观/快捷键；Agent 与连接：Providers；数据与系统：高级），读写 useUiStore.settingsCategory 以确保标题栏「帮助 → 快捷键一览」精准跳转。
- 窄屏（< 860px）下保留便捷的分类切换方式；浅色与深色主题严格使用 styles/tokens.css 变量。
```

## 18. W6-D 提示词（v0.1.0-alpha.3 实机反馈迭代，3 个并行会话，直接复制）

`v0.1.0-alpha.3` 已发布并实机验证热更新通过。WP-54、WP-55、WP-56 文件边界已隔离，可同时开 3 个并行会话。

### WP-54 添加工作区菜单修复、Worktree 基线提示与 Windows 系统托盘（工作区 `d:\proj\Braid-wp54`）

```text
你负责 Braid 项目的工作包 WP-54（添加工作区菜单修复、Worktree 基线提示与 Windows 系统托盘）。
当前工作区是该工作包专用的 git worktree，分支 wp/54-menu-fix-and-windows-tray，已基于最新 main（v0.1.0-alpha.3）。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-54-menu-fix-and-windows-tray.md。
2. 查看 apps/desktop/src/components/ui/overlays.tsx、apps/desktop/src/styles/ui.css、apps/desktop/src/features/sidebar/Sidebar.tsx、apps/desktop/src/features/composer/{NewTaskView.tsx, BranchPicker.tsx}、apps/desktop/src/features/settings/GeneralSection.tsx、apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx}、crates/braid-protocol/src/ipc.rs（Settings）、crates/braid-store/src/settings.rs、Cargo.toml 与 apps/desktop/src-tauri/src/{main.rs, commands/mod.rs, commands/settings.rs}。
3. 用几句话复述目标、负责范围、与 WP-55/WP-56 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 crates/braid-acp/**、crates/braid-provider-agy/**、crates/braid-provider-codex/**、crates/braid-core/src/{provider.rs, registry.rs, session.rs}、apps/desktop/src-tauri/src/state.rs、apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, provider-meta.ts, settings.css}、apps/desktop/src/features/composer/{options.ts, ModelEffortPicker.tsx}、apps/desktop/src/features/import-sessions/**、apps/desktop/src/stores/providers.ts 与 docs/STATUS.md（WP-55 与 WP-56 正在并行开发）。
- 契约仅在 crates/braid-protocol/src/ipc.rs 的 Settings 兼容追加 close_to_tray（默认 true）与新增 app_exit IPC 命令，不要碰 ProviderConfig、ExternalSessionInfo、ImportExternalSessionInput；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- Tauri 托盘仅启用既有 tauri 依赖的官方内置 tray-icon（及图标解码所需 feature），不引入无关第三方 crate，并在 handoff 中写明。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp54-*.png，写 docs/handoff/WP-54.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- overlays.tsx 中为 DropdownMenu.Item 与 ContextMenu.Item 默认注入 ui-menu-item 类名，并在 ui.css 中给菜单与菜单项充足内边距、30px 项高、cursor: pointer 与 user-select: none，彻底消除「本地目录 / SSH 远程目录」紧凑且鼠标变文本选择光标的问题。
- 系统托盘左键单击/双击恢复并前置主窗口；右键菜单含「显示主窗口」「新建聊天」「检查更新…」「退出 Braid」。窗口 CloseRequested 按 close_to_tray 执行（默认 true 最小化到托盘且保持活跃任务运行；false 放行退出）；托盘「退出 Braid」与标题栏「文件 → 退出」均走显式 app_exit 真正退出并触发既有 3 秒优雅停机；切设置后通过 AtomicBool 实时生效无需重启。
```

### WP-55 SSH 远程 Agent 独立配置开关与全 Provider 模型开关过滤（工作区 `d:\proj\Braid-wp55`）

```text
你负责 Braid 项目的工作包 WP-55（SSH 远程 Agent 独立配置开关与全 Provider 模型开关过滤）。
当前工作区是该工作包专用的 git worktree，分支 wp/55-ssh-agent-cards-and-model-toggles，已基于最新 main（v0.1.0-alpha.3）。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-55-ssh-agent-cards-and-model-toggles.md。
2. 查看 crates/braid-protocol/src/ipc.rs（ProviderConfig）、apps/desktop/src-tauri/src/state.rs（RemoteProviders、initialize、ssh_host_save、provider_config_set）、apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, provider-meta.ts, settings.css, SettingsView.test.tsx}、apps/desktop/src/features/composer/{options.ts, ModelEffortPicker.tsx, composer.test.tsx} 与 apps/desktop/src/lib/ipc/mock.ts。
3. 用几句话复述目标、负责范围、与 WP-54/WP-56 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、apps/desktop/src-tauri/Cargo.toml、apps/desktop/src-tauri/src/{main.rs, tray.rs, commands/app.rs}、crates/braid-store/**、crates/braid-acp/**、crates/braid-provider-agy/**、crates/braid-provider-codex/**、crates/braid-core/src/{provider.rs, registry.rs, session.rs}、apps/desktop/src/components/ui/overlays.tsx、apps/desktop/src/styles/ui.css、apps/desktop/src/features/sidebar/**、apps/desktop/src/features/settings/GeneralSection.tsx、apps/desktop/src/features/composer/{NewTaskView.tsx, BranchPicker.tsx}、apps/desktop/src/features/import-sessions/**、apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx} 与 docs/STATUS.md（WP-54 与 WP-56 正在并行开发）。
- 契约仅在 crates/braid-protocol/src/ipc.rs 的 ProviderConfig 兼容追加 disabled_models: Vec<String>（默认空数组），不要碰 Settings、ExternalSessionInfo、ImportExternalSessionInput；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp55-*.png，写 docs/handoff/WP-55.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 远程 Provider（ssh:<host_id>:agy 与 ssh:<host_id>:codex）在 state.rs 中同样从 provider_configs 读取并应用独立 ProviderConfig（独立启停、进程模式、额外参数、环境变量、disabled_models），有效启用态为 host.enabled && agent_config.enabled；关闭主机再打开时保持单 Agent 各自的启停记忆。
- SshHostsSection 下每个 SSH 主机头保留连接地址、主机总开关、测试、编辑、删除，下方直接复用本地 ProviderCard 样式内嵌该主机独立的 Antigravity 与 Codex 两张卡片。
- 每张本地与远程 ProviderCard 新增可折叠的「可用模型（已启用 X / 共 Y）」列表，每个模型配独立 Switch（写入 disabledModels 黑名单，新上线模型自动默认开启）；options.ts 的 useProviderModels 自动过滤 disabledModels，ModelEffortPicker 对历史任务已选中的禁用模型做保底显示不报错。
```

### WP-56 导入历史会话支持 Antigravity 桌面版与 CLI 版双来源（工作区 `d:\proj\Braid-wp56`）

```text
你负责 Braid 项目的工作包 WP-56（导入历史会话支持 Antigravity 桌面版与 CLI 版双来源及跨数据目录无缝续聊）。
当前工作区是该工作包专用的 git worktree，分支 wp/56-agy-desktop-history-import，已基于最新 main（v0.1.0-alpha.3）。

开工前：
1. 阅读 AGENTS.md、docs/tasks/WP-56-agy-desktop-history-import.md 与 docs/handoff/WP-49.md。
2. 查看 crates/braid-protocol/src/ipc.rs（ExternalSessionInfo）、crates/braid-acp/src/provider.rs（list_external_sessions、load_external_history、resume）、crates/braid-provider-agy/src/{lib.rs, launch.rs, history.rs}、crates/braid-provider-codex/src/lib.rs（external_history_tests）、crates/braid-core/src/core.rs 与 apps/desktop/src/features/import-sessions/{ImportSessionsDialog.tsx, import-sessions.css, import-sessions.test.tsx}。
3. 用几句话复述目标、负责范围、与 WP-54/WP-55 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、apps/desktop/src-tauri/**、crates/braid-store/**、apps/desktop/src/components/ui/**、apps/desktop/src/styles/ui.css、apps/desktop/src/features/{sidebar/**, settings/**, composer/**}、apps/desktop/src/stores/providers.ts、apps/desktop/src/app/{Titlebar.tsx, AppShell.tsx} 与 docs/STATUS.md（WP-54 与 WP-55 正在并行开发）。
- 契约仅在 crates/braid-protocol/src/ipc.rs 的 ExternalSessionInfo 兼容追加 source?: string | null，不要碰 Settings、ProviderConfig；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含基于 fake ACP 的双源扫描、单源容错、桌面版零 prompt 导入、首次续聊保留 desktop: 前缀与二次再续聊完整离线集成测试），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp56-*.png，写 docs/handoff/WP-56.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 本机已实测 agy acp --app-data-dir antigravity 可在 Antigravity 桌面端运行中无锁冲突直接通过标准 ACP session/list 读出全部桌面版会话且完整支持 load 与 resume。
- 桌面版会话用 desktop:<raw_session_id> 前缀编码落库（CLI 版保持无前缀完全兼容存量任务）；load_external_history 与 resume 识别前缀后自动路由到带 --app-data-dir antigravity 的独立进程池并向 JSON-RPC 传输裸 <raw_session_id>，同时 SessionStarted.provider_session_id 与 AcpSession::provider_session_id() 务必保留 desktop: 前缀，确保二次重启后仍能正确续聊。
- 前端 ImportSessionsDialog 升级为「全部 / Antigravity 桌面版 / Antigravity CLI / Codex」4 组来源筛选并在每行清晰展示来源标签。
```

### WP-57 即时标题、agy 512K 上下文、Info 实时 Token 与额度分标签/可用视角（工作区 `d:\proj\Braid-wp57`）

```text
你负责 Braid 项目的工作包 WP-57（首条提示词即时标题、agy 512K 上下文校准、Info 面板实时 Token 与账号额度分标签/可用额度重构）。
当前工作区是该工作包专用的 git worktree，分支 wp/57-title-context-info-polish，与 WP-54 / WP-55 / WP-56 / WP-58 并行且零文件重叠。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-57-title-context-info-polish.md。
2. 查看 crates/braid-core/src/{session.rs, event_bus.rs, support.rs}、apps/desktop/src/features/changes/{InfoPanel.tsx, changes.css, panels.test.tsx} 与 apps/desktop/src/features/usage/{ContextWindowRing.tsx, ProviderUsageIndicator.tsx, useProviderUsageRefresh.ts, usage.css, usage.test.tsx}。
3. 用几句话复述目标、负责范围、与 WP-54/WP-55/WP-56/WP-58 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、apps/desktop/src-tauri/**、crates/braid-protocol/**、packages/protocol-ts/**、crates/braid-store/**、crates/braid-acp/**、crates/braid-provider-agy/**、crates/braid-provider-codex/**、crates/braid-core/src/core.rs、apps/desktop/src/lib/ipc/**、apps/desktop/src/components/ui/**、apps/desktop/src/styles/ui.css、apps/desktop/src/features/{sidebar/**, settings/**, composer/**, conversation/**, import-sessions/**}、apps/desktop/src/stores/providers.ts、apps/desktop/src/app/** 与 docs/STATUS.md。
- 零契约变更、零新增依赖。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp57-*.png，写 docs/handoff/WP-57.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 创建带 initial_prompt 且无显式标题的任务（以及空任务发首条 prompt）时，立即用 extract_fallback_title 作为初始标题，不再长时间停在「新任务」；保持 has_explicit_title = false，使后续 agy/codex 的 TitleSuggested 仍可覆盖升级为更精炼的 AI 标题，而用户手动改名后不再被覆盖。
- EventBus 对 provider == "agy" || provider.ends_with(":agy") 的 ContextUpdated.context_window 封顶校准为 512_000（512K），ContextWindowRing 与 InfoPanel 对存量旧 agy 会话做同等展示兼容，其他 Provider 保持原值不动。
- InfoPanel 实时展示当前上下文占用（used / contextWindow 与进度条）与运行中本轮实时 Token，turnCompleted 到达时清零临时增量不重复累加，并修复无 usage 的 turnCompleted 不递增完成轮次的 bug。
- AccountQuotaRing 按「本机」与各 SSH 主机拆分为标签页（无远程主机时不展示多余标签栏）：点开浮层默认仅刷新「本机」标签下的 Provider，切换到某远程标签才按需刷新该远程主机 Provider（保留 4 秒按标签防抖，无后台轮询）；所有百分比由「已用」改为「可用 XX%」与剩余可用进度条（<=5% 红、<=20% 琥珀），并修复 usage.css 的 min-width: 0 / overflow-x: hidden 彻底消除横向滚动条与右侧数字裁切。
```

### WP-58 会话过程步骤默认折叠与「会话信息密度」设置（工作区 `d:\proj\Braid-wp58`）

```text
你负责 Braid 项目的工作包 WP-58（会话过程步骤默认折叠与「会话信息密度」设置）。
当前工作区是该工作包专用的 git worktree，分支 wp/58-conversation-activity-density，与 WP-54 / WP-55 / WP-56 / WP-57 并行。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-58-conversation-activity-density.md。
2. 查看 crates/braid-protocol/src/{ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/settings.rs、apps/desktop/src/stores/settings.ts、apps/desktop/src/features/settings/{AppearanceSection.tsx, SettingsNav.tsx} 与 apps/desktop/src/features/conversation/{rows.ts, ConversationView.tsx, conversation.css, ConversationView.test.ts}。
3. 用几句话复述目标、负责范围、与 WP-54/55/56/57 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、apps/desktop/src-tauri/**、crates/braid-core/**、crates/braid-acp/**、crates/braid-provider-agy/**、crates/braid-provider-codex/**、apps/desktop/src/components/ui/**、apps/desktop/src/styles/ui.css、apps/desktop/src/features/{sidebar/**, composer/**, changes/**, usage/**, import-sessions/**}、apps/desktop/src/features/settings/{GeneralSection.tsx, ProvidersSection.tsx, SshHostsSection.tsx, provider-meta.ts, settings.css}、apps/desktop/src/stores/providers.ts、apps/desktop/src/app/** 与 docs/STATUS.md。
- 契约仅新增 ConversationDensity 枚举并在 Settings 末尾追加 conversation_density（缺省 Compact），不要改 ProviderConfig / ExternalSessionInfo / ImportExternalSessionInput，也不要重排 Settings 原有字段；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- 零新增依赖；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准，运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp58-*.png（默认精简折叠态会话流、点击展开过程组、外观页会话信息密度设置），写 docs/handoff/WP-58.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 「精简（默认 compact）」将连续的思考、工具调用、修改文件、执行命令、计划与已处理审批聚合成 1 个默认折叠的过程摘要行（稳定 key 基于组首 item.id，流式追加新步骤时绝不丢失用户已展开的状态），点击原地展开/收起；待审批卡片、错误卡片、用户消息与 Agent 正式回复绝不折叠。
- 「标准（balanced）」逐条展示单行摘要（保留连续 3+ 同类已完成只读/搜索合并），单条详情默认收起；「详细（detailed）」不合并且默认展开思考正文、工具输入与终端输出/Diff。
- 设置页「外观」新增三档「会话信息密度」单选卡并即时生效，确保虚拟滚动测高在展开/收起与切换密度时无重叠与跳动。
- 顺手清理 ConversationView 两处视觉瑕疵：移除被块级段落挤到下一行左侧的蓝色块状流式光标 .conversation-stream-caret（仅保留 sr-only 状态播报），并将悬浮复制工具栏 .conversation-message-actions 挪至消息底部避免遮挡正文第一行右侧文字。
```

### WP-59 顶栏面包屑、双击重命名、Ctrl 多选、绿点/红停、对话快速跳转与消息复制/分支（工作区 `d:\proj\Braid-wp59`）

```text
你负责 Braid 项目的工作包 WP-59（会话顶栏项目名分隔、侧栏双击重命名、Ctrl 多选批量操作、完成绿点、红色停止按钮、Antigravity 风格对话快速跳转栏，以及用户/Agent 消息复制与会话分支 task_fork）。
当前工作区是该工作包专用的 git worktree，分支 wp/59-header-rename-multiselect-dot，已基于最新 main（含 WP-54 ~ WP-58），与 WP-60 / WP-61 协同开发，零新增依赖、零 SQLite 迁移。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-59-header-rename-multiselect-dot.md。
2. 查看 crates/braid-core/src/{session.rs, core.rs}、apps/desktop/src-tauri/src/{commands/task.rs, main.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx, ConversationView.tsx, rows.ts, conversation.css}、apps/desktop/src/features/sidebar/{Sidebar.tsx, TaskRow.tsx, WorkspaceRowMenu.tsx, WorkspaceRowMenu.test.tsx}、apps/desktop/src/features/composer/composer.css、apps/desktop/src/styles/{shell.css, ui.css, tokens.css}。
3. 用几句话复述目标、负责范围、与 WP-60/WP-61 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、crates/braid-protocol/**、packages/protocol-ts/**、crates/braid-store/**、crates/braid-core/src/{worktree.rs, lifecycle.rs}、apps/desktop/src-tauri/src/commands/worktree.rs、apps/desktop/src/lib/ipc/mock/seed.ts、apps/desktop/src/components/ui/**、apps/desktop/src/stores/**、apps/desktop/src/app/**、apps/desktop/src/features/{board/**, changes/**, settings/**, updater/**, usage/**, import-sessions/**, schedules/**}、apps/desktop/src/features/composer/*.{ts,tsx} 与 docs/STATUS.md。
- Sidebar.tsx 不要改动顶部「新聊天」按钮区域（WP-61 会在其正下方放「新建任务」）；ui.css 仅改 .ui-status[data-status="unread"] > span 的背景色（不要碰 .ui-menu / .ui-menu-item 区域）；composer.css 仅改 .prompt-send-btn--stop 停止按钮样式。
- 仅兼容追加 task_fork(taskId, upToSeq?) -> Task IPC 命令并记录到 docs/contracts/CHANGELOG.md，不改动任何现有协议结构体，零新增依赖；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Rust task_fork 中间轮次截断、零修改原任务与首条追问自动续聊单测，及全套前端单测），运行 pnpm check 全绿，保存至少 5 张验收截图到 docs/handoff/assets/wp59-*.png，写 docs/handoff/WP-59.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 顶栏标题改为 Antigravity 风格「项目名 / 会话标题」（项目名与 / 分隔符柔和弱化，自由会话不带 /，SSH 远程项目保留小巧 Server 图标），双击会话标题重命名保留项目名前缀。
- 侧栏 TaskRow 支持双击原地内联重命名（Enter 提交、Escape 取消、blur 保存、空串拦截）；侧栏同时支持按住 Ctrl（macOS 兼容 Cmd）及 Shift 多选会话或项目（互斥、普通点击或 Escape 退出），底部浮现批量操作栏（归档/取消归档、带二次确认的删除/移除、取消）且右键已选中项自动联动批量菜单。
- 任务完成后的未读提示小点在 shell.css 与 ui.css 统一改为 var(--status-done) 语义绿色；运行中停止按钮 .prompt-send-btn--stop 在 composer.css 改为红底白方块（background: var(--status-error); color: var(--text-on-error)），在 tokens.css 补充 --text-on-error: #ffffff。
- 在 ConversationView 左侧新增 Antigravity 风格对话快速跳转栏（TurnTimelineRail.tsx + turn-timeline.ts）：总轮次 >= 2 时显示；昨天及之前的对话按本地自然日合并为竖向圆角长条（悬停弹出带鼠标桥接的当天轮次列表，顶部显示日期星期/起止时间/轮数，每行展示 HH:MM + 提问预览，点击直达该轮）；今天的对话每轮为一个小圆点（悬停显示提问2行+回复3行摘要+X/Y与时间，点击直达该轮）；随滚动实时高亮当前可视轮次，跳转后做虚拟滚动二次测高防跳偏，且切换会话信息密度后 rowIndex 自动同步。
- 补齐消息复制与会话分支：用户消息气泡下方提供轻量复制按钮；Agent 每条已完成回复底部操作栏提供「复制」按钮、「分支到新聊天（GitFork）」按钮与时间。task_fork 克隆源任务配置与 seq <= up_to_seq 历史事件为 Disconnected 新任务（worktree 必须置 None 防止误删原任务 worktree，provider_session_id 置 None 零 token 启动并复用既有 reconnect_session + build_context_summary 续聊，末尾追加分支提示 Notice），原任务丝毫不受影响。
```

### WP-60 缺失设置项补齐、视图与布局记忆及孤立 Worktree 清理（工作区 `d:\proj\Braid-wp60`）

```text
你负责 Braid 项目的工作包 WP-60（看板/Diff 默认视图记忆、Worktree 默认值、自动更新控制、界面布局本地记忆与真实 worktree_prune 清理孤立 Worktree）。
当前工作区是该工作包专用的 git worktree，分支 wp/60-settings-persistence-and-worktree-prune，已基于最新 main（含 WP-54 ~ WP-58），与 WP-59 / WP-61 协同开发。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-60-settings-persistence-and-worktree-prune.md。
2. 查看 crates/braid-protocol/src/{ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/settings.rs、crates/braid-core/src/{worktree.rs, core.rs, lifecycle.rs}、apps/desktop/src-tauri/src/{commands/worktree.rs, main.rs}、apps/desktop/src/stores/{settings.ts, ui.ts}、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/features/board/BoardView.tsx、apps/desktop/src/features/changes/{ChangesPanel.tsx, ReviewView.tsx, WorktreeBar.tsx}、apps/desktop/src/features/composer/NewTaskView.tsx、apps/desktop/src/features/updater/{UpdaterHost.tsx, store.ts} 与 apps/desktop/src/features/settings/{GeneralSection.tsx, AppearanceSection.tsx, AdvancedSection.tsx, SettingsNav.tsx}。
3. 用几句话复述目标、负责范围、与 WP-59/WP-61 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 只改任务卡"负责范围"内的文件；严禁修改 Cargo.toml、apps/desktop/src/features/conversation/**、apps/desktop/src/features/sidebar/**、apps/desktop/src/features/composer/composer.css、apps/desktop/src/styles/{tokens.css, shell.css, ui.css}、apps/desktop/src/components/ui/** 与 docs/STATUS.md。
- 契约按 v1.8 兼容追加：新增 BoardViewMode、DiffViewMode、WorktreePruneResult，给 MergeStrategy 派生 Default（NoFf），在 Settings 末尾追加 5 个带 #[serde(default)] 的兼容字段，新增 worktree_prune IPC 命令；严禁重排或改动 Settings 原有字段；运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- 零新增依赖；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Rust settings 旧库兼容单测、worktree_prune 离线集成安全边界单测与全套前端单测），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp60-*.png，写 docs/handoff/WP-60.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 看板与 Diff 均采用「设置页显式可配 + 页面内切换自动写回设置」的双联动机制，确保用户切到紧凑表格或并排 Diff 后关闭重开不再回退。
- worktree_prune 严守安全边界：仅清理位于 WorktreeService::worktree_root()（%LOCALAPPDATA%\Braid\worktrees 或 BRAID_WORKTREE_DIR）下且不被 SQLite tasks 表中任何任务（含已归档）引用的孤立目录，并对已注册本地 Git 工作区执行 git worktree prune；绝不触碰托管目录外的任何用户手工 worktree；单仓库/单目录异常写入 errors 继续清理其余项。
- 界面布局记忆（侧栏折叠态、侧栏宽度、右面板宽度、侧栏折叠分组）放在新建 stores/layout-prefs.ts 读写 localStorage（带容错与范围钳位），注意不要污染既有前端单元测试的初始布局状态。
- 记得在 SettingsNav.tsx 补全 WP-54（关闭主窗口时/托盘）及 WP-60 所有新增设置项的搜索关键词。
```

### WP-61 定时任务（Scheduled Tasks / Automations）（工作区 `d:\proj\Braid-wp61`）

```text
你负责 Braid 项目的工作包 WP-61（定时任务：左侧 Dock 栏定时任务入口、侧栏「新聊天」下方「新建任务」入口、Codex 风格模板首页与设置弹窗、SQLite 迁移 0006 与 Rust 后台定时调度引擎）。
当前工作区是该工作包专用的 git worktree，分支 wp/61-scheduled-tasks，已基于最新 main（含 WP-54 ~ WP-58），零新增依赖。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-61-scheduled-tasks.md。
2. 查看 crates/braid-protocol/src/{ipc.rs, events.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/{migrations.rs, lib.rs}、crates/braid-core/src/{core.rs, lib.rs}、apps/desktop/src-tauri/src/{commands/mod.rs, main.rs, events.rs}、apps/desktop/src/stores/ui.ts、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/features/sidebar/Sidebar.tsx 与 apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}。
3. 用几句话复述目标、负责范围、与 WP-59/WP-60 的隔离红线、验收标准和你的实现步骤，然后直接开工，不需要等我确认。

规则：
- 零新增 Cargo / npm 依赖（严禁修改根 Cargo.toml、package.json、pnpm-lock.yaml、Cargo.lock）；日历与下次触发计算请使用纯整数 Gregorian 日历算法（Howard Hinnant days_from_civil/civil_from_days）配合前端传入的 timezoneOffsetMinutes。
- 只改任务卡"负责范围"内的文件；严禁修改 Settings / ProviderConfig / ExternalSessionInfo 字段、crates/braid-store/src/settings.rs、crates/braid-core/src/{session.rs, worktree.rs, lifecycle.rs}、apps/desktop/src/features/{conversation/**, board/**, changes/**, settings/**, updater/**, composer/**}、apps/desktop/src/styles/{tokens.css, ui.css}、apps/desktop/src/components/ui/** 与 docs/STATUS.md。
- Sidebar.tsx 仅在顶部「新聊天」按钮正下方新增「新建任务」按钮，不要改动项目组、任务行、右键菜单或底部区域；AppShell.tsx 仅新增 Dock 栏图标、schedules 视图切换与全局 ScheduleFormDialog 挂载，不要触碰 sidebarWidth/panelWidth。
- 契约按 v1.9 兼容追加定时任务 DTO、事件与 6 个 schedule_* IPC 命令，运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md；SQLite 新增 0006_scheduled_tasks.sql 迁移。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含全 6 种重复规则日历单测、SQLite 0006 迁移与级联删除单测、基于 MockProvider 的后台到期触发/防重入/复用会话/一次性自动停用/手动立即运行集成测试与前端全套单测），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp61-*.png（定时任务空态与模板页、设置定时任务弹窗含展开高级区、定时任务详情与运行历史），写 docs/handoff/WP-61.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 左侧 Dock 栏新增「定时任务」图标（CalendarClock），点击后左栏切为 ScheduleSidebar（含标题「定时任务」、筛选/搜索、「+ 新建任务」与定时任务列表），右栏切为 SchedulesView（空态/未选中展示 Codex 风格「安排任务」与 6 张快捷模板卡片，选中展示详情、启停开关、立即运行、编辑/删除与运行历史，点历史记录直达对应对话）。
- 聊天侧栏「新聊天」正下方新增「新建任务」按钮，点击直接打开「设置定时任务」弹窗（标题/说明、项目、重复[每天/工作日/每周/每小时/自定义间隔/仅一次]、时间、可折叠「高级」区[启用开关、通知策略、每次运行都开启新聊天、Provider、模型、思考强度、审批策略]）。
- 后台调度引擎到期触发时务必先原子推进 next_run_at 再执行任务，避免重复触发；应用关闭/shutdown 时优雅停止调度循环。
```

### WP-62 会话体验精修、撤回编辑重发、终端实时流、等待任务、失败态修复与空项目展示（工作区 `d:\proj\Braid-wp62`）

```text
你负责 Braid 项目的工作包 WP-62（用户消息气泡靠右与限高展开、Codex 原生 thread/revert 与 agy fork+归档撤回重发、终端尾部实时流式与耗时、大模型等待任务与后台任务状态条、失败态工具停转与放开输入/换模型、空项目展开显示「暂无聊天」）。
当前工作区是该工作包专用的 git worktree，分支 wp/62-conversation-polish-revert-streaming，已基于最新 main（含 WP-54 ~ WP-61），零新增依赖。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-62-conversation-polish-revert-streaming-and-empty-project.md。
2. 查看 crates/braid-protocol/src/{ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/{events.rs, turns.rs}、crates/braid-core/src/{provider.rs, session.rs, core.rs, diff.rs}、crates/braid-acp/src/{provider.rs, types.rs}、crates/braid-provider-codex/src/{pool.rs, lib.rs, mapper.rs}、apps/desktop/src-tauri/src/commands/{task.rs, mod.rs}、apps/desktop/src/stores/{transcript.ts, queue.ts}、apps/desktop/src/features/composer/Composer.tsx、apps/desktop/src/features/conversation/{ConversationView.tsx, rows.ts, conversation.css}、apps/desktop/src/features/sidebar/{Sidebar.tsx, WorkspaceRowMenu.tsx} 与 apps/desktop/src/styles/shell.css。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零新增 Cargo / npm 依赖（严禁修改根 Cargo.toml、package.json、pnpm-lock.yaml、Cargo.lock）；不要修改 docs/STATUS.md；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 契约按 v1.10 兼容追加 EditAndResendInput 与 task_edit_and_resend(input) -> Task IPC 命令，运行 pnpm gen:types 同步生成文件并更新 docs/contracts/CHANGELOG.md。
- 完成后逐条自测验收标准（含 Rust 离线单测与前端单测），运行 pnpm check 全绿，保存至少 4 张验收截图到 docs/handoff/assets/wp62-*.png，写 docs/handoff/WP-62.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 用户消息气泡靠右对齐（max-width: min(82%, 620px)），默认限高约 5–6 行（140px），超出时底部柔和渐变并点击展开/收起，联动 virtualizer.measure() 防重叠。
- task_edit_and_resend：Codex 优先通过 thread/read(includeTurns: true) 映射第 turn_index 轮服务端 beforeTurnId 并调原生 thread/revert 原地截断 SQLite 事件后在原会话重发；agy 等不支持原生 revert 的 Provider 在目标消息前截断 fork 新会话并自动将原会话 archived = true 归档，再于新会话立即发送编辑后消息；若勾选 revert_files 且目标轮次有 baseline_tree 则先安全恢复工作区改动；同时普通末尾 task_fork 对 agy 优先复用已实测可用的原生 session/fork。
- 终端流式输出：Codex 侧对高频 item/commandExecution/outputDelta 做约 100ms 节流合并（结束前冲刷最终内容），前端 TerminalOutput 在 streaming/inProgress 态切换为 tail 尾部实时预览并自动滚底；对 agy 等非流式 inProgress 命令展示实时已运行耗时。
- 识别 schedule（提取 DurationSeconds/Prompt/CronExpression）与 manage_task，渲染专用等待文案与前端实时倒计时；存在运行中后台命令或定时等待时，在输入框上方展示克制的后台任务汇总条，点击定位展开。
- 失败态修复：transcript.ts 的 finalizeStreaming 在 error 与异常 turnCompleted 时把残留 inProgress/pending 工具置为 failed 停转；前后端对 TaskStatus::Failed 均放开模型/思考强度切换与直接发新消息自动恢复（自动清理失效进程并重置崩溃熔断计数）。
- 空项目在 Sidebar.tsx / WorkspaceRowMenu.tsx 中允许正常展开/收起并切换文件夹开合图标，展开无会话时缩进显示弱化的「暂无聊天」（筛选生效无命中时显示「无匹配会话」）。
```

### WP-63 体验精修与高频遗留项（工作区 `d:\proj\Braid-wp63`）

```text
你负责 Braid 项目的工作包 WP-63（对话快速跳转圆点间距收紧、已有会话权限策略随时可切换、聚合步骤组外层图标不再因单步失败变红 X、输入框与对话记录的图片缩略图及非图片文件纯路径附件、全局搜索命中按 seq 滚动定位高亮、定时任务运行历史异步追踪 TurnCompleted 真实终态与耗时、首次启动引导第 2 步允许跳过工作区）。
当前工作区是该工作包专用的 git worktree，分支 wp/63-timeline-search-schedule-polish，已基于最新 main（v0.1.0-alpha.4），零新增依赖、契约仅 v1.11 兼容追加 TaskPatch.approval_policy。

开工前：
1. 阅读 AGENTS.md 与 docs/tasks/WP-63-timeline-search-schedule-polish.md。
2. 查看 crates/braid-protocol/src/ipc.rs、crates/braid-store/src/{tasks.rs, schedules.rs}、crates/braid-core/src/{session.rs, schedules.rs, core.rs}、apps/desktop/src/features/composer/{Composer.tsx, PromptEditor.tsx, prompt.ts, attachments.ts, composer.css}、apps/desktop/src/stores/{drafts.ts, ui.ts}、apps/desktop/src/features/conversation/{conversation.css, ConversationView.tsx}、apps/desktop/src/features/palette/CommandPalette.tsx、apps/desktop/src/features/schedules/SchedulesView.tsx 与 apps/desktop/src/features/onboarding/OnboardingView.tsx。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零 SQLite 迁移、零新增 Cargo / npm 依赖；契约按 v1.11 仅在 TaskPatch 末尾追加可选字段 approval_policy: Option<ApprovalPolicy>，运行 pnpm gen:types 同步并更新 docs/contracts/CHANGELOG.md。
- 与 WP-64/WP-65 的隔离红线：严禁修改根 Cargo.toml、Cargo.lock、apps/desktop/src-tauri/**、crates/braid-acp/**、crates/braid-provider-*/**、apps/desktop/src/styles/{tokens.css, ui.css}、apps/desktop/src/features/{settings/**, import-sessions/**}、apps/desktop/src/features/conversation/ConversationHeader.tsx 与 docs/STATUS.md；apps/desktop/src/lib/ipc/mock.ts 仅在 taskUpdate 处理 patch.approvalPolicy，不要改动 mock provider 列表。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含权限切换热会话重置单测、定时终态追踪与重启清理测试 + 前端全套单测），运行 pnpm check 全绿，保存至少 4 张验收截图到 docs/handoff/assets/wp63-*.png，写 docs/handoff/WP-63.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 对话跳转圆点间距：在 conversation.css 中将 .turn-timeline-track 的 gap 设为 0，.turn-timeline-node 调整为 width: 16px; height: 9px，圆点 span 为 5px × 5px（中心距 9px），dayPill 高度 16px、条身 4px × 12px，保证热区连续且 40+ 轮时不再把顶部往日长条顶出可视区。
- 已有会话权限可切换：Composer.tsx 将左侧静态「帮我批准」文本改为同 NewTaskView 的 DropdownMenu（帮我批准 / 自动编辑 / 全自动），空闲/休眠/失败/取消态可切，运行中禁灰；SessionManager::update_task 校验非运行态后落库 approval_policy，若内存中已有热会话则优雅关闭并切为 Disconnected，下一轮自动以新权限策略无缝恢复（使 agy/codex 进程级 FullAuto 与模式同步生效）。
- 聚合步骤组外层图标：ActivityGroupRow 外层图标仅区分运行中（旋转 LoaderCircle）与已结束（中性 Layers），不再因个别子工具失败把外层图标变成红 X；保留文字摘要「失败 N」与展开后单条失败行的红 X。
- 图片缩略图与非图片文件引用附件：输入框顶部图片显示 48×48 圆角缩略图（右上角圆形 × 移除、点击大图预览）；对话记录中图片在用户气泡正上方靠右显示圆角缩略图条（点击大图灯箱预览）；+ 菜单新增「添加文件附件」，桌面端通过已授权的 plugin:dialog|open 直接拿路径，绝不读文件内容进上下文，挂入 PromptDraft.files 并编码为 ContentBlock::FileRef（仅传路径引用），对话记录以简洁文件附件标签展示。
- 全局搜索定位：在 ui.ts 新增 pendingScrollTarget 与 selectTaskAtSeq(taskId, seq)，CommandPalette 点击消息结果时调用；ConversationView 在 transcript 与 rows 就绪后滚动到含目标 seq 的行（若位于折叠步骤组内则自动展开）并施加短暂柔和高亮（全部使用 tokens.css 语义色）。
- 定时任务终态追踪：派发前先订阅 event_bus，派发成功后调用 attach_run_task 关联 task_id 并保持 running 状态返回，后台监听 TurnCompleted 或 TaskUpdated 终态事件异步回写 succeeded/failed/cancelled 与真实 finished_at，同时按 notify_mode 发送完成/失败通知；core 启动恢复时把遗留 running 记录置为 failed；SchedulesView 在收到 schedule_updated 时自动刷新运行历史。
- 首次启动引导：OnboardingView 第 2 步增加「跳过，先自由对话」次要按钮允许零工作区继续第 3 步并落盘 onboarded: true；顺手把 providerOrder 预留为 { agy: 0, codex: 1, opencode: 2, pi: 3, claude: 4, mock: 5 }。
```

### WP-64 OpenCode Provider（工作区 `d:\proj\Braid-wp64`）

```text
你负责 Braid 项目的工作包 WP-64（接入本机 OpenCode Provider，复用 crates/braid-acp 对接 opencode acp，支持模型/思考档位/模式切换、权限审批、恢复、原生 fork 与本机历史会话导入）。
当前工作区是该工作包专用的 git worktree，分支 wp/64-provider-opencode，已基于最新 main（v0.1.0-alpha.4），零契约变更、零新增外部依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-64-provider-opencode.md。
2. 参考现有实现：crates/braid-acp/src/{provider.rs, mapper.rs, pool.rs}、crates/braid-provider-agy/src/{lib.rs, launch.rs, models.rs, probe.rs}、apps/desktop/src-tauri/src/state.rs、apps/desktop/src/features/settings/provider-meta.ts、apps/desktop/src/features/import-sessions/ImportSessionsDialog.tsx。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更、零新增外部 Cargo / npm 依赖（新建 crates/braid-provider-opencode 仅复用根 Cargo.toml 的 workspace 依赖）。
- 仅在共享注册文件（Cargo.toml、src-tauri/Cargo.toml、state.rs、tokens.css、ui.css、provider-meta.ts、ConversationHeader.tsx、ImportSessionsDialog.tsx、import-sessions.css）做最小追加式改动；严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/types.ts、crates/braid-provider-{agy, codex}/**、crates/braid-store/**、apps/desktop/src/features/{conversation/ConversationView.tsx, conversation/conversation.css, palette/**, schedules/**, onboarding/**} 与 docs/STATUS.md。
- 不要读取或打印任何 opencode 凭据文件；Rust 常规测试不得依赖真实 opencode CLI（真机测试标 #[ignore]，并兼容 Windows 8.3 短路径）；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含离线假 ACP 集成测试 + 手动运行 #[ignore] 本机真机冒烟测试并清理测试会话），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp64-*.png，写 docs/handoff/WP-64.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 本机已核验 opencode v2.4.5：opencode acp 原生支持 ACP v1（loadSession、image、embeddedContext、session/list、session/fork、session/resume、session/close），session/new 返回 configOptions（id=model、id=effort[low/high/max/default]、id=mode[build/plan]）；opencode models 快速列出 provider/model 不创建空会话。
- probe 与 list_models 优先用 opencode --version 与 opencode models（零空会话残留），未登录映射 NotLoggedIn 并提示 `opencode auth login`。
- 启用 supports_external_sessions() -> true 复用 braid-acp 的 session/list 与 session/load，并在 ImportSessionsDialog 增加 OpenCode 来源筛选。
```

### WP-65 Pi Agent Provider（工作区 `d:\proj\Braid-wp65`）

```text
你负责 Braid 项目的工作包 WP-65（接入本机 Pi Agent Provider，基于官方 pi --mode rpc JSONL 协议实现独立 crates/braid-provider-pi，支持多提供商模型、思考强度、实时文本/思考/工具输出流、扩展弹窗审批、斜杠命令、会话恢复与原生 clone fork）。
当前工作区是该工作包专用的 git worktree，分支 wp/65-provider-pi，已基于最新 main（v0.1.0-alpha.4），零契约变更、零新增外部依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-65-provider-pi.md。
2. 查阅本机官方 Pi RPC 协议文档（只读，切勿读取 ~/.pi 下的任何凭据文件）：C:\Users\chentao\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\{rpc.md, rpc-commands.md, json.md, rpc-extension-ui.md}，并参考 crates/braid-provider-codex/src/{lib.rs, transport.rs, mapper.rs, probe.rs} 与 apps/desktop/src-tauri/src/state.rs。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更、零新增外部 Cargo / npm 依赖（新建 crates/braid-provider-pi 仅复用根 Cargo.toml 的 workspace 依赖与 braid-core::process）。
- 仅在共享注册文件（Cargo.toml、src-tauri/Cargo.toml、state.rs、tokens.css、ui.css、provider-meta.ts、ConversationHeader.tsx）做最小追加式改动；严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/types.ts、crates/braid-acp/**、crates/braid-provider-{agy, codex}/**、crates/braid-store/**、apps/desktop/src/features/{conversation/ConversationView.tsx, conversation/conversation.css, palette/**, schedules/**, onboarding/**, import-sessions/**} 与 docs/STATUS.md。
- 不要读取或打印任何 ~/.pi 凭据/密钥文件；Rust 常规测试不得依赖真实 pi CLI（真机测试标 #[ignore]，并兼容 Windows 8.3 短路径）；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含离线假 RPC 集成测试 + 手动运行 #[ignore] 本机真机冒烟测试），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp65-*.png，写 docs/handoff/WP-65.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 本机已核验 pi 1.8.0 四个关键细节，务必落实：
  1) 严格按字节 LF (\n) 分帧并严格按命令 id 关联 response——启动时和运行中用户扩展会异步插队推送 extension_ui_request（如 setStatus/notify/setWidget），绝不能按行顺序匹配响应；
  2) probe / list_models / list_commands 必须传 --mode rpc --no-session 防污染会话目录；真实业务任务不传 --no-session，通过 get_state 记录 sessionFile 用于 --session 恢复与 clone 原生 fork；
  3) 模型 ID 内部可能自带 `/`（如 provider="agy-router", id="codex/gpt-6-luna"），统一编码为 "{provider}/{id}" 且反解 set_model 时必须用 split_once('/') 拆回 (provider, modelId)；
  4) 以 agent_settled { aborted } 作为轮次终态信号（若 prompt 响应 disposition == "handled" 则直接完成本轮），同时将 tool_execution_update 的 partialResult 映射为实时工具/终端输出，将 confirm/select 类型的 extension_ui_request 桥接为 PermissionRequested 审批（input/editor 安全回复 cancelled: true 避免挂死）；ContentBlock::FileRef 仅拼接路径引用 @{path}，严禁读取文件内容塞入上下文。
```

### WP-41 集成终端（工作区 `d:\proj\Braid-wp41`）

```text
你负责 Braid 项目的工作包 WP-41（集成终端：基于 portable-pty / Windows ConPTY 实现 crates/braid-pty，接通已有 terminal_* Tauri 命令与退出/删任务清理，前端基于 @xterm/xterm 实现右面板多标签交互终端并支持切任务保活与缩放自适应）。
当前工作区是该工作包专用的 git worktree，分支 wp/41-terminal，已基于最新 main（v0.1.0-alpha.5）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-41-terminal.md。
2. 查看 crates/braid-pty/{Cargo.toml, src/lib.rs}、apps/desktop/src-tauri/src/{commands/terminal.rs, commands/task.rs, state.rs}、apps/desktop/src/features/terminal/index.ts、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/lib/ipc/{tauri.ts, mock.ts} 与 apps/desktop/src/styles/tokens.css。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更（terminal_open/write/resize/close 已在契约与 commands/mod.rs 预留）；本波次仅 WP-41 允许新增依赖（Rust: portable-pty；前端: @xterm/xterm、@xterm/addon-fit、@xterm/addon-web-links，版本锁定并在 handoff 列出）。
- 与 WP-42/WP-43 的隔离红线：严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/{types.ts, tauri.ts}、docs/contracts/CHANGELOG.md、crates/braid-store/**、crates/braid-core/**、apps/desktop/src/stores/ui.ts、apps/desktop/src/features/{conversation/**, artifacts/**, handoff/**, changes/**} 与 docs/STATUS.md；AppShell.tsx 仅启用 rightTabs/rightContent 中的 terminal 并移除 terminal→changes 回退；mock.ts 仅完善既有 terminal* mock 实现。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Windows ConPTY 真实读写/中文输出/resize/close 与 0 残留进程集成测试 + 前端单测，兼容 Windows 8.3 短路径），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp41-*.png，写 docs/handoff/WP-41.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 默认 shell：支持 BRAID_TERMINAL_SHELL 覆盖；Windows 优先 pwsh.exe，缺失回退 powershell.exe 再兜底 cmd.exe；输出读线程做好跨块 UTF-8 截断处理防中文乱码。
- SSH 远程工作区任务在 commands/terminal.rs 与前端面板均做清晰友好提示，绝不拿远端路径硬开本地 ConPTY。
- 前端使用独立 store 按 taskId 保留已打开的多终端标签与缓冲区，切任务或切右面板标签不销毁会话；主题配色完全读取 tokens.css 变量并随深浅主题切换自动刷新；删任务与退出应用自动关闭所有对应 PTY 进程。
```

### WP-42 跨 Agent 任务转交与谱系链接（工作区 `d:\proj\Braid-wp42`）

```text
你负责 Braid 项目的工作包 WP-42（跨 Agent 任务转交 Handoff：契约 v1.12 追加 Task.parent 与 task_handoff_preview / task_handoff、SQLite 迁移 0007_task_parent.sql、自动生成可编辑交接摘要与精简 diff、复用或新建 Worktree 与共享 Worktree 删除保护、会话头「转交给…」弹窗与新旧任务「转交自 / 已转交至 / 分支自」双向跳转链接）。
当前工作区是该工作包专用的 git worktree，分支 wp/42-handoff，已基于最新 main（v0.1.0-alpha.5），零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-42-handoff-fork.md。
2. 查看 crates/braid-protocol/src/{entities.rs, ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/{db.rs, tasks.rs}、crates/braid-core/src/{lib.rs, core.rs, session.rs, worktree.rs}、apps/desktop/src-tauri/src/commands/{task.rs, mod.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/conversation/ConversationHeader.tsx 与 apps/desktop/src/features/changes/InfoPanel.tsx。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零新增 Cargo / npm 依赖；契约按 v1.12 兼容追加 TaskParent、TaskParentKind、Task.parent、HandoffWorktreeMode、HandoffPreview、HandoffTaskInput 与 task_handoff_preview / task_handoff，运行 pnpm gen:types 同步并更新 docs/contracts/CHANGELOG.md；SQLite 新增迁移 0007_task_parent.sql。
- 与 WP-41/WP-43 的隔离红线：严禁修改根 Cargo.toml、Cargo.lock、package.json、pnpm-lock.yaml、apps/desktop/src-tauri/{Cargo.toml, src/state.rs, src/commands/terminal.rs}、crates/braid-pty/**、crates/braid-core/src/diff.rs、FileReadResult 结构体、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/stores/ui.ts、apps/desktop/src/features/{terminal/**, artifacts/**} 与 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 SQLite 0007 迁移单测、离线 Handoff 与共享 Worktree 删除保护集成测试、前端单测，兼容 Windows 8.3 短路径），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp42-*.png，写 docs/handoff/WP-42.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 复用原任务 Worktree（worktree_mode = Reuse）时，务必在删除任务清理 worktree 前检查 SQLite 中是否还有其他任务引用同一 worktree 路径，防止删除一方误删另一方正在使用的 worktree 目录。
- 顺带完善 session.rs 的 fork_at：写入 Task.parent(kind=Fork)，并移除硬编码的 agy-only 限制，让 opencode、pi 等实现了 Provider::fork_session 的 Provider 在末尾 fork 时也能自动使用原生分支。
- HandoffDialog 支持在全部已启用同域 Provider（本地：Antigravity / Codex / OpenCode / Pi / Mock；SSH 任务仅同主机远端 Provider）间切换目标 Provider、模型、思考档位与权限策略，并预览/编辑自动生成的交接说明后一键转交并跳转新任务。
```

### WP-43 产物面板（Artifacts）（工作区 `d:\proj\Braid-wp43`）

```text
你负责 Braid 项目的工作包 WP-43（产物面板 Artifacts：在 FileReadResult 兼容追加小图 data_base64/mime_type、后端 diff.rs 支持 ≤10 MiB 图片读取、前端聚合任务改动与对话引用中的 Markdown 文档和图片、提供复用 Markdown 渲染器的文档预览与可缩放图片/灯箱预览，并注册右面板 Artifacts 选项卡）。
当前工作区是该工作包专用的 git worktree，分支 wp/43-artifacts，已基于最新 main（v0.1.0-alpha.5），零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-43-artifacts.md。
2. 查看 crates/braid-protocol/src/ipc.rs（仅 FileReadResult）、crates/braid-core/src/{diff.rs, ssh.rs}、apps/desktop/src/features/artifacts/index.ts、apps/desktop/src/components/markdown/Markdown.tsx、apps/desktop/src/stores/ui.ts、apps/desktop/src/app/AppShell.tsx 与 apps/desktop/src/lib/ipc/mock.ts。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零新增 Cargo / npm 依赖（图片 Base64 编码在 Rust 内用零依赖轻量实现）；契约仅在 FileReadResult 末尾兼容追加可选字段 data_base64 与 mime_type，运行 pnpm gen:types 同步并更新 docs/contracts/CHANGELOG.md。
- 与 WP-41/WP-42 的隔离红线：严禁修改根 Cargo.toml、Cargo.lock、package.json、pnpm-lock.yaml、apps/desktop/src-tauri/**、crates/braid-pty/**、crates/braid-store/**、crates/braid-core/src/{session.rs, core.rs, handoff.rs}、crates/braid-protocol/src/entities.rs、apps/desktop/src/lib/ipc/{types.ts, tauri.ts}、apps/desktop/src/features/{terminal/**, handoff/**, conversation/**} 与 docs/STATUS.md；AppShell.tsx 仅追加 artifacts 选项卡，不要改动 terminal 逻辑；mock.ts 仅扩展 fileRead 支持图片示例返回。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Rust file_read 小图/大图/越界单测 + 前端产物聚合/筛选/Markdown/图片缩放灯箱单测），运行 pnpm check 全绿，保存至少 3 张验收截图到 docs/handoff/assets/wp43-*.png，写 docs/handoff/WP-43.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 产物来源覆盖三类并按路径去重：1) diffTask 返回的新增/修改 .md/.mdx 与图片文件；2) Agent 消息中的 Markdown 链接/图片路径与工具调用（FileDiff/locations）触及的文档/图片；3) 用户消息内联 Image 与引用的文档/图片 FileRef。
- 面板适配 380px 默认右面板宽度与深浅主题：提供全部/文档/图片筛选，点选条目进入详情预览（支持返回列表），Markdown 复用既有 Markdown 组件并支持源码切换，图片支持缩小/放大/适应/1:1 缩放及全屏灯箱预览。
```

### WP-66 体验痛点精修（工作区 `d:\proj\Braid-wp66`）

```text
你负责 Braid 项目的工作包 WP-66（体验痛点精修：显式 @ 文件引用、任意本地文件原生拖拽仅传路径、Files 面板长路径单行展示与系统默认打开/资源管理器定位、消除新建切页延迟与空闲闪排队、修正未读新内容虚报、OpenCode 轮次中实时上下文统计、导入会话与外部源端双向同步）。
当前工作区是该工作包专用的 git worktree，分支 wp/66-composer-scroll-opencode-usage-sync，已基于最新 main（已含 WP-41/42/43），零新增外部依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-66-composer-scroll-opencode-usage-sync.md。
2. 查看任务卡「负责范围」列出的关键文件，确认现行实现。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零新增 Cargo / npm 依赖；契约按 v1.14 兼容追加 task_sync_external、task_open_file（含 FileOpenTarget）与 attachment_read_image（含 AttachmentImageData），运行 pnpm gen:types 同步，更新 docs/contracts/CHANGELOG.md、lib/ipc/{types.ts, tauri.ts, mock.ts}。
- 安全红线：严禁在 apps/desktop/src-tauri/capabilities/main.json 放开 fs:*、shell:* 或 opener:allow-open-path；非图片文件附件严禁读取文件内容塞入上下文（仅传 ContentBlock::FileRef 路径）；读取 OpenCode 本地 token 统计必须严格只读（绝不写入 opencode.db，且不可读取/打印任何凭据）。
- 修改 tauri.conf.json 开启 dragDropEnabled: true 时，同步更新 apps/desktop/src-tauri/src/state.rs 中对应的窗口配置单测。
- 仅改任务卡负责范围内的文件；不改 docs/STATUS.md；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Rust 与 Vitest 新增单测，兼容中文、空格与 Windows 8.3 短路径），运行 pnpm check 全绿，保存至少 4 张验收截图到 docs/handoff/assets/wp66-*.png，写 docs/handoff/WP-66.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 8 项修复缺一不可，详细根因与落地方案全部写在 docs/tasks/WP-66-composer-scroll-opencode-usage-sync.md：
  1) @ 引用改为下拉选中直接挂入显式 draft.files 并清除 @query，彻底移除对正文裸 @xxx 的无差别抠词（中文括号文件名不断裂、@xterm/xterm 不被误伤）；
  2) 开启 tauri.conf.json dragDropEnabled: true，接入 Tauri 2 onDragDropEvent（注意 devicePixelRatio 坐标换算），工作区内外任意非图片文件拖入输入框/自由聊天均直接挂为路径引用附件芯片，本地图片走受限 attachment_read_image 展示缩略图，同时打通 Onboarding 拖拽本地目录并保留 Web mock 回退；
  3) FilesPanel 面包屑严格单行不折行（中间目录优先省略、叶子文件名始终可见），合理紧凑右侧按钮；
  4) 新增 task_open_file(taskId, path?, target: "editor" | "explorer")，系统默认编辑器模式直接调用 OS 默认文件关联打开具体文件（如 .sql 唤起默认 SQL 工具，修复原 spawn_editor 硬编码 code 被 cmd 静默吞错的 bug），FilesPanel/ChangesPanel 新增「在资源管理器中打开」（Windows 用 raw_arg 拼 explorer.exe /select,"<path>" 高亮选中文件）；
  5) SessionManager::create_task 落库 Task + 首条 UserMessage 后立即返回 Starting，将子进程启动/基线快照/首条 prompt 放到后台异步执行；Composer + useQueueStore 对空闲可直发任务直接发送不再闪现「排队中」卡片；
  6) ConversationView 未读计数改为统计可见对话行增量，内容底部未溢出视口时自动隐藏浮钮；
  7) braid-provider-opencode 运行长轮次期间每 5~8 秒只读查询本地 opencode.db（或导出回退）推送实时 ContextUpdated，轮次结束仍以 ACP 原生 usage_update / PromptResult.usage 权威结算；ContextWindowRing 在无窗口上限但有 token 统计时也能正常展示；
  8) 新增 task_sync_external(taskId) -> Task 复用 load_external_history 安全增量补齐外部源端（Antigravity Desktop / CLI / Codex / OpenCode）新增轮次，在会话头菜单提供「同步源会话」并支持打开休眠导入会话时轻量检测同步。
```

### WP-67 Provider 模型列表刷新与 Pi 作用域对齐（工作区 `d:\proj\Braid-wp67`）

```text
你负责 Braid 项目的工作包 WP-67（Provider 模型列表主动刷新、全链路缓存穿透与 Pi Agent 作用域模型对齐）。
当前工作区是该工作包专用的 git worktree，分支 wp/67-provider-models-refresh-and-pi-scope，已基于最新 main，零契约变更、零新增依赖，与正在并行开发的 WP-66 完全文件隔离。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-67-provider-models-refresh-and-pi-scope.md。
2. 查看任务卡「负责范围」列出的关键文件：crates/braid-core/src/{provider.rs, registry.rs}、crates/braid-acp/src/provider.rs、crates/braid-provider-{agy, codex, pi}/src/**、apps/desktop/src/stores/providers.ts、apps/desktop/src/features/composer/options.ts、apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, settings.css}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更、零新增 Cargo / npm 依赖；严禁读取或打印任何 ~/.pi 或其他 Agent 的凭据文件。
- 与 WP-66 的并行隔离红线：严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、docs/contracts/CHANGELOG.md、apps/desktop/src/lib/ipc/**、apps/desktop/src-tauri/**、crates/braid-core/src/{core.rs, session.rs, workspace.rs, support.rs}、crates/braid-provider-opencode/**、apps/desktop/src/features/composer/{prompt.ts, attachments.ts, PromptEditor.tsx, Composer.tsx, NewTaskView.tsx, queue.ts, composer.css}、apps/desktop/src/features/{onboarding/**, conversation/**, changes/**, usage/**, terminal/**, handoff/**, artifacts/**} 与 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Rust registry/pi 离线单测与前端 Vitest 单测），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp67-*.png，写 docs/handoff/WP-67.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- Rust 侧：在 Provider trait 与 AcpFlavor 追加默认方法 list_models_fresh(&self)，ProviderRegistry::list_models(..., true) 调用 list_models_fresh；agy、codex、pi 覆写该方法真正穿透各自内部模型缓存重新拉取。
- Pi 专项：在 --mode rpc --no-session 探测模型时，通过官方 cycle_model RPC（不落盘、零凭据访问）识别 isScoped 作用域状态；若 Pi 配置了 enabledModels 作用域（isScoped: true，或全量 > 1 且 cycle_model 返回 null 说明仅 1 个作用域模型），只返回作用域内模型（保留完整 efforts 与默认标记），否则返回完整列表；刷新时轻量等待动态目录稳定防竞态。
- 前端：把模型列表缓存统一收口到 useProvidersStore（modelsByProvider / loadModels(id, refresh)），让 options.ts 的 useProviderModels 与设置页（ProvidersSection + SshHostsSection）共享同一份响应式数据源；在 ProviderCard 的「可用模型」头部为所有已启用 Provider 新增「更新模型列表」按钮（带加载态、刷新结果 toast、出错保留旧列表），并确保「已启用 X / 共 Y」只按当前列表存在模型统计。
```

### WP-51 E2E 自动化回归、前端按需拆包与性能优化（工作区 `d:\proj\Braid-wp51`）

```text
你负责 Braid 项目的工作包 WP-51（E2E 自动化回归、前端 Vite 按需拆包与剔除生产态 mock fixture、Rust 并发关闭与 braid-git 千文件优化、性能基准 docs/perf.md 及 WP-50 正式版文档收尾）。
当前工作区是该工作包专用的 git worktree，分支 wp/51-e2e-perf，已基于最新 main（v0.1.0-alpha.6），零契约变更。

开工前：
1. 阅读 AGENTS.md、docs/01-requirements.md（第 5 节 NFR-01、NFR-02）、docs/02-architecture.md 与 docs/tasks/WP-51-e2e-perf.md。
2. 查看关键文件：apps/desktop/vite.config.ts、apps/desktop/package.json、apps/desktop/src/lib/ipc/index.ts、apps/desktop/src/app/AppShell.tsx、crates/braid-core/src/session.rs（shutdown_all）、apps/desktop/src-tauri/src/state.rs（run_shutdown）、crates/braid-git/{src/git.rs, tests/performance.rs}、docs/release.md。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更（严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/types.ts、docs/contracts/CHANGELOG.md）；严禁放开 capabilities/main.json 权限；严禁修改 docs/STATUS.md。
- 仅允许在开发依赖新增锁定版本的 @playwright/test（优先复用系统已安装的 Edge channel: "msedge"，免下载大浏览器），严禁新增生产运行时依赖。
- 不要把 Playwright E2E 塞进 pnpm check（保持 pnpm check 快速无浏览器依赖），在根 package.json 提供独立 pnpm e2e 命令。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 pnpm e2e 连续运行至少 3 次稳定全通过、scripts/perf.ps1 实测采集写入 docs/perf.md、保存深浅主题截图到 docs/handoff/assets/wp51-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-51.md，最后告诉我分支名、验收结果摘要和性能对比结果。

补充说明：
- 前端拆包重点：当前生产桌面构建把 apps/desktop/src/lib/ipc/mock.ts 与 1.57 MB 的 fixtures/sessions/long.jsonl 打入了产物，且主 chunk index-*.js 达 1,870 kB。请确保生产桌面构建彻底 tree-shake / 隔离 mock fixture（同时保持 dev:web 与全部 Vitest 单测 100% 正常），并对 BoardView、ReviewView、SchedulesView、SettingsView、TerminalPanel、ArtifactsPanel、CodeViewer/DiffViewer 等重组件做 React.lazy 懒加载与 Vite 8 Rolldown codeSplitting，目标将初始主入口 chunk 压到 ≤ 550 kB（未压缩）/ ≤ 180 kB（gzip）。
- Rust 并发关闭：将 SessionManager::shutdown_all 改为并发关闭所有活动会话（补单测验证 5 慢会话并发退出不线性叠加），并在 AppState::run_shutdown 中并发执行 pty.close_all() 与 core.shutdown()。
- braid-git 千文件优化：分析并优化 crates/braid-git/src/git.rs 中 snapshot + diff_summary 在 Windows 下 1000 文件修改的耗时，严守不改变用户 Git index 与 git status 的红线，记录优化前后实测对比到 docs/perf.md。
- 正式版文档收尾：更新 docs/release.md，补齐 4 个本地 Provider（agy/codex/opencode/pi）+ SSH 说明、NSIS 卸载默认保留 %APPDATA%\Braid 数据目录核验说明，以及 v0.1.0 正式版发布检查清单。
```

### WP-68 源会话同步对齐修复、窗口获焦自动刷新与回放日志减负（工作区 `d:\proj\Braid-wp68`）

```text
你负责 Braid 项目的工作包 WP-68（源会话同步对齐修复、窗口获焦自动同步与 ACP 历史回放日志减负）。
当前工作区是该工作包专用的 git worktree，分支 wp/68-external-sync-align，已基于最新 main（v0.1.0-alpha.6），零契约变更、零新增依赖，与正在并行的 WP-51 严格文件隔离。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-68-external-sync-align.md。
2. 查看关键文件：crates/braid-core/src/{lib.rs, session.rs}（仅 sync_external_history 与 sync_turns）、crates/braid-acp/src/{raw_log.rs, pool.rs, provider.rs}、apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更、零新增 Cargo / npm 依赖。
- 与 WP-51 并行隔离红线：严禁修改 crates/braid-core/src/session.rs 中的 shutdown_all 及底部 #[cfg(test)] 模块（同步对齐单测写入新建的 crates/braid-core/src/sync_align.rs，端到端集成测试写入新建的 crates/braid-core/tests/sync_external.rs）；严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/**、apps/desktop/vite.config.ts、apps/desktop/src/app/AppShell.tsx、apps/desktop/src-tauri/**、crates/braid-git/**、package.json、e2e/**、scripts/**、docs/{perf.md, release.md, STATUS.md}。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（覆盖带图轮次对齐、Codex [图片附件] 占位、纯图片轮次、窗口获焦冷却触发、noop 日志不写临时目录），运行 pnpm check 全绿，写 docs/handoff/WP-68.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 实机复现根因：Antigravity（agy acp session/load）回放历史时全部 user_message_chunk 只返回文本、不返回图片块，导致用户在 Braid 发过一次带截图消息后，原 session.rs 的 local.images == source.images 直接报 CONFLICT 卡死整条会话同步。
- 对齐模块抽离：将 SyncTurn、sync_turns 与新对齐逻辑放到独立模块 crates/braid-core/src/sync_align.rs；当仅本地有图而源端无图且文本/回复归一化一致（含 Codex [图片附件] 与纯图片轮次）时放行，同时保留两侧有图不一致、仅源端有图、分叉历史与歧义匹配的严格 CONFLICT 拦截，并支持源端头部截断/偏移时的唯一滑动窗口安全锚点。
- 前端自动同步：在 ConversationHeader.tsx 保留切入导入会话自动同步的同时，补充监听 window focus 与 document visibilitychange（visible），复用 30 秒冷却与 sourceChecks 并发去重自动静默检查，失败时仅 console.warn 不刷屏 toast。
- ACP 回放日志减负：为 RawLogRouter 增加 noop()，让 history_spec() 默认不向 %TEMP%\braid-acp-history\ 落盘数十 MB 临时日志（设 BRAID_ACP_HISTORY_LOG=1 时仍可按需开启排障）。
```

### WP-69 冷启动与休眠会话发消息即刻上屏与后台异步恢复（工作区 `d:\proj\Braid-wp69`）

```text
你负责 Braid 项目的工作包 WP-69（冷启动与休眠会话发消息即刻上屏、后台异步恢复与并发 Git 快照）。
当前工作区是该工作包专用的 git worktree，分支 wp/69-instant-prompt-dispatch，已基于最新 main（v0.1.0 正式版），零契约变更、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-69-instant-prompt-dispatch.md。
2. 查看关键文件：crates/braid-core/src/{session.rs, event_bus.rs, lifecycle.rs, core.rs, schedules.rs} 以及 apps/desktop/src/features/composer/{Composer.tsx, queue.ts}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更（严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/types.ts、docs/contracts/CHANGELOG.md）、零新增 Cargo / npm 依赖。
- 严禁放开 apps/desktop/src-tauri/capabilities/main.json 权限；严禁修改 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（新建 crates/braid-core/tests/instant_prompt.rs 覆盖慢 resume/慢 snapshot 即刻返回 <150ms、无重复 TurnStarted、排队/直发一致、恢复中途 cancel 立即中断、恢复失败不卡死 Starting、摘要不重复注入当前轮次），运行 pnpm check 全绿，写 docs/handoff/WP-69.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 实机复现根因：WP-66 仅对新建任务 create_task 做了 PreparedStart 即刻落库 + 后台启动，而老会话发消息 SessionManager::prompt -> prompt_locked 仍同步等待 cached_or_probe、provider.resume、git.snapshot 与 session.prompt，导致冷启动或 30 分钟休眠会话发送后红钮已亮但输入框迟迟不清空、用户气泡数秒后才上屏。
- 核心改造：将 prompt / prompt_with_cursor / prompt_locked（以及 edit_and_resend / retry 相关路径）改为复用 PreparedStart：先同步校验 task_is_active 与 registry.get(&provider)、记录 after_seq（保持 schedules.rs 游标语义不变），再即刻 flush、插 turns、落库并广播 TurnStarted、切 Starting、登记 prepared_starts，拿到调度名额后 tokio::spawn 后台执行并立即返回 Ok(turn_id)。
- 四个必须守住的边界细节：
  1) 后台恢复无热会话时，并发执行 reconnect_session 与 git.snapshot(cwd) 缩短首字时间；
  2) reconnect_session 内部每个耗时 await 前后检查 prepared.cancelled，取消时立刻关闭迟到的会话且清理 persisted_start / active_turn / turns；
  3) execute_queued_task 后台恢复或派发失败时，无论是否新任务都必须清理 prepared_starts 与 persisted_start、释放调度器、收尾 turns 并转为错误/失败态，绝不卡死在 Starting；
  4) 检查 lifecycle.rs 的 build_context_summary，排除当前正在启动的未完成 turn_id，防止 resume 失败降级新建会话时把用户刚发出的消息重复编入历史摘要。
```

### WP-70 手风琴式对话轮次时间轴（工作区 `d:\proj\Braid-wp70`）

```text
你负责 Braid 项目的工作包 WP-70（手风琴式对话轮次时间轴：点击任意分组小长条展开为小圆点，原展开分组自动收拢为小长条，并随滚动与跳转自动联动）。
当前工作区是该工作包专用的 git worktree，分支 wp/70-accordion-turn-timeline，已基于最新 main（含 WP-69），纯前端改动、零契约变更、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-70-accordion-turn-timeline.md。
2. 查看关键文件：apps/desktop/src/features/conversation/{turn-timeline.ts, TurnTimelineRail.tsx, TurnTimelineRail.test.tsx, conversation.css, ConversationView.tsx}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 纯前端改动，严禁修改任何 Rust 代码、契约文件、IPC 类型、tokens.css 与 docs/STATUS.md；颜色只用 styles/tokens.css 已有 token；零新增依赖。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（覆盖多日手风琴切换、点击昨天展开昨天并收拢今天、再点前天展开前天并收拢昨天、滚动/跳转自动切组、单日 >20 轮分段手风琴、悬浮列表预览与单轮 tooltip、单轮隐藏），运行 pnpm check 全绿，保存至少 2 张验收截图到 docs/handoff/assets/wp70-*.png，写 docs/handoff/WP-70.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 分组策略：先按本地自然日分组（今天 / 昨天 / M月D日周X / YYYY年M月D日周X）；若某自然日超过 20 轮（例如单日长对话或导入的 60+ 轮同日会话），按每段最多 20 轮切分为连续子组（如“昨天 · 第 1–20 轮”），确保每次展开的小圆点紧凑不溢出视口。
- 单活手风琴交互：任意时刻仅 1 个活跃组展开为小圆点（dot），其上方与下方其余所有分组（包括“今天”）全部收拢为竖向小长条（dayPill）。默认展开当前活跃轮次所在组（回退到最后一组）；点击任意小长条时，原地展开该组为小圆点、自动收拢其余分组为小长条、关闭浮层并跳转到该组首轮；手动滚动或从悬浮列表点击某轮跨组时，展开组自动跟随 activeTurnNumber 切换。
- 视觉与动效：保持极简克制（3px × 12px 竖向圆角胶囊小长条 + 4~5px 小圆点 + 醒目活跃圆点），在 prefers-reduced-motion: no-preference 下加轻柔过渡，深浅双主题均清晰美观。
```

### WP-71 源会话同步尾轮中途刷新自愈与非当天日期展示（工作区 `d:\proj\Braid-wp71`）

```text
你负责 Braid 项目的工作包 WP-71（源会话同步尾轮中途刷新自愈 + 非当天小圆点摘要与对话记录日期展示）。
当前工作区是该工作包专用的 git worktree，分支 wp/71-external-sync-tail-refresh，已基于最新 main（v0.1.1 正式版），零契约变更、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-71-external-sync-tail-refresh.md。
2. 查看关键文件：crates/braid-core/src/{sync_align.rs, session.rs}、crates/braid-core/tests/sync_external.rs、crates/braid-store/src/events.rs、apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx, turn-timeline.ts, TurnTimelineRail.tsx, TurnTimelineRail.test.tsx, ConversationView.tsx, ConversationView.test.tsx}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 零契约变更（严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、apps/desktop/src/lib/ipc/types.ts、docs/contracts/CHANGELOG.md）、零新增 Cargo / npm 依赖。
- 严禁放开 apps/desktop/src-tauri/capabilities/main.json 权限；严禁修改 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（覆盖 sync_align 尾轮延续单测、braid-store replace_tail_history 单测、braid-core tests/sync_external.rs 半截尾轮自愈与原图保留集成测试、ConversationHeader.test.tsx 刷新与防闪烁单测、以及非当天日期时间格式化与展示单测），运行 pnpm check 全绿，写 docs/handoff/WP-71.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 实机复现根因：Antigravity 桌面版长轮次执行中途被 Braid 同步时，最后一轮只有工具调用尚无回复（或只有中途进度播报），但 ACP session/load 回放末尾统一补了 TurnCompleted 导致半截轮次固化入库；等源端答完该轮并继续新轮次后，local.reply != source.reply 直接触发 CONFLICT 永久卡死同步。
- 核心方案：
  1) sync_align.rs 升级返回 SyncPlan { replace_local_tail, source_turn_ids }：前 N-1 轮保持严格 turns_match；本地最后一轮提示词/图片兼容且源端回复以本地回复为前缀（覆盖空回复补全与进度文本扩展）或事件数/完成态增长时，允许替换本地尾轮并追加后续全部已完成轮次；真分叉/改写/缩短仍严格报 CONFLICT。
  2) braid-store/src/events.rs 新增单事务原子方法 replace_tail_history（安全截断 target_seq 起事件与 turns、插入刷新事件、重建 FTS 索引并严格推进 tasks.updated_at）；纯追加同步也更新 tasks.updated_at。
  3) session.rs 替换尾轮时若本地尾轮含 ContentBlock::Image 而源端回放丢图，保留本地原图块回填到刷新后的 TurnStarted。
  4) ConversationHeader.tsx 在同步前后比较 lastEventSeq 或 updatedAt 任一变化时调用 useTranscriptStore.getState().resetTask(taskId) 刷新内存消息流并弹出准确 toast，无变更时不调用 resetTask 避免闪烁。
  5) 非当天日期展示：在 turn-timeline.ts 新增 formatTurnDateTime(ts, nowMs)，当天仅返回 HH:mm，非当天返回 YYYY年M月D日 HH:mm（如 2026年12月8日 19:50）；接入 TurnTimelineRail.tsx 小圆点悬浮摘要右下角（单日小长条浮层列表仍保持 HH:mm）与 ConversationView.tsx 对话消息时间戳/用户消息发送时间提示，并补齐单测。
```

### WP-72 时间轴圆点长条视觉统一与远程桌面运行态圆环动效修复（工作区 `d:\proj\Braid-wp72`）

```text
你负责 Braid 项目的工作包 WP-72（左侧时间轴小长条/小圆点视觉比例与配色统一 + 远程桌面/减弱动态模式下运行态圆环温和旋转修复）。
当前工作区是该工作包专用的 git worktree，分支 wp/72-timeline-and-spinner-polish，已基于最新 main（已含 WP-70、WP-71），纯前端 CSS 精修、零契约变更、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-72-timeline-and-spinner-polish.md。
2. 查看关键文件：apps/desktop/src/features/conversation/conversation.css（.turn-timeline-* 与底部 prefers-reduced-motion）、apps/desktop/src/styles/{ui.css, shell.css}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 纯前端样式精修，严禁修改任何 Rust 代码、契约文件、IPC 类型、tokens.css 与 docs/STATUS.md；颜色只用 styles/tokens.css 已有 token；不得改动 TurnTimelineRail 的手风琴分组交互逻辑。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Edge/Playwright 实测验证深浅主题时间轴效果 + emulateMedia reducedMotion: "reduce" 下运行环仍保持 2.2s 慢速旋转），保存至少 2 张深浅主题验收截图到 docs/handoff/assets/wp72-*.png，运行 pnpm check 全绿，写 docs/handoff/WP-72.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 时间轴样式统一（conversation.css）：
  1) 圆点 5px × 5px、小长条 5px × 12px 严格等宽；
  2) 移除 dayPill 与 dot 相邻处的 margin-top: 3px，恢复 dayPill 容器高 16px、dot 容器高 9px，使全部节点净间距严格统一为 4px；
  3) 所有未激活长条与圆点共用低对比中性色（color: var(--text-tertiary); span opacity: 0.55），当前活跃点为等尺寸高对比中性色（background: var(--text-primary); opacity: 1，取消 var(--accent) 亮蓝与 scale(1.3) 放大），深浅主题自动协调。
- 远程桌面 / prefers-reduced-motion: reduce 运行环修复（ui.css、shell.css、conversation.css）：
  将 .ui-status[data-status="running"] > span、.task-row-status-dot[data-kind="running"|"starting"] > span、.spin、.conversation-starting svg 在 prefers-reduced-motion: reduce 下的 animation: none 改为 animation-duration: 2.2s（.conversation-thinking-dots::after 改为 2.4s），避免远程桌面下所有运行中指示器定格假死。
```

### WP-73 消除 agy 自动更新闪窗与 Providers Agent 更新管理（工作区 `d:\proj\Braid-wp73`）

```text
你负责 Braid 项目的工作包 WP-73（消除 agy 后台自动更新闪窗 + 设置页 Providers Agent 自动检测更新与一键更新）。
当前工作区是该工作包专用的 git worktree，分支 wp/73-provider-update-and-no-flash，已基于最新 main（v0.1.2 正式版），含兼容追加契约 v1.15。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-73-provider-update-and-no-flash.md。
2. 查看关键文件：
   - 契约与 IPC：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{entities.rs, ipc.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
   - 后端：crates/braid-provider-agy/src/{launch.rs, probe.rs, usage.rs, lib.rs}、crates/braid-provider-{codex,opencode,pi,mock}/src/、crates/braid-git/src/ssh.rs、crates/braid-core/src/{provider.rs, core.rs, session.rs}、apps/desktop/src-tauri/src/{state.rs, commands/provider.rs, commands/mod.rs}
   - 前端：apps/desktop/src/stores/providers.ts、apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, settings.css, SettingsView.test.tsx}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 按 docs/02-architecture.md 第 10 节执行兼容追加契约 v1.15：同步更新 docs/contracts/CHANGELOG.md、crates/braid-protocol、重新生成 packages/protocol-ts 并补齐前端 IPC types/tauri/mock，不得破坏既有字段与命令签名。
- 复用 Cargo.lock 已锁定的 reqwest = "=0.13.5"（default-features = false, features = ["json", "rustls", "system-proxy"]），确保 Cargo.lock 零新增外部 crate，零新增 npm 依赖。
- 严禁在默认测试中访问外网或真实升级本机 CLI（版本检测单测必须走本机 TcpListener 假 HTTP 服务，CLI 更新单测走假可执行文件/命令构造）；严禁修改 apps/desktop/src-tauri/capabilities/main.json 与 docs/STATUS.md。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 Edge/Playwright 深浅主题验收截图保存到 docs/handoff/assets/wp73-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-73.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- agy 闪窗根治（务必严格精确）：实机反汇编本机 agy.exe 1.5.27 确认 auto_updater_windows.go 检查的是精确 4 字节小写 os.Getenv("AGY_CLI_DISABLE_AUTO_UPDATE") == "true"（传 "1" 无效，实测仍会弹 WindowsTerminal）。因此 agy acp / agy usage / agy probe 在剥离宿主 AGY_* 后必须默认注入 AGY_CLI_DISABLE_AUTO_UPDATE=true（仍允许用户 config.env 覆盖）；但显式执行 agy update 时不注入且剥离该变量，全部命令保持 Windows CREATE_NO_WINDOW。
- 4 个 Agent 官方版本检测端点与更新命令（已在实机逐一核验）：
  1) agy / ssh:*:agy：GET https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}.json（SSH 远端取 linux_amd64）-> .version；更新执行 <agy> update（SSH 走 180s 超时远端 agy update）。
  2) codex / ssh:*:codex：主 GET https://registry.npmjs.org/@openai/codex/latest -> .version，备 GET https://api.github.com/repos/openai/codex/releases/latest -> tag_name 去 rust-v/v；更新执行 <codex> update（SSH 走 180s 超时远端 codex update）。
  3) opencode：GET https://registry.npmjs.org/@opencode/cli/latest -> .version；更新执行 <opencode> upgrade。
  4) pi：GET https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest -> .version；经 resolve_spawn_target 解包执行 update --self --no-approve。
- Windows 文件锁安全保护：AppState::provider_update 执行前先按 provider_id 互斥；若有 Starting/Running/AwaitingApproval 任务直接返回 CONFLICT 拒绝；若仅有 Idle 内存会话，先优雅休眠并写入提示 Notice，再排空对应 Provider 进程池（shutdown_pool/shutdown_all）释放 .exe 锁，然后再运行更新命令，最后失效缓存并强制重新 probe 广播新版本。
- 前端体验：进入设置 -> Providers 时自动并发检测所有已启用且已安装的本地与 SSH 远端 Provider（2 分钟内存防抖，重新检测按钮强制刷新）；发现新版本时在卡片操作栏显示「更新至 x.y.z」按钮并在版本栏展示 current -> latest；点击后按钮切换「更新中…」并锁定同卡操作，完成后版本号即时刷新、按钮自动消失、刷新模型列表并弹出结果 toast。
```

### WP-74 侧栏无项目会话专区、快捷主题切换与新建会话默认配置（工作区 `d:\proj\Braid-wp74`）

```text
你负责 Braid 项目的工作包 WP-74（1. 侧栏无项目会话下沉至所有项目最下方独立专区、整体折叠与默认最近 5 条展开；2. 左侧图标栏账号额度上方新增快捷主题切换按钮；3. 设置页通用区新增新建会话默认 Agent / 模型 / 思考档位并在新建会话页自动套用）。
当前工作区是该工作包专用的 git worktree，分支 wp/74-sidebar-scratch-section，已基于最新 main（含 WP-73），含轻量兼容追加契约 v1.16（零 SQLite 迁移、零新增依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-74-sidebar-scratch-section.md。
2. 查看关键文件：
   - 契约与设置存储：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/ipc.rs、crates/braid-store/src/settings.rs、crates/braid-core/src/lifecycle.rs、apps/desktop/src/lib/ipc/mock.ts、apps/desktop/src/stores/settings.ts
   - 侧栏与图标栏：apps/desktop/src/features/sidebar/{Sidebar.tsx, task-groups.ts, SidebarMultiSelect.test.tsx}、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/styles/shell.css
   - 设置与新建会话：apps/desktop/src/features/settings/{GeneralSection.tsx, SettingsNav.tsx, SettingsView.test.tsx}、apps/desktop/src/features/composer/{NewTaskView.tsx, options.ts, composer.test.tsx}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 按 docs/02-architecture.md 第 10 节执行兼容追加契约 v1.16：在 Settings 末尾追加 #[serde(default)] 的 default_model 与 default_effort，同步 docs/contracts/CHANGELOG.md、重新生成 packages/protocol-ts 并补齐 braid-store、mock 与 settings store；严禁破坏既有字段或新增 SQLite 迁移；零新增 npm / Cargo 依赖。
- 严禁修改 apps/desktop/src-tauri/capabilities/main.json、apps/desktop/src/styles/tokens.css 与 docs/STATUS.md；颜色只用 styles/tokens.css 已有 token。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（覆盖侧栏无项目会话专区布局/折叠/默认5条/完全展开/选中隐藏项自动展开/多选裁剪、图标栏快捷主题切换深浅/跟随系统态、默认 Agent/模型/思考档位持久化与 NewTaskView 自动套用及对齐），保存至少 3 张深浅主题 Edge 验收截图到 docs/handoff/assets/wp74-*.png，运行 pnpm check 全绿，写 docs/handoff/WP-74.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 无项目会话专区：task-groups.ts 将 scratch label 改为「无项目会话」并移到 groupTasks 返回数组末尾；Sidebar.tsx 将其移到所有 projectGroups 最下方（无任务时不渲染），标题行复用 collapsedGroups + toggleGroup(scratchGroupId) 整体折叠并展示总数量；展开默认仅展示前 5 条，超 5 条底部显示「展开其余 N 个会话」点击完全展开并切为「收起」；visibleIds.task 同步排除隐藏项。
- 主题快捷切换按钮：放在 AppShell.tsx 的 .app-rail-footer 中 <AccountQuotaRing /> 正上方，沿用 .app-rail-btn 样式；按当前生效外观（含 system 解析）显示 Sun（深色下切浅色）或 Moon（浅色下切深色）及清晰 Tooltip，点击调用 useSettingsStore.getState().setTheme() 即时切换并持久化。
- 新建会话默认配置：Settings 新增 defaultModel 与 defaultEffort；GeneralSection.tsx 顶部串联「默认 Agent -> 默认模型 -> 默认思考档位」（切换默认 Agent 清空旧默认模型；未选具体默认 Agent 时默认模型置为「跟随 Agent 默认」禁用提示；选定具体模型时思考档位按该模型 efforts 过滤/对齐）；NewTaskView.tsx 在用户未手动覆盖时自动套用 settings.defaultProvider / settings.defaultModel / settings.defaultEffort（用 alignEffortForModel 兜底对齐合法档位）。
```

### WP-75 多 Agent 并排对比模式（工作区 `d:\proj\Braid-wp75`）

```text
你负责 Braid 项目的工作包 WP-75（多 Agent 并排对比模式 Arena / Compare，对应 PRD FR-HND-02）。
当前工作区是该工作包专用的 git worktree，分支 wp/75-multi-agent-compare，已基于最新 main（v0.1.3 + process_pool 测试修复），含兼容追加契约 v1.17 与 SQLite 迁移 0008（零新增外部 Cargo / npm 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-75-multi-agent-compare.md。
2. 查看关键文件：
   - 契约与 IPC：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{entities.rs, ipc.rs, bin/export-types.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts, mock/seed.ts}
   - 持久化与核心：crates/braid-store/src/{db.rs, lib.rs, schedules.rs, tasks.rs}、crates/braid-core/src/{core.rs, worktree.rs, handoff.rs, session.rs}、apps/desktop/src-tauri/src/commands/{mod.rs, schedules.rs, worktree.rs}
   - 前端壳层与复用组件：apps/desktop/src/app/AppShell.tsx、apps/desktop/src/stores/{ui.ts, transcript.ts, schedules.ts}、apps/desktop/src/features/schedules/{SchedulesView.tsx, ScheduleSidebar.tsx}、apps/desktop/src/features/conversation/ConversationView.tsx、apps/desktop/src/features/changes/ChangesPanel.tsx、apps/desktop/src/features/composer/NewTaskView.tsx
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 按 docs/02-architecture.md 第 10 节执行兼容追加契约 v1.17：同步更新 docs/contracts/CHANGELOG.md、crates/braid-protocol、运行 pnpm gen:types 同步 packages/protocol-ts 并补齐前端 IPC types/tauri/mock；不得修改任何存量 SQLite 表结构（仅新增 0008_comparisons.sql）；零新增 npm / Cargo 依赖。
- 严禁修改 apps/desktop/src-tauri/capabilities/main.json、apps/desktop/src/styles/tokens.css 与 docs/STATUS.md；颜色与圆角只用 styles/tokens.css 已有 token；Rust 常规测试不得依赖真实 agent CLI。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-store v7->v8 迁移与级联单测、crates/braid-core/tests/compare.rs 真实临时 Git 仓库 + MockProvider 全链路与合并冲突安全测试、apps/desktop/src/features/compare/compare.test.tsx 前端交互单测、Edge 4 张验收截图保存到 docs/handoff/assets/wp75-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-75.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 创建公平性与原子回滚：compare_create 校验候选数 2..=4、提示词非空、所有候选 Provider 已注册启用且与工作区本地/SSH 归属匹配；开启 worktree 时先锁定共同基线（默认当前 HEAD），若第 k 个候选创建失败必须立即 delete_task 回滚前 k-1 个候选及其 worktree，绝不留孤立 worktree 或半成品对比。
- 采纳合并安全红线（核心）：compare_adopt 必须先校验胜出候选处于空闲态并先执行 worktrees.merge；如果合并发生冲突或源工作区脏污，立即返回错误，绝不丢弃任何落选候选的 worktree/分支、绝不归档、绝不修改对比状态为 Adopted；仅在合并成功后才按选项清理胜出者 worktree、先停会话再丢弃落选者 worktree/分支并归档落选会话（清理失败记入 warnings，不推翻已成功的合并）。
- 复用优先：ConversationView 仅做最小向后兼容扩展（可选 props taskId?: string、compact?: boolean，compact 下隐藏 TurnTimelineRail），从而直接在 CompareColumn 内并排复用真实流式渲染与审批卡片；Diff 子标签复用现有 DiffViewer + api.diffTask / api.diffFile；底部「同步追问」并行调用 api.taskPrompt（Promise.allSettled）同时向所有未归档候选追问。
- 导航与 Mock：在 AppIconRail 的「看板」与「定时任务」之间新增「对比」（Columns2）入口，CompareSidebar + CompareView 沿用 Schedules 同款壳层布局，并在 NewTaskView 提供带入草稿的「多 Agent 对比」跳转按钮；mock/seed.ts 预置 1 条双候选演示对比以便 pnpm dev:web 直观验收。
```

### WP-76 高频工作流、PRD 遗留效率项收口与 Pi todolist 计划联动（工作区 `d:\proj\Braid-wp76`）

```text
你负责 Braid 项目的工作包 WP-76（1. 项目级默认配置 FR-WS-04；2. 输入框上下键历史 FR-CMP-07；3. 快捷键自定义录制 FR-SET-03；4. 非 Git 目录文件改动降级展示 FR-DIF-06；5. 自定义 Worktree 根目录持久化；6. Pi Agent 扩展 todolist/计划类工具自动映射为 PlanUpdated）。
当前工作区是该工作包专用的 git worktree，分支 wp/76-workflow-efficiency-and-pi-plan，已基于最新 main（含 WP-75 多 Agent 对比），含轻量兼容追加契约 v1.18（零 SQLite 迁移、零新增外部 Cargo / npm 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-76-workflow-efficiency-and-pi-plan.md。
2. 查看关键文件：
   - 契约与持久化：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{entities.rs, ipc.rs}、crates/braid-store/src/{workspaces.rs, settings.rs, tests.rs}
   - 核心与 Pi Provider：crates/braid-core/src/{core.rs, worktree.rs, diff.rs}、crates/braid-provider-pi/src/{mapper.rs, probe.rs}
   - 前端：apps/desktop/src/features/sidebar/WorkspaceRowMenu.tsx、apps/desktop/src/features/composer/{NewTaskView.tsx, Composer.tsx, PromptEditor.tsx, composer.test.tsx}、apps/desktop/src/app/shortcuts.ts、apps/desktop/src/features/settings/{ShortcutsSection.tsx, shortcuts-data.ts, AdvancedSection.tsx, SettingsNav.tsx, SettingsView.test.tsx}、apps/desktop/src/features/palette/CommandPalette.tsx、apps/desktop/src/features/changes/ChangesPanel.tsx
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 按 docs/02-architecture.md 第 10 节执行兼容追加契约 v1.18：Workspace / WorkspacePatch 追加 4 个项目默认可选字段（复用存量 workspaces.settings_json 列持久化，零 SQLite 迁移，完整保留其他未知 JSON 键）；Settings 追加 worktree_root 与 custom_shortcuts；运行 pnpm gen:types 同步 packages/protocol-ts 并补齐 mock/settings store；零新增 npm / Cargo 依赖。
- 严禁修改 apps/desktop/src-tauri/capabilities/main.json、apps/desktop/src/styles/tokens.css 与 docs/STATUS.md；颜色与圆角只用 styles/tokens.css 已有 token；Rust 常规测试不得依赖真实 agent CLI。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-store / braid-core / braid-provider-pi / Vitest 全量单测，以及 Edge 4 张验收截图保存到 docs/handoff/assets/wp76-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-76.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 项目级默认配置（FR-WS-04）：Workspace 新增 defaultModel、defaultEffort、defaultApprovalPolicy、defaultUseWorktree，WorkspacePatch 均采用 Option<Option<T>> 语义（省略不变、null 清空）；NewTaskView 优先级严格按「手动 > 项目默认 > 全局默认 > Provider/模型默认」套用。
- 输入框历史（FR-CMP-07）：仅在补全浮层关闭、非 IME 组合态、无修饰键且光标在首行（ArrowUp）/末行（ArrowDown）时翻阅；首次上翻暂存当前未发草稿并在下翻越界时还原，多行历史项上翻将光标置 0 保证连续上翻不卡顿。
- 快捷键自定义（FR-SET-03）：录制要求至少含修饰键（或 F1-F12），拒绝裸 Esc/Enter/Tab/Backspace，严格做冲突检测并标出冲突项名称，录制态不误触全局命令，CommandPalette 徽章同步显示生效快捷键。
- 非 Git 改动降级（FR-DIF-06）：无 baseline_tree 时降级扫描持久化 TaskEvent::FileChanged 事件去重并计算 unified_diff 增删行；ChangesPanel 顶部显示温和降级提示条并禁用回滚按钮。
- 自定义 Worktree 根目录：settings_set 严格校验非空路径须为绝对路径且不含 ..；解析优先级为构造覆盖 > BRAID_WORKTREE_DIR > settings.worktree_root > 默认目录；AdvancedSection 提供输入、目录选择与恢复默认按钮。
- Pi todolist 计划联动：PiMapper 在 map_tool_execution_start 缓存 tool_args，在 !is_error 的 map_tool_execution_end 识别 todolist/todowrite/todo_write/update_plan 等工具，依次从 result.details.todos（兼容 items/entries/plan/steps）或 args.todos 解析条目（done/completed->Completed、in_progress/running->InProgress、其余如 queued/pending->Pending）发射 PlanUpdated，并将 probe.rs 中 capabilities.plan 设为 true。
```

### WP-77 通用自定义 ACP Provider（工作区 `d:\proj\Braid-wp77`）

```text
你负责 Braid 项目的工作包 WP-77（通用自定义 ACP Provider，对应 PRD FR-PRV-06）。
当前工作区是该工作包专用的 git worktree，分支 wp/77-generic-acp-provider，已基于最新 main（含 WP-75 多 Agent 对比），与 WP-76 并行开发，含兼容追加契约 v1.19（零 SQLite 迁移、零新增外部 Cargo / npm 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-77-generic-acp-provider.md。
2. 查看关键文件：
   - 契约与持久化：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}、crates/braid-store/src/{lib.rs, settings.rs}
   - ACP 引擎与桌面端状态：crates/braid-acp/src/{lib.rs, provider.rs, pool.rs, mapper.rs}、crates/braid-acp/tests/fake_agent/bin.rs、apps/desktop/src-tauri/src/{state.rs, commands/provider.rs, commands/mod.rs}
   - 前端 Providers 设置：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/stores/providers.ts、apps/desktop/src/features/settings/{ProvidersSection.tsx, provider-meta.ts, SettingsNav.tsx, settings.css}、apps/desktop/src/styles/ui.css
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-76 严格保持文件边界隔离：严禁修改 Settings、Workspace、WorkspacePatch、crates/braid-store/src/{settings.rs, workspaces.rs}、apps/desktop/src/features/{composer, changes}/*、ShortcutsSection.tsx、AdvancedSection.tsx、SettingsView.test.tsx 与 crates/braid-provider-pi/*；契约与 IPC 文件仅在末尾做纯追加。
- 零 SQLite 迁移（在 crates/braid-store/src/custom_acp.rs 中使用 settings 表独立 key "custom_acp_providers" 持久化）、零新增 npm / Cargo 依赖；严禁修改 apps/desktop/src-tauri/capabilities/main.json、apps/desktop/src/styles/tokens.css 与 docs/STATUS.md。
- Rust 常规测试不得依赖真实外部 CLI（使用仓库自带 fake_agent 验证通用 ACP 全链路，真机 agy acp 冒烟测试标 #[ignore]）；严禁存储或打印任何凭据/环境变量值。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-store 单测、crates/braid-acp/tests/generic_acp.rs 集成测、src-tauri 动态热重载/活跃任务删除保护/诊断脱敏单测、独立测试文件 apps/desktop/src/features/settings/CustomAcpSection.test.tsx 与至少 3 张 Edge 验收截图 docs/handoff/assets/wp77-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-77.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- GenericAcpFlavor（crates/braid-acp/src/generic.rs）：注册 ID 统一为 acp:<slug>（slug 严格校验 [a-z0-9][a-z0-9_-]{0,39}）；probe 找不到可执行文件返回 NotInstalled，找到则跑 12 秒超时的短生命周期 initialize 握手推断 Ready/NotLoggedIn/Error 与动态能力；list_models 尝试通过池内短会话提取模型并在 Agent 未提供模型时优雅返回空数组；configure_session 宽容忽略 METHOD_NOT_FOUND。
- AppState 动态生命周期（apps/desktop/src-tauri/src/state.rs）：启动自动加载全部自定义 ACP 配置；save 校验落盘后关闭旧池、热注册新实例并即时 probe 广播；delete 前检查存在 Starting/Running/AwaitingApproval 任务时返回 CONFLICT 拒绝，否则关池并从 registry 卸载（保留历史任务）；支持 set_provider_config("acp:*") 同步模型开关与启停状态；app 退出时统一 shutdown_pool。
- 前端体验：新增 CustomAcpSection.tsx 挂在 ProvidersSection 的内置本地 Agent 下方与 SSH 主机上方（内置列表过滤掉 acp:* 防重复）；弹窗支持自动生成/校验 slug、实时预览 acp:<slug>、多行参数、KV 环境变量（提示勿填凭据）与进程模式；mock.ts 完整模拟增删改查并即时反映到新建会话与对比页 Provider 下拉框；ui.css 为 [data-provider^="acp:"] 补既有 token 圆点色；顺手在 apps/desktop/src/app/Titlebar.tsx 中移除「文件」菜单里冗余的「设置」项并在 Titlebar.test.tsx 补断言（保留左侧图标栏设置入口与 Ctrl+, 快捷键）。
```

### WP-78 中英文双语界面（i18n）与无障碍完善（a11y）（工作区 `d:\proj\Braid-wp78`）

```text
你负责 Braid 项目的工作包 WP-78（中英文双语界面 FR-SET-07 与无障碍完善 03-ui-design 第 9 节，对应 WP-52 非 macOS 收口）。
当前工作区是该工作包专用的 git worktree，分支 wp/78-i18n-and-a11y，已基于最新 main（含 WP-75、WP-76、WP-77），纯前端改动、零契约变更、零 SQLite 迁移、零新增 npm / Cargo 依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md（重点第 9 节无障碍）与 docs/tasks/WP-78-i18n-and-a11y.md。
2. 查看关键文件：apps/desktop/src/stores/settings.ts、apps/desktop/src/features/settings/{GeneralSection.tsx, SettingsNav.tsx}、apps/desktop/src/styles/{tokens.css, ui.css, shell.css}、apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx, actions.ts, shortcuts.ts} 及各 features 目录。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始设计字典结构并连续推进实现。

规则：
- 严禁修改任何 Rust 后端代码、契约文件（crates/braid-protocol、packages/protocol-ts、apps/desktop/src/lib/ipc/types.ts）、capabilities/main.json 与 docs/STATUS.md；零新增 npm / Cargo 依赖；不涉及任何 macOS 适配。
- 保持默认语言为 zh-CN，确保所有既有 Vitest 用例零回归；在 docs/handoff/WP-78.md 完整列出跨目录修改文件清单与深浅双主题 WCAG AA 正文对比度实测表（≥ 4.5:1）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 i18n 键名/插值一致性测试、非测试 UI 源码零遗漏中文硬编码扫描测试、a11y.test.tsx 无障碍断言、以及至少 4 张 English 英文态 Edge 深浅主题验收截图 docs/handoff/assets/wp78-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-78.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 零依赖类型安全 i18n（apps/desktop/src/i18n/）：zh-CN.ts 定义全量词典（as const），en.ts 以 Record<MessageKey, string> 强校验 100% 键一致；t(key, params?) 支持 {var} 插值；useT()/useLocale() 订阅 useSettingsStore 的 settings.locale 并同步更新 document.documentElement.lang；浏览器 Mock 模式持久化 locale。
- 语言切换入口：将 GeneralSection.tsx 中原静态占位的「界面语言」改为可交互的「简体中文 / English」切换，实时生效无需重启；SettingsNav 与 CommandPalette 支持中英文双语搜索关键词；日期与相对时间（turn-timeline.ts、TaskRow.tsx、schedules/templates.ts、ProviderUsageIndicator.tsx）按 locale 格式化。
- 零遗漏静态门禁（i18n.test.ts）：验证 zh-CN/en 键集和 {var} 占位符完全一致、en 无误留中文，并扫描 apps/desktop/src/{app,components,features,stores} 全部非测试源码确保无遗漏硬编码中文 UI 文案（白名单如语言自称 "简体中文" 须显式集中声明）。
- 无障碍达标：排查全部纯图标按钮补齐随语言切换的 aria-label 与 Tooltip、装饰图标加 aria-hidden="true"、核验 :focus-visible 为 2px solid var(--accent) 外描边、核验状态不只用颜色区分，并输出 tokens.css 深浅双主题正文对比度实测表（仅当某项正文实测 < 4.5:1 时微调该正文色值并记录前后数值）。
```

### WP-79 产品级 GitHub README 与真实界面展示配图（工作区 `d:\proj\Braid-wp79`）

```text
你负责 Braid 项目的工作包 WP-79（产品级 GitHub 首页 README.md / README.en.md 编写与真实高清界面截图配图）。
当前工作区是该工作包专用的 git worktree，分支 wp/79-product-readme，已基于最新 main（含 WP-75、WP-76、WP-77），与 WP-78 100% 零文件冲突（纯文档与配图资产，零业务代码改动、零新增依赖）。

开工前：
1. 阅读 AGENTS.md、docs/README.md、docs/STATUS.md（仅核实已上线功能，勿修改）与 docs/tasks/WP-79-product-readme-and-screenshots.md。
2. 核实仓库图标路径（apps/desktop/src-tauri/icons/128x128@2x.png）及当前已落地的功能矩阵（Antigravity agy、OpenAI Codex、OpenCode、Pi Agent、通用自定义 ACP Agent、SSH 远程 Agent、多 Agent 并排对比、Worktree 隔离、看板与审批收件箱、定时任务、非 Git 改动降级、快捷键自定义等）。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具启动 pnpm dev:web 抓取截图并撰写文档连续推进。

规则：
- 严禁修改任何业务代码与配置文件（apps/**、crates/**、packages/**、e2e/**、Cargo.*、package.json、pnpm-lock.yaml、docs/STATUS.md）；只修改/新增 README.md、README.en.md、docs/assets/readme/*.png、docs/README.md 与 docs/handoff/WP-79.md。
- 所有功能与平台描述必须严格忠于当前 main 已实现事实（例如明确 Windows 10/11 已提供 NSIS 安装包与便携 ZIP，macOS 计划后续支持；不虚构未上线特性）；截图严禁包含隐私路径、报错提示或残留调试 Toast。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐张核验 7 张新截图与所有文档链接，运行 pnpm lint 确认门禁无回归，写 docs/handoff/WP-79.md，最后告诉我分支名、截图与文档摘要和遗留问题。

补充说明：
- 截图统一规格：在 pnpm dev:web 下使用 Edge / Playwright 以 1440×900 视口全新抓取 7 张高清图到 docs/assets/readme/：hero-workspace-dark.png、hero-workspace-light.png、compare-arena.png、compare-diff.png、board-parallel.png、providers-and-acp.png（先在 mock 中添加 1 个就绪自定义 ACP 示例）、schedules-automations.png；抓取前隐藏多余 toast，逐张打开核验清晰无裁切。
- 双语产品首页：根目录新增 README.md（简体中文主文档，GitHub 首页直接展示）与 README.en.md（英文对照），顶部用 Official Logo + 徽章 + 简体中文/English 互链，Hero 图用 GitHub 原生 <picture> 按 prefers-color-scheme 自动适配深浅主题。
- docs/README.md 仅做轻量整理，明确作为内部开发文档索引并链接回 ../README.md，更新开头支持的 Agent 描述。
```

### WP-80 右面板标签栏窄宽溢出收拢与双语语言设置标识（工作区 `d:\proj\Braid-wp80`）

```text
你负责 Braid 项目的工作包 WP-80（1. 右侧面板标签栏窄宽自适应溢出收拢方案 A：关闭按钮 × 永不裁切、溢出标签收进 ··· 下拉菜单且激活项保活；2. 设置页界面语言项增加 Globe 地球图标与防误切双语标题）。
当前工作区是该工作包专用的 git worktree，分支 wp/80-right-panel-overflow-and-locale-signpost，已基于最新 main（v0.2.0 正式版），纯前端改动、零契约变更、零 SQLite 迁移、零新增 npm / Cargo 依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-80-right-panel-overflow-and-locale-signpost.md。
2. 查看关键文件：apps/desktop/src/app/AppShell.tsx（RightPanel）、apps/desktop/src/styles/shell.css（.right-toolbar / .right-tabs）、apps/desktop/src/features/settings/{GeneralSection.tsx, settings.css, SettingsView.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts, i18n.test.ts}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 纯前端精修，严禁修改任何 Rust 代码、契约文件、capabilities/main.json、tokens.css 与 docs/STATUS.md；颜色与圆角只用 styles/tokens.css 已有 token；零新增 npm / Cargo 依赖。
- 严格通过 apps/desktop/src/i18n/i18n.test.ts（将 settings.general.locale 登记进 EN_CJK_AUTONYM_WHITELIST 并注明防迷路双语标识原因）与 a11y.test.tsx 全部门禁。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 RightPanelTabs 溢出计算与交互单测、SettingsView 双语标签单测，以及至少 3 张 Edge 验收截图 docs/handoff/assets/wp80-*.png 覆盖窄宽溢出 ··· 菜单、选中 Info 保活与双语语言设置项），运行 pnpm check 全绿，写 docs/handoff/WP-80.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 右面板溢出收拢（方案 A）：.right-toolbar 右侧固定区放 [··· 溢出按钮(有溢出时)] + [× 关闭按钮] 且 flex: none 绝不被挤出；通过不可见同字号测量行 + ResizeObserver 实时测量所有 6 个标签真实宽度，使用纯函数 computeVisibleRightTabs 计算 visibleTabs 与 overflowTabs（拉宽自动恢复全显，jsdom/首帧宽度为 0 时回退全显确保零回归）；当 activeTab 落入溢出区时，将其换入可见区末尾（原末尾非激活标签移入 ··· 菜单），保证当前激活标签清晰可见。
- 语言防误切标识：zh-CN.ts 将 settings.general.locale 改为 "界面语言 / Language"，en.ts 改为 "Interface Language / 语言"（登记进 i18n.test.ts 的 EN_CJK_AUTONYM_WHITELIST），GeneralSection.tsx 标题前加 14px Globe 图标（aria-hidden="true"），下拉选项继续保持母语自称（简体中文 / English）。
```

### WP-81 会话切换滚动落位根治与 SSH 远程项目新建目录（工作区 `d:\proj\Braid-wp81`）

```text
你负责 Braid 项目的工作包 WP-81（1. 彻底修复切换会话及源会话自动同步后，长会话意外落位到历史中部并误报 ↓ 99+ 条新内容的滚动竞态缺陷；2. 在「添加 SSH 远程项目」弹窗支持新建远端目录并自动切入）。
当前工作区是该工作包专用的 git worktree，分支 wp/81-conversation-scroll-restore，已基于最新 main（含 WP-80），含兼容追加契约 v1.20（仅追加 ssh_create_dir 命令，零 SQLite 迁移、零新增外部 npm / Cargo 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）与 docs/tasks/WP-81-conversation-scroll-restore.md（内含 Part A 4 条已验证根因及 Part B 远端新建目录完整规格）。
2. 查看关键文件：
   - Part A：apps/desktop/src/features/conversation/{ConversationView.tsx, ConversationHeader.tsx, ConversationView.test.tsx}、apps/desktop/src/stores/{transcript.ts, transcript.test.ts}
   - Part B：docs/contracts/CHANGELOG.md、crates/braid-git/src/ssh.rs、crates/braid-core/src/core.rs、crates/braid-core/tests/ssh_remote_integration.rs、apps/desktop/src-tauri/src/commands/{ssh.rs, mod.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/sidebar/RemoteWorkspaceDialog.tsx、apps/desktop/src/features/settings/settings.css、apps/desktop/src/i18n/{zh-CN.ts, en.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严禁修改或删除既有契约字段/命令语义（v1.20 仅兼容追加 ssh_create_dir）；零 SQLite 迁移、零新增 npm / Cargo 依赖；严禁修改 capabilities/main.json、tokens.css 与 docs/STATUS.md。
- 必须完整保留 WP-78 的「小幅手动上滚立即退出跟随且 ResizeObserver 不回弹」与 WP-62 Codex 编辑重发等全部既有测试零回归；严格通过 i18n.test.ts 静态门禁与 a11y.test.tsx。
- Rust 常规测试不得依赖真实外部 SSH 主机（复用 ssh_remote_integration.rs 假 SSH 测试桩验证建目录与非法路径拒绝）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（Part A 滚动与 resetTask 原子重载 Vitest 单测、Part B Rust 校验/假 SSH 集成测 + RemoteWorkspaceDialog.test.tsx，以及至少 3 张 Edge 实测截图 docs/handoff/assets/wp81-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-81.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- Part A（滚动与原子重载）：transcript.ts 中对已有条目的任务调用 resetTask 改为离屏拉完所有 taskEvents 分页（校验 generation）后单次原子替换并置 ready=true，期间到达的 live 事件随后自动增量追平；ConversationView 切换 activeTaskId 时取消上一任务 restoreFrameRef/jumpFrame 并重置 lastScrollTopRef=0，禁止在 rAF 前清空 restoreRef，restoreRef/restoreFrameRef/jumpFrame 活跃期间屏蔽 handleScroll，监听 wheel/touchstart/pointerdown/上翻键允许用户即时接管；followingRef===true 时仅真实上滚（delta < -1 && distance > 4）才退出跟随，绝不因内容增长误退出，updateAfterResize 同步刷新 unseenBaseRef，通过 virtualizer.shouldAdjustScrollPositionOnItemSizeChange 在跟随态/恢复期返回 false；恢复贴底与点击回到底部均用 virtualizer.scrollToIndex(rows.length - 1, { align: "end" }) + 两帧 scrollTop = scrollHeight 稳定沉底。
- Part B（SSH 远程新建目录）：crates/braid-git/src/ssh.rs 新增 Ssh::create_dir(path)，严格拒绝相对路径、/、..、控制字符及 .ssh/.git 受保护段，经 posix_quote 安全执行 mkdir -p 并校验物理路径 $PWD，区分目录已存在/同名文件/权限不足清晰报错；BraidCore::ssh_create_dir → Tauri ssh_create_dir → 前端 api.sshCreateDir（含 mock 内存目录联动）。RemoteWorkspaceDialog 在「浏览目录」旁加「新建目录」（FolderPlus），点击展开内联输入栏（Enter 仅建目录绝不提交外层表单、Esc 收起内联栏），成功后自动切入新目录路径并刷新列表供直接添加项目；中英文词条补齐进 zh-CN.ts / en.ts。
```

### WP-82 用量统计与订阅周期报销仪表盘（工作区 `d:\proj\Braid-wp82`）

```text
你负责 Braid 项目的工作包 WP-82（用量统计与订阅周期报销仪表盘：自动汇总各 Agent 与模型用量、自定义配置各订阅计费周期及用量、提供公司报销友好的截图模式与 Markdown/CSV 导出）。
当前工作区是该工作包专用的 git worktree，分支 wp/82-usage-analytics-dashboard，已基于最新 main（含 WP-80），与 WP-81 并行开发，含兼容追加契约 v1.21（零 SQLite 表结构迁移、零新增外部 npm / Cargo 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-82-usage-analytics-dashboard.md。
2. 查看关键文件：
   - 协议与存储：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/{lib.rs, turns.rs, events.rs, custom_acp.rs}
   - Core 与日志参考：crates/braid-core/src/{lib.rs, core.rs}、crates/braid-provider-opencode/src/{context.rs, history.rs}、crates/braid-provider-codex/src/types.rs、crates/braid-provider-pi/src/mapper.rs、apps/desktop/src-tauri/src/commands/mod.rs
   - 前端入口与现有额度：apps/desktop/src/stores/ui.ts、apps/desktop/src/app/AppShell.tsx、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/usage/{ProviderUsageIndicator.tsx, useProviderUsageRefresh.ts, usage.css}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-81 严格保持文件边界隔离：严禁修改 ConversationView.tsx、stores/transcript.ts、crates/braid-git/src/ssh.rs、RemoteWorkspaceDialog.tsx、settings.css、commands/ssh.rs；在共享注册/词典文件（CHANGELOG.md、core.rs、commands/mod.rs、lib/ipc/*、i18n/*）仅在末尾做纯追加。
- 零 SQLite 迁移（订阅配置参照 custom_acp.rs 存入 settings 表独立 key "usage_subscriptions"）、零新增 npm / Cargo 依赖；严禁修改 capabilities/main.json、tokens.css 与 docs/STATUS.md。
- 严禁读取或打印任何外部 Agent 凭据文件（auth.json、oauth_creds.json、.env、.ssh/*）；外部日志只读扫描器必须支持显式注入根目录，所有 Rust 测试仅用 tempfile::tempdir() 夹具，不得依赖真实家目录。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-store 聚合与订阅持久化单测、braid-core 周期计算与三类只读日志去重扫描单测、export-types 校验、UsageDashboardView.test.tsx、i18n.test.ts、a11y.test.tsx 及至少 4 张 Edge 验收截图 docs/handoff/assets/wp82-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-82.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 自动三层采集：层 1 聚合 Braid SQLite 的 turns + events（含 turnCompleted/sessionStarted/modelChanged 精准归因每轮 model）+ tasks + workspaces，口径沿用 input 为含缓存总输入；层 2 在 includeExternalLogs=true 时只读扫描 OpenCode opencode.db（SQLITE_OPEN_READ_ONLY + 75ms timeout）、Codex ~/.codex/sessions/**/*.jsonl 与 Pi ~/.pi/agent/sessions/**/*.jsonl，按 session_id（兼容剥离 desktop: 前缀）与 Braid 库精确去重，缺失或畸形文件静默降级；层 3 复用已有 providerUsage 在仪表盘支持一键同步实时官方配额并内联展示到对应订阅卡。
- 订阅周期与报销体验：支持按月/季/年/周/自定义天数 + 锚定日、费用与币种、多选 Provider（支持 includeRemote 自动含 ssh:* 同类）、可选模型关键词过滤、Token/轮次额度、以及手动补充网页端百分比/Token/备注；按 query 参考时间点自动算出每个订阅各自对应的当期/上期账单窗口。
- 仪表盘 UI：左侧图标栏增 BarChart3 入口、左下角额度弹窗加跳转链接、命令面板注册 usage.open；顶部提供本月/上月/近 7 天/近 30 天/自定义日期、含外部日志开关、合并 SSH 开关、同步实时额度、添加订阅、复制报销 Markdown 摘要、导出 CSV 与「报销截图模式」（隐藏编辑删除等杂项、展示带周期与可选本地备注的凭证抬头，纯 SVG 每日堆叠趋势图 + 订阅周期卡 + 模型/项目明细表，深浅双主题高对比度）。
```

### WP-83 SSH 远程主机支持 Pi Agent（工作区 `d:\proj\Braid-wp83`）

```text
你负责 Braid 项目的工作包 WP-83（为 SSH 远程主机补齐一等 Pi Agent 支持 ssh:<host>:pi，解决 Ubuntu 等远端开发机检测不到 Pi Agent 的问题）。
当前工作区是该工作包专用的 git worktree，分支 wp/83-ssh-remote-pi-agent，已基于最新本地 main（含 WP-80/81/82 与 0.2.1），含兼容追加契约 v1.22（SshHostConfig.piCommand 与 SshTestResult.piVersion，零 SQLite 迁移、零新增外部 npm / Cargo 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）与 docs/tasks/WP-83-ssh-remote-pi-agent.md。
2. 查看关键文件：
   - 协议与 SSH 传输：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/ipc.rs、crates/braid-git/src/ssh.rs、crates/braid-core/src/{ssh.rs, updater.rs}
   - Pi 与桌面状态：crates/braid-provider-pi/src/{lib.rs, launch.rs, probe.rs}、crates/braid-provider-codex/src/lib.rs（参考 remote Ssh 模式）、crates/braid-provider-agy/src/launch.rs（参考 safe env export）、apps/desktop/src-tauri/src/state.rs
   - 前端设置与 Mock：apps/desktop/src/features/settings/{SshHostsSection.tsx, ProvidersSection.tsx, provider-meta.ts, SettingsView.test.tsx}、apps/desktop/src/features/usage/ProviderUsageIndicator.tsx、apps/desktop/src/styles/ui.css、apps/desktop/src/lib/ipc/mock.ts、apps/desktop/src/i18n/{zh-CN.ts, en.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 兼容追加契约 v1.22（新字段均带 #[serde(default, skip_serializing_if = "Option::is_none")] 与 #[ts(optional = nullable)] 并执行 pnpm gen:types），零 SQLite 迁移、零新增 npm / Cargo 依赖；严禁修改 capabilities/main.json、tokens.css 与 docs/STATUS.md。
- 严禁把远端 POSIX cwd 传给 Windows 本地 Command::current_dir（启动本地 ssh.exe 必须使用本地有效目录，通过 Ssh::agent_argv_with_setup 在远端 shell 执行 cd -P -- <quoted_cwd> || exit 44 及安全环境变量导出）；严禁读取任何凭据文件。
- Rust 常规测试不得依赖真实外部 SSH 主机（使用本地假 SSH 测试桩验证远程 Pi 的 probe / models / session / prompt / resume 全链路）；严格通过 i18n.test.ts 与 a11y.test.tsx。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-git / braid-core / braid-provider-pi 假 SSH 集成测 / state.rs / SettingsView.test.tsx / mock.test.ts / check:types 及至少 2 张 Edge 验收截图 docs/handoff/assets/wp83-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-83.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- SSH 默认 PATH_SETUP 补充 $HOME/.bun/bin:$HOME/.volta/bin，确保 npm/nvm/bun/volta/local 各种方式安装的 pi 都能自动检测到；Ssh::test() 并行探测 pi --version 写入 pi_version。
- PiProvider 远程模式：id 为 ssh:<host_id>:pi、display_name 为 "Pi · <host_name>"；远端路径使用 normalize_posix_path，不做本地 canonicalize / Windows shim 解包 / 本地 sessionFile is_file 预检；update_pi 在远程模式下通过 ssh.agent_output_with_setup 执行 pi update --self --no-approve。
- 前端与 Mock：SshHostsSection 内嵌 ["agy", "codex", "pi"] 三张独立卡片、编辑弹窗加 piCommand、连接结果展示 Pi 版本；provider-meta.ts 的 parseRemoteProviderId 与登录命令支持 pi；ui.css 为 [data-provider$=":agy"]/[data-provider$=":codex"]/[data-provider$=":pi"] 补齐既有 token 圆点色；mock.ts 同步为模拟 SSH 主机注册 ssh:<host>:pi 供新建任务与设置页完整验证。
```

### WP-84 侧栏项目区与无项目会话专区上下隔离与弹性限高（工作区 `d:\proj\Braid-wp84`）

```text
你负责 Braid 项目的工作包 WP-84（侧栏项目列表区与「无项目会话」专区上下隔离：上半区项目独立滚动、下半区无项目会话贴底停靠、折叠收成单行、展开弹性限高内部独立滚动并支持拖拽分隔线调节与持久化）。
当前工作区是该工作包专用的 git worktree，分支 wp/84-sidebar-scratch-dock，已基于最新本地 main，与 WP-83 完全文件隔离可并行开发，纯前端改动、零契约变更、零 SQLite 迁移、零新增 npm / Cargo 依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-84-sidebar-scratch-dock.md。
2. 查看关键文件：apps/desktop/src/features/sidebar/Sidebar.tsx、apps/desktop/src/styles/shell.css（.sidebar* 与 .sidebar-scratch-*）、apps/desktop/src/stores/layout-prefs.ts、apps/desktop/src/features/sidebar/SidebarMultiSelect.test.tsx、apps/desktop/src/i18n/{zh-CN.ts, en.ts}。
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-83 严格保持文件边界隔离：严禁修改任何 Rust 代码、契约文件、SshHostsSection.tsx、ProvidersSection.tsx、provider-meta.ts、ui.css、mock.ts、capabilities/main.json、tokens.css 与 docs/STATUS.md；在 zh-CN.ts / en.ts 仅在末尾追加新词条。
- 零新增 npm / Cargo 依赖；样式颜色与圆角仅使用 styles/tokens.css 已有 token；严格通过 i18n.test.ts 与 a11y.test.tsx 全部门禁。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 layout-prefs 校验单测、侧栏上下独立滚动与拖拽/键盘调高持久化单测、SidebarMultiSelect 零回归，以及至少 2 张 Edge 实测截图 docs/handoff/assets/wp84-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-84.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 上下双区结构：上半区 .sidebar-projects-scroll（flex: 1; min-height: 0）只含置顶、项目标题栏、筛选条与项目分组并独立滚动；下半区 .sidebar-scratch-dock（flex: none）贴底停靠于项目区下方、.sidebar-batch 上方。
- 弹性限高与折叠：折叠态仅展示一行紧凑标题栏（约 34px）不留白；展开态标题栏固定在 dock 顶部，条目与「展开更多 / 收起」位于独立内部滚动容器，采用 max-height: min(var(--scratch-pane-max-height, 220px), 48vh) 实现少条不留白、多条不挤占项目区。
- 分隔拖拽条：仅展开态在 dock 顶部渲染 role="separator" aria-orientation="horizontal" 的细拖拽条，支持指针上下拖拽（[112, 420] 夹紧）、键盘 ArrowUp/ArrowDown（±16px）及双击复位 220px，并持久化为 layout-prefs.ts 的 scratchPaneHeight（兼容旧缓存缺省 220）。
```

### WP-85 SSH 远程 OpenCode 与自定义远程 ACP Agent（工作区 `d:\proj\Braid-wp85`）

```text
你负责 Braid 项目的工作包 WP-85（1. 补齐内置 SSH 远程 OpenCode Agent ssh:<host>:opencode；2. 让「自定义 ACP Agent」支持绑定任意 SSH 远程主机注册为 ssh:<host>:acp:<slug>，从而在 Ubuntu 等远端开发机直接接入 Hermes、OpenClaw 或任意 ACP CLI）。
当前工作区是该工作包专用的 git worktree，分支 wp/85-ssh-remote-opencode-and-custom-acp，已基于最新本地 main（含 WP-83 SSH 远程 Pi 与 WP-84），与 WP-86 并行开发，含兼容追加契约 v1.23（零 SQLite 迁移、零新增外部 npm / Cargo 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）与 docs/tasks/WP-85-ssh-remote-opencode-and-custom-acp.md。
2. 查看关键文件：
   - 协议与 SSH：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/ipc.rs、crates/braid-git/src/ssh.rs、crates/braid-core/src/{ssh.rs, updater.rs}
   - OpenCode 与自定义 ACP：crates/braid-provider-opencode/src/{lib.rs, launch.rs, probe.rs}、crates/braid-provider-agy/src/launch.rs（参考 ACP 远程模式）、crates/braid-acp/src/generic.rs、crates/braid-acp/tests/generic_acp.rs、apps/desktop/src-tauri/src/state.rs
   - 前端设置与 Mock：apps/desktop/src/features/settings/{SshHostsSection.tsx, CustomAcpSection.tsx, CustomAcpSection.test.tsx, ProvidersSection.tsx, provider-meta.ts, SettingsView.test.tsx}、apps/desktop/src/features/usage/ProviderUsageIndicator.tsx、apps/desktop/src/features/conversation/ConversationHeader.tsx、apps/desktop/src/styles/ui.css、apps/desktop/src/lib/ipc/mock.ts、apps/desktop/src/i18n/{zh-CN.ts, en.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-86 严格隔离：严禁修改 crates/braid-provider-claude/** 与 state.rs 中本地 claude 相关部分；兼容追加契约 v1.23（SshHostConfig.opencodeCommand、SshTestResult.opencodeVersion、CustomAcpProviderConfig.sshHostId 均带 #[serde(default, skip_serializing_if = "Option::is_none")] 与 #[ts(optional = nullable)] 并执行 pnpm gen:types）。
- 零 SQLite 迁移、零新增 npm / Cargo 依赖；严禁修改 capabilities/main.json、tokens.css 与 docs/STATUS.md；严禁读取或打印任何凭据/环境变量值。
- 严禁把 Windows env::temp_dir() 传给远端 SSH session/new 的 cwd（远程 probe/discover_models 必须使用 default_remote_root 或 ssh.canonical_dir(None)）；Rust 常规测试全部用本地假 SSH 桩，不依赖真实外部主机。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 protocol/git/core/opencode/acp/state 单测与假 SSH 集成测、SettingsView & CustomAcpSection & mock & i18n & a11y 测试，以及至少 3 张 Edge 验收截图 docs/handoff/assets/wp85-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-85.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- provider_host(id) 扩展支持 ssh:<host>:opencode 与 ssh:<host>:acp:<slug>（校验 slug 合法），让 ensure_provider_target、远程工作区路由、Compare/Handoff/UsageAnalytics 自动生效。
- OpenCodeConfig 增加 with_ssh(Ssh)：远程模式跳过 Windows .cmd 解包与本地 opencode.db 临时上下文回退，通过 ssh.agent_argv_with_setup 跑 opencode acp 与 probe/models/update。
- GenericAcpConfig 增加可选 remote: Option<Ssh>：本地注册为 acp:<slug>，绑定 SSH 主机时注册为 ssh:<host_id>:acp:<slug>；state.rs 同步处理主机启停/编辑/删除与远程自定义 ACP 的联动热重载与活跃任务保护。
- 前端：SshHostsSection 升至 ["agy", "codex", "opencode", "pi"] 四张内置卡片并加 opencodeCommand 与 OpenCode 版本展示；CustomAcpSection 弹窗新增「运行位置（本机 / 选择 SSH 主机）」并实时预览最终 ID（如 ssh:ubuntu-dev:acp:hermes），卡片带主机徽标；ui.css 补齐 [data-provider$=":opencode"] 与 [data-provider*=":acp:"] 品牌色。
```

### WP-86 Claude Code Provider（工作区 `d:\proj\Braid-wp86`）

```text
你负责 Braid 项目的工作包 WP-86（落地 crates/braid-provider-claude 并在桌面端注册一等 Claude Code Provider：采用官方双向 stream-json 协议，一等支持官方 Claude 订阅账号，同时无缝兼容 API Key 与 DeepSeek 等第三方 Anthropic 兼容网关）。
当前工作区是该工作包专用的 git worktree，分支 wp/86-provider-claude-code，已基于最新本地 main，与 WP-85 严格隔离可并行开发，零契约变更、零 SQLite 迁移、零新增第三方 Cargo / npm 依赖。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md 与 docs/tasks/WP-86-provider-claude-code.md。
2. 参考同类原生 RPC 适配器 crates/braid-provider-pi/（Cargo.toml 与 src/{lib.rs, launch.rs, probe.rs, transport.rs, mapper.rs, models.rs, types.rs, raw_log.rs} 及 tests/）与 apps/desktop/src-tauri/src/state.rs（pi_provider 的注册方式）、crates/braid-core/src/updater.rs。
3. 动笔写 types.rs / transport.rs 前，先对本机已安装的 Claude Code（C:\Users\chentao\.local\bin\claude.exe，2.1.341）以只读/零凭据/--no-session-persistence 方式实测一次 `claude auth status` 与 stream-json `initialize` 握手，确认真实 JSON 字段格式后再开始编码，严禁靠猜。
4. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具调研线格式并连续推进实现。

规则：
- 与 WP-85 严格保持文件边界隔离：严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、docs/contracts/CHANGELOG.md、crates/braid-git/**、crates/braid-core/src/ssh.rs、crates/braid-acp/**、crates/braid-provider-opencode/**、任何 apps/desktop/src/** 前端文件，以及 state.rs 中 RemoteProviderKind / RemoteProviders / custom_acp_providers 区域！
- 零契约变更、零 SQLite 迁移、零新增第三方依赖（仅复用根 Cargo.toml 已锁定的 workspace 依赖）；严禁修改 capabilities/main.json、tokens.css 与 docs/STATUS.md。
- 严格禁止读取任何凭据文件（~/.claude.json、~/.claude/.credentials.json、Keychain 等），严禁日志打印 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN 值；常规测试必须使用 tests/fake_claude/bin.rs 离线全链路覆盖，真机冒烟测试标 #[ignore]。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 launch/probe/mapper 单测、fake_claude 全链路 offline_integration 测试、updater & state.rs 注册/脱敏测试），运行 pnpm check 全绿，写 docs/handoff/WP-86.md（记录实测 claude 2.1.341 线格式与验收证据），最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 双路径兼容探测：自动发现 PATH 及 ~/.local/bin/claude.exe、%APPDATA%\npm\claude.cmd 等路径（Windows 加 CREATE_NO_WINDOW 防闪窗，剥离 CLAUDECODE 防嵌套冲突）；先跑 `claude auth status` 检查官方订阅登录态，已登录直接 Ready；未登录官方订阅时再经零 Token 的 --no-session-persistence 初始化握手及环境/config.env（ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN）判断是否为 DeepSeek 等第三方网关或 API Key 用户，可用则 Ready 并把实际生效模型（如 deepseek-chat / deepseek-reasoner）置顶并入模型列表；均未配置则返回 NotLoggedIn（首条反引号命令保留 `claude auth login` 自动对接复制登录命令按钮）。
- 完整能力：流式 thinking_delta/text_delta（assistant 汇总帧防重影去重）、工具调用与 TodoWrite → PlanUpdated、can_use_tool 交互式审批往返（Ask/AutoEdit/FullAuto + plan 模式）、--effort 思考档位、--resume 与 --fork-session、TokenUsage 按含缓存总输入统一口径归一化与 ContextUpdated、claude update 自更新；同时在 ClaudeConfig 预留 with_ssh(Ssh) 远程构造与单测，便于后续一步挂载 ssh:<host>:claude。
```

---

## v0.4.0-W1 三路零冲突并行（WP-87 + WP-89 + WP-90）

> 共同基线：已落盘并冻结 `docs/contracts/remote-gateway-v1.md`。WP-87（Windows 本机）、WP-89（Ubuntu 远端）与 WP-90（Windows 本机）文件边界 100% 零交集，可同时开工；待 W1 合入 `main` 后，再于 W2 开启 WP-88（桌面端内嵌挂接、设置页与二维码配对 UI）。

### WP-87 PC 端远控轻服务 `braid-server`（工作区 `d:\proj\Braid-wp87`）

```text
你负责 Braid 项目的工作包 WP-87（PC 端远控轻服务 crates/braid-server：提供可内嵌于桌面端的 RemoteGateway 宿主库 + 可命令行独立常驻的无头 CLI 二进制 braid-server，严格实现 docs/contracts/remote-gateway-v1.md）。
当前工作区是该工作包专用的 git worktree，分支 wp/87-remote-gateway-server，已基于最新本地 main，与 WP-89（Ubuntu Android）、WP-90（交互式问卷）100% 零文件冲突并行开发。

开工前：
1. 阅读 AGENTS.md、docs/contracts/remote-gateway-v1.md 与 docs/tasks/WP-87-remote-gateway-server.md。
2. 查看关键文件：根 Cargo.toml、Cargo.lock、crates/braid-core/src/{core.rs, event_bus.rs, error.rs}、crates/braid-store/src/lib.rs、crates/braid-protocol/src/{entities.rs, events.rs, ipc.rs}、apps/desktop/src-tauri/src/state.rs（仅只读参考全部 Provider 初始化方式，严禁修改该文件）。
3. 读完任务卡和契约后，不要先输出复述文本等待，直接通过工具开始搭建 crate 与编码连续推进实现。

规则：
- 与 WP-89 / WP-90 严格零冲突：只修改根 Cargo.toml、Cargo.lock、crates/braid-server/** 与 docs/handoff/WP-87.md；严禁修改 crates/braid-protocol/**、packages/protocol-ts/**、docs/contracts/CHANGELOG.md、crates/braid-store/**、crates/braid-core/**、crates/braid-acp/**、crates/braid-provider-*/**、apps/desktop/**、apps/android/** 与 docs/STATUS.md！
- 允许新增最小锁定依赖（axum 含 ws/json 及对齐现有 Cargo.lock 的 sha2/base64/rand/futures-util、dev 依赖 tokio-tungstenite），全部新增依赖必须在 handoff 逐条列出；零 SQLite 迁移（配置、已配对设备哈希与待兑换配对码哈希均原子落盘于 <data_dir>/remote-gateway.json，严禁落盘任何明文 Token 或明文配对码，Unix 权限 0600）。
- 安全红线：默认仅绑定自动探测到的 Tailscale IPv4（100.64.0.0/10）或安全回退 127.0.0.1，严禁默认绑定 0.0.0.0；严禁在 URL query 接收永久令牌；严禁读取或打印外部 Agent 凭据及 accessToken。
- 常规测试不得依赖真实 Tailscale 网卡或真实外部 Agent CLI（全部使用 127.0.0.1:0 + MockProvider + 真实 WebSocket 集成测试）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（Tailscale 探测与安全回退、配对单次有效/过期/限流 429/磁盘零明文、全量 /api/v1/* 路由与分页、WS Header 与首帧 auth/订阅过滤/ping-pong/lagged/撤销即时断连 4401、CLI pair 与 devices 冒烟），运行 pnpm check 全绿，写 docs/handoff/WP-87.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

### WP-89 原生 Android 客户端（Ubuntu 远端工作区 `../Braid-wp89`）

```text
你负责 Braid 项目的工作包 WP-89（原生 Android 客户端 apps/android/：Kotlin + Jetpack Compose + Material 3，严格对接冻结契约 docs/contracts/remote-gateway-v1.md，同时内置可零 PC 宿主独立体验与测试的 Mock 网关模式）。
当前工作区是 Ubuntu 远端专用的 git worktree，分支 wp/89-android-client，已基于最新 main，与 Windows 侧 WP-87（braid-server）、WP-90（交互式问卷）100% 零文件冲突并行开发。

开工前：
1. 阅读 AGENTS.md、docs/contracts/remote-gateway-v1.md 与 docs/tasks/WP-89-android-client.md。
2. 第一步先检测本机 Ubuntu 的 Android 构建环境（java -version、javac -version、ANDROID_HOME / ANDROID_SDK_ROOT、sdkmanager、磁盘空间）：若缺少 JDK 17+ 或 Android SDK（platform-tools、platforms;android-35、build-tools;35.0.0），优先在用户可写目录（如 ~/.local/jdk-17 与 ~/Android/Sdk）完成安装配置，并写入已被忽略的 apps/android/local.properties。
3. 读完任务卡和契约并核验/就绪构建环境后，不要先输出复述文本等待，直接连续推进工程搭建、核心实现、单元测试与 Debug APK 编译。

规则：
- 与 WP-87 / WP-90 严格零冲突：只允许修改/新增 apps/android/** 与 docs/handoff/WP-89.md；严禁触碰仓库内任何其他文件（crates/**、apps/desktop/**、packages/**、根 Cargo.toml/package.json、docs/STATUS.md、docs/contracts/**）！
- 必须新增 apps/android/.gitignore 忽略 .gradle/、build/、local.properties、.idea/、*.apk、*.aab、*.keystore、*.jks，严禁把二进制 APK 或构建缓存提交进 git，并保证不留未格式化的孤立 JSON 避免影响根 biome ci .。
- 零 GMS / Firebase 强依赖：扫码配对采用 CameraX + 纯开源 ZXing Core（并保留手动输入 URL/配对码与粘贴 braid://pair?... URI 入口）；Token 必须经 Android Keystore 加密持久化，严禁打印日志，严禁拼入 WS URL query。
- 严格遵循 docs/contracts/remote-gateway-v1.md 的 JSON 线格式：TaskEvent 内部标签 "type"（未知 type 映射为 Unknown 安全忽略不崩溃）、ContentBlock/ToolOutput/FileChangeKind 外部标签、WS 重连指数退避与 afterSeq 零丢数补齐。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后实跑 ./gradlew testDebugUnitTest 与 ./gradlew assembleDebug 全部通过，核实 git status 干净，写 docs/handoff/WP-89.md（记录 JDK/SDK 环境版本、单测结果与生成的 Debug APK 路径和大小），最后告诉我分支名、验收结果摘要和遗留问题。
```

### WP-90 交互式问卷全链路支持与带附件防损修复（工作区 `d:\proj\Braid-wp90`）

```text
你负责 Braid 项目的工作包 WP-90（落地跨 Agent 统一的交互式问卷协议与桌面端交互卡片，支持 Antigravity ask_question、Codex item/tool/requestUserInput、Claude Code AskUserQuestion 与 Mock，并彻底修复“待答问卷时附带图片回复触发 -32602 损坏原会话”的严重缺陷）。
当前工作区是该工作包专用的 git worktree，分支 wp/90-interactive-questionnaire，已基于最新本地 main，与 WP-87（braid-server）、WP-89（Ubuntu Android）100% 零文件冲突并行开发，含兼容追加契约 v1.24（零 SQLite 迁移、零新增第三方 Cargo / npm 依赖）。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-90-interactive-questionnaire.md。
2. 查看关键文件：
   - 协议与存储：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{events.rs, ipc.rs, lib.rs, bin/export-types.rs}、crates/braid-store/src/search.rs
   - Core 与审批参考：crates/braid-core/src/{provider.rs, approval.rs, event_bus.rs, session.rs, core.rs}
   - 多 Provider：crates/braid-acp/src/{provider.rs, pool.rs, mapper.rs}、crates/braid-provider-agy/src/mapping.rs、crates/braid-provider-codex/src/{pool.rs, mapper.rs}、crates/braid-provider-codex/schema/{ToolRequestUserInputParams.json, ToolRequestUserInputResponse.json}、crates/braid-provider-claude/src/{mapper.rs, lib.rs}、crates/braid-provider-mock/src/lib.rs
   - 桌面端与 UI：apps/desktop/src-tauri/src/{lib.rs, commands/mod.rs, commands/approval.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/stores/transcript.ts、apps/desktop/src/features/conversation/{ConversationView.tsx, rows.ts, conversation.css}、apps/desktop/src/features/approvals/{ApprovalCard.tsx, ApprovalInbox.tsx}、apps/desktop/src/features/composer/Composer.tsx、apps/desktop/src/i18n/{zh-CN.ts, en.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-87 / WP-89 严格零冲突：严禁修改根 Cargo.toml、Cargo.lock、crates/braid-server/**、apps/android/**、apps/desktop/src-tauri/Cargo.toml、capabilities/main.json、apps/desktop/src/styles/tokens.css 与 docs/STATUS.md！
- 兼容追加契约 v1.24（执行 pnpm gen:types 同步 packages/protocol-ts），零 SQLite 表结构迁移、零新增 Cargo / npm 依赖，不改 TaskStatus 既有变体与既有契约字段语义。
- Rust 常规测试不得依赖真实外部 CLI（使用离线单测与 fake_agent / fake_codex / fake_claude 集成测试）；前端严格通过 i18n.test.ts 与 a11y.test.tsx 全部门禁。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 protocol / agy / codex / claude / core / acp 离线测试、QuestionCard / transcript 去重 / Composer 带图拦截 Vitest 单测、至少 3 张 Edge 验收截图 docs/handoff/assets/wp90-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-90.md，最后告诉我分支名、验收结果摘要和遗留问题。

补充说明：
- 双模式问卷：BlockingRpc（Codex item/tool/requestUserInput、Claude AskUserQuestion）沿用 TaskStatus::AwaitingApproval 联动侧栏/看板/审批收件箱并通过 ProviderSession::respond_question 直接回包；PromptReply（Antigravity ask_question，实测 wire 为 tool_call name="ask_question" + rawInput.questions，随后 tool_call_update status="pending" + 文本回退 + end_turn）在 TurnCompleted 后保持待答态，点击提交后格式化为无歧义纯文本发出续聊，并自动抑制同一轮重复的 agy 纯文本回退列表。
- 双保险根治 -32602 会话损坏：第一层在 Composer 提示并拦截待答 PromptReply 问卷时的图片发送，同时 SessionManager::prompt_locked 在写入 TurnStarted 前前置拒绝含 Image 的回复（保持 Idle 与活会话不断开）；第二层在 braid-acp / event_bus 中对 JSON-RPC -32602 pending question 拒绝做可恢复兜底，绝不销毁活会话或让任务卡死。
```

---

## v0.4.0-W2 桌面端远控闭环与工作区 Git 自动复检（WP-88）

### WP-88 桌面端远控网关内嵌、二维码配对 UI 与工作区 `is_git` 自动复检（工作区 `d:\proj\Braid-wp88`）

```text
你负责 Braid 项目的工作包 WP-88（1. 补齐 crates/braid-server 的问卷端点并内置标准 QR SVG 生成；2. 在 Tauri 桌面端内嵌挂载 RemoteGateway 生命周期与兼容契约 v1.25 IPC；3. 在设置页新增「远控与移动端」与白底高对比度二维码配对/设备管理 UI；4. 修复本地/SSH 空目录后续克隆或初始化 Git 仓库后 workspace.is_git 不自动刷新导致分支选择器和 Worktree 隐藏的缺陷）。
当前工作区是该工作包专用的 git worktree，分支 wp/88-remote-gateway-desktop-ui，已基于最新 main（含 WP-87 与 WP-90），与 Ubuntu 侧 WP-89（apps/android/**）100% 零文件冲突并行开发。

开工前：
1. 阅读 AGENTS.md、docs/contracts/remote-gateway-v1.md、docs/handoff/WP-87.md、docs/handoff/WP-90.md 与 docs/tasks/WP-88-remote-gateway-desktop-ui.md。
2. 查看关键文件：
   - 网关与协议：crates/braid-server/src/{lib.rs, config.rs, pairing.rs, http.rs, runtime.rs}、crates/braid-server/tests/gateway_e2e.rs、crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}、docs/contracts/CHANGELOG.md
   - 工作区 Git 复检：crates/braid-store/src/workspaces.rs、crates/braid-core/src/{workspace.rs, core.rs}、apps/desktop/src/stores/workspaces.ts、apps/desktop/src/features/composer/NewTaskView.tsx
   - 桌面宿主与设置页：apps/desktop/src-tauri/Cargo.toml、apps/desktop/src-tauri/src/{state.rs, commands/mod.rs, commands/workspace.rs}、apps/desktop/src/stores/ui.ts、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/settings/{SettingsNav.tsx, SettingsView.tsx, settings.css, SettingsView.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-89 严格隔离：严禁修改 apps/android/**、capabilities/main.json、apps/desktop/src/styles/tokens.css、docs/STATUS.md、crates/braid-acp/** 与 crates/braid-provider-*/**。
- 兼容追加契约 v1.25（执行 pnpm gen:types 同步 packages/protocol-ts 并登记 CHANGELOG.md），零 SQLite 表结构迁移、零新增 npm 依赖；允许在根 Cargo.toml 锁定引入 qrcode（default-features = false）生成标准 ISO 18004 二维码 SVG，并在 handoff 中列出。
- 安全红线：前端渲染二维码使用 data:image/svg+xml <img> 或安全元素，严禁 dangerouslySetInnerHTML 注入未消毒 HTML；diagnostics_export、日志与设备列表严禁泄露 accessToken、tokenHash 或配对码历史；Rust 常规测试不得依赖真实 Tailscale 网卡或外部 SSH 主机。
- 严格通过 i18n.test.ts 与 a11y.test.tsx 全部门禁；不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-server 问卷 E2E + QR 单测、braid-core workspace_refresh_git 单测、state.rs 挂载与脱敏测试、RemoteGatewaySection.test.tsx、composer.test.tsx 自动刷新 isGit 出现 BranchPicker/Worktree、以及至少 3 张 Edge 验收截图 docs/handoff/assets/wp88-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-88.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

### WP-91 全 Agent 交互式问卷补齐（工作区 `d:\proj\Braid-wp91`）

```text
你负责 Braid 项目的工作包 WP-91（补齐 OpenCode、标准自定义 ACP 与 Pi Agent 的交互式问卷全链路、根治 Pi 扩展死循环卡死并补齐 Pi / OpenCode 内置斜杠命令：1. 在 crates/braid-acp 声明 initialize.clientCapabilities.elicitation.form 并完整实现标准 ACP elicitation/create 阻塞问卷往返，彻底解决 OpenCode question 工具报错“couldn't be shown to the user in this client”的问题，并让全部标准 ACP Agent 自动受益；2. 为通用自定义 ACP 补齐非 elicitation 场景的 ask_question 兜底，为 OpenCode 补齐冷态内置 / 命令默认列表；3. 将 Pi Agent 的 extension_ui_request select/input/editor 升级接入统一 QuestionRequested + respond_question，彻底消除 FullAuto 下自动狂点多选扩展死循环的问题，加固 cancel_requested 期间立即回 cancelled:true 与优先 abort 秒级刹停，并落地 Pi 内置 /reload 热重启重载扩展与 /compact 原生 RPC 压缩）。
当前工作区是该工作包专用的 git worktree，分支 wp/91-universal-agent-questionnaires，已基于最新 main，与 WP-88、WP-89 100% 零文件冲突，零契约变更、零前端改动、零 SQLite 迁移、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/handoff/WP-90.md 与 docs/tasks/WP-91-universal-agent-questionnaires.md。
2. 查看关键文件：
   - ACP 层：crates/braid-acp/src/{types.rs, pool.rs, mapper.rs, provider.rs, generic.rs}、crates/braid-acp/tests/{fake_agent/bin.rs, fake_agent_integration.rs, generic_acp.rs, spike_replay.rs}
   - OpenCode：crates/braid-provider-opencode/tests/acp_integration.rs
   - Pi Agent：crates/braid-provider-pi/src/{mapper.rs, lib.rs, types.rs}、crates/braid-provider-pi/tests/{fake_pi/bin.rs, offline_integration.rs}
   - 参考问卷映射：crates/braid-provider-agy/src/mapping.rs、crates/braid-provider-codex/src/mapper.rs、crates/braid-provider-claude/src/mapper.rs
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 与 WP-88 / WP-89 严格零冲突：只修改 crates/braid-acp/**、crates/braid-provider-opencode/**、crates/braid-provider-pi/**（及必要时 crates/braid-provider-agy/tests/** 兼容断言）与 docs/handoff/WP-91.md；严禁修改根 Cargo.toml、Cargo.lock、crates/braid-protocol/**、packages/protocol-ts/**、docs/contracts/CHANGELOG.md、crates/braid-store/**、crates/braid-core/**、crates/braid-server/**、apps/desktop/**、apps/android/** 与 docs/STATUS.md！
- 零契约变更、零前端修改、零 SQLite 迁移、零新增 Cargo / npm 依赖。
- 严格对齐已实测核验的 OpenCode 2.5.1 ACP 线格式：initialize 声明 "elicitation": { "form": {} }，处理入站请求 "elicitation/create"（合并 <key> 与伴生 <key>_custom 为同一道允许“其他”的题目；oneOf 单选、items.anyOf 多选、boolean/number/string 自由输入），回写 { "action": "accept", "content": ... } 或 { "action": "cancel" }；mode="url" 安全返回 { "action": "decline" }；cancel/断连时自动清理回写 cancel 防止服务端卡死。
- Rust 常规测试不得依赖真实外部 CLI（使用 fake_agent / 假 opencode / fake_pi 离线全链路覆盖，真机冒烟测试标 #[ignore]）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 braid-acp mapper/fake_agent/generic/spike_replay、braid-provider-opencode 冷态命令与 3 题单选多选/_custom 往返、braid-provider-pi confirm/select/input/editor、cancel_requested 防死循环刹停、/compact 与 /reload 热重载测试），运行 pnpm check 全绿，写 docs/handoff/WP-91.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

### WP-92 用量统计页去报销化与订阅额度周期台账（工作区 `d:\proj\Braid-wp92`）

```text
你负责 Braid 项目的工作包 WP-92（用量统计页去报销化与订阅额度周期台账：1. 彻底移除所有「报销 / 报销凭证 / 报销截图模式 / 报销说明 / 启用订阅周期费用」文案与 UI，回归纯净的「用量统计与额度周期」；2. 兼容追加契约 v1.26，新增当前额度周期表与历史周期表，支持按订阅与账号录入每个额度周期的使用率百分比、总 Tokens 与额度成本 Tokens，配 SVG 环形使用率进度图、重置倒计时、原因徽章与分页筛选，并在录入弹窗提供一键「从本地日志填充 Token」与实时额度带入；3. 保留全局时间范围筛选、每日堆叠柱状图、模型/项目分布表与纯净的 Markdown/CSV 导出）。
当前工作区是该工作包专用的 git worktree，分支 wp/92-usage-quota-cycles，已基于最新本地 main，与 WP-89（Ubuntu Android）、WP-91（全 Agent 交互式问卷）100% 零文件冲突，与 WP-88 在全部业务目录零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-92-usage-quota-cycles.md。
2. 查看关键文件：
   - 协议与存储：docs/contracts/CHANGELOG.md、crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}、crates/braid-store/src/{lib.rs, subscriptions.rs}
   - 核心与命令：crates/braid-core/src/{usage_analytics.rs, core.rs}、apps/desktop/src-tauri/src/commands/{mod.rs, usage.rs}
   - 前端与双语：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/stores/usage-analytics.ts、apps/desktop/src/features/usage/{UsageDashboardView.tsx, SubscriptionDialog.tsx, usage-dashboard.css, UsageDashboardView.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 兼容追加契约 v1.26（预留 v1.25 给 WP-88！），执行 pnpm gen:types 同步 packages/protocol-ts 并登记 docs/contracts/CHANGELOG.md；零 SQLite 表结构迁移（周期记录持久化在现有 settings 表独立 key "usage_cycle_records"）、零新增 Cargo / npm 依赖。
- 严格保持向后兼容：严禁删除或重命名 UsageSubscription 既有字段（含 feeAmount、currency、manual*），仅在末尾追加带缺省值的可选字段（accountLabel、cycleShortLabel、customCycleHours）与 CustomHours 枚举变体；公共注册文件（ipc.rs、export-types.rs、CHANGELOG.md、core.rs、commands/mod.rs、lib/ipc/*、i18n/*）仅在 usage 区块或末尾做最小局部追加，避免与 WP-88 产生无谓冲突。
- 严禁修改 docs/STATUS.md、Cargo.toml、Cargo.lock、package.json、pnpm-lock.yaml、apps/desktop/src/styles/tokens.css、capabilities/main.json、crates/braid-server/**、crates/braid-acp/**、crates/braid-provider-*/**、apps/android/**、features/settings/**、features/composer/** 与 features/conversation/**。
- 安全与门禁：不读取任何外部 Agent 凭据文件；颜色只用 tokens.css token；彻底清零前端业务代码中的「报销 / reimburse / voucher」文案；严格通过 i18n.test.ts 与 a11y.test.tsx 全部门禁。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 protocol/store/core 离线单测、UsageDashboardView.test.tsx 全流程测试、至少 3 张 Edge 实机截图 docs/handoff/assets/wp92-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-92.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

### WP-93 会话区悬浮自动隐藏滚动条与 Providers 设置页高密度重构（工作区 `d:\proj\Braid-wp93`）

```text
你负责 Braid 项目的工作包 WP-93（纯前端体验与布局升级：1. 会话页右侧滚动条彻底隐藏原生 Windows 轨道与箭头，改为悬浮自动隐藏细滑块 ConversationScrollbar，默认静止不可见，仅在页面滚动时或鼠标移至右侧滚动条热区时优雅淡入，支持悬停加宽、指针捕获拖拽与轨道点击定位且与 WP-81 自动跟随完美联动；2. Providers 设置页重构为高密度三层导航：顶部环境标签栏「本机 / 各 SSH 主机 / + 添加主机」，选中 SSH 主机时顶部展示紧凑单行主机条；左侧 Agent 标签栏默认彻底隐藏未检测到（notInstalled 且无版本且无自定义路径覆写）的内置 Agent，仅展示已检测 Agent 与对应环境的自定义 ACP，底部保留极低存在感的默认折叠微入口以防配置非标准路径死路；右侧高密度详情面板展示状态/操作、单行元数据条、默认展开的多列可用模型网格与进程模式/启动参数配置）。
当前工作区是该工作包专用的 git worktree，分支 wp/93-scrollbar-and-providers-ui，已基于最新本地 main（含 WP-88），与 WP-89、WP-91、WP-92 零业务文件冲突，零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-93-scrollbar-and-providers-ui.md。
2. 查看关键文件：
   - 会话区：apps/desktop/src/features/conversation/{ConversationView.tsx, conversation.css, ConversationView.test.tsx}
   - 设置页：apps/desktop/src/features/settings/{ProvidersSection.tsx, SshHostsSection.tsx, CustomAcpSection.tsx, SettingsView.tsx, settings.css, SettingsView.test.tsx, CustomAcpSection.test.tsx}
   - 双语：apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}
3. 读完任务卡和相关文件后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界隔离：只修改 apps/desktop/src/features/conversation/**、apps/desktop/src/features/settings/**、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}（仅在文件末尾纯追加 WP-93 新词条，严禁触碰 usage.* 区块！）以及 docs/handoff/WP-93.md 和 docs/handoff/assets/wp93-*.png。
- 严禁修改 docs/STATUS.md、任何 Rust 文件（crates/**、apps/desktop/src-tauri/**）、Cargo.toml/Cargo.lock、package.json/pnpm-lock.yaml、packages/protocol-ts/**、docs/contracts/**、apps/desktop/src/styles/tokens.css、apps/desktop/src/features/usage/**、apps/desktop/src/stores/usage-analytics.ts、apps/desktop/src/lib/ipc/** 与 apps/android/**！
- 零契约变更、零新增依赖；颜色/动效严格复用 tokens.css token；必须严格通过 i18n.test.ts、a11y.test.tsx 与既有 WP-81 全部 17 条滚动测试零回归；切换已安装 Agent 的启用开关为关闭时保留其 version，避免手滑关掉后瞬间消失。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准（含 ConversationView.test.tsx 悬浮滚动条显隐/悬停/拖拽/无溢出测试、SettingsView.test.tsx 与 CustomAcpSection.test.tsx 环境标签/隐藏未检测/左右分栏与持久化测试、以及至少 4 张 Edge 实机截图 docs/handoff/assets/wp93-*.png），运行 pnpm check 全绿，写 docs/handoff/WP-93.md，最后告诉我分支名、验收结果摘要和遗留问题。
```

---

## v0.4.0-W3 原生 Android 客户端体验重构与核心缺陷修复（WP-94，联想 Y700 Termux 本地执行）

### WP-94 原生 Android 客户端体验重构与核心缺陷修复（Y700 工作区 `~/workspace/Braid` / 分支 `wp/94-android-overhaul`）

```text
你负责 Braid 项目的工作包 WP-94（原生 Android 客户端核心缺陷根治与体验重构，工作目录位于联想 Y700 Termux 的 ~/workspace/Braid，分支 wp/94-android-overhaul，零后端/零桌面端改动）。

开工前：
1. 阅读 AGENTS.md、docs/contracts/remote-gateway-v1.md 与 docs/tasks/WP-94-android-overhaul.md。
2. 对照桌面端参考实现（只读参考，严禁修改）：
   - apps/desktop/src/features/conversation/rows.ts（过程步骤默认聚合折叠与 agy 重复纯文本问卷去重）
   - apps/desktop/src/features/conversation/QuestionCard.tsx（交互式问卷单选/多选/其他/密码/锁定交互）
   - crates/braid-protocol/src/{events.rs, ipc.rs} 与 crates/braid-server/src/http.rs（确认 QuestionRequested/QuestionResolved/PendingQuestion 精确 JSON 线格式及 /events 分页 lastSeq 语义）
3. 查看 Android 现有关键源码：
   - apps/android/app/src/main/java/com/braid/android/domain/{GatewayRepository.kt, TranscriptReducer.kt}
   - apps/android/app/src/main/java/com/braid/android/data/protocol/{TaskEvents.kt, GatewayApiModels.kt}
   - apps/android/app/src/main/java/com/braid/android/data/network/{GatewayClient.kt, HttpGatewayClient.kt}
   - apps/android/app/src/main/java/com/braid/android/data/mock/MockGatewayClient.kt
   - apps/android/app/src/main/java/com/braid/android/ui/{BraidApp.kt, BraidViewModel.kt}
   - apps/android/app/src/main/java/com/braid/android/ui/screens/{ConversationScreen.kt, TaskListScreen.kt, ApprovalsScreen.kt, NewTaskSheet.kt, DiffScreen.kt, SettingsScreen.kt}
   - apps/android/app/src/main/java/com/braid/android/ui/components/MarkdownText.kt
4. 读完任务卡和源码后，不要先输出复述文本等待，直接按 P0 → P1 顺序连续推进编码、单元测试与 Debug APK 构建。

规则：
- 严格文件边界：只修改/新增 apps/android/** 与 docs/handoff/WP-94.md；严禁触碰仓库内任何其他文件（crates/**、apps/desktop/**、packages/**、根 Cargo.toml/package.json、docs/STATUS.md、docs/contracts/**）！
- 零 GMS 强依赖、零凭据泄露；严禁把 *.apk、local.properties、build/ 或未格式化孤立 JSON 提交进 git。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支（wp/94-android-overhaul）提交。
- 在 Y700 Termux 编译测试时必须显式设置环境变量与原生 ARM64 aapt2 覆写：
  export JAVA_HOME=/data/data/com.termux/files/usr/lib/jvm/java-21-openjdk
  export ANDROID_HOME="$HOME/android-sdk"
  cd apps/android && ./gradlew --no-daemon testDebugUnitTest assembleDebug -Pandroid.aapt2FromMavenOverride=/data/data/com.termux/files/usr/bin/aapt2
- 构建成功后，将产物复制到 ~/storage/downloads/Braid-debug-wp94.apk 方便直接点击安装验收，并核实 git status 干净，写 docs/handoff/WP-94.md，最后汇报分支名、全部单测结果、APK 路径大小与验收摘要。

核心优先级清单：
1. P0-1 零丢数分页与增量归约：修复 GatewayRepository.catchUpTaskEvents 误用 page.lastSeq 覆盖分页游标（改为严格推进到 maxFetched，页大小提至 1000，增加单飞并发保护与首次加载态，消除 BraidApp 重复 openTask）；实现 TranscriptReducer O(K) 增量追加快路径、TurnCompleted 生成 TurnFooter 并收口未完成消息/思考/工具、历史已结束任务绝不再转圈显示“生成中…”；补 2350 事件固定 page.lastSeq=2350 多页回归测试。
2. P0-2 过程步骤默认折叠：移植桌面端 rows.ts 落地 domain/ConversationRows.kt + 三档会话信息密度（默认 COMPACT 精简，持久化进设置页），连续的思考/工具/改动/已处理审批聚合成单行默认折叠的 ActivityGroupRow（失败工具仅标红提示、不再默认展开炸屏），展开后子步骤也保持单行按需点开。
3. P0-3 交互式问卷全链路：补齐 QuestionRequested/QuestionResolved/PendingQuestion 线模型与 /api/v1/questions/pending、/respond 路由（旧版 501 降级）、同 itemId BlockingRpc 覆盖 PromptReply 去重、QuestionCard 交互组件（单选/多选/其他/密码/已答锁定）与待答 PromptReply 禁图防损提示，并升级 ApprovalsScreen 为合并角标的“审批与问卷”统一待办收件箱。
4. P1 体验与平板大屏重构：MarkdownText 支持 GFM 表格/链接/删除线/分隔线/H1-H6/嵌套列表/代码块一键复制；用户图片附件真实 Base64 缩略图与点击看大图；LazyColumn 尾部哨兵精准滚底、消息复制、Composer 内嵌模型/档位胶囊与明显停止按钮；BraidApp 在宽屏（>= 720dp，覆盖 Y700 横屏）启用 NavigationRail + 列表/会话双栏布局；TaskList 隐藏原始 26 位 sshHostId ULID、支持下拉刷新/分组折叠/任务操作菜单/全文检索；NewTaskSheet 按工作区主机过滤 Agent 并重置分支草稿；DiffScreen 改为共享横向滚动并加行号槽；中英文 strings.xml 同步补齐。
```

---

## v0.4.1-W1 全面审阅缺陷与体验收口（WP-95 / WP-96 / WP-97，三路零冲突并行）

> 已基于本地最新 `main` 创建三路专用 git worktree，彼此在业务代码文件 100% 零交集，可同时在 Braid 中混用不同 Agent 并行推进，全部验收合入后再统一推送。

### WP-95 核心缺陷修复、Agent 产物安全预览与设置/用量收口（工作区 `d:\proj\Braid-wp95`）

```text
你负责 Braid 项目的工作包 WP-95（核心缺陷 B2/B3/B4、受控 Agent 产物目录只读安全预览、以及设置项校验/运行期日志清理/UI 收口）。
当前工作区是该工作包专用的 git worktree，分支 wp/95-core-fixes-artifacts-settings，与 WP-96、WP-97 在全部业务代码文件 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）与 docs/tasks/WP-95-core-fixes-artifacts-settings.md。
2. 查看关键源码：
   - 后端安全与核心：crates/braid-core/src/{support.rs, diff.rs, workspace.rs, session.rs, core.rs, lifecycle.rs}、crates/braid-store/src/settings.rs、apps/desktop/src-tauri/src/{state.rs, commands/settings.rs}
   - 前端业务域：apps/desktop/src/stores/settings.ts、apps/desktop/src/features/changes/{ReviewView.tsx, ChangesPanel.tsx, FilesPanel.tsx}、apps/desktop/src/features/artifacts/{artifacts.ts, ArtifactsPanel.tsx}、apps/desktop/src/features/usage/**、apps/desktop/src/features/settings/{GeneralSection.tsx, ProvidersSection.tsx, SshHostsSection.tsx, SettingsNav.tsx, SettingsView.tsx}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 如需暴露 BRAID_WORKTREE_DIR 环境变量覆盖状态，由本包独占兼容追加契约 v1.28（同步执行 pnpm gen:types 与更新 docs/contracts/CHANGELOG.md）；严禁破坏性变更，零 SQLite 迁移，零新增 Cargo/npm 依赖。
- 严格遵守文件边界：只修改 Rust 后端（braid-core/braid-store/braid-protocol/src-tauri）、lib/ipc、stores/settings.ts、features/{changes,artifacts,usage,settings}/** 与 i18n 本包对应分区；严禁修改 docs/STATUS.md、docs/02-architecture.md、docs/03-ui-design.md、apps/desktop/src/app/**、stores/ui.ts、styles/**、components/ui/**、features/{approvals,sidebar,conversation,composer,board,compare,schedules,terminal}/** 与 i18n/a11y.test.tsx。
- 安全红线：受控产物只读白名单仅放行 ~/.gemini/antigravity-cli/brain/ 与 ~/.claude/plans/ 下的常规文档与图片，显式拒绝 .system_generated、隐藏文件、symlink 逃逸及任何凭据/密钥文件，绝不放宽写/回滚路径校验。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准并补充 Rust 与 Vitest 单测，运行 pnpm check 全绿，写 docs/handoff/WP-95.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-96 壳层命名入口去重、问卷收件箱连通与信息表达统一（工作区 `d:\proj\Braid-wp96`）

```text
你负责 Braid 项目的工作包 WP-96（纯前端壳层与交互收口：修复 B1 审批收件箱漏接 questions store 与双锚点定位、主侧栏与标题栏菜单去重、RightPanelTabs 与看板全面 i18n、消除重复休眠提示、对比任务侧栏 Agent 标识、NewTaskView 空状态快捷入口、BranchPicker 键盘无障碍与宽视图窄窗自动收起侧栏）。
当前工作区是该工作包专用的 git worktree，分支 wp/96-shell-ux-and-info-polish，零契约变更、零 Rust 改动、零新增依赖，与 WP-95、WP-97 在全部业务代码文件 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-96-shell-ux-and-info-polish.md。
2. 查看关键源码：
   - 壳层与收件箱：apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx, RightPanelTabs.tsx, commands.ts}、apps/desktop/src/stores/ui.ts、apps/desktop/src/features/approvals/{ApprovalBadge.tsx, ApprovalInbox.tsx}
   - 侧栏/会话/输入框/看板：apps/desktop/src/features/sidebar/{Sidebar.tsx, TaskRow.tsx}、apps/desktop/src/features/conversation/ConversationView.tsx、apps/desktop/src/features/composer/{Composer.tsx, NewTaskView.tsx, BranchPicker.tsx}、apps/desktop/src/features/board/{BoardView.tsx, board.css}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改 apps/desktop/src/app/**、App.test.tsx、stores/ui.ts、features/{approvals,sidebar,conversation,composer,board}/**、i18n/{zh-CN,en,search-keywords}.ts 本包专属分区与 i18n/a11y.test.tsx；任何新增的壳层样式写入 apps/desktop/src/app/app-shell-polish.css，严禁修改 apps/desktop/src/styles/**！
- 严禁修改 docs/STATUS.md、docs/02-architecture.md、docs/03-ui-design.md、任何 Rust/协议/依赖文件、lib/ipc/**、stores/settings.ts、components/ui/** 与 features/{changes,artifacts,usage,settings,compare,schedules,terminal}/**。
- 颜色严格使用 tokens.css token；严禁破坏 WP-81 会话滚动与 WP-93 悬浮滚动条逻辑；严格通过 i18n.test.ts 与 a11y.test.tsx。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准并更新/新增 Vitest 单测，运行 pnpm check 全绿，写 docs/handoff/WP-96.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-97 设计系统 Token、对比度修正、公共组件收敛与文档同步（工作区 `d:\proj\Braid-wp97`）

```text
你负责 Braid 项目的工作包 WP-97（设计系统收敛与权威文档同步：补齐 tokens.css 字号/控件高度/胶囊圆角 token、修正深浅双主题 --text-tertiary 与浅色审批胶囊对比度达标 WCAG AA >= 4.5:1、完善 prefers-reduced-motion 与 shell.css 断点、抽离共享 SecondarySidebar 与 Dialog size/Footer、替换 Compare 与 Schedules 原生 select、补齐 TerminalPanel 与 CompareColumn 键盘无障碍、并同步更新 docs/03-ui-design.md 与 docs/02-architecture.md Settings 清单）。
当前工作区是该工作包专用的 git worktree，分支 wp/97-design-system-and-docs，零契约变更、零 Rust 改动、零新增依赖，与 WP-95、WP-96 在全部业务代码文件 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/02-architecture.md 与 docs/tasks/WP-97-design-system-and-docs.md。
2. 查看关键源码：
   - 样式与组件库：apps/desktop/src/styles/{tokens.css, global.css, shell.css}、apps/desktop/src/components/ui/{overlays.tsx, controls.tsx, index.ts}
   - 业务模块：apps/desktop/src/features/compare/**、apps/desktop/src/features/schedules/**、apps/desktop/src/features/terminal/**
   - 架构核对（只读）：crates/braid-protocol/src/ipc.rs（核对完整 23 个 Settings 字段）
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改 apps/desktop/src/styles/**、apps/desktop/src/components/ui/**、apps/desktop/src/features/{compare,schedules,terminal}/**、i18n/{zh-CN,en}.ts 本包专属分区（如需）、docs/03-ui-design.md、docs/02-architecture.md 与 docs/handoff/WP-97.md。
- 严禁修改 docs/STATUS.md、任何 Rust/协议/依赖文件、lib/ipc/**、stores/**、app/**、App.test.tsx、i18n/a11y.test.tsx 与 features/{changes,artifacts,usage,settings,approvals,sidebar,conversation,composer,board}/**。
- Dialog 新增的 size 与 DialogFooter 必须 100% 向后兼容既有弹窗调用方；所有对比度修正需在 handoff 中附精确色值与对比度计算结果。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后逐条自测验收标准并补充 Vitest 单测，运行 pnpm check 全绿，写 docs/handoff/WP-97.md，最后汇报分支名、验收结果摘要和遗留问题。
```

---

## v0.5.0-W1 轻量 CLI/MCP 编排与高频体验四路并行（WP-98 / WP-99 / WP-100 / WP-101）

> 已基于最新 `main`（`v0.4.0` 正式版后）创建四路专用 git worktree，四包在全部业务源码文件 100% 零交集，可同时在 Braid 中混用不同 Agent 并行推进；Wave 1 全部合入后再开启 Wave 2（WP-102 Worktree 钩子/GitHub CI 回喂、WP-103 语音输入）。

### WP-98 会话内 `Ctrl+F` 搜索（工作区 `d:\proj\Braid-wp98`）

```text
你负责 Braid 项目的工作包 WP-98（纯前端：会话内自研 Ctrl+F 查找条，替代 WebView2 原生页内查找，支持穿透虚拟列表全量搜索已加载消息、自动展开命中的折叠步骤组、i / N 计数、Enter/Shift+Enter 跳转、Esc 关闭、大小写敏感切换与高亮）。
当前工作区是该工作包专用的 git worktree，分支 wp/98-conversation-find，零契约变更、零 Rust 改动、零新增依赖，与 WP-99、WP-100、WP-101 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-98-conversation-find.md。
2. 查看关键源码：apps/desktop/src/features/conversation/{ConversationView.tsx, rows.ts, ConversationScrollbar.tsx, conversation.css, ConversationView.test.tsx}。
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 apps/desktop/src/features/conversation/**、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 conversation.* 分区）与 docs/handoff/WP-98.md。
- 严禁修改 docs/STATUS.md、docs/02-architecture.md、docs/03-ui-design.md、docs/05-roadmap.md、任何 Rust/协议/依赖文件、app/**、stores/**、styles/**、components/**、lib/ipc/** 与其他 feature 目录。
- 严禁破坏既有 WP-81 滚动跟随/恢复逻辑与 WP-93 悬浮滚动条；严格复用 tokens.css 变量；保证 i18n.test.ts、a11y.test.tsx 与既有会话单测全部零回归。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 find.test.ts 与 ConversationView.test.tsx 完整单测，运行 pnpm check 全绿，写 docs/handoff/WP-98.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-99 轻量 `braid` CLI 与本地 MCP 编排服务（工作区 `d:\proj\Braid-wp99`）

```text
你负责 Braid 项目的工作包 WP-99（复用 braid-server 实现仅限 127.0.0.1 回环来源的本机受控令牌、新增 braid 二进制提供 CLI 子命令与标准 JSON-RPC 2.0 stdio MCP Server 暴露 9 个编排工具、并在设置页 RemoteGatewaySection 增加本机 MCP 开关、令牌轮换与一键复制 Antigravity/Claude/Codex 配置片段）。
当前工作区是该工作包专用的 git worktree，分支 wp/99-braid-cli-mcp，兼容追加契约 v1.29（零 SQLite 迁移、零新增外部依赖，可引用根 Cargo.toml 已锁定的 reqwest.workspace = true），与 WP-98、WP-100、WP-101 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/contracts/remote-gateway-v1.md 与 docs/tasks/WP-99-braid-cli-mcp.md。
2. 查看关键源码：
   - 服务端与桥接：crates/braid-server/{Cargo.toml, src/lib.rs, src/auth.rs, src/config.rs, src/http.rs, src/runtime.rs, src/state_store.rs, tests/gateway_e2e.rs}、apps/desktop/src-tauri/src/{state.rs, commands/gateway.rs, commands/mod.rs}
   - 协议与设置页：crates/braid-protocol/src/{ipc.rs, bin/export-types.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/settings/{RemoteGatewaySection.tsx, RemoteGatewaySection.test.tsx, settings.css}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改 crates/braid-server/**、crates/braid-protocol/**、packages/protocol-ts/**（执行 pnpm gen:types）、docs/contracts/CHANGELOG.md、apps/desktop/src-tauri/src/{state.rs, commands/gateway.rs, commands/mod.rs}、apps/desktop/src/lib/ipc/**、apps/desktop/src/features/settings/{RemoteGatewaySection.tsx, RemoteGatewaySection.test.tsx, settings.css}、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}（仅 settings.remote.* 分区）与 docs/handoff/WP-99.md。
- 严禁修改根 Cargo.toml / Cargo.lock / package.json / pnpm-lock.yaml、docs/STATUS.md、docs/02-05 文档、crates/braid-{core,store,acp,provider-*}/**、apps/desktop/src/{app,stores,styles,components}/** 与其他 feature 目录。
- 安全红线：本机 MCP 令牌仅接受 IpAddr::is_loopback() 来源（非回环 IP 必返 401）；严禁在 LocalMcpStatus、前端配置片段、日志或 diagnostics_export 暴露任何令牌明文；braid mcp 的 stdout 只能输出纯净 JSON-RPC 2.0 行（日志全部走 stderr）。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 braid-server 端到端 MCP/CLI 与非回环拒绝测试及 RemoteGatewaySection.test.tsx 测试，运行 pnpm check 全绿，写 docs/handoff/WP-99.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-100 Diff 与文件行内评论一键回传（工作区 `d:\proj\Braid-wp100`）

```text
你负责 Braid 项目的工作包 WP-100（纯前端：在 DiffViewer、CodeViewer、ChangesPanel、ReviewView 与 FilesPanel 支持按行或选区添加行内审阅批注，新增按任务隔离的 stores/review-comments.ts，并在 Composer 上方以 ReviewCommentsTray 紧凑汇总，支持编辑/删除/清空及一键结构化回传给 Agent 返工）。
当前工作区是该工作包专用的 git worktree，分支 wp/100-inline-review-comments，零契约变更、零 Rust 改动、零新增依赖，与 WP-98、WP-99、WP-101 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-100-inline-review-comments.md。
2. 查看关键源码：
   - 代码视图：apps/desktop/src/components/code/{DiffViewer.tsx, CodeViewer.tsx, code.css, code.test.tsx}
   - 审阅与文件：apps/desktop/src/features/changes/{ChangesPanel.tsx, FilesPanel.tsx, ReviewView.tsx, changes.css, panels.test.tsx, review/ReviewFileTree.tsx, review/review.css, review/review.test.tsx}
   - 输入框：apps/desktop/src/features/composer/{Composer.tsx, composer.css, composer.test.tsx}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 apps/desktop/src/stores/review-comments{.ts,.test.ts}、apps/desktop/src/components/code/**、apps/desktop/src/features/changes/**、apps/desktop/src/features/composer/{ReviewCommentsTray.tsx, Composer.tsx, composer.css, composer.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 changes.* 与 composer.* 分区）与 docs/handoff/WP-100.md。
- 严禁修改 docs/STATUS.md、docs/02-05 文档、任何 Rust/协议/依赖文件、app/**、styles/**、components/ui/**、lib/ipc/**、features/composer/{NewTaskView.tsx, BranchPicker.tsx} 与其他 feature 目录。
- 保持 DiffViewer/CodeViewer 原有 props 100% 向后兼容且万行 Diff 性能测试仍 < 500ms；颜色字号严格使用 tokens.css token。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 review-comments.test.ts、code.test.tsx、panels.test.tsx、review.test.tsx 与 composer.test.tsx 完整测试，运行 pnpm check 全绿，写 docs/handoff/WP-100.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-101 右侧面板内置轻量浏览器预览（工作区 `d:\proj\Braid-wp101`）

```text
你负责 Braid 项目的工作包 WP-101（纯前端：在右面板新增「预览 / Preview」标签页 PreviewPanel，支持安全地址栏协议白名单、前进/后退/刷新、桌面/平板/手机/自适应四档视口预设、自动从当前任务 transcript 提取 localhost/127.0.0.1 服务地址快捷芯片、按任务/项目记忆 URL 及防嵌入站点一键外部浏览器打开降级）。
当前工作区是该工作包专用的 git worktree，分支 wp/101-embedded-browser-preview，零契约变更、零 Rust 改动、零新增依赖，与 WP-98、WP-99、WP-100 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-101-embedded-browser-preview.md。
2. 查看关键源码：apps/desktop/src/stores/ui.ts、apps/desktop/src/app/{RightPanelTabs.tsx, RightPanelTabs.test.tsx, AppShell.tsx, commands.ts}、apps/desktop/src/App.test.tsx、apps/desktop/src/i18n/a11y.test.tsx。
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 apps/desktop/src/features/preview/**、apps/desktop/src/stores/ui.ts、apps/desktop/src/app/{RightPanelTabs.tsx, RightPanelTabs.test.tsx, AppShell.tsx, commands.ts}、apps/desktop/src/App.test.tsx、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}（仅 rightPanel.tab.preview 与 preview.* 分区）、apps/desktop/src/i18n/a11y.test.tsx 与 docs/handoff/WP-101.md。
- 严禁修改 docs/STATUS.md、docs/02-05 文档、任何 Rust/协议/依赖文件、styles/**、components/**、lib/ipc/** 与其他 feature 目录。
- 安全红线：normalizePreviewUrl 必须严格拒绝 javascript:/file:/data:/blob:/vbscript:/tauri:/asset: 等协议，iframe 设置安全 sandbox 与 referrerPolicy="no-referrer"；严格复用 tokens.css 变量。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 preview.test.tsx 并同步 RightPanelTabs.test.tsx / App.test.tsx / a11y.test.tsx，运行 pnpm check 全绿，写 docs/handoff/WP-101.md，最后汇报分支名、验收结果摘要和遗留问题。
```

---

## v0.5.0-W2 工程闭环、语音输入与国产 ACP 预设三路并行（WP-102 / WP-103 / WP-104）

> 已基于 `main`（Wave 1 合入后）创建三路专用 git worktree，三包在全部业务源码文件 100% 零交集（仅 WP-102 与 WP-103 在协议/命令/IPC/i18n 公共注册点做末尾追加，WP-104 零契约变更），可同时在 Braid 中并行推进。

### WP-102 Worktree 钩子、`braid.json` 脚本与 GitHub CI/PR 一键回喂（工作区 `d:\proj\Braid-wp102`）

```text
你负责 Braid 项目的工作包 WP-102（Worktree 自动拷贝 copyFiles、braid.json 项目脚本 setup/dev/check 与 WP-101 预览联动、以及基于本机 git+gh 的 GitHub PR/CI 状态展示、失败日志一键回喂 Agent 修复和显式人工确认 Push/Create PR）。
当前工作区是该工作包专用的 git worktree，分支 wp/102-worktree-hooks-and-github-ci，兼容追加契约 v1.30（新增独立协议模块 crates/braid-protocol/src/project_hooks.rs，零 SQLite 迁移、零新增外部依赖），与 WP-103、WP-104 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/handoff/WP-101.md 与 docs/tasks/WP-102-worktree-hooks-and-github-ci.md。
2. 查看关键源码：
   - Rust：crates/braid-git/src/{git.rs, worktree.rs}、crates/braid-core/src/{worktree.rs, core.rs, lib.rs}、apps/desktop/src-tauri/src/commands/{worktree.rs, mod.rs}
   - 协议与前端：crates/braid-protocol/src/{lib.rs, bin/export-types.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/changes/{ChangesPanel.tsx, WorktreeBar.tsx, worktree.css, changes.css}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 crates/braid-protocol/src/{project_hooks.rs, lib.rs, bin/export-types.rs}、packages/protocol-ts/**（执行 pnpm gen:types）、docs/contracts/CHANGELOG.md、crates/braid-git/**、crates/braid-core/src/{project_config.rs, github.rs, worktree.rs, core.rs, lib.rs}、apps/desktop/src-tauri/src/commands/{worktree.rs, github.rs, mod.rs}、apps/desktop/src/lib/ipc/**、apps/desktop/src/features/changes/**、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 changes.*/projectHooks.*/github.* 分区）与 docs/handoff/WP-102.md。
- 严禁修改根 Cargo.toml / Cargo.lock / package.json / pnpm-lock.yaml、docs/STATUS.md、docs/02-05 文档、crates/braid-{store,acp,provider-*,server}/**、crates/braid-core/src/voice.rs、src-tauri/src/state.rs、commands/voice.rs 与 features/{composer,settings,sidebar,conversation,preview,board,compare,schedules,terminal,usage,approvals,artifacts}/**。
- 安全红线：worktree.copyFiles 严禁绝对路径/.. /.git/symlink 逃逸且单文件 <= 10 MiB；新建 worktree 时严禁未经用户确认静默执行 scripts.setup；Push 与 Create PR 必须经过显式人工确认弹窗后才执行；所有外部命令走参数数组严禁拼 shell 字符串。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 Rust 与 Vitest 完整单测（含中文/空格路径与假 gh 降级测试），运行 pnpm check 全绿，写 docs/handoff/WP-102.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-103 语音输入双引擎（工作区 `d:\proj\Braid-wp103`）

```text
你负责 Braid 项目的工作包 WP-103（在 Composer 与 NewTaskView 新增麦克风录音、实时波形与 16 kHz 单声道 WAV 编码，并实现 Rust 侧「OpenAI 兼容 /v1/audio/transcriptions 接口 + 可选本机离线 whisper-cli」双引擎转录与 GeneralSection 下的语音设置区块）。
当前工作区是该工作包专用的 git worktree，分支 wp/103-voice-input，兼容追加契约 v1.31（新增独立协议模块 crates/braid-protocol/src/voice.rs，复用 settings KV 表存 voice_config，零 SQLite 迁移、零新增外部依赖，复用 braid-core 已锁定的 reqwest），与 WP-102、WP-104 业务源码 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-103-voice-input.md。
2. 查看关键源码：
   - Rust：crates/braid-store/src/{custom_acp.rs, lib.rs}、crates/braid-core/{Cargo.toml, src/lib.rs}、apps/desktop/src-tauri/src/commands/mod.rs
   - 协议与前端：crates/braid-protocol/src/{lib.rs, bin/export-types.rs}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/composer/{Composer.tsx, NewTaskView.tsx, composer.css, composer.test.tsx}、apps/desktop/src/features/settings/GeneralSection.tsx
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 crates/braid-protocol/src/{voice.rs, lib.rs, bin/export-types.rs}、packages/protocol-ts/**（执行 pnpm gen:types）、docs/contracts/CHANGELOG.md、crates/braid-store/src/{voice.rs, lib.rs}、crates/braid-core/src/{voice.rs, lib.rs}、apps/desktop/src-tauri/src/commands/{voice.rs, mod.rs}、apps/desktop/src/lib/ipc/**、apps/desktop/src/features/composer/{voice-recorder.ts, voice-recorder.test.ts, VoiceInputButton.tsx, Composer.tsx, NewTaskView.tsx, composer.css, composer.test.tsx}、apps/desktop/src/features/settings/{GeneralSection.tsx, VoiceSettingsSection.tsx, VoiceSettingsSection.test.tsx, voice-settings.css}、apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}（仅 voice.* 与 settings.voice.* 分区）与 docs/handoff/WP-103.md。
- 严禁修改根 Cargo.toml / Cargo.lock / package.json / pnpm-lock.yaml、docs/STATUS.md、docs/02-05 文档、crates/braid-protocol/src/ipc.rs（Settings 结构体不改）、crates/braid-{git,acp,provider-*,server}/**、crates/braid-core/src/{core.rs, worktree.rs}、src-tauri/src/state.rs、features/settings/{ProvidersSection.tsx, CustomAcpSection.*, provider-meta.ts, SettingsView.test.tsx, settings.css} 与其他 feature 目录。
- 安全红线：API Key 仅在运行时从用户指定的环境变量读取，严禁落盘明文密钥、严禁在 IPC/日志/错误信息回显密钥；WAV 校验魔数且 <= 25 MiB；whisper-cli 临时音频文件必须用 RAII Drop 守卫无条件清理且 Windows 设置 CREATE_NO_WINDOW。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 braid-store / braid-core 回环模拟与桩脚本测试、voice-recorder.test.ts、composer.test.tsx 与 VoiceSettingsSection.test.tsx，运行 pnpm check 全绿，写 docs/handoff/WP-103.md，最后汇报分支名、验收结果摘要和遗留问题。
```

### WP-104 通用 ACP 预设底座与 Kimi Code / MiniMax Code 一等支持（工作区 `d:\proj\Braid-wp104`）

```text
你负责 Braid 项目的工作包 WP-104（升级 crates/braid-acp 通用层走现代 configOptions 模型/模式/思考强度配置与 Windows .cmd shim 安全解包，新增数据驱动 PresetAcpFlavor 抽象，注册 Kimi Code [kimi acp] 与 MiniMax Code [mcode acp] 为一等内置 Provider，并在自定义 ACP 弹窗补充一键快捷模板）。
当前工作区是该工作包专用的 git worktree，分支 wp/104-acp-presets-kimi-minimax，零契约变更、零 SQLite 迁移、零新增外部依赖，与 WP-102、WP-103 在全部业务源码文件 100% 零交集。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 5 节）、docs/03-ui-design.md 与 docs/tasks/WP-104-acp-presets-kimi-minimax.md。
2. 查看关键源码：
   - Rust：crates/braid-acp/src/{generic.rs, pool.rs, provider.rs, lib.rs}、crates/braid-provider-opencode/src/{probe.rs, launch.rs}（只读参考 Windows .cmd shim 解包）、apps/desktop/src-tauri/src/state.rs
   - 前端：apps/desktop/src/styles/{tokens.css, ui.css}、apps/desktop/src/features/settings/{provider-meta.ts, ProvidersSection.tsx, CustomAcpSection.tsx, CustomAcpSection.test.tsx, SettingsView.test.tsx}、apps/desktop/src/features/sidebar/{TaskRow.tsx, TaskRow.test.tsx}
3. 读完任务卡和相关源码后，不要先输出复述文本等待，直接通过工具开始修改代码连续推进实现。

规则：
- 严格文件边界：只修改/新增 crates/braid-acp/src/{presets.rs, generic.rs, lib.rs}、apps/desktop/src-tauri/src/state.rs、apps/desktop/src/styles/{tokens.css, ui.css}、apps/desktop/src/features/settings/{provider-meta.ts, ProvidersSection.tsx, CustomAcpSection.tsx, CustomAcpSection.test.tsx, SettingsView.test.tsx, acp-presets.css}、apps/desktop/src/features/sidebar/{TaskRow.tsx, TaskRow.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 settings.providers.guide.{kimi*,minimax*} 与 settings.customAcp.presets.* 分区）与 docs/handoff/WP-104.md。
- 严禁修改根 Cargo.toml / Cargo.lock / package.json / pnpm-lock.yaml、docs/STATUS.md、docs/02-05 文档、crates/braid-{protocol,core,store,git,server,provider-*}/**、packages/protocol-ts/**、docs/contracts/**、src-tauri/src/commands/**、apps/desktop/src/lib/ipc/**、features/settings/{GeneralSection.tsx, VoiceSettingsSection.*, RemoteGatewaySection.*, settings.css} 与其他 feature 目录。
- 安全红线：严禁读取任何外部 Agent 凭据文件；state.rs 诊断导出仅保留脱敏摘要（kimiConfigSummary / minimaxConfigSummary），绝不输出 env 键值；未检测到 kimi/mcode 时复用 WP-93 默认隐藏机制不污染设置页；真机测试必须标 #[ignore]。
- 不要执行 git tag、不要推送远端、不要合并 main；按阶段在本分支提交。
- 完成后补充 braid-acp 协议/预设/shim 单测、state.rs 注册/热重载/脱敏单测、TaskRow.test.tsx、CustomAcpSection.test.tsx 与 SettingsView.test.tsx，运行 pnpm check 全绿，写 docs/handoff/WP-104.md，最后汇报分支名、验收结果摘要和遗留问题。
```

---

## v0.6.0-W1 精细化打磨第一轮四路并行（WP-105 / WP-106 / WP-107 / WP-108）

> 四个专用 Ubuntu worktree 已就绪，且工作区内已有前序会话起草的未提交实现代码。以下提示词均为「接手核验、补齐缺口与收尾交付」版本；合并时建议按 `WP-106` → `WP-105` → `WP-107` → `WP-108` 顺序合入（先合零契约变更，再依次处理 `v1.34` 与 `v1.35`）。

### WP-105 运行中追加指令（工作区 `/home/chentao/projects/Braid-wp105`）

```text
你负责接手并完成 Braid 项目的工作包 WP-105（运行中追加指令 / Native Steering：契约兼容追加 v1.34，新增 task_steering_turn、task_steer 与 TaskEvent::TurnSteered，接入 Codex turn/steer、Pi steer 与 ACP _session/steering [Kimi/OpenCode]，并在 Composer/PromptEditor 与 transcript 中提供本轮追加交互）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp105），分支 wp/105-steering。

注意：本工作区已有前序会话写好但未提交、未验证的初版代码（约 27 个文件），请不要直接推倒重来，也不要自动派生子代理。请先核查现有 git diff 与源码，再逐项补齐缺失部分并完成交付。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-105-steering.md。
2. 运行 git status 与 git diff --stat 摸清当前未提交改动，重点审查协议、braid-core 状态校验、Codex/Pi/ACP 适配器与前端 Composer/PromptEditor/transcript 实现。

重点核验与待补项：
- 严格对照 WP-105 验收标准，检查过期 turn_id、审批/问卷阻塞、附件/斜杠命令禁用、失败保留输入、绝不将失败或过期追加降级为新建轮次。
- 检查并补齐缺失的自动化测试：
  1) crates/braid-core 离线测试（覆盖有效追加、过期 turn_id、审批/问卷阻塞与不支持 Provider 拒绝）；
  2) crates/braid-protocol 的 TurnSteered 序列化单测，并确认 pnpm --filter @braid/protocol-ts check:types 无漂移；
  3) apps/desktop/src/features/composer/composer.test.tsx（与 transcript 单测）覆盖本轮追加按钮、Ctrl+Enter、Enter 仍走排队、阻塞/附件禁用、失败保底与 turnSteered 展示。
- 严格守住文件边界：不改 crates/braid-acp/src/presets.rs（WP-108），不改 stores/queue*.ts（WP-107），不改 docs/STATUS.md。
- 不要推送远端、不要合并 main、不要打 tag。
- 全部修复并补测后运行完整 pnpm check 全绿，编写 docs/handoff/WP-105.md（注明各 CLI 版本限制与未真机验证部分），在本分支提交后向我汇报分支名、验收摘要与遗留问题。
```

### WP-106 运行时配置真实生效状态与能力反馈（工作区 `/home/chentao/projects/Braid-wp106`）

```text
你负责接手并完成 Braid 项目的工作包 WP-106（运行时配置真实生效状态与能力反馈：修复 Claude Code set_max_thinking_tokens/set_model 拒绝或超时时静默报告成功的问题，完善 agy/OpenCode 配置失败与降级反馈，并在右侧 InfoPanel 清晰展示可核实的生效配置、偏好/未验证标注与降级告警）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp106），分支 wp/106-effective-config，零契约变更、零 SQLite 迁移。

注意：本工作区已有前序会话写好但未提交、未验证的初版代码（约 13 个文件，含 configNotice.ts 与部分单测），请不要直接推倒重来，也不要自动派生子代理。请先审查现有 git diff，修复问题、补齐边缘用例并完成交付。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-106-effective-config.md。
2. 运行 git status 与 git diff 审查 Claude/agy/OpenCode Provider 改动、InfoPanel.tsx、configNotice.ts、changes.css 与 panels.test.tsx。

重点核验与待补项：
- 确认 Claude 控制请求拒绝/超时绝不覆写本地生效值、模型切换以 CLI 确认结果为准；核对 agy/OpenCode 配置拒绝与降级 Notice 可被前端准确解析。
- 确认 InfoPanel 诚实区分「已确认」「偏好/未验证」与「降级告警」，不硬编码猜测能力；检查 changes.css 全部颜色/尺寸走 styles/tokens.css，configNotice.ts 与组件无硬编码中文（过 i18n.test.ts、tokens.test.ts、a11y.test.tsx）。
- 核对 crates/braid-provider-claude/Cargo.toml 中 dev-dependencies 的 tokio test-util 调整是否引起 Cargo.lock 变动（若无需改动 lockfile 则保持零 lockfile 变更，并在 handoff 写明）。
- 严禁修改 braid-protocol、packages/protocol-ts、braid-core、braid-acp、docs/STATUS.md。
- 不要推送远端、不要合并 main、不要打 tag。
- 运行完整 pnpm check 全绿，编写 docs/handoff/WP-106.md，在本分支提交后向我汇报分支名、验收摘要与遗留问题。
```

### WP-107 消息队列持久化、快捷编辑与发送确认状态（工作区 `/home/chentao/projects/Braid-wp107`）

```text
你负责接手并完成 Braid 项目的工作包 WP-107（纯前端消息队列增强：新增 stores/queue-storage.ts 实现按任务持久化与安全恢复，严禁重启或丢失回执后自动重发，在队列 UI 区分等待/发送中/失败/需确认 4 种状态并支持恢复与放弃，支持 Alt+↑ 快速编辑最近排队消息）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp107），分支 wp/107-queue，零契约变更、零 Rust 改动、零新增依赖。

注意：本工作区已有前序会话写好但未提交、未验证的初版代码（约 8 个文件，含 queue-storage.ts、queue.test.ts 与 composer.test.tsx），请不要直接推倒重来，也不要自动派生子代理。请先审查现有 git diff，逐条核验边缘场景并完成交付。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md 与 docs/tasks/WP-107-queue.md。
2. 运行 git status 与 git diff 审查 stores/queue-storage.ts、stores/queue.ts、Composer.tsx、PromptEditor.tsx、composer.css、queue.test.ts 与 composer.test.tsx。

重点核验与待补项：
- 重点审计防重复投递：应用重启或发送中丢失回执的项绝不能自动重发，必须进入需用户确认状态并暂停同任务后续 FIFO 出队，直到用户明确选择恢复或放弃。
- 重点审计存储边缘场景：任务列表尚未加载完成时的恢复时序、已删除/归档任务清理、localStorage 存储超限与损坏 JSON 兜底、附件序列化与体积限制、Alt+↑ 快捷键在输入框空/非空时的交互。
- 严格控制与 WP-105 的边界：Composer.tsx 与 PromptEditor.tsx 中尽量只保留队列展示、状态操作与 Alt+↑ 相关改动，不改普通发送与快捷键送出逻辑；不改任何 Rust/IPC 文件及 docs/STATUS.md。
- 确认 composer.css 仅使用 tokens.css 变量，双语词条对称完整（i18n.test.ts、tokens.test.ts、a11y.test.tsx 全绿）。
- 不要推送远端、不要合并 main、不要打 tag。
- 运行完整 pnpm check 全绿，编写 docs/handoff/WP-107.md，在本分支提交后向我汇报分支名、验收摘要与遗留问题。
```

### WP-108 Kimi Code 历史导入与 MiniMax 旁路提问（工作区 `/home/chentao/projects/Braid-wp108`）

```text
你负责接手并完成 Braid 项目的工作包 WP-108（Kimi Code 外部历史会话导入与续聊 + MiniMax Code 原生 mcode/session/btw 旁路提问，契约兼容追加 v1.35 新增 task_side_question）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp108），分支 wp/108-acp-extras，零 SQLite 迁移、零新增外部依赖。

注意：本工作区已有前序会话写好但未提交、未验证的初版代码（约 20 个文件，含 preset_extras.rs、SideQuestion.tsx 与相关测试），请不要直接推倒重来，也不要自动派生子代理。请先审查现有 git diff，补齐边缘核验并完成交付。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md 与 docs/tasks/WP-108-acp-extras.md。
2. 运行 git status 与 git diff 审查 crates/braid-acp/{presets.rs, provider.rs, tests/preset_extras.rs}、crates/braid-core、commands/task.rs、lib/ipc/*、ImportSessionsContent.tsx、ConversationHeader.tsx 与 SideQuestion.tsx。

重点核验与待补项：
- Kimi 历史导入：确认按 ACP 握手能力动态判定（旧版不支持 session/list 时优雅降级），前端来源筛选、按项目过滤、防重复导入与恢复续聊闭环完整。
- MiniMax 旁路提问：确认仅调用 mcode/session/btw，不写入主对话事件/队列/轮次，错误或旧版不支持时明确报错且绝不退回普通 prompt，失败保留用户问题文本，切走任务再切回不丢失进行中的旁路回答。
- 核对 side-question.css 仅使用 tokens.css 变量、双语与无障碍门禁全绿（i18n.test.ts、tokens.test.ts、a11y.test.tsx）；确认 usage_analytics.rs 中 parse_rfc3339_ms 开放 pub 确为必需并在 handoff 说明。
- 严禁修改 docs/STATUS.md、Composer/队列及与本包无关的 Provider。
- 不要推送远端、不要合并 main、不要打 tag。
- 运行完整 pnpm check 全绿，编写 docs/handoff/WP-108.md（记录真机版本验证限制），在本分支提交后向我汇报分支名、验收摘要与遗留问题。
```

---

## v0.6.0-W2 Agent 专项原生能力增强四路并行（WP-109 / WP-110 / WP-111 / WP-112）

> 已基于最新 `main`（含 `v1.35` 与 WP-105~108）创建四个专用 Ubuntu git worktree，四包在全部业务源码文件 100% 零交集（WP-111 与 WP-112 零契约变更，WP-109 预留 `v1.36` 仅改 `ipc.rs` SSH 字段，WP-110 预留 `v1.37` 新增独立 `review.rs` 协议模块），可同时并行开发。

### WP-109 Claude Code 历史导入、限额解析与 SSH 远程支持（工作区 `/home/chentao/projects/Braid-wp109`）

```text
你负责 Braid 项目的工作包 WP-109（Claude Code 能力补齐：1. 契约兼容追加 v1.36 贯通 SSH 远程 ssh:<host>:claude 注册、探测与设置页卡片；2. 解析 stream-json 的 rate_limit_event 实时推送 UsageUpdated 并缓存 usage() 快照；3. 只读扫描本机 ~/.claude/projects/*/*.jsonl 实现外部历史会话导入、增量同步与 --resume 续聊）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp109），分支 wp/109-claude-parity，已基于最新 main（v1.35）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-109-claude-parity.md。
2. 查看关键源码：
   - Rust：crates/braid-provider-claude/src/{lib.rs, launch.rs, probe.rs, mapper.rs}、crates/braid-protocol/src/ipc.rs、crates/braid-store/src/ssh_hosts.rs、crates/braid-core/src/ssh.rs、apps/desktop/src-tauri/src/state.rs（参照现有 Pi/OpenCode SSH 接入模式）
   - 前端：apps/desktop/src/features/settings/{SshHostsSection.tsx, ProvidersSection.tsx, provider-meta.ts}、apps/desktop/src/features/import-sessions/ImportSessionsContent.tsx、apps/desktop/src/features/conversation/ConversationHeader.tsx、apps/desktop/src/lib/ipc/{mock.ts, mock/seed.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界；严禁修改 docs/STATUS.md、Cargo.toml、Cargo.lock、package.json、pnpm-lock.yaml、braid-protocol/src/events.rs、braid-acp/**、braid-core/src/{session.rs, core.rs} 及其他 Provider crate。
- 安全红线：严禁读取任何 ~/.claude/.credentials* 等凭据/token 文件；限额快照仅来自流式会话被动下发的 rate_limit_event，严禁增加后台轮询；SSH 诊断摘要继续脱敏。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.36。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全离线单测与前端测试（覆盖中文/空格路径与畸形 JSONL 容错），运行完整 pnpm check 全绿，编写 docs/handoff/WP-109.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-110 Codex 原生 `thread/fork` 分叉与独立代码审阅工作流（工作区 `/home/chentao/projects/Braid-wp110`）

```text
你负责 Braid 项目的工作包 WP-110（1. 为 braid-provider-codex 实现原生 thread/fork 分叉与旧版 CLI -32601 平滑降级；2. 契约兼容追加 v1.37 新增独立协议模块 review.rs 与 task_start_independent_review 命令，在 ChangesPanel 支持一键请 Codex 独立审阅任意 Agent 的当前代码改动，并支持在审阅结果中勾选/编辑意见一键回传原任务修复）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp110），分支 wp/110-codex-fork-review，已基于最新 main（v1.35）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-110-codex-fork-review.md。
2. 查看关键源码：
   - Rust：crates/braid-provider-codex/src/{lib.rs, pool.rs, types.rs}、crates/braid-provider-codex/tests/{fake_codex/bin.rs, pool_and_protocol.rs}、crates/braid-core/src/{handoff.rs, core.rs, lib.rs}、crates/braid-protocol/src/{lib.rs, bin/export-types.rs}、apps/desktop/src-tauri/src/commands/mod.rs
   - 前端：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/changes/ChangesPanel.tsx
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：契约结构体放独立新建的 crates/braid-protocol/src/review.rs，不修改 ipc.rs 和 events.rs；Rust 编排逻辑放独立新建的 crates/braid-core/src/review.rs 与 commands/review.rs；不修改 state.rs、InfoPanel.tsx、docs/STATUS.md、依赖文件及其他 Provider crate。
- 独立审阅必须校验同主机约束并复用源任务工作目录（不中断、不污染源任务事件）；回传原任务修复时若源任务正在运行必须安全写入草稿并提示，绝不强打断运行中任务。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.37；新增 CSS 严格使用 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Codex 假进程测试、braid-core 编排测试与 independent-review.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-110.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-111 Antigravity 实施计划与产物审阅增强（工作区 `/home/chentao/projects/Braid-wp111`）

```text
你负责 Braid 项目的工作包 WP-111（纯前端：增强 ArtifactsPanel 识别并置顶 implementation_plan.md / task.md / walkthrough.md 三类产物，解析 task.md 复选框进度，维护计划多版本快照与行级 Diff 对比，支持对计划段落添加批注并一键「批准实施」或「按批注修改计划」，聚合 Walkthrough 关联截图与产物轮次定位，并在会话顶部提供紧凑的 PlanArtifactBanner 快捷入口）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp111），分支 wp/111-agy-plan-review，已基于最新 main（v1.35），零契约变更、零 Rust 改动、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-111-agy-plan-review.md。
2. 查看关键源码：
   - apps/desktop/src/features/artifacts/{artifacts.ts, ArtifactsPanel.tsx, artifacts.css, artifacts.test.tsx}
   - apps/desktop/src/features/conversation/ConversationView.tsx（仅用于了解挂载轻量 banner 与滚动定位到 seq 的方式，严禁改动滚动跟随状态机与 Ctrl+F）
   - apps/desktop/src/styles/tokens.css
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：只修改/新增 apps/desktop/src/features/artifacts/**、apps/desktop/src/features/conversation/{PlanArtifactBanner.tsx, plan-artifact.css, ConversationView.tsx（最小化挂载）}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 artifacts.plan.* 分区）与 docs/handoff/WP-111.md。
- 严禁修改任何 Rust/协议/IPC/store/依赖文件、ConversationHeader.tsx、docs/STATUS.md 及其他 feature 目录。
- 安全与体验要求：批准实施/按批注修改在会话空闲时发送、运行中安全写入输入框草稿不强打断；发送失败保留批注；所有颜色/字号/圆角严格使用 styles/tokens.css 变量，双语与无障碍门禁（i18n.test.ts、tokens.test.ts、a11y.test.tsx）全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 plan-artifacts.test.ts 与 artifacts.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-111.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-112 Pi Agent & OpenCode 原生能力增强 + 模型选择器升级（工作区 `/home/chentao/projects/Braid-wp112`）

```text
你负责 Braid 项目的工作包 WP-112（1. Pi Agent 增强自动重试次数/倒计时、压缩提示、扩展命令来源与参数 hint 及扩展确认审批区分；2. OpenCode 完整透传项目自定义 Agent/Mode、切换模型后动态同步可用思考档位与压缩提示；3. 升级 ModelEffortPicker 增加按 Provider 持久化的模型收藏/最近 5 个/按模型记忆思考强度、模型搜索、按供应商分组与一键切回上一模型）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp112），分支 wp/112-pi-opencode-picker，已基于最新 main（v1.35），零契约变更、零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-112-pi-opencode-picker.md。
2. 查看关键源码：
   - Rust：crates/braid-provider-pi/src/{mapper.rs, models.rs, lib.rs}、crates/braid-provider-opencode/src/{lib.rs, models.rs}
   - 前端：apps/desktop/src/features/composer/ModelEffortPicker.tsx、apps/desktop/src/features/composer/composer.css、apps/desktop/src/styles/tokens.css
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：只修改 crates/braid-provider-pi/**、crates/braid-provider-opencode/**、新增 apps/desktop/src/stores/model-prefs{.ts,.test.ts}、修改/新增 apps/desktop/src/features/composer/{ModelEffortPicker.tsx, model-picker.css, ModelEffortPicker.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 composer.modelPicker.* 分区）与 docs/handoff/WP-112.md。
- 严禁修改 Composer.tsx、PromptEditor.tsx、NewTaskView.tsx、braid-protocol、braid-core、braid-acp、其他 Provider crate、docs/STATUS.md 及依赖文件。
- ModelEffortPicker 必须保持原有 props 与滑条行为 100% 向后兼容，保证既有 composer.test.tsx 全部零回归；model-picker.css 严格使用 styles/tokens.css 变量，双语与无障碍门禁全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Pi/OpenCode 离线测试、model-prefs.test.ts 与 ModelEffortPicker.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-112.md，向我汇报分支名、验收摘要与遗留问题。
```

---

## v0.6.0-W3 跨 Agent 协作体验、原生 CLI 接续、待办中心与能力可视化（WP-113 / WP-114 / WP-115 / WP-116）

> 已基于最新 `main`（含 `v1.37` 与 WP-105~112）创建四个专用 Ubuntu git worktree，四包在业务源码文件 100% 零交集（WP-115 零契约变更；WP-113 预留 `v1.38` 仅扩展 `HandoffPreview`；WP-114 预留 `v1.39` 新增独立 `cli_resume.rs`；WP-116 预留 `v1.40` 新增独立 `capabilities.rs`），可同时四路并行开发。

### WP-113 跨 Agent 上下文交接增强（工作区 `/home/chentao/projects/Braid-wp113`）

```text
你负责 Braid 项目的工作包 WP-113（跨 Agent 上下文交接增强：1. 契约兼容追加 v1.38 在 HandoffPreview 末尾追加结构化 sections 字段，提取原始目标、用户中途纠偏与 TurnSteered 约束、最近 5 轮问答、计划进度、Diff、最近测试结果、未决问题与工具清单；2. 新增 stores/pinned-context.ts 并在会话消息操作栏提供「固定为交接上下文」按钮；3. 升级 HandoffDialog 支持模块勾选、实时重拼与 Token 预算估算，以及复制/保存为 Markdown 开发说明）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp113），分支 wp/113-portable-handoff，已基于最新 main（v1.37）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-113-portable-handoff.md。
2. 查看关键源码：
   - Rust：crates/braid-protocol/src/ipc.rs（HandoffPreview）、crates/braid-core/src/handoff.rs、crates/braid-core/tests/handoff_integration.rs
   - 前端：apps/desktop/src/features/handoff/{HandoffDialog.tsx, handoff.css, handoff.test.tsx}、apps/desktop/src/features/conversation/ConversationView.tsx、apps/desktop/src/lib/ipc/mock.ts
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：不新增 IPC 命令、不改 HandoffTaskInput、不触碰 events.rs/review.rs/cli_resume.rs/capabilities.rs、不改 ConversationHeader.tsx 与其他 feature 目录、不改 docs/STATUS.md 与依赖文件。
- ConversationView.tsx 仅在消息操作栏追加「固定为交接上下文」图标按钮，严禁改动滚动跟随状态机、Ctrl+F 搜索与 PlanArtifactBanner。
- 保持 HandoffPreview.summary 100% 向后兼容，协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.38；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-113.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-114 一键切换回原生 CLI 接续与安全互斥保护（工作区 `/home/chentao/projects/Braid-wp114`）

```text
你负责 Braid 项目的工作包 WP-114（1. 契约兼容追加 v1.39 新增独立协议模块 cli_resume.rs 与 task_cli_resume_info / task_detach_for_cli / task_open_in_external_terminal 命令，为 Codex/Claude/OpenCode/Pi/Kimi/agy 及 SSH 远端生成安全转义的原生恢复命令，并在接续前执行互斥保护释放 Braid 活跃会话句柄防止并发写坏历史；2. 扩展右面板内置终端 store 支持一键开终端跑原生 CLI；3. 在侧栏任务右键菜单与会话顶栏提供「在内置终端继续」「在系统终端继续」「复制原生恢复命令」「复制会话 ID」及「完成后同步回 Braid」快捷入口）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp114），分支 wp/114-native-cli-resume，已基于最新 main（v1.37）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-114-native-cli-resume.md。
2. 查看关键源码：
   - Rust：crates/braid-core/src/{session.rs（只读查看活跃会话 map 如何安全断开）, core.rs, ssh.rs}、apps/desktop/src-tauri/src/commands/{terminal.rs, mod.rs}
   - 前端：apps/desktop/src/features/terminal/{store.ts, TerminalPanel.tsx, terminal.test.tsx}、apps/desktop/src/features/sidebar/{TaskRow.tsx, TaskRow.test.tsx}、apps/desktop/src/features/conversation/{ConversationHeader.tsx, ConversationHeader.test.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/cli_resume.rs，Rust 逻辑放独立 crates/braid-core/src/cli_resume.rs 与 commands/cli_resume.rs；严禁触碰 ipc.rs/events.rs/state.rs/ConversationView.tsx/docs/STATUS.md 及无关 feature。
- 互斥安全红线：运行中或待审批的任务必须拒绝接续并返 CONFLICT 提示先停止；空闲任务在打开原生 CLI 前必须释放 Braid 侧活跃句柄；所有命令路径与 sessionId 必须安全转义严禁 shell 注入（覆盖中文与空格路径）。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.39；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整离线测试（不真实弹起系统 GUI 终端），运行完整 pnpm check 全绿，编写 docs/handoff/WP-114.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-115 全局待办与通知中心升级（工作区 `/home/chentao/projects/Braid-wp115`）

```text
你负责 Braid 项目的工作包 WP-115（纯前端：将全局审批收件箱升级为统一「需要我处理」待办与通知中心，按优先级聚合审批、阻塞问卷、任务失败、长时无进展停滞与完成未读 5 类状态，展示最近工具摘要与等待时长，新增 stores/attention-prefs.ts 支持稍后提醒 Snooze、单任务/工作区静音与已读未读管理，并新增快捷键/命令一键跳转到下一个待处理任务）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp115），分支 wp/115-action-inbox，已基于最新 main（v1.37），零契约变更、零 Rust 改动、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-115-action-inbox.md。
2. 查看关键源码：
   - apps/desktop/src/features/approvals/{ApprovalInbox.tsx, ApprovalBadge.tsx, ApprovalCard.tsx, pending-count.ts, shortcuts.ts, approvals.css, approvals.test.tsx}
   - apps/desktop/src/app/commands.ts、apps/desktop/src/styles/tokens.css
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：只修改/新增 apps/desktop/src/stores/attention-prefs{.ts,.test.ts}、apps/desktop/src/features/approvals/**、apps/desktop/src/app/commands.ts（仅追加 1 条跳转命令）、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 approvals.inbox.* 与 attention.* 分区）与 docs/handoff/WP-115.md。
- 严禁修改任何 Rust/协议/IPC/其他 store 或 feature 目录及 docs/STATUS.md。
- 停滞检测仅按本地时间差计算，严禁任何后台网络轮询；保持既有审批/问卷快捷键与角标阻塞语义向后兼容；CSS 严守 styles/tokens.css 变量，双语与无障碍门禁（i18n.test.ts、tokens.test.ts、a11y.test.tsx）全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 attention-prefs.test.ts、inbox-items.test.ts 与 approvals.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-115.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-116 Agent 能力可视化：Skills、MCP Servers 与 `/` 命令分组（工作区 `/home/chentao/projects/Braid-wp116`）

```text
你负责 Braid 项目的工作包 WP-116（1. 契约兼容追加 v1.40 新增独立协议模块 capabilities.rs 与 provider_inventory 命令，为 Codex 接入 skills/list + 官方 v2 mcpServerStatus/list，为 Claude Code 从 system:init 解析缓存 mcp_servers 与命令，其余 Agent 基于 list_commands 诚实归类兜底；2. 在右侧 InfoPanel 新增可折叠「Agent 能力」区块展示 Skills/MCP Servers/Slash Commands 与常用技能收藏及一键插入；3. 升级 `/` 命令补全按「已收藏 / 技能 / 项目扩展 / 内置」分组并展示参数 hint）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp116），分支 wp/116-skills-mcp-panel，已基于最新 main（v1.37）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-116-skills-mcp-panel.md。
2. 查看关键源码：
   - Rust：crates/braid-provider-codex/src/{pool.rs, types.rs, lib.rs}（重点看已有 skills/list 与 schema 中 mcpServerStatus/list）、crates/braid-provider-claude/src/{types.rs, mapper.rs, lib.rs}、crates/braid-core/src/{provider.rs, core.rs}
   - 前端：apps/desktop/src/features/changes/InfoPanel.tsx、apps/desktop/src/features/composer/{suggestions.ts, PromptEditor.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/capabilities.rs，Rust 聚合放独立 crates/braid-core/src/inventory.rs 与 commands/inventory.rs；严禁修改 ipc.rs/events.rs/session.rs/handoff.rs/state.rs/ChangesPanel.tsx/docs/STATUS.md 及依赖文件。
- 安全红线：严禁读取任何外部凭据、MCP token 或环境变量密钥；不虚构未支持 Agent 的 MCP 状态；PromptEditor.tsx 仅做斜杠补全弹窗分组标题与收藏微标展示，严禁影响既有发送/steering/队列/composer.test.tsx。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.40；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Codex/Claude 离线协议测试、agent-inventory.test.tsx 与 suggestions.test.ts，运行完整 pnpm check 全绿，编写 docs/handoff/WP-116.md，向我汇报分支名、验收摘要与遗留问题。
```

---

## 35. `v0.6.0-W4` 第四轮提示词（4 路独立 worktree 并行，零业务文件冲突）

四个会话互不依赖，可直接分别在对应 worktree 中打开新会话粘贴发送：

### WP-117 多 Agent 对比自动验收、盲评与失败返工（工作区 `/home/chentao/projects/Braid-wp117`）

```text
你负责 Braid 项目的工作包 WP-117（1. 契约兼容追加 v1.41 新增独立协议模块 compare_verify.rs 与 compare_verification_summary / compare_run_verification 命令，安全复用 braid.json 的 scripts.check 对对比候选统一验收并解析测试/Lint/日志尾与耗时/改动/Token 汇总；2. 在 features/compare 新增可排序验收对比矩阵与盲评模式，隐藏候选 Agent/Model 名称直至揭晓或采纳；3. 支持一键仅向失败候选发送修复要求，以及调用既有 taskStartIndependentReview 发起独立审阅）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp117），分支 wp/117-compare-verify，已基于最新 main（v1.40）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-117-compare-verify.md。
2. 查看关键源码：
   - Rust：crates/braid-core/src/{compare.rs, project_config.rs, review.rs, core.rs}、apps/desktop/src-tauri/src/commands/{compare.rs, review.rs, mod.rs}
   - 前端：apps/desktop/src/features/compare/{CompareView.tsx, CompareColumn.tsx, AdoptWinnerDialog.tsx, compare.css, compare.test.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/compare_verify.rs，Rust 逻辑放独立 crates/braid-core/src/compare_verify.rs 与 commands/compare_verify.rs；严禁触碰 ipc.rs/events.rs/braid-store/AppShell.tsx/features/{composer,preview,usage,workflows}/docs/STATUS.md 及依赖文件。
- 安全红线：严禁执行任意未受控 shell 命令，必须严格复用 project_config 对 braid.json 的校验与单命令文法；无 scripts.check / SSH / 运行中候选诚实标 unsupported/skipped；盲评期间不得在列头或矩阵泄露 Agent/Model 身份。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.41；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-117.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-118 跨 Agent 协作模板（工作区 `/home/chentao/projects/Braid-wp118`）

```text
你负责 Braid 项目的工作包 WP-118（1. 契约兼容追加 v1.42 新增独立协议模块 workflow.rs 与 workflow_list / workflow_create / workflow_advance / workflow_delete 命令，零 SQLite 迁移持久化在 settings 表独立 key "collab_workflows"，支持 4 套固定协作模板：实现→审阅→修复、规划→实现→测试、双 Agent 独立分析→第三 Agent 汇总、开发→持续审阅；2. 推进阶段时自动汇总上游任务结论与 Diff 上下文创建/驱动下游任务，上游运行中返 CONFLICT 保持人工可控；3. 新增独立 features/workflows 视图并在 AppShell 左侧导轨挂接入口）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp118），分支 wp/118-collab-workflows，已基于最新 main（v1.40）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-118-collab-workflows.md。
2. 查看关键源码：
   - Rust：crates/braid-core/src/{handoff.rs, review.rs, session.rs（只读参考 create_task/prompt）, core.rs}、apps/desktop/src-tauri/src/commands/mod.rs
   - 前端：apps/desktop/src/app/AppShell.tsx、apps/desktop/src/stores/ui.ts、apps/desktop/src/components/ui/SecondarySidebar.tsx、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/workflow.rs，Rust 编排放独立 crates/braid-core/src/workflow.rs 与 commands/workflow.rs；前端放独立 features/workflows/** 与 stores/workflows.ts，仅最小化更新 stores/ui.ts 与 app/AppShell.tsx；严禁修改 ipc.rs/events.rs/braid-store/features/{compare,composer,preview,usage,changes,handoff,conversation}/docs/STATUS.md 及依赖文件。
- 流程安全红线：推进下一阶段与复审必须由用户显式触发，严禁后台无人值守无限循环；删除编排记录不得误删关联任务。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.42；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-118.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-119 浏览器预览元素选择与上下文回传（工作区 `/home/chentao/projects/Braid-wp119`）

```text
你负责 Braid 项目的工作包 WP-119（纯前端：为右侧内置浏览器预览 PreviewPanel 新增「选择元素」能力，支持本地开发页同源直连拾取与 braid:preview-inspector/v1 跨源 postMessage 桥接双通道，采集稳定 CSS 选择器、精简脱敏 HTML、计算样式、页面坐标与可选预览图，并在选中确认卡中支持填写修改要求后通过既有 useDraftsStore 一键添加到当前会话输入框草稿）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp119），分支 wp/119-preview-inspector，已基于最新 main（v1.40），零契约变更、零 Rust 改动、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-119-preview-inspector.md。
2. 查看关键源码：
   - apps/desktop/src/features/preview/{PreviewPanel.tsx, url.ts, preview.css, preview.test.tsx, index.ts}
   - apps/desktop/src/stores/drafts.ts（只读了解草稿更新接口）与 apps/desktop/src/features/composer/prompt.ts（只读了解 PromptDraft 结构）
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：只修改/新增 apps/desktop/src/features/preview/**、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 preview.picker.* 分区）与 docs/handoff/WP-119.md。
- 严禁修改任何 Rust/协议/IPC/store/composer/AppShell 文件及 docs/STATUS.md。
- 安全与诚实红线：仅本地开发 URL（isLocal === true）允许启用元素选择，外网页面禁用并提示；严格脱敏 password 与敏感 data-* 属性；跨源页面诚实展示桥接状态并提供一键复制轻量注入脚本；回传仅写入当前任务草稿，严禁自动触发发送。
- CSS 严守 styles/tokens.css 变量，双语与无障碍门禁（tokens.test.ts、i18n.test.ts、a11y.test.tsx）全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 element-picker.test.ts 与 preview.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-119.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-120 Agent 使用质量统计与基于实绩的任务推荐（工作区 `/home/chentao/projects/Braid-wp120`）

```text
你负责 Braid 项目的工作包 WP-120（1. 契约兼容追加 v1.43 新增独立协议模块 telemetry.rs 与只读命令 agent_quality_report，零 SQLite 迁移在 braid-store/analytics.rs 只读扫描 tasks/turns/events/comparisons，于 braid-core/telemetry.rs 计算各 Agent 的首响中位数、耗时、失败率、平均纠偏次数、对比采纳率、首次测试通过率与压缩频率 7 项指标并按任务类型归类；2. 样本量 < 3 强制标记 lowConfidence，严禁后台静默轮询；3. 在用量统计页底部新增 Agent 质量统计面板，并在新建任务页 NewTaskView 对高置信度项目推荐展示克制提示条支持一键选用）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp120），分支 wp/120-quality-telemetry，已基于最新 main（v1.40）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-120-quality-telemetry.md。
2. 查看关键源码：
   - Rust：crates/braid-store/src/analytics.rs、crates/braid-core/src/{usage_analytics.rs, core.rs}、apps/desktop/src-tauri/src/commands/{usage.rs, mod.rs}
   - 前端：apps/desktop/src/features/usage/{UsageDashboardView.tsx, usage-dashboard.css, UsageDashboardView.test.tsx}、apps/desktop/src/features/composer/{NewTaskView.tsx, composer.test.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/telemetry.rs，Rust 统计放独立 crates/braid-core/src/telemetry.rs 与 commands/telemetry.rs，Store 仅在 analytics.rs 追加只读查询（零 SQLite 迁移，不改 db.rs）；前端仅改 features/usage/** 与 features/composer/{AgentRecommendationBanner.tsx, NewTaskView.tsx}；严禁触碰 ipc.rs/events.rs/AppShell.tsx/features/{compare,preview,workflows}/docs/STATUS.md 及依赖文件。
- 统计诚实与安全红线：始终展示样本量，样本 < 3 强制标 lowConfidence 且新建任务页静默不误导；额度健康度只读本地缓存记录，严禁触发静默 CLI/网络轮询；不读取凭据文件。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.43；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-120.md，向我汇报分支名、验收摘要与遗留问题。
```

---

## 36. `v0.6.0-Skins` 自定义可安装皮肤系统（WP-121 → WP-122 串行两步）

因为 `WP-122`（可视化皮肤工坊 + 在线社区商店）直接复用 `WP-121` 的 `SkinManifest`、`skin_save_custom`、验包安全管线与前端皮肤运行时，采用**先合 `WP-121` 再开 `WP-122`** 的串行节奏，零重复造轮子、零合并冲突。

### WP-121 自定义皮肤包引擎、本地安装/导出与全链路渲染（工作区 `/home/chentao/projects/Braid-wp121`）

```text
你负责 Braid 项目的工作包 WP-121（自定义皮肤包引擎、本地安装/导出与全链路渲染：1. 契约兼容追加 v1.44 新增独立协议模块 skins.rs 与 10 个皮肤管理 IPC，在 braid-core/skins.rs 实现 .braid-skin ZIP / .braid-theme.json / 目录的安全验包安装、导出、卸载、受控资产读取与 5 套内置精选预设，落盘在 $BRAID_DATA_DIR/themes/<id>/；2. 支持明暗双变体/单极性 tokens、整窗/侧栏/对话区自定义背景图与毛玻璃/遮罩、自定义 woff2/ttf/otf 字体 @font-face、自定义 SVG/PNG 图标插槽 SkinIcon、受控可选 custom.css；3. 全链路联动 xterm 终端、Shiki 代码高亮与 CodeMirror，并在外观页新增皮肤库管理及标题栏「恢复默认皮肤」兜底）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp121），分支 wp/121-skin-engine，已基于最新 main（v1.43）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-121-skin-engine.md。
2. 查看关键源码：
   - Rust：Cargo.toml、crates/braid-core/{Cargo.toml, src/core.rs}、apps/desktop/src-tauri/src/{state.rs, commands/mod.rs}
   - 前端：apps/desktop/src/styles/tokens.css、apps/desktop/src/components/ui/tokens.test.ts、apps/desktop/src/features/settings/AppearanceSection.tsx、apps/desktop/src/features/terminal/xterm.ts、apps/desktop/src/components/markdown/{Markdown.tsx, highlight.ts}、apps/desktop/src/app/{AppShell.tsx, Titlebar.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/skins.rs，Rust 逻辑放独立 crates/braid-core/src/skins.rs 与 commands/skins.rs；允许在 Cargo.toml 与 braid-core/Cargo.toml 复用 Cargo.lock 中已有的 zip/base64/sha2（需在 handoff 列出），绝不改 package.json/pnpm-lock.yaml/ipc.rs/events.rs/braid-store/docs/STATUS.md。
- 安全红线：严禁皮肤包包含或执行 JS/HTML；严防 Zip-Slip (`..`/绝对路径/symlink/压缩炸弹/超体积)；SVG 强清洗剥离 <script>/on*/<foreignObject>/javascript:/外链；Token 键严守 tokens.css 白名单，Token 值与 custom.css 拒绝 @import 与 url(http/https/file/协议外链)；custom.css 默认关闭需用户显式开启；提供标题栏「恢复默认皮肤」与 BRAID_SAFE_SKIN=1 启动兜底。
- 兼容性红线：绝不破坏既有 tokens.css 色值与 tokens.test.ts / a11y.test.tsx 对比度断言；保留现有 dark/light/system 行为与全部既有测试全绿；皮肤运行时释放旧 Blob URL 防止内存泄漏。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.44；CSS 严守 styles/tokens.css 变量。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端完整单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-121.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-122 可视化皮肤工坊与在线社区皮肤商店（工作区 `/home/chentao/projects/Braid-wp122`）

```text
你负责 Braid 项目的工作包 WP-122（可视化皮肤工坊 Theme Studio + 在线社区皮肤商店：1. 在外观页 SkinsSection 新增可视化皮肤工坊，支持基于空白模板或复制现有皮肤分标签编辑基础信息、明暗双变体/单极性配色、实时 WCAG 对比度提醒、圆角与毛玻璃参数、整窗/侧栏/对话区背景图上传与滑条、自定义 woff2/ttf/otf 字体上传、全部图标插槽 SVG/PNG 上传、受控 custom.css 静态安全告警编辑，全过程支持实时预览到当前窗口且取消时无损还原，支持保存调用 WP-121 的 skinSaveCustom(preserveExistingAssets) 与导出 .braid-skin；2. 契约兼容追加 v1.45 新增独立协议模块 skin_store.rs 与 4 个在线商店 IPC，支持官方静态 GitHub registry.json 与自定义 https 源 URL 管理、按需拉取零后台轮询、关键词/标签筛选、流式受限下载（<= 25 MiB）+ 强制 SHA-256 校验后直接复用 BraidCore::skin_install_archive_bytes 安全落盘安装与一键更新）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp122），分支 wp/122-skin-studio-store，已基于最新 main（已合入 WP-121，v1.44）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/03-ui-design.md、docs/tasks/WP-122-skin-studio-store.md、docs/handoff/WP-121.md。
2. 查看关键源码：
   - Rust：crates/braid-protocol/src/skins.rs、crates/braid-core/src/{skins.rs（重点看 skin_save_custom、skin_install_archive_bytes 与 SkinSettings.registry_urls）, core.rs}、apps/desktop/src-tauri/src/commands/{skins.rs, mod.rs}
   - 前端：apps/desktop/src/stores/skins.ts、apps/desktop/src/features/skins/{SkinsSection.tsx, runtime.ts, contrast.ts, presets.ts, SkinIcon.tsx, skins.css, skins.test.tsx}、apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}
3. 读完任务卡、WP-121 交接说明和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：协议放独立 crates/braid-protocol/src/skin_store.rs，Rust 商店逻辑放独立 crates/braid-core/src/skin_store.rs 与 commands/skin_store.rs；前端集中在 apps/desktop/src/features/skins/**；严禁改动 Cargo.toml/Cargo.lock/package.json/pnpm-lock.yaml/ipc.rs/events.rs/braid-store/state.rs/docs/STATUS.md 及无关 feature 目录。
- 安全与零轮询红线：在线商店绝不触发任何后台静默轮询，仅在用户切入「发现皮肤」或点击「刷新」时请求；下载链接与自定义源仅允许 https://（单测支持本机 127.0.0.1 注入），强制限制索引 <= 2 MiB、皮肤包 <= 25 MiB，下载后强制校验 SHA-256 不匹配立即拒绝并清理临时数据，通过后直接复用 WP-121 的 skin_install_archive_bytes 验包/SVG 清洗/CSS 校验；皮肤工坊预览取消时必须完整还原原激活皮肤与释放临时 Blob URL。
- 协议变更走 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾记录 v1.45；CSS 严守 styles/tokens.css 变量，双语与无障碍门禁全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 本地 TcpListener 离线集成测试（零外网依赖）与前端 skin-studio-store.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-122.md，向我汇报分支名、验收摘要与遗留问题。
```

---

## 37. `v0.6.2-Polish` 体验精修与性能根治提示词（4 路独立 worktree 并行，零业务文件冲突）

四个会话互不依赖，可直接分别在对应 worktree 中打开新会话粘贴发送：

### WP-123 SSH 远程会话本地文档自动上传与受控预览（工作区 `/home/chentao/projects/Braid-wp123`）

```text
你负责 Braid 项目的工作包 WP-123（SSH 远程会话本地文档自动上传与受控预览：1. 契约兼容追加 v1.46 新增 IPC 命令 ssh_upload_attachment(sshHostId, localPath) -> string，在 braid-git/ssh.rs 通过现有 SSH stdin 流式上传本机非图片文档至远端隔离目录 $HOME/.braid/attachments/<ulid>/<safe_filename> 并支持在 diff.rs / ssh.rs 对该目录做受控只读 file_read 预览；2. 前端 PromptEditor 标注本机选取/拖入文档 source="local" 与 @ 工作区补全 source="workspace"，在 queue.ts 与 NewTaskView.tsx 发送前自动识别 SSH 项目及 SSH 无项目自由会话、上传本机文档并改写 FileRef.path 为远端规范路径且缓存防重试重复上传）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp123），分支 wp/123-ssh-doc-upload，已基于最新 main（v1.45）。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md（第 10 节契约流程）、docs/tasks/WP-123-ssh-doc-upload.md。
2. 查看关键源码：
   - Rust：crates/braid-git/src/ssh.rs、crates/braid-core/src/{core.rs, diff.rs}、apps/desktop/src-tauri/src/commands/{ssh.rs, mod.rs}
   - 前端：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/composer/{prompt.ts, attachments.ts, PromptEditor.tsx, NewTaskView.tsx}、apps/desktop/src/stores/queue.ts
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 Composer.tsx、ConversationView.tsx、CompareLauncher.tsx、braid-protocol/**、braid-store/**、session.rs、question.rs、features/{usage,board,compare,workflows,schedules}/**、docs/STATUS.md 及依赖文件。
- 安全与跨平台红线：严禁上传本机符号链接/目录/超过 20 MiB 文件；严禁污染远端 Git 工作区或触碰 .ssh/.git/凭据文件；支持二进制与文本文件及中文/空格/Windows 路径；全部 Rust 单测必须在 Ubuntu 与 Windows 双端 CI 通过。
- 契约变更在 docs/contracts/CHANGELOG.md 末尾记录 v1.46；双语 i18n 仅追加 composer.sshUpload.* 分区。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 离线假 SSH 测试与前端 ssh-attachments.test.ts，运行完整 pnpm check 全绿，编写 docs/handoff/WP-123.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-124 额度周期空档真实用量核验与可忽略管理（工作区 `/home/chentao/projects/Braid-wp124`）

```text
你负责 Braid 项目的工作包 WP-124（纯前端：修复用量统计页周期空档误报——对 detectCycleGaps 产出的候选空档通过既有纯本地 estimateCycleTokens 与 observedCycleQuota 进行并发证据核验，自动过滤 totalTokens === 0 && turnCount === 0 && observedQuota === null 的纯空闲停用时段，在有效空档条上展示本地核验证据摘要，并新增持久化「忽略」与「恢复已忽略空档」功能）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp124），分支 wp/124-usage-gap-filter，已基于最新 main，零契约变更、零 Rust 改动、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-124-usage-gap-filter.md。
2. 查看关键源码：
   - apps/desktop/src/features/usage/{quota-cycle-rollover.ts, quota-cycle-rollover.test.ts, QuotaCycleSections.tsx}
   - apps/desktop/src/stores/usage-analytics.ts（只读了解 estimateCycleTokens / observedCycleQuota 接口）
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：只修改/新增 apps/desktop/src/features/usage/{quota-cycle-rollover.ts, quota-cycle-rollover.test.ts, QuotaCycleSections.tsx, quota-cycle-gaps.css, QuotaCycleSections.test.tsx}、apps/desktop/src/i18n/{zh-CN.ts, en.ts}（仅 usage.cycle.gap.* 分区）与 docs/handoff/WP-124.md。
- 严禁触碰 UsageDashboardView.tsx、usage-dashboard.css（由 WP-126 独占）、任何 Rust/协议/IPC/store 文件及 docs/STATUS.md。
- 零轮询与防闪烁红线：仅调用本地只读接口，绝不发起任何 CLI/网络额度拉取；核验完成前不得先闪出未核验假空档；样式 100% 仅用 styles/tokens.css 变量，双语与无障碍门禁全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 quota-cycle-rollover.test.ts 与 QuotaCycleSections.test.tsx，运行完整 pnpm check 全绿，编写 docs/handoff/WP-124.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-125 长会话发送卡顿根治与流式主线程减负（工作区 `/home/chentao/projects/Braid-wp125`）

```text
你负责 Braid 项目的工作包 WP-125（长会话 120+ 轮发送卡顿根治与流式主线程减负：1. 后端在 braid-store/events.rs 新增按 type 精准查询 trailing_question_events_after_last_turn 彻底替换 find_persisted_pending_prompt_questions 扫描 2000 行全量 JSON/Base64 截图反序列化，并新增 prepare_turn 将 turns.insert + events.append(TurnStarted) + tasks.update_runtime(Starting) 合并为单次原子 SQLite 事务、去掉 prompt_locked 到 persist_prepared_prompt 的重复 event_bus.flush()；2. 前端将 transcript.ts 归约器改为写时拷贝，为 artifacts.ts 的 extractPathsFromMarkdown / collectArtifacts 与 turn-timeline.ts 的 plainPreview 增加按消息缓存，收窄 ConversationHeader 与 Composer 对 transcript 的宽订阅消除流式无效重渲染）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp125），分支 wp/125-long-session-perf，已基于最新 main，零契约变更、零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/tasks/WP-125-long-session-perf.md。
2. 查看关键源码：
   - Rust：crates/braid-store/src/{events.rs, tasks.rs}、crates/braid-core/src/{question.rs, session.rs}、crates/braid-core/tests/instant_prompt.rs
   - 前端：apps/desktop/src/stores/transcript.ts、apps/desktop/src/features/artifacts/artifacts.ts、apps/desktop/src/features/conversation/{ConversationView.tsx, ConversationHeader.tsx, PlanArtifactBanner.tsx, turn-timeline.ts}、apps/desktop/src/features/composer/Composer.tsx
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 braid-protocol/**、braid-git/**、core.rs、diff.rs、event_bus.rs、lib/ipc/**、queue.ts、PromptEditor.tsx、NewTaskView.tsx、features/{usage,board,compare,workflows,schedules}/**、styles/**、components/ui/**、i18n/**、docs/STATUS.md 及依赖文件。
- 正确性与并发安全红线：trailing_question_events_after_last_turn 必须与原 2000 窗口语义 100% 等价（含 BlockingRpc 覆盖同 item_id PromptReply 与无 turnStarted 兜底）且第一步绝对不读取 payload 列；prepare_turn 必须在单事务内保持 turns/events/search_documents/tasks 一致；transcript.ts 写时拷贝必须保持 React/Zustand 不可变引用语义。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 正确性+大载荷性能回归单测与前端不可变/缓存单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-125.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-126 六大工作区视觉风格统一与看板表格排版修复（工作区 `/home/chentao/projects/Braid-wp126`）

```text
你负责 Braid 项目的工作包 WP-126（纯前端 UI 精修：1. 统一全部 6 个主工作区侧边栏标题与主操作按钮样式——消除聊天/对比+协作/定时任务 3 套按钮割裂；2. 抽离共享 44px 固定顶栏组件 WorkspaceHeader 对齐聊天页 ConversationHeader 规范，并统一落地至看板、多 Agent 对比、跨 Agent 协作、定时任务、用量统计 5 个工作区，统一表单/引导页内容宽 840px 与顶栏层级，去掉定时任务孤立的居中超大 Hero；3. 修复看板紧凑表格「状态」列竖排折行（待/查/看）与最右侧「操作」列被滚动条裁切 2 处排版 Bug）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp126），分支 wp/126-unified-workspace-chrome，已基于最新 main，零契约变更、零 Rust 改动、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-126-unified-workspace-chrome.md。
2. 查看关键源码：
   - apps/desktop/src/components/ui/{SecondarySidebar.tsx, SecondarySidebar.css, index.ts}、apps/desktop/src/styles/shell.css
   - apps/desktop/src/features/board/{BoardView.tsx, board.css, BoardView.test.tsx}
   - apps/desktop/src/features/compare/{CompareSidebar.tsx, CompareLauncher.tsx, CompareView.tsx, compare.css}
   - apps/desktop/src/features/workflows/{WorkflowsView.tsx, WorkflowLauncher.tsx, workflows.css}
   - apps/desktop/src/features/schedules/{ScheduleSidebar.tsx, SchedulesView.tsx, schedules.css}
   - apps/desktop/src/features/usage/{UsageDashboardView.tsx, usage-dashboard.css}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：严禁触碰 QuotaCycleSections.tsx、quota-cycle-rollover.ts（由 WP-124 独占）、features/{conversation,composer}/**、stores/**、styles/tokens.css、任何 Rust/协议/IPC 文件及 docs/STATUS.md。
- 设计系统与测试兼容红线：所有样式 100% 仅使用 styles/tokens.css 变量（零硬编码色值），深浅双主题与皮肤毛玻璃自然兼容；保留既有 ARIA 角色、label 与测试语义，确保 tokens.test.ts、i18n.test.ts、a11y.test.tsx、BoardView/compare/workflows/schedules/UsageDashboardView/App 测试全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 WorkspaceHeader 与看板表格防换行/防裁切及统一侧栏样式单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-126.md，向我汇报分支名、验收摘要与遗留问题。
```

## 38. `v0.7.0-W1` 皮肤进阶、多模型竞技场、通用 `/btw` 与协作流进阶（4 路独立 worktree 并行，零业务文件冲突）

四路任务已按文件边界与协议模块彻底隔离（`WP-129` 独占 `skins.rs` + `features/skins/**` + `FolderIcons.tsx` + `status.tsx` + `AppShell.tsx`、`WP-130` 独占 `compare.rs` + `features/compare/**`、`WP-131` 独占新 `side_question.rs` + `SideQuestion.tsx` + `ConversationHeader.tsx` + `Composer.tsx`、`WP-132` 独占 `workflow.rs` + `features/workflows/**` + `TaskRow.tsx`），均严守零 SQLite 迁移、零新增依赖、不触碰 `ipc.rs`/`events.rs`。直接按对应目录打开 4 个会话并粘贴下方提示词即可同时并行开发：

### WP-129 皮肤引擎进阶表达力（工作区 `/home/chentao/projects/Braid-wp129`）

```text
你负责 Braid 项目的工作包 WP-129（皮肤引擎进阶表达力：1. 会话执行中 6 种动效 spinner/pulse/orbit/wave/beam/sparkle + statusRunning 图标插槽；2. 项目文件夹 4 种样式与 4 枚自定义图标插槽 folderClosed/folderOpen/folderRemote/folderScheduled；3. 左侧 Dock 栏 5 种风格与补齐底部 navThemeToggle/navQuota 实现 10 槽全量自定义图标；4. 零脚本 GPU 动态背景 aurora/particles/petals/grid/ripples 与安全 .gif 动图放行；5. 已安装皮肤卡片视觉缩略图——SkinSummary 新增 previewAsset，对齐「发现皮肤」卡片展示真实背景图缩略图，无图内置皮肤展示同高度迷你配色预览图并保留 5 色色条；6. 可视化皮肤工坊动效/样式编辑实时预览与社区商店大图预览弹窗）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp129），分支 wp/129-skin-expressive，已基于最新 main，兼容追加契约 v1.48（仅修改独立模块 crates/braid-protocol/src/skins.rs 与 export-types.rs），零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md、docs/tasks/WP-129-skin-expressive.md。
2. 查看关键源码：
   - Rust：crates/braid-protocol/src/{skins.rs, bin/export-types.rs}、crates/braid-core/src/{skins.rs, skin_store.rs}
   - 前端：apps/desktop/src/stores/skins.ts、apps/desktop/src/features/skins/{runtime.ts, SkinIcon.tsx, SkinsSection.tsx, SkinStudioDialog.tsx, skins.css}、apps/desktop/src/features/sidebar/FolderIcons.tsx、apps/desktop/src/components/ui/status.tsx、apps/desktop/src/app/AppShell.tsx
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 ipc.rs、events.rs、workflow.rs、compare_verify.rs、braid-store/**、session.rs、compare.rs、features/{compare,workflows,conversation,composer}/**、TaskRow.tsx、docs/STATUS.md 及依赖文件；修改 AppShell.tsx 时仅挂载 <SkinDynamicBackdrop /> 与底部 2 枚 Dock <SkinIcon>，保持既有主题锁定逻辑。
- 安全与无障碍红线：绝对零皮肤 JS 执行；.gif 严格校验 GIF87a/GIF89a 文件头与体积上限（单图 <= 8 MiB、总包 <= 25 MiB）；动态背景与执行动效在 prefers-reduced-motion: reduce 或窗口失焦时自动暂停/退化；CSS 100% 仅使用 styles/tokens.css 变量。
- 契约变更后务必运行 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾追加 v1.48；若升级 2–3 套社区样例皮肤，务必运行 node scripts/build-skin-marketplace.mjs 并确保 cargo test -p braid-core --lib skin_store 全绿。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 与前端专项单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-129.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-130 多模型对比分屏竞技场升级（工作区 `/home/chentao/projects/Braid-wp130`）

```text
你负责 Braid 项目的工作包 WP-130（多模型对比分屏竞技场升级：1. 后端与 Mock 放宽候选上限至 2–8 并保障多候选同基线并发创建与回滚；2. 新建对比页支持「同 Agent 批量多模型快选」一键追加多个模型；3. 弹性分屏布局切换——并排滚动 2/3/4 列与多行网格、单列聚焦放大与 Esc 退出、候选列隐藏/恢复、基准列固定置左、同步滚动开关；4. 候选 1–5 星快速评分与评测备注持久化（兼容盲评模式）及一键导出干净 Markdown 评测报告）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp130），分支 wp/130-multi-model-arena，已基于最新 main，零契约变更、零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/03-ui-design.md、docs/tasks/WP-130-multi-model-arena.md。
2. 查看关键源码：
   - Rust：crates/braid-core/src/compare.rs
   - 前端：apps/desktop/src/lib/ipc/mock.ts（仅 compareCreate 处）、apps/desktop/src/stores/compare.ts、apps/desktop/src/features/compare/{CompareLauncher.tsx, CompareView.tsx, CompareColumn.tsx, CompareVerifyBar.tsx, compare.css, compare.test.tsx}
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 braid-protocol/**、packages/protocol-ts/**、braid-store/**、session.rs、skins.rs、workflow.rs、core.rs、features/{skins,workflows,conversation,composer,sidebar}/**、AppShell.tsx、docs/STATUS.md 及依赖文件。
- 设计与体验红线：这是面向同一任务多模型能力横评的竞技场升级，不是通用异任务分屏；CSS 100% 仅使用 styles/tokens.css 变量并自然兼容深浅主题与皮肤毛玻璃；评分/备注按 comparisonId 隔离落盘且删除对比时同步清理；盲评模式下隐藏真实模型身份直到揭晓。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 6–8 候选并发/超限/回滚单测与前端批量选模型/布局切换/聚焦/隐藏/固定/评分/导出专项单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-130.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-131 全 Agent 通用 `/btw` 旁路提问（工作区 `/home/chentao/projects/Braid-wp131`）

```text
你负责 Braid 项目的工作包 WP-131（全 Agent 通用 /btw 旁路提问：1. 新增独立协议模块 side_question.rs 契约 v1.49 与 task_side_question_v2，保持旧 task_side_question 完全兼容；2. 新建 crates/braid-core/src/side_question.rs 双轨引擎——优先原生 mcode/session/btw，无原生/休眠/切其他 Agent 时走隔离只读一次性临时会话，有界 6,000 字符上下文快照、强制 Ask 自动拒签审批、90s 超时与退出必 shutdown()、绝不污染主会话与阻塞主轮次；3. 前端全 Agent 顶栏开放旁路提问入口，支持 Composer 输入框键入 /btw <问题> 即刻直达旁路提问而不入队/不打断运行中主轮次，展示 10 条会话历史、Markdown 渲染、模式徽章与可选切 Agent 答疑）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp131），分支 wp/131-universal-btw，已基于最新 main，兼容追加契约 v1.49（独立模块 side_question.rs），零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md、docs/tasks/WP-131-universal-btw.md。
2. 查看关键源码：
   - Rust：crates/braid-protocol/src/{lib.rs, bin/export-types.rs}、crates/braid-core/src/{lib.rs, core.rs, session.rs}、apps/desktop/src-tauri/src/commands/mod.rs
   - 前端：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/features/conversation/{SideQuestion.tsx, side-question.css, ConversationHeader.tsx, ConversationHeader.test.tsx}、apps/desktop/src/features/composer/Composer.tsx
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 ipc.rs、events.rs、skins.rs、workflow.rs、braid-store/**、skins.rs/compare.rs/workflow.rs（braid-core）、features/{skins,compare,workflows,sidebar}/**、AppShell.tsx、docs/STATUS.md 及依赖文件；修改 session.rs 时仅增供 side_question.rs 读取活跃句柄的极简只读辅助方法，严禁改动主轮次/流式/审批核心逻辑。
- 安全与隔离红线：隔离只读路径绝不向 SQLite tasks/turns/events 写入任何记录、绝不持有主任务锁、审批回调一律自动拒绝、无论成功/报错/超时都必须调用 session.shutdown() 杜绝僵尸进程泄漏；校验 SSH/本地主机隔离。
- 契约变更后务必运行 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾追加 v1.49。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 双轨/隔离/拒签/防泄漏/主机校验离线单测与前端全 Agent 入口及 Composer /btw 拦截单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-131.md，向我汇报分支名、验收摘要与遗留问题。
```

### WP-132 跨 Agent 协作流（Workflows）与编排进阶（工作区 `/home/chentao/projects/Braid-wp132`）

```text
你负责 Braid 项目的工作包 WP-132（跨 Agent 协作流与编排进阶：1. 自定义协作模板便携 JSON 导出与安全导入——复用 DAG 无环与上限校验、分配新 ULID 绝不覆盖旧模板；2. 单会话一键「转入跨 Agent 协作流」——CreateWorkflowRunInput 新增 source_task_id 将已有空闲会话直接作为 Stage 1 已完成节点复用成果不重复提问，并在 WorkflowLauncher 下拉选择器 + 侧栏 TaskRow 右键菜单提供双入口；3. 阶段级独立 Git Worktree 隔离开关与只读保护联动；4. 显式人工触发阶段 braid.json scripts.check 自动验收，将 check_passed/check_summary 持久化展示并自动注入下游阶段提示词）。
当前工作区是该工作包专用的 git worktree（/home/chentao/projects/Braid-wp132），分支 wp/132-workflows-advanced，已基于最新 main，兼容追加契约 v1.50（仅修改独立模块 crates/braid-protocol/src/workflow.rs 与 export-types.rs），零 SQLite 迁移、零新增依赖。请不要自动派生子代理。

开工前：
1. 阅读 AGENTS.md、docs/02-architecture.md、docs/03-ui-design.md、docs/tasks/WP-132-workflows-advanced.md。
2. 查看关键源码：
   - Rust：crates/braid-protocol/src/{workflow.rs, bin/export-types.rs}、crates/braid-core/src/{workflow.rs, project_hooks.rs, core.rs}、apps/desktop/src-tauri/src/commands/{workflow.rs, mod.rs}
   - 前端：apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}、apps/desktop/src/stores/workflows.ts、apps/desktop/src/features/workflows/{templates.ts, WorkflowLauncher.tsx, WorkflowsView.tsx, WorkflowTemplateEditorDialog.tsx, workflows.css, workflows.test.tsx}、apps/desktop/src/features/sidebar/TaskRow.tsx
3. 读完任务卡和相关源码后直接连续推进实现，无需停下来等确认。

规则与红线：
- 严格守住任务卡第 2 节文件边界：绝不修改 ipc.rs、events.rs、skins.rs、side_question.rs、braid-store/**、session.rs、skins.rs/compare.rs（braid-core）、features/{skins,compare,conversation,composer}/**、AppShell.tsx、FolderIcons.tsx、docs/STATUS.md 及依赖文件；修改 TaskRow.tsx 时仅追加右键菜单「转入跨 Agent 协作」项。
- 正确性与安全红线：阶段验收必须复用 project_hooks::run_project_script 并在用户显式点击按钮时执行（严禁静默自动跑命令）；source_task_id 必须校验任务存在、未归档、非运行态且同工作区，且绝不向原会话重复发首轮提示词；CSS 100% 仅使用 styles/tokens.css 变量并兼容皮肤毛玻璃。
- 契约变更后务必运行 pnpm gen:types 并在 docs/contracts/CHANGELOG.md 末尾追加 v1.50。
- 不要推送远端、不要合并 main、不要打 tag；按阶段在本分支提交。
- 完成后补全 Rust 导入导出/source_task_id/Worktree/阶段验收注入单测与前端全链路单测，运行完整 pnpm check 全绿，编写 docs/handoff/WP-132.md，向我汇报分支名、验收摘要与遗留问题。
```
