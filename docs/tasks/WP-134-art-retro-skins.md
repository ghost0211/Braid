# WP-134：艺术流派与复古科技风格皮肤市场上架（8 套原创皮肤）

- **分支**：`wp/134-art-retro-skins`（基于未合并的 `wp/133-nature-city-skins` 叠加开发）
- **工作区**：`/home/chentao/projects/Braid-wp134`
- **契约版本**：无协议/DTO 变更（复用 `v1.48` 表达力契约与既有皮肤市场管线）

---

## 1. 背景与目标

在已有 23 套市场皮肤（通用 9 + 二次元 6 + 自然/城市 8）基础上，补齐「艺术流派」与「复古科技」两类此前空缺的风格，再上架 8 套原创皮肤。全部带程序化生成壁纸、专属 SVG 图标插槽、WCAG AA 配色、Shiki 代码主题，并接入 `background.motion` 与 `effects`：

1. 艺术流派（4 套）：
   - `bauhaus-grid`（包豪斯）：明暗双套，三原色圆/方/三角海报构图 + 模数网格壁纸，全直角 UI（仅胶囊保留圆形），几何文件夹插槽，`grid` 动效；
   - `art-deco-noir`（装饰艺术·黑金）：仅深色，镀金放射光芒 + 阶梯式摩天楼剪影 + 人字纹饰带 + 角扇壁纸，`particles` 金粉；
   - `memphis-pop`（孟菲斯波普）：仅浅色，糖果色几何块 + 黑色波浪线 + 锯齿 + 点阵 + 彩屑壁纸，大圆角，`sparkle` 运行效果；
   - `dunhuang-mural`（敦煌壁画）：明暗双套，矿物颜料斑驳墙面 + 莲花藻井 + 飞天飘带 + 祥云 + 菱格边饰壁纸，衬线中文字体，`petals` 天花动效。
2. 复古科技（4 套）：
   - `blueprint-draft`（工程蓝图）：明暗双套，绘图网格 + 齿轮工程图 + 尺寸标注 + 轴测草图 + 标题栏壁纸，`grid` 动效；
   - `amber-crt`（琥珀 CRT 终端）：仅深色，扫描线 + 曲面屏边框 + 伪 TUI 窗口 + 发光光标壁纸，全等宽字体 UI，自定义 `statusRunning` 图标；
   - `steampunk-brass`（蒸汽朋克）：仅深色，黄铜齿轮组 + 铆钉铜管 + 压力表 + 蒸汽壁纸，维多利亚衬线字体；
   - `cosmic-nebula`（星云深空）：仅深色，fBm 噪声星云 + 星空 + 彗星 + 带环气态巨行星壁纸，紫色玻璃面板。
3. 扩展 `scripts/build-skin-marketplace.mjs`：新增通用形状辅助（`fillRectAlpha` / `fillDisc` / `strokePath` / `dashedRing` / `gearPolygon` / `valueNoise2` / `fbm2`）与 8 个确定性绘制器、`SKIN_ORDER` 与 `PAINTERS` 条目；重新生成 31 套 `.braid-skin`、预览 PNG、`registry.json` 与 `mock-catalog.json`。
4. 同步前端分页与市场测试断言（31 套官方 + 1 套自定义源 = 32 条 → 9/9/9/5 四页），并新增单极性浅色锁定 / 表达力透传 / 扩展图标插槽断言。

## 2. 负责范围与文件边界

- 新增：`marketplace/sources/{bauhaus-grid,art-deco-noir,memphis-pop,dunhuang-mural,blueprint-draft,amber-crt,steampunk-brass,cosmic-nebula}/**`、对应 `marketplace/packages/*.braid-skin`、`marketplace/previews/*.png`、`docs/tasks/WP-134-art-retro-skins.md`、`docs/handoff/WP-134.md`
- 修改：`scripts/build-skin-marketplace.mjs`、`marketplace/registry.json`、`marketplace/mock-catalog.json`、`marketplace/README.md`、`apps/desktop/src/features/skins/skin-studio-store.test.tsx`、`crates/braid-core/src/skin_store.rs`（仅测试断言数量 `>= 31`）

## 3. 验收标准

1. `node scripts/build-skin-marketplace.mjs` 成功生成 31 套皮肤包，全部通过 Token 白名单、WCAG AA >= 4.5:1、Shiki 白名单、`motion`/`effects` 枚举与范围及资产校验；新增包体积与既有皮肤同量级（单包 < 200 KiB）。
2. Rust 端到端测试通过本地回环 HTTP 校验 SHA-256 并安装全部 31 套真实包，0 条对比度警告，背景/图标资产可读。
3. 前端分页测试（9/9/9/5 四页）与市场目录测试通过，确认 31 个皮肤 ID 全部可见；`memphis-pop` 在用户偏好深色时锁定浅色并透传 `effects`/`motion`；`amber-crt` 安装后应用 Shiki 主题。
4. `pnpm check` 全绿并在本分支提交。
