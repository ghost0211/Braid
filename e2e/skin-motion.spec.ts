import { expect, type Page, test } from "@playwright/test";
import { conversation, withMockSetup } from "./helpers";

test.use({
  viewport: { width: 1280, height: 800 },
  reducedMotion: "no-preference",
});

// Seek the browser's actual CSS animations. Checking playState alone misses
// motion that disappears under a translucent panel and its backdrop blur.
async function captureAt(page: Page, time: number) {
  await page.getByTestId("skin-dynamic-backdrop").evaluate(async (root, ms) => {
    for (const animation of root.getAnimations({ subtree: true })) {
      animation.pause();
      animation.currentTime = ms;
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, time);
  const png = await page.screenshot({
    clip: { x: 300, y: 60, width: 950, height: 590 },
    caret: "hide",
  });
  return png.toString("base64");
}

for (const [id, theme] of [
  ["ocean-abyss", "light"],
  ["parisian-morning", "dark"],
  ["steampunk-brass", "dark"],
  ["amber-crt", "dark"],
  ["aurora-tundra", "dark"],
]) {
  test(`${id} shows motion through the conversation panel`, async ({
    page,
  }) => {
    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "${theme}" });
      await api.skinRegistryInstall("official", "${id}");
      await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "${id}" });
    `,
    );
    await expect(conversation(page)).toBeVisible();
    const backdrop = page.getByTestId("skin-dynamic-backdrop");
    await expect(backdrop).toHaveAttribute("data-focused", "true");
    await page.addStyleTag({
      content:
        "body *:not(.skin-dynamic-backdrop *) { animation: none !important; transition: none !important; }",
    });
    // Check reduced motion before captureAt takes ownership of the timelines.
    // Chromium retains script-paused animations even after CSS removes them.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(backdrop).toHaveAttribute("data-reduced-motion", "true");
    await expect
      .poll(() =>
        backdrop.evaluate(
          (root) => root.getAnimations({ subtree: true }).length,
        ),
      )
      .toBe(0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(backdrop).not.toHaveAttribute("data-reduced-motion", "true");
    const running = () =>
      backdrop.evaluate(
        (root) =>
          root
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === "running").length,
      );
    await expect.poll(running).toBeGreaterThan(0);

    const frames = [await captureAt(page, 500), await captureAt(page, 1500)];
    const changed = await page.evaluate(async (frames) => {
      const pixels = await Promise.all(
        frames.map(async (src) => {
          const img = new Image();
          img.src = `data:image/png;base64,${src}`;
          await img.decode();
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, img.width, img.height).data;
        }),
      );
      const [a, b] = pixels;
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (
          Math.max(
            Math.abs(a[i] - b[i]),
            Math.abs(a[i + 1] - b[i + 1]),
            Math.abs(a[i + 2] - b[i + 2]),
          ) >= 6
        )
          count++;
      }
      return count;
    }, frames);
    // Allow for subpixel rounding and tiny compositing differences between devices.
    expect(changed).toBeGreaterThan(100);
  });
}

test("旧版亮色壁纸在深色模式下保留导航衬底和不透明抽屉", async ({ page }) => {
  await withMockSetup(
    page,
    `
    await api.settingsSet({ ...(await api.settingsGet()), theme: "dark" });
    await api.skinRegistryInstall("official", "ink-wash");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "ink-wash" });
  `,
  );
  await expect(page.locator("html")).toHaveAttribute("data-skin", "ink-wash");
  const sidebar = page.locator("#braid-sidebar");
  for (const surface of [
    page.locator(".titlebar"),
    page.locator(".app-rail"),
    sidebar,
  ]) {
    await expect(surface).toBeVisible();
    await expect(surface).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
  await page.setViewportSize({ width: 720, height: 520 });
  await page.getByRole("button", { name: /显示任务侧栏/ }).click();
  await expect(sidebar).toBeVisible();
  await expect(sidebar).toHaveCSS("background-color", /^rgb\(/);
});
