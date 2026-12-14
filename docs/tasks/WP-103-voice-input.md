# WP-103：语音输入（Voice Input — OpenAI 兼容转录 + 离线 `whisper-cli` 双引擎）

- **分支**：`wp/103-voice-input`
- **工作区**：`d:\proj\Braid-wp103`
- **契约版本**：兼容追加契约 `v1.31`（新增独立协议模块 `crates/braid-protocol/src/voice.rs`，零 SQLite 迁移、零新增外部依赖）
- **并行隔离**：与 `WP-102`（`braid-git`、`braid-core/{project_config,github,worktree,core}.rs`、`commands/{worktree,github}.rs`、`features/changes/**`）和 `WP-104`（`crates/braid-acp/**`、`src-tauri/src/state.rs`、`styles/{tokens,ui}.css`、`ProvidersSection`/`CustomAcpSection`、`TaskRow`）在全部业务源码文件 100% 零交集；仅在协议/命令/IPC/i18n 公共注册点做末尾追加。

---

## 1. 背景与目标

在 `Composer`（会话输入框）与 `NewTaskView`（新建会话页）补齐轻量、高隐私、零膨胀的语音输入能力，让用户可直接口述长需求、代码审查意见或任务说明，不再依赖重型 C++ 原生 Whisper 编译链路：

1. **双引擎后端转录（零新增依赖、规避 WebView2 CORS）**：
   - **引擎 A：`openaiApi`（默认，OpenAI 兼容 `/v1/audio/transcriptions`）**：
     - 支持任意兼容接口（OpenAI、Groq、硅基流动、本机自建 Speaches / Faster-Whisper-Server 等），可配置 `apiBaseUrl`、`apiModel`（默认 `whisper-1`）、`language`（可选自动 / `zh` / `en`）与读取密钥的环境变量名 `apiKeyEnv`（默认 `OPENAI_API_KEY`）。
     - **严守安全规范**：API Key 仅在运行时从指定环境变量读取（本地自建无鉴权端点允许留空），**不落盘明文密钥、不读取任何外部 Agent 凭据文件、不在 IPC/日志/诊断导出中回显密钥**。
     - 复用 `crates/braid-core` 已引入的 `reqwest`，手写轻量 RFC 7578 `multipart/form-data` 请求体（零 `Cargo.lock` 改动），由 Rust 侧发起请求，彻底避免 WebView2 跨域 CORS 问题。
   - **引擎 B：`whisperCli`（可选本机离线 `whisper-cli` / `whisper.cpp`）**：
     - 自动探测 `PATH` 中的 `whisper-cli`（Windows 含 `.exe`）或使用用户配置的绝对路径 `whisperCliPath` 与 GGML 模型路径 `whisperModelPath`。
     - 将解码后的 16 kHz 单声道 WAV 写入临时文件，调用 `whisper-cli -m <model> -f <wav> -nt`（如有语言则附 `-l <lang>`，Windows 下隐藏控制台窗口 `CREATE_NO_WINDOW`），采集 stdout 转录文本，并通过 RAII Drop 守卫无条件清理临时音频文件。
2. **独立持久化配置与探测（零 SQLite 迁移、不碰 `Settings` 结构体）**：
   - 在 `crates/braid-store/src/voice.rs` 复用现有 `settings` KV 表（键名 `"voice_config"`）持久化 `VoiceConfig`。
   - 提供 `voice_config_get`、`voice_config_set`、`voice_probe`（检测当前引擎是否就绪：API 模式校验 URL 合法性与环境变量是否存在，离线模式校验 `whisper-cli` 与模型文件存在性）、`voice_transcribe` 四个 IPC 命令。
3. **前端录音、实时波形与无缝插入（`Composer` + `NewTaskView`）**：
   - 新增 `voice-recorder.ts`：基于浏览器标准 `navigator.mediaDevices.getUserMedia({ audio: true })` + `AudioContext` / `AnalyserNode` 录音，实时输出归一化音量波形数组（兼容 `prefers-reduced-motion`），停止后在纯 TypeScript 中将音频重采样编码为 **16 kHz 单声道 16-bit PCM WAV**（双引擎直接通用，零 `ffmpeg` 依赖）。
   - 新增 `VoiceInputButton.tsx`：挂载在 `Composer` 与 `NewTaskView` 输入工具栏：
     - 空闲态：麦克风图标按钮（带 tooltip 与无障碍 `aria-label`）。
     - 录音态：紧凑胶囊条展示实时波形跳动条、计时器（`00:08`）、取消（`Esc` 或 `×`）与完成转录（`✓` / 再次点击）按钮；最长录音保护（180 秒自动停止并提示）。
     - 转录态：加载指示器；成功后把文本智能插入当前光标或追加到草稿末尾（保留已有草稿不覆盖），支持继续编辑再发送；麦克风权限被拒或后端报错时展示清晰引导 toast（附「前往设置」指引）。
4. **设置页配置区块（`VoiceSettingsSection`）**：
   - 挂载到 `GeneralSection.tsx` 底部（使用独立样式 `voice-settings.css`，不碰 `settings.css`）：
     - 语音输入总开关、引擎切换（OpenAI 兼容接口 / 本机离线 `whisper-cli`）、语言选择（自动 / 中文 / 英文）。
     - 按所选引擎展示对应配置表单（API Base URL、模型名、API Key 环境变量名 + 环境变量检测状态徽标；或 `whisper-cli` 路径、模型 `.bin` 文件路径）与「测试连接 / 检测就绪」按钮。

---

## 2. 负责范围与严格文件边界

### 允许修改 / 新增的文件
- **协议层（契约 `v1.31`，独立模块）**：
  - `crates/braid-protocol/src/voice.rs`（新增：`VoiceEngine`、`VoiceConfig`、`VoiceProbeResult`、`VoiceTranscribeInput`、`VoiceTranscribeResult`）
  - `crates/braid-protocol/src/lib.rs`（仅追加 `mod voice; pub use voice::*;`）
  - `crates/braid-protocol/src/bin/export-types.rs`（仅在末尾追加导出本包新增类型）
  - `packages/protocol-ts/**`（运行 `pnpm gen:types` 生成）
  - `docs/contracts/CHANGELOG.md`（追加 `v1.31` 记录）
- **Rust 存储与核心层（本包独占）**：
  - `crates/braid-store/src/voice.rs`（新增：`VoiceConfigRepo` 读写 KV 键 `"voice_config"`）
  - `crates/braid-store/src/lib.rs`（仅追加 `mod voice; pub use voice::VoiceConfigRepo;` 与 `Store::voice_config()`）
  - `crates/braid-core/src/voice.rs`（新增：配置校验、纯 Rust Base64 解码与 WAV 头部/大小校验、RFC 7578 `multipart/form-data` 构造与 `reqwest` OpenAI 兼容调用、`whisper-cli` 子进程执行与临时文件 RAII 清理、就绪探测与全套单测）
  - `crates/braid-core/src/lib.rs`（仅追加 `pub mod voice;`）
- **Tauri 命令与前端 IPC**：
  - `apps/desktop/src-tauri/src/commands/voice.rs`（新增：`voice_config_get`、`voice_config_set`、`voice_probe`、`voice_transcribe`，直接经 `state.core().store().voice_config()` 存取，不改 `state.rs`）
  - `apps/desktop/src-tauri/src/commands/mod.rs`（仅追加 `mod voice;` 与注册上述 4 个命令）
  - `apps/desktop/src/lib/ipc/{types.ts, tauri.ts, mock.ts}`（仅追加本包 4 个 IPC 方法与 Mock 模拟实现）
- **前端输入框与设置页（本包独占）**：
  - `apps/desktop/src/features/composer/{voice-recorder.ts, voice-recorder.test.ts, VoiceInputButton.tsx, Composer.tsx, NewTaskView.tsx, composer.css, composer.test.tsx}`
  - `apps/desktop/src/features/settings/{GeneralSection.tsx, VoiceSettingsSection.tsx, VoiceSettingsSection.test.tsx, voice-settings.css}`
- **双语词条（仅本包专属分区）**：
  - `apps/desktop/src/i18n/{zh-CN.ts, en.ts, search-keywords.ts}`（仅追加 `voice.*` 与 `settings.voice.*` 分区及设置搜索关键词）
- **交接文档**：
  - `docs/handoff/WP-103.md`

### 严格禁止修改的文件
- `Cargo.toml`、`Cargo.lock`、`package.json`、`pnpm-lock.yaml`、`docs/STATUS.md`、`docs/02-05` 文档
- `crates/braid-protocol/src/ipc.rs`（`Settings` 结构体不改）、`crates/braid-git/**`、`crates/braid-acp/**`、`crates/braid-provider-*/**`、`crates/braid-server/**`
- `crates/braid-core/src/{core.rs, worktree.rs, project_config.rs, github.rs}`
- `apps/desktop/src-tauri/src/state.rs`、`apps/desktop/src-tauri/src/commands/{worktree.rs, github.rs}`
- `apps/desktop/src/app/**`、`apps/desktop/src/stores/**`、`apps/desktop/src/styles/**`、`apps/desktop/src/components/**`
- `apps/desktop/src/features/settings/{ProvidersSection.tsx, CustomAcpSection.tsx, CustomAcpSection.test.tsx, provider-meta.ts, SettingsView.test.tsx, settings.css}`
- `apps/desktop/src/features/{changes,sidebar,conversation,preview,board,compare,schedules,terminal,usage,approvals,artifacts}/**`
- `apps/desktop/src/App.test.tsx`、`apps/desktop/src/i18n/a11y.test.tsx`

---

## 3. 安全与工程细节

1. **输入与凭据安全**：
   - `apiBaseUrl` 严格校验 `http://` 或 `https://` 协议且不含控制字符；`apiKeyEnv` 仅允许合法环境变量名 `[A-Za-z_][A-Za-z0-9_]*`（或空字符串表示无鉴权本地服务）。
   - `audioWavBase64` 校验解码后大小 ≤ 25 MiB 且前 12 字节符合 `RIFF....WAVE` 魔数头；超限或非法音频立即返回清晰业务错误，不写临时文件。
   - 错误信息与 tracing 日志严禁包含 Authorization header 或环境变量值。
2. **离线 `whisper-cli` 跨平台兼容**：
   - 仅以参数数组调用 `whisper-cli`，严禁 shell 拼接；Windows 下设置 `CREATE_NO_WINDOW`（`0x0800_0000`），设置 120 秒执行超时与子进程清理；兼容含空格与中文的模型路径。
3. **测试零外部依赖**：
   - `crates/braid-core/src/voice.rs` 测试使用本地 `tokio::net::TcpListener` 模拟 OpenAI `/v1/audio/transcriptions` 校验 multipart 请求体与 Bearer header（注意 `braid-core` dev-dependencies 已有 `tokio` `net` feature），并用跨平台假脚本/可执行桩验证 `whisper-cli` 参数传递、stdout 解析与临时 WAV 清理。
   - 前端 `voice-recorder.test.ts` 验证 16 kHz 单声道 WAV 编码头部（RIFF/WAVE/fmt/data 字节与采样率）与重采样精度；`composer.test.tsx` 与 `VoiceSettingsSection.test.tsx` 使用 mocked `navigator.mediaDevices` + mock IPC 验证全交互链路。

---

## 4. 验收标准

1. **Rust 单测**：`cargo test -p braid-store` 与 `cargo test -p braid-core` 完整覆盖 `VoiceConfig` 持久化、WAV 校验、multipart OpenAI 兼容回环服务器转录、本地 `whisper-cli` 桩调用与临时文件清理、非法 URL/超大音频/缺失密钥错误边界。
2. **前端单测**：`voice-recorder.test.ts`、`composer.test.tsx`（含 `Composer` 与 `NewTaskView` 录音开始/波形/取消/转录插入保留既有草稿/权限拒绝提示）与 `VoiceSettingsSection.test.tsx`（含双引擎表单切换、保存持久化与探测状态反馈）全部通过。
3. **全量门禁**：`pnpm check` 全绿（含 `protocol-ts check:types`、`i18n.test.ts`、`a11y.test.tsx`、Rust 全套与 debug 构建），并产出 `docs/handoff/WP-103.md`。
