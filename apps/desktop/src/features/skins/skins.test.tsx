import type { SaveCustomSkinInput } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Settings as SettingsIcon } from "lucide-react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AppShell } from "../../app/AppShell";
import { Titlebar } from "../../app/Titlebar";
import { resolveShikiThemeId } from "../../components/markdown/highlight";
import {
  ProviderDot,
  StatusIcon,
  ToastViewport,
  TooltipProvider,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import {
  getSkinDisplayOverride,
  resetSkinDisplayOverridesForTests,
} from "../../stores/skin-overrides";
import { resetSkinUserTagsForTests } from "../../stores/skin-tags";
import { bindSkins, useSkinsStore } from "../../stores/skins";
import { AppearanceSection } from "../settings/AppearanceSection";
import { ProjectFolderIcon } from "../sidebar/FolderIcons";
import { readTerminalTheme } from "../terminal/xterm";
import {
  ACTIVE_SKIN_STYLE_ID,
  applySkinPreview,
  computeCoverLayout,
  computeSkinContrastWarnings,
  getActiveSkinBlobCount,
  parseBackgroundPosition,
  parseSafeSvgElement,
  SkinDynamicBackdrop,
  SkinIcon,
  SkinsSection,
  sanitizeAndRewriteCustomCss,
} from "./index";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const WOFF2_BASE64 = btoa("wOF2\x00\x01\x00\x00");
const WEBM_BASE64 = btoa(
  "\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm",
);

function makeRichSkinInput(
  id: string,
  overrides: Partial<SaveCustomSkinInput> = {},
): SaveCustomSkinInput {
  return {
    manifest: {
      schemaVersion: 1,
      id,
      name: `Rich Skin ${id}`,
      author: "Tester",
      version: "1.0.0",
      description: "Full-featured test skin",
      tags: ["custom", "glass"],
      previewSwatches: ["#0c101a", "#141a29", "#eef2ff", "#38bdf8"],
      variants: {
        dark: {
          "--bg-app": "#0c101a",
          "--bg-panel": "#141a29",
          "--text-primary": "#eef2ff",
          "--accent": "#38bdf8",
          "--text-on-accent": "#0c101a",
          "--font-mono": '"Test Mono", monospace',
        },
      },
      codeTheme: { dark: "dracula" },
      background: {
        app: {
          asset: "assets/bg/wall.png",
          fit: "cover",
          position: "center",
          opacity: 0.4,
          blurPx: 4,
          scrimOpacity: 0.5,
        },
        sidebar: {
          asset: "assets/bg/wall.png",
          fit: "tile",
          opacity: 0.25,
          blurPx: 0,
          scrimOpacity: 0.6,
        },
        conversation: null,
        panelOpacity: 0.82,
        panelBlurPx: 10,
      },
      fonts: [
        {
          family: "Test Mono",
          src: "assets/fonts/test.woff2",
          weight: "400 700",
          style: "normal",
        },
      ],
      icons: {
        navSettings: "assets/icons/settings.svg",
        providerCodex: "assets/icons/codex.png",
      },
      iconStrokeWidth: 1.5,
      customCssPath: "custom.css",
    },
    customCss:
      '.app-shell { outline: 1px solid var(--accent); background-image: url("asset://assets/bg/wall.png"); }',
    assets: [
      { relativePath: "assets/bg/wall.png", dataBase64: PNG_BASE64 },
      { relativePath: "assets/fonts/test.woff2", dataBase64: WOFF2_BASE64 },
      {
        relativePath: "assets/icons/settings.svg",
        dataBase64: btoa(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><script>alert(2)</script><foreignObject><div>bad</div></foreignObject><path d="M4 12h16" stroke="currentColor"/></svg>',
        ),
      },
      { relativePath: "assets/icons/codex.png", dataBase64: PNG_BASE64 },
    ],
    preserveExistingAssets: false,
    ...overrides,
  };
}

describe("WP-121 Skin engine runtime, icons, security, and Appearance UI", () => {
  let unbindAppearance: (() => void) | undefined;
  let unbindSkins: (() => void) | undefined;
  let blobCounter = 0;
  let createObjectURLSpy: ReturnType<typeof vi.fn>;
  let revokeObjectURLSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    localStorage.clear();
    resetSkinUserTagsForTests();
    resetSkinDisplayOverridesForTests();
    blobCounter = 0;
    createObjectURLSpy = vi.fn(() => {
      blobCounter += 1;
      return `blob:braid-test/${blobCounter}`;
    });
    revokeObjectURLSpy = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectURLSpy,
      revokeObjectURL: revokeObjectURLSpy,
    });

    await useSettingsStore.getState().save({
      theme: "dark",
      locale: "zh-CN",
    });
    useSkinsStore.getState().reset();
    await api.skinSettingsSet({
      activeSkinId: "default",
      allowCustomCss: false,
      registryUrls: [],
      safeMode: false,
    });
    // Remove any non-builtin skins left over in shared mockApi singleton.
    for (const skin of await api.skinList()) {
      if (!skin.builtin) {
        await api.skinDelete(skin.id);
      }
    }

    unbindAppearance = bindAppearance();
    unbindSkins = bindSkins();
    await useSkinsStore.getState().load();
  });

  afterEach(async () => {
    unbindSkins?.();
    unbindSkins = undefined;
    unbindAppearance?.();
    unbindAppearance = undefined;
    useSkinsStore.getState().reset();
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("dual-polarity presets follow dark/light theme orthogonally while single-polarity skins lock data-theme", async () => {
    // 1. Switch to dual-polarity Catppuccin in dark mode.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("catppuccin");
    });

    const styleEl = document.getElementById(ACTIVE_SKIN_STYLE_ID);
    expect(styleEl?.textContent).toContain("--bg-app: #11111b;");
    expect(document.documentElement.dataset.skin).toBe("catppuccin");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.skinCodeTheme).toBe(
      "catppuccin-mocha",
    );
    expect(document.documentElement.dataset.skinLockedTheme).toBeUndefined();

    // 2. Toggle Braid theme to light -> Catppuccin automatically switches to Latte tokens + Shiki theme!
    await act(async () => {
      await useSettingsStore.getState().setTheme("light");
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--bg-app: #eff1f5;");
    expect(document.documentElement.dataset.skinCodeTheme).toBe(
      "catppuccin-latte",
    );

    // 3. Install & activate a dark-only single-polarity skin while user preference is light -> locks dark!
    await act(async () => {
      await useSkinsStore.getState().installFromJson(
        JSON.stringify({
          schemaVersion: 1,
          id: "obsidian-only",
          name: "Obsidian Only",
          variants: {
            dark: {
              "--bg-app": "#090b10",
              "--bg-panel": "#10141f",
              "--text-primary": "#f1f5f9",
            },
          },
          codeTheme: { dark: "tokyo-night" },
        }),
      );
      await useSkinsStore.getState().selectSkin("obsidian-only");
    });

    expect(document.documentElement.dataset.skin).toBe("obsidian-only");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.skinLockedTheme).toBe("dark");
    expect(document.documentElement.dataset.skinCodeTheme).toBe("tokyo-night");

    // 4. Restoring default releases the polarity lock and restores user's light preference.
    await act(async () => {
      await useSkinsStore.getState().restoreDefault();
    });
    expect(document.documentElement.dataset.skin).toBe("default");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.skinLockedTheme).toBeUndefined();
    expect(document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent).toBe("");
  });

  test("injects backgrounds, glassmorphism, @font-face, controlled custom.css, and revokes old Blob URLs on switch", async () => {
    await act(async () => {
      await useSkinsStore.getState().saveCustom(makeRichSkinInput("rich-one"));
      await useSkinsStore.getState().selectSkin("rich-one");
    });

    const firstStyle =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(firstStyle).toContain("@font-face");
    expect(firstStyle).toContain('font-family: "Test Mono";');
    expect(firstStyle).toContain('format("woff2")');
    expect(firstStyle).toContain('--skin-bg-app-image: url("blob:braid-test/');
    expect(firstStyle).toContain("--skin-panel-opacity: 0.82;");
    expect(firstStyle).toContain("--skin-panel-blur: 10px;");
    expect(firstStyle).toContain("--icon-stroke-width: 1.5;");
    expect(document.documentElement.dataset.skinBgApp).toBe("true");
    expect(document.documentElement.dataset.skinBgSidebar).toBe("true");
    expect(document.documentElement.dataset.skinGlass).toBe("true");

    // Security red line: custom.css MUST be disabled by default!
    expect(firstStyle).not.toContain("outline: 1px solid var(--accent)");

    const createdUrls = createObjectURLSpy.mock.results.map(
      (r) => r.value as string,
    );
    expect(createdUrls.length).toBeGreaterThanOrEqual(4);
    expect(getActiveSkinBlobCount()).toBe(createdUrls.length);

    // Explicitly enable allowCustomCss -> asset:// is rewritten to the resolved Blob URL!
    await act(async () => {
      await useSkinsStore.getState().setAllowCustomCss(true);
    });
    const withCustomCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(withCustomCss).toContain("outline: 1px solid var(--accent)");
    expect(withCustomCss).not.toContain("asset://");
    expect(withCustomCss).toContain('url("blob:braid-test/');

    // Switch to another skin -> ALL previous Blob URLs are revoked to prevent memory leaks!
    await act(async () => {
      await useSkinsStore.getState().selectSkin("nord");
    });
    expect(getActiveSkinBlobCount()).toBe(0);
    for (const oldUrl of createdUrls) {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith(oldUrl);
    }
    expect(document.documentElement.dataset.skinBgApp).toBeUndefined();
    expect(document.documentElement.dataset.skinGlass).toBeUndefined();
  });

  test("SkinIcon and ProviderDot render sanitized SVG and PNG slots and cleanly fall back", async () => {
    const { rerender } = render(
      <div>
        <SkinIcon slot="navSettings" fallbackIcon={SettingsIcon} size={17} />
        <ProviderDot provider="codex" label="Codex" />
        <ProviderDot provider="agy" label="Agy" />
      </div>,
    );

    // Default skin renders fallback Lucide icon and plain provider dot.
    expect(document.querySelector('[data-skin-icon="svg"]')).toBeNull();
    expect(document.querySelector('[data-skin-icon="image"]')).toBeNull();
    expect(screen.getByRole("img", { name: "Codex" }).className).not.toContain(
      "ui-provider-dot--custom",
    );

    // Activate rich skin with custom SVG (with injected XSS) and custom PNG provider icon.
    await act(async () => {
      await useSkinsStore.getState().saveCustom(makeRichSkinInput("icon-pack"));
      await useSkinsStore.getState().selectSkin("icon-pack");
    });

    rerender(
      <div>
        <SkinIcon slot="navSettings" fallbackIcon={SettingsIcon} size={17} />
        <ProviderDot provider="codex" label="Codex" />
        <ProviderDot provider="agy" label="Agy" />
      </div>,
    );

    const svgHost = document.querySelector('[data-skin-icon="svg"]');
    expect(svgHost).not.toBeNull();
    expect(svgHost?.querySelector("svg")).not.toBeNull();
    expect(svgHost?.querySelector("path")).not.toBeNull();
    // Defense-in-depth: XSS stripped from SVG!
    expect(svgHost?.querySelector("script")).toBeNull();
    expect(svgHost?.querySelector("foreignObject")).toBeNull();
    expect(svgHost?.querySelector("svg")?.getAttribute("onload")).toBeNull();

    // Codex provider dot replaced with custom PNG icon, while Agy keeps default dot.
    const codexDot = screen.getByRole("img", { name: "Codex" });
    expect(codexDot.className).toContain("ui-provider-dot--custom");
    const codexImg = codexDot.querySelector("img");
    expect(codexImg?.getAttribute("src")).toMatch(/^blob:braid-test\//);

    const agyDot = screen.getByRole("img", { name: "Agy" });
    expect(agyDot.className).not.toContain("ui-provider-dot--custom");
  });

  test("client sanitizers and Shiki theme resolver enforce security allowlists", () => {
    // Custom CSS rejects @import and external URLs, accepts local asset://
    const resolve = (rel: string) =>
      rel === "assets/bg/a.png" ? "blob:safe/1" : undefined;
    expect(
      sanitizeAndRewriteCustomCss(
        '.x { background: url("asset://assets/bg/a.png"); }',
        resolve,
      ),
    ).toContain('url("blob:safe/1")');
    expect(
      sanitizeAndRewriteCustomCss(
        '@import url("https://evil.example/a.css");',
        resolve,
      ),
    ).toBeNull();
    expect(
      sanitizeAndRewriteCustomCss(
        ".x { background: url(https://evil.example/a.png); }",
        resolve,
      ),
    ).toBeNull();
    expect(
      sanitizeAndRewriteCustomCss(
        ".x { background: url(file:///etc/passwd); }",
        resolve,
      ),
    ).toBeNull();

    // SVG sanitizer removes script/events/javascript:/https:
    const safeSvg = parseSafeSvgElement(
      '<svg viewBox="0 0 16 16" onclick="x()"><script>bad()</script><a href="javascript:alert(1)"><rect width="16" height="16"/></a></svg>',
    );
    expect(safeSvg).not.toBeNull();
    expect(safeSvg?.getAttribute("onclick")).toBeNull();
    expect(safeSvg?.querySelector("script")).toBeNull();
    expect(safeSvg?.querySelector("a")?.getAttribute("href")).toBeNull();

    // Contrast helper flags low contrast < 4.5:1
    const warnings = computeSkinContrastWarnings({
      dark: { "--bg-panel": "#222222", "--text-primary": "#333333" },
    });
    expect(warnings.length).toBeGreaterThan(0);

    // Shiki resolver allows known built-ins and falls back safely for unknown names
    expect(resolveShikiThemeId("dark", "tokyo-night")).toBe("tokyo-night");
    expect(resolveShikiThemeId("light", "rose-pine-dawn")).toBe(
      "rose-pine-dawn",
    );
    expect(resolveShikiThemeId("dark", "../evil-theme")).toBe("github-dark");
    expect(resolveShikiThemeId("light", "nonexistent")).toBe("github-light");
  });

  test("AppearanceSection SkinsSection supports JSON import with contrast warning, export, uninstall fallback, and Titlebar reset", async () => {
    const promptSpy = vi
      .spyOn(window, "prompt")
      .mockReturnValue("/tmp/low-contrast.braid-skin");

    render(
      <TooltipProvider delayDuration={0}>
        <Titlebar />
        <AppearanceSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    // 1. All 5 built-in presets appear, and none of them have an Uninstall button.
    const skinList = screen.getByRole("list", { name: "皮肤库" });
    expect(within(skinList).getByText("Braid 默认")).toBeTruthy();
    expect(within(skinList).getByText("Catppuccin")).toBeTruthy();
    expect(within(skinList).getByText("Tokyo Night")).toBeTruthy();
    expect(within(skinList).getByText("Nord")).toBeTruthy();
    expect(within(skinList).getByText("Rosé Pine")).toBeTruthy();
    expect(
      within(skinList).queryByRole("button", { name: /卸载皮肤/ }),
    ).toBeNull();

    // Custom CSS switch starts OFF by default.
    const cssSwitch = screen.getByRole("switch", {
      name: "允许加载皮肤自定义 CSS",
    });
    expect(cssSwitch.getAttribute("aria-checked")).toBe("false");

    // 2. Import a low-contrast skin via "粘贴 JSON" dialog.
    fireEvent.click(screen.getByRole("button", { name: "粘贴 JSON" }));
    const dialog = await screen.findByRole("dialog", {
      name: "粘贴皮肤 JSON 导入",
    });
    const textarea = within(dialog).getByLabelText("皮肤 JSON 内容");
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          schemaVersion: 1,
          id: "low-contrast-demo",
          name: "Low Contrast Demo",
          variants: {
            dark: {
              "--bg-app": "#202020",
              "--bg-panel": "#242424",
              "--text-primary": "#383838",
            },
          },
        }),
      },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "校验并安装" }));

    // Low contrast amber warning badge appears on the newly installed card!
    const warnBadge = await screen.findByTestId(
      "skin-contrast-warn-low-contrast-demo",
    );
    expect(warnBadge.textContent).toContain("对比度偏低");

    // Activate the imported skin & toggle custom CSS ON.
    fireEvent.click(screen.getByRole("button", { name: /^Low Contrast Demo/ }));
    await waitFor(() =>
      expect(document.documentElement.dataset.skin).toBe("low-contrast-demo"),
    );

    fireEvent.click(cssSwitch);
    await waitFor(() =>
      expect(cssSwitch.getAttribute("aria-checked")).toBe("true"),
    );

    // 3. Export skin calls skinExport and shows confirmation toast.
    const exportSpy = vi.spyOn(api, "skinExport");
    fireEvent.click(
      screen.getByRole("button", { name: "导出皮肤 Low Contrast Demo" }),
    );
    await waitFor(() =>
      expect(exportSpy).toHaveBeenCalledWith(
        "low-contrast-demo",
        "/tmp/low-contrast.braid-skin",
      ),
    );
    expect(promptSpy).toHaveBeenCalled();

    // 4. Titlebar "视图 -> 恢复默认皮肤" immediately resets back to default and disables custom CSS!
    const viewTrigger = screen.getByRole("button", { name: "视图" });
    fireEvent.pointerDown(viewTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(viewTrigger);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "恢复默认皮肤" }),
    );
    await waitFor(() => {
      expect(document.documentElement.dataset.skin).toBe("default");
      expect(useSkinsStore.getState().settings.activeSkinId).toBe("default");
      expect(useSkinsStore.getState().settings.allowCustomCss).toBe(false);
    });

    // 5. Re-activate imported skin, then uninstall it -> automatically falls back to default!
    fireEvent.click(screen.getByRole("button", { name: /^Low Contrast Demo/ }));
    await waitFor(() =>
      expect(document.documentElement.dataset.skin).toBe("low-contrast-demo"),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "卸载皮肤 Low Contrast Demo" }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Low Contrast Demo")).toBeNull();
      expect(document.documentElement.dataset.skin).toBe("default");
    });
  });

  test("displays BRAID_SAFE_SKIN safe mode banner and enforces default fallback", async () => {
    vi.spyOn(api, "skinSettingsGet").mockResolvedValueOnce({
      activeSkinId: "default",
      allowCustomCss: false,
      registryUrls: [],
      safeMode: true,
    });

    await act(async () => {
      await useSkinsStore.getState().load();
    });

    render(
      <TooltipProvider delayDuration={0}>
        <AppearanceSection />
      </TooltipProvider>,
    );

    expect(screen.getByRole("status").textContent).toContain(
      "BRAID_SAFE_SKIN=1",
    );
    expect(document.documentElement.dataset.skin).toBe("default");
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "",
    ).toBe("");
  });

  test("skin switches bump data-skin-rev and feed live CSS tokens into xterm readTerminalTheme", async () => {
    const revBefore = Number(document.documentElement.dataset.skinRev ?? "0");
    await act(async () => {
      await useSkinsStore.getState().selectSkin("catppuccin");
    });
    const revAfter = Number(document.documentElement.dataset.skinRev ?? "0");
    expect(revAfter).toBeGreaterThan(revBefore);

    document.documentElement.style.setProperty("--bg-code", "#181825");
    document.documentElement.style.setProperty(
      "--font-mono",
      '"Maple Mono", monospace',
    );
    try {
      const terminalTheme = readTerminalTheme();
      expect(terminalTheme.theme.background).toBe("#181825");
      expect(terminalTheme.fontFamily).toBe('"Maple Mono", monospace');
    } finally {
      document.documentElement.style.removeProperty("--bg-code");
      document.documentElement.style.removeProperty("--font-mono");
    }
  });

  test("skins.css passes frosted glass and conversation wallpapers through inner view surfaces", async () => {
    const fsName = "node:fs";
    const pathName = "node:path";
    const urlName = "node:url";
    const fsMod = (await import(/* @vite-ignore */ fsName)) as {
      readFileSync(path: string, encoding: string): string;
    };
    const pathMod = (await import(/* @vite-ignore */ pathName)) as {
      dirname(p: string): string;
      join(...parts: string[]): string;
    };
    const urlMod = (await import(/* @vite-ignore */ urlName)) as {
      fileURLToPath(url: string): string;
    };
    const skinsCss = fsMod.readFileSync(
      pathMod.join(
        pathMod.dirname(urlMod.fileURLToPath(import.meta.url)),
        "skins.css",
      ),
      "utf8",
    );
    expect(skinsCss).toContain(
      ':root[data-skin-glass="true"] .conversation-view',
    );
    expect(skinsCss).toContain(':root[data-skin-glass="true"] .settings-page');
    expect(skinsCss).toContain(
      ':root[data-skin-glass="true"] .artifacts-panel',
    );
    expect(skinsCss).toContain(':root[data-skin-glass="true"] .preview-panel');
    expect(skinsCss).toContain(
      ':root[data-skin-bg-conversation="true"] .conversation-view',
    );
  });

  test("single-polarity dark skin locks data-theme against other setting saves, AppearanceSection radios, and bottom-left RailThemeToggle", async () => {
    const darkOnlyJson = JSON.stringify({
      schemaVersion: 1,
      id: "dark-only-guard",
      name: "Dark Only Guard",
      version: "1.0.0",
      variants: {
        dark: {
          "--bg-app": "#090414",
          "--bg-panel": "#140a2a",
          "--text-primary": "#f3e9ff",
          "--accent": "#22d3ee",
        },
      },
    });
    await act(async () => {
      await useSkinsStore.getState().installFromJson(darkOnlyJson);
      await useSkinsStore.getState().selectSkin("dark-only-guard");
    });

    expect(useSkinsStore.getState().lockedPolarity).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.skinLockedTheme).toBe("dark");

    // Saving theme="light" or an unrelated setting like fontSize MUST NOT clobber data-theme!
    await act(async () => {
      await useSettingsStore.getState().setTheme("light");
      await useSettingsStore.getState().save({ fontSize: 15 });
    });
    expect(document.documentElement.dataset.theme).toBe("dark");

    // AppearanceSection disables theme radios and surfaces the locked notice.
    const appearanceView = render(
      <TooltipProvider delayDuration={0}>
        <AppearanceSection />
      </TooltipProvider>,
    );
    expect(
      appearanceView.getByText(
        "当前单极性皮肤已锁定深色模式，切换双极性或默认皮肤后可更改。",
      ),
    ).toBeTruthy();
    const lightRadio = appearanceView.getByDisplayValue(
      "light",
    ) as HTMLInputElement;
    const darkRadio = appearanceView.getByDisplayValue(
      "dark",
    ) as HTMLInputElement;
    expect(lightRadio.disabled).toBe(true);
    expect(darkRadio.disabled).toBe(true);
    expect(darkRadio.checked).toBe(true);
    appearanceView.unmount();

    // AppShell bottom-left RailThemeToggle renders locked and refuses to invoke setTheme.
    const setThemeSpy = vi.spyOn(useSettingsStore.getState(), "setTheme");
    const shell = render(
      <TooltipProvider delayDuration={0}>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );
    const lockedBtn = await shell.findByRole("button", {
      name: "当前皮肤仅支持深色模式（切换双极性或默认皮肤后可切浅色）",
    });
    expect(lockedBtn.getAttribute("aria-disabled")).toBe("true");
    expect(lockedBtn.getAttribute("data-locked")).toBe("true");
    fireEvent.click(lockedBtn);
    expect(setThemeSpy).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Switching back to default skin unlocks theme polarity cleanly.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("default");
    });
    expect(useSkinsStore.getState().lockedPolarity).toBeNull();
    expect(document.documentElement.dataset.skinLockedTheme).toBeUndefined();
    setThemeSpy.mockRestore();
  });

  test("applies expressive effects attributes and renders SkinDynamicBackdrop with blur pause, reduced-motion degradation, and default cleanup", async () => {
    let reduced = false;
    const changeListeners = new Set<() => void>();
    const mediaQuery = {
      get matches() {
        return reduced;
      },
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: (_event: string, listener: () => void) => {
        changeListeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        changeListeners.delete(listener);
      },
      addListener: (listener: () => void) => {
        changeListeners.add(listener);
      },
      removeListener: (listener: () => void) => {
        changeListeners.delete(listener);
      },
    } as unknown as MediaQueryList;
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => mediaQuery),
    );
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const input = makeRichSkinInput("expressive-runtime");
    input.manifest.effects = {
      runningEffect: "sparkle",
      dockStyle: "glow",
      folderStyle: "badge",
      projectRunningEffect: "shimmer",
    };
    input.manifest.background = {
      ...input.manifest.background,
      motion: { kind: "petals", intensity: 0.6, speed: 1.2 },
    };
    await act(async () => {
      await useSkinsStore.getState().saveCustom(input);
    });
    // Mock API does not mutate its manifest normalizer; inject v1.48 fields for runtime test.
    const storedDetail = await api.skinGet("expressive-runtime");
    storedDetail.manifest = {
      ...storedDetail.manifest,
      effects: input.manifest.effects,
      background: input.manifest.background,
    };
    const originalSkinGet = api.skinGet.bind(api);
    vi.spyOn(api, "skinGet").mockImplementation((skinId) =>
      skinId === "expressive-runtime"
        ? Promise.resolve(storedDetail)
        : originalSkinGet(skinId),
    );
    await act(async () => {
      await useSkinsStore.getState().selectSkin("expressive-runtime");
    });
    expect(document.documentElement.dataset.skinRunningEffect).toBe("sparkle");
    expect(document.documentElement.dataset.skinDockStyle).toBe("glow");
    expect(document.documentElement.dataset.skinFolderStyle).toBe("badge");
    expect(document.documentElement.dataset.skinProjectRunningEffect).toBe(
      "shimmer",
    );
    expect(useSkinsStore.getState().backgroundMotion).toEqual({
      kind: "petals",
      intensity: 0.6,
      speed: 1.2,
    });

    render(<SkinDynamicBackdrop />);
    const backdrop = screen.getByTestId("skin-dynamic-backdrop");
    expect(backdrop.dataset.skinMotion).toBe("petals");
    expect(backdrop.dataset.paused).toBeUndefined();
    expect(backdrop.querySelectorAll(".skin-motion-petal").length).toBe(10);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(backdrop.dataset.paused).toBe("true");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(backdrop.dataset.paused).toBeUndefined();

    reduced = true;
    await act(async () => {
      for (const listener of changeListeners) listener();
    });
    expect(backdrop.dataset.reducedMotion).toBe("true");
    expect(backdrop.dataset.paused).toBe("true");

    await act(async () => {
      await useSkinsStore.getState().restoreDefault();
    });
    expect(document.documentElement.dataset.skinRunningEffect).toBeUndefined();
    expect(document.documentElement.dataset.skinDockStyle).toBeUndefined();
    expect(document.documentElement.dataset.skinFolderStyle).toBeUndefined();
    expect(
      document.documentElement.dataset.skinProjectRunningEffect,
    ).toBeUndefined();
    expect(document.documentElement.dataset.skinBgMotion).toBeUndefined();
    expect(screen.queryByTestId("skin-dynamic-backdrop")).toBeNull();
  });

  test("snow motion renders deterministic three-depth parallax snowfall whose density and brightness scale with intensity", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    act(() => {
      useSkinsStore.setState({
        backgroundMotion: { kind: "snow", intensity: 1, speed: 0.8 },
      });
    });
    const { unmount } = render(<SkinDynamicBackdrop />);
    const backdrop = screen.getByTestId("skin-dynamic-backdrop");
    expect(backdrop.dataset.skinMotion).toBe("snow");
    expect(backdrop.style.getPropertyValue("--skin-motion-medium")).toBe(
      "17500ms",
    );
    const flakes = backdrop.querySelectorAll<HTMLElement>(
      ".skin-motion-snowflake",
    );
    // Full intensity shows every flake across far / mid / near depth layers.
    expect(flakes.length).toBe(59);
    expect(
      backdrop.querySelectorAll(".skin-motion-snowflake--far").length,
    ).toBe(30);
    expect(
      backdrop.querySelectorAll(".skin-motion-snowflake--mid").length,
    ).toBe(20);
    expect(
      backdrop.querySelectorAll(".skin-motion-snowflake--near").length,
    ).toBe(9);
    const near = backdrop.querySelector<HTMLElement>(
      ".skin-motion-snowflake--near",
    );
    expect(near?.style.getPropertyValue("--skin-snow-opacity")).toBe("0.92");
    expect(near?.style.getPropertyValue("--skin-snow-size")).toMatch(/px$/);
    expect(near?.style.getPropertyValue("--skin-snow-drift")).toMatch(/px$/);
    unmount();

    act(() => {
      useSkinsStore.setState({
        backgroundMotion: { kind: "snow", intensity: 0.1, speed: 1 },
      });
    });
    render(<SkinDynamicBackdrop />);
    const sparse = screen
      .getByTestId("skin-dynamic-backdrop")
      .querySelectorAll<HTMLElement>(".skin-motion-snowflake");
    // Low intensity keeps a lighter flurry with dimmer flakes.
    expect(sparse.length).toBeGreaterThan(5);
    expect(sparse.length).toBeLessThan(flakes.length / 2);
    const dimNear = screen
      .getByTestId("skin-dynamic-backdrop")
      .querySelector<HTMLElement>(".skin-motion-snowflake--near");
    if (dimNear) {
      expect(
        Number(dimNear.style.getPropertyValue("--skin-snow-opacity")),
      ).toBeLessThan(0.92);
    }
    act(() => {
      useSkinsStore.setState({ backgroundMotion: null });
    });
    expect(screen.queryByTestId("skin-dynamic-backdrop")).toBeNull();
  });

  test("AppShell bottom dock theme toggle and account quota honor navThemeToggle/navQuota custom icon slots", async () => {
    const input = makeRichSkinInput("dock-icon-pack");
    input.manifest.icons = {
      navThemeToggle: "assets/icons/theme.png",
      navQuota: "assets/icons/quota.png",
    };
    input.assets = [
      ...input.assets.filter(
        (asset) => !asset.relativePath.startsWith("assets/icons/"),
      ),
      { relativePath: "assets/icons/theme.png", dataBase64: PNG_BASE64 },
      { relativePath: "assets/icons/quota.png", dataBase64: PNG_BASE64 },
    ];
    await act(async () => {
      await useSkinsStore.getState().saveCustom(input);
      await useSkinsStore.getState().selectSkin("dock-icon-pack");
    });
    const shell = render(
      <TooltipProvider delayDuration={0}>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );
    await waitFor(() => {
      expect(
        shell.container.querySelectorAll(".app-rail-footer [data-skin-icon]")
          .length,
      ).toBeGreaterThanOrEqual(2);
    });
    shell.unmount();
  });

  test("ProjectFolderIcon renders custom folder slots and falls back to Lucide and clock glyphs", async () => {
    const { rerender } = render(
      <div>
        <span data-testid="closed">
          <ProjectFolderIcon expanded={false} />
        </span>
        <span data-testid="open">
          <ProjectFolderIcon expanded />
        </span>
        <span data-testid="scheduled">
          <ProjectFolderIcon expanded scheduled />
        </span>
        <span data-testid="remote">
          <ProjectFolderIcon expanded={false} remote />
        </span>
        <span data-testid="running">
          <ProjectFolderIcon expanded={false} running />
        </span>
      </div>,
    );
    expect(
      screen
        .getByTestId("closed")
        .querySelector('svg[data-folder-icon="closed"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId("open").querySelector('svg[data-folder-icon="open"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("scheduled")
        .querySelector('svg[data-folder-icon="open-clock"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("remote")
        .querySelector("[data-folder-slot]")
        ?.getAttribute("data-folder-slot"),
    ).toBe("folderRemote");
    // Without a custom folderRunning icon asset, running preserves the closed folder slot & sets data-folder-running.
    const defaultRunningHost = screen
      .getByTestId("running")
      .querySelector("[data-folder-slot]");
    expect(defaultRunningHost?.getAttribute("data-folder-slot")).toBe(
      "folderClosed",
    );
    expect(defaultRunningHost?.getAttribute("data-folder-running")).toBe(
      "true",
    );

    const input = makeRichSkinInput("folder-icon-pack");
    input.manifest.icons = {
      folderClosed: "assets/icons/folder.svg",
      folderOpen: "assets/icons/folder.svg",
      folderRemote: "assets/icons/folder.svg",
      folderScheduled: "assets/icons/folder.svg",
      folderRunning: "assets/icons/folder.svg",
    };
    input.assets.push({
      relativePath: "assets/icons/folder.svg",
      dataBase64: btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M3 6h7l2 2h9v10H3z" stroke="currentColor"/></svg>',
      ),
    });
    await act(async () => {
      await useSkinsStore.getState().saveCustom(input);
      await useSkinsStore.getState().selectSkin("folder-icon-pack");
    });

    rerender(
      <div>
        <span data-testid="closed">
          <ProjectFolderIcon expanded={false} />
        </span>
        <span data-testid="open">
          <ProjectFolderIcon expanded />
        </span>
        <span data-testid="scheduled">
          <ProjectFolderIcon expanded scheduled />
        </span>
        <span data-testid="remote">
          <ProjectFolderIcon expanded={false} remote />
        </span>
        <span data-testid="running">
          <ProjectFolderIcon expanded={false} running />
        </span>
        <span data-testid="running-open">
          <ProjectFolderIcon expanded running />
        </span>
      </div>,
    );
    for (const slot of [
      "folderClosed",
      "folderOpen",
      "folderScheduled",
      "folderRemote",
      "folderRunning",
    ]) {
      const host = document.querySelector(`[data-folder-slot="${slot}"]`);
      expect(host, slot).not.toBeNull();
      expect(host?.querySelector('[data-skin-icon="svg"] svg')).not.toBeNull();
    }
    const expandedRunningHost = screen
      .getByTestId("running-open")
      .querySelector("[data-folder-slot]");
    expect(expandedRunningHost?.getAttribute("data-folder-slot")).toBe(
      "folderOpen",
    );
    expect(expandedRunningHost?.getAttribute("data-folder-running")).toBe(
      "true",
    );
    expect(
      screen
        .getByTestId("closed")
        .querySelector('svg[data-folder-icon="closed"]'),
    ).toBeNull();
  });

  test("StatusIcon honors running effects and statusRunning custom icon slot", async () => {
    const effectOnly = makeRichSkinInput("status-effect-only");
    effectOnly.manifest.effects = {
      runningEffect: "wave",
      dockStyle: "indicator",
      folderStyle: "tinted",
    };
    effectOnly.manifest.icons = {};
    effectOnly.assets = effectOnly.assets.filter(
      (asset) => !asset.relativePath.startsWith("assets/icons/"),
    );
    await act(async () => {
      await useSkinsStore.getState().saveCustom(effectOnly);
    });
    const effectDetail = await api.skinGet("status-effect-only");
    effectDetail.manifest = {
      ...effectDetail.manifest,
      effects: effectOnly.manifest.effects,
    };
    const patchDetails = new Map<string, typeof effectDetail>();
    patchDetails.set("status-effect-only", effectDetail);
    const originalSkinGet = api.skinGet.bind(api);
    vi.spyOn(api, "skinGet").mockImplementation((skinId) => {
      const patched = patchDetails.get(skinId);
      return patched ? Promise.resolve(patched) : originalSkinGet(skinId);
    });
    await act(async () => {
      await useSkinsStore.getState().selectSkin("status-effect-only");
    });
    expect(document.documentElement.dataset.skinRunningEffect).toBe("wave");

    const { rerender } = render(<StatusIcon status="running" />);
    const effectStatus = screen.getByRole("img", { name: "运行中" });
    expect(effectStatus.dataset.runningEffect).toBe("wave");
    expect(effectStatus.dataset.runningCustom).toBeUndefined();
    expect(effectStatus.children[0]?.tagName).toBe("SPAN");
    expect(effectStatus.querySelector(".skin-icon")).toBeNull();

    const withIcon = makeRichSkinInput("status-icon-skin");
    withIcon.manifest.effects = {
      runningEffect: "orbit",
      dockStyle: "pill",
      folderStyle: "minimal",
    };
    withIcon.manifest.icons = {
      statusRunning: "assets/icons/run.png",
    };
    withIcon.assets.push({
      relativePath: "assets/icons/run.png",
      dataBase64: PNG_BASE64,
    });
    await act(async () => {
      await useSkinsStore.getState().saveCustom(withIcon);
    });
    const iconDetail = await api.skinGet("status-icon-skin");
    iconDetail.manifest = {
      ...iconDetail.manifest,
      effects: withIcon.manifest.effects,
      icons: withIcon.manifest.icons,
    };
    patchDetails.set("status-icon-skin", iconDetail);
    await act(async () => {
      await useSkinsStore.getState().selectSkin("status-icon-skin");
    });
    rerender(<StatusIcon status="running" />);
    const iconStatus = screen.getByRole("img", { name: "运行中" });
    expect(iconStatus.dataset.runningEffect).toBe("orbit");
    expect(iconStatus.dataset.runningCustom).toBe("true");
    expect(iconStatus.querySelector('[data-skin-icon="image"]')).not.toBeNull();
  });

  test("installed skin cards render lazy previewAsset thumbnails, built-in mini palette previews, and revoke cached Blob URLs on unmount", async () => {
    const readSpy = vi.spyOn(api, "skinReadAsset");
    await act(async () => {
      await useSkinsStore
        .getState()
        .saveCustom(makeRichSkinInput("preview-card-skin"));
    });

    const view = render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
      </TooltipProvider>,
    );

    const catCard = view.container.querySelector(
      '[data-skin-id="catppuccin"]',
    ) as HTMLElement;
    expect(catCard).not.toBeNull();
    expect(
      within(catCard).getByTestId("skin-card-preview-catppuccin").dataset
        .previewKind,
    ).toBe("swatches");
    expect(catCard.querySelectorAll(".skin-swatches .skin-swatch").length).toBe(
      5,
    );

    const customCard = view.container.querySelector(
      '[data-skin-id="preview-card-skin"]',
    ) as HTMLElement;
    expect(customCard).not.toBeNull();
    await waitFor(() => {
      expect(
        customCard.querySelector('[data-preview-kind="image"] img'),
      ).not.toBeNull();
    });
    expect(readSpy).toHaveBeenCalledWith(
      "preview-card-skin",
      "assets/bg/wall.png",
    );
    const previewImg = customCard.querySelector(
      '[data-preview-kind="image"] img',
    ) as HTMLImageElement;
    const previewUrl = previewImg.getAttribute("src") ?? "";
    expect(previewUrl).toMatch(/^blob:braid-test\//);
    expect(
      customCard.querySelectorAll(".skin-swatches .skin-swatch").length,
    ).toBeGreaterThanOrEqual(4);

    view.unmount();
    await waitFor(() => {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith(previewUrl);
    });
  });

  test("installed skins paginate 9 per page, lazily read thumbnails only for the visible page, filter cleanly, and clamp after delete", async () => {
    // 5 built-in presets + 5 custom skins = 10 installed skins (page 1: 9, page 2: 1)
    for (let i = 1; i <= 5; i += 1) {
      await act(async () => {
        await useSkinsStore
          .getState()
          .saveCustom(makeRichSkinInput(`paged-skin-${i}`));
      });
    }

    const readSpy = vi.spyOn(api, "skinReadAsset");
    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
      </TooltipProvider>,
    );

    const pagination = screen.getByTestId("skins-installed-pagination");
    expect(pagination.textContent).toContain("第 1 / 2 页");
    expect(document.querySelectorAll("li.skin-card").length).toBe(9);
    // Page 2 skin (#5) is NOT rendered and must NOT trigger skinReadAsset yet.
    expect(document.querySelector('[data-skin-id="paged-skin-5"]')).toBeNull();
    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith(
        "paged-skin-4",
        "assets/bg/wall.png",
      );
    });
    expect(readSpy).not.toHaveBeenCalledWith(
      "paged-skin-5",
      "assets/bg/wall.png",
    );

    // Flip to page 2 -> renders the 10th skin and lazily loads its thumbnail.
    fireEvent.click(within(pagination).getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(
        document.querySelector('[data-skin-id="paged-skin-5"]'),
      ).not.toBeNull();
      expect(readSpy).toHaveBeenCalledWith(
        "paged-skin-5",
        "assets/bg/wall.png",
      );
    });
    expect(document.querySelectorAll("li.skin-card").length).toBe(1);

    // Flip back to page 1 -> cached thumbnail for paged-skin-4 is reused without extra reads.
    const readsBeforeBack = readSpy.mock.calls.filter(
      ([id]) => id === "paged-skin-4",
    ).length;
    fireEvent.click(within(pagination).getByRole("button", { name: "上一页" }));
    await waitFor(() => {
      expect(
        document.querySelector('[data-skin-id="paged-skin-4"]'),
      ).not.toBeNull();
    });
    expect(
      readSpy.mock.calls.filter(([id]) => id === "paged-skin-4").length,
    ).toBe(readsBeforeBack);

    // Source filter ("自定义") shows all 5 custom skins on 1 page and hides pagination.
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    expect(document.querySelectorAll("li.skin-card").length).toBe(5);
    expect(screen.queryByTestId("skins-installed-pagination")).toBeNull();

    // Search filters down cleanly and resets page when switching back to All.
    fireEvent.change(screen.getByLabelText("搜索已安装皮肤"), {
      target: { value: "paged-skin-5" },
    });
    expect(document.querySelectorAll("li.skin-card").length).toBe(1);
    fireEvent.change(screen.getByLabelText("搜索已安装皮肤"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "全部" }));

    // Go to page 2 and delete the sole skin on page 2 -> automatically snaps back to page 1 (9 skins, pagination hidden).
    fireEvent.click(
      within(screen.getByTestId("skins-installed-pagination")).getByRole(
        "button",
        { name: "下一页" },
      ),
    );
    const page2Card = document.querySelector(
      '[data-skin-id="paged-skin-5"]',
    ) as HTMLElement;
    fireEvent.click(
      within(page2Card).getByRole("button", { name: /卸载皮肤/ }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("skins-installed-pagination")).toBeNull();
      expect(document.querySelectorAll("li.skin-card").length).toBe(9);
    });
  });

  test("installed skins support personal custom tags, tag filter bar, multi-tag AND matching, and card tag click filtering", async () => {
    const animeInput = makeRichSkinInput("sakura-local");
    animeInput.manifest.tags = ["custom", "anime", "dark"];
    const natureInput = makeRichSkinInput("forest-local");
    natureInput.manifest.tags = ["custom", "nature", "dark"];
    await act(async () => {
      await useSkinsStore.getState().saveCustom(animeInput);
      await useSkinsStore.getState().saveCustom(natureInput);
    });

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("skins-installed-count").textContent).toBe(
      "共 7 套",
    );

    // Open tag editor on built-in Catppuccin: add quick preset "常用" + custom tag "摸鱼"
    const catTagsRow = screen.getByTestId("skin-card-tags-catppuccin");
    fireEvent.click(
      within(catTagsRow).getByRole("button", {
        name: "管理皮肤「Catppuccin」个人标签",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "常用" }));
    fireEvent.change(within(dialog).getByLabelText("输入自定义皮肤标签"), {
      target: { value: "摸鱼" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    expect(
      within(dialog).getByRole("button", { name: "移除标签「摸鱼」" }),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));

    // Also tag sakura-local with "常用" via quick suggestion
    const sakuraTagsRow = screen.getByTestId("skin-card-tags-sakura-local");
    fireEvent.click(
      within(sakuraTagsRow).getByRole("button", {
        name: "管理皮肤「Rich Skin sakura-local」个人标签",
      }),
    );
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "常用" }));
    fireEvent.click(within(dialog2).getByRole("button", { name: "完成" }));

    // Installed tag filter bar shows personal tag "常用" with count 2 and style tag "二次元" with count 1
    const tagBar = screen.getByTestId("skins-installed-tag-filters");
    const favChip = tagBar.querySelector(
      '[data-tag-key="常用"]',
    ) as HTMLButtonElement;
    expect(favChip).not.toBeNull();
    expect(favChip.textContent).toContain("2");

    // Click "常用" -> narrows down to Catppuccin + sakura-local
    fireEvent.click(favChip);
    expect(screen.getByTestId("skins-installed-count").textContent).toBe(
      "已筛选 2 / 7 套",
    );
    expect(
      document.querySelector('[data-skin-id="catppuccin"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-skin-id="sakura-local"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-skin-id="forest-local"]')).toBeNull();

    // Multi-tag AND: also click "二次元" tag chip directly on sakura-local card -> narrows to 1
    fireEvent.click(
      within(screen.getByTestId("skin-card-tags-sakura-local")).getByRole(
        "button",
        { name: "按标签「二次元」筛选" },
      ),
    );
    expect(screen.getByTestId("skins-installed-count").textContent).toBe(
      "已筛选 1 / 7 套",
    );
    expect(
      document.querySelector('[data-skin-id="sakura-local"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-skin-id="catppuccin"]')).toBeNull();

    // Clear tags restores all 7 skins
    fireEvent.click(within(tagBar).getByRole("button", { name: "清空标签" }));
    expect(screen.getByTestId("skins-installed-count").textContent).toBe(
      "共 7 套",
    );
  });

  test("SkinDisplayTuningCard tunes panel blur, opacity, and scrim live per skin without affecting studio preview or other skins", async () => {
    await act(async () => {
      await useSkinsStore
        .getState()
        .saveCustom(makeRichSkinInput("hd-tune-alpha"));
      await useSkinsStore
        .getState()
        .saveCustom(makeRichSkinInput("hd-tune-beta"));
    });

    const view = render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
      </TooltipProvider>,
    );

    // Built-in default skin has no wallpaper -> tuning card stays hidden.
    expect(screen.queryByTestId("skin-display-tuning")).toBeNull();

    // Activate hd-tune-alpha (defaults: blur 10px, opacity 0.82, scrim 0.5).
    await act(async () => {
      await useSkinsStore.getState().selectSkin("hd-tune-alpha");
    });

    const tuningCard = await screen.findByTestId("skin-display-tuning");
    expect(tuningCard.textContent).toContain("Rich Skin hd-tune-alpha");
    const initialCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(initialCss).toContain("--skin-panel-blur: 10px;");
    // Glass skin without explicit composerOpacity/composerBlurPx gets smart frosted-glass fallback.
    expect(initialCss).toContain("--skin-composer-blur: 10px;");
    expect(initialCss).toContain("--skin-composer-opacity: 0.88;");
    expect(document.documentElement.dataset.skinComposerGlass).toBe("true");

    // One-click "Crisp Wallpaper (0px Blur)" preset immediately updates live CSS variables.
    fireEvent.click(within(tuningCard).getByTestId("skin-tuning-preset-crisp"));
    const afterCrispCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(afterCrispCss).toContain("--skin-panel-blur: 0px;");
    expect(afterCrispCss).toContain("--skin-panel-opacity: 0.62;");
    expect(afterCrispCss).toContain("--skin-bg-app-scrim-opacity: 0.08;");
    expect(afterCrispCss).toContain("--skin-composer-blur: 10px;");
    expect(afterCrispCss).toContain("--skin-composer-opacity: 0.56;");
    expect(document.documentElement.dataset.skinGlass).toBe("true");
    expect(document.documentElement.dataset.skinComposerGlass).toBe("true");
    expect(getSkinDisplayOverride("hd-tune-alpha")).toEqual({
      panelBlurPx: 0,
      panelOpacity: 0.62,
      bgScrimOpacity: 0.08,
      composerBlurPx: 10,
      composerOpacity: 0.56,
    });

    // Individual range slider overrides persist and apply immediately.
    fireEvent.change(within(tuningCard).getByLabelText("毛玻璃模糊"), {
      target: { value: "3" },
    });
    fireEvent.change(within(tuningCard).getByLabelText("面板不透明度"), {
      target: { value: "0.52" },
    });
    fireEvent.change(within(tuningCard).getByLabelText("背景暗度遮罩"), {
      target: { value: "0.04" },
    });
    fireEvent.change(within(tuningCard).getByLabelText("输入框磨砂模糊"), {
      target: { value: "18" },
    });
    fireEvent.change(within(tuningCard).getByLabelText("输入框不透明度"), {
      target: { value: "0.48" },
    });
    const afterSlidersCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(afterSlidersCss).toContain("--skin-panel-blur: 3px;");
    expect(afterSlidersCss).toContain("--skin-panel-opacity: 0.52;");
    expect(afterSlidersCss).toContain("--skin-bg-app-scrim-opacity: 0.04;");
    expect(afterSlidersCss).toContain("--skin-composer-blur: 18px;");
    expect(afterSlidersCss).toContain("--skin-composer-opacity: 0.48;");

    // Switching to another skin keeps overrides isolated per skin.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("hd-tune-beta");
    });
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--skin-panel-blur: 10px;");
    expect(getSkinDisplayOverride("hd-tune-beta")).toBeNull();

    // Switching back to hd-tune-alpha restores its persisted override automatically.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("hd-tune-alpha");
    });
    const restoredCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(restoredCss).toContain("--skin-panel-blur: 3px;");
    expect(restoredCss).toContain("--skin-composer-blur: 18px;");
    expect(restoredCss).toContain("--skin-composer-opacity: 0.48;");

    // Theme Studio live preview ignores saved display overrides so draft edits stay faithful.
    const alphaDetail = await api.skinGet("hd-tune-alpha");
    await act(async () => {
      await applySkinPreview(alphaDetail, {
        fallbackSkinId: "hd-tune-alpha",
        allowCustomCss: false,
      });
    });
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--skin-panel-blur: 10px;");

    // Restore active skin, then reset via button -> restores skin manifest defaults.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("hd-tune-alpha");
    });
    fireEvent.click(
      within(screen.getByTestId("skin-display-tuning")).getByRole("button", {
        name: "恢复皮肤默认",
      }),
    );
    expect(getSkinDisplayOverride("hd-tune-alpha")).toBeNull();
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--skin-panel-blur: 10px;");

    // Re-apply an override, delete skin -> override is pruned cleanly.
    fireEvent.click(
      within(screen.getByTestId("skin-display-tuning")).getByTestId(
        "skin-tuning-preset-crisp",
      ),
    );
    expect(getSkinDisplayOverride("hd-tune-alpha")).not.toBeNull();
    await act(async () => {
      await useSkinsStore.getState().deleteSkin("hd-tune-alpha");
    });
    expect(getSkinDisplayOverride("hd-tune-alpha")).toBeNull();
    view.unmount();
  });

  test("computeCoverLayout and winter-snow sceneEffects lock anchors to cover wallpaper geometry with blur pause and reduced-motion degradation", async () => {
    // 1. Pure cover/position geometry invariants across 16:9, ultrawide, and narrow screens.
    expect(parseBackgroundPosition("center bottom")).toEqual({
      xFrac: 0.5,
      yFrac: 1,
      xPx: 0,
      yPx: 0,
    });
    expect(parseBackgroundPosition("top left")).toEqual({
      xFrac: 0,
      yFrac: 0,
      xPx: 0,
      yPx: 0,
    });
    // Exact 16:9 window -> zero crop
    expect(
      computeCoverLayout(1920, 1080, 16 / 9, "cover", "center bottom"),
    ).toEqual({
      width: 1920,
      height: 1080,
      left: 0,
      top: 0,
    });
    // Ultrawide 2560x1080 with center bottom -> height scales to 1440, cropped -360px from top
    expect(
      computeCoverLayout(2560, 1080, 16 / 9, "cover", "center bottom"),
    ).toEqual({
      width: 2560,
      height: 1440,
      left: 0,
      top: -360,
    });
    // Narrow 1200x900 with center bottom -> width scales to 1600, cropped -200px horizontally
    expect(
      computeCoverLayout(1200, 900, 16 / 9, "cover", "center bottom"),
    ).toEqual({
      width: 1600,
      height: 900,
      left: -200,
      top: 0,
    });
    // Ultrawide with center top -> top stays 0
    expect(
      computeCoverLayout(2560, 1080, 16 / 9, "cover", "center top"),
    ).toEqual({
      width: 2560,
      height: 1440,
      left: 0,
      top: 0,
    });

    // 2. Install & activate real winter-snow v2.1.0 from marketplace catalog.
    let reduced = false;
    const changeListeners = new Set<() => void>();
    const mediaQuery = {
      get matches() {
        return reduced;
      },
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: (_event: string, listener: () => void) => {
        changeListeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        changeListeners.delete(listener);
      },
      addListener: (listener: () => void) => {
        changeListeners.add(listener);
      },
      removeListener: (listener: () => void) => {
        changeListeners.delete(listener);
      },
    } as unknown as MediaQueryList;
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => mediaQuery),
    );
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const prevInnerW = window.innerWidth;
    const prevInnerH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      value: 1200,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 900,
      configurable: true,
    });

    try {
      await act(async () => {
        await api.skinRegistryInstall("official", "winter-snow");
        await useSkinsStore.getState().load();
        await useSkinsStore.getState().selectSkin("winter-snow");
      });

      const scene = useSkinsStore.getState().sceneBackdrop;
      expect(scene).not.toBeNull();
      expect(scene?.effects.length).toBeGreaterThanOrEqual(10);
      expect(document.documentElement.dataset.skinSceneEffects).toBe(
        String(scene?.effects.length),
      );

      render(<SkinDynamicBackdrop />);
      const backdrop = screen.getByTestId("skin-dynamic-backdrop");
      expect(backdrop.dataset.skinMotion).toBe("snow");
      expect(backdrop.dataset.skinScene).toBe("true");
      expect(backdrop.dataset.paused).toBeUndefined();

      // Verify cover-mapped stage aligns with winter-snow (16:9, center bottom) inside 1200x900
      const stage = screen.getByTestId("skin-scene-stage");
      expect(stage.dataset.sceneFit).toBe("cover");
      expect(stage.dataset.scenePosition).toBe("center bottom");
      expect(Number.parseFloat(stage.style.width)).toBeCloseTo(1600, 0);
      expect(Number.parseFloat(stage.style.height)).toBeCloseTo(900, 0);
      expect(Number.parseFloat(stage.style.left)).toBeCloseTo(-200, 0);
      expect(Number.parseFloat(stage.style.top)).toBeCloseTo(0, 0);

      // Verify flicker (tight screen-blended cabin windows), smoke (chimney), glow (moon), twinkle (stars), + snow flakes
      expect(
        stage.querySelectorAll('[data-scene-effect-kind="flicker"]').length,
      ).toBeGreaterThanOrEqual(4);
      expect(
        stage.querySelectorAll(".skin-scene-flicker-core").length,
      ).toBeGreaterThanOrEqual(4);
      expect(
        stage.querySelectorAll('[data-scene-effect-kind="smoke"]').length,
      ).toBe(1);
      expect(stage.querySelectorAll(".skin-scene-smoke-puff").length).toBe(6);
      expect(
        stage.querySelectorAll('[data-scene-effect-kind="glow"]').length,
      ).toBe(1);
      expect(
        stage.querySelectorAll('[data-scene-effect-kind="twinkle"]').length,
      ).toBeGreaterThanOrEqual(4);
      expect(
        backdrop.querySelectorAll(".skin-motion-snowflake").length,
      ).toBeGreaterThan(20);

      // Window blur pauses animations; focus resumes
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(backdrop.dataset.paused).toBe("true");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(backdrop.dataset.paused).toBeUndefined();

      // prefers-reduced-motion degrades & pauses
      reduced = true;
      await act(async () => {
        for (const listener of changeListeners) listener();
      });
      expect(backdrop.dataset.reducedMotion).toBe("true");
      expect(backdrop.dataset.paused).toBe("true");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: prevInnerW,
        configurable: true,
      });
      Object.defineProperty(window, "innerHeight", {
        value: prevInnerH,
        configurable: true,
      });
    }
  });

  test("video wallpaper renders muted looping video with blur/reduced-motion pause, poster fallback, live display tuning, and zero Blob URL leaks", async () => {
    let reduced = false;
    const changeListeners = new Set<() => void>();
    const mediaQuery = {
      get matches() {
        return reduced;
      },
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: (_event: string, listener: () => void) => {
        changeListeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        changeListeners.delete(listener);
      },
      addListener: (listener: () => void) => {
        changeListeners.add(listener);
      },
      removeListener: (listener: () => void) => {
        changeListeners.delete(listener);
      },
    } as unknown as MediaQueryList;
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => mediaQuery),
    );
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => undefined);

    const videoSkin: SaveCustomSkinInput = {
      manifest: {
        schemaVersion: 1,
        id: "looping-video-skin",
        name: "Looping Video Skin",
        author: "Motion Lab",
        version: "1.0.0",
        description: "Muted looping WebM wallpaper with static poster.",
        tags: ["dark", "video", "animated"],
        previewSwatches: ["#0b101b", "#141c2c", "#eef4ff", "#60a5fa"],
        variants: {
          dark: {
            "--bg-app": "#0b101b",
            "--bg-panel": "#141c2c",
            "--text-primary": "#eef4ff",
            "--accent": "#60a5fa",
            "--text-on-accent": "#07101d",
          },
        },
        codeTheme: { dark: "tokyo-night" },
        background: {
          app: {
            asset: "assets/bg/loop.webm",
            posterAsset: "assets/bg/poster.png",
            fit: "cover",
            position: "center",
            opacity: 0.9,
            blurPx: 0,
            scrimOpacity: 0.16,
          },
          panelOpacity: 0.68,
          panelBlurPx: 4,
        },
        fonts: [],
        icons: {},
        iconStrokeWidth: null,
        customCssPath: null,
      },
      customCss: null,
      assets: [
        { relativePath: "assets/bg/loop.webm", dataBase64: WEBM_BASE64 },
        { relativePath: "assets/bg/poster.png", dataBase64: PNG_BASE64 },
      ],
      preserveExistingAssets: false,
    };

    let savedSummaryPreview: string | null | undefined;
    await act(async () => {
      const summary = await useSkinsStore.getState().saveCustom(videoSkin);
      savedSummaryPreview = summary.previewAsset;
      await useSkinsStore.getState().selectSkin("looping-video-skin");
    });

    // posterAsset takes priority as previewAsset so skin cards show a crisp static image
    expect(savedSummaryPreview).toBe("assets/bg/poster.png");
    expect(document.documentElement.dataset.skinBgApp).toBe("true");
    expect(document.documentElement.dataset.skinBgAppVideo).toBe("true");
    expect(getActiveSkinBlobCount()).toBe(2);

    const videoBackdropState = useSkinsStore.getState().videoBackdrop;
    expect(videoBackdropState).not.toBeNull();
    expect(videoBackdropState?.srcUrl).toMatch(/^blob:braid-test\//);
    expect(videoBackdropState?.posterUrl).toMatch(/^blob:braid-test\//);

    const view = render(
      <TooltipProvider delayDuration={0}>
        <SkinDynamicBackdrop />
        <SkinsSection />
      </TooltipProvider>,
    );

    const videoEl = screen.getByTestId(
      "skin-video-element",
    ) as HTMLVideoElement;
    expect(videoEl.muted).toBe(true);
    expect(videoEl.loop).toBe(true);
    expect(videoEl.playsInline).toBe(true);
    expect(videoEl.getAttribute("src")).toBe(videoBackdropState?.srcUrl);
    expect(videoEl.getAttribute("poster")).toBe(videoBackdropState?.posterUrl);
    expect(playSpy).toHaveBeenCalled();

    // SkinDisplayTuningCard works seamlessly with video wallpapers
    const tuningCard = await screen.findByTestId("skin-display-tuning");
    fireEvent.click(within(tuningCard).getByTestId("skin-tuning-preset-crisp"));
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--skin-bg-app-scrim-opacity: 0.08;");

    // Window blur pauses playback; focus resumes
    pauseSpy.mockClear();
    playSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(screen.getByTestId("skin-video-backdrop").dataset.paused).toBe(
      "true",
    );

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(playSpy).toHaveBeenCalled();

    // prefers-reduced-motion pauses video and displays static poster image
    pauseSpy.mockClear();
    reduced = true;
    await act(async () => {
      for (const listener of changeListeners) listener();
    });
    expect(pauseSpy).toHaveBeenCalled();
    const posterImg = screen.getByTestId(
      "skin-video-poster",
    ) as HTMLImageElement;
    expect(posterImg.getAttribute("src")).toBe(videoBackdropState?.posterUrl);

    // Switching back to default skin revokes video & poster Blob URLs (zero leaks)
    const videoUrl = videoBackdropState?.srcUrl ?? "";
    const posterUrl = videoBackdropState?.posterUrl ?? "";
    await act(async () => {
      await useSkinsStore.getState().selectSkin("default");
    });
    expect(getActiveSkinBlobCount()).toBe(0);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith(videoUrl);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith(posterUrl);
    expect(document.documentElement.dataset.skinBgAppVideo).toBeUndefined();
    expect(screen.queryByTestId("skin-video-element")).toBeNull();

    view.unmount();
    playSpy.mockRestore();
    pauseSpy.mockRestore();
  });
});
