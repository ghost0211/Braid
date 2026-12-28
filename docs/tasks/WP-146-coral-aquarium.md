# WP-146 珊瑚水族馆

在独立分支 `wp/146-coral-aquarium` 制作可安装的水族馆动态皮肤。在两侧珊瑚和开阔水域之间布置分层游鱼、气泡和水下光影，兼顾阅读和三栏一致性。

## 负责范围

- `marketplace/sources/coral-aquarium/**`、对应包和预览、市场目录和 README、市场构建脚本中的皮肤元数据
- 与新市场条目有关的目录断言、`e2e/coral-aquarium.spec.ts`
- 本任务卡、`docs/handoff/WP-146.md` 与 `docs/handoff/assets/wp146-*`

## 验收

1. 1080p 静音背景首尾衔接，鱼群、气泡和透光可见，有静态封面和缩略预览。
2. 验证市场安装、深浅主题、三栏圆角、动效播放与减少动态效果时的回退。
3. 其他皮肤不变，通过 `pnpm check`，记录交接并在独立分支提交。
