# WP-148 水族馆升级兼容

分支 `wp/148-aquarium-compat`。修复旧客户端安装新版珊瑚水族馆后只剩底图的问题，并验证重新启动后的状态。

## 负责范围

- `crates/braid-core/src/{skins,skin_store}.rs` 及皮肤安装与兼容测试、旧版保存的清单样本
- `apps/desktop/src/features/skins/**`、`e2e/coral-aquarium.spec.ts`
- 区分不支持实时预设的 0.8.5 与支持预设的本地构建所需的版本字段（Cargo.toml、Cargo.lock、桌面 package.json 与 tauri.conf.json），不打标签或发布。
- 水族馆市场资源、目录、构建脚本和兼容包
- 本任务卡、`docs/handoff/WP-148.md`、相关历史链接和 `docs/handoff/assets/wp148-*`

## 验收

1. 确认正式版 0.8.5 的真实安装结果，验证旧版可用的恢复方案。
2. 实时客户端可恢复旧版安装时丢失的官方预设，正常配置和自定义皮肤保持不变。
3. 检查市场包、构建后的画面及暂停恢复，运行 pnpm check 并记录结果。
