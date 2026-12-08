import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  composer,
  conversation,
  newChat,
  openTab,
  openTask,
  seedTitle,
  send,
  withMockSetup,
} from "./helpers";

const screenshots = path.resolve("docs/handoff/assets");
const approval = (page: import("@playwright/test").Page) =>
  page.locator(".approval-card").filter({ hasText: "运行命令" });

for (const skip of [false, true]) {
  test(
    skip
      ? "首次启动跳过项目进入自由聊天"
      : "首次启动检测 Provider、添加项目并完成引导",
    async ({ page }) => {
      await withMockSetup(
        page,
        `
      await api.settingsSet({ ...(await api.settingsGet()), onboarded: false });
      for (const workspace of await api.workspaceList()) await api.workspaceRemove(workspace.id);
    `,
      );
      await expect(
        page.getByRole("heading", { name: "欢迎使用 Braid" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: /检测本地 Provider/ }),
      ).toBeVisible();
      await page.getByRole("button", { name: "下一步", exact: true }).click();
      if (skip) {
        await page.getByRole("button", { name: "跳过，先自由对话" }).click();
      } else {
        await page
          .getByRole("textbox", { name: "工作区文件夹路径" })
          .fill("D:\\工作空间\\回归项目");
        await page
          .getByRole("textbox", { name: "工作区文件夹路径" })
          .press("Enter");
        await page.getByRole("button", { name: "下一步", exact: true }).click();
      }
      await page.getByRole("button", { name: "完成并开始使用" }).click();
      await expect(composer(page, true)).toBeVisible();
      if (skip)
        await expect(
          page.getByRole("button", { name: "选择项目" }),
        ).toContainText("无项目");
      else
        await expect(page.getByText("回归项目", { exact: true })).toBeVisible();
    },
  );
}

test("自由聊天流式发送、折叠步骤、编辑重发与分支", async ({ page }) => {
  await page.goto("/");
  await newChat(page);
  await send(page, "/mock basic-chat 自由聊天", true);
  await expect(
    conversation(page).locator('[data-streaming="true"]').first(),
  ).toBeVisible();
  await expect(
    conversation(page)
      .getByText(/统一事件总线/)
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(0);
  const step = conversation(page)
    .getByRole("button", { name: /已思考/ })
    .first();
  await step.click();
  await expect(step).toHaveAttribute("aria-expanded", "true");
  await step.click();
  await expect(step).toHaveAttribute("aria-expanded", "false");

  await page.getByRole("button", { name: "编辑并重发" }).first().click();
  await page
    .getByRole("textbox", { name: "编辑消息" })
    .fill("/mock basic-chat 编辑后的消息");
  await page.getByRole("button", { name: "确认重发", exact: true }).click();
  await expect(
    conversation(page)
      .getByText(/编辑后的消息/)
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(0);

  const source = await conversation(page).getAttribute("data-task-id");
  await page.getByRole("button", { name: "分支到新聊天" }).last().click();
  await expect(conversation(page)).not.toHaveAttribute("data-task-id", source!);
  await expect(page.getByTitle(/分支自/)).toBeVisible();
});

test("项目任务、文件引用、命令、模型、排队、审批和取消", async ({ page }) => {
  await page.goto("/");
  await newChat(page);
  await page.getByRole("button", { name: "选择项目" }).click();
  await page.getByRole("menuitem", { name: "Braid", exact: true }).click();
  const editor = composer(page, true);
  await editor.fill("@README");
  await page.getByRole("option", { name: /README\.md/ }).click();
  await expect(
    page.getByText("README.md", { exact: true }).first(),
  ).toBeVisible();
  await editor.press("Home");
  await editor.pressSequentially("/");
  await expect(
    page.getByRole("option", { name: /mock/ }).first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: /模型与思考|选择 Provider 与模型/ })
    .click();
  const effort = page.getByRole("slider", { name: "思考档位" });
  await effort.press("End");
  await expect(effort).toHaveAttribute("aria-valuetext", /高/);
  await page.getByRole("button", { name: /切换模型：/ }).click();
  await page.getByRole("button", { name: /Gemini 4 Hydrogen/i }).click();
  await page.keyboard.press("Escape");
  await send(page, "/mock permission 项目任务", true);

  await expect(approval(page)).toBeVisible();
  await send(page, "/mock permission 队列消息");
  await expect(page.getByRole("region", { name: "发送队列" })).toContainText(
    "队列消息",
  );
  await approval(page)
    .getByRole("button", { name: /Allow|允许一次/ })
    .click();
  await expect(
    conversation(page).getByText(/全部 12 个迁移脚本校验通过/),
  ).toBeVisible();
  await expect(
    conversation(page).getByText("/mock permission 队列消息"),
  ).toBeVisible();
  await expect(approval(page)).toBeVisible();
  await approval(page).focus();
  await page.keyboard.press("n");
  await expect(conversation(page).getByText(/已收到拒绝指令/)).toBeVisible();

  await send(page, "/mock permission 取消轮次");
  await expect(approval(page)).toBeVisible();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(0);
});

test("文件改动、全屏审阅、计划、信息和终端", async ({ page }) => {
  await withMockSetup(
    page,
    `
    const openTerminal = api.terminalOpen;
    window.wp51TerminalOutput = "";
    api.terminalOpen = (task, cols, rows, onOutput) =>
      openTerminal(task, cols, rows, (output) => {
        window.wp51TerminalOutput += output;
        onOutput(output);
      });
  `,
  );
  await openTask(page);
  const changes = await openTab(page, "Changes");
  await changes
    .getByRole("list", { name: "改动文件列表" })
    .getByRole("button")
    .filter({ hasText: /\.ts/ })
    .first()
    .click();
  await changes.getByRole("button", { name: "并排" }).click();
  await expect(changes.locator(".cm-mergeView")).toBeVisible();
  await changes.getByRole("button", { name: "统一" }).click();
  await expect(changes.locator(".cm-editor")).toHaveCount(1);
  await changes.getByRole("button", { name: "全屏审阅" }).click();
  const review = page.getByRole("region", { name: "全屏改动审阅" });
  const position = review.getByTitle("当前文件序号");
  await expect(position).toBeVisible();
  const initial = await position.innerText();
  await page.keyboard.press("j");
  await expect(position).not.toHaveText(initial);
  await page.keyboard.press("k");
  await expect(position).toHaveText(initial);
  const scope = review.getByRole("combobox", { name: "改动范围" });
  const turn = await scope.innerText();
  await page.keyboard.press("]");
  await expect(scope).not.toHaveText(turn);
  await page.keyboard.press("[");
  await expect(scope).toHaveText(turn);
  await page.screenshot({
    path: path.join(screenshots, "wp51-dark-review.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  await expect(
    (await openTab(page, "Plan")).locator(".plan-panel"),
  ).toBeVisible();
  await expect(
    (await openTab(page, "Info")).getByText(/工作目录|工作区/).first(),
  ).toBeVisible();

  const terminal = await openTab(page, "Terminal");
  await terminal.getByRole("button", { name: "新建终端" }).click();
  const terminals = terminal
    .getByRole("tablist", { name: "终端标签" })
    .getByRole("tab");
  const firstCount = await terminals.count();
  await terminal.getByRole("button", { name: "新建终端" }).click();
  await expect(terminals).toHaveCount(firstCount + 1);
  await terminal
    .locator(".xterm-helper-textarea")
    .pressSequentially("echo wp51-terminal");
  await terminal.locator(".xterm-helper-textarea").press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.wp51TerminalOutput ?? ""))
    .toContain("[mock-shell] executed: echo wp51-terminal");
  await terminals.first().click();
  await expect(terminals.first()).toHaveAttribute("aria-selected", "true");
});

test("Markdown 和图片产物、长路径预览与打开文件", async ({ page }) => {
  await withMockSetup(
    page,
    `
    const openFile = api.taskOpenFile;
    api.taskOpenFile = (task, path, target) => {
      window.wp51OpenedFile = { path, target };
      return openFile(task, path, target);
    };
  `,
  );
  await newChat(page);
  await page.getByRole("button", { name: "选择项目" }).click();
  await page.getByRole("menuitem", { name: "erow-api", exact: true }).click();
  await page.locator('main input[type="file"]').setInputFiles({
    name: "wp51-preview.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5t0AAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(
    page.getByRole("button", { name: /预览图片 wp51-preview/ }),
  ).toBeVisible();
  await send(page, "/mock cjk-paths", true);
  await expect(
    conversation(page).getByText(/已完成中文与空格路径操作验证/),
  ).toBeVisible();
  const artifacts = await openTab(page, "Artifacts");
  await artifacts.getByRole("button", { name: /\.md/ }).first().click();
  await expect(
    artifacts.getByRole("heading", { name: "归档记录" }),
  ).toBeVisible();
  await artifacts.getByRole("button", { name: "返回产物列表" }).click();
  await artifacts.getByRole("button", { name: /\.png/ }).first().click();
  await artifacts.getByRole("button", { name: "全屏查看" }).click();
  const lightbox = page.getByRole("dialog");
  await lightbox.getByRole("button", { name: "灯箱放大" }).click();
  await expect(lightbox).toContainText(/1[1-9]\d%/);
  await lightbox.getByRole("button", { name: "关闭灯箱" }).click();

  const files = await openTab(page, "Files");
  await files.getByRole("button", { name: /浏览/ }).click();
  await files.getByRole("button", { name: /说明 文档\.txt/ }).click();
  const crumb = files.getByRole("navigation", { name: "文件路径面包屑" });
  await expect(crumb).toContainText("说明 文档.txt");
  expect(await crumb.evaluate((node) => getComputedStyle(node).flexWrap)).toBe(
    "nowrap",
  );
  await files.getByRole("button", { name: "在编辑器打开" }).click();
  await expect
    .poll(() => page.evaluate(() => window.wp51OpenedFile))
    .toEqual({
      path: "文档/设计 规范/说明 文档.txt",
      target: "editor",
    });
});

test("转交任务并从子任务与来源双向跳转", async ({ page }) => {
  await page.goto("/");
  await openTask(page);
  const source = await conversation(page).getAttribute("data-task-id");
  await page
    .getByRole("main")
    .getByRole("button", { name: "更多任务操作" })
    .click();
  await page.getByRole("menuitem", { name: "转交给…" }).click();
  const dialog = page.getByRole("dialog", { name: "转交给…" });
  await dialog.locator("select").first().selectOption("codex");
  await dialog.getByRole("button", { name: "转交并打开" }).click();
  await expect(conversation(page)).not.toHaveAttribute("data-task-id", source!);
  const child = await conversation(page).getAttribute("data-task-id");
  await page.getByTitle(/转交自/).click();
  await expect(conversation(page)).toHaveAttribute("data-task-id", source!);
  await page.getByTitle(/已转交至/).click();
  await expect(conversation(page)).toHaveAttribute("data-task-id", child!);
});

test("看板、定时任务、命令面板、主题、会话密度与模型刷新", async ({ page }) => {
  await withMockSetup(
    page,
    `
    const originalModels = api.providerModels;
    api.providerModels = async (provider, refresh) => {
      const models = await originalModels(provider, refresh);
      return provider === "agy" && refresh
        ? [...models, { ...models[0], id: "wp51-refreshed", name: "WP51 Refreshed Model", displayName: "WP51 Refreshed Model" }]
        : models;
    };
  `,
  );
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "看板", exact: true }).click();
  await expect(
    page.getByRole("main").getByRole("button", { name: new RegExp(seedTitle) }),
  ).toBeVisible();
  await nav.getByRole("button", { name: "定时任务", exact: true }).click();
  await page
    .getByRole("button", { name: /每日代码变更汇总/ })
    .first()
    .click();
  await expect(page.getByRole("region", { name: "运行历史" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await page
    .getByRole("dialog", { name: "命令面板" })
    .getByRole("combobox")
    .fill(`#${seedTitle}`);
  await page
    .getByRole("option", { name: new RegExp(seedTitle) })
    .first()
    .click();
  await expect(conversation(page)).toHaveAttribute(
    "data-task-id",
    "task-idle-unread",
  );

  await nav.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "外观", exact: true }).click();
  await page.getByText("浅色", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByText("详细", { exact: true }).click();
  await page.screenshot({
    path: path.join(screenshots, "wp51-light-settings.png"),
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Providers", exact: true }).click();
  await page
    .getByRole("article", { name: /Antigravity/ })
    .first()
    .getByRole("button", { name: /更新.*模型列表/ })
    .click();
  await expect(page.getByText(/已更新.*模型列表/)).toBeVisible();
  await nav.getByRole("button", { name: "聊天", exact: true }).click();
  await openTask(page);
  await expect(conversation(page)).toHaveAttribute("data-density", "detailed");
  await page
    .getByRole("button", { name: /模型与思考|选择 Provider 与模型/ })
    .click();
  await page.getByRole("button", { name: /切换模型：/ }).click();
  await expect(
    page.getByRole("button", { name: "WP51 Refreshed Model" }),
  ).toBeVisible();
});
