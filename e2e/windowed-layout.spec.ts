import { expect, test } from "@playwright/test";
import { conversation, openTab, withMockSetup } from "./helpers";

const SCREENSHOT_DIR = process.env.BRAID_LAYOUT_SCREENSHOT_DIR;

test("窗口化尺寸下主会话与右侧栏保持并排不重叠，极窄窗抽屉不透明防透字", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1150, height: 820 });
  await withMockSetup(
    page,
    `
    await api.skinRegistryInstall("official", "windmill-coast");
    await api.skinSettingsSet({ ...(await api.skinSettingsGet()), activeSkinId: "windmill-coast" });
  `,
  );
  await expect(conversation(page)).toBeVisible();
  await openTab(page, "计划");

  const shellBody = page.locator(".shell-body");
  const sidebar = page.locator("#braid-sidebar");
  const main = page.locator(".shell-main");
  const rightPanel = page.locator("#braid-right-panel");
  const sendBtn = page.locator(".prompt-send-btn");

  const measure = async () => {
    const [mainBox, rightBox, sendBox] = await Promise.all([
      main.boundingBox(),
      rightPanel.boundingBox(),
      sendBtn.boundingBox(),
    ]);
    expect(mainBox).not.toBeNull();
    expect(rightBox).not.toBeNull();
    expect(sendBox).not.toBeNull();
    return {
      mainBox: mainBox!,
      rightBox: rightBox!,
      sendBox: sendBox!,
    };
  };

  // 1. Medium desktop window (1150px): 3 columns side-by-side, ZERO overlap
  await expect(shellBody).toHaveAttribute("data-drawer", "false");
  await expect(sidebar).toBeVisible();
  await expect(rightPanel).toBeVisible();
  {
    const sidebarBox = await sidebar.boundingBox();
    const { mainBox, rightBox, sendBox } = await measure();
    expect(sidebarBox).not.toBeNull();
    expect(sidebarBox!.x + sidebarBox!.width).toBeLessThanOrEqual(
      mainBox.x + 1,
    );
    expect(mainBox.x + mainBox.width).toBeLessThanOrEqual(rightBox.x + 1);
    expect(mainBox.width).toBeGreaterThanOrEqual(320);
    expect(rightBox.width).toBeGreaterThanOrEqual(260);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(
      mainBox.x + mainBox.width,
    );
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/layout-1150.png` });
    }
  }

  // 2. Medium-narrow window (920px): desktop sidebar auto-collapses so main + right stay side-by-side
  await page.setViewportSize({ width: 920, height: 820 });
  await expect(shellBody).toHaveAttribute("data-drawer", "false");
  await expect(shellBody).toHaveAttribute("data-sidebar-open", "false");
  await expect(sidebar).toBeHidden();
  {
    const { mainBox, rightBox, sendBox } = await measure();
    expect(mainBox.x + mainBox.width).toBeLessThanOrEqual(rightBox.x + 1);
    expect(mainBox.width).toBeGreaterThanOrEqual(320);
    expect(rightBox.width).toBeGreaterThanOrEqual(260);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(
      mainBox.x + mainBox.width,
    );
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/layout-920.png` });
    }
  }

  // Toggling sidebar at 920px opens clean overlay without breaking side-by-side main/right
  await page.getByRole("button", { name: /显示任务侧栏/ }).click();
  await expect(sidebar).toBeVisible();
  await expect(page.locator(".sidebar-frame--mobile")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();

  // 3. Narrow window (820px & 740px): main + right STILL side-by-side, ZERO overlap
  for (const width of [820, 740]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(shellBody).toHaveAttribute("data-drawer", "false");
    await expect
      .poll(async () => {
        const { mainBox, rightBox } = await measure();
        return mainBox.width >= 320 && rightBox.width >= 260;
      })
      .toBe(true);
    const { mainBox, rightBox, sendBox } = await measure();
    expect(mainBox.x + mainBox.width).toBeLessThanOrEqual(rightBox.x + 1);
    expect(mainBox.width).toBeGreaterThanOrEqual(320);
    expect(rightBox.width).toBeGreaterThanOrEqual(260);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(
      mainBox.x + mainBox.width,
    );
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: `${SCREENSHOT_DIR}/layout-${width}.png` });
    }
  }

  // 4. Ultra-narrow window (600px): falls back to opaque elevated drawer (no glass bleed-through)
  await page.setViewportSize({ width: 600, height: 820 });
  await expect(shellBody).toHaveAttribute("data-drawer", "true");
  await expect(rightPanel).toBeVisible();
  const drawerStyle = await rightPanel.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      backgroundColor: cs.backgroundColor,
      backdropFilter: cs.backdropFilter,
    };
  });
  expect(drawerStyle.backgroundColor).toMatch(/^rgb\(/);
  expect(drawerStyle.backdropFilter).toBe("none");
  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: `${SCREENSHOT_DIR}/layout-600.png` });
  }

  // 5. Closing right panel at 920px restores the desktop sidebar automatically
  await page.setViewportSize({ width: 920, height: 820 });
  await expect(shellBody).toHaveAttribute("data-drawer", "false");
  await rightPanel.getByRole("button", { name: "关闭右面板" }).click();
  await expect(rightPanel).toBeHidden();
  await expect(shellBody).toHaveAttribute("data-sidebar-open", "true");
  await expect(sidebar).toBeVisible();
});
