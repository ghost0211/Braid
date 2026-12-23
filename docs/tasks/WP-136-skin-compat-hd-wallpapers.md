# WP-136：皮肤前向兼容护栏、剩余 18 套皮肤高清化与 `mock-catalog.json` 瘦身

- **分支**：`wp/136-skin-compat-hd-wallpapers`
- **工作区**：`/home/chentao/projects/Braid-wp136`
- **契约版本**：**零契约变更**（不改动 `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/types.ts`；零 SQLite 迁移、零新增依赖）
- **推荐执行 Agent**：**agy（Antigravity）**（需要 `image-generator` 生成剩余 18 套皮肤的高清精绘插画壁纸）
- **并行隔离**：与 `WP-137`、`WP-139`、`WP-141` 零业务文件冲突（绝不触碰 `.github/**`、`scripts/build-macos.sh`、`crates/braid-provider-*/**`、`crates/braid-core/src/{git_draft.rs, core.rs}`、`apps/desktop/src/features/changes/**`）。

---

## 1. 背景与目标

`v0.7.5` 后已将 12 套主力皮肤升级为 `1920×1080` WebP 高清插画壁纸（`38ff701`），但仍遗留 3 个实际问题：
1. **旧客户端安装带新枚举字段的皮肤会直接报原始 serde 解析错误**（例如 `v0.7.4` 安装 `winter-snow` 报 `unknown variant 'snow'`）；且皮肤市场列表的 `minAppVersion` 字段尚未在安装前拦截展示。
2. **官方市场还有 18 套皮肤仍是 `800×500` / `192×192` 的程序几何 PNG**，清晰度与质感与已升级的 12 套落差明显。
3. **`marketplace/mock-catalog.json` 目前全量内联高清壁纸 Base64（已 4.7 MiB）**，若再把 18 套高清壁纸直接内联进去会膨胀至 8+ MiB，拖慢前端单测与 `dev:web` 构建。

本工作包一次性彻底解决以上三点：

### 目标 1：皮肤前向兼容降级 + `minAppVersion` 安装前拦截
1. **Rust 清单前向兼容预处理（`crates/braid-core/src/skins.rs`）**：
   - 解析 `manifest.json` 之前先读为 `serde_json::Value`，对未知的未来枚举值做安全优雅降级（记录 `tracing::warn!` 而非直接拒绝整个皮肤包）：
     - `background.motion.kind` 为未知字符串 → 降级删除 `motion`（或设为 `"none"`）；
     - `icons` 映射中出现未知插槽键名 → 忽略该未知插槽（且不触发未引用资产错误）；
     - `effects.{runningEffect, dockStyle, folderStyle, projectRunningEffect}` 为未知字符串 → 删除该未知字段回退为默认效果；
   - **安全红线不变**：路径穿越、`..`、symlink、`custom.css` 危险指令、SVG 脚本净化、文件大小上限、WCAG 对比度检查与 `schemaVersion` 校验仍严格执行，不得放宽任何安全护栏！
2. **皮肤市场 `minAppVersion` 安装前校验（`crates/braid-core/src/skin_store.rs` + `SkinDiscoverPanel.tsx`）**：
   - `crates/braid-core/src/skin_store.rs` 安装前对比 `entry.min_app_version` 与当前应用版本 `env!("CARGO_PKG_VERSION")`（复用安全 semver 比较）：若当前应用版本低于 `min_app_version`，直接返回清晰可读的结构化错误（不白白下载 ZIP 包）；
   - 前端 `SkinDiscoverPanel.tsx` 比对 `entry.minAppVersion` 与当前应用版本（从既有 `appVersion` / `package.json` 版本获取）：不兼容的远程皮肤禁用「安装/更新」按钮并展示明确徽章/提示（如 `需 Braid v0.7.5+` / `Requires Braid v0.7.5+`），同时避免旧客户端误点下载。

### 目标 2：剩余 18 套皮肤全部升级为高清插画 WebP（`v2.0.0`）
将以下 **18 套** 仍为程序 PNG 的官方皮肤全部生成高质量、无文字/无水印、贴合各自色板与主题的精绘艺术壁纸：
- **17 套全屏壁纸（`fit: "cover"` → `1920×1080` WebP，`quality=86, method=6`，配 `640×360` PNG 市场预览图 + 底部色板条）**：
  1. `amber-crt`（复古琥珀荧光 CRT 终端美学氛围）
  2. `art-deco-noir`（黑金装饰艺术几何宫殿/摩天楼夜景）
  3. `bauhaus-grid`（包豪斯现代主义精绘几何构图壁纸，保持干净高对比）
  4. `blueprint-draft`（工程青色蓝图机械制图高清底图，无可读乱码文字）
  5. `dunhuang-mural`（敦煌莫高窟飞天祥云矿物颜料壁画意境）
  6. `evergreen-mist`（薄雾松林深谷自然风光）
  7. `haru-academy`（春日校园樱花坡道与清澈蓝天二次元风景）
  8. `ink-wash`（东方留白水墨远山烟雨宣纸意境）
  9. `manga-panel`（干净高质感黑白网点漫画风格背景构图，无乱码文字）
  10. `mecha-hangar`（科幻机甲整备机库冷光氛围场景）
  11. `memphis-pop`（孟菲斯波普明快几何艺术构成，浅色高质感）
  12. `neon-arcade`（赛博复古霓虹街机夜光透视网格与天际线）
  13. `parisian-morning`（巴黎清晨奥斯曼街角与柔和晨光）
  14. `prism-wish`（折射彩虹棱镜与梦幻光晕二次元天际）
  15. `steampunk-brass`（维多利亚黄铜齿轮蒸汽工坊暖金光影）
  16. `summer-matsuri`（日本夏日祭夜空烟花与灯笼河岸倒影）
  17. `terracotta-dusk`（陶土红岩荒漠落日暖暮）
- **1 套平铺纹理（`espresso-latte`，`fit: "tile"`）**：
  18. `espresso-latte`（升级为高清无缝/细腻烘焙咖啡豆与拉花暖棕氛围壁纸——可改为 `cover` `1920×1080` WebP 或 `512×512` 细腻无缝 WebP，保持暖棕护眼与高可读性）
- 每套升级皮肤统一：
  - 移除旧 `.png` 背景文件，切换为 `assets/backgrounds/<id>.webp`；
  - 版本号升至 `"2.0.0"`，将默认 `panelBlurPx` 调轻至 `3–4`，微调 `scrimOpacity`（`0.10–0.18`）保证清晰壁纸与文字高可读性；
  - 标签补充 `"hd"`；
  - 全部通过 WCAG AA 对比度 0 告警与视觉逐张抽检。

### 目标 3：`marketplace/mock-catalog.json` 瘦身（与正式包解耦）
- 修改 `scripts/build-skin-marketplace.mjs`：
  - `marketplace/packages/*.braid-skin` 依然打包完整 `1920×1080` 高清 `.webp` 壁纸；
  - 生成 `marketplace/mock-catalog.json` 时，对于超过 `48 KiB` 的壁纸资产，不再把 200 KiB 完整原图 Base64 内联进 `mock-catalog.json`，而是生成/嵌入极轻量占位缩略图（如 `320×180` 压缩 WebP/PNG 或统一精简尺寸，单张 `<= 12 KiB`），使 `marketplace/mock-catalog.json` 总体控制在 **`<= 1.5 MiB`**（比现在的 4.7 MiB 更轻！），同时保证全部前端单测（`skin-studio-store.test.tsx`）和 `pnpm dev:web` 正常加载预览与激活皮肤。
  - 在 `SKIN_MIN_APP_VERSIONS` 中确认需要 `v0.7.5+` 特性的皮肤标明正确最低版本（`winter-snow: "0.7.5"`）。

---

## 2. 负责范围与文件边界

### 允许修改 / 新增的文件
- `crates/braid-core/src/{skins.rs, skin_store.rs}`
- `apps/desktop/src/features/skins/{SkinDiscoverPanel.tsx, skins.css, skin-studio-store.test.tsx}`
- `apps/desktop/src/i18n/{zh-CN.ts, en.ts}`（仅在 `skins.store.*` 区域追加 `minAppVersion` 相关词条）
- `scripts/build-skin-marketplace.mjs`
- `marketplace/**`（18 套皮肤源资产/manifest、全部预览图、`.braid-skin` 包、`registry.json`、`mock-catalog.json`）
- `docs/handoff/WP-136.md`

### 禁止修改的文件
- `docs/STATUS.md`、`Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`
- `crates/braid-protocol/**`、`packages/protocol-ts/**`、`apps/desktop/src/lib/ipc/**`
- `.github/**`、`scripts/build-macos.sh`、`crates/braid-provider-*/**`
- `apps/desktop/src/features/{changes,conversation,composer,handoff}/**`

---

## 3. 验收标准

1. **Rust 单测（`crates/braid-core`）**：
   - 新增前向兼容测试：含未知 `motion.kind`（如 `"meteor"`）、未知 `icons` 插槽键（如 `"futureSlot"`）、未知 `effects.projectRunningEffect`（如 `"hologram"`）的 `manifest.json` 可优雅降级安装并正常加载，不崩溃；同时非法路径/越权/危险 CSS/SVG 脚本仍严格拒绝。
   - 新增 `minAppVersion` 校验测试：`minAppVersion: "99.0.0"` 在下载 ZIP 前即被拒绝并返回友好错误；低于等于当前版本正常安装。
   - `bundled_marketplace_registry_installs_all_real_packages_end_to_end` 通过，且断言官方市场 **30 套带壁纸皮肤全部为 `.webp` 高清壁纸**（`hd_webp_count >= 30`）。
2. **包体与画质**：
   - `marketplace/mock-catalog.json` 体积 `<= 2.0 MiB`（目标 `<= 1.5 MiB`）；
   - 全部 18 张新生成的壁纸经视觉抽检确认无乱码文字、无水印、无伪影，配色与对应皮肤一致。
3. **前端单测（`skin-studio-store.test.tsx` & `i18n.test.ts`）**：
   - 覆盖 `minAppVersion` 高于当前应用版本时，发现页卡片禁用安装按钮并展示版本提示；
   - 覆盖全部 30 套带壁纸皮肤均携带 `"hd"` 标签且安装验证通过。
4. **全量门禁与交接**：
   - `pnpm check` 全绿，编写 `docs/handoff/WP-136.md`，在本分支提交，不推送、不合并 `main`。
