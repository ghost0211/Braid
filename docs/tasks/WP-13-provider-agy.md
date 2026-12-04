# WP-13 agy Provider

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | Rust |
| 依赖 | WP-12 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/13-agy` |

## 目标
基于 `AcpProvider` 接入 Antigravity CLI（agy），并用真实会话产出 fixtures。

## 负责范围
- `crates/braid-provider-agy/**`
- `fixtures/sessions/agy-*.jsonl`、`fixtures/raw/agy-*.jsonl`（新增文件，不改 WP-02 已有 fixture）

## 已核实事实（2026-12-04，agy 1.5.23）
- 可执行文件：`%LOCALAPPDATA%\agy\bin\agy.exe`（PATH 中也可找到）。
- `agy acp` 启动 ACP stdio server，相关参数：`--dangerously-skip-permissions`、`--add-dir`、`--agent`、`--sandbox`、`--process-per-session`、`--log-file`、`--disable-telemetry`。
- `agy models` 输出 `<id>\t<显示名>`，id 形如 `gemini-4-neon-high`、`claude-opus-5-5-medium`，后缀即思考强度。
- 交互模式另有 `--model`、`--effort`、`--mode (accept-edits|auto|plan)`，**acp 子命令的 help 中没有列出这三个参数**，需验证模型、模式在 ACP 中如何设置（预期通过 session/new 返回的 modes/models 与 set 接口）。
- `agy usage` 显示配额。

## 交付物
1. `AgyFlavor: AcpFlavor`：
   - `probe`：查找可执行文件 → `agy --version` → 判断登录状态（先调研可靠方式：例如 ACP initialize 返回的 authMethods、或 `agy models` 是否报错），给出 `status_detail` 修复指引。
   - `list_models`：解析 `agy models`，把同一模型族按强度后缀聚合为一个 `ModelInfo`（`efforts` 列表），记录 id 拼接规则。
   - `launch`：`agy acp`，FullAuto 时加 `--dangerously-skip-permissions`，附加用户配置的额外参数与环境变量；日志写入 Braid 数据目录。
2. 模型、模式、强度在 ACP 会话中的设置方式：调研并实现，写入 crate 内 `README.md`。
3. **录制**：写一个 `#[ignore]` 测试或 `examples/record.rs`，对真实 agy 跑 3 个场景（纯问答、读改文件、触发审批），产出原始报文 `fixtures/raw/agy-*.jsonl` 和映射后的事件 `fixtures/sessions/agy-*.jsonl`。
4. 基于录制报文的回放测试：喂给 AcpMapper，断言事件序列。

## 验收标准
- [ ] 本机 probe 显示 Ready、版本 1.5.x，模型列表聚合正确。
- [ ] 真机测试（`cargo test -p braid-provider-agy -- --ignored`）：一轮问答、文件修改、审批允许 / 拒绝、取消均正常。
- [ ] 回放测试不依赖网络，可在 CI 运行。
- [ ] 卸载或改名 agy 后 probe 返回 NotInstalled 且有安装指引。

## 交接
`docs/handoff/WP-13.md`：登录检测方式、模型与模式设置方式、ACP 实现与规范的差异清单。
