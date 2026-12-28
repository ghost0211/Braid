import { expect, test } from "@playwright/test";
import { conversation, openTab, withMockSetup } from "./helpers";

test("珊瑚水族馆安装后有可见的游鱼动效，减少动态时回退封面", async ({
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
  const video = page.getByTestId("skin-video-element");
  await expect(video).toBeVisible();
  await expect(video).toHaveJSProperty("loop", true);
  await expect(video).toHaveJSProperty("muted", true);
  await expect(video).toHaveJSProperty("videoWidth", 640);

  // Compare decoded frames in open water, excluding the surface and seabed.
  const sample = () =>
    video.evaluate((element) => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 60;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(element as HTMLVideoElement, 0, -15, 160, 90);
      return Array.from(ctx.getImageData(0, 0, 160, 60).data);
    });
  const start = await sample();
  await expect
    .poll(async () => {
      const next = await sample();
      return next.filter((value, i) => Math.abs(value - start[i]) > 32).length;
    })
    .toBeGreaterThan(300);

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
  await expect(page.getByTestId("skin-video-poster")).toBeVisible();
  await expect(video).toHaveJSProperty("paused", true);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(video).toHaveJSProperty("paused", false);
});
