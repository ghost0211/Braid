# WP-150 海风磨坊实时叶片

在独立工作树的 `wp/150-windmill-live-sails` 分支修复风车转动卡顿。基于 `wp/149-aquarium-depth`。

## 背景

海风磨坊 1.x 把叶片预先编码进 1080p、30 fps 的 VP9 视频。叶片是刚体匀速转动，视频每帧叶尖移动约 3.5 px。解码或合成一旦掉帧，跳动就翻倍。在 144 Hz 等刷新率下，30 fps 无法均匀分配到每次刷新。

## 负责范围

- `crates/braid-protocol/src/skins.rs`、生成的 TypeScript、`docs/contracts/CHANGELOG.md`：`SkinBackgroundMotionKind` 追加 `windmill`
- `apps/desktop/src/features/skins/` 下的风车叶片、视频背景分组、皮肤工坊选项及测试，`i18n` 中的选项名
- `marketplace/sources/windmill-coast/`、市场构建脚本的最低版本与动效校验、重建出的市场包与目录
- 客户端版本 0.8.7（`Cargo.toml`、`Cargo.lock`、`apps/desktop/package.json`、`tauri.conf.json`）
- `crates/braid-core/src/skin_store.rs` 中的市场安装测试期望
- `e2e/windmill-coast.spec.ts`、本卡、WP-150 交接与预览

## 验收

1. 叶片和墙面投影由合成器按屏幕刷新率转动，与壁纸轴心对齐，外观与 1.x 一致。
2. 窗口失焦时暂停，减少动态时停在初始角度，跟随用户调整的透明度、模糊和遮罩。
3. 视频只保留云、海、草和光照，循环无跳变，体积和码率低于 1.x。
4. 市场包升至 2.0.0，最低客户端 0.8.7，旧客户端继续使用 1.2.0。
5. 专项测试和 `pnpm check` 通过。
