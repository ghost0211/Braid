import { expect, type Page } from "@playwright/test";

export const conversation = (page: Page) =>
  page.locator(".conversation-view[data-task-id]");
export const composer = (page: Page, initial = false) =>
  page.getByRole("textbox", { name: initial ? "描述任务" : "继续输入" });
export const seedTitle = "登录流程补充 OTP 校验";

export async function openTask(page: Page, title = seedTitle) {
  await page
    .getByRole("complementary", { name: "任务侧栏" })
    .getByRole("button", { name: title, exact: true })
    .click();
  await expect(conversation(page)).toBeVisible();
}

export async function openTab(page: Page, name: string) {
  const panel = page.getByRole("complementary", {
    name: "任务详情",
    exact: true,
  });
  if (!(await panel.isVisible())) {
    await page.getByRole("button", { name: /切换右面板/ }).click();
  }
  await panel.getByRole("tab", { name, exact: true }).click();
  await expect(panel.getByRole("tab", { name, exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  return panel.getByRole("tabpanel");
}

export async function send(page: Page, text: string, initial = false) {
  await composer(page, initial).fill(text);
  if (initial)
    await page
      .getByRole("button", { name: "创建并打开任务", exact: true })
      .click();
  else await composer(page).press("Enter");
}

export async function newChat(page: Page) {
  await page
    .getByRole("complementary", { name: "任务侧栏" })
    .getByRole("button", { name: seedTitle, exact: true })
    .waitFor();
  await page.keyboard.press("Control+n");
  await expect(composer(page, true)).toBeVisible();
}

/** Prep the real mock IPC singleton before bootstrap. The smoke journeys still run through the UI. */
export async function withMockSetup(page: Page, setup: string) {
  await page.route(
    "**/src/main.tsx",
    async (route) => {
      await route.fulfill({
        contentType: "text/javascript",
        body: `
        import { api } from "/src/lib/ipc/index.ts";
        ${setup}
        await import("/src/main.tsx?e2e-entry");
      `,
      });
    },
    { times: 1 },
  );
  await page.goto("/");
}
