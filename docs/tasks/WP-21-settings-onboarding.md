# WP-21 设置与首次启动引导

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W2 |
| 类型 | 前端 |
| 依赖 | WP-15 |
| 预估 | 1.5 会话·天 |
| 分支 | `wp/21-settings` |

## 目标
实现 [03-ui-design.md 4.10、4.11 节](../03-ui-design.md) 的设置页与首次启动引导。

## 负责范围
- `apps/desktop/src/features/settings/**`
- `apps/desktop/src/features/onboarding/**`

## 交付物
1. **SettingsView**：左侧分类（通用、外观、Providers、快捷键、高级），右侧表单；修改即时保存（通过 WP-15 的 settings store）。
   - Providers：每个 Provider 一张卡片，状态、版本、路径、模型数；可编辑可执行路径、额外参数、环境变量（保存到 provider_configs，需要的 command 在 handoff 中提出由 WP-14 实现）；「重新检测」「复制登录命令」。
   - 快捷键：M1 只读列表 + 搜索。
   - 高级：数据目录（只读 + 打开）、原始日志保留天数、导出诊断包按钮（M1 可先只打开日志目录）。
2. **OnboardingView**：三步引导，第一步实时显示 probe 结果，第二步添加 Workspace，第三步选默认 Provider 与主题；完成后写设置 `onboarded=true` 并进入新建任务页。
3. 启动判断：无 Workspace 或未完成引导时进入 onboarding（逻辑放在本 feature，导出 `shouldShowOnboarding()` 供 WP-15 调用）。

## 验收标准
- [ ] mock 下可完整走完引导；刷新后不再出现。
- [ ] 所有设置项修改后立即生效（主题、密度、字号、Enter 行为）。
- [ ] Provider 卡片显示未安装 / 未登录 / 可用三种状态（mock 可切换）。

## 交接
`docs/handoff/WP-21.md`：新增设置字段（若有，需同步契约）、需要 WP-14 提供的 command。
