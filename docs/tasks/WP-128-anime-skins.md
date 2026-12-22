# WP-128：二次元风格皮肤市场上架（6 套原创动漫风皮肤）

- **分支**：`wp/128-anime-skins`
- **工作区**：`/home/chentao/projects/Braid-wp128`
- **契约版本**：无协议/DTO 变更（复用 `WP-121` / `WP-122` / `WP-127` 皮肤引擎与市场管线）

---

## 1. 背景与目标

在已有 9 套社区市场皮肤基础上，再新增 6 套原创二次元/动漫风格皮肤并上架到官方静态市场 `marketplace/`，全部包含程序化生成的壁纸、专属 SVG 图标插槽、WCAG AA 达标配色与 Shiki 代码主题：

1. `starlight-idol`（星光学园偶像）：明暗双套，演唱会舞台光束/星光/荧光棒壁纸，偶像星徽/麦克风/星芒发送图标。
2. `haru-academy`（春日学园）：明暗双套，放学后教室窗景 + 樱花枝与花瓣壁纸，蝴蝶结/书本/星标发送图标。
3. `prism-wish`（魔法少女 Prism Wish）：明暗双套，粉紫梦幻天空 + 月牙/魔法阵五芒星/彩虹弧壁纸，星杖/月星/爱心图标。
4. `mecha-hangar`（机甲机库）：仅深色，机库 HUD 准星/警示条纹/机甲头部剪影壁纸，硬朗切角圆角与机甲徽章/照准/警示图标。
5. `summer-matsuri`（夏日祭典）：仅深色，夜空烟花 + 纸灯笼串 + 祭典摊位剪影壁纸，团扇/灯笼/烟花图标。
6. `manga-panel`（黑白漫画）：仅浅色，漫画网点纸 + 速度线 + 朱红圆日 + 分镜斜线壁纸，漫画爆炸星/对话气泡/速度发送图标。

同时扩展 `scripts/build-skin-marketplace.mjs` 的程序化绘制器并重新生成全部市场产物（15 套 `.braid-skin`、预览图、`registry.json`、`mock-catalog.json`）。

## 2. 负责范围与文件边界

- 新增：`marketplace/sources/{starlight-idol,haru-academy,prism-wish,mecha-hangar,summer-matsuri,manga-panel}/**`、对应 `marketplace/packages/*.braid-skin`、`marketplace/previews/*.png`、`docs/tasks/WP-128-anime-skins.md`、`docs/handoff/WP-128.md`
- 修改：`scripts/build-skin-marketplace.mjs`、`marketplace/registry.json`、`marketplace/mock-catalog.json`、`marketplace/README.md`、`apps/desktop/src/features/skins/skin-studio-store.test.tsx`、`crates/braid-core/src/skin_store.rs`（测试断言数量 >= 15）

## 3. 验收标准

1. `node scripts/build-skin-marketplace.mjs` 成功生成 15 套皮肤包并全部通过 Token 白名单、WCAG AA >= 4.5:1、Shiki 白名单与资产校验。
2. Rust 端到端测试安装并验证全部 15 套真实包（SHA-256、0 条对比度警告、背景/图标资产可读）。
3. 前端测试确认市场包含全部 6 个新二次元皮肤 ID，Mock 商店可正常加载。
4. `pnpm check` 全绿并在本分支提交。
