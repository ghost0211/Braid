# WP-43 产物面板

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M3 / W6 |
| 类型 | 前端 |
| 依赖 | WP-23 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/43-artifacts` |

## 目标
FR-ART-02：类似 Antigravity 的 Artifacts 面板，集中展示任务过程中产出的文档和图片。

## 负责范围
`apps/desktop/src/features/artifacts/**`

## 交付物
1. 产物来源：任务中新增或修改的 `.md`、图片文件（来自 diff 列表），以及 agent 消息中引用的本地图片路径。
2. 面板：列表（类型图标、文件名、更新时间）+ 预览（Markdown 用 WP-16 的渲染器，图片缩放查看）。
3. 在 WP-15 的右面板 tab 中注册 Artifacts（在 handoff 中说明需要的插槽改动）。

## 验收标准
- [ ] 任务生成的 Markdown 与图片出现在面板中并可预览。

## 交接
`docs/handoff/WP-43.md`。
