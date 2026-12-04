# Braid 契约变更记录

## v1 · 2026-12-04 · WP-01

冻结架构第 4～6 节的领域模型、Provider 接口与 IPC。该版本是 W1 各工作包的共同依赖。

- 补全草案中被引用的 `NoticeLevel`、`Theme` 和 `Density`。补上 WP-21 引导所需的 `Settings.onboarded`，反序列化缺省值为 `false`。
- 确定 Serde 线格式。事件使用 `type` 判别字段，字段与变体使用 camelCase。内容块、工具输出和文件变更沿用外部标签。TS 的长整数映射为 `number`，任意 JSON 工具输入为 `unknown`。
- 明确 `task_list` 的筛选字段、`task_update` 的补丁字段、命令参数包装、通知负载和结构化错误。以第 4.5 节的完整 `FileDiff` 为准，补齐 `file_read` 的具名 DTO。
- 依据 WP-31 和 WP-41 的任务卡补齐 worktree 与 terminal 的命令签名。终端输出使用 Tauri Channel，前端提供回调。
- 补全 `EventSink` 的构造器和 `SinkMessage`，明确 Provider 的结构化错误类型。
- 受影响的下游工作包包括 WP-02、WP-10、WP-11、WP-13、WP-14、WP-15、WP-16、WP-17、WP-18、WP-19、WP-20、WP-21、WP-30、WP-31、WP-32、WP-40、WP-41。Mock fixture 以 `crates/braid-protocol/tests/samples/` 的事件 JSON 为准。
