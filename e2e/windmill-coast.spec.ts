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

test("海风磨坊的叶片由合成器实时转动，对齐壁纸轴心，失焦和减少动态时停转", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "windmill-coast");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "windmill-coast" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
  const video = page.getByTestId("skin-video-element");
  const sailsLayer = page.locator(
    '[data-testid="skin-scene-layer"][data-layer-id="windmill-sails"]',
  );
  const rotor = sailsLayer.locator(".skin-scene-layer-mover");
  const shadow = page.locator(
    '[data-testid="skin-scene-layer"][data-layer-id="windmill-shadow"] .skin-scene-layer-mover',
  );
  await expect(video).toHaveJSProperty("videoWidth", 640);
  await expect(sailsLayer).toBeAttached();
  await expect(rotor).toBeAttached();

  // The rotor centre must sit on the pivot of the cover-fitted video (95% 40%).
  const { expected, actual, loaded } = await sailsLayer.evaluate((el) => {
    const v = document.querySelector(
      "[data-testid=skin-video-element]",
    ) as HTMLVideoElement;
    const box = v.getBoundingClientRect();
    const scale = Math.max(box.width / v.videoWidth, box.height / v.videoHeight);
    const w = v.videoWidth * scale;
    const h = v.videoHeight * scale;
    const left = box.left + (box.width - w) * 0.95;
    const top = box.top + (box.height - h) * 0.4;
    const r = el.getBoundingClientRect();
    const img = el.querySelector("img.skin-scene-layer-media") as
      | HTMLImageElement
      | null;
    return {
      expected: [left + (1310 / 1672) * w, top + (345 / 941) * h],
      actual: [r.left + r.width / 2, r.top + r.height / 2],
      loaded: Boolean(img?.complete && img.naturalWidth > 0),
    };
  });
  expect(Math.abs(actual[0] - expected[0])).toBeLessThan(1.5);
  expect(Math.abs(actual[1] - expected[1])).toBeLessThan(1.5);
  expect(loaded).toBe(true);

  const angle = (locator: typeof rotor) =>
    locator.evaluate((el) => {
      const m = new DOMMatrix(getComputedStyle(el).transform);
      return (Math.atan2(m.b, m.a) * 180) / Math.PI;
    });
  const state = () =>
    rotor.evaluate((el) => el.getAnimations().map((a) => a.playState));
  const turned = async () => {
    const a = await angle(rotor);
    await page.waitForTimeout(400);
    return (await angle(rotor)) - a;
  };

  await expect.poll(state).toEqual(["running"]);
  // About 18° per second (or boosted while tasks are running), wrapping every full turn.
  const delta = (((await turned()) % 360) + 360) % 360;
  expect(delta).toBeGreaterThan(3);
  expect(delta).toBeLessThan(35);
  const [sail, cast] = await Promise.all([angle(rotor), angle(shadow)]);
  const angleDiff = Math.abs((((sail - cast + 540) % 360) - 180));
  expect(angleDiff).toBeLessThan(1);

  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(state).toEqual(["paused"]);
  // A pause commits on the next frame.
  await rotor.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.ready)),
  );
  expect(await turned()).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(state).toEqual(["running"]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(state).toEqual([]);
  expect(await angle(rotor)).toBeCloseTo(35, 3);
  await expect(rotor).toBeVisible();

  await page.evaluate(async () => {
    const { useSkinsStore } = await import("/src/stores/skins.ts");
    await useSkinsStore.getState().restoreDefault();
  });
  await expect(page.getByTestId("skin-scene-layer")).toHaveCount(0);
});
