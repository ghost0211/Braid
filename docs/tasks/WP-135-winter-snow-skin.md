# WP-135：「冬日飘雪」动态皮肤与原生 `snow` 动态背景

- **分支**：`wp/135-winter-snow-skin`
- **工作区**：`/home/chentao/projects/Braid-wp135`
- **契约版本**：v1.51（兼容追加 `SkinBackgroundMotionKind::Snow`）

---

## 1. 背景与目标

既有动态背景（`aurora` / `particles` / `petals` / `grid` / `ripples`）中，`particles` 与 `petals` 只有 10–14 个强调色粒子/花瓣，做不出逼真的冬季下雪效果。本工作包：

1. **引擎**：新增原生零脚本 `snow` 动态背景，纯 CSS 合成层实现：
   - 远 / 中 / 近三层景深视差，共 59 片确定性分布的雪花（远小慢淡、近大快亮带柔边）；
   - 外层线性下落 + 整体风向偏移，`::after` 伪元素独立左右摇摆，避免缓动造成的停顿感；
   - `intensity` 同时控制雪量（密度阈值）与亮度，`speed` 复用既有 `--skin-motion-*` 时长变量；
   - 浅色主题自动为雪花加淡蓝描边保证可见；窗口失焦暂停（含伪元素）；`prefers-reduced-motion` 降级为静态散布雪景。
2. **皮肤**：新增官方市场皮肤 `winter-snow`（Winter Snowfall / 冬日飘雪），明暗双套：
   - 程序化蓝调时刻雪谷壁纸：月亮与星空、雪峰、松林、暖光木屋与炊烟、蜿蜒雪径、积雪松树前景与静态雪点；
   - 冰蓝强调色 + 木屋暖黄审批色，Shiki `nord` / `github-light`；
   - 8 个图标插槽：雪花 Logo、雪花新建、雪橇发送、雪人空状态、运行中雪花、带积雪的文件夹（关闭/打开/运行中）；
   - `effects`：`sparkle` · `floating` · `tinted` · `shimmer`；`motion`：`snow` 0.75 / 0.85。
3. **工具与 UI**：皮肤工坊动效下拉、发现页「动态」筛选与大图预览动效标签、构建脚本 motion 白名单同步支持 `snow`。

## 2. 负责范围与文件边界

- 新增：`marketplace/sources/winter-snow/**`、`marketplace/packages/winter-snow-1.0.0.braid-skin`、`marketplace/previews/winter-snow.png`、本任务卡、`docs/handoff/WP-135.md`
- 修改：`crates/braid-protocol/src/skins.rs`、`packages/protocol-ts/src/generated/SkinBackgroundMotionKind.ts`、`docs/contracts/CHANGELOG.md`、`apps/desktop/src/features/skins/{SkinDynamicBackdrop.tsx,skins.css,SkinStudioDialog.tsx,SkinDiscoverPanel.tsx,skins.test.tsx,skin-studio-store.test.tsx}`、`apps/desktop/src/i18n/{zh-CN,en}.ts`、`scripts/build-skin-marketplace.mjs`、`marketplace/{registry.json,mock-catalog.json,README.md}`、`crates/braid-core/src/skin_store.rs`（仅测试门槛 `>= 32`）

## 3. 验收标准

1. 协议 serde 往返测试覆盖 `"snow"`；`pnpm gen:types` 生成物与仓库一致。
2. `node scripts/build-skin-marketplace.mjs` 生成 32 套包，`winter-snow` 通过 Token / WCAG AA / Shiki / motion·effects / 资产校验；其余包逐字节不变。
3. Rust 市场端到端测试安装全部 32 套真实包（含 `snow` 动效解析与范围校验）。
4. 前端：`snow` 背景渲染 59 片三层雪花且密度/亮度随强度缩放；商店安装 `winter-snow` 后 `data-skin-bg-motion="snow"`；分页 9/9/9/6 与标签计数同步。
5. `pnpm check` 全绿并在本分支提交。
