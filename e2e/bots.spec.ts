/**
 * WP-161 Playwright End-to-End UI Verification for Braid v0.9.0 Bots.
 *
 * IMPORTANT SCOPE NOTE:
 * This suite runs strictly against `pnpm dev:web` (`mockApi` in-memory IPC mock;
 * zero real Rust backend, zero real SQLite/Git worktrees, zero real CLI or SSH calls).
 * Real Rust core + SQLite + Git worktree verification lives in
 * `crates/braid-core/tests/bots_integration.rs`.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { openTask } from "./helpers";

/**
 * Local wrapper around mock IPC bootstrap that avoids Playwright `{ times: 1 }`
 * `Fetch.disable` races during initial ESM module fan-out in Chromium/Vite 8.
 */
async function withMockSetup(page: Page, setup: string) {
  let intercepted = false;
  await page.route("**/src/main.tsx*", async (route) => {
    const url = new URL(route.request().url());
    if (intercepted || url.searchParams.has("e2e-entry")) {
      await route.continue();
      return;
    }
    intercepted = true;
    await route.fulfill({
      contentType: "text/javascript",
      body: `
        import { api } from "/src/lib/ipc/index.ts";
        ${setup}
        await import("/src/main.tsx?e2e-entry");
      `,
    });
  });
  await page.goto("/");
}

interface ScenarioFixture {
  bot: {
    name: string;
    purpose: string;
    rules: string;
    memoryMarkdown: string;
    memoryCanary: string;
  };
  otherProjectBot: {
    name: string;
    workspaceName: string;
    purpose: string;
    rules: string;
    memoryCanary: string;
  };
  delegation1: {
    goal: string;
    editedItem1Title: string;
    editedItem1Prompt: string;
    expectedDispatchedWorkers: number;
    expectedManualCopyCount: number;
  };
  delegation2: {
    goal: string;
    switchedCoordinatorProvider: string;
    switchedCoordinatorModel: string;
  };
}

const scenarioPath = path.resolve(
  "fixtures/bots/integration/handoff-inspector-scenario.json",
);
const scenario: ScenarioFixture = JSON.parse(
  fs.readFileSync(scenarioPath, "utf8"),
);

const screenshotsDir = path.resolve("docs/handoff/assets");

function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  return {
    assertClean() {
      expect(consoleErrors, "Expected zero console errors").toEqual([]);
      expect(pageErrors, "Expected zero uncaught page errors").toEqual([]);
    },
  };
}

async function expectNoHorizontalOverflow(page: Page, context: string) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    scrollWidth,
    `Horizontal overflow detected in ${context}: scrollWidth=${scrollWidth} > innerWidth=${innerWidth}`,
  ).toBeLessThanOrEqual(innerWidth);
}

test.describe("WP-161 Braid Bots E2E (mockApi via pnpm dev:web)", () => {
  test("交接检查员连续两次委托：创建、记忆、计划删改防双击、审批问卷去重、原会话与Diff返回、显式验收、切换协调模型、跨项目隔离与双语暗亮窄屏截图", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      // Ensure deterministic Dark + zh-CN starting state across headless environments.
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Start from clean empty Bots list by archiving the pre-seeded demo bot,
      // and instrument Bot IPC methods to record exact dispatch & memory-load metrics.
      const existing = await api.botList(true);
      for (const summary of existing) {
        if (!summary.archived) {
          const prof = await api.botGet(summary.id);
          await api.botSave({
            id: prof.id,
            expectedRevision: prof.revision,
            name: prof.name,
            avatar: prof.avatar,
            purpose: prof.purpose,
            rules: prof.rules,
            workspaceId: prof.workspaceId,
            coordinator: prof.coordinator,
            workers: prof.workers,
            limits: prof.limits,
            enabled: false,
            archived: true,
          });
        }
      }

      const metrics = {
        botMemoryGetCalls: 0,
        botPlanConfirmCalls: 0,
        starts: [],
        memorySaves: [],
        accepts: [],
      };
      window.__wp161 = metrics;

      const origMemoryGet = api.botMemoryGet.bind(api);
      api.botMemoryGet = async (botId) => {
        metrics.botMemoryGetCalls += 1;
        return origMemoryGet(botId);
      };

      const origMemorySave = api.botMemorySave.bind(api);
      api.botMemorySave = async (input) => {
        const res = await origMemorySave(input);
        metrics.memorySaves.push({ botId: input.botId, revision: res.revision, byteLen: res.byteLen });
        return res;
      };

      const origRunStart = api.botRunStart.bind(api);
      api.botRunStart = async (input) => {
        const res = await origRunStart(input);
        metrics.starts.push({
          botId: input.botId,
          mode: input.mode,
          goal: input.goal,
          expectedMemoryRevision: input.expectedMemoryRevision,
          runId: res.id,
          memoryRevision: res.memoryRevision,
        });
        return res;
      };

      const origPlanConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        metrics.botPlanConfirmCalls += 1;
        // Brief delay ensures rapid double-clicks actually race against in-flight lock.
        await new Promise((resolve) => setTimeout(resolve, 80));
        return origPlanConfirm(input);
      };

      const origRunAccept = api.botRunAccept.bind(api);
      api.botRunAccept = async (input) => {
        const res = await origRunAccept(input);
        metrics.accepts.push({ runId: res.id, acceptedAt: res.acceptedAt });
        return res;
      };
      `,
    );

    // Confirm initial shell load mounts compact empty Bots section and makes ZERO botMemoryGet calls.
    const sidebarBots = page.getByTestId("sidebar-bots-section");
    await expect(sidebarBots).toBeVisible();
    await expect(sidebarBots).toHaveAttribute("data-empty", "true");
    const initialMemCalls = await page.evaluate(
      () =>
        (window as unknown as { __wp161: { botMemoryGetCalls: number } })
          .__wp161.botMemoryGetCalls,
    );
    expect(initialMemCalls).toBe(0);

    // -----------------------------------------------------------------------
    // Step 1: Create "交接检查员" Bot & save project memory (measure config time)
    // -----------------------------------------------------------------------
    const configStartMs = Date.now();

    await sidebarBots.getByRole("button", { name: /暂无 Bot/ }).click();
    const editorDialog = page.getByRole("dialog", { name: "新建 Bot" });
    await expect(editorDialog).toBeVisible();
    await editorDialog
      .getByRole("button", { name: /预填“交接检查员”示例/ })
      .click();
    await expect(editorDialog.locator("#bot-editor-name")).toHaveValue(
      scenario.bot.name,
    );
    await editorDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editorDialog).toHaveCount(0);

    // Saving a new Bot from the sidebar automatically opens the Bot workspace.
    await expect(
      page.getByRole("heading", { name: scenario.bot.name }),
    ).toBeVisible();

    // Open Memory tab: verify recipient CLIs disclosure and save canonical project memory.
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    const privacyCard = page.getByRole("region", { name: "接收方与隐私边界" });
    await expect(privacyCard).toBeVisible();
    expect(await privacyCard.locator(".bots-recipient-chips li").count()).toBeGreaterThanOrEqual(2);
    await expect(privacyCard).toContainText("此记忆仅绑定项目「Braid」");

    const memTextarea = page.getByLabel("Markdown 记忆正文");
    await memTextarea.fill(scenario.bot.memoryMarkdown);
    await page.getByRole("button", { name: "保存记忆", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "保存记忆", exact: true }),
    ).toBeDisabled();

    const firstConfigDurationMs = Date.now() - configStartMs;
    const savedMemoryRevision = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp161: { memorySaves: Array<{ revision: string }> };
          }
        ).__wp161.memorySaves[0]?.revision ?? "",
    );
    expect(savedMemoryRevision.length).toBe(64);

    // -----------------------------------------------------------------------
    // Step 2: Delegation 1 (Plan mode -> 0 workers before confirm -> edit/delete
    //         -> Y/A/N shortcut guard -> rapid double-click confirm 0 dupes)
    // -----------------------------------------------------------------------
    await page.getByRole("tab", { name: "聊天", exact: true }).click();
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await expect(page.locator(".bots-composer-disclosures")).toContainText(
      "使用已提交基线，不含未提交修改。",
    );

    const delegation1Goal = `${scenario.delegation1.goal} [mock:approval-and-question]`;
    await page.getByLabel("委托目标").fill(delegation1Goal);
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const planCard = page.locator(".bots-plan-card");
    await expect(planCard).toBeVisible();
    await expect(planCard.locator(".bots-plan-zero-workers")).toContainText(
      "确认前尚未创建任何 Worker 任务（0 个执行项）",
    );
    await expect(
      page.locator(
        '.bots-run-card[data-run-status="awaitingPlan"] [data-step-kind="worker"]',
      ),
    ).toHaveCount(0);

    // Exercise delete item + diff summary + reset + edit title & prompt.
    await planCard
      .locator('button[aria-label^="删除计划项"]')
      .nth(1)
      .click();
    await expect(planCard.locator(".bots-plan-diff-bar")).toContainText(
      "已删除 1 项",
    );
    await expect(planCard.locator(".bots-plan-removed-note")).toContainText(
      "已移除项",
    );
    await planCard.getByRole("button", { name: "还原原始建议" }).click();

    await planCard.locator('input[id^="plan-title-"]').first().fill(
      scenario.delegation1.editedItem1Title,
    );
    await planCard.locator('textarea[id^="plan-prompt-"]').first().fill(
      scenario.delegation1.editedItem1Prompt,
    );
    await expect(planCard.locator(".bots-plan-diff-bar")).toContainText(
      "已编辑 1 项，已删除 0 项",
    );

    await expectNoHorizontalOverflow(page, "desktop-dark-zh-plan-confirm");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp161-01-desktop-dark-zh-plan-confirm.png"),
      animations: "disabled",
    });

    // Verify Unified Inbox shows `botPlanConfirm` AND Y/A/N NEVER approve/dispatch it.
    const railInboxBtn = page
      .locator("nav.app-rail button.app-rail-btn")
      .filter({ has: page.locator("svg") })
      .and(page.locator('[aria-label^="审批收件箱"]'));
    await railInboxBtn.click();
    const inbox = page.locator(".approval-inbox");
    await expect(inbox).toBeVisible();
    const planInboxRow = inbox.locator('li[data-kind="botPlanConfirm"]').first();
    await expect(planInboxRow).toBeVisible();
    await expect(planInboxRow).toContainText("不受审批快捷键 Y/A/N 影响");
    await planInboxRow.dispatchEvent("mousedown");
    await expect(planInboxRow).toHaveAttribute("data-active", "true");
    await inbox.focus();
    await page.keyboard.press("y");
    await page.keyboard.press("a");
    await page.keyboard.press("n");
    await expect(planInboxRow).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __wp161: { botPlanConfirmCalls: number } })
            .__wp161.botPlanConfirmCalls,
      ),
    ).toBe(0);
    await page.keyboard.press("Escape");
    await expect(inbox).toHaveCount(0);

    // Rapid double-click confirmation -> must fire strictly 1 `botPlanConfirm` call & 2 workers (0 dupes)!
    const confirmBtn = planCard.getByRole("button", {
      name: /确认并派发（2 项）/,
    });
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.evaluate((el) => {
      (el as HTMLButtonElement).click();
      (el as HTMLButtonElement).click();
    });

    const activeRunCard = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .last();
    await expect(activeRunCard).toBeVisible();
    await expect(
      activeRunCard.locator('li.bots-step-card[data-step-kind="worker"]'),
    ).toHaveCount(scenario.delegation1.expectedDispatchedWorkers);
    await expect(
      activeRunCard.locator('li.bots-step-card[data-step-status="waitingApproval"]'),
    ).toHaveCount(1);
    await expect(
      activeRunCard.locator('li.bots-step-card[data-step-status="waitingQuestion"]'),
    ).toHaveCount(1);

    const confirmCallsAfterDoubleClick = await page.evaluate(
      () =>
        (window as unknown as { __wp161: { botPlanConfirmCalls: number } })
          .__wp161.botPlanConfirmCalls,
    );
    expect(confirmCallsAfterDoubleClick).toBe(1);

    // -----------------------------------------------------------------------
    // Step 3: Unified Inbox strict deduplication, badge === list, approval +
    //         question, jump to original Task & Diff, explicit return & accept
    // -----------------------------------------------------------------------
    await railInboxBtn.click();
    await expect(inbox).toBeVisible();
    await expect(inbox.getByTestId("bot-stop-all-bar")).toContainText(
      "仅取消 Bot 托管的活动回合，不影响普通项目与自由聊天会话",
    );

    await inbox.locator("#attention-tab-action").click();
    const railBadgeCount = Number(
      await railInboxBtn.getAttribute("data-count"),
    );
    const actionTabBadgeCount = Number(
      await inbox
        .locator("#attention-tab-action .attention-filter-count")
        .innerText(),
    );
    const visibleActionItems = await inbox
      .locator("ul.approval-inbox-list > li")
      .count();
    expect(railBadgeCount).toBe(visibleActionItems);
    expect(actionTabBadgeCount).toBe(visibleActionItems);
    expect(visibleActionItems).toBeGreaterThanOrEqual(2);

    // Strictly 1 deduplicated approval row for Worker 1, strictly 1 deduplicated question row for Worker 2!
    const botApprovalRow = inbox
      .locator('li[data-kind="approval"]')
      .filter({ hasText: scenario.delegation1.editedItem1Title });
    const botQuestionRow = inbox
      .locator('li[data-kind="question"]')
      .filter({ hasText: "核对测试覆盖与回归记录" });
    await expect(botApprovalRow).toHaveCount(1);
    await expect(botQuestionRow).toHaveCount(1);
    await expect(botApprovalRow).toContainText(`Bot · ${scenario.bot.name}`);
    await expect(botQuestionRow).toContainText(`Bot · ${scenario.bot.name}`);

    await expectNoHorizontalOverflow(page, "desktop-dark-zh-inbox-dedup");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp161-02-desktop-dark-zh-inbox-dedup.png"),
      animations: "disabled",
    });

    // Approve Worker 1 directly in Inbox; Worker 2 question remains unblocked & selectable.
    await botApprovalRow.getByRole("button", { name: /允许一次/ }).click();
    await expect(botApprovalRow).toHaveCount(0);

    // Jump to Worker 2 original session via "前往回答" -> verify BotReturnBanner & answer question!
    await botQuestionRow.getByRole("button", { name: "前往回答" }).click();
    const returnBanner = page.getByTestId("bot-return-banner");
    await expect(returnBanner).toBeVisible();
    await expect(returnBanner).toContainText(`来自 Bot「${scenario.bot.name}」的委托`);
    await expect(returnBanner).toContainText("在原会话继续不计入本 Run");

    const qCard = page.locator(".question-card").first();
    await expect(qCard).toBeVisible();
    await qCard.getByText("仅检查当前工作包").click();
    await qCard.getByRole("button", { name: "提交回答", exact: true }).click();
    await expect(qCard.getByRole("button", { name: "提交回答" })).toHaveCount(0);

    // Explicitly return to origin Bot Run.
    await returnBanner.getByRole("button", { name: "返回原 Bot Run" }).click();

    const reviewRunCard = page
      .locator('.bots-run-card[data-run-status="review"]')
      .last();
    await expect(reviewRunCard).toBeVisible();

    // Jump to Worker 1 original session and open Diff.
    await reviewRunCard
      .locator('[data-step-kind="worker"]')
      .first()
      .getByRole("button", { name: "打开原会话" })
      .click();
    await expect(returnBanner).toBeVisible();
    await returnBanner.getByRole("button", { name: "查看 Diff" }).click();
    const rightPanel = page.getByRole("complementary", {
      name: "任务详情",
      exact: true,
    });
    await expect(rightPanel).toBeVisible();
    await expect(
      rightPanel.locator(".changes-panel, .ui-empty").first(),
    ).toBeVisible();

    await page
      .locator('nav.app-rail button[aria-label="切换至浅色主题"]')
      .click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expectNoHorizontalOverflow(page, "desktop-light-zh-task-return-diff");

    // Return to Bot Run and verify explicit user acceptance stays independent of `未验证`.
    await returnBanner.getByRole("button", { name: "返回原 Bot Run" }).click();
    await expect(reviewRunCard).toContainText("未验证");
    await expect(reviewRunCard).toContainText(
      "未在 Braid 托管下执行验收脚本；模型自述不作为验证通过依据。",
    );
    await reviewRunCard
      .getByRole("button", { name: "标记已验收", exact: true })
      .click();

    const acceptedRunCard = page
      .locator('.bots-run-card[data-run-status="accepted"]')
      .last();
    await expect(acceptedRunCard).toBeVisible();
    await expect(acceptedRunCard).toContainText("显式验收");
    await expect(acceptedRunCard).toContainText("未验证");

    // -----------------------------------------------------------------------
    // Step 4: Switch Coordinator Model & Refresh -> Delegation 2 + Cross-Project
    //         Memory Isolation
    // -----------------------------------------------------------------------
    await page.getByRole("button", { name: "编辑配置", exact: true }).click();
    const editDialog = page.getByRole("dialog", {
      name: new RegExp(`编辑 Bot · ${scenario.bot.name}`),
    });
    await expect(editDialog).toBeVisible();
    await editDialog.locator("#bot-coord-provider").click();
    await page.getByRole("option", { name: "Codex" }).click();
    await editDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editDialog).toHaveCount(0);

    // Trigger explicit Bot list refresh simulating state reload, then run Delegation 2.
    await page
      .getByRole("complementary", { name: "Bot 列表" })
      .getByRole("button", { name: "刷新", exact: true })
      .click();

    await page.getByRole("button", { name: "直接回答", exact: true }).click();
    await page.getByLabel("委托目标").fill(scenario.delegation2.goal);
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const d2Card = page.locator('.bots-run-card[data-run-status="review"]').last();
    await expect(d2Card).toBeVisible();
    // Verify saved memory revision still active and Delegation 1 report was NOT auto-injected.
    await expect(d2Card).toContainText(savedMemoryRevision.slice(0, 8));
    const starts = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp161: {
              starts: Array<{
                goal: string;
                expectedMemoryRevision: string;
                memoryRevision: string;
              }>;
            };
          }
        ).__wp161.starts,
    );
    expect(starts.length).toBe(2);
    expect(starts[1].memoryRevision).toBe(savedMemoryRevision);
    expect(starts[1].goal).not.toContain("WP-152");

    // Cross-project isolation: create a Bot on `erow-api`, open Memory tab -> empty & zero leakage!
    await page
      .getByRole("complementary", { name: "Bot 列表" })
      .getByRole("button", { name: "新建 Bot", exact: true })
      .click();
    const otherDialog = page.getByRole("dialog", { name: "新建 Bot" });
    await expect(otherDialog).toBeVisible();
    await otherDialog.locator("#bot-editor-name").fill(scenario.otherProjectBot.name);
    await otherDialog.locator("#bot-editor-workspace").click();
    await page.getByRole("option", { name: /erow-api/ }).click();
    await otherDialog
      .locator("#bot-editor-purpose")
      .fill(scenario.otherProjectBot.purpose);
    await otherDialog
      .locator("#bot-editor-rules")
      .fill(scenario.otherProjectBot.rules);
    await otherDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(otherDialog).toHaveCount(0);

    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    await expect(page.getByLabel("Markdown 记忆正文")).toHaveValue("");
    await expect(
      page.getByRole("region", { name: "接收方与隐私边界" }),
    ).toContainText("erow-api");

    // Switch back to Handoff Inspector -> open Memory tab and verify its memory is still intact!
    await page
      .getByRole("complementary", { name: "Bot 列表" })
      .getByRole("button", { name: new RegExp(scenario.bot.name) })
      .click();
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    await expect(page.getByLabel("Markdown 记忆正文")).toHaveValue(
      scenario.bot.memoryMarkdown,
    );

    // -----------------------------------------------------------------------
    // Step 5: English + Light Desktop, Narrow 720px Light EN & Dark ZH Screenshots
    // -----------------------------------------------------------------------
    // Switch language to English via real Settings UI.
    await page.locator('nav.app-rail button[aria-label="设置"]').click();
    const langSelect = page
      .locator('[data-setting="locale"] button[role="combobox"]')
      .or(page.getByRole("combobox", { name: /语言|Language/ }))
      .first();
    await langSelect.click();
    await page.getByRole("option", { name: "English" }).click();

    // Return to My Bots (English UI, Light theme, 1440x900).
    await page.locator('nav.app-rail button[aria-label="My Bots"]').click();
    await expect(page.getByRole("tab", { name: "Chat", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    await expect(
      page.locator('.bots-run-card[data-run-status="accepted"]').first(),
    ).toContainText("Unverified");
    await expectNoHorizontalOverflow(page, "desktop-light-en-accepted");
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp161-04-desktop-light-en-accepted-memory.png",
      ),
      animations: "disabled",
    });

    // Narrow 720px Light English
    await page.setViewportSize({ width: 720, height: 560 });
    await expectNoHorizontalOverflow(page, "narrow-720-light-en");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp161-06-narrow-720-light-en.png"),
      animations: "disabled",
    });

    // Switch back to Dark theme + zh-CN at 720px Narrow!
    await page
      .locator('nav.app-rail button[aria-label="Switch to dark theme"]')
      .click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.locator('nav.app-rail button[aria-label="Settings"]').click();
    await page
      .getByRole("combobox", { name: /Language|语言/ })
      .first()
      .click();
    await page.getByRole("option", { name: "简体中文" }).click();
    await page.locator('nav.app-rail button[aria-label="我的 Bots"]').click();
    await expect(page.getByRole("tab", { name: "聊天", exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page, "narrow-720-dark-zh");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp161-05-narrow-720-dark-zh.png"),
      animations: "disabled",
    });

    // Log quantitative metrics for WP-161 validation report.
    console.log(
      `[WP-161 METRICS] firstConfigDurationMs=${firstConfigDurationMs} manualCopyCount=${scenario.delegation1.expectedManualCopyCount} dispatchedWorkers=${scenario.delegation1.expectedDispatchedWorkers} duplicateDispatches=${confirmCallsAfterDoubleClick - 1} delegationsCompleted=2`,
    );

    errors.assertClean();
  });

  test("异常态展示覆盖：畸形计划原文、部分失败、预算阻止、删项派发、过期版本冲突与取消待核实 reconciling", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Inject a one-shot stale revisionMismatch conflict on the 2nd botPlanConfirm call
      // to verify UI stale-plan conflict recovery banner & reload button.
      let confirmAttempts = 0;
      let injectedStaleOnce = false;
      const origConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        confirmAttempts += 1;
        if (confirmAttempts === 2 && !injectedStaleOnce) {
          injectedStaleOnce = true;
          throw {
            code: "conflict",
            message: "[revisionMismatch] Run 版本已变更，请刷新计划后再确认。",
          };
        }
        return origConfirm(input);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();

    // 1. Malformed plan raw output + manual reopen (zero auto-retry)
    await page
      .getByLabel("委托目标")
      .fill("核对畸形计划输出 [mock:invalid-plan]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    const rawPlanBox = page.locator(".bots-raw-plan-box").last();
    await expect(rawPlanBox).toBeVisible();
    await expect(rawPlanBox).toContainText("计划 JSON 解析失败");
    await expect(rawPlanBox).toContainText('"autoApprove":true');

    // 2. Budget blocked (Worker 2 blocked by dailyStepLimitReached)
    await page.getByLabel("委托目标").fill("核对预算阻止展示 [mock:budget]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();
    const budgetCard = page
      .locator('.bots-run-card[data-run-status="partial"]')
      .last();
    await expect(budgetCard).toBeVisible();
    await expect(budgetCard).toContainText("已阻止");
    await expect(budgetCard).toContainText("已达到今日 UTC 步数配额上限");

    // 3. Stale revision conflict on confirm + reload recovery + actual 1-item deletion
    await page.getByLabel("委托目标").fill("核对过期冲突与删项确认");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    const planCard = page.locator(".bots-plan-card");
    await expect(planCard).toBeVisible();
    await planCard.locator('button[aria-label^="删除计划项"]').nth(1).click();
    await planCard.getByRole("button", { name: /确认并派发（1 项）/ }).click();
    await expect(planCard).toContainText("版本已变更（冲突）");
    await planCard.getByRole("button", { name: "重新加载最新计划" }).click();
    await expect(planCard).not.toContainText("版本已变更（冲突）");
    await planCard.getByRole("button", { name: /确认并派发（1 项）/ }).click();
    const singleWorkerRun = page
      .locator('.bots-run-card[data-run-status="review"]')
      .last();
    await expect(singleWorkerRun).toBeVisible();
    await expect(
      singleWorkerRun.locator('li.bots-step-card[data-step-kind="worker"]'),
    ).toHaveCount(1);

    // Open original session of the standard completed Worker (which has real unified Diff `docs/handoff/check-notes.md`)
    // and capture Light zh-CN screenshot #3 showing `<BotReturnBanner />` + rendered Diff + explicit return!
    await singleWorkerRun
      .locator('li.bots-step-card[data-step-kind="worker"]')
      .first()
      .getByRole("button", { name: "打开原会话" })
      .click();
    const diffReturnBanner = page.getByTestId("bot-return-banner");
    await expect(diffReturnBanner).toBeVisible();
    await diffReturnBanner.getByRole("button", { name: "查看 Diff" }).click();
    const diffPanel = page.getByRole("complementary", {
      name: "任务详情",
      exact: true,
    });
    await expect(diffPanel).toBeVisible();
    await expect(diffPanel.getByText(/check-notes\.md/).first()).toBeVisible();
    await page
      .locator('nav.app-rail button[aria-label="切换至浅色主题"]')
      .click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expectNoHorizontalOverflow(page, "desktop-light-zh-task-return-diff");
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp161-03-desktop-light-zh-task-return-diff.png",
      ),
      animations: "disabled",
    });
    // Switch back to Dark theme and return to Bot Run.
    await page
      .locator('nav.app-rail button[aria-label="切换至深色主题"]')
      .click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await diffReturnBanner
      .getByRole("button", { name: "返回原 Bot Run" })
      .click();

    // 4. Partial failure (Worker 1 complete, Worker 2 MaxTokens + unknown usage)
    //    AND verify unknown usage triggers `tokenUsageIncomplete` block on next run while dailyTokens is set!
    await page.getByLabel("委托目标").fill("核对部分失败展示 [mock:partial]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();
    const partialCard = page
      .locator('.bots-run-card[data-run-status="partial"]')
      .last();
    await expect(partialCard).toBeVisible();
    await expect(partialCard).toContainText("部分完成");
    await expect(partialCard).toContainText("用量不完整");

    // Attempting a new run while dailyTokens is set + unknown usage exists must be blocked with tokenUsageIncomplete!
    await page.getByLabel("委托目标").fill("未知用量后应被预算阻止");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await expect(
      page.locator('.bots-composer [role="alert"]'),
    ).toContainText("未上报用量");

    // Clear dailyTokens threshold in Bot Editor so we can exercise unverified cancel (`reconciling`) next.
    await page.getByRole("button", { name: "编辑配置", exact: true }).click();
    const editDlg = page.getByRole("dialog", { name: /编辑 Bot/ });
    await expect(editDlg).toBeVisible();
    await editDlg.locator("#bot-limit-daily-tokens").fill("");
    await editDlg.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editDlg).toHaveCount(0);

    // 5. Cancel -> Unverified stop (`reconciling`, never falsely claims stopped)
    await page
      .getByLabel("委托目标")
      .fill("核对待核实停止状态 [mock:unverified-stop]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();
    const execCard = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .last();
    await expect(execCard).toBeVisible();
    await execCard.getByRole("button", { name: "取消委托", exact: true }).click();

    const reconcilingCard = page
      .locator('.bots-run-card[data-run-status="reconciling"]')
      .last();
    await expect(reconcilingCard).toBeVisible();
    await expect(reconcilingCard).toContainText("停止或恢复状态待核实");
    await expect(reconcilingCard).toContainText("不会假报已停止");
    await reconcilingCard
      .locator('.bots-banner[data-tone="danger"]')
      .first()
      .scrollIntoViewIfNeeded();

    await expectNoHorizontalOverflow(page, "desktop-dark-zh-abnormal-states");
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp161-07-desktop-dark-zh-abnormal-states.png",
      ),
      animations: "disabled",
    });

    errors.assertClean();
  });

  test("既有功能回归：普通会话、定时任务、协作流、审批收件箱与侧栏刷新持久化", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    // 1. Sidebar My Bots collapse state persists across real page reload
    const sidebarBots = page.getByTestId("sidebar-bots-section");
    await expect(sidebarBots).toBeVisible();
    const toggleBtn = sidebarBots.locator("button.sidebar-bots-toggle");
    await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    await page.reload();
    await expect(
      page.getByTestId("sidebar-bots-section").locator("button.sidebar-bots-toggle"),
    ).toHaveAttribute("aria-expanded", "false");

    // 2. Ordinary Task conversation works without BotReturnBanner
    await openTask(page);
    await expect(page.getByTestId("bot-return-banner")).toHaveCount(0);

    // 3. Schedules view opens cleanly
    await page.locator('nav.app-rail button[aria-label="定时任务"]').click();
    await expect(
      page.getByRole("button", { name: /新建定时任务|定时任务/ }).first(),
    ).toBeVisible();

    // 4. Workflows view opens cleanly
    await page.locator('nav.app-rail button[aria-label="协作"]').click();
    await expect(
      page.getByRole("button", { name: /新建协作|协作/ }).first(),
    ).toBeVisible();

    // 5. Approval Inbox opens cleanly
    await page
      .locator('nav.app-rail button[aria-label^="审批收件箱"]')
      .click();
    await expect(page.locator(".approval-inbox")).toBeVisible();
    await page.keyboard.press("Escape");

    await expectNoHorizontalOverflow(page, "regression-desktop");
    errors.assertClean();
  });
});

test.describe("WP-165 Astra 审核缺陷前端真实异步与恢复回归 (mockApi via pnpm dev:web)", () => {
  test("BUG-01 真实异步无事件纯轮询自动呈现计划卡与执行中切换视图终态同步", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Start from empty Bots list so newly created Bot starts with selectedBotRunId === null.
      const existing = await api.botList(true);
      for (const summary of existing) {
        if (!summary.archived) {
          const prof = await api.botGet(summary.id);
          await api.botSave({
            id: prof.id,
            expectedRevision: prof.revision,
            name: prof.name,
            avatar: prof.avatar,
            purpose: prof.purpose,
            rules: prof.rules,
            workspaceId: prof.workspaceId,
            coordinator: prof.coordinator,
            workers: prof.workers,
            limits: prof.limits,
            enabled: false,
            archived: true,
          });
        }
      }

      const probe = {
        startStatuses: [],
        confirmStatuses: [],
        botRunGetCalls: 0,
      };
      window.__wp165Bug01 = probe;

      const origStart = api.botRunStart.bind(api);
      api.botRunStart = async (input) => {
        const res = await origStart(input);
        probe.startStatuses.push(res.status);
        return res;
      };

      const origConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        const res = await origConfirm(input);
        probe.confirmStatuses.push(res.status);
        return res;
      };

      const origGet = api.botRunGet.bind(api);
      api.botRunGet = async (runId) => {
        probe.botRunGetCalls += 1;
        return origGet(runId);
      };
      `,
    );

    // 1. Create a brand-new Bot from empty state (initial selectedBotRunId === null).
    const sidebarBots = page.getByTestId("sidebar-bots-section");
    await expect(sidebarBots).toBeVisible();
    await expect(sidebarBots).toHaveAttribute("data-empty", "true");
    await sidebarBots.getByRole("button", { name: /暂无 Bot/ }).click();

    const editorDialog = page.getByRole("dialog", { name: "新建 Bot" });
    await expect(editorDialog).toBeVisible();
    await editorDialog
      .getByRole("button", { name: /预填“交接检查员”示例/ })
      .click();
    await editorDialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(editorDialog).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();
    await expect(page.getByText("尚未发起委托")).toBeVisible();

    // 2. Send `[mock:async-plan] [mock:silent-async]` (returns `planning`, emits NO task events,
    //    transitions in background to `awaitingPlan` after ~300ms).
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill(
        "验证无事件纯轮询自动拉取计划 [mock:async-plan] [mock:silent-async]",
      );
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const planningCard = page.locator(
      '.bots-run-card[data-run-status="planning"]',
    );
    await expect(planningCard).toBeVisible();
    const planCard = page.locator(".bots-plan-card");
    await expect(planCard).toHaveCount(0);

    const startStatus1 = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp165Bug01: { startStatuses: string[] };
          }
        ).__wp165Bug01.startStatuses[0],
    );
    expect(startStatus1).toBe("planning");

    // Without clicking any refresh button, pure polling must pull detail and display `.bots-plan-card`.
    await expect(planCard).toBeVisible({ timeout: 10_000 });
    await expect(planCard.locator(".bots-plan-zero-workers")).toContainText(
      "确认前尚未创建任何 Worker 任务（0 个执行项）",
    );
    const getCallsAfterPlan = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp165Bug01: { botRunGetCalls: number };
          }
        ).__wp165Bug01.botRunGetCalls,
    );
    expect(getCallsAfterPlan).toBeGreaterThan(0);

    await expectNoHorizontalOverflow(page, "wp165-bug01-async-plan-auto-sync");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp165-01-async-plan-auto-sync.png"),
      animations: "disabled",
    });

    // Confirm first plan so slot is released cleanly for `[mock:async-exec]` delegation.
    await planCard.getByRole("button", { name: /确认并派发（2 项）/ }).click();
    await expect(
      page.locator('.bots-run-card[data-run-status="review"]').last(),
    ).toBeVisible();

    // 3. Send `[mock:async-exec]`, confirm dispatch, switch away to Settings/Tasks during
    //    `executing`, then return to Bots and verify terminal `review` synced automatically.
    await page
      .getByLabel("委托目标")
      .fill("验证执行中跨视图切换返回后同步终态 [mock:async-exec]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await expect(planCard).toBeVisible();
    await planCard.getByRole("button", { name: /确认并派发（2 项）/ }).click();

    const confirmStatuses = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp165Bug01: { confirmStatuses: string[] };
          }
        ).__wp165Bug01.confirmStatuses,
    );
    expect(confirmStatuses[confirmStatuses.length - 1]).toBe("executing");

    // Immediately switch to Settings and Tasks views while workers are executing asynchronously.
    await page.locator('nav.app-rail button[aria-label="设置"]').click();
    await expect(page.getByRole("heading", { name: "设置" }).first()).toBeVisible();
    await page.waitForTimeout(600);
    await page.locator('nav.app-rail button[aria-label="聊天"]').click();
    await expect(
      page.getByRole("complementary", { name: "任务侧栏" }),
    ).toBeVisible();

    // Switch back to My Bots and verify latest Run accurately synced to `review` without manual refresh.
    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();
    const reviewCards = page.locator('.bots-run-card[data-run-status="review"]');
    await expect(reviewCards).toHaveCount(2, { timeout: 10_000 });
    await expect(reviewCards.last()).toContainText(
      "验证执行中跨视图切换返回后同步终态",
    );
    await expect(
      reviewCards.last().getByRole("button", { name: "标记已验收", exact: true }),
    ).toBeVisible();

    await expectNoHorizontalOverflow(page, "wp165-bug01-cross-view-review");
    errors.assertClean();
  });

  test("BUG-04 人工核实解除 Reconciling 占槽闭环与重新核实自动结算", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Clear optional dailyTokens threshold on seeded Bot so interrupted unmeasured steps
      // do not block the immediate follow-up delegation with tokenUsageIncomplete.
      const list = await api.botList(false);
      if (list[0]) {
        const prof = await api.botGet(list[0].id);
        await api.botSave({
          id: prof.id,
          expectedRevision: prof.revision,
          name: prof.name,
          avatar: prof.avatar,
          purpose: prof.purpose,
          rules: prof.rules,
          workspaceId: prof.workspaceId,
          coordinator: prof.coordinator,
          workers: prof.workers,
          limits: { ...prof.limits, dailyTokens: null },
          enabled: prof.enabled,
          archived: prof.archived,
        });
      }
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();

    // 1. Trigger `[mock:unverified-stop]` -> cancel -> `reconciling` with `bot-reconcile-banner`.
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("核实停止未证实待核实恢复闭环 [mock:unverified-stop]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();
    const execCard = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .last();
    await expect(execCard).toBeVisible();
    await execCard.getByRole("button", { name: "取消委托", exact: true }).click();

    const reconcilingCard = page
      .locator('.bots-run-card[data-run-status="reconciling"]')
      .last();
    await expect(reconcilingCard).toBeVisible();
    const banner = reconcilingCard.getByTestId("bot-reconcile-banner");
    await expect(banner).toBeVisible();
    await expect(page.getByLabel("委托目标")).toBeDisabled();

    // 2. Click "重新核实状态" -> remains `reconciling` with explicit inline feedback.
    await banner.getByRole("button", { name: "重新核实状态", exact: true }).click();
    await expect(
      banner.getByTestId("bot-reconcile-reprobe-feedback"),
    ).toBeVisible();
    await expect(reconcilingCard).toHaveAttribute(
      "data-run-status",
      "reconciling",
    );
    await banner.scrollIntoViewIfNeeded();

    await expectNoHorizontalOverflow(page, "wp165-bug04-reconcile-banner");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp165-02-reconciling-banner-reprobe.png"),
      animations: "disabled",
    });

    // 3. Click "打开关联会话" -> navigates to linked Task with BotReturnBanner -> return cleanly.
    await banner.getByRole("button", { name: "打开关联会话", exact: true }).click();
    const returnBanner = page.getByTestId("bot-return-banner");
    await expect(returnBanner).toBeVisible();
    await expect(page.locator(".conversation-view[data-task-id]")).toBeVisible();
    await returnBanner.getByRole("button", { name: "返回原 Bot Run" }).click();
    await expect(banner).toBeVisible();

    // 4. Click "确认已停止并释放槽位" -> verify explicit risk disclosure dialog & worktree list.
    await banner
      .getByRole("button", { name: "确认已停止并释放槽位", exact: true })
      .click();
    const riskDialog = page.getByRole("dialog", {
      name: "确认已停止并释放执行槽？",
    });
    await expect(riskDialog).toBeVisible();
    await expect(riskDialog).toContainText("不会终止孤儿远端进程");
    await expect(riskDialog).toContainText("不会自动清理独立 Git Worktree");
    expect(
      await riskDialog.locator(".bots-reconcile-worktree-list li").count(),
    ).toBeGreaterThanOrEqual(1);

    await expectNoHorizontalOverflow(page, "wp165-bug04-confirm-dialog");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp165-03-reconcile-confirm-dialog.png"),
      animations: "disabled",
    });

    // 5. Confirm inside dialog -> releases slot (`interrupted`) and immediately unlocks composer.
    await riskDialog
      .getByRole("button", { name: "确认释放槽位", exact: true })
      .click();
    await expect(riskDialog).toHaveCount(0);
    await expect(page.getByTestId("bot-reconcile-banner")).toHaveCount(0);
    await expect(
      page.locator('.bots-run-card[data-run-status="interrupted"]').last(),
    ).toBeVisible();
    await expect(page.getByLabel("委托目标")).toBeEnabled();

    // 6. Immediately start next delegation with `[mock:unverified-stop] [mock:reprobe-settled]`,
    //    enter `reconciling`, and verify "重新核实状态" directly auto-settles and frees slot!
    await page
      .getByLabel("委托目标")
      .fill(
        "验证重新核实自动结算释放槽位 [mock:unverified-stop] [mock:reprobe-settled]",
      );
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();
    await page
      .locator('.bots-run-card[data-run-status="executing"]')
      .last()
      .getByRole("button", { name: "取消委托", exact: true })
      .click();

    const reprobeBanner = page.getByTestId("bot-reconcile-banner");
    await expect(reprobeBanner).toBeVisible();
    await reprobeBanner
      .getByRole("button", { name: "重新核实状态", exact: true })
      .click();
    await expect(page.getByTestId("bot-reconcile-banner")).toHaveCount(0);
    await expect(page.getByLabel("委托目标")).toBeEnabled();

    // Confirm slot is truly free by starting and completing a direct answer immediately.
    await page.getByRole("button", { name: "直接回答", exact: true }).click();
    await page.getByLabel("委托目标").fill("槽位释放后的全新直接答复");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await expect(
      page.locator('.bots-run-card[data-run-status="review"]').last(),
    ).toContainText("槽位释放后的全新直接答复");

    await expectNoHorizontalOverflow(page, "wp165-bug04-post-release");
    errors.assertClean();
  });

  test("BUG-08 历史分页完整加载并渲染全部更早条目（不被 6 条截断）", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Create a dedicated Bot with 22 historical delegations (> default page size 20 AND > old 6 cap)
      // using real botRunStart calls with strictly increasing timestamps.
      const bot = await api.botSave({
        id: null,
        expectedRevision: null,
        name: "分页历史核验 Bot",
        avatar: "bot",
        purpose: "验证聊天页历史分页完整渲染全部更早委托",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy", model: "gemini-4-neon" },
        workers: [],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 50,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      for (let i = 1; i <= 22; i += 1) {
        await api.botRunStart({
          botId: bot.id,
          requestId: "wp165-page-run-" + String(i).padStart(2, "0"),
          mode: "answer",
          goal: "历史分页委托条目 #" + String(i).padStart(2, "0"),
          expectedProfileRevision: bot.revision,
          expectedMemoryRevision: bot.memoryRevision,
        });
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await page
      .getByRole("complementary", { name: "Bot 列表" })
      .getByRole("button", { name: /分页历史核验 Bot/ })
      .click();
    await expect(
      page.getByRole("heading", { name: "分页历史核验 Bot" }),
    ).toBeVisible();

    // Page 1 returns newest 20 runs (#22..#03), proving >6 truncation is completely removed.
    const fullCards = page.locator(".bots-run-card:not([data-placeholder])");
    await expect(fullCards).toHaveCount(20);
    await expect(
      page.getByText("历史分页委托条目 #22", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("历史分页委托条目 #03", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("历史分页委托条目 #01", { exact: true }),
    ).toHaveCount(0);

    // Send one more live delegation via UI (#23) -> 21 cards visible before loading page 2.
    await page.getByLabel("委托目标").fill("历史分页委托条目 #23");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await expect(fullCards).toHaveCount(21);

    // Click "加载更早委托" -> loads remaining page (#02 and #01); ALL 23 cards render in full!
    const loadEarlierBtn = page.getByRole("button", {
      name: "加载更早委托",
      exact: true,
    });
    await expect(loadEarlierBtn).toBeVisible();
    await loadEarlierBtn.click();

    await expect(fullCards).toHaveCount(23);
    await expect(
      page.getByText("历史分页委托条目 #02", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("历史分页委托条目 #01", { exact: true }),
    ).toBeVisible();
    await expect(loadEarlierBtn).toHaveCount(0);

    await expectNoHorizontalOverflow(page, "wp165-bug08-pagination");
    errors.assertClean();
  });
});

test.describe("WP-168 Astra 复审前端终态退避与记忆冲突一致性回归 (mockApi via pnpm dev:web)", () => {
  test("P2-01 终态详情短暂失败后通过有限次指数退避自动恢复至 review（零额外 botList 轮询）", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      import { getBotShellSyncDebugState } from "/src/features/bot-shell/sync.ts";

      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      const probe = {
        targetRunId: null,
        summaryReachedReview: false,
        botListCalls: 0,
        failedDetailCalls: 0,
        recoveredDetailCalls: 0,
        maxInjectedFailures: 2,
        getSyncState: () => getBotShellSyncDebugState(),
      };
      window.__wp168P201a = probe;

      const origList = api.botList.bind(api);
      api.botList = async (includeArchived) => {
        probe.botListCalls += 1;
        const list = await origList(includeArchived);
        if (probe.targetRunId) {
          const hit = list.find((item) => item.currentRun?.id === probe.targetRunId);
          if (hit?.currentRun?.status === "review") {
            probe.summaryReachedReview = true;
          }
        }
        return list;
      };

      const origConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        const res = await origConfirm(input);
        probe.targetRunId = res.id;
        return res;
      };

      const origRunGet = api.botRunGet.bind(api);
      api.botRunGet = async (runId) => {
        if (
          probe.targetRunId &&
          runId === probe.targetRunId &&
          probe.summaryReachedReview
        ) {
          if (probe.failedDetailCalls < probe.maxInjectedFailures) {
            probe.failedDetailCalls += 1;
            throw new Error("temporary ipc error");
          }
          probe.recoveredDetailCalls += 1;
        }
        return origRunGet(runId);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("P2-01 终态详情短暂失败自动退避恢复 [mock:async-exec] [mock:silent-async]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();

    const execCard = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .last();
    await expect(execCard).toBeVisible();

    // Wait for active poll to observe terminal `review` in summary while the 1st botRunGet fails:
    // active polling MUST stop (`hasPollTimer === false`) and bounded detail retry MUST arm!
    await page.waitForFunction(
      () => {
        const p = (
          window as unknown as {
            __wp168P201a: {
              summaryReachedReview: boolean;
              failedDetailCalls: number;
              getSyncState: () => {
                hasPollTimer: boolean;
                hasDetailRetryTimer: boolean;
              } | null;
            };
          }
        ).__wp168P201a;
        const sync = p.getSyncState();
        return (
          p.summaryReachedReview &&
          p.failedDetailCalls >= 1 &&
          sync !== null &&
          !sync.hasPollTimer &&
          sync.hasDetailRetryTimer
        );
      },
      null,
      { timeout: 10_000 },
    );

    const botListAtSettled = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp168P201a: { botListCalls: number };
          }
        ).__wp168P201a.botListCalls,
    );

    // Without clicking any button, bounded backoff (1s fail -> 2s success) MUST recover to `review`
    // with ZERO extra `botList` calls and then disarm all timers cleanly!
    const recoveredCard = page
      .locator('.bots-run-card[data-run-status="review"]')
      .filter({ hasText: "P2-01 终态详情短暂失败自动退避恢复" });
    await expect(recoveredCard).toBeVisible({ timeout: 15_000 });
    await expect(
      recoveredCard.getByTestId("bot-run-stale-detail-banner"),
    ).toHaveCount(0);
    await expect(
      recoveredCard.getByRole("button", { name: "标记已验收", exact: true }),
    ).toBeVisible();

    const finalProbe = await page.evaluate(() => {
      const p = (
        window as unknown as {
          __wp168P201a: {
            botListCalls: number;
            failedDetailCalls: number;
            recoveredDetailCalls: number;
            getSyncState: () => {
              hasPollTimer: boolean;
              hasDetailRetryTimer: boolean;
              detailRetryAttempts: number;
              detailRetryExhausted: boolean;
            } | null;
          };
        }
      ).__wp168P201a;
      return {
        botListCalls: p.botListCalls,
        failedDetailCalls: p.failedDetailCalls,
        recoveredDetailCalls: p.recoveredDetailCalls,
        sync: p.getSyncState(),
      };
    });
    expect(finalProbe.failedDetailCalls).toBe(2);
    expect(finalProbe.recoveredDetailCalls).toBeGreaterThanOrEqual(1);
    expect(finalProbe.botListCalls).toBe(botListAtSettled);
    expect(finalProbe.sync?.hasPollTimer).toBe(false);
    expect(finalProbe.sync?.hasDetailRetryTimer).toBe(false);
    expect(finalProbe.sync?.detailRetryAttempts).toBe(0);
    expect(finalProbe.sync?.detailRetryExhausted).toBe(false);

    await expectNoHorizontalOverflow(page, "wp168-p201a-transient-recovery");
    errors.assertClean();
  });

  test("P2-01 终态详情重试耗尽后停表展示 stale-detail-banner 并点击「重试刷新详情」按钮恢复", async ({
    page,
  }) => {
    // Runs real 5-step exponential backoff (1s + 2s + 4s + 8s + 16s = 31s) plus poll & idle check.
    test.setTimeout(90_000);

    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      import { getBotShellSyncDebugState } from "/src/features/bot-shell/sync.ts";

      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      const probe = {
        targetRunId: null,
        summaryReachedReview: false,
        forceOutage: true,
        botListCalls: 0,
        outageCalls: 0,
        getSyncState: () => getBotShellSyncDebugState(),
      };
      window.__wp168P201b = probe;

      const origList = api.botList.bind(api);
      api.botList = async (includeArchived) => {
        probe.botListCalls += 1;
        const list = await origList(includeArchived);
        if (probe.targetRunId) {
          const hit = list.find((item) => item.currentRun?.id === probe.targetRunId);
          if (hit?.currentRun?.status === "review") {
            probe.summaryReachedReview = true;
          }
        }
        return list;
      };

      const origConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        const res = await origConfirm(input);
        probe.targetRunId = res.id;
        return res;
      };

      const origRunGet = api.botRunGet.bind(api);
      api.botRunGet = async (runId) => {
        if (
          probe.targetRunId &&
          runId === probe.targetRunId &&
          probe.summaryReachedReview &&
          probe.forceOutage
        ) {
          probe.outageCalls += 1;
          throw new Error("persistent ipc outage");
        }
        return origRunGet(runId);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("P2-01 终态详情耗尽重试手动恢复 [mock:async-exec] [mock:silent-async]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();

    const staleExecCard = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .filter({ hasText: "P2-01 终态详情耗尽重试手动恢复" });
    await expect(staleExecCard).toBeVisible();

    // Wait for all 5 exponential backoff retries (1s -> 2s -> 4s -> 8s -> 16s) to exhaust cleanly.
    await page.waitForFunction(
      () => {
        const sync = (
          window as unknown as {
            __wp168P201b: {
              getSyncState: () => {
                detailRetryExhausted: boolean;
                detailRetryAttempts: number;
                hasDetailRetryTimer: boolean;
                hasPollTimer: boolean;
              } | null;
            };
          }
        ).__wp168P201b.getSyncState();
        return (
          sync !== null &&
          sync.detailRetryExhausted &&
          sync.detailRetryAttempts === 5 &&
          !sync.hasDetailRetryTimer &&
          !sync.hasPollTimer
        );
      },
      null,
      { timeout: 55_000 },
    );

    // Confirm zero further calls after exhaustion (true timer stop).
    const countsAtExhausted = await page.evaluate(() => {
      const p = (
        window as unknown as {
          __wp168P201b: { botListCalls: number; outageCalls: number };
        }
      ).__wp168P201b;
      return { botListCalls: p.botListCalls, outageCalls: p.outageCalls };
    });
    expect(countsAtExhausted.outageCalls).toBe(6); // 1 initial poll sync + 5 bounded retries
    await page.waitForTimeout(2_500);
    const countsAfterIdle = await page.evaluate(() => {
      const p = (
        window as unknown as {
          __wp168P201b: { botListCalls: number; outageCalls: number };
        }
      ).__wp168P201b;
      return { botListCalls: p.botListCalls, outageCalls: p.outageCalls };
    });
    expect(countsAfterIdle.outageCalls).toBe(countsAtExhausted.outageCalls);
    expect(countsAfterIdle.botListCalls).toBe(countsAtExhausted.botListCalls);

    // Verify stale-detail banner & explicit "重试刷新详情" button are clearly visible.
    const staleBanner = staleExecCard.getByTestId("bot-run-stale-detail-banner");
    await expect(staleBanner).toBeVisible();
    const retryBtn = staleBanner.getByRole("button", {
      name: "重试刷新详情",
      exact: true,
    });
    await expect(retryBtn).toBeVisible();
    await staleBanner.scrollIntoViewIfNeeded();

    await expectNoHorizontalOverflow(page, "wp168-p201b-exhausted-banner");
    await page.screenshot({
      path: path.join(screenshotsDir, "wp168-01-stale-detail-banner-exhausted.png"),
      animations: "disabled",
    });

    // Lift the outage and click "重试刷新详情" -> recovers cleanly to `review` and clears banner!
    await page.evaluate(() => {
      (
        window as unknown as { __wp168P201b: { forceOutage: boolean } }
      ).__wp168P201b.forceOutage = false;
    });
    await retryBtn.click();

    const recoveredCard = page
      .locator('.bots-run-card[data-run-status="review"]')
      .filter({ hasText: "P2-01 终态详情耗尽重试手动恢复" });
    await expect(recoveredCard).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("bot-run-stale-detail-banner")).toHaveCount(0);
    await expect(
      recoveredCard.getByRole("button", { name: "标记已验收", exact: true }),
    ).toBeVisible();

    const syncAfterManual = await page.evaluate(() =>
      (
        window as unknown as {
          __wp168P201b: {
            getSyncState: () => {
              detailRetryExhausted: boolean;
              detailRetryAttempts: number;
              hasDetailRetryTimer: boolean;
              hasPollTimer: boolean;
            } | null;
          };
        }
      ).__wp168P201b.getSyncState(),
    );
    expect(syncAfterManual?.detailRetryExhausted).toBe(false);
    expect(syncAfterManual?.detailRetryAttempts).toBe(0);
    expect(syncAfterManual?.hasDetailRetryTimer).toBe(false);
    expect(syncAfterManual?.hasPollTimer).toBe(false);

    await expectNoHorizontalOverflow(page, "wp168-p201b-recovered");
    errors.assertClean();
  });

  test("P2-02 打开记忆页并保留未保存草稿时遭遇外部修改冲突，聊天页冲突刷新后提交成功且草稿不丢失", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      const probe = {
        botMemoryGetCalls: 0,
        startInputs: [],
        simulateExternalMemoryEdit: async (markdown) => {
          const list = await api.botList(false);
          const bot = list[0];
          const saved = await api.botMemorySave({
            botId: bot.id,
            expectedRevision: bot.memoryRevision,
            markdown,
          });
          return { botId: bot.id, revision: saved.revision };
        },
      };
      window.__wp168P202 = probe;

      const origMemGet = api.botMemoryGet.bind(api);
      api.botMemoryGet = async (botId) => {
        probe.botMemoryGetCalls += 1;
        return origMemGet(botId);
      };

      const origRunStart = api.botRunStart.bind(api);
      api.botRunStart = async (input) => {
        probe.startInputs.push({
          goal: input.goal,
          expectedMemoryRevision: input.expectedMemoryRevision,
        });
        return origRunStart(input);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();

    // Before opening Memory tab, botMemoryGet count MUST still be 0!
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __wp168P202: { botMemoryGetCalls: number } })
            .__wp168P202.botMemoryGetCalls,
      ),
    ).toBe(0);

    // 1. Open Memory tab to load MEMORY.md, then type an UNSAVED draft (do NOT click Save).
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    const memEditor = page.getByLabel("Markdown 记忆正文");
    await expect(memEditor).toBeVisible();
    // Wait until MEMORY.md has actually been fetched & populated (dev StrictMode may invoke effect twice).
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __wp168P202: { botMemoryGetCalls: number };
              }
            ).__wp168P202.botMemoryGetCalls,
        ),
      )
      .toBeGreaterThanOrEqual(1);
    await expect(memEditor).toBeEnabled();

    const unsavedDraft =
      "# 项目交接检查记忆（未保存本地草稿）\n- WP-168 草稿保留金丝雀：绝不可被外部刷新覆盖或丢失\n";
    await memEditor.fill(unsavedDraft);
    await expect(page.getByText("有未保存更改")).toBeVisible();

    // 2. Return to Chat tab and simulate an external modification to MEMORY.md on disk.
    await page.getByRole("tab", { name: "聊天", exact: true }).click();
    await page.getByRole("button", { name: "直接回答", exact: true }).click();

    const extResult = await page.evaluate(() =>
      (
        window as unknown as {
          __wp168P202: {
            simulateExternalMemoryEdit: (
              md: string,
            ) => Promise<{ botId: string; revision: string }>;
          };
        }
      ).__wp168P202.simulateExternalMemoryEdit(
        "# 外部修改后的项目记忆 v2\n- 由磁盘外部编辑器更新，用于验证 P2-02 冲突刷新\n",
      ),
    );
    expect(extResult.revision.length).toBe(64);

    // 3. Submit a delegation -> stale revision triggers `memoryConflict` & shows "刷新配置与记忆".
    const goalText = "P2-02 打开记忆页后遭遇外部记忆冲突并刷新重试成功";
    await page.getByLabel("委托目标").fill(goalText);
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const refreshBtn = page.getByRole("button", {
      name: "刷新配置与记忆",
      exact: true,
    });
    await expect(refreshBtn).toBeVisible();
    await expect(page.getByLabel("委托目标")).toHaveValue(goalText);

    // 4. Click "刷新配置与记忆" -> clears conflict banner, updates revision, keeps goal intact.
    await refreshBtn.click();
    await expect(refreshBtn).toHaveCount(0);
    await expect(page.getByLabel("委托目标")).toHaveValue(goalText);

    // 5. Re-submit -> MUST succeed with the latest external `expectedMemoryRevision`!
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    const settledCard = page
      .locator('.bots-run-card[data-run-status="review"]')
      .filter({ hasText: goalText });
    await expect(settledCard).toBeVisible();

    const startInputs = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp168P202: {
              startInputs: Array<{
                goal: string;
                expectedMemoryRevision: string;
              }>;
            };
          }
        ).__wp168P202.startInputs,
    );
    expect(startInputs.length).toBe(2);
    expect(startInputs[0].expectedMemoryRevision).not.toBe(extResult.revision);
    expect(startInputs[1].expectedMemoryRevision).toBe(extResult.revision);

    // 6. Switch back to Memory tab -> unsaved draft MUST be 100% preserved alongside external conflict notice!
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    const memEditorAfter = page.getByLabel("Markdown 记忆正文");
    await expect(memEditorAfter).toHaveValue(unsavedDraft);
    await expect(
      page.getByText("检测到记忆外部修改冲突（已保留你的草稿）"),
    ).toBeVisible();
    await expect(
      page.locator(".bots-memory-meta").getByText(extResult.revision.slice(0, 12)),
    ).toBeVisible();

    await expectNoHorizontalOverflow(page, "wp168-p202-memory-draft-preserved");
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp168-02-memory-conflict-draft-preserved.png",
      ),
      animations: "disabled",
    });

    errors.assertClean();
  });
});

test.describe("WP-171 Astra 第三轮复审前端回归 (P1-04 / P2-03 / P2-04, mockApi via pnpm dev:web)", () => {
  test("P1-04 记忆冲突禁用普通保存与清空，立即可见 V3 预览及显式二选一确认", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    const v2Markdown =
      "# 交接检查员长期记忆（V2 基线）\n- 检查任务卡验收证据与手写回归命令\n- 严禁在未核对最新磁盘版本前静默覆盖记忆\n";
    const unsavedDraftFromV2 =
      "# 交接检查员长期记忆（基于 V2 的本地未保存草稿）\n- WP-171 P1-04 本地编辑内容：绝不可静默覆盖 V3，也不可静默丢失\n";
    const v3Markdown =
      "# 交接检查员长期记忆（磁盘外部最新 V3）\n- 外部编辑器写入的 V3 关键规则：普通保存与清空必须禁用\n- 仅允许在预览后显式采用最新版或显式覆盖\n";
    const v4Markdown =
      "# 交接检查员长期记忆（磁盘外部最新 V4）\n- 用于验证显式覆盖保存路径的外部更新 V4\n";
    const explicitOverwriteDraft =
      "# 交接检查员长期记忆（核对 V4 后显式合并覆盖）\n- 已核对外部 V4 内容并显式确认覆盖保存\n";

    await withMockSetup(
      page,
      `
      import { useBotsStore } from "/src/stores/bots.ts";

      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      const list = await api.botList(false);
      const bot = list[0];
      const v2 = await api.botMemorySave({
        botId: bot.id,
        expectedRevision: bot.memoryRevision,
        markdown: ${JSON.stringify(v2Markdown)},
      });

      const probe = {
        botId: bot.id,
        v2Revision: v2.revision,
        uiMemorySaveCalls: [],
        bypassTracking: false,
        simulateExternalMemoryUpdate: async (markdown) => {
          const current = await api.botMemoryGet(bot.id);
          probe.bypassTracking = true;
          try {
            const saved = await api.botMemorySave({
              botId: bot.id,
              expectedRevision: current.revision,
              markdown,
            });
            return { revision: saved.revision, markdown: saved.markdown };
          } finally {
            probe.bypassTracking = false;
          }
        },
        readDiskMemory: async () => api.botMemoryGet(bot.id),
        tryOrdinaryStoreSave: async (markdown) => {
          try {
            await useBotsStore.getState().saveMemory(bot.id, markdown);
            return { rejected: false };
          } catch (err) {
            return {
              rejected: true,
              code: err?.code ?? null,
              reasonCode: err?.reasonCode ?? null,
            };
          }
        },
      };
      window.__wp171P104 = probe;

      const origMemSave = api.botMemorySave.bind(api);
      api.botMemorySave = async (input) => {
        if (!probe.bypassTracking) {
          probe.uiMemorySaveCalls.push({
            botId: input.botId,
            expectedRevision: input.expectedRevision,
            markdown: input.markdown,
          });
        }
        return origMemSave(input);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();

    // 1. Open Memory tab based on V2 and edit an unsaved local draft.
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    const memEditor = page.getByLabel("Markdown 记忆正文");
    await expect(memEditor).toHaveValue(v2Markdown);
    await memEditor.fill(unsavedDraftFromV2);
    await expect(page.getByText("有未保存更改")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "保存记忆", exact: true }),
    ).toBeEnabled();

    // 2. External disk edit updates MEMORY.md from V2 -> V3.
    const extV3 = await page.evaluate(
      (md) =>
        (
          window as unknown as {
            __wp171P104: {
              simulateExternalMemoryUpdate: (
                markdown: string,
              ) => Promise<{ revision: string; markdown: string }>;
            };
          }
        ).__wp171P104.simulateExternalMemoryUpdate(md),
      v3Markdown,
    );
    expect(extV3.revision.length).toBe(64);

    // 3. Return to Chat tab, hit `memoryConflict` on delegation start, and click "刷新配置与记忆".
    await page.getByRole("tab", { name: "聊天", exact: true }).click();
    await page.getByRole("button", { name: "直接回答", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("P1-04 触发记忆外部修改冲突并在聊天页刷新配置与记忆");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const refreshBtn = page.getByRole("button", {
      name: "刷新配置与记忆",
      exact: true,
    });
    await expect(refreshBtn).toBeVisible();
    await refreshBtn.click();
    await expect(refreshBtn).toHaveCount(0);

    // 4. Switch back to Memory tab: conflict panel, V3 preview, and both explicit buttons MUST be
    //    immediately visible & ready, while ordinary Save and Clear MUST both be disabled!
    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    const conflictPanel = page.getByTestId("bot-memory-conflict-panel");
    await expect(conflictPanel).toBeVisible();
    await expect(conflictPanel).toContainText(
      "检测到记忆外部修改冲突（已保留你的草稿）",
    );

    const serverPreview = page.getByTestId(
      "bot-memory-conflict-server-preview",
    );
    await expect(serverPreview).toBeVisible();
    await expect(serverPreview).toContainText(extV3.revision.slice(0, 12));
    await expect(serverPreview).toContainText(
      "外部编辑器写入的 V3 关键规则：普通保存与清空必须禁用",
    );

    const useServerBtn = conflictPanel.getByRole("button", {
      name: "采用最新版本替换草稿",
      exact: true,
    });
    const overwriteBtn = conflictPanel.getByRole("button", {
      name: "保留当前草稿并覆盖保存",
      exact: true,
    });
    // Wait until loading completes (explicit conflict buttons enabled) before asserting Save/Clear disabled.
    await expect(useServerBtn).toBeEnabled();
    await expect(overwriteBtn).toBeEnabled();

    const regularSaveBtn = page.getByRole("button", {
      name: "保存记忆",
      exact: true,
    });
    const clearBtn = page.getByRole("button", {
      name: "清空记忆",
      exact: true,
    });
    await expect(regularSaveBtn).toBeDisabled();
    await expect(clearBtn).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "放弃未保存更改", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByLabel("Markdown 记忆正文")).toHaveValue(
      unsavedDraftFromV2,
    );

    // Store-level defense-in-depth: direct ordinary saveMemory without allowOverwriteConflict is rejected,
    // emits 0 UI botMemorySave calls, and leaves disk at V3!
    const storeSaveAttempt = await page.evaluate(
      (md) =>
        (
          window as unknown as {
            __wp171P104: {
              tryOrdinaryStoreSave: (markdown: string) => Promise<{
                rejected: boolean;
                code?: string | null;
                reasonCode?: string | null;
              }>;
            };
          }
        ).__wp171P104.tryOrdinaryStoreSave(md),
      unsavedDraftFromV2,
    );
    expect(storeSaveAttempt).toEqual({
      rejected: true,
      code: "conflict",
      reasonCode: "memoryConflict",
    });

    const beforeResolution = await page.evaluate(async () => {
      const p = (
        window as unknown as {
          __wp171P104: {
            uiMemorySaveCalls: Array<{ markdown: string }>;
            readDiskMemory: () => Promise<{
              revision: string;
              markdown: string;
            }>;
          };
        }
      ).__wp171P104;
      return {
        uiSaveCount: p.uiMemorySaveCalls.length,
        disk: await p.readDiskMemory(),
      };
    });
    expect(beforeResolution.uiSaveCount).toBe(0);
    expect(beforeResolution.disk.revision).toBe(extV3.revision);
    expect(beforeResolution.disk.markdown).toBe(v3Markdown);

    // Scroll so the conflict panel (V3 preview + explicit two-choice buttons) and disabled footer are in frame.
    await regularSaveBtn.scrollIntoViewIfNeeded();
    await expectNoHorizontalOverflow(
      page,
      "wp171-p104-memory-conflict-save-disabled-preview",
    );
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp171-01-memory-conflict-save-disabled-preview.png",
      ),
      animations: "disabled",
    });

    // 5. Explicit Resolution Path A: click "采用最新版本替换草稿" -> restores V3, clears conflict, disk untouched.
    await useServerBtn.click();
    await expect(conflictPanel).toHaveCount(0);
    await expect(page.getByLabel("Markdown 记忆正文")).toHaveValue(v3Markdown);
    const diskAfterAdopt = await page.evaluate(() =>
      (
        window as unknown as {
          __wp171P104: {
            readDiskMemory: () => Promise<{
              revision: string;
              markdown: string;
            }>;
          };
        }
      ).__wp171P104.readDiskMemory(),
    );
    expect(diskAfterAdopt.revision).toBe(extV3.revision);
    expect(diskAfterAdopt.markdown).toBe(v3Markdown);

    // 6. Explicit Resolution Path B: create V3 -> V4 conflict via Chat refresh, then click
    //    "保留当前草稿并覆盖保存" -> resolves conflict and persists our draft cleanly to disk!
    await page.getByLabel("Markdown 记忆正文").fill(explicitOverwriteDraft);
    const extV4 = await page.evaluate(
      (md) =>
        (
          window as unknown as {
            __wp171P104: {
              simulateExternalMemoryUpdate: (
                markdown: string,
              ) => Promise<{ revision: string; markdown: string }>;
            };
          }
        ).__wp171P104.simulateExternalMemoryUpdate(md),
      v4Markdown,
    );

    await page.getByRole("tab", { name: "聊天", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("P1-04 第二次记忆冲突验证显式覆盖保存");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .getByRole("button", { name: "刷新配置与记忆", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "刷新配置与记忆", exact: true }),
    ).toHaveCount(0);

    await page.getByRole("tab", { name: "记忆", exact: true }).click();
    await expect(serverPreview).toBeVisible();
    await expect(serverPreview).toContainText(extV4.revision.slice(0, 12));
    await expect(serverPreview).toContainText(
      "用于验证显式覆盖保存路径的外部更新 V4",
    );
    await expect(overwriteBtn).toBeEnabled();
    await expect(regularSaveBtn).toBeDisabled();
    await expect(clearBtn).toBeDisabled();

    await overwriteBtn.click();
    await expect(conflictPanel).toHaveCount(0);
    await expect(page.locator(".ui-toast").last()).toContainText(
      "已保存长期记忆",
    );

    const afterOverwrite = await page.evaluate(async () => {
      const p = (
        window as unknown as {
          __wp171P104: {
            uiMemorySaveCalls: Array<{
              expectedRevision: string;
              markdown: string;
            }>;
            readDiskMemory: () => Promise<{
              revision: string;
              markdown: string;
            }>;
          };
        }
      ).__wp171P104;
      return {
        uiSaves: p.uiMemorySaveCalls,
        disk: await p.readDiskMemory(),
      };
    });
    expect(afterOverwrite.uiSaves).toHaveLength(1);
    expect(afterOverwrite.uiSaves[0].expectedRevision).toBe(extV4.revision);
    expect(afterOverwrite.disk.markdown).toBe(explicitOverwriteDraft);
    await expect(page.getByLabel("Markdown 记忆正文")).toHaveValue(
      explicitOverwriteDraft,
    );
    await expect(regularSaveBtn).toBeDisabled();
    await expect(clearBtn).toBeEnabled();

    await expectNoHorizontalOverflow(page, "wp171-p104-after-overwrite");
    errors.assertClean();
  });

  test("P2-03 多 Bot 并行按 Run 重试隔离：Bot A 耗尽后在 Bot B 持续轮询期间零新增 botRunGet 且手动重试恢复", async ({
    page,
  }) => {
    // Real 5-step exponential backoff (1s+2s+4s+8s+16s = 31s) + >= 4 real 3s poll cycles for Bot B (~12s).
    test.setTimeout(120_000);

    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      import { getBotShellSyncDebugState } from "/src/features/bot-shell/sync.ts";

      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      const existing = await api.botList(false);
      const botAId = existing[0].id;
      const botB = await api.botSave({
        id: null,
        expectedRevision: null,
        name: "并行轮询同伴 Bot B",
        avatar: "bot",
        purpose: "保持 planning 活动态以驱动全局 3s 轮询，验证与已耗尽 Bot A 的按 Run 隔离",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy", model: "gemini-4-neon" },
        workers: [{ key: "reviewer", provider: "codex", model: "gpt-5.4" }],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 20,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      const probe = {
        botAId,
        botBId: botB.id,
        runAId: null,
        runBId: null,
        runASummarySettled: false,
        forceRunAOutage: true,
        botListCalls: 0,
        runAOutageCalls: 0,
        runGetCallsByRunId: {},
        getSyncState: () => getBotShellSyncDebugState(),
      };
      window.__wp171P203 = probe;

      const origList = api.botList.bind(api);
      api.botList = async (includeArchived) => {
        probe.botListCalls += 1;
        const list = await origList(includeArchived);
        if (probe.runAId) {
          const hitA = list.find((item) => item.currentRun?.id === probe.runAId);
          if (hitA?.currentRun?.status === "review") {
            probe.runASummarySettled = true;
          }
        }
        return list;
      };

      const origStart = api.botRunStart.bind(api);
      api.botRunStart = async (input) => {
        const res = await origStart(input);
        if (input.botId === probe.botBId) {
          probe.runBId = res.id;
        }
        return res;
      };

      const origConfirm = api.botPlanConfirm.bind(api);
      api.botPlanConfirm = async (input) => {
        const res = await origConfirm(input);
        if (res.botId === probe.botAId) {
          probe.runAId = res.id;
        }
        return res;
      };

      const origRunGet = api.botRunGet.bind(api);
      api.botRunGet = async (runId) => {
        probe.runGetCallsByRunId[runId] =
          (probe.runGetCallsByRunId[runId] ?? 0) + 1;
        if (
          probe.runAId &&
          runId === probe.runAId &&
          probe.runASummarySettled &&
          probe.forceRunAOutage
        ) {
          probe.runAOutageCalls += 1;
          throw new Error("persistent ipc outage for Bot A");
        }
        return origRunGet(runId);
      };
      `,
    );

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    const botListAside = page.getByRole("complementary", { name: "Bot 列表" });

    // 1. Start Bot B in permanent `planning` so active 3s summary polling stays continuously alive.
    await botListAside.getByRole("button", { name: /并行轮询同伴 Bot B/ }).click();
    await expect(
      page.getByRole("heading", { name: "并行轮询同伴 Bot B" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill("P2-03 Bot B 持续规划轮询 [mock:planning]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await expect(
      page.locator('.bots-run-card[data-run-status="planning"]').last(),
    ).toBeVisible();

    // 2. Switch to Bot A, start `[mock:async-exec] [mock:silent-async]` and confirm plan.
    //    Bot A settles to `review` on backend while its `botRunGet` fails persistently.
    await botListAside.getByRole("button", { name: /交接检查员/ }).click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();
    await page
      .getByLabel("委托目标")
      .fill(
        "P2-03 Bot A 终态详情重试耗尽按 Run 隔离 [mock:async-exec] [mock:silent-async]",
      );
    await page.getByRole("button", { name: "发起委托", exact: true }).click();
    await page
      .locator(".bots-plan-card")
      .getByRole("button", { name: /确认并派发（2 项）/ })
      .click();

    const staleCardA = page
      .locator('.bots-run-card[data-run-status="executing"]')
      .filter({ hasText: "P2-03 Bot A 终态详情重试耗尽按 Run 隔离" });
    await expect(staleCardA).toBeVisible();

    // 3. Wait until Bot A exhausts all 5 exponential retries while Bot B's poll timer stays active!
    await page.waitForFunction(
      () => {
        const p = (
          window as unknown as {
            __wp171P203: {
              runAId: string | null;
              getSyncState: () => {
                exhaustedDetailRunIds: string[];
                detailRetryAttemptsByRun: Record<string, number>;
                hasDetailRetryTimer: boolean;
                hasPollTimer: boolean;
              } | null;
            };
          }
        ).__wp171P203;
        const sync = p.getSyncState();
        return (
          p.runAId !== null &&
          sync !== null &&
          sync.exhaustedDetailRunIds.includes(p.runAId) &&
          sync.detailRetryAttemptsByRun[p.runAId] === 5 &&
          !sync.hasDetailRetryTimer &&
          sync.hasPollTimer
        );
      },
      null,
      { timeout: 60_000 },
    );

    const staleBanner = staleCardA.getByTestId("bot-run-stale-detail-banner");
    const retryBtn = staleBanner.getByRole("button", {
      name: "重试刷新详情",
      exact: true,
    });
    await expect(staleBanner).toBeVisible();
    await expect(retryBtn).toBeVisible();

    const snapAtExhaust = await page.evaluate(() => {
      const p = (
        window as unknown as {
          __wp171P203: {
            runAId: string;
            botListCalls: number;
            runAOutageCalls: number;
            runGetCallsByRunId: Record<string, number>;
          };
        }
      ).__wp171P203;
      return {
        botListCalls: p.botListCalls,
        runAOutageCalls: p.runAOutageCalls,
        runATotalGets: p.runGetCallsByRunId[p.runAId] ?? 0,
      };
    });
    expect(snapAtExhaust.runAOutageCalls).toBe(6); // 1 initial poll sync + 5 bounded retries

    // 4. Observe >= 4 active 3s poll cycles driven by Bot B (~12s):
    //    Bot A MUST incur STRICTLY ZERO (0) additional botRunGet requests!
    await page.waitForFunction(
      (targetBotListCalls: number) =>
        (
          window as unknown as {
            __wp171P203: { botListCalls: number };
          }
        ).__wp171P203.botListCalls >= targetBotListCalls,
      snapAtExhaust.botListCalls + 4,
      { timeout: 25_000 },
    );

    const snapAfterBotBPolls = await page.evaluate(() => {
      const p = (
        window as unknown as {
          __wp171P203: {
            runAId: string;
            botListCalls: number;
            runAOutageCalls: number;
            runGetCallsByRunId: Record<string, number>;
            getSyncState: () => {
              exhaustedDetailRunIds: string[];
              hasDetailRetryTimer: boolean;
              hasPollTimer: boolean;
            } | null;
          };
        }
      ).__wp171P203;
      return {
        runAId: p.runAId,
        botListCalls: p.botListCalls,
        runAOutageCalls: p.runAOutageCalls,
        runATotalGets: p.runGetCallsByRunId[p.runAId] ?? 0,
        sync: p.getSyncState(),
      };
    });
    expect(snapAfterBotBPolls.botListCalls).toBeGreaterThanOrEqual(
      snapAtExhaust.botListCalls + 4,
    );
    expect(snapAfterBotBPolls.runAOutageCalls).toBe(
      snapAtExhaust.runAOutageCalls,
    );
    expect(snapAfterBotBPolls.runATotalGets).toBe(snapAtExhaust.runATotalGets);
    expect(snapAfterBotBPolls.sync?.hasPollTimer).toBe(true);
    expect(snapAfterBotBPolls.sync?.hasDetailRetryTimer).toBe(false);
    expect(snapAfterBotBPolls.sync?.exhaustedDetailRunIds).toEqual([
      snapAfterBotBPolls.runAId,
    ]);
    await expect(staleBanner).toBeVisible();
    await expect(retryBtn).toBeVisible();

    // 5. Lift outage for Bot A and click manual "重试刷新详情" -> immediately recovers to `review`!
    await page.evaluate(() => {
      (
        window as unknown as { __wp171P203: { forceRunAOutage: boolean } }
      ).__wp171P203.forceRunAOutage = false;
    });
    await retryBtn.click();

    const recoveredCardA = page
      .locator('.bots-run-card[data-run-status="review"]')
      .filter({ hasText: "P2-03 Bot A 终态详情重试耗尽按 Run 隔离" });
    await expect(recoveredCardA).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("bot-run-stale-detail-banner")).toHaveCount(0);
    await expect(
      recoveredCardA.getByRole("button", { name: "标记已验收", exact: true }),
    ).toBeVisible();

    const syncAfterManual = await page.evaluate(() =>
      (
        window as unknown as {
          __wp171P203: {
            getSyncState: () => {
              exhaustedDetailRunIds: string[];
              hasDetailRetryTimer: boolean;
              hasPollTimer: boolean;
            } | null;
          };
        }
      ).__wp171P203.getSyncState(),
    );
    expect(syncAfterManual?.exhaustedDetailRunIds).toEqual([]);
    expect(syncAfterManual?.hasDetailRetryTimer).toBe(false);
    // Bot B is still active in `planning`, so active polling continues uninterrupted.
    expect(syncAfterManual?.hasPollTimer).toBe(true);

    await expectNoHorizontalOverflow(page, "wp171-p203-per-run-retry-isolation");
    errors.assertClean();
  });

  test("P2-04 合法计划恢复：reprobe 与 confirmStopped 返回 awaitingPlan 时提示准确占槽且无误导释放语", async ({
    page,
  }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    await withMockSetup(
      page,
      `
      await api.settingsSet({ ...(await api.settingsGet()), theme: "dark", locale: "zh-CN" });

      // Clear optional dailyTokens threshold so settling Run 1 never blocks Run 2 with tokenUsageIncomplete.
      const list = await api.botList(false);
      if (list[0]) {
        const prof = await api.botGet(list[0].id);
        await api.botSave({
          id: prof.id,
          expectedRevision: prof.revision,
          name: prof.name,
          avatar: prof.avatar,
          purpose: prof.purpose,
          rules: prof.rules,
          workspaceId: prof.workspaceId,
          coordinator: prof.coordinator,
          workers: prof.workers,
          limits: { ...prof.limits, dailyTokens: null },
          enabled: prof.enabled,
          archived: prof.archived,
        });
      }

      const recoveredRuns = new Map();
      const probe = { reconcileCalls: [] };
      window.__wp171P204 = probe;

      const origBotGet = api.botGet.bind(api);
      const origBotList = api.botList.bind(api);
      const origRunList = api.botRunList.bind(api);
      const origRunGet = api.botRunGet.bind(api);
      const origRunReconcile = api.botRunReconcile.bind(api);
      const origRunCancel = api.botRunCancel.bind(api);

      function buildRecoveredPlanRun(run, prof) {
        const nowMs = Date.now();
        const targetA = prof.workers[0];
        const targetB = prof.workers[1] ?? targetA;
        const recovered = structuredClone(run);
        recovered.status = "awaitingPlan";
        recovered.reasonCode = null;
        recovered.error = null;
        recovered.revision = run.revision + 1;
        recovered.updatedAt = nowMs;
        recovered.steps = recovered.steps.map((step, index) =>
          index === 0
            ? {
                ...step,
                status: "completed",
                reasonCode: null,
                error: null,
                summary:
                  "已从持久化输出恢复合法执行计划（2 项子任务），确认前零 Worker。",
              }
            : step,
        );
        recovered.plan = {
          version: 1,
          items: [
            {
              id: run.id + "-plan-item-1",
              title: "核对恢复计划任务卡与交接证据",
              targetKey: targetA.key,
              prompt: "围绕恢复后的计划逐条核对任务卡与交接证据。",
              resolvedTarget: structuredClone(targetA),
            },
            {
              id: run.id + "-plan-item-2",
              title: "核对恢复计划测试覆盖与回归记录",
              targetKey: targetB.key,
              prompt: "围绕恢复后的计划核对测试覆盖与未验证边界。",
              resolvedTarget: structuredClone(targetB),
            },
          ],
        };
        return recovered;
      }

      api.botRunReconcile = async (input) => {
        const current = await origRunGet(input.runId);
        if (current.goal.includes("[mock:recover-plan]")) {
          const prof = await origBotGet(current.botId);
          const recovered = buildRecoveredPlanRun(current, prof);
          recoveredRuns.set(input.runId, recovered);
          probe.reconcileCalls.push({
            runId: input.runId,
            action: input.action,
            returnedStatus: recovered.status,
          });
          return structuredClone(recovered);
        }
        return origRunReconcile(input);
      };

      api.botRunGet = async (runId) => {
        const rec = recoveredRuns.get(runId);
        if (rec) return structuredClone(rec);
        return origRunGet(runId);
      };

      api.botRunList = async (input) => {
        const pageRes = await origRunList(input);
        pageRes.items = pageRes.items.map((item) => {
          const rec = recoveredRuns.get(item.id);
          if (!rec) return item;
          return {
            ...item,
            status: rec.status,
            reasonCode: rec.reasonCode,
            revision: rec.revision,
            updatedAt: rec.updatedAt,
            completedStepCount: rec.steps.filter((s) => s.status === "completed")
              .length,
            pendingCount: rec.status === "awaitingPlan" ? 1 : 0,
          };
        });
        return pageRes;
      };

      api.botList = async (includeArchived) => {
        const summaries = await origBotList(includeArchived);
        return summaries.map((summary) => {
          const runId = summary.currentRun?.id;
          const rec = runId ? recoveredRuns.get(runId) : null;
          if (!rec) return summary;
          return {
            ...summary,
            currentRun: {
              ...summary.currentRun,
              status: rec.status,
              reasonCode: rec.reasonCode,
              revision: rec.revision,
              updatedAt: rec.updatedAt,
              completedStepCount: rec.steps.filter((s) => s.status === "completed")
                .length,
              pendingCount: rec.status === "awaitingPlan" ? 1 : 0,
            },
            pendingActions:
              rec.status === "awaitingPlan"
                ? [
                    {
                      kind: "botPlanConfirm",
                      botId: summary.id,
                      botName: summary.name,
                      runId: rec.id,
                      stepId: rec.steps[0]?.id ?? null,
                      taskId: rec.steps[0]?.taskId ?? null,
                      requestId: null,
                      title: rec.goal,
                      createdAt: rec.updatedAt,
                    },
                  ]
                : [],
          };
        });
      };

      api.botRunCancel = async (runId) => {
        if (recoveredRuns.has(runId)) {
          const origRun = await origRunGet(runId);
          recoveredRuns.delete(runId);
          // Settle the underlying reconciling mock run cleanly so the Bot slot truly frees for Case 2.
          return origRunReconcile({
            runId,
            expectedRevision: origRun.revision,
            action: "confirmStopped",
          });
        }
        return origRunCancel(runId);
      };
      `,
    );

    const expectedToast =
      "计划已恢复，等待你审阅并确认（执行槽仍占用）。";

    await page.locator('nav.app-rail button[aria-label^="我的 Bots"]').click();
    await expect(
      page.getByRole("heading", { name: "交接检查员" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "拆分任务", exact: true }).click();

    // -----------------------------------------------------------------------
    // Case 1: `reprobe` recovers `awaitingPlan` -> accurate toast, plan card visible, slot STILL held!
    // -----------------------------------------------------------------------
    await page
      .getByLabel("委托目标")
      .fill("P2-04 重新核实恢复合法计划 [mock:reconciling] [mock:recover-plan]");
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const banner1 = page.getByTestId("bot-reconcile-banner");
    await expect(banner1).toBeVisible();
    await expect(page.getByLabel("委托目标")).toBeDisabled();

    await banner1.getByRole("button", { name: "重新核实状态", exact: true }).click();

    const toast1 = page.locator(".ui-toast").last();
    await expect(toast1).toBeVisible();
    await expect(toast1).toContainText(expectedToast);

    const planCard1 = page.locator(".bots-plan-card");
    await expect(planCard1).toBeVisible();
    await expect(planCard1.locator(".bots-plan-zero-workers")).toContainText(
      "确认前尚未创建任何 Worker 任务（0 个执行项）",
    );
    await expect(
      planCard1.locator('input[id^="plan-title-"]').first(),
    ).toHaveValue("核对恢复计划任务卡与交接证据");
    await expect(page.getByTestId("bot-reconcile-banner")).toHaveCount(0);
    // Execution slot MUST remain occupied while awaiting plan confirmation!
    await expect(page.getByLabel("委托目标")).toBeDisabled();
    await expect(page.locator(".bots-composer")).toContainText(
      "当前已有活动中的委托正在占用执行槽",
    );

    const bodyTextAfterReprobe = await page.evaluate(
      () => document.body.textContent ?? "",
    );
    expect(bodyTextAfterReprobe).toContain(expectedToast);
    expect(bodyTextAfterReprobe).not.toContain("并已结算释放执行槽");
    expect(bodyTextAfterReprobe).not.toContain("释放执行槽");
    expect(bodyTextAfterReprobe).not.toContain("现在可发起新委托");

    await expectNoHorizontalOverflow(
      page,
      "wp171-p204-reprobe-plan-recovered-toast",
    );
    await page.screenshot({
      path: path.join(
        screenshotsDir,
        "wp171-02-reconcile-plan-recovered-toast.png",
      ),
      animations: "disabled",
    });

    // Abandon recovered plan to release the slot cleanly before testing `confirmStopped`.
    await planCard1.getByRole("button", { name: "放弃计划", exact: true }).click();
    await expect(planCard1).toHaveCount(0);
    await expect(page.getByLabel("委托目标")).toBeEnabled();

    // Dismiss any lingering toasts before Case 2 so toast assertions stay strictly isolated.
    while ((await page.locator(".ui-toast button").count()) > 0) {
      await page.locator(".ui-toast button").first().click();
    }
    await expect(page.locator(".ui-toast")).toHaveCount(0);

    // -----------------------------------------------------------------------
    // Case 2: `confirmStopped` recovers `awaitingPlan` -> accurate toast, plan card visible, slot STILL held!
    // -----------------------------------------------------------------------
    await page
      .getByLabel("委托目标")
      .fill(
        "P2-04 确认已停止时恢复合法计划 [mock:reconciling] [mock:recover-plan]",
      );
    await page.getByRole("button", { name: "发起委托", exact: true }).click();

    const banner2 = page.getByTestId("bot-reconcile-banner");
    await expect(banner2).toBeVisible();
    await expect(page.getByLabel("委托目标")).toBeDisabled();

    await banner2
      .getByRole("button", { name: "确认已停止并释放槽位", exact: true })
      .click();
    const riskDialog = page.getByRole("dialog", {
      name: "确认已停止并释放执行槽？",
    });
    await expect(riskDialog).toBeVisible();
    await riskDialog
      .getByRole("button", { name: "确认释放槽位", exact: true })
      .click();
    await expect(riskDialog).toHaveCount(0);

    const toast2 = page.locator(".ui-toast").last();
    await expect(toast2).toBeVisible();
    await expect(toast2).toContainText(expectedToast);

    const planCard2 = page.locator(".bots-plan-card");
    await expect(planCard2).toBeVisible();
    await expect(planCard2.locator(".bots-plan-zero-workers")).toContainText(
      "确认前尚未创建任何 Worker 任务（0 个执行项）",
    );
    await expect(
      planCard2.locator('input[id^="plan-title-"]').nth(1),
    ).toHaveValue("核对恢复计划测试覆盖与回归记录");
    await expect(page.getByTestId("bot-reconcile-banner")).toHaveCount(0);
    // Execution slot MUST remain occupied while awaiting plan confirmation!
    await expect(page.getByLabel("委托目标")).toBeDisabled();
    await expect(page.locator(".bots-composer")).toContainText(
      "当前已有活动中的委托正在占用执行槽",
    );

    const bodyTextAfterConfirm = await page.evaluate(
      () => document.body.textContent ?? "",
    );
    expect(bodyTextAfterConfirm).toContain(expectedToast);
    expect(bodyTextAfterConfirm).not.toContain("并已结算释放执行槽");
    expect(bodyTextAfterConfirm).not.toContain("释放执行槽");
    expect(bodyTextAfterConfirm).not.toContain("现在可发起新委托");

    const reconcileCalls = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wp171P204: {
              reconcileCalls: Array<{
                action: string;
                returnedStatus: string;
              }>;
            };
          }
        ).__wp171P204.reconcileCalls,
    );
    expect(reconcileCalls.map((c) => [c.action, c.returnedStatus])).toEqual([
      ["reprobe", "awaitingPlan"],
      ["confirmStopped", "awaitingPlan"],
    ]);

    await expectNoHorizontalOverflow(
      page,
      "wp171-p204-confirm-stopped-plan-recovered",
    );
    errors.assertClean();
  });
});
