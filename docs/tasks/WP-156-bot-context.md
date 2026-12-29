# WP-156 · Markdown 记忆与计划校验

W1 · 分支 `wp/156-bot-context` · 前置 [WP-154](WP-154-bot-contract.md)。

给 WP-158/159 提供可独立测试的记忆服务、提示组装和计划校验。此包不调用 Agent。

先读 [派工计划](../06-bots-plan.md)、[技术方案](../07-bots-design.md) 和前置交接。

## 负责范围

- `crates/braid-core/src/lib.rs` 的模块注册、`crates/braid-core/src/bot_context.rs`、`crates/braid-core/src/bot_context/**` 和 `crates/braid-core/tests/bot_context*.rs`。
- 从 Store 的 DataPaths 取根目录，不依赖 WP-155 的新仓储。优先使用已装 serde、sha2、tempfile 等，注意区分 dev-dependencies。
- 本包交接 `docs/handoff/WP-156.md` 与证据 `docs/handoff/assets/wp156-*`。

## 实现与下游接口

1. 按技术方案 §5 实现读取、带预期版本保存、清空、原子替换和冲突报告。根目录与规范 ID 由调用方提供，校验后仅操作固定文件，拒绝前端任意路径。
2. 输出协调与 Worker 两类有界上下文。分隔任务、规则、获准记忆与外部材料。定义初始计划解析和编辑后复核两个入口，只接收显式传入的白名单及数量限制。
3. 给 158/159 列出模块导出、输入、返回值及错误。用公开且有文档的纯服务接口或其他可编译的模块组织方式让本包独立通过检查，不留临时绕过。

## 验收

1. 临时目录验证空记忆、清空、外部修改、并发保存、写失败、非法 UTF-8、超限、中文空格、不同 Bot 及链接越界。平台相关测试写明实测范围。
2. 共用 154 的 JSON 样例。重复键、未知字段、重复项 ID、未授权目标、嵌套、额外文字、超限和注入配置均拒绝。
3. 两个项目使用不同标记，检查组装结果和错误输出。模型文本不能自动改文件，实际写入只经显式保存。

专项运行 `cargo test -p braid-core bot_context`，确认筛选命中新增测试。

逐项记录结果，运行 `pnpm check`，按 [模板](../handoff/TEMPLATE.md) 交接并在独立 worktree 本地提交。遵守 AGENTS.md，不改 STATUS、不推送、不合并 main。
