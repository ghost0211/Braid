# WP-152 解耦后皮肤显示兼容性

分支 `wp/152-skin-scene-compat`。检查市场皮肤切换到分层渲染后的显示，重点修复珊瑚水族馆。

## 负责范围

- `apps/desktop/src/features/skins/` 的场景承载、背景样式与相关测试
- `e2e/coral-aquarium.spec.ts`、`e2e/skin-motion.spec.ts`
- 本卡、交接 `docs/handoff/WP-152.md` 与 `docs/handoff/assets/wp152-*`

## 验收

1. 水族馆在深浅主题保持透明叠加、实时绘制和状态图标动效。失焦、减少动态、恢复和切换正常。
2. 检查其余市场皮肤，保证明亮壁纸上标题栏、导航和侧栏可读，兼容独立侧栏与窄窗抽屉。
3. 保留沙箱隔离、现有契约和皮肤包。通过专项回归和 `pnpm check`，在独立分支交接并提交。
