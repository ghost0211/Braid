# WP-145 海风磨坊环境动效与侧栏圆角

分支 `wp/145-windmill-breeze`，独立工作区 `/home/chentao/projects/Braid-wp145`。

## 目标

保留风车构图、转速、各层透明度和显示微调。增加慢云、海面反光、随风摆动的草穗及缓慢变化的日照。带独立背景的桌面项目与会话侧栏沿用主面板、右面板的圆角与底部留白。

## 负责范围

- `marketplace/sources/windmill-coast/**`、对应包与预览、`marketplace/{registry.json,mock-catalog.json,README.md}`
- `apps/desktop/src/features/skins/{skins.css,skin-studio-store.test.tsx}`、`e2e/windmill-coast.spec.ts`
- 本任务卡、`docs/handoff/WP-145.md` 和 `docs/handoff/assets/wp145-*`

## 验收

1. 静音 1080p 视频可循环。比对风车位置、尺寸和速度，检查各环境动效及首帧封面。
2. 主窗口三栏圆角、上下边缘一致。验证深浅模式、窄窗抽屉、减少动态效果和恢复默认皮肤。
3. 打包、安装验证，其他市场包无变化。执行 `pnpm check`，记录证据并在分支提交。
