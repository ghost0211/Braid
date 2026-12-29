# Braid 皮肤动效与状态图标解耦开发指南（契约 `v1.63`）

从契约 `v1.63` 起，皮肤包无需修改 Braid 主程序代码，即可通过 **3 种纯皮肤包机制** 自由定义会话状态动画、项目运行动效、输入框动效与动态矢量图标，且在市场安装后**默认自动生效**。

---

## 1. 安全动效样式层：`effects.css`（`manifest.effectsCssPath`）

在皮肤包根目录放置 `effects.css`（或在 `manifest.json` 中显式声明 `"effectsCssPath": "effects.css"`）。

- **与 `custom.css` 的区别**：
  - `custom.css` 面向高阶全量样式覆盖，仍需用户手动开启「允许加载皮肤自定义 CSS」才生效；
  - `effects.css` 通过 Rust + 前端双层**白名单校验**，**无需用户开启任何开关即可自动生效**（在 `BRAID_SAFE_SKIN=1` 安全模式下自动停用）。
- **体积上限**：`64 KiB`。
- **允许的 `@` 规则**：仅 `@keyframes` / `@-webkit-keyframes` 与安全 `@media`（`prefers-reduced-motion`、`prefers-color-scheme`、`min-width`、`max-width`、`width`、`hover`、`pointer`）。
- **允许的公开语义 DOM 钩子**（每条规则选择器必须命中以下至少一个类）：
  - **会话与任务状态**：`.ui-status`（含 `[data-status="running"|"idle"|"starting"|"awaitingApproval"|"failed"|"unread"]`）、`.task-row-status-dot`（含 `[data-kind="running"|"starting"|"awaitingApproval"|"failed"|"unread"]`）、`.task-row`（含 `[data-status="..."]`）、`.task-row-title`、`.task-row-agent`、`.ui-provider-dot`、`.skin-icon`、`.skin-icon-svg`
  - **侧边栏项目与文件夹**：`.sidebar-project-row`（含 `[data-running="true"]`）、`.sidebar-project-toggle`、`.sidebar-scratch-header`、`.sidebar-scratch-toggle`、`.project-folder-icon`、`.sidebar-running-badge`
  - **左侧 Dock 导轨**：`.app-rail`、`.app-rail-item`、`.app-rail-badge`、`.app-rail-logo`
  - **输入框**：`.prompt-editor`、`.prompt-editor-fx`、`.prompt-send-btn`、`.task-composer`
  - **背景与动效图层**：`.skin-bg-layer`、`.skin-motion-layer`、`.skin-scene-layer`、`.skin-scene-effect`
  - **对话态与空状态**：`.msg-streaming`、`.turn-running`、`.conv-empty-emblem`、`.new-task-emblem`
- **允许的 CSS 属性**：
  - 动效与变换：`animation*`、`transition*`、`transform`、`transform-origin`、`perspective`、`will-change`
  - 视觉涂装：`opacity`、`color`、`background*`（`url(...)` 仅允许包内 `asset://assets/...`）、`border*`、`outline*`、`box-shadow`、`text-shadow`、`filter`、`backdrop-filter`、`mix-blend-mode`、`clip-path`、`mask*`、`fill*`、`stroke*`、自定义变量 `--*`
  - 装饰伪元素几何：`position: relative | absolute`、`top/right/bottom/left/inset`、`width/height/min-*/max-*`、`margin*`、`display: block | inline-block | flex | inline-flex`、`content: ""`、`overflow: visible | hidden | clip`、`pointer-events: none`、`z-index: -1..5`
- **明确禁止**：`body/html/*/.ui-dialog/.ui-menu/.settings-page`、`display: none`、`position: fixed/sticky`、非空 `content`、`pointer-events: auto`、外链 URL、`@import`。

### 示例：把会话运行态动画完全写进皮肤包 `effects.css`

```css
.task-row-status-dot[data-kind="running"] > span,
.ui-status[data-status="running"] > span {
  position: relative;
  width: 12px;
  height: 9px;
  border: 0;
  border-radius: 55% 65% 65% 55% / 50%;
  background: var(--status-running);
  animation: my-fish-swim 1.8s ease-in-out infinite;
}

.task-row-status-dot[data-kind="running"] > span::before {
  content: "";
  position: absolute;
  top: 0;
  right: 88%;
  width: 6px;
  height: 100%;
  background: var(--status-running);
  clip-path: polygon(0 0, 100% 40%, 100% 60%, 0 100%, 18% 50%);
  transform-origin: right center;
  animation: my-fish-tail 450ms ease-in-out infinite alternate;
}

@keyframes my-fish-swim {
  0%, 100% { transform: translate(-1px, 1px) rotate(5deg); }
  45% { transform: translate(1px, -1px) rotate(-8deg); }
}

@keyframes my-fish-tail {
  from { transform: rotate(-22deg); }
  to { transform: rotate(22deg); }
}

@media (prefers-reduced-motion: reduce) {
  .task-row-status-dot[data-kind="running"] > span,
  .task-row-status-dot[data-kind="running"] > span::before {
    animation: none;
  }
}
```

---

## 2. 完整会话状态图标槽（`manifest.icons`）

`StatusIcon`（看板 / 顶栏 / 侧边栏运行徽章）与 `TaskRow`（侧边栏每个会话行左侧指示点）现已同步支持以下 6 个状态图标槽，均可传入动态 `.svg`、动态 `.webp`、`.gif` 或 `.png`：

| 槽位名（`manifest.icons`） | 对应会话状态 |
| --- | --- |
| `statusRunning` | 运行中（`running`） |
| `statusStarting` | 启动中（`starting`） |
| `statusApproval` | 待审批（`awaitingApproval`） |
| `statusFailed` | 失败（`failed`） |
| `statusUnread` | 未读完成（`idle` + `unread`） |
| `statusIdle` | 普通空闲（`idle`，仅 `StatusIcon`） |

---

## 3. 自包含动态 SVG 图标（SMIL + 内联 `@keyframes`）

Rust `sanitize_svg` 与前端 `parseSafeSvgElement` 现同步保留安全的声明式矢量动画：

- **支持标签**：`<animate>`、`<animateTransform>`、`<animateMotion>`、`<mpath href="#localId"/>` 以及内联 `<style>`（仅限 `@keyframes` 与 SVG 视觉/动效属性）。
- **安全约束**：`<animate>` / `<animateTransform>` 的 `attributeName` 必须位于视觉白名单（`transform`、`opacity`、`fill`、`stroke*`、`r/cx/cy/x/y/d/points` 等）；所有 `on*` 事件属性、`<script>`、`<foreignObject>`、外链 URL 及布局类 `<style>` 声明仍会被强制剥离。

---

## 4. 声明式 GPU 动态图层 `background.sceneLayers`（契约 `v1.64` / 第 2 层解耦）

当皮肤需要**贴合壁纸原图坐标**的动态图层（如风车旋转叶片 + 墙面投影 + 静态轮毂、摇曳的灯笼、漂浮云雾、水面晃动小船、环绕萤火、呼吸霓虹光晕）时，不再需要在 Braid 客户端中硬编码 `SkinBackgroundMotionKind` 枚举或绘制代码。

只需把分层素材放进 `assets/scene/`（支持 `.png` / `.webp` / `.jpg` / `.avif` / `.gif` 或已清洗 `.svg`），在 `manifest.json` 的 `background.sceneLayers` 中声明即可（上限 24 个图层），Braid 会在 GPU 合成器层以屏幕刷新率运行，自动跟随壁纸 `cover/contain` 几何缩放，并在窗口失焦或 `prefers-reduced-motion: reduce` 时自动暂停/降级。

### 4.1 示例：纯声明式风车叶片 + 塔墙裁剪投影 + 运行态加速

```json
{
  "background": {
    "app": { "asset": "assets/bg/coast.webp", "fit": "cover", "position": "center" },
    "sceneAspectRatio": 1.7768,
    "sceneLayers": [
      {
        "id": "wall-shadow",
        "asset": "assets/scene/sails-shadow.png",
        "x": 0.809,
        "y": 0.394,
        "width": 0.442,
        "opacity": 0.45,
        "blendMode": "multiply",
        "blurPx": 3,
        "zIndex": 1,
        "clipPolygon": [
          [0.675, 0.382],
          [0.783, 0.227],
          [0.891, 0.377],
          [0.911, 0.726],
          [0.661, 0.734]
        ],
        "motion": {
          "kind": "rotate",
          "periodMs": 20000,
          "restDeg": 35,
          "direction": 1,
          "amplitudeDeg": 1.2,
          "runningSpeedMultiplier": 1.8,
          "runningBoostPerTask": 0.35,
          "syncGroup": "windmill-sails"
        }
      },
      {
        "id": "sails",
        "asset": "assets/scene/sails.png",
        "x": 0.7835,
        "y": 0.3666,
        "width": 0.4187,
        "zIndex": 2,
        "motion": {
          "kind": "rotate",
          "periodMs": 20000,
          "restDeg": 35,
          "direction": 1,
          "amplitudeDeg": 1.2,
          "runningSpeedMultiplier": 1.8,
          "runningBoostPerTask": 0.35,
          "syncGroup": "windmill-sails"
        }
      },
      {
        "id": "hub",
        "asset": "assets/scene/hub.png",
        "x": 0.7835,
        "y": 0.3666,
        "width": 0.024,
        "zIndex": 3,
        "motion": { "kind": "none" }
      }
    ]
  }
}
```

### 4.2 支持的运动轨道 `motion.kind`

| `kind` | 用途 | 主要参数 |
| --- | --- | --- |
| `none` | 静态贴合图层（如轮毂、前景遮罩） | `restDeg` |
| `rotate` | 连续 360° 旋转（风车、水车、唱片、钟表） | `periodMs`、`restDeg`、`direction`（`1`/`-1`）、`amplitudeDeg`（阵风起伏 `0..30`）、`syncGroup` |
| `sway` | 钟摆式摇曳（灯笼、树枝、风铃、挂旗） | `originX`/`originY`（如 `0.5, 0.0` 顶部挂点）、`periodMs`、`restDeg`、`amplitudeDeg` |
| `bob` | 正弦浮沉 + 轻微倾角（小船、热气球、浮标） | `periodMs`、`amplitudeX`、`amplitudeY`、`amplitudeDeg` |
| `drift` | 线性漂移 + 边缘淡入淡出（云雾、远帆、飞鸟） | `periodMs`、`phase`、`amplitudeX`、`amplitudeY`、`opacityMin`/`opacityMax` |
| `orbit` | 椭圆轨道环绕（萤火虫、环绕光斑、精灵） | `periodMs`、`direction`、`amplitudeX`、`amplitudeY` |
| `pulse` | 呼吸缩放与透明度脉冲（月晕、霓虹、符文） | `periodMs`、`scaleMin`/`scaleMax`、`opacityMin`/`opacityMax` |

### 4.3 通用图层特性
- **坐标与裁剪**：`x`/`y`（`-0.5..=1.5`）、`width`（`0.005..=2.5`）、可选 `height`（省略时保持原图纵横比）与 `clipPolygon`（3~24 个归一化 `[x, y]` 顶点）全部锁定在 `sceneAspectRatio` 定义的壁纸原图坐标系内。
- **混合模式与模糊**：`blendMode` 支持 `normal` / `screen` / `multiply` / `overlay` / `softLight` / `lighten` / `darken`；`blurPx`（`0..=24`）可直接将原图柔化为投影。
- **零漂移同步组（`syncGroup`）**：同名组内的图层（如叶片与墙面投影）共享同一个 `document.timeline` 起点，即使窗口切后台、恢复或运行态变速也不会错位。
- **运行态会话联动**：设置 `runningSpeedMultiplier`（`0.25..=6.0`）与可选 `runningBoostPerTask`（`0.0..=2.0`）后，只要有 Agent 会话正在运行就会平滑加速，所有会话空闲后平滑恢复常速。
- **主题过滤与无障碍**：`theme: "dark" | "light"` 可限定仅在深色或浅色下显示；`motion.reducedMotion` 支持 `freeze`（默认，停在 `restDeg`）或 `hide`（隐藏纯装饰动态层）。

---

## 5. 零权限沙箱程序化场景 `background.sceneSandbox`（契约 `v1.65` / 第 3 层解耦）

当皮肤需要**复杂程序化 Canvas / WebGL 渲染与鼠标交互**（如珊瑚水族箱鱼群/水母/海龟、物理流体、粒子系统、自定义 GLSL 着色器）时，可以将整个场景封装为单个自包含 HTML 文件 `scene/index.html`（≤ 256 KiB）放入皮肤包，无需在 Braid 主程序内维护任何皮肤专属代码。

### 5.1 在 `manifest.json` 中声明

```json
{
  "background": {
    "app": { "asset": "assets/bg/reef.webp", "fit": "cover", "position": "center" },
    "sceneSandbox": {
      "entry": "scene/index.html",
      "fpsCap": 30,
      "speed": 1.0,
      "intensity": 0.9,
      "pointer": true,
      "reducedMotion": "freeze"
    }
  }
}
```

### 5.2 编写 `scene/index.html`（使用内置只读 `window.BraidScene` 桥接）

Braid 会在注入 CSP 之后自动挂入只读对象 `window.BraidScene`（同时也直接派发标准 `message` 事件 `braid:scene:state` 与 `braid:scene:pointer`）：

```html
<!doctype html>
<html>
<body>
<canvas id="c" style="width:100%;height:100%;display:block"></canvas>
<script>
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
let state = { paused: false, speed: 1, fpsCap: 30, runningCount: 0, tokens: { accent: "#38bdf8" } };
let pointer = null;

let rafId = 0;
let last = performance.now();

function schedule() {
  if (!rafId && !state.paused) {
    rafId = requestAnimationFrame(loop);
  }
}

window.BraidScene.onState((next) => {
  state = next;
  canvas.width = Math.max(1, Math.round(next.viewport.width * next.viewport.dpr));
  canvas.height = Math.max(1, Math.round(next.viewport.height * next.viewport.dpr));
  if (state.paused && rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  } else {
    schedule();
  }
});
window.BraidScene.onPointer((pt) => { pointer = pt; });

function loop(now) {
  rafId = 0;
  if (state.paused) return;
  const interval = 1000 / Math.max(10, Math.min(60, state.fpsCap || 30));
  if (now - last >= interval) {
    last = now;
    const boost = 1 + Math.min(state.runningCount, 4) * 0.25;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = state.tokens.accent;
    // 在此绘制鱼群 / 粒子 / 着色器，可响应 pointer ({ x, y, still }) 与 boost
  }
  schedule();
}
schedule();
</script>
</body>
</html>
```

### 5.3 推送给沙箱的只读状态字段（零敏感信息）
- `theme`：`"dark" | "light"`
- `tokens`：`{ bgApp, bgPanel, textPrimary, accent, statusRunning, statusDone, statusApproval, statusError }`
- `speed`（`0.25..2.0`）、`intensity`（`0.1..1.0`）、`fpsCap`（`10..60`）
- `paused`（失焦或减弱动态时为 `true`，场景应停止重绘省电）、`reducedMotion`、`focused`
- `runningCount`：当前运行中/启动中的会话整数数量（不含任何路径、标题或用户内容）
- `pointer`：`{ x, y, still } | null`（`x/y` 归一化 `0..1`，静置 >1.15s 时 `still: true`，离开窗口时为 `null`）
- `viewport`：`{ width, height, dpr }`

### 5.4 安全边界（不可绕过）
- **零权限隔离**：固定以 `<iframe sandbox="allow-scripts">` 渲染（无 `allow-same-origin`、无弹窗、无表单、无顶层导航、无模态框、无 `localStorage`/`cookie`、无法访问宿主 DOM 或 Tauri IPC），且 `pointer-events: none` 不抢占点击与焦点。
- **禁网 CSP**：Braid 强制注入 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none'`，禁止外链请求、禁止 `eval()`、禁止 Web Worker、禁止嵌套 iframe。
- **安全模式**：启动时传入 `BRAID_SAFE_SKIN=1` 会完全禁载所有沙箱场景。
