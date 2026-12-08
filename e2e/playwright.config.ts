import { existsSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const edgeInstalled =
  process.platform === "win32" &&
  [
    process.env["ProgramFiles(x86)"],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
  ]
    .filter(Boolean)
    .some((dir) =>
      existsSync(
        path.join(dir!, "Microsoft", "Edge", "Application", "msedge.exe"),
      ),
    );
const baseURL = "http://127.0.0.1:1421";

export default defineConfig({
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: "../target/e2e",
  use: {
    baseURL,
    actionTimeout: 10_000,
    channel:
      process.env.BRAID_E2E_CHANNEL ?? (edgeInstalled ? "msedge" : undefined),
    viewport: { width: 1540, height: 960 },
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: "..",
    command: "pnpm --filter @braid/desktop dev:web --port 1421",
    url: baseURL,
    env: { VITE_BRAID_MOCK_SPEED: "0.5" },
    timeout: 60_000,
  },
});
