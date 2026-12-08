import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

function windowsQuery(command) {
  const result = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  const data = JSON.parse(result);
  return Array.isArray(data) ? data : [data];
}

const processSnapshot = () =>
  windowsQuery(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CreationDate | ConvertTo-Json -Compress",
  );

const privateWorkingSets = () =>
  new Map(
    windowsQuery(
      "Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object IDProcess,WorkingSetPrivate | ConvertTo-Json -Compress",
    ).map(({ IDProcess, WorkingSetPrivate }) => [
      IDProcess,
      Number(WorkingSetPrivate),
    ]),
  );

function processTree(processes, pid) {
  const tree = new Set([pid]);
  let size;
  do {
    size = tree.size;
    for (const process of processes) {
      if (tree.has(process.ParentProcessId)) tree.add(process.ProcessId);
    }
  } while (tree.size > size);
  return processes.filter((process) => tree.has(process.ProcessId));
}

async function webviewPort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function waitForDebugging(port, child) {
  const url = `http://127.0.0.1:${port}`;
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline && child.exitCode === null) {
    const response = await fetch(`${url}/json/version`, {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (response?.ok) return url;
    await delay(40);
  }
  throw new Error(`WebView2 CDP unavailable for PID ${child.pid}`);
}

async function measure(exe) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "braid-wp51-perf-"));
  const port = await webviewPort();
  const start = performance.now();
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    env: {
      ...process.env,
      BRAID_DATA_DIR: path.join(temp, "data"),
      BRAID_ENABLE_MOCK: "0",
      WEBVIEW2_USER_DATA_FOLDER: path.join(temp, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  let browser;
  try {
    await once(child, "spawn");
    browser = await chromium.connectOverCDP(
      await waitForDebugging(port, child),
      { timeout: 15_000 },
    );
    const context = browser.contexts()[0];
    const page =
      context.pages()[0] ??
      (await context.waitForEvent("page", { timeout: 15_000 }));
    await page
      .getByRole("button", { name: "下一步", exact: true })
      .first()
      .waitFor({ timeout: 30_000 });
    const interactiveMs = performance.now() - start;

    // Give provider probes and WebView2 the same idle settling window each run.
    await delay(5000);
    const tree = processTree(processSnapshot(), child.pid);
    const appWorkingSet = tree.find(
      ({ ProcessId }) => ProcessId === child.pid,
    )?.WorkingSetSize;
    const webviewWorkingSet = tree
      .filter(({ Name }) => Name === "msedgewebview2.exe")
      .reduce((sum, process) => sum + Number(process.WorkingSetSize), 0);
    if (!appWorkingSet || !webviewWorkingSet)
      throw new Error("Could not measure the app and WebView2 working sets");
    const privateBytes = privateWorkingSets();
    const appPrivateWorkingSet = privateBytes.get(child.pid);
    const webviewPrivateWorkingSet = tree
      .filter(({ Name }) => Name === "msedgewebview2.exe")
      .reduce(
        (sum, process) => sum + (privateBytes.get(process.ProcessId) ?? 0),
        0,
      );

    await page.getByRole("button", { name: "文件", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "退出", exact: true })
      .click()
      .catch((error) => {
        if (!page.isClosed()) throw error;
      });
    const [exitCode] = await Promise.race([
      exited,
      delay(10_000, null, { ref: false }).then(() => {
        throw new Error("Braid did not exit");
      }),
    ]);
    await browser.close();
    browser = undefined;
    const cleanupStart = performance.now();
    const deadline = cleanupStart + 20_000;
    let remaining;
    do {
      const processes = processSnapshot();
      remaining = processes.filter((process) =>
        tree.some(
          (original) =>
            original.ProcessId === process.ProcessId &&
            original.CreationDate === process.CreationDate,
        ),
      );
      if (remaining.length) await delay(100);
    } while (remaining.length && performance.now() < deadline);
    return {
      exe,
      interactiveMs,
      appWorkingSet: Number(appWorkingSet),
      webviewWorkingSet,
      appPrivateWorkingSet,
      webviewPrivateWorkingSet,
      exitCode,
      cleanupMs: performance.now() - cleanupStart,
      remaining: remaining.map(({ Name, ProcessId }) => ({
        name: Name,
        pid: ProcessId,
      })),
    };
  } finally {
    await browser?.close().catch(() => {});
    if (child.exitCode === null && child.pid) {
      child.kill();
      await exited.catch(() => {});
    }
    await rm(temp, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

const [executable, count = "3"] = process.argv.slice(2);
for (let run = 1; run <= Number(count); run++) {
  const metrics = await measure(path.resolve(executable));
  console.log(`WP51_DESKTOP_PERF ${JSON.stringify({ run, ...metrics })}`);
  if (metrics.exitCode !== 0) process.exitCode = 1;
}
