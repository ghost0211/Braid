# WP-52 多语言、无障碍、macOS

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M4 / W7 |
| 类型 | Rust + 前端 |
| 依赖 | M3 完成 |
| 预估 | 2 会话·天 |
| 分支 | `wp/52-i18n` |

## 目标
FR-SET-07 中英文界面、[03-ui-design.md 第 9 节](../03-ui-design.md) 无障碍、NFR-06 macOS 支持。

## 负责范围
`apps/desktop/src/i18n/**`（新增）、各 feature 中的文案替换（跨目录，需在 handoff 列出）、macOS 相关的条件编译代码

## 交付物
1. i18n：选用轻量方案（如 i18next 或自写字典），抽取全部界面文案，zh-CN 与 en 两套，设置中切换。
2. 无障碍：图标按钮 aria-label、焦点顺序、对比度检查报告。
3. macOS：标题栏使用原生红绿灯区域、快捷键 Ctrl→Cmd 映射、路径与数据目录、Provider 可执行文件探测路径、子进程管理（替代 Job Object）。

## 验收标准
- [ ] 切换语言后无遗漏中文或英文硬编码（脚本检查）。
- [ ] macOS 上 agy 与 Codex 均可运行完整流程。

## 交接
`docs/handoff/WP-52.md`。
