import { expect, test } from "@playwright/test";
import { conversation, openTab, withMockSetup } from "./helpers";

test("珊瑚水族馆实时绘制，失焦和减少动态时停帧", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "coral-aquarium");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "coral-aquarium" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
  await openTab(page, "计划");
  const layer = page.getByTestId("skin-live-canvas");
  const backdrop = page.getByTestId("skin-dynamic-backdrop");
  await expect(page.getByTestId("skin-video-element")).toHaveCount(0);
  await expect(backdrop).toHaveAttribute("data-skin-motion", "aquarium");
  await expect(layer).toBeVisible();
  await expect(layer).toHaveCSS("pointer-events", "none");

  // Compare the actual transparent overlay, independent of the reef wallpaper.
  const sample = () =>
    layer.evaluate((element) => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 60;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(element as HTMLCanvasElement, 0, -15, 160, 90);
      return Array.from(ctx.getImageData(0, 0, 160, 60).data);
    });
  // The previous scene had animated animals below a completely still surface.
  // Check a wide band at the waterline, independently of the shoals below.
  const surface = () =>
    layer.evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const top = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, 42);
      return Array.from(top.data.filter((_, i) => i % 32 === 3));
    });
  const moving = async () => {
    const before = await surface();
    await expect
      .poll(async () => {
        const after = await surface();
        return after.filter((v, i) => Math.abs(v - before[i]) > 28).length;
      })
      .toBeGreaterThan(1100);
    const start = await sample();
    await expect
      .poll(async () => {
        const next = await sample();
        return next.filter((value, i) => Math.abs(value - start[i]) > 32).length;
      })
      .toBeGreaterThan(300);
  };
  const stationary = async () => {
    await expect(backdrop).toHaveAttribute("data-paused", "true");
    const paused = await sample();
    const water = await surface();
    expect(paused.some((value) => value > 120)).toBeTruthy();
    await page.waitForTimeout(250);
    expect(await sample()).toEqual(paused);
    expect(await surface()).toEqual(water);
  };
  await moving();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await stationary();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await moving();

  for (const theme of ["dark", "light"]) {
    await page.evaluate(async (theme) => {
      const { useSettingsStore } = await import("/src/stores/settings.ts");
      await useSettingsStore.getState().save({ theme });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const panel of ["#braid-sidebar", ".shell-main", ".right-panel"]) {
      await expect(page.locator(panel)).toHaveCSS("border-radius", "14px");
    }
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stationary();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await moving();
  await page.setViewportSize({ width: 2400, height: 1350 });
  await expect(layer).toHaveJSProperty("width", 1920);
  await expect(layer).toHaveJSProperty("height", 1080);
  await page.evaluate(async () => {
    const { useSkinsStore } = await import("/src/stores/skins.ts");
    await useSkinsStore.getState().restoreDefault();
  });
  await expect(layer).toHaveCount(0);
});
