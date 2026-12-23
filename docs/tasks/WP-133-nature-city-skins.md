# WP-133：自然风光与城市风格皮肤市场上架（8 套原创场景皮肤）

- **分支**：`wp/133-nature-city-skins`
- **工作区**：`/home/chentao/projects/Braid-wp133`
- **契约版本**：无协议/DTO 变更（复用 `v1.48` 表达力契约与既有皮肤市场管线）

---

## 1. 背景与目标

在已有 15 套社区市场皮肤（含 6 套二次元风）基础上，再上架 8 套自然风光与城市主题原创皮肤，全部带程序化生成的场景壁纸、专属 SVG 图标插槽、WCAG AA 配色、Shiki 代码主题，并接入 `v1.48` 的零脚本动态背景（`background.motion`）与表达力效果（`effects`）：

1. 自然风光（4 套）：
   - `alpine-dawn`（雪山晨曦）：明暗双套，锯齿雪峰 + 日出光晕 + 冰湖倒影壁纸，山峦/日出图标，`particles` 飘雪；
   - `autumn-woods`（枫林秋水）：明暗双套，秋叶林冠 + 湖面倒影壁纸，枫叶/落叶发送图标，`petals` 落叶；
   - `lavender-breeze`（薰衣草微风）：明暗双套，透视薰衣草花田 + 风车 + 远山壁纸，薰衣草/蝴蝶图标，`particles` 花粉光点；
   - `aurora-tundra`（极光雪原）：仅深色，极光幕帘 + 雪丘松林 + 冰湖倒影壁纸，雪花/极光徽标图标，`aurora` 动态极光。
2. 城市风貌（4 套）：
   - `rain-city`（雨夜都市）：仅深色，霓虹天际线 + 亮窗 + 湿润街道倒影 + 斜雨壁纸，天际线/雨滴/雨伞图标，`ripples` 雨夜涟漪；
   - `old-town-water`（水巷古镇）：明暗双套，粉墙黛瓦 + 石拱桥 + 垂柳 + 灯笼倒影壁纸，桥/乌篷船图标与自定义文件夹屋檐插槽，`ripples` 水波；
   - `parisian-morning`（晨光巴黎）：明暗双套，奶油色奥斯曼立面 + 条纹咖啡棚 + 梧桐与路灯壁纸，遮阳棚/地铁图标，`petals` 微风；
   - `harbor-dusk`（港湾黄昏）：明暗双套，夕阳海面 + 彩色山城房屋 + 灯塔与帆船壁纸，灯塔/帆船/海浪图标，`ripples` 海面波光。
3. 扩展 `scripts/build-skin-marketplace.mjs`：新增 8 个确定性程序化绘制器与 `SKIN_ORDER` 条目，补充 `background.motion` 与 `effects` 静态校验；重新生成 23 套 `.braid-skin`、预览 PNG、`registry.json` 与 `mock-catalog.json`。
4. 桌面 Mock 转存 `effects` 字段，确保 Mock 商店安装/应用新皮肤时完整保留表达力配置；同步前端分页与市场测试断言（23 套官方 + 1 套自定义源 = 24 条 → 9/9/6 三页）。

## 2. 负责范围与文件边界

- 新增：`marketplace/sources/{alpine-dawn,autumn-woods,lavender-breeze,aurora-tundra,rain-city,old-town-water,parisian-morning,harbor-dusk}/**`、对应 `marketplace/packages/*.braid-skin`、`marketplace/previews/*.png`、`docs/tasks/WP-133-nature-city-skins.md`、`docs/handoff/WP-133.md`
- 修改：`scripts/build-skin-marketplace.mjs`、`marketplace/registry.json`、`marketplace/mock-catalog.json`、`marketplace/README.md`、`apps/desktop/src/lib/ipc/mock.ts`（仅透传 `effects`）、`apps/desktop/src/features/skins/skin-studio-store.test.tsx`、`crates/braid-core/src/skin_store.rs`（测试断言数量 `>= 23`）

## 3. 验收标准

1. `node scripts/build-skin-marketplace.mjs` 成功生成 23 套皮肤包，全部通过 Token 白名单、WCAG AA >= 4.5:1、Shiki 白名单、`motion`/`effects` 枚举与范围及资产校验。
2. Rust 端到端测试通过本地回环 HTTP 校验 SHA-256 并安装全部 23 套真实包，0 条对比度警告，背景/图标/受控 CSS 资产可读。
3. 前端分页测试（9/9/6 三页）与市场目录测试通过，确认 23 个皮肤 ID 全部可见。
4. `pnpm check` 全绿并在本分支提交。
