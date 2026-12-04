# WP-01 领域模型与接口契约

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M0 / W0 |
| 类型 | Rust + 前端 |
| 依赖 | WP-00 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/01-contracts` |

## 目标
把 [02-architecture.md](../02-architecture.md) 第 4、5、6 节落地为代码并冻结，成为所有并行工作包的共同依赖。

## 负责范围
- `crates/braid-protocol/**`
- `crates/braid-core/src/provider.rs`、`crates/braid-core/src/error.rs`、`crates/braid-core/src/lib.rs`（只导出这两个模块）
- `packages/protocol-ts/**`（生成物）
- `apps/desktop/src-tauri/src/commands/**`（存根）
- `apps/desktop/src/lib/ipc/types.ts`、`apps/desktop/src/lib/ipc/tauri.ts`、`apps/desktop/src/lib/ipc/index.ts`、`apps/desktop/src/lib/ipc/mock.ts`（空实现）
- `docs/contracts/CHANGELOG.md`

## 交付物
1. `braid-protocol`：第 4 节全部类型，`serde(rename_all = "camelCase")`，事件枚举 `serde(tag = "type")`，全部 `#[derive(TS)]` 并导出到 `packages/protocol-ts/src/generated/`。
2. `pnpm gen:types`：运行 ts-rs 导出；`pnpm check` 中加入"生成物与仓库一致"检查。
3. `braid-core/src/provider.rs`：`Provider`、`ProviderSession` trait，`SessionSpec`，`EventSink`（内部为 `tokio::sync::mpsc::UnboundedSender<SinkMessage>`，`SinkMessage { task_id, turn_id, event }`）。
4. `braid-core/src/error.rs`：`BraidError { code, message }`，实现 `Serialize`，定义常用 code 常量：`not_found`、`not_implemented`、`provider_unavailable`、`invalid_path`、`conflict`、`internal`。
5. `src-tauri/src/commands/`：按模块拆文件（provider、workspace、task、approval、git、diff、file、settings、diagnostics），第 6.1 节每个 command 一个函数，返回 `Err(not_implemented)`，并在 `mod.rs` 中统一注册到 `invoke_handler`。
6. 前端 IPC：
   - `types.ts`：`interface BraidApi`，方法与 6.1 一一对应（camelCase），事件订阅：`onTaskEvent`、`onTaskUpdated`、`onProviderUpdated`、`onNotification`，返回取消订阅函数。
   - `tauri.ts`：基于 `invoke` 与 `listen` 的完整薄封装。
   - `mock.ts`：导出 `createMockApi(): BraidApi`，暂时全部返回空数据（WP-02 实现）。
   - `index.ts`：`window.__TAURI_INTERNALS__` 不存在或 `VITE_BRAID_MOCK=1` 时使用 mock，导出单例 `api`。
7. 补充 command：`file_read(taskId, path) -> { text?: string, binary: bool, size: number }`，用于 Files 面板。
8. `docs/contracts/CHANGELOG.md`：记录 v1 冻结说明。

## 实现要点
- 所有时间戳用 i64 毫秒；ts-rs 中把 i64/u64 映射为 `number`（数值不会超过 2^53）。
- `serde_json::Value` 在 TS 中映射为 `unknown`。
- 为每个事件类型写一个 serde 往返测试，JSON 样例同时存成 `crates/braid-protocol/tests/samples/*.json`，供前端测试复用。

## 验收标准
- [ ] `cargo test -p braid-protocol` 通过，覆盖所有 `TaskEvent` 变体。
- [ ] `pnpm gen:types` 后 `git diff` 为空。
- [ ] 前端 `import type { TaskEvent } from "@braid/protocol-ts"` 可用，`BraidApi` 类型检查通过。
- [ ] Tauri 应用启动后，前端调用任一 command 能收到 `not_implemented` 错误对象。

## 交接
写 `docs/handoff/WP-01.md`：与架构文档的任何偏差（必须同步改 02-architecture.md 并记 CHANGELOG）。
