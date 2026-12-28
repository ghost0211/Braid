# WP-149 珊瑚水族馆水面和生物动效

在独立工作树的 `wp/149-aquarium-depth` 分支改进已有实时预设。

## 负责范围

- `apps/desktop/src/features/skins/` 下水族馆场景、绘制及测试，`apps/desktop/src/styles/tokens.css` 的水族馆色板
- `e2e/coral-aquarium.spec.ts`、本卡、WP-149 交接与预览

## 验收

1. 水面有连续波动、反光与透射光变化，暂停时画面稳定。
2. 鱼转向时能看见正面、两侧眼睛和胸鳍，保留体宽、群游及鼠标交互。
3. 海龟有盾片、头颈、前后鳍，划水、抬鳍、滑行与速度联动。
4. 沿用现有实时皮肤包、帧率限制及减少动态设置。提供动态预览并运行专项测试与 pnpm check。
