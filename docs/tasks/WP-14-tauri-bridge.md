# WP-14 Tauri 桥接与真实 API

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | M1 / W3 |
| 类型 | Rust + 前端 |
| 依赖 | WP-11、WP-13、WP-19 |
| 预估 | 2 会话·天 |
| 分支 | `wp/14-bridge` |

## 目标
把 `BraidCore` 接到 Tauri，让真实应用跑通 agy 全链路。

## 负责范围
- `apps/desktop/src-tauri/**`
- `apps/desktop/src/lib/ipc/tauri.ts`（修正与真实返回不符之处）

## 交付物
1. **启动装配**（`setup`）：初始化 tracing（写 `logs/app-*.log`）→ 打开 Store → 检测 Git → 注册 Provider（agy；mock 仅在 debug 构建或设置开启时注册）→ 创建 `BraidCore` 放入 Tauri state。
2. **commands**：实现 WP-01 的全部存根，委托给 `BraidCore`；错误统一转 `BraidError`。
3. **事件转发**：订阅 core 广播，转为 `braid://task-event`、`braid://task-updated`、`braid://provider-updated`、`braid://notification`。
4. **窗口与插件**：`decorations: false`、最小尺寸 720×520、记住窗口位置；插件：dialog（选文件夹）、notification、opener（外部打开）、window-state。
5. **capabilities**：只允许自定义 commands 与上述插件的必要权限，不启用 shell、fs 插件。
6. **退出清理**：关闭窗口时 shutdown 所有会话，等待最多 3s。
7. 处理 WP-21、WP-18 在 handoff 中提出的 command 需求（provider 配置读写、approval_list_pending 等）。

## 验收标准
- [ ] `pnpm dev` 中用真实 agy 完成：新建任务 → 流式回复 → 修改文件 → Changes 显示 diff → 审批允许 / 拒绝 → 停止。
- [ ] 重启应用后任务列表与历史消息完整。
- [ ] 关闭应用后任务管理器中无残留 agy 进程。
- [ ] capabilities 审查：前端无法调用未声明的 command（写一个负面测试或手工记录）。

## 交接
`docs/handoff/WP-14.md`：装配顺序、日志位置、调试方法。
