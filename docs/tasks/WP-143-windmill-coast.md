# WP-143 海风磨坊动态皮肤

分支 `wp/143-windmill-coast`，独立工作区 `/home/chentao/projects/Braid-wp143`。

## 目标

给 Braid 新增一套风车主题皮肤。通过 WP-142 已有的本地视频、封面与场景动效呈现持续转动的风车和海面反光。支持深浅主题，沿用已有的失焦暂停和减少动态效果逻辑。

## 负责范围

- `marketplace/sources/windmill-coast/**`、对应的包和预览、`marketplace/{README.md,registry.json,mock-catalog.json}`
- `scripts/build-skin-marketplace.mjs` 的视频背景打包、版本和预览处理
- `apps/desktop/src/features/skins/skin-studio-store.test.tsx`、`crates/braid-core/src/skin_store.rs` 的市场测试
- 本任务卡和 `docs/handoff/WP-143.md`

## 验收

1. 四叶风车绕固定轴连续转动，静音循环，静态封面与首帧一致。用 mock 版核对深浅色、失焦暂停和减少动态效果。
2. 市场构建通过对比度、资源校验，保留旧包，新增可导入的独立包。商店搜索、安装、激活、分页与筛选可用。
3. Rust 端到端测试验证包、视频和静态预览。执行 `pnpm check`，记录结果并在本分支提交。
