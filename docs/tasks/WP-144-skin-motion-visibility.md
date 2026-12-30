# WP-144 市场动态皮肤可见性检查与修复

分支 `wp/144-skin-motion-visibility`，工作区 `/home/chentao/projects/Braid-wp144`。

## 目标

检查标注动态的市场皮肤在应用后是否真正产生可见变化，排查强度、速度、初始分布及面板遮挡。区分静态商店预览与应用后背景。

## 负责范围

- `apps/desktop/src/features/skins/{SkinDynamicBackdrop.tsx,skins.css,skins.test.tsx,SkinDiscoverPanel.tsx,skin-studio-store.test.tsx}`
- `apps/desktop/src/i18n/{zh-CN,en}.ts` 的皮肤相关文案
- `e2e/skin-motion.spec.ts`、本任务卡及 `docs/handoff/WP-144.md`

## 验收

1. 逐一测试市场动态皮肤及其支持的深浅模式。比对不同时间点的实际画面。
2. 调整可见性不足的动效，保留强度、速度、失焦暂停和减少动态效果的语义，保证正文可读。
3. 增加回归测试，执行 `pnpm check`，记录证据并在本分支提交。
