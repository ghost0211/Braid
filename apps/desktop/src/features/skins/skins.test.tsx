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
  ToastViewport,
  TooltipProvider,
} from "../../components/ui";
import { api } from "../../lib/ipc";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { bindSkins, useSkinsStore } from "../../stores/skins";
import { AppearanceSection } from "../settings/AppearanceSection";
import { readTerminalTheme } from "../terminal/xterm";
import {
  ACTIVE_SKIN_STYLE_ID,
  computeSkinContrastWarnings,
  getActiveSkinBlobCount,
  parseSafeSvgElement,
  SkinIcon,
  sanitizeAndRewriteCustomCss,
} from "./index";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const WOFF2_BASE64 = btoa("wOF2\x00\x01\x00\x00");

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
});
