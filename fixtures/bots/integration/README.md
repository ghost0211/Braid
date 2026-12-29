# Braid Bots Integration Fixtures (WP-161)

本目录存放 WP-161 端到端联调、升级回退与发布核验所用的可重复样例数据与基线配置，供 Playwright (`e2e/bots.spec.ts`) 与 Rust 集成测试 (`crates/braid-core/tests/bots_integration.rs`) 共用或互相参照。

## 文件清单

| 文件 | 用途 | 消费方 |
|---|---|---|
| `handoff-inspector-scenario.json` | 对应 `docs/06-bots-plan.md` §1「交接检查员（Handoff Inspector）」两次连续委托的规范样例、记忆金丝雀、跨项目隔离样例与对抗反例载荷 | `e2e/bots.spec.ts`、`crates/braid-core/tests/bots_integration.rs` |
| `v0008-seed.sql` | 在 `crates/braid-store/migrations/0001..0008.sql` 之上构造真实 `user_version = 8` 历史数据（工作区、任务、轮次、事件、FTS5 搜索、定时任务、多 Agent 对比、协作流 JSON、设置、SSH 主机） | `crates/braid-core/tests/bots_integration.rs` |

## 脱敏与安全约定

- 所有样例不含真实个人路径、主机名、账号或真实密钥；安全拦截测试使用的凭据模式均为不可用于任何真实服务的合成金丝雀字符串。
- 本目录不修改 WP-154 冻结的 `fixtures/bots/{profiles,plans,runs}/**`。
