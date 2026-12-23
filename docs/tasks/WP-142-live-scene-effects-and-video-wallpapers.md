# WP-142：皮肤场景锚点微动效（灯火/炊烟/星芒/波光）与静音循环视频壁纸支持

- **分支**：`wp/142-live-scene-effects-and-video-wallpapers`
- **工作区**：`/home/chentao/projects/Braid-wp142`
- **契约版本**：兼容追加 **`v1.55`**（仅修改独立模块 `crates/braid-protocol/src/skins.rs` + `bin/export-types.rs`，绝不触碰 `ipc.rs` / `events.rs` / `workflow.rs` / `side_question.rs` / `git_draft.rs`；零 SQLite 迁移、零新增依赖）
- **推荐排期**：Wave 2（在 `WP-136` 合入 `main` 后创建分支，与 `WP-138`、`WP-140` 100% 零业务文件冲突）

---

## 1. 背景与目标

`v0.7.5` 与 `WP-136` 已将官方市场壁纸全面升级为高清 WebP 插画，并具备三层景深飘雪等全屏粒子动效。本工作包进一步将 Braid 皮肤引擎升级为「活场景（Living Scene）」级别：

### 目标 1：声明式「场景锚点微动效（`sceneEffects`）」（方案 A）
1. **协议扩展（`crates/braid-protocol/src/skins.rs`，契约 `v1.55`）**：
   - 新增枚举 `SkinSceneEffectKind`：
     - `"flicker"`：暖光炉火/灯笼摇曳闪烁（双频非周期呼吸 + 径向暖光晕）
     - `"smoke"`：烟囱袅袅炊烟（多缕柔焦烟团从锚点依次升起、随风微飘、渐大渐淡）
     - `"twinkle"`：星光/霓虹点缀微闪（柔和十字星芒或光点错峰闪烁）
     - `"glow"`：月晕/灯塔/光环柔和呼吸光晕
     - `"beam"`：灯塔/聚光灯柔和光束摆动或脉动
     - `"shimmer"`：湖面/运河/海面细微水平波光粼粼
   - 新增结构体 `SkinSceneEffect`：
     - `kind: SkinSceneEffectKind`
     - `x: f32`、`y: f32`（原图归一化坐标 `0.0..=1.0`，从左上角起算）
     - `size?: f32 | null`（相对原图宽度的比例，如 `0.01..=0.5`，缺省按类型给合理默认值）
     - `color?: string | null`（安全十六进制色值如 `#ffcf7a`，默认按类型自动配色）
     - `intensity?: f32 | null`（`0.1..=1.0`）
     - `speed?: f32 | null`（`0.25..=2.0`）
     - `angleDeg?: f32 | null`（可选方向角 `-180..=180`，用于 `smoke` 飘向或 `beam` 光束方向）
   - 在 `SkinBackgroundConfig` 末尾兼容追加可选字段：
     - `sceneEffects?: Vec<SkinSceneEffect>`（上限 `24` 个，防止滥用拖慢渲染；默认空列表）
     - `sceneAspectRatio?: f32 | null`（原图宽高比，如 `1.7778` 对应 16:9，前端也可从已加载壁纸 `naturalWidth / naturalHeight` 自动读取兜底）
   - 同步更新 `crates/braid-core/src/skins.rs` 的前向兼容预处理器（WP-136 落地后）与严格范围/颜色校验：未知未来 `sceneEffects[].kind` 优雅跳过、越界坐标或非法颜色值明确拒绝。
2. **窗口任意缩放零错位的像素级锚定渲染（`SkinDynamicBackdrop.tsx` & `skins.css`）**：
   - 新增与 `.app-shell::before`（`cover` + `background-position` + `scale(1.03)`）**几何完全一致的场景对齐容器**（例如通过原图宽高比与 `ResizeObserver` / 精确 `cover` 映射计算容器尺寸与偏移），确保窗口无论拉成 16:9、16:10、超宽屏还是窄屏，每个锚点 `(x, y)` **始终精确锁定在壁纸原图上的对应像素位置**（绝不漂移到空中或树上！）；
   - 所有 6 种局部微动效 100% 纯 CSS GPU 合成层（`transform` / `opacity`）实现，零脚本动画循环，**窗口失焦或最小化自动 `animation-play-state: paused`，`prefers-reduced-motion: reduce` 自动静止降级**。
3. **重点高清皮肤「活场景」升级（`marketplace/sources/**`）**：
   - **`winter-snow`（升至 `v2.1.0`，`minAppVersion: "0.7.6"` / 当前目标版本）**：
     - 精确标定 `winter-snow.webp` 上小木屋的窗户、窗前雪地暖光倒影（`flicker`）、烟囱口（`smoke`，微向右飘的柔和炊烟）、右上角满月（`glow`）与夜空几颗亮星（`twinkle`），叠加既有三层 59 片飘雪！
   - 同步为 4 套极具代表性的高清皮肤补上克制精致的场景锚点（逐套核对原图精确坐标，升版重建市场包）：
     - `midnight-sakura`：石灯笼暖光 `flicker` + 满月 `glow` + 池面 `shimmer`；
     - `old-town-water`：江南屋檐灯笼 `flicker` + 运河水面 `shimmer`；
     - `harbor-dusk`：灯塔暖光 `glow` / `beam` + 海湾水面 `shimmer`；
     - `cosmic-nebula`：深空亮星 `twinkle` + 彗星微光 `glow`。

### 目标 2：皮肤引擎受控支持静音循环视频壁纸（`.webm` / `.mp4`）（方案 B）
1. **Rust 资产校验与安全放行（`crates/braid-core/src/skins.rs`）**：
   - `background.{app, sidebar, conversation}.asset` 在既有光栅图基础上，扩展支持受控本地视频资产：`.webm` 与 `.mp4`；
   - 严格魔数校验：
     - `.webm`：必须具备合法 EBML 头（`\x1A\x45\xDF\xA3`）；
     - `.mp4`：必须具备合法 ISO BMFF `ftyp` 盒（字节 `4..8 == b"ftyp"`）；
   - 大小上限：单个视频文件 `<= 15 MiB`（总皮肤包体上限保持 `25 MiB`，足够容纳 1080p 循环视频 + 静态首帧封面 + 图标），严格禁止外链 URL 或流媒体清单；
   - 可选支持 `background.app.posterAsset?: string | null`（视频加载前或 `prefers-reduced-motion` 时显示的静态光栅封面图；同步纳入 `previewAsset` 优先级，保证已安装皮肤卡片缩略图清晰可见！）。
2. **前端视频壁纸层渲染与生命周期管理（`SkinDynamicBackdrop.tsx` / `SkinVideoBackdrop.tsx` & `runtime.ts`）**：
   - 当 `background.app.asset` 为 `.webm` / `.mp4` 时，加载为受控 Blob URL，在 `.app-shell` 背景层渲染 `<video autoPlay loop muted playsInline disablePictureInPicture />`（对齐 `fit` / `position` / `opacity` / `blurPx` 与 `scrimOpacity`，并完整联动「当前皮肤显示微调」滑块 `SkinDisplayTuningCard`！）；
   - **严密功耗与无障碍护栏**：
     - 窗口失焦（`blur`）或标签页隐藏（`visibilitychange`）时立即调用 `video.pause()`，聚焦时自动 `video.play().catch(() => {})`；
     - 系统开启 `prefers-reduced-motion: reduce` 时停止播放并展示 `posterAsset`（或首帧静画面）；
     - 切换皮肤或卸载时必然回收视频 Blob URL（`getActiveSkinBlobCount()` 零泄漏）。
3. **皮肤工坊（`SkinStudioDialog.tsx`）支持导入视频壁纸与预览**：
   - 背景图上传控件开放 `.webm,.mp4`（附清晰格式与 15 MiB 体积提示），导入视频时自动校验魔数与大小，支持实时预览与取消无损回滚。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- **协议与文档**：
  - `crates/braid-protocol/src/{skins.rs, bin/export-types.rs}`
  - `packages/protocol-ts/**`（运行 `pnpm gen:types`）
  - `docs/contracts/CHANGELOG.md`（末尾追加 `v1.55`）
- **Rust 后端**：
  - `crates/braid-core/src/{skins.rs, skin_store.rs}`
- **前端**：
  - `apps/desktop/src/stores/skins.ts`
  - `apps/desktop/src/features/skins/**`（`runtime.ts`、`contrast.ts`、`SkinDynamicBackdrop.tsx`、`SkinStudioDialog.tsx`、`SkinDiscoverPanel.tsx`、`skins.css`、`skins.test.tsx`、`skin-studio-store.test.tsx`、`index.ts` 等）
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅在 `skins.*` 区域追加词条）
- **市场与构建脚本**：
  - `scripts/build-skin-marketplace.mjs`
  - `marketplace/sources/{winter-snow,midnight-sakura,old-town-water,harbor-dusk,cosmic-nebula}/manifest.json` 及重建后的 `marketplace/packages/**`、`marketplace/registry.json`、`marketplace/mock-catalog.json`
- **交接**：`docs/handoff/WP-142.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/src/{ipc.rs, events.rs, workflow.rs, side_question.rs, git_draft.rs}`
- `crates/braid-store/**`、`crates/braid-git/**`、`crates/braid-provider-*/**`
- `apps/desktop/src/features/{conversation,composer,handoff,changes}/**`、`apps/desktop/src/stores/tasks.ts`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core`）**：
   - 覆盖 `SkinSceneEffect` 合法解析、数量上限（`> 24` 拒绝）、坐标越界拒绝、非法颜色拒绝，以及未知未来 `kind` 前向兼容降级；
   - 覆盖 `.webm` / `.mp4` 合法魔数放行、伪造文件头拒绝、超过 `15 MiB` 拒绝、`posterAsset` 校验与 `previewAsset` 回退；
   - 市场 32 包端到端 SHA-256 安装测试全绿；`pnpm --filter @braid/protocol-ts check:types` 零漂移。
2. **前端单测（`skins.test.tsx` & `skin-studio-store.test.tsx`）**：
   - 覆盖 `winter-snow` 渲染 `sceneEffects`（`flicker` / `smoke` / `glow` / `twinkle`）且按 `cover` 映射容器定位、失焦暂停、`prefers-reduced-motion` 降级；
   - 覆盖视频壁纸渲染 `<video muted loop playsInline>`、窗口 `blur`/`focus` 触发 `pause()`/`play()`、减少动态效果暂停播放、切换皮肤零 Blob URL 泄漏，以及皮肤工坊视频魔数与大小校验；
   - `tokens.test.ts`、`i18n.test.ts`、`a11y.test.tsx` 全绿。
3. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-142.md`，在本分支提交，不推送、不合并 `main`。
