# WP-40 Claude Code 与通用 ACP Provider

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / W6 |
| 类型 | Rust |
| 依赖 | WP-30（参考其经验），WP-12 |
| 预估 | 2 会话·天 |
| 分支 | `wp/40-claude` |

## 目标
接入 Claude Code，并允许用户通过配置接入任意 ACP agent（FR-PRV-06）。

## 负责范围
`crates/braid-provider-claude/**`、通用 ACP 配置的设置 UI 片段 `features/settings/providers/GenericAcp.tsx`（新增）

## 交付物
1. **调研（先做，结论写 handoff 并等用户确认）**：截至开工时 Claude Code 的可行接入方式，例如社区 ACP 适配器、Claude Agent SDK、`claude -p --output-format stream-json`。比较稳定性、能力覆盖（审批、恢复、模型切换）、安装成本。本机当前未安装 claude CLI。
2. 按选定方案实现 `ClaudeFlavor` 或独立 Provider。
3. **通用 ACP**：`GenericAcpFlavor { name, command, args, env }`，用户在设置中添加后以 `acp:<name>` 注册；probe 通过运行 initialize 判定。
4. 录制 fixtures 与回放测试。

## 验收标准
- [ ] Claude Code 可完成问答、改文件、审批、取消。
- [ ] 用 agy 作为"通用 ACP"配置（`agy acp`）验证通用 Provider 可用。

## 交接
`docs/handoff/WP-40.md`。
