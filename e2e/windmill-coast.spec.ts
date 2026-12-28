import { expect, test } from "@playwright/test";
import { conversation, openTab, withMockSetup } from "./helpers";

test("海风磨坊的侧栏与工作区对齐，窄窗抽屉保留单层间距", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "windmill-coast");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "windmill-coast" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
  await openTab(page, "计划");
  const sidebar = page.locator("#braid-sidebar");
  const video = page.getByTestId("skin-video-element");
  await expect(video).toHaveJSProperty("videoWidth", 640);
  await expect
    .poll(() => video.evaluate((el) => (el as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(async (theme) => {
      const { useSettingsStore } = await import("/src/stores/settings.ts");
      await useSettingsStore.getState().save({ theme });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const frames = await page
      .locator("#braid-sidebar, .shell-main, .right-panel")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const { top, bottom, left, right } = node.getBoundingClientRect();
          const { borderRadius, borderTopWidth } = getComputedStyle(node);
          return {
            left,
            right,
            edges: { top, bottom, borderRadius, borderTopWidth },
          };
        }),
      );
    expect(frames).toHaveLength(3);
    const [left, center, right] = frames;
    expect(left.edges.borderRadius).not.toBe("0px");
    expect(left.edges).toEqual(center.edges);
    expect(left.edges).toEqual(right.edges);
    expect(center.left - left.right).toBe(right.left - center.right);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.getByTestId("skin-video-poster")).toBeVisible();
  await expect(video).toHaveJSProperty("paused", true);
  await page.setViewportSize({ width: 720, height: 520 });
  await page.getByRole("button", { name: /显示任务侧栏/ }).click();
  await expect(sidebar).toBeVisible();
  await expect(sidebar).toHaveCSS("margin-bottom", "0px");
  await expect(sidebar).not.toHaveCSS("border-radius", "0px");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(async () => {
    const { useSkinsStore } = await import("/src/stores/skins.ts");
    await useSkinsStore.getState().restoreDefault();
  });
  await expect(sidebar).toHaveCSS("border-radius", "0px");
  await expect(video).toHaveCount(0);
});
