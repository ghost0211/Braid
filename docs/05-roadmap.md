# Braid 后续迭代路线图（v0.2.1 – v0.10.0）

> 本文档记录 `v0.2.0` 完成原 PRD Windows 端全部需求后，经确认的下一阶段产品演进规划与技术选型基线。具体工作包按波次拆卡至 `docs/tasks/WP-xx-*.md`。

## 1. 里程碑总览

| 版本 | 主题 | 核心交付 | 状态 |
|---|---|---|---|
| **v0.2.1** | 稳定性与高频体验精修（含报销仪表盘、全量 SSH 远程与 Claude Code） | WP-80 右面板溢出收拢与双语标识；WP-81 滚动落位根治与 SSH 新建目录；WP-82 用量统计与订阅报销仪表盘；WP-83 SSH 远程 Pi；WP-84 侧栏项目/无项目上下隔离；WP-85 SSH 远程 OpenCode 与自定义远程 ACP；WP-86 Claude Code（官方订阅与 DeepSeek 等网关兼容） | 已发布（2026-12-10） |
| **v0.3.0** | 工程效率与跨 Agent 评审闭环 | 双窗分屏、会话内搜索与非 Git 审阅降级；提示词模板库与工作区规范管理；跨 Agent 评审回路；会话 Markdown 导出与 AI Commit / PR 助手 | 规划中 |
| **v0.4.0** | Tailscale 远程接入、原生 Android 端、全 Agent 问卷、用量周期台账与审阅全量收口 | 冻结 `docs/contracts/remote-gateway-v1.md`；WP-87~WP-97 全部合入 `main`（含远控网关与设备去重/在线/清除 v1.27、原生 Android 端完整体验重构、全 Agent 交互式问卷、用量周期台账、受控 Agent 产物预览、WCAG AA 对比度与设计系统收敛） | 已发布（2026-12-14） |
| **v0.5.0 / v0.5.1** | 轻量 CLI/MCP 编排、高频工程体验升级与分发收口（替代重型 DAG 引擎） | Wave 1（WP-98 会话内 `Ctrl+F`、WP-99 轻量 `braid` CLI 与本地 MCP 编排服务、WP-100 Diff/文件行内评论回传、WP-101 内置轻量浏览器预览）+ Wave 2（WP-102 Worktree 自动钩子/`braid.json` 脚本与 GitHub CI/PR 失败日志一键回喂、WP-103 语音输入、WP-104 通用 ACP 预设底座 + Kimi Code / MiniMax Code 一等内置支持）+ v0.5.1–v0.5.9 收口（Ubuntu CI、Unix 进程树回收实机修复与测试、子代理活动时间线、macOS 与原生 iOS 客户端合入） | 已发布（2026-12-14 – 2026-12-20） |
| **v0.6.0 – v0.6.4** | 全 Agent 原生能力深度打磨、便携皮肤系统与高频体验精修 | 四轮精细化打磨（WP-105~WP-120：运行中 Steering、配置真实生效状态、持久化队列、Claude/Codex/agy/Pi/OpenCode/Kimi/MiniMax 专项能力补齐、可移植交接、原生 CLI 接续、全局待办、Skills/MCP 面板、对比自动验收、协作模板、预览选元素与质量统计）+ 自定义皮肤包引擎/可视化皮肤工坊/15 套社区精选皮肤（WP-121、WP-122、WP-127、WP-128）+ 体验精修与性能根治（WP-123~WP-126、模型选择器 SSH 标签页、自定义协作模板 `v1.47`、壁纸毛玻璃透底与单极性主题锁定） | `v0.6.4` 已发布（2026-12-22）；WP-128 已合入 `main` |
| **v0.7.0** | 皮肤高表达力、多模型分屏竞技场、通用 `/btw` 与协作流进阶 | Wave 1（WP-129 皮肤执行动效/文件夹与 Dock 样式/动态背景/已装缩略图与商店大图预览 `v1.48`；WP-130 多模型分屏对比竞技场 2–8 候选/批量选模型/弹性网格聚焦/评分报告导出；WP-131 全 Agent 通用 `/btw` 旁路提问 `v1.49`；WP-132 跨 Agent 协作流模板导入导出/已有会话转入/Worktree 隔离与阶段自动验收 `v1.50`） | 已发布（2026-12-22） |
| **v0.7.3** | 产物多格式预览、长会话响应提速、输入框竞态修复与界面细节收口 | 已装/发现皮肤每页 9 张分页与筛选懒解码；回合前后非阻塞 Git 快照与单次 SSH 合并往返（含 `edit_and_resend` 回滚等待挂起快照落盘、本地 1.5s / SSH 300ms 分层快等）+ Tauri 事件积压重同步；右侧产物区新增 HTML 沙箱、CSV/TSV/XLSX 交互表格、PDF 内嵌、DOCX 文档与 JSON/SQL/YAML/TOML/XML 代码高亮预览；右侧边栏全部面板滚动条统一为自动隐藏式细滑块；修复消息发出后输入框偶发残留可编辑文字的异步竞态 | 已发布（2026-12-22） |
| **v0.7.4** | 社区皮肤扩至 31 套、Markdown 行内图片与长消息展开定位修复 | 合入 WP-133（8 套自然风光与城市皮肤）与 WP-134（8 套艺术流派与复古科技皮肤），官方皮肤市场扩至 31 套并全量支持 `v1.48` 动效/图标插槽；对话回复、子代理、`/btw` 与文件/产物 Markdown 预览支持本机/SSH/产物行内图片渲染与灯箱查看；修复长历史消息点击「展开全部」清空虚拟列表缓存导致跳至会话底部的问题 | 已发布（2026-12-23） |
| **v0.7.5** | 皮肤标签与飘雪动效、运行中项目特效、三层跨区只读预览与多目录添加 | 皮肤市场与已安装皮肤统一多标签筛选及本机个人标签管理；侧边栏运行中项目支持 6 种可定制皮肤特效与 `folderRunning` 插槽；本机/SSH 三层受控非项目文件只读预览（跨已注册项目、本会话引用、桌面端单次显式预览 + 凭据硬黑名单）与本地/远程多选批量添加项目目录；合入 WP-135 原生三层景深 `snow` 动态背景与「冬日飘雪」皮肤（官方市场扩至 32 套） | 已发布（2026-12-23） |
| **v0.8.0** | 活场景高清皮肤与视频壁纸、长会话续开/额度转交、AI Commit/PR 起草、SSH 无感重连、超大历史分页与全 Agent 协议对齐 + macOS 双平台自动发版 | 当前皮肤实时显示微调滑块/预设；WP-136（清单前向兼容、`minAppVersion` 拦截、30/30 壁纸皮肤全量 1920×1080 WebP 高清化与 `mock-catalog.json` 瘦身至 416 KiB）；WP-137（Windows + macOS ARM64 双平台自动发版 CI 与双平台 `latest.json`）；WP-138（长会话一键总结续开 + 额度耗尽一键转交）；WP-139（只读双轨 AI Commit / PR 文案起草 `v1.53`）；WP-140（SSH 断网/休眠唤醒自动重连与 SQLite `Events::tail` 250 条尾部分页 `v1.54`）；WP-141（Claude 2.1.35x / Codex 0.180 / agy 1.6.3 / OpenCode `-32003` / Pi 1.11 协议对齐）；WP-142（6 种像素锁定场景锚点微动效、`winter-snow` 等 5 套活场景皮肤 `v2.1.0` 及受控 `.webm`/`.mp4` 视频壁纸 `v1.55`） | 已发布（2026-12-23） |
| **v0.8.1** | 活场景动效与高频体验精修 | 活场景微动效引擎层级/炊烟位移/炉火明暗跳动修复与 5 套活场景皮肤升至 `v2.2.0`；修复本地与 30 分钟休眠会话误弹 SSH 断连条及跨主机串扰；「一键总结续开」移入顶部 `...` 菜单；尾部分页追加轻量化全量轮次索引（契约 `v1.56`）恢复完整时间轴与跨页直达；修复 `HandoffDialog` React 19 `useEffect` 竞态 | 已发布（2026-12-24） |
| **v0.8.2** | 活场景光效修复、尾部分页轮次对齐、桌面选区与菜单精修及更新说明闭环 | 恢复真实 `mix-blend-mode: screen` 壁纸叠光并精准收敛窗火与星芒尺寸（5 套活场景皮肤升至 `v2.3.0`）；`Events::tail` 边界向左对齐 `TurnStarted` 彻底修复超长流式代码块首屏错乱；全界面壳层禁选与对话/右侧栏跨面板拖动/全选隔离；「编辑」菜单 6 项按上下文动态启禁用；运行中展开项目文件夹恢复 `folderOpen` 图标；建立 `CHANGELOG.md` 自动注入 `latest.json` 与结构化 Markdown 更新弹窗 | 已发布（2026-12-24） |
| **v0.8.3** | 单项目「主目录 + 附加目录」多根工作区 | 契约 `v1.57` 零迁移支持单项目关联 1 个只读主目录 + 0~N 个同端附加目录；编辑项目弹窗支持本地多选与锁定同主机 SSH 远端目录浏览器增删管理（仅解除关联不删磁盘文件、运行中会话非中断提示）；自动透传 `agy`/`claude` `--add-dir` 与 `codex` `workspaceWrite.writableRoots`；打通一级工作区只读预览、`@` 文件引用索引与右侧文件面板目录切换 | 已发布（2026-12-24） |
| **v0.8.4** | 动态皮肤可见性增强、「海风磨坊」动态视频皮肤与顶部菜单防误触修复 | WP-144 修复 15 套动态皮肤在玻璃面板下粒子/花瓣/水波/极光/网格动效偏弱并补充商店静态预览提示；WP-143 + WP-145 上架并升级第 33 套官方皮肤 `Windmill Coast · 海风磨坊 1.1.0`（风车转动、薄云、海面碎光、草穗摆动与独立背景侧栏圆角对齐）；修复 Radix 下拉/右键菜单快速点击顺势微移松手误触第一项；发布流水线暂时默认跳过 macOS 构建规避 runner 排队超时 | 已发布（2026-12-28） |
| **v0.8.5** | 输入框可调节磨砂玻璃、皮肤自定义样式与零脚本 GPU 动效 | 契约 `v1.58` 零迁移为皮肤协议扩展 `composerOpacity`/`composerBlurPx` 与 6 种 `composerStyle`、5 种 `composerEffect`（独立 `.prompt-editor-fx` 装饰层不裁切 `/` 与 `@` 补全弹层，尊重 `prefers-reduced-motion`）；既有毛玻璃壁纸皮肤自动智能兼容；外观实时微调新增 2 条输入框磨砂滑块、可视化皮肤工坊新增完整配置与预览；同步升级 `windmill-coast 1.2.0`、`winter-snow 2.4.0`、`midnight-sakura 2.4.0`、`ocean-abyss 2.1.0`、`blueprint-draft 2.1.0` 5 套官方皮肤 | 已发布（2026-12-28） |
| **v0.8.6** | 实时交互 Canvas 水族馆动态背景引擎与「珊瑚水族馆 2.0.0」 | 契约 `v1.59` 零迁移追加 `SkinBackgroundMotionKind::Aquarium` 与客户端实时 `LiveBackdrop` Canvas 引擎（WP-146/WP-147：7 群随机巡游避障礁鱼、5 只发光水母、海龟、水流光束、鼠标经过散开/停留靠近交互、1080p 30fps 限流、失焦暂停与减少动态回退、工坊预设）；官方市场扩至 34 套上架 `coral-aquarium 2.0.0`；WP-148 补齐 `v0.8.5` 提前安装后动效缺失的指纹精确自动恢复，并将该皮肤市场最低版本门禁提升至 `0.8.6` | 已发布（2026-12-28） |
| **v0.8.7** | 海风磨坊高刷合成器实时叶片与珊瑚水族馆景深/生物细节升级 | WP-149 为珊瑚水族馆新增实时水面波纹与光线亮度联动、水平椭圆截面立体鱼体转向、带划水/滑行/回桨动力的重绘海龟及侧栏运行中会话摆尾游鱼状态；WP-150 契约 `v1.60` 零迁移追加 `SkinBackgroundMotionKind::Windmill`，将海风磨坊四叶风车与塔身投影改由 GPU 合成器按屏幕原生刷新率旋转并同步微调透明度/模糊/遮罩，重编无叶片循环底片使 `windmill-coast 2.0.0` 体积由 9.9 MB 降至 3.8 MB（市场最低版本 `0.8.7`）；顺手修复 Windows 进程树单测 PID 复用误报 | 已发布（2026-12-28） |
| **v0.8.8** | 内置 Agent `/login` 与第三方网关、三层皮肤动效解耦（全量 34 套皮肤升级）与超长会话 3 级时间轴 | 契约 `v1.61–v1.65`：内置 Agent 本机/SSH 统一 `/login` & `/logout` 认证流与认证来源；Claude Code & Codex 第三方模型与兼容网关（OS Keychain + 环境变量隔离、`/models` 探活与别名映射）；三层皮肤解耦架构（白名单 `effects.css` + 作用域化动画 SVG + 6 态状态图标槽、声明式 GPU `sceneLayers`、双层零权限沙箱 `sceneSandbox`）及全量 34 套官方皮肤适配升级（`coral-aquarium 3.0.0`、`windmill-coast 3.0.0`、`steampunk-brass 2.1.0` 等，`minAppVersion: 0.8.8`）；超长会话左侧时间轴每 10 组合并大长条与双栏 2 级菜单；修复 Antigravity/Codex 多额度池转交误报与全量安全加固 | 已发布（2026-12-29） |
| **v0.8.9** | 皮肤解耦引擎兼容性精修与 SSH 远端系统终端 PATH 引导修复 | WP-152 修复深色模式下第 3 层透明沙箱 iframe 补白底、修复「减少动态」恢复误拦截与全局壁纸皮肤导航/侧栏/窄窗抽屉可读性（已安装皮肤包无需重装）；修复 SSH 远端会话「在系统终端继续」非登录 shell 找不到 `agy` 等 CLI 的 PATH/NVM 引导并保持 Windows PowerShell 5.1 单行无双引号安全传参 | 已发布（2026-12-29） |
| **v0.8.10** | 正式版 Tauri CSP 沙箱脚本拦截修复与全 4 层 `color-scheme` 对齐 | 在 `tauri.conf.json` 配置 `dangerousDisableAssetCspModification: ["script-src"]` 并移除无效 `http://[::1]:*`，根治 Tauri 2 正式构建追加 435 个 `.js` SHA-256 哈希使 `'unsafe-inline'` 失效、导致「珊瑚水族馆 3.0.0」第 3 层沙箱鱼群/水母/波纹与 HTML 产物 `srcdoc` 内联脚本在正式版被拦截的问题；全 4 层沙箱显式对齐 `color-scheme: light` | 已发布（2026-12-29） |
| **v0.9.0** | Braid Bots 个人项目助手与窗口化右侧栏并排布局优化 | [WP-153 规划及 WP-154 至 WP-193 实现与十三轮审核收敛](./06-bots-plan.md)：契约 `v1.66–v1.67`、SQLite 迁移 `0009_bots.sql`、跨平台安全 `MEMORY.md` 记忆与冲突草稿全链路保护、严格计划校验与全链路脱敏、隔离 Worktree 托管执行、`BotRunner` 并发/取消/删任务/SSH 待核实恢复与 13 条 Tauri 命令、桌面 Bots 四页签工作区/统一待办去重及全套回归验证（[bots-validation.md](./research/bots-validation.md)）；同步合入 WP-194 窗口化右侧栏并排布局（`≥ 660px` 并排、`860–1019px` 临时折叠左侧栏）与玻璃皮肤极窄抽屉不透明防透字修复 | 已发布（2026-12-30） |
| **v0.10.0** | Linux 无头常驻服务（`braid-server`）与全功能 Web 端（含远程桌面连接与按需 Linux GUI） | 将 Bots 与完整工作台能力接入常驻 Linux `braid-server`，前端补齐 HTTP/WS `BraidApi` 实现并由服务端同源托管完整 Web UI（支持 PWA 安装），彻底消除笔记本休眠/SSH 断连导致的 Bot `Reconciling`；后续按需扩展 Windows/macOS 桌面端直连远端 `braid-server` 及实验性 Linux `.deb`/`AppImage` | 规划中（待 `v0.9.0` 实机试用反馈后立项） |
| 独立支线 | **WP-52** macOS 适配 | macOS 窗口/标题栏/子进程回收/打包签名实机适配 | 已合入 `main` |

---

## 2. 分版本范围与技术选型

### v0.2.1：体验打磨与滚动稳定性收口
- **WP-80（已合入 `main`）**：右面板顶部工具栏窄宽自适应收拢（关闭按钮 `×` 固定不裁切、溢出标签收进 `···` 下拉菜单且激活项保活）；设置页语言项增加 `Globe` 图标与防迷路双语锚点（`界面语言 / Language`、`Interface Language / 语言`）。
- **WP-81（已合入 `main`）**：彻底修复短会话与长会话互切、源会话后台自动同步（`resetTask`）和虚拟列表动态测量时，会话意外落位到历史中部并弹出误报 `↓ 99+ 条新内容` 的滚动竞态问题；并在「添加 SSH 远程项目」弹窗支持新建远端目录（契约 `v1.20`）。
- **WP-82（已合入 `main`，从 v0.3.0 提前至 v0.2.1 交付）**：用量统计与订阅周期报销仪表盘（契约 `v1.21`：Braid SQLite 全量聚合 + OpenCode/Codex/Pi 本机日志只读去重扫描 + 官方实时额度联动 + 自定义订阅计费周期/费用/额度/手动补充 + 报销截图模式与 Markdown/CSV 导出）。
- **WP-83（已合入 `main`）**：SSH 远程主机支持一等 Pi Agent（`ssh:<host>:pi`，契约 `v1.22`：远端 `pi --version` 探测、`.bun/bin` 与 `.volta/bin` PATH 扩展、安全 `cd -P` 远端 RPC 会话/续聊/分支/升级与独立设置卡片）。
- **WP-84（已合入 `main`）**：侧栏项目列表区与「无项目会话」专区上下隔离（项目独立滚动、无项目会话贴底停靠、折叠收成单行、展开弹性限高内部独立滚动且支持拖拽分隔线微调持久化）。
- **WP-85（已合入 `main`）**：内置 SSH 远程 OpenCode（`ssh:<host>:opencode`）+ 自定义 ACP Agent 支持绑定任意 SSH 主机（`ssh:<host>:acp:<slug>`，契约 `v1.23`），解锁 Ubuntu 上 Hermes、OpenClaw 等任意 ACP CLI。
- **WP-86（已合入 `main`）**：Claude Code 完整适配（`crates/braid-provider-claude`，原生双向 `stream-json` 协议，一等支持官方 Claude 订阅并无缝兼容 API Key 与 DeepSeek 等第三方 Anthropic 兼容网关）。

### v0.3.0：工程效率与跨 Agent 评审闭环
按四条并行度高、风险低的能力线推进：
1. **阅读与审阅补齐**：
   - 双窗分屏（Split View）：支持在主内容区左右同时盯着两个进行中的会话（例如一边让 Codex 改代码、一边让 agy 做审查或查文档）。
   - 会话内 `Ctrl+F` 搜索高亮与上下跳转（复用已有虚拟列表跳转锚点）。
   - 非 Git 目录的 `ReviewView` 全屏审阅降级（沿用 WP-76 的持久化 `FileChanged` 事件流，补齐从 `ChangesPanel` 进全屏审阅的最后一块短板）。
2. **提示词模板库与工作区规范管理**：
   - 支持按全局或项目维度保存常用 Prompt Snippets，在 Composer 中通过 `/` 快速调用并填充占位参数。
   - 提供轻量入口快速浏览、编辑当前项目的 `AGENTS.md` / `.braid/rules.md` 规范文件。
3. **跨 Agent 自动评审链路**：
   - 实现 Agent 在独立 worktree 产出改动后，支持一键把当前 Diff 与任务上下文交给另一个 Agent（如 Codex ↔ agy）执行只读代码审查。
   - 评审报告中的问题条目支持一键回传原实现会话继续修订，并支持为项目配置验收命令门禁（如 `pnpm check`），跑绿后解锁安全合并。
4. **本地用量分析看板、导出与 Git 助手**：
   - 基于现有 SQLite 持久化事件统计按天/按周、按项目与按 Provider 的 Token 消耗、缓存命中率与耗时分布，零额外网络依赖。
   - 支持单会话导出干净 Markdown（可选折叠或保留工具调用摘要）。
   - 基于本机现有 `git` 与 `gh` CLI 提供一键生成 Commit Message 与 PR 草稿（所有推送与提交操作保持显式人工确认）。

### v0.4.0：Tailscale 远程接入、原生 Android 端与交互式问卷（Android 优先，iOS 后续）
- **核心架构选型（已定稿：桌面远控网关内嵌+独立无头 CLI + 原生 Android Kotlin / Jetpack Compose）**：
  - 冻结线协议：`docs/contracts/remote-gateway-v1.md`（统一 HTTP `/api/v1/*` + WebSocket `/ws/v1/events`、一次性配对码与二维码 URI、Bearer Token 哈希落盘与即时撤销、断线 `afterSeq` 零丢数补齐）。
  - 分波次零冲突落地：
    1. **WP-87（W1，已合入 `main`）**：`crates/braid-server` 核心库（供桌面端内嵌常驻）+ 独立无头 CLI（`braid-server serve / pair / devices`），默认绑定 Tailscale IPv4 或安全回退 `127.0.0.1`。
    2. **WP-89（W1，已合入 `main`）**：原生 Android 客户端（`apps/android/`，Kotlin + Jetpack Compose + Material 3），严格对齐 `remote-gateway-v1.md`，内置 Mock 网关模式，25 项单测与 Debug APK 全部通过并在联想 Y700 完成真机 Mock 走查。
    3. **WP-90（W1，已合入 `main`，契约 `v1.24`）**：跨 Agent 统一交互式问卷全链路（Antigravity `ask_question`、Codex `item/tool/requestUserInput`、Claude Code `AskUserQuestion`、Mock）+ 桌面端交互问卷卡片，并双保险根治待答问卷带图片附件触发 `-32602` 损坏原会话的问题。
    4. **WP-88（W2，已合入 `main`，契约 `v1.25`）**：桌面端 Tauri 内嵌 `RemoteGateway` 生命周期与设置页二维码配对/设备管理 UI，补齐网关侧问卷响应路由，并顺手修复先建空目录后初始化/克隆 Git 仓库时工作区 `is_git` 不自动刷新导致分支与 Worktree 隐藏的缺陷。
    5. **WP-91（W2，已合入 `main`，零契约变更）**：在 `braid-acp` 声明 `elicitation.form` 并实现标准 ACP `elicitation/create` 阻塞问卷往返（打通 OpenCode 与全部标准自定义 ACP），同时升级 Pi Agent `select` / `input` / `editor` 接入统一交互式问卷卡片、修复 Pi 扩展死循环卡死并补齐 `/reload` 与 `/compact`。
    6. **WP-92（W2，已合入 `main`，契约 `v1.26`）**：用量统计页去报销化并重塑为纯净的「用量统计与额度周期」台账，新增「当前额度周期」与「历史周期」表格（SVG 圆环使用率、重置倒计时、自然刷新/提前重置/订阅结束徽章、分页与从本地日志一键填充区间 Token）。
    7. **WP-93（W2，已合入 `main`，纯前端零契约变更）**：会话页右侧改为悬浮自动隐藏细滑块滚动条（静止隐藏、滚动或悬停右侧热区显现、支持拖拽）；Providers 设置页重构为顶部环境标签（本机 / 各 SSH 主机）+ 左侧 Agent 标签栏（默认彻底隐藏未检测 Agent）+ 右侧高密度详情与默认展开模型网格。
    8. **WP-94（W3，已合入 `main`，零后端契约变更）**：根治 Android 端 `GatewayRepository` 分页游标误取 `page.lastSeq` 导致长会话截断与永久“生成中…”、重构 `TranscriptReducer` 持久化集合增量快路径、对齐桌面端 WP-58 过程步骤默认折叠活动组与三档密度、补齐交互式问卷与统一待办收件箱、升级 Markdown 表格/链接/图片缩略图/滚底与平板宽屏自适应双栏布局，区分本机/SSH 主机标识与空闲休眠/异常断开状态，并修复新建会话按主机过滤与 Diff 共享横向滚动（Y700 真机 39/39 单测与联调通过）。
  - **全部状态留守桌面**：SQLite 数据库、Worktree 隔离目录、Agent 进程池、审批与问卷队列全部仍在桌面端统一运行，手机端只负责轻客户端遥控与实时订阅，断网重连零数据丢失；后续按同一网关契约独立补齐原生 iOS 客户端。
- **移动端聚焦场景**：
  - 任务状态总览与完成/审批提醒（可选 Web Push / Tailscale 局域网轮询保活）。
  - 实时流式查看会话进展、查看精简文件 Diff。
  - 审批请求一键放行或拒绝。
  - 手机端追问、新建任务与启动多 Agent 对比。

### v0.5.0：轻量 CLI/MCP 编排与高频工程体验升级（2026-12-14 修订）
- **方向演进说明**：结合头部同类工具（`t3code`、`paseo`、`Paradev`、`Orchestrator.inc`）的收敛共识与实际使用习惯，放弃在应用内硬编码重型 DAG 编排 UI，改为**把 Braid 自身暴露为轻量 `braid` CLI 与标准本地 MCP Server**，由任意主控 Agent 直接驱动 Braid 跨 Provider 派发与监控子任务，并配套补齐 5 项高频开发闭环能力，拆分为两波次零冲突推进：
  - **Wave 1（四路零冲突并行）**：
    1. **WP-98（会话内 `Ctrl+F` 搜索）**：拦截会话区 `Ctrl+F` 替代 WebView2 原生查找，支持穿透虚拟列表全量搜索、自动展开折叠步骤、计数跳转与关键词高亮。
    2. **WP-99（轻量 `braid` CLI 与本地 MCP 编排服务）**：复用 `braid-server` 新增仅限 `127.0.0.1` 的本机受控令牌与 `braid` CLI / stdio MCP Server（9 个标准编排工具），并在设置页提供一键复制 Antigravity / Claude Code / Codex 配置片段（契约 `v1.29`）。
    3. **WP-100（Diff / 文件行内评论一键回传）**：在 `DiffViewer` / `CodeViewer` / `ChangesPanel` / `ReviewView` / `FilesPanel` 支持行内批注，经 `Composer` 上方批注托盘一键结构化回传给 Agent 返工。
    4. **WP-101（右侧面板内置轻量浏览器预览）**：右面板新增「预览 / Preview」标签，支持安全地址栏、多设备视口预设、自动提取会话/终端中的 `localhost` 服务地址芯片与防嵌入站点一键外部打开降级。
  - **Wave 2（三路并行，已全部合入 `main`）**：
    5. **WP-102（Worktree 钩子、`braid.json` 脚本与 GitHub CI/PR 一键回喂，契约 `v1.30`）**：支持 `braid.json` 配置 `worktree.copyFiles`（如 `.env`）、受控 `setup` / `dev`（联动 WP-101 `previewUrl`）/ `check` 动作脚本；复用本机 `git` + `gh` 展示 PR/CI 状态并一键将失败日志或评审意见发给 Agent 修复，保留 Commit / Push / 建 PR 人工确认卡。
    6. **WP-103（语音输入 Voice Input，契约 `v1.31`）**：在 `Composer` 与 `NewTaskView` 增加麦克风录音、实时波形与 16 kHz WAV 编码，采用「OpenAI 兼容 `/v1/audio/transcriptions` 接口（环境变量取密钥，不落盘明文）+ 可选本机离线 `whisper-cli`」双引擎，零重型 C++ 构建依赖、不增大安装包体积。
    7. **WP-104（通用 ACP 预设底座与 Kimi Code / MiniMax Code 一等支持，零契约变更）**：升级 `braid-acp` 通用层走现代 `configOptions`（模型/模式/思考强度）与 Windows `.cmd` shim 安全解包，抽象数据驱动 `PresetAcpFlavor` 注册 `kimi`（`kimi acp`）与 `minimax`（`mcode acp`）为一等内置 Provider（配合 WP-93 未安装默认折叠），并在自定义 ACP 弹窗提供一键模板（含社区 ZCode/GLM 桥接入口）。
- **不可突破的安全护栏**：
  - 本机 MCP 令牌严格仅限回环来源且永不落盘至诊断导出/日志；所有子任务仍遵守既有审批策略与路径沙箱。
  - 推送、发版与建 PR 默认始终由人工显式确认；不存储、不读取任何外部 Agent 凭据文件。

### v0.7.0：皮肤高表达力、多模型分屏竞技场、通用 `/btw` 与协作流进阶（2026-12-22 规划）
在 `v0.6.4`（含 15 套官方社区皮肤、自定义协作模板与长会话性能优化）的基础上，按四路零业务冲突波次推进：
1. **WP-129（皮肤引擎进阶表达力，契约 `v1.48`）**：在零皮肤 JS 执行与 `prefers-reduced-motion` 无障碍护栏内，新增会话执行动效（`spinner`/`pulse`/`orbit`/`wave`/`beam`/`sparkle` + `statusRunning` 插槽）、项目文件夹样式与 4 枚文件夹图标插槽、左侧 10 槽位全量 Dock 自定义图标与 5 种 Dock 风格、受控 GPU 动态背景与 `.gif` 动图支持、已安装皮肤卡片背景缩略图（对齐市场视觉预览）、可视化皮肤工坊编辑预览及社区商店大图预览弹窗。
2. **WP-130（多模型对比分屏竞技场升级，零契约变更）**：聚焦同一任务多模型横评核心诉求，放宽候选上限至 2–8、支持同 Agent 批量多模型快选、提供弹性并排滚动（2/3/4 列）与多行网格切换、单列聚焦放大/隐藏/固定基准列/同步滚动、1–5 星评分与评测备注（兼容盲评）及一键导出干净 Markdown 评测报告。
3. **WP-131（全 Agent 通用 `/btw` 旁路提问，契约 `v1.49`）**：升级为原生通道（如 MiniMax `mcode/session/btw`）+ 隔离只读临时会话回退（有界 6,000 字符只读上下文快照、强制 `Ask` 自动拒签审批、90s 超时与退出必清理进程、绝不污染主会话）的双轨引擎；全 Agent 顶栏开放并支持在输入框中直接键入 `/btw <问题>`（含任务运行中不入队、不打断主轮次）。
4. **WP-132（跨 Agent 协作流 Workflows 与编排进阶，契约 `v1.50`）**：支持自定义协作模板便携 JSON 导入/导出、支持从侧栏右键或新建向导将已有空闲会话直接作为 Stage 1 续接入协作流水线、支持阶段级独立 Git Worktree 隔离，以及按需显式触发 `braid.json` `scripts.check` 阶段验收并把结果自动注入下游阶段提示词。

---

### v0.9.0 Braid Bots（已发布）

已交付桌面个人 Bot（WP-153 至 WP-193）与窗口化右侧栏并排布局修复（WP-194）。通过既有 CLI 和独立 Worktree 执行经用户确认的单层委托，保留普通任务、定时和协作流的行为。范围、依赖与发布门槛见 [开发计划](./06-bots-plan.md)，接口与恢复策略见 [技术方案](./07-bots-design.md)。

### v0.10.0（规划中）：Linux 无头常驻服务与全功能 Web 端（2026-12-30 记入）

结合 `v0.9.0` 引入 Braid Bots 后的真实使用形态（长周期后台委派 + 24×7 在线 Linux 开发机），待 `v0.9.0` 试用收敛后再正式立项，按「先无头服务 + Web 端，再远程桌面接入，最后按需评估 Linux GUI 安装包」三阶段推进：

1. **阶段 1（核心优先）：`braid-server` 全功能化 + 同源 Web 端 / PWA**
   - **背景与价值**：把 Braid 引擎与 Bots 调度器直接常驻在 Linux 开发机上（单二进制 + `systemd` 服务），本地原生建 Worktree 与调用 CLI，彻底规避桌面休眠与 SSH 瞬断引起的 `Reconciling` 问题，并支持任意设备浏览器随时审批、确认计划和追踪 Bot 进度。
   - **最小改造成本路径**：基于既有 [crates/braid-server](../crates/braid-server) 补齐 Bots（13 条命令）、项目/设置/文件/终端等 HTTP + WebSocket 路由；前端在 `apps/desktop/src/lib/ipc` 新增 `http.ts` 实现 `BraidApi` 并由 `braid-server` 同源托管 `vite build` 静态产物（复用约 95% 现有桌面端 React UI，支持浏览器 PWA 安装）。
   - **桌面专属能力优雅降级**：目录选择器复用既有服务端目录浏览器；「在系统终端继续」降级为一键复制命令或使用内置 PTY 终端；窗口状态持久化改走浏览器本地存储。
   - **不可突破的安全红线**：默认仅绑定 `127.0.0.1` 或 Tailscale 内网 IP（严禁无鉴权暴露 `0.0.0.0`），强制配对码/Token 鉴权、`HttpOnly` + `SameSite=Strict` 会话保护、WebSocket 鉴权与 `Origin`/CSRF 校验，继续坚持不读取/不存储任何 Agent 官方凭据文件。
2. **阶段 2（体验升级，可选）：Windows / macOS 桌面端支持直连远端 Linux `braid-server`**
   - 类似 VS Code Remote 模式：皮肤动效与原生窗口体验留在本地桌面，SQLite、Worktree 与 Bots 24×7 常驻远端 Linux 主机。
3. **阶段 3（低优先级，按需）：Linux 桌面端安装包（`.deb` / `.AppImage` 实验版）**
   - 鉴于 Linux 桌面环境与 WebKitGTK 在毛玻璃/动效/第 3 层沙箱皮肤上的兼容成本高于浏览器（Chromium），且大部分需求可被本机浏览器/PWA 覆盖，仅在存在明确 Linux 桌面原生使用诉求时再补充打包与 WebKitGTK 实机适配。

## 3. 演进原则
- 每个工作包继续保持清晰的文件边界与独立 git worktree 交付，每次合入 `main` 均通过全量 `pnpm check`。
- 契约变更严格遵循 `docs/02-architecture.md` 第 10 节兼容追加流程，不破坏已有客户端与本地 SQLite 数据兼容。
- 涉及发版、推送、合并策略或高风险自动化门禁时，坚持本地起草与显式人工确认优先。
