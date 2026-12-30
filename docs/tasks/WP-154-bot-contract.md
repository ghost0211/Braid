# WP-154 · Bot 契约、IPC 客户端与 Mock

W0 · 分支 `wp/154-bot-contract` · 前置 [WP-153](../handoff/WP-153.md)。

本轮唯一契约写入者。让存储、核心逻辑和 React 从同一份输入输出样例起步。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `docs/contracts/CHANGELOG.md`、`crates/braid-protocol/src/{bots.rs,lib.rs,bin/export-types.rs}`、协议测试与 `packages/protocol-ts/src/generated/**`（仅生成）。
- `apps/desktop/src/lib/ipc/{types.ts,tauri.ts,mock.ts,index.ts}`、`apps/desktop/src/lib/ipc/mock/bots*.ts`、`fixtures/bots/**`。
- 真实命令实现及注册留给 WP-159。本包不挂载 UI，不改远控线协议或既有 Task 枚举。
- 本包交接 `docs/handoff/WP-154.md` 与证据 `docs/handoff/assets/wp154-*`。

## 实现与下游接口

1. 先按架构 §10 在变更日志追加动机、影响包、兼容性与下一空闲版本。仅追加，破坏性变更先询问用户。依技术方案 §2–§6 固定类型、序列化、各命令参数、限制、分页、版本、状态、错误原因与验收语义。
2. 生成 ts-rs 类型。BraidApi、tauriApi、createMockApi 三者同步。固定 bot_list 的轻量摘要、待办和活动任务映射，避免为状态点加载正文。给出计划样例、非法输入和确认后完整 Run 样例。
3. 提供可重置的内存 mock，支持编辑、重试去重、确认、部分失败、取消、验收和版本冲突。关联任务可通过现有 mock taskGet/事件查询，控制用例不依赖真实计时。交接列出命令映射表、fixture 路径和行为差异。

## 验收

1. serde 往返与 TS 生成检查通过，既有 Task、Settings、Workflow 和网关载荷保持兼容。
2. 技术方案 §3 的每个命令都有 mock 和真实 invoke 映射，参数拼写有测试。重放同一请求返回同一 Run，过期修改被拒绝。
3. 覆盖直接回答、两项计划、待审批、部分失败、预算不足、取消与恢复后的列表。mock 不读磁盘、不调用 CLI。

专项运行 `pnpm gen:types`、`pnpm --filter @braid/protocol-ts check:types`、`cargo test -p braid-protocol` 及 mock 单测。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
