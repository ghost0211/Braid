# WP-50 打包、签名、自动更新

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M4 / W7 |
| 类型 | Rust |
| 依赖 | M3 完成 |
| 预估 | 2 会话·天 |
| 分支 | `wp/50-packaging` |

## 目标
产出可分发的 Windows 安装包，支持自动更新。

## 负责范围
`apps/desktop/src-tauri/tauri.conf.json` 的 bundle 与 updater 部分、`scripts/release*.ps1`、`docs/release.md`

## 交付物
1. Tauri bundler：NSIS 安装包（每用户安装，无需管理员），图标、版本号、开始菜单。
2. 代码签名方案说明（证书来源由用户决定，未签名时的 SmartScreen 提示写入文档）。
3. Tauri updater 插件：更新源地址做成配置项，签名密钥生成与保管说明。
4. 发布脚本：版本号更新、构建、生成更新清单。**发布与上传前必须由用户确认。**

## 验收标准
- [ ] 干净的 Windows 环境中安装、启动、卸载正常，卸载可选保留数据目录。
- [ ] 旧版本能检测并安装新版本。

## 交接
`docs/handoff/WP-50.md`。
