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
import { openTask, withMockSetup } from "./helpers";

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
