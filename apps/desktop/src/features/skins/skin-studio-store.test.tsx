import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { resetSkinUserTagsForTests } from "../../stores/skin-tags";
import { bindSkins, useSkinsStore } from "../../stores/skins";
import {
  ACTIVE_SKIN_STYLE_ID,
  ALL_SKIN_ICON_SLOTS,
  getActiveSkinBlobCount,
  inspectCustomCssIssues,
  SkinIcon,
  SkinsSection,
} from "./index";
import { isAppVersionBelowMin } from "./SkinDiscoverPanel";

const PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const WOFF2_BYTES = new TextEncoder().encode("wOF2\x00\x01\x00\x00testfont");
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor"/></svg>',
);
const WEBM_BYTES = Uint8Array.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77,
  0x65, 0x62, 0x6d,
]);
const MP4_BYTES = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00,
  0x00, 0x02, 0x00,
]);

function assertAllIconButtonsAccessible(container: HTMLElement) {
  const buttons = container.querySelectorAll<HTMLButtonElement>("button");
  const missing: string[] = [];
  for (const button of buttons) {
    const visibleText = (button.textContent ?? "").trim();
    const ariaLabel = button.getAttribute("aria-label")?.trim() ?? "";
    const ariaLabelledBy = button.getAttribute("aria-labelledby")?.trim() ?? "";
    if (!visibleText && !ariaLabel && !ariaLabelledBy) {
      missing.push(button.outerHTML.slice(0, 140));
    }
  }
  expect(missing).toEqual([]);
}

describe("WP-122 Visual Theme Studio & Online Community Skin Store", () => {
  let unbindAppearance: (() => void) | undefined;
  let unbindSkins: (() => void) | undefined;
  let blobCounter = 0;
  let createObjectURLSpy: ReturnType<
    typeof vi.fn<(obj: Blob | MediaSource) => string>
  >;
  let revokeObjectURLSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(async () => {
    localStorage.clear();
    resetSkinUserTagsForTests();
    blobCounter = 0;
    createObjectURLSpy = vi.fn<(obj: Blob | MediaSource) => string>(() => {
      blobCounter += 1;
      return `blob:braid-studio-test/${blobCounter}`;
    });
    revokeObjectURLSpy = vi.fn<(url: string) => void>();
    const NativeURL = globalThis.URL;
    class StubbedURL extends NativeURL {
      static override createObjectURL(obj: Blob | MediaSource): string {
        return createObjectURLSpy(obj);
      }
      static override revokeObjectURL(url: string): void {
        revokeObjectURLSpy(url);
      }
    }
    vi.stubGlobal("URL", StubbedURL);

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
    for (const skin of await api.skinList()) {
      if (!skin.builtin) {
        await api.skinDelete(skin.id);
      }
    }
    // Reset mock registry sources back to built-in official only.
    await api.skinRegistrySaveSources([
      {
        id: "official",
        name: "Braid Official Community Registry",
        url: "https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/registry.json",
        enabled: true,
        builtin: true,
      },
    ]);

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

  test("Theme Studio live previews color/background edits with WCAG warnings and losslessly restores original skin & revokes Blob URLs on Cancel", async () => {
    // Activate Catppuccin before opening Theme Studio so we verify restoration to a non-default skin.
    await act(async () => {
      await useSkinsStore.getState().selectSkin("catppuccin");
    });
    expect(document.documentElement.dataset.skin).toBe("catppuccin");
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("--bg-app: #11111b;");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "新建皮肤" }));
    const dialog = await screen.findByRole("dialog");

    // Switch to Colors & Surface tab and induce a low-contrast pair + custom background color.
    fireEvent.click(within(dialog).getByRole("tab", { name: "配色与质感" }));
    const bgAppInput = within(dialog).getByLabelText("--bg-app 颜色值");
    const textPrimaryInput = within(dialog).getByLabelText(
      "--text-primary 颜色值",
    );

    fireEvent.change(bgAppInput, { target: { value: "#121826" } });
    fireEvent.change(textPrimaryInput, { target: { value: "#222a3a" } });

    // Real-time WCAG contrast warnings immediately surface in both header pill and detail box.
    const contrastWarnBox = await within(dialog).findByTestId(
      "studio-contrast-warnings",
    );
    expect(contrastWarnBox.textContent).toContain("--text-primary");
    expect(
      within(dialog).getByTestId("studio-contrast-summary").textContent,
    ).toContain("< 4.5:1");

    // Live preview immediately updates active stylesheet on document!
    await waitFor(() => {
      expect(
        document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
      ).toContain("--bg-app: #121826;");
    });

    // Upload a wallpaper in Background tab -> preview creates Blob URL & sets data-skin-bg-app.
    fireEvent.click(within(dialog).getByRole("tab", { name: "背景图片" }));
    const bgFileInput = within(dialog).getByTestId(
      "bg-upload-input-app",
    ) as HTMLInputElement;
    const wallFile = new File([PNG_BYTES], "wallpaper.png", {
      type: "image/png",
    });
    fireEvent.change(bgFileInput, { target: { files: [wallFile] } });

    await waitFor(() => {
      expect(document.documentElement.dataset.skinBgApp).toBe("true");
      expect(getActiveSkinBlobCount()).toBeGreaterThanOrEqual(1);
    });
    const createdPreviewUrls = createObjectURLSpy.mock.results.map(
      (r) => r.value as string,
    );
    expect(createdPreviewUrls.length).toBeGreaterThanOrEqual(1);

    // Cancel Theme Studio -> original Catppuccin skin MUST be restored losslessly & preview Blob URLs revoked!
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.documentElement.dataset.skin).toBe("catppuccin");
      expect(document.documentElement.dataset.skinBgApp).toBeUndefined();
      expect(
        document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
      ).toContain("--bg-app: #11111b;");
      expect(getActiveSkinBlobCount()).toBe(0);
    });
    for (const url of createdPreviewUrls) {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith(url);
    }
  });

  test("Theme Studio supports fonts, all 19 icon slots, live CSS static alerts, save with preserveExistingAssets, export, and duplicate", async () => {
    const promptSpy = vi
      .spyOn(window, "prompt")
      .mockReturnValue("/tmp/studio-zen.braid-skin");
    const saveSpy = vi.spyOn(api, "skinSaveCustom");
    const exportSpy = vi.spyOn(api, "skinExport");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "新建皮肤" }));
    const dialog = await screen.findByRole("dialog");

    // 1. Basic Info
    fireEvent.change(within(dialog).getByLabelText("皮肤名称"), {
      target: { value: "Studio Zen" },
    });
    fireEvent.change(within(dialog).getByLabelText("皮肤 ID"), {
      target: { value: "studio-zen" },
    });
    fireEvent.change(within(dialog).getByLabelText("作者"), {
      target: { value: "Studio Author" },
    });

    // 2. Background upload
    fireEvent.click(within(dialog).getByRole("tab", { name: "背景图片" }));
    fireEvent.change(within(dialog).getByTestId("bg-upload-input-app"), {
      target: {
        files: [new File([PNG_BYTES], "zen-bg.png", { type: "image/png" })],
      },
    });
    await waitFor(() =>
      expect(within(dialog).getByText("assets/bg/app.png")).toBeTruthy(),
    );

    // 3. Fonts upload (.woff2) -> live preview injects @font-face
    fireEvent.click(within(dialog).getByRole("tab", { name: "字体" }));
    fireEvent.change(within(dialog).getByTestId("font-upload-input-mono"), {
      target: {
        files: [
          new File([WOFF2_BYTES], "MapleMono.woff2", { type: "font/woff2" }),
        ],
      },
    });
    await waitFor(() => {
      expect(within(dialog).getByText("MapleMono")).toBeTruthy();
      expect(
        document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
      ).toContain("@font-face");
    });

    // 4. Icon slots -> verify all 19 slots are exposed and upload SVG to navSettings
    fireEvent.click(within(dialog).getByRole("tab", { name: "图标插槽" }));
    for (const slot of ALL_SKIN_ICON_SLOTS) {
      expect(
        within(dialog).getByTestId(`icon-upload-input-${slot}`),
      ).toBeTruthy();
    }
    fireEvent.change(
      within(dialog).getByTestId("icon-upload-input-navSettings"),
      {
        target: {
          files: [new File([SVG_BYTES], "gear.svg", { type: "image/svg+xml" })],
        },
      },
    );
    await waitFor(() =>
      expect(
        within(dialog).getByText("assets/icons/navSettings.svg"),
      ).toBeTruthy(),
    );

    // 5. Advanced CSS -> static security alert on @import / external URL, clears when valid
    fireEvent.click(within(dialog).getByRole("tab", { name: "高级 CSS" }));
    const cssBox = within(dialog).getByLabelText("受控 custom.css（可选）");
    fireEvent.change(cssBox, {
      target: {
        value: '@import url("https://evil.example/a.css");',
      },
    });
    const alerts = await within(dialog).findByTestId("studio-css-alerts");
    expect(alerts.textContent).toContain("@import");
    expect(
      (
        within(dialog).getByRole("button", {
          name: "保存并应用",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Replace with valid local asset:// CSS
    fireEvent.change(cssBox, {
      target: {
        value:
          '.shell-main { border-color: var(--accent); background-image: url("asset://assets/bg/app.png"); }',
      },
    });
    expect(await within(dialog).findByTestId("studio-css-valid")).toBeTruthy();

    // 6. Save & Apply -> persists via skinSaveCustom and applies immediately
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并应用" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.documentElement.dataset.skin).toBe("studio-zen");
    });
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        preserveExistingAssets: false,
        manifest: expect.objectContaining({
          id: "studio-zen",
          name: "Studio Zen",
        }),
      }),
    );

    // 7. Re-open existing custom skin in Edit mode -> preserveExistingAssets=true + Export .braid-skin!
    saveSpy.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: "编辑皮肤 Studio Zen" }),
    );
    const editDialog = await screen.findByRole("dialog");
    fireEvent.change(within(editDialog).getByLabelText("简介"), {
      target: { value: "Updated description" },
    });
    fireEvent.click(
      within(editDialog).getByRole("button", { name: "导出 .braid-skin" }),
    );
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ preserveExistingAssets: true }),
      );
      expect(exportSpy).toHaveBeenCalledWith(
        "studio-zen",
        "/tmp/studio-zen.braid-skin",
      );
    });
    expect(promptSpy).toHaveBeenCalled();
    fireEvent.click(within(editDialog).getByRole("button", { name: "取消" }));

    // 8. Duplicate built-in Nord skin -> opens prefilled copy ID "nord-custom"
    fireEvent.click(
      screen.getByRole("button", { name: "复制并编辑皮肤 Nord" }),
    );
    const dupDialog = await screen.findByRole("dialog");
    expect(
      (within(dupDialog).getByLabelText("皮肤 ID") as HTMLInputElement).value,
    ).toBe("nord-custom");
    fireEvent.click(within(dupDialog).getByRole("button", { name: "取消" }));
  });

  test("Community Skin Store enforces zero background polling on Installed tab, supports filtering, SHA-256 install, one-click update, and custom HTTPS sources", async () => {
    const fetchSpy = vi.spyOn(api, "skinRegistryFetch");
    const installSpy = vi.spyOn(api, "skinRegistryInstall");
    const saveSourcesSpy = vi.spyOn(api, "skinRegistrySaveSources");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Red line: ZERO network requests while on Installed tab!
    expect(
      screen.getByRole("tab", { name: "已安装" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Pre-install an older version (1.0.0) of cyber-glyphs so the store marks updateAvailable!
    await act(async () => {
      await useSkinsStore.getState().installFromJson(
        JSON.stringify({
          schemaVersion: 1,
          id: "cyber-glyphs",
          name: "Cyber Glyphs",
          version: "1.0.0",
          variants: {
            dark: { "--bg-app": "#0b111c", "--text-primary": "#e6f1ff" },
          },
        }),
      );
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Switch into Discover Skins tab -> triggers ONE on-demand fetch!
    fireEvent.click(screen.getByRole("tab", { name: "发现皮肤" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    const discoverPanel = await screen.findByTestId("skin-discover-panel");
    expect(within(discoverPanel).getByText("Midnight Sakura")).toBeTruthy();
    expect(within(discoverPanel).getByText("Solar Paper")).toBeTruthy();
    expect(within(discoverPanel).getByText("Cyber Glyphs")).toBeTruthy();
    expect(
      within(discoverPanel).getByTestId("remote-sha-midnight-sakura")
        .textContent,
    ).toContain("SHA-256");

    // Cyber Glyphs shows one-click Update button (1.0.0 -> 2.1.0)!
    const cyberCard = discoverPanel.querySelector(
      '[data-remote-skin-id="cyber-glyphs"]',
    ) as HTMLElement;
    expect(
      within(cyberCard).getByRole("button", { name: "更新至 v2.1.0" }),
    ).toBeTruthy();

    // Tag filter: Light shows only Solar Paper & Cyber Glyphs (hides Midnight Sakura)
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "浅色" }),
    );
    expect(within(discoverPanel).queryByText("Midnight Sakura")).toBeNull();
    expect(within(discoverPanel).getByText("Solar Paper")).toBeTruthy();

    // Tag filter: Custom Fonts shows Solar Paper
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "自定义字体" }),
    );
    expect(within(discoverPanel).getByText("Solar Paper")).toBeTruthy();
    expect(within(discoverPanel).queryByText("Cyber Glyphs")).toBeNull();

    // Reset filter to All and search by keyword
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "全部" }),
    );
    fireEvent.change(within(discoverPanel).getByLabelText("搜索社区皮肤"), {
      target: { value: "Sakura" },
    });
    expect(within(discoverPanel).getByText("Midnight Sakura")).toBeTruthy();
    expect(within(discoverPanel).queryByText("Solar Paper")).toBeNull();

    // Install Midnight Sakura from store
    const sakuraCard = discoverPanel.querySelector(
      '[data-remote-skin-id="midnight-sakura"]',
    ) as HTMLElement;
    fireEvent.click(within(sakuraCard).getByRole("button", { name: "安装" }));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith("official", "midnight-sakura");
      expect(within(sakuraCard).getByText("已安装")).toBeTruthy();
    });

    // Clear search and one-click update Cyber Glyphs to v2.1.0
    fireEvent.change(within(discoverPanel).getByLabelText("搜索社区皮肤"), {
      target: { value: "" },
    });
    const refreshedCyberCard = discoverPanel.querySelector(
      '[data-remote-skin-id="cyber-glyphs"]',
    ) as HTMLElement;
    fireEvent.click(
      within(refreshedCyberCard).getByRole("button", { name: "更新至 v2.1.0" }),
    );
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith("official", "cyber-glyphs");
      expect(within(refreshedCyberCard).getByText("已安装")).toBeTruthy();
    });

    // Open Manage Sources dialog: reject http:// URL, add valid https:// source, save & refresh!
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "管理皮肤源" }),
    );
    const regDialog = await screen.findByRole("dialog", { name: "管理皮肤源" });
    // Built-in official source cannot be deleted
    expect(
      within(regDialog).queryByRole("button", {
        name: /删除皮肤源 Braid Official/,
      }),
    ).toBeNull();

    fireEvent.change(within(regDialog).getByLabelText("源名称"), {
      target: { value: "Team Skins" },
    });
    fireEvent.change(
      within(regDialog).getByLabelText("registry.json 地址（仅限 https://）"),
      { target: { value: "http://insecure.example/registry.json" } },
    );
    fireEvent.click(within(regDialog).getByRole("button", { name: "添加源" }));
    expect(within(regDialog).getByRole("alert").textContent).toContain(
      "https://",
    );

    fireEvent.change(
      within(regDialog).getByLabelText("registry.json 地址（仅限 https://）"),
      { target: { value: "https://skins.team.dev/registry.json" } },
    );
    fireEvent.click(within(regDialog).getByRole("button", { name: "添加源" }));
    expect(
      within(regDialog).getByText("https://skins.team.dev/registry.json"),
    ).toBeTruthy();

    fireEvent.click(
      within(regDialog).getByRole("button", { name: "保存皮肤源" }),
    );
    await waitFor(() => {
      expect(saveSourcesSpy).toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    // 34 official + 1 custom source skin = 35 entries -> 9/9/9/8 across 4 pages.
    const discoverPagination = within(discoverPanel).getByTestId(
      "skins-discover-pagination",
    );
    expect(discoverPagination.textContent).toContain("第 1 / 4 页");
    expect(discoverPanel.querySelectorAll("li.skin-card--remote").length).toBe(
      9,
    );
    for (const page of [2, 3]) {
      fireEvent.click(
        within(discoverPagination).getByRole("button", { name: "下一页" }),
      );
      await waitFor(() => {
        expect(discoverPagination.textContent).toContain(`第 ${page} / 4 页`);
        expect(
          discoverPanel.querySelectorAll("li.skin-card--remote").length,
        ).toBe(9);
      });
    }
    fireEvent.click(
      within(discoverPagination).getByRole("button", { name: "下一页" }),
    );
    await waitFor(() => {
      expect(discoverPagination.textContent).toContain("第 4 / 4 页");
      expect(
        within(discoverPanel).getByText("Team Skins Featured"),
      ).toBeTruthy();
      expect(
        discoverPanel.querySelectorAll("li.skin-card--remote").length,
      ).toBe(8);
    });
    // Searching resets back to page 1 and hides pagination when results fit one page.
    fireEvent.change(within(discoverPanel).getByLabelText("搜索社区皮肤"), {
      target: { value: "Team Skins" },
    });
    expect(within(discoverPanel).getByText("Team Skins Featured")).toBeTruthy();
    expect(
      within(discoverPanel).queryByTestId("skins-discover-pagination"),
    ).toBeNull();
    fireEvent.change(within(discoverPanel).getByLabelText("搜索社区皮肤"), {
      target: { value: "" },
    });

    // Explicit Refresh triggers another fetch & displays source-level errors gracefully
    fetchSpy.mockResolvedValueOnce({
      fetchedAt: Date.now(),
      sources: await api.skinRegistryListSources(),
      entries: [],
      errors: [
        {
          sourceId: "broken-mirror",
          sourceName: "Broken Mirror",
          url: "https://broken.example/registry.json",
          message: "Invalid registry JSON",
        },
      ],
    });
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "刷新" }),
    );
    const errBanner = await within(discoverPanel).findByTestId(
      "skin-store-source-errors",
    );
    expect(errBanner.textContent).toContain("Broken Mirror");
  });

  test("Marketplace ships curated styles including anime, nature, city, art-movement, retro-tech, and live-snowfall skins with verified hashes, rich assets, single-polarity lock, and controlled CSS", async () => {
    const catalog = await api.skinRegistryFetch();
    expect(catalog.errors).toEqual([]);
    const ids = catalog.entries.map((entry) => entry.id);
    for (const expectedId of [
      "midnight-sakura",
      "solar-paper",
      "cyber-glyphs",
      "evergreen-mist",
      "terracotta-dusk",
      "ink-wash",
      "neon-arcade",
      "ocean-abyss",
      "espresso-latte",
      "starlight-idol",
      "haru-academy",
      "prism-wish",
      "mecha-hangar",
      "summer-matsuri",
      "manga-panel",
      "alpine-dawn",
      "autumn-woods",
      "lavender-breeze",
      "aurora-tundra",
      "rain-city",
      "old-town-water",
      "parisian-morning",
      "harbor-dusk",
      "bauhaus-grid",
      "art-deco-noir",
      "memphis-pop",
      "dunhuang-mural",
      "blueprint-draft",
      "amber-crt",
      "steampunk-brass",
      "cosmic-nebula",
      "winter-snow",
      "windmill-coast",
      "coral-aquarium",
    ]) {
      expect(ids).toContain(expectedId);
    }
    for (const entry of catalog.entries) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.version.length).toBeGreaterThan(0);
      expect(entry.previewSwatches.length).toBeGreaterThanOrEqual(4);
    }
    const evergreen = catalog.entries.find(
      (entry) => entry.id === "evergreen-mist",
    );
    expect(evergreen?.tags).toEqual(
      expect.arrayContaining(["dark", "light", "background", "icons"]),
    );

    // Install & activate rich skin: wallpaper layer + SVG icon slots load from generated assets.
    await act(async () => {
      const installed = await api.skinRegistryInstall(
        "official",
        "evergreen-mist",
      );
      expect(installed.id).toBe("evergreen-mist");
      expect(installed.hasBackground).toBe(true);
      expect(installed.hasIcons).toBe(true);
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("evergreen-mist");
    });
    expect(document.documentElement.dataset.skin).toBe("evergreen-mist");
    expect(document.documentElement.dataset.skinBgApp).toBe("true");
    expect(getActiveSkinBlobCount()).toBeGreaterThanOrEqual(2);

    render(<SkinIcon slot="navNewChat" />);
    await waitFor(() => {
      expect(
        document.querySelector('[data-skin-icon="svg"] svg'),
      ).not.toBeNull();
    });
    // Rust-stripped SVG assets omit xmlns; renderer must restore the SVG namespace.
    expect(
      document.querySelector('[data-skin-icon="svg"] svg')?.namespaceURI,
    ).toBe("http://www.w3.org/2000/svg");

    // Controlled custom.css stays off until explicitly enabled.
    await act(async () => {
      const installed = await api.skinRegistryInstall("official", "ink-wash");
      expect(installed.hasCustomCss).toBe(true);
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("ink-wash");
    });
    expect(document.documentElement.dataset.skin).toBe("ink-wash");
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).not.toContain("::selection");
    await act(async () => {
      await useSkinsStore.getState().setAllowCustomCss(true);
    });
    expect(
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
    ).toContain("::selection");

    // Single-polarity dark skin locks data-theme even while user preference is light.
    await act(async () => {
      await useSettingsStore
        .getState()
        .save({ theme: "light", locale: "zh-CN" });
      await api.skinRegistryInstall("official", "neon-arcade");
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("neon-arcade");
    });
    expect(document.documentElement.dataset.skin).toBe("neon-arcade");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // WP-134: light-only art skin locks light while the user prefers dark, and
    // expressive effects + background motion survive the mock store install.
    await act(async () => {
      await useSettingsStore
        .getState()
        .save({ theme: "dark", locale: "zh-CN" });
      await api.skinRegistryInstall("official", "memphis-pop");
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("memphis-pop");
    });
    expect(document.documentElement.dataset.skin).toBe("memphis-pop");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.skinRunningEffect).toBe("sparkle");
    expect(document.documentElement.dataset.skinDockStyle).toBe("floating");
    expect(document.documentElement.dataset.skinBgMotion).toBe("particles");

    // Retro dark-only skin installs its extra statusRunning icon slot.
    await act(async () => {
      const installed = await api.skinRegistryInstall("official", "amber-crt");
      expect(installed.hasBackground).toBe(true);
      expect(installed.hasIcons).toBe(true);
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("amber-crt");
    });
    expect(document.documentElement.dataset.skin).toBe("amber-crt");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.skinCodeTheme).toBe(
      "gruvbox-dark-medium",
    );

    // Layer 1 decoupled upgrade: winter-snow installs as v2.5.0 with
    // HD WebP artwork, native `snow` motion kind, pixel-locked sceneEffects, composer glass,
    // bespoke effects.css, and 6 animated status icon slots.
    const winterEntry = catalog.entries.find(
      (entry) => entry.id === "winter-snow",
    );
    expect(winterEntry?.version).toBe("2.5.0");
    expect(winterEntry?.minAppVersion).toBe("0.8.8");
    expect(winterEntry?.tags).toContain("hd");

    for (const [livingId, expectedVer] of [
      ["winter-snow", "2.5.0"],
      ["midnight-sakura", "2.5.0"],
      ["old-town-water", "2.5.0"],
      ["harbor-dusk", "2.5.0"],
      ["cosmic-nebula", "2.4.0"],
    ] as const) {
      const livingEntry = catalog.entries.find((e) => e.id === livingId);
      expect(livingEntry?.version).toBe(expectedVer);
      expect(livingEntry?.tags).toContain("hd");
    }

    const hdSkins = catalog.entries.filter((entry) =>
      entry.tags.includes("hd"),
    );
    expect(hdSkins.length).toBeGreaterThanOrEqual(30);
    for (const expectedHdId of [
      "amber-crt",
      "art-deco-noir",
      "bauhaus-grid",
      "blueprint-draft",
      "dunhuang-mural",
      "espresso-latte",
      "evergreen-mist",
      "haru-academy",
      "ink-wash",
      "manga-panel",
      "mecha-hangar",
      "memphis-pop",
      "neon-arcade",
      "parisian-morning",
      "prism-wish",
      "steampunk-brass",
      "summer-matsuri",
      "terracotta-dusk",
    ]) {
      const upgraded = catalog.entries.find((e) => e.id === expectedHdId);
      const expectedVersion =
        expectedHdId === "blueprint-draft"
          ? "2.3.0"
          : expectedHdId === "bauhaus-grid" || expectedHdId === "dunhuang-mural"
            ? "2.2.0"
            : "2.1.0";
      expect(upgraded?.version).toBe(expectedVersion);
      expect(upgraded?.tags).toContain("hd");
    }

    await act(async () => {
      const installed = await api.skinRegistryInstall(
        "official",
        "winter-snow",
      );
      expect(installed.id).toBe("winter-snow");
      expect(installed.version).toBe("2.5.0");
      expect(installed.hasBackground).toBe(true);
      expect(installed.hasIcons).toBe(true);
      expect(installed.hasEffectsCss).toBe(true);
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin("winter-snow");
    });
    expect(document.documentElement.dataset.skin).toBe("winter-snow");
    expect(document.documentElement.dataset.skinBgMotion).toBe("snow");
    expect(document.documentElement.dataset.skinComposerGlass).toBe("true");
    expect(document.documentElement.dataset.skinComposerStyle).toBe("glass");
    expect(document.documentElement.dataset.skinComposerEffect).toBe("glow");
    expect(
      useSkinsStore.getState().sceneBackdrop?.effects.length,
    ).toBeGreaterThanOrEqual(10);
    const winterStyleCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(winterStyleCss).toContain("--skin-panel-blur: 4px;");
    expect(winterStyleCss).toContain("--skin-composer-blur: 14px;");
    expect(winterStyleCss).toContain("--skin-composer-opacity: 0.6;");
    // User preference is still dark from the Memphis check above -> dark variant + Nord.
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.skinLockedTheme).toBeUndefined();
    expect(document.documentElement.dataset.skinCodeTheme).toBe("nord");
    expect(useSkinsStore.getState().backgroundMotion).toEqual({
      kind: "snow",
      intensity: 0.75,
      speed: 0.85,
    });
  });

  test("Windmill Coast v3.0.0 activates looping video, declarative Layer 2 sceneLayers sails, static preview, sea shimmer, effects.css, and frosted composer", async () => {
    const installed = await api.skinRegistryInstall(
      "official",
      "windmill-coast",
    );
    expect(installed.version).toBe("3.0.0");
    expect(installed.hasEffectsCss).toBe(true);
    expect(installed.previewAsset).toBe("assets/backgrounds/coast.webp");
    expect(installed.contrastWarningCount).toBe(0);
    await act(async () => {
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin(installed.id);
    });
    const {
      videoBackdrop,
      sceneBackdrop,
      backgroundMotion,
      composerStyle,
      composerEffect,
    } = useSkinsStore.getState();
    expect(videoBackdrop?.mimeType).toBe("video/webm");
    expect(backgroundMotion).toBeNull();
    expect(videoBackdrop?.posterUrl).toMatch(/^blob:/);
    expect(sceneBackdrop?.layers).toHaveLength(3);
    expect(sceneBackdrop?.layers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "windmill-shadow",
          assetUrl: expect.stringMatching(/^blob:/),
          motion: expect.objectContaining({
            kind: "rotate",
            syncGroup: "windmill-main",
          }),
        }),
        expect.objectContaining({
          id: "windmill-sails",
          assetUrl: expect.stringMatching(/^blob:/),
          motion: expect.objectContaining({
            kind: "rotate",
            syncGroup: "windmill-main",
          }),
        }),
      ]),
    );
    expect(sceneBackdrop?.effects).toContainEqual(
      expect.objectContaining({ kind: "shimmer" }),
    );
    expect(composerStyle).toBe("glass");
    expect(composerEffect).toBe("shimmer");
    expect(document.documentElement.dataset.skinComposerGlass).toBe("true");
    expect(document.documentElement.dataset.skinComposerStyle).toBe("glass");
    expect(document.documentElement.dataset.skinComposerEffect).toBe("shimmer");
    const windmillCss =
      document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
    expect(windmillCss).toContain("--skin-composer-opacity: 0.56;");
    expect(windmillCss).toContain("--skin-composer-blur: 12px;");

    // Verify Coral Aquarium v3.0.0 hydrates Layer 3 sceneSandbox + Layer 1 effects.css in mock catalog.
    const coral = await api.skinRegistryInstall("official", "coral-aquarium");
    expect(coral.version).toBe("3.0.0");
    expect(coral.hasEffectsCss).toBe(true);
    expect(coral.hasSceneSandbox).toBe(true);
    await act(async () => {
      await useSkinsStore.getState().load();
      await useSkinsStore.getState().selectSkin(coral.id);
    });
    const coralState = useSkinsStore.getState();
    expect(coralState.backgroundMotion).toBeNull();
    expect(coralState.sceneSandbox?.entry).toBe("scene/index.html");
    expect(coralState.sceneSandbox?.html).toContain("<canvas");
  });

  test("Theme Studio configures composer glass, style, and dynamic effect with live preview and persistence", async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const saveSpy = vi.spyOn(api, "skinSaveCustom");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "新建皮肤" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("皮肤名称"), {
      target: { value: "Frosted Composer Studio" },
    });
    fireEvent.change(within(dialog).getByLabelText("皮肤 ID"), {
      target: { value: "frosted-composer-studio" },
    });

    // Colors & Surface tab: set composer frosted glass sliders
    fireEvent.click(within(dialog).getByRole("tab", { name: "配色与质感" }));
    const composerOpacityInput =
      within(dialog).getByLabelText(/输入框不透明度/);
    const composerBlurInput = within(dialog).getByLabelText(/输入框毛玻璃模糊/);
    fireEvent.change(composerOpacityInput, { target: { value: "0.58" } });
    fireEvent.change(composerBlurInput, { target: { value: "16" } });

    await waitFor(() => {
      const css =
        document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent ?? "";
      expect(css).toContain("--skin-composer-opacity: 0.58;");
      expect(css).toContain("--skin-composer-blur: 16px;");
      expect(document.documentElement.dataset.skinComposerGlass).toBe("true");
    });

    // Effects tab: choose composerStyle = "pill" and composerEffect = "aurora"
    fireEvent.click(within(dialog).getByRole("tab", { name: "动效与样式" }));
    const pickOption = async (label: string, optionName: string) => {
      const trigger = within(dialog).getByRole("combobox", { name: label });
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: optionName }));
    };
    await pickOption("输入框样式", "圆润胶囊（pill）");
    await pickOption("输入框动态效果", "极光微彩底纹（aurora）");

    await waitFor(() => {
      expect(document.documentElement.dataset.skinComposerStyle).toBe("pill");
      expect(document.documentElement.dataset.skinComposerEffect).toBe(
        "aurora",
      );
    });

    // Save & Apply -> persists manifest fields and applies to runtime store
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并应用" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.documentElement.dataset.skin).toBe(
        "frosted-composer-studio",
      );
    });
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        manifest: expect.objectContaining({
          id: "frosted-composer-studio",
          background: expect.objectContaining({
            composerOpacity: 0.58,
            composerBlurPx: 16,
          }),
          effects: expect.objectContaining({
            composerStyle: "pill",
            composerEffect: "aurora",
          }),
        }),
      }),
    );
    expect(useSkinsStore.getState().composerStyle).toBe("pill");
    expect(useSkinsStore.getState().composerEffect).toBe("aurora");

    // Switching back to default cleans up all composer dataset attributes
    await act(async () => {
      await useSkinsStore.getState().selectSkin("default");
    });
    expect(document.documentElement.dataset.skinComposerGlass).toBeUndefined();
    expect(document.documentElement.dataset.skinComposerStyle).toBeUndefined();
    expect(document.documentElement.dataset.skinComposerEffect).toBeUndefined();
  });

  test("static CSS inspector detects all forbidden directives and Studio/Store meet English a11y checks", async () => {
    const issues = inspectCustomCssIssues(
      '@import "a.css"; .a { background: url("https://evil.com/x.png"); width: expression(1); } </style>',
      new Set(["assets/bg/app.png"]),
    );
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("forbiddenImport");
    expect(codes).toContain("forbiddenExternalUrl");
    expect(codes).toContain("forbiddenExpression");
    expect(codes).toContain("forbiddenStyleClose");

    const missingRef = inspectCustomCssIssues(
      '.a { background: url("asset://assets/bg/missing.png"); }',
      new Set(["assets/bg/app.png"]),
    );
    expect(missingRef.map((i) => i.code)).toContain("missingAssetRef");

    // Verify English locale renders cleanly and all icon buttons remain accessible.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    const { container } = render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "New Skin" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Installed" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Discover Skins" })).toBeTruthy();
    assertAllIconButtonsAccessible(container);

    fireEvent.click(screen.getByRole("button", { name: "New Skin" }));
    const studioDialog = await screen.findByRole("dialog");
    assertAllIconButtonsAccessible(studioDialog);
    fireEvent.click(
      within(studioDialog).getByRole("button", { name: "Cancel" }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Discover Skins" }));
    await screen.findByTestId("skin-discover-panel");
    assertAllIconButtonsAccessible(container);
  });

  test("Theme Studio effects/motion block live-previews attributes, enforces GIF header checks, and Cancel restores Catppuccin losslessly", async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await act(async () => {
      await useSkinsStore.getState().selectSkin("catppuccin");
    });
    expect(document.documentElement.dataset.skin).toBe("catppuccin");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "新建皮肤" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("tab", { name: "动效与样式" }));

    const pickOption = async (label: string, optionName: string) => {
      const trigger = within(dialog).getByRole("combobox", { name: label });
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: optionName }));
    };

    await pickOption("会话运行指示动效", "星芒闪烁（sparkle）");
    await pickOption("左侧 Dock 栏风格", "微光描边高亮（glow）");
    await pickOption("项目文件夹样式", "圆角胶囊头（badge）");
    await pickOption("动态背景预设", "花瓣飘落（petals）");

    await waitFor(() => {
      expect(document.documentElement.dataset.skinRunningEffect).toBe(
        "sparkle",
      );
      expect(document.documentElement.dataset.skinDockStyle).toBe("glow");
      expect(document.documentElement.dataset.skinFolderStyle).toBe("badge");
      expect(document.documentElement.dataset.skinBgMotion).toBe("petals");
    });

    fireEvent.change(within(dialog).getByLabelText("动态背景强度"), {
      target: { value: "0.8" },
    });
    fireEvent.change(within(dialog).getByLabelText("动态背景速度"), {
      target: { value: "1.5" },
    });
    await waitFor(() => {
      expect(useSkinsStore.getState().backgroundMotion).toEqual({
        kind: "petals",
        intensity: 0.8,
        speed: 1.5,
      });
    });

    fireEvent.click(within(dialog).getByRole("tab", { name: "图标插槽" }));
    const uploadInput = within(dialog).getByTestId(
      "icon-upload-input-statusRunning",
    ) as HTMLInputElement;
    expect(uploadInput.accept).toContain(".gif");

    fireEvent.change(uploadInput, {
      target: {
        files: [new File(["NOTGIF"], "forged.gif", { type: "image/gif" })],
      },
    });
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "GIF87a/GIF89a",
      );
    });

    const validGif = Uint8Array.from(
      "GIF89a\x01\x00\x01\x00\x00\x00\x00;",
      (c) => c.charCodeAt(0),
    );
    fireEvent.change(uploadInput, {
      target: {
        files: [new File([validGif], "pulse.gif", { type: "image/gif" })],
      },
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("assets/icons/statusRunning.gif"),
      ).toBeTruthy();
      expect(useSkinsStore.getState().iconAssets.statusRunning?.kind).toBe(
        "image",
      );
    });

    const createdUrls = createObjectURLSpy.mock.results.map(
      (result) => result.value as string,
    );
    expect(createdUrls.length).toBeGreaterThanOrEqual(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.documentElement.dataset.skin).toBe("catppuccin");
      expect(
        document.documentElement.dataset.skinRunningEffect,
      ).toBeUndefined();
      expect(document.documentElement.dataset.skinDockStyle).toBeUndefined();
      expect(document.documentElement.dataset.skinFolderStyle).toBeUndefined();
      expect(document.documentElement.dataset.skinBgMotion).toBeUndefined();
      expect(useSkinsStore.getState().backgroundMotion).toBeNull();
      expect(useSkinsStore.getState().iconAssets.statusRunning).toBeUndefined();
      expect(getActiveSkinBlobCount()).toBe(0);
      expect(
        document.getElementById(ACTIVE_SKIN_STYLE_ID)?.textContent,
      ).toContain("--bg-app: #11111b;");
    });
    for (const url of createdUrls) {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith(url);
    }
  });

  test("Community Skin Store opens a large preview modal with effect summary and one-click install while staying zero-polling", async () => {
    const fetchSpy = vi.spyOn(api, "skinRegistryFetch");
    const installSpy = vi.spyOn(api, "skinRegistryInstall");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "发现皮肤" }));
    const discoverPanel = await screen.findByTestId("skin-discover-panel");
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(
      within(discoverPanel).getByRole("button", {
        name: "查看皮肤「Midnight Sakura」大图预览",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Midnight Sakura")).toBeTruthy();
    expect(within(dialog).getByText("花瓣飘落（petals）")).toBeTruthy();
    expect(within(dialog).getByText("动态背景动效")).toBeTruthy();
    expect(within(dialog).getByText(/这里显示静态预览/)).toBeTruthy();
    expect(
      dialog.querySelector(".skin-store-preview-large-swatches"),
    ).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "安装" }));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith("official", "midnight-sakura");
      expect(within(dialog).getByRole("button", { name: "应用" })).toBeTruthy();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  test("Community Skin Store supports style tag multi-filtering, card tag click filtering, count pill, and refresh toast", async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "发现皮肤" }));
    const discoverPanel = await screen.findByTestId("skin-discover-panel");
    await waitFor(() => {
      expect(
        within(discoverPanel).getByTestId("skins-discover-count").textContent,
      ).toBe("共 34 套");
    });

    // Style tag filter bar lists core style tags with accurate counts
    const tagBar = within(discoverPanel).getByTestId(
      "skins-discover-tag-filters",
    );
    const animeChip = tagBar.querySelector(
      '[data-tag-key="anime"]',
    ) as HTMLButtonElement;
    const cyberChip = tagBar.querySelector(
      '[data-tag-key="cyber"]',
    ) as HTMLButtonElement;
    expect(animeChip).not.toBeNull();
    expect(cyberChip).not.toBeNull();
    expect(animeChip.textContent).toContain("二次元");
    expect(animeChip.textContent).toContain("7");

    // Click "二次元" -> filters to 7 anime skins on 1 page
    fireEvent.click(animeChip);
    expect(
      within(discoverPanel).getByTestId("skins-discover-count").textContent,
    ).toBe("已筛选 7 / 34 套");
    expect(within(discoverPanel).getByText("Midnight Sakura")).toBeTruthy();
    expect(within(discoverPanel).getByText("Mecha Hangar")).toBeTruthy();
    expect(within(discoverPanel).queryByText("Alpine Dawn")).toBeNull();

    // Multi-tag AND: click "赛博科幻" on Mecha Hangar card -> narrows to only Mecha Hangar
    const mechaCard = discoverPanel.querySelector(
      '[data-remote-skin-id="mecha-hangar"]',
    ) as HTMLElement;
    fireEvent.click(
      within(mechaCard).getByRole("button", { name: "按标签「赛博科幻」筛选" }),
    );
    expect(
      within(discoverPanel).getByTestId("skins-discover-count").textContent,
    ).toBe("已筛选 1 / 34 套");
    expect(within(discoverPanel).getByText("Mecha Hangar")).toBeTruthy();
    expect(within(discoverPanel).queryByText("Midnight Sakura")).toBeNull();

    // Clear tags restores all 34 skins
    fireEvent.click(within(tagBar).getByRole("button", { name: "清空标签" }));
    expect(
      within(discoverPanel).getByTestId("skins-discover-count").textContent,
    ).toBe("共 34 套");

    // Dismiss any leftover toasts from earlier tests so ToastViewport shows the refresh toast.
    while (true) {
      const btn = document.querySelector<HTMLButtonElement>(".ui-toast button");
      if (!btn) break;
      fireEvent.click(btn);
    }

    // Explicit Refresh triggers a toast showing the refreshed catalog count
    fireEvent.click(
      within(discoverPanel).getByRole("button", { name: "刷新" }),
    );
    await waitFor(() => {
      expect(screen.getByText("已刷新社区皮肤目录（共 34 套）")).toBeTruthy();
    });
  });

  test("Community Skin Store blocks skins whose minAppVersion exceeds current app version on both cards and preview modal", async () => {
    // Pure semver comparison edge cases
    expect(isAppVersionBelowMin("0.7.5", null)).toBe(false);
    expect(isAppVersionBelowMin("0.7.5", "")).toBe(false);
    expect(isAppVersionBelowMin("0.7.5", "0.6.0")).toBe(false);
    expect(isAppVersionBelowMin("0.7.5", "0.7.5")).toBe(false);
    expect(isAppVersionBelowMin("0.7.5", "0.7.6")).toBe(true);
    expect(isAppVersionBelowMin("0.7.5", "99.0.0")).toBe(true);
    expect(isAppVersionBelowMin("0.7.5", "v0.8.0")).toBe(true);
    expect(isAppVersionBelowMin("0.7.5-beta.1", "0.7.5")).toBe(true);

    const sources = await api.skinRegistryListSources();
    const fetchSpy = vi.spyOn(api, "skinRegistryFetch").mockResolvedValue({
      fetchedAt: Date.now(),
      sources,
      errors: [],
      entries: [
        {
          id: "future-nebula",
          name: "Future Nebula",
          author: "Future Lab",
          version: "3.0.0",
          description: "Requires a newer Braid release.",
          tags: ["dark", "hd"],
          previewSwatches: ["#0b1020", "#162038", "#e8f1ff", "#38bdf8"],
          previewImageUrl: null,
          downloadUrl: "https://example.com/future-nebula.braid-skin",
          sha256: "a".repeat(64),
          sizeBytes: 120_000,
          minAppVersion: "99.0.0",
          registryId: "official",
          installedVersion: null,
          updateAvailable: false,
        },
        {
          id: "future-update-skin",
          name: "Future Update Skin",
          author: "Future Lab",
          version: "2.0.0",
          description: "Update requires a newer Braid release.",
          tags: ["dark"],
          previewSwatches: ["#101218", "#1c202a", "#edf2ff", "#a78bfa"],
          previewImageUrl: null,
          downloadUrl: "https://example.com/future-update.braid-skin",
          sha256: "b".repeat(64),
          sizeBytes: 80_000,
          minAppVersion: "99.1.0",
          registryId: "official",
          installedVersion: "1.0.0",
          updateAvailable: true,
        },
        {
          id: "compatible-skin",
          name: "Compatible Skin",
          author: "Braid Community",
          version: "2.0.0",
          description: "Works on current Braid.",
          tags: ["dark", "hd"],
          previewSwatches: ["#12141a", "#1c2029", "#f0f4ff", "#60a5fa"],
          previewImageUrl: null,
          downloadUrl: "https://example.com/compatible.braid-skin",
          sha256: "c".repeat(64),
          sizeBytes: 64_000,
          minAppVersion: "0.7.5",
          registryId: "official",
          installedVersion: null,
          updateAvailable: false,
        },
      ],
    });
    const installSpy = vi.spyOn(api, "skinRegistryInstall");

    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "发现皮肤" }));
    const discoverPanel = await screen.findByTestId("skin-discover-panel");
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    // 1. Fresh install incompatible card shows warning badge and disables Install button.
    const futureCard = discoverPanel.querySelector(
      '[data-remote-skin-id="future-nebula"]',
    ) as HTMLElement;
    expect(
      within(futureCard).getByTestId("remote-min-version-future-nebula")
        .textContent,
    ).toContain("需 Braid v99.0.0+");
    const futureInstallBtn = within(futureCard).getByRole("button", {
      name: "安装",
    }) as HTMLButtonElement;
    expect(futureInstallBtn.disabled).toBe(true);
    fireEvent.click(futureInstallBtn);
    expect(installSpy).not.toHaveBeenCalled();

    // 2. Update-available incompatible card disables Update button too.
    const updateCard = discoverPanel.querySelector(
      '[data-remote-skin-id="future-update-skin"]',
    ) as HTMLElement;
    expect(
      within(updateCard).getByTestId("remote-min-version-future-update-skin")
        .textContent,
    ).toContain("需 Braid v99.1.0+");
    const futureUpdateBtn = within(updateCard).getByRole("button", {
      name: "更新至 v2.0.0",
    }) as HTMLButtonElement;
    expect(futureUpdateBtn.disabled).toBe(true);

    // 3. Compatible card has NO warning badge and keeps Install enabled.
    const compatCard = discoverPanel.querySelector(
      '[data-remote-skin-id="compatible-skin"]',
    ) as HTMLElement;
    expect(
      within(compatCard).queryByTestId("remote-min-version-compatible-skin"),
    ).toBeNull();
    expect(
      (
        within(compatCard).getByRole("button", {
          name: "安装",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);

    // 4. Preview modal for incompatible skin also surfaces version badge & disables Install.
    fireEvent.click(
      within(futureCard).getByRole("button", {
        name: "查看皮肤「Future Nebula」大图预览",
      }),
    );
    const previewDialog = await screen.findByRole("dialog");
    expect(
      within(previewDialog).getByTestId("preview-min-version-future-nebula")
        .textContent,
    ).toContain("需 Braid v99.0.0+");
    expect(
      (
        within(previewDialog).getByRole("button", {
          name: "安装",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(
      within(previewDialog).getByRole("button", { name: "关闭" }),
    );

    // 5. English locale renders "Requires Braid v99.0.0+".
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      within(futureCard).getByTestId("remote-min-version-future-nebula")
        .textContent,
    ).toContain("Requires Braid v99.0.0+");
  });

  test("Skin Studio validates WebM/MP4 magic headers & 15 MiB limit, live-previews video wallpaper with poster, and rolls back cleanly on cancel", async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <SkinsSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "新建皮肤" }));
    const dialog = await screen.findByRole("dialog");

    // Switch to Wallpapers tab
    fireEvent.click(within(dialog).getByRole("tab", { name: "背景图片" }));
    const bgInput = within(dialog).getByTestId(
      "bg-upload-input-app",
    ) as HTMLInputElement;
    expect(bgInput.getAttribute("accept")).toContain(".webm");
    expect(bgInput.getAttribute("accept")).toContain(".mp4");

    // 1. Forged .webm without EBML magic header is rejected with explicit error.
    const fakeWebm = new File(
      [new Uint8Array([0x00, 0x11, 0x22, 0x33])],
      "fake.webm",
      {
        type: "video/webm",
      },
    );
    fireEvent.change(bgInput, { target: { files: [fakeWebm] } });
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain("EBML");
    });
    expect(useSkinsStore.getState().videoBackdrop).toBeNull();

    // 2. Forged .mp4 without ftyp box signature is rejected.
    const fakeMp4 = new File([new Uint8Array(16).fill(0x41)], "forged.mp4", {
      type: "video/mp4",
    });
    fireEvent.change(bgInput, { target: { files: [fakeMp4] } });
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain("ftyp");
    });

    // 3. Oversized video (> 15 MiB) is rejected before reading bytes.
    const oversizedMp4 = new File([MP4_BYTES], "huge.mp4", {
      type: "video/mp4",
    });
    Object.defineProperty(oversizedMp4, "size", {
      value: 15 * 1024 * 1024 + 1,
    });
    fireEvent.change(bgInput, { target: { files: [oversizedMp4] } });
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain("15 MiB");
    });

    // 4. Valid .webm passes magic & size checks, triggers live video preview, and accepts static poster.
    const validWebm = new File([WEBM_BYTES], "aurora-loop.webm", {
      type: "video/webm",
    });
    fireEvent.change(bgInput, { target: { files: [validWebm] } });
    await waitFor(() => {
      expect(within(dialog).getByTestId("bg-video-badge-app")).toBeTruthy();
      expect(useSkinsStore.getState().videoBackdrop?.mimeType).toBe(
        "video/webm",
      );
      expect(document.documentElement.dataset.skinBgAppVideo).toBe("true");
    });

    const posterInput = within(dialog).getByTestId(
      "bg-poster-input-app",
    ) as HTMLInputElement;
    const validPoster = new File([PNG_BYTES], "poster.png", {
      type: "image/png",
    });
    fireEvent.change(posterInput, { target: { files: [validPoster] } });
    await waitFor(() => {
      expect(useSkinsStore.getState().videoBackdrop?.posterUrl).toMatch(
        /^blob:braid-studio-test\//,
      );
    });

    // 5. Cancelling Studio restores original default skin and revokes all preview Blob URLs cleanly.
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(useSkinsStore.getState().videoBackdrop).toBeNull();
      expect(document.documentElement.dataset.skin).toBe("default");
      expect(document.documentElement.dataset.skinBgAppVideo).toBeUndefined();
      expect(getActiveSkinBlobCount()).toBe(0);
    });
  });
});
