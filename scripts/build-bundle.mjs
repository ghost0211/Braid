import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tauriDir = path.join(rootDir, "apps", "desktop", "src-tauri");
const sidecarDir = path.join(tauriDir, "bin");
const rawArgs = process.argv.slice(2);
const isDebug = rawArgs.includes("--debug");
const exeSuffix = process.platform === "win32" ? ".exe" : "";

function detectHostTriple() {
  const versionOutput = execFileSync("rustc", ["-vV"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  const match = versionOutput.match(/^host:\s*(.+)$/m);
  if (!match) {
    throw new Error(
      "Unable to detect Rust host target triple from `rustc -vV`",
    );
  }
  return match[1].trim();
}

function buildConfigOverride(args) {
  const override = { bundle: { externalBin: ["bin/braid"] } };
  const passthrough = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--config" || arg === "-c") {
      const next = args[i + 1];
      if (next) {
        mergeConfigArg(override, next);
        i += 1;
        continue;
      }
    }
    passthrough.push(arg);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "braid-bundle-"));
  const configPath = path.join(tmpDir, "tauri-bundle-override.json");
  fs.writeFileSync(configPath, `${JSON.stringify(override)}\n`, "utf8");
  return { tmpDir, configPath, passthrough };
}

function mergeConfigArg(target, raw) {
  const text = fs.existsSync(raw) ? fs.readFileSync(raw, "utf8") : raw;
  const parsed = JSON.parse(text);
  for (const [key, value] of Object.entries(parsed)) {
    if (
      key === "bundle" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      target.bundle = { ...value, ...target.bundle };
    } else {
      target[key] = value;
    }
  }
}

const triple = detectHostTriple();
const cargoArgs = ["build", "--locked", "-p", "braid-server", "--bin", "braid"];
if (!isDebug) {
  cargoArgs.splice(1, 0, "--release");
}
execFileSync("cargo", cargoArgs, { cwd: rootDir, stdio: "inherit" });

const builtCli = path.join(
  rootDir,
  "target",
  isDebug ? "debug" : "release",
  `braid${exeSuffix}`,
);
if (!fs.existsSync(builtCli)) {
  throw new Error(`Expected built braid CLI at ${builtCli}`);
}

const sidecarPath = path.join(sidecarDir, `braid-${triple}${exeSuffix}`);
const { tmpDir, configPath, passthrough } = buildConfigOverride(rawArgs);

try {
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.copyFileSync(builtCli, sidecarPath);

  const tauriArgs = [
    "--filter",
    "@braid/desktop",
    "exec",
    "tauri",
    "build",
    ...passthrough,
    "--config",
    configPath,
  ];
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...tauriArgs], {
      cwd: rootDir,
      stdio: "inherit",
    });
  } else {
    execFileSync(
      process.platform === "win32" ? "pnpm.cmd" : "pnpm",
      tauriArgs,
      {
        cwd: rootDir,
        stdio: "inherit",
        shell: process.platform === "win32",
      },
    );
  }
} finally {
  fs.rmSync(sidecarDir, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
