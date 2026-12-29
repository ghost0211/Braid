import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { conversation, openTab, withMockSetup } from "./helpers";

async function switchTheme(page: Page, theme: string) {
  await page.evaluate(async (theme) => {
    const { useSettingsStore } = await import("/src/stores/settings.ts");
    await useSettingsStore.getState().save({ theme });
  }, theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "coral-aquarium");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "coral-aquarium" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
});

test("珊瑚水族馆实时绘制，失焦和减少动态时停帧", async ({ page }) => {
  await openTab(page, "计划");
  const sandbox = page.getByTestId("skin-scene-sandbox");
  const layer = sandbox.contentFrame().frameLocator("iframe").locator("canvas");
  const backdrop = page.getByTestId("skin-dynamic-backdrop");
  await expect(page.getByTestId("skin-video-element")).toHaveCount(0);
  await expect(page.getByTestId("skin-live-canvas")).toHaveCount(0);
  await expect(sandbox).toHaveAttribute("sandbox", "allow-scripts");
  await expect(sandbox).toHaveCSS("pointer-events", "none");
  await expect(layer).toBeVisible();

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
        return next.filter((value, i) => Math.abs(value - start[i]) > 32)
          .length;
      })
      .toBeGreaterThan(300);
  };
  const stationary = async () => {
    await expect(backdrop).toHaveAttribute("data-paused", "true");
    await expect
      .poll(() =>
        layer.evaluate(
          () =>
            (
              window as Window & {
                BraidScene: { getState(): { paused: boolean } | null };
              }
            ).BraidScene.getState()?.paused,
        ),
      )
      .toBe(true);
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
    await switchTheme(page, theme);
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
  await expect(sandbox).toHaveCount(0);
});

test("深浅主题下透明场景不会遮白水族馆壁纸", async ({ page }) => {
  const sandbox = page.getByTestId("skin-scene-sandbox");
  const canvas = sandbox
    .contentFrame()
    .frameLocator("iframe")
    .locator("canvas");
  await expect(canvas).toBeVisible();
  // Isolate the two transparent frames from their actual artwork and the UI.
  // Canvas pixel reads alone miss the browser's opaque iframe backing color.
  await canvas.evaluate((el) => {
    el.style.visibility = "hidden";
  });
  await page.addStyleTag({
    content: ".shell-body, .titlebar { visibility: hidden; }",
  });
  const capture = () =>
    page.screenshot({ clip: { x: 380, y: 260, width: 220, height: 150 } });
  for (const theme of ["dark", "light"]) {
    await switchTheme(page, theme);
    await expect(sandbox).toBeVisible();
    const throughFrames = await capture();
    await sandbox.evaluate((el) => {
      el.style.visibility = "hidden";
    });
    expect(throughFrames.equals(await capture())).toBe(true);
    await sandbox.evaluate((el) => {
      el.style.visibility = "";
    });
  }
});

test("仅水族馆运行中的会话显示游鱼，减少动态时停游", async ({ page }) => {
  const id = await conversation(page).getAttribute("data-task-id");
  const row = page.locator(`.task-row[data-task-id="${id}"]`).first();
  const title = row.locator(".task-row-title");
  const setStatus = (status: "running" | "failed") =>
    page.evaluate(
      async ({ id, status }) => {
        const { useTasksStore } = await import("/src/stores/tasks.ts");
        const store = useTasksStore.getState();
        store.upsert({
          ...store.tasks.find((task) => task.id === id)!,
          status,
        });
      },
      { id, status },
    );
  await setStatus("failed");
  await expect(row.locator(".task-row-status-dot svg")).toBeVisible();
  const left = (await title.boundingBox())!.x;
  await setStatus("running");
  const fish = row.locator('.task-row-status-dot[data-kind="running"] > span');
  await expect(row.getByRole("img", { name: "运行中" })).toBeVisible();
  const icon = fish.locator("svg");
  await expect(icon).toHaveCSS("animation-name", "coral-status-swim");
  const tail = () =>
    icon.locator(".fish-tail").evaluate((el) => getComputedStyle(el).transform);
  const initial = await tail();
  await expect.poll(tail).not.toBe(initial);
  expect((await title.boundingBox())!.x).toBe(left);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(icon).toHaveCSS("animation-name", "none");
  expect(await tail()).toBe("none");
  expect(
    await fish.evaluate((el) => el.getAnimations({ subtree: true }).length),
  ).toBe(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(async () => {
    const { useSkinsStore } = await import("/src/stores/skins.ts");
    await useSkinsStore.getState().restoreDefault();
  });
  await expect(fish).toHaveCSS("animation-name", "ui-spin");
});

test("正式版 Tauri CSP 头下双层沙箱场景可正常绘制且零 CSP 报错", async ({
  page,
}) => {
  const tauriConf = JSON.parse(
    readFileSync(
      resolve(process.cwd(), "apps/desktop/src-tauri/tauri.conf.json"),
      "utf8",
    ),
  ) as {
    app?: {
      security?: {
        csp?: string;
        dangerousDisableAssetCspModification?: boolean | string[];
      };
    };
  };
  const csp = tauriConf.app?.security?.csp ?? "";
  const disabled = tauriConf.app?.security?.dangerousDisableAssetCspModification;
  expect(
    disabled === true ||
      (Array.isArray(disabled) && disabled.includes("script-src")),
  ).toBe(true);
  expect(csp).not.toContain("http://[::1]:*");

  const cspErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy/i.test(msg.text())) {
      cspErrors.push(msg.text());
    }
  });

  await page.route(
    /\/$/,
    async (route) => {
      if (route.request().resourceType() !== "document") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          "content-security-policy": csp,
        },
      });
    },
    { times: 1 },
  );

  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "coral-aquarium");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "coral-aquarium" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
  const canvas = page
    .getByTestId("skin-scene-sandbox")
    .contentFrame()
    .frameLocator("iframe")
    .locator("canvas");
  await expect(canvas).toBeVisible();
  await expect
    .poll(async () =>
      canvas.evaluate((el) => {
        const c = el as HTMLCanvasElement;
        const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
        let nonZero = 0;
        for (let i = 3; i < data.data.length; i += 64) {
          if (data.data[i] > 32) nonZero += 1;
        }
        return nonZero;
      }),
    )
    .toBeGreaterThan(200);
  expect(cspErrors).toEqual([]);
});
