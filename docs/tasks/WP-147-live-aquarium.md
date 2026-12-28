# WP-147 实时水族馆

分支 `wp/147-live-aquarium`。在客户端实现可复用的实时场景调度和 aquarium 预设，升级珊瑚水族馆。皮肤包不执行脚本。

## 负责范围

- `docs/contracts/CHANGELOG.md`、`crates/braid-protocol/src/skins.rs` 及对应生成类型
- `apps/desktop/src/features/skins/**`、`styles/tokens.css`、`i18n/{zh-CN,en}.ts`、`e2e/coral-aquarium.spec.ts`
- `scripts/build-skin-marketplace.mjs`、水族馆源包、市场包、预览和目录、市场 README
- 本任务卡、WP-146 历史链接、WP-147 交接文档及其预览素材

## 验收

1. 鱼群实时随机游动、跟随和避让，鼠标移动和停留产生不同反应，能看到发光水母、额外动物、气泡、水草和光影。无视频回放。
2. 工坊可选预设，支持速度与强度，失焦和减少动态时停帧，限制帧率和分辨率，切换皮肤回收资源。深浅主题和三栏圆角正常。
3. 同步契约、mock、市场包与预览，验证安装及原有动效兼容。执行专项测试及 pnpm check，在工作分支交接并提交。
