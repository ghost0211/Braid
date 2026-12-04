# WP-13 agy Provider

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | Rust |
| 依赖 | WP-12、SP-01 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/13-agy` |

## 目标
基于 `AcpProvider` 实现 `AgyFlavor`，接入 Antigravity CLI（agy），并用真实会话产出 fixtures。

## 负责范围
- `crates/braid-provider-agy/**`
- `fixtures/sessions/agy-*.jsonl`、`fixtures/raw/agy-*.jsonl`（新增文件，不改已有 fixture）

## 已核实事实（agy 1.5.23，来源 [research/agy-acp.md](../research/agy-acp.md)）
- 可执行文件：`%LOCALAPPDATA%\agy\bin\agy.exe`（PATH 中也可找到）。
- `agy acp` **不接受** `--model`、`--mode`、`--effort`，传入即报错退出。模型、思考强度、模式只能在会话内设置：`session/new` 返回 `configOptions`（`model`、`thought_level`、`mode`），用 `session/set_config_option` 或 `session/set_mode` 设置。
- `initialize` 不检查认证，**不能**用它判断登录状态。`agy models` 的进度提示走 stderr，stdout 是纯净 TSV `<id>\t<显示名>`。
- 模型列表中既有带强度后缀的（`-low/-medium/-high/-xhigh`），也有无后缀的（`gemini-pro-orchestrator*`）。
- 审批选项只有 `allow_once`、`reject_once`。默认模式下工作区内编辑不弹审批，执行命令弹审批。
- `--dangerously-skip-permissions` 可完全跳过审批。
- 计划不通过 `sessionUpdate: "plan"` 推送，而是 `name == "update_steps"` 的 tool_call，步骤在 `rawInput.steps`。
- 向 `--app-data-dir` 传绝对路径会崩溃；`--log-file` 的父目录必须存在，否则日志全部打到 stderr。
- 宿主环境可能注入 `AGY_*`、`ANTIGRAVITY_*`、`JETSKI_*` 环境变量，会污染子进程。
- Windows 下凭据存放在系统凭据管理器，不随 `--app-data-dir` 隔离，所以未登录状态的精确报错尚未取得样本。

## 交付物
1. **`AgyFlavor::probe`**：查找可执行文件 → `agy --version` → `agy models`（成功即视为已登录，结果顺便缓存给 `list_models`）。失败时依据 stderr 与退出码判定 NotLoggedIn 或 Error；修复指引写"在终端运行 `agy` 完成登录"（或 `agy acp --login`）。
2. **`list_models`**：解析 TSV，把同一模型族按强度后缀聚合为一个 `ModelInfo`（`efforts` 列表），无后缀模型 `efforts` 为空；记录 id 拼接规则。
3. **`launch`**（只含进程级参数）：`agy acp`；FullAuto 加 `--dangerously-skip-permissions`；`--log-file` 指向 Braid 日志目录（先建父目录）；附加用户配置的额外参数与环境变量；剥离 `AGY_*`、`ANTIGRAVITY_*`、`JETSKI_*`。
4. **`configure_session`**：按 `SessionSpec` 依次设置 model、thought_level、mode。审批策略映射：Ask → `default`，AutoEdit → `accept-edits`，FullAuto 已由启动参数处理。设置失败降级为 Notice，不中断会话。
5. **`extra_mapping`**：`update_steps` tool_call → `PlanUpdated`。
6. **录制**：`examples/record.rs`（或 `#[ignore]` 测试），在临时仓库用便宜模型跑 3 个场景（纯问答、读改文件、触发命令审批），产出 `fixtures/raw/agy-*.jsonl` 与映射后的 `fixtures/sessions/agy-*.jsonl`。
7. 基于录制报文的回放测试。
8. crate 内 `README.md`：上面所有约定。

## 验收标准
- [ ] 本机 probe 显示 Ready、版本 1.5.x，模型列表聚合正确（含无后缀模型）。
- [ ] 真机测试（`cargo test -p braid-provider-agy -- --ignored`）：问答、文件修改、命令审批允许 / 拒绝、取消、切换模型与强度、resume 后配置被重新应用。
- [ ] 真机测试：3 个 Ask 任务共用 1 个 agy 进程，1 个 FullAuto 任务落在另一个进程。
- [ ] 回放测试不依赖网络，可在 CI 运行。
- [ ] 把可执行路径配置成不存在的文件时，probe 返回 NotInstalled 且有安装指引。

## 遗留（不阻塞验收）
未登录状态的精确报错需要在干净的未登录环境补测，拿到样本后固化判定逻辑。

## 交接
`docs/handoff/WP-13.md`：登录判定方式、模型与模式设置方式、ACP 实现与规范的差异清单。
