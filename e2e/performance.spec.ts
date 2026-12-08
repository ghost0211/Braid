import { expect, test } from "@playwright/test";
import { conversation, openTask, seedTitle } from "./helpers";

test("5000 条事件虚拟滚动、快速切换及 10 个并发任务", async ({
  page,
  context,
}) => {
  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  await page.goto("/");
  await openTask(page);
  // Prepare the completed history offscreen. The live-stream journey is
  // covered separately, so scroll metrics exclude fixture playback.
  const load = await page.evaluate(async () => {
    const { api } = await import("/src/lib/ipc/index.ts");
    const task = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      title: "WP51 长会话",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    const finished = new Promise<{ id: string; events: number; title: string }>(
      (resolve) => {
        const stop = api.onTaskUpdated(
          ({ id, status, lastEventSeq, title }) => {
            if (id !== task.id || status !== "idle" || lastEventSeq < 5000)
              return;
            stop();
            resolve({ id, events: lastEventSeq, title });
          },
        );
      },
    );
    await api.taskPrompt(task.id, [{ text: { text: "/mock long" } }]);
    return finished;
  });
  const longTask = load.id;
  expect(load.events).toBeGreaterThanOrEqual(5000);
  await openTask(page, load.title);
  const scroll = page.getByTestId("conversation-scroll");
  await expect(scroll).toContainText("1666 / 1666");
  const frames = await scroll.evaluate(async (element) => {
    const gaps: number[] = [];
    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => {
      longTasks.push(...list.getEntries().map((entry) => entry.duration));
    });
    observer.observe({ type: "longtask" });
    const start = await new Promise<number>(requestAnimationFrame);
    let previous = start;
    let maxRows = 0;
    for (let i = 0; i < 90; i++) {
      element.scrollTop =
        (((i + 1) % 30) / 29) * (element.scrollHeight - element.clientHeight);
      const now = await new Promise<number>(requestAnimationFrame);
      gaps.push(now - previous);
      previous = now;
      maxRows = Math.max(
        maxRows,
        element.querySelectorAll(".conversation-row").length,
      );
    }
    longTasks.push(...observer.takeRecords().map((entry) => entry.duration));
    observer.disconnect();
    return {
      fps: (1000 * gaps.length) / (previous - start),
      p95FrameMs: gaps.sort((a, b) => a - b)[Math.floor(gaps.length * 0.95)],
      longestFrameMs: gaps.at(-1),
      longTasksMs: longTasks,
      maxRows,
    };
  });
  expect(frames.maxRows).toBeGreaterThan(0);
  expect(frames.maxRows).toBeLessThan(150);
  await openTask(page, seedTitle);
  await openTask(page, load.title);
  await expect(conversation(page)).toHaveAttribute("data-task-id", longTask);

  const cdp = await context.newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage");
  const before = await cdp.send("Runtime.getHeapUsage");
  const activeIds = await page.evaluate(async () => {
    const { api } = await import("/src/lib/ipc/index.ts");
    const tasks = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        api.taskCreate({
          workspaceId: "ws-braid",
          provider: "agy",
          title: `wp51-load-${index}`,
          approvalPolicy: "ask",
          useWorktree: false,
          initialPrompt: [{ text: { text: "/mock permission" } }],
        }),
      ),
    );
    return tasks.map(({ id }) => id);
  });
  await expect
    .poll(async () =>
      page.evaluate(async (ids) => {
        const { api } = await import("/src/lib/ipc/index.ts");
        const tasks = await Promise.all(ids.map((id) => api.taskGet(id)));
        return tasks.filter(({ status }) => status === "awaitingApproval")
          .length;
      }, activeIds),
    )
    .toBe(10);

  const switches = await page.evaluate(
    async ({ seedTitle, longTitle, longTask }) => {
      const samples: number[] = [];
      for (let i = 0; i < 12; i++) {
        const [title, id] =
          i % 2 === 0 ? [seedTitle, "task-idle-unread"] : [longTitle, longTask];
        const button = Array.from(
          document.querySelectorAll<HTMLButtonElement>("#braid-sidebar button"),
        ).find((candidate) => candidate.getAttribute("aria-label") === title);
        if (!button) throw new Error(`Task button not found: ${title}`);
        const start = performance.now();
        button.click();
        const selector = `.conversation-view[data-task-id="${CSS.escape(id)}"]`;
        while (!document.querySelector(selector)) {
          if (performance.now() - start > 2000)
            throw new Error(`Task did not switch: ${id}`);
          await new Promise(requestAnimationFrame);
        }
        samples.push(performance.now() - start);
      }
      return samples;
    },
    { seedTitle, longTitle: load.title, longTask },
  );
  await expect(conversation(page)).toHaveAttribute("data-task-id", longTask);
  expect(pageErrors).toEqual([]);
  const loaded = await cdp.send("Runtime.getHeapUsage");
  await cdp.detach();
  const metrics = {
    ...load,
    ...frames,
    switches,
    idleHeapBytes: before.usedSize,
    loadedHeapBytes: loaded.usedSize,
  };
  console.log(`WP51_BROWSER_PERF ${JSON.stringify(metrics)}`);
  await test.info().attach("browser-perf.json", {
    body: JSON.stringify(metrics, null, 2),
    contentType: "application/json",
  });
});
