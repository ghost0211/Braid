import type { SkinDetail, Task } from "@braid/protocol-ts";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { StatusIcon, TooltipProvider } from "../../components/ui";
import { useSkinsStore } from "../../stores/skins";
import { useTasksStore } from "../../stores/tasks";
import { TaskRow } from "../sidebar/TaskRow";
import {
  extractAssetUrlsFromCss,
  inspectCustomCssIssues,
  inspectEffectsCssIssues,
  parseSafeSvgElement,
  sanitizeAndRewriteCustomCss,
  sanitizeAndRewriteEffectsCss,
  sanitizeAndScopeSvgStyle,
} from "./contrast";
import { buildSkinSummary } from "./presets";
import {
  ACTIVE_SKIN_STYLE_ID,
  applySkinRuntime,
  skinAssetToObjectUrl,
  teardownSkinRuntime,
} from "./runtime";
import { SkinDynamicBackdrop } from "./SkinDynamicBackdrop";
import { SkinIcon } from "./SkinIcon";
import { SkinSandboxBackdrop } from "./SkinSandboxBackdrop";
import {
  buildSceneLayerKeyframes,
  computeLayerPlaybackRate,
  formatClipPolygon,
  resolveSceneLayerMotion,
  validateSceneLayersJson,
} from "./scene-layers";
import {
  buildHardenedSandboxSrcdoc,
  buildHardenedSandboxWrapperSrcdoc,
  inspectSceneHtmlIssues,
  normalizeSafeSceneHtmlPath,
  resolveSceneSandbox,
  SANDBOX_CSP,
} from "./scene-sandbox";

function sampleTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    workspaceId: "ws-1",
    title: "Test Session",
    provider: "codex",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "running",
    unread: false,
    cwd: "/tmp/ws-1",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    lastEventSeq: 0,
    lastActivity: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("Skin Decoupling Layer 1 (v1.63): effects.css, animated SVG, and full status icon slots", () => {
  beforeEach(() => {
    teardownSkinRuntime();
    useSkinsStore.setState({
      iconAssets: {},
      runningEffect: "spinner",
    });
  });

  afterEach(() => {
    cleanup();
    teardownSkinRuntime();
  });

  test("effects.css allowlist accepts real status animations and rejects layout/selector hijacking", () => {
    const validCss = `
.task-row-status-dot[data-kind="running"] > span {
  position: relative;
  width: 12px;
  height: 9px;
  background: var(--status-running);
  animation: fish-swim 1.6s ease-in-out infinite;
}
.task-row-status-dot[data-kind="running"] > span::before {
  content: "";
  position: absolute;
  inset: 0;
  background-image: url("asset://assets/icons/tail.png");
  pointer-events: none;
  z-index: 1;
}
@keyframes fish-swim {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-2px); }
}
@media (prefers-reduced-motion: reduce) {
  .task-row-status-dot[data-kind="running"] > span { animation: none; }
}
`;
    const available = new Set(["assets/icons/tail.png"]);
    expect(inspectEffectsCssIssues(validCss, available)).toEqual([]);
    const rewritten = sanitizeAndRewriteEffectsCss(validCss, (rel) =>
      rel === "assets/icons/tail.png" ? "blob:tail" : undefined,
    );
    expect(rewritten).toContain('url("blob:tail")');
    expect(rewritten).toContain("@keyframes fish-swim");

    const badSamples = [
      "body { opacity: 0.4; }",
      ".ui-dialog .ui-status { opacity: 0.1; }",
      ".task-row { display: none; }",
      ".task-row { position: fixed; top: 0; }",
      '.task-row::after { content: "Injected"; }',
      ".task-row { pointer-events: auto; }",
      ".task-row { z-index: 999; }",
      '@import url("https://evil.invalid/a.css");',
    ];
    for (const bad of badSamples) {
      expect(
        inspectEffectsCssIssues(bad, available).length,
        `expected issues for ${bad}`,
      ).toBeGreaterThan(0);
      expect(
        sanitizeAndRewriteEffectsCss(bad, () => "blob:x"),
        `expected rejection for ${bad}`,
      ).toBeNull();
    }
  });

  test("applySkinRuntime auto-applies effectsCss even when allowCustomCss is false, and blocks it in safeMode", async () => {
    const manifest = {
      schemaVersion: 1,
      id: "auto-fx-skin",
      name: "Auto FX",
      author: null,
      version: "1.0.0",
      description: null,
      tags: ["dark"],
      previewSwatches: ["#111316", "#1a1c20", "#eceef1", "#38bdf8"],
      variants: {
        dark: {
          "--bg-app": "#111316",
          "--bg-panel": "#1a1c20",
          "--text-primary": "#eceef1",
          "--accent": "#38bdf8",
        },
      },
      codeTheme: null,
      background: null,
      fonts: [],
      icons: {},
      iconStrokeWidth: null,
      customCssPath: "custom.css",
      effectsCssPath: "effects.css",
      effects: null,
    };
    const detail: SkinDetail = {
      summary: buildSkinSummary(manifest, {
        builtin: false,
        hasCustomCss: true,
        hasEffectsCss: true,
      }),
      manifest,
      customCss: ".shell-main { letter-spacing: 0.04em; }",
      effectsCss:
        '.task-row[data-status="running"] { box-shadow: 0 0 8px var(--accent); }',
      contrastWarnings: [],
      assetFiles: [],
    };

    // With allowCustomCss: false (default), effectsCss IS applied while customCss stays off!
    await applySkinRuntime(detail, {
      allowCustomCss: false,
      safeMode: false,
    });
    const styleText =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(styleText).toContain('.task-row[data-status="running"]');
    expect(styleText).not.toContain("letter-spacing: 0.04em");

    // In safeMode, effectsCss is also disabled.
    await applySkinRuntime(detail, {
      allowCustomCss: false,
      safeMode: true,
    });
    const safeStyleText =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(safeStyleText).not.toContain('.task-row[data-status="running"]');
  });

  test("parseSafeSvgElement preserves safe SMIL & CSS animations while stripping XSS vectors", () => {
    const svg = parseSafeSvgElement(`
      <svg viewBox="0 0 16 16">
        <style>
          .fin { transform-origin: right center; animation: wag 0.4s infinite alternate; }
          @keyframes wag { from { transform: rotate(-15deg); } to { transform: rotate(15deg); } }
        </style>
        <path id="p" d="M2 8 L14 8"/>
        <g class="fin">
          <circle cx="8" cy="8" r="4">
            <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="2s" repeatCount="indefinite" onbegin="alert(1)"/>
            <animate attributeName="href" to="javascript:alert(1)" dur="1s"/>
          </circle>
          <circle cx="0" cy="0" r="1">
            <animateMotion dur="2s" repeatCount="indefinite"><mpath href="#p"/></animateMotion>
          </circle>
        </g>
      </svg>
    `);
    expect(svg).not.toBeNull();
    const html = svg?.outerHTML ?? "";
    expect(html).toContain("animateTransform");
    expect(html).toContain("animateMotion");
    expect(html).toContain("@keyframes wag");
    expect(html).not.toContain("onbegin");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('attributeName="href"');

    // Layout-hijacking <style> inside SVG is stripped cleanly.
    const evilSvg = parseSafeSvgElement(
      '<svg viewBox="0 0 16 16"><style>.x { display: none; }</style><circle cx="8" cy="8" r="4"/></svg>',
    );
    expect(evilSvg?.querySelector("style")).toBeNull();
  });

  test("StatusIcon and TaskRow render all custom status icon slots and expose data-status hooks", () => {
    const fishSvg =
      '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"><animate attributeName="opacity" values="0.5;1;0.5" dur="1s" repeatCount="indefinite"/></circle></svg>';

    act(() => {
      useSkinsStore.setState({
        iconAssets: {
          statusRunning: { kind: "svg", markup: fishSvg, url: "blob:run" },
          statusApproval: { kind: "svg", markup: fishSvg, url: "blob:appr" },
          statusUnread: { kind: "svg", markup: fishSvg, url: "blob:unread" },
        },
      });
    });

    const { container } = render(
      <TooltipProvider delayDuration={0}>
        <StatusIcon status="awaitingApproval" />
        <StatusIcon status="idle" unread />
        <TaskRow
          task={sampleTask({ status: "running" })}
          selected={false}
          onSelect={() => {}}
        />
      </TooltipProvider>,
    );

    const approvalIcon = screen.getByRole("img", { name: "待审批" });
    expect(approvalIcon.getAttribute("data-custom-icon")).toBe("true");
    expect(approvalIcon.querySelector("svg animate")).not.toBeNull();

    const unreadIcon = screen.getByRole("img", { name: "未读完成" });
    expect(unreadIcon.getAttribute("data-custom-icon")).toBe("true");

    const taskRow = container.querySelector(".task-row");
    expect(taskRow?.getAttribute("data-status")).toBe("running");
    const statusDot = taskRow?.querySelector(".task-row-status-dot");
    expect(statusDot?.getAttribute("data-custom-icon")).toBe("true");
    expect(statusDot?.getAttribute("data-running-custom")).toBe("true");
    expect(statusDot?.querySelector("svg animate")).not.toBeNull();
  });
});

describe("Skin Decoupling Layer 2 (v1.64): declarative GPU sceneLayers DSL", () => {
  beforeEach(() => {
    teardownSkinRuntime();
    useSkinsStore.setState({
      backgroundMotion: null,
      sceneBackdrop: null,
      videoBackdrop: null,
      effectiveTheme: "dark",
    });
    useTasksStore.setState({ tasks: [] });
  });

  afterEach(() => {
    cleanup();
    teardownSkinRuntime();
    vi.restoreAllMocks();
  });

  test("scene-layers pure builders generate keyframes, clip polygons, playback rates, and Studio JSON diagnostics", () => {
    // 1. Static vs rotate (linear & gust), sway, bob, drift (with fade), orbit, pulse.
    expect(
      buildSceneLayerKeyframes(
        resolveSceneLayerMotion({ kind: "none" }),
        1000,
        500,
      ),
    ).toBeNull();

    const linearRot = buildSceneLayerKeyframes(
      resolveSceneLayerMotion({ kind: "rotate", restDeg: 35, amplitudeDeg: 0 }),
      1000,
      500,
    );
    expect(linearRot).toHaveLength(2);
    expect(linearRot?.[0].transform).toBe("rotate(35deg)");
    expect(linearRot?.[1].transform).toBe("rotate(395deg)");

    const gustRot = buildSceneLayerKeyframes(
      resolveSceneLayerMotion({
        kind: "rotate",
        restDeg: 35,
        amplitudeDeg: 1.2,
      }),
      1000,
      500,
    );
    expect(gustRot).toHaveLength(25);

    const driftFade = buildSceneLayerKeyframes(
      resolveSceneLayerMotion({
        kind: "drift",
        amplitudeX: 0.2,
        opacityMin: 0,
        opacityMax: 0.9,
      }),
      1000,
      500,
    );
    expect(driftFade).toHaveLength(4);
    expect(driftFade?.[0].opacity).toBe(0);
    expect(driftFade?.[1].opacity).toBe(0.9);

    const pulse = buildSceneLayerKeyframes(
      resolveSceneLayerMotion({
        kind: "pulse",
        scaleMin: 0.9,
        scaleMax: 1.1,
        opacityMin: 0.4,
        opacityMax: 1,
      }),
      1000,
      500,
    );
    expect(pulse).toHaveLength(17);

    // 2. Clip polygon formatting & running-task playback rate scaling (capped at 6x).
    expect(
      formatClipPolygon([
        [0.675, 0.382],
        [0.783, 0.227],
        [0.891, 0.377],
      ]),
    ).toBe("polygon(67.5% 38.2%, 78.3% 22.7%, 89.1% 37.7%)");
    expect(
      formatClipPolygon([
        [0.1, 0.2],
        [0.3, 0.4],
      ]),
    ).toBeUndefined();

    const motion = resolveSceneLayerMotion({
      kind: "rotate",
      runningSpeedMultiplier: 2.0,
      runningBoostPerTask: 0.5,
    });
    expect(computeLayerPlaybackRate(motion, 0)).toBe(1);
    expect(computeLayerPlaybackRate(motion, 1)).toBe(2);
    expect(computeLayerPlaybackRate(motion, 3)).toBe(3);
    expect(computeLayerPlaybackRate(motion, 20)).toBe(6);

    // 3. Studio JSON validator checks assets, syntax, and bounds.
    const assets = new Set(["assets/scene/sails.png"]);
    expect(
      validateSceneLayersJson(
        JSON.stringify([
          {
            id: "sails",
            asset: "assets/scene/sails.png",
            x: 0.78,
            y: 0.36,
            width: 0.42,
            motion: { kind: "rotate", periodMs: 20000 },
          },
        ]),
        assets,
      ).error,
    ).toBeNull();
    expect(
      validateSceneLayersJson(
        JSON.stringify([
          { asset: "assets/scene/missing.png", x: 0.5, y: 0.5, width: 0.2 },
        ]),
        assets,
      ).error,
    ).toContain("missing.png");
    expect(validateSceneLayersJson("{bad json", assets).error).not.toBeNull();
  });

  test("SkinDynamicBackdrop renders clipped & synced sceneLayers, speeds up with running tasks, and filters by theme", () => {
    const createdAnimations: Array<{
      startTime: number | null;
      playbackRate: number;
      pause: ReturnType<typeof vi.fn>;
      play: ReturnType<typeof vi.fn>;
      cancel: ReturnType<typeof vi.fn>;
      updatePlaybackRate: ReturnType<typeof vi.fn>;
    }> = [];

    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(() => {
      const anim = {
        startTime: null as number | null,
        playbackRate: 1,
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(),
        updatePlaybackRate: vi.fn((rate: number) => {
          anim.playbackRate = rate;
        }),
      };
      createdAnimations.push(anim);
      return anim as unknown as Animation;
    });

    try {
      act(() => {
        useSkinsStore.setState({
          effectiveTheme: "dark",
          sceneBackdrop: {
            effects: [],
            aspectRatio: 1.7768,
            fit: "cover",
            position: "center",
            imageUrl: null,
            layers: [
              {
                key: "shadow-0",
                id: "shadow",
                asset: "assets/scene/sails.png",
                assetUrl: "blob:sails",
                x: 0.809,
                y: 0.394,
                width: 0.442,
                height: null,
                originX: 0.5,
                originY: 0.5,
                opacity: 0.45,
                blendMode: "multiply",
                blurPx: 3,
                zIndex: 1,
                clipPolygon: [
                  [0.675, 0.382],
                  [0.783, 0.227],
                  [0.891, 0.377],
                ],
                theme: null,
                motion: resolveSceneLayerMotion({
                  kind: "rotate",
                  periodMs: 20_000,
                  restDeg: 35,
                  amplitudeDeg: 1.2,
                  runningSpeedMultiplier: 2.0,
                  runningBoostPerTask: 0.4,
                  syncGroup: "sails-group",
                }),
              },
              {
                key: "sails-1",
                id: "sails",
                asset: "assets/scene/sails.png",
                assetUrl: "blob:sails",
                x: 0.7835,
                y: 0.3666,
                width: 0.4187,
                height: null,
                originX: 0.5,
                originY: 0.5,
                opacity: 1,
                blendMode: "normal",
                blurPx: 0,
                zIndex: 2,
                clipPolygon: [],
                theme: null,
                motion: resolveSceneLayerMotion({
                  kind: "rotate",
                  periodMs: 20_000,
                  restDeg: 35,
                  amplitudeDeg: 1.2,
                  runningSpeedMultiplier: 2.0,
                  runningBoostPerTask: 0.4,
                  syncGroup: "sails-group",
                }),
              },
              {
                key: "lantern-2",
                id: "lantern",
                asset: "assets/scene/lantern.svg",
                assetUrl: "blob:lantern",
                x: 0.2,
                y: 0.15,
                width: 0.08,
                height: null,
                originX: 0.5,
                originY: 0,
                opacity: 1,
                blendMode: "normal",
                blurPx: 0,
                zIndex: 3,
                clipPolygon: [],
                theme: "dark",
                motion: resolveSceneLayerMotion({
                  kind: "sway",
                  periodMs: 4200,
                  amplitudeDeg: 8,
                  reducedMotion: "hide",
                }),
              },
            ],
          },
        });
      });

      const { container } = render(<SkinDynamicBackdrop />);

      // 3 layers rendered; shadow has clip wrapper carrying both clip-path and mix-blend-mode.
      const layers = container.querySelectorAll(
        '[data-testid="skin-scene-layer"]',
      );
      expect(layers).toHaveLength(3);
      const clip = container.querySelector(
        '[data-testid="skin-scene-layer-clip"]',
      ) as HTMLElement | null;
      expect(clip).not.toBeNull();
      expect(clip?.style.clipPath).toContain("polygon(67.5% 38.2%");
      expect(clip?.style.mixBlendMode).toBe("multiply");

      // All 3 animated layers started WAAPI animations at playbackRate 1 (0 running tasks).
      expect(createdAnimations).toHaveLength(3);
      expect(createdAnimations[0].playbackRate).toBe(1);
      expect(createdAnimations[1].playbackRate).toBe(1);

      // Starting 2 running tasks dynamically speeds up the sails & shadow to 2.0 + 0.4 = 2.4x!
      act(() => {
        useTasksStore.setState({
          tasks: [
            sampleTask({ id: "t1", status: "running" }),
            sampleTask({ id: "t2", status: "starting" }),
          ],
        });
      });
      expect(createdAnimations[0].updatePlaybackRate).toHaveBeenCalledWith(2.4);
      expect(createdAnimations[1].updatePlaybackRate).toHaveBeenCalledWith(2.4);

      // Switching to light theme hides the dark-only lantern layer cleanly.
      act(() => {
        useSkinsStore.setState({ effectiveTheme: "light" });
      });
      expect(
        container.querySelectorAll('[data-testid="skin-scene-layer"]'),
      ).toHaveLength(2);
    } finally {
      HTMLElement.prototype.animate = origAnimate;
    }
  });
});

describe("Skin Decoupling Layer 3 (v1.65): zero-privilege sandboxed iframe procedural scene", () => {
  beforeEach(() => {
    teardownSkinRuntime();
    useSkinsStore.setState({
      backgroundMotion: null,
      sceneBackdrop: null,
      sceneSandbox: null,
      videoBackdrop: null,
      effectiveTheme: "dark",
    });
    useTasksStore.setState({ tasks: [] });
  });

  afterEach(() => {
    cleanup();
    teardownSkinRuntime();
    vi.restoreAllMocks();
  });

  test("scene-sandbox validator blocks escape/exfiltration and injects un-bypassable CSP & BraidScene bridge", () => {
    const validHtml =
      '<!doctype html><html><head><title>Reef</title></head><body><canvas id="c"></canvas><script>window.BraidScene.onState(()=>{});</script></body></html>';
    expect(inspectSceneHtmlIssues(validHtml)).toEqual([]);

    const srcdoc = buildHardenedSandboxSrcdoc(validHtml);
    expect(srcdoc).not.toBeNull();
    expect(srcdoc).toContain(`content="${SANDBOX_CSP}"`);
    expect(srcdoc).toContain("BraidScene");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).not.toContain("unsafe-eval");

    for (const bad of [
      '<base href="https://evil.invalid/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.invalid">',
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<iframe srcdoc="<script>1</script>"></iframe>',
      '<script src="https://evil.invalid/a.js"></script>',
      '<img src="https://evil.invalid/track.png">',
      '<style>@import url("https://evil.invalid/a.css");</style>',
      "<script>window.__TAURI__.invoke('x')</script>",
      "<script>parent.document.body.innerHTML = ''</script>",
    ]) {
      expect(
        inspectSceneHtmlIssues(bad).length,
        `expected issues for ${bad}`,
      ).toBeGreaterThan(0);
      expect(buildHardenedSandboxSrcdoc(bad)).toBeNull();
    }

    // Safe mode disables sandbox resolution completely.
    expect(
      resolveSceneSandbox(
        { entry: "scene/index.html", pointer: true, reducedMotion: "freeze" },
        validHtml,
        true,
      ),
    ).toBeNull();
  });

  test("SkinDynamicBackdrop mounts zero-privilege sandbox iframe and pushes read-only state & runningCount", () => {
    const html =
      '<canvas id="reef"></canvas><script>window.BraidScene.onState(()=>{});</script>';
    const resolved = resolveSceneSandbox(
      {
        entry: "scene/index.html",
        fpsCap: 30,
        speed: 1.25,
        intensity: 0.81,
        pointer: true,
        reducedMotion: "freeze",
      },
      html,
      false,
    );
    expect(resolved).not.toBeNull();

    act(() => {
      useSkinsStore.setState({
        effectiveTheme: "dark",
        sceneSandbox: resolved,
      });
    });

    const { container } = render(<SkinDynamicBackdrop />);
    const iframe = container.querySelector(
      '[data-testid="skin-scene-sandbox"]',
    ) as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    // Strictly allow-scripts ONLY — never allow-same-origin, forms, popups, or top-navigation.
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe?.getAttribute("tabindex")).toBe("-1");
    expect(iframe?.getAttribute("aria-hidden")).toBe("true");
    expect(iframe?.getAttribute("srcdoc")).toContain("default-src 'none'");

    // Attach a mock contentWindow.postMessage spy and verify readiness handshake + runningCount updates.
    const postMessageSpy = vi.fn();
    const fakeWin = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWin,
      configurable: true,
    });

    // Unrelated origin/source ready message is ignored; only our own opaque-origin ("null") iframe triggers pushState.
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "braid:scene:ready" },
        source: window,
        origin: "null",
      }),
    );
    expect(postMessageSpy).not.toHaveBeenCalled();

    // Even if source matches, a non-opaque origin (e.g. navigated remote page) MUST be rejected (B11).
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "braid:scene:ready" },
        source: fakeWin,
        origin: "https://evil.invalid",
      }),
    );
    expect(postMessageSpy).not.toHaveBeenCalled();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "braid:scene:ready" },
        source: fakeWin,
        origin: "null",
      }),
    );
    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    const firstMsg = postMessageSpy.mock.calls[0][0];
    expect(firstMsg.type).toBe("braid:scene:state");
    expect(firstMsg.theme).toBe("dark");
    expect(firstMsg.speed).toBe(1.25);
    expect(firstMsg.fpsCap).toBe(30);
    expect(firstMsg.runningCount).toBe(0);
    expect(firstMsg.tokens).toHaveProperty("accent");

    // Starting a running session pushes updated integer runningCount (zero task titles/paths!).
    act(() => {
      useTasksStore.setState({
        tasks: [
          sampleTask({ id: "t1", title: "Secret Repo", status: "running" }),
        ],
      });
    });
    const lastCall = postMessageSpy.mock.calls.at(-1)?.[0];
    expect(lastCall.runningCount).toBe(1);
    expect(JSON.stringify(lastCall)).not.toContain("Secret Repo");

    // Inline pointerEvents="none" cannot be overridden by custom CSS, and a second `load`
    // (unexpected self-navigation) immediately unmounts the sandbox frame (B11).
    expect(iframe?.style.pointerEvents).toBe("none");
    act(() => {
      iframe?.dispatchEvent(new Event("load"));
    });
    expect(
      container.querySelector('[data-testid="skin-scene-sandbox"]'),
    ).not.toBeNull();
    act(() => {
      iframe?.dispatchEvent(new Event("load"));
    });
    expect(
      container.querySelector('[data-testid="skin-scene-sandbox"]'),
    ).toBeNull();
  });

  test("a hidden scene resumes with a fresh single-load guard", () => {
    const scene = (reducedMotion: boolean) => (
      <SkinSandboxBackdrop
        sandbox={{
          entry: "scene/index.html",
          html: "<canvas></canvas>",
          fpsCap: 30,
          speed: 1,
          intensity: 1,
          pointer: false,
          reducedMotion: "hide",
        }}
        skinId="test-scene"
        effectiveTheme="dark"
        paused={reducedMotion}
        reducedMotion={reducedMotion}
        focused
        runningTaskCount={0}
        viewportWidth={1280}
        viewportHeight={720}
      />
    );
    const { rerender } = render(scene(false));
    const frame = () => screen.queryByTestId("skin-scene-sandbox");
    const first = frame();
    act(() => {
      first?.dispatchEvent(new Event("load"));
    });
    rerender(scene(true));
    expect(frame()).toBeNull();

    rerender(scene(false));
    const resumed = frame();
    expect(resumed).not.toBeNull();
    expect(resumed).not.toBe(first);
    act(() => {
      resumed?.dispatchEvent(new Event("load"));
    });
    expect(frame()).toBe(resumed);
    act(() => {
      resumed?.dispatchEvent(new Event("load"));
    });
    expect(frame()).toBeNull();
  });

  test("security regressions: B6/B7/B8/I10/I11 CSS/SVG adversarial payloads, scoped SVG IDs, and spaces in asset paths", () => {
    const available = new Set(["assets/my icons/鱼 tail.png"]);
    // Quoted asset paths with spaces and CJK work end-to-end (I10).
    const spacedCss =
      '.task-row-status-dot > span { background-image: url("asset://assets/my icons/鱼 tail.png"); }';
    expect(extractAssetUrlsFromCss(spacedCss)).toEqual([
      "assets/my icons/鱼 tail.png",
    ]);
    expect(inspectEffectsCssIssues(spacedCss, available)).toEqual([]);
    expect(
      sanitizeAndRewriteEffectsCss(spacedCss, (rel) =>
        rel === "assets/my icons/鱼 tail.png" ? "blob:spaced" : undefined,
      ),
    ).toContain('url("blob:spaced")');

    // B6 + B7 adversarial selector, token override, CRLF escape, nesting, and image-set payloads MUST fail.
    for (const bad of [
      ":not(.ui-status) { opacity: 0 !important; pointer-events: none !important; }",
      ":is(.ui-status, button, div) { opacity: 0; }",
      ".app-rail ~ div { opacity: 0; }",
      ":root:has(.app-rail) { --bg-app: #f00; }",
      '.task-row[title^="Secret"] { opacity: 0.5; }',
      ".task-row { --bg-app: #f00; }",
      ".task-row { color: red; & { position: fixed; z-index: 99999; } }",
      '.task-row { background-image: u\\72\r\nl("h\\74\r\ntps://evil.invalid/a"); }',
      '.task-row { background-image: image-set("//evil.invalid/a.png" 1x); }',
    ]) {
      expect(
        inspectEffectsCssIssues(bad, available).length,
        `expected effects.css issues for ${bad}`,
      ).toBeGreaterThan(0);
      expect(
        sanitizeAndRewriteEffectsCss(bad, () => "blob:x"),
        `expected effects.css rejection for ${bad}`,
      ).toBeNull();
    }

    // custom.css also blocks CRLF hex-escaped url(), string continuation `\\\n`, and image-set().
    for (const badCustom of [
      '.a { background-image: u\\72\r\nl("h\\74\r\ntps://evil.invalid/a"); }',
      '.a { background-image: url("https:\\\n//evil.invalid/a"); }',
      '.a { background-image: image-set("//evil.invalid/a.png" 1x); }',
      '.a { background-image: \\75rl("/local"); }',
    ]) {
      expect(
        inspectCustomCssIssues(badCustom, available).length,
        `expected custom.css issues for ${badCustom}`,
      ).toBeGreaterThan(0);
      expect(
        sanitizeAndRewriteCustomCss(badCustom, () => "blob:x"),
        `expected custom.css rejection for ${badCustom}`,
      ).toBeNull();
    }

    // B8 + I11: SVG inline <style> rejects quoted `/*...*/` breakout & global HTML selectors,
    // strips `style="position:fixed"` and `<animateColor>`, and scopes IDs/CSS per instance.
    expect(
      sanitizeAndScopeSvgStyle(
        '.a{--x:"/*";} body{opacity:0;} .b{--y:"*/";}',
        'svg[data-svg-scope="s1"]',
      ),
    ).toBeNull();
    expect(
      sanitizeAndScopeSvgStyle(
        "button { opacity: 0; }",
        'svg[data-svg-scope="s1"]',
      ),
    ).toBeNull();

    const evilInlineSvg = parseSafeSvgElement(
      '<svg viewBox="0 0 16 16" style="position:fixed;inset:0;z-index:99999"><circle cx="8" cy="8" r="4"><animateColor attributeName="fill" from="red" to="blue" dur="1s"/></circle></svg>',
      "scope-test",
    );
    expect(evilInlineSvg?.getAttribute("style")).toBeNull();
    expect(evilInlineSvg?.querySelector("animateColor")).toBeNull();

    const animatedSvg =
      '<svg viewBox="0 0 16 16"><defs><linearGradient id="g1"><stop offset="0%"/></linearGradient></defs><style>.fin{animation:wag 1s infinite}@keyframes wag{from{opacity:0.5}to{opacity:1}}</style><circle class="fin" cx="8" cy="8" r="4" fill="url(#g1)"/></svg>';
    act(() => {
      useSkinsStore.setState({
        iconAssets: {
          statusRunning: { kind: "svg", markup: animatedSvg, url: "blob:s1" },
          statusApproval: { kind: "svg", markup: animatedSvg, url: "blob:s2" },
        },
      });
    });
    const { container: iconContainer } = render(
      <>
        <SkinIcon slot="statusRunning" size={14} />
        <SkinIcon slot="statusApproval" size={14} />
      </>,
    );
    const svgs = iconContainer.querySelectorAll("svg");
    expect(svgs).toHaveLength(2);
    const scope0 = svgs[0].getAttribute("data-svg-scope");
    const scope1 = svgs[1].getAttribute("data-svg-scope");
    expect(scope0).toBeTruthy();
    expect(scope1).toBeTruthy();
    expect(scope0).not.toBe(scope1);
    // Gradient IDs and <style> selectors are uniquely scoped per mounted instance (B8 + I11).
    expect(svgs[0].querySelector("linearGradient")?.id).toBe(`${scope0}__g1`);
    expect(svgs[1].querySelector("linearGradient")?.id).toBe(`${scope1}__g1`);
    expect(svgs[0].querySelector("circle")?.getAttribute("fill")).toBe(
      `url(#${scope0}__g1)`,
    );
    expect(svgs[0].querySelector("style")?.textContent).toContain(
      `svg[data-svg-scope="${scope0}"] .fin`,
    );
  });

  test("security regressions: B9/I13/I14 sceneLayers DOM stacking without inline zIndex, opacity separation, and strict JSON validation", () => {
    const assets = new Set(["assets/a.png", "assets/b.png"]);
    // I13: rejects out-of-range fields and Rust-incompatible `null` on non-Option fields.
    expect(
      validateSceneLayersJson(
        JSON.stringify([
          {
            asset: "assets/a.png",
            x: 0.5,
            y: 0.5,
            width: 0.2,
            blendMode: null,
          },
        ]),
        assets,
      ).error,
    ).toBeTruthy();
    expect(
      validateSceneLayersJson(
        JSON.stringify([
          { asset: "assets/a.png", x: 0.5, y: 0.5, width: 0.2, zIndex: 99 },
        ]),
        assets,
      ).error,
    ).toBeTruthy();
    expect(
      validateSceneLayersJson(
        JSON.stringify([
          {
            asset: "assets/a.png",
            x: 0.5,
            y: 0.5,
            width: 0.2,
            motion: { kind: "pulse", scaleMin: 2, scaleMax: 1 },
          },
        ]),
        assets,
      ).error,
    ).toBeTruthy();

    // B9 + I14: high zIndex layers sort strictly by DOM order with ZERO inline `zIndex`,
    // carry `.skin-scene-layer`, and keep base `opacity` on anchor instead of mover.
    const animateSpy = vi.fn(() => ({
      cancel: vi.fn(),
      pause: vi.fn(),
      play: vi.fn(),
      updatePlaybackRate: vi.fn(),
      playbackRate: 1,
      startTime: 0,
      currentTime: 250,
    }));
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animateSpy as unknown as typeof origAnimate;
    try {
      act(() => {
        useSkinsStore.setState({
          effectiveTheme: "dark",
          sceneBackdrop: {
            effects: [],
            aspectRatio: 16 / 9,
            fit: "cover",
            position: "center",
            imageUrl: null,
            layers: [
              {
                key: "top-0",
                id: "top",
                asset: "assets/b.png",
                assetUrl: "blob:b",
                x: 0.5,
                y: 0.5,
                width: 0.2,
                height: null,
                originX: 0.5,
                originY: 0.5,
                opacity: 0.5,
                blendMode: "normal",
                blurPx: 0,
                zIndex: 15,
                clipPolygon: [],
                theme: null,
                motion: resolveSceneLayerMotion({
                  kind: "pulse",
                  periodMs: 2000,
                }),
              },
              {
                key: "back-1",
                id: "back",
                asset: "assets/a.png",
                assetUrl: "blob:a",
                x: 0.5,
                y: 0.5,
                width: 0.2,
                height: null,
                originX: 0.5,
                originY: 0.5,
                opacity: 0.8,
                blendMode: "normal",
                blurPx: 0,
                zIndex: -2,
                clipPolygon: [],
                theme: null,
                motion: resolveSceneLayerMotion({
                  kind: "rotate",
                  periodMs: 4000,
                }),
              },
            ],
          },
        });
      });

      const { container } = render(<SkinDynamicBackdrop />);
      const rendered = container.querySelectorAll<HTMLElement>(
        '[data-testid="skin-scene-layer"]',
      );
      expect(rendered).toHaveLength(2);
      expect(rendered[0].getAttribute("data-layer-id")).toBe("back");
      expect(rendered[1].getAttribute("data-layer-id")).toBe("top");
      expect(rendered[0].classList.contains("skin-scene-layer")).toBe(true);
      expect(rendered[0].style.zIndex).toBe("");
      expect(rendered[1].style.zIndex).toBe("");
      expect(rendered[1].style.opacity).toBe("0.5");
      expect(
        (rendered[1].querySelector(".skin-scene-layer-mover") as HTMLElement)
          .style.opacity,
      ).toBe("");
    } finally {
      HTMLElement.prototype.animate = origAnimate;
    }
  });

  test("security regressions: B10/B11/I17 byte-0 CSP injection, wrapper frame-src, JS `< frame` non-false-positive, and Windows reserved filenames", () => {
    // B10: comments, RCDATA, leading <script>, and UTF-8 BOM can never bypass CSP prelude.
    for (const tricky of [
      "\uFEFF<!-- <head> --><script>const a = 1;</script>",
      "<title><head></title><script>const a = 1;</script>",
      "<script>const a = 1;</script><head></head>",
    ]) {
      const srcdoc = buildHardenedSandboxSrcdoc(tricky);
      expect(srcdoc).not.toBeNull();
      expect(
        srcdoc?.startsWith(
          '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"',
        ),
      ).toBe(true);
      expect(srcdoc?.indexOf(`content="${SANDBOX_CSP}"`)).toBeLessThan(
        srcdoc?.indexOf("<script>const a = 1;") ?? 0,
      );
    }

    // B11: outer wrapper enforces `frame-src 'self' about:` so inner self-navigation is blocked.
    const wrapper = buildHardenedSandboxWrapperSrcdoc("<canvas></canvas>");
    expect(wrapper).toContain("frame-src 'self' about:");

    // I17: legitimate JS `if (i < frame )` and `// comment` are NOT falsely rejected,
    // while `<img/src="https://...">`, entity-obfuscated `<meta http-equiv>`, and `CON.html` ARE rejected.
    expect(
      inspectSceneHtmlIssues(
        "<canvas></canvas><script>let frame = 10;\n// comment https://example.com\nfor (let i = 0; i < frame; i++) {}</script>",
      ),
    ).toEqual([]);
    expect(
      inspectSceneHtmlIssues('<img/src="https://evil.invalid/a.png">').length,
    ).toBeGreaterThan(0);
    expect(
      inspectSceneHtmlIssues(
        '<meta name=">" http-equiv="&#114;efresh" content="0;url=https://evil.invalid">',
      ).length,
    ).toBeGreaterThan(0);
    expect(normalizeSafeSceneHtmlPath("scene/CON.html")).toBeNull();
    expect(normalizeSafeSceneHtmlPath("scene/nul.html")).toBeNull();
    expect(normalizeSafeSceneHtmlPath("scene/_hidden.html")).toBeNull();
  });

  test("I17: BRAID_SAFE_SKIN=1 safeMode remains enforced across selectSkin", async () => {
    const { api } = await import("../../lib/ipc");
    vi.spyOn(api, "skinSettingsGet").mockResolvedValueOnce({
      activeSkinId: "catppuccin",
      allowCustomCss: true,
      registryUrls: [],
      safeMode: true,
    });
    vi.spyOn(api, "skinSettingsSet").mockResolvedValueOnce({
      activeSkinId: "nord",
      allowCustomCss: true,
      registryUrls: [],
      safeMode: true,
    });

    await act(async () => {
      await useSkinsStore.getState().load();
    });
    expect(useSkinsStore.getState().settings.safeMode).toBe(true);
    expect(useSkinsStore.getState().sceneSandbox).toBeNull();

    await act(async () => {
      await useSkinsStore.getState().selectSkin("nord");
    });
    expect(useSkinsStore.getState().settings.safeMode).toBe(true);
    expect(document.documentElement.dataset.skin).toBe("default");
    expect(useSkinsStore.getState().sceneSandbox).toBeNull();
  });

  test("SVG Layer 2 Blob URLs preserve or restore root xmlns='http://www.w3.org/2000/svg' for <img src={blobUrl}>", async () => {
    const capturedBlobs: Array<{ url: string; blob: Blob }> = [];
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
      seq += 1;
      const url = `blob:svg-xmlns-test/${seq}`;
      if (obj instanceof Blob) {
        capturedBlobs.push({ url, blob: obj });
      }
      return url;
    });
    URL.revokeObjectURL = vi.fn();

    const readBlobText = (blob: Blob): Promise<string> =>
      typeof blob.text === "function"
        ? blob.text()
        : new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(blob);
          });

    try {
      // 1. Legacy Rust-sanitized SVG missing `xmlns` gets `xmlns="http://www.w3.org/2000/svg"` injected.
      const legacySvg =
        '<svg viewBox="0 0 64 64"><defs><linearGradient id="g"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/></svg>';
      const legacyUrl = skinAssetToObjectUrl({
        relativePath: "assets/scene/lantern.svg",
        mimeType: "image/svg+xml",
        size: legacySvg.length,
        dataBase64: btoa(legacySvg),
      });
      const legacyBlob = capturedBlobs.find(
        (entry) => entry.url === legacyUrl,
      )?.blob;
      expect(legacyBlob).toBeDefined();
      expect(legacyBlob?.type).toBe("image/svg+xml");
      const legacyText = await readBlobText(legacyBlob as Blob);
      expect(legacyText).toContain('xmlns="http://www.w3.org/2000/svg"');
      const legacyDoc = new DOMParser().parseFromString(
        legacyText,
        "image/svg+xml",
      );
      expect(legacyDoc.querySelector("parsererror")).toBeNull();
      expect(legacyDoc.documentElement.namespaceURI).toBe(
        "http://www.w3.org/2000/svg",
      );

      // 2. Newly installed SVG already carrying `xmlns` is preserved verbatim without duplication.
      const modernSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><clipPath id="c"><circle cx="16" cy="16" r="10"/></clipPath></svg>';
      const modernUrl = skinAssetToObjectUrl({
        relativePath: "assets/scene/gear.svg",
        mimeType: "image/svg+xml",
        size: modernSvg.length,
        dataBase64: btoa(modernSvg),
      });
      const modernBlob = capturedBlobs.find(
        (entry) => entry.url === modernUrl,
      )?.blob;
      const modernText = await readBlobText(modernBlob as Blob);
      expect(modernText).toBe(modernSvg);
      expect(modernText.match(/xmlns=/g)).toHaveLength(1);

      // 3. End-to-end applySkinRuntime for a Layer 2 sceneLayers SVG asset produces a valid xmlns Blob URL.
      const { api } = await import("../../lib/ipc");
      const readSpy = vi.spyOn(api, "skinReadAsset").mockResolvedValueOnce({
        relativePath: "assets/scene/windmill-vane.svg",
        mimeType: "image/svg+xml",
        size: legacySvg.length,
        dataBase64: btoa(legacySvg),
      });
      const manifest = {
        schemaVersion: 1,
        id: "svg-layer2-xmlns-skin",
        name: "SVG Layer2",
        author: null,
        version: "1.0.0",
        description: null,
        tags: ["dark"],
        previewSwatches: ["#111316", "#1a1c20", "#eceef1", "#38bdf8"],
        variants: {
          dark: {
            "--bg-app": "#111316",
            "--bg-panel": "#1a1c20",
            "--text-primary": "#eceef1",
            "--accent": "#38bdf8",
          },
        },
        codeTheme: null,
        background: {
          sceneAspectRatio: 16 / 9,
          sceneLayers: [
            {
              id: "vane",
              asset: "assets/scene/windmill-vane.svg",
              x: 0.5,
              y: 0.5,
              width: 0.2,
              motion: { kind: "rotate" as const, periodMs: 8000 },
            },
          ],
        },
        fonts: [],
        icons: {},
        iconStrokeWidth: null,
        customCssPath: null,
        effectsCssPath: null,
        effects: null,
      };
      const detail: SkinDetail = {
        summary: buildSkinSummary(manifest, {
          builtin: false,
          hasCustomCss: false,
        }),
        manifest,
        customCss: null,
        effectsCss: null,
        contrastWarnings: [],
        assetFiles: ["assets/scene/windmill-vane.svg"],
      };

      const applied = await applySkinRuntime(detail, {
        allowCustomCss: false,
        safeMode: false,
      });
      expect(readSpy).toHaveBeenCalledWith(
        "svg-layer2-xmlns-skin",
        "assets/scene/windmill-vane.svg",
      );
      const layerUrl = applied?.sceneBackdrop?.layers[0]?.assetUrl;
      expect(layerUrl).toMatch(/^blob:svg-xmlns-test\//);
      const layerBlob = capturedBlobs.find(
        (entry) => entry.url === layerUrl,
      )?.blob;
      expect(layerBlob).toBeDefined();
      const layerText = await readBlobText(layerBlob as Blob);
      expect(layerText).toContain('xmlns="http://www.w3.org/2000/svg"');
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
