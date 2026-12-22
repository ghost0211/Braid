# WP-127：社区皮肤市场上架（6 套新风格皮肤 + 官方静态市场仓库）

- **分支**：`wp/127-skin-marketplace`
- **工作区**：`/home/chentao/projects/Braid-wp127`
- **契约版本**：无协议/DTO 变更（复用 `WP-121` / `WP-122` 的 `v1.44` / `v1.45`）

---

## 1. 背景与目标

`WP-122` 已实现静态 `registry.json` 在线商店与 Mock 商店，但官方源 `braid-dev/braid-skins` 尚未托管真实内容。本工作包在 Braid 仓库内落地可发布的 `marketplace/` 静态目录，并新增 6 套不同风格的原创皮肤包（保留并实体化原有 3 套 Mock 示例，共 9 套）：

1. 在 `marketplace/sources/<id>/` 维护真实 `manifest.json`、图标 SVG、可选 `custom.css` 与背景资产；由 `scripts/build-skin-marketplace.mjs` 纯 Node 确定性生成背景/预览 PNG、`.braid-skin` ZIP、`registry.json` 与 `mock-catalog.json`。
2. 新增风格：
   - `evergreen-mist`：松林晨雾（明暗双套、背景图、毛玻璃、植物图标插槽）
   - `terracotta-dusk`：暖陶日落（明暗双套、沙丘背景、圆角编辑排版）
   - `ink-wash`：水墨宣纸（明暗双套、水墨山峦背景、印章/毛笔图标、衬线字体栈、受控 `custom.css`）
   - `neon-arcade`：霓虹街机（仅深色单极性、合成波网格背景、像素图标、2.2 线宽）
   - `ocean-abyss`：深海潮汐（明暗双套、焦散光柱背景、毛玻璃）
   - `espresso-latte`：咖啡馆亚麻（明暗双套、平铺纹理背景、咖啡杯图标）
   - 同时把原有 `midnight-sakura` / `solar-paper` / `cyber-glyphs` 实体化为真实 `.braid-skin` 包（补齐背景、图标/字体栈等能力）。
3. 将官方内置源 URL 改为本仓库 `marketplace/registry.json`（合并推送到 `main` 后生效），并让桌面 Mock 商店直接读取生成的 `mock-catalog.json`（含真实资产 Base64），在 `pnpm dev:web` 下可完整预览/安装/应用富皮肤。
4. 修复 Rust 清洗后 SVG 省略 `xmlns` 导致前端 `parseSafeSvgElement` 产出 null 命名空间、图标可能无法渲染的问题（克隆到 SVG 命名空间）。

## 2. 负责范围与文件边界

- 新增：`marketplace/**`、`scripts/build-skin-marketplace.mjs`、`docs/tasks/WP-127-skin-marketplace.md`、`docs/handoff/WP-127.md`
- 修改：`apps/desktop/src/lib/ipc/mock.ts`、`apps/desktop/src/features/skins/contrast.ts`、`apps/desktop/src/features/skins/skin-studio-store.test.tsx`、`crates/braid-core/src/skin_store.rs`、`crates/braid-protocol/src/skin_store.rs`（仅测试样例 URL）

## 3. 验收标准

1. `node scripts/build-skin-marketplace.mjs` 通过内置校验（Token 白名单、WCAG AA >= 4.5:1、Shiki 白名单、资产引用/尺寸）并生成 9 个 `.braid-skin`、`registry.json`、`mock-catalog.json` 与预览图。
2. Rust 测试从本地回环 HTTP 服务真实 `marketplace/registry.json`，逐个校验 SHA-256 并复用皮肤引擎安装全部 9 个包，0 条对比度警告，背景/图标/受控 CSS 资产可读。
3. 前端 Mock 商店展示全部 9 套皮肤，包含新风格；安装并应用后背景层、SVG 图标（含命名空间修复）、单极性锁定与受控 `custom.css` 开关均正确。
4. `pnpm check` 全绿。
