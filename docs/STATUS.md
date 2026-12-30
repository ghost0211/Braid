# Braid 进度看板

> 由合并者（用户或协调会话）统一更新，开发会话不要修改本文件。
> 状态：未开始 / 进行中 / 待合并 / 已合并 / 阻塞

## 当前阶段
`v0.9.0` 已发布：在 `v0.8.10` 基础上零冲突合入契约 `v1.66–v1.67` 与迁移 `0009_bots.sql` 全套 **Braid Bots 个人项目助手**（WP-153 – WP-193，十三轮审核全部 50 项缺陷收敛，零新增第三方 crate / npm 依赖、既有 `Task`/`Settings`/`Workflow`/远控网关协议不变），以及 **WP-194 窗口化右侧栏并排布局与玻璃皮肤抽屉不透字优化**：
- **契约、Mock 与持久化（WP-154 / WP-155 / WP-162A）**：冻结 13 个 `bot_*` 命令（含 `v1.67` 兼容追加 `bot_run_reconcile`）、限额常量、14 份共享 fixture 与支持真实异步流转的可重置内存 Mock；新增 `0009_bots.sql`（`bots`/`bot_runs`/`bot_steps`/`bot_audit`、单活跃槽部分唯一索引、断链历史保留触发器与脱敏审计）及 `Store::bots()` 原子预留事务；
- **安全记忆、严格计划校验与全链路脱敏（WP-156 / WP-158 / WP-164 / WP-169 / WP-172 / WP-175 / WP-177 / WP-179 / WP-181 / WP-182 / WP-185 / WP-189 / WP-191 / WP-193）**：落地 `<data_dir>/bots/<id>/MEMORY.md` 原子存储（16 KiB UTF-8、Unix 与 Windows `GetFileInformationByHandle` 硬链接/重解析点/`FileIdentity` TOCTOU 校验）、全链路入库前与 IPC 全字段敏感信息脱敏（BUG-02）、记忆外部冲突与异步读写/清空草稿全链路保护（禁用普通保存/清空、强制预览后显式二选一，首次读取失败前禁用编辑并提供重试、Store 纵深保护无基准草稿、页头与陈旧横幅刷新统一保留草稿，冲突态重载失败立即失效预览并推进逻辑时钟拦截先前 1/2 轮迟到核实重解锁，清空失败保留草稿、清空成功剔除旧正文仅留清空期新摘录，保存成功/失败均递增读序号防迟到旧读取污染冲突预览或错误提示，引入跨 `botList`/`botGet`/`loadMemory`/`saveMemory` 统一单调因果时钟 `memoryRevClock` 与应用序列 `memoryRevApplySeq` 并结合 `revAtStart` 拦截重叠元数据先读盘落地 V2 后被迟到 V1 覆盖、重叠元数据分歧时零帧延迟原子锁止冲突预览并触发有界轻量 `botGet` 二次核实且严守在途摘要基线偏离、第三版本污染及 `V1→V2→V1` 磁盘还原重复分歧有界确认/深度上限失败关闭竞态防迟到核实回滚 V3 或解锁过期预览，同时支持外部文件 `V1→V2→V1` 还原解锁，手动还原基线自动清除过期摘录标记，P1-04 / P2-05 / P2-06 / P2-11 / P2-12 / P2-14 / P2-15 / P2-17 / P2-20 / P2-23 / P2-26 / P2-30 / P2-32 / P2-34 / P3-02）、严格防重复键计划解析/确认复核、`SessionManager` 预分配 ID 托管首轮（固定 `baseCommit` 独立 Worktree + `Ask`、禁附加目录/`copyFiles`/隐式重试、同任务锁防误停接管回合）；
- **调度恢复、真实 Tauri 命令与桌面工作区/统一待办（WP-157 / WP-159 / WP-160 / WP-162 / WP-163 / WP-166 / WP-167 / WP-170 / WP-173 / WP-174 / WP-176 / WP-178 / WP-180 / WP-183 / WP-184 / WP-186 / WP-187 / WP-188 / WP-190 / WP-192）**：落地 `BotRunner` 调度服务、启动恢复（接在 `recover_interrupted_tasks` 后）与优雅关停、全部 13 条 Tauri 命令注册，完成并发上限/删任务接管/迟到取消/人工核实全链路加固（`ConfirmStopped` 存活拦截保住 `maxParallel`、优先补结算已到达完成证据、重启/`Reprobe`/`ConfirmStopped` 三路径统一校验 `Plan` 计划 JSON），收敛前端异步同步、完整历史分页、高频流式 delta 过滤、`botList` 严格单调落地守卫与 `loadRunDetail` / `loadRuns` 全路径跨 `summaries[].currentRun` + `runsPagesByBot` + `runsById` 的统一单调版本校验（分离持久化版本新鲜度与活跃委托实时 Broker 审批/提问叠加并在同版本快照中保留实时待办计数、未取代旧详情拒绝回写并至多 1 次有界补拉且以权威指纹级 `runDetailStaleRejectedFingerprintById` 阻断组件循环重拉并交由有界退避/显式重试恢复、迟到重置分页逐行对账且严守首页边界与游标，按 Run 与版本指纹独立隔离的手动/后台详情去重与 5 步指数退避重试且彻底解除挂起 `botList` 轮询阻塞、并将同指纹已退避去重推广至 `resume`/`manual` 刷新，深链接不随无关更新重启已耗尽重试、单委托挂起不阻塞轮询与无关委托重试、获焦/全局刷新或旧版重试挂起不阻塞新版本同步、`stopAll` 锁严格限定在 `botStopAll` 请求内且统一停止后摘要/详情调度与未落地兜底补拉并按停止边界序号/响应式 `stopConfirmedNonActiveStatusByRunId` 严格隔离停止前后台去重、拒收迟到活动快照并在 Store 入口与 Chat/Runs/确认卡片全链路即时禁止已确认终态委托的计划确认、停止后立即手动打开委托可原子收敛、本地取消等操作落地新快照立即失效旧详情请求，P1-05 / P2-03 / P2-07 / P2-08 / P2-09 / P2-10 / P2-13 / P2-16 / P2-18 / P2-19 / P2-21 / P2-22 / P2-24 / P2-25 / P2-27 / P2-28 / P2-29 / P2-31 / P2-33 / P3-01）、`BotReconcileBanner` 状态精确提示（`awaitingPlan` 明确占槽，P2-04）以及记忆版本缓存一致性，提供四页签 `BotsView`、侧栏「我的 Bots」、原会话往返与统一待办 `(taskId, turnId, requestId)` 去重（`Y/A/N` 不误批计划）；
- **窗口化右侧栏并排布局与玻璃皮肤抽屉防透字（WP-194）**：`RIGHT_DRAWER_BREAKPOINT` 下探至 `660px`（`≥ 1020px` 三栏并排，`860–1019px` 开右栏时自动临时折叠左栏且可按需呼出，`660–859px` 双栏并排，`< 660px` 抽屉在玻璃皮肤下使用不透明高对比底色），补齐窄宽主会话头部/输入框 `@container` 排版与 Playwright 布局回归；
- **全量回归与升级回退核验（WP-161 / WP-165 / WP-168 / WP-171 / WP-173 ～ WP-194）**：离线自动化发布门槛 B1–B6、十三轮审核全部 50 项缺陷永久回归与 `0008→0009` 一致备份升级/回退演练全通过（详见 `docs/research/bots-validation.md`）。

`v0.8.10` 摘要：修复正式安装包中 Tauri 2 自动追加 `script-src` `.js` SHA-256 哈希导致第 3 层皮肤沙箱（珊瑚水族馆 3.0.0 鱼群/水母/波纹）与 HTML 产物 `srcdoc` 内联脚本被拦截的问题（零契约变更、零数据库迁移）：
- **正式版 CSP 放行 `srcdoc` 沙箱内联脚本**：在 `apps/desktop/src-tauri/tauri.conf.json` 配置 `dangerousDisableAssetCspModification: ["script-src"]` 并移除 `frame-src` 中无效的 `http://[::1]:*` 源表达式，新增 Rust 单测与 Playwright CSP 回归；
- **全 4 层沙箱显式 `color-scheme: light` 对齐**：外层/内层 `<iframe>` 与 `srcdoc` 统一声明 `color-scheme: light` 与透明背景（更新客户端后直接生效，已安装皮肤包无需重装）。

`v0.8.9` 摘要：在 `v0.8.8` 基础上合入皮肤解耦引擎兼容性精修（WP-152）与 SSH 远端原生 CLI 终端接续 PATH 引导修复（零契约变更、零数据库迁移）：
- **皮肤解耦引擎兼容性修复（WP-152）**：修复深色模式下第 3 层透明沙箱 `<iframe>` 被 Chromium 补白底（`color-scheme: normal`）、修复「减少动态」隐藏/恢复后沙箱二次加载守卫误伤，以及全局壁纸皮肤导航/侧栏混色可读性与窄窗抽屉不透明防穿透（修复随客户端生效，已安装皮肤包无需重装）；
- **SSH 远端「在系统终端继续」PATH / NVM 引导修复**：为远端 SSH 恢复脚本补齐用户/工具 `PATH`、`~/.profile` 与 `nvm.sh` 回退并保持单行无双引号，兼容 Windows PowerShell 5.1 与剪贴板复制执行。

`v0.8.8` 摘要：在 `v0.8.7` 基础上合入契约 `v1.61–v1.65` 五大核心能力、全量 34 套官方市场皮肤解耦升级、超长会话时间轴 3 级折叠与多额度池转交误报修复：
- **内置 Agent `/login`、`/logout` 与认证来源（契约 `v1.61`）**：全量内置 Agent（本机 + SSH 远端）支持弹窗/斜杠命令直接登出登录（Codex 原生 OAuth / Device Code、其余内置 PTY 终端与外部终端回退），不读取/不存储 Agent 官方凭据文件；
- **Claude Code & Codex 第三方模型与兼容网关（契约 `v1.62`）**：官方账号与多套第三方网关方案热切换（DeepSeek / GLM / Kimi / MiniMax / OpenRouter / 百炼 / 硅基流动 / Ollama 预设），API Key 走 OS Keychain（本机）或环境变量引用（本机/SSH），支持禁重定向 + 防跨源密钥复用 + 2 MiB 限流的 `/models` 探活与模型别名映射；
- **三层皮肤动效完全解耦 + 34 套官方皮肤全量适配（契约 `v1.63–v1.65`）**：落地第 1 层严格白名单 `effects.css` + 作用域化动画 SVG + 6 态状态图标槽、第 2 层声明式 GPU `background.sceneLayers` 与第 3 层双层零权限沙箱 `background.sceneSandbox`（含主窗口 CSP、字节 0 注入与防自导航）；`coral-aquarium 3.0.0`（Layer 3 + Layer 1）、`windmill-coast 3.0.0`（Layer 2 + Layer 1）、`steampunk-brass 2.1.0`（Layer 2 双齿轮 + Layer 1）及全部其余 31 套官方皮肤均完成适配并重建（`minAppVersion: 0.8.8`）；
- **超长会话时间轴 3 级折叠与双栏 2 级菜单**：每 10 个小长条自动合并为 1 个 `clusterPill` 大长条，悬停弹出左分组右轮次双栏联动菜单并支持键盘导航；
- **多额度池转交精准判定与安全加固**：按当前会话模型所属额度池（`agy` Gemini vs Claude/GPT、`codex` 主模型 vs Spark）过滤转交告警；修复全量 12 项审核阻塞项与 17 项重要项以及 SVG 驼峰闭合标签与 Layer 2 SVG `xmlns` 渲染。

`v0.8.7` 摘要：在 `v0.8.6` 基础上合入 WP-149 与 WP-150 两项动态皮肤深度打磨（契约 `v1.60`，零数据库迁移）并修复 Windows 进程树测试偶发 PID 复用误报：
- **「海风磨坊 2.0.0」合成器高刷实时叶片与大幅瘦身（WP-150）**：`SkinBackgroundMotionKind` 兼容追加 `windmill`，风车四叶帆、轮毂与塔身裁剪投影改由 `WindmillSails` 交给 GPU 合成器按屏幕原生刷新率平滑旋转（支持阵风转速、`speed` 调节、失焦暂停、减少动态停在 35° 及外层 `.skin-video-media` 整体透明度/模糊联动）；重编无叶片循环视频底片使皮肤包体积由 9.9 MB 降至 3.8 MB，`minAppVersion` 升至 `0.8.7`；
- **「珊瑚水族馆」水面、鱼体立体转向、海龟划水与侧栏游鱼（WP-149）**：新增 640×60 离屏水面波纹与反光并联动 9 束水下光强、水平椭圆截面鱼体转向与尾鳍延迟跟动、带划水加速/滑行阻力/回桨滞后的精细海龟，以及珊瑚水族馆下侧栏运行中会话的摆尾吐泡小鱼状态指示（不移位标题、尊重减少动态，已有 2.0.0 皮肤包无需重装即生效）；
- **Windows 进程树单测防 PID 复用误报**：`crates/braid-core/src/process.rs` 的 `descendant_pids` 增加 `CreationDate >= parent.CreationDate` 过滤，根治 Windows Runner 复用已退出系统进程 PID 导致的偶发 CI 失败。

`v0.8.6` 摘要：在 `v0.8.5` 基础上合入 WP-146 ～ WP-148，新增 **客户端实时交互 Canvas 动态皮肤引擎（`aquarium`）**、第 34 套官方皮肤 **「Coral Aquarium · 珊瑚水族馆 2.0.0」** 与 `v0.8.5` 升级自动恢复兼容（契约 `v1.59`，零数据库迁移）：
- **实时交互 Canvas 动态背景引擎（WP-147）**：`SkinBackgroundMotionKind` 兼容追加 `aquarium`，新增可复用 `LiveBackdrop` 调度器（1920×1080 / 30 fps 上限、失焦冻结原态/聚焦续播、减少动态自动回退静态底图），内置 7 群领游避障礁鱼、5 只多色发光脉动水母、海龟与水流气泡光束，支持鼠标经过散开与停留靠近的无遮挡交互，皮肤工坊同步开放「实时水族馆」预设；
- **官方市场扩至 34 套「珊瑚水族馆 2.0.0」（WP-146 + WP-147）**：明暗双套配色、磨砂玻璃输入框与 5 枚水族主题图标，皮肤包仅含声明式清单、静态底图与 SVG 图标（零脚本）；
- **`v0.8.5` 提前安装自动恢复与 `0.8.6` 版本门禁（WP-148）**：读取皮肤时按 ID、版本、缺失动效与原始字节指纹精确恢复 `v0.8.5` 裁剪掉的 `aquarium` 动效（不改写磁盘、保留用户自定义编辑），并将市场 `coral-aquarium` 的 `minAppVersion` 设为 `0.8.6`。

`v0.8.5` 摘要：在 `v0.8.4` 基础上新增 **输入框可调节磨砂玻璃、皮肤自定义样式与零脚本 GPU 动态效果**（契约 `v1.58`，零数据库迁移，`0701a0d`）：
- **协议与向后兼容**：`SkinBackgroundConfig` 扩展可选 `composerOpacity`（`0.25..=1.0`）/ `composerBlurPx`（`0..=24`），`SkinEffectsConfig` 扩展 `composerStyle`（6 种）与 `composerEffect`（5 种），Rust 校验器完整覆盖边界检查与未知枚举前向降级；既有毛玻璃壁纸皮肤无需更新即可自动获得智能派生的输入框磨砂玻璃；
- **独立装饰层与外观微调 / 皮肤工坊**：`.prompt-editor` 新增内部裁切装饰层 `.prompt-editor-fx`，确保动态扫光/流光/极光绝不裁切 `/` 与 `@` 补全弹层并遵守 `prefers-reduced-motion`；外观「当前皮肤实时微调」新增输入框磨砂模糊与不透明度滑块（按皮肤持久化、联动 3 套预设），皮肤工坊同步支持实时预览与导出；
- **5 套官方市场皮肤适配升级**：`windmill-coast 1.2.0`（glass + shimmer）、`winter-snow 2.4.0`（glass + glow）、`midnight-sakura 2.4.0`（floating + borderFlow）、`ocean-abyss 2.1.0`（pill + aurora）与 `blueprint-draft 2.1.0`（bordered + pulse）。

`v0.8.4` 摘要：在 `v0.8.3` 基础上合入动态皮肤引擎增强、全新「海风磨坊 1.1.0」动态皮肤（WP-143 ~ WP-145）、顶部菜单防误触修复与发版流水线调整：
- **玻璃面板下动态皮肤可见性修复（WP-144）**：将粒子/花瓣/水波/极光/网格动效改为外层单次强度与平方根曲线补偿，修正花瓣首帧错峰与水波周期并补充商店大图静态预览说明，15 套市场动态皮肤在默认玻璃面板下可见性显著提升（已有皮肤无需重装）；
- **「Windmill Coast · 海风磨坊 1.1.0」与独立背景侧栏圆角对齐（WP-143 + WP-145）**：官方皮肤市场扩至 33 套，新增 1080p 静音循环视频壁纸（四叶风车转动、塔身投影、薄云慢移、海面碎光、草穗摆动与 4 处波光，支持失焦暂停与减少动态回退静态封面），同步为带独立背景的桌面左侧栏统一 `--radius-frame` 圆角、边框与三栏对齐；
- **顶部菜单防误触修复（`4b8a727`）**：在 `overlays.tsx` 为 `DropdownMenu` / `ContextMenu` 各类菜单项增加 `pointerdown` 归属守卫，拦截未经该项按下而直接 `pointerup` 触发的 Radix 合成点击，根治快速点击标题栏「文件 / 编辑 / 视图 / 帮助」并顺势微移松手时误进第一项的问题；
- **发版流水线默认跳过 macOS 构建（`a14a330`）**：鉴于 GitHub 托管 macOS runner 持续排队 15 分钟超时取消，`.github/workflows/release.yml` 暂时默认跳过 `build-macos`，保留手动 `workflow_dispatch` 开启 `include_macos=true` 按需构建能力。

`v0.8.3` 摘要：在 `v0.8.2` 基础上新增单项目 **「主目录 + 附加目录」多根工作区** 全链路支持（契约 `v1.57`，零数据库迁移）：
- **协议与持久化（`ac63d77`）**：`Workspace` 与 `WorkspacePatch` 向后兼容追加 `additionalPaths`，持久化于既有 `workspaces.settings_json`，后端严格校验本地/同 SSH 主机目录存在性、规范化去重并在变更时自动失效文件索引缓存；
- **编辑项目多目录管理（`ac63d77`）**：主目录只读带徽标且不可删除，附加目录支持本机多选与同主机 SSH 远端目录浏览器（`RemoteDirPickerDialog`）增删（仅解除关联不删磁盘文件），有运行中会话时温和提示且不中断任务；
- **Agent 透传与文件作用域打通（`ac63d77`）**：`SessionSpec.additional_dirs` 自动透传至 `agy`/`claude`（`--add-dir`）与 `codex`（`workspaceWrite.writableRoots`）；附加目录纳入工作区一级只读预览范围（本机/SSH 一致，凭据硬黑名单持续生效），`@` 文件引用与右侧 `FilesPanel` 支持目录切换与来源徽标。

`v0.8.2` 摘要：在 `v0.8.1` 基础上完成 6 项桌面原生交互、渲染与活场景光效精修：
- **修复活场景皮肤光晕过曝遮糊底图 + 5 套皮肤升至 `v2.3.0`**：消除动态背景层的孤立层叠上下文与暗色叠层、恢复真实 `mix-blend-mode: screen` 壁纸加光，将木屋 4 扇窗火收紧至真实窗格尺寸、收细星芒并微调烟囱炊烟，彻底解决 `v2.2.0` 窗火糊成黄块与星芒过大的问题；
- **尾部分页按完整轮次对齐防代码块劈裂（`c6b2825`）**：`Events::tail` 与 Web Mock 分页边界统一向左对齐至 `TurnStarted`，彻底修复超 250 分片的长流式回复/代码块首屏被腰斩导致 Markdown 围栏颠倒的问题；
- **全界面选区控制与跨面板隔离（`9afc763`）**：桌面壳层与左侧栏（除编辑态输入框外）默认不可选，对话正文/右侧边栏/`/btw`/审阅区独立划选并锁死跨面板拖动串选，同步收敛 `Ctrl+A` 与「编辑 → 全选」范围；
- **「编辑」菜单按上下文实时启禁用（`9afc763`）**：撤销/重做/剪切/复制/粘贴/全选按选中文本与可写输入态实时启禁用，并修复 `onOpenChange` 覆盖 `onPointerDown` 捕获上下文的 Bug；
- **运行中展开项目文件夹图标修复（`9afc763`）**：仅折叠态运行中项目使用 `folderRunning` 图标，展开态恢复 `folderOpen` 展开样式；
- **应用内更新弹窗结构化更新说明闭环（`bd3e56a`）**：建立 `CHANGELOG.md` + `scripts/extract_release_notes.py` 自动注入 `latest.json` 与 GitHub Release，升级 `UpdateDialog` 支持结构化 Markdown 渲染与「查看发布页」直达。

`v0.8.1` 摘要：在 `v0.8.0` 基础上快速精修 5 项实机高频体验与渲染问题：
- **活场景微动效穿透力与层级修复 + 5 套皮肤升至 `v2.2.0`**：修复烟囱炊烟百分比位移仅上升约 30px、`.app-shell::after` 暗色遮罩与 `contain: strict` 盖压微动效的问题，为视频壁纸补齐独立压暗分层；为炉火新增反相暗落层与外扩暖光晕、炊烟扩至 6 团 S 形升空烟柱、增强月晕/星芒/光束/波光对比度，同步升级 `winter-snow`、`midnight-sakura`、`old-town-water`、`harbor-dusk`、`cosmic-nebula` 至 `v2.2.0`；
- **修复 SSH 断连提示条误报**：严格按当前任务所属 SSH 主机作用域控制显示，彻底消除本地会话与 30 分钟正常休眠误弹「SSH 连接已断开」条的问题，仅在远程 SSH 会话真实断网、唤醒探活失败或远端 Provider 报错时显示，手动重连只探测当前主机不再被其他离线主机阻塞；
- **「一键总结续开」移入顶部 `...` 菜单**：移除输入框上方常驻长会话提示条（保留真实限额耗尽时的转交提示），在会话头部 `...` 菜单中直接提供「一键总结续开」入口；
- **超大历史尾部分页完整时间轴索引（契约 `v1.56`）**：`Events::tail` 首次拉取同步返回轻量化 `turnSummaries`（不含 Base64 图片字节），首屏保持 250 事件秒开的同时左侧时间轴立即展示全部历史日期胶囊与圆点，点击任意未加载轮次或全局搜索跳转时通过 `loadUntilSeq` 批量补齐直达；
- **交接弹窗输入竞态修复（`c44415e`）**：`HandoffDialog` 改用同步 ref 追踪手动编辑态，消除 React 19 被动 `useEffect` 竞态覆盖用户编辑内容的问题。

`v0.8.0` 摘要：在 `v0.7.5` 基础上合入当前皮肤实时显示微调以及全部 7 个工作包（WP-136 ～ WP-142）：
- **当前皮肤实时显示微调 & 30 套全量高清插画 WebP 壁纸（`38ff701` + WP-136）**：外观页支持按皮肤实时微调毛玻璃模糊（可关至 `0px`）、面板不透明度与背景遮罩暗度及 3 档快捷预设；官方市场全部 30 套壁纸皮肤均已升级为 `1920×1080` WebP 高清精绘插画（`v2.0.0` + `hd` 标签）、`mock-catalog.json` 瘦身至 `416 KiB`、Rust 清单前向兼容降级及前后端 `minAppVersion` 安装前版本拦截；
- **活场景锚点微动效与静音循环视频壁纸（WP-142，契约 `v1.55`）**：新增与 `cover` 壁纸像素锁定的 6 种零脚本纯 CSS GPU 微动效（`flicker` / `smoke` / `twinkle` / `glow` / `beam` / `shimmer`），升级 `winter-snow`（木屋炉火、烟囱炊烟、月晕、星芒 + 三层飘雪）及 `midnight-sakura`、`old-town-water`、`harbor-dusk`、`cosmic-nebula` 至 `v2.1.0`；受控放行 `.webm`/`.mp4` 静音循环视频壁纸（EBML/`ftyp` 魔数校验、15 MiB 上限、失焦暂停、减少动态展示封面与皮肤工坊导入）；
- **长会话一键总结续开 + 额度耗尽一键转交（WP-138）**：`Composer` 上方新增零流式重渲染引导条，上下文 ≥ 75% / ≥ 40 轮 / 隔天 12h+ 长会话可一键紧凑续开，命中限额报错（含 OpenCode `-32003` / `quota_exhausted`）或本地额度 ≤ 2% 自动推荐同主机其他有额度 Agent 一键转交；
- **AI Commit / PR 文案起草增强（WP-139，契约 `v1.53`）**：`ChangesPanel` 新增只读双轨起草助手（隔离只读 AI 单轮优先 + 本地确定性规则兜底，过滤敏感文件 Diff，绝不自动提交/推送/建 PR）；
- **SSH 断网/休眠重连恢复 + 超大历史尾部分页减负（WP-140，契约 `v1.54`）**：SSH 瞬断落盘可恢复 Notice 并优雅回退 `Idle` 保留 `provider_session_id`，支持网络恢复/休眠唤醒防抖探活与一键重连；SQLite 新增索引 `Events::tail` 首屏仅加载最近 250 条事件并支持顶部无跳动懒加载更早历史；
- **主流 Agent 最新协议对齐（WP-141）**：对齐 Claude Code `2.1.35x`（`--forward-subagent-text` / `--effort` / `--fork-session`）、Codex `0.180.0`（schema 刷新 / `thread/sample/textDelta` / 审阅 `effort` 回退）、Antigravity `1.6.3`（网络超时错误归类 / `-32002` / `--add-dir` & `--sandbox`）、OpenCode ACP（`-32003` `quota_exhausted`）与 Pi `1.11.0`（`--fork` / `excludeFromContext`）；
- **macOS ARM64 自动发版流水线（WP-137）**：`.github/workflows/release.yml` 升级为 `validate` + `build-windows` + `build-macos`（`include_macos` 开关）+ `publish-release` 双平台发布与双平台 `latest.json` 合并。

`v0.7.5` 摘要：在 `v0.7.4` 基础上合入皮肤标签筛选、运行中项目自定义特效、三层受控非项目文件只读预览（含多选添加项目目录）及 **WP-135**「冬日飘雪」动态皮肤：
- **皮肤标签筛选与个人标签管理**：官方市场全部 32 套皮肤补齐风格分类标签，皮肤市场与已安装皮肤均新增多标签交集筛选条、标签计数、卡片标签点击直筛、刷新反馈与个人自定义标签弹窗（本地持久化、更新皮肤不丢失）；
- **运行中项目可定制特效（契约 `v1.51`）**：侧边栏项目行与底部「无项目会话」条在存在运行/启动中会话时实时展示状态与数量（折叠后一目了然）；支持 6 种零脚本 CSS 项目运行特效（`pulse` / `bar` / `shimmer` / `border` / `aurora` / `minimal`）与 `folderRunning` 自定义图标插槽，可在皮肤工坊实时配置并已适配官方市场皮肤；
- **三层受控非项目文件只读预览与多目录添加项目（契约 `v1.51`）**：本机与 SSH 远程均支持自动预览其他同端已注册项目及本会话明确引用/修改的外部文件，桌面端对陌生外部文件提供「仅本次只读预览」与「外部打开」兜底（全链路强制凭据/敏感目录硬黑名单 + realpath 符号链接校验，远控网关严格隔离）；本地与 SSH 添加项目均支持一次多选批量导入多个项目目录；
- **WP-135 原生飘雪动效与「冬日飘雪」动态皮肤（契约 `v1.51`）**：新增零脚本三层景深 59 片雪花 `snow` 动态背景与 `winter-snow`（Winter Snowfall）高清明暗双套场景皮肤，官方市场扩至 32 套。

`v0.7.4` 摘要：在 `v0.7.3` 基础上合入 16 套原创社区皮肤、Markdown 行内图片渲染与长消息展开滚动修复：
- **官方皮肤市场扩至 31 套（WP-133 + WP-134）**：新增 8 套自然风光与城市风格皮肤（`alpine-dawn`、`autumn-woods`、`lavender-breeze`、`aurora-tundra`、`rain-city`、`old-town-water`、`parisian-morning`、`harbor-dusk`）与 8 套艺术流派与复古科技皮肤（`bauhaus-grid`、`art-deco-noir`、`memphis-pop`、`dunhuang-mural`、`blueprint-draft`、`amber-crt`、`steampunk-brass`、`cosmic-nebula`），全量接入 `v1.48` 动效与图标插槽并通过 WCAG AA / SHA-256 端到端校验；
- **Markdown 行内图片与灯箱查看**：对话回复、子代理、`/btw` 以及文件/产物 Markdown 预览支持受控加载本机、产物、SSH 远程与 `data:image/*` 行内图片（含裸文件名回退解析、LRU 缓存、失败重试与全屏灯箱预览）；
- **长消息展开防跳转修复**：移除展开长消息与图片加载时触发的全局 `virtualizer.measure()` 缓存清空，改为单行精准重测并保护滚动锚点，彻底修复点击历史长消息「展开全部」后跳至会话底部的问题。

`v0.7.3` 摘要：在 `v0.7.0`（WP-129 ~ WP-132）基础上合入高频性能、稳定性与体验打磨：
- **皮肤市场与已安装分页**：每页 9 张分页（`SkinPagination`）、已安装搜索与来源筛选、页内缩略图懒解码；
- **长会话与大仓库/SSH 响应提速**：回合前后 Git 快照改为非阻塞快速等待 + 后台落盘（`edit_and_resend` 回滚前等待挂起快照完成）、SSH 快照与 Diff 合并为单次往返、本地 Git 30s 超时保护、Tauri 事件积压快照重同步与前端 `turnCompleted` 状态防滞后校准；
- **右侧产物区多格式内联预览**：新增 HTML（严格沙箱）、CSV/TSV/XLSX（多 Sheet 可搜索排序表格）、PDF（Blob URL 内嵌）、DOCX（结构化 Markdown 渲染）以及 JSON/SQL/YAML/TOML/XML/TXT 语法高亮预览（本机与 SSH 一致支持）；
- **右侧边栏滚动条统一**：文件/变更/批注/计划列表统一接入悬浮 `ScrollArea`，代码/Diff/表格/预览/终端滚动条统一为静止隐藏、悬停显隐的细滑块；
- **输入框发送清空竞态修复**：主输入框发送中锁定 `readOnly` 与同步写入保护、`useDraftsStore` 无操作去重与内容等价清空，杜绝消息已发但文本残留输入框的偶发问题。

`v0.7.0` 摘要：在 `v0.6.4` 基础上合入 SQLite 30s 超时修复、单极性皮肤主题锁定、**WP-128**（6 套二次元社区皮肤，官方市场共 15 套）以及 **`v0.7.0-W1` 四路并行工作包（WP-129 ~ WP-132）**：
1. **WP-129（皮肤进阶表达力，契约 `v1.48`）**：会话执行 6 种动效、文件夹与左侧 10 槽 Dock 全量图标/样式、零脚本 GPU 动态背景与 `.gif` 安全放行、已装皮肤背景图缩略图、皮肤工坊编辑预览、商店大图弹窗及 3 套样例皮肤升级；
2. **WP-130（多模型对比分屏竞技场，零契约变更）**：2–8 候选上限、同 Agent 批量多模型快选、并排 2/3/4 列滚动与多行网格、单列聚焦/隐藏/固定/同步滚动、1–5 星评分备注（兼容盲评）与 Markdown 评测报告导出；
3. **WP-131（全 Agent 通用 `/btw` 旁路提问，契约 `v1.49`）**：原生通道 + 隔离只读临时会话回退（6,000 字快照、强制 Ask 自动拒签、退出必 `shutdown()`）、全 Agent 顶栏开放、10 条历史与输入框 `/btw` 不打断主轮次；
4. **WP-132（跨 Agent 协作流进阶，契约 `v1.50`）**：自定义模板便携 JSON 导入/导出、单会话一键转入协作流 Stage 1、阶段级 Git Worktree 隔离与显式触发 `braid.json` 阶段验收回流下游。

WP-38 摘要：生成高清 Braid 编织图标组（512/256/128/32 PNG + 7 帧 ICO）；配置 Windows NSIS 每用户安装包（本机实测产出 7.73 MiB 安装包，Release 版冒烟无 mock 泄漏）；新增 `.github/workflows/ci.yml`、`.github/workflows/release.yml` 与 `docs/release.md`。

SP-01 结论已同步：ADR-001 改为默认共享进程池；WP-12、WP-13 任务卡按实测修订。

## 工作包状态

| WP | 名称 | 波次 | 状态 | 会话 / 分支 | 备注 |
|---|---|---|---|---|---|
| WP-00 | 工程脚手架与骨架占位 | W0 | 已合并 | wp/00-01-foundation | |
| WP-01 | 领域模型与接口契约 | W0 | 已合并 | wp/00-01-foundation | 契约 v1 冻结 |
| SP-01 | agy ACP 侦察 | W0 | 已合并 | sp/01-agy-acp | 未登录报错样本待 WP-13 补测 |
| WP-02 | Mock Provider、fixtures、mockApi | W1 | 已合并 | wp/02-mock | |
| WP-10 | SQLite 持久化 | W1 | 已合并 | wp/10-store | rusqlite bundled |
| WP-12 | 通用 ACP 客户端与共享进程池 | W1 | 已合并 | wp/12-acp | 自写 ACP 类型，参考 schema v1.22.0 |
| WP-15 | 应用壳、设计系统、侧栏、命令面板 | W1 | 已合并 | wp/15-shell | |
| WP-19 | git 状态、轮次快照与 diff | W1 | 已合并 | wp/19-git | |
| WP-11 | 核心会话管理 | W2 | 已合并 | wp/11-core | BraidCore 门面、40ms delta 合并、路径安全校验 |
| WP-13 | agy Provider | W2 | 已合并 | wp/13-agy | 真机 5 项测试通过（含共享池与 FullAuto 隔离），agy 1.5.24 |
| WP-16 | 会话视图 | W2 | 已合并 | wp/16-conversation | 5000 条虚拟滚动 53.5fps，transcript store 已接管 WP-17/20 |
| WP-17 | 输入框与新建任务页 | W2 | 已合并 | wp/17-composer | 已切换为正式 transcript store |
| WP-20 | 右面板 | W2 | 已合并 | wp/20-panels | 已切换为正式 transcript store |
| WP-21 | 设置与首次启动引导 | W2 | 已合并 | wp/21-settings | shouldShowOnboarding 已接入 bootstrap |
| WP-14 | Tauri 桥接与真实 API | W3 | 已合并 | wp/14-bridge | 43 命令 + 4 事件 + v1.1 兼容追加，真机 WebView2 + agy 验证通过 |
| WP-18 | 审批 | W3 | 已合并 | wp/18-approvals | ApprovalCard、ApprovalBadge、ApprovalInbox 与全局审批 store |
| WP-23 | M1 联调与验收 | W4 | 已合并 | wp/23-m1-integration | M1 35/35 P0 通过，修复 6 项跨模块问题，性能全部达标 |
| WP-30 | Codex Provider | W5-A | 已合并 | wp/30-codex | codex-cli 0.173.0 真机 5 项全通过（含 3 agy + 3 Codex 并行），已注册进 state.rs |
| WP-31 | worktree 隔离与合并 | W5-A | 已合并 | wp/31-worktree | git/core/WorktreeBar 已接入 ChangesPanel 与 NewTaskView |
| WP-32 | 看板、全局状态、通知、搜索 | W5-A | 已合并 | wp/32-board | 契约 v1.2、FTS5 万条搜索 4.5–6.6ms、BoardView 与桌面通知 |
| WP-33 | 配额与用量 | W5-A | 已合并 | wp/33-usage | agy usage --json 真机核验通过，侧栏状态点悬浮配额条 |
| WP-34 | 会话恢复、崩溃恢复、并发上限 | W5-B | 已合并 | wp/34-resume | 启动恢复+Notice、上下文摘要降级、3次崩溃熔断、空闲回收、并发FIFO调度；真机 agy+Codex 恢复通过 |
| WP-35 | 全屏审阅与按文件回滚 | W5-A | 已合并 | wp/35-review | ReviewView 键盘审阅 + 运行态守卫与 Notice |
| WP-36 | Codex 风格极简 UI 重构与无项目自由会话 | W5-C | 已合并 | wp/36-ui-codex | 隐藏 __scratch__ 自由会话 + Codex 极简布局双主题，零契约变更 |
| WP-37 | 上下文窗口环、左下角手动额度环、全会话思考档位滑条 | W5-D | 已合并 | wp/37-context-quota-effort | 契约 v1.3、缓存命中率口径校准、纯手动额度环、全会话滑条 |
| WP-38 | Windows 测试版打包与 GitHub Actions 发布流水线 | W5-E | 已合并 | wp/38-ci-release | 高清编织图标 + NSIS currentUser（7.73 MiB 实测通过）+ ci.yml / release.yml |
| WP-39 | 锁定 Rust 工具链 1.98.0 与修复 CI Clippy 漂移 | W5-F | 已合并 | wp/39-ci-toolchain-pin | 锁定 `rust-toolchain.toml` 与 CI/Release 为 Rust 1.98.0 并简化 `git.rs`；`v0.1.0-alpha.1` 已发布 |
| WP-44 | 额度入口重设计、Codex Credits、并发 0 修复与 Provider 开关 | W6-A | 已合并 | wp/44-quota-settings-polish | 固定中性额度图标 + Codex Credits 展示 + 并发 0–20 + Provider 启停开关（已接 NewTaskView） |
| WP-45 | Agent `/` 命令全量补全执行与 Git 分支选择器 | W6-A | 已合并 | wp/45-slash-commands-and-branches | 契约 v1.4、agy 冷探测/codex 5 命令真实 RPC 执行 + Codex 风格 BranchPicker |
| WP-46 | SSH 远程 Agent（agy / codex）与完整远程工作区 | W6-B | 已合并 | wp/46-ssh-remote-agents | 契约 v1.5 + 迁移 0004 + OpenSSH BatchMode/POSIX 转义 + 远端 Git/Diff/Worktree/FS + 假 SSH 全链路集成测试 |
| WP-47 | 顶部标题栏重构、内框圆角外观与 Tauri 自动更新 | W6-A | 已合并 | wp/47-titlebar-shell-updater | 最大化双框图标 + 4 组菜单 + 圆角内框 + tauri-plugin-updater（`v0.1.0-alpha.2` 已发布） |
| WP-48 | 思考档位瘦身、侧栏项目管理菜单、额度点开刷新与 Worktree 提示 | W6-C | 已合并 | wp/48-sidebar-effort-quota-polish | 契约 v1.6 + 迁移 0005 + 档位瘦身 + 项目右键/`...` 菜单 + 额度点开刷新 + Worktree Tooltip |
| WP-49 | 导入本机历史会话（Antigravity `agy` & Codex） | W6-C | 已合并 | wp/49-import-external-sessions | 契约 v1.6 + agy `session/list`+`load` & codex `thread/list`+`read` 导入去重与无缝续聊 |
| WP-53 | 设置页 Codex 风格布局重排与圆角内框统一 | W6-C | 已合并 | wp/53-settings-codex-layout | SettingsNav 替换项目侧栏 + 关键词搜索 + 右侧纯设置内容独享 12px 圆角内框 |
| WP-54 | 添加工作区菜单修复、Worktree 基线提示与 Windows 系统托盘 | W6-D | 已合并 | wp/54-menu-fix-and-windows-tray | 契约 v1.7、全局 DropdownMenu/ContextMenu 项样式根治 + Worktree 基线语义 + Windows 托盘与关闭最小化设置 |
| WP-55 | SSH 远程 Agent 独立配置开关与全 Provider 模型开关过滤 | W6-D | 已合并 | wp/55-ssh-agent-cards-and-model-toggles | 契约 v1.7、SSH 主机内嵌独立 agy/Codex 卡片 + ProviderConfig.disabledModels 全量模型开关 |
| WP-56 | 导入历史会话支持 Antigravity 桌面版与 CLI 版双来源 | W6-D | 已合并 | wp/56-agy-desktop-history-import | 契约 v1.7、`agy acp --app-data-dir antigravity` 桌面版导入、`desktop:` 路由续聊与 4 组来源筛选 |
| WP-57 | 即时标题、agy 512K 上下文、Info 实时 Token 与额度分标签/可用视角 | W6-D | 已合并 | wp/57-title-context-info-polish | 首条提示词即时落标题 + agy 512K 封顶 + Info 实时 Token + 额度本机/SSH 分标签按需刷新与可用百分比 |
| WP-58 | 会话过程步骤默认折叠与「会话信息密度」设置 | W6-D | 已合并 | wp/58-conversation-activity-density | 契约 v1.7、工具/编辑/命令/思考过程默认聚合折叠 + 外观页三档「会话信息密度」设置（精简/标准/详细） |
| WP-59 | 顶栏面包屑、双击重命名、Ctrl 多选、绿点/红停、对话跳转与消息复制/分支 | W6-D | 已合并 | wp/59-header-rename-multiselect-dot | 契约 v1.8、`项目名 / 标题` + 双击重命名 + Ctrl/Shift 多选 + 绿点/红停 + 左侧对话快速跳转栏 + 消息复制与 `task_fork` 分支 |
| WP-60 | 缺失设置项补齐、视图与布局记忆及孤立 Worktree 清理 | W6-D | 已合并 | wp/60-settings-persistence-and-worktree-prune | 契约 v1.8、看板/Diff 默认模式记忆 + Worktree 默认值 + 自动更新开关与检查 + 侧栏/右栏/折叠记忆 + `worktree_prune` 真后端 |
| WP-61 | 定时任务（Scheduled Tasks / Automations） | W6-D | 已合并 | wp/61-scheduled-tasks | 契约 v1.9 + 迁移 0006、左侧 Dock 定时任务图标 + 新聊天下方「新建任务」+ Codex 风格模板/设置弹窗 + Rust 后台定时调度 |
| WP-62 | 会话体验精修、撤回编辑重发、终端实时流、等待任务、失败态修复与空项目展示 | W6-E | 已合并 | wp/62-conversation-polish-revert-streaming | 契约 v1.10、用户气泡靠右限高 + Codex 原生 revert/agy fork 归档撤回重发 + 终端尾部流式 + schedule 等待倒计时 + failed 态修复 + 空项目展开「暂无聊天」 |
| WP-63 | 体验精修与高频遗留项（圆点间距、权限可切换、步骤图标、图/文附件、搜索定位、定时终态、引导跳过） | M3-A | 已合并 | wp/63-timeline-search-schedule-polish | 契约 v1.11（TaskPatch.approvalPolicy），8 张验收图 + 权限热会话重置 + 定时异步终态追踪 |
| WP-64 | OpenCode Provider（`opencode acp`） | M3-A | 已合并 | wp/64-provider-opencode | 复用 `braid-acp`，本机 `opencode v2.4.5` 真机 2/2 通过（12 模型、原生 fork、历史导入与清理） |
| WP-65 | Pi Agent Provider（`pi --mode rpc`） | M3-A | 已合并 | wp/65-provider-pi | 原生 JSONL RPC 客户端，本机 `pi 1.8.0` 真机冒烟通过（18 模型、18 命令、实时工具流、审批与 clone fork） |
| WP-40 | Claude Code 与通用 ACP | M3 | 已替代 | wp/77, wp/86 | 通用自定义 ACP 已由 WP-77 落地，原生 Claude Code Provider 已由 WP-86 落地 |
| WP-41 | 集成终端 | M3-B | 已合并 | wp/41-terminal | `portable-pty` / ConPTY + `@xterm/xterm` 右面板多标签终端，零契约变更，含 opener 外链、并发关闭与早期退出竞态加固 |
| WP-42 | 跨 Agent 转交 | M3-B | 已合并 | wp/42-handoff | 契约 v1.12 `Task.parent` + 迁移 0007 + 可编辑交接摘要、Worktree 共享保护与双向谱系跳转 |
| WP-43 | 产物面板 | M3-B | 已合并 | wp/43-artifacts | 契约 v1.13 `FileReadResult` 小图 base64 + 右面板 Markdown 渲染与图片缩放预览 |
| WP-66 | 体验痛点精修（显式 `@` 引用、外部文件拖拽、Files 路径与系统打开、无延迟发送、未读计数、OpenCode 实时上下文与导入双向同步） | M3-C | 已合并 | wp/66-composer-scroll-opencode-usage-sync | 契约 v1.14 兼容追加，8 项实机高频体验问题一次性精修，6 张验收截图 |
| WP-67 | Provider 模型列表主动刷新、缓存穿透与 Pi 作用域模型对齐 | M3-C | 已合并 | wp/67-provider-models-refresh-and-pi-scope | 零契约变更，全链路 `list_models_fresh` 缓存穿透（含 OpenCode 补齐）、Pi `isScoped` 对齐与中间回复操作栏收敛 |
| WP-50 | 打包、签名、自动更新 | W7 | 已并入 | wp/38, wp/47, wp/51 | 90% 已在 WP-38/WP-47 落地并连续发布至 `v0.1.0-alpha.6`，残余正式版清单与卸载数据保留核验并入 WP-51 收口 |
| WP-51 | E2E 回归、前端拆包与性能优化 | W7 | 已合并 | wp/51-e2e-perf | Playwright Edge E2E 9/9 连跑 3 轮全绿；生产入口 1,870 kB → 344 kB（gzip 103 kB，0 mock 泄漏）；5 慢会话并发关闭 307 ms；`braid-git` 千文件中位数 4.42s → 1.72s；冷启动 1.90s（0 残留）；`docs/perf.md` 与 `docs/release.md` 正式版清单就绪 |
| WP-68 | 源会话同步对齐修复、获焦自动刷新与回放日志减负 | W7 | 已合并 | wp/68-external-sync-align | 新增 `sync_align.rs`（17 单测）+ `tests/sync_external.rs`（2 集成测）修复 `agy` 回放丢图与 Codex `[图片附件]` 对齐；`ConversationHeader` 窗口获焦 30s 冷却自动同步；`RawLogRouter::noop()` 默认关闭 ACP 历史回放临时日志 |
| WP-69 | 冷启动与休眠会话发消息即刻上屏与后台异步恢复 | v0.1.1 | 已合并 | wp/69-instant-prompt-dispatch | 复用 `PreparedStart` 将 `SessionManager::prompt` 改为即刻落库 `TurnStarted`（实测 8.1 ms 返回）+ 并发 `reconnect_session`/`git.snapshot` + 恢复阶段取消与失败兜底 + 摘要排除当前轮；新增 `tests/instant_prompt.rs` 全绿 |
| WP-70 | 手风琴式对话轮次时间轴（点击分组小长条展开圆点与自动收拢） | v0.1.1 | 已合并 | wp/70-accordion-turn-timeline | 单活手风琴时间轴（点击小长条展开并跳转、其余上下分组自动收拢、滚动与搜索自动切组、单日 >20 轮自动分段、键盘导航与防误触悬停），4 张深浅主题验收截图 |
| WP-71 | 源会话同步尾轮中途刷新自愈与非当天日期展示 | v0.1.2 | 已合并 | wp/71-external-sync-tail-refresh | 升级 `SyncPlan` 识别尾轮延续增长、`replace_tail_history` 单事务原子替换与 `updated_at` 推进、保留本地原图并自动刷新 transcript；非当天小圆点摘要与对话记录显示 `YYYY年M月D日 HH:mm` |
| WP-72 | 时间轴圆点长条视觉统一与远程桌面运行态圆环动效修复 | v0.1.2 | 已合并 | wp/72-timeline-and-spinner-polish | 纯 CSS 精修：长条与圆点严格等宽（5×12 / 5×5）、统一 4px 净间距、柔和中性色与等尺寸活跃点；RDP / 减弱动态模式下运行态圆环改为 2.2s 温和慢转，3 张 Edge 实测截图通过 |
| WP-73 | 消除 agy 自动更新闪窗与 Providers Agent 更新管理 | v0.1.3 | 已合并 | wp/73-provider-update-and-no-flash | 兼容契约 v1.15、`AGY_CLI_DISABLE_AUTO_UPDATE=true` 根治闪窗（已实机冷却期后实测 0 闪窗）+ 进入 Providers 自动检测全部本地/SSH Agent 版本并支持安全一键更新 |
| WP-74 | 侧栏无项目会话专区、快捷主题切换与新建会话默认配置 | v0.1.3 | 已合并 | wp/74-sidebar-scratch-section | 兼容契约 v1.16（零迁移）：无项目会话下沉折叠/默认5条展开 + 图标栏账号额度上方快捷主题切换 + 设置页新建会话默认 Agent/模型/思考档位，4 张 Edge 截图与全量检查通过 |
| WP-75 | 多 Agent 并排对比模式（Arena / Compare） | v0.2.0-W1 | 已合并 | wp/75-multi-agent-compare | 兼容契约 v1.17 + 迁移 0008：2~4 候选同基线独立 worktree 并行对比、多列实时对话/Diff 切换、同步追问与合并优先安全采纳/落选清理，5 张 Edge 验收图与 main 全量检查通过 |
| WP-76 | 高频工作流、PRD 遗留效率项收口与 Pi todolist 计划联动 | v0.2.0-W2 | 已合并 | wp/76-workflow-efficiency-and-pi-plan | 兼容契约 v1.18（零迁移）：项目级默认配置（FR-WS-04）、输入框上下键历史（FR-CMP-07）、快捷键自定义录制（FR-SET-03）、非 Git 目录改动降级（FR-DIF-06）、自定义 worktree 根目录持久化、Pi 扩展 todolist/计划类工具自动映射为 PlanUpdated，4 张 Edge 验收图与 main 全量检查通过 |
| WP-77 | 通用自定义 ACP Provider（FR-PRV-06） | v0.2.0-W2 | 已合并 | wp/77-generic-acp-provider | 兼容契约 v1.19（零迁移）：基于 `braid-acp` 实现 `GenericAcpFlavor` 动态注册为 `acp:<id>`、`settings` 独立 key 持久化、热重载与活跃任务删除保护、设置页「自定义 ACP Agent」区块及「文件」菜单去冗余「设置」，4 张 Edge 验收图与 main 全量检查通过 |
| WP-78 | 中英文双语界面（i18n）与无障碍完善（a11y） | v0.2.0-W3 | 已合并 | wp/78-i18n-and-a11y | 零契约变更、零迁移、零新增依赖：660+ 词条强类型 `src/i18n/`、中英文实时切换、未翻译硬编码静态扫描门禁、全量图标按钮 ARIA/焦点环/WCAG AA 对比度实测全部 ≥ 4.5:1、附带 `ConversationView` 小幅上滚回弹修复及回归单测，6 张英文态 Edge 截图与 main 全量检查通过 |
| WP-79 | 产品级 GitHub README 与真实界面展示配图 | v0.2.0-W3 | 已合并 | wp/79-product-readme | 零业务代码改动：新增根目录双语产品主页 `README.md` / `README.en.md`（深浅主题自适应 Hero）、7 张 `1440×900` 统一规格实机展示截图（`docs/assets/readme/`）并整理 `docs/README.md` 内部索引 |
| WP-80 | 右面板标签栏窄宽溢出收拢与双语语言设置标识 | v0.2.1 | 已合并 | wp/80-right-panel-overflow-and-locale-signpost | 纯前端、零契约变更：抽离 `RightPanelTabs` 实现右面板关闭按钮钉死 + 窄宽溢出标签自动收拢至 `···` 下拉菜单与激活项保活；设置页语言项加 `Globe` 图标与双语标题 `界面语言 / Language`（英文态 `Interface Language / 语言`），4 张 Edge 截图与 `main` 全量检查通过（45 files / 298 tests） |
| WP-81 | 会话切换滚动落位根治与 SSH 远程项目新建目录 | v0.2.1 | 已合并 | wp/81-conversation-scroll-restore | 兼容追加契约 `v1.20`（`ssh_create_dir`，零迁移）：修复恢复帧提前清空、`handleScroll` 切任务与内容增长误退出跟随、长会话两帧沉底、禁用跟随态测量回拉及 `resetTask` 原子离屏重载；「添加 SSH 远程项目」弹窗支持新建远端目录并自动切入，3 张 Edge 截图与全量检查通过 |
| WP-82 | 用量统计与订阅周期报销仪表盘 | v0.2.1 | 已合并 | wp/82-usage-analytics-dashboard | 兼容追加契约 `v1.21`（零迁移、零新增依赖）：Braid SQLite 全量轮次聚合 + OpenCode/Codex/Pi 本机日志只读去重扫描 + 官方实时额度联动 + 自定义订阅计费周期/费用/额度/手动补充 + 每日堆叠 SVG 趋势图 + 报销截图模式与 Markdown/CSV 导出，5 张 Edge 截图与全量检查通过 |
| WP-83 | SSH 远程主机支持 Pi Agent（`ssh:<host>:pi`） | v0.2.1 | 已合并 | wp/83-ssh-remote-pi-agent | 兼容追加契约 `v1.22`（`SshHostConfig.piCommand`、`SshTestResult.piVersion`，零迁移）：为 SSH 远端主机补齐一等 Pi Agent 探测、模型/命令/会话/续聊/分支/升级与独立设置卡片，并扩充 SSH `PATH_SETUP` 支持 `.bun/bin` 与 `.volta/bin`，3 张 Edge 截图与全量回归通过 |
| WP-84 | 侧栏项目区与无项目会话专区上下隔离与弹性限高 | v0.2.1 | 已合并 | wp/84-sidebar-scratch-dock | 纯前端、零契约变更：项目列表独立滚动不被挤占，无项目会话贴底停靠、折叠收成单行、展开弹性限高内部独立滚动并支持拖拽/键盘分隔线调节与持久化，3 张 Edge 截图与全量回归通过（48 files / 318 tests） |
| WP-85 | SSH 远程 OpenCode 与自定义远程 ACP Agent（Hermes / OpenClaw 等） | v0.2.1 | 已合并 | wp/85-ssh-remote-opencode-and-custom-acp | 兼容追加契约 `v1.23`（`SshHostConfig.opencodeCommand`、`SshTestResult.opencodeVersion`、`CustomAcpProviderConfig.sshHostId`，零迁移）：内置 SSH 远程 OpenCode（`ssh:<host>:opencode`）+ 自定义 ACP 支持绑定任意 SSH 主机（`ssh:<host>:acp:<slug>`），4 张 Edge 截图与全量回归通过 |
| WP-86 | Claude Code Provider（原生 stream-json，官方订阅与 DeepSeek 等网关兼容） | v0.2.1 | 已合并 | wp/86-provider-claude-code | 零契约变更、零迁移、零新增依赖：落地 `crates/braid-provider-claude`，原生双向 `stream-json` 协议，一等支持官方 Claude 订阅并无缝兼容 API Key 与 DeepSeek 等第三方 Anthropic 兼容网关（零凭据探测，本机 `claude 2.1.341` 零 Token 实机冒烟通过） |
| WP-87 | PC 端远控轻服务 `braid-server`（内嵌库 + 独立无头 CLI） | v0.4.0-W1 | 已合并 | wp/87-remote-gateway-server | 零契约变更、零迁移：落地 `crates/braid-server`（可内嵌 `RemoteGateway` + 独立无头 CLI）、Tailscale 安全绑定与回退、一次性配对码与 SHA-256 哈希落盘、全套 `/api/v1/*` 与 `/ws/v1/events`（撤销即时 `4401` 踢断），13 单测 + 5 E2E 全通过 |
| WP-88 | 桌面端远控网关内嵌挂接、设置页与二维码配对 UI（含工作区 `is_git` 自动复检修复） | v0.4.0-W2 | 已合并 | wp/88-remote-gateway-desktop-ui | 兼容追加契约 `v1.25`（零迁移、仅增 `qrcode = "=0.15.0"`）：`braid-server` 问卷端点与 ISO QR SVG、桌面端内嵌 `RemoteGateway` 生命周期与脱敏诊断、设置页「远控与移动端」与白底高对比度二维码配对弹窗、本地/SSH 工作区 `is_git` 自动复检，3 张 Edge 截图与 `main` 全量 `pnpm check` 通过 |
| WP-89 | 原生 Android 客户端（Kotlin + Jetpack Compose + Material 3） | v0.4.0-W1 | 已合并 | wp/89-android-client | 严格对齐冻结契约 `docs/contracts/remote-gateway-v1.md`（零 GMS、CameraX+ZXing 扫码、Android Keystore 加密、WS 断线 `afterSeq` 补齐与 Mock 演示模式）：62 文件、25 项单测与 21MB Debug APK 全通过，并在联想 Y700（Android 16）完成真机 Mock 与深浅主题走查，零冲突合入 `main` 并通过全量 `pnpm check`（待后续补一次真机 Tailscale 联调） |
| WP-90 | 交互式问卷全链路支持与带附件回复 `-32602` 防损修复 | v0.4.0-W1 | 已合并 | wp/90-interactive-questionnaire | 兼容追加契约 `v1.24`（零迁移、零新增依赖）：统一支持 `agy` `ask_question`、`codex` `requestUserInput`、`claude` `AskUserQuestion` 与 Mock、桌面端 `QuestionCard` 与去重回退文本，双保险杜绝待答问卷带图损坏会话，3 张 Edge 截图与 49/328 前端测试全绿 |
| WP-91 | 全 Agent 交互式问卷补齐（OpenCode / 标准 ACP `elicitation/create` + Pi Agent + 通用 ACP） | v0.4.0-W2 | 已合并 | wp/91-universal-agent-questionnaires | 零契约变更、零前端改动、零迁移：在 `braid-acp` 声明 `elicitation.form` 并实现 `elicitation/create` 阻塞往返彻底打通 OpenCode 与标准自定义 ACP，补齐 OpenCode 冷态内置命令，升级 Pi Agent `select`/`input`/`editor` 接入统一交互问卷、根治 FullAuto 多选扩展死循环并落地 `/reload` 与 `/compact`，零冲突合入 `main` 并全量 `pnpm check` 通过 |
| WP-92 | 用量统计页去报销化与订阅额度周期台账 | v0.4.0-W2 | 已合并 | wp/92-usage-quota-cycles | 兼容追加契约 `v1.26`（零迁移、零新增依赖）：彻底移除报销凭证/报销截图模式/周期费用文案，新增「当前额度周期」与「历史周期」台账表格（SVG 圆环使用率、重置倒计时、自然刷新/提前重置/订阅结束/手动归档徽章、分页与从本地日志一键填充区间 Token），3 张 Edge 截图与 `main` 全量 `pnpm check` 通过 |
| WP-93 | 会话区悬浮自动隐藏滚动条与 Providers 设置页高密度重构 | v0.4.0-W2 | 已合并 | wp/93-scrollbar-and-providers-ui | 纯前端、零契约变更、零迁移：会话页改为悬浮自动隐藏细滑块滚动条 `ConversationScrollbar`（静止隐藏、滚动或悬停右侧热区显现、支持拖拽且兼容 WP-81 跟随状态机）；Providers 设置页重构为顶部环境标签（本机 / 各 SSH 主机）+ 左侧 Agent 标签栏（默认彻底隐藏未检测内置项）+ 右侧高密度详情与默认展开双列模型网格，4 张 Edge 截图与 `main` 全量 `pnpm check` 通过 |
| WP-94 | 原生 Android 客户端体验重构与核心缺陷修复 | v0.4.0-W3 | 已合并 | wp/94-android-overhaul | 零后端契约变更（仅 Android 增 `kotlinx-collections-immutable:0.5.2`）：根治 `GatewayRepository` 分页游标截断与并发单飞 + `TranscriptReducer` 持久化集合 O(K) 增量归约；落地 `ConversationRows` 默认折叠活动组与三档密度；打通交互式问卷与合并角标待办收件箱；升级 Markdown 表格/链接/图片缩略图/滚底与 Y700 `>=720dp` 宽屏双栏；补齐本机/SSH 主机图标与名称、Diff 共享横向滚动与行号、以及空闲休眠 vs 异常断开区分；Y700 真机 39/39 单测与 Debug APK 实测通过 |
| WP-95 | 核心缺陷修复、Agent 产物安全预览与设置/用量收口 | v0.4.1-W1 | 已合并 | wp/95-core-fixes-artifacts-settings | 兼容追加契约 `v1.28`（`settings_env_overrides`，零迁移、零新增依赖）：受控只读白名单放行 `~/.gemini/antigravity-cli/brain/` 与 `~/.claude/plans/` 常规文档与图片预览（严拒隐藏目录/凭据/symlink 逃逸）、B2 非 Git 审阅禁用回滚、B3 `session.rs` 消除静默丢弃并落盘失败发警告、B4 历史周期删除二次确认与 5h/周窗口精准匹配、额度口径与上下文圆环 >=75% 提示、设置默认值/范围校验/运行期 6h 日志清理/外部编辑器防抖/环境变量覆盖只读、移除重复 SSH 按钮与死组件、设置搜索高亮与用量下拉切换共享 Select |
| WP-96 | 壳层命名入口去重、问卷收件箱连通与信息表达统一 | v0.4.1-W1 | 已合并 | wp/96-shell-ux-and-info-polish | 纯前端、零契约变更：修复 B1 在 `AppShell` 挂载 `useQuestionsStore.connect()` 并合算审批+阻塞问卷角标、实现 rail 与标题栏胶囊双锚点收件箱、移除侧栏冗余铃铛与撞名定时大按钮、`RightPanelTabs` 与看板全面 i18n、`Titlebar` 菜单去重、消除重复休眠提示、侧栏对比任务 Agent 标识、`NewTaskView` 最近项目与提示 chips、`BranchPicker` 键盘无障碍与宽视图（`<1360px`）自动收起侧栏 |
| WP-97 | 设计系统 Token、对比度修正、公共组件收敛与架构/设计文档同步 | v0.4.1-W1 | 已合并 | wp/97-design-system-and-docs | 纯前端+文档、零契约变更：补齐 `tokens.css` 字号/控件高度/胶囊圆角/动效时长 token、深浅双主题 `--text-tertiary` 与浅色审批胶囊对比度全部 ≥ 4.5:1、完善 `prefers-reduced-motion` 与断点清理、抽离共享 `SecondarySidebar` 与 `Dialog size`/`DialogFooter`、Compare/Schedules 零原生 `<select>`、`TerminalPanel`/`CompareColumn` 方向键与 `aria-controls`、同步重写 `docs/03-ui-design.md` 与 `docs/02-architecture.md` 完整 23 项 Settings 清单 |
| WP-98 | 会话内 `Ctrl+F` 搜索（穿透虚拟列表与折叠步骤） | v0.5.0-W1 | 已合并 | wp/98-conversation-find | 纯前端、零契约变更：拦截 `Ctrl+F` / `Cmd+F` 弹出悬浮查找条，字面量安全匹配穿透虚拟列表未挂载项与折叠步骤组并自动展开定位，结合 `<mark>` 与 CSS Custom Highlight API 标亮，支持 `Aa` 大小写、循环计数与切任务重置，新增 22 项单测 |
| WP-99 | 轻量 `braid` CLI 与本地 MCP 编排服务 | v0.5.0-W1 | 已合并 | wp/99-braid-cli-mcp | 兼容追加契约 `v1.29`（`LocalMcpStatus` 与 3 个本机管理命令，零新增依赖、零迁移）：复用 `braid-server` 新增严格 `ConnectInfo` 回环限定本机控制令牌与 `braid` CLI / stdio MCP Server（9 工具），设置页提供开关、轮换与无明文令牌的一键复制配置片段，19 单测 + 10 集成测试通过 |
| WP-100 | Diff 与文件行内评论（汇总后一键发给 Agent 返工） | v0.5.0-W1 | 已合并 | wp/100-inline-review-comments | 纯前端、零契约变更：按任务隔离的 `review-comments` 持久 store、CodeMirror 6 `CodeViewer` / `DiffViewer`（unified & split）行号 gutter 与多行选区批注扩展、文件树待发批注计数与 `Composer` 上方 `ReviewCommentsTray` 托盘，支持空正文一键发送与失败保留，万行 Diff 保持 < 70ms |
| WP-101 | 右侧面板内置轻量浏览器预览（Preview） | v0.5.0-W1 | 已合并 | wp/101-embedded-browser-preview | 纯前端、零契约变更：右面板新增「预览 / Preview」标签与命令面板快捷入口，严格 `http:`/`https:` 白名单与智能补全、自动提取 transcript 本地服务地址芯片、四档视口预设缩放标尺、沙箱 `iframe` 与外部站点降级提示、按任务/项目记忆 URL 及 10 项专项单测 |
| WP-102 | Worktree 自动钩子、`braid.json` 项目脚本与 GitHub CI/PR 一键回喂 | v0.5.0-W2 | 已合并 | wp/102-worktree-hooks-and-github-ci | 兼容追加契约 `v1.30`（独立 `project_hooks` 模块，零迁移、零新增依赖）：创建本地独立 worktree 时安全拷贝 `worktree.copyFiles`（防 `..`/symlink/重解析点/ADS/>10 MiB）并持久化 `Notice`；`ChangesPanel` 接入 `braid.json` 的受控 `setup`/`dev`（联动 WP-101 预览）/`check` 与 GitHub PR/CI 面板，支持失败日志与评审意见一键回喂 Agent 修复，Push 与 Create PR 严格经人工确认弹窗后执行 |
| WP-103 | 语音输入（OpenAI 兼容转录 + 离线 `whisper-cli` 双引擎） | v0.5.0-W2 | 已合并 | wp/103-voice-input | 兼容追加契约 `v1.31`（独立 `voice` 模块，SQLite `settings` 表独立 key `"voice_config"`，零迁移、零新增依赖）：`Composer` 与 `NewTaskView` 新增麦克风录音、实时波形与纯 TS 16 kHz 单声道 WAV 编码；Rust 侧复用 `reqwest` 手写 multipart 接入 OpenAI 兼容端点（API Key 仅运行时从环境变量读取并脱敏）与本机离线 `whisper-cli`（RAII 临时文件清理、`CREATE_NO_WINDOW`），设置页 `GeneralSection` 新增双引擎配置与就绪探测 |
| WP-104 | 通用 ACP 预设底座升级 + Kimi Code / MiniMax Code 一等内置支持 + 自定义 ACP 快捷模板 | v0.5.0-W2 | 已合并 | wp/104-acp-presets-kimi-minimax | 零契约变更、零迁移、零新增依赖：升级 `braid-acp` 通用层支持现代 `configOptions`（模型/模式/`thought_level`）与 Windows npm `.cmd` shim 安全解包，抽象数据驱动 `PresetAcpFlavor` 在 `state.rs` 注册 `kimi`（`kimi acp`）与 `minimax`（`mcode acp`）为一等内置 Provider（含脱敏诊断摘要与 WP-93 未检测折叠兼容），新增 `--p-kimi`/`--p-minimax` 品牌色、侧栏简称及自定义 ACP 一键预设模板（含 ZCode/GLM 社区桥接与 SSH 远端绑定） |
| WP-52 | 多语言、无障碍、macOS | W7 | 已合并 | wp/95-ios-client | 中英文 i18n 与无障碍已由 WP-78 落地；macOS 原生窗口生命周期、系统菜单栏、⌘ 快捷键、Finder PATH 补齐、`icon.icns` 与 Apple Silicon DMG 打包脚本已合入 `main`（详见 `docs/handoff/WP-52.md`） |
| WP-95-ios | 原生 iOS 客户端（SwiftUI，远控网关客户端） | v0.5.9 | 已合并 | wp/95-ios-client | 原生 SwiftUI 客户端（`apps/ios/`，Build 5 对齐桌面端 0.5.9）：支持扫码/相册配对、Keychain 令牌持久化、按主机与项目分组、Markdown 渲染、审批/问卷收件箱、Diff 查看、图片附件与离线演示模式（详见 `docs/handoff/WP-95-ios-client.md`） |
| WP-105 | 运行中追加指令（Native Steering） | v0.6.0-W1 | 已合并 | wp/105-steering | 兼容追加契约 `v1.34`（零迁移）：`task_steering_turn` / `task_steer` / `TaskEvent::TurnSteered`，接入 Codex `turn/steer`、Pi `steer` 与 ACP `_session/steering`（Kimi/OpenCode），`Composer`/`PromptEditor` 支持按钮与 `Ctrl/⌘+Enter` 本轮追加且保留 `Enter` 排队语义 |
| WP-106 | 运行时配置真实生效状态与能力反馈 | v0.6.0-W1 | 已合并 | wp/106-effective-config | 零契约变更：修复 Claude 控制请求拒绝/超时静默成功、统一 agy/OpenCode 配置降级与档位映射反馈，新增 `configNotice.ts` 本地化解析，右侧 `InfoPanel` 诚实区分已确认/已映射/偏好未验证/降级告警与能力清单 |
| WP-107 | 消息队列持久化、快捷编辑与发送确认状态 | v0.6.0-W1 | 已合并 | wp/107-queue | 零契约变更、纯前端：`queue-storage.ts` 按任务隔离持久化（1 MiB/条上限与超限/损坏兜底）、严禁重启或丢回执自动重发、等待/发送中/失败/待确认四态 UI 与 `Alt+↑` 快捷编辑 |
| WP-108 | Kimi Code 历史导入与 MiniMax 旁路提问 | v0.6.0-W1 | 已合并 | wp/108-acp-extras | 兼容追加契约 `v1.35`（零迁移）：Kimi ACP 按握手能力开放历史会话导入与续聊 + MiniMax 原生 `mcode/session/btw` 独立旁路提问弹窗（不干扰主轮次、失败不回退普通 prompt） |
| WP-109 | Claude Code 历史导入、实时限额与 SSH 远程支持 | v0.6.0-W2 | 已合并 | wp/109-claude-parity | 兼容追加契约 `v1.36`（零迁移）：`ssh:<host>:claude` 一等远端注册/探测/设置卡片、stream-json `rate_limit_event` 实时额度与 `usage()` 缓存（零凭据/零轮询）、`~/.claude/projects` 只读历史导入与 `--resume` 续聊 |
| WP-110 | Codex 原生 `thread/fork` 分叉与独立代码审阅工作流 | v0.6.0-W2 | 已合并 | wp/110-codex-fork-review | 兼容追加契约 `v1.37`（零迁移，独立 `review.rs` 模块）：Codex 原生 `thread/fork`（含旧版 `-32601` 降级）+ `ChangesPanel` 发起跨 Agent 独立审阅与审阅意见勾选/编辑一键回传源任务修复（运行中自动落草稿） |
| WP-111 | Antigravity 实施计划与产物审阅增强 | v0.6.0-W2 | 已合并 | wp/111-agy-plan-review | 零契约变更、纯前端：`implementation_plan.md` / `task.md` / `walkthrough.md` 置顶分类、任务清单进度条、10 版本快照与行级 LCS Diff、段落批注与批准实施/要求修改闭环、Walkthrough 截图聚合与顶部 `PlanArtifactBanner` |
| WP-112 | Pi & OpenCode 原生能力增强与模型选择器升级 | v0.6.0-W2 | 已合并 | wp/112-pi-opencode-picker | 零契约变更：Pi 重试次数/倒计时、压缩摘要、扩展命令来源与 hint、扩展确认审批区分；OpenCode 自定义 Agent/Mode 透传与切模型动态同步档位；`ModelEffortPicker` 搜索/收藏/最近 5 个/供应商分组/一键切回/按模型记档位 |
| WP-113 | 跨 Agent 上下文交接增强（Portable Handoffs） | v0.6.0-W3 | 已合并 | wp/113-portable-handoff | 兼容追加契约 `v1.38`（零迁移）：结构化交接模块（含中途纠偏/`TurnSteered`/近 5 轮/测试结果/未决问题）、消息固定为重要上下文、模块勾选与 Token 预算估算、Markdown 导出 |
| WP-114 | 一键切换回原生 CLI 接续与安全互斥保护 | v0.6.0-W3 | 已合并 | wp/114-native-cli-resume | 兼容追加契约 `v1.39`（零迁移，独立 `cli_resume.rs`）：全内置 Agent 本地/SSH 恢复命令与防注入转义、接续前释放 Braid 活跃句柄互斥保护、内置/系统终端一键继续与同步回 Braid |
| WP-115 | 全局待办与通知中心升级 | v0.6.0-W3 | 已合并 | wp/115-action-inbox | 零契约变更、纯前端：五类待办聚合（审批/问卷/失败/停滞/完成未读）、Snooze 稍后提醒、单任务/工作区静音、已读/消解管理与 `Alt+Shift+N` 跳下一个待办 |
| WP-116 | Agent 能力可视化（Skills / MCP / `/` 分组） | v0.6.0-W3 | 已合并 | wp/116-skills-mcp-panel | 兼容追加契约 `v1.40`（零迁移，独立 `capabilities.rs`）：Codex `skills/list`+`mcpServerStatus/list`、Claude `system:init` 零额外进程采集、Info 面板能力区块与 `/` 补全分组收藏 |
| WP-117 | 多 Agent 对比自动验收、盲评与失败返工 | v0.6.0-W4 | 已合并 | wp/117-compare-verify | 兼容追加契约 `v1.41`（零迁移，独立 `compare_verify.rs`）：安全复用 `braid.json` `scripts.check` 统一验收、4 维度排序矩阵、盲评隐藏身份、仅向失败候选发修复提示与独立审阅 |
| WP-118 | 跨 Agent 协作模板（Workflow Templates） | v0.6.0-W4 | 已合并 | wp/118-collab-workflows | 兼容追加契约 `v1.42`（零迁移，独立 `workflow.rs`）：4 套固定协作模板（含并行双分析→汇总与开发→持续审阅）、人工把关推进与独立协作视图 |
| WP-119 | 浏览器预览元素选择与上下文回传 | v0.6.0-W4 | 已合并 | wp/119-preview-inspector | 零契约变更、纯前端：本地开发页同源直连 + `braid:preview-inspector/v1` 跨源桥接双通道选元素、敏感信息脱敏与一键注入当前会话草稿 |
| WP-120 | Agent 使用质量统计与基于实绩的任务推荐 | v0.6.0-W4 | 已合并 | wp/120-quality-telemetry | 兼容追加契约 `v1.43`（零迁移，独立 `telemetry.rs`）：SQLite 只读 7 项本地质量指标、`<3` 低样本诚实标识、零后台轮询与新建任务克制推荐条 |
| WP-121 | 自定义皮肤包引擎、本地安装/导出与全链路渲染 | v0.6.0-Skins | 已合并 | wp/121-skin-engine | 兼容追加契约 `v1.44`（零迁移，复用 `Cargo.lock` 既有 `zip`/`base64`/`sha2`，独立 `skins.rs`）：`.braid-skin` ZIP/`.braid-theme.json`/目录安全验包与 `$DATA_DIR/themes/` 管理、背景图/毛玻璃/自定义字体/图标插槽/受控 `custom.css` 全链路联动、`xterm`/Shiki/CodeMirror 同步与 5 套内置预设 |
| WP-122 | 可视化皮肤工坊与在线社区皮肤商店 | v0.6.0-Skins | 已合并 | wp/122-skin-studio-store | 兼容追加契约 `v1.45`（零迁移，独立 `skin_store.rs`）：6 标签可视化皮肤工坊（调色/对比度/背景/字体/19 图标插槽/受控 CSS 实时预览与取消无损还原）+ 静态仓库按需浏览（零轮询）、HTTPS 限制与恒定时间 SHA-256 强制校验安全安装 |
| WP-123 | SSH 远程会话本地文档自动上传与受控预览 | v0.6.2-Polish | 已合并 | wp/123-ssh-doc-upload | 兼容追加契约 `v1.46`（零迁移、零新增依赖）：本机附件流式上传至 `$HOME/.braid/attachments/<ulid>/<safe_name>` 并自动改写 `FileRef.path`（含 SSH 项目、无项目自由会话及 CompareLauncher），保留 `@` 远端引用，支持受控 `file_read` 与点击附件芯片预览 |
| WP-124 | 额度周期空档真实用量核验与可忽略管理 | v0.6.2-Polish | 已合并 | wp/124-usage-gap-filter | 纯前端、零契约变更：基于本地 `estimateCycleTokens` + `observedCycleQuota` 过滤 0 用量空闲误报，核验前不闪烁，展示本地证据摘要并支持持久化忽略与恢复 |
| WP-125 | 长会话发送卡顿根治与流式主线程减负 | v0.6.2-Polish | 已合并 | wp/125-long-session-perf | 零契约变更、零迁移：精准 SQL 消除 `find_persisted_pending_prompt_questions` 2000 行全量 JSON/Base64 截图反序列化（18 MiB 载荷实测 996.9µs）、合并 `prepare_turn` 单事务去重 flush、前端写时拷贝与正则缓存及 Header/Composer 流式零重渲染 |
| WP-126 | 六大工作区视觉风格统一与看板表格排版修复 | v0.6.2-Polish | 已合并 | wp/126-unified-workspace-chrome | 纯前端、零契约变更：统一侧栏头部与主操作条、新增共享 44px `WorkspaceHeader` 落地看板/对比/协作/定时任务/用量统计 5 页并统一 840px 表单宽度、修复看板表格状态列竖排折行与操作列裁切 |
| WP-127 | 社区皮肤市场上架（9 套风格皮肤与官方静态市场目录） | v0.6.3-Skins | 已合并 | wp/127-skin-marketplace | 零契约变更、零迁移、零新增依赖：在 `marketplace/` 发布 9 套含壁纸/图标/毛玻璃/受控 CSS 的真实 `.braid-skin` 包与 `registry.json`，官方内置源指向本仓并自动去重旧自定义源，修复无 `xmlns` SVG 图标渲染，附端到端回环 SHA-256 安装回归测试 |
| WP-128 | 新增 6 套原创二次元风格社区皮肤上架 | v0.6.4-Skins | 已合并 | wp/128-anime-skins | 零契约变更、零迁移：新增 `haru-academy`、`manga-panel`、`mecha-hangar`、`prism-wish`、`starlight-idol`、`summer-matsuri` 6 套原创皮肤并重建 `marketplace/registry.json`（官方市场扩至 15 套，已合入并推送 `origin/main` `cff7172`） |
| WP-129 | 皮肤引擎进阶表达力（执行动效、文件夹/Dock 样式、动态背景、已装缩略图与商店大图预览） | v0.7.0-W1 | 已合并 | wp/129-skin-expressive | 兼容追加契约 `v1.48`（仅 `skins.rs`，零迁移、零新增依赖）：6 种执行动效、文件夹与左侧 10 槽 Dock 全量图标/样式、零脚本 GPU 动态背景与 `.gif` 魔数放行、已装卡片背景缩略图（`previewAsset`）、工坊预览与商店大图弹窗 + 3 套市场样例升级 |
| WP-130 | 多模型对比分屏竞技场升级（2–8 候选、同 Agent 批量模型对比、弹性网格与报告导出） | v0.7.0-W1 | 已合并 | wp/130-multi-model-arena | 零契约变更、零迁移、零新增依赖：放宽 2–8 候选并发与回滚、同 Agent 批量选模型、并排 2/3/4 列与多行网格、单列聚焦/`Esc`、隐藏/固定/同步滚动、1–5 星评分备注（兼容盲评）与 Markdown 评测报告导出 |
| WP-131 | 全 Agent 通用 `/btw` 旁路提问（原生 + 隔离只读回退 + 输入框快捷触发） | v0.7.0-W1 | 已合并 | wp/131-universal-btw | 兼容追加契约 `v1.49`（独立 `side_question.rs`，零迁移、零新增依赖）：原生 + 隔离只读双轨引擎（6,000 字快照、强制 Ask 自动拒签、90s 超时必 `shutdown()`）、全 Agent 顶栏开放、10 条历史与 Composer `/btw` 零入队零打断拦截 |
| WP-132 | 跨 Agent 协作流（Workflows）与编排进阶 | v0.7.0-W1 | 已合并 | wp/132-workflows-advanced | 兼容追加契约 `v1.50`（仅 `workflow.rs`，零迁移、零新增依赖）：便携 JSON 模板导入/导出、`source_task_id` 双入口单会话转入 Stage 1、阶段级 Git Worktree 与只读互斥、显式 `braid.json` 阶段验收持久化并注入下游提示词 |
| WP-133 | 自然风光与城市风格皮肤市场上架（8 套原创场景皮肤） | v0.7.4-Skins | 已合并 | wp/133-nature-city-skins | 零契约变更、零迁移、零新增依赖：新增 `alpine-dawn`、`autumn-woods`、`lavender-breeze`、`aurora-tundra`、`rain-city`、`old-town-water`、`parisian-morning`、`harbor-dusk` 8 套场景皮肤（官方市场 15 → 23 套），全量接入 `v1.48` 动效与图标插槽并同步 Mock `effects` 透传 |
| WP-134 | 艺术流派与复古科技风格皮肤市场上架（8 套原创主题皮肤） | v0.7.4-Skins | 已合并 | wp/134-art-retro-skins | 零契约变更、零迁移、零新增依赖：新增 `bauhaus-grid`、`art-deco-noir`、`memphis-pop`、`dunhuang-mural`、`blueprint-draft`、`amber-crt`、`steampunk-brass`、`cosmic-nebula` 8 套主题皮肤（官方市场 23 → 31 套），全量通过 WCAG AA、SHA-256 与 31 包端到端安装测试 |
| WP-135 | 「冬日飘雪」动态皮肤与原生 `snow` 三层景深动态背景 | v0.7.5-Skins | 已合并 | wp/135-winter-snow-skin | 兼容追加契约 `v1.51`（仅 `skins.rs`，零迁移、零新增依赖）：新增零脚本三层景深 59 片飘雪 `snow` 动态背景与 1280×800 明暗双套 `winter-snow` 皮肤（官方市场 31 → 32 套，含 8 个积雪 SVG 图标插槽并接入 `folderRunning` 与 `shimmer` 项目运行特效） |
| WP-136 | 皮肤前向兼容护栏、剩余 18 套皮肤高清化与 `mock-catalog.json` 瘦身 | v0.8.0-W1 | 已合并 | wp/136-skin-compat-hd-wallpapers | 零契约变更、零迁移：Rust 清单未知未来枚举优雅降级（保留全部安全红线）、前后端 `minAppVersion` 下载前拦截、剩余 18 套皮肤升至 `1920×1080` WebP（官方市场 30/30 壁纸皮肤全高清 `v2.0.0` + `hd` 标签）、`mock-catalog.json` 从 4.7 MiB 瘦身至 410.8 KiB |
| WP-137 | macOS ARM64 自动发版 CI 流水线（双平台 Release 与 `latest.json`） | v0.8.0-W1 | 已合并 | wp/137-macos-release-ci | 零契约变更：`.github/workflows/release.yml` 升级为 `validate` + `build-windows` + `build-macos`（`include_macos` 开关）+ `publish-release` 合并双平台 `latest.json` 与 `SHA256SUMS.txt`；向后兼容扩展 `scripts/build-macos.sh` 并同步 `docs/release.md` |
| WP-138 | 长会话一键总结续开 + 额度耗尽一键转交 | v0.8.0-W2 | 已合并 | wp/138-session-continuation-quota-handoff | 零契约变更：`handoff.rs` 优先保留 `TurnSteered` 约束、中断半截输出、`-32003`/`quota_exhausted` 与未修复失败测试；`Composer` 上方新增零流式重渲染 `ContinuationBanner`（≥75%/≥40 轮/隔天 12h+）与 `QuotaHandoffBanner`（限额报错/本地额度 ≤2% 智能推荐同主机 Agent）并联动 `HandoffDialog` 预设模式 |
| WP-139 | AI Commit / PR 文案起草增强 | v0.8.0-W1 | 已合并 | wp/139-ai-commit-pr-draft | 兼容追加契约 `v1.53`（独立 `git_draft.rs`，零迁移、零新增依赖）：只读双轨起草引擎（隔离只读 AI 单轮 + 本地规则兜底，过滤敏感 Diff，绝不自动提交/推送/建 PR），桌面端 `ChangesPanel` 接入 `AiGitDraftDialog` 与提交/PR 表单回填 |
| WP-140 | SSH 断网/休眠唤醒重连恢复 + 超大历史会话尾部分页减负 | v0.8.0-W2 | 已合并 | wp/140-ssh-reconnect-large-session-paging | 兼容追加契约 `v1.54`（`TaskEventsTailPage`、`task_events_tail`、`ssh_host_reconnect`，零迁移）：SSH 瞬断转可恢复 Notice 回退 `Idle` 保留会话 ID，支持 `online`/长时唤醒防抖探活与 `SshReconnectBar`；SQLite `Events::tail` 首屏 250 条尾部加载与顶部无跳动 `LoadEarlierBar` 懒加载 |
| WP-141 | 主流 Agent 最新协议对齐（5 家内置 CLI） | v0.8.0-W1 | 已合并 | wp/141-agent-protocol-alignment | 零契约变更、纯 Provider/ACP 层：Claude 2.1.35x（`--forward-subagent-text`/`--effort`/`--fork-session`）、Codex 0.180.0（schema/`thread/sample/textDelta`/审阅 `effort` 回退）、agy 1.6.3（网络超时归类/`-32002`/`--add-dir`/`--sandbox`）、OpenCode ACP（`-32003` `quota_exhausted`）与 Pi 1.11.0（`--fork`/`excludeFromContext`） |
| WP-142 | 皮肤场景锚点微动效（灯火/炊烟/星芒/波光）与静音循环视频壁纸 | v0.8.0-W2 | 已合并 | wp/142-live-scene-effects-and-video-wallpapers | 兼容追加契约 `v1.55`（仅 `skins.rs`，零迁移）：6 种与 `cover` 像素锁定的零脚本 GPU 微动效，升级 `winter-snow`（14 锚点：炉火/炊烟/月晕/星芒 + 三层飘雪）及 4 套高清皮肤至 `v2.1.0`；受控放行 `.webm`/`.mp4` 静音循环视频壁纸（EBML/`ftyp` 魔数与 15 MiB 校验、失焦暂停、减少动态展示封面与工坊导入） |
| WP-143 | 「海风磨坊」动态视频皮肤（Windmill Coast 1.0.0） | v0.8.4-Skins | 已合并 | wp/143-windmill-coast | 零契约变更：官方市场扩至 33 套，新增 `windmill-coast` 1080p 静音循环视频壁纸（四叶风车顺时针转动与 4 处海面波光）、WebP 封面与 4 枚自定义 SVG 图标 |
| WP-144 | 市场动态皮肤玻璃面板可见性修复 | v0.8.4-Skins | 已合并 | wp/144-skin-motion-visibility | 纯前端、零契约变更：粒子/花瓣/水波/极光/网格改为外层单次强度与平方根曲线、修正花瓣首帧错峰与水波周期，商店大图补静态预览提示，附 `e2e/skin-motion.spec.ts` 回归 |
| WP-145 | 海风磨坊 1.1.0 环境动效与独立背景侧栏圆角对齐 | v0.8.4-Skins | 已合并 | wp/145-windmill-breeze | 零契约变更：升级 `windmill-coast` 至 `1.1.0`（薄云慢移、海面碎光、草穗随风摆动与日照变化，10 秒循环），为带独立背景的桌面左侧栏统一 `--radius-frame` 圆角与三栏对齐，附 `e2e/windmill-coast.spec.ts` 回归 |
| WP-146 | 「珊瑚水族馆 1.0.0」动态视频皮肤上架 | v0.8.6-Skins | 已合并 | wp/146-coral-aquarium | 零契约变更：官方皮肤市场扩至 34 套，新增 `coral-aquarium` 明暗双套深海珊瑚配色、磨砂玻璃输入框与 5 枚水族主题 SVG 图标 |
| WP-147 | 实时交互 Canvas 水族馆背景引擎与「珊瑚水族馆 2.0.0」 | v0.8.6-Skins | 已合并 | wp/147-live-aquarium | 兼容追加契约 `v1.59`（`SkinBackgroundMotionKind::Aquarium`，零迁移）：新增 `LiveBackdrop` 实时 Canvas 调度器（1080p/30fps 上限、失焦冻结续播、减少动态回退）、7 群领游避障礁鱼/5 只发光水母/海龟与鼠标散开靠近交互、皮肤工坊「实时水族馆」预设，并将 `coral-aquarium` 升级为纯静态素材驱动的 `2.0.0` |
| WP-148 | 珊瑚水族馆 0.8.5 升级动效自动恢复与 0.8.6 市场版本门禁 | v0.8.6-Skins | 已合并 | wp/148-aquarium-compat | 零契约变更：读取时按清单字节指纹精确恢复 `v0.8.5` 提前安装 `coral-aquarium 2.0.0` 时丢失的 `aquarium` 动效（不写磁盘、不覆盖用户改动），并将 `coral-aquarium` 的 `minAppVersion` 与应用版本号同步设为 `0.8.6` |
| WP-149 | 珊瑚水族馆水面波纹、鱼体立体转向、海龟划水与侧栏运行游鱼 | v0.8.7-Skins | 已合并 | wp/149-aquarium-depth | 零契约变更：新增离屏水面波纹并联动 9 束光线亮度、水平椭圆截面投影鱼体转向与尾鳍延迟跟动、带划水/滑行/回桨动力的精细海龟以及侧栏运行中会话摆尾吐泡小鱼状态（沿用 2.0.0 皮肤包无需重装） |
| WP-150 | 海风磨坊 2.0.0 合成器高刷实时叶片与视频瘦身 | v0.8.7-Skins | 已合并 | wp/150-windmill-live-sails | 兼容追加契约 `v1.60`（`SkinBackgroundMotionKind::Windmill`，零迁移）：风车四片帆、轮毂与塔身裁剪投影改由 Web Animations 交给 GPU 合成器按屏幕刷新率旋转并联动外层透明度/模糊/暗度，重编无叶片循环底片将 `windmill-coast 2.0.0` 体积由 9.9 MB 降至 3.8 MB（`minAppVersion` 与应用版本升至 `0.8.7`） |
| WP-152 | 解耦后皮肤显示兼容性修复 | v0.8.9-Polish | 已合并 | wp/152-skin-scene-compat | 纯前端、零契约变更：`.skin-scene-sandbox` 设 `color-scheme: normal` 修复深色模式白底、拆分挂载组件修复减少动态恢复误触发二次加载拦截、全局壁纸皮肤导航/侧栏按面板不透明度混色且窄窗抽屉不透明防穿透（全量 34 套皮肤 / 55 主题组合浏览器回归通过） |
| WP-153 | Braid Bots v0.9.0 架构规划与派工拆卡 | v0.9.0-Plan | 已合并 | wp/153-bots-plan | 零代码改动：交付 `docs/06-bots-plan.md`、`docs/07-bots-design.md` 及 WP-154 至 WP-161 任务卡与 B1–B6 发布门槛 |
| WP-154 | Bot 契约、IPC 客户端与 Mock | v0.9.0-W0 | 已合并 | wp/154-bot-contract | 兼容追加契约 `v1.66`（零新增依赖）：冻结 12 个 `bot_*` 命令/限额常量、40 个 TS 生成物、14 份共享 fixture 与可重置纯内存 Mock |
| WP-155 | Bot 持久化与原子预留 | v0.9.0-W1 | 已合并 | wp/155-bot-store | 新增迁移 `0009_bots.sql`（`user_version 8→9`）与 `Store::bots()` 原子预留/单活跃槽/断链保留/UTC 跨日配额与 8 列脱敏审计 |
| WP-156 | Markdown 记忆与计划校验 | v0.9.0-W1 | 已合并 | wp/156-bot-context | 独立 `bot_context`：安全 `MEMORY.md` 原子存储（16 KiB、软/硬链接与重解析点防护）、凭据检测、双模式提示组装与严格防重复键计划校验 |
| WP-157 | 桌面 Bot 工作区和状态管理 | v0.9.0-W1 | 已合并 | wp/157-bot-workspace | `useBotsStore`（去重刷新/隔离草稿/双击锁）与四页签 `BotsView`/`BotList`/`BotEditorDialog`（动态「交接检查员」预填、双语/Token/720px） |
| WP-158 | 托管 Task 执行与结果判定 | v0.9.0-W2 | 已合并 | wp/158-bot-execution | `SessionManager` 预分配 ID 托管首轮、固定 `baseCommit` 隔离 Worktree + Ask、禁 `additional_dirs`/`copyFiles`/隐式重试与同任务锁防误停接管回合 |
| WP-159 | Bot 调度、恢复与真实 Tauri 命令 | v0.9.0-W3 | 已合并 | wp/159-bot-runner | `BotRunner` 调度服务、`BraidCore` 12 门面与 12 条真实 Tauri 命令注册、启动恢复（接在 `recover_interrupted_tasks` 后）与优雅关停 |
| WP-160 | 桌面入口、任务跳转与统一待办 | v0.9.0-W2 | 已合并 | wp/160-bot-shell | 侧栏「我的 Bots」、导轨与命令面板、原会话往返与失效退路、统一待办 `(taskId, turnId, requestId)` 去重（`Y/A/N` 守卫）与 6 张脱敏截图走查 |
| WP-161 | 端到端联调、升级回退与发布核验 | v0.9.0-W4 | 已合并 | wp/161-bot-integration | 「交接检查员」两次委托 Playwright E2E（3/3，7 张截图）+ 真实 Rust 核心与 `0008→0009` 升级/回退演练（`bots_integration` 5/5 + 1 `#[ignore]`）+ `docs/research/bots-validation.md`（未发版，待复审与真机补验） |
| WP-162A | 契约 `v1.67`（`bot_run_reconcile`）与真实异步 Mock | v0.9.0-Fix-W0 | 已合并 | wp/162a-bot-reconcile-contract | 兼容追加契约 `v1.67`：新增 `BotReconcileAction`、`BotRunReconcileInput`、第 13 条命令 `bot_run_reconcile` 及真实异步状态流转 Mock 标记（`[mock:async-plan]` / `[mock:silent-async]` 等） |
| WP-162 | Bot 前端异步同步、历史分页、轮询治理与人工核实 UI | v0.9.0-Fix-W1 | 已合并 | wp/162-bot-frontend-sync | 修复 BUG-01（`startRun` 同步 `selectedBotRunId`、摘要/详情/跨页终态统一校准）、BUG-08（移除 6 条截断、过滤高频流式 delta、终态停轮询）与 BUG-04 前端 `BotReconcileBanner` 风险确认弹窗 |
| WP-163 | Worker 并发保护、取消竞态、删任务联动与 `bot_run_reconcile` 后端 | v0.9.0-Fix-W1 | 已合并 | wp/163-bot-runner-guards | 修复 BUG-03（`NeedsReconciliation` 保留信号量并阻断未启动项）、BUG-04 后端与第 13 条 Tauri 命令、BUG-05（删任务/接管原子阻断剩余未启动 Worker）与 BUG-06（迟到取消三分支保留已完成结果） |
| WP-164 | 敏感信息全链路脱敏与 Windows 记忆文件安全补齐 | v0.9.0-Fix-W1 | 已合并 | wp/164-bot-security-redaction | 修复 BUG-02（入库前与 IPC 全字段先脱敏再截断，零密钥落库/返回）与 BUG-07（既有 `windows-sys` 追加 `Win32_Storage_FileSystem`，以 `GetFileInformationByHandle` 补齐 NTFS 硬链接计数与 `FileIdentity` TOCTOU 校验） |
| WP-165 | 审核 8 项缺陷永久回归固化与全量复验 | v0.9.0-Fix-W2 | 已合并 | wp/165-bot-fix-verification | 固化 BUG-01～08 永久回归（`pnpm e2e bots` 6/6、3 张新截图、`bots_integration` 10/10 + 1 `#[ignore]`、`braid-desktop` 29/29、Vitest 822/822、Rust 863/863）并更新 `docs/research/bots-validation.md` 第 9 节 |
| WP-166 | 人工释放存活检查、完成证据保护与计划模式恢复加固 | v0.9.0-Recheck-W1 | 已合并 | wp/166-bot-reconcile-hardening | 零契约变更：修复 P1-01（`ConfirmStopped` 拒放仍存活的本地托管回合保住 `maxParallel`）、P1-02（`ConfirmStopped` 优先结算已到达的持久化完成结果不覆写为 `Interrupted`）与 P1-03（重启/`Reprobe`/`ConfirmStopped` 三路径统一执行未截断 `Plan` 计划校验） |
| WP-167 | 终态详情异常退避重试与记忆版本缓存一致性修复 | v0.9.0-Recheck-W1 | 已合并 | wp/167-bot-ui-resilience | 纯前端、零契约变更：修复 P2-01（独立 5 步指数退避 `1s→16s` 详情重试、不复活活动轮询、耗尽展示 `bot-run-stale-detail-banner` 与手动重试按钮）与 P2-02（统一权威 `memoryRevision` 来源并在冲突刷新时同步缓存且 100% 保留未保存记忆草稿） |
| WP-168 | 复审 5 项缺陷永久集成回归与验证报告更新 | v0.9.0-Recheck-W2 | 已合并 | wp/168-bot-recheck-regression | 固化 P1-01～P2-02 永久回归（`pnpm e2e bots` 9/9、2 张新截图、`bots_integration` 13/13 + 1 `#[ignore]`、`bot_runner_recovery` 12/12 + 1 `#[ignore]`、Vitest 828/828、Rust 870/870）并更新 `docs/research/bots-validation.md` 第 10 节 |
| WP-169 | 记忆冲突保护与显式覆盖确认 | v0.9.0-Polish-1 | 已合并 | wp/169-bot-memory-conflict-guard | 纯前端、零契约变更：修复 P1-04（Store 记录草稿基准版本并强拦截冲突态普通保存与未预览盲覆盖；记忆页冲突态禁用普通保存/清空并立刻展示 V3 预览与显式二选一按钮） |
| WP-170 | 多 Bot 详情重试隔离与合法计划恢复状态提示修正 | v0.9.0-Polish-2 | 已合并 | wp/170-bot-retry-isolation-reconcile-toast | 纯前端、零契约变更：修复 P2-03（按 `runId` 与摘要指纹独立隔离退避重试，Bot A 耗尽后在 Bot B 轮询 60s 内增量严格为 0）与 P2-04（`BotReconcileBanner` 按返回状态分支提示，`awaitingPlan` 明确占槽不误报释放） |
| WP-171 | 第三轮复审 3 项前端缺陷永久 E2E 回归与报告更新 | v0.9.0-Polish-3 | 已合并 | wp/171-bot-final-regression | 固化 P1-04 / P2-03 / P2-04 浏览器级永久回归（`pnpm e2e bots` 12/12、2 张新截图、Vitest 837/837、Rust 870/870）并更新 `docs/research/bots-validation.md` 第 11 节 |
| WP-172 | 记忆首次读取失败与统一刷新草稿保护 | v0.9.0-Edge-1 | 已合并 | wp/172-memory-draft-guard | 纯前端、零契约变更：修复 P2-05（首次 `botMemoryGet` 失败前禁用记忆编辑/保存/清空并提供内联重试，Store 层同步保护无基准草稿）与 P2-06（页头与陈旧横幅重载统一走 `preserveDraft: true`，冲突时保留草稿并打开最新预览二选一、未修改时平滑更新无误冲突） |
| WP-173 | 深链接重试保护、单委托挂起隔离与四轮回归验证 | v0.9.0-Edge-2 | 已合并 | wp/173-sync-isolation-regression | 纯前端、零契约变更：修复 P2-07（深链接移除整张 `runsById` 订阅并以 `{ background: true }` + 已耗尽守卫防误重启重试）与 P2-08（按 `runId` 独立派发详情拉取与退避重试，消除跨委托共享等待与全局 `inDetailRetry` 锁）；固化 4 项永久回归并通过全量 `AUDIT172`（4/4）、`AUDIT169`（5/5）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 845/845、Rust 870/870），更新 `docs/research/bots-validation.md` 第 12 节 |
| WP-174 | 同委托跨版本详情拉取与重试隔离 | v0.9.0-Edge-3 | 已合并 | wp/174-run-version-retry-isolation | 纯前端、零契约变更：修复 P2-09（Store 追踪 `runLoadingTargetFingerprintById` 与 `inflightSyncDetails.targetFingerprint`，`resetDetailRetryState()` 保留在途版本元数据并升级 `isRunDetailInFlight` 为指纹感知，获焦/刷新同版本去重且新版本立即取代旧挂起请求）与 P2-10（版本变化即时失效旧重试令牌，旧挂起重试滞后落定为 no-op 不阻塞新版本退避恢复），新增 4 项 `sync.test.ts` 永久回归 |
| WP-175 | 记忆异步保存与清空草稿保护 | v0.9.0-Edge-3 | 已合并 | wp/175-memory-async-save-draft-guard | 纯前端、零契约变更：修复 P2-11（`SaveMemoryOptions.clear` 解耦提交载荷与编辑草稿，清空冲突/失败保留原草稿、确认成功后再清空）与 P2-12（闭包级 `memoryDraftVersion` 保护保存期间带入的记忆摘录，同时推进 `memoryReqSeq` 与复位 `memoryLoadingByBot` 防并发 `loadMemory` 回退或卡死加载态），新增 3 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT174`（6/6）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 852/852、Rust 870/870），更新 `docs/research/bots-validation.md` 第 13 节 |
| WP-176 | 停止操作锁隔离、手动与后台详情去重及本地快照失效 | v0.9.0-Edge-4 | 已合并 | wp/176-stop-and-detail-isolation | 纯前端、零契约变更：修复 P2-13（`stopAll` 锁严格限定在 `botStopAll` 请求内、详情独立后台刷新）、P2-16（`inflightRunDetails` 统一追踪手动/后台请求指纹，同版本后台刷新与保存其他 Bot 复用不覆盖手动加载）与 P3-01（`applyRunSnapshot` 默认对本地变更递增读序号并清理 loading/error，防旧挂起请求污染已取消委托），新增 4 项 `sync.test.ts` 永久回归 |
| WP-177 | 记忆清空摘录隔离与异步读写一致性 | v0.9.0-Edge-4 | 已合并 | wp/177-memory-clear-read-consistency | 纯前端、零契约变更：修复 P2-14（`activeClearSessions` 隔离清空期间新增摘录，清空成功剔除旧正文仅留新摘录、失败仍保留原草稿与摘录）、P2-15（保存冲突/失败分支递增 `memoryReqSeq` 并复位 loading，防迟到旧读取误标 V1 为冲突预览或清除错误）与 P3-02（手动还原正文回基线清除过期摘录标记并去旁路消误冲突）；新增 3 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT176`（9/9）、历史 `prior.patch`（15/15）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 859/859、Rust 870/870），更新 `docs/research/bots-validation.md` 第 14 节 |
| WP-178 | 全部停止后的统一详情调度与受影响委托隔离 | v0.9.0-Edge-5 | 已合并 | wp/178-stopall-detail-scheduling | 纯前端、零契约变更：修复 P2-18（移除停止前指纹的并发直接 `loadRunDetail`，统一由单条链路先更新权威停止后摘要再按新指纹去重同步，并保留摘要失败时针对 `report.items` 的独立回退恢复）与 P2-19（`affectedIds` 严格限定为 `report.items`，不再误刷无关选中 `review` / 历史委托），新增 3 项 `sync.test.ts` 永久回归 |
| WP-179 | 记忆正文与摘要跨请求版本一致性 | v0.9.0-Edge-5 | 已合并 | wp/179-memory-summary-revision-consistency | 纯前端、零契约变更：修复 P2-17（`loadMemory` 记录 `knownRevAtStart` 并于交付前校验最新摘要/Profile 版本，丢弃落后于推进摘要的迟到 V1 响应且不消费 `pendingMemoryExcerpts`，保留 V2 摘要与预览锁，同时放行 V2 与先于摘要发现新版本的正常重载）；新增 3 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT178`（8/8）、历史 `prior.patch`（24/24）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 865/865、Rust 870/870），更新 `docs/research/bots-validation.md` 第 15 节 |
| WP-180 | 摘要单调应用守卫、停止后兜底恢复与委托详情单调收敛 | v0.9.0-Converge | 已合并 | wp/180-stopall-detail-convergence | 纯前端、零契约变更：修复 P2-21（`fetchSummariesInternal` 以严格单调应用守卫取代 `seq !== summariesReqSeq`，`stopAll` 在未落地时统一兜底恢复 `report.items`）与 P2-22（`loadRunDetail` 基于单调 `BotRun.revision` 实现权威快照收敛，停止后手动/导航打开委托立即收敛并失效挂起自动请求），新增 9 项 `sync.test.ts` 永久回归 |
| WP-181 | 记忆正文与元数据统一因果逻辑时钟 | v0.9.0-Converge | 已合并 | wp/181-memory-causal-revision-clock | 纯前端、零契约变更：修复 P2-20（跨 `botList`/`botGet`/`loadMemory`/`saveMemory` 引入统一单调因果时钟 `memoryRevClock` + `memoryRevAppliedAt` 取代哈希相等启发式，阻止旧元数据回滚并支持外部 `V1→V2→V1` 还原后重载解锁）；新增 5 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT180`（10/10）、`navigation.patch`（6/6）、历史 `prior.patch`（32/32）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 879/879、Rust 870/870），更新 `docs/research/bots-validation.md` 第 16 节 |
| WP-182 | 记忆正文并发读取与重叠元数据变更守卫 | v0.9.0-Edge-6 | 已合并 | wp/182-memory-concurrent-read-guard | 纯前端、零契约变更：修复 P2-23（`loadMemory` 结合 `revAtStart` 校验在途摘要版本变化 `currentSummaryRev !== revAtStart`，拦截重叠元数据先读盘落地 V2 后被迟到 V1 回滚并保持合法 `V1→V2→V1` 还原与未变更 V1 元数据正常通过），新增 5 项 `bots.test.tsx` 永久回归 |
| WP-183 | 委托详情跨来源权威版本校验 | v0.9.0-Edge-6 | 已合并 | wp/183-run-detail-cross-source-version | 纯前端、零契约变更：修复 P2-24（`loadRunDetail` 单调收敛段同时检查 `summaries[].currentRun` 与 `runsPagesByBot` 按 `(revision, updatedAt)` 偏序取最新权威摘要，阻断旧 `awaitingPlan rev2` 越界覆写或清除新请求 loading/错误态），新增 4 项 `stores/bots.test.ts` 永久回归 |
| WP-184 | 解除单委托详情退避重试与挂起列表轮询耦合 | v0.9.0-Edge-6 | 已合并 | wp/184-sync-summary-retry-isolation | 纯前端、零契约变更：修复 P2-25（`sync.ts` 移除 `activeSummaryRefreshes > 0` 阻塞守卫并以 `preExistingRetryFp` + `attemptedDetailFpByRun` 保护正常轮询 0ms 首拉与已耗尽零额外请求，使陈旧委托在挂起 `botList` 期间独立完成退避恢复）；新增 7 项 `sync.test.ts` 永久回归并通过合并全量 `AUDIT182`（12/12）、`navigation.patch`（6/6）、历史 `prior.patch`（42/42）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 895/895、Rust 870/870），更新 `docs/research/bots-validation.md` 第 17 节 |
| WP-185 | 重叠记忆元数据版本分歧锁止与有界单次核实 | v0.9.0-Edge-7 | 已合并 | wp/185-memory-metadata-reverify | 纯前端、零契约变更：修复 P2-26（`stores/bots.ts` 在重叠 `botList`/`botGet` 观察到与已打开冲突预览不同的 `memoryRevision` 时立即锁止 `memoryConflictServerLoadedByBot` 并触发有界单次轻量 `botGet` 二次核实，证实 V3 则推进摘要并保持锁止、证实仍为 V2 则重新解锁；`BotMemoryTab.tsx` 移除滞后状态实现零帧延迟锁止），新增 5 项 `bots.test.tsx` 永久回归 |
| WP-186 | 委托详情与历史分页统一单调版本校验 | v0.9.0-Edge-7 | 已合并 | wp/186-run-detail-history-version-guard | 纯前端、零契约变更：修复 P2-27（`loadRunDetail` 对被取代与未被取代响应统一执行跨 `summaries[].currentRun` + `runsPagesByBot` 的 `(revision, updatedAt)` 校验，过旧未取代响应拒绝回写并至多触发 1 次有界补拉）与 P2-28（`loadRuns` 逐行跨缓存页/`summaries`/`runsById` 单调对账，并严守 `reset` 首页成员边界与游标），新增 7 项 `stores/bots.test.ts` 永久回归 |
| WP-187 | 窗口恢复与手动刷新迟到列表同指纹退避去重 | v0.9.0-Edge-7 | 已合并 | wp/187-sync-resume-backoff-dedup | 纯前端、零契约变更：修复 P3-01（`sync.ts` `runSummaryRefresh` 将同指纹已尝试/退避中/已耗尽的去重判定覆盖至 `resume` 与 `manual` 来源，避免迟到同指纹列表在退避定时前重复发起 `botRunGet`，同时保留快速恢复与新指纹 0ms 立即拉取）；新增 6 项 `sync.test.ts` 永久回归并通过合并全量 `AUDIT185`（15/15）、`navigation.patch`（6/6）、历史 `prior.patch`（53/53）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 913/913、Rust 870/870），更新 `docs/research/bots-validation.md` 第 18 节 |
| WP-188 | 委托详情实时 Broker 兼容与首次陈旧加载退避保护 | v0.9.0-Edge-8 | 已合并 | wp/188-detail-broker-and-retry-guard | 纯前端、零契约变更：修复 P2-29（`stores/bots.ts` 区分持久化新鲜度与活跃委托实时 `ApprovalBroker`/`QuestionBroker` 待办叠加，`applyRunSnapshot`/`loadRuns` 同版本保留实时 `pendingCount`/`pendingKind`，严格保留全部持久化字段与非活跃漂移校验）与 P1-05（新增权威指纹级 `runDetailStaleRejectedFingerprintById` 与同指纹后台去重，阻断 `BotChatTab`/`BotRunsTab`/`BotsView` 首次陈旧加载循环重拉并交由有界退避/显式重试恢复），新增 12 项永久回归（`stores/bots.test.ts` +4、`bots-detail-hydration.test.tsx` +8） |
| WP-189 | 记忆核实并发竞态防护 | v0.9.0-Edge-8 | 已合并 | wp/189-memory-reverify-race-guard | 纯前端、零契约变更：修复 P2-30（`stores/bots.ts` 新增每 Bot 单调 `memoryRevApplySeq` 与结构化在途核实记录，`reverifyMemoryRevisionOnDisagreement` 捕获基线版本与缓存预览，严格拦截新操作取代、在途摘要基线偏离与第三版本污染竞态防迟到核实回滚 V3/解锁旧预览）；新增 5 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT188`（13/13）、`navigation.patch`（6/6）、历史 `prior.patch`（68/68）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 930/930、Rust 870/870），更新 `docs/research/bots-validation.md` 第 19 节 |
| WP-190 | `stopAll` 详情去重隔离与迟到活动快照防护 | v0.9.0-Edge-9 | 已合并 | wp/190-stopall-detail-dedup-isolation | 纯前端、零契约变更：修复 P2-31（`stores/bots.ts` 新增 `stopInvalidatedDetailSeq` 与 `stopConfirmedNonActiveStatus`，`stopAll()` 收到停止报告即清理停止前在途详情与成对 loading 状态、按停止边界阻断后台去重复用旧请求并在活跃/被取代双分支拒收已确认停机委托的迟到活动快照，同时保留 WP-186 `P2-27` 与无关委托隔离），新增 12 项永久回归（`sync.test.ts` +8、`bots-detail-hydration.test.tsx` +4） |
| WP-191 | 记忆核实恢复版本守卫 | v0.9.0-Edge-9 | 已合并 | wp/191-memory-restore-reverify-guard | 纯前端、零契约变更：修复 P2-32（`stores/bots.ts` 在 `inflightMemoryReverifications` 追踪 `sawRepeatedDisagreementWhileInFlight` 并为 `reverifyMemoryRevisionOnDisagreement` 新增 Case C2：在途重复分歧触发至多 1 次有界确认 `botGet` 区分 `V1→V2→V1` 磁盘回退与重复旧 V1，深度耗尽或确认失败均 fail-closed 锁止且零递归，保留同步采用契约）；新增 6 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT190`（14/14）、`navigation.patch`（6/6）、历史 `prior.patch`（81/81）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 948/948、Rust 870/870），更新 `docs/research/bots-validation.md` 第 20 节 |
| WP-192 | `stopAll` 已打开计划确认守卫 | v0.9.0-Edge-10 | 已合并 | wp/192-stopall-plan-confirm-guard | 纯前端、零契约变更：修复 P2-33（`stores/bots.ts` 将终态确认表提升为响应式 `stopConfirmedNonActiveStatusByRunId`，按 `runId` 仅记录 `!isBotRunActiveStatus` 终态、不被 `lastStopReport` 覆盖且不篡改缓存 `status`，导出 `selectIsRunPlanActionBlocked` 并在 `confirmPlan` 入口做 `[invalidStateTransition]` 拦阻实现 0 IPC，同时在 `BotChatTab`、`BotRunsTab`、`BotPlanConfirmCard` 三层同步收起/禁用计划确认），新增 12 项 `bots-detail-hydration.test.tsx` 永久回归 |
| WP-193 | 记忆冲突重载失败失效锁止 | v0.9.0-Edge-10 | 已合并 | wp/193-memory-reload-failure-lock | 纯前端、零契约变更：修复 P2-34（`stores/bots.ts` `loadMemory` `catch` 分支在存在冲突态、已解锁冲突预览或在途记忆核实时，立即推进统一逻辑时钟 `recordMemoryRevApplied(botId, ++memoryRevClock)` 并标记在途核实为已污染以阻断先前 1/2 轮迟到核实重解锁，同步置 `memoryConflictServerLoadedByBot = false` 与 `memoryStaleByBot = true`，完整保留草稿、冲突与错误提示）；新增 9 项 `bots.test.tsx` 永久回归并通过合并全量 `AUDIT192`（13/13）、`navigation.patch`（6/6）、历史 `prior.patch`（95/95）、`pnpm e2e bots`（12/12）与 `pnpm check`（Vitest 969/969、Rust 870/870），更新 `docs/research/bots-validation.md` 第 21 节 |
| WP-194 | 窗口化主会话与右侧栏并排不重叠优化 | v0.9.0-UI | 已合并 | wp/194-windowed-right-panel-layout | 纯前端、零契约变更：将右侧抽屉阈值从 `1200px` 收敛至 `660px`，新增 `860px–1019px` 打开右面板自动临时收起左侧栏（不改持久化偏好、可浮层展开与自动复原）与 `computeShellPanelMetrics` 几何不变量；修复 `<660px` 毛玻璃右抽屉透字问题，并为会话顶栏与输入框补齐 `@container` 窄容器紧凑适配；新增 `breakpoints.test.ts`（+5）与 `e2e/windowed-layout.spec.ts` 实机多分辨率防重叠回归 |

## Backlog
（联调中发现、暂不处理的问题）
- WP-13 未登录态精确错误码待在干净未登录环境中补测一次并固化。
- WP-30 ChatGPT 订阅账号真实 rate limit 窗口采样待在 OpenAI 订阅账号环境联调 WP-33 时补测（当前本机为自定义网关 `requiresOpenaiAuth=false`）。
- WP-31 自定义 worktree 根目录持久化配置已在 WP-76 落地，`BRAID_WORKTREE_DIR` 环境变量覆盖只读提示已在 WP-95 补齐。
- WP-32 Windows 系统通知横幅手动实点留待后续实机抽测（搜索结果按 `seq` 消息级滚动定位已在 WP-63 落地）。
- WP-35 浏览器纯 Mock 模式下 `mockApi.fileRevert` 未模拟发 `Notice` 事件（真实 Tauri / `braid-core` 后端已完整实现并测试）。
- WP-12 的 Unix 子进程树回收（`process_group(0)` + `kill -s KILL -- -<pgid>` 与 `Drop` 自动回收）已在 Ubuntu 与 macOS（WP-52）实机测试验证通过。
- WP-19 千文件快照与摘要、Vite 首屏拆包与 mock 剔除、5 并发会话并发退出以及 Edge 60 Hz 虚拟滚动基准（57.45 FPS）均已在 WP-51 收口并记录于 `docs/perf.md`。
- WP-68 已默认关闭 ACP 历史回放临时日志写入，历史遗留在 `%TEMP%\braid-acp-history\` 中的旧文件可按需手工清理。
