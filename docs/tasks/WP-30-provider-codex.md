# WP-30 Codex Provider

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust |
| 依赖 | WP-23 |
| 预估 | 3 会话·天 |
| 分支 | `wp/30-codex` |

## 目标
通过 `codex app-server` 接入 Codex，实现与 agy 同等的会话体验。这是 Braid "同时用两边模型"的核心。

## 负责范围
`crates/braid-provider-codex/**`、`fixtures/sessions/codex-*.jsonl`、`fixtures/raw/codex-*.jsonl`

## 已核实事实（2026-12-04，codex-cli 0.173.0）
- 可执行文件：`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`。
- `codex app-server` 标注 experimental；子命令 `generate-json-schema`、`generate-ts` 可导出协议定义；支持 `-c key=value` 覆盖配置。
- 另有 `codex exec`（非交互）、`codex login`、`codex doctor`。

## 交付物
1. **第一步**：生成协议定义并入库：
   ```powershell
   codex app-server generate-json-schema --out crates/braid-provider-codex/schema
   ```
   基于 schema 写 `MAPPING.md`：每个请求、通知、服务端请求如何映射到 Braid 的 `Provider` 方法与 `TaskEvent`。
2. **版本门槛**：probe 时读取版本，低于验证过的最低版本则状态为 Error 并提示升级。
3. **Provider 实现**（直接实现 `Provider` trait，复用 `braid-core::process`，传输层可参考 braid-acp 的 JSON-RPC 实现）：probe（含登录状态，参考 `codex login status` 或 app-server 账户接口）、list_models、start（新 thread）、resume（恢复 thread）、prompt（turn）、cancel（中断 turn）、审批往返、模型 / 强度 / 审批策略设置、token 用量与 rate limit → `UsageUpdated`。
4. 审批策略映射写入 MAPPING.md（Ask / AutoEdit / FullAuto 对应 Codex 的 approval policy 与 sandbox 配置）。
5. 录制 3 个真实场景为 fixtures，回放测试。
6. 在 `src-tauri` 的 Provider 注册处加一行（在 handoff 中说明，由合并者确认）。

## 验收标准
- [ ] 本机 probe Ready，模型列表正确。
- [ ] 真机：问答、改文件、执行命令审批、取消、恢复 thread 均正常。
- [ ] 同时运行 agy 与 Codex 各 3 个任务，互不影响。
- [ ] 前端零改动即可使用（如需改动说明原因）。

## 交接
`docs/handoff/WP-30.md`、`MAPPING.md`。
