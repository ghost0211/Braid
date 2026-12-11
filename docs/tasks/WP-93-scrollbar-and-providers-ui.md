# WP-93：会话区悬浮自动隐藏滚动条与 Providers 设置页高密度重构

- **分支**：`wp/93-scrollbar-and-providers-ui`
- **工作区**：`d:\proj\Braid-wp93`
- **契约版本**：零契约变更、零 Rust 改动、零 SQLite 迁移、零新增依赖（纯前端体验与布局升级）
- **并行隔离**：与 `WP-89`（`apps/android/**`）、`WP-91`（`crates/braid-acp/**`、`crates/braid-provider-*/**`）、`WP-92`（`features/usage/**` 与 usage 协议/后端）在全部业务代码文件 100% 零交集；`i18n/{zh-CN,en,search-keywords}.ts` 仅在文件末尾纯追加 WP-93 新词条，严禁改动 `usage.*` 区块。

---

## 1. 背景与目标

基于日常高频使用反馈，集中解决两个影响观感与效率的前端体验痛点：

1. **会话页右侧滚动条常驻突兀**：当前 `.conversation-scroll` 仅使用 `scrollbar-width: thin`，在 Windows WebView2（Chromium）下会常驻显示带上下箭头的原生轨道滚动条，视觉干扰明显。需改为**悬浮自动隐藏式细滑块滚动条**：静止阅读时完全隐藏，**仅在页面发生滚动时**或**鼠标移至右侧滚动条热区时**优雅淡入，支持悬停加宽、指针拖拽与轨道点击定位，同时不产生布局抖动、不破坏既有虚拟列表与滚动跟随逻辑。
2. **Providers 设置页信息密度低且未检测 Agent 噪音过大**：当前本地 Providers、自定义 ACP、SSH 主机内嵌的 4 路 Agent 全部采用大卡片纵向堆叠，页面极长且未安装的 Agent（如未安装 OpenCode）仍占据整张大卡片显示「未检测到」。需彻底重构为**高密度三层导航布局**：
   - **顶部环境标签栏（Environment Tabs）**：`本机` + 每个已配置的 SSH 主机（如 `ubuntu-dev`、`gpu-box`）各自独立为顶部标签，并内联 `+ 添加 SSH 主机` 入口；选中 SSH 主机时以紧凑单行主机条承接启停、测试连接、编辑、删除。
   - **左侧 Agent 标签栏（Master Rail）**：仅列出当前环境下**已检测到（可用 / 未登录 / 检测中 / 出错）的内置 Agent** 及归属该环境的自定义 ACP Agent；**未检测到的内置 Agent 默认完全不显示**（绝不在主列表中出现「未检测到」卡片或标签），仅在底部提供极低存在感且默认折叠的微入口以防手工配置非标准路径时无路可走。
   - **右侧详情与设置面板（Detail Pane）**：针对当前选中的单个 Agent 紧凑呈现状态与操作栏、单行元数据条、**默认展开的多列可用模型开关网格**、以及进程模式与启动参数表单，一屏内即可完成绝大部分查看与配置操作。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **会话区悬浮滚动条**：
  - `apps/desktop/src/features/conversation/ConversationScrollbar.tsx`（新增：零依赖悬浮自动隐藏滚动条组件，支持滚动显隐、右侧热区悬停显隐、拖拽与轨道点击）
  - `apps/desktop/src/features/conversation/ConversationView.tsx`（用 `.conversation-scroll-wrap` 包裹 `.conversation-scroll` 并挂载 `ConversationScrollbar`，保持 `data-testid="conversation-scroll"` 与既有 WP-81 滚动跟随/恢复语义完全不变）
  - `apps/desktop/src/features/conversation/conversation.css`（隐藏 `.conversation-scroll` 原生滚动条，新增 `.conversation-scroll-wrap` 与 `.conversation-scrollbar*` 样式）
  - `apps/desktop/src/features/conversation/ConversationView.test.tsx`（新增悬浮滚动条显隐、热区悬停、拖拽与无溢出隐藏测试，保证既有 17 条测试全绿）
- **Providers 设置页高密度重构**：
  - `apps/desktop/src/features/settings/ProvidersSection.tsx`（重构为顶部环境标签栏 + 左侧 Agent 标签栏 + 右侧 Agent 详情面板；导出可复用的详情面板/卡片能力）
  - `apps/desktop/src/features/settings/SshHostsSection.tsx`（抽离/导出紧凑单行 SSH 主机管理条、连通结果条与 `HostEditor` / 删除确认弹窗，无缝嵌入对应 SSH 环境标签内）
  - `apps/desktop/src/features/settings/CustomAcpSection.tsx`（抽离/导出 `CustomAcpDialog` / `DeleteCustomAcpDialog`，支持按当前环境标签预选本机或对应 SSH 主机并归入对应环境的左侧 Agent 列表）
  - `apps/desktop/src/features/settings/settings.css`（扩展 `.settings-page[data-category="providers"] .settings-content-inner` 宽度至高密度双栏宽幅，新增环境标签栏、SSH 紧凑主机条、左侧 Agent 标签栏与右侧详情面板样式及窄宽响应式降级）
  - `apps/desktop/src/features/settings/SettingsView.test.tsx`（更新并扩充 Providers / SSH / 模型开关 / 版本更新测试，验证顶部环境标签切换、未检测 Agent 默认隐藏、左侧切换与右侧设置持久化）
  - `apps/desktop/src/features/settings/CustomAcpSection.test.tsx`（保持/同步自定义 ACP 测试全绿）
- **双语词条**：
  - `apps/desktop/src/i18n/zh-CN.ts`、`apps/desktop/src/i18n/en.ts`、`apps/desktop/src/i18n/search-keywords.ts`（**仅在文件末尾纯追加 WP-93 新词条**，严禁触碰 `usage.*` 区块）
- **交接与截图证据**：
  - `docs/handoff/WP-93.md`
  - `docs/handoff/assets/wp93-*.png`（至少 4 张 Edge 实机验收截图）

### 严格禁止修改的文件
- `docs/STATUS.md`
- 任何 Rust 文件（`crates/**`、`apps/desktop/src-tauri/**`、`Cargo.toml`、`Cargo.lock`）
- 任何协议与依赖文件（`packages/protocol-ts/**`、`docs/contracts/**`、`package.json`、`pnpm-lock.yaml`）
- `apps/desktop/src/styles/tokens.css`（严格复用既有颜色、圆角与动效 token）
- `apps/desktop/src/features/usage/**`、`apps/desktop/src/stores/usage-analytics.ts`、`apps/desktop/src/lib/ipc/**`、`apps/android/**`

---

## 3. 详细设计与实现要求

### 3.1 会话页悬浮自动隐藏滚动条（`ConversationScrollbar`）

1. **彻底隐藏原生 Windows 滚动条（零箭头、零占宽、零抖动）**：
   - `.conversation-scroll` 移除 `scrollbar-width: thin;`，改为：
     ```css
     .conversation-scroll {
       ...
       scrollbar-width: none;
     }
     .conversation-scroll::-webkit-scrollbar {
       display: none;
       width: 0;
       height: 0;
     }
     ```
   - 保持 `overflow-y: auto`、`overscroll-behavior: contain`、`overflow-anchor: none`，确保滚轮、触控板、键盘 `PageUp`/`PageDown`、`scrollTop` 程序恢复与 WP-81 既有滚动逻辑 100% 不受影响。
2. **悬浮轨道与滑块几何同步**：
   - 在 `.conversation-view` 内使用 `.conversation-scroll-wrap`（`position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column;`）包裹 `.conversation-scroll` 与 `<ConversationScrollbar />`，保证悬浮滚动条的上下边界严格贴合消息滚动区域，绝不遮盖顶部标题栏或底部输入框。
   - 通过 `scroll` 事件、`ResizeObserver` 以及 `contentHeight`（虚拟列表 `totalSize`）变化实时计算：
     - 当 `scrollHeight <= clientHeight + 1`（无溢出）时不渲染滑块且不拦截鼠标。
     - 滑块高度 `thumbHeight = clamp(round((clientHeight / scrollHeight) * trackHeight), 28, trackHeight)`；滑块偏移 `thumbTop = (scrollTop / maxScrollTop) * (trackHeight - thumbHeight)`。
     - 滑块定位优先使用 `transform: translateY(...)` 保证流畅度，色值严格使用 `tokens.css` token（如 `color-mix(in srgb, var(--text-tertiary) 45%, transparent)`，悬停/拖拽态加深）。
3. **显隐状态机（核心体验）**：
   - **默认静止态**：`data-visible="false"`，`opacity: 0`（平滑过渡约 `180ms ease`）。
   - **滚动触发显示**：仅当容器发生真实滚动（`scroll` 事件触发，且 `scrollHeight > clientHeight + 1`）时立即置 `scrolling = true`（`data-visible="true"`），在连续滚动停止约 `900ms` 后自动复位 `scrolling = false` 淡出；若此时鼠标位于热区或正在拖拽，则保持可见直到移出/松手后再启动淡出。
   - **鼠标移至右侧区域显示**：右侧贴边热区（宽约 `16px`、`position: absolute; top: 4px; right: 0; bottom: 4px; z-index: 3`）响应 `onMouseEnter` / `onMouseLeave`（或 `onPointerEnter` / `onPointerLeave`），鼠标进入该区域立即显现滑块（`hovered = true`），移出后平滑隐藏；悬停或拖拽时滑块宽度从 `5px` 平滑扩展至 `7px` 方便抓拖。
   - **拖拽与轨道点击交互**：
     - 按下滑块使用 `setPointerCapture` 拖拽，按轨道比例实时更新 `scrollEl.scrollTop`；
     - 点击轨道空白处按点击位置居中跳转 `scrollTop`；
     - **与自动跟随联动**：用户通过拖拽滑块或点击轨道向上滚动时，必须通知 `ConversationView`（或在更新 `scrollTop` 前标记为用户主动滚动）及时退出自动跟随态，避免流式输出时被强行拉回底部；拖到底部时重新恢复跟随。
   - 注意与 `.conversation-scroll-bottom`（`right: 22px`）保持清晰间距，互不遮挡。

### 3.2 Providers 设置页高密度重构（环境标签 + 左 Agent 标签 + 右详情设置）

1. **顶部页头与环境标签栏（Environment Tabs）**：
   - 顶栏保留 `Providers` 标题与精简副标题，右侧放 3 个高频动作：`+ 添加 SSH 主机`、`+ 自定义 ACP`、`全部重新检测`（或针对当前环境的 `重新检测`）。
   - 紧接下方是横向 **环境标签栏**（`role="tablist"`，支持窄屏横向滚动不换行）：
     - 第 1 个标签固定为 **`本机`**（带 `Monitor` 图标 + 当前已检测/可见 Agent 数量徽标）；
     - 后续每个已配置的 SSH 主机（`useSshHostsStore.hosts`）各自一个标签（如 `ubuntu-dev`，带 `Server` 图标 + 状态点/已停用标记 + 可见 Agent 数量徽标）；
     - 标签栏末尾附紧凑的 `+ 添加主机` 快捷按钮（若尚无 SSH 主机时也很显眼易找）；
     - 默认激活 `本机`；若正在查看的 SSH 主机被删除，自动平滑切回 `本机`；新添加 SSH 主机保存成功后，自动切换到该新主机标签方便用户立刻查看。
2. **SSH 环境紧凑主机条（仅在选中 SSH 主机标签时展示）**：
   - 放在环境标签栏正下方、左右两栏之上，高度紧凑（单行为主，自动折行兼容窄宽）：
     - 左侧：主机名 + 连接串（`user@host:port`）+ 启停状态徽章（仅停用时显眼提示）。
     - 右侧：`启用` 开关、`测试连接`、`编辑`、`删除`（复用既有 `HostEditor` 弹窗与删除二次确认弹窗，保持全部 `api.sshHostTest` / `save` / `remove` 行为与测试覆盖）。
     - 点击 `测试连接` 后，在主机条正下方展开可关闭的紧凑连通结果条（展示 OS、Home、Git 与**已检测到的 Agent 版本**，未检测到的不再刷屏占位，或者以精简标签区分）。
     - 当该 SSH 主机被停用（`host.enabled === false`）时，不再堆叠展示 4 个灰掉的内置 Agent，而是给出清晰的停用状态提示（带一键启用按钮），同时保留归属该主机的自定义 ACP 列表以便编辑或删除。
3. **未检测 Agent 默认彻底隐藏规则（核心诉求）**：
   - 对内置 Agent（本机：`agy`、`codex`、`claude`、`opencode`、`pi`；SSH 主机：`ssh:<host>:agy`、`ssh:<host>:codex`、`ssh:<host>:opencode`、`ssh:<host>:pi`）：
     - **可见条件（显示在左侧主列表）**：满足以下任一条件即显示：
       1. `provider.status !== "notInstalled"`（即 `ready`、`notLoggedIn`、`checking`、`error`）；
       2. `provider.version !== null`（例如用户把一个已安装且检出版本的 Agent 手动关掉了 `启用`，仍保留在左侧并标为 `已停用`，方便随时重新打开）；
       3. 用户为该 Agent 显式配置了非空自定义路径 `config.executable`（避免用户手动填路径后找不到入口修改）。
     - **隐藏条件（未检测到）**：内置 Agent 处于 `provider.status === "notInstalled"` 且 `provider.version === null` 且无自定义 `config.executable` 覆写（无论当前启用开关是开还是关，例如未安装 OpenCode 时被关掉后显示的 `版本: 未检测到`）——**默认完全不显示在左侧 Agent 主列表中，也不渲染任何「未检测到」状态卡片！**
     - **自定义 ACP Agent（`acp:<slug>` 或 `ssh:<host>:acp:<slug>`）**：属于用户主动添加的配置，始终归类并展示在其所属环境的左侧列表（孤立缺失主机的自定义 ACP 归入 `本机` 并标缺失主机警告，确保用户始终能编辑或删除）。
     - **零死路兜底**：
       - 点击顶栏「重新检测」时，对当前环境内所有已启用内置 Agent（包括当前被隐藏的 `notInstalled` 内置 Agent）执行探测——用户新装好某个 CLI 后点一下重检即可自动出现在左侧列表；
       - 仅当存在被隐藏的内置 Agent 时，在左侧列表最底部放置一个**极低存在感、默认折叠收起**的微按钮（例如 `其他内置 Agent (1)` / `配置未检测项 (1)`），平时完全不占用视口、不出现任何「未检测到」文案；仅当用户主动点击展开时才允许选中某个隐藏项去手工填写非标准安装路径或重新启用；
       - 若某个环境下已检测到的 Agent 为 0，右侧显示干净空态（引导点击「重新检测」、「添加自定义 ACP」或展开配置自定义路径）。
4. **左侧 Agent 标签栏（Master Rail，约 216–232px 宽）**：
   - 使用 `role="tablist"` / `aria-orientation="vertical"`，支持点击与上下方向键切换：
     - 内置 Agent 区：每项紧凑 2 行（约 `48–52px` 高）：
       - 第 1 行：`ProviderDot` + 简短名称（在 SSH 环境下直接显示 `Antigravity` / `Codex` / `Pi` 等精简名，不必重复拼长后缀，但保留完整无障碍 `aria-label`）+ 精简状态点/徽标（有新版本时显示蓝点或小箭头提示 `↑`）；
       - 第 2 行：柔和次要信息（版本号 + 模型数，如 `0.177.0 · 3/8 模型`；若未登录/已停用/出错则直接显示精简状态词）。
     - 若当前环境存在自定义 ACP Agent，在其下方以细分隔标题 `自定义 ACP` 分组展示（并带一个 `+` 图标按钮快捷添加当前环境的自定义 ACP）。
   - 切换环境标签时，自动选中该环境下第 1 个可见 Agent（并记住各环境最近选中的 Agent ID，切回来无跳动）。
5. **右侧 Agent 详情与设置面板（Detail Pane）**：
   - 在 `.settings-page[data-category="providers"] .settings-content-inner` 将内容最大宽度放宽至 `min(1040px, 100%)`（其他设置分类维持原 `var(--content-width)` 不变），保证左栏 + 右详情舒展清晰。
   - 右侧采用高密度分区卡片/面板，信息一屏可读：
     - **头部栏**：品牌圆点 + 名称 + ID chip + 状态徽章 + 全部操作（`启用` 开关、`更新至 x.y.z` 按钮、`重新检测`、`复制登录命令` / `远端登录命令`；自定义 ACP 则附 `编辑` 与 `删除`）。
     - **紧凑元数据条**：单行 4 列网格展示 `版本`（含最新/更新状态提示）、`模型数`、`进程模式`、`可执行路径 / 启动命令`（单行省略 + `title` 悬浮完整路径 + `自定义` chip）。
     - **状态提示条**（按需显示：`notLoggedIn` 显示可复制登录命令、`error` 显示错误详情、`hostDisabled` 显示主机停用提示）与 Mock 调试条（仅 `isMockApi` 模式下显示）。
     - **可用模型区（默认直接展开！）**：高密度 2 列网格平铺模型开关（超过约 10–12 个模型时内部限高滚动，使用优雅细滚动条），标题行内联 `已启用 X / 共 Y`、`全部启用`、`更新模型列表` 按钮，全关时保留警示提示。
     - **进程模式与启动配置区**：紧凑排列 `进程模式`（双选分段卡：`共享进程池` / `每任务独立`）、`自定义可执行路径`（非自定义 ACP 时）、`额外启动参数` 与 `环境变量（仅非凭据）`；较长的进阶项（额外参数、环境变量）可默认折叠在清晰的一行开关下，保持右面板首屏干脆利落。
   - **窄宽响应式降级（`< 760px`）**：左侧 Agent 标签栏自动转为顶部单行横向可滚动标签条，右侧详情面板占满全宽，不出现横向裁切。
   - **保持全部既有核心行为零回退**：
     - 进入 Providers 页自动加载配置与检测更新（仅对可见/已安装且启用的 Agent 检查更新）；
     - 切换 `启用` 开关关闭某已安装 Agent 时，保留其已知 `version`（避免点击关掉瞬间凭空消失！仅把状态显示为 `已停用`），重新打开时触发重检；
     - `updating` 锁定只锁当前更新中的 Agent，不锁其他 Agent；
     - 禁用模型开关立即持久化到 `provider_configs.disabledModels` 并同步生效于新建会话/模型选择器；
     - `SettingsNav` 关键词搜索「Providers / SSH / ACP / 模型 / 代理」仍准确命中 Providers 分类。

---

## 4. 验收标准

1. **会话区悬浮滚动条（Vitest + Edge 实机）**：
   - `.conversation-scroll` 原生滚动条彻底隐藏（无 Windows 上下箭头与常驻灰轨）。
   - `ConversationView.test.tsx` 新增测试并通过：
     - 有溢出内容时，初始静止态悬浮滚动条 `data-visible="false"`；
     - 触发滚动后立刻变为 `data-visible="true"`，静止超过淡出延迟后自动回到 `data-visible="false"`；
     - 鼠标移入右侧热区时立即显示，移出后隐藏；
     - 拖拽滑块按比例正确更新 `scrollTop`，且向上拖拽时退出自动跟随不被回拉；
     - 内容未溢出时不显示悬浮滚动条。
   - 既有 WP-81 全部 17 条滚动恢复与跟随稳定性测试 100% 通过零回归。
2. **Providers 设置页重构与隐藏未检测（Vitest + Edge 实机）**：
   - `SettingsView.test.tsx` 与 `CustomAcpSection.test.tsx` 全面覆盖并通过：
     - 顶部环境标签栏展示 `本机` 与各已配置 SSH 主机标签，切换标签立即切换该环境的 Agent 列表与 SSH 主机条；
     - 未检测到（`notInstalled` 且 `version === null` 且无自定义路径）的内置 Agent 默认完全不出现在左侧主列表与右侧视图中；仅在点击折叠微入口后才可按需查看配置；
     - 左侧切换不同 Agent 时右侧详情同步切换，可用模型网格默认展开可直接切换模型开关并持久化，支持「全部启用」与「更新模型列表」；
     - SSH 主机标签内完整支持添加主机、测试连接、编辑、启停开关、删除（删除后自动回退 `本机`），且主机停用时不堆叠未检测卡片；
     - 自定义 ACP Agent 归类在对应环境标签（本机或对应 SSH 主机）的左侧列表中，支持新建（默认预选当前环境）、编辑、删除与独立探测；
     - 进程模式、自定义可执行路径、额外参数、环境变量、版本更新与单卡锁定全部正常持久化。
   - 严格通过 `i18n.test.ts`（双语键对齐 + 零未翻译硬编码）与 `a11y.test.tsx`（含 ARIA `tablist`/`tab`/`tabpanel` 与键盘导航及对比度）。
3. **Edge 实机视觉验收截图（`docs/handoff/assets/wp93-*.png`，至少 4 张）**：
   - `wp93-01-conversation-idle-and-hover-scrollbar.png`（或拆两张 `wp93-01-conversation-idle.png` + `wp93-02-conversation-scrollbar-active.png`）：清晰对比会话页静止时右侧干净无滚动条、以及滚动/鼠标悬停右侧热区时细圆角悬浮滚动条优雅显现的效果。
   - `wp93-03-providers-local-dark.png`：深色主题 Providers 页「本机」环境标签 + 左侧紧凑 Agent 列表（无未检测项）+ 右侧高密度详情与默认展开的双列模型网格。
   - `wp93-04-providers-ssh-light.png`：浅色主题 Providers 页切换到 SSH 主机标签（如 `ubuntu-dev`），展示顶部环境标签栏、紧凑单行主机条、左侧仅展示已检测远程 Agent 与自定义 ACP、右侧完整详情与浅色对比度。
4. **全量门禁**：
   - `pnpm check` 全绿（Biome / tsc / Vitest / check:types / cargo fmt / clippy / test / debug build）。
   - 写完 `docs/handoff/WP-93.md`，在本分支提交，不推送、不合并、不改 `docs/STATUS.md`。
