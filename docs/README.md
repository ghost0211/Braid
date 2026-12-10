# Braid 开发文档索引

这是 Braid 的内部开发文档索引。Braid 在本地桌面并行编排 Antigravity（agy）、OpenAI Codex、OpenCode、Pi Agent 与自定义 ACP Agent，支持通过 SSH 运行远端 agy 和 Codex。

[← 返回项目简介（README.md）](../README.md)

| 文档 | 内容 | 读者 |
|---|---|---|
| [01-requirements.md](./01-requirements.md) | 需求说明：目标、场景、功能需求（带编号与优先级）、非功能需求、版本范围 | 所有人 |
| [02-architecture.md](./02-architecture.md) | 技术架构、领域模型、Provider 抽象、IPC 契约、存储、git、安全 | 所有开发会话 |
| [03-ui-design.md](./03-ui-design.md) | 界面布局、页面清单、组件规格、视觉 token、快捷键、状态 | 前端开发会话 |
| [ui/mockup.html](./ui/mockup.html) | 静态高保真原型（主界面 / 看板 / 新建任务），浏览器打开 | 所有人 |
| [04-dev-plan.md](./04-dev-plan.md) | 里程碑、工作包清单、依赖图、并行规则、Git 流程、会话启动模板 | 用户、所有开发会话 |
| [05-roadmap.md](./05-roadmap.md) | `v0.2.1` – `v0.5.0` 后续产品演进路线图与技术选型（效率闭环、Tailscale 移动端、DAG 自动编排） | 用户、协调与规划会话 |
| [tasks/](./tasks/) | 每个工作包的独立任务卡 | 对应开发会话 |
| [SESSIONS.md](./SESSIONS.md) | 各波次开几个会话、worktree 准备命令、每个会话的提示词 | 用户 |
| [STATUS.md](./STATUS.md) | 进度看板 | 用户、所有开发会话 |
| [handoff/](./handoff/) | 每个工作包的交接说明 | 下游开发会话 |
| [../AGENTS.md](../AGENTS.md) | 开发会话共同约定 | 所有开发会话 |

## 快速开始（给用户）
1. 远端仓库：https://github.com/ghost0211/Braid.git，主分支 `main`。文档作为 main 的第一个提交。
2. 开 1 个会话做 WP-00 和 WP-01（串行）。合并到 main。
3. 为 W1 的 5 个工作包各开一个会话，每个会话用独立 worktree：
   ```powershell
   git worktree add ..\Braid-wp02 -b wp/02-mock
   ```
   第一条消息用 [04-dev-plan.md 第 6 节](./04-dev-plan.md) 的启动模板。
4. 按波次合并，每次合并后跑 `pnpm check`，并更新 STATUS.md。
