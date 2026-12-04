# WP-33 配额与用量

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M2 / W5 |
| 类型 | Rust + 前端 |
| 依赖 | WP-23 |
| 预估 | 1 会话·天 |
| 分支 | `wp/33-usage` |

## 目标
实现 FR-PRV-05、FR-CNV-08：在界面中看到各 Provider 的配额与每轮 token 用量。

## 负责范围
- `crates/braid-provider-agy/src/usage.rs`（新增）
- 与 WP-30 约定：Codex 的 rate limit 由 WP-30 产出 `UsageUpdated`，本 WP 只做展示
- `apps/desktop/src/features/usage/**`（新增）

## 交付物
1. agy：解析 `agy usage` 输出为 `ProviderUsage`（先记录真实输出样例到 `fixtures/raw/agy-usage.txt` 再写解析与测试）。
2. 前端：侧栏底部 Provider 状态点悬浮卡片显示配额条；标题栏可选显示；用量 ≥ 80% 时状态点变黄，≥ 95% 变红。
3. 会话轮次分隔中的 token 显示（若 WP-16 已做则只做核对）。
4. 定时刷新：每 5 分钟或每轮结束后。

## 验收标准
- [ ] agy 配额与 `agy usage` 命令输出一致。
- [ ] Codex 配额在有数据时显示。

## 交接
`docs/handoff/WP-33.md`。
