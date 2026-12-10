# WP-89 原生 Android 客户端（Kotlin + Jetpack Compose + Material 3）

| 项 | 值 |
|---|---|
| 里程碑 / 波次 | v0.4.0 / W1（在 **Ubuntu 远端** 执行，与 Windows 侧 WP-87、WP-90 三路 100% 零文件冲突并行） |
| 类型 | 新增原生 Android 应用工程（`apps/android/`） |
| 依赖 | `main`（依赖冻结契约 `docs/contracts/remote-gateway-v1.md`；不等待 WP-87 合并即可独立开发、单测与编译 Debug APK） |
| 契约变更 | 无（只读消费 `docs/contracts/remote-gateway-v1.md`） |
| 运行环境 | Ubuntu 远端服务器（开工先检测 JDK 17+ 与 Android SDK，缺失时按需安装到用户可写目录后编译测试） |
| 分支 | `wp/89-android-client` |
| Worktree | Ubuntu 远端独立 worktree（例如 `../Braid-wp89`，分支 `wp/89-android-client`） |

## 背景与目标

`v0.4.0` 为 Braid 提供通过 Tailscale 远程操控 PC 端多 Agent 会话的能力。为了获得原生流畅的阅读、审批推送与移动端交互体验，移动端优先交付原生 Android 客户端（Kotlin + Jetpack Compose + Material 3），严格对接 `docs/contracts/remote-gateway-v1.md`，同时内置可独立运行的 Mock 网关模式，保证在 PC 宿主离线或未联调前即可独立验收、安装 APK 体验并跑通自动化测试。

## 负责范围

### 专属目录（与 WP-87、WP-90 100% 零交集）
- `apps/android/**`（完整 Android Gradle 工程，含 `apps/android/.gitignore`、`settings.gradle.kts`、`build.gradle.kts`、`gradle/libs.versions.toml`、`gradlew` / `gradle/wrapper/*`、`app/**`）
- `docs/handoff/WP-89.md`

### 红线（严禁修改）
- **严禁修改** `apps/android/**` 和 `docs/handoff/WP-89.md` 以外的任何文件（严禁触碰 `crates/**`、`apps/desktop/**`、`packages/**`、根 `Cargo.toml` / `package.json`、`docs/STATUS.md`、`docs/contracts/**`）；
- **Biome 兼容**：必须创建 `apps/android/.gitignore` 忽略 `.gradle/`、`build/`、`local.properties`、`.idea/`、`*.apk`、`*.aab`、`*.jks`、`*.keystore`，且工程内不要留未格式化的孤立 `.json` 文件，避免拖累根目录 `biome ci .`；
- **零 Google Play Services 强依赖**：二维码扫码与本地通知均不得依赖 GMS / Firebase（确保国产安卓机与无 GMS 环境开箱即用；扫码使用 CameraX + 纯开源 ZXing Core，同时支持手动粘贴 `braid://pair?...` URI 或输入地址与配对码）；
- **凭据安全**：`accessToken` 必须使用 Android Keystore / 加密偏好存储持久化，严禁打印至 Logcat，严禁拼入 WebSocket URL query 参数；
- 不要执行 `git tag`、不要推送远端、不要合并 `main`。

## 开工前置：Ubuntu 构建环境检测与准备

用户已确认 Ubuntu 服务器上的 JDK 17+ 与 Android SDK 尚未安装或不确定，**开工第一步必须先检测环境**：
1. 检测 `java -version`、`javac -version`、`echo $ANDROID_HOME $ANDROID_SDK_ROOT`、`which sdkmanager gradle` 以及磁盘剩余空间 `df -h ~`。
2. **若缺少 JDK 17+**：
   - 检查是否可安装（如无密码 `sudo apt-get` 安装 `openjdk-17-jdk-headless`，或免 root 直接下载官方 Eclipse Temurin OpenJDK 17 Linux tarball 解压至 `~/.local/jdk-17` 并设置 `JAVA_HOME`）。
3. **若缺少 Android SDK**：
   - 免 root 安装官方 Android Command-line Tools 至 `~/Android/Sdk/cmdline-tools/latest`（或 `$HOME/.local/share/android-sdk`），执行：
     - `yes | sdkmanager --licenses`
     - `sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"`
   - 在 `apps/android/local.properties`（已被 `.gitignore` 忽略）写入 `sdk.dir=...` 或通过 `ANDROID_HOME` 注入。
4. 若因网络策略或权限限制导致无法自动下载 SDK，不得伪造构建成功：如实记录卡点、保留可运行安装脚本/指引，完成全部源码与静态核查并在 handoff 中清晰说明；若环境顺利就绪，必须实跑 `./gradlew testDebugUnitTest assembleDebug` 并产出真实 Debug APK！

## 具体实现要求

### 1. 工程结构与技术栈（`apps/android/`）

- 包名：`com.braid.android`（`minSdk = 26`，`compileSdk = 35`，`targetSdk = 35`，JVM target 17）。
- Gradle Kotlin DSL + Version Catalog（`gradle/libs.versions.toml`）+ 标准 Gradle Wrapper（确保 `./gradlew` 可独立复现）。
- 核心依赖（尽量克制精简）：
  - Jetpack Compose BOM + Material 3 + Material Icons Extended + Navigation Compose + Lifecycle ViewModel Compose
  - Kotlinx Coroutines + Kotlinx Serialization JSON
  - OkHttp 4（REST + WebSocket）+ `MockWebServer`（测试）
  - CameraX（camera2 / lifecycle / view）+ `com.google.zxing:core`（二维码离线解码）
  - 单元测试：JUnit 4/5 + Coroutines Test + Turbine（可选）
- 清晰的模块化包分层：
  - `data/protocol/`：严格对齐 `docs/contracts/remote-gateway-v1.md` 的 `@Serializable` 模型与自定义 Serializer
  - `data/storage/`：Keystore 加密令牌存储 + 宿主连接配置 + 本地外观/通知偏好
  - `data/network/`：`GatewayClient` 接口、`HttpGatewayClient`（OkHttp REST）、`WsEventStream`（OkHttp WS 实时流 + 心跳 + 指数退避重连）、`PairingUriParser`
  - `data/mock/`：`MockGatewayClient`（完整纯本地仿真数据与异步流式输出/审批/新建任务/Diff，零 PC 依赖即可完整体验与测试）
  - `domain/`：`TranscriptReducer`（将 `TaskEventEnvelope` 列表与实时 WS 事件按 `seq` 去重升序归约为对话项列表、提取待处理审批与实时上下文用量）、`GatewayRepository`（统一封装断线 `afterSeq` 补齐逻辑）
  - `ui/theme/`：对齐 Braid 极简桌面风格（深/浅双主题自动跟随系统 + 手动切换、清晰状态色与等宽代码字体）
  - `ui/screens/`：`PairingScreen`、`TaskListScreen`、`ConversationScreen`、`ApprovalsScreen`、`DiffScreen`、`NewTaskSheet`、`SettingsScreen`
  - `service/`：`BraidNotificationManager`（审批高优先级通知通道 + 任务完成通知通道）与可选的前台保活服务 `GatewayKeepAliveService`（用户可在设置开关，在后台保持 Tailscale WS 连接及时收审批通知）

### 2. 协议严格对齐（对照 `docs/contracts/remote-gateway-v1.md`）

1. **Serde 线格式 100% 精确**：
   - 配置 `Json { ignoreUnknownKeys = true; explicitNulls = false; isLenient = false }`；
   - `TaskEvent` 使用内部判别字段 `"type"`（`camelCase`），覆盖全部 18 种已知事件，并将任何未知 `"type"`（含未来扩展事件）安全映射为 `TaskEvent.Unknown(rawType)`，**严禁因新增事件崩溃**；
   - `ContentBlock`、`ToolOutput`、`FileChangeKind` 严格按 Rust Serde **外部标签**编解码：
     - `{"text":{"text":"..."}}`、`{"image":{"mimeType":"...","dataBase64":"..."}}`、`{"fileRef":{"path":"...","range":[1,10]}}`
     - `{"text":{"text":"..."}}`、`{"terminal":{"output":"...","exitCode":0}}`、`{"diff":{"path":"...","unifiedDiff":"..."}}`
     - `"added"` / `"modified"` / `"deleted"` / `{"renamed":{"from":"..."}}`
   - `providerId` 路径参数（如 `ssh:ubuntu:agy`）与文件 `path` 查询参数正确 URL 编码；
   - 鉴权仅通过 `Authorization: Bearer <token>` 请求头（HTTP 与 WS 均走 Header，绝不放 URL query）；收到 `401` 或 WS `4401` 时自动提示“设备已撤销或令牌失效”并引导重新配对。
2. **断线重连与 `afterSeq` 零丢数补齐**：
   - `GatewayRepository` 维护每个任务已处理的最大 `lastSeq`；
   - WS 建连/重连成功或收到 `{"type":"lagged"}` 时，自动刷新 `tasks` 与 `approvals/pending`，并对当前打开的任务循环拉取 `/events?afterSeq={lastSeq}&limit=500` 直至 `hasMore == false`，再与实时帧按 `seq` 去重升序合并；
   - 网络断开/切网后使用指数退避（`1s → 2s → 4s → 8s → 15s`）自动重连，并在顶栏清晰展示连接状态胶囊（已连接 / 重连中 / 离线 / Mock 模式）。

### 3. 核心界面与移动端体验

1. **配对与引导页（`PairingScreen`）**：
   - 支持三种入口：**扫码配对**（CameraX + ZXing 解析 `braid://pair?v=1&url=...&code=...&host=...`）、**手动输入/粘贴配对链接**（地址 + 配对码 + 自定义设备名，调用 `/api/v1/health` 预检 + `/api/v1/pair/exchange`）、以及显著的 **「使用内置 Mock 演示模式体验」** 入口（零 PC 宿主即可一键进入全部页面）；
   - 配对前展示宿主名与 Tailscale 地址确认。
2. **底部导航三主视图**：
   - **任务（Tasks）**：按状态筛选（全部 / 运行中 / 待审批 / 已完成 / 失败）+ 关键词搜索 + 按项目分组或紧凑卡片列表（展示状态圆点、Provider 标签、标题、最新动态 `lastActivity`、Diff 统计 `+N/-M`、未读红点与相对时间）+ 右下角悬浮按钮（FAB）拉起 **新建任务**（选择项目、Provider、模型、思考档位、审批策略、是否启用 Worktree、输入提示词）。
   - **审批（Approvals）**：全局待审批收件箱（底部导航带实时未处理数字角标），每张卡片展示任务标题、Provider、命令/文件摘要与操作按钮，支持一键放行/拒绝（带提交中 loading 与防重复点击），支持跳转原会话查看上下文。
   - **设置（Settings）**：当前宿主连接状态与地址、Mock / 真实模式切换、深浅主题切换（跟随系统 / 浅色 / 深色）、中英文界面跟随系统、后台保持连接开关（前台服务通知）、连接诊断自检（调用 `/api/v1/me`）以及「解绑退出」（调用 `/api/v1/devices/self/revoke` 并清除本地加密 Token）。
3. **会话详情页（`ConversationScreen`）与 Diff 查看页（`DiffScreen`）**：
   - 流式渲染用户消息、Agent Markdown 文本（支持代码块、加粗、列表与等宽字体）、可折叠思考过程、工具调用步骤（状态/标题/展开输出）、计划清单进度条、内联审批卡片（直接一键审批！）与错误/提示条；
   - 智能吸底滚动：接近底部时自动跟随流式输出，手动上滚浏览历史时立即停住并显示「回到底部」悬浮按钮；
   - 顶栏显示任务状态、模型/思考档位快捷切换弹窗、改动文件数入口（点进 `DiffScreen` 查看文件列表与红绿高亮 Unified Diff）以及运行中的「停止 / Cancel」或失败态「重试 / Retry」按钮；
   - 底部输入栏支持发送文本追问（以及预留图片选择入口在能力支持时转为 `ContentBlock.Image`）。

## 验收标准

1. **Ubuntu 构建环境就绪核验**：
   - 记录实测 `java -version`、Android SDK 路径与已安装组件版本（`platforms;android-35`、`build-tools;35.0.0`）。
2. **自动化单元测试全绿（`./gradlew testDebugUnitTest`）**：
   - **协议序列化测试**：对照 `docs/contracts/remote-gateway-v1.md` 覆盖全部 `TaskEvent` 变体、未知 `TaskEvent` 前向兼容忽略、`ContentBlock` / `ToolOutput` / `FileChangeKind` 外部标签往返、`braid://pair?...` URI 解析（含非法/缺参/编码字符用例）；
   - **归约与补齐测试**：`TranscriptReducer` 增量合并、`afterSeq` 分页补齐与 WS 实时帧交错到达时的去重与严格升序验证；
   - **网络层 MockWebServer 测试**：覆盖 `/health`、`/pair/exchange`、Bearer Header 注入、`401` 撤销处理、`/tasks/{id}/events` 分页、`approval` 放行、`prompt`/`cancel` 与结构化错误解析；
   - **ViewModel 与 Mock 模式测试**：覆盖加载列表、流式对话、一键审批、新建任务与模式切换。
3. **可安装 APK 构建通过（`./gradlew assembleDebug`）**：
   - 成功产出 `apps/android/app/build/outputs/apk/debug/app-debug.apk`（保留在本地忽略目录中，严禁提交二进制 `.apk` 进 git！），并在 `docs/handoff/WP-89.md` 记录 APK 路径、文件大小与安装说明；
   - 确认 `git status` 干净无构建产物污染，且零文件越界修改；
   - 撰写完整 `docs/handoff/WP-89.md`。
